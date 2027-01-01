import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAdapterById, resolveAdapterForInput } from './adapters/index.mjs';
import {
  collectAdoptRoots,
  inspectWriteRootsSpace,
  normalizePathKey,
  resolvePrimaryWriteRoot,
  resolveWriteRootWithSpaceCheck,
} from './disk.mjs';
import { applyEpisodePrefix, resolveSeriesSequencePrefix } from './naming.mjs';
import { normalizeDetectedSeason } from './pulse-reconcile.mjs';
import {
  clearDiskAlertIfRecovered,
  drainInboxRequests,
  extractPorterBvid,
  getPulseDataDir,
  notifyAllDisksLow,
  pushPulseReceipt,
  reconcilePulseReadState,
} from './pulse-bridge.mjs';
import {
  assertSafeDirPath,
  assertWithinRoot,
  cookieSecrets,
  PublicError,
  redactSecrets,
  sanitizeFilename,
  sanitizeMediaFilename,
  sanitizeRelativeSubdir,
} from './redact.mjs';
import {
  atomicWriteFile,
  ensureStore,
  formatLocalIso,
  getDataDir,
  isPidAlive,
  readAdopted,
  readConfig,
  readJobs,
  readSecrets,
  readState,
  renameWithWinRetry,
  saveAdopted,
  saveConfig,
  saveJobs,
  saveState,
  stripBom,
  upsertSeriesIndex,
  withStoreLock,
} from './store.mjs';

export const JOB_STATUSES = [
  'pending',
  'awaiting_approval',
  'downloading',
  'verifying',
  'archiving',
  'done',
  'failed',
  'cancelled',
];

