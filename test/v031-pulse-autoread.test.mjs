import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { GB_BYTES } from '../lib/disk.mjs';
import {
  PORTER_RECEIPT_CONTRACT_VERSION,
  drainInboxRequests,
  dropInboxRequest,
  pushPulseReceipt,
  readPulseAutoReadConfig,
} from '../lib/pulse-bridge.mjs';
import {
  consumeInbox,
  retryFailedJobs,
  runQueueBatch,
} from '../lib/queue.mjs';
import {
  ensureStore,
  readJobs,
  saveConfig,
  saveSecrets,
} from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PULSE_ROOT = path.resolve(REPO_ROOT, '..', 'agy-pulse');

function makeTempDir(t, prefix = 'agy-porter-v031-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readRealRuntimeSnapshot() {
  const files = [
    path.join(os.homedir(), '.agy-pulse', 'messages.jsonl'),
    path.join(os.homedir(), '.agy-pulse', 'unread-summary.json'),
    path.join(os.homedir(), '.agy-porter', 'jobs.json'),
    path.join(os.homedir(), '.agy-porter', 'adopted.json'),
  ];
  return files.map((file) => {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return { file, exists: Boolean(st), size: st ? st.size : 0, mtimeMs: st ? st.mtimeMs : 0 };
  });
}

function assertRealRuntimeUntouched(before) {
  const after = readRealRuntimeSnapshot();
  assert.deepEqual(after, before, '测试严禁触碰或污染真实 ~/.agy-pulse 与 ~/.agy-porter 数据');
}

function assertZeroPulseLockResidue(pulseDir) {
  const lockDir = path.join(pulseDir, '.write-locks');
  if (!fs.existsSync(lockDir)) return;
  const leftover = fs.readdirSync(lockDir);
  assert.deepEqual(leftover, [], `期望 .write-locks 零残留，实际残留：${leftover.join(', ')}`);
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

function writePulseMessages(pulseDir, list) {
  fs.mkdirSync(pulseDir, { recursive: true });
  const body = list.map((m) => JSON.stringify(m)).join('\n');
  fs.writeFileSync(path.join(pulseDir, 'messages.jsonl'), body ? `${body}\n` : '', 'utf8');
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
    durationSec: 360,
  });
}

function makeMockBiliFetch(videoMap) {
  return async (url) => {
    const m = /bvid=(BV1[0-9A-Za-z]{9})/.exec(url);
    const meta = m ? videoMap[m[1]] : null;
    if (!meta) throw new Error(`unexpected mock fetch url: ${url}`);
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ code: 0, data: meta });
      },
    };
  };
}

function makeMockDownloader(videoMap, failBvids = new Set()) {
  return async (_bin, args, opts) => {
    const m = /BV1[0-9A-Za-z]{9}/.exec(args[0] || '');
    const bvid = m ? m[0] : '';
    if (failBvids.has(bvid)) {
      const err = new Error(`模拟下载失败 ${bvid}（Cookie: SESSDATA=secret_v031_leak_guard_999）`);
      err.code = 'DOWNLOAD_FAILED';
      throw err;
    }
    const meta = videoMap[bvid] || { bvid, cid: '100001', title: `样片_${bvid}` };
    fs.writeFileSync(path.join(opts.cwd, `${meta.title}.${meta.bvid}.${meta.cid}.mp4`), Buffer.alloc(4096, 3));
    fs.writeFileSync(path.join(opts.cwd, `${meta.title}.${meta.bvid}.${meta.cid}.xml`), '<i><d>dm</d></i>', 'utf8');
    return { code: 0, stdout: 'ok', stderr: '' };
  };
}

