#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAutoArchivePipeline, sanitizeLogText } from '../lib/pipeline.mjs';

export function parsePipelineArgs(argv = []) {
  const opts = {
    configPath: '',
    dataDir: '',
    pulseDataDir: '',
    forcePorter: false,
    forcePostArchive: false,
    skipPulse: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--force-porter') {
      opts.forcePorter = true;
    } else if (arg === '--force-post-archive') {
      opts.forcePostArchive = true;
    } else if (arg === '--skip-pulse') {
      opts.skipPulse = true;
    } else if (arg === '--config' && argv[i + 1]) {
      opts.configPath = argv[++i];
    } else if (arg.startsWith('--config=')) {
      opts.configPath = arg.slice('--config='.length);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      opts.dataDir = argv[++i];
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = arg.slice('--data-dir='.length);
    } else if ((arg === '--pulse-dir' || arg === '--pulse-data-dir') && argv[i + 1]) {
      opts.pulseDataDir = argv[++i];
    } else if (arg.startsWith('--pulse-dir=')) {
      opts.pulseDataDir = arg.slice('--pulse-dir='.length);
    } else if (arg.startsWith('--pulse-data-dir=')) {
      opts.pulseDataDir = arg.slice('--pulse-data-dir='.length);
    } else {
      throw new Error(`不支持的参数：${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(
    `
哈基搬运工 · 通用全自动防下架定时流水线（AGY Porter Pipeline）

用法:
  node scripts/pipeline.mjs [选项]

选项:
  --config <path>        外置流水线配置文件路径（默认 <dataDir>/pipeline.json）
  --data-dir <dir>       覆盖搬运工数据目录（默认 AGY_PORTER_HOME 或 ~/.agy-porter）
  --pulse-dir <dir>      覆盖信使数据目录（用于隔离测试）
  --force-porter         忽略待办探测，强制执行一轮 worker.mjs --once --json
  --force-post-archive   忽略新入库判定，强制执行一次 postArchiveCommand（若已配置）
  --skip-pulse           跳过 Step 1 信使巡检
  --json                 stdout 仅输出单行结构化 JSON 摘要
  --help, -h             显示帮助
`.trim()
  );
}

async function main() {
  const rawArgv = process.argv.slice(2);
  const jsonRequested = rawArgv.includes('--json');
  const controller = new AbortController();

  const onSignal = () => controller.abort();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    const args = parsePipelineArgs(rawArgv);
    if (args.help) {
      printHelp();
      return;
    }

    const result = await runAutoArchivePipeline({
      dataDir: args.dataDir || undefined,
      configPath: args.configPath || undefined,
      pulseDataDir: args.pulseDataDir || undefined,
      forcePorter: args.forcePorter,
      forcePostArchive: args.forcePostArchive,
      skipPulse: args.skipPulse,
      signal: controller.signal,
    });

    if (args.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else if (result.skipped) {
      console.log(`[agy-porter:pipeline] 已安全跳过（reason=${result.reason}，log=${result.logPath}）`);
    } else {
      const p1 = result.steps.pulse.skipped
        ? `skipped:${result.steps.pulse.reason}`
        : result.steps.pulse.ok
          ? 'ok'
          : `warn(exit=${result.steps.pulse.exitCode})`;
      const p2 = result.steps.porter.skipped
        ? `skipped:${result.steps.porter.reason}`
        : result.steps.porter.ok
          ? `ok(archived=${result.steps.porter.archivedCount})`
          : `failed(exit=${result.steps.porter.exitCode})`;
      const p3 = result.steps.postArchive.skipped
        ? `skipped:${result.steps.postArchive.reason}`
        : result.steps.postArchive.ok
          ? 'ok'
          : `failed(exit=${result.steps.postArchive.exitCode})`;
      console.log(
        `[agy-porter:pipeline] 完成（ok=${result.ok}, ${result.durationMs}ms, pulse=${p1}, porter=${p2}, postArchive=${p3}）`
      );
    }

    if (result.exitCode) {
      process.exitCode = result.exitCode;
    }
  } catch (err) {
    const message = sanitizeLogText(err?.message || String(err));
    if (jsonRequested) {
      process.stdout.write(`${JSON.stringify({ ok: false, skipped: false, exitCode: 1, error: message })}\n`);
    } else {
      console.error(`[agy-porter:pipeline] 执行异常：${message}`);
    }
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