function computeSha256Sample(filePath) {
  // 对大视频文件取首尾各 512KB + 文件大小做轻量指纹，避免大 8K 文件全盘哈希卡顿；对小文件（<= 2MB）算全量 SHA-256
  const stat = fs.statSync(filePath);
  const hash = crypto.createHash('sha256');
  if (stat.size <= 2 * 1024 * 1024) {
    hash.update(fs.readFileSync(filePath));
    return `sha256:${hash.digest('hex')}`;
  }
  const chunk = 512 * 1024;
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(chunk);
    const tail = Buffer.alloc(chunk);
    fs.readSync(fd, head, 0, chunk, 0);
    fs.readSync(fd, tail, 0, chunk, Math.max(0, stat.size - chunk));
    hash.update(`size:${stat.size}:`);
    hash.update(head);
    hash.update(tail);
    return `fast-sha256:${hash.digest('hex')}`;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 跨盘安全原子落盘：支持暂存区到异盘目标库的跨盘移动，防 EXDEV 与半残文件。
 * @param {string} srcPath
 * @param {string} destPath
 */
export function moveFileSafely(srcPath, destPath) {
  const srcStat = fs.lstatSync(srcPath, { throwIfNoEntry: false });
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new PublicError('暂存区待入库文件异常或疑似符号链接，已拦截。', 'INVALID_SOURCE_FILE');
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const dstStat = fs.lstatSync(destPath, { throwIfNoEntry: false });
  if (dstStat) {
    if (dstStat.isSymbolicLink() || !dstStat.isFile()) {
      throw new PublicError(`目标位置存在异常链接或目录，已拦截写入：${path.basename(destPath)}`, 'PATH_ESCAPE');
    }
    const sameContent = srcStat.size === dstStat.size && computeSha256Sample(srcPath) === computeSha256Sample(destPath);
    if (sameContent) {
      fs.unlinkSync(srcPath);
      return { moved: false, alreadyPresent: true, destPath };
    }
    throw new PublicError(`目标库已存在同名且内容不同的文件，已保护原文件不覆盖：${path.basename(destPath)}`, 'FILE_CONFLICT');
  }

  try {
    renameWithWinRetry(srcPath, destPath);
    return { moved: true, alreadyPresent: false, destPath };
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    const tmpDest = `${destPath}.porter.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.copyFileSync(srcPath, tmpDest);
      const srcSize = fs.statSync(srcPath).size;
      const tmpSize = fs.statSync(tmpDest).size;
      if (srcSize !== tmpSize) {
        throw new PublicError('跨盘复制后文件体积不一致，已中止入库。', 'COPY_VERIFY_FAILED');
      }
      renameWithWinRetry(tmpDest, destPath);
      fs.unlinkSync(srcPath);
      return { moved: true, alreadyPresent: false, destPath };
    } finally {
      try {
        if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
      } catch {
        // 忽略清理异常
      }
    }
  }
}

function buildDefaultTargetSubdir(cfg, item, expanded) {
  const base = cfg.defaultSeriesRoot || 'B站 - up主合集';
  const creator = sanitizeFilename(item.creator || expanded.creator || '未知UP主', { maxLength: 60 });
  const series = sanitizeFilename(item.series || expanded.sourceTitle || '单曲与散集', { maxLength: 80 });
  return sanitizeRelativeSubdir(path.join(base, creator, series));
}

// 仅追新增按规范化来源记已见键，不把基线伪装成已入库任务。先落任务，再推进基线。
function newOnlyCandidates(dataDir, sourceKey, items) {
  const file = path.join(dataDir, 'new-only.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new PublicError('追更基线文件类型异常。', 'STORE_CORRUPT');
  const sources = stat ? JSON.parse(stripBom(fs.readFileSync(file, 'utf8'))) : {};
  if (!sources || typeof sources !== 'object' || Array.isArray(sources) ||
      (Object.hasOwn(sources, sourceKey) && !Array.isArray(sources[sourceKey]))) {
    throw new PublicError('追更基线损坏，已停止更新。', 'STORE_CORRUPT');
  }
  const previous = sources[sourceKey];
  const seen = new Set(previous);
  const fresh = previous ? items.filter((item) => !seen.has(item.dedupeKey)) : [];
  return {
    fresh,
    save() {
      for (const item of items) seen.add(item.dedupeKey);
      if (previous && seen.size === previous.length) return;
      sources[sourceKey] = [...seen];
      atomicWriteFile(file, `${JSON.stringify(sources)}\n`);
    },
  };
}

// 只传递本机规范路径的指纹，不采信 inbox 提供的路径或回写地址。
function pulseMailboxKey(override) {
  try {
    const dir = normalizePathKey(getPulseDataDir(override));
    return crypto.createHash('sha256').update(dir).digest('hex').slice(0, 16);
  } catch {
    return '';
  }
}

/**
 * 展开输入并按跨状态去重规则写入任务队列（支持 dryRun 仅预览缺集清单）。
 * @param {{
 *   input: string,
 *   adapter?: string,
 *   kind?: string,
 *   keyword?: string,
 *   targetSubdir?: string,
 *   mode?: 'fill-missing'|'latest-n'|'new-only',
 *   limit?: number,
 *   autoApprove?: boolean,
 *   origin?: string,
 *   triageDegraded?: boolean,
 *   ownerMid?: string,
 *   dryRun?: boolean,
 *   dataDir?: string,
 *   pulseDataDir?: string,
 *   fetchImpl?: Function
 * }} opts
 */
export async function enqueueInput(opts) {
  const dataDir = getDataDir(opts.dataDir);
  const cfg = readConfig(dataDir);
  const secrets = readSecrets(dataDir);
  const { adapter, parsed } = resolveAdapterForInput(opts.input, {
    adapter: opts.adapter,
    kind: opts.kind,
    keyword: opts.keyword,
  });

  const mode = ['fill-missing', 'latest-n', 'new-only'].includes(opts.mode) ? opts.mode : 'fill-missing';
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : mode === 'latest-n' ? 3 : 500;
  const triageDegraded = opts.triageDegraded === true;
  if (triageDegraded && (parsed.kind !== 'video' || (opts.bvid && opts.bvid !== parsed.bvid))) {
    throw new PublicError('降级单期派单与目标视频不符。', 'BILI_VIDEO_MISMATCH');
  }
  const pulseMailbox = triageDegraded ? pulseMailboxKey(opts.pulseDataDir) : '';
  if (triageDegraded && !pulseMailbox) {
    throw new PublicError('信使信箱路径无效，保留降级派单待重试。', 'INVALID_PATH');
  }

  const expanded = await adapter.expand(parsed, {
    fetchImpl: opts.fetchImpl,
    cookie: secrets.bilibiliCookie,
    triageDegraded,
    ownerMid: opts.ownerMid,
    limit: mode === 'latest-n' ? 500 : limit,
    ytdlpPath: cfg.bilibili?.ytdlpPath,
  });

  let candidates = Array.isArray(expanded.items) ? [...expanded.items] : [];
  if (mode === 'latest-n' && candidates.length > limit) {
    // 按发布时间倒序取最新 N 期（若无发布时间则取尾部最新）
    const hasPub = candidates.some((c) => Boolean(c.publishedAt));
    if (hasPub) {
      candidates.sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')));
      candidates = candidates.slice(0, limit).reverse();
    } else {
      candidates = candidates.slice(-limit);
    }
  }

  const customSubdir =
    typeof opts.targetSubdir === 'string' && opts.targetSubdir.trim()
      ? sanitizeRelativeSubdir(opts.targetSubdir)
      : '';
  const shouldRequireApproval =
    opts.autoApprove === false || (opts.autoApprove === undefined && adapter.requiresApprovalByDefault);
  const initialStatus = shouldRequireApproval ? 'awaiting_approval' : 'pending';

  if (opts.dryRun) {
    const preview = mode === 'new-only' ? newOnlyCandidates(dataDir, parsed.sourceKey, candidates).fresh : candidates;
    const adopted = readAdopted(dataDir).entries;
    const jobs = readJobs(dataDir).items;
    const activeKeys = new Set(jobs.filter((j) => j.status !== 'cancelled').map((j) => j.dedupeKey));
    const missing = [];
    let skippedAdopted = 0;
    let skippedDuplicate = 0;
    for (const item of preview) {
      if (adopted[item.dedupeKey]) {
        skippedAdopted++;
      } else if (activeKeys.has(item.dedupeKey)) {
        skippedDuplicate++;
      } else {
        missing.push(item);
      }
    }
    return {
      dryRun: true,
      adapter: adapter.id,
      sourceTitle: expanded.sourceTitle,
      creator: expanded.creator,
      totalFound: candidates.length,
      queued: missing.length,
      skippedAdopted,
      skippedDuplicate,
      previewItems: missing.slice(0, 20).map((m) => ({
        dedupeKey: m.dedupeKey,
        bvid: m.bvid,
        title: m.title,
        publishedAt: m.publishedAt,
      })),
    };
  }

  const queuedJobs = [];
  let skippedAdopted = 0;
  let skippedDuplicate = 0;

  await withStoreLock(dataDir, () => {
    const adopted = readAdopted(dataDir).entries;
    const jobsStore = readJobs(dataDir);
    const items = [...jobsStore.items];
    // 确认删除曾失败时，原派单重放不能复活用户已取消的任务。新派单可正常重建。
    const activeKeys = new Set(items
      .filter((j) => j.status !== 'cancelled' || (opts.inboxRequestKey && j.inboxRequestKey === opts.inboxRequestKey))
      .map((j) => j.dedupeKey));
    const now = formatLocalIso();

    const baseline = mode === 'new-only' ? newOnlyCandidates(dataDir, parsed.sourceKey, candidates) : null;
    const fromCollection = parsed.kind !== 'video';
    const sourceMessageId = typeof opts.pulseMessageId === 'string' ? opts.pulseMessageId.trim().slice(0, 80) : '';
    for (const item of baseline?.fresh ?? candidates) {
      if (adopted[item.dedupeKey]) {
        skippedAdopted++;
        continue;
      }
      if (activeKeys.has(item.dedupeKey)) {
        skippedDuplicate++;
        continue;
      }
      const targetSubdir = customSubdir || buildDefaultTargetSubdir(cfg, item, expanded);
      const rawPulseDedupeKey =
        typeof opts.pulseDedupeKey === 'string' ? redactSecrets(opts.pulseDedupeKey.trim()).slice(0, 160) : '';
      const pulseDedupeKey =
        rawPulseDedupeKey &&
        (!fromCollection ||
          (item.bvid && extractPorterBvid(rawPulseDedupeKey) === item.bvid))
          ? rawPulseDedupeKey
          : '';
      const pulseSourceId =
        typeof opts.pulseSourceId === 'string' ? redactSecrets(opts.pulseSourceId.trim()).slice(0, 80) : '';
      const triageRoute = typeof opts.triageRoute === 'string' ? opts.triageRoute.trim() : '';
      const seasonId = typeof opts.seasonId === 'string' ? opts.seasonId.trim() : '';
      const seasonTitle = typeof opts.seasonTitle === 'string' ? opts.seasonTitle.trim() : '';
      const ownerMid = typeof opts.ownerMid === 'string' ? opts.ownerMid.trim() : '';
      const jobBvid = item.bvid || (candidates.length === 1 && typeof opts.bvid === 'string' ? opts.bvid.trim() : '');
      const jobSourceUrl =
        item.sourceUrl ||
        (candidates.length === 1 && typeof opts.sourceUrl === 'string' ? opts.sourceUrl.trim() : '') ||
        (jobBvid ? `https://www.bilibili.com/video/${jobBvid}` : '');
      const job = {
        id: `job-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        adapter: adapter.id,
        mediaType: item.mediaType || adapter.mediaType,
        dedupeKey: item.dedupeKey,
        bvid: jobBvid,
        cid: item.cid || '',
        title: item.title || opts.title || jobBvid || item.dedupeKey,
        creator: item.creator || expanded.creator || opts.creator || '',
        series: item.series || expanded.sourceTitle || seasonTitle || opts.series || '',
        sourceUrl: jobSourceUrl,
        publishedAt: item.publishedAt || '',
        targetSubdir,
        status: initialStatus,
        origin: opts.origin || 'manual',
        ...(opts.inboxRequestKey ? { inboxRequestKey: opts.inboxRequestKey } : {}),
        ...(sourceMessageId && fromCollection ? { parentPulseMessageId: sourceMessageId } : {}),
        ...(sourceMessageId && !fromCollection ? { pulseMessageId: sourceMessageId } : {}),
        ...(pulseDedupeKey ? { pulseDedupeKey } : {}),
        ...(pulseSourceId ? { pulseSourceId } : {}),
        ...(triageRoute ? { triageRoute } : {}),
        ...(triageDegraded ? { triageDegraded: true, pulseMailbox } : {}),
        ...(triageDegraded && item.detectedSeason ? { detectedSeason: item.detectedSeason } : {}),
        ...(seasonId ? { seasonId } : {}),
        ...(seasonTitle ? { seasonTitle } : {}),
        ...(ownerMid ? { ownerMid } : {}),
        retries: 0,
        errorCode: '',
        lastError: '',
        stagingDir: '',
        resolvedWriteRoot: '',
        usedFallbackRoot: false,
        fallbackReason: '',
        createdAt: now,
        updatedAt: now,
        archivedFiles: [],
        quality: null,
      };
      items.push(job);
      activeKeys.add(job.dedupeKey);
      queuedJobs.push(job);
    }

    if (queuedJobs.length) saveJobs(items, dataDir);
    baseline?.save();
  });

  if (queuedJobs.length > 0 && initialStatus === 'awaiting_approval' && cfg.pulseBridge?.notifyOnApproval) {
    pushPulseReceipt(
      {
        title: `哈基搬运工有 ${queuedJobs.length} 项任务等待人工放行`,
        summary: `来源：${expanded.sourceTitle || opts.input}，请在哈基搬运工面板确认放行。`,
        body: queuedJobs
          .slice(0, 6)
          .map((j) => `- ${j.title}（${j.bvid || j.dedupeKey}）`)
          .join('\n'),
        dedupeKey: `porter:approval:${Date.now()}:${queuedJobs.length}`,
        severity: 'warning',
      },
      { pulseDataDir: opts.pulseDataDir, enabled: cfg.pulseBridge?.enabled !== false }
    );
  }

  return {
    dryRun: false,
    adapter: adapter.id,
    sourceTitle: expanded.sourceTitle,
    creator: expanded.creator,
    totalFound: candidates.length,
    queued: queuedJobs.length,
    skippedAdopted,
    skippedDuplicate,
    status: initialStatus,
    jobs: queuedJobs.slice(0, 20),
  };
}

/**
 * 安全消费合集历史全集回补派单（来自 agy-pulse v0.5.0 series-upgrade）：
 * 不静默丢弃、不误按单视频 URL 喂给 BBDown，也不直接触发失控全集下载；
 * 官方合集与旧版列表分开去重，均只落盘为 awaiting_approval 待办任务。
 * @param {object} payload
 * @param {{ dataDir?: string, pulseDataDir?: string }} [opts]
 */
export async function enqueueSeasonBackfillJob(payload, opts = {}) {
  const dataDir = getDataDir(opts.dataDir);
  const cfg = readConfig(dataDir);
  // 不用 kind 提示强制改写 URL 的 type。请求、ID、去重键必须指向同一来源。
  const { adapter, parsed } = resolveAdapterForInput(payload.input, { adapter: payload.adapter || 'bilibili' });
  const { kind, mid: ownerMid, targetId: seasonId, sourceKey: dedupeKey } = parsed;
  if (!['season', 'series'].includes(kind) || (payload.kind && payload.kind !== kind) ||
      !/^[1-9]\d{0,19}$/.test(ownerMid) || !/^[1-9]\d{0,19}$/.test(seasonId) ||
      (payload.ownerMid && String(payload.ownerMid) !== ownerMid) ||
      (payload.seasonId && String(payload.seasonId) !== seasonId) ||
      (payload.dedupeKey && payload.dedupeKey !== dedupeKey)) {
    throw new PublicError('历史回补派单与合集或视频列表归属不符。', 'INVALID_SEASON_BACKFILL');
  }
  const seasonTitle = payload.seasonTitle || payload.series || payload.title || `合集_${seasonId}`;
  const creator = payload.creator || '';
  const targetSubdir = payload.targetSubdir
    ? sanitizeRelativeSubdir(payload.targetSubdir)
    : buildDefaultTargetSubdir(cfg, { creator, series: seasonTitle }, { creator, sourceTitle: seasonTitle });

  let createdJob = null;
  let skippedDuplicate = 0;

  await withStoreLock(dataDir, () => {
    const jobsStore = readJobs(dataDir);
    const items = [...jobsStore.items];
    const exists = items.find((j) => j.dedupeKey === dedupeKey &&
      (j.status !== 'cancelled' || (opts.inboxRequestKey && j.inboxRequestKey === opts.inboxRequestKey)));
    if (exists) {
      skippedDuplicate = 1;
      return;
    }
    const now = formatLocalIso();
    createdJob = {
      id: `job-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      adapter: adapter.id,
      mediaType: 'collection',
      kind,
      backfillHistory: true,
      dedupeKey,
      bvid: '',
      cid: '',
      seasonId,
      seasonTitle,
      ownerMid,
      title: payload.title || seasonTitle || `合集历史全集回补 (${seasonId})`,
      creator,
      series: payload.series || seasonTitle,
      sourceUrl: parsed.canonicalUrl,
      publishedAt: '',
      targetSubdir,
      status: 'awaiting_approval',
      origin: payload.origin || 'agy-pulse:series-upgrade',
      ...(opts.inboxRequestKey ? { inboxRequestKey: opts.inboxRequestKey } : {}),
      pulseMessageId: payload.pulseMessageId || '',
      ...(payload.pulseDedupeKey ? { pulseDedupeKey: payload.pulseDedupeKey } : {}),
      ...(payload.pulseSourceId ? { pulseSourceId: payload.pulseSourceId } : {}),
      triageRoute: payload.triageRoute || 'series_upgrade',
      retries: 0,
      errorCode: '',
      lastError: '',
      stagingDir: '',
      resolvedWriteRoot: '',
      usedFallbackRoot: false,
      fallbackReason: '',
      createdAt: now,
      updatedAt: now,
      archivedFiles: [],
      quality: null,
    };
    items.push(createdJob);
    saveJobs(items, dataDir);
  });

  if (createdJob && cfg.pulseBridge?.notifyOnApproval) {
    pushPulseReceipt(
      {
        title: `哈基搬运工收到合集历史回补待办（待人工放行）`,
        summary: `合集《${seasonTitle}》（seasonId=${seasonId}）已进入待放行列表，确认后将按本地存量自动跳过老集并展开缺集。`,
        body: [
          `- 合集：${seasonTitle}`,
          `- UP 主：${creator || ownerMid || '未知'}`,
          `- 目标目录：${targetSubdir}`,
          `- 安全保护：已拦截直接失控全集下载，请在哈基搬运工确认放行后再展开补缺。`,
        ].join('\n'),
        dedupeKey: `porter:season-backfill:${dedupeKey}:${Date.now()}`,
        severity: 'warning',
      },
      { pulseDataDir: opts.pulseDataDir, enabled: cfg.pulseBridge?.enabled !== false }
    );
  }

  return {
    dryRun: false,
    adapter: adapter.id,
    kind,
    backfillHistory: true,
    queued: createdJob ? 1 : 0,
    skippedAdopted: 0,
    skippedDuplicate,
    status: 'awaiting_approval',
    jobs: createdJob ? [createdJob] : [],
  };
}

