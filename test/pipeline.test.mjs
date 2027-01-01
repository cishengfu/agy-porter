import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  acquirePipelineLock,
  createRollingLogger,
  DEFAULT_POST_ARCHIVE_LOCK_FILENAME,
  inspectPendingWork,
  runAutoArchivePipeline,
  runPostArchiveHook,
} from '../lib/pipeline.mjs';
import { ensureStore, readState, saveJobs, saveSecrets } from '../lib/store.mjs';
import { parseWorkerArgs } from '../scripts/worker.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PIPELINE_CLI = path.join(REPO_ROOT, 'scripts', 'pipeline.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readRealPulseSnapshot() {
  const file = path.join(os.homedir(), '.agy-pulse', 'messages.jsonl');
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return {
    file,
    exists: Boolean(stat),
    size: stat ? stat.size : 0,
    mtimeMs: stat ? stat.mtimeMs : 0,
  };
}

function assertRealPulseUntouched(before) {
  const after = readRealPulseSnapshot();
  assert.equal(after.exists, before.exists, '测试严禁新建或删除真实 ~/.agy-pulse/messages.jsonl');
  assert.equal(after.size, before.size, '测试严禁向真实 ~/.agy-pulse/messages.jsonl 写入任何字节');
  assert.equal(after.mtimeMs, before.mtimeMs, '测试严禁修改真实 ~/.agy-pulse/messages.jsonl 的 mtime');
}

function writeScript(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  return filePath;
}

test('1. 无待办单时跳过 porter 与 postArchive，Pulse 子进程不继承 IDE 和 B 站凭据变量', (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-pipe-idle-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter-home');
  const pulseDir = path.join(base, 'pulse-home');
  fs.mkdirSync(pulseDir, { recursive: true });
  ensureStore(dataDir);

  const traceFile = path.join(base, 'trace.log');
  const envLeakFile = path.join(base, 'env-check.json');
  const pulseScript = writeScript(
    path.join(base, 'mock-pulse.mjs'),
    `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(traceFile)}, 'pulse\\n');
const leaked = Object.keys(process.env).filter((k) => /^ANTIGRAVITY_|SESSDATA|BILI_COOKIE|BILI_JCT|BUVID|DEDEUSERID/i.test(k));
fs.writeFileSync(${JSON.stringify(envLeakFile)}, JSON.stringify({
  leaked, pulseHome: process.env.AGY_PULSE_HOME, porterHome: process.env.AGY_PORTER_HOME,
  deadline: Number(process.env.AGY_PULSE_DEADLINE_MS)
}));
console.log('[哈基信使] 开始执行零 Token 巡检。');
console.log('[哈基信使] 巡检完成，新增 0 条动态。');
`
  );
  const workerScript = writeScript(
    path.join(base, 'mock-worker.mjs'),
    `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(traceFile)}, 'worker\\n');
process.stdout.write(JSON.stringify({ ok: true, processed: 0, succeeded: 0, archivedCount: 0, usedFallbackCount: 0, archivedPaths: [], halted: false, haltReason: '' }) + '\\n');
`
  );
  const hookScript = writeScript(
    path.join(base, 'mock-hook.mjs'),
    `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(traceFile)}, 'hook\\n');
process.stdout.write(JSON.stringify({ ok: true, mode: 'offline-maintenance' }) + '\\n');
`
  );

  const configPath = writeJson(path.join(dataDir, 'pipeline.json'), {
    schemaVersion: 1,
    nodePath: process.execPath,
    pulsePollScript: pulseScript,
    porterWorkerScript: workerScript,
    pulseDataDir: pulseDir,
    postArchiveCommand: ['node', hookScript, '--json'],
  });

  const cli = spawnSync(process.execPath, [PIPELINE_CLI, '--data-dir', dataDir, '--config', configPath, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env, AGY_PORTER_HOME: path.join(base, 'other'), ANTIGRAVITY_FAKE_IDE_VAR: 'should-be-stripped',
      SESSDATA: 'fixture', BILI_COOKIE: 'fixture', bili_jct: 'fixture', buvid3: 'fixture', DedeUserID: 'fixture',
    },
  });

  assert.equal(cli.status, 0, cli.stderr);
  const out = JSON.parse(cli.stdout.trim());
  assert.equal(out.ok, true);
  assert.equal(out.skipped, false);
  assert.equal(out.steps.pulse.skipped, false);
  assert.equal(out.steps.pulse.ok, true);
  assert.equal(out.steps.porter.skipped, true);
  assert.equal(out.steps.porter.reason, 'no_pending_work');
  assert.equal(out.steps.postArchive.skipped, true);
  assert.equal(out.steps.postArchive.reason, 'no_new_archives');

  // 验证只运行了 pulse，未调用 worker 与 hook
  assert.equal(fs.readFileSync(traceFile, 'utf8').trim(), 'pulse');
  // 验证剥离 ANTIGRAVITY_* 环境变量
  const envCheck = JSON.parse(fs.readFileSync(envLeakFile, 'utf8'));
  assert.deepEqual(envCheck.leaked, []);
  assert.ok(envCheck.deadline > Date.now());
  assert.equal(envCheck.pulseHome, pulseDir);
  assert.equal(envCheck.porterHome, dataDir);
  // 验证锁文件已释放且日志落盘
  assert.equal(fs.existsSync(out.lockPath), false);
  assert.ok(fs.existsSync(out.logPath));
  assertRealPulseUntouched(realBefore);
});

