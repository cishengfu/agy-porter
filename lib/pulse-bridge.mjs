import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_DISK_ALERT_COOLDOWN_HOURS, formatBytesHuman } from './disk.mjs';
import {
  PORTER_RECEIPT_CONTRACT_VERSION,
  extractItemIdentityKeys,
  extractPorterBvid,
  normalizeCanonicalBiliUrl,
  normalizePorterItemRef,
  reconcilePorterMessagesInMemory,
} from './pulse-reconcile.mjs';
import { assertSafeDirPath, PublicError, redactSecrets, sanitizeRelativeSubdir, sanitizeWebUrl } from './redact.mjs';

export {
  PORTER_RECEIPT_CONTRACT_VERSION,
  extractItemIdentityKeys,
  extractPorterBvid,
  normalizeCanonicalBiliUrl,
  normalizePorterItemRef,
  reconcilePorterMessagesInMemory,
};
import {
  clearDiskAlertState,
  decodeLedgerUtf8,
  ensureStore,
  formatLocalIso,
  getDataDir,
  readDiskAlertState,
  readSecrets,
  readState,
  saveDiskAlertState,
  saveState,
  stripBom,
  withStoreLock,
} from './store.mjs';

export const DEFAULT_DISK_ALERT_COOLDOWN_MS = DEFAULT_DISK_ALERT_COOLDOWN_HOURS * 60 * 60 * 1000;
const VALID_INBOX_KINDS = new Set(['video', 'season', 'series', 'fav', 'up-keyword']);
const VALID_TRIAGE_ROUTES = new Set(['single_download', 'series_upgrade']);

function normalizeInboxBvid(raw) {
  if (typeof raw !== 'string') return '';
  const m = /^(BV1[0-9A-Za-z]{9})$/i.exec(raw.trim());
  return m ? `BV${m[1].slice(2)}` : '';
}

function normalizeNumericId(raw) {
  if (typeof raw !== 'string' && !Number.isSafeInteger(raw)) return '';
  const text = String(raw).trim();
  return /^[1-9]\d{0,19}$/.test(text) ? text : '';
}

/**
 * 解析本机哈基信使（agy-pulse）数据目录（零侵入探测，不存在时静默跳过）。
 * @param {string} [overrideDir]
 */
export function getPulseDataDir(overrideDir) {
  const raw = overrideDir?.trim() || process.env.AGY_PULSE_HOME?.trim();
  return raw ? assertSafeDirPath(raw, 'AGY_PULSE_HOME 必须是完整绝对路径。') : path.join(os.homedir(), '.agy-pulse');
}

/**
 * 读取派单。仅在任务已落盘或已确认重复后，由消费方逐单确认。
 * @param {{ dataDir?: string }} [opts]
 * @returns {Array<{ filePath: string, inboxRequestKey: string, payload: object, acknowledge: Function }>}
 */
