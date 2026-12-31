import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { adoptExistingRoots } from '../lib/adopt.mjs';
import {
  GB_BYTES,
  getFreeSpaceBytesNative,
  normalizeFallbackWriteRoots,
  normalizeMinFreeSpaceGb,
  resolveWriteRootWithSpaceCheck,
} from '../lib/disk.mjs';
import { dropInboxRequest } from '../lib/pulse-bridge.mjs';
import { approveJobs, consumeInbox, enqueueInput, processNextJob, runQueueBatch } from '../lib/queue.mjs';
import { ensureStore, readAdopted, readConfig, readJobs, saveConfig, saveJobs } from '../lib/store.mjs';
import { buildWorkerSummaryPayload } from '../scripts/worker.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'worker.mjs');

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

function makeMockTools() {
  return {
    bbdown: { available: true, path: 'mock-bbdown' },
    ytdlp: { available: false, path: '' },
    ffmpeg: { available: true, path: 'mock-ffmpeg' },
    ffprobe: { available: true, path: 'mock-ffprobe' },
  };
}

function makeMockExec(videoSizeBytes = 8192) {
  const calls = [];
  const fn = async (_bin, args, opts) => {
    calls.push({ args, cwd: opts.cwd });
    const bvidMatch = /BV1[0-9A-Za-z]{9}/.exec(args[0]);
    const bvid = bvidMatch ? bvidMatch[0] : 'BV184DQBWEFh';
    fs.writeFileSync(path.join(opts.cwd, `测试素材.${bvid}.111222333.mp4`), Buffer.alloc(videoSizeBytes, 5));
    fs.writeFileSync(path.join(opts.cwd, `测试素材.${bvid}.111222333.xml`), '<i><d>ok</d></i>', 'utf8');
    return { code: 0, stdout: 'ok', stderr: '' };
  };
  return { calls, fn };
}

function makeMockProbe() {
  return async () => ({
    width: 3840,
    height: 2160,
    resolution: '3840x2160',
    fps: 60,
    videoCodec: 'hevc',
    audioCodec: 'aac',
    hdr: false,
    durationSec: 600,
  });
}

function seedPendingJobs(dataDir, entries) {
  const jobs = entries.map((e, idx) => ({
    id: e.id || `job-test-${idx + 1}`,
    adapter: 'bilibili',
    mediaType: 'video',
    dedupeKey: `bilibili:video:${e.bvid}`,
    bvid: e.bvid,
    cid: e.cid || '111222333',
    title: e.title || `测试视频_${idx + 1}`,
    creator: '示例UP主',
    series: '示例合集',
    sourceUrl: `https://www.bilibili.com/video/${e.bvid}`,
    publishedAt: '2026-12-20T00:00:00.000Z',
    targetSubdir: e.targetSubdir || 'B站 - up主合集/示例UP主/示例合集',
    status: e.status || 'pending',
    origin: 'manual',
    retries: 0,
    errorCode: '',
    lastError: '',
    stagingDir: '',
    resolvedWriteRoot: '',
    usedFallbackRoot: false,
    fallbackReason: '',
    archivedFiles: [],
    quality: null,
  }));
  saveJobs(jobs, dataDir);
}

