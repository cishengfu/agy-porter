import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAdapterById, resolveAdapterForInput } from './adapters/index.mjs';
import { drainInboxRequests, pushPulseReceipt } from './pulse-bridge.mjs';
import {
  assertSafeDirPath,
  assertWithinRoot,
  PublicError,
  redactSecrets,
  sanitizeFilename,
  sanitizeMediaFilename,
  sanitizeRelativeSubdir,
} from './redact.mjs';
import {
  ensureStore,
  formatLocalIso,
  getDataDir,
  readAdopted,
  readConfig,
  readJobs,
  readSecrets,
  readState,
  renameWithWinRetry,
  saveAdopted,
  saveConfig,
  saveJobs,
  saveState,
  upsertSeriesIndex,
  withStoreLock,
} from './store.mjs';

export const JOB_STATUSES = [
  'pending',
  'awaiting_approval',
  'downloading',
  'verifying',
  'archiving',
  'done',
  'failed',
  'cancelled',
];

function computeSha256Sample(filePath) {
  // 对大视频文件取首尾各 512KB + 文件大小做轻量指纹，避免大 8K 文件全盘哈希卡顿；对小文件（<= 2MB）算全量 SHA-256
  const stat = fs.statSync(filePath);
  const hash = crypto.createHash('sha256');
  if (stat.size <= 2 * 1024 * 1024) {
    hash.update(fs.readFileSync(filePath));
    return `sha256:${hash.digest('hex')}`;
  }
  const chunk = 512 * 1024;
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(chunk);
    const tail = Buffer.alloc(chunk);
    fs.readSync(fd, head, 0, chunk, 0);
    fs.readSync(fd, tail, 0, chunk, Math.max(0, stat.size - chunk));
    hash.update(`size:${stat.size}:`);
    hash.update(head);
    hash.update(tail);
    return `fast-sha256:${hash.digest('hex')}`;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 跨盘安全原子落盘：支持 C 盘 staging 到 F/G 盘目标库的跨盘移动，防 EXDEV 与半残文件。
 * @param {string} srcPath
 * @param {string} destPath
 */
export function moveFileSafely(srcPath, destPath) {
  const srcStat = fs.lstatSync(srcPath, { throwIfNoEntry: false });
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new PublicError('暂存区待入库文件异常或疑似符号链接，已拦截。', 'INVALID_SOURCE_FILE');
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const dstStat = fs.lstatSync(destPath, { throwIfNoEntry: false });
  if (dstStat) {
    if (dstStat.isSymbolicLink() || !dstStat.isFile()) {
      throw new PublicError(`目标位置存在异常链接或目录，已拦截写入：${path.basename(destPath)}`, 'PATH_ESCAPE');
    }
    const sameSize = srcStat.size === dstStat.size;
    const sameContent =
      sameSize &&
      (srcStat.size > 2 * 1024 * 1024 || computeSha256Sample(srcPath) === computeSha256Sample(destPath));
    if (sameContent) {
      fs.unlinkSync(srcPath);
      return { moved: false, alreadyPresent: true, destPath };
    }
    throw new PublicError(`目标库已存在同名且内容不同的文件，已保护原文件不覆盖：${path.basename(destPath)}`, 'FILE_CONFLICT');
  }

  try {
    renameWithWinRetry(srcPath, destPath);
    return { moved: true, alreadyPresent: false, destPath };
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    const tmpDest = `${destPath}.porter.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.copyFileSync(srcPath, tmpDest);
      const srcSize = fs.statSync(srcPath).size;
      const tmpSize = fs.statSync(tmpDest).size;
      if (srcSize !== tmpSize) {
        throw new PublicError('跨盘复制后文件体积不一致，已中止入库。', 'COPY_VERIFY_FAILED');
      }
      renameWithWinRetry(tmpDest, destPath);
      fs.unlinkSync(srcPath);
      return { moved: true, alreadyPresent: false, destPath };
    } finally {
      try {
        if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
      } catch {
        // 忽略清理异常
      }
    }
  }
}

function buildDefaultTargetSubdir(cfg, item, expanded) {
  const base = cfg.defaultSeriesRoot || 'B站 - up主合集';
  const creator = sanitizeFilename(item.creator || expanded.creator || '未知UP主', { maxLength: 60 });
  const series = sanitizeFilename(item.series || expanded.sourceTitle || '单曲与散集', { maxLength: 80 });
  return sanitizeRelativeSubdir(path.join(base, creator, series));
}

/**
 * 展开输入并按跨状态去重规则写入任务队列（支持 dryRun 仅预览缺集清单）。
 * @param {{
 *   input: string,
 *   adapter?: string,
 *   kind?: string,
 *   keyword?: string,
 *   targetSubdir?: string,
 *   mode?: 'fill-missing'|'latest-n'|'new-only',
 *   limit?: number,
 *   autoApprove?: boolean,
 *   origin?: string,
 *   dryRun?: boolean,
 *   dataDir?: string,
 *   fetchImpl?: Function
 * }} opts
 */
export async function enqueueInput(opts) {
  const dataDir = getDataDir(opts.dataDir);
  const cfg = readConfig(dataDir);
  const secrets = readSecrets(dataDir);
  const { adapter, parsed } = resolveAdapterForInput(opts.input, {
    adapter: opts.adapter,
    kind: opts.kind,
    keyword: opts.keyword,
  });

  const mode = ['fill-missing', 'latest-n', 'new-only'].includes(opts.mode) ? opts.mode : 'fill-missing';
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : mode === 'latest-n' ? 3 : 500;

  const expanded = await adapter.expand(parsed, {
    fetchImpl: opts.fetchImpl,
    cookie: secrets.bilibiliCookie,
    limit: mode === 'latest-n' ? 500 : limit,
    ytdlpPath: cfg.bilibili?.ytdlpPath,
  });

  let candidates = Array.isArray(expanded.items) ? [...expanded.items] : [];
  if (mode === 'latest-n' && candidates.length > limit) {
    // 按发布时间倒序取最新 N 期（若无发布时间则取尾部最新）
    const hasPub = candidates.some((c) => Boolean(c.publishedAt));
    if (hasPub) {
      candidates.sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')));
      candidates = candidates.slice(0, limit).reverse();
    } else {
      candidates = candidates.slice(-limit);
    }
  }

  const customSubdir =
    typeof opts.targetSubdir === 'string' && opts.targetSubdir.trim()
      ? sanitizeRelativeSubdir(opts.targetSubdir)
      : '';
  const shouldRequireApproval =
    opts.autoApprove === false || (opts.autoApprove === undefined && adapter.requiresApprovalByDefault);
  const initialStatus = shouldRequireApproval ? 'awaiting_approval' : 'pending';

  if (opts.dryRun) {
    const adopted = readAdopted(dataDir).entries;
    const jobs = readJobs(dataDir).items;
    const activeKeys = new Set(jobs.filter((j) => j.status !== 'cancelled').map((j) => j.dedupeKey));
    const missing = [];
    let skippedAdopted = 0;
    let skippedDuplicate = 0;
    for (const item of candidates) {
      if (adopted[item.dedupeKey]) {
        skippedAdopted++;
      } else if (activeKeys.has(item.dedupeKey)) {
        skippedDuplicate++;
      } else {
        missing.push(item);
      }
    }
    return {
      dryRun: true,
      adapter: adapter.id,
      sourceTitle: expanded.sourceTitle,
      creator: expanded.creator,
      totalFound: candidates.length,
      queued: missing.length,
      skippedAdopted,
      skippedDuplicate,
      previewItems: missing.slice(0, 20).map((m) => ({
        dedupeKey: m.dedupeKey,
        bvid: m.bvid,
        title: m.title,
        publishedAt: m.publishedAt,
      })),
    };
  }

  let queuedJobs = [];
  let skippedAdopted = 0;
  let skippedDuplicate = 0;

  await withStoreLock(dataDir, () => {
    const adopted = readAdopted(dataDir).entries;
    const jobsStore = readJobs(dataDir);
    const items = [...jobsStore.items];
    const activeKeys = new Set(items.filter((j) => j.status !== 'cancelled').map((j) => j.dedupeKey));
    const now = formatLocalIso();

    for (const item of candidates) {
      if (adopted[item.dedupeKey]) {
        skippedAdopted++;
        continue;
      }
      if (activeKeys.has(item.dedupeKey)) {
        skippedDuplicate++;
        continue;
      }
      const targetSubdir = customSubdir || buildDefaultTargetSubdir(cfg, item, expanded);
      const job = {
        id: `job-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        adapter: adapter.id,
        mediaType: item.mediaType || adapter.mediaType,
        dedupeKey: item.dedupeKey,
        bvid: item.bvid || '',
        cid: item.cid || '',
        title: item.title || item.bvid || item.dedupeKey,
        creator: item.creator || expanded.creator || '',
        series: item.series || expanded.sourceTitle || '',
        sourceUrl: item.sourceUrl,
        publishedAt: item.publishedAt || '',
        targetSubdir,
        status: initialStatus,
        origin: opts.origin || 'manual',
        retries: 0,
        lastError: '',
        createdAt: now,
        updatedAt: now,
        archivedFiles: [],
        quality: null,
      };
      items.push(job);
      activeKeys.add(job.dedupeKey);
      queuedJobs.push(job);
    }

    saveJobs(items, dataDir);
  });

  if (queuedJobs.length > 0 && initialStatus === 'awaiting_approval' && cfg.pulseBridge?.notifyOnApproval) {
    pushPulseReceipt(
      {
        title: `哈基搬运工有 ${queuedJobs.length} 项任务等待人工放行`,
        summary: `来源：${expanded.sourceTitle || opts.input}，请在哈基搬运工面板确认放行。`,
        body: queuedJobs
          .slice(0, 6)
          .map((j) => `- ${j.title}（${j.bvid || j.dedupeKey}）`)
          .join('\n'),
        dedupeKey: `porter:approval:${Date.now()}:${queuedJobs.length}`,
        severity: 'warning',
      },
      { enabled: cfg.pulseBridge?.enabled !== false }
    );
  }

  return {
    dryRun: false,
    adapter: adapter.id,
    sourceTitle: expanded.sourceTitle,
    creator: expanded.creator,
    totalFound: candidates.length,
    queued: queuedJobs.length,
    skippedAdopted,
    skippedDuplicate,
    status: initialStatus,
    jobs: queuedJobs.slice(0, 20),
  };
}