/**
 * 消费 ~/.agy-porter/inbox/*.json 外部派单（如哈基信使投递的单期、连载首期与合集历史回补派单）。
 * @param {{ dataDir?: string, pulseDataDir?: string, fetchImpl?: Function }} [opts]
 */
export async function consumeInbox(opts = {}) {
  const dataDir = getDataDir(opts.dataDir);
  const requests = drainInboxRequests({ dataDir });
  let ingested = 0;
  let backfillQueued = 0;
  let skipped = 0;
  let mailboxMismatchCount = 0;
  const errors = [];

  for (const { payload, inboxRequestKey, acknowledge } of requests) {
    // 先核对发件方摘要，错信箱连详情和凭据都不读，不确认原单，继续检查下一件。
    // 无摘要的旧单只能在首次消费时绑定当前目录。
    if (payload.pulseMailbox && payload.pulseMailbox !== pulseMailboxKey(opts.pulseDataDir)) {
      mailboxMismatchCount++;
      errors.push('信使信箱不匹配，保留降级派单待原信箱处理。');
      continue;
    }
    try {
      const isSeasonBackfill = payload.backfillHistory === true || payload.origin === 'agy-pulse:series-upgrade';

      if (isSeasonBackfill) {
        const res = await enqueueSeasonBackfillJob(payload, {
          dataDir,
          inboxRequestKey,
          pulseDataDir: opts.pulseDataDir,
        });
        ingested += res.queued;
        backfillQueued += res.queued;
        skipped += res.skippedAdopted + res.skippedDuplicate;
      } else {
        const res = await enqueueInput({
          input: payload.input,
          inboxRequestKey,
          adapter: payload.adapter || undefined,
          kind: payload.kind || undefined,
          targetSubdir: payload.targetSubdir || undefined,
          series: payload.series || undefined,
          creator: payload.creator || undefined,
          title: payload.title || undefined,
          autoApprove: payload.autoApprove,
          origin: payload.origin || 'agy-pulse',
          bvid: payload.bvid || undefined,
          sourceUrl: payload.sourceUrl || undefined,
          pulseMessageId: payload.pulseMessageId || undefined,
          pulseDedupeKey: payload.pulseDedupeKey || undefined,
          pulseSourceId: payload.pulseSourceId || undefined,
          triageRoute: payload.triageRoute || undefined,
          triageDegraded: payload.triageDegraded === true,
          seasonId: payload.seasonId || undefined,
          seasonTitle: payload.seasonTitle || undefined,
          ownerMid: payload.ownerMid || undefined,
          dataDir,
          pulseDataDir: opts.pulseDataDir,
          fetchImpl: opts.fetchImpl,
        });
        if (!res.queued && !res.skippedAdopted && !res.skippedDuplicate) {
          throw new PublicError('未展开有效任务，保留派单待重试。', 'EMPTY_INBOX_RESULT');
        }
        ingested += res.queued;
        skipped += res.skippedAdopted + res.skippedDuplicate;
      }
      acknowledge();
    } catch (err) {
      const detail = err instanceof PublicError ? redactSecrets(err.message) : '处理派单失败，已保留待重试。';
      errors.push(`${payload.bvid || inboxRequestKey.slice(0, 12)}: ${detail}`);
    }
  }
  return { processedRequests: requests.length - mailboxMismatchCount, ingested, backfillQueued, skipped, errors,
    ...(mailboxMismatchCount ? { mailboxMismatchCount } : {}) };
}

/**
 * 批量审批 awaiting_approval 任务转入 pending，或审批全部待放行项。
 * @param {{ jobIds?: string[], all?: boolean, dataDir?: string, pulseDataDir?: string }} [opts]
 */
export async function approveJobs(opts = {}) {
  const dataDir = getDataDir(opts.dataDir);
  const idSet = new Set(Array.isArray(opts.jobIds) ? opts.jobIds : []);
  let approved = 0;

  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const now = formatLocalIso();
    for (const job of jobs) {
      if (job.status !== 'awaiting_approval') continue;
      if (opts.all || idSet.has(job.id)) {
        job.status = 'pending';
        job.updatedAt = now;
        approved++;
      }
    }
    saveJobs(jobs, dataDir);
  });

  return { approved };
}

/**
 * 重试失败任务（重置为 pending 并清空上次错误）。
 * @param {{ jobIds?: string[], all?: boolean, dataDir?: string }} [opts]
 */
export async function retryFailedJobs(opts = {}) {
  const dataDir = getDataDir(opts.dataDir);
  const idSet = new Set(Array.isArray(opts.jobIds) ? opts.jobIds : []);
  let retried = 0;

  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const now = formatLocalIso();
    for (const job of jobs) {
      if (job.status !== 'failed') continue;
      if (opts.all || idSet.has(job.id)) {
        job.status = 'pending';
        job.retries = 0;
        delete job.pendingReceipt;
        if (job.errorCode !== 'FILE_CONFLICT') job.stagingDir = '';
        job.errorCode = '';
        job.lastError = '';
        job.updatedAt = now;
        retried++;
      }
    }
    saveJobs(jobs, dataDir);
  });

  return { retried };
}

