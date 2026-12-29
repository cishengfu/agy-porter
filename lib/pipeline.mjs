import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectWriteRootsSpace, resolvePrimaryWriteRoot } from './disk.mjs';
import { clearDiskAlertIfRecovered, notifyAllDisksLow } from './pulse-bridge.mjs';
import { assertSafeDirPath, PublicError, redactSecrets } from './redact.mjs';
import {
  ensureStore,
  formatLocalIso,
  getDataDir,
  readConfig,
  readSecrets,
  renameWithWinRetry,
  saveState,
  stripBom,
  withStoreLock,
} from './store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_WORKER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'worker.mjs');

export const DEFAULT_LOCK_FILENAME = 'auto-archive.lock';
export const DEFAULT_LOCK_STALE_MS = 3 * 60 * 60 * 1000; // 3 小时防异常断电死锁
export const DEFAULT_POST_ARCHIVE_LOCK_FILENAME = 'post-archive.lock';
export const DEFAULT_POST_ARCHIVE_LOCK_STALE_MS = 15 * 60 * 1000; // 15 分钟防孤儿锁
export const DEFAULT_LOG_FILENAME = 'auto-archive.log';
export const DEFAULT_LOG_MAX_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_LOG_MAX_BACKUPS = 3;
export const DEFAULT_PULSE_TIMEOUT_MS = 3 * 60 * 1000; // 3 分钟
export const DEFAULT_PORTER_TIMEOUT_MS = 90 * 60 * 1000; // 90 分钟
export const DEFAULT_POST_ARCHIVE_TIMEOUT_MS = 10 * 60 * 1000; // 10 分钟

const MAX_CAPTURE_BYTES = 512 * 1024;
const PENDING_JOB_STATUSES = new Set(['pending', 'queued']);
const STALE_IN_PROGRESS_STATUSES = new Set(['downloading', 'verifying', 'archiving']);

function decodeOutputChunks(chunks) {
  if (!Array.isArray(chunks) || chunks.length === 0) return '';
  const buf = Buffer.concat(chunks);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gbk').decode(buf);
    } catch {
      return buf.toString('utf8');
    }
  }
}

function appendBounded(state, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (buf.length === 0) return;
  state.chunks.push(buf);
  state.total += buf.length;
  while (state.total > MAX_CAPTURE_BYTES && state.chunks.length > 0) {
    const excess = state.total - MAX_CAPTURE_BYTES;
    const head = state.chunks[0];
    if (head.length <= excess) {
      state.chunks.shift();
      state.total -= head.length;
    } else {
      state.chunks[0] = head.subarray(excess);
      state.total -= excess;
    }
  }
}

function sanitizeSimpleFilename(raw, fallback) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    /[\\/\0:]/.test(name) ||
    name.includes('..')
  ) {
    return fallback;
  }
  return name;
}

function positiveIntOr(raw, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const floored = Math.floor(n);
  if (floored < min || floored > max) return fallback;
  return floored;
}

function nonNegativeIntOr(raw, fallback, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const floored = Math.floor(n);
  if (floored < 0 || floored > max) return fallback;
  return floored;
}

/**
 * 进程存活检测（兼容 Windows / POSIX）。
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 收集本机可探测到的显式凭据值，用于日志与输出脱敏防漏网。
 * @param {string} dataDir
 * @param {string[]} [extraSecrets]
 * @returns {string[]}
 */
export function collectExplicitSecrets(dataDir, extraSecrets = []) {
  const set = new Set();
  for (const s of Array.isArray(extraSecrets) ? extraSecrets : []) {
    if (typeof s === 'string' && s.trim().length >= 6) set.add(s.trim());
  }
  try {
    const secrets = readSecrets(dataDir);
    if (secrets.bilibiliCookie) {
      set.add(secrets.bilibiliCookie);
      for (const pair of secrets.bilibiliCookie.split(';')) {
        const idx = pair.indexOf('=');
        if (idx > 0) {
          const val = pair.slice(idx + 1).trim();
          if (val.length >= 6) set.add(val);
        }
      }
    }
  } catch {
    // 忽略凭据读取异常，不阻断脱敏逻辑
  }
  return [...set];
}

/**
 * 对单行或整段日志做凭据脱敏并移除控制字符。
 * @param {string} text
 * @param {string[]} [explicitSecrets]
 * @returns {string}
 */
export function sanitizeLogText(text, explicitSecrets = []) {
  const raw = String(text ?? '').replace(/\0/g, '');
  return redactSecrets(raw, explicitSecrets);
}

/**
 * 默认流水线外置配置模板（纯开源，不含任何个人路径、盘符或凭据）。
 */
export function createDefaultPipelineConfig() {
  return {
    schemaVersion: 1,
    nodePath: '',
    pulsePollScript: '',
    porterWorkerScript: DEFAULT_WORKER_SCRIPT,
    pulseDataDir: '',
    maxJobs: 50,
    postArchiveCommand: null,
    timeouts: {
      pulseMs: DEFAULT_PULSE_TIMEOUT_MS,
      porterMs: DEFAULT_PORTER_TIMEOUT_MS,
      postArchiveMs: DEFAULT_POST_ARCHIVE_TIMEOUT_MS,
    },
    lock: {
      fileName: DEFAULT_LOCK_FILENAME,
      staleMs: DEFAULT_LOCK_STALE_MS,
    },
    log: {
      fileName: DEFAULT_LOG_FILENAME,
      maxBytes: DEFAULT_LOG_MAX_BYTES,
      maxBackups: DEFAULT_LOG_MAX_BACKUPS,
    },
  };
}

function normalizePostArchiveCommand(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const parts = raw.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean);
    if (parts.length === 0) return null;
    return {
      command: parts[0],
      args: parts.slice(1),
      cwd: '',
      timeoutMs: null,
      env: {},
    };
  }
  if (typeof raw === 'object') {
    const command = typeof raw.command === 'string' ? raw.command.trim() : '';
    if (!command) return null;
    const args = Array.isArray(raw.args) ? raw.args.map((x) => String(x)) : [];
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim()
      ? assertSafeDirPath(raw.cwd, 'postArchiveCommand.cwd 必须是完整绝对路径。')
      : '';
    const timeoutMs = raw.timeoutMs != null
      ? positiveIntOr(raw.timeoutMs, null, 1000, 24 * 60 * 60 * 1000)
      : null;
    const env = {};
    if (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) {
      for (const [k, v] of Object.entries(raw.env)) {
        if (typeof k === 'string' && k.trim() && v !== undefined && v !== null) {
          env[k.trim()] = String(v);
        }
      }
    }
    return { command, args, cwd, timeoutMs, env };
  }
  throw new PublicError('postArchiveCommand 配置格式无效，须为字符串数组或命令对象。', 'PIPELINE_CONFIG_INVALID');
}