/**
 * 消费 ~/.agy-porter/inbox/*.json 外部派单（如哈基信使投递的自动/手动搬运单）。
 * @param {{ dataDir?: string, fetchImpl?: Function }} [opts]
 */
export async function consumeInbox(opts = {}) {
  const dataDir = getDataDir(opts.dataDir);
  const requests = drainInboxRequests({ dataDir });
  let ingested = 0;
  let skipped = 0;
  const errors = [];

  for (const { payload } of requests) {
    try {
      const res = await enqueueInput({
        input: payload.input,
        adapter: payload.adapter || undefined,
        targetSubdir: payload.targetSubdir || undefined,
        autoApprove: payload.autoApprove,
        origin: payload.origin || 'agy-pulse',
        dataDir,
        fetchImpl: opts.fetchImpl,
      });
      ingested += res.queued;
      skipped += res.skippedAdopted + res.skippedDuplicate;
    } catch (err) {
      errors.push(`${redactSecrets(payload.input)}: ${redactSecrets(err.message)}`);
    }
  }
  return { processedRequests: requests.length, ingested, skipped, errors };
}

/**
 * 批量审批 awaiting_approval 任务转入 pending，或审批全部待放行项。
 * @param {{ jobIds?: string[], all?: boolean, dataDir?: string }} [opts]
 */