/**
 * 取消排队中或待放行的任务。
 * @param {{ jobIds: string[], dataDir?: string }} opts
 */
export async function cancelJobs(opts) {
  const dataDir = getDataDir(opts.dataDir);
  const idSet = new Set(Array.isArray(opts.jobIds) ? opts.jobIds : []);
  let cancelled = 0;

  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const now = formatLocalIso();
    for (const job of jobs) {
      if (!idSet.has(job.id)) continue;
      if (['pending', 'awaiting_approval', 'failed'].includes(job.status)) {
        job.status = 'cancelled';
        delete job.pendingReceipt;
        job.updatedAt = now;
        cancelled++;
      }
    }
    saveJobs(jobs, dataDir);
  });

  return { cancelled };
}

/**
 * 管理固定追更订阅源（add / remove / list / sync）。
 */
export async function addSourceRule(rule, dataDirOverride) {
  const dataDir = getDataDir(dataDirOverride);
  const { adapter, parsed } = resolveAdapterForInput(rule.input, {
    adapter: rule.adapter,
    kind: rule.kind,
    keyword: rule.keyword,
  });
  const targetSubdir = rule.targetSubdir ? sanitizeRelativeSubdir(rule.targetSubdir) : '';

  return withStoreLock(dataDir, () => {
    const cfg = readConfig(dataDir);
    const exists = cfg.sources.find((s) => s.sourceKey === parsed.sourceKey);
    if (exists) {
      throw new PublicError(`该追更源已在清单中：${exists.label || exists.sourceKey}`, 'DUPLICATE_SOURCE');
    }
    const entry = {
      id: `src-${crypto.randomBytes(4).toString('hex')}`,
      adapter: adapter.id,
      kind: parsed.kind,
      sourceKey: parsed.sourceKey,
      input: parsed.canonicalUrl,
      keyword: parsed.keyword || '',
      label: String(rule.label || parsed.sourceKey).trim().slice(0, 80),
      targetSubdir,
      mode: ['fill-missing', 'latest-n', 'new-only'].includes(rule.mode) ? rule.mode : 'fill-missing',
      autoApprove: rule.autoApprove !== false,
      enabled: rule.enabled !== false,
      createdAt: formatLocalIso(),
    };
    const nextCfg = saveConfig({ sources: [...cfg.sources, entry] }, dataDir);
    return { source: entry, total: nextCfg.sources.length };
  });
}

export async function removeSourceRule(sourceId, dataDirOverride) {
  const dataDir = getDataDir(dataDirOverride);
  return withStoreLock(dataDir, () => {
    const cfg = readConfig(dataDir);
    const next = cfg.sources.filter((s) => s.id !== sourceId && s.sourceKey !== sourceId);
    if (next.length === cfg.sources.length) {
      throw new PublicError('未找到要移除的追更源。', 'SOURCE_NOT_FOUND');
    }
    saveConfig({ sources: next }, dataDir);
    return { removed: true, remaining: next.length };
  });
}

export async function recoverStaleJobs(dataDirOverride) {
  const dataDir = ensureStore(dataDirOverride);
  let recovered = 0;
  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const now = formatLocalIso();
    for (const job of jobs) {
      if (['downloading', 'verifying', 'archiving'].includes(job.status)) {
        if (isPidAlive(job.workerPid)) continue;
        delete job.workerPid;
        job.status = 'pending';
        job.lastError = '检测到上次搬运中途中断，已自动重新排队。';
        job.updatedAt = now;
        recovered++;
      }
    }
    if (recovered > 0) saveJobs(jobs, dataDir);
  });
  return { recovered };
}

async function pauseJobBackToPending(dataDir, jobId, info = {}) {
  const now = formatLocalIso();
  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const target = jobs.find((j) => j.id === jobId);
    if (target) {
      target.status = 'pending';
      delete target.workerPid;
      target.errorCode = info.errorCode || 'INSUFFICIENT_DISK_SPACE';
      target.lastError = String(info.message || '').slice(0, 400);
      if (Object.hasOwn(info, 'stagingDir')) target.stagingDir = info.stagingDir || '';
      target.updatedAt = now;
      saveJobs(jobs, dataDir);
    }
    saveState(
      {
        workerPid: process.pid,
        workerHeartbeatAt: now,
        pausedReason: info.reason || 'all_disks_low',
        pausedAt: now,
      },
      dataDir
    );
  });
}

/**
 * 取出并执行下一条 pending 任务（预检全盘写入池 → 下载 → 校验 → 复检/自动溢流 → 原子跨盘移入目标库 → 写入索引与去重账本）。
 * 一旦命中全盘余量告急，立即安全暂停并保持任务在 pending 待恢复态（绝不标为永久 failed），同时按 24h 节流向信使告警。
 * 漫长的下载过程在锁外执行，绝不阻塞面板与 MCP 交互。
 * @param {{
 *   dataDir?: string,
 *   pulseDataDir?: string,
 *   signal?: AbortSignal,
 *   execToolImpl?: Function,
 *   probeImpl?: Function,
 *   toolsOverride?: object,
 *   fetchImpl?: Function,
 *   getFreeSpaceBytes?: Function,
 *   alertCooldownMs?: number,
 *   nowFn?: () => number
 * }} [opts]
 */
