import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runPulsePoll } from '../../agy-pulse/lib/collectors/index.mjs';
import {
  addBilibiliSource, getMessageById, listMessages, readState, readUnreadSummary,
  saveConfig as configurePulse,
} from '../../agy-pulse/lib/store.mjs';
import { upgradeBilibiliSeries } from '../../agy-pulse/lib/transfer.mjs';
import * as pulse from '../../agy-pulse/lib/porter-reconcile.mjs';
import * as porter from '../lib/pulse-reconcile.mjs';
import { normalizePathKey } from '../lib/disk.mjs';
import { drainInboxRequests, reconcilePulseReadState } from '../lib/pulse-bridge.mjs';
import { approveJobs, consumeInbox, runQueueBatch } from '../lib/queue.mjs';
import { readJobs, saveConfig, saveSecrets } from '../lib/store.mjs';

const bv = 'BV1Test00Abc';
const other = 'BV1Test00ABC';
const mid = '3707000000000001';
const cookie = 'SESSDATA=fixture_token_only; bili_jct=fixture_component';
const detected = { seasonId: '123', seasonTitle: '示例合集', epCount: 3, mid };
const season = { id: 123, title: '合集·示例合集', ep_count: 3, mid: Number(mid), extra: 'private_field' };
const video = { bvid: bv, title: '演示视频 第1集', cid: 10001, owner: { mid: Number(mid), name: '演示' }, ugc_season: season };
const response = (data) => new Response(JSON.stringify({ code: 0, data }));
const unavailable = () => new Response(JSON.stringify({ code: -412, message: 'unsafe_body' }), { status: 412 });