/**
 * 读取并规范化外置流水线配置（默认 `<dataDir>/pipeline.json`）。
 * @param {{ dataDir?: string, configPath?: string }} [opts]
 */
export function readPipelineConfig(opts = {}) {
  const dataDir = ensureStore(opts.dataDir);
  const configPath = opts.configPath
    ? assertSafeDirPath(opts.configPath, 'pipeline 配置文件路径必须是完整绝对路径。')
    : path.join(dataDir, 'pipeline.json');

  const defaults = createDefaultPipelineConfig();
  const stat = fs.lstatSync(configPath, { throwIfNoEntry: false });
  if (!stat) {
    return {
      configPath,
      exists: false,
      config: defaults,
    };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PublicError(`流水线配置文件类型异常：${path.basename(configPath)}`, 'PIPELINE_CONFIG_INVALID');
  }

  let raw;
  try {
    const text = stripBom(fs.readFileSync(configPath, 'utf8')).trim();
    raw = text ? JSON.parse(text) : {};
  } catch {
    throw new PublicError(`流水线配置文件 JSON 解析失败：${path.basename(configPath)}`, 'PIPELINE_CONFIG_INVALID');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PublicError('流水线配置文件根节点必须是 JSON 对象。', 'PIPELINE_CONFIG_INVALID');
  }

  const nodePath = typeof raw.nodePath === 'string' && raw.nodePath.trim()
    ? assertSafeDirPath(raw.nodePath, 'nodePath 必须是完整绝对路径。')
    : '';
  const pulsePollScript = typeof raw.pulsePollScript === 'string' && raw.pulsePollScript.trim()
    ? assertSafeDirPath(raw.pulsePollScript, 'pulsePollScript 必须是完整绝对路径。')
    : '';
  const porterWorkerScript = typeof raw.porterWorkerScript === 'string' && raw.porterWorkerScript.trim()
    ? assertSafeDirPath(raw.porterWorkerScript, 'porterWorkerScript 必须是完整绝对路径。')
    : DEFAULT_WORKER_SCRIPT;
  const pulseDataDir = typeof raw.pulseDataDir === 'string' && raw.pulseDataDir.trim()
    ? assertSafeDirPath(raw.pulseDataDir, 'pulseDataDir 必须是完整绝对路径。')
    : '';

  const config = {
    schemaVersion: 1,
    nodePath,
    pulsePollScript,
    porterWorkerScript,
    pulseDataDir,
    maxJobs: positiveIntOr(raw.maxJobs, defaults.maxJobs, 1, 1000),
    postArchiveCommand: normalizePostArchiveCommand(raw.postArchiveCommand),
    timeouts: {
      pulseMs: positiveIntOr(raw.timeouts?.pulseMs, defaults.timeouts.pulseMs, 1000, 60 * 60 * 1000),
      porterMs: positiveIntOr(raw.timeouts?.porterMs, defaults.timeouts.porterMs, 1000, 12 * 60 * 60 * 1000),
      postArchiveMs: positiveIntOr(
        raw.timeouts?.postArchiveMs,
        defaults.timeouts.postArchiveMs,
        1000,
        6 * 60 * 60 * 1000
      ),
    },
    lock: {
      fileName: sanitizeSimpleFilename(raw.lock?.fileName, defaults.lock.fileName),
      staleMs: positiveIntOr(raw.lock?.staleMs, defaults.lock.staleMs, 1000, 7 * 24 * 60 * 60 * 1000),
    },
    log: {
      fileName: sanitizeSimpleFilename(raw.log?.fileName, defaults.log.fileName),
      maxBytes: positiveIntOr(raw.log?.maxBytes, defaults.log.maxBytes, 512, 100 * 1024 * 1024),
      maxBackups: nonNegativeIntOr(raw.log?.maxBackups, defaults.log.maxBackups, 20),
    },
  };

  return { configPath, exists: true, config };
}

/**
 * 创建带自动轮转与凭据脱敏的文件日志器（落盘 `<dataDir>/logs/<fileName>`）。
 * @param {{
 *   dataDir: string,
 *   fileName?: string,
 *   maxBytes?: number,
 *   maxBackups?: number,
 *   explicitSecrets?: string[]
 * }} opts
 */