export async function processNextJob(opts = {}) {
  const dataDir = ensureStore(opts.dataDir);
  const cfg = readConfig(dataDir);
  const primaryWriteRoot = resolvePrimaryWriteRoot(cfg);

  if (!primaryWriteRoot) {
    throw new PublicError(
      '尚未配置新文件落盘根目录 writeRoot，请先在设置中配置目标库目录后再执行搬运。',
      'NO_WRITE_ROOT'
    );
  }
  assertSafeDirPath(primaryWriteRoot, 'writeRoot 必须是完整绝对路径。');

  // 检查限速冷却窗口
  const currentState = readState(dataDir);
  if (currentState.cooldownUntil && Date.parse(currentState.cooldownUntil) > Date.now()) {
    return { processed: false, reason: 'cooldown', cooldownUntil: currentState.cooldownUntil };
  }

  const mailbox = opts.pendingReceipt?.mailbox ?? pulseMailboxKey(opts.pulseDataDir);
  let wrongMailbox = false;
  let secrets;
  let claimed = null;
  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    // inbox 单独入队后可能换进程执行。只跳过异信箱的降级单，仍检查后续任务。
    const target = jobs.find((j) => {
      if (j.status !== 'pending') return false;
      if (!j.pulseMailbox || j.pulseMailbox === mailbox) return true;
      wrongMailbox = true;
      return false;
    });
    if (!target) return;
    secrets = readSecrets(dataDir);
    target.status = 'downloading';
    target.workerPid = process.pid;
    target.updatedAt = formatLocalIso();
    claimed = { ...target };
    saveJobs(jobs, dataDir);
    saveState({ workerPid: process.pid, workerHeartbeatAt: formatLocalIso() }, dataDir);
  });

  if (!claimed) {
    if (wrongMailbox) return { processed: false, paused: true, pausedReason: 'pulse_mailbox_mismatch' };
    return { processed: false, reason: 'idle' };
  }

  const adapter = getAdapterById(claimed.adapter);
  if (!adapter) {
    const errMsg = `未知适配器：${claimed.adapter}`;
    await markJobFailed(dataDir, claimed.id, errMsg, false, cfg, {
      errorCode: 'UNKNOWN_ADAPTER',
      pendingReceipt: opts.pendingReceipt,
    });
    return {
      processed: true,
      status: 'failed',
      errorCode: 'UNKNOWN_ADAPTER',
      ...detectedFields(claimed),
      jobId: claimed.id,
      bvid: claimed.bvid || '',
      dedupeKey: claimed.dedupeKey || '',
      sourceUrl: claimed.sourceUrl || '',
      pulseMessageId: claimed.pulseMessageId || '',
      ...(claimed.parentPulseMessageId ? { parentPulseMessageId: claimed.parentPulseMessageId } : {}),
      pulseDedupeKey: claimed.pulseDedupeKey || '',
      pulseSourceId: claimed.pulseSourceId || '',
      title: claimed.title || '',
      resolvedWriteRoot: claimed.resolvedWriteRoot || '',
      usedFallbackRoot: Boolean(claimed.usedFallbackRoot),
      error: errMsg,
    };
  }

  const stagingRoot = path.join(dataDir, 'staging');
  const stagingDir = path.join(stagingRoot, claimed.id);
  let stagingPrepared = false;
  let preserveStaging = false;

  try {
    // 只复用本任务留下的专属目录，不跟随账本中的任意路径或链接。
    if (path.dirname(stagingDir) !== stagingRoot || path.basename(stagingDir) !== claimed.id ||
        fs.lstatSync(stagingRoot).isSymbolicLink() ||
        fs.lstatSync(stagingDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new PublicError('暂存目录归属异常，已停止搬运。', 'PATH_ESCAPE');
    }
    const resumeStaging = claimed.stagingDir === stagingDir &&
      fs.lstatSync(stagingDir, { throwIfNoEntry: false })?.isDirectory() &&
      fs.readdirSync(stagingDir, { withFileTypes: true }).some((e) => e.isFile() && !e.name.startsWith('.'));

    // 门禁 1：下载前预检全盘写入池（全部配置写入盘低于预警线时立即安全暂停、保持 pending 不标 failed、不白下流量）
    const preCheck = await resolveWriteRootWithSpaceCheck(cfg, {
      requiredBytes: 0,
      getFreeSpaceBytes: opts.getFreeSpaceBytes,
    });
    if (!preCheck.ok || preCheck.allDisksLow) {
      await pauseJobBackToPending(dataDir, claimed.id, {
        reason: 'all_disks_low',
        errorCode: 'INSUFFICIENT_DISK_SPACE',
        message: preCheck.message,
        stagingDir: resumeStaging ? stagingDir : '',
      });
      const diskAlert = await notifyAllDisksLow(dataDir, cfg, preCheck, {
        pulseDataDir: opts.pulseDataDir,
        stage: 'pre-fetch',
        job: claimed,
        stagingPreserved: Boolean(resumeStaging),
        stagingDir: resumeStaging ? stagingDir : '',
        alertCooldownMs: opts.alertCooldownMs,
        nowFn: opts.nowFn,
      });
      return {
        processed: false,
        paused: true,
        pausedReason: 'all_disks_low',
        status: 'paused',
        errorCode: 'INSUFFICIENT_DISK_SPACE',
        allDisksLow: Boolean(preCheck.allDisksLow || !preCheck.ok),
        haltBatch: true,
        stagingPreserved: Boolean(resumeStaging),
        stagingDir: resumeStaging ? stagingDir : '',
        jobId: claimed.id,
        bvid: claimed.bvid || '',
        dedupeKey: claimed.dedupeKey || '',
        sourceUrl: claimed.sourceUrl || '',
        pulseMessageId: claimed.pulseMessageId || '',
        pulseDedupeKey: claimed.pulseDedupeKey || '',
        pulseSourceId: claimed.pulseSourceId || '',
        title: claimed.title,
        resolvedWriteRoot: '',
        usedFallbackRoot: false,
        error: preCheck.message,
        diskCheck: preCheck,
        diskAlert,
      };
    }

    // 写入盘池健康：如先前处于全盘低空间告警冷却态，自动清除以便下次再跌破时及时预警
    await clearDiskAlertIfRecovered(dataDir, { nowFn: opts.nowFn });

    // 安全防线：合集历史回补待办任务放行后绝不直接喂给 BBDown，而是安全展开缺集并按存量去重拆单
    if (['season', 'series'].includes(claimed.kind) || claimed.mediaType === 'collection') {
      const kind = claimed.kind || 'season';
      const { parsed } = resolveAdapterForInput(claimed.sourceUrl, { adapter: claimed.adapter });
      if (parsed.kind !== kind || !['season', 'series'].includes(kind) ||
          (claimed.ownerMid && parsed.mid !== String(claimed.ownerMid)) ||
          (claimed.seasonId && parsed.targetId !== String(claimed.seasonId)) ||
          (claimed.dedupeKey && parsed.sourceKey !== claimed.dedupeKey)) {
        throw new PublicError('历史回补待办的来源已变更，已停止展开。', 'INVALID_SEASON_BACKFILL');
      }
      const expandRes = await enqueueInput({
        input: claimed.sourceUrl,
        adapter: claimed.adapter,
        kind,
        targetSubdir: claimed.targetSubdir || undefined,
        mode: 'fill-missing',
        autoApprove: true,
        origin: claimed.origin || 'agy-pulse:series-upgrade',
        pulseMessageId: claimed.pulseMessageId || undefined,
        pulseSourceId: claimed.pulseSourceId || undefined,
        triageRoute: claimed.triageRoute || 'series_upgrade',
        seasonId: claimed.seasonId || undefined,
        seasonTitle: claimed.seasonTitle || claimed.series || undefined,
        ownerMid: claimed.ownerMid || undefined,
        dataDir,
        pulseDataDir: opts.pulseDataDir,
        fetchImpl: opts.fetchImpl,
      });
      const now = formatLocalIso();
      await withStoreLock(dataDir, () => {
        const jobs = readJobs(dataDir).items;
        const target = jobs.find((j) => j.id === claimed.id);
        if (target) {
          target.status = 'done';
          delete target.workerPid;
          target.errorCode = '';
          target.lastError = '';
          target.updatedAt = now;
          target.completedAt = now;
          target.expandedSummary = {
            totalFound: expandRes.totalFound,
            queued: expandRes.queued,
            skippedAdopted: expandRes.skippedAdopted,
            skippedDuplicate: expandRes.skippedDuplicate,
          };
          saveJobs(jobs, dataDir);
        }
        saveState({ lastRunAt: now, workerHeartbeatAt: now, pausedReason: '', pausedAt: '' }, dataDir);
      });
      return {
        processed: true,
        status: 'expanded',
        kind,
        jobId: claimed.id,
        dedupeKey: claimed.dedupeKey || '',
        sourceUrl: claimed.sourceUrl || '',
        pulseMessageId: claimed.pulseMessageId || '',
        pulseDedupeKey: claimed.pulseDedupeKey || '',
        pulseSourceId: claimed.pulseSourceId || '',
        title: claimed.title,
        expanded: expandRes,
      };
    }

    // 1. 已下载的产物直接进入相同的校验与实际大小复检。
    if (!resumeStaging) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.mkdirSync(stagingDir, { recursive: true });
      stagingPrepared = true;
      await adapter.fetch(claimed, stagingDir, {
        config: cfg,
        secrets,
        signal: opts.signal,
        execToolImpl: opts.execToolImpl,
        toolsOverride: opts.toolsOverride,
      });
    }

    // 2. 校验与质量探测
    await updateJobStatus(dataDir, claimed.id, 'verifying');
    const verified = await adapter.verify(claimed, stagingDir, {
      config: cfg,
      probeImpl: opts.probeImpl,
      toolsOverride: opts.toolsOverride,
    });
    stagingPrepared = true;

    // 门禁 2：入库移入前复检（校验 freeBytes >= minFreeSpaceBytes + artifactBytes，主盘不足自动按序溢流至备用盘）
    const artifactBytes = verified.artifacts.reduce((sum, art) => sum + (Number(art.sizeBytes) || 0), 0);
    const postCheck = await resolveWriteRootWithSpaceCheck(cfg, {
      requiredBytes: artifactBytes,
      getFreeSpaceBytes: opts.getFreeSpaceBytes,
    });
    if (!postCheck.ok || postCheck.allDisksLow) {
      preserveStaging = true;
      const errMsg = `${postCheck.message}（本次产物已完整保留在暂存区：${stagingDir}）`;
      await pauseJobBackToPending(dataDir, claimed.id, {
        reason: 'all_disks_low',
        errorCode: 'INSUFFICIENT_DISK_SPACE',
        message: errMsg,
        stagingDir,
      });
      const diskAlert = await notifyAllDisksLow(dataDir, cfg, postCheck, {
        pulseDataDir: opts.pulseDataDir,
        stage: 'pre-archive',
        job: claimed,
        stagingPreserved: true,
        stagingDir,
        alertCooldownMs: opts.alertCooldownMs,
        nowFn: opts.nowFn,
      });
      return {
        processed: false,
        paused: true,
        pausedReason: 'all_disks_low',
        status: 'paused',
        errorCode: 'INSUFFICIENT_DISK_SPACE',
        allDisksLow: Boolean(postCheck.allDisksLow || !postCheck.ok),
        haltBatch: true,
        stagingPreserved: true,
        stagingDir,
        jobId: claimed.id,
        bvid: verified.bvid || claimed.bvid || '',
        dedupeKey: claimed.dedupeKey || (verified.bvid ? `bilibili:video:${verified.bvid}` : ''),
        sourceUrl: claimed.sourceUrl || (verified.bvid ? `https://www.bilibili.com/video/${verified.bvid}` : ''),
        pulseMessageId: claimed.pulseMessageId || '',
        pulseDedupeKey: claimed.pulseDedupeKey || '',
        pulseSourceId: claimed.pulseSourceId || '',
        title: claimed.title,
        resolvedWriteRoot: '',
        usedFallbackRoot: false,
        error: errMsg,
        diskCheck: postCheck,
        diskAlert,
      };
    }

    const activeWriteRoot = postCheck.resolvedWriteRoot;

    // 3. 原子跨盘移入最终选定目标库（主盘或自动溢流备用盘）
    await updateJobStatus(dataDir, claimed.id, 'archiving');
    const targetDir = claimed.targetSubdir
      ? assertWithinRoot(activeWriteRoot, path.join(activeWriteRoot, claimed.targetSubdir))
      : activeWriteRoot;
    fs.mkdirSync(targetDir, { recursive: true });
    const realWriteRoot = fs.realpathSync(activeWriteRoot);
    const realTargetDir = fs.realpathSync(targetDir);
    const relReal = path.relative(realWriteRoot, realTargetDir);
    if (relReal === '..' || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
      throw new PublicError('目标子目录存在越界符号链接，已拦截入库。', 'PATH_ESCAPE');
    }

    // 跨盘识别系列目录既有编号风格并自动续号（无编号目录返回 ''，且绝不改动原标题中合法符号）
    const explicitPrefix =
      typeof claimed.episodePrefix === 'string' && /^\d{1,4}[._]$/.test(claimed.episodePrefix)
        ? claimed.episodePrefix
        : '';
    const autoPrefix =
      !explicitPrefix && claimed.targetSubdir
        ? resolveSeriesSequencePrefix(
            collectAdoptRoots({ ...cfg, writeRoot: activeWriteRoot }),
            claimed.targetSubdir
          )
        : '';
    const resolvedPrefix = explicitPrefix || autoPrefix;

    // 按 Windows 安全路径预算（含 .porter.tmp 后缀）动态计算文件名长度上限，确保视频与 .xml 保持同名并保留扩展名
    const maxNameBudget = Math.max(48, Math.min(180, 240 - targetDir.length - 1 - 28));
    const plannedMoves = [];
    for (const art of verified.artifacts) {
      const prefixedName = applyEpisodePrefix(art.name, resolvedPrefix);
      const safeName = sanitizeMediaFilename(prefixedName, {
        maxLength: maxNameBudget,
        fallback: `${claimed.bvid || claimed.id}${art.ext}`,
      });
      const destPath = assertWithinRoot(activeWriteRoot, path.join(targetDir, safeName));
      const existingStat = fs.lstatSync(destPath, { throwIfNoEntry: false });
      if (existingStat) {
        if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
          throw new PublicError(`目标位置存在异常链接或目录，已拦截写入：${safeName}`, 'PATH_ESCAPE');
        }
        const sameContent = existingStat.size === art.sizeBytes && computeSha256Sample(art.fullPath) === computeSha256Sample(destPath);
        if (!sameContent) {
          throw new PublicError(`目标库已存在同名且内容不同的文件，已保护原文件不覆盖：${safeName}`, 'FILE_CONFLICT');
        }
      }
      plannedMoves.push({ art, safeName, destPath });
    }

    const movedFiles = [];
    for (const { art, safeName, destPath } of plannedMoves) {
      const res = moveFileSafely(art.fullPath, destPath);
      movedFiles.push({
        kind: art.kind,
        name: safeName,
        path: res.destPath,
        relativePath: path.relative(activeWriteRoot, res.destPath).replace(/\\/g, '/'),
        sizeBytes: art.sizeBytes,
        sha256: computeSha256Sample(res.destPath),
      });
    }

    const now = formatLocalIso();
    const primaryFile = movedFiles.find((f) => f.kind === 'video') || movedFiles[0];

    // 4. done 与待补标记同一次落盘。后续记账异常单列，不能让已入库媒体重下。
    const warnings = [];
    await withStoreLock(dataDir, () => {
      const jobs = readJobs(dataDir).items;
      const target = jobs.find((j) => j.id === claimed.id);
      if (target) {
        target.status = 'done';
        delete target.workerPid;
        if (opts.pendingReceipt) target.pendingReceipt = opts.pendingReceipt;
        target.bvid = verified.bvid || target.bvid;
        target.cid = verified.cid || target.cid;
        target.quality = verified.quality || null;
        target.archivedFiles = movedFiles;
        target.resolvedWriteRoot = activeWriteRoot;
        target.usedFallbackRoot = Boolean(postCheck.usedFallbackRoot);
        target.fallbackReason = postCheck.fallbackReason || '';
        target.errorCode = '';
        target.lastError = '';
        target.stagingDir = '';
        target.updatedAt = now;
        target.completedAt = now;
      }
      saveJobs(jobs, dataDir);

      try {
        const adopted = readAdopted(dataDir).entries;
        adopted[claimed.dedupeKey] = {
          dedupeKey: claimed.dedupeKey,
          platform: claimed.adapter,
          bvid: verified.bvid || claimed.bvid,
          cids: verified.cid ? [verified.cid] : [],
          titleHint: claimed.title,
          hasDanmaku: Boolean(verified.hasDanmaku),
          seriesLabel: claimed.targetSubdir || '.',
          primaryFilePath: primaryFile?.path || '',
          resolvedWriteRoot: activeWriteRoot,
          usedFallbackRoot: Boolean(postCheck.usedFallbackRoot),
          files: movedFiles.map((f) => ({
            filePath: f.path,
            kind: f.kind,
            sizeBytes: f.sizeBytes,
          })),
          origin: 'downloaded',
          adoptedAt: now,
          lastSeenAt: now,
        };
        saveAdopted(adopted, dataDir);
      } catch {
        warnings.push('已入库，但认领账本未更新。');
      }

      try {
        upsertSeriesIndex(
          claimed.targetSubdir || claimed.series || 'default',
          {
            schemaVersion: 1,
            mediaType: claimed.mediaType,
            sourcePlatform: claimed.adapter,
            sourceId: verified.bvid || claimed.bvid || claimed.dedupeKey,
            dedupeKey: claimed.dedupeKey,
            bvid: verified.bvid || claimed.bvid,
            cid: verified.cid || claimed.cid,
            title: claimed.title,
            creator: claimed.creator,
            series: claimed.series,
            sourceUrl: claimed.sourceUrl,
            publishedAt: claimed.publishedAt,
            fetchedAt: now,
            ...(claimed.triageRoute ? { triageRoute: claimed.triageRoute } : {}),
            ...(claimed.seasonId ? { seasonId: claimed.seasonId } : {}),
            ...(claimed.seasonTitle ? { seasonTitle: claimed.seasonTitle } : {}),
            ...(claimed.ownerMid ? { ownerMid: claimed.ownerMid } : {}),
            ...(claimed.pulseMessageId ? { pulseMessageId: claimed.pulseMessageId } : {}),
            ...(claimed.parentPulseMessageId ? { parentPulseMessageId: claimed.parentPulseMessageId } : {}),
            ...(claimed.pulseDedupeKey ? { pulseDedupeKey: claimed.pulseDedupeKey } : {}),
            ...(claimed.pulseSourceId ? { pulseSourceId: claimed.pulseSourceId } : {}),
            resolvedWriteRoot: activeWriteRoot,
            usedFallbackRoot: Boolean(postCheck.usedFallbackRoot),
            fallbackReason: postCheck.fallbackReason || '',
            quality: verified.quality || null,
            files: movedFiles,
          },
          { dataDir, targetDir, writeSidecar: Boolean(cfg.writeSidecarIndex) }
        );
      } catch {
        warnings.push('已入库，但集中索引或同目录索引未更新。');
      }

      try {
        const st = readState(dataDir);
        saveState(
          {
            lastRunAt: now,
            workerHeartbeatAt: now,
            cooldownUntil: '',
            stats: { done: st.stats.done + 1 },
          },
          dataDir
        );
      } catch {
        warnings.push('已入库，但完成统计未更新。');
      }
    });

    const finalBvid = verified.bvid || claimed.bvid || '';
    return {
      processed: true,
      status: 'done',
      ...detectedFields(claimed),
      ...(warnings.length ? { warnings } : {}),
      jobId: claimed.id,
      bvid: finalBvid,
      dedupeKey: claimed.dedupeKey || (finalBvid ? `bilibili:video:${finalBvid}` : ''),
      sourceUrl: claimed.sourceUrl || (finalBvid ? `https://www.bilibili.com/video/${finalBvid}` : ''),
      pulseMessageId: claimed.pulseMessageId || '',
      ...(claimed.parentPulseMessageId ? { parentPulseMessageId: claimed.parentPulseMessageId } : {}),
      pulseDedupeKey: claimed.pulseDedupeKey || '',
      pulseSourceId: claimed.pulseSourceId || '',
      title: claimed.title,
      primaryPath: primaryFile?.path || '',
      archivedFiles: movedFiles,
      resolvedWriteRoot: activeWriteRoot,
      usedFallbackRoot: Boolean(postCheck.usedFallbackRoot),
      fallbackReason: postCheck.fallbackReason || '',
      errorCode: '',
      quality: verified.quality || null,
    };
  } catch (err) {
    const cleanMsg = redactSecrets(err?.message || String(err), cookieSecrets(secrets.bilibiliCookie));
    if (err?.code === 'FILE_CONFLICT') preserveStaging = true;
    const isRateLimited = err?.code === 'RATE_LIMITED';
    await markJobFailed(dataDir, claimed.id, cleanMsg, isRateLimited, cfg, {
      errorCode: err?.code || '',
      pendingReceipt: opts.pendingReceipt,
      ...(preserveStaging ? { stagingDir } : {}),
    });
    return {
      processed: true,
      status: isRateLimited ? 'cooldown' : 'failed',
      ...detectedFields(claimed),
      errorCode: err?.code || '',
      jobId: claimed.id,
      bvid: claimed.bvid || '',
      dedupeKey: claimed.dedupeKey || (claimed.bvid ? `bilibili:video:${claimed.bvid}` : ''),
      sourceUrl: claimed.sourceUrl || (claimed.bvid ? `https://www.bilibili.com/video/${claimed.bvid}` : ''),
      pulseMessageId: claimed.pulseMessageId || '',
      ...(claimed.parentPulseMessageId ? { parentPulseMessageId: claimed.parentPulseMessageId } : {}),
      pulseDedupeKey: claimed.pulseDedupeKey || '',
      pulseSourceId: claimed.pulseSourceId || '',
      title: claimed.title,
      resolvedWriteRoot: claimed.resolvedWriteRoot || '',
      usedFallbackRoot: Boolean(claimed.usedFallbackRoot),
      error: cleanMsg,
    };
  } finally {
    if (stagingPrepared && !preserveStaging) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // 忽略清理异常
      }
    }
  }
}

