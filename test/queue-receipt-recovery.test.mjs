import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { drainInboxRequests, dropInboxRequest, pushPulseReceipt } from '../lib/pulse-bridge.mjs';
import {
  approveJobs, cancelJobs, consumeInbox, enqueueInput, recoverStaleJobs, retryFailedJobs, runQueueBatch,
} from '../lib/queue.mjs';
import { readAdopted, readJobs, readState, saveConfig } from '../lib/store.mjs';

const [A, B, C] = ['BV1Test00001', 'BV1Test00002', 'BV1Test00003'];
const video = (bvid) => ({ bvid, title: '样片 ' + bvid, cid: '10001' });
const response = (data) => ({ ok: true, text: async () => JSON.stringify({ code: 0, data }) });
const fetchImpl = async (url) => response(video(new URL(url).searchParams.get('bvid')));
const source = (bvid) => ({
  id: 'src-' + bvid, source: 'bilibili', kind: 'signal', read: false, archived: false,
  meta: { bvid, autoPorter: true },
});
const paths = (root) => ({
  root, dataDir: path.join(root, 'porter'), pulseDataDir: path.join(root, 'pulse'),
  file: path.join(root, 'pulse', 'messages.jsonl'), writeRoot: path.join(root, 'media'),
});
const readMessages = (f) => fs.readFileSync(f.file, 'utf8').trim().split('\n').map((s) => JSON.parse(s));
const writeMessages = (f, rows) => fs.writeFileSync(f.file, rows.map((m) => JSON.stringify(m)).join('\n') + '\n');

function setup(t, config = {}) {
  const f = paths(fs.mkdtempSync(path.join(os.tmpdir(), 'porter-recovery-')));
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  fs.mkdirSync(f.pulseDataDir);
  fs.mkdirSync(f.writeRoot);
  saveConfig({ writeRoot: f.writeRoot, ...config }, f.dataDir);
  writeMessages(f, [source(A)]);
  return f;
}

function enqueue(f, input) {
  return enqueueInput({ ...f, input, targetSubdir: 'series', pulseMessageId: 'src-' + input, fetchImpl });
}

function run(f, onDownload) {
  return runQueueBatch({
    dataDir: f.dataDir, pulseDataDir: f.pulseDataDir, skipDelay: true, fetchImpl,
    getFreeSpaceBytes: () => 500 * 1024 ** 3,
    toolsOverride: { bbdown: { available: true, path: 'mock' } },
    probeImpl: async () => ({ resolution: '1920x1080' }),
    execToolImpl: async (_cmd, args, { cwd }) => {
      const bv = new URL(args[0]).pathname.split('/').at(-1);
      await onDownload?.(bv, cwd);
      fs.writeFileSync(path.join(cwd, 'episode.' + bv + '.10001.mp4'), Buffer.alloc(4096, 7));
      return { code: 0, stdout: '', stderr: '' };
    },
  });
}

function child(f, phase, expectedCode) {
  const env = { AGY_PORTER_HOME: f.dataDir, AGY_PULSE_HOME: f.pulseDataDir, AGY_PULSE_NO_STARTUP_POLL: '1' };
  for (const key of ['SystemRoot', 'WINDIR', 'SystemDrive']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const key of [
    'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR',
    'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    'AGY_SHELL_SOURCE_ROOT', 'AGY_PROJECTS_DIR', 'AGY_MEMORY_HOME', 'AGY_SCRATCHPAD_HOME',
    'AGY_ENGINEER_HOME', 'AGY_POCKET_HOME', 'AGY_CTX_GUARD_HOME',
  ]) {
    env[key] = path.join(f.root, 'sandbox', key);
    fs.mkdirSync(env[key], { recursive: true });
  }
  const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--porter-recovery-child', phase], {
    cwd: f.root, env, encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  assert.ifError(proc.error);
  assert.equal(proc.status, expectedCode, phase + ' ' + proc.stderr);
}

