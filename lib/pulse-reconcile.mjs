import { redactSecrets } from './redact.mjs';

/**
 * 跨插件回执与入库自动静默已读协议版本号（与 agy-pulse v0.5.1 零源码耦合对齐）。
 */
export const PORTER_RECEIPT_CONTRACT_VERSION = 2;

const MAX_RECEIPT_ITEMS = 100;
const LEGACY_TITLE_MIN_LEN = 6;

function normalizeSecretList(explicitSecrets) {
  if (Array.isArray(explicitSecrets)) {
    return explicitSecrets.filter((s) => typeof s === 'string' && s.trim().length > 0);
  }
  if (typeof explicitSecrets === 'string' && explicitSecrets.trim().length > 0) {
    return [explicitSecrets.trim()];
  }
  return [];
}

/**
 * 从任意文本/URL/dedupeKey 中提取规范化 B 站 BV 号（保留后 9 位 base58 大小写，统一前缀为 BV）。
 * @param {unknown} raw
 * @returns {string}
 */
export function extractPorterBvid(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const m = /(?:^|[^0-9A-Za-z])(BV1[0-9A-Za-z]{9})(?=$|[^0-9A-Za-z])/i.exec(text);
  return m ? `BV${m[1].slice(2)}` : '';
}

/**
 * 将来源链接规范化为稳定可比对的 canonical URL（自动归一化 B 站视频页链接，拒绝凭据/非法协议）。
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeCanonicalBiliUrl(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text) return '';
  let u;
  try {
    u = new URL(text);
  } catch {
    return '';
  }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return '';
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const isBili = host === 'bilibili.com' || host.endsWith('.bilibili.com');
  if (isBili) {
    const bvid = extractPorterBvid(u.pathname);
    if (bvid) return `https://www.bilibili.com/video/${bvid}`;
    const videoMatch = /^\/video\/([A-Za-z0-9_-]{4,40})(?:\/|$)/.exec(u.pathname);
    if (videoMatch) return `https://www.bilibili.com/video/${videoMatch[1]}`;
  }
  const cleanPath = u.pathname.replace(/\/+$/, '') || '/';
  return `${u.protocol}//${host}${u.port ? `:${u.port}` : ''}${cleanPath}`;
}

function sanitizeField(value, secretList = [], maxLen = 160) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  return redactSecrets(trimmed, secretList).slice(0, maxLen);
}

/**
 * 规范化单条搬运工批次结果项（支持成功项、失败项与待审批项，零模糊标题依赖）。
 * @param {unknown} raw
 * @param {string[] | string} [explicitSecrets]
 */