async function updateJobStatus(dataDir, jobId, status) {
  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const target = jobs.find((j) => j.id === jobId);
    if (target) {
      target.status = status;
      target.updatedAt = formatLocalIso();
      saveJobs(jobs, dataDir);
    }
    saveState({ workerPid: process.pid, workerHeartbeatAt: formatLocalIso() }, dataDir);
  });
}

async function markJobFailed(dataDir, jobId, message, isRateLimited, cfg = readConfig(dataDir), extraPatch = {}) {
  const now = formatLocalIso();
  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const target = jobs.find((j) => j.id === jobId);
    if (target) {
      target.retries = (Number(target.retries) || 0) + 1;
      target.lastError = message.slice(0, 400);
      if (Object.hasOwn(extraPatch, 'errorCode')) target.errorCode = extraPatch.errorCode || '';
      if (Object.hasOwn(extraPatch, 'stagingDir')) target.stagingDir = extraPatch.stagingDir || '';
      target.updatedAt = now;
      target.status = isRateLimited ? 'pending' : 'failed';
      delete target.workerPid;
      if (!isRateLimited && extraPatch.pendingReceipt) target.pendingReceipt = extraPatch.pendingReceipt;
      saveJobs(jobs, dataDir);
    }
    const st = readState(dataDir);
    const patch = {
      lastRunAt: now,
      workerHeartbeatAt: now,
      stats: isRateLimited ? st.stats : { failed: st.stats.failed + 1 },
    };
    if (isRateLimited) {
      const cooldownMs = Math.max(15_000, Number(cfg.worker?.cooldownOnErrorMs) || 30_000);
      patch.cooldownUntil = formatLocalIso(new Date(Date.now() + cooldownMs));
    }
    saveState(patch, dataDir);
  });
}

