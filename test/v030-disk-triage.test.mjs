import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  evaluateDiskPoolSpace,
  GB_BYTES,
  normalizeAllDisksLowThresholdGb,
  resolveAllDisksLowThresholdGb,
} from '../lib/disk.mjs';
import { runAutoArchivePipeline } from '../lib/pipeline.mjs';
import { drainInboxRequests, dropInboxRequest } from '../lib/pulse-bridge.mjs';
import { approveJobs, consumeInbox, processNextJob, runQueueBatch } from '../lib/queue.mjs';
import {
  ensureStore,
  readAdopted,
  readConfig,
  readDiskAlertState,
  readJobs,
  readState,
  saveAdopted,
  saveConfig,
  saveJobs,
  saveSecrets,
} from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'worker.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readRealRuntimeSnapshot() {
  const pulseMsg = path.join(os.homedir(), '.agy-pulse', 'messages.jsonl');
  const porterJobs = path.join(os.homedir(), '.agy-porter', 'jobs.json');
  const porterAlert = path.join(os.homedir(), '.agy-porter', 'disk-alert-state.json');
  const snap = (file) => {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return { exists: Boolean(st), size: st ? st.size : 0, mtimeMs: st ? st.mtimeMs : 0 };
  };
  return {
    pulseMsg: snap(pulseMsg),
    porterJobs: snap(porterJobs),
    porterAlert: snap(porterAlert),
  };
}

function assertRealRuntimeUntouched(before) {
  const after = readRealRuntimeSnapshot();
  assert.deepEqual(after.pulseMsg, before.pulseMsg, '严禁污染真实 ~/.agy-pulse/messages.jsonl');
  assert.deepEqual(after.porterJobs, before.porterJobs, '严禁污染真实 ~/.agy-porter/jobs.json');
  assert.deepEqual(after.porterAlert, before.porterAlert, '严禁污染真实 ~/.agy-porter/disk-alert-state.json');
}

function readPulseMessages(pulseDir) {
  const file = path.join(pulseDir, 'messages.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function makeMockTools() {
  return {
    bbdown: { available: true, path: 'mock-bbdown' },
    ytdlp: { available: false, path: '' },
    ffmpeg: { available: true, path: 'mock-ffmpeg' },
    ffprobe: { available: true, path: 'mock-ffprobe' },
  };
}

function makeMockProbe() {
  return async () => ({
    width: 3840,
    height: 2160,
    resolution: '3840x2160',
    fps: 60,
    videoCodec: 'hevc',
    audioCodec: 'flac',
    hdr: true,
    durationSec: 420,
  });
}

test('v0.3.0-1: 多盘池余量探测与 allDisksLowThresholdGb 独立阈值（兼容 downloadRoot 别名）', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const base = makeTempDir('agy-porter-v030-pool-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const rootA = path.join(base, 'diskA');
  const rootB = path.join(base, 'diskB');
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });

  assert.equal(normalizeAllDisksLowThresholdGb(undefined), null);
  assert.equal(normalizeAllDisksLowThresholdGb(''), null);
  assert.equal(normalizeAllDisksLowThresholdGb(-10), null);
  assert.equal(normalizeAllDisksLowThresholdGb(0), 0);
  assert.equal(normalizeAllDisksLowThresholdGb(180), 180);

  // 未显式配置 allDisksLowThresholdGb 时跟随 minFreeSpaceGb
  assert.equal(resolveAllDisksLowThresholdGb({ minFreeSpaceGb: 200 }), 200);
  assert.equal(resolveAllDisksLowThresholdGb({ minFreeSpaceGb: 200, allDisksLowThresholdGb: 120 }), 120);
  assert.equal(resolveAllDisksLowThresholdGb({ minFreeSpaceGb: 200, allDisksLowThresholdGb: 0 }), 0);

  // 兼容 downloadRoot 主写入盘别名 + fallbackWriteRoots：全部盘低于显式 allDisksLowThresholdGb -> allDisksLow: true
  const lowDiag = await evaluateDiskPoolSpace(
    {
      downloadRoot: rootA,
      fallbackWriteRoots: [rootB],
      minFreeSpaceGb: 100,
      allDisksLowThresholdGb: 150,
    },
    {
      getFreeSpaceBytes: (r) => (r === rootA ? 110 * GB_BYTES : 140 * GB_BYTES),
    }
  );
  assert.equal(lowDiag.allDisksLow, true);
  assert.equal(lowDiag.allDisksLowThresholdGb, 150);
  assert.equal(lowDiag.roots.length, 2);
  assert.equal(lowDiag.roots[0].root, rootA);
  assert.equal(lowDiag.roots[0].freeGb, 110);
  assert.equal(lowDiag.roots[0].thresholdGb, 150);
  assert.equal(lowDiag.roots[1].root, rootB);
  assert.equal(lowDiag.roots[1].freeGb, 140);
  assert.equal(lowDiag.roots[1].thresholdGb, 150);
  assert.match(lowDiag.message, /全盘存储余量告急/);

  // 只要任意一块盘高于阈值 -> allDisksLow: false
  const okDiag = await evaluateDiskPoolSpace(
    {
      writeRoot: rootA,
      fallbackWriteRoots: [rootB],
      minFreeSpaceGb: 100,
      allDisksLowThresholdGb: 150,
    },
    {
      getFreeSpaceBytes: (r) => (r === rootA ? 80 * GB_BYTES : 260 * GB_BYTES),
    }
  );
  assert.equal(okDiag.allDisksLow, false);
  assert.equal(okDiag.message, '');

  assertRealRuntimeUntouched(realBefore);
});

