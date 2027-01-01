import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertSafeDirPath, PublicError, sanitizeRelativeSubdir } from './redact.mjs';
import {
  DEFAULT_DISK_ALERT_COOLDOWN_HOURS,
  DEFAULT_MIN_FREE_SPACE_GB,
  normalizeAllDisksLowThresholdGb,
  normalizeFallbackWriteRoots,
  normalizeMinFreeSpaceGb,
  resolvePrimaryWriteRoot,
} from './disk.mjs';

export const SCHEMA_VERSION = 1;
export const DISK_ALERT_STATE_FILENAME = 'disk-alert-state.json';
const LOCK_STALE_MS = 30_000;
const LOCK_OWNER_GRACE_MS = 2_000;
const LOCK_RETRY_MS = 35;
const LOCK_TIMEOUT_MS = 10_000;

/**
 * 格式化带本地时区偏移的 ISO 时间戳。
 * @param {Date} [date]
 * @returns {string}
 */
export function formatLocalIso(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`
  );
}

/**
 * 去除 UTF-8 BOM。
 * @param {string} text
 * @returns {string}
 */
export function stripBom(text) {
  return typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
}

// 读后会整份重写或确认删除的文件不可用替换字符容错。TextDecoder 自动去掉 UTF-8 BOM。
export function decodeLedgerUtf8(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new PublicError('账本或派单含无效 UTF-8 字节，已保留原件。', 'STORE_CORRUPT');
  }
}

/**
 * 解析哈基搬运工独立数据目录（支持 AGY_PORTER_HOME 覆盖，默认 ~/.agy-porter）。
 * @param {string} [overrideDir]
 * @returns {string}
 */
export function getDataDir(overrideDir) {
  const raw = overrideDir?.trim() || process.env.AGY_PORTER_HOME?.trim();
  return raw ? assertSafeDirPath(raw, 'AGY_PORTER_HOME 必须是完整绝对路径。') : path.join(os.homedir(), '.agy-porter');
}

/**
 * 默认公开配置（绝不包含任何个人盘符、Cookie 或凭据）。
 */
export function createDefaultConfig() {
  return {
    schemaVersion: SCHEMA_VERSION,
    scanRoots: [],
    writeRoot: '',
    minFreeSpaceGb: DEFAULT_MIN_FREE_SPACE_GB,
    allDisksLowThresholdGb: null,
    fallbackWriteRoots: [],
    defaultSeriesRoot: 'B站 - up主合集',
    namingStyle: 'flat-bvid-cid',
    writeSidecarIndex: false,
    bilibili: {
      engine: 'auto', // auto（优先 BBDown，缺失回退 yt-dlp）| bbdown | yt-dlp
      preferMaxQuality: true, // 始终优先最高可用画质，绝不设 4K 60fps 硬上限
      downloadDanmaku: true,
      downloadSubtitle: false,
      downloadCover: false,
      rateLimitMs: 3500,
      maxRetries: 2,
      bbdownPath: '',
      ytdlpPath: '',
      ffmpegPath: '',
    },
    worker: {
      pollIntervalMs: 15_000,
      maxConcurrent: 1,
      cooldownOnErrorMs: 30_000,
    },
    pulseBridge: {
      enabled: true,
      notifyOnBatchDone: true,
      notifyOnApproval: true,
      diskAlertCooldownHours: DEFAULT_DISK_ALERT_COOLDOWN_HOURS,
    },
    sources: [],
  };
}

/**
 * 带 Windows 杀毒/句柄切换瞬态重试的文件重命名。
 * @param {string} srcPath
 * @param {string} destPath
 */
export function renameWithWinRetry(srcPath, destPath) {
  let lastErr;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code) || attempt === 5) {
        throw err;
      }
      const until = Date.now() + 25 * (attempt + 1);
      while (Date.now() < until) {
        // 短暂同步退避，仅用于 Windows 句柄切换瞬间
      }
    }
  }
  throw lastErr;
}

/**
 * 原子写入文件（Windows 下支持短暂 EPERM/EBUSY 重试）。
 * @param {string} targetPath
 * @param {string} content
 * @param {{ mode?: number }} [opts]
 */
export function atomicWriteFile(targetPath, content, opts = {}) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    const writeOpts =
      typeof content === 'string'
        ? { encoding: 'utf8', mode: opts.mode }
        : { mode: opts.mode };
    fs.writeFileSync(tmpPath, content, writeOpts);
    renameWithWinRetry(tmpPath, targetPath);
    if (typeof opts.mode === 'number' && process.platform !== 'win32') {
      try {
        fs.chmodSync(targetPath, opts.mode);
      } catch {
        // 忽略不支持 chmod 的文件系统
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 忽略清理残留失败
    }
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

const lockStorage = new AsyncLocalStorage();
const activeLockTokens = new Set();

function releaseLockDir(lockDir, token) {
  try {
    const ownerFile = path.join(lockDir, 'owner.json');
    const ownerRaw = fs.existsSync(ownerFile) ? JSON.parse(fs.readFileSync(ownerFile, 'utf8')) : null;
    if (ownerRaw && ownerRaw.token && ownerRaw.token !== token) return;
    fs.rmSync(lockDir, { recursive: true, force: true });
  } catch {
    const timer = setTimeout(() => {
      try {
        const ownerFile = path.join(lockDir, 'owner.json');
        const ownerRaw = fs.existsSync(ownerFile) ? JSON.parse(fs.readFileSync(ownerFile, 'utf8')) : null;
        if (!ownerRaw || ownerRaw.token === token) {
          fs.rmSync(lockDir, { recursive: true, force: true });
        }
      } catch {
        // 忽略延迟清理失败
      }
    }, 120);
    timer.unref();
  }
}

function isStaleStoreLock(ownerFile, lockStat) {
  const stat = fs.lstatSync(ownerFile, { throwIfNoEntry: false });
  if (!stat) return Date.now() - lockStat.mtimeMs > LOCK_OWNER_GRACE_MS;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PublicError('同步锁归属文件类型异常，已拦截操作。', 'LOCK_INVALID');
  }
  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  if (!Number.isInteger(owner?.pid) || owner.pid <= 0) {
    return Date.now() - stat.mtimeMs > LOCK_OWNER_GRACE_MS;
  }
  const samePidOrphan = owner.pid === process.pid && !activeLockTokens.has(owner.token);
  const age = Date.now() - (owner.createdAt || stat.mtimeMs);
  return samePidOrphan || age > LOCK_STALE_MS || (age > 1500 && !isPidAlive(owner.pid));
}

/**
 * 跨进程文件目录锁，保护账本免受 MCP、面板与独立 Worker 并发抢写。
 * 支持同异步调用链重入、同 PID 孤立锁自动识别清理与异常安全释放。
 * @template T
 * @param {string} dataDir
 * @param {() => Promise<T> | T} fn
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<T>}
 */
export async function withStoreLock(dataDir, fn, opts = {}) {
  const dir = assertSafeDirPath(dataDir);
  const heldSet = lockStorage.getStore();
  if (heldSet?.has(dir)) {
    return await fn();
  }

  fs.mkdirSync(dir, { recursive: true });
  const lockDir = path.join(dir, '.agy-porter.lock');
  const ownerFile = path.join(lockDir, 'owner.json');
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    try {
      fs.mkdirSync(lockDir);
      // 同目录写临时文件再改名，竞争者不会读到半截 JSON。
      atomicWriteFile(ownerFile, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }));
      activeLockTokens.add(token);
      acquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const stat = fs.lstatSync(lockDir, { throwIfNoEntry: false });
        if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
          throw new PublicError('同步锁目录类型异常（疑似符号链接），已拦截操作。', 'LOCK_INVALID');
        }
        if (stat && isStaleStoreLock(ownerFile, stat)) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch (checkErr) {
        if (checkErr instanceof PublicError) throw checkErr;
        // 竞争窗口，继续重试
      }
      if (Date.now() >= deadline) {
        throw new PublicError('哈基搬运工账本正忙，获取同步锁超时，请稍后重试。', 'LOCK_TIMEOUT');
      }
      await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
    }
  }

  const nextHeld = new Set(heldSet || []);
  nextHeld.add(dir);
  try {
    return await lockStorage.run(nextHeld, () => fn());
  } finally {
    activeLockTokens.delete(token);
    releaseLockDir(lockDir, token);
  }
}

function readJsonFile(filePath, fallback) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return fallback;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PublicError(`账本文件类型异常：${path.basename(filePath)}`, 'STORE_CORRUPT');
  }
  const raw = decodeLedgerUtf8(fs.readFileSync(filePath)).trim();
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    throw new PublicError(`账本文件 JSON 损坏：${path.basename(filePath)}`, 'STORE_CORRUPT');
  }
}

/**
 * 幂等初始化 ~/.agy-porter/ 数据目录结构。
 * @param {string} [overrideDir]
 * @returns {string}
 */
export function ensureStore(overrideDir) {
  const dir = getDataDir(overrideDir);
  fs.mkdirSync(dir, { recursive: true });
  for (const sub of ['staging', 'inbox', 'indexes']) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }

  const configPath = path.join(dir, 'config.json');
  if (!fs.existsSync(configPath)) {
    atomicWriteFile(configPath, `${JSON.stringify(createDefaultConfig(), null, 2)}\n`);
  }

  const jobsPath = path.join(dir, 'jobs.json');
  if (!fs.existsSync(jobsPath)) {
    atomicWriteFile(
      jobsPath,
      `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, updatedAt: formatLocalIso(), items: [] }, null, 2)}\n`
    );
  }

  const adoptedPath = path.join(dir, 'adopted.json');
  if (!fs.existsSync(adoptedPath)) {
    atomicWriteFile(
      adoptedPath,
      `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, updatedAt: formatLocalIso(), entries: {} }, null, 2)}\n`
    );
  }

  const statePath = path.join(dir, 'state.json');
  if (!fs.existsSync(statePath)) {
    atomicWriteFile(
      statePath,
      `${JSON.stringify(
        {
          schemaVersion: SCHEMA_VERSION,
          workerPid: null,
          workerHeartbeatAt: '',
          lastRunAt: '',
          cooldownUntil: '',
          pausedReason: '',
          pausedAt: '',
          stats: { done: 0, failed: 0, skipped: 0 },
        },
        null,
        2
      )}\n`
    );
  }

  return dir;
}

function normalizeAlertCooldownHours(value, fallback = DEFAULT_DISK_ALERT_COOLDOWN_HOURS) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.min(720, Math.round(num * 100) / 100);
}

/**
 * 规范化并读取公开配置。
 * @param {string} [overrideDir]
 */
export function readConfig(overrideDir) {
  const dir = ensureStore(overrideDir);
  const defaults = createDefaultConfig();
  const raw = readJsonFile(path.join(dir, 'config.json'), {});
  const writeRoot = resolvePrimaryWriteRoot(raw);
  const pulseBridge = { ...defaults.pulseBridge, ...(raw?.pulseBridge || {}) };
  pulseBridge.diskAlertCooldownHours = normalizeAlertCooldownHours(
    pulseBridge.diskAlertCooldownHours,
    defaults.pulseBridge.diskAlertCooldownHours
  );
  return {
    ...defaults,
    ...raw,
    scanRoots: Array.isArray(raw?.scanRoots) ? raw.scanRoots.filter((s) => typeof s === 'string' && s.trim()) : [],
    writeRoot,
    minFreeSpaceGb: normalizeMinFreeSpaceGb(raw?.minFreeSpaceGb, defaults.minFreeSpaceGb),
    allDisksLowThresholdGb: normalizeAllDisksLowThresholdGb(raw?.allDisksLowThresholdGb),
    fallbackWriteRoots: normalizeFallbackWriteRoots(raw?.fallbackWriteRoots, writeRoot, { strict: false }),
    bilibili: { ...defaults.bilibili, ...(raw?.bilibili || {}) },
    worker: { ...defaults.worker, ...(raw?.worker || {}) },
    pulseBridge,
    sources: Array.isArray(raw?.sources) ? raw.sources : [],
  };
}

/**
 * 校验并保存公开配置（严禁写入任何凭据字段）。
 * @param {object} nextConfig
 * @param {string} [overrideDir]
 */
export function saveConfig(nextConfig, overrideDir) {
  const dir = ensureStore(overrideDir);
  const current = readConfig(dir);
  const merged = {
    ...current,
    ...nextConfig,
    schemaVersion: SCHEMA_VERSION,
    bilibili: { ...current.bilibili, ...(nextConfig?.bilibili || {}) },
    worker: { ...current.worker, ...(nextConfig?.worker || {}) },
    pulseBridge: { ...current.pulseBridge, ...(nextConfig?.pulseBridge || {}) },
  };

  if (merged.writeRoot) {
    merged.writeRoot = assertSafeDirPath(merged.writeRoot, '写入根目录 writeRoot 必须是完整绝对路径。');
  } else if (typeof merged.downloadRoot === 'string' && merged.downloadRoot.trim()) {
    merged.writeRoot = assertSafeDirPath(merged.downloadRoot, '写入根目录 downloadRoot 必须是完整绝对路径。');
  }
  delete merged.downloadRoot;
  merged.minFreeSpaceGb = normalizeMinFreeSpaceGb(
    Object.hasOwn(nextConfig || {}, 'minFreeSpaceGb') ? nextConfig.minFreeSpaceGb : current.minFreeSpaceGb,
    DEFAULT_MIN_FREE_SPACE_GB
  );
  merged.allDisksLowThresholdGb = normalizeAllDisksLowThresholdGb(
    Object.hasOwn(nextConfig || {}, 'allDisksLowThresholdGb')
      ? nextConfig.allDisksLowThresholdGb
      : current.allDisksLowThresholdGb
  );
  merged.pulseBridge.diskAlertCooldownHours = normalizeAlertCooldownHours(
    merged.pulseBridge.diskAlertCooldownHours,
    DEFAULT_DISK_ALERT_COOLDOWN_HOURS
  );
  merged.fallbackWriteRoots = normalizeFallbackWriteRoots(
    Object.hasOwn(nextConfig || {}, 'fallbackWriteRoots') ? nextConfig.fallbackWriteRoots : current.fallbackWriteRoots,
    merged.writeRoot,
    { strict: true }
  );
  const cleanScanRoots = [];
  const seenRoots = new Set();
  for (const r of Array.isArray(merged.scanRoots) ? merged.scanRoots : []) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const safe = assertSafeDirPath(r, `存量扫描目录无效：${r}`);
    const key = process.platform === 'win32' ? safe.toLowerCase() : safe;
    if (!seenRoots.has(key)) {
      seenRoots.add(key);
      cleanScanRoots.push(safe);
    }
  }
  merged.scanRoots = cleanScanRoots;

  if (merged.defaultSeriesRoot) {
    merged.defaultSeriesRoot = sanitizeRelativeSubdir(merged.defaultSeriesRoot);
  }
  if (!['auto', 'bbdown', 'yt-dlp'].includes(merged.bilibili.engine)) {
    merged.bilibili.engine = 'auto';
  }
  merged.bilibili.preferMaxQuality = true; // 始终坚持最高可用画质红线
  merged.bilibili.rateLimitMs = Math.max(500, Math.min(120_000, Number(merged.bilibili.rateLimitMs) || 3500));
  merged.bilibili.maxRetries = Math.max(0, Math.min(5, Number(merged.bilibili.maxRetries) ?? 2));
  for (const binKey of ['bbdownPath', 'ytdlpPath', 'ffmpegPath']) {
    const val = typeof merged.bilibili[binKey] === 'string' ? merged.bilibili[binKey].trim() : '';
    merged.bilibili[binKey] = val ? assertSafeDirPath(val, `${binKey} 必须是完整绝对路径。`) : '';
  }

  // 显式剥离可能混入的敏感键
  delete merged.bilibiliCookie;
  delete merged.cookie;
  delete merged.secrets;

  atomicWriteFile(path.join(dir, 'config.json'), `${JSON.stringify(merged, null, 2)}\n`);
  return merged;
}

/**
 * 读取仅存本机的敏感凭据（绝不直接输出给模型或面板明文）。
 * @param {string} [overrideDir]
 */
export function readSecrets(overrideDir) {
  const dir = ensureStore(overrideDir);
  const secretsPath = path.join(dir, 'secrets.json');
  const raw = readJsonFile(secretsPath, {});
  return {
    bilibiliCookie: typeof raw?.bilibiliCookie === 'string' ? raw.bilibiliCookie.trim() : '',
    bilibiliCookieFile: typeof raw?.bilibiliCookieFile === 'string' ? raw.bilibiliCookieFile.trim() : '',
  };
}

/**
 * 保存本机敏感凭据（强制 0o600 权限）。
 * @param {{ bilibiliCookie?: string, bilibiliCookieFile?: string }} patch
 * @param {string} [overrideDir]
 */
export function saveSecrets(patch, overrideDir) {
  const dir = ensureStore(overrideDir);
  const current = readSecrets(dir);
  const next = {
    bilibiliCookie:
      typeof patch?.bilibiliCookie === 'string' ? patch.bilibiliCookie.trim() : current.bilibiliCookie,
    bilibiliCookieFile:
      typeof patch?.bilibiliCookieFile === 'string' ? patch.bilibiliCookieFile.trim() : current.bilibiliCookieFile,
  };
  if (next.bilibiliCookieFile) {
    next.bilibiliCookieFile = assertSafeDirPath(next.bilibiliCookieFile, 'Cookie 文件路径必须是完整绝对路径。');
  }
  atomicWriteFile(path.join(dir, 'secrets.json'), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return {
    hasBilibiliCookie: Boolean(next.bilibiliCookie),
    hasBilibiliCookieFile: Boolean(next.bilibiliCookieFile),
  };
}

/**
 * 获取脱敏后的公开配置视图（供面板和 MCP 返回）。
 * @param {string} [overrideDir]
 */
export function getPublicConfig(overrideDir) {
  const dir = ensureStore(overrideDir);
  const cfg = readConfig(dir);
  const secrets = readSecrets(dir);
  return {
    ...cfg,
    dataDir: dir,
    credentials: {
      hasBilibiliCookie: Boolean(secrets.bilibiliCookie),
      hasBilibiliCookieFile: Boolean(secrets.bilibiliCookieFile),
    },
  };
}

export function readJobs(overrideDir) {
  const dir = ensureStore(overrideDir);
  const raw = readJsonFile(path.join(dir, 'jobs.json'), null);
  if (!Array.isArray(raw?.items)) {
    throw new PublicError('任务账本 jobs.json 结构异常，原文件已保留。', 'STORE_CORRUPT');
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : '',
    items: raw.items,
  };
}

export function saveJobs(items, overrideDir) {
  const dir = ensureStore(overrideDir);
  const payload = {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: formatLocalIso(),
    items: Array.isArray(items) ? items : [],
  };
  atomicWriteFile(path.join(dir, 'jobs.json'), `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

