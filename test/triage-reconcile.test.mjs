import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dropInboxRequest } from '../lib/pulse-bridge.mjs';
import { approveJobs, consumeInbox, retryFailedJobs, runQueueBatch } from '../lib/queue.mjs';
import { readAdopted, readJobs, saveConfig, saveJobs, saveSecrets } from '../lib/store.mjs';
import { runAutoArchivePipeline } from '../lib/pipeline.mjs';
import { buildWorkerSummaryPayload } from '../scripts/worker.mjs';

const bv = 'BV1Test00Abc';
const other = 'BV1Test00ABC';
const mid = '3707000000000001';
const cookie = 'SESSDATA=fixture_token_only; bili_jct=fixture_component';
const detected = { seasonId: '123', seasonTitle: '示例合集', epCount: 3, mid };
const season = { id: 123, title: '示例合集', ep_count: 3, mid: Number(mid), extra: 'unused-metadata' };
const video = { bvid: bv, title: '演示视频', cid: 10001, owner: { mid: Number(mid), name: '演示' }, ugc_season: season };
const req = {
  input: `https://www.bilibili.com/video/${bv}`, bvid: bv, ownerMid: mid,
  triageDegraded: true, triageRoute: 'single_download', origin: 'agy-pulse:auto',
  pulseSourceId: 'src', pulseMessageId: 'pls-demo', pulseDedupeKey: `bili:src:${bv}`,
  targetSubdir: '原单期目录', autoApprove: true,
};
const source = {
  id: req.pulseMessageId, source: 'bilibili', kind: 'signal', dedupeKey: req.pulseDedupeKey, read: false,
  meta: { sourceId: 'src', bvid: bv, ownerMid: mid, triageDegraded: true, triageRoute: 'single_download' },
};
const response = (data) => new Response(JSON.stringify({ code: 0, data }));

function fixture(t, pulseBridge = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'porter-detect-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal(fs.lstatSync(root).isSymbolicLink(), false);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dataDir = path.join(root, 'porter');
  const pulseDataDir = path.join(root, 'pulse');
  const writeRoot = path.join(root, 'write');
  fs.mkdirSync(pulseDataDir);
  fs.mkdirSync(writeRoot);
  saveConfig({ writeRoot, pulseBridge }, dataDir);
  saveSecrets({ bilibiliCookie: cookie }, dataDir);
  const file = path.join(pulseDataDir, 'messages.jsonl');
  const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  fs.writeFileSync(file, JSON.stringify(source) + '\n');
  const send = (payload) => dropInboxRequest(payload, { porterDataDir: dataDir }).path;
  let calls = 0;
  const fetchImpl = async (url, opts) => {
    assert.equal(url, `https://api.bilibili.com/x/web-interface/view?bvid=${bv}`);
    assert.equal(opts.headers.Cookie, cookie);
    assert.equal(opts.redirect, 'error');
    calls++;
    return response(video);
  };
  const batch = (overrides = {}) => runQueueBatch({
    dataDir, pulseDataDir, fetchImpl, skipDelay: true, getFreeSpaceBytes: () => 500 * 1024 ** 3,
    toolsOverride: { bbdown: { available: true, path: 'fixture' } },
    probeImpl: async () => ({ resolution: '1920x1080' }),
    execToolImpl: async (_, args, { cwd }) => {
      assert.equal(args[0], req.input);
      fs.writeFileSync(path.join(cwd, `演示.${bv}.10001.mp4`), Buffer.alloc(4096, 1));
      return { code: 0, stdout: '', stderr: '' };
    },
    ...overrides,
  });
  return { root, dataDir, pulseDataDir, writeRoot, file, rows, send, batch, fetchImpl, calls: () => calls };
}