test('2. 有待办单但 archivedCount=0（含空间不足停机或执行失败）时严格跳过 postArchive', async (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-pipe-zero-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter-home');
  ensureStore(dataDir);

  const hookMarker = path.join(base, 'hook-called.txt');
  const pulseScript = writeScript(path.join(base, 'mock-pulse.mjs'), `console.log('[哈基信使] 无新动态');\n`);
  const workerHaltedScript = writeScript(
    path.join(base, 'mock-worker-halted.mjs'),
    `
process.stdout.write(JSON.stringify({
  ok: true,
  processed: 1,
  succeeded: 0,
  failed: 1,
  archivedCount: 0,
  usedFallbackCount: 0,
  archivedPaths: [],
  halted: true,
  haltReason: 'INSUFFICIENT_DISK_SPACE'
}) + '\\n');
`
  );
  const hookScript = writeScript(
    path.join(base, 'mock-hook.mjs'),
    `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(hookMarker)}, 'called');
process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
`
  );

  // 2a. 兼容 queue.json 中的 status='queued' 触发搬运工，但因空间不足停机 archivedCount=0 → 必须跳过 postArchive
  writeJson(path.join(dataDir, 'queue.json'), {
    items: [{ id: 'q-1', status: 'queued' }],
  });
  assert.equal(inspectPendingWork(dataDir).hasPending, true);
  assert.equal(inspectPendingWork(dataDir).queuePendingCount, 1);

  const cfgHalted = writeJson(path.join(base, 'pipeline-halted.json'), {
    nodePath: process.execPath,
    pulsePollScript: pulseScript,
    porterWorkerScript: workerHaltedScript,
    postArchiveCommand: { command: process.execPath, args: [hookScript, '--json'], cwd: base },
  });

  const resHalted = await runAutoArchivePipeline({ dataDir, configPath: cfgHalted });
  assert.equal(resHalted.ok, true);
  assert.equal(resHalted.steps.porter.skipped, false);
  assert.equal(resHalted.steps.porter.archivedCount, 0);
  assert.equal(resHalted.steps.porter.halted, true);
  assert.equal(resHalted.steps.porter.haltReason, 'INSUFFICIENT_DISK_SPACE');
  assert.equal(resHalted.steps.postArchive.skipped, true);
  assert.equal(resHalted.steps.postArchive.reason, 'no_new_archives');
  assert.equal(fs.existsSync(hookMarker), false);

  // 2b. worker 失败（exit=1）且 jobs.json 有 pending → 必须跳过 postArchive，整体 ok=false, exitCode=1
  fs.unlinkSync(path.join(dataDir, 'queue.json'));
  saveJobs([{ id: 'job-fail', status: 'pending' }], dataDir);
  const workerFailScript = writeScript(
    path.join(base, 'mock-worker-fail.mjs'),
    `
process.stdout.write(JSON.stringify({
  ok: false,
  processed: 1,
  succeeded: 0,
  failed: 1,
  archivedCount: 0,
  usedFallbackCount: 0,
  archivedPaths: [],
  halted: false,
  haltReason: '',
  error: '下载工具异常'
}) + '\\n');
process.exitCode = 1;
`
  );
  const cfgFail = writeJson(path.join(base, 'pipeline-fail.json'), {
    nodePath: process.execPath,
    pulsePollScript: pulseScript,
    porterWorkerScript: workerFailScript,
    postArchiveCommand: ['node', hookScript],
  });

  const resFail = await runAutoArchivePipeline({ dataDir, configPath: cfgFail });
  assert.equal(resFail.ok, false);
  assert.equal(resFail.exitCode, 1);
  assert.equal(resFail.steps.porter.ok, false);
  assert.equal(resFail.steps.postArchive.skipped, true);
  assert.equal(resFail.steps.postArchive.reason, 'no_new_archives');
  assert.equal(fs.existsSync(hookMarker), false);
  assertRealPulseUntouched(realBefore);
});