test('配置规范化：minFreeSpaceGb 默认/0关闭/非法兜底 与 fallbackWriteRoots 去重去等价主根', async (t) => {
  const base = makeTempDir('agy-porter-cfg-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'home');
  const primary = path.join(base, 'primary');
  const fb1 = path.join(base, 'fallback-1');
  const fb2 = path.join(base, 'fallback-2');
  ensureStore(dataDir);

  // 默认配置
  const def = readConfig(dataDir);
  assert.equal(def.minFreeSpaceGb, 50);
  assert.deepEqual(def.fallbackWriteRoots, []);

  // 数值兜底
  assert.equal(normalizeMinFreeSpaceGb(undefined), 50);
  assert.equal(normalizeMinFreeSpaceGb(null), 50);
  assert.equal(normalizeMinFreeSpaceGb(''), 50);
  assert.equal(normalizeMinFreeSpaceGb(-25), 50);
  assert.equal(normalizeMinFreeSpaceGb('not-a-number'), 50);
  assert.equal(normalizeMinFreeSpaceGb(Number.POSITIVE_INFINITY), 50);
  assert.equal(normalizeMinFreeSpaceGb(0), 0);
  assert.equal(normalizeMinFreeSpaceGb('0'), 0);
  assert.equal(normalizeMinFreeSpaceGb(200), 200);

  // fallbackWriteRoots trim / 去空 / 去重 / 跳过与主 writeRoot 等价项
  const normFb = normalizeFallbackWriteRoots(
    ['  ', primary, `${primary}${path.sep}`, `  ${fb1}  `, fb1.toUpperCase(), fb2],
    primary,
    { strict: true }
  );
  if (process.platform === 'win32') {
    assert.deepEqual(normFb, [path.resolve(fb1), path.resolve(fb2)]);
  } else {
    assert.ok(normFb.includes(path.resolve(fb1)));
    assert.ok(normFb.includes(path.resolve(fb2)));
    assert.ok(!normFb.includes(path.resolve(primary)));
  }

  // saveConfig 端到端校验（含 0 关闭阈值与非法负数安全兜底）
  const savedZero = saveConfig(
    {
      writeRoot: primary,
      minFreeSpaceGb: 0,
      fallbackWriteRoots: ['', primary, ` ${fb1} `, fb2, fb1],
    },
    dataDir
  );
  assert.equal(savedZero.minFreeSpaceGb, 0);
  assert.deepEqual(savedZero.fallbackWriteRoots, [path.resolve(fb1), path.resolve(fb2)]);

  const savedNeg = saveConfig({ minFreeSpaceGb: -100 }, dataDir);
  assert.equal(savedNeg.minFreeSpaceGb, 50);

  // 原生 statfs 对尚不存在的嵌套子目录能向上回溯到最近已存在祖先目录读取可用字节数
  const nestedNonExist = path.join(base, 'not-yet-created', 'sub', 'leaf');
  const nativeBytes = await getFreeSpaceBytesNative(nestedNonExist);
  assert.ok(Number.isFinite(nativeBytes) && nativeBytes > 0);

  // minFreeSpaceGb=0 关闭检查时，即使模拟主盘仅剩 100B 仍直接选中主 writeRoot 不溢流
  const resDisabled = await resolveWriteRootWithSpaceCheck(
    { writeRoot: primary, minFreeSpaceGb: 0, fallbackWriteRoots: [fb1] },
    { requiredBytes: 1024, getFreeSpaceBytes: () => 100 }
  );
  assert.equal(resDisabled.ok, true);
  assert.equal(resDisabled.usedFallbackRoot, false);
  assert.equal(resDisabled.resolvedWriteRoot, path.resolve(primary));
});

test('pulseDataDir 全链路隔离：enqueueInput / consumeInbox / approveJobs / runQueueBatch 零污染真实信箱', async (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-iso-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const primaryRoot = path.join(base, 'primary');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(primaryRoot, { recursive: true });

  ensureStore(dataDir);
  saveConfig({ writeRoot: primaryRoot, minFreeSpaceGb: 50 }, dataDir);

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        code: 0,
        data: {
          bvid: 'BV184DQBWEFh',
          cid: 111222333,
          title: '隔离测试视频',
          owner: { name: '示例UP主' },
          pubdate: 1700000000,
        },
      });
    },
  });

  // 1. enqueueInput 待人工放行通知写入隔离 pulseDir
  const enq = await enqueueInput({
    input: 'https://www.bilibili.com/video/BV184DQBWEFh',
    autoApprove: false,
    dataDir,
    pulseDataDir: pulseDir,
    fetchImpl: mockFetch,
  });
  assert.equal(enq.queued, 1);
  assert.equal(enq.status, 'awaiting_approval');

  // 2. inbox 投递 + consumeInbox 透传 pulseDataDir
  dropInboxRequest(
    { input: 'https://www.bilibili.com/video/BV1Q5dZBWEeD', autoApprove: false },
    { porterDataDir: dataDir }
  );
  const mockFetch2 = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        code: 0,
        data: {
          bvid: 'BV1Q5dZBWEeD',
          cid: 222333444,
          title: '信箱隔离测试视频',
          owner: { name: '示例UP主' },
          pubdate: 1700000100,
        },
      });
    },
  });
  const inboxRes = await consumeInbox({ dataDir, pulseDataDir: pulseDir, fetchImpl: mockFetch2 });
  assert.equal(inboxRes.ingested, 1);

  // 3. approveJobs + runQueueBatch 落盘主目录
  await approveJobs({ all: true, dataDir, pulseDataDir: pulseDir });
  const mockExec = makeMockExec(4096);
  const batch = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    getFreeSpaceBytes: () => 300 * GB_BYTES,
    execToolImpl: mockExec.fn,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(batch.succeeded, 2);
  assert.equal(batch.usedFallbackCount, 0);

  const isoFile = path.join(pulseDir, 'messages.jsonl');
  assert.ok(fs.existsSync(isoFile), '隔离 pulseDataDir 应成功落盘 messages.jsonl');
  const lines = fs
    .readFileSync(isoFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.ok(lines.length >= 3, '隔离信箱应收到 2 条待放行通知与 1 条入库回执');
  assert.ok(lines.some((m) => m.title.includes('等待人工放行')));
  assert.ok(lines.some((m) => m.title.includes('本批入库 2 项')));

  // 核心铁证：真实 ~/.agy-pulse/messages.jsonl 字节数与 mtime 100% 未变
  assertRealPulseUntouched(realBefore);
});