test('降级单期只用既有 /view，忽略投递者伪造元数据，失败重试不重复查询或改目录', async (t) => {
  const f = fixture(t);
  f.send({ ...req, detectedSeason: { ...detected, seasonId: '999', path: '../escape' } });
  const failed = await f.batch({ execToolImpl: async () => ({ code: 1, stdout: 'fixture_component', stderr: cookie }) });
  const [job] = readJobs(f.dataDir).items;
  assert.equal(job.triageDegraded, true);
  assert.equal(job.status, 'failed');
  assert.equal(job.targetSubdir, req.targetSubdir);
  assert.deepEqual(job.detectedSeason, detected);
  assert.deepEqual(failed.failedItems[0].detectedSeason, detected);
  assert.deepEqual(f.rows()[0].meta.detectedSeason, detected);
  assert.equal(f.rows()[0].read, false);
  assert.deepEqual(f.rows()[1].meta.failedItems[0].detectedSeason, detected);
  assert.equal((await retryFailedJobs({ ...f, all: true })).retried, 1);
  const ok = await f.batch();
  assert.equal(f.calls(), 1);
  assert.equal(ok.done, 1);
  assert.equal(path.dirname(ok.archivedPaths[0]), path.join(f.writeRoot, req.targetSubdir));
  assert.deepEqual(ok.succeededItems[0].detectedSeason, detected);
  assert.deepEqual(f.rows()[2].meta.succeededItems[0].detectedSeason, detected);
  assert.equal(f.rows()[1].read, true);
  assert.equal(buildWorkerSummaryPayload(f.dataDir, ok).detectedSeasonCount, 1);
  assert.doesNotMatch(JSON.stringify([job, failed, ok, f.rows()]), /fixture_token_only|fixture_component|unused-metadata|escape/);
});

test('静默和关闭自动已读时，纯失败批仍能补写原卡，回执提交失败后可空轮补投', async (t) => {
  const f = fixture(t, { notifyOnBatchDone: false });
  fs.writeFileSync(path.join(f.pulseDataDir, 'config.json'), JSON.stringify({
    collectors: { bilibili: { autoReadOnPorterSuccess: false } },
  }));
  f.send(req);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.file) throw new Error('模拟回执写入失败');
    return rename(from, to);
  });
  const bad = await f.batch({ execToolImpl: async () => { throw new Error('模拟下载失败'); } });
  fault.mock.restore();
  assert.equal(bad.pulseReceipt.pending, true);
  assert.ok(readJobs(f.dataDir).items[0].pendingReceipt);
  assert.equal(f.rows()[0].meta.detectedSeason, undefined);
  const replay = await f.batch();
  assert.equal(replay.processed, 0);
  assert.equal(replay.archivedCount, 0);
  assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].read, false);
  assert.deepEqual(f.rows()[0].meta.detectedSeason, detected);
  assert.equal(readJobs(f.dataDir).items[0].pendingReceipt, undefined);
  assert.equal((await f.batch()).pulseReceipt, null);
});

test('关闭桥接仅留本地检测结果，普通派单不生成降级元数据', async (t) => {
  for (const flag of [true, false, 'true']) {
    const f = fixture(t, { enabled: false });
    f.send({ ...req, triageDegraded: flag, detectedSeason: detected });
    const res = await f.batch();
    assert.equal(res.done, 1);
    assert.deepEqual(readJobs(f.dataDir).items[0].detectedSeason, flag === true ? detected : undefined);
    assert.deepEqual(f.rows(), [source]);
  }
});