test('3. 有新入库（archivedCount > 0）时完整串联 pulse → porter → postArchive 并正确透传结果', async (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-pipe-full-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter-home');
  ensureStore(dataDir);

  const traceFile = path.join(base, 'order.log');
  const inboxReqFile = path.join(dataDir, 'inbox', 'req-from-pulse.json');
  const archivedA = path.join(base, 'archive', 'demoA.BV184DQBWEFh.111.mp4');
  const archivedB = path.join(base, 'overflow', 'demoB.BV1Q5dZBWEeD.222.mp4');

  // 模拟 Step 1 巡检刚投递 1 个派单到 inbox，验证 Step 2 当轮即刻感知并触发 Step 3
  const pulseScript = writeScript(
    path.join(base, 'mock-pulse.mjs'),
    `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(traceFile)}, '1:pulse\\n');
if (process.env.AGY_PORTER_HOME !== ${JSON.stringify(dataDir)}) throw new Error('wrong fixture home');
fs.writeFileSync(${JSON.stringify(inboxReqFile)}, JSON.stringify({ input: 'BV184DQBWEFh' }));
console.log('[哈基信使] 巡检完成，新增 2 条并投递搬运派单。');
`
  );
  const workerScript = writeScript(
    path.join(base, 'mock-worker.mjs'),
    `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(traceFile)}, '2:porter\\n');
if (fs.existsSync(${JSON.stringify(inboxReqFile)})) fs.unlinkSync(${JSON.stringify(inboxReqFile)});
process.stdout.write(JSON.stringify({
  ok: true,
  inboxProcessed: 1,
  inboxIngested: 2,
  processed: 2,
  succeeded: 2,
  failed: 0,
  archivedCount: 2,
  usedFallbackCount: 1,
  archivedPaths: [${JSON.stringify(archivedA)}, ${JSON.stringify(archivedB)}],
  halted: false,
  haltReason: ''
}) + '\\n');
`
  );
  const hookScript = writeScript(
    path.join(base, 'mock-hook.mjs'),
    `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(traceFile)}, '3:postArchive\\n');
process.stderr.write('[post-archive-sync] 增量补封完成\\n');
process.stdout.write(JSON.stringify({
  ok: true,
  mode: 'offline-maintenance',
  scrape: { skipped: false, ok: true, bili: { targeted: 2, hitCover: 2 } },
  refresh: { ok: true, outcome: 'success', indexedItems: 1200, videoWorks: 300 }
}) + '\\n');
`
  );

  const configPath = writeJson(path.join(dataDir, 'pipeline.json'), {
    nodePath: process.execPath,
    pulsePollScript: pulseScript,
    porterWorkerScript: workerScript,
    postArchiveCommand: {
      command: 'node',
      args: [hookScript, '--json'],
      cwd: base,
      timeoutMs: 30000,
    },
  });

  const res = await runAutoArchivePipeline({ dataDir, configPath });
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.degraded, false);
  assert.deepEqual(fs.readFileSync(traceFile, 'utf8').trim().split(/\r?\n/), [
    '1:pulse',
    '2:porter',
    '3:postArchive',
  ]);
  assert.equal(res.steps.pulse.ok, true);
  assert.equal(res.steps.porter.ok, true);
  assert.equal(res.steps.porter.processed, 2);
  assert.equal(res.steps.porter.succeeded, 2);
  assert.equal(res.steps.porter.archivedCount, 2);
  assert.equal(res.steps.porter.usedFallbackCount, 1);
  assert.deepEqual(res.steps.porter.archivedPaths, [archivedA, archivedB]);
  assert.equal(res.steps.postArchive.skipped, false);
  assert.equal(res.steps.postArchive.ok, true);
  assert.equal(res.steps.postArchive.summary.mode, 'offline-maintenance');
  assert.equal(res.steps.postArchive.summary.refresh.videoWorks, 300);
  assert.equal(fs.existsSync(res.lockPath), false);
  assertRealPulseUntouched(realBefore);
});

