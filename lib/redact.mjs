import path from 'node:path';

/**
 * 面向用户的可控业务错误，确保不泄露本机敏感凭据或内部栈噪声。
 */
export class PublicError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   */
  constructor(message, code = 'PORTER_ERROR') {
    super(String(message || '操作失败'));
    this.name = 'PublicError';
    this.code = code;
  }
}

const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const SECRET_PATTERNS = [
  /(SESSDATA\s*=\s*)[^;\s"'&]+/gi,
  /(bili_jct\s*=\s*)[^;\s"'&]+/gi,
  /(DedeUserID(?:__ckMd5)?\s*=\s*)[^;\s"'&]+/gi,
  /(buvid3\s*=\s*)[^;\s"'&]+/gi,
  /(access_key\s*=\s*)[^;\s"'&]+/gi,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(\b(?:token|api[_-]?key|sessdata|buvid\d+|bili_jct|dedeuserid)["']?\s*[:=]\s*["']?)[^\s"',;}\r\n]+/gi,
  /((?:x-portal-token|portal[-_]?token|session[-_]?token|access[-_]?token|refresh[-_]?token|auth[-_]?token)\s*[:=]\s*)[^\s"',;}\r\n]+/gi,
  /("(?:x-portal-token|portalToken|sessionToken|bilibiliCookie|access_token|refresh_token|apiKey|api_key)"\s*:\s*")[^"]+/gi,
  /((?:cookie|authorization|x-api-key)\s*[:=]\s*)[^\r\n]+/gi,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g,
];

/**
 * 脱敏文本中的高置信凭据与显式传入的敏感值。
 * @param {string} text
 * @param {string[]} [explicitSecrets]
 * @returns {string}
 */
export function redactSecrets(text, explicitSecrets = []) {
  if (typeof text !== 'string' || !text) return '';
  let out = text;
  for (const secret of explicitSecrets) {
    if (typeof secret === 'string' && secret.trim().length >= 6) {
      out = out.split(secret.trim()).join('[REDACTED]');
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    // 无捕获组时，回调的第二个参数是匹配位置。
    out = out.replace(pattern, (_, prefix) => (typeof prefix === 'string' ? prefix : '') + '[REDACTED]');
  }
  return out;
}

// 接口和下载工具可能只回显某个字段值，不能只替换整条 Cookie。
export function cookieSecrets(cookie) {
  if (!cookie || typeof cookie !== 'string') return [];
  return [cookie, ...cookie.split(';').flatMap((part) => {
    const i = part.indexOf('=');
    const value = i > 0 ? part.slice(i + 1).trim() : '';
    return value.length >= 6 ? [value] : [];
  })];
}

/**
 * 清理 URL 中的跟踪参数并拒绝携带账号密码或非 HTTP(S) 协议的链接。
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeWebUrl(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text || text.length > 2048 || /[\r\n\0\u0000-\u001f\u007f]/u.test(text)) return '';
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return '';
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    return '';
  }
  const dropParams = [
    'spm_id_from',
    'vd_source',
    'from_spmid',
    'share_source',
    'share_medium',
    'share_plat',
    'share_session_id',
    'share_tag',
    'share_times',
    'bbid',
    'ts',
    'buvid',
    'is_story_h5',
  ];
  for (const key of dropParams) {
    parsed.searchParams.delete(key);
  }
  return parsed.href;
}

/**
 * 将任意标题净化为 Windows/POSIX 均安全的文件名或单级目录名。
 * @param {string} raw
 * @param {{ maxLength?: number, fallback?: string }} [opts]
 * @returns {string}
 */
export function sanitizeFilename(raw, opts = {}) {
  const maxLength = Number.isInteger(opts.maxLength) && opts.maxLength >= 16 ? opts.maxLength : 120;
  const fallback = typeof opts.fallback === 'string' && opts.fallback.trim() ? opts.fallback.trim() : 'untitled';

  let name = String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();

  // 去掉首尾连续点号或空格（Windows 禁止文件/目录以点或空格结尾）
  name = name.replace(/^[.\s]+|[.\s]+$/g, '');

  if (!name || name === '.' || name === '..') {
    name = fallback;
  }
  if (WIN_RESERVED_RE.test(name)) {
    name = `_${name}`;
  }
  if (name.length > maxLength) {
    name = name.slice(0, maxLength).replace(/[.\s]+$/g, '') || fallback;
  }
  return name;
}

/**
 * 净化媒体文件名并保留扩展名与 `.BVID.CID` 后缀，仅对标题主干做安全截断，
 * 避免长标题硬截断丢失扩展名或破坏视频与同名 `.xml` 弹幕配对。
 * @param {string} raw
 * @param {{ maxLength?: number, fallback?: string }} [opts]
 * @returns {string}
 */
export function sanitizeMediaFilename(raw, opts = {}) {
  const maxLength = Number.isInteger(opts.maxLength) && opts.maxLength >= 32 ? opts.maxLength : 150;
  const fallback = typeof opts.fallback === 'string' && opts.fallback.trim() ? opts.fallback.trim() : 'untitled';
  const rawStr = String(raw || '').replace(/[\u0000-\u001f\u007f]/gu, '').trim();
  if (!rawStr) return sanitizeFilename(fallback, { maxLength, fallback });

  const extMatch = /(\.[A-Za-z0-9]{1,8})$/.exec(rawStr);
  const ext = extMatch ? extMatch[1] : '';
  const withoutExt = ext ? rawStr.slice(0, -ext.length) : rawStr;

  const idMatch = /^(.*?)(_P\d+)?\.(BV1[0-9A-Za-z]{9})(?:\.(\d{5,15}))?$/i.exec(withoutExt);
  if (idMatch) {
    const rawTitle = idMatch[1] || '';
    const partSuffix = idMatch[2] || '';
    const bvid = `BV${idMatch[3].slice(2)}`;
    const cid = idMatch[4] ? `.${idMatch[4]}` : '';
    const tail = `${partSuffix}.${bvid}${cid}${ext}`;
    const stemBudget = Math.max(12, maxLength - tail.length);
    const cleanTitle = rawTitle.replace(/^[.\s]+|[.\s]+$/g, '')
      ? sanitizeFilename(rawTitle, { maxLength: stemBudget, fallback: bvid })
      : '';
    return cleanTitle ? `${cleanTitle}${tail}` : `${bvid}${cid}${ext}`;
  }

  const stemBudget = Math.max(16, maxLength - ext.length);
  const cleanStem = sanitizeFilename(withoutExt, { maxLength: stemBudget, fallback });
  return `${cleanStem}${ext}`;
}

/**
 * 校验并规范化相对子目录路径（例如 `B站 - up主合集/示例UP主/示例合集`），严禁绝对路径与 `..` 穿越。
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeRelativeSubdir(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new PublicError('相对子目录包含非法控制字符。', 'INVALID_SUBDIR');
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || /^[\\/]{2}/.test(trimmed)) {
    throw new PublicError('相对子目录不能是绝对路径或盘符路径。', 'INVALID_SUBDIR');
  }
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  const safeParts = [];
  for (const seg of parts) {
    const trimmedSeg = seg.trim();
    if (trimmedSeg === '.' || trimmedSeg === '..' || /^\.+$/.test(trimmedSeg)) {
      throw new PublicError('相对子目录不允许包含路径穿越片段（..）。', 'INVALID_SUBDIR');
    }
    safeParts.push(sanitizeFilename(seg, { maxLength: 80, fallback: 'series' }));
  }
  return safeParts.join(path.sep);
}

/**
 * 校验外部配置或环境变量提供的目录为完整绝对路径，拦截设备前缀与 `..`。
 * @param {string} value
 * @param {string} [message]
 * @returns {string}
 */
export function assertSafeDirPath(value, message = '目录路径必须是完整绝对路径。') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new PublicError(message, 'INVALID_PATH');
  }
  const raw = value.trim();
  if (
    /[\u0000-\u001f\u007f]/u.test(raw) ||
    /^[\\/]{2}[?.][\\/]|^[\\/]\?\?[\\/]/.test(raw) ||
    /^[A-Za-z]:(?![\\/])/.test(raw) ||
    raw.split(/[\\/]/).includes('..') ||
    !path.isAbsolute(raw) ||
    (process.platform === 'win32' && path.parse(raw).root.length <= 1)
  ) {
    throw new PublicError(message, 'INVALID_PATH');
  }
  return path.resolve(raw);
}

/**
 * 确认 candidate 严格落在 root 目录之内（防止路径逃逸）。
 * @param {string} rootDir
 * @param {string} candidatePath
 * @returns {string}
 */
export function assertWithinRoot(rootDir, candidatePath) {
  const safeRoot = assertSafeDirPath(rootDir, '根目录路径无效。');
  const resolved = path.resolve(candidatePath);
  const rel = path.relative(safeRoot, resolved);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new PublicError('目标路径越界，已拦截写入。', 'PATH_ESCAPE');
  }
  return resolved;
}