for (const notifyOnBatchDone of [true, false]) {
  test(`${notifyOnBatchDone ? '通知' : '静默'}回执遇坏 UTF-8 不改旧卡，修复后空轮原键补投`, async (t) => {
    const f = fixture(t, { notifyOnBatchDone });
    const saved = fs.readFileSync(f.file);
    const bad = Buffer.concat([Buffer.from('{"id":"old","title":"A'), Buffer.of(255), Buffer.from('B"}\n'), saved]);
    fs.writeFileSync(f.file, bad);
    f.send(req);
    const first = await f.batch();
    assert.equal(first.done, 1);
    assert.deepEqual(fs.readFileSync(f.file), bad);
    assert.equal(first.pulseReceipt.pending, true);
    assert.equal(first.pulseReceipt.reason, 'invalid-target');
    const key = readJobs(f.dataDir).items[0].pendingReceipt.dedupeKey;
    // 合法的 U+FFFD 与非法字节必须区分，兼容 BOM。
    fs.writeFileSync(f.file, Buffer.concat([Buffer.from('\uFEFF{"id":"old","title":"A\uFFFDB"}\n'), saved]));
    const replay = await f.batch();
    assert.equal(replay.processed, 0);
    assert.equal(replay.archivedCount, 0);
    assert.equal(f.calls(), 1);
    const [old, original, receipt] = f.rows();
    assert.equal(old.title, 'A\uFFFDB');
    assert.deepEqual(original.meta.detectedSeason, detected);
    assert.equal(notifyOnBatchDone ? receipt.dedupeKey : original.meta.porterAppliedKey, key);
    assert.equal(readJobs(f.dataDir).items[0].pendingReceipt, undefined);
    assert.equal((await f.batch()).pulseReceipt, null);
  });
}

test('首次错信箱原件保留，后续无摘要旧单照常领，伪摘要不可降为旧单', async (t) => {
  const f = fixture(t);
  const foreign = f.send({ ...req, pulseMailbox: '0123456789abcdef' });
  const bytes = fs.readFileSync(foreign);
  const malformed = ['', null, '../../escape', 'ABCDEF0123456789', 0].map((pulseMailbox) =>
    f.send({ ...req, pulseMailbox }));
  f.send(req);
  const result = await consumeInbox(f);
  assert.equal(result.ingested, 1);
  assert.equal(result.errors.length, 1);
  assert.equal(result.processedRequests, 1);
  assert.equal(f.calls(), 1);
  assert.deepEqual(fs.readFileSync(foreign), bytes);
  assert.ok(malformed.every((file) => fs.existsSync(file + '.invalid')));
  const [job] = readJobs(f.dataDir).items;
  assert.match(job.pulseMailbox, /^[a-f0-9]{16}$/);
  assert.notEqual(job.pulseMailbox, '0123456789abcdef');
});

test('入件和任务账本不以替换字符吞掉坏字节', async (t) => {
  const f = fixture(t);
  const invalid = (prefix, suffix) => Buffer.concat([Buffer.from(prefix), Buffer.of(255), Buffer.from(suffix)]);
  const badFile = f.send(req);
  const badRequest = invalid('{"title":"A', 'B",' + JSON.stringify(req).slice(1));
  fs.writeFileSync(badFile, badRequest);
  assert.equal((await consumeInbox(f)).processedRequests, 0);
  assert.deepEqual(fs.readFileSync(badFile + '.invalid'), badRequest);
  const request = f.send(req);
  const file = path.join(f.dataDir, 'jobs.json');
  const badLedger = invalid('{"items":[{"title":"A', 'B"}]}');
  fs.writeFileSync(file, badLedger);
  assert.equal((await consumeInbox(f)).errors.length, 1);
  assert.deepEqual(fs.readFileSync(file), badLedger);
  assert.ok(fs.existsSync(request));
});

test('低空间暂停时保留任务与证据，恢复后回流一次且不重新查详情', async (t) => {
  const f = fixture(t);
  f.send(req);
  const paused = await f.batch({ getFreeSpaceBytes: () => 0 });
  assert.equal(paused.pausedReason, 'all_disks_low');
  const [job] = readJobs(f.dataDir).items;
  assert.equal(job.status, 'pending');
  assert.deepEqual(job.detectedSeason, detected);
  assert.equal(f.rows()[0].meta.detectedSeason, undefined);
  assert.equal((await f.batch()).done, 1);
  assert.deepEqual(f.rows()[0].meta.detectedSeason, detected);
  assert.equal(f.calls(), 1);
  assert.equal((await f.batch()).pulseReceipt, null);
});