export function createRollingLogger(opts) {
  const dataDir = assertSafeDirPath(opts.dataDir, '日志数据目录必须是完整绝对路径。');
  const logsDir = path.join(dataDir, 'logs');
  const fileName = sanitizeSimpleFilename(opts.fileName, DEFAULT_LOG_FILENAME);
  const logPath = path.join(logsDir, fileName);
  const maxBytes = positiveIntOr(opts.maxBytes, DEFAULT_LOG_MAX_BYTES, 512, 100 * 1024 * 1024);
  const maxBackups = nonNegativeIntOr(opts.maxBackups, DEFAULT_LOG_MAX_BACKUPS, 20);
  const explicitSecrets = collectExplicitSecrets(dataDir, opts.explicitSecrets);

  fs.mkdirSync(logsDir, { recursive: true });
  const logsDirStat = fs.lstatSync(logsDir, { throwIfNoEntry: false });
  if (!logsDirStat || logsDirStat.isSymbolicLink() || !logsDirStat.isDirectory()) {
    throw new PublicError('日志目录异常（疑似符号链接），已拦截写入。', 'LOG_DIR_INVALID');
  }

  function rotateIfNeeded(incomingBytes) {
    const stat = fs.lstatSync(logPath, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new PublicError('日志文件类型异常（疑似符号链接），已拦截写入。', 'LOG_FILE_INVALID');
    }
    if (stat.size <= 0 || stat.size + incomingBytes <= maxBytes) {
      return false;
    }

    if (maxBackups === 0) {
      fs.unlinkSync(logPath);
      return true;
    }

    const oldest = `${logPath}.${maxBackups}`;
    try {
      if (fs.lstatSync(oldest, { throwIfNoEntry: false })) {
        fs.unlinkSync(oldest);
      }
    } catch {
      // 忽略删除最老备份失败
    }

    for (let i = maxBackups - 1; i >= 1; i--) {
      const src = `${logPath}.${i}`;
      const dst = `${logPath}.${i + 1}`;
      const srcStat = fs.lstatSync(src, { throwIfNoEntry: false });
      if (srcStat && !srcStat.isSymbolicLink() && srcStat.isFile()) {
        renameWithWinRetry(src, dst);
      }
    }
    renameWithWinRetry(logPath, `${logPath}.1`);
    return true;
  }

  function write(level, message, meta = null) {
    const safeMsg = sanitizeLogText(message, explicitSecrets).replace(/\r?\n/g, ' | ');
    let suffix = '';
    if (meta && typeof meta === 'object') {
      try {
        suffix = ` ${sanitizeLogText(JSON.stringify(meta), explicitSecrets)}`;
      } catch {
        suffix = '';
      }
    }
    const line = `[${formatLocalIso()}] [${String(level || 'INFO').toUpperCase()}] ${safeMsg}${suffix}\n`;
    const byteLen = Buffer.byteLength(line, 'utf8');
    rotateIfNeeded(byteLen);
    fs.appendFileSync(logPath, line, 'utf8');
    return line;
  }

  return {
    logPath,
    logsDir,
    explicitSecrets,
    info: (msg, meta) => write('INFO', msg, meta),
    warn: (msg, meta) => write('WARN', msg, meta),
    error: (msg, meta) => write('ERROR', msg, meta),
    write,
  };
}

function readLockMetadata(lockPath) {
  const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!stat) return { exists: false };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PublicError('流水线锁文件类型异常（疑似符号链接），已拦截执行。', 'PIPELINE_LOCK_INVALID');
  }
  let parsed = null;
  let corrupt = false;
  try {
    const raw = stripBom(fs.readFileSync(lockPath, 'utf8')).trim();
    if (raw) {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj;
      } else {
        corrupt = true;
      }
    } else {
      corrupt = true;
    }
  } catch {
    corrupt = true;
  }
  return { exists: true, stat, parsed, corrupt };
}

/**
 * 获取原子互斥文件锁（`<dataDir>/locks/auto-archive.lock`），支持活跃锁跳过与 stale lock 自动回收。
 * @param {{
 *   dataDir: string,
 *   fileName?: string,
 *   staleMs?: number,
 *   nowFn?: () => number,
 *   isPidAliveFn?: (pid: number) => boolean
 * }} opts
 */
export function acquirePipelineLock(opts) {
  const dataDir = assertSafeDirPath(opts.dataDir, '锁数据目录必须是完整绝对路径。');
  const locksDir = path.join(dataDir, 'locks');
  const fileName = sanitizeSimpleFilename(opts.fileName, DEFAULT_LOCK_FILENAME);
  const lockPath = path.join(locksDir, fileName);
  const staleMs = positiveIntOr(opts.staleMs, DEFAULT_LOCK_STALE_MS, 1000, 7 * 24 * 60 * 60 * 1000);
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const checkPidAlive = typeof opts.isPidAliveFn === 'function' ? opts.isPidAliveFn : isProcessAlive;

  fs.mkdirSync(locksDir, { recursive: true });
  const locksDirStat = fs.lstatSync(locksDir, { throwIfNoEntry: false });
  if (!locksDirStat || locksDirStat.isSymbolicLink() || !locksDirStat.isDirectory()) {
    throw new PublicError('锁目录类型异常（疑似符号链接），已拦截执行。', 'PIPELINE_LOCK_INVALID');
  }

  const token = `${process.pid}-${nowFn()}-${crypto.randomBytes(6).toString('hex')}`;
  const host = os.hostname();
  let staleRecovered = false;
  let staleReason = '';

  const tryCreateLock = () => {
    const createdAtMs = nowFn();
    const payload = {
      pid: process.pid,
      token,
      hostname: host,
      createdAt: formatLocalIso(new Date(createdAtMs)),
      createdAtMs,
      startedBy: 'agy-porter:pipeline',
    };
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return payload;
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const payload = tryCreateLock();
      let released = false;
      const release = () => {
        if (released) return false;
        released = true;
        try {
          const current = readLockMetadata(lockPath);
          if (!current.exists) return true;
          if (current.parsed?.token && current.parsed.token !== token) {
            return false;
          }
          fs.unlinkSync(lockPath);
          return true;
        } catch {
          return false;
        }
      };
      return {
        acquired: true,
        lockPath,
        token,
        payload,
        staleRecovered,
        staleReason,
        release,
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;

      const meta = readLockMetadata(lockPath);
      if (!meta.exists) {
        continue;
      }

      const now = nowFn();
      const createdAtMs = Number.isFinite(Number(meta.parsed?.createdAtMs))
        ? Number(meta.parsed.createdAtMs)
        : meta.stat.mtimeMs;
      const ageMs = Math.max(0, now - createdAtMs);
      const holderPid = Number.isInteger(meta.parsed?.pid) ? meta.parsed.pid : null;
      const sameHost = !meta.parsed?.hostname || meta.parsed.hostname === host;

      let isStale = false;
      let reason = '';
      if (ageMs >= staleMs) {
        isStale = true;
        reason = 'age_exceeded';
      } else if (holderPid && sameHost && !checkPidAlive(holderPid)) {
        isStale = true;
        reason = 'dead_pid';
      } else if (meta.corrupt && now - meta.stat.mtimeMs > 2000) {
        isStale = true;
        reason = 'corrupt_lock';
      }

      if (!isStale) {
        return {
          acquired: false,
          lockPath,
          reason: 'lock_held',
          holder: {
            pid: holderPid,
            hostname: meta.parsed?.hostname || '',
            createdAt: meta.parsed?.createdAt || '',
            ageMs,
          },
          staleRecovered: false,
          staleReason: '',
          release: () => false,
        };
      }

      // 原子改名后删除，防止在竞态窗口误删刚刚由其他进程新建的有效锁
      const tombPath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      try {
        fs.renameSync(lockPath, tombPath);
        try {
          fs.unlinkSync(tombPath);
        } catch {
          // 忽略临时墓碑清理失败
        }
        staleRecovered = true;
        staleReason = reason;
      } catch (renameErr) {
        if (renameErr?.code !== 'ENOENT') {
          return {
            acquired: false,
            lockPath,
            reason: 'lock_held',
            holder: {
              pid: holderPid,
              hostname: meta.parsed?.hostname || '',
              createdAt: meta.parsed?.createdAt || '',
              ageMs,
            },
            staleRecovered: false,
            staleReason: '',
            release: () => false,
          };
        }
      }
    }
  }

  return {
    acquired: false,
    lockPath,
    reason: 'lock_held',
    holder: null,
    staleRecovered: false,
    staleReason: '',
    release: () => false,
  };
}