// 仅从持久任务提取允许回流的四个字段，忽略手工改账时夹带的路径或其它属性。
function detectedFields(job) {
  if (job.triageDegraded !== true || job.parentPulseMessageId) return {};
  const detectedSeason = normalizeDetectedSeason(job.detectedSeason);
  if (!detectedSeason || (job.ownerMid && detectedSeason.mid !== job.ownerMid)) return { triageDegraded: true };
  return { triageDegraded: true, detectedSeason };
}

function toReceiptItem(r) {
  return {
    jobId: r.jobId || r.id || '',
    ...detectedFields(r),
    pulseMessageId: r.pulseMessageId || '',
    ...(r.parentPulseMessageId ? { parentPulseMessageId: r.parentPulseMessageId } : {}),
    pulseDedupeKey: r.pulseDedupeKey || '',
    pulseSourceId: r.pulseSourceId || '',
    bvid: r.bvid || '',
    dedupeKey: r.dedupeKey || (r.bvid ? `bilibili:video:${r.bvid}` : ''),
    sourceUrl: r.sourceUrl || (r.bvid ? `https://www.bilibili.com/video/${r.bvid}` : ''),
    title: r.title || '',
    usedFallbackRoot: Boolean(r.usedFallbackRoot),
    resolvedWriteRoot: r.resolvedWriteRoot || '',
    errorCode: r.errorCode || '',
  };
}

function deliverReceipt(jobs, awaitingApprovalCount, notify, opts) {
  const { dedupeKey, at } = jobs[0].pendingReceipt;
  const done = jobs.filter((j) => j.status === 'done');
  const failed = jobs.filter((j) => j.status === 'failed');
  const fallback = done.filter((j) => j.usedFallbackRoot);
  const payload = {
    dedupeKey,
    succeededItems: done.map(toReceiptItem),
    failedItems: failed.map(toReceiptItem),
    failedCount: failed.length,
    awaitingApprovalCount,
    usedFallbackCount: fallback.length,
  };
  const options = { ...opts, now: at };
  if (!notify) {
    return done.length || payload.failedItems.some((item) => item.detectedSeason)
      ? reconcilePulseReadState(payload, options) : null;
  }
  // 仅因低空间暂停时，由专门的节流告警负责。
  if (!done.length && !failed.some((j) => j.errorCode !== 'INSUFFICIENT_DISK_SPACE')) return null;

  const lines = [
    ...done.slice(0, 8).map((d) => {
      const quality = d.quality?.resolution ? `（${d.quality.resolution}）` : '';
      const hint = d.usedFallbackRoot ? `［主盘余量不足，已自动溢流至备用目录：${d.resolvedWriteRoot}］` : '';
      return `- ✅ ${d.title}${quality}${hint}`;
    }),
    ...failed.slice(0, 5).map((f) => `- ❌ ${f.title}：${f.lastError}`),
  ];
  const fallbackTitle = fallback.length ? `（含 ${fallback.length} 项备用盘溢流）` : '';
  const summary = failed.length
    ? `本批入库 ${done.length} 项，失败 ${failed.length} 项。请查看失败明细后重试。`
    : '已完成本批素材搬运与归档，全部校验通过后落盘至目标库。';
  return pushPulseReceipt({
    ...payload,
    title: `哈基搬运工本批入库 ${done.length} 项${failed.length ? `，失败 ${failed.length} 项` : ''}${fallbackTitle}`,
    summary: summary + (fallback.length ? `其中 ${fallback.length} 项因主盘余量不足已自动溢流至备用目录（${fallback[0].resolvedWriteRoot}）。` : ''),
    body: lines.join('\n'),
    severity: failed.length || fallback.length ? 'warning' : 'info',
  }, options);
}

// 同批只记一个稳定键，不保存回执正文。别的活批次还可能有后续结果，不能抢先发半批。
const activeReceipts = new Set();
async function flushPendingReceipts(dataDir, cfg, pulseDataDir, current, awaitingApprovalCount) {
  const groups = new Map();
  for (const job of readJobs(dataDir).items) {
    const mark = job.pendingReceipt;
    if (!mark?.dedupeKey || !['done', 'failed'].includes(job.status)) continue;
    // 调用方切换了信箱时，不能把旧任务补投给另一个信箱。
    if (mark.mailbox && mark.mailbox !== current.mailbox) continue;
    if (mark.dedupeKey !== current.dedupeKey &&
        (mark.pid === process.pid ? activeReceipts.has(mark.dedupeKey) : isPidAlive(mark.pid))) continue;
    if (!groups.has(mark.dedupeKey)) groups.set(mark.dedupeKey, []);
    groups.get(mark.dedupeKey).push(job);
  }
  if (!groups.size) return null;

  let explicitSecrets;
  try {
    const sec = readSecrets(dataDir);
    explicitSecrets = [...cookieSecrets(sec.bilibiliCookie), sec.bilibiliCookieFile].filter(Boolean);
  } catch {
    // 不能安全脱敏时不发卡，也不丢掉待补标记。
    return { delivered: false, pending: true, reason: 'read-error' };
  }
  const confirmed = new Set();
  let result = null;
  for (const [key, jobs] of groups) {
    const notify = jobs[0].pendingReceipt.notify && cfg.pulseBridge.notifyOnBatchDone;
    const sent = deliverReceipt(jobs, awaitingApprovalCount, notify, { pulseDataDir, explicitSecrets });
    if (key === current.dedupeKey || !result) result = sent;
    const notInstalled = key === current.dedupeKey && sent?.reason === 'pulse-not-installed';
    if (!sent?.reason || ['duplicate', 'empty'].includes(sent.reason) || notInstalled) confirmed.add(key);
  }
  if (confirmed.size) {
    try {
      await withStoreLock(dataDir, () => {
        const jobs = readJobs(dataDir).items;
        for (const job of jobs) {
          if (confirmed.has(job.pendingReceipt?.dedupeKey)) delete job.pendingReceipt;
        }
        saveJobs(jobs, dataDir);
      });
    } catch {
      // 消息与读态已提交，保留原键，下轮先查重再确认。
      return { ...result, pending: true, ackError: 'write-error' };
    }
  }
  return groups.size > confirmed.size ? { ...result, pending: true } : result;
}

