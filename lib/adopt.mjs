import fs from 'node:fs';
import path from 'node:path';
import { assertSafeDirPath, PublicError } from './redact.mjs';
import { collectAdoptRoots, normalizePathKey } from './disk.mjs';
import { formatLocalIso, getDataDir, readAdopted, readConfig, saveAdopted, withStoreLock } from './store.mjs';

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.flv', '.mov', '.m4v', '.avi']);
const SKIP_DIRS = new Set(['$recycle.bin', 'system volume information', '.git', 'node_modules', '.agy-porter.lock']);

// B 站 BVID 严格大小写敏感（base58），仅规范前缀为大写 BV，保留后续字符原大小写
const BVID_MATCH_RE = /(?:^|[^0-9A-Za-z])(BV1[0-9A-Za-z]{9})(?=$|[^0-9A-Za-z])/i;
const BVID_CID_RE = /(?:^|[^0-9A-Za-z])(BV1[0-9A-Za-z]{9})\.(\d{5,15})(?=\.[^.]+$|$|[^0-9])/i;

/**
 * 从文件名提取 B 站 BVID 与可选 CID（保持 BVID 原始大小写）。
 * @param {string} filename
 * @returns {{ bvid: string, cid: string, titleHint: string } | null}
 */
export function parseBilibiliFilename(filename) {
  if (typeof filename !== 'string' || !filename.trim()) return null;
  const base = path.basename(filename);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;

  const cidMatch = BVID_CID_RE.exec(base);
  if (cidMatch) {
    const bvid = `BV${cidMatch[1].slice(2)}`;
    const cid = cidMatch[2];
    const idx = base.indexOf(cidMatch[1]);
    const titleHint = base
      .slice(0, Math.max(0, idx))
      .replace(/[.\-_\s]+$/g, '')
      .trim();
    return { bvid, cid, titleHint };
  }

  const bvidMatch = BVID_MATCH_RE.exec(stem);
  if (!bvidMatch) return null;
  const bvid = `BV${bvidMatch[1].slice(2)}`;
  const idx = stem.indexOf(bvidMatch[1]);
  const titleHint = stem
    .slice(0, Math.max(0, idx))
    .replace(/[.\-_\s]+$/g, '')
    .trim();
  return { bvid, cid: '', titleHint };
}

/**
 * 构造 B 站视频跨状态去重键。
 * @param {string} bvid
 * @returns {string}
 */
export function makeBilibiliDedupeKey(bvid) {
  const clean = String(bvid || '').trim();
  if (!/^BV1[0-9A-Za-z]{9}$/i.test(clean)) {
    throw new PublicError(`无效的 B 站 BVID：${clean}`, 'INVALID_BVID');
  }
  return `bilibili:video:BV${clean.slice(2)}`;
}

/**
 * 严格只读递归扫描一组本地目录，提取已存在的 B 站视频存量信息（绝不修改任何文件）。
 * @param {string[]} roots
 * @param {{ maxDepth?: number, maxFiles?: number }} [opts]
 */
export function scanExistingMediaRoots(roots, opts = {}) {
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth > 0 ? opts.maxDepth : 8;
  const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : 50_000;

  const scannedRoots = [];
  const missingRoots = [];
  const discovered = new Map();
  const seriesSummary = new Map();
  let dirsVisited = 0;
  let filesScanned = 0;
  let videoFilesMatched = 0;
  let danmakuMatched = 0;

  for (const rawRoot of Array.isArray(roots) ? roots : []) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    const safeRoot = assertSafeDirPath(rawRoot, `扫描目录无效：${rawRoot}`);
    const stat = fs.statSync(safeRoot, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory()) {
      missingRoots.push(safeRoot);
      continue;
    }
    scannedRoots.push(safeRoot);

    const stack = [{ dir: safeRoot, depth: 0 }];
    while (stack.length > 0 && filesScanned < maxFiles) {
      const { dir, depth } = stack.pop();
      dirsVisited++;
      let dirents;
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      const xmlStems = new Set();
      for (const entry of dirents) {
        if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.xml') {
          xmlStems.add(entry.name.slice(0, -4).toLowerCase());
        }
      }

      for (const entry of dirents) {
        if (filesScanned >= maxFiles) break;
        const fullPath = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;

        if (entry.isDirectory()) {
          if (depth < maxDepth && !SKIP_DIRS.has(entry.name.toLowerCase())) {
            stack.push({ dir: fullPath, depth: depth + 1 });
          }
          continue;
        }
        if (!entry.isFile()) continue;

        filesScanned++;
        const ext = path.extname(entry.name).toLowerCase();
        if (!VIDEO_EXTS.has(ext)) continue;

        const parsed = parseBilibiliFilename(entry.name);
        if (!parsed) continue;

        videoFilesMatched++;
        const stemLower = entry.name.slice(0, -ext.length).toLowerCase();
        const hasDanmaku = xmlStems.has(stemLower);
        if (hasDanmaku) danmakuMatched++;

        let fileStat = null;
        try {
          fileStat = fs.statSync(fullPath);
        } catch {
          // 忽略偶发读取异常
        }

        const dedupeKey = makeBilibiliDedupeKey(parsed.bvid);
        const relDir = path.relative(safeRoot, dir) || '.';
        const seriesLabel = relDir.replace(/\\/g, '/');

        const fileRecord = {
          filePath: fullPath,
          rootDir: safeRoot,
          seriesDir: dir,
          relativeDir: seriesLabel,
          cid: parsed.cid,
          hasDanmaku,
          sizeBytes: fileStat ? fileStat.size : 0,
          mtimeIso: fileStat ? formatLocalIso(new Date(fileStat.mtimeMs)) : '',
        };

        const existing = discovered.get(dedupeKey);
        if (existing) {
          if (parsed.cid && !existing.cids.includes(parsed.cid)) {
            existing.cids.push(parsed.cid);
          }
          if (!existing.files.some((f) => f.filePath.toLowerCase() === fullPath.toLowerCase())) {
            existing.files.push(fileRecord);
          }
          existing.hasDanmaku = existing.hasDanmaku || hasDanmaku;
        } else {
          discovered.set(dedupeKey, {
            dedupeKey,
            platform: 'bilibili',
            bvid: parsed.bvid,
            cids: parsed.cid ? [parsed.cid] : [],
            titleHint: parsed.titleHint,
            hasDanmaku,
            seriesLabel,
            primaryFilePath: fullPath,
            files: [fileRecord],
          });
        }

        seriesSummary.set(seriesLabel, (seriesSummary.get(seriesLabel) || 0) + 1);
      }
    }
  }

  return {
    scannedRoots,
    missingRoots,
    dirsVisited,
    filesScanned,
    videoFilesMatched,
    danmakuMatched,
    uniqueVideos: discovered.size,
    discovered,
    seriesBreakdown: [...seriesSummary.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([seriesDir, count]) => ({ seriesDir, count })),
  };
}