export function readAdopted(overrideDir) {
  const dir = ensureStore(overrideDir);
  const raw = readJsonFile(path.join(dir, 'adopted.json'), null);
  if (!raw?.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) {
    throw new PublicError('认领账本 adopted.json 结构异常，原文件已保留。', 'STORE_CORRUPT');
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : '',
    entries: raw.entries,
  };
}

export function saveAdopted(entries, overrideDir) {
  const dir = ensureStore(overrideDir);
  const payload = {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: formatLocalIso(),
    entries: entries && typeof entries === 'object' ? entries : {},
  };
  atomicWriteFile(path.join(dir, 'adopted.json'), `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

export function readState(overrideDir) {
  const dir = ensureStore(overrideDir);
  const raw = readJsonFile(path.join(dir, 'state.json'), {});
  return {
    schemaVersion: SCHEMA_VERSION,
    workerPid: Number.isInteger(raw?.workerPid) ? raw.workerPid : null,
    workerHeartbeatAt: typeof raw?.workerHeartbeatAt === 'string' ? raw.workerHeartbeatAt : '',
    lastRunAt: typeof raw?.lastRunAt === 'string' ? raw.lastRunAt : '',
    cooldownUntil: typeof raw?.cooldownUntil === 'string' ? raw.cooldownUntil : '',
    postArchiveDirty: raw?.postArchiveDirty === true,
    pausedReason: typeof raw?.pausedReason === 'string' ? raw.pausedReason : '',
    pausedAt: typeof raw?.pausedAt === 'string' ? raw.pausedAt : '',
    stats: {
      done: Number(raw?.stats?.done) || 0,
      failed: Number(raw?.stats?.failed) || 0,
      skipped: Number(raw?.stats?.skipped) || 0,
    },
  };
}

export function saveState(patch, overrideDir) {
  const dir = ensureStore(overrideDir);
  const current = readState(dir);
  const next = {
    ...current,
    ...patch,
    stats: { ...current.stats, ...(patch?.stats || {}) },
  };
  atomicWriteFile(path.join(dir, 'state.json'), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function createEmptyDiskAlertState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    active: false,
    pausedReason: '',
    firstAlertAt: '',
    lastAlertAt: '',
    lastAlertMs: 0,
    alertCount: 0,
    thresholdGb: 0,
    disks: [],
    recoveredAt: '',
  };
}

/**
 * 读取全盘余量告警冷却态（<dataDir>/disk-alert-state.json）。
 * 若文件损坏或不存在则安全回退空状态，绝不阻塞搬运主流程。
 * @param {string} [overrideDir]
 */
export function readDiskAlertState(overrideDir) {
  const dir = ensureStore(overrideDir);
  const filePath = path.join(dir, DISK_ALERT_STATE_FILENAME);
  const empty = createEmptyDiskAlertState();
  let raw;
  try {
    raw = readJsonFile(filePath, {});
  } catch {
    return empty;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  return {
    schemaVersion: SCHEMA_VERSION,
    active: Boolean(raw.active),
    pausedReason: typeof raw.pausedReason === 'string' ? raw.pausedReason : '',
    firstAlertAt: typeof raw.firstAlertAt === 'string' ? raw.firstAlertAt : '',
    lastAlertAt: typeof raw.lastAlertAt === 'string' ? raw.lastAlertAt : '',
    lastAlertMs: Number.isFinite(Number(raw.lastAlertMs)) && Number(raw.lastAlertMs) > 0 ? Math.floor(Number(raw.lastAlertMs)) : 0,
    alertCount: Number.isInteger(raw.alertCount) && raw.alertCount >= 0 ? raw.alertCount : 0,
    thresholdGb: Number.isFinite(Number(raw.thresholdGb)) && Number(raw.thresholdGb) >= 0 ? Number(raw.thresholdGb) : 0,
    disks: Array.isArray(raw.disks) ? raw.disks : [],
    recoveredAt: typeof raw.recoveredAt === 'string' ? raw.recoveredAt : '',
  };
}

/**
 * 持久化全盘余量告警冷却态（<dataDir>/disk-alert-state.json）。
 * @param {object} patch
 * @param {string} [overrideDir]
 */
export function saveDiskAlertState(patch, overrideDir) {
  const dir = ensureStore(overrideDir);
  const current = readDiskAlertState(dir);
  const next = {
    ...current,
    ...(patch && typeof patch === 'object' ? patch : {}),
    schemaVersion: SCHEMA_VERSION,
  };
  atomicWriteFile(path.join(dir, DISK_ALERT_STATE_FILENAME), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/**
 * 清除全盘余量告警冷却态（当任意写入盘恢复高于阈值时自动调用，以便下次再跌破时及时预警）。
 * @param {string} [overrideDir]
 * @param {Date} [nowDate]
 */
export function clearDiskAlertState(overrideDir, nowDate = new Date()) {
  const dir = ensureStore(overrideDir);
  const current = readDiskAlertState(dir);
  if (!current.active && !current.lastAlertMs && !current.pausedReason) {
    return { cleared: false, state: current };
  }
  const recoveredAt = formatLocalIso(nowDate);
  const next = {
    ...createEmptyDiskAlertState(),
    recoveredAt,
  };
  atomicWriteFile(path.join(dir, DISK_ALERT_STATE_FILENAME), `${JSON.stringify(next, null, 2)}\n`);
  return { cleared: true, state: next };
}

/**
 * 写入某系列的集中元数据索引（落盘在 ~/.agy-porter/indexes/<key>.json，按需可选同步写到目标目录 .porter-index.json）。
 * @param {string} seriesKey
 * @param {object} entry
 * @param {{ dataDir?: string, targetDir?: string, writeSidecar?: boolean }} [opts]
 */
export function upsertSeriesIndex(seriesKey, entry, opts = {}) {
  const dir = ensureStore(opts.dataDir);
  const safeKey = crypto.createHash('sha1').update(String(seriesKey || 'default')).digest('hex').slice(0, 16);
  const indexPath = path.join(dir, 'indexes', `${safeKey}.json`);
  const existing = readJsonFile(indexPath, {
    schemaVersion: SCHEMA_VERSION,
    seriesKey: String(seriesKey || 'default'),
    updatedAt: '',
    items: {},
  });
  const items = existing?.items && typeof existing.items === 'object' ? existing.items : {};
  items[entry.dedupeKey] = entry;
  const payload = {
    schemaVersion: SCHEMA_VERSION,
    seriesKey: String(seriesKey || 'default'),
    updatedAt: formatLocalIso(),
    count: Object.keys(items).length,
    items,
  };
  atomicWriteFile(indexPath, `${JSON.stringify(payload, null, 2)}\n`);

  if (opts.writeSidecar && opts.targetDir) {
    const safeTarget = assertSafeDirPath(opts.targetDir);
    if (fs.statSync(safeTarget, { throwIfNoEntry: false })?.isDirectory()) {
      atomicWriteFile(path.join(safeTarget, '.porter-index.json'), `${JSON.stringify(payload, null, 2)}\n`);
    }
  }
  return indexPath;
}