test('降级单 A 进入 pending 后切到 B，不跨信箱派送，队尾兼容旧单正常完成', async (t) => {
  const f = fixture(t);
  f.send(req);
  assert.equal((await consumeInbox(f)).ingested, 1);
  const foreign = path.join(f.root, 'pulse-B');
  fs.mkdirSync(foreign);
  const file = path.join(foreign, 'messages.jsonl');
  fs.writeFileSync(file, JSON.stringify(source) + '\n');
  const [first] = readJobs(f.dataDir).items;
  const { triageDegraded, detectedSeason, pulseMailbox, pulseMessageId, pulseDedupeKey, ...legacy } = first;
  saveJobs([first, {
    ...legacy, id: 'old', bvid: other, dedupeKey: 'bilibili:video:' + other,
    sourceUrl: 'https://www.bilibili.com/video/' + other,
  }], f.dataDir);
  const res = await f.batch({ pulseDataDir: foreign, maxJobs: 1, execToolImpl: async (_, _args, { cwd }) => {
    fs.writeFileSync(path.join(cwd, `演示.${other}.10001.mp4`), Buffer.alloc(4096, 1));
    return { code: 0, stdout: '', stderr: '' };
  } });
  assert.equal(res.results[0].jobId, 'old');
  assert.equal(res.done, 1);
  assert.equal((await f.batch({ pulseDataDir: foreign })).pausedReason, 'pulse_mailbox_mismatch');
  assert.equal((await f.batch({ pulseDataDir: './pulse' })).pausedReason, 'pulse_mailbox_mismatch');
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((x) => JSON.parse(x));
  assert.deepEqual(rows[0], source);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].meta.succeededItems[0].bvid, other);
  assert.equal(readJobs(f.dataDir).items[0].status, 'pending');
  const normalized = path.join(f.root, process.platform === 'win32' ? 'PULSE' : 'pulse') + path.sep + '.';
  assert.equal((await f.batch({ pulseDataDir: normalized })).done, 1);
  assert.deepEqual(f.rows()[0].meta.detectedSeason, detected);
  assert.equal(f.calls(), 1);
});

test('归属不完整、非官方合集、路径或敏感文本一律不回流，不破坏单期任务', async (t) => {
  for (const patch of [
    { owner: { mid: 42 } }, { owner: {} }, { ugc_season: null }, { ugc_season: { ...season, mid: 42 } },
    { ugc_season: { ...season, title: '../越界' } }, { ugc_season: { ...season, title: 'fixture_component' } },
    { ugc_season: { ...season, title: 'Token=fixture_other' } }, { ugc_season: { ...season, id: 2 ** 60 } },
    { ugc_season: { ...season, season_id: '321' } },
  ]) {
    const f = fixture(t);
    f.send({ ...req, detectedSeason: detected });
    const got = await consumeInbox({ ...f, fetchImpl: async () => response({ ...video, ...patch }) });
    assert.equal(got.ingested, 1);
    const [job] = readJobs(f.dataDir).items;
    assert.equal(job.detectedSeason, undefined);
    assert.equal(job.targetSubdir, req.targetSubdir);
    assert.doesNotMatch(JSON.stringify(job), /fixture_component|fixture_other/);
  }
});

test('错 BV、业务异常、破损响应均保留原派单，不带出响应正文或 Cookie', async (t) => {
  const f = fixture(t);
  const original = f.send(req);
  for (const fetchImpl of [
    async () => response({ ...video, bvid: other }),
    async () => new Response(JSON.stringify({ code: -403, message: 'fixture_component' })),
    async () => new Response('fixture_component'),
    async () => { throw new Error('fixture_component'); },
  ]) {
    const got = await consumeInbox({ ...f, fetchImpl });
    assert.equal(got.errors.length, 1);
    assert.doesNotMatch(JSON.stringify(got), /fixture_component/);
    assert.ok(fs.existsSync(original));
    assert.equal(readJobs(f.dataDir).items.length, 0);
  }
  assert.equal((await consumeInbox(f)).ingested, 1);
});

