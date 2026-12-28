import fs from 'node:fs';
import path from 'node:path';
import { assertSafeDirPath, PublicError } from './redact.mjs';

export const DEFAULT_MIN_FREE_SPACE_GB = 50;
export const DEFAULT_DISK_ALERT_COOLDOWN_HOURS = 24;
export const GB_BYTES = 1024 ** 3;
const MB_BYTES = 1024 ** 2;

/**
 * 将路径标准化为去重比较键（Windows 下大小写不敏感，去除末尾冗余分隔符但保留盘符根）。
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizePathKey(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let resolved = path.resolve(rawPath.trim());
  const root = path.parse(resolved).root;
  while (resolved.length > root.length && (resolved.endsWith('\\') || resolved.endsWith('/'))) {
    resolved = resolved.slice(0, -1);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 规范化磁盘余量安全阈值（GB）：
 * - 0 表示显式关闭空间阈值检查；
 * - 未设置、非法值或负数安全兜底回默认值（默认 50 GB），绝不因误填意外关闭磁盘保护。
 * @param {unknown} value
 * @param {number} [fallback]
 * @returns {number}
 */
export function normalizeMinFreeSpaceGb(value, fallback = DEFAULT_MIN_FREE_SPACE_GB) {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= 0
      ? Math.min(1_000_000, Math.round(fallback * 100) / 100)
      : DEFAULT_MIN_FREE_SPACE_GB;

  if (value === undefined || value === null) return safeFallback;
  if (typeof value === 'string' && value.trim() === '') return safeFallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return safeFallback;
  if (num === 0) return 0;
  return Math.min(1_000_000, Math.round(num * 100) / 100);
}

/**
 * 规范化可选的全盘余量总预警线（GB）：
 * - null / undefined / '' 表示未显式设置，跟随 minFreeSpaceGb；
 * - 0 表示显式关闭全盘预警线；
 * - 非法负数或非有限数值安全回退 null（跟随 minFreeSpaceGb）。
 * @param {unknown} value
 * @returns {number | null}
 */
export function normalizeAllDisksLowThresholdGb(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  if (num === 0) return 0;
  return Math.min(1_000_000, Math.round(num * 100) / 100);
}

/**
 * 解析配置中的主写入根目录（优先 writeRoot，兼容 downloadRoot 别名）。
 * @param {object} [cfg]
 * @returns {string}
 */
export function resolvePrimaryWriteRoot(cfg = {}) {
  if (typeof cfg?.writeRoot === 'string' && cfg.writeRoot.trim()) {
    return cfg.writeRoot.trim();
  }
  if (typeof cfg?.downloadRoot === 'string' && cfg.downloadRoot.trim()) {
    return cfg.downloadRoot.trim();
  }
  return '';
}

/**
 * 解析当前生效的全盘余量总预警线（GB）：显式 allDisksLowThresholdGb 优先，否则沿用 minFreeSpaceGb。
 * @param {object} [cfg]
 * @returns {number}
 */
export function resolveAllDisksLowThresholdGb(cfg = {}) {
  const minFreeSpaceGb = normalizeMinFreeSpaceGb(cfg?.minFreeSpaceGb, DEFAULT_MIN_FREE_SPACE_GB);
  const explicit = normalizeAllDisksLowThresholdGb(cfg?.allDisksLowThresholdGb);
  return explicit !== null ? explicit : minFreeSpaceGb;
}

/**
 * 规范化备用溢流写入根目录列表：trim、去空、去重，并跳过与主 writeRoot 等价的项。
 * @param {unknown} roots
 * @param {string} [writeRoot]
 * @param {{ strict?: boolean }} [opts]
 * @returns {string[]}
 */
export function normalizeFallbackWriteRoots(roots, writeRoot = '', opts = {}) {
  const strict = Boolean(opts.strict);
  const clean = [];
  const seen = new Set();
  const primaryKey = writeRoot ? normalizePathKey(writeRoot) : '';
  if (primaryKey) seen.add(primaryKey);

  for (const raw of Array.isArray(roots) ? roots : []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let safe;
    try {
      safe = assertSafeDirPath(raw, `备用写入根目录无效：${raw}`);
    } catch (err) {
      if (strict) throw err;
      continue;
    }
    const key = normalizePathKey(safe);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    clean.push(safe);
  }
  return clean;
}

/**
 * 合并全部需要做防重下只读扫描的根目录：scanRoots + writeRoot + fallbackWriteRoots（去重保序）。
 * @param {object} cfg
 * @returns {string[]}
 */