test('4. pulse 异常退出时仍容错执行 porter 检查与 postArchive，不阻断积压任务', async (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-pipe-fault-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter-home');
  ensureStore(dataDir);
  saveJobs([{ id: 'job-backlog', status: 'pending' }], dataDir);

  const pulseFailScript = writeScript(
    path.join(base, 'mock-pulse-fail.mjs'),
    `
console.error('[哈基信使] 巡检失败：模拟单源网络瞬时超时');
process.exit(1);
`
  );
  const workerOkScript = writeScript(
    path.join(base, 'mock-worker-ok.mjs'),
    `
process.stdout.write(JSON.stringify({
  ok: true,
  processed: 1,
  succeeded: 1,
  failed: 0,
  archivedCount: 1,
  usedFallbackCount: 0,
  archivedPaths: ['/virtual/archive/item.mp4'],
  halted: false,
  haltReason: ''
}) + '\\n');
`
  );
  const hookOkScript = writeScript(
    path.join(base, 'mock-hook-ok.mjs'),
    `
process.stdout.write(JSON.stringify({ ok: true, mode: 'online-rescan', refresh: { ok: true, outcome: 'success' } }) + '\\n');
`
  );

  const configPath = writeJson(path.join(dataDir, 'pipeline.json'), {
    nodePath: process.execPath,
    pulsePollScript: pulseFailScript,
    porterWorkerScript: workerOkScript,
    postArchiveCommand: ['node', hookOkScript, '--json'],
  });

  const res = await runAutoArchivePipeline({ dataDir, configPath });
  assert.equal(res.ok, true);
  assert.equal(res.degraded, true);
  assert.equal(res.exitCode, 0);
  assert.ok(res.warnings.length >= 1);
  assert.equal(res.steps.pulse.ok, false);
  assert.equal(res.steps.pulse.exitCode, 1);
  assert.equal(res.steps.porter.skipped, false);
  assert.equal(res.steps.porter.ok, true);
  assert.equal(res.steps.porter.archivedCount, 1);
  assert.equal(res.steps.postArchive.skipped, false);
  assert.equal(res.steps.postArchive.ok, true);
  assertRealPulseUntouched(realBefore);
});