test('伪造 Pulse 归属、标识截断和非法 MID 在读件时隔离', async (t) => {
  const f = fixture(t);
  const files = [
    { pulseDedupeKey: 'bili:wrong:' + bv }, { ownerMid: ['123'] }, { ownerMid: 2 ** 60 },
    { pulseMessageId: 'x'.repeat(81) }, { bvid: other }, { sourceUrl: req.input.replace(bv, other) },
    { pulseMessageId: '' }, { pulseDedupeKey: '' }, { bvid: undefined },
    { dedupeKey: 'bilibili:video:' + other }, { triageRoute: 'series_upgrade' },
  ].map((patch) => f.send({ ...req, ...patch }));
  assert.equal((await consumeInbox(f)).processedRequests, 0);
  assert.equal(f.calls(), 0);
  assert.ok(files.every((file) => fs.existsSync(file + '.invalid')));
});

test('暂存主视频 BV 大小写错配不得入库、认领或误报成功', async (t) => {
  const f = fixture(t);
  f.send(req);
  const bad = await f.batch({ execToolImpl: async (_, _args, { cwd }) => {
    fs.writeFileSync(path.join(cwd, `错件.${other}.10001.mp4`), Buffer.alloc(4096, 1));
    return { code: 0, stdout: '', stderr: '' };
  } });
  assert.equal(bad.failedItems[0].errorCode, 'VERIFY_BVID_MISMATCH');
  assert.equal(bad.archivedCount, 0);
  assert.deepEqual(readAdopted(f.dataDir).entries, {});
});

test('旧列表与同号合集独立审批，放行后走 series 接口并按 BV 拆单去重', async (t) => {
  const f = fixture(t);
  const backfill = (kind) => ({
    input: `https://space.bilibili.com/42/lists/123?type=${kind}`, kind, seasonId: '123', ownerMid: '42',
    dedupeKey: `bilibili:${kind}:42:123`, targetSubdir: '回补', pulseMessageId: 'parent',
    autoApprove: true, backfillHistory: true, origin: 'agy-pulse:series-upgrade',
  });
  for (const kind of ['series', 'series', 'season']) f.send(backfill(kind));
  const result = await consumeInbox(f);
  assert.equal(f.calls(), 0);
  assert.equal(result.backfillQueued, 2);
  assert.equal(result.skipped, 1);
  const parents = readJobs(f.dataDir).items;
  assert.ok(parents.every((job) => job.status === 'awaiting_approval'));
  const series = parents.find((job) => job.kind === 'series');
  await approveJobs({ ...f, jobIds: [series.id] });
  const run = await f.batch({ maxJobs: 1, fetchImpl: async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/x/series/archives');
    assert.equal(parsed.searchParams.get('series_id'), '123');
    assert.equal(parsed.searchParams.get('mid'), '42');
    return response({ archives: [video, video] });
  } });
  assert.equal(run.results[0].status, 'expanded');
  assert.equal(run.results[0].kind, 'series');
  assert.equal(run.archivedCount, 0);
  const children = readJobs(f.dataDir).items.filter((j) => j.parentPulseMessageId);
  assert.equal(children.length, 1);
  assert.equal(children[0].parentPulseMessageId, 'parent');
  assert.equal(children[0].detectedSeason, undefined);
});

test('回补放行前后都校验来源，不允许 type、MID、目标 ID 或去重键换绑', async (t) => {
  const f = fixture(t);
  const item = {
    input: 'https://space.bilibili.com/42/lists/123?type=series', kind: 'series',
    ownerMid: '42', seasonId: '123', backfillHistory: true,
  };
  const invalid = [{ kind: 'season' }, { ownerMid: '7' }, { seasonId: '7' }, { dedupeKey: 'wrong' }];
  for (const patch of invalid) f.send({ ...item, ...patch });
  f.send(item);
  assert.equal((await consumeInbox(f)).errors.length, invalid.length);
  const [job] = readJobs(f.dataDir).items;
  saveJobs([{ ...job, sourceUrl: job.sourceUrl.replace('42', '52') }], f.dataDir);
  await approveJobs({ ...f, all: true });
  assert.equal((await f.batch()).failedItems[0].errorCode, 'INVALID_SEASON_BACKFILL');
  assert.equal(f.calls(), 0);
  assert.equal(readJobs(f.dataDir).items.length, 1);
});