test('v0.3.1-1: 派单关联字段全链路透传（inbox -> jobs -> processNextJob -> runQueueBatch -> retryFailedJobs）与 config 缺省语义', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const base = makeTempDir(t, 'porter-v031-prop-');
  const porterDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const writeRoot = path.join(base, 'library');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(writeRoot, { recursive: true });
  ensureStore(porterDir);
  saveConfig({ writeRoot, minFreeSpaceGb: 50, bilibili: { rateLimitMs: 0 } }, porterDir);

  // 验证 config.json 缺失/无字段/非 false 一律按 true，仅显式 === false 返回 false
  assert.equal(readPulseAutoReadConfig(pulseDir), true);
  fs.writeFileSync(path.join(pulseDir, 'config.json'), JSON.stringify({ collectors: { bilibili: {} } }), 'utf8');
  assert.equal(readPulseAutoReadConfig(pulseDir), true);
  fs.writeFileSync(
    path.join(pulseDir, 'config.json'),
    JSON.stringify({ collectors: { bilibili: { autoReadOnPorterSuccess: 'false' } } }),
    'utf8'
  );
  assert.equal(readPulseAutoReadConfig(pulseDir), true);
  fs.writeFileSync(
    path.join(pulseDir, 'config.json'),
    JSON.stringify({ collectors: { bilibili: { autoReadOnPorterSuccess: false } } }),
    'utf8'
  );
  assert.equal(readPulseAutoReadConfig(pulseDir), false);
  fs.unlinkSync(path.join(pulseDir, 'config.json'));

  const bvid = 'BV1Prop00001';
  const videoMap = {
    [bvid]: {
      bvid,
      cid: '20001001',
      title: '全链路透传校验视频',
      owner: { name: '透传UP' },
      pubdate: 1735600000,
    },
  };

  dropInboxRequest(
    {
      input: `https://www.bilibili.com/video/${bvid}`,
      adapter: 'bilibili',
      bvid,
      dedupeKey: `bilibili:video:${bvid}`,
      sourceUrl: `https://www.bilibili.com/video/${bvid}`,
      targetSubdir: 'B站 - 我的收藏夹',
      title: '全链路透传校验视频',
      creator: '透传UP',
      autoApprove: true,
      origin: 'agy-pulse:auto',
      pulseMessageId: 'pls-prop-msg-1',
      pulseDedupeKey: `bili:src-prop:${bvid}`,
      pulseSourceId: 'src-prop',
      triageRoute: 'single_download',
    },
    { porterDataDir: porterDir }
  );

  // 先验证 drainInboxRequests 保留完整字段
  const peeked = drainInboxRequests({ dataDir: porterDir });
  assert.equal(peeked.length, 1);
  assert.equal(peeked[0].payload.pulseMessageId, 'pls-prop-msg-1');
  assert.equal(peeked[0].payload.pulseDedupeKey, `bili:src-prop:${bvid}`);
  assert.equal(peeked[0].payload.pulseSourceId, 'src-prop');
  assert.equal(peeked[0].payload.bvid, bvid);
  assert.equal(peeked[0].payload.dedupeKey, `bilibili:video:${bvid}`);
  assert.equal(peeked[0].payload.sourceUrl, `https://www.bilibili.com/video/${bvid}`);

  // 查看后原单仍在，consumeInbox 确认任务落盘后才移除，不靠重新投递补单。
  assert.equal(fs.existsSync(peeked[0].filePath), true);
  const cRes = await consumeInbox({
    dataDir: porterDir,
    pulseDataDir: pulseDir,
    fetchImpl: makeMockBiliFetch(videoMap),
  });
  assert.equal(cRes.ingested, 1);
  assert.equal(cRes.processedRequests, 1);
  assert.deepEqual(cRes.errors, []);
  const jobs = readJobs(porterDir).items;
  assert.equal(jobs.length, 1);
  assert.equal(fs.existsSync(peeked[0].filePath), false);
  const job0 = jobs[0];
  assert.equal(job0.pulseMessageId, 'pls-prop-msg-1');
  assert.equal(job0.pulseDedupeKey, `bili:src-prop:${bvid}`);
  assert.equal(job0.pulseSourceId, 'src-prop');
  assert.equal(job0.bvid, bvid);
  assert.equal(job0.dedupeKey, `bilibili:video:${bvid}`);
  assert.equal(job0.sourceUrl, `https://www.bilibili.com/video/${bvid}`);

  // 第 1 次执行失败
  const failBatch = await runQueueBatch({
    dataDir: porterDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    getFreeSpaceBytes: () => 500 * GB_BYTES,
    execToolImpl: makeMockDownloader(videoMap, new Set([bvid])),
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(failBatch.failed, 1);
  assert.equal(failBatch.failedItems[0].jobId, job0.id);
  assert.equal(failBatch.failedItems[0].pulseMessageId, 'pls-prop-msg-1');
  assert.equal(failBatch.failedItems[0].pulseDedupeKey, `bili:src-prop:${bvid}`);
  assert.equal(failBatch.failedItems[0].pulseSourceId, 'src-prop');
  assert.equal(failBatch.failedItems[0].bvid, bvid);
  assert.equal(failBatch.failedItems[0].errorCode, 'DOWNLOAD_FAILED');

  // retryFailedJobs 后字段必须完整保留
  const retried = await retryFailedJobs({ all: true, dataDir: porterDir });
  assert.equal(retried.retried, 1);
  const jobAfterRetry = readJobs(porterDir).items[0];
  assert.equal(jobAfterRetry.status, 'pending');
  assert.equal(jobAfterRetry.pulseMessageId, 'pls-prop-msg-1');
  assert.equal(jobAfterRetry.pulseDedupeKey, `bili:src-prop:${bvid}`);
  assert.equal(jobAfterRetry.pulseSourceId, 'src-prop');

  // 第 2 次重试成功
  const okBatch = await runQueueBatch({
    dataDir: porterDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    getFreeSpaceBytes: () => 500 * GB_BYTES,
    execToolImpl: makeMockDownloader(videoMap),
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(okBatch.succeeded, 1);
  assert.equal(okBatch.succeededItems[0].jobId, job0.id);
  assert.equal(okBatch.succeededItems[0].pulseMessageId, 'pls-prop-msg-1');
  assert.equal(okBatch.succeededItems[0].pulseDedupeKey, `bili:src-prop:${bvid}`);
  assert.equal(okBatch.succeededItems[0].pulseSourceId, 'src-prop');
  assert.equal(okBatch.succeededItems[0].resolvedWriteRoot, writeRoot);
  assert.equal(okBatch.succeededItems[0].usedFallbackRoot, false);
  assert.equal(okBatch.archivedFiles[0].pulseMessageId, 'pls-prop-msg-1');
  assert.equal(okBatch.archivedFiles[0].pulseDedupeKey, `bili:src-prop:${bvid}`);
  assertZeroPulseLockResidue(pulseDir);
  assertRealRuntimeUntouched(realBefore);
});

test('v0.3.1-2: 正常入库三连静默 + 备用盘溢流成功照常静默 + unread-summary.json 同步归零', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const base = makeTempDir(t, 'porter-v031-silent-');
  const porterDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const primaryRoot = path.join(base, 'primary');
  const fallbackRoot = path.join(base, 'fallback');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(primaryRoot, { recursive: true });
  fs.mkdirSync(fallbackRoot, { recursive: true });

  ensureStore(porterDir);
  saveConfig(
    {
      writeRoot: primaryRoot,
      fallbackWriteRoots: [fallbackRoot],
      minFreeSpaceGb: 200,
      bilibili: { rateLimitMs: 0 },
    },
    porterDir
  );

  const bvid1 = 'BV1Norm00001';
  const bvid2 = 'BV1Over00002';
  const videoMap = {
    [bvid1]: { bvid: bvid1, cid: '301', title: '正常主盘入库视频', owner: { name: 'UP1' }, pubdate: 1735600000 },
    [bvid2]: { bvid: bvid2, cid: '302', title: '备用盘溢流入库视频', owner: { name: 'UP2' }, pubdate: 1735600100 },
  };

  writePulseMessages(pulseDir, [
    {
      id: 'pls-src-1',
      ts: '2026-12-31T08:00:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'bilibili',
      dedupeKey: `bili:src-1:${bvid1}`,
      title: '正常主盘入库视频',
      body: bvid1,
      url: `https://www.bilibili.com/video/${bvid1}`,
      meta: { bvid: bvid1, sourceUrl: `https://www.bilibili.com/video/${bvid1}`, autoPorter: true },
      read: false,
      archived: false,
      pinned: false,
    },
    {
      id: 'pls-src-2',
      ts: '2026-12-31T08:01:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'bilibili',
      dedupeKey: `bili:src-2:${bvid2}`,
      title: '备用盘溢流入库视频',
      body: bvid2,
      url: `https://www.bilibili.com/video/${bvid2}`,
      meta: { bvid: bvid2, sourceUrl: `https://www.bilibili.com/video/${bvid2}`, autoPorter: true },
      read: false,
      archived: false,
      pinned: false,
    },
  ]);

  // Batch 1：主盘正常入库
  dropInboxRequest(
    {
      input: `https://www.bilibili.com/video/${bvid1}`,
      bvid: bvid1,
      dedupeKey: `bilibili:video:${bvid1}`,
      pulseMessageId: 'pls-src-1',
      pulseDedupeKey: `bili:src-1:${bvid1}`,
      pulseSourceId: 'src-1',
      autoApprove: true,
    },
    { porterDataDir: porterDir }
  );
  const b1 = await runQueueBatch({
    dataDir: porterDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    fetchImpl: makeMockBiliFetch(videoMap),
    getFreeSpaceBytes: () => 500 * GB_BYTES,
    execToolImpl: makeMockDownloader(videoMap),
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(b1.succeeded, 1);
  assert.equal(b1.pulseReceipt.delivered, true);
  assert.equal(b1.pulseReceipt.read, true);
  assert.deepEqual(b1.pulseReceipt.markedSourceMessageIds, ['pls-src-1']);

  // Batch 2：主盘不足自动溢流至备用盘成功（usedFallbackCount === 1）→ 照常静默 read: true！
  dropInboxRequest(
    {
      input: `https://www.bilibili.com/video/${bvid2}`,
      bvid: bvid2,
      dedupeKey: `bilibili:video:${bvid2}`,
      pulseMessageId: 'pls-src-2',
      pulseDedupeKey: `bili:src-2:${bvid2}`,
      pulseSourceId: 'src-2',
      autoApprove: true,
    },
    { porterDataDir: porterDir }
  );
  const b2 = await runQueueBatch({
    dataDir: porterDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    fetchImpl: makeMockBiliFetch(videoMap),
    getFreeSpaceBytes: (r) => (r === primaryRoot ? 80 * GB_BYTES : 600 * GB_BYTES),
    execToolImpl: makeMockDownloader(videoMap),
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(b2.succeeded, 1);
  assert.equal(b2.usedFallbackCount, 1);
  assert.equal(b2.pulseReceipt.delivered, true);
  assert.equal(b2.pulseReceipt.read, true);
  assert.deepEqual(b2.pulseReceipt.markedSourceMessageIds, ['pls-src-2']);

  const msgs = readPulseMessages(pulseDir);
  assert.equal(msgs.length, 4);
  assert.ok(msgs.every((m) => m.read === true), '2 条源消息与 2 条成功回执应全部静默已读并完整留档');
  const overflowReceipt = msgs[3];
  assert.equal(overflowReceipt.meta.receiptVersion, PORTER_RECEIPT_CONTRACT_VERSION);
  assert.equal(overflowReceipt.meta.batchOutcome, 'success');
  assert.equal(overflowReceipt.meta.usedFallbackCount, 1);
  assert.equal(overflowReceipt.meta.autoReadApplied, true);
  assert.equal(overflowReceipt.meta.succeededItems[0].usedFallbackRoot, true);

  const summary = JSON.parse(fs.readFileSync(path.join(pulseDir, 'unread-summary.json'), 'utf8'));
  assert.equal(summary.unreadCount, 0);
  assert.deepEqual(summary.unreadIds, []);

  assertZeroPulseLockResidue(pulseDir);
  assertRealRuntimeUntouched(realBefore);
});

test('v0.3.1-3: 首试失败 -> 重试成功连带销账 & 多失败回执跨批部分恢复（未全恢复前保未读，全恢复后销账）', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const base = makeTempDir(t, 'porter-v031-retry-');
  const porterDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const writeRoot = path.join(base, 'library');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(writeRoot, { recursive: true });
  ensureStore(porterDir);
  saveConfig({ writeRoot, minFreeSpaceGb: 50, bilibili: { rateLimitMs: 0 } }, porterDir);
  saveSecrets({ bilibiliCookie: 'SESSDATA=secret_v031_leak_guard_999' }, porterDir);

  const bvA = 'BV1FailA0001';
  const bvB = 'BV1FailB0002';
  const videoMap = {
    [bvA]: { bvid: bvA, cid: '401', title: '跨批恢复样片A', owner: { name: 'UP' }, pubdate: 1735600000 },
    [bvB]: { bvid: bvB, cid: '402', title: '跨批恢复样片B', owner: { name: 'UP' }, pubdate: 1735600100 },
  };

  writePulseMessages(pulseDir, [
    {
      id: 'pls-msg-A',
      ts: '2026-12-31T08:00:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'bilibili',
      dedupeKey: `bili:retry:${bvA}`,
      title: '跨批恢复样片A',
      url: `https://www.bilibili.com/video/${bvA}`,
      meta: { bvid: bvA, autoPorter: true },
      read: false,
      archived: false,
    },
    {
      id: 'pls-msg-B',
      ts: '2026-12-31T08:01:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'bilibili',
      dedupeKey: `bili:retry:${bvB}`,
      title: '跨批恢复样片B',
      url: `https://www.bilibili.com/video/${bvB}`,
      meta: { bvid: bvB, autoPorter: true },
      read: false,
      archived: false,
    },
  ]);

  dropInboxRequest(
    {
      input: `https://www.bilibili.com/video/${bvA}`,
      bvid: bvA,
      pulseMessageId: 'pls-msg-A',
      pulseDedupeKey: `bili:retry:${bvA}`,
      autoApprove: true,
    },
    { porterDataDir: porterDir }
  );
  dropInboxRequest(
    {
      input: `https://www.bilibili.com/video/${bvB}`,
      bvid: bvB,
      pulseMessageId: 'pls-msg-B',
      pulseDedupeKey: `bili:retry:${bvB}`,
      autoApprove: true,
    },
    { porterDataDir: porterDir }
  );

  let fakeNow = Date.parse('2026-12-31T08:10:00.000Z');
  // Batch 1：A 与 B 均失败 -> 失败回执 read:false 且无 Cookie 明文泄露
  const b1 = await runQueueBatch({
    dataDir: porterDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    nowFn: () => fakeNow,
    fetchImpl: makeMockBiliFetch(videoMap),
    getFreeSpaceBytes: () => 500 * GB_BYTES,
    execToolImpl: makeMockDownloader(videoMap, new Set([bvA, bvB])),
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(b1.failed, 2);
  assert.equal(b1.pulseReceipt.read, false);
  assert.equal(b1.pulseReceipt.batchOutcome, 'failed');
  const failReceiptId = b1.pulseReceipt.id;

  const rawJsonlAfterFail = fs.readFileSync(path.join(pulseDir, 'messages.jsonl'), 'utf8');
  assert.equal(rawJsonlAfterFail.includes('secret_v031_leak_guard_999'), false, '失败回执严禁泄露 Cookie 凭据');

  // Batch 2：仅重试 A 并成功 -> pls-msg-A 变已读、新成功回执变已读，但旧双失败回执与 pls-msg-B 严格保持 read:false！
  const jobA = readJobs(porterDir).items.find((j) => j.bvid === bvA);
  const jobB = readJobs(porterDir).items.find((j) => j.bvid === bvB);
  await retryFailedJobs({ jobIds: [jobA.id], dataDir: porterDir });
  fakeNow += 60_000;

  const b2 = await runQueueBatch({
    dataDir: porterDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    nowFn: () => fakeNow,
    fetchImpl: makeMockBiliFetch(videoMap),
    getFreeSpaceBytes: () => 500 * GB_BYTES,
    execToolImpl: makeMockDownloader(videoMap),
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(b2.succeeded, 1);
  assert.equal(b2.pulseReceipt.read, true);
  assert.deepEqual(b2.pulseReceipt.markedSourceMessageIds, ['pls-msg-A']);
  assert.deepEqual(b2.pulseReceipt.resolvedFailureReceiptIds, []);
  assert.deepEqual(b2.pulseReceipt.progressedFailureReceiptIds, [failReceiptId]);

  let msgs = readPulseMessages(pulseDir);
  assert.equal(msgs.find((m) => m.id === 'pls-msg-A').read, true);
  assert.equal(msgs.find((m) => m.id === 'pls-msg-B').read, false);
  const failReceiptMid = msgs.find((m) => m.id === failReceiptId);
  assert.equal(failReceiptMid.read, false);
  assert.ok(failReceiptMid.meta.resolvedFailedKeys.includes(`bvid:${bvA}`));
  assert.equal(failReceiptMid.meta.reconciledAt, undefined);

  // Batch 3：再重试 B 并成功 -> 跨批累计恢复完成，pls-msg-B 与旧双失败回执双双标为 read:true 且写 reconciledAt！
  await retryFailedJobs({ jobIds: [jobB.id], dataDir: porterDir });
  fakeNow += 60_000;

  const b3 = await runQueueBatch({
    dataDir: porterDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    nowFn: () => fakeNow,
    fetchImpl: makeMockBiliFetch(videoMap),
    getFreeSpaceBytes: () => 500 * GB_BYTES,
    execToolImpl: makeMockDownloader(videoMap),
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(b3.succeeded, 1);
  assert.equal(b3.pulseReceipt.read, true);
  assert.deepEqual(b3.pulseReceipt.markedSourceMessageIds, ['pls-msg-B']);
  assert.deepEqual(b3.pulseReceipt.resolvedFailureReceiptIds, [failReceiptId]);

  msgs = readPulseMessages(pulseDir);
  assert.ok(msgs.every((m) => m.read === true));
  const failReceiptFinal = msgs.find((m) => m.id === failReceiptId);
  assert.ok(failReceiptFinal.meta.reconciledAt);
  assert.ok(failReceiptFinal.meta.resolvedFailedKeys.includes(`bvid:${bvA}`));
  assert.ok(failReceiptFinal.meta.resolvedFailedKeys.includes(`bvid:${bvB}`));
  assertZeroPulseLockResidue(pulseDir);
  assertRealRuntimeUntouched(realBefore);
});

test('v0.3.1-4: 混合批次（1 成功 + 1 失败 / 1 成功 + 1 待审）→ 成功项源消息已读，失败项与混合回执保未读', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const base = makeTempDir(t, 'porter-v031-mixed-');
  const porterDir = path.join(base, 'porter');
  const pulseDir = path.join(base, 'pulse');
  const writeRoot = path.join(base, 'library');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(writeRoot, { recursive: true });
  ensureStore(porterDir);
  saveConfig({ writeRoot, minFreeSpaceGb: 50, bilibili: { rateLimitMs: 0 } }, porterDir);

  const bvOk = 'BV1MixS00001';
  const bvErr = 'BV1MixF00002';
  const bvOk2 = 'BV1MixS00003';
  const bvAppr = 'BV1MixA00004';
  const videoMap = {
    [bvOk]: { bvid: bvOk, cid: '501', title: '混合成功1', owner: { name: 'UP' }, pubdate: 1735600000 },
    [bvErr]: { bvid: bvErr, cid: '502', title: '混合失败2', owner: { name: 'UP' }, pubdate: 1735600100 },
    [bvOk2]: { bvid: bvOk2, cid: '503', title: '含待审成功3', owner: { name: 'UP' }, pubdate: 1735600200 },
    [bvAppr]: { bvid: bvAppr, cid: '504', title: '待人工放行4', owner: { name: 'UP' }, pubdate: 1735600300 },
  };

  writePulseMessages(pulseDir, [
    { id: 'pls-mix-ok', ts: '2026-12-31T08:00:00.000Z', role: 'pulse', kind: 'signal', source: 'bilibili', dedupeKey: `bili:m:${bvOk}`, title: '混合成功1', url: `https://www.bilibili.com/video/${bvOk}`, meta: { bvid: bvOk, autoPorter: true }, read: false, archived: false },
    { id: 'pls-mix-err', ts: '2026-12-31T08:01:00.000Z', role: 'pulse', kind: 'signal', source: 'bilibili', dedupeKey: `bili:m:${bvErr}`, title: '混合失败2', url: `https://www.bilibili.com/video/${bvErr}`, meta: { bvid: bvErr, autoPorter: true }, read: false, archived: false },
    { id: 'pls-mix-ok2', ts: '2026-12-31T08:02:00.000Z', role: 'pulse', kind: 'signal', source: 'bilibili', dedupeKey: `bili:m:${bvOk2}`, title: '含待审成功3', url: `https://www.bilibili.com/video/${bvOk2}`, meta: { bvid: bvOk2, autoPorter: true }, read: false, archived: false },
  ]);

  // 4A：1 成功 + 1 失败
  dropInboxRequest({ input: `https://www.bilibili.com/video/${bvOk}`, bvid: bvOk, pulseMessageId: 'pls-mix-ok', autoApprove: true }, { porterDataDir: porterDir });
  dropInboxRequest({ input: `https://www.bilibili.com/video/${bvErr}`, bvid: bvErr, pulseMessageId: 'pls-mix-err', autoApprove: true }, { porterDataDir: porterDir });

  const bMix = await runQueueBatch({
    dataDir: porterDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    fetchImpl: makeMockBiliFetch(videoMap),
    getFreeSpaceBytes: () => 500 * GB_BYTES,
    execToolImpl: makeMockDownloader(videoMap, new Set([bvErr])),
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(bMix.succeeded, 1);
  assert.equal(bMix.failed, 1);
  assert.equal(bMix.pulseReceipt.read, false);
  assert.equal(bMix.pulseReceipt.batchOutcome, 'partial_failure');
  assert.deepEqual(bMix.pulseReceipt.markedSourceMessageIds, ['pls-mix-ok']);

  let msgs = readPulseMessages(pulseDir);
  assert.equal(msgs.find((m) => m.id === 'pls-mix-ok').read, true);
  assert.equal(msgs.find((m) => m.id === 'pls-mix-err').read, false);
  assert.equal(msgs.find((m) => m.id === bMix.pulseReceipt.id).read, false);

  // 4B：1 成功 + 1 待人工放行（0 失败，awaitingApprovalCount === 1）→ 成功项源消息变已读，批次新回执保持 read:false 强提醒
  dropInboxRequest({ input: `https://www.bilibili.com/video/${bvOk2}`, bvid: bvOk2, pulseMessageId: 'pls-mix-ok2', autoApprove: true }, { porterDataDir: porterDir });
  dropInboxRequest({ input: `https://www.bilibili.com/video/${bvAppr}`, bvid: bvAppr, autoApprove: false }, { porterDataDir: porterDir });

  const bAppr = await runQueueBatch({
    dataDir: porterDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    fetchImpl: makeMockBiliFetch(videoMap),
    getFreeSpaceBytes: () => 500 * GB_BYTES,
    execToolImpl: makeMockDownloader(videoMap),
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(bAppr.succeeded, 1);
  assert.equal(bAppr.failed, 0);
  assert.equal(bAppr.awaitingApproval, 1);
  assert.equal(bAppr.pulseReceipt.read, false);
  assert.equal(bAppr.pulseReceipt.batchOutcome, 'awaiting_approval');
  assert.deepEqual(bAppr.pulseReceipt.markedSourceMessageIds, ['pls-mix-ok2']);

  msgs = readPulseMessages(pulseDir);
  assert.equal(msgs.find((m) => m.id === 'pls-mix-ok2').read, true);
  assert.equal(msgs.find((m) => m.id === bAppr.pulseReceipt.id).read, false);
  assertZeroPulseLockResidue(pulseDir);
  assertRealRuntimeUntouched(realBefore);
});

test('v0.3.1-5: 首次合集提级卡保护 + 开关关闭回退旧行为 + 非搬运渠道零误伤 + 旧版纯文本单失败兼容边界', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const base = makeTempDir(t, 'porter-v031-protect-');
  const pulseDir = path.join(base, 'pulse');
  fs.mkdirSync(pulseDir, { recursive: true });

  const bvTarget = 'BV1Prot00001';
  const bvUpgrade = 'BV1Upgr00002';

  const initialMessages = [
    // 1. 合法自动搬运源消息（应标为已读）
    {
      id: 'pls-ok-bili',
      ts: '2026-12-31T08:00:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'bilibili',
      dedupeKey: `bili:auto:${bvTarget}`,
      title: '自动搬运测试长标题样本第一期',
      url: `https://www.bilibili.com/video/${bvTarget}`,
      meta: { bvid: bvTarget, autoPorter: true },
      read: false,
      archived: false,
    },
    // 2. 首次合集提级交互卡片（必须保护，严禁静默）
    {
      id: 'pls-upgrade-card',
      ts: '2026-12-31T08:01:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'bilibili',
      dedupeKey: `bili:fav:${bvUpgrade}`,
      title: '发现新连载合集',
      url: `https://www.bilibili.com/video/${bvUpgrade}`,
      meta: { bvid: bvUpgrade, autoPorter: true, triageRoute: 'series_upgrade', upgradePrompted: true },
      read: false,
      archived: false,
    },
    // 3. 仅留索引 note_only / 已追踪跳过 / 纯送学未搬运（严禁误伤）
    {
      id: 'pls-note-only',
      ts: '2026-12-31T08:02:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'bilibili',
      dedupeKey: `bili:note:${bvTarget}`,
      title: '仅留文字索引',
      url: `https://www.bilibili.com/video/${bvTarget}`,
      meta: { bvid: bvTarget, autoPorter: false, triageRoute: 'note_only' },
      read: false,
      archived: false,
    },
    {
      id: 'pls-learn-only',
      ts: '2026-12-31T08:03:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'bilibili',
      dedupeKey: `bili:learn:${bvTarget}`,
      title: '纯送学未搬运',
      url: `https://www.bilibili.com/video/${bvTarget}`,
      meta: { bvid: bvTarget, autoLearn: true, autoPorter: false },
      read: false,
      archived: false,
    },
    // 4. 非搬运频道（GitHub / RSS / 折扣雷达 / 本地仓库 / Gmail）（即使正文带同 BV 号也绝不误伤）
    {
      id: 'pls-github',
      ts: '2026-12-31T08:04:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'github-release',
      title: 'owner/repo v3.0.0',
      body: `参考演示 ${bvTarget}`,
      read: false,
      archived: false,
    },
    {
      id: 'pls-rss',
      ts: '2026-12-31T08:05:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'rss',
      title: 'Gitee RSS 更新',
      body: `https://www.bilibili.com/video/${bvTarget}`,
      read: false,
      archived: false,
    },
    {
      id: 'pls-deal',
      ts: '2026-12-31T08:06:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'xianyu-radar',
      title: '折扣雷达好价提醒',
      body: '低价好物',
      meta: { channel: 'deals', category: 'xianyu-deal' },
      read: false,
      archived: false,
    },
    {
      id: 'pls-local',
      ts: '2026-12-31T08:07:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'local-git',
      title: '本地仓库未推送',
      body: '领先 1 提交',
      read: false,
      archived: false,
    },
    {
      id: 'pls-gmail',
      ts: '2026-12-31T08:08:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'gmail',
      title: '重要邮件',
      body: '账单通知',
      read: false,
      archived: false,
    },
    // 5. 全盘余量告警与待审批通知绝不被误销
    {
      id: 'pls-disk-alert',
      ts: '2026-12-31T08:09:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'porter',
      dedupeKey: 'porter:all-disks-low:1735600000:1',
      title: '⚠️ 全盘存储余量告急',
      body: '请新增硬盘',
      meta: { category: 'porter-receipt', severity: 'error' },
      read: false,
      archived: false,
    },
    // 6. 旧版没有 v2 失败明细，完整同名及近似标题都必须保留未读。
    {
      id: 'pls-legacy-exact',
      ts: '2026-12-31T08:10:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'porter',
      dedupeKey: 'porter:batch:1735590000:0:1:0',
      title: '哈基搬运工本批入库 0 项，失败 1 项',
      body: '- ❌ 自动搬运测试长标题样本第一期：网络超时',
      meta: { category: 'porter-receipt' },
      read: false,
      archived: false,
    },
    {
      id: 'pls-legacy-substr',
      ts: '2026-12-31T08:11:00.000Z',
      role: 'pulse',
      kind: 'signal',
      source: 'porter',
      dedupeKey: 'porter:batch:1735590001:0:1:0',
      title: '哈基搬运工本批入库 0 项，失败 1 项',
      body: '- ❌ 自动搬运测试长标题样本第一期（未剪辑版）：风控',
      meta: { category: 'porter-receipt' },
      read: false,
      archived: false,
    },
  ];

  // 子场景 A：autoReadOnPorterSuccess === false -> 全部回退旧行为
  fs.writeFileSync(
    path.join(pulseDir, 'config.json'),
    JSON.stringify({ collectors: { bilibili: { autoReadOnPorterSuccess: false } } }),
    'utf8'
  );
  writePulseMessages(pulseDir, structuredClone(initialMessages));

  const offRes = pushPulseReceipt(
    {
      title: '哈基搬运工本批入库 2 项',
      summary: '开关关闭测试',
      body: '- ✅ ok',
      dedupeKey: 'porter:batch:off:2:0:0',
      succeededItems: [
        { bvid: bvTarget, title: '自动搬运测试长标题样本第一期' },
        { pulseMessageId: 'pls-upgrade-card', bvid: bvUpgrade },
      ],
      failedItems: [],
      awaitingApprovalCount: 0,
    },
    { pulseDataDir: pulseDir }
  );
  assert.equal(offRes.delivered, true);
  assert.equal(offRes.autoReadEnabled, false);
  assert.equal(offRes.read, false);
  assert.deepEqual(offRes.markedSourceMessageIds, []);
  assert.deepEqual(offRes.resolvedFailureReceiptIds, []);
  assert.ok(readPulseMessages(pulseDir).every((m) => m.read === false), '开关关闭时全部消息与新回执均须保未读');

  // 子场景 B：开启开关（默认 true）-> 精准销账且严格保护非目标消息与合集提级卡
  fs.writeFileSync(
    path.join(pulseDir, 'config.json'),
    JSON.stringify({ collectors: { bilibili: { autoReadOnPorterSuccess: true } } }),
    'utf8'
  );
  writePulseMessages(pulseDir, structuredClone(initialMessages));

  const onRes = pushPulseReceipt(
    {
      title: '哈基搬运工本批入库 2 项',
      summary: '开关开启保护测试',
      body: '- ✅ ok',
      dedupeKey: 'porter:batch:on:2:0:0',
      succeededItems: [
        { bvid: bvTarget, title: '自动搬运测试长标题样本第一期' },
        { pulseMessageId: 'pls-upgrade-card', bvid: bvUpgrade },
      ],
      failedItems: [],
      awaitingApprovalCount: 0,
    },
    { pulseDataDir: pulseDir }
  );
  assert.equal(onRes.delivered, true);
  assert.equal(onRes.autoReadEnabled, true);
  assert.equal(onRes.read, true);
  assert.deepEqual(onRes.markedSourceMessageIds, ['pls-ok-bili']);
  assert.deepEqual(onRes.resolvedFailureReceiptIds, []);
  assert.deepEqual(onRes.skippedUpgradePromptIds, ['pls-upgrade-card']);

  const after = readPulseMessages(pulseDir);
  const byId = (id) => after.find((m) => m.id === id);
  assert.equal(byId('pls-ok-bili').read, true);
  assert.equal(byId('pls-legacy-exact').read, false);
  assert.equal(byId(onRes.id).read, true);

  for (const keepId of [
    'pls-upgrade-card',
    'pls-note-only',
    'pls-learn-only',
    'pls-github',
    'pls-rss',
    'pls-deal',
    'pls-local',
    'pls-gmail',
    'pls-disk-alert',
    'pls-legacy-substr',
  ]) {
    assert.equal(byId(keepId).read, false, `消息 ${keepId} 严禁被误标已读`);
  }

  assertZeroPulseLockResidue(pulseDir);
  assertRealRuntimeUntouched(realBefore);
});

test('v0.3.1-6: 单锁并发写入一致性与零锁残留', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const base = makeTempDir(t, 'porter-v031-lock-');
  const pulseDir = path.join(base, 'pulse');
  fs.mkdirSync(pulseDir, { recursive: true });

  const results = await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      Promise.resolve().then(() =>
        pushPulseReceipt(
          {
            title: `并发回执 ${idx}`,
            summary: `批次 ${idx}`,
            body: `- ✅ 视频 ${idx}`,
            dedupeKey: `porter:batch:conc:${idx}:1:0:0`,
            succeededItems: [{ bvid: `BV1Conc0000${idx}`, title: `并发视频样片编号${idx}` }],
            failedItems: [],
            awaitingApprovalCount: 0,
          },
          { pulseDataDir: pulseDir }
        )
      )
    )
  );

  assert.equal(results.filter((r) => r.delivered).length, 8);
  const msgs = readPulseMessages(pulseDir);
  assert.equal(msgs.length, 8);
  assert.ok(msgs.every((m) => m.read === true));
  assertZeroPulseLockResidue(pulseDir);
  assertRealRuntimeUntouched(realBefore);
});

test('v0.3.1-7: 双插件隔离端到端联调（agy-pulse B站追更 + sendMessageToPorter -> agy-porter 入库成功 -> agy-pulse readUnreadSummary 未读归零且留档完整）', async (t) => {
  const realBefore = readRealRuntimeSnapshot();
  const pulseStorePath = path.join(PULSE_ROOT, 'lib', 'store.mjs');
  const pulseTransferPath = path.join(PULSE_ROOT, 'lib', 'transfer.mjs');
  const pulseNotifierPath = path.join(PULSE_ROOT, 'lib', 'notifier.mjs');
  const pulseHookPath = path.join(PULSE_ROOT, 'scripts', 'hook-session-start.mjs');
  if (!fs.existsSync(pulseStorePath) || !fs.existsSync(pulseTransferPath)) {
    return;
  }

  const pulseStore = await import(pathToFileURL(pulseStorePath).href);
  const pulseTransfer = await import(pathToFileURL(pulseTransferPath).href);
  const pulseNotifier = await import(pathToFileURL(pulseNotifierPath).href);
  const pulseHook = await import(pathToFileURL(pulseHookPath).href);

  const base = makeTempDir(t, 'porter-v031-e2e-');
  const pulseDir = path.join(base, 'pulse-data');
  const porterDir = path.join(base, 'porter-data');
  const writeRoot = path.join(base, 'library');
  fs.mkdirSync(writeRoot, { recursive: true });

  pulseStore.ensureStore(pulseDir);
  ensureStore(porterDir);
  saveConfig({ writeRoot, minFreeSpaceGb: 50, bilibili: { rateLimitMs: 0 } }, porterDir);

  const bvid = 'BV1E2eSync01';
  const videoUrl = `https://www.bilibili.com/video/${bvid}`;

  // 1) agy-pulse 产生一条 B 站追更消息（初始未读数 = 1）
  const appended = pulseStore.appendMessage(pulseDir, {
    source: 'bilibili',
    dedupeKey: `bili:src-e2e:${bvid}`,
    title: '双插件端到端联动样片',
    body: `UP 主发布新视频 ${bvid}`,
    url: videoUrl,
    meta: {
      sourceId: 'src-e2e',
      bvid,
      sourceUrl: videoUrl,
      dedupeKey: `bili:src-e2e:${bvid}`,
      autoPorter: true,
      porterTargetSubdir: 'B站 - up主合集/联调UP/端到端系列',
      author: '联调UP',
      seriesName: '端到端系列',
    },
  });
  assert.equal(appended.inserted, true);
  assert.equal(pulseStore.readUnreadSummary(pulseDir).unreadCount, 1);

  // 2) agy-pulse 调用真实 sendMessageToPorter 派单至临时 porterDir/inbox
  const sent = pulseTransfer.sendMessageToPorter(pulseDir, appended.message.id, {
    porterDir,
    autoApprove: true,
    autoQueued: true,
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.duplicate, false);
  assert.equal(sent.pulseMessageId, appended.message.id);
  assert.equal(sent.pulseDedupeKey, `bili:src-e2e:${bvid}`);

  // 3) agy-porter 消费 inbox 并模拟完成最高画质入库（独立零耦合实现直写临时 pulseDir）
  const videoMap = {
    [bvid]: {
      bvid,
      cid: '90001001',
      title: '双插件端到端联动样片',
      owner: { name: '联调UP' },
      pubdate: 1735600000,
    },
  };
  const batch = await runQueueBatch({
    dataDir: porterDir,
    pulseDataDir: pulseDir,
    skipDelay: true,
    fetchImpl: makeMockBiliFetch(videoMap),
    getFreeSpaceBytes: () => 500 * GB_BYTES,
    execToolImpl: makeMockDownloader(videoMap),
    probeImpl: makeMockProbe(),
    toolsOverride: makeMockTools(),
  });
  assert.equal(batch.inbox.ingested, 1);
  assert.equal(batch.succeeded, 1);
  assert.equal(batch.failed, 0);
  assert.equal(batch.pulseReceipt.delivered, true);
  assert.equal(batch.pulseReceipt.read, true);
  assert.deepEqual(batch.pulseReceipt.markedSourceMessageIds, [appended.message.id]);

  // 4) agy-pulse 真实读取 readUnreadSummary 与 listMessages：未读数为 0、命中缓存、历史流完整留档、Hook 静默 0 弹窗！
  const unreadSummary = pulseStore.readUnreadSummary(pulseDir);
  assert.equal(unreadSummary.unreadCount, 0);
  assert.deepEqual(unreadSummary.unreadIds, []);
  assert.equal(unreadSummary.cacheHit, true, '搬运工单锁内同步刷新 unread-summary.json 后信使应直接命中 O(1) 缓存');

  const listed = pulseStore.listMessages(pulseDir);
  assert.equal(listed.counts.total, 2, 'B 站源消息与搬运工成功回执均须完整留档');
  assert.equal(listed.counts.unread, 0);
  assert.ok(listed.messages.every((m) => m.read === true));
  const receipt = listed.messages.find((m) => m.source === 'porter');
  assert.equal(receipt.meta.receiptVersion, PORTER_RECEIPT_CONTRACT_VERSION);
  assert.equal(receipt.meta.batchOutcome, 'success');
  assert.equal(receipt.meta.autoReadApplied, true);
  assert.equal(receipt.meta.succeededItems[0].pulseMessageId, appended.message.id);
  assert.equal(receipt.meta.succeededItems[0].bvid, bvid);

  assert.equal(pulseHook.buildSessionStartNotice(pulseDir), '');
  assert.equal(pulseNotifier.evaluatePreInvocationNotice(pulseDir, { conversationId: 'conv-e2e' }).emit, false);

  assertZeroPulseLockResidue(pulseDir);
  assertRealRuntimeUntouched(realBefore);
});