test('v0.3.0-2: 全盘余量告急暂停不标 failed + 24h 节流信使告警 + 空间恢复自动清除冷却并再跌破及时重报', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const base = makeTempDir('agy-porter-v030-alert-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const primaryRoot = path.join(base, 'primary');
  const fallbackRoot = path.join(base, 'fallback');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(primaryRoot, { recursive: true });
  fs.mkdirSync(fallbackRoot, { recursive: true });

  ensureStore(dataDir);
  saveConfig(
    {
      writeRoot: primaryRoot,
      fallbackWriteRoots: [fallbackRoot],
      minFreeSpaceGb: 200,
      pulseBridge: { enabled: true, diskAlertCooldownHours: 24 },
    },
    dataDir
  );
  // 写入敏感凭据验证告警消息零泄露
  saveSecrets({ bilibiliCookie: 'SESSDATA=secret_disk_alert_cookie_999' }, dataDir);
  saveJobs(
    [
      {
        id: 'job-pause-1',
        adapter: 'bilibili',
        mediaType: 'video',
        dedupeKey: 'bilibili:video:BV184DQBWEFh',
        bvid: 'BV184DQBWEFh',
        cid: '100001',
        title: '全盘暂停保护样本',
        creator: '示例UP主',
        series: '示例系列',
        sourceUrl: 'https://www.bilibili.com/video/BV184DQBWEFh',
        targetSubdir: 'B站 - 我的收藏夹',
        status: 'pending',
        origin: 'agy-pulse:auto',
        retries: 0,
        archivedFiles: [],
        quality: null,
      },
    ],
    dataDir
  );

  let fakeNowMs = Date.parse('2026-12-28T10:00:00+08:00');
  const nowFn = () => fakeNowMs;
  let execCalls = 0;
  const mockExec = async (_bin, args, opts) => {
    execCalls++;
    fs.writeFileSync(path.join(opts.cwd, '全盘暂停保护样本.BV184DQBWEFh.100001.mp4'), Buffer.alloc(4096, 2));
    fs.writeFileSync(path.join(opts.cwd, '全盘暂停保护样本.BV184DQBWEFh.100001.xml'), '<i/>', 'utf8');
    return { code: 0, stdout: 'ok', stderr: '' };
  };

  // T0：全部写入盘均 < 200 GB -> 立即暂停，0 下载，任务保持 pending，发出第 1 条信使告警
  const r1 = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    nowFn,
    getFreeSpaceBytes: (r) => (r === primaryRoot ? 120 * GB_BYTES : 95 * GB_BYTES),
    execToolImpl: mockExec,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(execCalls, 0);
  assert.equal(r1.paused, true);
  assert.equal(r1.pausedReason, 'all_disks_low');
  assert.equal(r1.allDisksLow, true);
  assert.equal(r1.failed, 0);
  assert.equal(r1.pendingRemaining, 1);
  assert.equal(r1.diskAlert.alerted, true);
  assert.equal(r1.diskAlert.suppressed, false);
  assert.equal(readJobs(dataDir).items[0].status, 'pending');
  assert.equal(readState(dataDir).pausedReason, 'all_disks_low');
  assert.equal(readDiskAlertState(dataDir).active, true);
  assert.equal(readDiskAlertState(dataDir).alertCount, 1);

  const msgs1 = readPulseMessages(pulseDir);
  assert.equal(msgs1.length, 1);
  assert.match(msgs1[0].title, /全盘存储余量告急，请新增硬盘/);
  assert.ok(msgs1[0].body.includes(primaryRoot));
  assert.ok(msgs1[0].body.includes(fallbackRoot));
  assert.match(msgs1[0].body, /120\.00 GB/);
  assert.match(msgs1[0].body, /95\.00 GB/);
  assert.equal(JSON.stringify(msgs1[0]).includes('secret_disk_alert_cookie_999'), false);

  // T0 + 12h（仍在 24h 冷却期内）：再次运行 -> 依然暂停不标 failed，但告警被节流抑制（不刷屏）
  fakeNowMs += 12 * 60 * 60 * 1000;
  const r2 = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    nowFn,
    getFreeSpaceBytes: (r) => (r === primaryRoot ? 115 * GB_BYTES : 90 * GB_BYTES),
    execToolImpl: mockExec,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(execCalls, 0);
  assert.equal(r2.paused, true);
  assert.equal(r2.pausedReason, 'all_disks_low');
  assert.equal(r2.diskAlert.alerted, false);
  assert.equal(r2.diskAlert.suppressed, true);
  assert.equal(r2.diskAlert.reason, 'cooldown');
  assert.equal(readPulseMessages(pulseDir).length, 1, '24h 冷却期内绝不重复推送');

  // T0 + 25h（超过 24h 冷却期）：仍未扩容 -> 允许发出第 2 条提醒
  fakeNowMs += 13 * 60 * 60 * 1000;
  const r3 = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    nowFn,
    getFreeSpaceBytes: () => 80 * GB_BYTES,
    execToolImpl: mockExec,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(r3.paused, true);
  assert.equal(r3.diskAlert.alerted, true);
  assert.equal(r3.diskAlert.suppressed, false);
  assert.equal(readPulseMessages(pulseDir).length, 2);

  // T0 + 26h：备用盘扩容至 500 GB（高于 200 GB 阈值） -> 自动清除告警冷却态并恢复完成任务入库！
  fakeNowMs += 1 * 60 * 60 * 1000;
  const r4 = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    nowFn,
    getFreeSpaceBytes: (r) => (r === primaryRoot ? 100 * GB_BYTES : 500 * GB_BYTES),
    execToolImpl: mockExec,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(execCalls, 1);
  assert.equal(r4.paused, false);
  assert.equal(r4.pausedReason, '');
  assert.equal(r4.succeeded, 1);
  assert.equal(r4.usedFallbackCount, 1);
  assert.equal(readDiskAlertState(dataDir).active, false, '空间恢复后应自动清除告警冷却态');
  assert.equal(readDiskAlertState(dataDir).lastAlertMs, 0);
  assert.ok(readDiskAlertState(dataDir).recoveredAt);
  assert.equal(readState(dataDir).pausedReason, '');

  const countAfterRecovery = readPulseMessages(pulseDir).length;

  // T0 + 26h10m（仅隔 10 分钟）：如果此时再次全部跌破阈值，因冷却态已清除，必须立刻重新发出新告警！
  fakeNowMs += 10 * 60 * 1000;
  const r5 = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    nowFn,
    getFreeSpaceBytes: () => 50 * GB_BYTES,
    execToolImpl: mockExec,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(r5.paused, true);
  assert.equal(r5.pausedReason, 'all_disks_low');
  assert.equal(r5.diskAlert.alerted, true);
  assert.equal(r5.diskAlert.suppressed, false);
  assert.equal(readPulseMessages(pulseDir).length, countAfterRecovery + 1);

  assertRealRuntimeUntouched(realBefore);
});