// 只让本文件启动的隔离子进程在实际消息文件的原子替换边界退出。无生产故障开关。
if (process.argv[2] === '--porter-recovery-child') {
  const f = paths(process.cwd());
  assert.match(path.basename(f.root), /^porter-recovery-/);
  assert.equal(process.env.AGY_PORTER_HOME, f.dataDir);
  assert.equal(process.env.AGY_PULSE_HOME, f.pulseDataDir);
  const phase = process.argv[3];
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === f.file && phase === 'before') process.exit(71);
    rename(from, to);
    if (to === f.file && phase === 'after') process.exit(72);
  };
  const batch = await run(f, (bv) => {
    if (bv === B && phase === 'between') process.exit(73);
    fs.appendFileSync(path.join(f.root, 'downloads'), bv + '\n');
  });
  assert.equal(phase, 'restart', '未到达指定中断点');
  assert.equal(batch.processed, 0);
  assert.equal(batch.archivedCount, 0);
  assert.equal(batch.failed, 0);
  process.exit(0);
}

for (const phase of ['before', 'after', 'between']) {
  test('回执中断 ' + phase + ' 后用两个新进程空跑，只交一次，保留手标未读', async (t) => {
    const f = setup(t);
    await enqueue(f, A);
    if (phase === 'between') await enqueue(f, B);
    child(f, phase, { before: 71, after: 72, between: 73 }[phase]);
    const [first, second] = readJobs(f.dataDir).items;
    assert.equal(first.status, 'done');
    assert.ok(first.pendingReceipt?.dedupeKey);
    assert.ok(fs.existsSync(first.archivedFiles[0].path));
    assert.ok(readAdopted(f.dataDir).entries[first.dedupeKey]);
    if (second) {
      assert.equal(second.status, 'downloading');
      assert.ok(second.workerPid > 0);
    }
    const prior = readMessages(f);
    assert.equal(prior.length, phase === 'after' ? 2 : 1);
    assert.equal(prior[0].read, phase === 'after');
    if (phase === 'after') {
      assert.equal(prior[1].dedupeKey, first.pendingReceipt.dedupeKey);
      for (const row of prior) row.read = false;
      writeMessages(f, prior);
    }
    child(f, 'restart', 0);
    const [sourceCard, receipt] = readMessages(f);
    assert.equal(sourceCard.read, phase !== 'after');
    assert.equal(receipt.read, phase !== 'after');
    assert.equal(receipt.dedupeKey, first.pendingReceipt.dedupeKey);
    assert.deepEqual(receipt.meta.succeededItems.map((i) => i.bvid), [A]);
    assert.equal(readJobs(f.dataDir).items[0].pendingReceipt, undefined);
    const committed = fs.readFileSync(f.file, 'utf8');
    child(f, 'restart', 0);
    assert.equal(fs.readFileSync(f.file, 'utf8'), committed);
    assert.equal(readMessages(f).length, 2);
    assert.equal(fs.readFileSync(path.join(f.root, 'downloads'), 'utf8'), A + '\n');
    if (second) assert.equal((await recoverStaleJobs(f.dataDir)).recovered, 1);
  });
}

test('静默对账提交后中断，空轮不发卡，也不重销用户标回的未读', async (t) => {
  const f = setup(t, { pulseBridge: { notifyOnBatchDone: false } });
  await enqueue(f, A);
  child(f, 'after', 72);
  const messages = readMessages(f);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].read, true);
  messages[0].read = false;
  writeMessages(f, messages);
  child(f, 'restart', 0);
  assert.deepEqual(readMessages(f), messages);
  assert.equal(readJobs(f.dataDir).items[0].pendingReceipt, undefined);
});

