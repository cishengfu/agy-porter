import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeBilibiliDedupeKey, parseBilibiliFilename } from '../adopt.mjs';
import { normalizeDetectedSeason } from '../pulse-reconcile.mjs';
import { cookieSecrets, PublicError, redactSecrets, sanitizeFilename } from '../redact.mjs';
import { detectMediaTools, execTool, probeMediaQuality } from '../tools.mjs';

const MAX_API_BYTES = 2 * 1024 * 1024;
const API_TIMEOUT_MS = 15_000;
const MAX_PAGES = 20;
const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.flv']);

const DEFAULT_HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://www.bilibili.com/',
};

function isAllowedBiliHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  return host === 'bilibili.com' || host.endsWith('.bilibili.com');
}

function isAllowedBiliApiHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  return host === 'api.bilibili.com' || host === 'comment.bilibili.com';
}

/**
 * 解析用户或信使传入的 B 站输入（单视频 BV / 公开收藏夹 fav / 合集 season / 视频列表 series / UP主关键词 up-keyword）。
 * @param {string} raw
 * @param {{ kind?: string, keyword?: string }} [opts]
 */
export function parseBilibiliInput(raw, opts = {}) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 1000 || /[\r\n\0\u0000-\u001f\u007f]/u.test(text)) return null;

  const explicitKind = String(opts.kind || 'auto').trim().toLowerCase();
  const explicitKeyword = typeof opts.keyword === 'string' ? opts.keyword.trim() : '';

  // 1) 纯 BV 号
  const pureBv = /^(BV1[0-9A-Za-z]{9})$/i.exec(text);
  if (pureBv && (explicitKind === 'auto' || explicitKind === 'video')) {
    const bvid = `BV${pureBv[1].slice(2)}`;
    return {
      adapter: 'bilibili',
      kind: 'video',
      bvid,
      sourceKey: `bilibili:video:${bvid}`,
      canonicalUrl: `https://www.bilibili.com/video/${bvid}`,
    };
  }

  // 2) 前缀简写：fav:123 / ml123 / season:mid:sid / series:mid:sid / up:mid:keyword / mid:sid
  const favShort = /^(?:fav:|ml)(\d{3,20})$/i.exec(text);
  if (favShort && (explicitKind === 'auto' || explicitKind === 'fav')) {
    const fid = favShort[1];
    return {
      adapter: 'bilibili',
      kind: 'fav',
      targetId: fid,
      mid: '',
      sourceKey: `bilibili:fav:${fid}`,
      canonicalUrl: `https://www.bilibili.com/medialist/detail/ml${fid}`,
    };
  }

  const seasonShort = /^(?:season:)?(\d{1,20}):(\d{1,20})$/i.exec(text);
  if (seasonShort && (explicitKind === 'auto' || explicitKind === 'season')) {
    const [, mid, sid] = seasonShort;
    return {
      adapter: 'bilibili',
      kind: 'season',
      targetId: sid,
      mid,
      sourceKey: `bilibili:season:${mid}:${sid}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/lists/${sid}?type=season`,
    };
  }

  const seriesShort = /^series:(\d{1,20}):(\d{1,20})$/i.exec(text);
  if (seriesShort && (explicitKind === 'auto' || explicitKind === 'series')) {
    const [, mid, sid] = seriesShort;
    return {
      adapter: 'bilibili',
      kind: 'series',
      targetId: sid,
      mid,
      sourceKey: `bilibili:series:${mid}:${sid}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/lists/${sid}?type=series`,
    };
  }

  const upShort = /^up:(\d{1,20})(?::(.+))?$/i.exec(text);
  if (upShort && (explicitKind === 'auto' || explicitKind === 'up-keyword')) {
    const mid = upShort[1];
    const keyword = (upShort[2] || explicitKeyword || '').trim();
    return {
      adapter: 'bilibili',
      kind: 'up-keyword',
      targetId: mid,
      mid,
      keyword,
      sourceKey: `bilibili:up:${mid}${keyword ? `:${keyword}` : ''}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/video`,
    };
  }

  // 3) 完整 B 站 URL
  let u;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
  if (!isAllowedBiliHost(u.hostname)) return null;

  const videoMatch = /\/video\/(BV1[0-9A-Za-z]{9})(?:[/?#]|$)/i.exec(u.pathname);
  if (videoMatch && (explicitKind === 'auto' || explicitKind === 'video')) {
    const bvid = `BV${videoMatch[1].slice(2)}`;
    const pageNum = Number(u.searchParams.get('p')) || null;
    return {
      adapter: 'bilibili',
      kind: 'video',
      bvid,
      pageNum,
      sourceKey: `bilibili:video:${bvid}`,
      canonicalUrl: `https://www.bilibili.com/video/${bvid}${pageNum ? `?p=${pageNum}` : ''}`,
    };
  }

  const listsMatch = /^\/(\d{1,20})\/lists\/(\d{1,20})(?:\/|$)/.exec(u.pathname);
  if (listsMatch) {
    const [, mid, sid] = listsMatch;
    const typeParam = (u.searchParams.get('type') || '').toLowerCase();
    const kind = typeParam === 'series' || explicitKind === 'series' ? 'series' : 'season';
    return {
      adapter: 'bilibili',
      kind,
      targetId: sid,
      mid,
      sourceKey: `bilibili:${kind}:${mid}:${sid}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/lists/${sid}?type=${kind}`,
    };
  }

  const collectionMatch = /^\/(\d{1,20})\/channel\/collectiondetail(?:\/|$)/.exec(u.pathname);
  if (collectionMatch && /^\d{1,20}$/.test(u.searchParams.get('sid') || '')) {
    const mid = collectionMatch[1];
    const sid = u.searchParams.get('sid');
    return {
      adapter: 'bilibili',
      kind: 'season',
      targetId: sid,
      mid,
      sourceKey: `bilibili:season:${mid}:${sid}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/lists/${sid}?type=season`,
    };
  }

  const seriesMatch = /^\/(\d{1,20})\/channel\/seriesdetail(?:\/|$)/.exec(u.pathname);
  if (seriesMatch && /^\d{1,20}$/.test(u.searchParams.get('sid') || '')) {
    const mid = seriesMatch[1];
    const sid = u.searchParams.get('sid');
    return {
      adapter: 'bilibili',
      kind: 'series',
      targetId: sid,
      mid,
      sourceKey: `bilibili:series:${mid}:${sid}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/lists/${sid}?type=series`,
    };
  }

  const mlMatch = /\/medialist\/detail\/ml(\d{3,20})/i.exec(u.pathname);
  const fidParam = u.searchParams.get('fid') || u.searchParams.get('media_id') || '';
  if (mlMatch || /^\d{3,20}$/.test(fidParam)) {
    const fid = mlMatch ? mlMatch[1] : fidParam;
    return {
      adapter: 'bilibili',
      kind: 'fav',
      targetId: fid,
      mid: '',
      sourceKey: `bilibili:fav:${fid}`,
      canonicalUrl: `https://www.bilibili.com/medialist/detail/ml${fid}`,
    };
  }

  const spaceMatch = /^\/(\d{1,20})(?:\/video)?\/?$/.exec(u.pathname);
  if (spaceMatch && u.hostname.toLowerCase() === 'space.bilibili.com') {
    const mid = spaceMatch[1];
    return {
      adapter: 'bilibili',
      kind: 'up-keyword',
      targetId: mid,
      mid,
      keyword: explicitKeyword,
      sourceKey: `bilibili:up:${mid}${explicitKeyword ? `:${explicitKeyword}` : ''}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/video`,
    };
  }

  return null;
}

async function readBoundedText(res, maxBytes = MAX_API_BYTES) {
  if (!res?.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new PublicError('B 站接口响应超出体积安全上限。', 'RESPONSE_TOO_LARGE');
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new PublicError('B 站接口响应超出体积安全上限。', 'RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function fetchBiliJson(url, opts = {}) {
  const parsed = new URL(url);
  if (!isAllowedBiliApiHost(parsed.hostname)) {
    throw new PublicError('已拦截非 B 站官方 API 域名请求。', 'SSRF_BLOCKED');
  }
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  const headers = { ...DEFAULT_HEADERS };
  if (opts.cookie) {
    headers.Cookie = opts.cookie;
  }

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: controller.signal,
    });
    if (res.status === 412 || res.status === 429) {
      throw new PublicError(`B 站接口触发频控（HTTP ${res.status}），已自动进入冷却退避。`, 'RATE_LIMITED');
    }
    if (!res.ok) {
      throw new PublicError(`B 站接口返回异常状态码 HTTP ${res.status}。`, 'BILI_HTTP_ERROR');
    }
    const text = await readBoundedText(res, MAX_API_BYTES);
    const json = JSON.parse(text);
    if (json?.code === -412 || json?.code === -352) {
      throw new PublicError(`B 站风控拦截（code=${json.code}），请稍后重试或在本地配置登录态。`, 'RATE_LIMITED');
    }
    if (json?.code !== 0) {
      const code = Number.isSafeInteger(json?.code) ? json.code : 'unknown';
      throw new PublicError(`B 站接口报错（code=${code}）。`, 'BILI_API_ERROR');
    }
    return json.data;
  } catch (err) {
    if (err instanceof PublicError) throw err;
    // 不带出原始响应、解析错误中的正文片段和底层请求头。
    throw new PublicError('B 站请求异常或响应无效。', 'BILI_FETCH_FAILED');
  } finally {
    clearTimeout(timer);
  }
}