test('主盘余量充足落盘主目录；主盘不足（含加产物超阈值）自动溢流至首个充足备用目录并推送明确溢流回执', async (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-fb1-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const primaryRoot = path.join(base, 'primary-root');
  const fallback1 = path.join(base, 'fallback-root-1');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(primaryRoot, { recursive: true });
  fs.mkdirSync(fallback1, { recursive: true });

  ensureStore(dataDir);
  saveConfig(
    {
      writeRoot: primaryRoot,
      minFreeSpaceGb: 200,
      fallbackWriteRoots: [fallback1],
    },
    dataDir
  );

  // 场景 A：主盘余量充足（250 GB >= 200 GB + artifact）→ 落盘主目录
  seedPendingJobs(dataDir, [{ id: 'job-primary', bvid: 'BV184DQBWEFh', title: '主盘落盘视频' }]);
  const mockExecA = makeMockExec(4096);
  const resPrimary = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    getFreeSpaceBytes: (root) => (root === primaryRoot ? 250 * GB_BYTES : 900 * GB_BYTES),
    execToolImpl: mockExecA.fn,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(resPrimary.succeeded, 1);
  assert.equal(resPrimary.usedFallbackCount, 0);
  assert.equal(resPrimary.results[0].usedFallbackRoot, false);
  assert.equal(resPrimary.results[0].resolvedWriteRoot, primaryRoot);
  assert.ok(resPrimary.archivedPaths[0].startsWith(primaryRoot));
  assert.ok(fs.existsSync(resPrimary.archivedPaths[0]));

  // 场景 B：主盘 200 GB 刚好擦线（下载前预检通过，但加上本次 64KB 产物后 < 200GB + 64KB）→ 入库复检自动溢流至 fallback1
  seedPendingJobs(dataDir, [
    {
      id: 'job-overflow',
      bvid: 'BV1Q5dZBWEeD',
      title: '边界溢流视频',
      targetSubdir: 'B站 - up主合集/示例UP主/溢流测试',
    },
  ]);
  const mockExecB = makeMockExec(64 * 1024);
  const resFallback = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    getFreeSpaceBytes: (root) => (root === primaryRoot ? 200 * GB_BYTES : 900 * GB_BYTES),
    execToolImpl: mockExecB.fn,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(resFallback.succeeded, 1);
  assert.equal(resFallback.archivedCount, 1);
  assert.equal(resFallback.usedFallbackCount, 1);
  assert.equal(resFallback.results[0].usedFallbackRoot, true);
  assert.equal(resFallback.results[0].resolvedWriteRoot, fallback1);
  assert.match(resFallback.results[0].fallbackReason, /余量不足|溢流/);

  // 校验在备用目录镜像建立了完全一致的子目录结构，且主目录无该新文件
  const expectedSubdir = path.join(fallback1, 'B站 - up主合集', '示例UP主', '溢流测试');
  assert.ok(fs.existsSync(expectedSubdir));
  const fbFiles = fs.readdirSync(expectedSubdir);
  assert.ok(fbFiles.some((f) => f.includes('BV1Q5dZBWEeD') && f.endsWith('.mp4')));
  assert.ok(fbFiles.some((f) => f.includes('BV1Q5dZBWEeD') && f.endsWith('.xml')));
  assert.equal(fs.existsSync(path.join(primaryRoot, 'B站 - up主合集', '示例UP主', '溢流测试')), false);

  // 校验 jobs.json 落盘记录与隔离信使回执都明确提示备用盘溢流
  const jobRec = readJobs(dataDir).items.find((j) => j.id === 'job-overflow');
  assert.equal(jobRec.usedFallbackRoot, true);
  assert.equal(jobRec.resolvedWriteRoot, fallback1);
  assert.match(jobRec.fallbackReason, /主落盘目录余量不足/);

  const pulseMsgs = fs
    .readFileSync(path.join(pulseDir, 'messages.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  const latest = pulseMsgs[pulseMsgs.length - 1];
  assert.match(latest.title, /备用盘溢流/);
  assert.match(latest.meta.brief, /主盘余量不足.*溢流/);
  assert.ok(latest.body.includes(fallback1));

  assertRealPulseUntouched(realBefore);
});

test('主盘与首个备用盘均不足时自动顺延至第二个备用盘', async (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-fb2-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const primaryRoot = path.join(base, 'primary-root');
  const fallback1 = path.join(base, 'fallback-root-1');
  const fallback2 = path.join(base, 'fallback-root-2');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(primaryRoot, { recursive: true });
  fs.mkdirSync(fallback1, { recursive: true });
  fs.mkdirSync(fallback2, { recursive: true });

  ensureStore(dataDir);
  saveConfig(
    {
      writeRoot: primaryRoot,
      minFreeSpaceGb: 200,
      fallbackWriteRoots: [fallback1, fallback2],
    },
    dataDir
  );
  seedPendingJobs(dataDir, [{ id: 'job-fb2', bvid: 'BV1M9ZFB8ESA', title: '顺延二号备用盘视频' }]);

  const mockExec = makeMockExec(4096);
  const res = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    getFreeSpaceBytes: (root) => {
      if (root === primaryRoot) return 150 * GB_BYTES;
      if (root === fallback1) return 180 * GB_BYTES;
      if (root === fallback2) return 800 * GB_BYTES;
      return 0;
    },
    execToolImpl: mockExec.fn,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });

  assert.equal(res.succeeded, 1);
  assert.equal(res.usedFallbackCount, 1);
  assert.equal(res.results[0].resolvedWriteRoot, fallback2);
  assert.equal(res.results[0].usedFallbackRoot, true);
  assert.ok(res.archivedPaths[0].startsWith(fallback2));
  assert.ok(fs.existsSync(res.archivedPaths[0]));
  assertRealPulseUntouched(realBefore);
});