export function normalizePorterItemRef(raw, explicitSecrets = []) {
  const secretList = normalizeSecretList(explicitSecrets);
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const bvid = extractPorterBvid(trimmed);
    const sourceUrl =
      normalizeCanonicalBiliUrl(trimmed) ||
      (bvid ? `https://www.bilibili.com/video/${bvid}` : '');
    const dedupeKey = bvid ? `bilibili:video:${bvid}` : '';
    if (!bvid && !sourceUrl) return null;
    return {
      jobId: '',
      pulseMessageId: '',
      pulseDedupeKey: '',
      bvid,
      dedupeKey,
      sourceUrl,
      title: '',
      usedFallbackRoot: false,
      resolvedWriteRoot: '',
      errorCode: '',
      resolved: false,
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const jobId = sanitizeField(raw.jobId || raw.id, secretList, 80);
  const pulseMessageId = sanitizeField(
    raw.pulseMessageId || raw.pulseSourceMessageId || raw.sourceMessageId,
    secretList,
    80
  );
  const pulseDedupeKey = sanitizeField(raw.pulseDedupeKey, secretList, 160);
  const rawDedupeKey = sanitizeField(raw.dedupeKey, secretList, 160);
  const rawSourceUrl = normalizeCanonicalBiliUrl(raw.sourceUrl || raw.url || '');
  const bvid =
    extractPorterBvid(raw.bvid) ||
    extractPorterBvid(rawDedupeKey) ||
    extractPorterBvid(rawSourceUrl) ||
    extractPorterBvid(pulseDedupeKey);
  const sourceUrl = rawSourceUrl || (bvid ? `https://www.bilibili.com/video/${bvid}` : '');
  const dedupeKey = rawDedupeKey || (bvid ? `bilibili:video:${bvid}` : '');
  const title = sanitizeField(raw.title, secretList, 160);
  const resolvedWriteRoot = sanitizeField(raw.resolvedWriteRoot, secretList, 260);
  const errorCode = sanitizeField(raw.errorCode, secretList, 60);
  const usedFallbackRoot = Boolean(raw.usedFallbackRoot);
  const resolved = raw.resolved === true;

  if (!jobId && !pulseMessageId && !pulseDedupeKey && !bvid && !dedupeKey && !sourceUrl && !title) {
    return null;
  }

  return {
    jobId,
    pulseMessageId,
    pulseDedupeKey,
    bvid,
    dedupeKey,
    sourceUrl,
    title,
    usedFallbackRoot,
    resolvedWriteRoot,
    errorCode,
    resolved,
  };
}

/**
 * 提取单个搬运项的带命名空间精准身份键集合（绝不包含标题，杜绝模糊误伤）。
 * @param {ReturnType<typeof normalizePorterItemRef>} item
 * @returns {string[]}
 */
export function extractItemIdentityKeys(item) {
  if (!item || typeof item !== 'object') return [];
  const keys = [];
  if (item.pulseMessageId) keys.push(`msg:${item.pulseMessageId}`);
  if (item.pulseDedupeKey) keys.push(`pdk:${item.pulseDedupeKey}`);
  if (item.bvid) keys.push(`bvid:${item.bvid}`);
  if (item.dedupeKey) keys.push(`dk:${item.dedupeKey}`);
  if (item.sourceUrl) keys.push(`url:${item.sourceUrl}`);
  if (item.jobId) keys.push(`job:${item.jobId}`);
  return keys;
}

function uniqueStrings(list, limit = MAX_RECEIPT_ITEMS) {
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const s = raw.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

function compactReceiptItemRef(item) {
  const out = {};
  if (item.jobId) out.jobId = item.jobId;
  if (item.pulseMessageId) out.pulseMessageId = item.pulseMessageId;
  if (item.pulseDedupeKey) out.pulseDedupeKey = item.pulseDedupeKey;
  if (item.bvid) out.bvid = item.bvid;
  if (item.dedupeKey) out.dedupeKey = item.dedupeKey;
  if (item.sourceUrl) out.sourceUrl = item.sourceUrl;
  if (item.usedFallbackRoot) out.usedFallbackRoot = true;
  if (item.errorCode) out.errorCode = item.errorCode;
  if (item.resolved) out.resolved = true;
  return out;
}

export function isNonSilentReceiptDedupeKey(dk) {
  const key = String(dk || '');
  return (
    key.startsWith('porter:all-disks-low:') ||
    key.startsWith('porter:approval:') ||
    key.startsWith('porter:season-backfill:')
  );
}

/**
 * 判定一条 B 站消息是否允许通过 bvid / sourceUrl 兜底匹配自动标为已读。
 * 严格隔离未开启自动搬运的普通收藏夹、纯送学源、仅留文字索引与已监控跳过消息。
 * @param {object} msg
 */
function isEligibleForFallbackBiliAutoRead(msg) {
  const meta = msg?.meta && typeof msg.meta === 'object' ? msg.meta : {};
  if (meta.autoPorter === false) return false;
  if (meta.autoLearn === true && meta.autoPorter !== true) return false;
  if (meta.triageRoute === 'note_only' || meta.triageRoute === 'already_tracked_series') {
    return false;
  }
  return true;
}

/**
 * 判定一条 B 站消息是否为待用户决策的首次合集提级确认卡片。
 * 该卡片需要用户拍板是否升级追更，自动搬运单期保底完成后仍应保留未读提醒。
 * @param {object} msg
 */
function isPendingSeriesUpgradePrompt(msg) {
  const meta = msg?.meta && typeof msg.meta === 'object' ? msg.meta : {};
  return meta.triageRoute === 'series_upgrade' && meta.upgradePrompted === true;
}

function isReconcilableFailureReceipt(msg) {
  if (!msg || msg.kind !== 'signal' || msg.archived || msg.read) return false;
  if (msg.source !== 'porter') return false;
  const dk = String(msg.dedupeKey || '');
  if (isNonSilentReceiptDedupeKey(dk)) return false;
  const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {};
  if (Number(meta.awaitingApprovalCount) > 0 || meta.batchOutcome === 'awaiting_approval') {
    return false;
  }
  if (meta.category && meta.category !== 'porter-receipt') {
    return false;
  }
  return true;
}

/**
 * 构造已持久化历史成功回执的键集合（仅选取时间不早于目标失败回执的后续成功项，防旧成功误销新失败）。
 * @param {Array<object>} messages
 * @param {number} afterOrAtMs
 * @param {string[]} secretList
 */
function collectLaterPersistedSucceededKeys(messages, afterOrAtMs, secretList = []) {
  const keys = new Set();
  for (const m of messages) {
    if (!m || m.source !== 'porter' || m.kind !== 'signal') continue;
    const ms = Date.parse(m.ts || '');
    if (Number.isFinite(afterOrAtMs) && Number.isFinite(ms) && ms < afterOrAtMs) continue;
    const list = Array.isArray(m.meta?.succeededItems) ? m.meta.succeededItems : [];
    for (const raw of list) {
      const ref = normalizePorterItemRef(raw, secretList);
      if (!ref) continue;
      for (const k of extractItemIdentityKeys(ref)) keys.add(k);
    }
  }
  return keys;
}

/**
 * 安全解析旧版（无结构化 meta.failedItems 的）纯文本失败回执。
 * 严禁使用宽松子串匹配：优先提取每条失败行的精确 BV / URL；
 * 仅对已证实的「单条失败」历史回执在缺失 BV/URL 时允许完整精确标题相等（长度 >= 6）。
 * @param {object} msg
 */
function parseLegacyFailureReceipt(msg) {
  const dk = String(msg.dedupeKey || '');
  const batchMatch = /^porter:batch:\d+:(\d+):(\d+)(?::\d+)?(?::[0-9a-f]+)?$/.exec(dk);
  let declaredFailedCount = batchMatch ? Number(batchMatch[2]) : null;
  if (declaredFailedCount === 0) return null;

  if (declaredFailedCount === null) {
    const titleMatch = /失败\s*(\d+)\s*项/.exec(String(msg.title || ''));
    if (titleMatch) declaredFailedCount = Number(titleMatch[1]);
  }
  if (declaredFailedCount !== null && declaredFailedCount <= 0) return null;

  const failLines = String(msg.body || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .map((l) => /^-\s*❌\s+(.+)$/.exec(l)?.[1]?.trim() || '')
    .filter(Boolean);

  if (failLines.length === 0) return null;
  // 若回执正文因截断少于真实失败项数，绝不猜测，保守维持未读
  if (declaredFailedCount !== null && declaredFailedCount > failLines.length) return null;
  if (!batchMatch && declaredFailedCount === null && msg.meta?.category !== 'porter-receipt') {
    return null;
  }

  const slots = [];
  for (const line of failLines) {
    const bvid = extractPorterBvid(line) || (failLines.length === 1 ? extractPorterBvid(msg.url) : '');
    const urlMatch = /https?:\/\/[^\s<>"'「」。，｜）)]+/i.exec(line);
    const sourceUrl =
      normalizeCanonicalBiliUrl(urlMatch?.[0] || '') ||
      (failLines.length === 1 ? normalizeCanonicalBiliUrl(msg.url || '') : '') ||
      (bvid ? `https://www.bilibili.com/video/${bvid}` : '');

    if (bvid || sourceUrl) {
      slots.push({
        kind: 'exact',
        keys: uniqueStrings([
          ...(bvid ? [`bvid:${bvid}`, `dk:bilibili:video:${bvid}`] : []),
          ...(sourceUrl ? [`url:${sourceUrl}`] : []),
        ]),
      });
      continue;
    }

    const isConfirmedSingleFailure =
      failLines.length === 1 &&
      (declaredFailedCount === 1 ||
        (declaredFailedCount === null && /失败\s*1\s*项/.test(String(msg.title || ''))));
    if (!isConfirmedSingleFailure) {
      return null;
    }

    const sepIdx = line.indexOf('：');
    const exactTitle = (sepIdx > 0 ? line.slice(0, sepIdx) : '').trim();
    if (exactTitle.length < LEGACY_TITLE_MIN_LEN) {
      return null;
    }
    slots.push({
      kind: 'legacy-exact-title',
      exactTitle,
      keys: [`legacy-title:${exactTitle}`],
    });
  }

  return slots.length > 0 ? slots : null;
}

/**
 * 在内存中执行「哈基搬运工入库成功三连销账」纯逻辑（与 agy-pulse/lib/porter-reconcile.mjs 100% 同协议）：
 * 1. 计算本次新回执的 read 状态（仅当开关开启且全成功：succeeded > 0 && failed === 0 && awaitingApproval === 0 时为 true）；
 * 2. 精准匹配对应的 B 站源消息（source === 'bilibili'）标为 read: true（混合批次仅标成功项，失败项、首次合集提级卡与非搬运渠道绝不误伤）；
 * 3. 精准销账历史旧失败回执（多失败项支持跨批次累计追踪，仅当全部失败项均已入库成功时才整条标为 read: true）。
 *
 * @param {Array<object>} messages
 * @param {{
 *   succeededItems?: Array<object | string>,
 *   failedItems?: Array<object | string>,
 *   awaitingApprovalItems?: Array<object | string>,
 *   failedCount?: number,
 *   awaitingApprovalCount?: number,
 *   usedFallbackCount?: number,
 *   receipt?: { dedupeKey?: string, meta?: object } | null,
 * }} [payload]
 * @param {{
 *   autoReadEnabled?: boolean,
 *   explicitSecrets?: string[] | string,
 *   nowIso?: string,
 * }} [opts]
 */
export function reconcilePorterMessagesInMemory(messages, payload = {}, opts = {}) {
  const autoReadEnabled = opts.autoReadEnabled !== false;
  const secretList = normalizeSecretList(opts.explicitSecrets);
  const nowIso = typeof opts.nowIso === 'string' && opts.nowIso ? opts.nowIso : new Date().toISOString();

  const succeededItems = (Array.isArray(payload?.succeededItems) ? payload.succeededItems : [])
    .map((item) => normalizePorterItemRef(item, secretList))
    .filter(Boolean);
  const failedItems = (Array.isArray(payload?.failedItems) ? payload.failedItems : [])
    .map((item) => normalizePorterItemRef(item, secretList))
    .filter(Boolean);
  const awaitingApprovalItems = (
    Array.isArray(payload?.awaitingApprovalItems) ? payload.awaitingApprovalItems : []
  )
    .map((item) => normalizePorterItemRef(item, secretList))
    .filter(Boolean);

  const failedCount = Math.max(
    Number.isFinite(Number(payload?.failedCount)) ? Math.max(0, Math.floor(Number(payload.failedCount))) : 0,
    failedItems.length
  );
  const awaitingApprovalCount = Math.max(
    Number.isFinite(Number(payload?.awaitingApprovalCount))
      ? Math.max(0, Math.floor(Number(payload.awaitingApprovalCount)))
      : 0,
    awaitingApprovalItems.length
  );
  const usedFallbackCount = Math.max(
    Number.isFinite(Number(payload?.usedFallbackCount))
      ? Math.max(0, Math.floor(Number(payload.usedFallbackCount)))
      : 0,
    succeededItems.filter((item) => item.usedFallbackRoot).length
  );

  const receiptDedupeKey =
    typeof payload?.receipt?.dedupeKey === 'string' ? payload.receipt.dedupeKey.trim() : '';
  const isNonSilentType = isNonSilentReceiptDedupeKey(receiptDedupeKey);
  const isFullSuccess =
    !isNonSilentType &&
    succeededItems.length > 0 &&
    failedCount === 0 &&
    awaitingApprovalCount === 0;
  const receiptRead = Boolean(autoReadEnabled && isFullSuccess);

  const batchOutcome =
    failedCount > 0
      ? succeededItems.length > 0
        ? 'partial_failure'
        : 'failed'
      : awaitingApprovalCount > 0
        ? 'awaiting_approval'
        : 'success';

  const receiptMetaPatch = {
    receiptVersion: PORTER_RECEIPT_CONTRACT_VERSION,
    batchOutcome,
    succeededCount: succeededItems.length,
    failedCount,
    awaitingApprovalCount,
    usedFallbackCount,
    succeededItems: succeededItems.slice(0, MAX_RECEIPT_ITEMS).map(compactReceiptItemRef),
    failedItems: failedItems.slice(0, MAX_RECEIPT_ITEMS).map(compactReceiptItemRef),
    failedBvids: uniqueStrings(failedItems.map((x) => x.bvid)),
    failedSourceMessageIds: uniqueStrings(failedItems.map((x) => x.pulseMessageId)),
    failedDedupeKeys: uniqueStrings(failedItems.map((x) => x.dedupeKey || x.pulseDedupeKey)),
    resolvedFailedKeys: [],
    autoReadApplied: receiptRead,
  };

  const markedSourceMessageIds = [];
  const resolvedFailureReceiptIds = [];
  const progressedFailureReceiptIds = [];
  const skippedUpgradePromptIds = [];

  if (!autoReadEnabled || succeededItems.length === 0 || !Array.isArray(messages) || messages.length === 0) {
    return {
      changed: false,
      autoReadEnabled,
      isFullSuccess,
      receiptRead,
      markedSourceMessageIds,
      resolvedFailureReceiptIds,
      progressedFailureReceiptIds,
      skippedUpgradePromptIds,
      receiptMetaPatch,
    };
  }

  // 防同批冲突保护：若同一标识同时出现在失败或待审集合中，禁止标为已读
  const blockedKeys = new Set();
  for (const item of [...failedItems, ...awaitingApprovalItems]) {
    for (const k of extractItemIdentityKeys(item)) blockedKeys.add(k);
  }

  const effectiveSucceeded = succeededItems.filter((item) => {
    const keys = extractItemIdentityKeys(item);
    if (keys.length === 0) return Boolean(item.title);
    return !keys.some((k) => blockedKeys.has(k));
  });

  if (effectiveSucceeded.length === 0) {
    return {
      changed: false,
      autoReadEnabled,
      isFullSuccess,
      receiptRead,
      markedSourceMessageIds,
      resolvedFailureReceiptIds,
      progressedFailureReceiptIds,
      skippedUpgradePromptIds,
      receiptMetaPatch,
    };
  }

  const succeededMsgIds = new Set();
  const succeededPulseDedupeKeys = new Set();
  const succeededBvids = new Set();
  const succeededUrls = new Set();
  const succeededExactTitles = new Set();
  const currentSucceededKeys = new Set();

  for (const item of effectiveSucceeded) {
    if (item.pulseMessageId) succeededMsgIds.add(item.pulseMessageId);
    if (item.pulseDedupeKey) succeededPulseDedupeKeys.add(item.pulseDedupeKey);
    if (item.bvid) succeededBvids.add(item.bvid);
    if (item.sourceUrl) succeededUrls.add(item.sourceUrl);
    if (item.title && item.title.length >= LEGACY_TITLE_MIN_LEN) {
      succeededExactTitles.add(item.title);
    }
    for (const k of extractItemIdentityKeys(item)) currentSucceededKeys.add(k);
  }

  let changed = false;

  // 第一步：销账对应的 B 站源追更消息（严格限定 source === 'bilibili'）
  for (const msg of messages) {
    if (!msg || msg.kind !== 'signal' || msg.archived || msg.read) continue;
    if (msg.source !== 'bilibili') continue;

    const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {};
    const msgBvid = extractPorterBvid(meta.bvid || msg.url || meta.sourceUrl || msg.dedupeKey);
    const msgUrl =
      normalizeCanonicalBiliUrl(meta.sourceUrl || msg.url || '') ||
      (msgBvid ? `https://www.bilibili.com/video/${msgBvid}` : '');
    const msgDedupeKey = typeof msg.dedupeKey === 'string' ? msg.dedupeKey.trim() : '';
    const metaDedupeKey = typeof meta.dedupeKey === 'string' ? meta.dedupeKey.trim() : '';

    let matched = false;
    // 优先级 1：精准 pulseMessageId 匹配
    if (msg.id && succeededMsgIds.has(msg.id) && meta.triageRoute !== 'note_only') {
      matched = true;
    }
    // 优先级 2：精准 pulseDedupeKey 匹配
    if (
      !matched &&
      meta.autoPorter !== false &&
      meta.triageRoute !== 'note_only' &&
      meta.triageRoute !== 'already_tracked_series' &&
      ((msgDedupeKey && succeededPulseDedupeKeys.has(msgDedupeKey)) ||
        (metaDedupeKey && succeededPulseDedupeKeys.has(metaDedupeKey)))
    ) {
      matched = true;
    }
    // 优先级 3：bvid / canonical sourceUrl 精准兜底（仅作用于自动搬运/兼容历史 B 站源，绝不误伤纯送学/非搬运收藏夹）
    if (!matched && isEligibleForFallbackBiliAutoRead(msg)) {
      if ((msgBvid && succeededBvids.has(msgBvid)) || (msgUrl && succeededUrls.has(msgUrl))) {
        matched = true;
      }
    }

    if (!matched) continue;

    if (isPendingSeriesUpgradePrompt(msg)) {
      skippedUpgradePromptIds.push(msg.id);
      continue;
    }

    msg.read = true;
    changed = true;
    markedSourceMessageIds.push(msg.id);

    // 将已核实入库成功的源消息精准标识反补到本批成功键集，辅助旧失败回执的平铺 ID 销账
    if (msg.id) currentSucceededKeys.add(`msg:${msg.id}`);
    if (msgDedupeKey) currentSucceededKeys.add(`pdk:${msgDedupeKey}`);
    if (msgBvid) {
      currentSucceededKeys.add(`bvid:${msgBvid}`);
      currentSucceededKeys.add(`dk:bilibili:video:${msgBvid}`);
    }
    if (msgUrl) currentSucceededKeys.add(`url:${msgUrl}`);
  }

  // 第二步：销账历史旧搬运失败回执（支持结构化多失败累计恢复 + 历史单失败安全兼容）
  for (const msg of messages) {
    if (!isReconcilableFailureReceipt(msg)) continue;
    const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {};
    const msgTsMs = Date.parse(msg.ts || '');
    const priorResolved = new Set(
      Array.isArray(meta.resolvedFailedKeys)
        ? meta.resolvedFailedKeys.filter((k) => typeof k === 'string' && k)
        : []
    );
    const laterPersisted = collectLaterPersistedSucceededKeys(messages, msgTsMs, secretList);
    const knownResolvedKeys = new Set([...priorResolved, ...laterPersisted, ...currentSucceededKeys]);

    // 2A) 结构化 meta.failedItems（推荐 v2 协议）
    if (Array.isArray(meta.failedItems) && meta.failedItems.length > 0) {
      const declaredFailed = Number(meta.failedCount);
      if (Number.isFinite(declaredFailed) && declaredFailed > meta.failedItems.length) {
        continue; // 存在未列出的截断失败项，保守维持未读
      }

      const normalizedSlots = meta.failedItems.map((rawSlot) => ({
        raw: rawSlot,
        ref: normalizePorterItemRef(rawSlot, secretList),
      }));
      // 任一失败槽缺少可用精准标识时，拒绝盲目销账
      if (normalizedSlots.some((s) => !s.ref || extractItemIdentityKeys(s.ref).length === 0)) {
        continue;
      }

      let newlyProgressed = false;
      let allResolved = true;
      for (const slot of normalizedSlots) {
        const slotKeys = extractItemIdentityKeys(slot.ref);
        const isResolved =
          slot.ref.resolved === true || slotKeys.some((k) => knownResolvedKeys.has(k));
        if (isResolved) {
          for (const k of slotKeys) {
            if (!priorResolved.has(k)) {
              priorResolved.add(k);
              newlyProgressed = true;
            }
          }
          if (slot.raw && typeof slot.raw === 'object' && slot.raw.resolved !== true) {
            slot.raw.resolved = true;
            newlyProgressed = true;
          }
        } else {
          allResolved = false;
        }
      }

      if (newlyProgressed) {
        msg.meta = {
          ...meta,
          resolvedFailedKeys: [...priorResolved],
        };
        changed = true;
      }

      if (allResolved) {
        msg.read = true;
        msg.meta = {
          ...(msg.meta || meta),
          resolvedFailedKeys: [...priorResolved],
          reconciledAt: nowIso,
        };
        changed = true;
        resolvedFailureReceiptIds.push(msg.id);
      } else if (newlyProgressed) {
        progressedFailureReceiptIds.push(msg.id);
      }
      continue;
    }

    // 2B) 结构化平铺数组（failedBvids / failedSourceMessageIds / failedDedupeKeys）
    const flatBvids = uniqueStrings(
      Array.isArray(meta.failedBvids) ? meta.failedBvids.map(extractPorterBvid) : []
    );
    const flatMsgIds = uniqueStrings(
      Array.isArray(meta.failedSourceMessageIds)
        ? meta.failedSourceMessageIds
        : Array.isArray(meta.failedPulseMessageIds)
          ? meta.failedPulseMessageIds
          : []
    );
    const flatDks = uniqueStrings(Array.isArray(meta.failedDedupeKeys) ? meta.failedDedupeKeys : []);

    if (flatBvids.length > 0 || flatMsgIds.length > 0 || flatDks.length > 0) {
      const maxLen = Math.max(flatBvids.length, flatMsgIds.length, flatDks.length);
      const declaredFailed = Number(meta.failedCount);
      if (Number.isFinite(declaredFailed) && declaredFailed > maxLen) {
        continue;
      }

      const keyGroups = [];
      if (flatBvids.length > 0) keyGroups.push(flatBvids.map((b) => `bvid:${b}`));
      if (flatMsgIds.length > 0) keyGroups.push(flatMsgIds.map((id) => `msg:${id}`));
      if (flatDks.length > 0) {
        keyGroups.push(
          flatDks.map((dk) => {
            const b = extractPorterBvid(dk);
            return b ? [`dk:${dk}`, `pdk:${dk}`, `bvid:${b}`] : [`dk:${dk}`, `pdk:${dk}`];
          })
        );
      }

      let newlyProgressed = false;
      let allGroupsResolved = true;
      for (const group of keyGroups) {
        for (const entry of group) {
          const candidates = Array.isArray(entry) ? entry : [entry];
          if (candidates.some((k) => knownResolvedKeys.has(k))) {
            for (const k of candidates) {
              if (!priorResolved.has(k)) {
                priorResolved.add(k);
                newlyProgressed = true;
              }
            }
          } else {
            allGroupsResolved = false;
          }
        }
      }

      if (newlyProgressed) {
        msg.meta = {
          ...meta,
          resolvedFailedKeys: [...priorResolved],
        };
        changed = true;
      }
      if (allGroupsResolved) {
        msg.read = true;
        msg.meta = {
          ...(msg.meta || meta),
          resolvedFailedKeys: [...priorResolved],
          reconciledAt: nowIso,
        };
        changed = true;
        resolvedFailureReceiptIds.push(msg.id);
      } else if (newlyProgressed) {
        progressedFailureReceiptIds.push(msg.id);
      }
      continue;
    }

    // 2C) 历史旧版纯文本失败回执安全兼容（绝不使用宽松子串匹配）
    const legacySlots = parseLegacyFailureReceipt(msg);
    if (!legacySlots) continue;

    let newlyProgressed = false;
    let allResolved = true;
    for (const slot of legacySlots) {
      let resolved = false;
      if (slot.kind === 'exact') {
        resolved = slot.keys.some((k) => knownResolvedKeys.has(k));
      } else if (slot.kind === 'legacy-exact-title') {
        resolved =
          priorResolved.has(`legacy-title:${slot.exactTitle}`) ||
          succeededExactTitles.has(slot.exactTitle);
      }
      if (resolved) {
        for (const k of slot.keys) {
          if (!priorResolved.has(k)) {
            priorResolved.add(k);
            newlyProgressed = true;
          }
        }
      } else {
        allResolved = false;
      }
    }

    if (newlyProgressed) {
      msg.meta = {
        ...meta,
        resolvedFailedKeys: [...priorResolved],
      };
      changed = true;
    }
    if (allResolved) {
      msg.read = true;
      msg.meta = {
        ...(msg.meta || meta),
        resolvedFailedKeys: [...priorResolved],
        reconciledAt: nowIso,
      };
      changed = true;
      resolvedFailureReceiptIds.push(msg.id);
    } else if (newlyProgressed) {
      progressedFailureReceiptIds.push(msg.id);
    }
  }

  return {
    changed,
    autoReadEnabled,
    isFullSuccess,
    receiptRead,
    markedSourceMessageIds,
    resolvedFailureReceiptIds,
    progressedFailureReceiptIds,
    skippedUpgradePromptIds,
    receiptMetaPatch,
  };
}