function toIsoSeconds(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n * 1000).toISOString();
}

function normalizeArchiveItem(raw, extra = {}, secrets = []) {
  if (typeof raw?.bvid !== 'string' || !/^BV1[0-9A-Za-z]{9}$/i.test(raw.bvid)) return null;
  const bvid = `BV${raw.bvid.slice(2)}`;
  const text = (value) => redactSecrets(String(value || '').trim(), secrets);
  return {
    adapter: 'bilibili',
    mediaType: 'video',
    dedupeKey: makeBilibiliDedupeKey(bvid),
    bvid,
    cid: /^\d{1,20}$/.test(raw.cid || '') ? String(raw.cid) : '',
    title: text(raw.title || bvid),
    creator: text(raw.owner?.name || raw.upper?.name || extra.creator),
    series: text(extra.series),
    sourceUrl: `https://www.bilibili.com/video/${bvid}`,
    publishedAt: toIsoSeconds(raw?.pubdate || raw?.pubtime || raw?.ctime),
    durationSec: Number(raw?.duration) || null,
    coverUrl: text(typeof raw.pic === 'string' ? raw.pic : typeof raw.cover === 'string' ? raw.cover : ''),
    description: text(raw.desc || raw.intro).slice(0, 600),
    episodeIndex: Number.isInteger(extra.episodeIndex) ? extra.episodeIndex : null,
  };
}

