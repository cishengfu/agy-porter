#!/usr/bin/env node
import { runQueueBatch } from '../lib/queue.mjs';
import { ensureStore, formatLocalIso, getDataDir, readConfig, saveState } from '../lib/store.mjs';

function parseArgs(argv) {
  let once = false;
  let maxJobs = 50;
  let dataDir = '';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--once') {
      once = true;
    } else if (arg === '--max-jobs' && argv[i + 1]) {
      maxJobs = Math.max(1, Number(argv[++i]) || 50);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    }
  }
  return { once, maxJobs, dataDir };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataDir = ensureStore(args.dataDir || undefined);
  const controller = new AbortController();

  const stop = () => {
    console.log('[agy-porter:worker] 收到退出信号，正在优雅收尾...');
    controller.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  console.log(`[agy-porter:worker] 独立搬运引擎已启动（数据目录：${getDataDir(dataDir)}，模式：${args.once ? '单轮清空' : '守护轮询'}）`);

  do {
    saveState({ workerPid: process.pid, workerHeartbeatAt: formatLocalIso() }, dataDir);
    try {
      const summary = await runQueueBatch({
        dataDir,
        maxJobs: args.maxJobs,
        signal: controller.signal,
      });
      if (summary.processed > 0 || summary.inbox.processedRequests > 0) {
        console.log(
          `[agy-porter:worker] 本轮处理 inbox=${summary.inbox.processedRequests}，搬运=${summary.processed}（成功 ${summary.done} / 失败 ${summary.failed}）`
        );
      }
    } catch (err) {
      console.error(`[agy-porter:worker] 本轮异常：${err?.message || err}`);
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

  console.log('[agy-porter:worker] 已安全退出。');
}

main().catch((err) => {
  console.error('[agy-porter:worker] 致命错误：', err?.message || err);
  process.exit(1);
});