// 实际跑双仓的轮询、派单、下载队列、回执提交与补检。只替换网络和外部工具。
function fixture(t, { notify = true, autoRead = true, autoPorter = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'triage-roundtrip-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal(fs.lstatSync(root).isSymbolicLink(), false);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dataDir = path.join(root, 'porter');
  const pulseDataDir = path.join(root, 'pulse');
  const writeRoot = path.join(root, 'write');
  fs.mkdirSync(writeRoot);
  saveConfig({ writeRoot, pulseBridge: { notifyOnBatchDone: notify } }, dataDir);
  saveSecrets({ bilibiliCookie: cookie }, dataDir);
  configurePulse(pulseDataDir, {
    github: { enabled: false },
    collectors: { bilibili: { enabled: true, autoReadOnPorterSuccess: autoRead } },
  });
  addBilibiliSource(pulseDataDir, { target: '70003', title: '演示收藏', autoPorter, triageMode: 'three_way' });
  const read = fs.readFileSync;
  let polling = false;
  const accesses = [];
  t.mock.method(fs, 'readFileSync', function(file, ...args) {
    if (polling && file === path.join(dataDir, 'secrets.json')) {
      accesses.push(file);
      throw new Error('轮询禁止读取搬运工凭据');
    }
    return read(file, ...args);
  });
  const calls = [];
  let round = 0;
  const poll = async (ids, detail = unavailable, tick = round++) => {
    const medias = ids.map((bvid) => ({
      bvid, title: video.title, upper: video.owner, duration: 120, fav_time: 1798761600,
    }));
    polling = true;
    calls.length = 0;
    const result = await runPulsePoll(pulseDataDir, {
      porterDir: dataDir, now: new Date(Date.UTC(2027, 0, 1, tick)), sleepImpl: async () => {}, detailDelayMs: 0,
      fetchImpl: async (url, opts) => {
        const parsed = new URL(url);
        calls.push({ path: parsed.pathname, opts });
        if (parsed.pathname === '/x/v3/fav/resource/list') {
          return response({ info: { media_count: medias.length }, medias });
        }
        return detail(parsed);
      },
    });
    polling = false;
    assert.deepEqual(accesses, []);
    for (const { opts } of calls) {
      assert.equal(opts.credentials, 'omit');
      assert.equal(new Headers(opts.headers).has('cookie'), false);
    }
    assert.equal(result.ok, true, result.summary);
    assert.doesNotMatch(JSON.stringify([result, readState(pulseDataDir)]), /fixture_token_only|fixture_component|unsafe_body|private_field/);
    return result;
  };
  const degraded = async () => {
    assert.equal((await poll([])).addedCount, 0);
    const result = await poll([bv]);
    assert.equal(result.stats.autoPorterQueued, 1, JSON.stringify(result.warnings));
    const [msg] = result.addedMessages;
    assert.equal(msg.meta.triageDegraded, true);
    assert.equal(readState(pulseDataDir).pendingTriageReconcile[msg.dedupeKey].messageId, msg.id);
    const [{ payload }] = drainInboxRequests({ dataDir });
    assert.equal(payload.triageDegraded, true);
    assert.equal(payload.ownerMid, mid);
    assert.equal(payload.pulseMessageId, msg.id);
    assert.equal(payload.pulseDedupeKey, msg.dedupeKey);
    return msg;
  };
  const porterCalls = [];
  const batch = {
    dataDir, pulseDataDir, skipDelay: true, getFreeSpaceBytes: () => 500 * 1024 ** 3,
    fetchImpl: async (url, opts) => {
      porterCalls.push(url);
      assert.equal(opts.headers.Cookie, cookie);
      return response(video);
    },
    toolsOverride: { bbdown: { available: true, path: 'fixture' } },
    probeImpl: async () => ({ resolution: '1920x1080' }),
    execToolImpl: async (_, _args, { cwd }) => {
      fs.writeFileSync(path.join(cwd, `演示.${bv}.10001.mp4`), Buffer.alloc(4096, 1));
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { dataDir, pulseDataDir, poll, calls, degraded, batch, porterCalls };
}

for (const notify of [true, false]) {
  for (const [fail, autoRead] of [[false, true], [false, false], [true, true], [true, false]]) {
    test(`双仓 412 → ${notify ? '通知' : '静默'}${fail ? '失败' : '成功'} → 单次补卡，自动已读 ${autoRead}`, async (t) => {
      const f = fixture(t, { notify, autoRead });
      const msg = await f.degraded();
      const { pulseDataDir, dataDir } = f;
      assert.equal((await consumeInbox(f.batch)).ingested, 1);
      assert.equal(drainInboxRequests(f).length, 0);
      assert.deepEqual(readJobs(dataDir).items[0].detectedSeason, detected);
      if (fail) f.batch.execToolImpl = async () => { throw new Error('模拟下载失败'); };
      const result = await runQueueBatch(f.batch);
      assert.deepEqual(f.porterCalls, [`https://api.bilibili.com/x/web-interface/view?bvid=${bv}`]);
      const items = fail ? 'failedItems' : 'succeededItems';
      const item = result[items][0];
      assert.deepEqual(item.detectedSeason, detected);
      const original = getMessageById(pulseDataDir, msg.id);
      assert.equal(original.read, !fail && autoRead);
      assert.deepEqual(original.meta.detectedSeason, detected);
      const receipts = listMessages(pulseDataDir).messages.filter((m) => m.source === 'porter');
      assert.equal(receipts.length, Number(notify));
      if (notify) {
        assert.deepEqual(receipts[0].meta[items][0].detectedSeason, detected);
        assert.equal(receipts[0].read, !fail && autoRead);
      } else if (!autoRead && !fail) {
        configurePulse(pulseDataDir, { collectors: { bilibili: { autoReadOnPorterSuccess: true } } });
        assert.ok(original.meta.porterAppliedKey);
        const replay = reconcilePulseReadState({
          dedupeKey: original.meta.porterAppliedKey, succeededItems: [item],
        }, f);
        assert.equal(replay.reason, 'duplicate');
        assert.equal(getMessageById(pulseDataDir, msg.id).read, false);
      }
      const next = await f.poll([bv]);
      assert.deepEqual(f.calls.map((c) => c.path), ['/x/v3/fav/resource/list']);
      assert.equal(next.addedCount, 1, JSON.stringify(next.warnings));
      const [card] = next.addedMessages;
      assert.equal(card.dedupeKey, 'bili-upgrade:123');
      assert.equal(card.meta.originalMessageId, msg.id);
      assert.equal(card.meta.triageFollowup, true);
      assert.equal(card.meta.triageVia, 'porter');
      assert.equal(card.meta.upgradePrompted, true);
      assert.equal(card.meta.autoPorter, false);
      assert.equal(card.meta.autoLearn, false);
      assert.equal(card.read, false);
      assert.equal((await f.poll([bv])).addedCount, 0);
      assert.equal(readState(pulseDataDir).pendingTriageReconcile[msg.dedupeKey], undefined);
      assert.equal(drainInboxRequests(f).length, 0);
      assert.equal(readJobs(dataDir).items.length, 1);
      const all = listMessages(pulseDataDir);
      assert.equal(all.messages.filter((m) => m.meta?.triageFollowup).length, 1);
      assert.equal(readUnreadSummary(pulseDataDir).unreadCount, all.counts.unread);
      assert.doesNotMatch(JSON.stringify([all, result]), /fixture_token_only|fixture_component|private_field|unsafe_body/);
      if (!fail) assert.ok(fs.existsSync(result.archivedPaths[0]));
    });
  }
}

test('首次消费前切到含原卡副本的 B，拒领拒投且不读凭据，切回 A 只回流一次', async (t) => {
  const f = fixture(t);
  const msg = await f.degraded();
  const [{ filePath }] = drainInboxRequests(f);
  const original = fs.readFileSync(filePath);
  const mailbox = createHash('sha256').update(normalizePathKey(f.pulseDataDir)).digest('hex').slice(0, 16);
  const foreign = path.join(path.dirname(f.pulseDataDir), 'pulse-B');
  fs.mkdirSync(foreign);
  const copy = path.join(foreign, 'messages.jsonl');
  fs.writeFileSync(copy, JSON.stringify(msg) + '\n');
  const before = fs.readFileSync(copy);
  const read = fs.readFileSync;
  let secretReads = 0;
  const guard = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === path.join(f.dataDir, 'secrets.json')) secretReads++;
    return read(file, ...args);
  });
  for (const bytes of [500 * 1024 ** 3, 0]) {
    const blocked = await runQueueBatch({ ...f.batch, pulseDataDir: foreign, getFreeSpaceBytes: () => bytes });
    assert.equal(blocked.inbox.ingested, 0);
    assert.equal(blocked.inbox.processedRequests, 0);
    assert.equal(blocked.pausedReason, 'pulse_mailbox_mismatch');
    assert.equal(blocked.pulseReceipt, null);
    assert.equal(blocked.diskAlert, null);
    assert.equal(secretReads, 0);
    assert.deepEqual(f.porterCalls, []);
    assert.deepEqual(readJobs(f.dataDir).items, []);
    assert.deepEqual(fs.readFileSync(filePath), original);
    assert.deepEqual(fs.readFileSync(copy), before);
    assert.doesNotMatch(JSON.stringify(blocked.inbox.errors), /BV1Test00Abc|示例合集|演示视频/);
  }
  guard.mock.restore();
  assert.equal(JSON.parse(original).pulseMailbox, mailbox);
  const normal = path.join(path.dirname(f.pulseDataDir), process.platform === 'win32' ? 'PULSE' : 'pulse') + path.sep + '.';
  const accepted = await runQueueBatch({ ...f.batch, pulseDataDir: normal });
  assert.equal(accepted.done, 1);
  assert.equal(readJobs(f.dataDir).items[0].pulseMailbox, mailbox);
  assert.deepEqual(getMessageById(f.pulseDataDir, msg.id).meta.detectedSeason, detected);
  assert.equal((await f.poll([bv])).addedCount, 1);
  assert.equal((await f.poll([bv])).addedCount, 0);
  assert.equal(f.porterCalls.length, 1);
  assert.deepEqual(fs.readFileSync(copy), before);
});