function detectSeason(data, expectedMid, secrets) {
  const season = data?.ugc_season;
  if (!season || typeof season !== 'object' || Array.isArray(season)) return null;
  const mid = data.owner?.mid;
  if (typeof mid !== 'string' && !Number.isSafeInteger(mid)) return null;
  if (expectedMid && String(mid) !== expectedMid) return null;
  if (season.id != null && season.season_id != null && String(season.id) !== String(season.season_id)) return null;
  if (season.mid != null && ((typeof season.mid !== 'string' && !Number.isSafeInteger(season.mid)) ||
      String(season.mid) !== String(mid))) return null;
  let epCount = season.ep_count ?? season.epCount;
  if (typeof epCount === 'string' && /^[1-9]\d*$/.test(epCount)) epCount = Number(epCount);
  if (!epCount && Array.isArray(season.sections)) {
    epCount = season.sections.reduce((count, s) => count + (Array.isArray(s?.episodes) ? s.episodes.length : 0), 0);
  }
  return normalizeDetectedSeason({
    seasonId: season.id ?? season.season_id, seasonTitle: season.title, epCount, mid,
  }, secrets);
}

function archivePage(data, source) {
  const matches = (value, expected) => value == null ||
    ((typeof value === 'string' || Number.isSafeInteger(value)) && String(value) === expected);
  if (!Array.isArray(data?.archives) || !matches(data.meta?.mid, source.mid) ||
      !matches(data.meta?.[source.kind + '_id'], source.targetId)) {
    throw new PublicError('历史列表响应结构或归属异常，已停止展开。', 'BILI_ARCHIVE_MISMATCH');
  }
  return data.archives;
}

/**
 * 展开 B 站源为标准化条目列表（不下载文件）。
 * @param {object} parsedSource
 * @param {{ fetchImpl?: Function, cookie?: string, limit?: number, ytdlpPath?: string, triageDegraded?: boolean, ownerMid?: string }} [ctx]
 */
