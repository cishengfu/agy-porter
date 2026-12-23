import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PublicError, redactSecrets } from './redact.mjs';

const MAX_CAPTURE_BYTES = 256 * 1024;

function decodeToolOutput(chunks) {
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

function appendBoundedChunk(state, chunk) {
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

function resolveCommandOnPath(name, overridePath = '') {
  const manual = typeof overridePath === 'string' ? overridePath.trim() : '';
  if (manual) {
    const resolved = path.resolve(manual);
    const stat = fs.statSync(resolved, { throwIfNoEntry: false });
    return stat?.isFile() ? resolved : '';
  }

  const probeCmd = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const res = spawnSync(probeCmd, [name], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout) {
      const firstLine = res.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s && fs.statSync(s, { throwIfNoEntry: false })?.isFile());
      if (firstLine) return firstLine;
    }
  } catch {
    // 探测失败按未安装处理
  }
  return '';
}

function readToolVersion(binPath, args) {
  if (!binPath) return '';
  try {
    const res = spawnSync(binPath, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const firstLine = combined.split(/\r?\n/).find((l) => l.trim());
    return firstLine ? firstLine.trim().slice(0, 120) : '';
  } catch {
    return '';
  }
}

/**
 * 探测本机媒体搬运外部工具（BBDown / yt-dlp / ffmpeg / ffprobe）。
 * @param {object} [bilibiliCfg]
 */
export function detectMediaTools(bilibiliCfg = {}) {
  const bbdownPath = resolveCommandOnPath('BBDown', bilibiliCfg.bbdownPath);
  const ytdlpPath = resolveCommandOnPath('yt-dlp', bilibiliCfg.ytdlpPath);
  const ffmpegPath = resolveCommandOnPath('ffmpeg', bilibiliCfg.ffmpegPath);
  const ffprobePath =
    (ffmpegPath
      ? (() => {
          const sibling = path.join(
            path.dirname(ffmpegPath),
            process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
          );
          return fs.statSync(sibling, { throwIfNoEntry: false })?.isFile() ? sibling : '';
        })()
      : '') || resolveCommandOnPath('ffprobe');

  return {
    bbdown: {
      available: Boolean(bbdownPath),
      path: bbdownPath,
      version: readToolVersion(bbdownPath, ['--version']),
    },
    ytdlp: {
      available: Boolean(ytdlpPath),
      path: ytdlpPath,
      version: readToolVersion(ytdlpPath, ['--version']),
    },
    ffmpeg: {
      available: Boolean(ffmpegPath),
      path: ffmpegPath,
      version: readToolVersion(ffmpegPath, ['-version']),
    },
    ffprobe: {
      available: Boolean(ffprobePath),
      path: ffprobePath,
      version: readToolVersion(ffprobePath, ['-version']),
    },
  };
}

/**
 * 以无 Shell 注入方式执行外部命令行工具，自动限制输出体积并脱敏敏感信息。
 * @param {string} binPath
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, signal?: AbortSignal, explicitSecrets?: string[] }} [opts]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function execTool(binPath, args, opts = {}) {
  if (typeof binPath !== 'string' || !binPath.trim()) {
    throw new PublicError('未找到可执行的外部下载工具路径。', 'TOOL_MISSING');
  }
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 30 * 60 * 1000;
  const secrets = Array.isArray(opts.explicitSecrets) ? opts.explicitSecrets : [];

  return new Promise((resolve, reject) => {
    const child = spawn(binPath, args, {
      cwd: opts.cwd || undefined,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutState = { chunks: [], total: 0 };
    const stderrState = { chunks: [], total: 0 };
    let settled = false;

    child.stdout?.on('data', (chunk) => {
      appendBoundedChunk(stdoutState, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      appendBoundedChunk(stderrState, chunk);
    });

    const cleanup = () => {
      clearTimeout(timer);
      if (opts.signal && onAbort) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略已退出进程
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killChild();
      cleanup();
      reject(new PublicError(`外部工具执行超时（>${Math.round(timeoutMs / 1000)}s）。`, 'TOOL_TIMEOUT'));
    }, timeoutMs);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      killChild();
      cleanup();
      reject(new PublicError('任务已被取消。', 'JOB_CANCELLED'));
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new PublicError(`无法启动外部工具：${redactSecrets(err.message, secrets)}`, 'TOOL_SPAWN_ERROR'));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code: typeof code === 'number' ? code : -1,
        stdout: redactSecrets(decodeToolOutput(stdoutState.chunks), secrets),
        stderr: redactSecrets(decodeToolOutput(stderrState.chunks), secrets),
      });
    });
  });
}

/**
 * 使用 ffprobe 提取媒体真实分辨率、帧率、编码与 HDR 特征（ffprobe 不可用时优雅返回空摘要）。
 * @param {string} mediaFile
 * @param {string} [ffprobePath]
 */
export async function probeMediaQuality(mediaFile, ffprobePath = '') {
  const bin = ffprobePath || resolveCommandOnPath('ffprobe');
  if (!bin) return null;
  try {
    const res = await execTool(
      bin,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', mediaFile],
      { timeoutMs: 20_000 }
    );
    if (res.code !== 0 || !res.stdout.trim()) return null;
    const parsed = JSON.parse(res.stdout);
    const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');

    let fps = null;
    if (typeof video?.avg_frame_rate === 'string' && video.avg_frame_rate.includes('/')) {
      const [num, den] = video.avg_frame_rate.split('/').map(Number);
      if (num > 0 && den > 0) fps = Math.round((num / den) * 100) / 100;
    }

    const transfer = String(video?.color_transfer || '').toLowerCase();
    const isHdr =
      transfer.includes('smpte2084') ||
      transfer.includes('arib-std-b67') ||
      String(video?.side_data_list || '').toLowerCase().includes('dovi');

    return {
      width: Number(video?.width) || null,
      height: Number(video?.height) || null,
      resolution: video?.width && video?.height ? `${video.width}x${video.height}` : '',
      fps,
      videoCodec: video?.codec_name || '',
      audioCodec: audio?.codec_name || '',
      hdr: isHdr,
      durationSec: parsed?.format?.duration ? Math.round(Number(parsed.format.duration)) : null,
      bitRate: parsed?.format?.bit_rate ? Number(parsed.format.bit_rate) : null,
    };
  } catch {
    return null;
  }
}