test('v0.3.0-3: worker.mjs --once --json 与 pipeline.mjs 命中全盘预警时返回 pausedReason=all_disks_low 且退出码为 0', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const base = makeTempDir('agy-porter-v030-cli-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const writeRoot = path.join(base, 'library');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(writeRoot, { recursive: true });
  ensureStore(dataDir);

  // 将全盘总预警线设为一个必然高于任意消费级硬盘剩余空间的极大合法阈值（999,999 GB），真实测试 worker CLI 子进程
  saveConfig(
    {
      writeRoot,
      minFreeSpaceGb: 50,
      allDisksLowThresholdGb: 999999,
    },
    dataDir
  );
  saveJobs(
    [
      {
        id: 'job-cli-pause',
        adapter: 'bilibili',
        mediaType: 'video',
        dedupeKey: 'bilibili:video:BV1Q5dZBWEeD',
        bvid: 'BV1Q5dZBWEeD',
        title: 'CLI 暂停样本',
        sourceUrl: 'https://www.bilibili.com/video/BV1Q5dZBWEeD',
        targetSubdir: 'B站 - 我的收藏夹',
        status: 'pending',
        origin: 'manual',
        retries: 0,
      },
    ],
    dataDir
  );

  // 1) 直接测试 worker.mjs --once --json
  const workerRun = spawnSync(
    process.execPath,
    [WORKER_SCRIPT, '--once', '--json', '--data-dir', dataDir, '--pulse-dir', pulseDir],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(workerRun.status, 0, `全盘暂停应安全退出码 0，stderr=${workerRun.stderr}`);
  const workerJson = JSON.parse(workerRun.stdout.trim());
  assert.equal(workerJson.ok, true);
  assert.equal(workerJson.paused, true);
  assert.equal(workerJson.pausedReason, 'all_disks_low');
  assert.equal(workerJson.allDisksLow, true);
  assert.equal(workerJson.failed, 0);
  assert.equal(workerJson.pendingRemaining, 1);
  assert.equal(workerJson.diskAlert?.alerted, true);
  assert.equal(readJobs(dataDir).items[0].status, 'pending');

  // 2) 测试 pipeline.mjs 串联：第 2 次在 24h 内触发被节流，且因 archivedCount=0 跳过 postArchive
  const hookMarker = path.join(base, 'hook-should-not-run.txt');
  const hookScript = path.join(base, 'hook.mjs');
  fs.writeFileSync(hookScript, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(hookMarker)}, '1');`, 'utf8');
  const pipeCfgPath = path.join(dataDir, 'pipeline.json');
  fs.writeFileSync(
    pipeCfgPath,
    JSON.stringify({
      nodePath: process.execPath,
      porterWorkerScript: WORKER_SCRIPT,
      pulseDataDir: pulseDir,
      postArchiveCommand: ['node', hookScript],
    }),
    'utf8'
  );
  const pipeRes = await runAutoArchivePipeline({
    dataDir,
    configPath: pipeCfgPath,
    pulseDataDir: pulseDir,
    skipPulse: true,
  });
  assert.equal(pipeRes.ok, true);
  assert.equal(pipeRes.exitCode, 0);
  assert.equal(pipeRes.paused, true);
  assert.equal(pipeRes.pausedReason, 'all_disks_low');
  assert.equal(pipeRes.allDisksLow, true);
  assert.equal(pipeRes.steps.porter.paused, true);
  assert.equal(pipeRes.steps.porter.pausedReason, 'all_disks_low');
  assert.equal(pipeRes.steps.porter.diskAlert?.suppressed, true);
  assert.equal(pipeRes.steps.postArchive.skipped, true);
  assert.equal(fs.existsSync(hookMarker), false);
  assert.equal(readPulseMessages(pulseDir).length, 1, '第 2 次通过 pipeline 触发仍在冷却期内，不重复刷屏');

  // 3) 测试空闲状态下 pipeline.mjs 恢复空间自动清除告警冷却态
  saveJobs([], dataDir);
  saveConfig({ allDisksLowThresholdGb: 1, minFreeSpaceGb: 1 }, dataDir);
  const pipeRecovered = await runAutoArchivePipeline({
    dataDir,
    configPath: pipeCfgPath,
    pulseDataDir: pulseDir,
    skipPulse: true,
  });
  assert.equal(pipeRecovered.ok, true);
  assert.equal(pipeRecovered.paused, false);
  assert.equal(pipeRecovered.pausedReason, '');
  assert.equal(readDiskAlertState(dataDir).active, false);

  assertRealRuntimeUntouched(realBefore);
});

test('v0.3.0-4: 完整消费 agy-pulse v0.5.0 三路分拣派单（单期 + 连载首期 + 跨盘续号/原符号保留）与 targetSubdir 路径穿越拦截', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const base = makeTempDir('agy-porter-v030-triage-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const primaryRoot = path.join(base, 'primary');
  const fallbackRoot = path.join(base, 'fallback');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(primaryRoot, { recursive: true });
  fs.mkdirSync(fallbackRoot, { recursive: true });

  // 在主盘模拟连载目录已有 01. / 02.，测试连载首期落盘至备用盘时自动跨盘续号为 03.
  const seriesSubdir = 'B站 - up主合集/示例连载UP/【系列】怪谈档案';
  const existingSeriesDir = path.join(primaryRoot, seriesSubdir);
  fs.mkdirSync(existingSeriesDir, { recursive: true });
  fs.writeFileSync(path.join(existingSeriesDir, '01.旧期一.BV1OLD000001.10000001.mp4'), Buffer.alloc(1024, 1));
  fs.writeFileSync(path.join(existingSeriesDir, '02.旧期二.BV1OLD000002.10000002.mp4'), Buffer.alloc(1024, 1));

  ensureStore(dataDir);
  saveConfig(
    {
      scanRoots: [primaryRoot, fallbackRoot],
      writeRoot: primaryRoot,
      fallbackWriteRoots: [fallbackRoot],
      minFreeSpaceGb: 200,
      bilibili: { rateLimitMs: 0 },
    },
    dataDir
  );

  // 1) 投递单期派单（single_download）
  dropInboxRequest(
    {
      input: 'https://www.bilibili.com/video/BV184DQBWEFh',
      adapter: 'bilibili',
      bvid: 'BV184DQBWEFh',
      dedupeKey: 'bilibili:video:BV184DQBWEFh',
      targetSubdir: 'B站 - 我的收藏夹',
      series: '默认收藏夹（自动三路分拣）',
      creator: '示例单期UP',
      title: '【单期精华】电影级短片？(4K+杜比)',
      autoApprove: true,
      origin: 'agy-pulse:auto',
      pulseMessageId: 'pls-msg-single-01',
      triageRoute: 'single_download',
      ownerMid: '123456',
    },
    { porterDataDir: dataDir }
  );

  // 2) 投递连载首期派单（series_upgrade）
  dropInboxRequest(
    {
      input: 'https://www.bilibili.com/video/BV1Q5dZBWEeD',
      adapter: 'bilibili',
      bvid: 'BV1Q5dZBWEeD',
      dedupeKey: 'bilibili:video:BV1Q5dZBWEeD',
      targetSubdir: seriesSubdir,
      series: '【系列】怪谈档案',
      creator: '示例连载UP',
      title: '【怪谈档案】第三回! (上) & 彩蛋',
      autoApprove: true,
      origin: 'agy-pulse:auto',
      pulseMessageId: 'pls-msg-series-01',
      triageRoute: 'series_upgrade',
      seasonId: '987654',
      seasonTitle: '【系列】怪谈档案',
      ownerMid: '654321',
    },
    { porterDataDir: dataDir }
  );

  // 3) 投递多种恶意 targetSubdir 路径穿越派单，必须全部拦截并隔离为 .invalid
  const inboxDir = path.join(dataDir, 'inbox');
  const maliciousSubdirs = [
    '../escape',
    'B站 - 我的收藏夹/../../outside',
    'foo/ .. /bar',
    'C:\\Windows\\System32',
    '\\\\evil-server\\share',
    'foo/.../bar',
    'bad\u0000name',
  ];
  maliciousSubdirs.forEach((subdir, idx) => {
    fs.writeFileSync(
      path.join(inboxDir, `zz-evil-${idx}.json`),
      JSON.stringify({
        input: `https://www.bilibili.com/video/BV1EVIL00000${idx}`,
        targetSubdir: subdir,
      }),
      'utf8'
    );
  });

  const videoMap = {
    BV184DQBWEFh: {
      bvid: 'BV184DQBWEFh',
      cid: '30001001',
      title: '【单期精华】电影级短片？(4K+杜比)',
      owner: { name: '示例单期UP' },
      pubdate: 1735200000,
    },
    BV1Q5dZBWEeD: {
      bvid: 'BV1Q5dZBWEeD',
      cid: '30002002',
      title: '【怪谈档案】第三回! (上) & 彩蛋',
      owner: { name: '示例连载UP' },
      pubdate: 1735300000,
    },
  };
  const mockFetch = async (url) => {
    const m = /bvid=(BV1[0-9A-Za-z]{9})/.exec(url);
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ code: 0, data: videoMap[m[1]] });
      },
    };
  };

  const inboxRes = await consumeInbox({ dataDir, pulseDataDir: pulseDir, fetchImpl: mockFetch });
  assert.equal(inboxRes.processedRequests, 2, '7 个路径穿越恶意派单必须全部被拦截隔离，仅放行 2 条合法派单');
  assert.equal(inboxRes.ingested, 2);
  assert.equal(inboxRes.errors.length, 0);

  for (let idx = 0; idx < maliciousSubdirs.length; idx++) {
    assert.equal(
      fs.existsSync(path.join(inboxDir, `zz-evil-${idx}.json.invalid`)),
      true,
      `非法路径穿越派单 zz-evil-${idx} 应被隔离为 .invalid`
    );
  }

  const jobs = readJobs(dataDir).items;
  assert.equal(jobs.length, 2);
  const singleJob = jobs.find((j) => j.bvid === 'BV184DQBWEFh');
  const seriesJob = jobs.find((j) => j.bvid === 'BV1Q5dZBWEeD');
  assert.equal(singleJob.triageRoute, 'single_download');
  assert.equal(singleJob.pulseMessageId, 'pls-msg-single-01');
  assert.equal(singleJob.ownerMid, '123456');
  assert.equal(singleJob.targetSubdir, 'B站 - 我的收藏夹');

  assert.equal(seriesJob.triageRoute, 'series_upgrade');
  assert.equal(seriesJob.pulseMessageId, 'pls-msg-series-01');
  assert.equal(seriesJob.seasonId, '987654');
  assert.equal(seriesJob.seasonTitle, '【系列】怪谈档案');
  assert.equal(seriesJob.ownerMid, '654321');
  assert.equal(seriesJob.targetSubdir, path.join('B站 - up主合集', '示例连载UP', '【系列】怪谈档案'));

  // 执行搬运：主盘 100 GB < 200 GB，自动溢流至备用盘（500 GB）
  const mockExec = async (_bin, args, opts) => {
    assert.ok(!args.includes('-q'), '坚持最高画质红线，绝不传画质上限 -q');
    const bvid = /BV1[0-9A-Za-z]{9}/.exec(args[0])[0];
    const meta = videoMap[bvid];
    fs.writeFileSync(path.join(opts.cwd, `${meta.title}.${meta.bvid}.${meta.cid}.mp4`), Buffer.alloc(4096, 7));
    fs.writeFileSync(path.join(opts.cwd, `${meta.title}.${meta.bvid}.${meta.cid}.xml`), '<i><d>dm</d></i>', 'utf8');
    return { code: 0, stdout: 'ok', stderr: '' };
  };
  const batch = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    getFreeSpaceBytes: (r) => (r === primaryRoot ? 100 * GB_BYTES : 500 * GB_BYTES),
    execToolImpl: mockExec,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(batch.succeeded, 2);
  assert.equal(batch.usedFallbackCount, 2);

  // 校验单期：零前缀 + 原合法符号保留 + 同名 .xml
  const favFiles = fs.readdirSync(path.join(fallbackRoot, 'B站 - 我的收藏夹')).sort();
  assert.deepEqual(favFiles, [
    '【单期精华】电影级短片？(4K+杜比).BV184DQBWEFh.30001001.mp4',
    '【单期精华】电影级短片？(4K+杜比).BV184DQBWEFh.30001001.xml',
  ]);

  // 校验连载首期：跨盘自动续号 03. + 原合法符号保留 + 同名 .xml
  const serFiles = fs.readdirSync(path.join(fallbackRoot, seriesSubdir)).sort();
  assert.deepEqual(serFiles, [
    '03.【怪谈档案】第三回! (上) & 彩蛋.BV1Q5dZBWEeD.30002002.mp4',
    '03.【怪谈档案】第三回! (上) & 彩蛋.BV1Q5dZBWEeD.30002002.xml',
  ]);

  // 校验集中元数据索引完整保留三路字段
  const indexFiles = fs.readdirSync(path.join(dataDir, 'indexes'));
  const allIndexed = indexFiles.map((f) => JSON.parse(fs.readFileSync(path.join(dataDir, 'indexes', f), 'utf8')));
  const seriesEntry = allIndexed.flatMap((idx) => Object.values(idx.items || {})).find((it) => it.bvid === 'BV1Q5dZBWEeD');
  assert.equal(seriesEntry.triageRoute, 'series_upgrade');
  assert.equal(seriesEntry.seasonId, '987654');
  assert.equal(seriesEntry.seasonTitle, '【系列】怪谈档案');
  assert.equal(seriesEntry.ownerMid, '654321');
  assert.equal(seriesEntry.pulseMessageId, 'pls-msg-series-01');

  assertRealRuntimeUntouched(realBefore);
});