export async function expandBilibiliSource(parsedSource, ctx = {}) {
  const maxItems = Number.isInteger(ctx.limit) && ctx.limit > 0 ? Math.min(ctx.limit, 500) : 500;
  const fetchOpts = { fetchImpl: ctx.fetchImpl, cookie: ctx.cookie || '' };
  const secrets = cookieSecrets(ctx.cookie);

  if (parsedSource.kind === 'video') {
    const data = await fetchBiliJson(
      `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(parsedSource.bvid)}`,
      fetchOpts
    );
    if (!/^BV1[0-9A-Za-z]{9}$/.test(parsedSource.bvid) || data?.bvid !== parsedSource.bvid) {
      throw new PublicError('B 站详情与请求的 BV 号不一致，已停止入队。', 'BILI_VIDEO_MISMATCH');
    }
    const item = normalizeArchiveItem(data, { series: data.ugc_season?.title }, secrets);
    if (ctx.triageDegraded === true) {
      const detected = detectSeason(data, ctx.ownerMid, secrets);
      if (detected) item.detectedSeason = detected;
    }
    return {
      sourceTitle: item?.title || parsedSource.bvid,
      creator: item?.creator || '',
      items: item ? [item] : [],
    };
  }

  if (parsedSource.kind === 'season') {
    const items = [];
    let sourceTitle = '';
    let creator = '';
    for (let page = 1; page <= MAX_PAGES && items.length < maxItems; page++) {
      const url =
        `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list` +
        `?mid=${encodeURIComponent(parsedSource.mid)}&season_id=${encodeURIComponent(parsedSource.targetId)}` +
        `&sort_reverse=false&page_num=${page}&page_size=30`;
      const data = await fetchBiliJson(url, fetchOpts);
      if (!sourceTitle && data?.meta?.name) sourceTitle = redactSecrets(String(data.meta.name).trim(), secrets);
      const archives = archivePage(data, parsedSource);
      if (archives.length === 0) break;
      for (const a of archives) {
        if (items.length >= maxItems) break;
        const norm = normalizeArchiveItem(a, {
          creator: creator || a?.owner?.name || '',
          series: sourceTitle,
          episodeIndex: items.length + 1,
        }, secrets);
        if (norm) items.push(norm);
      }
      const total = Number(data?.page?.total) || 0;
      if (archives.length < 30 || (total > 0 && items.length >= total)) break;
    }
    return { sourceTitle: sourceTitle || `合集_${parsedSource.targetId}`, creator, items };
  }

  if (parsedSource.kind === 'series') {
    const items = [];
    let sourceTitle = '';
    for (let page = 1; page <= MAX_PAGES && items.length < maxItems; page++) {
      const url =
        `https://api.bilibili.com/x/series/archives` +
        `?mid=${encodeURIComponent(parsedSource.mid)}&series_id=${encodeURIComponent(parsedSource.targetId)}` +
        `&only_normal=true&sort=asc&pn=${page}&ps=30`;
      const data = await fetchBiliJson(url, fetchOpts);
      if (!sourceTitle && data?.meta?.name) sourceTitle = redactSecrets(String(data.meta.name).trim(), secrets);
      const archives = archivePage(data, parsedSource);
      if (archives.length === 0) break;
      for (const a of archives) {
        if (items.length >= maxItems) break;
        const norm = normalizeArchiveItem(a, {
          series: sourceTitle || `列表_${parsedSource.targetId}`,
          episodeIndex: items.length + 1,
        }, secrets);
        if (norm) items.push(norm);
      }
      const total = Number(data?.page?.total) || 0;
      if (archives.length < 30 || (total > 0 && items.length >= total)) break;
    }
    return {
      sourceTitle: sourceTitle || `列表_${parsedSource.targetId}`,
      creator: items.find((i) => i.creator)?.creator || '',
      items,
    };
  }

  if (parsedSource.kind === 'fav') {
    const items = [];
    let sourceTitle = '';
    let creator = '';
    for (let page = 1; page <= MAX_PAGES && items.length < maxItems; page++) {
      const url =
        `https://api.bilibili.com/x/v3/fav/resource/list` +
        `?media_id=${encodeURIComponent(parsedSource.targetId)}&pn=${page}&ps=20&platform=web`;
      const data = await fetchBiliJson(url, fetchOpts);
      if (!sourceTitle && data?.info?.title) sourceTitle = redactSecrets(String(data.info.title).trim(), secrets);
      if (!creator && data?.info?.upper?.name) creator = redactSecrets(String(data.info.upper.name).trim(), secrets);
      const medias = Array.isArray(data?.medias) ? data.medias : [];
      if (medias.length === 0) break;
      for (const m of medias) {
        if (items.length >= maxItems) break;
        if (m?.attr === 9) continue; // 已失效视频跳过
        const norm = normalizeArchiveItem(m, {
          creator: m?.upper?.name || creator,
          series: sourceTitle,
          episodeIndex: items.length + 1,
        }, secrets);
        if (norm) items.push(norm);
      }
      if (!data?.has_more) break;
    }
    return { sourceTitle: sourceTitle || `收藏夹_${parsedSource.targetId}`, creator, items };
  }

  if (parsedSource.kind === 'up-keyword') {
    const tools = detectMediaTools({ ytdlpPath: ctx.ytdlpPath });
    if (!tools.ytdlp.available) {
      throw new PublicError('展开 UP 主空间投稿需要本机 yt-dlp 支持，请使用合集/列表链接或安装 yt-dlp。', 'TOOL_MISSING');
    }
    const res = await execTool(
      tools.ytdlp.path,
      ['--flat-playlist', '--dump-single-json', '--playlist-end', String(Math.min(maxItems * 2, 300)), parsedSource.canonicalUrl],
      { timeoutMs: 45_000 }
    );
    if (res.code !== 0 || !res.stdout.trim()) {
      throw new PublicError(`读取 UP 主投稿列表失败：${(res.stderr || res.stdout).slice(0, 200)}`, 'YTDLP_EXPAND_FAILED');
    }
    const data = JSON.parse(res.stdout);
    const keyword = (parsedSource.keyword || '').toLowerCase();
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    const items = [];
    for (const e of entries) {
      if (items.length >= maxItems) break;
      const title = String(e?.title || '').trim();
      if (keyword && !title.toLowerCase().includes(keyword)) continue;
      const bvidMatch = /(BV1[0-9A-Za-z]{9})/i.exec(String(e?.id || e?.url || ''));
      if (!bvidMatch) continue;
      const bvid = `BV${bvidMatch[1].slice(2)}`;
      items.push({
        adapter: 'bilibili',
        mediaType: 'video',
        dedupeKey: makeBilibiliDedupeKey(bvid),
        bvid,
        cid: '',
        title: title || bvid,
        creator: String(data?.uploader || e?.uploader || '').trim(),
        series: parsedSource.keyword || String(data?.title || `UP_${parsedSource.mid}`),
        sourceUrl: `https://www.bilibili.com/video/${bvid}`,
        publishedAt: toIsoSeconds(e?.timestamp),
        durationSec: Number(e?.duration) || null,
        coverUrl: '',
        description: '',
        episodeIndex: items.length + 1,
      });
    }
    return {
      sourceTitle: parsedSource.keyword || String(data?.title || `UP_${parsedSource.mid}`),
      creator: String(data?.uploader || '').trim(),
      items,
    };
  }

  throw new PublicError(`暂不支持的 B 站源类型：${parsedSource.kind}`, 'UNSUPPORTED_KIND');
}