export function collectAdoptRoots(cfg = {}) {
  const primaryWriteRoot = resolvePrimaryWriteRoot(cfg);
  const candidates = [
    ...(Array.isArray(cfg.scanRoots) ? cfg.scanRoots : []),
    ...(primaryWriteRoot ? [primaryWriteRoot] : []),
    ...(Array.isArray(cfg.fallbackWriteRoots) ? cfg.fallbackWriteRoots : []),
  ];
  const merged = [];
  const seen = new Set();
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let safe;
    try {
      safe = assertSafeDirPath(raw, `存量扫描目录无效：${raw}`);
    } catch {
      continue;
    }
    const key = normalizePathKey(safe);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(safe);
  }
  return merged;
}

/**
 * 从目标路径逐级向上查找最近一个已存在的祖先目录/挂载点（用于尚未创建的目录磁盘余量探测）。
 * @param {string} targetPath
 * @returns {string | null}
 */
export function findExistingAncestor(targetPath) {
  let current = path.resolve(targetPath);
  for (let i = 0; i < 128; i++) {
    const stat = fs.statSync(current, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * 使用 Node 原生 fs.statfsSync / fs.promises.statfs 读取路径所在卷的可用字节数（bavail * bsize）。
 * @param {string} targetPath
 * @returns {Promise<number>}
 */
export async function getFreeSpaceBytesNative(targetPath) {
  const safePath = assertSafeDirPath(targetPath, '磁盘空间检查路径必须是完整绝对路径。');
  const ancestor = findExistingAncestor(safePath);
  if (!ancestor) {
    throw new PublicError(`目录及其上级挂载点不存在或无法访问：${safePath}`, 'DISK_UNAVAILABLE');
  }
  const stat =
    typeof fs.statfsSync === 'function'
      ? fs.statfsSync(ancestor)
      : await fs.promises.statfs(ancestor);
  const avail = BigInt(stat.bavail) * BigInt(stat.bsize);
  return Number(avail);
}

/**
 * 将字节数格式化为易读的 GB / MB 文本。
 * @param {number | null} bytes
 * @returns {string}
 */
export function formatBytesHuman(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '未知';
  if (bytes >= 0.1 * GB_BYTES) {
    return `${(bytes / GB_BYTES).toFixed(1)} GB`;
  }
  return `${(bytes / MB_BYTES).toFixed(1)} MB`;
}

/**
 * 探测单个候选根目录的磁盘余量，失败时安全降级为 accessible=false 而不阻断后续备用盘探测。
 * @param {string} rootPath
 * @param {Function} [getFreeSpaceBytes]
 */
export async function probeRootFreeSpace(rootPath, getFreeSpaceBytes) {
  const safeRoot = assertSafeDirPath(rootPath, '落盘根目录必须是完整绝对路径。');
  const probe = typeof getFreeSpaceBytes === 'function' ? getFreeSpaceBytes : getFreeSpaceBytesNative;
  try {
    const rawBytes = await probe(safeRoot);
    const bytes = Number(rawBytes);
    if (!Number.isFinite(bytes) || bytes < 0) {
      return {
        root: safeRoot,
        accessible: false,
        freeBytes: null,
        freeGb: null,
        error: '无法读取有效可用空间数值',
      };
    }
    return {
      root: safeRoot,
      accessible: true,
      freeBytes: bytes,
      freeGb: Math.round((bytes / GB_BYTES) * 100) / 100,
      error: '',
    };
  } catch (err) {
    return {
      root: safeRoot,
      accessible: false,
      freeBytes: null,
      freeGb: null,
      error: err?.message || '磁盘不可访问',
    };
  }
}

/**
 * 探测配置中主写入盘（writeRoot / downloadRoot）与全部 fallbackWriteRoots 的实时空间快照与全盘预警诊断。
 * 当全部配置写入盘均低于有效全盘预警阈值（allDisksLowThresholdGb 或 minFreeSpaceGb）时，返回 allDisksLow: true。
 * @param {object} cfg
 * @param {{ requiredBytes?: number, getFreeSpaceBytes?: Function }} [opts]
 */
export async function inspectWriteRootsSpace(cfg = {}, opts = {}) {
  const minFreeSpaceGb = normalizeMinFreeSpaceGb(cfg.minFreeSpaceGb, DEFAULT_MIN_FREE_SPACE_GB);
  const minFreeBytes = Math.round(minFreeSpaceGb * GB_BYTES);
  const allDisksLowThresholdGb = resolveAllDisksLowThresholdGb(cfg);
  const allDisksLowThresholdBytes = Math.round(allDisksLowThresholdGb * GB_BYTES);
  const requiredBytes = Math.max(0, Math.round(Number(opts.requiredBytes) || 0));
  const candidates = [];

  const rawPrimary = resolvePrimaryWriteRoot(cfg);
  if (rawPrimary) {
    try {
      const primary = assertSafeDirPath(rawPrimary);
      candidates.push({ root: primary, isFallback: false });
      for (const fb of normalizeFallbackWriteRoots(cfg.fallbackWriteRoots, primary)) {
        candidates.push({ root: fb, isFallback: true });
      }
    } catch {
      // 主根目录无效时跳过探测
    }
  }

  const roots = [];
  for (const c of candidates) {
    const info = await probeRootFreeSpace(c.root, opts.getFreeSpaceBytes);
    const sufficient =
      minFreeSpaceGb === 0
        ? info.accessible
        : info.accessible && info.freeBytes !== null && info.freeBytes >= minFreeBytes + requiredBytes;
    const meetsAlertThreshold =
      allDisksLowThresholdGb === 0
        ? info.accessible
        : info.accessible && info.freeBytes !== null && info.freeBytes >= allDisksLowThresholdBytes + requiredBytes;
    roots.push({
      ...info,
      isFallback: c.isFallback,
      minFreeSpaceGb,
      thresholdGb: allDisksLowThresholdGb,
      sufficient,
      meetsAlertThreshold,
    });
  }

  const alertThresholdEnabled = allDisksLowThresholdGb > 0;
  const allDisksLow =
    roots.length > 0 &&
    alertThresholdEnabled &&
    !roots.some((r) => r.meetsAlertThreshold);
  const sufficientCount = roots.filter((r) => r.sufficient).length;

  let message = '';
  if (allDisksLow) {
    const summaryLines = roots.map((c) => {
      const label = c.isFallback ? '备用盘' : '主盘';
      const detail = c.accessible
        ? `剩余 ${c.freeGb.toFixed(2)} GB（阈值 ${allDisksLowThresholdGb} GB）`
        : `不可访问（${c.error}）`;
      return `${label} ${c.root}：${detail}`;
    });
    const needDesc =
      requiredBytes > 0
        ? `预警阈值 ${allDisksLowThresholdGb} GB + 本次产物 ${formatBytesHuman(requiredBytes)}`
        : `预警阈值 ${allDisksLowThresholdGb} GB`;
    message = `全盘存储余量告急（全部 ${roots.length} 块写入盘均低于 ${needDesc}），已自动暂停搬运：${summaryLines.join('；')}`;
  }

  return {
    minFreeSpaceGb,
    minFreeBytes,
    allDisksLowThresholdGb,
    allDisksLowThresholdBytes,
    requiredBytes,
    thresholdEnabled: minFreeSpaceGb > 0,
    alertThresholdEnabled,
    allDisksLow,
    sufficientCount,
    roots,
    message,
  };
}

export const evaluateDiskPoolSpace = inspectWriteRootsSpace;

/**
 * 执行磁盘余量安全门禁检查并解析本次实际写入根目录（主 writeRoot 优先，不足时按顺序自动溢流至首个充足备用根）。
 * 同时纳入全盘余量总预警线判定（allDisksLowThresholdGb / minFreeSpaceGb）。
 * @param {object} cfg
 * @param {{ requiredBytes?: number, getFreeSpaceBytes?: Function }} [opts]
 */
export async function resolveWriteRootWithSpaceCheck(cfg = {}, opts = {}) {
  const rawPrimary = resolvePrimaryWriteRoot(cfg);
  if (!rawPrimary) {
    throw new PublicError(
      '尚未配置新文件落盘根目录 writeRoot，请先在设置中配置目标库目录后再执行搬运。',
      'NO_WRITE_ROOT'
    );
  }

  const primaryWriteRoot = assertSafeDirPath(rawPrimary, 'writeRoot 必须是完整绝对路径。');
  const minFreeSpaceGb = normalizeMinFreeSpaceGb(cfg.minFreeSpaceGb, DEFAULT_MIN_FREE_SPACE_GB);
  const minFreeBytes = Math.round(minFreeSpaceGb * GB_BYTES);
  const allDisksLowThresholdGb = resolveAllDisksLowThresholdGb(cfg);
  const allDisksLowThresholdBytes = Math.round(allDisksLowThresholdGb * GB_BYTES);
  const requiredBytes = Math.max(0, Math.round(Number(opts.requiredBytes) || 0));
  const thresholdBytes = minFreeBytes + requiredBytes;
  const alertRequiredBytes = allDisksLowThresholdBytes + requiredBytes;

  // 若单盘溢流阈值与全盘预警线同时关闭（均为 0），直接落盘主根目录
  if (minFreeSpaceGb === 0 && allDisksLowThresholdGb === 0) {
    const primaryProbe = await probeRootFreeSpace(primaryWriteRoot, opts.getFreeSpaceBytes);
    return {
      ok: true,
      code: 'OK',
      allDisksLow: false,
      allDisksLowThresholdGb: 0,
      resolvedWriteRoot: primaryWriteRoot,
      primaryWriteRoot,
      usedFallbackRoot: false,
      fallbackReason: '',
      minFreeSpaceGb: 0,
      minFreeBytes: 0,
      requiredBytes,
      thresholdBytes: 0,
      selectedFreeBytes: primaryProbe.freeBytes,
      checks: [{ ...primaryProbe, isFallback: false, thresholdGb: 0, sufficient: true, meetsAlertThreshold: true }],
    };
  }

  const fallbacks = normalizeFallbackWriteRoots(cfg.fallbackWriteRoots, primaryWriteRoot);
  const candidates = [
    { root: primaryWriteRoot, isFallback: false },
    ...fallbacks.map((r) => ({ root: r, isFallback: true })),
  ];

  const checks = [];
  let primaryCheck = null;
  let selected = null;
  let anyMeetsAlertThreshold = allDisksLowThresholdGb === 0;

  for (const cand of candidates) {
    const probe = await probeRootFreeSpace(cand.root, opts.getFreeSpaceBytes);
    const sufficient =
      minFreeSpaceGb === 0
        ? probe.accessible
        : probe.accessible && probe.freeBytes !== null && probe.freeBytes >= thresholdBytes;
    const meetsAlertThreshold =
      allDisksLowThresholdGb === 0
        ? probe.accessible
        : probe.accessible && probe.freeBytes !== null && probe.freeBytes >= alertRequiredBytes;
    if (meetsAlertThreshold) anyMeetsAlertThreshold = true;

    const entry = {
      ...probe,
      isFallback: cand.isFallback,
      minFreeSpaceGb,
      thresholdGb: allDisksLowThresholdGb,
      sufficient,
      meetsAlertThreshold,
    };
    checks.push(entry);
    if (!cand.isFallback) primaryCheck = entry;

    if (!selected && sufficient) {
      selected = entry;
      // 当已选出充足盘且也已知至少有一块盘高于全盘预警线时，可提前结束避免多余磁盘探测
      if (anyMeetsAlertThreshold) {
        break;
      }
    }
  }

  const allDisksLow = allDisksLowThresholdGb > 0 && !anyMeetsAlertThreshold;

  if (selected && !allDisksLow) {
    let fallbackReason = '';
    if (selected.isFallback) {
      const needText =
        requiredBytes > 0
          ? `${minFreeSpaceGb} GB 安全阈值 + 本次产物 ${formatBytesHuman(requiredBytes)}`
          : `${minFreeSpaceGb} GB 安全阈值`;
      fallbackReason = primaryCheck?.accessible
        ? `主落盘目录余量不足（剩余 ${formatBytesHuman(primaryCheck.freeBytes)} < 需保留 ${needText}），已自动溢流至备用目录`
        : `主落盘目录暂不可访问（${primaryCheck?.error || '未知原因'}），已自动溢流至备用目录`;
    }
    return {
      ok: true,
      code: 'OK',
      allDisksLow: false,
      allDisksLowThresholdGb,
      resolvedWriteRoot: selected.root,
      primaryWriteRoot,
      usedFallbackRoot: selected.isFallback,
      fallbackReason,
      minFreeSpaceGb,
      minFreeBytes,
      requiredBytes,
      thresholdBytes,
      selectedFreeBytes: selected.freeBytes,
      checks,
    };
  }

  const effectiveGb = allDisksLow ? allDisksLowThresholdGb : minFreeSpaceGb;
  const effectiveBytes = allDisksLow ? alertRequiredBytes : thresholdBytes;
  const summaryLines = checks.map((c) => {
    const label = c.isFallback ? '备用目录' : '主目录';
    const detail = c.accessible ? `剩余 ${formatBytesHuman(c.freeBytes)}` : `不可访问（${c.error}）`;
    return `${label} ${c.root}：${detail}`;
  });
  const needDesc =
    requiredBytes > 0
      ? `安全阈值 ${effectiveGb} GB + 本次产物 ${formatBytesHuman(requiredBytes)}（共需 ${formatBytesHuman(effectiveBytes)}）`
      : `安全阈值 ${effectiveGb} GB`;

  return {
    ok: false,
    code: 'INSUFFICIENT_DISK_SPACE',
    allDisksLow,
    allDisksLowThresholdGb,
    resolvedWriteRoot: '',
    primaryWriteRoot,
    usedFallbackRoot: false,
    fallbackReason: '',
    minFreeSpaceGb,
    minFreeBytes,
    requiredBytes,
    thresholdBytes: effectiveBytes,
    selectedFreeBytes: null,
    checks,
    message: `磁盘可用空间不足（需至少 ${needDesc}），所有候选落盘目录均未达标，已安全暂停保护：${summaryLines.join('；')}`,
  };
}