/**
 * 扫描并把本地已有存量写入 adopted.json 去重账本（支持 dryRun 仅预览不落盘）。
 * @param {{ roots?: string[], dryRun?: boolean, dataDir?: string }} [opts]
 */
export async function adoptExistingRoots(opts = {}) {
  const dataDir = getDataDir(opts.dataDir);
  const cfg = readConfig(dataDir);
  let roots;
  if (Array.isArray(opts.roots) && opts.roots.length > 0) {
    const seen = new Set();
    roots = [];
    for (const r of opts.roots) {
      if (typeof r !== 'string' || !r.trim()) continue;
      const safe = assertSafeDirPath(r, `扫描目录无效：${r}`);
      const key = normalizePathKey(safe);
      if (!seen.has(key)) {
        seen.add(key);
        roots.push(safe);
      }
    }
  } else {
    // 默认合并去重扫描 scanRoots + writeRoot + fallbackWriteRoots，确保主盘与溢流盘已入库视频均防重下
    roots = collectAdoptRoots(cfg);
  }
  if (!roots || roots.length === 0) {
    throw new PublicError(
      '尚未指定要扫描的目录，请传入 roots 或先在配置里添加 scanRoots / writeRoot / fallbackWriteRoots。',
      'NO_SCAN_ROOTS'
    );
  }

  const scan = scanExistingMediaRoots(roots);
  const now = formatLocalIso();

  if (opts.dryRun) {
    return {
      dryRun: true,
      scannedRoots: scan.scannedRoots,
      missingRoots: scan.missingRoots,
      dirsVisited: scan.dirsVisited,
      filesScanned: scan.filesScanned,
      videoFilesMatched: scan.videoFilesMatched,
      danmakuMatched: scan.danmakuMatched,
      uniqueVideos: scan.uniqueVideos,
      newlyAdopted: scan.uniqueVideos,
      updated: 0,
      totalAdopted: Object.keys(readAdopted(opts.dataDir).entries).length,
      seriesBreakdown: scan.seriesBreakdown.slice(0, 30),
    };
  }

  let newlyAdopted = 0;
  let updated = 0;
  let totalAdopted = 0;

  await withStoreLock(dataDir, () => {
    const store = readAdopted(dataDir);
    const entries = { ...store.entries };

    for (const [dedupeKey, item] of scan.discovered.entries()) {
      const prev = entries[dedupeKey];
      if (!prev) {
        newlyAdopted++;
      } else {
        updated++;
      }
      entries[dedupeKey] = {
        dedupeKey,
        platform: item.platform,
        bvid: item.bvid,
        cids: item.cids,
        titleHint: item.titleHint || prev?.titleHint || '',
        hasDanmaku: Boolean(item.hasDanmaku),
        seriesLabel: item.seriesLabel,
        primaryFilePath: item.primaryFilePath,
        files: item.files,
        origin: prev?.origin === 'downloaded' ? 'downloaded' : 'adopted',
        adoptedAt: prev?.adoptedAt || now,
        lastSeenAt: now,
      };
    }

    saveAdopted(entries, opts.dataDir);
    totalAdopted = Object.keys(entries).length;
  });

  return {
    dryRun: false,
    scannedRoots: scan.scannedRoots,
    missingRoots: scan.missingRoots,
    dirsVisited: scan.dirsVisited,
    filesScanned: scan.filesScanned,
    videoFilesMatched: scan.videoFilesMatched,
    danmakuMatched: scan.danmakuMatched,
    uniqueVideos: scan.uniqueVideos,
    newlyAdopted,
    updated,
    totalAdopted,
    seriesBreakdown: scan.seriesBreakdown.slice(0, 30),
  };
}