function buildBbdownArgs(job, stagingDir, cfg, tools, tempConfigPath) {
  // 严格遵循最高画质优先红线：不传任何 4K 60fps 限画质参数，默认让 BBDown 拉取最高可用流（含 8K / 杜比视界 / HDR）
  const prefix =
    job.episodePrefix && /^\d{1,4}[._]$/.test(job.episodePrefix) ? job.episodePrefix : '';
  const singlePattern = `${prefix}<videoTitle>.<bvid>.<cid>`;
  const multiPattern = `${prefix}<videoTitle>_P<pageNumberWithZero>.<bvid>.<cid>`;

  const args = [
    job.sourceUrl,
    '--work-dir',
    stagingDir,
    '-F',
    singlePattern,
    '-M',
    multiPattern,
    '--delay-per-page',
    String(Math.max(1, Math.round((cfg.bilibili?.rateLimitMs || 3500) / 1000))),
    '--force-replace-host',
    'false',
    '--allow-pcdn',
  ];

  if (cfg.bilibili?.downloadDanmaku !== false) {
    args.push('-dd');
  }
  if (!cfg.bilibili?.downloadCover) {
    args.push('--skip-cover');
  }
  if (!cfg.bilibili?.downloadSubtitle) {
    args.push('--skip-subtitle');
  }
  if (tools.ffmpeg?.available && tools.ffmpeg.path) {
    args.push('--ffmpeg-path', tools.ffmpeg.path);
  }
  if (tempConfigPath) {
    args.push('--config-file', tempConfigPath);
  }
  return args;
}