/**
 * 顺序消费 inbox 并运行最多 maxJobs 条队列任务，结束后向哈基信使回推聚合回执。
 * 执行前先探测写入盘池：若全部写入盘低于预警线则立即安全暂停（不标 failed、24h 节流信使告警）；
 * 若空间恢复高于阈值则自动清除告警冷却态。
 * @param {{
 *   maxJobs?: number,
 *   dataDir?: string,
 *   pulseDataDir?: string,
 *   signal?: AbortSignal,
 *   execToolImpl?: Function,
 *   probeImpl?: Function,
 *   toolsOverride?: object,
 *   fetchImpl?: Function,
 *   getFreeSpaceBytes?: Function,
 *   alertCooldownMs?: number,
 *   nowFn?: () => number,
 *   skipDelay?: boolean
 * }} [opts]
 */
export async function runQueueBatch(opts = {}) {
  const dataDir = ensureStore(opts.dataDir);
  const cfg = readConfig(dataDir);
  if (cfg.pulseBridge?.enabled === false) return runBatch(opts, dataDir, cfg, null);
  const at = typeof opts.nowFn === 'function' ? Number(opts.nowFn()) : Date.now();
  const mailbox = pulseMailboxKey(opts.pulseDataDir);
  const pendingReceipt = {
    dedupeKey: `porter:batch:${at}:${crypto.randomBytes(8).toString('hex')}`,
    mailbox,
    at,
    pid: process.pid,
    notify: Boolean(cfg.pulseBridge?.notifyOnBatchDone),
  };
  activeReceipts.add(pendingReceipt.dedupeKey);
  try {
    return await runBatch(opts, dataDir, cfg, pendingReceipt);
  } finally {
    activeReceipts.delete(pendingReceipt.dedupeKey);
  }
}

async function runBatch(opts, dataDir, cfg, pendingReceipt) {
  const maxJobs = Number.isInteger(opts.maxJobs) && opts.maxJobs > 0 ? opts.maxJobs : 20;

  const inboxRes = await consumeInbox({
    dataDir,
    pulseDataDir: opts.pulseDataDir,
    fetchImpl: opts.fetchImpl,
  });
  const results = [];
  let halted = false;
  let haltReason = '';
  let paused = false;
  let pausedReason = '';
  let allDisksLow = false;
  let diskCheck = null;
  let diskAlert = null;

  // 执行前检查写入盘池全盘余量总预警线（存在已配置写入盘时生效）
  const primaryWriteRoot = resolvePrimaryWriteRoot(cfg);
  const mailbox = pendingReceipt?.mailbox ?? pulseMailboxKey(opts.pulseDataDir);
  if (inboxRes.mailboxMismatchCount && !readJobs(dataDir).items.some((j) =>
    j.status === 'pending' && (!j.pulseMailbox || j.pulseMailbox === mailbox))) {
    // 只有异信箱派单时，不以此为由触发另一个信箱的余量通知。
    paused = halted = true;
    pausedReason = haltReason = 'pulse_mailbox_mismatch';
  } else if (primaryWriteRoot) {
    const preBatchPool = await inspectWriteRootsSpace(cfg, {
      requiredBytes: 0,
      getFreeSpaceBytes: opts.getFreeSpaceBytes,
    });
    diskCheck = preBatchPool;
    if (preBatchPool.allDisksLow) {
      paused = true;
      pausedReason = 'all_disks_low';
      allDisksLow = true;
      halted = true;
      haltReason = 'all_disks_low';
      const nowIso = formatLocalIso(new Date(typeof opts.nowFn === 'function' ? opts.nowFn() : Date.now()));
      await withStoreLock(dataDir, () => {
        saveState(
          {
            workerPid: process.pid,
            workerHeartbeatAt: nowIso,
            pausedReason: 'all_disks_low',
            pausedAt: nowIso,
          },
          dataDir
        );
      });
      diskAlert = await notifyAllDisksLow(dataDir, cfg, preBatchPool, {
        pulseDataDir: opts.pulseDataDir,
        stage: 'pre-batch',
        alertCooldownMs: opts.alertCooldownMs,
        nowFn: opts.nowFn,
      });
    } else {
      await clearDiskAlertIfRecovered(dataDir, { nowFn: opts.nowFn });
    }
  }

  for (let i = 0; i < maxJobs && !paused; i++) {
    if (opts.signal?.aborted) break;
    const step = await processNextJob({
      dataDir,
      pendingReceipt,
      pulseDataDir: opts.pulseDataDir,
      signal: opts.signal,
      execToolImpl: opts.execToolImpl,
      probeImpl: opts.probeImpl,
      toolsOverride: opts.toolsOverride,
      fetchImpl: opts.fetchImpl,
      getFreeSpaceBytes: opts.getFreeSpaceBytes,
      alertCooldownMs: opts.alertCooldownMs,
      nowFn: opts.nowFn,
    });
    if (step.paused) {
      results.push(step);
      paused = true;
      pausedReason = step.pausedReason || 'all_disks_low';
      allDisksLow = Boolean(step.allDisksLow);
      halted = true;
      haltReason = step.pausedReason || step.errorCode || 'all_disks_low';
      diskCheck = step.diskCheck || diskCheck;
      diskAlert = step.diskAlert || diskAlert;
      break;
    }
    if (!step.processed) break;
    results.push(step);
    if (step.haltBatch) {
      halted = true;
      haltReason = step.errorCode || 'HALTED';
      break;
    }
    if (step.status === 'cooldown') break;

    // 限速间隔防频控
    const delayMs = Number(cfg.bilibili?.rateLimitMs) || 3500;
    if (i < maxJobs - 1 && delayMs > 0 && !opts.skipDelay) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  const doneItems = results.filter((r) => r.status === 'done');
  const failedItems = results.filter((r) => r.status === 'failed');
  const executedItems = results.filter((r) => r.processed !== false);
  const usedFallbackItems = doneItems.filter((r) => r.usedFallbackRoot);
  const archivedPaths = doneItems.map((d) => d.primaryPath).filter(Boolean);
  const succeededReceiptItems = doneItems.map(toReceiptItem);
  const failedReceiptItems = failedItems.map(toReceiptItem);
  const archivedFiles = doneItems.map((d) => ({
    ...toReceiptItem(d),
    primaryPath: d.primaryPath,
    fallbackReason: d.fallbackReason || '',
    files: d.archivedFiles || [],
  }));

  const overview = getQueueOverview(dataDir);
  const awaitingApprovalCount = overview.counts.awaiting_approval || 0;
  const pulseReceipt = pendingReceipt
    ? await flushPendingReceipts(dataDir, cfg, opts.pulseDataDir, pendingReceipt, awaitingApprovalCount)
    : cfg.pulseBridge?.notifyOnBatchDone && (doneItems.length || failedItems.length)
      ? { delivered: false, reason: 'disabled' }
      : null;

  return {
    inbox: inboxRes,
    processed: executedItems.length,
    done: doneItems.length,
    succeeded: doneItems.length,
    failed: failedItems.length,
    awaitingApproval: awaitingApprovalCount,
    pendingRemaining: overview.counts.pending || 0,
    archivedCount: doneItems.length,
    usedFallbackCount: usedFallbackItems.length,
    archivedPaths,
    archivedFiles,
    succeededItems: succeededReceiptItems,
    failedItems: failedReceiptItems,
    pulseReceipt,
    paused,
    pausedReason,
    allDisksLow,
    diskAlert,
    diskCheck,
    halted,
    haltReason,
    results,
  };
}

/**
 * 汇总当前队列、存量认领与 Worker 运行状态。
 * @param {string} [dataDirOverride]
 */
export function getQueueOverview(dataDirOverride) {
  const dataDir = ensureStore(dataDirOverride);
  const jobs = readJobs(dataDir).items;
  const adopted = readAdopted(dataDir);
  const state = readState(dataDir);

  const counts = {};
  for (const s of JOB_STATUSES) counts[s] = 0;
  for (const j of jobs) {
    counts[j.status] = (counts[j.status] || 0) + 1;
  }

  const workerAlive =
    Boolean(state.workerHeartbeatAt) && Date.now() - Date.parse(state.workerHeartbeatAt) < 45_000;

  return {
    dataDir,
    counts,
    totalJobs: jobs.length,
    totalAdopted: Object.keys(adopted.entries).length,
    workerAlive,
    state,
    recentJobs: jobs.slice(-40).reverse(),
  };
}