function countPendingItemsFromJsonFile(filePath) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return { exists: false, pendingCount: 0, staleInProgressCount: 0, parseError: '' };
  }
  try {
    const raw = stripBom(fs.readFileSync(filePath, 'utf8')).trim();
    if (!raw) return { exists: true, pendingCount: 0, staleInProgressCount: 0, parseError: '' };
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.items)
        ? parsed.items
        : Array.isArray(parsed?.jobs)
          ? parsed.jobs
          : [];
    let pendingCount = 0;
    let staleInProgressCount = 0;
    for (const item of list) {
      const status = typeof item?.status === 'string' ? item.status.trim() : '';
      if (PENDING_JOB_STATUSES.has(status)) {
        pendingCount++;
      } else if (STALE_IN_PROGRESS_STATUSES.has(status)) {
        staleInProgressCount++;
      }
    }
    return { exists: true, pendingCount, staleInProgressCount, parseError: '' };
  } catch (err) {
    return {
      exists: true,
      pendingCount: 0,
      staleInProgressCount: 0,
      parseError: err?.message || 'JSON 解析失败',
    };
  }
}

/**
 * 零成本探测搬运工是否有待办派单或排队任务（不启动任何子进程）。
 * 兼容真实 agy-porter 账本 `jobs.json`（`pending`）以及通用 `queue.json`（`queued`）。
 * @param {string} dataDir
 */
export function inspectPendingWork(dataDir) {
  const safeDir = assertSafeDirPath(dataDir, '数据目录必须是完整绝对路径。');
  let inboxCount = 0;
  const inboxDir = path.join(safeDir, 'inbox');
  const inboxStat = fs.lstatSync(inboxDir, { throwIfNoEntry: false });
  if (inboxStat && !inboxStat.isSymbolicLink() && inboxStat.isDirectory()) {
    for (const entry of fs.readdirSync(inboxDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.')) {
        inboxCount++;
      }
    }
  }

  const jobsCheck = countPendingItemsFromJsonFile(path.join(safeDir, 'jobs.json'));
  const queueCheck = countPendingItemsFromJsonFile(path.join(safeDir, 'queue.json'));
  const queuedJobsCount = jobsCheck.pendingCount + queueCheck.pendingCount;
  const staleInProgressCount = jobsCheck.staleInProgressCount + queueCheck.staleInProgressCount;

  return {
    hasPending: inboxCount > 0 || queuedJobsCount > 0,
    inboxCount,
    jobsPendingCount: jobsCheck.pendingCount,
    queuePendingCount: queueCheck.pendingCount,
    queuedJobsCount,
    staleInProgressCount,
  };
}

/**
 * 构造脱离 IDE 环境变量的洁净子进程环境（彻底剥离 ANTIGRAVITY_* 防止隐式依赖）。
 * @param {Record<string, string>} [extraEnv]
 */
export function buildDetachedEnv(extraEnv = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^ANTIGRAVITY_/i.test(k)) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v === undefined || v === null) continue;
    env[k] = String(v);
  }
  return env;
}

/**
 * 强制隐藏窗口执行外部子进程（windowsHide: true, shell: false），带超时强杀与输出脱敏。
 * @param {string} command
 * @param {string[]} args
 * @param {{
 *   cwd?: string,
 *   env?: Record<string, string>,
 *   timeoutMs?: number,
 *   explicitSecrets?: string[],
 *   signal?: AbortSignal
 * }} [opts]
 */
export function runSilentChild(command, args = [], opts = {}) {
  const startedAt = Date.now();
  const timeoutMs = positiveIntOr(opts.timeoutMs, 180_000, 1000, 12 * 60 * 60 * 1000);
  const explicitSecrets = Array.isArray(opts.explicitSecrets) ? opts.explicitSecrets : [];

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let forceKillTimer = null;

    let child;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd || undefined,
        env: buildDetachedEnv(opts.env),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        ok: false,
        exitCode: -1,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
        error: sanitizeLogText(err?.message || String(err), explicitSecrets),
      });
      return;
    }

    const stdoutState = { chunks: [], total: 0 };
    const stderrState = { chunks: [], total: 0 };

    child.stdout?.on('data', (chunk) => appendBounded(stdoutState, chunk));
    child.stderr?.on('data', (chunk) => appendBounded(stderrState, chunk));

    const terminateTree = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略
      }
      forceKillTimer = setTimeout(() => {
        if (child.exitCode !== null || child.killed) return;
        try {
          if (process.platform === 'win32' && child.pid) {
            spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              shell: false,
              windowsHide: true,
              stdio: 'ignore',
            });
          } else {
            child.kill('SIGKILL');
          }
        } catch {
          // 忽略强杀异常
        }
      }, 2500);
      forceKillTimer.unref?.();
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (opts.signal && onAbort) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (exitCode, spawnErr = '') => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = sanitizeLogText(decodeOutputChunks(stdoutState.chunks), explicitSecrets);
      const stderr = sanitizeLogText(decodeOutputChunks(stderrState.chunks), explicitSecrets);
      const durationMs = Date.now() - startedAt;
      let error = spawnErr ? sanitizeLogText(spawnErr, explicitSecrets) : '';
      if (!error && timedOut) error = `子进程执行超时（>${Math.round(timeoutMs / 1000)}s）`;
      if (!error && aborted) error = '子进程已被中止';
      resolve({
        ok: !error && exitCode === 0,
        exitCode: typeof exitCode === 'number' ? exitCode : -1,
        timedOut,
        aborted,
        durationMs,
        stdout,
        stderr,
        error,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateTree();
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      terminateTree();
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.on('error', (err) => {
      finish(-1, err?.message || String(err));
    });

    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : -1);
    });
  });
}