function buildYtdlpArgs(job, stagingDir, cfg, tools, tempCookiePath) {
  const safeTitle = sanitizeFilename(job.title || job.bvid, { maxLength: 90, fallback: job.bvid });
  const cidSeg = job.cid ? `.${job.cid}` : '';
  const prefix =
    job.episodePrefix && /^\d{1,4}[._]$/.test(job.episodePrefix) ? job.episodePrefix : '';
  const outTemplate = path.join(stagingDir, `${prefix}${safeTitle}.${job.bvid}${cidSeg}.%(ext)s`);

  const args = [
    job.sourceUrl,
    '-f',
    'bestvideo+bestaudio/best', // 绝不设 4K 60fps 硬上限，始终拉最高可用流
    '--merge-output-format',
    'mp4',
    '--no-playlist',
    '-o',
    outTemplate,
  ];
  if (tools.ffmpeg?.available && tools.ffmpeg.path) {
    args.push('--ffmpeg-location', path.dirname(tools.ffmpeg.path));
  }
  if (tempCookiePath) {
    args.push('--cookies', tempCookiePath);
  }
  return args;
}

/**
 * 执行 B 站视频拉取到独立 staging 目录（BBDown 主力，缺失时回退 yt-dlp）。
 * @param {object} job
 * @param {string} stagingDir
 * @param {{ config: object, secrets?: object, signal?: AbortSignal, execToolImpl?: Function, toolsOverride?: object }} ctx
 */
export async function fetchBilibiliJob(job, stagingDir, ctx) {
  fs.mkdirSync(stagingDir, { recursive: true });
  const cfg = ctx.config;
  const secrets = ctx.secrets || {};
  const tools = ctx.toolsOverride || detectMediaTools(cfg.bilibili);
  const runner = ctx.execToolImpl || execTool;
  const explicitSecrets = cookieSecrets(secrets.bilibiliCookie);

  const preferred = cfg.bilibili?.engine || 'auto';
  const useBbdown =
    preferred === 'bbdown' || (preferred === 'auto' && tools.bbdown?.available);

  if (useBbdown) {
    if (!tools.bbdown?.available) {
      throw new PublicError('未检测到 BBDown，请安装 BBDown 或在配置中切换 engine 为 auto / yt-dlp。', 'TOOL_MISSING');
    }
    let tempConfigPath = '';
    try {
      // 通过临时受限配置文件传入 Cookie，避免暴露在操作系统进程命令行参数中
      if (secrets.bilibiliCookie) {
        tempConfigPath = path.join(stagingDir, `.bbdown-${crypto.randomBytes(4).toString('hex')}.config`);
        const escaped = secrets.bilibiliCookie.replace(/[\r\n]/g, '');
        fs.writeFileSync(tempConfigPath, `--cookie\n${escaped}\n`, { encoding: 'utf8', mode: 0o600 });
      }
      const args = buildBbdownArgs(job, stagingDir, cfg, tools, tempConfigPath);
      const res = await runner(tools.bbdown.path, args, {
        cwd: stagingDir,
        signal: ctx.signal,
        explicitSecrets,
      });
      if (res.code !== 0) {
        const msg = redactSecrets(`${res.stderr}\n${res.stdout}`.trim(), explicitSecrets);
        if (/412|429|风控|频繁/i.test(msg)) {
          throw new PublicError(`BBDown 触发风控/频控：${msg.slice(-260)}`, 'RATE_LIMITED');
        }
        throw new PublicError(`BBDown 下载失败（exit=${res.code}）：${msg.slice(-400)}`, 'DOWNLOAD_FAILED');
      }
      return { engineUsed: 'bbdown', logSnippet: res.stdout.slice(-500) };
    } finally {
      if (tempConfigPath) {
        try {
          if (fs.existsSync(tempConfigPath)) fs.unlinkSync(tempConfigPath);
        } catch {
          // 忽略清理异常
        }
      }
    }
  }

  if (!tools.ytdlp?.available) {
    throw new PublicError('本机既未检测到 BBDown 也未检测到 yt-dlp，无法下载 B 站视频。', 'TOOL_MISSING');
  }

  const cookieStat = secrets.bilibiliCookieFile
    ? fs.lstatSync(secrets.bilibiliCookieFile, { throwIfNoEntry: false })
    : null;
  const cookieFile =
    cookieStat && !cookieStat.isSymbolicLink() && cookieStat.isFile()
      ? secrets.bilibiliCookieFile
      : '';
  const args = buildYtdlpArgs(job, stagingDir, cfg, tools, cookieFile);
  const res = await runner(tools.ytdlp.path, args, {
    cwd: stagingDir,
    signal: ctx.signal,
    explicitSecrets,
  });
  if (res.code !== 0) {
    const msg = redactSecrets(`${res.stderr}\n${res.stdout}`.trim(), explicitSecrets);
    throw new PublicError(`yt-dlp 下载失败（exit=${res.code}）：${msg.slice(-400)}`, 'DOWNLOAD_FAILED');
  }
  return { engineUsed: 'yt-dlp', logSnippet: res.stdout.slice(-500) };
}