test('匿名接口先报单期，迟到的回执仅唤醒一次', async (t) => {
  const f = fixture(t);
  const msg = await f.degraded();
  await f.poll([bv], (url) => url.pathname.includes('seasons_series_list')
    ? response({ items_lists: { seasons_list: [], series_list: [] } })
    : response({ View: { ...video, ugc_season: null } }));
  assert.equal(getMessageById(f.pulseDataDir, msg.id).meta.triageResolution, 'single_download');
  assert.equal((await runQueueBatch(f.batch)).done, 1);
  assert.equal((await f.poll([bv])).addedMessages[0].meta.triageVia, 'porter');
  assert.equal((await f.poll([bv])).addedCount, 0);
});

test('下载后低空间保留暂存，14 天过窗的迟到回执不重下、不迁移、不补卡', async (t) => {
  const f = fixture(t);
  const msg = await f.degraded();
  const download = f.batch.execToolImpl;
  let downloads = 0;
  f.batch.execToolImpl = async (...args) => {
    downloads++;
    return download(...args);
  };
  const paused = await runQueueBatch({ ...f.batch, getFreeSpaceBytes: () => downloads ? 0 : 500 * 1024 ** 3 });
  assert.equal(paused.pausedReason, 'all_disks_low');
  const [job] = readJobs(f.dataDir).items;
  assert.equal(job.status, 'pending');
  assert.deepEqual(job.detectedSeason, detected);
  assert.equal(job.stagingDir, path.join(f.dataDir, 'staging', job.id));
  assert.equal((await f.poll([bv], unavailable, 337)).addedCount, 0);
  assert.equal(readState(f.pulseDataDir).pendingTriageReconcile[msg.dedupeKey], undefined);
  const resumed = await runQueueBatch(f.batch);
  assert.equal(resumed.done, 1);
  assert.equal(downloads, 1);
  assert.deepEqual(getMessageById(f.pulseDataDir, msg.id).meta.detectedSeason, detected);
  assert.equal((await f.poll([bv], unavailable, 338)).addedCount, 0);
  assert.equal((await runQueueBatch(f.batch)).processed, 0);
  assert.equal(f.porterCalls.length, 1);
  assert.equal(downloads, 1);
  assert.ok(fs.existsSync(resumed.archivedPaths[0]));
  assert.equal(readJobs(f.dataDir).items[0].targetSubdir, job.targetSubdir);
  assert.equal(drainInboxRequests(f).length, 0);
});