test('v0.3.0-5: 合集历史全集回补派单安全转为 awaiting_approval 结构化待办，放行后防误喂 BBDown 并按存量去重安全拆单', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const base = makeTempDir('agy-porter-v030-backfill-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const writeRoot = path.join(base, 'library');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(writeRoot, { recursive: true });

  ensureStore(dataDir);
  saveConfig({ writeRoot, minFreeSpaceGb: 50, bilibili: { rateLimitMs: 0 } }, dataDir);
  // 预置 1 条已认领老集，验证放行展开时自动防重下跳过
  saveAdopted(
    {
      'bilibili:video:BV184DQBWEFh': {
        dedupeKey: 'bilibili:video:BV184DQBWEFh',
        platform: 'bilibili',
        bvid: 'BV184DQBWEFh',
        titleHint: '第1集（已归档）',
      },
    },
    dataDir
  );

  // 模拟 agy-pulse v0.5.0 dispatchSeriesBackfillToPorter 投递的完整合集历史全集回补载荷
  const backfillPayload = {
    input: 'https://space.bilibili.com/778899/lists/445566?type=season',
    adapter: 'bilibili',
    kind: 'season',
    seasonId: '445566',
    ownerMid: '778899',
    dedupeKey: 'bilibili:season:778899:445566',
    targetSubdir: 'B站 - up主合集/示例合集UP/高能连载剧场',
    series: '高能连载剧场',
    creator: '示例合集UP',
    title: '高能连载剧场',
    backfillHistory: true,
    autoApprove: true,
    origin: 'agy-pulse:series-upgrade',
    pulseMessageId: 'pls-msg-upgrade-01',
    sourceUrl: 'https://space.bilibili.com/778899/lists/445566?type=season',
  };
  const firstRequest = dropInboxRequest(backfillPayload, { porterDataDir: dataDir });
  // 故意再投递一份重复回补单，验证去重不建双单
  const repeatRequest = dropInboxRequest(backfillPayload, { porterDataDir: dataDir });
  assert.equal(drainInboxRequests({ dataDir }).length, 2);
  assert.ok(fs.existsSync(firstRequest.path) && fs.existsSync(repeatRequest.path));

  // 阶段 A：consumeInbox 不发任何网络请求、不丢弃、不报错、不失控进入 pending，而是转为 awaiting_approval 结构化合集待办
  let fetchCalledInConsume = 0;
  const inboxRes = await consumeInbox({
    dataDir,
    pulseDataDir: pulseDir,
    fetchImpl: async () => {
      fetchCalledInConsume++;
      throw new Error('consumeInbox 不应对合集回补单直接发起失控网络展开');
    },
  });
  assert.equal(fetchCalledInConsume, 0);
  assert.equal(inboxRes.processedRequests, 2);
  assert.equal(inboxRes.ingested, 1);
  assert.equal(inboxRes.backfillQueued, 1);
  assert.equal(inboxRes.skipped, 1);
  assert.equal(inboxRes.errors.length, 0);
  assert.equal(fs.existsSync(firstRequest.path), false);
  assert.equal(fs.existsSync(repeatRequest.path), false);

  const jobsAfterConsume = readJobs(dataDir).items;
  assert.equal(jobsAfterConsume.length, 1);
  const seasonJob = jobsAfterConsume[0];
  assert.equal(seasonJob.status, 'awaiting_approval', '合集历史回补单必须先停在 awaiting_approval 等待人工放行');
  assert.equal(seasonJob.kind, 'season');
  assert.equal(seasonJob.mediaType, 'collection');
  assert.equal(seasonJob.backfillHistory, true);
  assert.equal(seasonJob.seasonId, '445566');
  assert.equal(seasonJob.ownerMid, '778899');
  assert.equal(seasonJob.origin, 'agy-pulse:series-upgrade');
  assert.equal(seasonJob.pulseMessageId, 'pls-msg-upgrade-01');
  assert.equal(seasonJob.targetSubdir, path.join('B站 - up主合集', '示例合集UP', '高能连载剧场'));

  // 未放行时跑 runQueueBatch：0 下载、绝不误喂 BBDown
  let bbdownCalls = 0;
  const idleBatch = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    getFreeSpaceBytes: () => 500 * GB_BYTES,
    execToolImpl: async () => {
      bbdownCalls++;
      return { code: 0, stdout: '', stderr: '' };
    },
    toolsOverride: makeMockTools(),
  });
  assert.equal(bbdownCalls, 0);
  assert.equal(idleBatch.awaitingApproval, 1);

  // 隔离信箱收到合集历史回补待放行提醒
  const approvalMsgs = readPulseMessages(pulseDir);
  assert.equal(approvalMsgs.length, 1);
  assert.match(approvalMsgs[0].title, /合集历史回补待办/);

  // 阶段 B：人工放行后，processNextJob 绝不把合集 URL 喂给 BBDown，而是安全展开缺集并跳过存量老集
  await approveJobs({ jobIds: [seasonJob.id], dataDir, pulseDataDir: pulseDir });
  const mockSeasonFetch = async (url) => {
    assert.ok(url.includes('seasons_archives_list'), `应调用官方合集列表接口而非误按单视频拉取：${url}`);
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          code: 0,
          data: {
            meta: { name: '高能连载剧场' },
            page: { total: 2 },
            archives: [
              { bvid: 'BV184DQBWEFh', title: '第1集（已归档）', pubdate: 1735000000 },
              { bvid: 'BV1Q5dZBWEeD', title: '第2集（缺集待补）', pubdate: 1735100000 },
            ],
          },
        });
      },
    };
  };

  const step = await processNextJob({
    dataDir,
    pulseDataDir: pulseDir,
    getFreeSpaceBytes: () => 500 * GB_BYTES,
    fetchImpl: mockSeasonFetch,
    execToolImpl: async () => {
      bbdownCalls++;
      throw new Error('严禁将合集 URL 直接喂给 BBDown');
    },
    toolsOverride: makeMockTools(),
  });
  assert.equal(bbdownCalls, 0, '合集回补待办展开阶段严禁调用 BBDown');
  assert.equal(step.status, 'expanded');
  assert.equal(step.kind, 'season');
  assert.equal(step.expanded.skippedAdopted, 1);
  assert.equal(step.expanded.queued, 1);

  const finalJobs = readJobs(dataDir).items;
  assert.equal(finalJobs.length, 2);
  const doneParent = finalJobs.find((j) => j.id === seasonJob.id);
  assert.equal(doneParent.status, 'done');
  assert.equal(doneParent.expandedSummary.queued, 1);
  assert.equal(doneParent.expandedSummary.skippedAdopted, 1);

  const childEp = finalJobs.find((j) => j.bvid === 'BV1Q5dZBWEeD');
  assert.equal(childEp.status, 'pending');
  assert.equal(childEp.mediaType, 'video');
  assert.equal(childEp.parentPulseMessageId, seasonJob.pulseMessageId);
  assert.ok(!childEp.pulseMessageId && !childEp.pulseDedupeKey);
  assert.equal(childEp.dedupeKey, 'bilibili:video:BV1Q5dZBWEeD');
  assert.equal(childEp.seasonId, '445566');
  assert.equal(childEp.ownerMid, '778899');
  assert.equal(childEp.targetSubdir, path.join('B站 - up主合集', '示例合集UP', '高能连载剧场'));

  assertRealRuntimeUntouched(realBefore);
});

