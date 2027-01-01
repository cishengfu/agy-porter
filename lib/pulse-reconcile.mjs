// 唯一真源 agy-pulse/lib/porter-reconcile.mjs。修改后原样同步到 agy-porter/lib/pulse-reconcile.mjs。
import * as localRedaction from './redact.mjs';

export const PORTER_RECEIPT_CONTRACT_VERSION = 2;
const MAX_RECEIPT_ITEMS = 100;

export function extractPorterBvid(raw) {
  const match = /(?:^|[^0-9A-Za-z])(BV1[0-9A-Za-z]{9})(?=$|[^0-9A-Za-z])/i.exec(String(raw || ''));
  return match ? `BV${match[1].slice(2)}` : '';
}

export function normalizeCanonicalBiliUrl(raw) {
  if (typeof raw !== 'string') return '';
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return '';
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return '';
  const host = url.hostname.replace(/\.$/, '');
  if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    const video = extractPorterBvid(url.pathname) || /^\/video\/([\w-]{4,40})(?:\/|$)/.exec(url.pathname)?.[1];
    if (video) return `https://www.bilibili.com/video/${video}`;
  }
  const port = url.port ? `:${url.port}` : '';
  return `${url.protocol}//${host}${port}${url.pathname.replace(/\/+$/, '') || '/'}`;
}

// 两端只用各自的本地脱敏器。信使接收 apiKey，搬运工接收 explicitSecrets 数组。
function cleanField(value, secrets, limit, identity = false) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const text = value.trim();
  const { redactPulseData, redactSecrets } = localRedaction;
  const keys = Array.isArray(secrets) ? secrets : [secrets];
  const clean = redactPulseData
    ? redactPulseData(text, ...keys.filter((key) => key?.length > 4 || key === text))
    : redactSecrets(text, keys);
  // 两条不同的标识经遮罩或截短后可能相同，不能再用来销账。
  if (identity && (clean !== text || clean.length > limit)) return '';
  return clean.slice(0, limit);
}