test('回补响应的 MID、列表 ID 或结构不符必须可重试，不把接口错误当作已完成', async (t) => {
  for (const data of [
    { meta: { mid: 5 }, archives: [video] }, { meta: { series_id: '555' }, archives: [video] }, { archives: {} },
  ]) {
    const f = fixture(t);
    f.send({ input: 'https://space.bilibili.com/42/lists/123?type=series', kind: 'series', backfillHistory: true });
    assert.equal((await consumeInbox(f)).backfillQueued, 1);
    await approveJobs({ ...f, all: true });
    const result = await f.batch({ fetchImpl: async () => response(data) });
    assert.equal(result.failedItems[0].errorCode, 'BILI_ARCHIVE_MISMATCH');
    assert.equal(readJobs(f.dataDir).items.length, 1);
    assert.equal((await retryFailedJobs({ ...f, all: true })).retried, 1);
    await f.batch({ maxJobs: 1, fetchImpl: async () => response({
      meta: { mid: 42, series_id: 123, name: 'fixture_component' },
      archives: [{ ...video, title: 'fixture_token_only' }],
    }) });
    const jobs = readJobs(f.dataDir).items;
    assert.equal(jobs.length, 2);
    assert.doesNotMatch(JSON.stringify(jobs), /fixture_token_only|fixture_component/);
  }
});

test('异常任务和认领账本拒写，v0.1 的 items / entries 不需要新增标志', async (t) => {
  const f = fixture(t);
  const request = f.send(req);
  for (const [name, invalid, valid] of [
    ['jobs.json', '{"items":{"legacy":"保留"}}', { items: [{ id: 'old', status: 'done' }] }],
    ['adopted.json', '{"entries":["保留"]}', { entries: { legacy: { id: 'keep' } } }],
  ]) {
    const file = path.join(f.dataDir, name);
    fs.writeFileSync(file, invalid);
    assert.equal((await consumeInbox(f)).errors.length, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), invalid);
    assert.ok(fs.existsSync(request));
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, ...valid }));
  }
  assert.equal((await consumeInbox(f)).ingested, 1);
  assert.equal(readJobs(f.dataDir).items[0].id, 'old');
  assert.equal(readAdopted(f.dataDir).entries.legacy.id, 'keep');
});

test('流水线给 Pulse 预留提交时间，长摘要后的真实数字码独立留存，待重试项可见', async (t) => {
  const f = fixture(t);
  const script = path.join(f.root, 'mock.mjs');
  fs.writeFileSync(script, '');
  for (const budget of [3000, 180000]) {
    fs.writeFileSync(path.join(f.dataDir, 'pipeline.json'), JSON.stringify({
      pulsePollScript: script, timeouts: { pulseMs: budget },
    }));
    const start = Date.now();
    const result = await runAutoArchivePipeline({ ...f, forcePorter: true, execChildImpl: async (_cmd, args, opts) => {
      if (args[0] === script) {
        const limit = Number(opts.env.AGY_PULSE_DEADLINE_MS);
        const ms = budget - Math.min(8000, Math.floor(budget / 3));
        assert.ok(limit >= start + ms && limit <= Date.now() + ms);
        return { ok: true, exitCode: 0, stdout: '列表'.repeat(500),
          stderr: '[警告] HTTP 412 code=-412\n[警告] code=-352\n[警告] HTTP 412\n[警告] 补检（L1:BILI_HTTP_429/-429，L2:BILI_API_ERROR/-403）' };
      }
      return { ok: true, exitCode: 0, stdout: '{"ok":true,"inboxErrorCount":2,"receiptPending":true,"detectedSeasonCount":1}' };
    } });
    assert.equal(result.degraded, true);
    assert.equal(result.steps.porter.detectedSeasonCount, 1);
    assert.deepEqual(result.steps.pulse.warningCodes, ['HTTP 412', 'code=-412', 'code=-352', 'HTTP 429', 'code=-429', 'code=-403']);
    assert.match(fs.readFileSync(result.logPath, 'utf8'), /HTTP 412.*code=-412.*code=-352/);
  }
});