export async function approveJobs(opts = {}) {
  const dataDir = getDataDir(opts.dataDir);
  const idSet = new Set(Array.isArray(opts.jobIds) ? opts.jobIds : []);
  let approved = 0;

  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const now = formatLocalIso();
    for (const job of jobs) {
      if (job.status !== 'awaiting_approval') continue;
      if (opts.all || idSet.has(job.id)) {
        job.status = 'pending';
        job.updatedAt = now;
        approved++;
      }
    }
    saveJobs(jobs, dataDir);
  });

  return { approved };
}

/**
 * 重试失败任务（重置为 pending 并清空上次错误）。
 * @param {{ jobIds?: string[], all?: boolean, dataDir?: string }} [opts]
 */
export async function retryFailedJobs(opts = {}) {
  const dataDir = getDataDir(opts.dataDir);
  const idSet = new Set(Array.isArray(opts.jobIds) ? opts.jobIds : []);
  let retried = 0;

  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const now = formatLocalIso();
    for (const job of jobs) {
      if (job.status !== 'failed') continue;
      if (opts.all || idSet.has(job.id)) {
        job.status = 'pending';
        job.retries = 0;
        job.lastError = '';
        job.updatedAt = now;
        retried++;
      }
    }
    saveJobs(jobs, dataDir);
  });

  return { retried };
}