test('两道安全门禁全盘不足：预检不白下流量安全暂停不标 failed + 入库前复检保留 staging 产物且不标 failed 并推节流空间告警', async (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-full-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const primaryRoot = path.join(base, 'primary-root');
  const fallback1 = path.join(base, 'fallback-root-1');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(primaryRoot, { recursive: true });
  fs.mkdirSync(fallback1, { recursive: true });

  ensureStore(dataDir);
  saveConfig(
    {
      writeRoot: primaryRoot,
      minFreeSpaceGb: 200,
      fallbackWriteRoots: [fallback1],
    },
    dataDir
  );

  // 门禁 1：下载前预检发现主盘与全部备用盘均不足，立即安全暂停且不调用下载工具，所有排队任务保持 pending 绝不标 failed
  seedPendingJobs(dataDir, [
    { id: 'job-gate1-a', bvid: 'BV184DQBWEFh', title: '预检拦截任务A' },
    { id: 'job-gate1-b', bvid: 'BV1Q5dZBWEeD', title: '后续排队任务B' },
  ]);
  const mockExecGate1 = makeMockExec(4096);
  const batchGate1 = await runQueueBatch({
    dataDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    getFreeSpaceBytes: () => 100 * GB_BYTES,
    execToolImpl: mockExecGate1.fn,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(mockExecGate1.calls.length, 0, '门禁 1 拦截后严禁启动下载浪费流量');
  assert.equal(batchGate1.paused, true);
  assert.equal(batchGate1.pausedReason, 'all_disks_low');
  assert.equal(batchGate1.allDisksLow, true);
  assert.equal(batchGate1.halted, true);
  assert.equal(batchGate1.processed, 0);
  assert.equal(batchGate1.failed, 0, '全盘不足暂停绝不可把排队任务标为永久 failed');
  assert.equal(batchGate1.pendingRemaining, 2, '全部排队任务应完好保留在 pending 待恢复');
  const gate1Job = readJobs(dataDir).items.find((j) => j.id === 'job-gate1-a');
  assert.equal(gate1Job.status, 'pending');

  // 门禁 2：下载前刚好满足阈值（200 GB），下载完成后计算产物字节数（64 KB）导致全部盘不足 → 保留 staging 产物且还原 pending！
  seedPendingJobs(dataDir, [{ id: 'job-gate2', bvid: 'BV1M9ZFB8ESA', title: '复检保留暂存任务' }]);
  const mockExecGate2 = makeMockExec(64 * 1024);
  const stepGate2 = await processNextJob({
    dataDir,
    pulseDataDir: pulseDir,
    alertCooldownMs: 0,
    getFreeSpaceBytes: () => 200 * GB_BYTES,
    execToolImpl: mockExecGate2.fn,
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(mockExecGate2.calls.length, 1);
  assert.equal(stepGate2.paused, true);
  assert.equal(stepGate2.pausedReason, 'all_disks_low');
  assert.equal(stepGate2.status, 'paused');
  assert.equal(stepGate2.errorCode, 'INSUFFICIENT_DISK_SPACE');
  assert.equal(stepGate2.haltBatch, true);
  assert.equal(stepGate2.stagingPreserved, true);
  assert.ok(stepGate2.stagingDir && fs.existsSync(stepGate2.stagingDir), '门禁 2 停机必须保留 staging 目录');
  const stagedFiles = fs.readdirSync(stepGate2.stagingDir);
  assert.ok(stagedFiles.some((f) => f.includes('BV1M9ZFB8ESA') && f.endsWith('.mp4')), 'staging 视频产物必须完好无损');
  assert.ok(stagedFiles.some((f) => f.includes('BV1M9ZFB8ESA') && f.endsWith('.xml')), 'staging 弹幕产物必须完好无损');
  assert.equal(fs.readdirSync(primaryRoot).length, 0);
  assert.equal(fs.readdirSync(fallback1).length, 0);
  const gate2Job = readJobs(dataDir).items.find((j) => j.id === 'job-gate2');
  assert.equal(gate2Job.status, 'pending', '门禁 2 暂停后任务应安全还原回 pending 待恢复');
  assert.equal(gate2Job.stagingDir, stepGate2.stagingDir);

  // 校验隔离信箱收到 2 条空间不足告警（门禁 1 + 门禁 2；门禁 2 显式 alertCooldownMs=0）
  const alerts = fs
    .readFileSync(path.join(pulseDir, 'messages.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(alerts.length, 2);
  assert.match(alerts[0].title, /全盘存储余量告急/);
  assert.equal(alerts[0].meta.severity, 'error');
  assert.match(alerts[0].body, /ALL_DISKS_LOW/);
  assert.match(alerts[1].body, /暂存保护/);
  assert.ok(alerts[1].body.includes(stepGate2.stagingDir));

  // 再次预检不通过仍保留暂存位置。随后逐轮复验，连 XML 的实际占用也不能漏算。
  let verified = 0;
  const resume = (bytes) => processNextJob({
    dataDir, pulseDataDir: pulseDir, getFreeSpaceBytes: () => bytes,
    execToolImpl: mockExecGate2.fn, toolsOverride: makeMockTools(),
    probeImpl: async () => { verified++; return makeMockProbe()(); },
  });
  const blocked = await resume(100 * GB_BYTES);
  assert.equal(blocked.stagingPreserved, true);
  assert.equal(readJobs(dataDir).items[0].stagingDir, stepGate2.stagingDir);
  assert.equal(verified, 0);
  const short = await resume(200 * GB_BYTES + 64 * 1024);
  assert.equal(short.paused, true);
  assert.equal(short.stagingDir, stepGate2.stagingDir);
  assert.equal(verified, 1);
  assert.deepEqual(fs.readdirSync(short.stagingDir), stagedFiles);
  const enough = await resume(201 * GB_BYTES);
  assert.equal(enough.status, 'done');
  assert.equal(enough.archivedFiles.length, 2);
  assert.equal(verified, 2);
  assert.equal(mockExecGate2.calls.length, 1);
  assert.equal(readJobs(dataDir).items[0].stagingDir, '');
  assert.equal(fs.existsSync(stepGate2.stagingDir), false);

  assertRealPulseUntouched(realBefore);
});

test('溢流盘已有视频防重下认领：adopt 默认自动合并扫描 scanRoots + writeRoot + fallbackWriteRoots', async (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-adopt-fb-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const scanOld = path.join(base, 'old-library');
  const primaryRoot = path.join(base, 'primary-root');
  const fallbackRoot = path.join(base, 'overflow-root');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(scanOld, { recursive: true });
  fs.mkdirSync(primaryRoot, { recursive: true });

  // 在溢流盘放置一个已归档视频，且故意不把 fallbackRoot 写进 scanRoots
  const fbSeries = path.join(fallbackRoot, 'B站 - up主合集', '示例UP主', '示例合集');
  fs.mkdirSync(fbSeries, { recursive: true });
  fs.writeFileSync(path.join(fbSeries, '溢流盘旧视频.BV1Q5dZBWEeD.555666777.mp4'), Buffer.alloc(4096, 3));
  fs.writeFileSync(path.join(fbSeries, '溢流盘旧视频.BV1Q5dZBWEeD.555666777.xml'), '<i/>', 'utf8');

  ensureStore(dataDir);
  saveConfig(
    {
      scanRoots: [scanOld],
      writeRoot: primaryRoot,
      fallbackWriteRoots: [fallbackRoot],
    },
    dataDir
  );

  const adoptRes = await adoptExistingRoots({ dataDir });
  assert.equal(adoptRes.uniqueVideos, 1);
  assert.equal(adoptRes.danmakuMatched, 1);
  assert.ok(adoptRes.scannedRoots.includes(fallbackRoot));
  assert.ok(readAdopted(dataDir).entries['bilibili:video:BV1Q5dZBWEeD']);

  // 再入队同 BVID 时自动跳过，绝不重复下载
  const enq = await enqueueInput({
    input: 'https://www.bilibili.com/video/BV1Q5dZBWEeD',
    dataDir,
    pulseDataDir: pulseDir,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          code: 0,
          data: {
            bvid: 'BV1Q5dZBWEeD',
            cid: 555666777,
            title: '溢流盘旧视频',
            owner: { name: '示例UP主' },
            pubdate: 1700000000,
          },
        });
      },
    }),
  });
  assert.equal(enq.skippedAdopted, 1);
  assert.equal(enq.queued, 0);
  assertRealPulseUntouched(realBefore);
});

test('scripts/worker.mjs --once 与 --once --json 输出稳定结构化摘要且严格隔离真实信箱', (t) => {
  const realBefore = readRealPulseSnapshot();
  const base = makeTempDir('agy-porter-worker-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const dataDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const primaryRoot = path.join(base, 'primary');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(primaryRoot, { recursive: true });

  ensureStore(dataDir);
  saveConfig({ writeRoot: primaryRoot, minFreeSpaceGb: 50 }, dataDir);
  // 放 1 条待人工放行任务（不会触发下载，验证 awaitingApproval 字段统计准确）
  seedPendingJobs(dataDir, [{ id: 'job-wait', bvid: 'BV184DQBWEFh', title: '待放行样本', status: 'awaiting_approval' }]);

  // 1. 纯 JSON 模式（--once --json）
  const resJson = spawnSync(
    process.execPath,
    [WORKER_SCRIPT, '--once', '--json', '--data-dir', dataDir, '--pulse-dir', pulseDir],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(resJson.status, 0, resJson.stderr);
  const parsed = JSON.parse(resJson.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.mode, 'once');
  assert.equal(parsed.processed, 0);
  assert.equal(parsed.succeeded, 0);
  assert.equal(parsed.failed, 0);
  assert.equal(parsed.awaitingApproval, 1);
  assert.equal(parsed.archivedCount, 0);
  assert.equal(parsed.usedFallbackCount, 0);
  assert.deepEqual(parsed.archivedPaths, []);
  assert.equal(parsed.halted, false);
  assert.equal(parsed.haltReason, '');

  // 2. 默认 --once 模式（stdout 末尾带 PORTER_SUMMARY_JSON= 行）
  const resText = spawnSync(
    process.execPath,
    [WORKER_SCRIPT, '--once', '--data-dir', dataDir, '--pulse-dir', pulseDir],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(resText.status, 0, resText.stderr);
  const summaryLine = resText.stdout
    .split(/\r?\n/)
    .find((line) => line.startsWith('PORTER_SUMMARY_JSON='));
  assert.ok(summaryLine, '默认 --once 输出应包含 PORTER_SUMMARY_JSON= 结构化摘要行');
  const parsed2 = JSON.parse(summaryLine.slice('PORTER_SUMMARY_JSON='.length));
  assert.equal(parsed2.ok, true);
  assert.equal(parsed2.awaitingApproval, 1);
  assert.equal(parsed2.archivedCount, 0);
  assert.deepEqual(parsed2.archivedPaths, []);

  // 3. 验证有新入库且命中溢流时的结构化摘要映射字段完整准确
  const archivedPayload = buildWorkerSummaryPayload(
    dataDir,
    {
      inbox: { processedRequests: 1, ingested: 1, skipped: 0, errors: [] },
      processed: 1,
      done: 1,
      succeeded: 1,
      failed: 0,
      awaitingApproval: 0,
      pendingRemaining: 0,
      archivedCount: 1,
      usedFallbackCount: 1,
      archivedPaths: [path.join(base, 'overflow', 'demo.BV184DQBWEFh.111222333.mp4')],
      halted: false,
      haltReason: '',
    },
    { once: true, ok: true }
  );
  assert.equal(archivedPayload.processed, 1);
  assert.equal(archivedPayload.succeeded, 1);
  assert.equal(archivedPayload.archivedCount, 1);
  assert.equal(archivedPayload.usedFallbackCount, 1);
  assert.equal(archivedPayload.archivedPaths.length, 1);
  assert.equal(archivedPayload.halted, false);

  // 4. 验证异常摘要中的凭据文本强制脱敏，绝不明文透出
  const redactedPayload = buildWorkerSummaryPayload(dataDir, null, {
    once: true,
    ok: false,
    error: '请求失败 Cookie: SESSDATA=secret_worker_cookie_9988; Authorization: Bearer secret_bearer_token_abc',
  });
  assert.equal(redactedPayload.ok, false);
  assert.equal(redactedPayload.error.includes('secret_worker_cookie_9988'), false);
  assert.equal(redactedPayload.error.includes('secret_bearer_token_abc'), false);
  assert.match(redactedPayload.error, /\[REDACTED\]/);

  assertRealPulseUntouched(realBefore);
});
