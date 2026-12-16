import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertSafeDirPath, redactSecrets, sanitizeRelativeSubdir, sanitizeWebUrl } from './redact.mjs';
import { ensureStore, formatLocalIso, getDataDir, stripBom } from './store.mjs';

/**
 * 解析本机哈基信使（agy-pulse）数据目录（零侵入探测，不存在时静默跳过）。
 * @param {string} [overrideDir]
 */
export function getPulseDataDir(overrideDir) {
  const raw = overrideDir?.trim() || process.env.AGY_PULSE_HOME?.trim();
  return raw ? assertSafeDirPath(raw, 'AGY_PULSE_HOME 必须是完整绝对路径。') : path.join(os.homedir(), '.agy-pulse');
}

/**
 * 扫描并消费 ~/.agy-porter/inbox/*.json 中的外部派单请求（如 agy-pulse 自动入队或气泡一键搬运）。
 * @param {{ dataDir?: string }} [opts]
 * @returns {Array<{ filePath: string, payload: object }>}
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
      const raw = JSON.parse(stripBom(fs.readFileSync(fullPath, 'utf8')));
      if (raw && typeof raw === 'object' && typeof raw.input === 'string' && raw.input.trim()) {
        requests.push({
          filePath: fullPath,
          payload: {
            input: raw.input.trim(),
            adapter: typeof raw.adapter === 'string' ? raw.adapter.trim() : '',
            targetSubdir:
              typeof raw.targetSubdir === 'string' && raw.targetSubdir.trim()
                ? sanitizeRelativeSubdir(raw.targetSubdir)
                : '',
            series: typeof raw.series === 'string' ? raw.series.trim() : '',
            creator: typeof raw.creator === 'string' ? raw.creator.trim() : '',
            title: typeof raw.title === 'string' ? raw.title.trim() : '',
            autoApprove: raw.autoApprove !== false,
            origin: typeof raw.origin === 'string' ? raw.origin.trim() : 'agy-pulse',
            pulseMessageId: typeof raw.pulseMessageId === 'string' ? raw.pulseMessageId.trim() : '',
            sourceUrl: sanitizeWebUrl(raw.sourceUrl || raw.input),
          },
        });
      }
      fs.unlinkSync(fullPath);
    } catch {
      // 损坏的派单隔离改名避免死循环阻塞
      try {
        fs.renameSync(fullPath, `${fullPath}.invalid`);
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
  fs.closeSync(fd);

  const readActiveTickets = () => {
    const names = new Set(fs.readdirSync(lockDir));
    const active = [];
    for (const name of names) {
      if (/^\d+\.\d+-\d+-[0-9a-f-]+\.released$/.test(name)) {
        const marker = path.join(lockDir, name);
        try { fs.rmSync(marker.slice(0, -'.released'.length), { force: true }); fs.rmSync(marker, { force: true }); } catch {}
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
    const rank = readActiveTickets().reduce((max, t) => Math.max(max, t.rank), 0) + 1;
    const ranked = path.join(lockDir, `${rank}.${writer}`);
    fs.renameSync(ticketPath, ranked);
    ticketPath = ranked;
    const deadline = Date.now() + 2500;
    while (readActiveTickets().some((t) => t.rank < rank || (t.rank === rank && t.writer < writer))) {
      if (Date.now() >= deadline) throw new Error('pulse lock timeout');
      Atomics.wait(pulseLockSleep, 0, 0, 15);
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
 * 向本机已安装的哈基信使（~/.agy-pulse/messages.jsonl）回推一条精简聚合回执。
 * 遵循零侵入与静默降级：本机未装 agy-pulse 或被关闭时直接跳过，绝不抛出阻塞搬运主流程的错误。
 * @param {{ title: string, summary: string, body: string, dedupeKey: string, severity?: string, url?: string }} notice
 * @param {{ pulseDataDir?: string, enabled?: boolean }} [opts]
 */
export function pushPulseReceipt(notice, opts = {}) {
  if (opts.enabled === false) return { delivered: false, reason: 'disabled' };
  const pulseDir = getPulseDataDir(opts.pulseDataDir);
  const messagesFile = path.join(pulseDir, 'messages.jsonl');
  if (!fs.statSync(pulseDir, { throwIfNoEntry: false })?.isDirectory()) {
    return { delivered: false, reason: 'pulse-not-installed' };
  }

  try {
    return withPulseTicketLock(pulseDir, () => {
      const msgStat = fs.lstatSync(messagesFile, { throwIfNoEntry: false });
      if (msgStat && (msgStat.isSymbolicLink() || !msgStat.isFile())) {
        return { delivered: false, reason: 'invalid-target' };
      }

      const existingLines = msgStat
        ? stripBom(fs.readFileSync(messagesFile, 'utf8')).split(/\r?\n/).filter(Boolean)
        : [];
      for (const line of existingLines.slice(-200)) {
        try {
          const obj = JSON.parse(line);
          if (obj?.dedupeKey === notice.dedupeKey) {
            return { delivered: false, reason: 'duplicate' };
          }
        } catch {
          // 忽略单行解析异常
        }
      }

      const now = formatLocalIso();
      const summary = redactSecrets(String(notice.summary || '')).slice(0, 260);
      const record = {
        id: `pls-porter-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        ts: now,
        role: 'pulse',
        kind: 'signal',
        source: 'porter',
        dedupeKey: String(notice.dedupeKey || `porter:${Date.now()}`),
        title: redactSecrets(String(notice.title || '哈基搬运工回执')).slice(0, 140),
        body: redactSecrets(String(notice.body || '')).slice(0, 1600),
        url: sanitizeWebUrl(notice.url || ''),
        meta: {
          brief: summary,
          category: 'porter-receipt',
          severity: notice.severity || 'info',
        },
        createdAt: now,
        read: false,
        pinned: false,
        archived: false,
      };

      fs.appendFileSync(messagesFile, `${JSON.stringify(record)}\n`, 'utf8');
      return { delivered: true, id: record.id };
    });
  } catch (err) {
    return { delivered: false, reason: err?.message === 'pulse lock timeout' ? 'lock-busy' : 'write-error' };
  }
}