test('v0.3.0-6: 双插件真实契约互操作（agy-pulse dispatchSeriesBackfillToPorter -> agy-porter consumeInbox）', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const pulseTransferPath = path.resolve(REPO_ROOT, '..', 'agy-pulse', 'lib', 'transfer.mjs');
  const pulseStorePath = path.resolve(REPO_ROOT, '..', 'agy-pulse', 'lib', 'store.mjs');
  if (!fs.existsSync(pulseTransferPath) || !fs.existsSync(pulseStorePath)) {
    return;
  }

  const base = makeTempDir('agy-porter-v030-interop-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const porterDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  ensureStore(porterDir);
  const { pathToFileURL } = await import('node:url');
  const pulseStore = await import(pathToFileURL(pulseStorePath).href);
  const pulseTransfer = await import(pathToFileURL(pulseTransferPath).href);

  pulseStore.ensureStore(pulseDir);
  const dispatchRes = pulseTransfer.dispatchSeriesBackfillToPorter(
    pulseDir,
    {
      mid: '223344',
      ownerName: '跨插件测试UP',
      seasonId: '556677',
      seasonTitle: '跨插件联调连载',
      suggestedTargetSubdir: 'B站 - up主合集/跨插件测试UP/跨插件联调连载',
      messageId: 'pls-interop-01',
    },
    { porterDir, autoApprove: true }
  );
  assert.equal(dispatchRes.dispatched, true);

  const consumed = await consumeInbox({ dataDir: porterDir, pulseDataDir: pulseDir });
  assert.equal(consumed.processedRequests, 1);
  assert.equal(consumed.backfillQueued, 1);
  assert.equal(consumed.errors.length, 0);

  const job = readJobs(porterDir).items[0];
  assert.equal(job.status, 'awaiting_approval');
  assert.equal(job.kind, 'season');
  assert.equal(job.backfillHistory, true);
  assert.equal(job.seasonId, '556677');
  assert.equal(job.ownerMid, '223344');
  assert.equal(job.origin, 'agy-pulse:series-upgrade');

  // 同时校验信使端能真实读回搬运工推送的待放行提醒
  const pulseList = pulseStore.listMessages(pulseDir);
  assert.equal(pulseList.messages.length, 1);
  assert.match(pulseList.messages[0].title, /合集历史回补待办/);

  assertRealRuntimeUntouched(realBefore);
});