// 回流仅携带结构化事实。禁用任意路径、URL、认证字段和无法精确表示的编号。
export function normalizeDetectedSeason(raw, secrets = []) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = (value) => {
    if (typeof value !== 'string' && !Number.isSafeInteger(value)) return '';
    const text = String(value);
    return /^[1-9]\d{0,19}$/.test(text) ? cleanField(text, secrets, 20, true) : '';
  };
  const seasonId = id(raw.seasonId);
  const mid = id(raw.mid);
  const epCount = raw.epCount;
  const seasonTitle = cleanField(raw.seasonTitle, secrets, 120, true).replace(/^合集\s*·\s*/u, '');
  if (!seasonId || !mid || !Number.isSafeInteger(epCount) || epCount < 1 ||
      !seasonTitle || /[\x00-\x1f\x7f\\/]|^[a-z]:|^\.\.?$|(?:cookie|sessdata|bili_jct|buvid\d*|dedeuserid(?:__ckMd5)?|authorization|token|api[_-]?key|access_key)["']?\s*[:=]/i.test(seasonTitle)) return null;
  return { seasonId, seasonTitle, epCount, mid };
}

export function normalizePorterItemRef(raw, secrets = []) {
  if (typeof raw === 'string') {
    raw = { bvid: extractPorterBvid(raw), sourceUrl: raw };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = (value, max = 80) => cleanField(value, secrets, max, true);
  const jobId = id(raw.jobId || raw.id);
  const parentPulseMessageId = id(raw.parentPulseMessageId);
  const pulseMessageId = id(raw.pulseMessageId || raw.pulseSourceMessageId || raw.sourceMessageId);
  const pulseDedupeKey = id(raw.pulseDedupeKey, 160);
  const key = id(raw.dedupeKey, 160);
  const url = id(normalizeCanonicalBiliUrl(raw.sourceUrl || raw.url), 2048);
  const bvid =
    extractPorterBvid(id(raw.bvid)) ||
    extractPorterBvid(key) ||
    extractPorterBvid(url) ||
    extractPorterBvid(pulseDedupeKey);
  const title = cleanField(raw.title, secrets, 160);
  // 旧回执仍可按别名及 BV 对账，但合集证据必须带完整、未改写的单卡身份。
  const triageDegraded = raw.triageDegraded === true;
  const bound = !raw.parentPulseMessageId &&
    pulseMessageId && raw.pulseMessageId === pulseMessageId &&
    pulseDedupeKey && raw.pulseDedupeKey === pulseDedupeKey && bvid && raw.bvid === bvid &&
    (!raw.pulseSourceId || (typeof raw.pulseSourceId === 'string' &&
      pulseDedupeKey === `bili:${raw.pulseSourceId}:${bvid}`)) &&
    (!raw.dedupeKey || raw.dedupeKey === 'bilibili:video:' + bvid) &&
    [raw.sourceUrl, raw.url].every((value) => !value || value === 'https://www.bilibili.com/video/' + bvid);
  // 不能让身份不完整的降级项退回普通 BV 匹配，误读其他收藏夹的消息。
  if (triageDegraded && !bound) return null;
  const detectedSeason = triageDegraded
    ? normalizeDetectedSeason(raw.detectedSeason, secrets) : null;
  if (!jobId && !pulseMessageId && !pulseDedupeKey && !key && !bvid && !url && !title) return null;

  return {
    jobId,
    ...(parentPulseMessageId ? { parentPulseMessageId } : {}),
    pulseMessageId: pulseMessageId === parentPulseMessageId ? '' : pulseMessageId,
    pulseDedupeKey,
    bvid,
    dedupeKey: key || (bvid ? `bilibili:video:${bvid}` : ''),
    sourceUrl: url || (bvid ? `https://www.bilibili.com/video/${bvid}` : ''),
    title,
    usedFallbackRoot: Boolean(raw.usedFallbackRoot),
    resolvedWriteRoot: cleanField(raw.resolvedWriteRoot, secrets, 260),
    errorCode: cleanField(raw.errorCode, secrets, 60),
    resolved: raw.resolved === true,
    ...(triageDegraded ? { triageDegraded: true } : {}),
    ...(detectedSeason ? { detectedSeason } : {}),
  };
}

// 源卡号可能由整季共享，只能定位源消息。失败明细按视频或任务逐项确认。
export function extractItemIdentityKeys(item) {
  if (!item || typeof item !== 'object') return [];
  const keys = [];
  if (item.bvid) keys.push(`bvid:${item.bvid}`);
  if (item.dedupeKey) keys.push(`dk:${item.dedupeKey}`);
  if (item.sourceUrl) keys.push(`url:${item.sourceUrl}`);
  if (item.jobId) keys.push(`job:${item.jobId}`);
  return keys;
}

function sameItem(a, b) {
  if (a.bvid && b.bvid) return a.bvid === b.bvid;
  return (a.jobId && a.jobId === b.jobId) ||
    (a.dedupeKey && a.dedupeKey === b.dedupeKey) ||
    (a.sourceUrl && a.sourceUrl === b.sourceUrl);
}

function compact(items) {
  return items.slice(0, MAX_RECEIPT_ITEMS).map(({ title, resolvedWriteRoot, ...ref }) =>
    Object.fromEntries(Object.entries(ref).filter(([, value]) => value))
  );
}

export function isNonSilentReceiptDedupeKey(key) {
  return /^porter:(?:all-disks-low|approval|season-backfill):/.test(key);
}

function count(declared, minimum) {
  const n = Number(declared);
  return Number.isFinite(n) ? Math.max(minimum, Math.floor(n)) : minimum;
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function batchItems(batch, normalize) {
  const succeeded = list(batch.succeededItems).map(normalize).filter(Boolean);
  const failed = list(batch.failedItems).map(normalize).filter(Boolean);
  const pending = list(batch.awaitingApprovalItems).map(normalize).filter(Boolean);
  const blocked = [...failed, ...pending];
  const effective = succeeded.filter((item) => {
    if (!item.pulseMessageId && !item.pulseDedupeKey && !extractItemIdentityKeys(item).length) return false;
    return !blocked.some((bad) => sameItem(item, bad));
  });
  return { succeeded, failed, pending, blocked, effective };
}

function buildReceipt(batch, items, receiptKey, autoReadEnabled) {
  const { succeeded, failed, pending } = items;
  // 无效或截断的失败项仍计数，不能把不完整明细当成全成功。
  const failedCount = count(batch.failedCount, list(batch.failedItems).length);
  const awaitingApprovalCount = count(batch.awaitingApprovalCount, list(batch.awaitingApprovalItems).length);
  const usedFallbackCount = count(batch.usedFallbackCount, succeeded.filter((s) => s.usedFallbackRoot).length);
  const isFullSuccess =
    items.effective.length > 0 &&
    failedCount === 0 &&
    awaitingApprovalCount === 0 &&
    !isNonSilentReceiptDedupeKey(receiptKey);
  const receiptRead = autoReadEnabled && isFullSuccess;
  let batchOutcome = awaitingApprovalCount ? 'awaiting_approval' : 'success';
  if (failedCount) batchOutcome = succeeded.length ? 'partial_failure' : 'failed';

  return {
    changed: false,
    autoReadEnabled,
    isFullSuccess,
    receiptRead,
    markedSourceMessageIds: [],
    resolvedFailureReceiptIds: [],
    progressedFailureReceiptIds: [],
    skippedUpgradePromptIds: [],
    receiptMetaPatch: {
      receiptVersion: PORTER_RECEIPT_CONTRACT_VERSION,
      batchOutcome,
      succeededCount: succeeded.length,
      failedCount,
      awaitingApprovalCount,
      usedFallbackCount,
      succeededItems: compact(succeeded),
      failedItems: compact(failed),
      ...(pending.length ? { awaitingApprovalItems: compact(pending) } : {}),
      resolvedFailedKeys: [],
      autoReadApplied: receiptRead,
    },
  };
}

function isTriageSource(msg, item) {
  const meta = msg?.meta;
  if (!msg || msg.id !== item.pulseMessageId || msg.kind !== 'signal' || msg.source !== 'bilibili' ||
      (msg.role != null && msg.role !== 'pulse') ||
      msg.archived || meta?.triageDegraded !== true || meta.triageRoute !== 'single_download' ||
      typeof meta.sourceId !== 'string' || !meta.sourceId || meta.bvid !== item.bvid ||
      msg.dedupeKey !== item.pulseDedupeKey || (meta.dedupeKey && meta.dedupeKey !== msg.dedupeKey) ||
      msg.dedupeKey !== 'bili:' + meta.sourceId + ':' + item.bvid ||
      [msg.url, meta.sourceUrl].some((url) => url && url !== item.sourceUrl)) return false;
  if (item.detectedSeason && meta.ownerMid != null && meta.ownerMid !== '') {
    return (typeof meta.ownerMid === 'string' || Number.isSafeInteger(meta.ownerMid)) &&
      String(meta.ownerMid) === item.detectedSeason.mid;
  }
  return true;
}

function markSource(msg, items, result, uniqueSources) {
  const meta = msg.meta || {};
  if (meta.triageRoute === 'note_only') return;
  const url = normalizeCanonicalBiliUrl(meta.sourceUrl || msg.url);
  const bv = extractPorterBvid(meta.bvid) || extractPorterBvid(url) ||
    extractPorterBvid(msg.dedupeKey) || extractPorterBvid(meta.dedupeKey);

  function matches(item) {
    if (bv && item.bvid && bv !== item.bvid) return false;
    if (item.triageDegraded) {
      return uniqueSources.get(item.pulseMessageId) === msg && isTriageSource(msg, item);
    }
    // 显式单卡手派不依赖自动搬运开关。仅送学、已追踪等不参加视频兜底。
    if (item.pulseMessageId && item.pulseMessageId === msg.id) return true;
    if (meta.autoPorter === false || meta.triageRoute === 'already_tracked_series') return false;
    if (item.pulseDedupeKey && [msg.dedupeKey, meta.dedupeKey].includes(item.pulseDedupeKey)) return true;
    if (meta.autoLearn === true && meta.autoPorter !== true) return false;
    return (bv && bv === item.bvid) || (url && url === item.sourceUrl);
  }

  if (!items.effective.some(matches) || items.blocked.some(matches)) return;
  if (meta.triageRoute === 'series_upgrade' && meta.upgradePrompted === true) {
    result.skippedUpgradePromptIds.push(msg.id);
    return;
  }
  msg.read = true;
  result.changed = true;
  result.markedSourceMessageIds.push(msg.id);
}

function isV2Receipt(msg) {
  return msg?.kind === 'signal' && msg.source === 'porter' &&
    msg.meta?.receiptVersion === PORTER_RECEIPT_CONTRACT_VERSION &&
    (!msg.meta.category || msg.meta.category === 'porter-receipt') &&
    !isNonSilentReceiptDedupeKey(msg.dedupeKey);
}

function needsRecovery(msg) {
  const meta = msg.meta;
  if (msg.archived || msg.read || meta.reconciledAt) return false;
  if (meta.awaitingApprovalCount > 0 || meta.batchOutcome === 'awaiting_approval') return false;
  const rows = list(meta.failedItems);
  return rows.length > 0 && (meta.failedCount == null || Number(meta.failedCount) === rows.length);
}

function progressReceipt(msg, normalize, matches, result, nowIso) {
  const meta = msg.meta;
  const rows = meta.failedItems;
  const slots = rows.map(normalize);
  if (slots.some((item) => !extractItemIdentityKeys(item).length)) return;

  // 进度以单项 resolved 为准。汇总键只供展示，不反过来推断其他分集的读态。
  let advanced = false;
  for (const [i, item] of slots.entries()) {
    if (item.resolved || !matches(item)) continue;
    rows[i].resolved = true;
    item.resolved = true;
    advanced = true;
  }
  if (!advanced) return;
  meta.resolvedFailedKeys = [...new Set(slots.filter((s) => s.resolved).flatMap(extractItemIdentityKeys))];
  result.changed = true;
  if (slots.every((item) => item.resolved)) {
    msg.read = true;
    meta.reconciledAt = nowIso;
    result.resolvedFailureReceiptIds.push(msg.id);
  } else {
    result.progressedFailureReceiptIds.push(msg.id);
  }
}

// 两端调用方各自持锁、写盘。这里仅更新传入的消息，并返回新回执的读态和 v2 明细。
export function reconcilePorterMessagesInMemory(messages, payload = {}, opts = {}) {
  const secrets = opts.explicitSecrets ?? opts.apiKey ?? [];
  const normalize = (raw) => normalizePorterItemRef(raw, secrets);
  const detail = (raw) => typeof raw === 'object' ? normalize(raw) : null;
  const autoReadEnabled = opts.autoReadEnabled !== false;
  const nowIso = typeof opts.nowIso === 'string' && opts.nowIso ? opts.nowIso : new Date().toISOString();
  const key = payload?.receipt?.dedupeKey ?? payload?.dedupeKey;
  const receiptKey = typeof key === 'string' ? key.trim() : '';
  const items = batchItems(payload || {}, normalize);
  const result = buildReceipt(payload || {}, items, receiptKey, autoReadEnabled);
  const all = list(messages);
  // 信使的写入入口会在本函数之后才检查新卡重复，重放时也不能先改旧卡。
  if (receiptKey) {
    const existing = all.find((msg) => msg?.dedupeKey === receiptKey || msg?.meta?.porterAppliedKey === receiptKey);
    if (existing) {
      result.receiptRead = Boolean(existing.read);
      result.receiptMetaPatch.autoReadApplied = false;
      return result;
    }
  }
  // 只回写原降级卡，下一轮信使再按最新规则裁决。读态开关不影响元数据。
  // 下载失败也可能已成功解析详情。绝不按同标题、同 BV 或父卡作宽松匹配。
  const triaged = [...items.succeeded, ...items.blocked].filter((item) => item.triageDegraded);
  const uniqueSources = new Map();
  if (triaged.length) {
    const ids = new Set(triaged.map((item) => item.pulseMessageId));
    const keyCounts = new Map(triaged.map((item) => [item.pulseDedupeKey, 0]));
    for (const msg of all) {
      if (ids.has(msg?.id)) uniqueSources.set(msg.id, uniqueSources.has(msg.id) ? null : msg);
      if (keyCounts.has(msg?.dedupeKey)) keyCounts.set(msg.dedupeKey, keyCounts.get(msg.dedupeKey) + 1);
    }
    for (const item of triaged) {
      if (keyCounts.get(item.pulseDedupeKey) !== 1) uniqueSources.delete(item.pulseMessageId);
    }
  }
  const detections = [...items.succeeded, ...items.failed].filter((item) => item.detectedSeason);
  for (const item of detections) {
    const msg = uniqueSources.get(item.pulseMessageId);
    if (!isTriageSource(msg, item)) continue;
    const meta = msg.meta;
    if (meta.detectedSeason || (meta.triageReconciledAt && meta.triageResolution !== 'single_download')) continue;
    if (detections.some((other) => other.pulseMessageId === item.pulseMessageId &&
        (other.bvid !== item.bvid || other.detectedSeason.seasonId !== item.detectedSeason.seasonId ||
         other.detectedSeason.mid !== item.detectedSeason.mid))) continue;
    meta.detectedSeason = item.detectedSeason;
    // 仅回写元数据时也需记录静默批次，避免重放覆盖用户后来切换的读态。
    if (!payload.receipt && receiptKey) meta.porterAppliedKey = cleanField(receiptKey, secrets, 160, true);
    // 匿名接口可能先返回无合集，允许迟到的确证唤醒一次。
    if (meta.triageResolution === 'single_download') meta.triageReconciledAt = '';
    result.changed = true;
  }
  if (!autoReadEnabled || !items.effective.length) return result;

  for (const msg of all) {
    if (msg?.kind === 'signal' && msg.source === 'bilibili' && !msg.archived && !msg.read) {
      markSource(msg, items, result, uniqueSources);
    }
  }

  // 预取一次历史成功项。只采信其他回执中不早于目标失败且无同批冲突的明细。
  const receipts = all.filter(isV2Receipt);
  const failures = receipts.filter(needsRecovery);
  if (!failures.length) return result;
  const history = [];
  for (const msg of receipts) {
    const time = Date.parse(msg.ts);
    if (!Number.isFinite(time) || !list(msg.meta.succeededItems).length) continue;
    const { effective, failed } = batchItems(msg.meta, detail);
    if (msg.meta.failedCount > failed.length) continue;
    history.push({ msg, time, effective });
  }

  for (const msg of failures) {
    const time = Date.parse(msg.ts);
    const matches = (item) => {
      if (items.blocked.some((bad) => sameItem(item, bad))) return false;
      if (items.effective.some((ok) => sameItem(item, ok))) return true;
      return history.some((h) => {
        if (h.msg === msg || (msg.id && h.msg.id === msg.id)) return false;
        if (msg.dedupeKey && msg.dedupeKey === h.msg.dedupeKey) return false;
        return h.time >= time && h.effective.some((ok) => sameItem(item, ok));
      });
    };
    progressReceipt(msg, detail, matches, result, nowIso);
  }
  return result;
}
