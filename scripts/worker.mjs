#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { needsPostArchive, runPostArchiveHook } from '../lib/pipeline.mjs';
import { getQueueOverview, runQueueBatch } from '../lib/queue.mjs';
import { assertSafeDirPath, cookieSecrets, redactSecrets } from '../lib/redact.mjs';
import { ensureStore, formatLocalIso, getDataDir, readConfig, readSecrets, saveState, withStoreLock } from '../lib/store.mjs';

export function parseWorkerArgs(argv = []) {
  let help = false;
  let once = false;
  let json = false;
  let skipPostArchive = false;
  let maxJobs = 50;
  let dataDir = '';
  let pulseDataDir = '';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--once') {
      once = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--skip-post-archive') {
      skipPostArchive = true;
    } else {
      const key = arg.split('=', 1)[0];
      if (!['--max-jobs', '--data-dir', '--pulse-dir', '--pulse-data-dir'].includes(key)) {
        throw new Error('不支持的参数，请使用 --help 查看用法。');
      }
      const value = arg.includes('=') ? arg.slice(key.length + 1) : argv[++i];
      if (!value?.trim() || value.startsWith('-')) throw new Error(`${key} 缺少有效参数值。`);
      if (key === '--max-jobs') {
        maxJobs = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(maxJobs) || maxJobs < 1) {
          throw new Error('--max-jobs 必须是正整数。');
        }
      } else if (key === '--data-dir') {
        dataDir = assertSafeDirPath(value, '--data-dir 需要完整绝对路径。');
      } else {
        pulseDataDir = assertSafeDirPath(value, `${key} 需要完整绝对路径。`);
      }
    }
  }
  return { help, once, json, skipPostArchive, maxJobs, dataDir, pulseDataDir };
}

export function buildWorkerSummaryPayload(dataDir, summary, opts = {}) {
  const overview = summary ? null : getQueueOverview(dataDir);
  return {
    ok: opts.ok !== false,
    mode: opts.once ? 'once' : 'daemon',
    dataDir: getDataDir(dataDir),
    inboxProcessed: summary?.inbox?.processedRequests ?? 0,
    inboxIngested: summary?.inbox?.ingested ?? 0,
    inboxErrorCount: summary?.inbox?.errors?.length ?? 0,
    receiptPending: summary?.pulseReceipt?.pending === true,
    detectedSeasonCount: [...(summary?.succeededItems || []), ...(summary?.failedItems || [])]
      .filter((item) => item.detectedSeason).length,
    processed: summary?.processed ?? 0,
    succeeded: summary?.succeeded ?? summary?.done ?? 0,
    done: summary?.done ?? summary?.succeeded ?? 0,
    failed: summary?.failed ?? 0,
    awaitingApproval: summary?.awaitingApproval ?? overview?.counts?.awaiting_approval ?? 0,
    pendingRemaining: summary?.pendingRemaining ?? overview?.counts?.pending ?? 0,
    archivedCount: summary?.archivedCount ?? summary?.done ?? 0,
    usedFallbackCount: summary?.usedFallbackCount ?? 0,
    archivedPaths: Array.isArray(summary?.archivedPaths) ? summary.archivedPaths : [],
    paused: Boolean(summary?.paused),
    pausedReason: summary?.pausedReason || '',
    allDisksLow: Boolean(summary?.allDisksLow),
    diskAlert: summary?.diskAlert || null,
    halted: Boolean(summary?.halted),
    haltReason: summary?.haltReason || '',
    ...(opts.postArchive ? { postArchive: opts.postArchive } : {}),
    error: opts.error ? redactSecrets(String(opts.error)) : '',
    finishedAt: formatLocalIso(),
  };
}