test('同号 season 和 series 候选独立，旧版列表确认后仍须审批再展开', async (t) => {
  const f = fixture(t, { autoPorter: false });
  const { pulseDataDir, dataDir } = f;
  await f.poll([]);
  const result = await f.poll([bv, other], (url) => {
    if (url.pathname.includes('seasons_series_list')) {
      return response({ items_lists: {
        seasons_list: [], series_list: [{ meta: { series_id: 123, name: '旧列表', mid, total: 3 }, archives: [{ bvid: other }] }],
      } });
    }
    const bvid = url.searchParams.get('bvid');
    return response({ View: { ...video, bvid, ugc_season: bvid === bv ? season : null } });
  });
  const candidates = readState(pulseDataDir).bilibiliUpgradeCandidates;
  const seriesKey = `series:${mid}:123`;
  assert.ok(candidates['123'] && candidates[seriesKey], JSON.stringify(result.warnings));
  assert.notEqual(candidates['123'].messageId, candidates[seriesKey].messageId);
  const parent = candidates[seriesKey].messageId;
  const promoted = upgradeBilibiliSeries(pulseDataDir, {
    messageId: parent, seasonId: '123', backfillHistory: true, porterDir: dataDir,
  });
  assert.equal(promoted.source.kind, 'series');
  assert.equal(promoted.backfill.dispatched, true);
  assert.equal(readState(pulseDataDir).bilibiliUpgradeCandidates['123'].status, 'pending');
  const [{ payload }] = drainInboxRequests(f);
  assert.equal(payload.autoApprove, false);
  assert.equal(payload.dedupeKey, `bilibili:series:${mid}:123`);
  assert.equal(payload.ownerMid, mid);
  assert.equal((await consumeInbox(f.batch)).backfillQueued, 1);
  assert.equal(readJobs(dataDir).items[0].status, 'awaiting_approval');
  assert.deepEqual(f.porterCalls, []);
  await approveJobs({ dataDir, all: true });
  const expanded = await runQueueBatch({ ...f.batch, maxJobs: 1, fetchImpl: async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/x/series/archives');
    assert.equal(parsed.searchParams.get('mid'), mid);
    assert.equal(parsed.searchParams.get('series_id'), '123');
    return response({ archives: [{ ...video, bvid: other, ugc_season: null }] });
  } });
  assert.equal(expanded.results[0].status, 'expanded');
  const children = readJobs(dataDir).items.filter((job) => job.parentPulseMessageId === parent);
  assert.equal(children.length, 1);
  assert.equal(children[0].bvid, other);
  assert.equal(children[0].detectedSeason, undefined);
});

