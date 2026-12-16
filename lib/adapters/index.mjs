import { PublicError } from '../redact.mjs';
import { bilibiliAdapter } from './bilibili.mjs';

/**
 * 可插拔站点适配器注册表。
 * V1 首发实装 bilibili；V2 ArtSee 慢爬、漫画站、gallery-dl 通用画廊与网盘半自动接管按同一契约直接注册于此。
 */
const ADAPTERS = [bilibiliAdapter];

export function listAdapters() {
  return ADAPTERS.map((a) => ({
    id: a.id,
    displayName: a.displayName,
    mediaType: a.mediaType,
    requiresApprovalByDefault: Boolean(a.requiresApprovalByDefault),
  }));
}

export function getAdapterById(id) {
  return ADAPTERS.find((a) => a.id === id) || null;
}

/**
 * 自动识别输入归属哪个站点适配器并返回解析结果。
 * @param {string} input
 * @param {object} [opts]
 */
export function resolveAdapterForInput(input, opts = {}) {
  const hint = typeof opts.adapter === 'string' ? opts.adapter.trim().toLowerCase() : '';
  if (hint) {
    const target = getAdapterById(hint);
    if (!target) throw new PublicError(`未注册的搬运适配器：${hint}`, 'UNKNOWN_ADAPTER');
    const parsed = target.parse(input, opts);
    if (!parsed) throw new PublicError(`无法按 ${target.displayName} 格式解析该输入。`, 'PARSE_FAILED');
    return { adapter: target, parsed };
  }

  for (const adapter of ADAPTERS) {
    const parsed = adapter.parse(input, opts);
    if (parsed) return { adapter, parsed };
  }
  throw new PublicError(
    '当前输入暂未被任何已安装适配器识别（V1 已支持 B 站 BV 号、合集、视频列表、公开收藏夹与 UP 主空间链接）。',
    'UNSUPPORTED_INPUT'
  );
}