test('5. 并发互斥锁阻止重入 + stale lock 自动回收（死进程 PID 与超龄锁）', async (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-pipe-lock-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter-home');
  ensureStore(dataDir);

  const markerFile = path.join(base, 'pulse-ran.txt');
  const pulseScript = writeScript(
    path.join(base, 'mock-pulse.mjs'),
    `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(markerFile)}, 'ran\\n');
console.log('[哈基信使] ok');
`
  );
  const configPath = writeJson(path.join(dataDir, 'pipeline.json'), {
    nodePath: process.execPath,
    pulsePollScript: pulseScript,
    lock: { fileName: 'auto-archive.lock', staleMs: 3 * 60 * 60 * 1000 },
  });

  // 5a. 活跃锁阻止并发重入（通过独立 CLI 子进程验证，退出码为 0 且记录 skipped: lock_held）
  const activeLock = acquirePipelineLock({ dataDir });
  assert.equal(activeLock.acquired, true);
  try {
    const cliSkipped = spawnSync(
      process.execPath,
      [PIPELINE_CLI, '--data-dir', dataDir, '--config', configPath, '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(cliSkipped.status, 0, cliSkipped.stderr);
    const parsed = JSON.parse(cliSkipped.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.skipped, true);
    assert.equal(parsed.reason, 'lock_held');
    assert.equal(parsed.lockHolder.pid, process.pid);
    assert.equal(fs.existsSync(markerFile), false, '持锁期间严禁拉起任何子阶段');
    assert.equal(fs.existsSync(activeLock.lockPath), true, '跳过重入时绝不可删除活跃持有者的锁文件');
    const logContent = fs.readFileSync(parsed.logPath, 'utf8');
    assert.match(logContent, /skipped: lock_held/);
  } finally {
    activeLock.release();
  }
  assert.equal(fs.existsSync(activeLock.lockPath), false);

  // 5b. 死进程 stale lock 自动回收
  const locksDir = path.join(dataDir, 'locks');
  fs.mkdirSync(locksDir, { recursive: true });
  const lockPath = path.join(locksDir, 'auto-archive.lock');
  writeJson(lockPath, {
    pid: 99999991,
    token: 'dead-token',
    hostname: os.hostname(),
    createdAt: new Date().toISOString(),
    createdAtMs: Date.now(),
  });
  const resDead = await runAutoArchivePipeline({
    dataDir,
    configPath,
    isPidAliveFn: () => false,
  });
  assert.equal(resDead.ok, true);
  assert.equal(resDead.skipped, false);
  assert.equal(resDead.staleLockRecovered, true);
  assert.equal(fs.existsSync(lockPath), false);

  // 5c. 超龄（> 3 小时）stale lock 自动回收（即使 PID 仍存活）
  const fourHoursAgo = Date.now() - 4 * 60 * 60 * 1000;
  writeJson(lockPath, {
    pid: process.pid,
    token: 'expired-token',
    hostname: os.hostname(),
    createdAt: new Date(fourHoursAgo).toISOString(),
    createdAtMs: fourHoursAgo,
  });
  const resExpired = await runAutoArchivePipeline({
    dataDir,
    configPath,
    isPidAliveFn: () => true,
  });
  assert.equal(resExpired.ok, true);
  assert.equal(resExpired.skipped, false);
  assert.equal(resExpired.staleLockRecovered, true);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.readFileSync(markerFile, 'utf8').trim().split(/\r?\n/).length, 2);
  assertRealPulseUntouched(realBefore);
});

test('6. 滚动日志超过阈值自动轮转（最多保留 .1/.2/.3）且各类凭据字段彻底脱敏不落盘', async (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-pipe-log-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter-home');
  ensureStore(dataDir);

  // 写入模拟本机凭据，验证会被自动收集并彻底脱敏
  const explicitSess = 'SESSDATA_SECRET_VALUE_987654321';
  const explicitJct = 'JCT_SECRET_VALUE_123456789';
  const portalToken = 'PORTAL_SESSION_SECRET_TOKEN_XYZ999';
  const bearerToken = 'BEARER_SECRET_VALUE_AAA111BBB222';
  saveSecrets(
    { bilibiliCookie: `SESSDATA=${explicitSess}; bili_jct=${explicitJct}; DedeUserID=99887766` },
    dataDir
  );

  // 6a. 直接测试滚动日志轮转上限（.1/.2/.3 存在且绝无 .4）
  const logger = createRollingLogger({
    dataDir,
    fileName: 'rotate-test.log',
    maxBytes: 600,
    maxBackups: 3,
  });
  for (let i = 0; i < 30; i++) {
    logger.info(
      `batch-${i} SESSDATA=${explicitSess} X-Portal-Token: ${portalToken} Authorization: Bearer ${bearerToken} ` +
        'payload-padding-0123456789abcdef0123456789abcdef'
    );
  }
  assert.ok(fs.existsSync(logger.logPath));
  assert.ok(fs.existsSync(`${logger.logPath}.1`));
  assert.ok(fs.existsSync(`${logger.logPath}.2`));
  assert.ok(fs.existsSync(`${logger.logPath}.3`));
  assert.equal(fs.existsSync(`${logger.logPath}.4`), false, '超过 maxBackups 的历史滚动日志必须被清理');

  const allRotatedContent = [
    logger.logPath,
    `${logger.logPath}.1`,
    `${logger.logPath}.2`,
    `${logger.logPath}.3`,
  ]
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('\n');
  for (const leak of [explicitSess, explicitJct, portalToken, bearerToken]) {
    assert.equal(allRotatedContent.includes(leak), false, `滚动日志不得包含明文凭据：${leak}`);
  }
  assert.match(allRotatedContent, /\[REDACTED\]/);

  // 6b. 端到端流水线测试：各阶段子进程输出中混入凭据时，主日志与 JSON 返回体均彻底脱敏
  const leakyPulse = writeScript(
    path.join(base, 'leaky-pulse.mjs'),
    `
console.log('[哈基信使] Cookie: SESSDATA=${explicitSess}; bili_jct=${explicitJct}; X-Portal-Token=${portalToken}');
`
  );
  const leakyWorker = writeScript(
    path.join(base, 'leaky-worker.mjs'),
    `
process.stderr.write('Authorization: Bearer ${bearerToken}\\n');
process.stdout.write(JSON.stringify({
  ok: true,
  processed: 1,
  succeeded: 1,
  archivedCount: 1,
  usedFallbackCount: 0,
  archivedPaths: ['/virtual/video.mp4'],
  halted: false,
  haltReason: ''
}) + '\\n');
`
  );
  const leakyHook = writeScript(
    path.join(base, 'leaky-hook.mjs'),
    `
process.stdout.write(JSON.stringify({
  ok: true,
  mode: 'online-rescan',
  note: 'X-Portal-Token: ${portalToken} portal_token=${portalToken}',
  refresh: { ok: true, outcome: 'success' }
}) + '\\n');
`
  );
  const configPath = writeJson(path.join(dataDir, 'pipeline.json'), {
    nodePath: process.execPath,
    pulsePollScript: leakyPulse,
    porterWorkerScript: leakyWorker,
    postArchiveCommand: ['node', leakyHook, '--json'],
    log: { fileName: 'auto-archive.log', maxBytes: 1024 * 1024, maxBackups: 3 },
  });

  const res = await runAutoArchivePipeline({
    dataDir,
    configPath,
    forcePorter: true,
  });
  assert.equal(res.ok, true);
  const serializedRes = JSON.stringify(res);
  const logText = fs.readFileSync(res.logPath, 'utf8');
  for (const leak of [explicitSess, explicitJct, portalToken, bearerToken]) {
    assert.equal(serializedRes.includes(leak), false, `结构化返回不得包含明文凭据：${leak}`);
    assert.equal(logText.includes(leak), false, `auto-archive.log 不得包含明文凭据：${leak}`);
  }
  assert.match(logText, /\[REDACTED\]/);
  assertRealPulseUntouched(realBefore);
});

test('8. 独立 runPostArchiveHook 支持手动搬运补封、共享互斥锁防重入且流水线传 --skip-post-archive 防双触发', async (t) => {
  const base = makeTempDir('agy-porter-post-hook-');
  const dataDir = ensureStore(path.join(base, 'porter-data'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  // 8a. 未配置 pipeline.json 时静默跳过
  const noCfg = await runPostArchiveHook({ dataDir, archivedCount: 1, source: 'ui:porter_ui_run' });
  assert.equal(noCfg.skipped, true);
  assert.equal(noCfg.reason, 'not_configured');
  assert.equal(noCfg.ok, true);
  assert.equal(readState(dataDir).postArchiveDirty, false);

  // 8b. 配置 postArchiveCommand 后：archivedCount=0 跳过，archivedCount>0 自动触发并解析摘要
  const countFile = path.join(base, 'hook-count.txt');
  const hookScript = writeScript(
    path.join(base, 'post-hook.mjs'),
    `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(countFile)}, 'hit\\n');
process.stdout.write(JSON.stringify({ ok: true, mode: 'offline-maintenance', refresh: { outcome: 'success', videoWorks: 2991 } }) + '\\n');
`
  );
  const configPath = writeJson(path.join(dataDir, 'pipeline.json'), {
    nodePath: process.execPath,
    postArchiveCommand: ['node', hookScript, '--json'],
  });

  const zeroRes = await runPostArchiveHook({ dataDir, configPath, archivedCount: 0, source: 'mcp:porter_run' });
  assert.equal(zeroRes.skipped, true);
  assert.equal(zeroRes.reason, 'no_new_archives');
  assert.equal(fs.existsSync(countFile), false);

  const hitRes = await runPostArchiveHook({ dataDir, configPath, archivedCount: 2, source: 'ui:porter_ui_run' });
  assert.equal(hitRes.skipped, false);
  assert.equal(hitRes.ok, true);
  assert.equal(hitRes.summary?.refresh?.videoWorks, 2991);
  assert.equal(fs.readFileSync(countFile, 'utf8').trim().split(/\r?\n/).length, 1);

  // 8c. 互斥锁被占用时优雅跳过不冲突
  const heldLock = acquirePipelineLock({
    dataDir,
    fileName: DEFAULT_POST_ARCHIVE_LOCK_FILENAME,
    staleMs: 60_000,
  });
  assert.equal(heldLock.acquired, true);
  try {
    const busyRes = await runPostArchiveHook({ dataDir, configPath, archivedCount: 1, source: 'worker:once' });
    assert.equal(busyRes.skipped, true);
    assert.equal(busyRes.reason, 'lock_held');
    assert.equal(busyRes.ok, true);
    assert.equal(readState(dataDir).postArchiveDirty, true);
  } finally {
    heldLock.release();
  }

  // 8d. parseWorkerArgs 正确解析 --skip-post-archive，且流水线 Step 2 透传该标志防双触发
  assert.equal(parseWorkerArgs(['--once', '--json']).skipPostArchive, false);
  assert.equal(parseWorkerArgs(['--once', '--json', '--skip-post-archive']).skipPostArchive, true);

  const argsCaptureFile = path.join(base, 'worker-argv.json');
  const mockWorker = writeScript(
    path.join(base, 'mock-worker-argv.mjs'),
    `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(argsCaptureFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ ok: true, processed: 1, succeeded: 1, failed: 0, archivedCount: 1, usedFallbackCount: 0, archivedPaths: [], halted: false, haltReason: '' }) + '\\n');
`
  );
  writeJson(path.join(dataDir, 'pipeline.json'), {
    nodePath: process.execPath,
    porterWorkerScript: mockWorker,
    postArchiveCommand: ['node', hookScript, '--json'],
  });
  const pipeRes = await runAutoArchivePipeline({
    dataDir,
    skipPulse: true,
    forcePorter: true,
  });
  assert.equal(pipeRes.ok, true);
  const passedArgv = JSON.parse(fs.readFileSync(argsCaptureFile, 'utf8'));
  assert.equal(passedArgv.includes('--skip-post-archive'), true);
  // 8b 中执行了 1 次 + 8d 流水线执行了 1 次 = 总计精确 2 次（未双触发）
  assert.equal(fs.readFileSync(countFile, 'utf8').trim().split(/\r?\n/).length, 2);
  assert.equal(readState(dataDir).postArchiveDirty, false);
});

test('待补回执只唤起 worker，不增加待下载数，不唤起后处理', async (t) => {
  const dataDir = ensureStore(makeTempDir('agy-porter-pipe-receipt-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeJson(path.join(dataDir, 'pipeline.json'), { postArchiveCommand: ['fake-hook'] });
  const calls = [];
  const run = () => runAutoArchivePipeline({
    dataDir,
    execChildImpl: async (command, args) => {
      calls.push({ command, args });
      return { ok: true, exitCode: 0, durationMs: 1, stdout: '{"ok":true,"archivedCount":0}' };
    },
  });
  const pendingReceipt = { dedupeKey: 'porter:batch:example' };
  const jobs = [{ status: 'done' }, { status: 'failed' }];
  saveJobs([...jobs, { status: 'cancelled', pendingReceipt }, { status: 'done', pendingReceipt: {} }], dataDir);
  assert.equal((await run()).steps.porter.reason, 'no_pending_work');
  assert.equal(calls.length, 0);

  saveJobs(jobs.map((job) => ({ ...job, pendingReceipt })), dataDir);
  const { steps, ok } = await run();
  assert.equal(ok, true);
  assert.equal(steps.porter.skipped, false);
  assert.equal(steps.porter.pendingCheck.pendingReceiptCount, 2);
  assert.equal(steps.porter.pendingCheck.queuedJobsCount, 0);
  assert.equal(steps.porter.pendingCheck.jobsPendingCount, 0);
  assert.equal(steps.postArchive.reason, 'no_new_archives');
  assert.equal(readState(dataDir).postArchiveDirty, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[0], path.join(REPO_ROOT, 'scripts', 'worker.mjs'));
  assert.ok(calls[0].args.includes('--skip-post-archive'));
  saveJobs(jobs, dataDir);
  assert.equal((await run()).steps.porter.reason, 'no_pending_work');
  assert.equal(calls.length, 1);
});

test('后处理锁按持有者的有效超时加 5 分钟，至少 15 分钟，不受竞争者短配置影响', async (t) => {
  const base = makeTempDir('agy-porter-pipe-timeout-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const minute = 60_000;
  for (const [name, timeout, fallback, ttl] of [
    ['command', 20, 2, 25], ['config', null, 18, 23], ['floor', 1, 1, 15],
  ]) {
    const dataDir = ensureStore(path.join(base, name));
    const short = writeJson(path.join(dataDir, 'short.json'), { postArchiveCommand: ['fake-short'] });
    writeJson(path.join(dataDir, 'pipeline.json'), {
      postArchiveCommand: { command: 'fake-long', timeoutMs: timeout && timeout * minute },
      timeouts: { postArchiveMs: fallback * minute },
    });
    const start = Date.now();
    const owner = { dataDir, archivedCount: 1, nowFn: () => start };
    const calls = [];
    let next;
    const result = await runPostArchiveHook({
      ...owner,
      execChildImpl: async (cmd, args, opts) => {
        calls.push(opts.timeoutMs);
        const other = await runAutoArchivePipeline({
          dataDir, configPath: short, forcePostArchive: true,
          nowFn: () => start + ttl * minute - 1, isPidAliveFn: () => true,
          execChildImpl: async () => { calls.push('overlap'); },
        });
        calls.push(other.steps.postArchive.reason);
        next = acquirePipelineLock({
          dataDir, fileName: DEFAULT_POST_ARCHIVE_LOCK_FILENAME, staleMs: 15 * minute,
          nowFn: () => start + ttl * minute, isPidAliveFn: () => true,
        });
        calls.push(next.staleReason);
        return { ok: true, exitCode: 0, durationMs: 1, stdout: '{}' };
      },
    });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(calls, [(timeout || fallback) * minute, 'lock_held', 'age_exceeded']);
    assert.ok(fs.existsSync(path.join(dataDir, 'locks', DEFAULT_POST_ARCHIVE_LOCK_FILENAME)));
    assert.equal(next.release(), true);
  }
});

test('普通失败、无配置和无新入库不置位，补跑中再次撞锁留给下一轮', async (t) => {
  const dataDir = ensureStore(makeTempDir('agy-porter-pipe-dirty-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const calls = [];
  const execChildImpl = async (cmd) => {
    calls.push(cmd);
    return { ok: true, exitCode: 0, durationMs: 1, stdout: '{"ok":true}' };
  };
  const run = (opts) => runPostArchiveHook({ dataDir, execChildImpl, ...opts });
  const idle = () => runAutoArchivePipeline({ dataDir, execChildImpl });
  const lock = acquirePipelineLock({ dataDir, fileName: DEFAULT_POST_ARCHIVE_LOCK_FILENAME });
  assert.equal(lock.acquired, true);
  try {
    assert.equal((await run({ archivedCount: 1 })).reason, 'not_configured');
    writeJson(path.join(dataDir, 'pipeline.json'), { postArchiveCommand: ['fake-hook'] });
    assert.equal((await run()).reason, 'no_new_archives');
    assert.equal(readState(dataDir).postArchiveDirty, false);
    assert.equal((await run({ archivedCount: 1 })).reason, 'lock_held');
    assert.equal((await run({ archivedCount: 2 })).reason, 'lock_held');
    assert.equal(readState(dataDir).postArchiveDirty, true);
  } finally {
    lock.release();
  }
  const retry = await run({
    execChildImpl: async (cmd) => {
      calls.push(cmd);
      calls.push((await run({ archivedCount: 1 })).reason);
      return { ok: true, exitCode: 0, durationMs: 1, stdout: '{"ok":false,"error":"fake failure"}' };
    },
  });
  assert.equal(retry.ok, false);
  assert.equal(retry.error, 'fake failure');
  assert.equal(readState(dataDir).postArchiveDirty, true);
  const next = await idle();
  assert.equal(next.steps.porter.skipped, true);
  assert.equal(next.steps.postArchive.ok, true);
  assert.equal(next.steps.postArchive.skipped, false);
  assert.equal(readState(dataDir).postArchiveDirty, false);
  assert.equal((await idle()).steps.postArchive.reason, 'no_new_archives');
  assert.deepEqual(calls, ['fake-hook', 'lock_held', 'fake-hook']);
  const failed = await run({
    archivedCount: 1,
    execChildImpl: async () => ({ ok: false, exitCode: 7, durationMs: 1, error: 'fake failure' }),
  });
  assert.equal(failed.ok, false);
  assert.equal(readState(dataDir).postArchiveDirty, false);
  assert.equal((await idle()).steps.postArchive.reason, 'no_new_archives');
});