test('双端契约拒绝错绑、矛盾、同号多卡和敏感内容', () => {
  const id = 'pls-roundtrip';
  const dedupeKey = 'bili:src:' + bv;
  const meta = { bvid: bv, ownerMid: mid, sourceId: 'src', triageDegraded: true, triageRoute: 'single_download' };
  const source = { id, kind: 'signal', source: 'bilibili', dedupeKey, meta, read: false };
  const item = {
    bvid: bv, pulseMessageId: id, pulseSourceId: 'src', pulseDedupeKey: dedupeKey,
    triageDegraded: true, detectedSeason: detected,
  };
  for (const mod of [pulse, porter]) {
    const apply = (items, messages = [source]) => {
      const rows = structuredClone(messages);
      mod.reconcilePorterMessagesInMemory(rows, { succeededItems: items }, { explicitSecrets: ['fake_secret'] });
      return rows;
    };
    assert.deepEqual(apply([item])[0].meta.detectedSeason, detected);
    const otherSource = {
      ...source, id: 'other', dedupeKey: 'bili:other:' + bv, meta: { ...meta, sourceId: 'other' },
    };
    const strict = apply([item], [source, otherSource]);
    assert.ok(strict[0].read);
    assert.deepEqual(strict[1], otherSource);
    const legacy = apply([{ bvid: bv, pulseMessageId: id }], [source, otherSource]);
    assert.ok(legacy.every((m) => m.read && !m.meta.detectedSeason));
    for (const patch of [
      { bvid: other }, { pulseMessageId: 'unknown' }, { parentPulseMessageId: 'parent' },
      { pulseSourceId: 'other' }, { pulseDedupeKey: 'bili:other:' + bv }, { dedupeKey: 'bilibili:video:' + other },
      { pulseMessageId: '', sourceMessageId: id }, { sourceUrl: 'https://www.bilibili.com/video/' + other },
    ]) assert.deepEqual(apply([{ ...item, ...patch }]), [source]);
    for (const patch of [
      { mid: '1' }, { epCount: 0 }, { seasonId: '12/3' }, { seasonTitle: '../escape' },
      { seasonTitle: 'fake_secret' }, { seasonTitle: 'Token=fixture' },
    ]) assert.equal(apply([{ ...item, detectedSeason: { ...detected, ...patch } }])[0].meta.detectedSeason, undefined);
    for (const messages of [
      [source, source], [{ ...source, archived: true }], [{ ...source, meta: { ...meta, sourceId: 'other' } }],
      [source, { ...source, id: 'duplicate' }], [{ ...source, url: 'https://www.bilibili.com/video/' + other }],
      [{ ...source, role: 'user' }], [{ ...source, role: 'assistant' }],
      [{ ...source, meta: { ...meta, ownerMid: [mid] } }], [{ ...source, meta: { ...meta, ownerMid: '1' } }],
    ]) {
      assert.deepEqual(apply([item], messages), messages);
    }
    const conflict = { ...item, detectedSeason: { ...detected, seasonId: '456' } };
    assert.equal(apply([item, conflict])[0].meta.detectedSeason, undefined);
  }
});