/**
 * 取消排队中或待放行的任务。
 * @param {{ jobIds: string[], dataDir?: string }} opts
 */
export async function cancelJobs(opts) {
  const dataDir = getDataDir(opts.dataDir);
  const idSet = new Set(Array.isArray(opts.jobIds) ? opts.jobIds : []);
  let cancelled = 0;

  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const now = formatLocalIso();
    for (const job of jobs) {
      if (!idSet.has(job.id)) continue;
      if (['pending', 'awaiting_approval', 'failed'].includes(job.status)) {
        job.status = 'cancelled';
        job.updatedAt = now;
        cancelled++;
      }
    }
    saveJobs(jobs, dataDir);
  });

  return { cancelled };
}

/**
 * 管理固定追更订阅源（add / remove / list / sync）。
 */
export async function addSourceRule(rule, dataDirOverride) {
  const dataDir = getDataDir(dataDirOverride);
  const { adapter, parsed } = resolveAdapterForInput(rule.input, {
    adapter: rule.adapter,
    kind: rule.kind,
    keyword: rule.keyword,
  });
  const targetSubdir = rule.targetSubdir ? sanitizeRelativeSubdir(rule.targetSubdir) : '';

  return withStoreLock(dataDir, () => {
    const cfg = readConfig(dataDir);
    const exists = cfg.sources.find((s) => s.sourceKey === parsed.sourceKey);
    if (exists) {
      throw new PublicError(`该追更源已在清单中：${exists.label || exists.sourceKey}`, 'DUPLICATE_SOURCE');
    }
    const entry = {
      id: `src-${crypto.randomBytes(4).toString('hex')}`,
      adapter: adapter.id,
      kind: parsed.kind,
      sourceKey: parsed.sourceKey,
      input: parsed.canonicalUrl,
      keyword: parsed.keyword || '',
      label: String(rule.label || parsed.sourceKey).trim().slice(0, 80),
      targetSubdir,
      mode: ['fill-missing', 'latest-n', 'new-only'].includes(rule.mode) ? rule.mode : 'fill-missing',
      autoApprove: rule.autoApprove !== false,
      enabled: rule.enabled !== false,
      createdAt: formatLocalIso(),
    };
    const nextCfg = saveConfig({ sources: [...cfg.sources, entry] }, dataDir);
    return { source: entry, total: nextCfg.sources.length };
  });
}

export async function removeSourceRule(sourceId, dataDirOverride) {
  const dataDir = getDataDir(dataDirOverride);
  return withStoreLock(dataDir, () => {
    const cfg = readConfig(dataDir);
    const next = cfg.sources.filter((s) => s.id !== sourceId && s.sourceKey !== sourceId);
    if (next.length === cfg.sources.length) {
      throw new PublicError('未找到要移除的追更源。', 'SOURCE_NOT_FOUND');
    }
    saveConfig({ sources: next }, dataDir);
    return { removed: true, remaining: next.length };
  });
}

export async function recoverStaleJobs(dataDirOverride) {
  const dataDir = ensureStore(dataDirOverride);
  let recovered = 0;
  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const now = formatLocalIso();
    for (const job of jobs) {
      if (['downloading', 'verifying', 'archiving'].includes(job.status)) {
        job.status = 'pending';
        job.lastError = '检测到上次搬运中途中断，已自动重新排队。';
        job.updatedAt = now;
        recovered++;
      }
    }
    if (recovered > 0) saveJobs(jobs, dataDir);
  });
  return { recovered };
}

/**
 * 取出并执行下一条 pending 任务（下载 → 校验 → 原子跨盘移入目标库 → 写入索引与去重账本）。
 * 漫长的下载过程在锁外执行，绝不阻塞面板与 MCP 交互。
 * @param {{ dataDir?: string, signal?: AbortSignal, execToolImpl?: Function, probeImpl?: Function, toolsOverride?: object }} [opts]
 */