test('同键重放先查重，不修改源卡、旧失败卡、回执或未读摘要', (t) => {
  const f = setup(t);
  const pending = { bvid: A, pulseMessageId: 'src-' + A };
  const opts = { pulseDataDir: f.pulseDataDir };
  const attempt = { dedupeKey: 'porter:batch:prior', failedItems: [pending] };
  assert.equal(pushPulseReceipt(attempt, opts).delivered, true);
  const ok = { dedupeKey: 'porter:batch:retry', succeededItems: [pending] };
  assert.equal(pushPulseReceipt(ok, opts).delivered, true);
  const rows = readMessages(f);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => row.read));
  for (const row of rows) row.read = false;
  writeMessages(f, rows);
  const summary = path.join(f.pulseDataDir, 'unread-summary.json');
  const before = fs.readFileSync(summary, 'utf8');
  const replay = pushPulseReceipt(ok, opts);
  assert.equal(replay.reason, 'duplicate');
  assert.deepEqual(replay.markedSourceMessageIds, []);
  assert.deepEqual(readMessages(f), rows);
  assert.equal(fs.readFileSync(summary, 'utf8'), before);
});

test('收件逐单确认，临时读忙、503、空详情、任务账本写错都不会删掉原派单', async (t) => {
  const f = setup(t);
  const send = (input) => dropInboxRequest({ input }, { porterDataDir: f.dataDir }).path;
  const a = send(A);
  const bad = path.join(f.dataDir, 'inbox', 'bad.json');
  fs.writeFileSync(bad, '{');
  const read = fs.readFileSync;
  const busy = t.mock.method(fs, 'readFileSync', (p, ...args) => {
    if (p === a) throw Object.assign(new Error('仅本次读忙'), { code: 'EBUSY' });
    return read(p, ...args);
  });
  assert.equal(drainInboxRequests(f).length, 0);
  busy.mock.restore();
  assert.ok(fs.existsSync(a) && fs.existsSync(bad + '.invalid'));
  const b = send(B);
  const first = await consumeInbox({
    ...f, fetchImpl: async (url) => url.includes(A) ? { ok: false, status: 503 } : fetchImpl(url),
  });
  assert.equal(first.errors.length, 1);
  assert.deepEqual(readJobs(f.dataDir).items.map((j) => j.bvid), [B]);
  assert.ok(fs.existsSync(a) && !fs.existsSync(b));
  assert.equal((await consumeInbox({ ...f, fetchImpl: async () => response({}) })).errors.length, 1);
  assert.ok(fs.existsSync(a));
  const rename = fs.renameSync;
  const block = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(f.dataDir, 'jobs.json')) throw new Error('中止任务提交');
    return rename(from, to);
  });
  assert.equal((await consumeInbox({ ...f, fetchImpl })).errors.length, 1);
  block.mock.restore();
  assert.ok(fs.existsSync(a));
  assert.equal((await consumeInbox({ ...f, fetchImpl })).ingested, 1);
  assert.ok(!fs.existsSync(a));
  assert.deepEqual(readJobs(f.dataDir).items.map((j) => j.bvid), [B, A]);
});

test('确认删件失败后取消，旧请求不复活任务，真正的新派单仍可再进队', async (t) => {
  const f = setup(t);
  const send = () => dropInboxRequest({ input: A, pulseMessageId: 'src-' + A }, { porterDataDir: f.dataDir });
  const original = send();
  const unlink = fs.unlinkSync;
  const lock = t.mock.method(fs, 'unlinkSync', (p) => {
    if (p === original.path) throw new Error('确认时读忙');
    return unlink(p);
  });
  const first = await consumeInbox({ ...f, fetchImpl });
  lock.mock.restore();
  assert.equal(first.ingested, 1);
  assert.equal(first.errors.length, 1);
  assert.ok(fs.existsSync(original.path));
  const [job] = readJobs(f.dataDir).items;
  assert.equal((await cancelJobs({ ...f, jobIds: [job.id] })).cancelled, 1);
  assert.equal((await consumeInbox({ ...f, fetchImpl })).skipped, 1);
  assert.ok(!fs.existsSync(original.path));
  const next = send();
  assert.equal((await consumeInbox({ ...f, fetchImpl })).ingested, 1);
  assert.ok(!fs.existsSync(next.path));
  assert.deepEqual(readJobs(f.dataDir).items.map((j) => j.status), ['cancelled', 'pending']);
});