export function drainInboxRequests(opts = {}) {
  const dir = ensureStore(opts.dataDir);
  const inboxDir = path.join(dir, 'inbox');
  const inboxStat = fs.lstatSync(inboxDir, { throwIfNoEntry: false });
  if (!inboxStat || inboxStat.isSymbolicLink() || !inboxStat.isDirectory()) return [];

  const requests = [];
  const entries = fs
    .readdirSync(inboxDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.json') && !d.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(inboxDir, entry.name);
    try {
      const fstat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
      if (!fstat || fstat.isSymbolicLink() || !fstat.isFile() || fstat.size > 256 * 1024) {
        continue;
      }
      const content = fs.readFileSync(fullPath);
      const raw = JSON.parse(decodeLedgerUtf8(content));
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.input === 'string' && raw.input.trim()) {
        if (raw.targetSubdir !== undefined && raw.targetSubdir !== null && typeof raw.targetSubdir !== 'string') {
          throw new PublicError('派单 targetSubdir 类型无效。', 'INVALID_SUBDIR');
        }
        const safeSubdir =
          typeof raw.targetSubdir === 'string' && raw.targetSubdir.trim()
            ? sanitizeRelativeSubdir(raw.targetSubdir)
            : '';
        const rawKind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : '';
        const kind = VALID_INBOX_KINDS.has(rawKind) ? rawKind : '';
        const rawRoute = typeof raw.triageRoute === 'string' ? raw.triageRoute.trim() : '';
        const triageRoute = VALID_TRIAGE_ROUTES.has(rawRoute) ? rawRoute : '';
        const seasonId = normalizeNumericId(raw.seasonId);
        const ownerMid = normalizeNumericId(raw.ownerMid);
        const bvid =
          normalizeInboxBvid(raw.bvid) ||
          extractPorterBvid(raw.dedupeKey) ||
          extractPorterBvid(raw.sourceUrl || raw.input);
        const dedupeKey =
          typeof raw.dedupeKey === 'string' && raw.dedupeKey.trim()
            ? redactSecrets(raw.dedupeKey.trim()).slice(0, 160)
            : bvid
              ? `bilibili:video:${bvid}`
              : '';
        const seasonTitle =
          typeof raw.seasonTitle === 'string' ? redactSecrets(raw.seasonTitle.trim()).slice(0, 120) : '';
        const pulseDedupeKey =
          typeof raw.pulseDedupeKey === 'string' ? redactSecrets(raw.pulseDedupeKey.trim()).slice(0, 160) : '';
        const pulseSourceId =
          typeof raw.pulseSourceId === 'string' ? redactSecrets(raw.pulseSourceId.trim()).slice(0, 80) : '';
        const sourceUrl =
          normalizeCanonicalBiliUrl(raw.sourceUrl || raw.input) ||
          sanitizeWebUrl(raw.sourceUrl || raw.input) ||
          (bvid ? `https://www.bilibili.com/video/${bvid}` : '');
        const triageDegraded = raw.triageDegraded === true;
        if (Object.hasOwn(raw, 'pulseMailbox') &&
            (!triageDegraded || typeof raw.pulseMailbox !== 'string' || !/^[a-f0-9]{16}$/.test(raw.pulseMailbox))) {
          throw new PublicError('派单信箱摘要无效。', 'INVALID_INBOX');
        }
        const isBackfill = raw.backfillHistory === true ||
          (typeof raw.origin === 'string' && raw.origin.trim() === 'agy-pulse:series-upgrade');
        if (triageDegraded || isBackfill) {
          // 标识截断、强转或脱敏后可能撞上另一张卡。保存原始派单供人工检查。
          const pulseId = raw.pulseMessageId;
          const invalidId = (value, normalized) => value != null && value !== '' && !normalized;
          const badBinding = invalidId(raw.ownerMid, ownerMid) || invalidId(raw.seasonId, seasonId) ||
            (pulseId && (typeof pulseId !== 'string' || pulseId.length > 80 || redactSecrets(pulseId.trim()) !== pulseId)) ||
            (raw.pulseDedupeKey && raw.pulseDedupeKey !== pulseDedupeKey) ||
            (raw.pulseSourceId && raw.pulseSourceId !== pulseSourceId);
          const badVideo = triageDegraded && (
            isBackfill || (rawKind && kind !== 'video') || (rawRoute && triageRoute !== 'single_download') ||
            !pulseId || !pulseDedupeKey || raw.bvid !== bvid || !bvid ||
            (raw.sourceUrl && sourceUrl !== `https://www.bilibili.com/video/${bvid}`) ||
            (raw.dedupeKey && raw.dedupeKey !== `bilibili:video:${bvid}`) ||
            (pulseSourceId && pulseDedupeKey && pulseDedupeKey !== `bili:${pulseSourceId}:${bvid}`)
          );
          if (badBinding || badVideo) {
            throw new PublicError('派单归属字段不一致。', 'INVALID_INBOX');
          }
        }

        const requestKey = (text) => crypto.createHash('sha256').update(entry.name).update(text).digest('hex');
        const inboxRequestKey = requestKey(content);
        requests.push({
          filePath: fullPath,
          inboxRequestKey,
          acknowledge() {
            // 展开期间可能已有别的消费者确认，或同名文件已被替换。
            const current = fs.lstatSync(fullPath, { throwIfNoEntry: false });
            if (!current) return;
            if (!current.isFile() || current.size !== fstat.size ||
                requestKey(fs.readFileSync(fullPath)) !== inboxRequestKey) {
              throw new PublicError('派单已变更，保留新文件待下次处理。', 'INBOX_CHANGED');
            }
            fs.unlinkSync(fullPath);
          },
          payload: {
            requestId: typeof raw.requestId === 'string' ? raw.requestId.trim().slice(0, 80) : '',
            input: raw.input.trim(),
            adapter: typeof raw.adapter === 'string' ? raw.adapter.trim().slice(0, 40) : '',
            kind,
            bvid,
            dedupeKey,
            targetSubdir: safeSubdir,
            series: typeof raw.series === 'string' ? redactSecrets(raw.series.trim()).slice(0, 120) : '',
            creator: typeof raw.creator === 'string' ? redactSecrets(raw.creator.trim()).slice(0, 80) : '',
            title: typeof raw.title === 'string' ? redactSecrets(raw.title.trim()).slice(0, 160) : '',
            backfillHistory: raw.backfillHistory === true,
            autoApprove: raw.autoApprove !== false,
            origin: typeof raw.origin === 'string' && raw.origin.trim() ? raw.origin.trim().slice(0, 80) : 'agy-pulse',
            pulseMessageId: typeof raw.pulseMessageId === 'string' ? raw.pulseMessageId.trim().slice(0, 80) : '',
            pulseDedupeKey,
            pulseSourceId,
            sourceUrl,
            triageRoute,
            ...(triageDegraded ? { triageDegraded: true } : {}),
            ...(raw.pulseMailbox ? { pulseMailbox: raw.pulseMailbox } : {}),
            seasonId,
            seasonTitle,
            ownerMid,
          },
        });
      } else {
        throw new PublicError('派单缺少有效输入。', 'INVALID_INBOX');
      }
    } catch (err) {
      // 只有内容无效才隔离。临时读忙或文件系统异常留待下轮。
      if (!(err instanceof SyntaxError || err instanceof PublicError)) continue;
      try {
        const invalid = `${fullPath}.invalid`;
        if (!fs.lstatSync(invalid, { throwIfNoEntry: false })) fs.renameSync(fullPath, invalid);
      } catch {
        // 忽略
      }
    }
  }
  return requests;
}