export async function processNextJob(opts = {}) {
  const dataDir = ensureStore(opts.dataDir);
  const cfg = readConfig(dataDir);
  const secrets = readSecrets(dataDir);

  if (!cfg.writeRoot) {
    throw new PublicError(
      '尚未配置新文件落盘根目录 writeRoot，请先在设置中配置目标库目录后再执行搬运。',
      'NO_WRITE_ROOT'
    );
  }
  const safeWriteRoot = assertSafeDirPath(cfg.writeRoot, 'writeRoot 必须是完整绝对路径。');

  // 检查限速冷却窗口
  const currentState = readState(dataDir);
  if (currentState.cooldownUntil && Date.parse(currentState.cooldownUntil) > Date.now()) {
    return { processed: false, reason: 'cooldown', cooldownUntil: currentState.cooldownUntil };
  }

  let claimed = null;
  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const target = jobs.find((j) => j.status === 'pending');
    if (!target) return;
    target.status = 'downloading';
    target.updatedAt = formatLocalIso();
    claimed = { ...target };
    saveJobs(jobs, dataDir);
    saveState({ workerPid: process.pid, workerHeartbeatAt: formatLocalIso() }, dataDir);
  });

  if (!claimed) {
    return { processed: false, reason: 'idle' };
  }

  const adapter = getAdapterById(claimed.adapter);
  if (!adapter) {
    await markJobFailed(dataDir, claimed.id, `未知适配器：${claimed.adapter}`, false);
    return { processed: true, status: 'failed', jobId: claimed.id };
  }

  const stagingDir = path.join(dataDir, 'staging', claimed.id);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    // 1. 拉取到独立 staging 目录
    await adapter.fetch(claimed, stagingDir, {
      config: cfg,
      secrets,
      signal: opts.signal,
      execToolImpl: opts.execToolImpl,
      toolsOverride: opts.toolsOverride,
    });

    // 2. 校验与质量探测
    await updateJobStatus(dataDir, claimed.id, 'verifying');
    const verified = await adapter.verify(claimed, stagingDir, {
      config: cfg,
      probeImpl: opts.probeImpl,
      toolsOverride: opts.toolsOverride,
    });

    // 3. 原子跨盘移入目标库
    await updateJobStatus(dataDir, claimed.id, 'archiving');
    const targetDir = claimed.targetSubdir
      ? assertWithinRoot(safeWriteRoot, path.join(safeWriteRoot, claimed.targetSubdir))
      : safeWriteRoot;
    fs.mkdirSync(targetDir, { recursive: true });
    const realWriteRoot = fs.realpathSync(safeWriteRoot);
    const realTargetDir = fs.realpathSync(targetDir);
    const relReal = path.relative(realWriteRoot, realTargetDir);
    if (relReal === '..' || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
      throw new PublicError('目标子目录存在越界符号链接，已拦截入库。', 'PATH_ESCAPE');
    }

    // 按 Windows 安全路径预算（含 .porter.tmp 后缀）动态计算文件名长度上限，确保视频与 .xml 保持同名并保留扩展名
    const maxNameBudget = Math.max(48, Math.min(180, 240 - targetDir.length - 1 - 28));
    const plannedMoves = [];
    for (const art of verified.artifacts) {
      const safeName = sanitizeMediaFilename(art.name, {
        maxLength: maxNameBudget,
        fallback: `${claimed.bvid || claimed.id}${art.ext}`,
      });
      const destPath = assertWithinRoot(safeWriteRoot, path.join(targetDir, safeName));
      const existingStat = fs.lstatSync(destPath, { throwIfNoEntry: false });
      if (existingStat) {
        if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
          throw new PublicError(`目标位置存在异常链接或目录，已拦截写入：${safeName}`, 'PATH_ESCAPE');
        }
        const sameSize = existingStat.size === art.sizeBytes;
        const sameContent =
          sameSize && (art.sizeBytes > 2 * 1024 * 1024 || computeSha256Sample(art.fullPath) === computeSha256Sample(destPath));
        if (!sameContent) {
          throw new PublicError(`目标库已存在同名且内容不同的文件，已保护原文件不覆盖：${safeName}`, 'FILE_CONFLICT');
        }
      }
      plannedMoves.push({ art, safeName, destPath });
    }

    const movedFiles = [];
    for (const { art, safeName, destPath } of plannedMoves) {
      const res = moveFileSafely(art.fullPath, destPath);
      movedFiles.push({
        kind: art.kind,
        name: safeName,
        path: res.destPath,
        relativePath: path.relative(safeWriteRoot, res.destPath).replace(/\\/g, '/'),
        sizeBytes: art.sizeBytes,
        sha256: computeSha256Sample(res.destPath),
      });
    }

    const now = formatLocalIso();
    const primaryFile = movedFiles.find((f) => f.kind === 'video') || movedFiles[0];

    // 4. 记入已完成任务、去重账本与集中图书馆索引
    await withStoreLock(dataDir, () => {
      const jobs = readJobs(dataDir).items;
      const target = jobs.find((j) => j.id === claimed.id);
      if (target) {
        target.status = 'done';
        target.bvid = verified.bvid || target.bvid;
        target.cid = verified.cid || target.cid;
        target.quality = verified.quality || null;
        target.archivedFiles = movedFiles;
        target.lastError = '';
        target.updatedAt = now;
        target.completedAt = now;
      }
      saveJobs(jobs, dataDir);

      const adopted = readAdopted(dataDir).entries;
      adopted[claimed.dedupeKey] = {
        dedupeKey: claimed.dedupeKey,
        platform: claimed.adapter,
        bvid: verified.bvid || claimed.bvid,
        cids: verified.cid ? [verified.cid] : [],
        titleHint: claimed.title,
        hasDanmaku: Boolean(verified.hasDanmaku),
        seriesLabel: claimed.targetSubdir || '.',
        primaryFilePath: primaryFile?.path || '',
        files: movedFiles.map((f) => ({
          filePath: f.path,
          kind: f.kind,
          sizeBytes: f.sizeBytes,
        })),
        origin: 'downloaded',
        adoptedAt: now,
        lastSeenAt: now,
      };
      saveAdopted(adopted, dataDir);

      upsertSeriesIndex(
        claimed.targetSubdir || claimed.series || 'default',
        {
          schemaVersion: 1,
          mediaType: claimed.mediaType,
          sourcePlatform: claimed.adapter,
          sourceId: verified.bvid || claimed.bvid || claimed.dedupeKey,
          dedupeKey: claimed.dedupeKey,
          bvid: verified.bvid || claimed.bvid,
          cid: verified.cid || claimed.cid,
          title: claimed.title,
          creator: claimed.creator,
          series: claimed.series,
          sourceUrl: claimed.sourceUrl,
          publishedAt: claimed.publishedAt,
          fetchedAt: now,
          quality: verified.quality || null,
          files: movedFiles,
        },
        { dataDir, targetDir, writeSidecar: Boolean(cfg.writeSidecarIndex) }
      );

      const st = readState(dataDir);
      saveState(
        {
          lastRunAt: now,
          workerHeartbeatAt: now,
          cooldownUntil: '',
          stats: { done: st.stats.done + 1 },
        },
        dataDir
      );
    });

    return {
      processed: true,
      status: 'done',
      jobId: claimed.id,
      title: claimed.title,
      primaryPath: primaryFile?.path || '',
      quality: verified.quality || null,
    };
  } catch (err) {
    const cleanMsg = redactSecrets(err?.message || String(err), [secrets.bilibiliCookie].filter(Boolean));
    const isRateLimited = err?.code === 'RATE_LIMITED';
    await markJobFailed(dataDir, claimed.id, cleanMsg, isRateLimited, cfg);
    return {
      processed: true,
      status: isRateLimited ? 'cooldown' : 'failed',
      jobId: claimed.id,
      title: claimed.title,
      error: cleanMsg,
    };
  } finally {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }
}