test('共父展开 A 成、B 和 C 败，重试 B 成仍保留 C 未读，直至 C 真正入库', async (t) => {
  const f = setup(t);
  writeMessages(f, [{
    id: 'parent', kind: 'signal', source: 'bilibili', read: false,
    meta: { triageRoute: 'series_upgrade', upgradePrompted: true },
  }]);
  dropInboxRequest({
    input: 'season:123:456', kind: 'season', backfillHistory: true, targetSubdir: 'series',
    pulseMessageId: 'parent', pulseDedupeKey: 'shared-season',
  }, { porterDataDir: f.dataDir });
  assert.equal((await consumeInbox(f)).backfillQueued, 1);
  await approveJobs({ ...f, all: true });
  const expand = await runQueueBatch({
    ...f, maxJobs: 1, getFreeSpaceBytes: () => 500 * 1024 ** 3,
    fetchImpl: async () => response({ archives: [A, B, C].map(video) }),
    toolsOverride: {}, execToolImpl: async () => assert.fail('合集本身不能下载'),
  });
  assert.equal(expand.results[0].status, 'expanded');
  const children = readJobs(f.dataDir).items.slice(1);
  assert.deepEqual(children.map((j) => j.bvid), [A, B, C]);
  assert.ok(children.every((j) => j.parentPulseMessageId === 'parent' && !j.pulseMessageId && !j.pulseDedupeKey));
  const mixed = await run(f, (bv) => { if (bv !== A) throw new Error('模拟失败'); });
  assert.equal(mixed.done, 1);
  assert.equal(mixed.failed, 2);
  const old = () => readMessages(f).find((m) => m.id === mixed.pulseReceipt.id);
  assert.deepEqual(old().meta.failedItems.map((i) => i.bvid), [B, C]);
  assert.ok(old().meta.failedItems.every((i) => i.parentPulseMessageId === 'parent'));
  assert.doesNotMatch(old().meta.brief, /全部校验通过/);
  await retryFailedJobs({ ...f, jobIds: [children[1].id] });
  assert.equal((await run(f)).done, 1);
  assert.equal(old().read, false);
  assert.deepEqual(old().meta.failedItems.map((i) => Boolean(i.resolved)), [true, false]);
  assert.equal(readJobs(f.dataDir).items.at(-1).status, 'failed');
  await retryFailedJobs({ ...f, jobIds: [children[2].id] });
  assert.equal((await run(f)).done, 1);
  assert.equal(old().read, true);
  assert.equal(readMessages(f)[0].read, false);
});

test('下载中恢复不重排，归档后索引副本和统计写错不反标失败或重下', async (t) => {
  const f = setup(t, { writeSidecarIndex: true });
  await enqueue(f, A);
  const rename = fs.renameSync;
  const faults = [];
  t.mock.method(fs, 'renameSync', (from, to) => {
    const file = path.basename(to);
    if (file === '.porter-index.json' ||
        (file === 'state.json' && JSON.parse(fs.readFileSync(from, 'utf8')).stats.done === 1)) {
      faults.push(file);
      throw new Error('模拟尾写故障');
    }
    return rename(from, to);
  });
  const result = await run(f, async () => {
    const [active] = readJobs(f.dataDir).items;
    assert.equal(active.workerPid, process.pid);
    assert.equal((await recoverStaleJobs(f.dataDir)).recovered, 0);
    assert.equal(readJobs(f.dataDir).items[0].status, 'downloading');
  });
  assert.deepEqual(faults, ['.porter-index.json', 'state.json']);
  assert.equal(result.done, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.results[0].warnings.length, 2);
  assert.equal(result.pulseReceipt.delivered, true);
  assert.equal(readJobs(f.dataDir).items[0].status, 'done');
  assert.ok(fs.existsSync(result.archivedPaths[0]));
  assert.equal(fs.readdirSync(path.join(f.dataDir, 'indexes')).length, 1);
  assert.equal((await retryFailedJobs({ ...f, all: true })).retried, 0);
  assert.equal((await run(f)).processed, 0);
});