/**
 * 校验 staging 目录中的 B 站产出物（非空主视频 + 可选同名 XML 弹幕 + ffprobe 画质提取）。
 * @param {object} job
 * @param {string} stagingDir
 * @param {{ config: object, probeImpl?: Function, toolsOverride?: object }} ctx
 */
export async function verifyBilibiliArtifacts(job, stagingDir, ctx) {
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true }).filter((d) => d.isFile());
  const videos = entries
    .filter((d) => VIDEO_EXTS.has(path.extname(d.name).toLowerCase()))
    .map((d) => {
      const fullPath = path.join(stagingDir, d.name);
      const stat = fs.statSync(fullPath);
      return { name: d.name, fullPath, sizeBytes: stat.size };
    })
    .filter((f) => f.sizeBytes > 1024);

  if (videos.length === 0) {
    throw new PublicError('下载校验失败：暂存区未找到有效的视频主文件（或文件过小）。', 'VERIFY_FAILED');
  }

  // 收集非隐藏附件（如 .xml 弹幕、.srt/.ass 字幕、封面图），自动过滤 .bbdown 临时配置与同名 BBDown 弹幕 .ass
  const xmlStems = new Set(
    entries
      .filter((d) => !d.name.startsWith('.') && path.extname(d.name).toLowerCase() === '.xml')
      .map((d) => d.name.slice(0, -4).toLowerCase())
  );
  const artifacts = [];
  for (const d of entries) {
    if (d.name.startsWith('.')) continue;
    const ext = path.extname(d.name).toLowerCase();
    if (!['.mp4', '.mkv', '.webm', '.flv', '.xml', '.srt', '.ass', '.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
      continue;
    }
    // BBDown -dd 会同时生成与原生 .xml 完全同名的弹幕 .ass；仅保留原生 .xml，避免污染外挂字幕命名空间
    if (ext === '.ass' && xmlStems.has(d.name.slice(0, -4).toLowerCase())) {
      continue;
    }
    const fullPath = path.join(stagingDir, d.name);
    const stat = fs.statSync(fullPath);
    if (stat.size <= 0) continue;
    artifacts.push({
      name: d.name,
      fullPath,
      ext,
      kind: VIDEO_EXTS.has(ext) ? 'video' : ext === '.xml' ? 'danmaku' : 'attachment',
      sizeBytes: stat.size,
    });
  }

  const primary = videos.sort((a, b) => b.sizeBytes - a.sizeBytes)[0];
  const parsed = parseBilibiliFilename(primary.name);
  if (parsed && job.bvid && parsed.bvid !== job.bvid) {
    throw new PublicError('暂存区主视频 BV 号与任务不符，已停止入库。', 'VERIFY_BVID_MISMATCH');
  }
  const tools = ctx.toolsOverride || detectMediaTools(ctx.config?.bilibili);
  const prober = ctx.probeImpl || probeMediaQuality;
  const quality = await prober(primary.fullPath, tools.ffprobe?.path || '');

  return {
    primaryName: primary.name,
    bvid: parsed?.bvid || job.bvid,
    cid: parsed?.cid || job.cid || '',
    hasDanmaku: artifacts.some((a) => a.kind === 'danmaku'),
    quality,
    artifacts,
  };
}

export const bilibiliAdapter = {
  id: 'bilibili',
  displayName: '哔哩哔哩（BBDown / yt-dlp）',
  mediaType: 'video',
  requiresApprovalByDefault: false,
  canHandle(input, opts) {
    return Boolean(parseBilibiliInput(input, opts));
  },
  parse: parseBilibiliInput,
  expand: expandBilibiliSource,
  fetch: fetchBilibiliJob,
  verify: verifyBilibiliArtifacts,
};