async function updateJobStatus(dataDir, jobId, status) {
  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const target = jobs.find((j) => j.id === jobId);
    if (target) {
      target.status = status;
      target.updatedAt = formatLocalIso();
      saveJobs(jobs, dataDir);
    }
    saveState({ workerPid: process.pid, workerHeartbeatAt: formatLocalIso() }, dataDir);
  });
}

async function markJobFailed(dataDir, jobId, message, isRateLimited, cfg = readConfig(dataDir)) {
  const now = formatLocalIso();
  await withStoreLock(dataDir, () => {
    const jobs = readJobs(dataDir).items;
    const target = jobs.find((j) => j.id === jobId);
    if (target) {
      target.retries = (Number(target.retries) || 0) + 1;
      target.lastError = message.slice(0, 400);
      target.updatedAt = now;
      target.status = isRateLimited ? 'pending' : 'failed';
      saveJobs(jobs, dataDir);
    }
    const st = readState(dataDir);
    const patch = {
      lastRunAt: now,
      workerHeartbeatAt: now,
      stats: isRateLimited ? st.stats : { failed: st.stats.failed + 1 },
    };
    if (isRateLimited) {
      const cooldownMs = Math.max(15_000, Number(cfg.worker?.cooldownOnErrorMs) || 30_000);
      patch.cooldownUntil = formatLocalIso(new Date(Date.now() + cooldownMs));
    }
    saveState(patch, dataDir);
  });
}