/**
 * 供外部插件（如 agy-pulse）调用的标准投递函数：向 ~/.agy-porter/inbox/ 原子写入派单文件。
 * @param {object} request
 * @param {{ porterDataDir?: string }} [opts]
 */
export function dropInboxRequest(request, opts = {}) {
  const dir = getDataDir(opts.porterDataDir);
  const inboxDir = path.join(dir, 'inbox');
  fs.mkdirSync(inboxDir, { recursive: true });
  const inboxStat = fs.lstatSync(inboxDir, { throwIfNoEntry: false });
  if (!inboxStat || inboxStat.isSymbolicLink() || !inboxStat.isDirectory()) {
    throw new Error('搬运工 inbox 目录异常，已取消派单。');
  }
  const id = `req-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const target = path.join(inboxDir, `${id}.json`);
  const tmp = `${target}.tmp.${process.pid}`;
  const body = {
    schemaVersion: 1,
    requestId: id,
    createdAt: formatLocalIso(),
    ...request,
  };
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, target);
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // 忽略清理异常
    }
  }
  return { requestId: id, path: target };
}

const pulseLockSleep = new Int32Array(new SharedArrayBuffer(4));
const processStartedMicro = Math.round(performance.timeOrigin * 1000);

function withPulseTicketLock(pulseDir, fn) {
  const lockDir = path.join(pulseDir, '.write-locks');
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const lockStat = fs.lstatSync(lockDir, { throwIfNoEntry: false });
  if (!lockStat || lockStat.isSymbolicLink() || !lockStat.isDirectory()) {
    throw new Error('pulse lock invalid');
  }
  const writer = `${process.pid}-${processStartedMicro}-${crypto.randomUUID()}`;
  let ticketPath = path.join(lockDir, `0.${writer}`);
  const fd = fs.openSync(ticketPath, 'wx', 0o600);

  const readActiveTickets = () => {
    const names = new Set(fs.readdirSync(lockDir));
    const active = [];
    for (const name of names) {
      if (/^\d+\.\d+-\d+-[0-9a-f-]+\.released$/.test(name)) {
        const marker = path.join(lockDir, name);
        try {
          fs.rmSync(marker.slice(0, -'.released'.length), { force: true });
          fs.rmSync(marker, { force: true });
        } catch {}
        continue;
      }
      if (names.has(`${name}.released`)) continue;
      const m = /^(\d+)\.((\d+)-(\d+)-[0-9a-f-]+)$/.exec(name);
      if (!m || m[2] === writer) continue;
      const pid = Number(m[3]);
      if (pid === process.pid && Number(m[4]) !== processStartedMicro) {
        try { fs.rmSync(path.join(lockDir, name), { force: true }); } catch {}
        continue;
      }
      if (pid !== process.pid) {
        try {
          process.kill(pid, 0);
        } catch (err) {
          if (err?.code === 'ESRCH') {
            try { fs.rmSync(path.join(lockDir, name), { force: true }); } catch {}
            continue;
          }
        }
      }
      active.push({ rank: Number(m[1]), writer: m[2] });
    }
    return active;
  };

  try {
    fs.closeSync(fd);
    const rank = readActiveTickets().reduce((max, t) => Math.max(max, t.rank), 0) + 1;
    const ranked = path.join(lockDir, `${rank}.${writer}`);
    fs.renameSync(ticketPath, ranked);
    ticketPath = ranked;
    const deadline = performance.now() + 3000;
    while (readActiveTickets().some((t) => t.rank < rank || (t.rank === rank && t.writer < writer))) {
      if (performance.now() >= deadline) throw new Error('pulse lock timeout');
      Atomics.wait(pulseLockSleep, 0, 0, 10);
    }
    return fn();
  } finally {
    try {
      fs.rmSync(ticketPath, { force: true });
    } catch {
      try {
        fs.writeFileSync(`${ticketPath}.released`, '', { flag: 'wx', mode: 0o600 });
      } catch {
        // 忽略释放占位异常
      }
    }
  }
}

/**
 * 读取 <pulseDataDir>/config.json 的 collectors.bilibili.autoReadOnPorterSuccess 开关。
 * 缺省语义：文件缺失、损坏、字段缺失或非严格 false 时一律按 true 生效。
 * @param {string} pulseDir
 * @returns {boolean}
 */
export function readPulseAutoReadConfig(pulseDir) {
  const cfgPath = path.join(pulseDir, 'config.json');
  const stat = fs.lstatSync(cfgPath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return true;
  try {
    const raw = stripBom(fs.readFileSync(cfgPath, 'utf8')).trim();
    if (!raw) return true;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
    return parsed?.collectors?.bilibili?.autoReadOnPorterSuccess !== false;
  } catch {
    return true;
  }
}

function atomicWritePulseFile(filePath, content) {
  const targetStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isFile())) {
    throw new Error('pulse target invalid');
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  );
  let fd;
  let created = false;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    created = true;
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        created = false;
        break;
      } catch (err) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code) || attempt === 5) {
          throw err;
        }
        Atomics.wait(pulseLockSleep, 0, 0, 25 * (attempt + 1));
      }
    }

    if (process.platform !== 'win32') {
      const dirFd = fs.openSync(dir, 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        try { fs.closeSync(dirFd); } catch {}
      }
    }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    if (created) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
    }
  }
}

function syncPulseUnreadSummary(pulseDir, messages) {
  const summaryPath = path.join(pulseDir, 'unread-summary.json');
  try {
    const msgFile = path.join(pulseDir, 'messages.jsonl');
    const stat = fs.lstatSync(msgFile, { bigint: true, throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return;
    const existing = fs.lstatSync(summaryPath, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) return;

    const unreadIds = [];
    for (const m of messages) {
      if (m && !m.archived && m.kind === 'signal' && !m.read && typeof m.id === 'string' && m.id) {
        unreadIds.push(m.id);
      }
    }
    const payload = {
      schemaVersion: 1,
      sourceIno: String(stat.ino),
      sourceSize: Number(stat.size),
      sourceMtimeNs: String(stat.mtimeNs),
      unreadCount: unreadIds.length,
      unreadIds,
      updatedAt: new Date().toISOString(),
    };
    atomicWritePulseFile(summaryPath, `${JSON.stringify(payload, null, 2)}\n`);
  } catch {
    // 派生缓存更新失败不影响主消息流已提交结果；尝试移除旧缓存触发 agy-pulse 下次自动重建
    try {
      const st = fs.lstatSync(summaryPath, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isFile()) fs.unlinkSync(summaryPath);
    } catch {
      // 忽略清理异常
    }
  }
}

function readPulseMessagesLocked(messagesFile) {
  const msgStat = fs.lstatSync(messagesFile, { throwIfNoEntry: false });
  if (msgStat && (msgStat.isSymbolicLink() || !msgStat.isFile())) {
    return { invalid: true, entries: [], objects: [] };
  }
  if (!msgStat) {
    return { invalid: false, entries: [], objects: [] };
  }
  const bytes = fs.readFileSync(messagesFile);
  let raw;
  try {
    raw = decodeLedgerUtf8(bytes);
  } catch {
    return { invalid: true, entries: [], objects: [] };
  }
  const entries = [];
  const objects = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        entries.push({ kind: 'obj', data: parsed });
        objects.push(parsed);
        continue;
      }
    } catch {
      // 保留损坏/非 JSON 行原文防丢失
    }
    entries.push({ kind: 'raw', text: trimmed });
  }
  return { invalid: false, entries, objects };
}

function writePulseMessagesLocked(pulseDir, messagesFile, entries, objects) {
  const lines = entries.map((e) => (e.kind === 'obj' ? JSON.stringify(e.data) : e.text));
  const content = lines.length > 0 ? `${lines.join('\n')}\n` : '';
  atomicWritePulseFile(messagesFile, content);
  syncPulseUnreadSummary(pulseDir, objects);
}

function alreadyApplied(messages, dedupeKey) {
  return dedupeKey && messages.some((msg) => msg.dedupeKey === dedupeKey || msg.meta?.porterAppliedKey === dedupeKey);
}

/**
 * 仅执行三连销账（不追加新回执卡片），供关闭 notifyOnBatchDone 但仍开启 pulseBridge 时使用。
 * @param {{
 *   dedupeKey?: string,
 *   succeededItems?: Array<object | string>,
 *   failedItems?: Array<object | string>,
 *   awaitingApprovalItems?: Array<object | string>,
 *   failedCount?: number,
 *   awaitingApprovalCount?: number,
 *   usedFallbackCount?: number,
 * }} payload
 * @param {{ pulseDataDir?: string, enabled?: boolean, explicitSecrets?: string[], now?: Date | number }} [opts]
 */
export function reconcilePulseReadState(payload = {}, opts = {}) {
  if (opts.enabled === false) return { reconciled: false, reason: 'disabled' };
  try {
    const pulseDir = getPulseDataDir(opts.pulseDataDir);
    const messagesFile = path.join(pulseDir, 'messages.jsonl');
    const stat = fs.lstatSync(pulseDir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) {
      return { reconciled: false, reason: stat ? 'invalid-target' : 'pulse-not-installed' };
    }
    return withPulseTicketLock(pulseDir, () => {
      const autoReadEnabled = readPulseAutoReadConfig(pulseDir);
      const { invalid, entries, objects } = readPulseMessagesLocked(messagesFile);
      if (invalid) return { reconciled: false, reason: 'invalid-target' };
      if (objects.length === 0 || alreadyApplied(objects, payload.dedupeKey)) {
        return {
          reconciled: false,
          reason: objects.length ? 'duplicate' : 'empty',
          autoReadEnabled,
          markedSourceMessageIds: [],
          resolvedFailureReceiptIds: [],
          progressedFailureReceiptIds: [],
          skippedUpgradePromptIds: [],
        };
      }
      const nowDate =
        opts.now instanceof Date
          ? opts.now
          : typeof opts.now === 'number' && Number.isFinite(opts.now)
            ? new Date(opts.now)
            : new Date();
      const nowIso = nowDate.toISOString();
      const res = reconcilePorterMessagesInMemory(objects, payload, {
        autoReadEnabled,
        explicitSecrets: opts.explicitSecrets,
        nowIso,
      });
      if (res.changed) {
        // 静默对账没有回执卡，把应用键与读态一并提交，重放时保留用户后改的未读。
        if (payload.dedupeKey) {
          const touched = new Set([
            ...res.markedSourceMessageIds, ...res.resolvedFailureReceiptIds, ...res.progressedFailureReceiptIds,
          ]);
          for (const msg of objects) {
            if (touched.has(msg.id)) msg.meta = { ...msg.meta, porterAppliedKey: payload.dedupeKey };
          }
        }
        writePulseMessagesLocked(pulseDir, messagesFile, entries, objects);
      }
      return {
        reconciled: res.changed,
        autoReadEnabled: res.autoReadEnabled,
        markedSourceMessageIds: res.markedSourceMessageIds,
        resolvedFailureReceiptIds: res.resolvedFailureReceiptIds,
        progressedFailureReceiptIds: res.progressedFailureReceiptIds,
        skippedUpgradePromptIds: res.skippedUpgradePromptIds,
      };
    });
  } catch (err) {
    return { reconciled: false, reason: err?.message === 'pulse lock timeout' ? 'lock-busy' : 'write-error' };
  }
}

/**
 * 向本机已安装的哈基信使（~/.agy-pulse/messages.jsonl）单锁原子提交聚合回执与三连销账（receiptVersion: 2）。
 * 遵循零侵入与静默降级：本机未装 agy-pulse 或被关闭时直接跳过，绝不抛出阻塞搬运主流程的错误。
 * @param {{
 *   title: string,
 *   summary: string,
 *   body: string,
 *   dedupeKey: string,
 *   severity?: string,
 *   url?: string,
 *   meta?: object,
 *   succeededItems?: Array<object | string>,
 *   failedItems?: Array<object | string>,
 *   awaitingApprovalItems?: Array<object | string>,
 *   failedCount?: number,
 *   awaitingApprovalCount?: number,
 *   usedFallbackCount?: number,
 * }} notice
 * @param {{ pulseDataDir?: string, enabled?: boolean, explicitSecrets?: string[], now?: Date | number }} [opts]
 */
export function pushPulseReceipt(notice, opts = {}) {
  if (opts.enabled === false) return { delivered: false, reason: 'disabled' };
  const explicitSecrets = Array.isArray(opts.explicitSecrets) ? opts.explicitSecrets : [];

  try {
    const pulseDir = getPulseDataDir(opts.pulseDataDir);
    const messagesFile = path.join(pulseDir, 'messages.jsonl');
    const stat = fs.lstatSync(pulseDir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) {
      return { delivered: false, reason: stat ? 'invalid-target' : 'pulse-not-installed' };
    }
    return withPulseTicketLock(pulseDir, () => {
      const autoReadEnabled = readPulseAutoReadConfig(pulseDir);
      const { invalid, entries, objects } = readPulseMessagesLocked(messagesFile);
      if (invalid) return { delivered: false, reason: 'invalid-target' };

      const nowDate =
        opts.now instanceof Date
          ? opts.now
          : typeof opts.now === 'number' && Number.isFinite(opts.now)
            ? new Date(opts.now)
            : new Date();
      const nowMs = nowDate.getTime();
      const nowIso = nowDate.toISOString();
      const dedupeKey = String(notice.dedupeKey || `porter:${nowMs}`);
      if (alreadyApplied(objects, dedupeKey)) {
        return {
          delivered: false,
          reason: 'duplicate',
          autoReadEnabled,
          reconciled: false,
          markedSourceMessageIds: [],
          resolvedFailureReceiptIds: [],
          progressedFailureReceiptIds: [],
          skippedUpgradePromptIds: [],
        };
      }

      const hasBatchPayload =
        Array.isArray(notice.succeededItems) ||
        Array.isArray(notice.failedItems) ||
        Array.isArray(notice.awaitingApprovalItems) ||
        Number(notice.failedCount) > 0 ||
        Number(notice.awaitingApprovalCount) > 0;

      const reconcileRes = hasBatchPayload
        ? reconcilePorterMessagesInMemory(
            objects,
            {
              succeededItems: notice.succeededItems,
              failedItems: notice.failedItems,
              awaitingApprovalItems: notice.awaitingApprovalItems,
              failedCount: notice.failedCount,
              awaitingApprovalCount: notice.awaitingApprovalCount,
              usedFallbackCount: notice.usedFallbackCount,
              receipt: { dedupeKey },
            },
            {
              autoReadEnabled,
              explicitSecrets,
              nowIso,
            }
          )
        : null;

      const summary = redactSecrets(String(notice.summary || ''), explicitSecrets).slice(0, 260);
      const extraMeta =
        notice.meta && typeof notice.meta === 'object' && !Array.isArray(notice.meta) ? notice.meta : {};
      const record = {
        id: `pls-porter-${nowMs}-${crypto.randomBytes(3).toString('hex')}`,
        ts: nowIso,
        role: 'pulse',
        kind: 'signal',
        source: 'porter',
        dedupeKey,
        title: redactSecrets(String(notice.title || '哈基搬运工回执'), explicitSecrets).slice(0, 140),
        body: redactSecrets(String(notice.body || ''), explicitSecrets).slice(0, 1600),
        url: sanitizeWebUrl(notice.url || ''),
        meta: {
          brief: summary,
          category: 'porter-receipt',
          severity: notice.severity || 'info',
          ...extraMeta,
          ...(reconcileRes ? reconcileRes.receiptMetaPatch : {}),
        },
        createdAt: nowIso,
        read: reconcileRes ? reconcileRes.receiptRead : false,
        pinned: false,
        archived: false,
      };

      entries.push({ kind: 'obj', data: record });
      objects.push(record);
      writePulseMessagesLocked(pulseDir, messagesFile, entries, objects);

      return {
        delivered: true,
        id: record.id,
        read: record.read,
        autoReadEnabled,
        isFullSuccess: Boolean(reconcileRes?.isFullSuccess),
        batchOutcome: reconcileRes?.receiptMetaPatch?.batchOutcome || '',
        markedSourceMessageIds: reconcileRes?.markedSourceMessageIds || [],
        resolvedFailureReceiptIds: reconcileRes?.resolvedFailureReceiptIds || [],
        progressedFailureReceiptIds: reconcileRes?.progressedFailureReceiptIds || [],
        skippedUpgradePromptIds: reconcileRes?.skippedUpgradePromptIds || [],
      };
    });
  } catch (err) {
    return { delivered: false, reason: err?.message === 'pulse lock timeout' ? 'lock-busy' : 'write-error' };
  }
}

function buildDiskSnapshots(poolCheck, fallbackThresholdGb) {
  const list = Array.isArray(poolCheck?.roots)
    ? poolCheck.roots
    : Array.isArray(poolCheck?.checks)
      ? poolCheck.checks
      : [];
  const defaultThreshold =
    poolCheck?.allDisksLow && Number(poolCheck?.allDisksLowThresholdGb) > 0
      ? Number(poolCheck.allDisksLowThresholdGb)
      : Number.isFinite(Number(poolCheck?.minFreeSpaceGb))
        ? Number(poolCheck.minFreeSpaceGb)
        : Number(fallbackThresholdGb) || 0;

  return list.map((d) => ({
    root: String(d.root || ''),
    isFallback: Boolean(d.isFallback),
    accessible: Boolean(d.accessible),
    freeBytes: typeof d.freeBytes === 'number' && Number.isFinite(d.freeBytes) ? d.freeBytes : null,
    freeGb: typeof d.freeGb === 'number' && Number.isFinite(d.freeGb) ? d.freeGb : null,
    thresholdGb: Number(d.thresholdGb) > 0 ? Number(d.thresholdGb) : defaultThreshold,
    error: d.error ? String(d.error) : '',
  }));
}

/**
 * 全盘存储余量告急 24 小时冷却节流告警：
 * - 持久化于 <dataDir>/disk-alert-state.json；
 * - 默认 24 小时内同状态不重复向 agy-pulse 刷屏；
 * - 严格脱敏，绝不泄露任何 Cookie/Token 凭据。
 *
 * @param {string} dataDir
 * @param {object} cfg
 * @param {object} poolCheck
 * @param {{
 *   pulseDataDir?: string,
 *   stage?: string,
 *   job?: object | null,
 *   stagingPreserved?: boolean,
 *   stagingDir?: string,
 *   alertCooldownMs?: number,
 *   nowFn?: () => number,
 * }} [opts]
 */
export async function notifyAllDisksLow(dataDir, cfg, poolCheck, opts = {}) {
  const safeDir = ensureStore(dataDir);
  const nowMs = typeof opts.nowFn === 'function' ? Number(opts.nowFn()) : Date.now();
  const nowDate = new Date(nowMs);
  const nowIso = formatLocalIso(nowDate);
  const configuredHours = Number(cfg?.pulseBridge?.diskAlertCooldownHours);
  const defaultCooldownMs =
    Number.isFinite(configuredHours) && configuredHours >= 0
      ? Math.round(configuredHours * 60 * 60 * 1000)
      : DEFAULT_DISK_ALERT_COOLDOWN_MS;
  const cooldownMs =
    typeof opts.alertCooldownMs === 'number' && Number.isFinite(opts.alertCooldownMs) && opts.alertCooldownMs >= 0
      ? Math.round(opts.alertCooldownMs)
      : defaultCooldownMs;

  const thresholdGb =
    poolCheck?.allDisksLow && Number(poolCheck?.allDisksLowThresholdGb) > 0
      ? Number(poolCheck.allDisksLowThresholdGb)
      : Number(poolCheck?.minFreeSpaceGb ?? cfg?.minFreeSpaceGb ?? 0);
  const disks = buildDiskSnapshots(poolCheck, thresholdGb);

  let explicitSecrets = [];
  try {
    const sec = readSecrets(safeDir);
    explicitSecrets = [sec.bilibiliCookie, sec.bilibiliCookieFile].filter(Boolean);
  } catch {
    // 忽略凭据读取异常
  }

  return withStoreLock(safeDir, () => {
    const prev = readDiskAlertState(safeDir);
    const inCooldown =
      prev.active &&
      prev.lastAlertMs > 0 &&
      cooldownMs > 0 &&
      nowMs - prev.lastAlertMs < cooldownMs;

    if (inCooldown) {
      saveDiskAlertState(
        {
          active: true,
          pausedReason: 'all_disks_low',
          thresholdGb,
          disks,
        },
        safeDir
      );
      return {
        alerted: false,
        suppressed: true,
        reason: 'cooldown',
        alertCount: prev.alertCount,
        lastAlertAt: prev.lastAlertAt,
        nextAlertAt: formatLocalIso(new Date(prev.lastAlertMs + cooldownMs)),
      };
    }

    const stageLabels = {
      'pre-batch': '批次启动前全盘预检',
      'pre-fetch': '任务下载前全盘预检',
      'pre-archive': '入库落盘前全盘复检',
      'pipeline-check': '定时流水线余量巡检',
    };
    const stageLabel = stageLabels[opts.stage] || '全盘余量预检';
    const nextCount = (prev.alertCount || 0) + 1;

    const diskLines = disks.map((d) => {
      const tag = d.isFallback ? '备用盘' : '主盘';
      const detail = d.accessible
        ? `剩余 ${d.freeGb !== null ? `${d.freeGb.toFixed(2)} GB` : formatBytesHuman(d.freeBytes)}（预警线 ${d.thresholdGb} GB）`
        : `不可访问（${redactSecrets(d.error || '未知原因', explicitSecrets)}）`;
      return `- ${tag} ${d.root}：${detail}`;
    });

    const bodyLines = [
      `触发原因：ALL_DISKS_LOW（${stageLabel}）`,
      `安全状态：本批搬运已自动暂停，严禁写入目标盘，所有排队任务安全保留在待恢复态（未标为失败）。`,
      `全盘预警线：至少保留 ${thresholdGb} GB${poolCheck?.requiredBytes > 0 ? ` + 本次产物 ${formatBytesHuman(poolCheck.requiredBytes)}` : ''}`,
    ];
    if (opts.job?.title || opts.job?.id) {
      bodyLines.push(`受阻任务：${redactSecrets(opts.job.title || opts.job.id, explicitSecrets)}`);
    }
    bodyLines.push(...diskLines);
    if (opts.stagingPreserved && opts.stagingDir) {
      bodyLines.push(`暂存保护：本次已下载产物已完整保留在 ${opts.stagingDir}，未丢弃或覆盖任何文件。`);
    } else {
      bodyLines.push('已中止下载，未消耗网络流量，亦未触动已有目标文件。');
    }
    bodyLines.push('请新增硬盘（或清理空间使任意写入盘恢复高于预警线），空间恢复后将自动恢复搬运并清除告警冷却。');

    const receipt = pushPulseReceipt(
      {
        title: '⚠️ 全盘存储余量告急，请新增硬盘（搬运已自动暂停）',
        summary: redactSecrets(
          `全部 ${disks.length} 块写入盘可用空间均低于 ${thresholdGb} GB 预警线，搬运工已自动暂停并保留排队任务，请新增硬盘或释放空间。`,
          explicitSecrets
        ),
        body: redactSecrets(bodyLines.join('\n'), explicitSecrets),
        dedupeKey: `porter:all-disks-low:${nowMs}:${nextCount}`,
        severity: 'error',
      },
      {
        pulseDataDir: opts.pulseDataDir,
        enabled: cfg?.pulseBridge?.enabled !== false,
        explicitSecrets,
        now: nowDate,
      }
    );

    const statePatch = {
      active: true,
      pausedReason: 'all_disks_low',
      firstAlertAt: prev.firstAlertAt || nowIso,
      thresholdGb,
      disks,
      recoveredAt: '',
    };
    if (receipt.delivered) {
      statePatch.lastAlertAt = nowIso;
      statePatch.lastAlertMs = nowMs;
      statePatch.alertCount = nextCount;
    }
    const saved = saveDiskAlertState(statePatch, safeDir);

    return {
      alerted: Boolean(receipt.delivered),
      suppressed: false,
      reason: receipt.delivered ? 'delivered' : receipt.reason || 'not-delivered',
      receiptId: receipt.id || '',
      alertCount: saved.alertCount,
      lastAlertAt: saved.lastAlertAt,
      nextAlertAt: receipt.delivered && cooldownMs > 0 ? formatLocalIso(new Date(nowMs + cooldownMs)) : '',
    };
  });
}

/**
 * 当任意一块写入盘空间恢复高于预警线时，自动清除全盘告警冷却态与暂停标记。
 * @param {string} dataDir
 * @param {{ nowFn?: () => number }} [opts]
 */
export async function clearDiskAlertIfRecovered(dataDir, opts = {}) {
  const safeDir = ensureStore(dataDir);
  const nowMs = typeof opts.nowFn === 'function' ? Number(opts.nowFn()) : Date.now();
  const nowDate = new Date(nowMs);
  return withStoreLock(safeDir, () => {
    const res = clearDiskAlertState(safeDir, nowDate);
    const st = readState(safeDir);
    if (st.pausedReason === 'all_disks_low') {
      saveState({ pausedReason: '', pausedAt: '' }, safeDir);
    }
    return res;
  });
}
