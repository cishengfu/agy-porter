import fs from 'node:fs';
import path from 'node:path';
import { assertSafeDirPath, assertWithinRoot } from './redact.mjs';
import { normalizePathKey } from './disk.mjs';

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.flv', '.mov', '.m4v', '.avi']);
const SEQ_PREFIX_RE = /^(\d{1,4})([._])(?=\S)/;
const HAS_SEQ_PREFIX_RE = /^\d{1,4}[._]/;

/**
 * 跨多个根目录只读探测指定系列子目录既有的数字序号前缀风格，
 * 若目录已形成稳定编号习惯（如 `01.`～`07.`、`001_`、`1.`），返回下一个续号前缀（如 `08.`、`002_`、`8.`）；
 * 若为无编号目录（如 `STN快报`、收藏夹、年份标题或子目录才编号），严格返回空字符串 `''`。
 * 绝不递归子目录，绝不修改任何文件，亦不改动标题中操作系统允许的任何符号。
 *
 * @param {string[]} roots
 * @param {string} targetSubdir
 * @returns {string}
 */
export function resolveSeriesSequencePrefix(roots, targetSubdir) {
  if (typeof targetSubdir !== 'string') return '';
  const cleanSubdir = targetSubdir.trim();
  if (!cleanSubdir) return '';
  if (!Array.isArray(roots) || roots.length === 0) return '';

  const seenRoots = new Set();
  const bySep = new Map();
  let totalVideos = 0;

  for (const rawRoot of roots) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    let safeRoot;
    let candidateDir;
    try {
      safeRoot = assertSafeDirPath(rawRoot);
      const rootKey = normalizePathKey(safeRoot);
      if (!rootKey || seenRoots.has(rootKey)) continue;
      seenRoots.add(rootKey);
      candidateDir = assertWithinRoot(safeRoot, path.join(safeRoot, cleanSubdir));
    } catch {
      continue;
    }

    const dirStat = fs.lstatSync(candidateDir, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;

    let dirents;
    try {
      dirents = fs.readdirSync(candidateDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of dirents) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!VIDEO_EXTS.has(ext)) continue;
      totalVideos++;

      const m = SEQ_PREFIX_RE.exec(entry.name);
      if (!m) continue;
      const rawNum = m[1];
      const sep = m[2];
      const num = Number.parseInt(rawNum, 10);
      if (!Number.isSafeInteger(num) || num < 0) continue;

      // 四位无前导零年份（1900..2100）视为标题年份而非集号，避免误续号
      if (rawNum.length === 4 && !rawNum.startsWith('0') && num >= 1900 && num <= 2100) {
        continue;
      }

      const list = bySep.get(sep) || [];
      list.push({
        rawNum,
        num,
        width: rawNum.length,
        zeroPadded: rawNum.length >= 2 && rawNum.startsWith('0'),
        sep,
      });
      bySep.set(sep, list);
    }
  }

  if (totalVideos === 0 || bySep.size === 0) return '';

  // 选择命中数最多的分隔符，数量并列时优先 `.`
  let bestSep = '';
  let matched = [];
  for (const [sep, list] of bySep.entries()) {
    if (
      list.length > matched.length ||
      (list.length === matched.length && sep === '.' && bestSep !== '.')
    ) {
      bestSep = sep;
      matched = list;
    }
  }

  if (matched.length === 0) return '';
  if (totalVideos === 1) {
    if (!matched[0].zeroPadded && matched[0].num !== 1) return '';
  } else if (matched.length / totalVideos < 0.6) {
    return '';
  }

  const maxNum = Math.max(...matched.map((item) => item.num));
  const nextNum = maxNum + 1;
  if (!Number.isSafeInteger(nextNum) || nextNum <= 0 || nextNum > 9999) return '';

  const padded = matched.filter((item) => item.zeroPadded);
  let padWidth = 1;
  if (padded.length > 0) {
    const freq = new Map();
    for (const item of padded) {
      freq.set(item.width, (freq.get(item.width) || 0) + 1);
    }
    let bestWidth = 0;
    let bestCount = 0;
    for (const [width, count] of freq.entries()) {
      if (count > bestCount || (count === bestCount && width > bestWidth)) {
        bestWidth = width;
        bestCount = count;
      }
    }
    padWidth = bestWidth || 1;
  } else {
    const minWidth = Math.min(...matched.map((item) => item.width));
    if (minWidth >= 2) padWidth = minWidth;
  }

  const numText = padWidth > 1 ? String(nextNum).padStart(padWidth, '0') : String(nextNum);
  return `${numText}${bestSep}`;
}

/**
 * 为尚未带序号前缀的文件名安全前置序号（绝不改动原文件名中任何合法字符，也不重复叠加前缀）。
 *
 * @param {string} filename
 * @param {string} prefix
 * @returns {string}
 */
export function applyEpisodePrefix(filename, prefix) {
  if (!prefix || typeof filename !== 'string' || !filename) return filename;
  if (HAS_SEQ_PREFIX_RE.test(filename)) return filename;
  return `${prefix}${filename}`;
}