/**
 * 顺序消费 inbox 并运行最多 maxJobs 条队列任务，结束后向哈基信使回推聚合回执。
 * @param {{ maxJobs?: number, dataDir?: string, pulseDataDir?: string, signal?: AbortSignal, execToolImpl?: Function, probeImpl?: Function, toolsOverride?: object, fetchImpl?: Function }} [opts]
 */
export async function runQueueBatch(opts = {}) {
  const dataDir = ensureStore(opts.dataDir);
  const cfg = readConfig(dataDir);
  const maxJobs = Number.isInteger(opts.maxJobs) && opts.maxJobs > 0 ? opts.maxJobs : 20;

  const inboxRes = await consumeInbox({ dataDir, fetchImpl: opts.fetchImpl });
  const results = [];

  for (let i = 0; i < maxJobs; i++) {
    if (opts.signal?.aborted) break;
    const step = await processNextJob({
      dataDir,
      signal: opts.signal,
      execToolImpl: opts.execToolImpl,
      probeImpl: opts.probeImpl,
      toolsOverride: opts.toolsOverride,
    });
    if (!step.processed) break;
    results.push(step);
    if (step.status === 'cooldown') break;

    // 限速间隔防频控
    const delayMs = Number(cfg.bilibili?.rateLimitMs) || 3500;
    if (i < maxJobs - 1 && delayMs > 0 && !opts.skipDelay) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  const doneItems = results.filter((r) => r.status === 'done');
  const failedItems = results.filter((r) => r.status === 'failed');

  if ((doneItems.length > 0 || failedItems.length > 0) && cfg.pulseBridge?.notifyOnBatchDone) {
    const lines = [
      ...doneItems.slice(0, 8).map((d) => `- ✅ ${d.title}${d.quality?.resolution ? `（${d.quality.resolution}）` : ''}`),
      ...failedItems.slice(0, 5).map((f) => `- ❌ ${f.title}：${f.error}`),
    ];
    pushPulseReceipt(
      {
        title: `哈基搬运工本批入库 ${doneItems.length} 项${failedItems.length ? `，失败 ${failedItems.length} 项` : ''}`,
        summary: `已完成本批素材搬运与归档，全部校验通过后落盘至目标库。`,
        body: lines.join('\n'),
        dedupeKey: `porter:batch:${Date.now()}:${doneItems.length}:${failedItems.length}`,
        severity: failedItems.length > 0 ? 'warning' : 'info',
      },
      { pulseDataDir: opts.pulseDataDir, enabled: cfg.pulseBridge?.enabled !== false }
    );
  }

  return {
    inbox: inboxRes,
    processed: results.length,
    done: doneItems.length,
    failed: failedItems.length,
    results,
  };
}

/**
 * 汇总当前队列、存量认领与 Worker 运行状态。
 * @param {string} [dataDirOverride]
 */
export function getQueueOverview(dataDirOverride) {
  const dataDir = ensureStore(dataDirOverride);
  const jobs = readJobs(dataDir).items;
  const adopted = readAdopted(dataDir);
  const state = readState(dataDir);

  const counts = {};
  for (const s of JOB_STATUSES) counts[s] = 0;
  for (const j of jobs) {
    counts[j.status] = (counts[j.status] || 0) + 1;
  }

  const workerAlive =
    Boolean(state.workerHeartbeatAt) && Date.now() - Date.parse(state.workerHeartbeatAt) < 45_000;

  return {
    dataDir,
    counts,
    totalJobs: jobs.length,
    totalAdopted: Object.keys(adopted.entries).length,
    workerAlive,
    state,
    recentJobs: jobs.slice(-40).reverse(),
  };
}