async function main() {
  const args = parseWorkerArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法: node scripts/worker.mjs [选项]
  --once                  只运行一轮（默认持续轮询）
  --json                  单轮输出 JSON 摘要
  --max-jobs <n>          每轮最多处理的任务数（默认 50）
  --data-dir <dir>        搬运工数据目录
  --pulse-dir <dir>       信使数据目录（同 --pulse-data-dir）
  --skip-post-archive     跳过归档后处理
  -h, --help              显示帮助`);
    return;
  }
  const dataDir = ensureStore(args.dataDir || undefined);
  const pulseDataDir = args.pulseDataDir || undefined;
  const controller = new AbortController();
  const log = (line) => {
    if (args.json) {
      process.stderr.write(`${line}\n`);
    } else {
      console.log(line);
    }
  };

  const stop = () => {
    log('[agy-porter:worker] 收到退出信号，正在优雅收尾...');
    controller.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  log(
    `[agy-porter:worker] 独立搬运引擎已启动（数据目录：${getDataDir(dataDir)}，模式：${args.once ? '单轮清空' : '守护轮询'}）`
  );

  let lastSummary = null;
  let lastPostArchive = null;
  let lastErr = '';

  do {
    try {
      await withStoreLock(dataDir, () => {
        saveState({ workerPid: process.pid, workerHeartbeatAt: formatLocalIso() }, dataDir);
      });
      lastSummary = await runQueueBatch({
        dataDir,
        pulseDataDir,
        maxJobs: args.maxJobs,
        signal: controller.signal,
      });
      lastPostArchive = null;
      lastErr = '';
      if (lastSummary.processed > 0 || lastSummary.inbox.processedRequests > 0 || lastSummary.halted || lastSummary.paused) {
        const pauseTag = lastSummary.paused
          ? ` / 安全暂停:${lastSummary.pausedReason || 'all_disks_low'}`
          : lastSummary.halted
            ? ` / 安全停机:${lastSummary.haltReason}`
            : '';
        log(
          `[agy-porter:worker] 本轮处理 inbox=${lastSummary.inbox.processedRequests}，搬运=${lastSummary.processed}（成功 ${lastSummary.succeeded} / 失败 ${lastSummary.failed} / 溢流 ${lastSummary.usedFallbackCount}${pauseTag}）`
        );
      }
      if (!args.skipPostArchive && !controller.signal.aborted && needsPostArchive(dataDir, lastSummary.archivedCount)) {
        lastPostArchive = await runPostArchiveHook({
          dataDir,
          archivedCount: lastSummary.archivedCount,
          source: args.once ? 'worker:once' : 'worker:daemon',
          signal: controller.signal,
        });
        if (!lastPostArchive.skipped) {
          log(
            lastPostArchive.ok
              ? `[agy-porter:worker] 归档后处理同步完成（耗时 ${lastPostArchive.durationMs}ms）`
              : `[agy-porter:worker] 归档后处理同步异常（已保留搬运成果）：${lastPostArchive.error || 'unknown'}`
          );
        }
      }
    } catch (err) {
      let explicit = [];
      try {
        const s = readSecrets(dataDir);
        explicit = cookieSecrets(s.bilibiliCookie);
      } catch {
        // 忽略读取凭据异常
      }
      lastErr = redactSecrets(err?.message || String(err), explicit);
      console.error(`[agy-porter:worker] 本轮异常：${lastErr}`);
    }

    if (args.once || controller.signal.aborted) break;
    const cfg = readConfig(dataDir);
    const interval = Math.max(3000, Number(cfg.worker?.pollIntervalMs) || 15_000);
    await new Promise((resolve) => {
      const t = setTimeout(resolve, interval);
      controller.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true }
      );
    });
  } while (!controller.signal.aborted);

  if (args.once) {
    const payload = buildWorkerSummaryPayload(dataDir, lastSummary, {
      once: true,
      ok: !lastErr,
      postArchive: lastPostArchive,
      error: lastErr,
    });
    if (args.json) {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    } else {
      console.log(`PORTER_SUMMARY_JSON=${JSON.stringify(payload)}`);
    }
    if (lastErr) {
      process.exitCode = 1;
    }
  }

  log('[agy-porter:worker] 已安全退出。');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('[agy-porter:worker] 致命错误：', redactSecrets(err?.message || String(err)));
    process.exit(1);
  });
}