/**
 * 从子进程 stdout 中提取最后一行合法 JSON 对象。
 * @param {string} stdout
 */
export function parseLastJsonLine(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    const whole = JSON.parse(text);
    if (whole && typeof whole === 'object') return whole;
  } catch {
    // 尝试按行回溯
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // 继续向上找
    }
  }
  return null;
}

function summarizePulseOutput(stdout, stderr) {
  const lines = `${stdout || ''}\n${stderr || ''}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const informative = lines.filter((l) => !/开始执行零\s*Token\s*巡检/.test(l));
  const picked = (informative.length > 0 ? informative : lines).slice(0, 4).join(' | ');
  return picked.slice(0, 320);
}

function resolveEffectiveNodePath(configuredNodePath) {
  if (configuredNodePath && fs.statSync(configuredNodePath, { throwIfNoEntry: false })?.isFile()) {
    return configuredNodePath;
  }
  return process.execPath;
}

/**
 * 独立执行一次归档后处理钩子（例如门户增量 B 站补封 + ffprobe 补时长 + 刷新索引）。
 * 供独立 worker / MCP porter_run / 侧边栏面板手动重试在有新文件入库时自动复用，
 * 与定时流水线 Step 3 共享 post-archive.lock 互斥锁，杜绝重复触发或并发冲突。
 *
 * @param {{
 *   dataDir?: string,
 *   configPath?: string,
 *   archivedCount?: number,
 *   force?: boolean,
 *   source?: string,
 *   signal?: AbortSignal,
 *   explicitSecrets?: string[],
 *   execChildImpl?: typeof runSilentChild,
 *   nowFn?: () => number,
 *   isPidAliveFn?: (pid: number) => boolean
 * }} [opts]
 */
export async function runPostArchiveHook(opts = {}) {
  const archivedCount = Number(opts.archivedCount) || 0;
  const force = Boolean(opts.force);
  const source = String(opts.source || 'standalone').trim() || 'standalone';

  let dataDir;
  let configExists;
  let config;
  try {
    dataDir = ensureStore(opts.dataDir);
    const loaded = readPipelineConfig({
      dataDir,
      configPath: opts.configPath,
    });
    configExists = loaded.exists;
    config = loaded.config;
  } catch (err) {
    return {
      skipped: false,
      ok: false,
      exitCode: -1,
      durationMs: 0,
      source,
      error: sanitizeLogText(err?.message || String(err), opts.explicitSecrets),
    };
  }

  if (!configExists || !config.postArchiveCommand) {
    return {
      skipped: true,
      reason: 'not_configured',
      ok: true,
      exitCode: 0,
      durationMs: 0,
      source,
    };
  }

  if (!force && archivedCount <= 0) {
    return {
      skipped: true,
      reason: 'no_new_archives',
      ok: true,
      exitCode: 0,
      durationMs: 0,
      source,
    };
  }

  const logger = createRollingLogger({
    dataDir,
    fileName: config.log.fileName,
    maxBytes: config.log.maxBytes,
    maxBackups: config.log.maxBackups,
    explicitSecrets: opts.explicitSecrets,
  });

  const hookLock = acquirePipelineLock({
    dataDir,
    fileName: DEFAULT_POST_ARCHIVE_LOCK_FILENAME,
    staleMs: DEFAULT_POST_ARCHIVE_LOCK_STALE_MS,
    nowFn: opts.nowFn,
    isPidAliveFn: opts.isPidAliveFn,
  });

  if (!hookLock.acquired) {
    logger.info('standalone postArchive skipped: lock_held', {
      source,
      archivedCount,
      lockPath: hookLock.lockPath,
      holder: hookLock.holder,
    });
    return {
      skipped: true,
      reason: 'lock_held',
      ok: true,
      exitCode: 0,
      durationMs: 0,
      source,
    };
  }

  try {
    const runChild = typeof opts.execChildImpl === 'function' ? opts.execChildImpl : runSilentChild;
    const effectiveNodePath = resolveEffectiveNodePath(config.nodePath);
    const hook = config.postArchiveCommand;
    const hookCmdLower = hook.command.toLowerCase();
    const hookCmd =
      hookCmdLower === 'node' || hookCmdLower === 'node.exe' ? effectiveNodePath : hook.command;
    const hookTimeout = hook.timeoutMs || config.timeouts.postArchiveMs;

    logger.info('standalone postArchive start', { source, archivedCount, force });
    const res = await runChild(hookCmd, hook.args, {
      cwd: hook.cwd || undefined,
      env: hook.env || {},
      timeoutMs: hookTimeout,
      explicitSecrets: logger.explicitSecrets,
      signal: opts.signal,
    });
    const parsed = parseLastJsonLine(res.stdout);
    const hookOk = Boolean(res.ok && (parsed ? parsed.ok !== false : true));
    const errText = hookOk
      ? ''
      : sanitizeLogText(
          res.error || parsed?.error || summarizePulseOutput(res.stdout, res.stderr) || `exit=${res.exitCode}`,
          logger.explicitSecrets
        );

    const stepResult = {
      skipped: false,
      ok: hookOk,
      exitCode: res.exitCode,
      timedOut: Boolean(res.timedOut),
      durationMs: res.durationMs,
      source,
      ...(parsed ? { summary: parsed } : { outputSummary: summarizePulseOutput(res.stdout, res.stderr) }),
      ...(errText ? { error: errText } : {}),
    };

    if (hookOk) {
      logger.info('standalone postArchive done', {
        source,
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        mode: parsed?.mode || '',
        outcome: parsed?.refresh?.outcome || '',
        indexedItems: parsed?.refresh?.indexedItems ?? null,
        videoWorks: parsed?.refresh?.videoWorks ?? null,
      });
    } else {
      logger.error('standalone postArchive failed', {
        source,
        exitCode: res.exitCode,
        timedOut: Boolean(res.timedOut),
        durationMs: res.durationMs,
        error: errText,
      });
    }
    return stepResult;
  } catch (err) {
    const errText = sanitizeLogText(err?.message || String(err), logger.explicitSecrets);
    logger.error('standalone postArchive failed', { source, error: errText });
    return {
      skipped: false,
      ok: false,
      exitCode: -1,
      durationMs: 0,
      source,
      error: errText,
    };
  } finally {
    hookLock.release();
  }
}

/**
 * 执行完整三阶段全自动防下架流水线：
 *   Step 1: agy-pulse 零 Token 巡检（异常告警但不阻断后续存量处理）
 *   Step 2: 零成本待办探测 -> 条件拉起 agy-porter worker.mjs --once --json
 *   Step 3: 仅当 Step 2 确有新视频入库（ok && archivedCount > 0，或 --force-post-archive）时触发 postArchiveCommand
 *
 * @param {{
 *   dataDir?: string,
 *   configPath?: string,
 *   pulseDataDir?: string,
 *   forcePorter?: boolean,
 *   forcePostArchive?: boolean,
 *   skipPulse?: boolean,
 *   signal?: AbortSignal,
 *   explicitSecrets?: string[],
 *   execChildImpl?: typeof runSilentChild,
 *   nowFn?: () => number,
 *   isPidAliveFn?: (pid: number) => boolean
 * }} [opts]
 */
export async function runAutoArchivePipeline(opts = {}) {
  const startedAtMs = Date.now();
  const startedAt = formatLocalIso(new Date(startedAtMs));
  const dataDir = ensureStore(opts.dataDir);
  const { configPath, exists: configExists, config } = readPipelineConfig({
    dataDir,
    configPath: opts.configPath,
  });

  const logger = createRollingLogger({
    dataDir,
    fileName: config.log.fileName,
    maxBytes: config.log.maxBytes,
    maxBackups: config.log.maxBackups,
    explicitSecrets: opts.explicitSecrets,
  });

  const runChild = typeof opts.execChildImpl === 'function' ? opts.execChildImpl : runSilentChild;
  const effectiveNodePath = resolveEffectiveNodePath(config.nodePath);
  const effectivePulseDataDir = opts.pulseDataDir
    ? assertSafeDirPath(opts.pulseDataDir, 'pulseDataDir 必须是完整绝对路径。')
    : config.pulseDataDir;

  // 0. 并发互斥锁
  const lock = acquirePipelineLock({
    dataDir,
    fileName: config.lock.fileName,
    staleMs: config.lock.staleMs,
    nowFn: opts.nowFn,
    isPidAliveFn: opts.isPidAliveFn,
  });

  if (!lock.acquired) {
    logger.info('pipeline skipped: lock_held', {
      lockPath: lock.lockPath,
      holder: lock.holder,
    });
    return {
      ok: true,
      skipped: true,
      reason: 'lock_held',
      degraded: false,
      exitCode: 0,
      dataDir,
      configPath,
      configExists,
      logPath: logger.logPath,
      lockPath: lock.lockPath,
      lockHolder: lock.holder,
      staleLockRecovered: false,
      startedAt,
      finishedAt: formatLocalIso(),
      durationMs: Date.now() - startedAtMs,
      warnings: [],
      steps: {
        pulse: { skipped: true, reason: 'lock_held', ok: true, durationMs: 0 },
        porter: { skipped: true, reason: 'lock_held', ok: true, durationMs: 0 },
        postArchive: { skipped: true, reason: 'lock_held', ok: true, durationMs: 0 },
      },
    };
  }

  const warnings = [];
  if (lock.staleRecovered) {
    const warnText = `已自动回收过期/僵尸锁文件（reason=${lock.staleReason}）`;
    warnings.push(warnText);
    logger.warn(warnText, { lockPath: lock.lockPath });
  }

  logger.info('pipeline start', {
    pid: process.pid,
    configExists,
    forcePorter: Boolean(opts.forcePorter),
    forcePostArchive: Boolean(opts.forcePostArchive),
    skipPulse: Boolean(opts.skipPulse),
  });

  try {
    // 1. Step 1 — agy-pulse 零 Token 巡检（容错不阻断 Step 2）
    let pulseStep;
    if (opts.skipPulse) {
      pulseStep = { skipped: true, reason: 'flag_skip_pulse', ok: true, exitCode: 0, durationMs: 0, summary: '' };
      logger.info('step1 pulse skipped', { reason: 'flag_skip_pulse' });
    } else if (!config.pulsePollScript) {
      pulseStep = { skipped: true, reason: 'not_configured', ok: true, exitCode: 0, durationMs: 0, summary: '' };
      logger.info('step1 pulse skipped', { reason: 'not_configured' });
    } else if (!fs.statSync(config.pulsePollScript, { throwIfNoEntry: false })?.isFile()) {
      const msg = `pulsePollScript 不存在：${path.basename(config.pulsePollScript)}`;
      pulseStep = {
        skipped: false,
        ok: false,
        exitCode: -1,
        durationMs: 0,
        summary: '',
        error: msg,
      };
      warnings.push(`pulse 巡检失败（已容错继续 Step 2）：${msg}`);
      logger.warn('step1 pulse missing script, continuing to step2', { error: msg });
    } else {
      const pulseEnv = effectivePulseDataDir ? { AGY_PULSE_HOME: effectivePulseDataDir } : {};
      const res = await runChild(effectiveNodePath, [config.pulsePollScript], {
        cwd: path.dirname(config.pulsePollScript),
        env: pulseEnv,
        timeoutMs: config.timeouts.pulseMs,
        explicitSecrets: logger.explicitSecrets,
        signal: opts.signal,
      });
      const summary = summarizePulseOutput(res.stdout, res.stderr);
      pulseStep = {
        skipped: false,
        ok: res.ok,
        exitCode: res.exitCode,
        timedOut: Boolean(res.timedOut),
        durationMs: res.durationMs,
        summary,
        ...(res.ok ? {} : { error: res.error || summary || `exit=${res.exitCode}` }),
      };
      if (res.ok) {
        logger.info('step1 pulse done', {
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          summary,
        });
      } else {
        const errText = pulseStep.error || `exit=${res.exitCode}`;
        warnings.push(`pulse 巡检异常（exit=${res.exitCode}，已容错继续 Step 2）：${errText}`);
        logger.warn('step1 pulse failed, continuing to step2', {
          exitCode: res.exitCode,
          timedOut: Boolean(res.timedOut),
          durationMs: res.durationMs,
          error: errText,
        });
      }
    }

    // 2. Step 2 — 零成本待办探测 & 全盘余量总预警线检查 & 条件拉起 agy-porter worker
    const pendingCheck = inspectPendingWork(dataDir);
    let porterStep;
    if (!pendingCheck.hasPending && !opts.forcePorter) {
      let idlePaused = false;
      let idlePausedReason = '';
      let idleAllDisksLow = false;
      let idleDiskAlert = null;
      try {
        const porterCfg = readConfig(dataDir);
        if (resolvePrimaryWriteRoot(porterCfg)) {
          const poolCheck = await inspectWriteRootsSpace(porterCfg, {
            requiredBytes: 0,
            getFreeSpaceBytes: opts.getFreeSpaceBytes,
          });
          if (poolCheck.allDisksLow) {
            idlePaused = true;
            idlePausedReason = 'all_disks_low';
            idleAllDisksLow = true;
            const nowIso = formatLocalIso(new Date(typeof opts.nowFn === 'function' ? opts.nowFn() : Date.now()));
            await withStoreLock(dataDir, () => {
              saveState({ pausedReason: 'all_disks_low', pausedAt: nowIso }, dataDir);
            });
            idleDiskAlert = await notifyAllDisksLow(dataDir, porterCfg, poolCheck, {
              pulseDataDir: effectivePulseDataDir || undefined,
              stage: 'pipeline-check',
              alertCooldownMs: opts.alertCooldownMs,
              nowFn: opts.nowFn,
            });
            logger.warn('step2 disk pool all_disks_low detected while idle', {
              thresholdGb: poolCheck.allDisksLowThresholdGb,
              alerted: idleDiskAlert?.alerted,
              suppressed: idleDiskAlert?.suppressed,
            });
          } else {
            await clearDiskAlertIfRecovered(dataDir, { nowFn: opts.nowFn });
          }
        }
      } catch (diskErr) {
        logger.warn('step2 idle disk check warning', { error: diskErr?.message || String(diskErr) });
      }

      porterStep = {
        skipped: true,
        reason: idlePaused ? 'all_disks_low' : 'no_pending_work',
        ok: true,
        exitCode: 0,
        durationMs: 0,
        pendingCheck,
        processed: 0,
        succeeded: 0,
        failed: 0,
        archivedCount: 0,
        usedFallbackCount: 0,
        archivedPaths: [],
        paused: idlePaused,
        pausedReason: idlePausedReason,
        allDisksLow: idleAllDisksLow,
        diskAlert: idleDiskAlert,
        halted: idlePaused,
        haltReason: idlePausedReason,
      };
      logger.info('step2 porter skipped', { reason: porterStep.reason, pendingCheck, paused: idlePaused });
    } else if (!fs.statSync(config.porterWorkerScript, { throwIfNoEntry: false })?.isFile()) {
      const msg = `porterWorkerScript 不存在：${path.basename(config.porterWorkerScript)}`;
      porterStep = {
        skipped: false,
        ok: false,
        exitCode: -1,
        durationMs: 0,
        pendingCheck,
        processed: 0,
        succeeded: 0,
        failed: 0,
        archivedCount: 0,
        usedFallbackCount: 0,
        archivedPaths: [],
        paused: false,
        pausedReason: '',
        allDisksLow: false,
        diskAlert: null,
        halted: false,
        haltReason: '',
        error: msg,
      };
      logger.error('step2 porter missing worker script', { error: msg });
    } else {
      const workerArgs = [
        config.porterWorkerScript,
        '--once',
        '--json',
        '--skip-post-archive',
        '--data-dir',
        dataDir,
        '--max-jobs',
        String(config.maxJobs),
      ];
      if (effectivePulseDataDir) {
        workerArgs.push('--pulse-dir', effectivePulseDataDir);
      }
      const res = await runChild(effectiveNodePath, workerArgs, {
        cwd: path.dirname(config.porterWorkerScript),
        env: effectivePulseDataDir ? { AGY_PULSE_HOME: effectivePulseDataDir } : {},
        timeoutMs: config.timeouts.porterMs,
        explicitSecrets: logger.explicitSecrets,
        signal: opts.signal,
      });
      const parsed = parseLastJsonLine(res.stdout);
      const parseFailed = !parsed;
      const workerOk = Boolean(res.ok && parsed && parsed.ok === true);
      const archivedPaths = Array.isArray(parsed?.archivedPaths)
        ? parsed.archivedPaths.map((p) => sanitizeLogText(String(p), logger.explicitSecrets))
        : [];
      const archivedCount = Number.isFinite(Number(parsed?.archivedCount))
        ? Number(parsed.archivedCount)
        : 0;
      const errorText = workerOk
        ? ''
        : sanitizeLogText(
            res.error ||
              parsed?.error ||
              (parseFailed ? `worker 未输出有效 JSON 摘要（exit=${res.exitCode}）` : `worker 执行异常（exit=${res.exitCode}）`),
            logger.explicitSecrets
          );

      porterStep = {
        skipped: false,
        ok: workerOk,
        exitCode: res.exitCode,
        timedOut: Boolean(res.timedOut),
        durationMs: res.durationMs,
        forced: Boolean(opts.forcePorter),
        pendingCheck,
        inboxProcessed: Number(parsed?.inboxProcessed) || 0,
        inboxIngested: Number(parsed?.inboxIngested) || 0,
        processed: Number(parsed?.processed) || 0,
        succeeded: Number(parsed?.succeeded) || 0,
        failed: Number(parsed?.failed) || 0,
        awaitingApproval: Number(parsed?.awaitingApproval) || 0,
        pendingRemaining: Number(parsed?.pendingRemaining) || 0,
        archivedCount,
        usedFallbackCount: Number(parsed?.usedFallbackCount) || 0,
        archivedPaths,
        paused: Boolean(parsed?.paused),
        pausedReason: parsed?.pausedReason
          ? sanitizeLogText(String(parsed.pausedReason), logger.explicitSecrets)
          : '',
        allDisksLow: Boolean(parsed?.allDisksLow),
        diskAlert: parsed?.diskAlert || null,
        halted: Boolean(parsed?.halted),
        haltReason: parsed?.haltReason ? sanitizeLogText(String(parsed.haltReason), logger.explicitSecrets) : '',
        ...(errorText ? { error: errorText } : {}),
      };

      if (workerOk) {
        logger.info('step2 porter done', {
          durationMs: res.durationMs,
          processed: porterStep.processed,
          succeeded: porterStep.succeeded,
          failed: porterStep.failed,
          archivedCount: porterStep.archivedCount,
          usedFallbackCount: porterStep.usedFallbackCount,
          paused: porterStep.paused,
          pausedReason: porterStep.pausedReason,
          halted: porterStep.halted,
          haltReason: porterStep.haltReason,
        });
      } else {
        logger.error('step2 porter failed', {
          exitCode: res.exitCode,
          timedOut: Boolean(res.timedOut),
          durationMs: res.durationMs,
          error: errorText,
        });
      }
    }

    // 3. Step 3 — 条件触发外部后处理钩子（仅当 Step 2 确有新入库或显式 --force-post-archive）
    let postArchiveStep;
    const hasNewArchives = Boolean(
      porterStep &&
        !porterStep.skipped &&
        porterStep.ok === true &&
        Number(porterStep.archivedCount) > 0
    );

    if (!config.postArchiveCommand) {
      postArchiveStep = {
        skipped: true,
        reason: 'not_configured',
        ok: true,
        exitCode: 0,
        durationMs: 0,
      };
      logger.info('step3 postArchive skipped', { reason: 'not_configured' });
    } else if (!hasNewArchives && !opts.forcePostArchive) {
      postArchiveStep = {
        skipped: true,
        reason: 'no_new_archives',
        ok: true,
        exitCode: 0,
        durationMs: 0,
      };
      logger.info('step3 postArchive skipped', { reason: 'no_new_archives' });
    } else {
      const hookLock = acquirePipelineLock({
        dataDir,
        fileName: DEFAULT_POST_ARCHIVE_LOCK_FILENAME,
        staleMs: DEFAULT_POST_ARCHIVE_LOCK_STALE_MS,
        nowFn: opts.nowFn,
        isPidAliveFn: opts.isPidAliveFn,
      });
      if (!hookLock.acquired) {
        postArchiveStep = {
          skipped: true,
          reason: 'lock_held',
          ok: true,
          exitCode: 0,
          durationMs: 0,
        };
        logger.info('step3 postArchive skipped: lock_held', {
          lockPath: hookLock.lockPath,
          holder: hookLock.holder,
        });
      } else {
        try {
          const hook = config.postArchiveCommand;
          const hookCmdLower = hook.command.toLowerCase();
          const hookCmd =
            hookCmdLower === 'node' || hookCmdLower === 'node.exe' ? effectiveNodePath : hook.command;
          const hookTimeout = hook.timeoutMs || config.timeouts.postArchiveMs;
          const res = await runChild(hookCmd, hook.args, {
            cwd: hook.cwd || undefined,
            env: hook.env || {},
            timeoutMs: hookTimeout,
            explicitSecrets: logger.explicitSecrets,
            signal: opts.signal,
          });
          const parsed = parseLastJsonLine(res.stdout);
          const hookOk = Boolean(res.ok && (parsed ? parsed.ok !== false : true));
          const errText = hookOk
            ? ''
            : sanitizeLogText(
                res.error || parsed?.error || summarizePulseOutput(res.stdout, res.stderr) || `exit=${res.exitCode}`,
                logger.explicitSecrets
              );

          postArchiveStep = {
            skipped: false,
            ok: hookOk,
            exitCode: res.exitCode,
            timedOut: Boolean(res.timedOut),
            durationMs: res.durationMs,
            forced: Boolean(opts.forcePostArchive && !hasNewArchives),
            ...(parsed ? { summary: parsed } : { outputSummary: summarizePulseOutput(res.stdout, res.stderr) }),
            ...(errText ? { error: errText } : {}),
          };

          if (hookOk) {
            logger.info('step3 postArchive done', {
              exitCode: res.exitCode,
              durationMs: res.durationMs,
              mode: parsed?.mode || '',
              outcome: parsed?.refresh?.outcome || '',
              indexedItems: parsed?.refresh?.indexedItems ?? null,
              videoWorks: parsed?.refresh?.videoWorks ?? null,
            });
          } else {
            logger.error('step3 postArchive failed', {
              exitCode: res.exitCode,
              timedOut: Boolean(res.timedOut),
              durationMs: res.durationMs,
              error: errText,
            });
          }
        } finally {
          hookLock.release();
        }
      }
    }

    const coreOk = Boolean(porterStep.ok && postArchiveStep.ok);
    const degraded = Boolean(coreOk && warnings.length > 0);
    const exitCode = coreOk ? 0 : 1;
    const finishedAt = formatLocalIso();
    const durationMs = Date.now() - startedAtMs;

    logger.info('pipeline finish', {
      ok: coreOk,
      degraded,
      exitCode,
      durationMs,
      pulse: pulseStep.skipped ? `skipped:${pulseStep.reason}` : pulseStep.ok ? 'ok' : `warn:exit=${pulseStep.exitCode}`,
      porter: porterStep.skipped
        ? `skipped:${porterStep.reason}`
        : porterStep.ok
          ? `ok:archived=${porterStep.archivedCount}`
          : `failed:exit=${porterStep.exitCode}`,
      postArchive: postArchiveStep.skipped
        ? `skipped:${postArchiveStep.reason}`
        : postArchiveStep.ok
          ? 'ok'
          : `failed:exit=${postArchiveStep.exitCode}`,
    });

    return {
      ok: coreOk,
      skipped: false,
      reason: '',
      degraded,
      exitCode,
      paused: Boolean(porterStep.paused),
      pausedReason: porterStep.pausedReason || '',
      allDisksLow: Boolean(porterStep.allDisksLow),
      dataDir,
      configPath,
      configExists,
      logPath: logger.logPath,
      lockPath: lock.lockPath,
      staleLockRecovered: lock.staleRecovered,
      startedAt,
      finishedAt,
      durationMs,
      warnings,
      steps: {
        pulse: pulseStep,
        porter: porterStep,
        postArchive: postArchiveStep,
      },
    };
  } finally {
    lock.release();
  }
}