test('消息写失败留待补，空轮按原键补投全败回执，下一轮不重复', async (t) => {
  const f = setup(t);
  await enqueue(f, A);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.file) throw new Error('模拟回执提交失败');
    return rename(from, to);
  });
  const result = await run(f, () => { throw new Error('模拟下载失败'); });
  fault.mock.restore();
  assert.equal(result.failed, 1);
  assert.equal(result.pulseReceipt.reason, 'write-error');
  const [job] = readJobs(f.dataDir).items;
  assert.ok(job.pendingReceipt.dedupeKey);
  assert.deepEqual(readMessages(f), [source(A)]);
  const other = path.join(f.root, 'other-pulse');
  fs.mkdirSync(other);
  assert.equal((await run({ ...f, pulseDataDir: other })).pulseReceipt, null);
  assert.deepEqual(fs.readdirSync(other), []);
  assert.equal(readJobs(f.dataDir).items[0].pendingReceipt.dedupeKey, job.pendingReceipt.dedupeKey);
  const retry = await run(f);
  assert.equal(retry.processed, 0);
  assert.equal(retry.pulseReceipt.delivered, true);
  const [, card] = readMessages(f);
  assert.equal(card.dedupeKey, job.pendingReceipt.dedupeKey);
  assert.equal(card.read, false);
  assert.equal(card.meta.batchOutcome, 'failed');
  assert.match(card.meta.brief, /失败 1 项/);
  assert.doesNotMatch(card.meta.brief, /全部校验通过/);
  assert.equal((await run(f)).pulseReceipt, null);
  assert.equal(readMessages(f).length, 2);
  assert.equal(readState(f.dataDir).stats.failed, 1);
});

test('另一空轮不提前提交活批次，关桥期间完成的任务不追加回执', async (t) => {
  const f = setup(t);
  await enqueue(f, A);
  await enqueue(f, B);
  let checked = false;
  const batch = await run(f, async (bv) => {
    if (bv !== B) return;
    const empty = await run(f);
    assert.equal(empty.processed, 0);
    assert.equal(empty.pulseReceipt, null);
    assert.deepEqual(readMessages(f), [source(A)]);
    checked = true;
  });
  assert.ok(checked);
  assert.equal(batch.done, 2);
  assert.equal(readMessages(f).length, 2);
  assert.deepEqual(readMessages(f)[1].meta.succeededItems.map((i) => i.bvid), [A, B]);
  saveConfig({ pulseBridge: { enabled: false } }, f.dataDir);
  await enqueue(f, C);
  assert.equal((await run(f)).pulseReceipt.reason, 'disabled');
  assert.ok(readJobs(f.dataDir).items.every((j) => !j.pendingReceipt));
  saveConfig({ pulseBridge: { enabled: true } }, f.dataDir);
  assert.equal((await run(f)).pulseReceipt, null);
  assert.equal(readMessages(f).length, 2);
});

test('入库预检拦住等长大文件尾部差异，保住原件、暂存视频和未移动附件', async (t) => {
  const f = setup(t);
  await enqueue(f, A);
  const folder = path.join(f.writeRoot, 'series');
  fs.mkdirSync(folder);
  const old = Buffer.alloc(2 * 1024 * 1024 + 7, 3);
  const incoming = Buffer.from(old);
  incoming[incoming.length - 1]++;
  const name = 'sample.' + A + '.10001.mp4';
  const target = path.join(folder, name);
  fs.writeFileSync(target, old);
  const result = await run(f, (_bv, staging) => {
    fs.writeFileSync(path.join(staging, 'a.xml'), '<i/>');
    fs.writeFileSync(path.join(staging, name), incoming);
  });
  assert.equal(result.failed, 1);
  assert.equal(result.results[0].errorCode, 'FILE_CONFLICT');
  const [job] = readJobs(f.dataDir).items;
  assert.deepEqual(fs.readFileSync(target), old);
  assert.deepEqual(fs.readFileSync(path.join(job.stagingDir, name)), incoming);
  assert.deepEqual(fs.readdirSync(folder), [name]);
  assert.ok(fs.existsSync(path.join(job.stagingDir, 'a.xml')));
});
