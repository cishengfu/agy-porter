import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as pulse from '../../agy-pulse/lib/porter-reconcile.mjs';
import * as porter from '../lib/pulse-reconcile.mjs';
import { pushPulseReceipt, reconcilePulseReadState } from '../lib/pulse-bridge.mjs';
import {
  appendMessage,
  getMessageById,
  ingestPorterBatchResult,
  readUnreadSummary,
  updateMessage,
} from '../../agy-pulse/lib/store.mjs';

const [A, B, C, D] = ['A', 'B', 'C', 'D'].map((letter) => `BV1Series00${letter}`);
const ts = '2026-12-01T08:00:00Z';
const later = '2026-12-01T09:00:00Z';
const episode = (bvid) => ({ bvid, jobId: `job-${bvid}`, pulseMessageId: 'shared', pulseDedupeKey: 'season' });

function receipt(id, meta, time = ts) {
  return {
    id, ts: time, kind: 'signal', source: 'porter', read: false,
    dedupeKey: `porter:batch:${id}`,
    meta: { category: 'porter-receipt', receiptVersion: 2, ...meta },
  };
}

test('搬运工副本与信使 v2 真源字节、SHA-256 一致', () => {
  const source = fs.readFileSync(new URL('../../agy-pulse/lib/porter-reconcile.mjs', import.meta.url));
  const copy = fs.readFileSync(new URL('../lib/pulse-reconcile.mjs', import.meta.url));
  const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha256(copy), sha256(source));
  assert.ok(copy.equals(source));
  assert.equal(pulse.PORTER_RECEIPT_CONTRACT_VERSION, 2);
  assert.equal(porter.PORTER_RECEIPT_CONTRACT_VERSION, 2);
});

for (const [endpoint, api] of [['信使', pulse], ['搬运工', porter]]) {
  const reconcile = api.reconcilePorterMessagesInMemory;

  test(`${endpoint} · 共父 A 成、B/C 败，重试 B 只推进一集，C 成后才结清并尊重手标未读`, () => {
    const source = { id: 'shared', kind: 'signal', source: 'bilibili', read: false, meta: { bvid: C } };
    const first = reconcile([source], {
      succeededItems: [episode(A)],
      failedItems: [episode(B), episode(C)],
    });
    assert.equal(first.receiptRead, false);
    assert.equal(source.read, false);
    const failure = receipt('partial', first.receiptMetaPatch);
    const messages = [source, failure];
    const untouched = structuredClone(messages);
    assert.equal(reconcile(messages, { succeededItems: [{ bvid: D }] }).changed, false);
    assert.deepEqual(messages, untouched, '无关成功不能借同一张回执里的 A 抵消失败');
    const retry = reconcile(messages, {
      succeededItems: [episode(B)],
      failedItems: [episode(C)],
    });
    assert.deepEqual(retry.progressedFailureReceiptIds, ['partial']);
    assert.deepEqual(retry.resolvedFailureReceiptIds, []);
    assert.deepEqual(failure.meta.failedItems.map((item) => !!item.resolved), [true, false]);
    assert.equal(source.read, false);
    assert.equal(failure.read, false);
    assert.equal(failure.meta.reconciledAt, undefined);

    const final = reconcile(messages, { succeededItems: [{ bvid: C, jobId: 'new-job' }] }, { nowIso: later });
    assert.deepEqual(final.markedSourceMessageIds, ['shared']);
    assert.deepEqual(final.resolvedFailureReceiptIds, ['partial']);
    assert.equal(failure.read, true);
    assert.equal(failure.meta.reconciledAt, later);
    failure.read = false;
    const manual = structuredClone(failure);
    const repeated = reconcile(messages, { succeededItems: [episode(B), episode(C), episode(D)] });
    assert.equal(repeated.changed, false);
    assert.deepEqual(failure, manual);
  });

  test(`${endpoint} · 新父卡字段只追溯，旧共父跨回执不串账，明确 BV 冲突优先于其他同键`, () => {
    const parent = { id: 'parent', kind: 'signal', source: 'bilibili', read: false };
    const shared = { jobId: 'same-job', dedupeKey: 'same-key', sourceUrl: 'https://example.invalid/list' };
    const b = receipt('b', { failedItems: [episode(B)] });
    const c = receipt('c', { failedItems: [{ ...episode(C), ...shared }], resolvedFailedKeys: ['msg:shared'] });
    const result = reconcile([parent, b, c], {
      succeededItems: [{ bvid: B, parentPulseMessageId: 'parent', ...shared }],
    });
    assert.deepEqual(result.resolvedFailureReceiptIds, ['b']);
    assert.equal(c.read, false);
    assert.equal(parent.read, false);
    const detail = result.receiptMetaPatch.succeededItems[0];
    assert.equal(detail.parentPulseMessageId, 'parent');
    assert.equal(detail.pulseMessageId, undefined);
    assert.ok(!api.extractItemIdentityKeys(detail).includes('msg:parent'));
  });

  test(`${endpoint} · 只采信后续其他 v2 回执，过滤同批成败和待审冲突`, () => {
    const old = receipt('old', { failedItems: [episode(A), episode(B), episode(C), episode(D)] });
    const earlier = receipt('before', { succeededItems: [episode(A)] }, '2026-12-01T07:00:00Z');
    const conflict = receipt('conflict', { succeededItems: [episode(B)], failedItems: [episode(B)] }, later);
    const stale = receipt('legacy', { receiptVersion: 1, succeededItems: [episode(B)] }, later);
    const good = receipt('other', { succeededItems: [episode(C)] }, later);
    const current = {
      succeededItems: [episode(A), episode(B), episode(D)],
      failedItems: [{ bvid: A }],
      awaitingApprovalItems: [{ bvid: B }],
    };
    const result = reconcile([old, earlier, conflict, stale, good], current);
    assert.equal(result.receiptRead, false);
    assert.deepEqual(result.progressedFailureReceiptIds, ['old']);
    assert.deepEqual(old.meta.failedItems.map((item) => !!item.resolved), [false, false, true, true]);
    assert.equal(conflict.read, false);
    const next = reconcile([old, earlier, conflict, stale, good], { succeededItems: [episode(D)] });
    assert.equal(next.changed, false, '较早、同批冲突或非 v2 的成功仍不能计入进度');
  });

  test(`${endpoint} · 旧文字、平铺键、非 v2、明细不完整和无精确标识一律保留未读`, () => {
    const title = '示例长标题：第一集';
    const text = receipt('text', { receiptVersion: undefined });
    text.body = `- ❌ ${title}：失败 ${B}`;
    const messages = [
      text,
      receipt('flat', { failedBvids: [B], failedSourceMessageIds: ['shared'] }),
      receipt('old', { receiptVersion: 1, failedItems: [episode(B)] }),
      receipt('missing', { receiptVersion: undefined, failedItems: [episode(B)] }),
      receipt('string', { failedItems: [B] }),
      receipt('title', { failedItems: [{ title }] }),
      receipt('partial', { failedCount: 2, failedItems: [episode(B)] }),
      receipt('bad', { failedItems: [episode(B), null] }),
      receipt('parent', { failedItems: [{ pulseMessageId: 'shared' }] }),
    ];
    const before = structuredClone(messages);
    const result = reconcile(messages, { succeededItems: [{ ...episode(B), title }] });
    assert.equal(result.changed, false);
    assert.deepEqual(messages, before);
  });

  test(`${endpoint} · 明细上限保留真实失败总数，100 项可结清、101 项不误销`, () => {
    const jobs = Array.from({ length: 101 }, (_, i) => ({ jobId: `job-${i}` }));
    const full = receipt('full', reconcile([], { failedItems: jobs.slice(0, 100) }).receiptMetaPatch);
    const cut = receipt('cut', reconcile([], { failedItems: jobs }).receiptMetaPatch);
    assert.equal(cut.meta.failedCount, 101);
    assert.equal(cut.meta.failedItems.length, 100);
    assert.ok(!('failedBvids' in cut.meta));
    const result = reconcile([full, cut], { succeededItems: jobs });
    assert.deepEqual(result.resolvedFailureReceiptIds, ['full']);
    assert.equal(cut.read, false);
  });

  test(`${endpoint} · 脱敏参数在本端生效，明细不含标题、写入根或被遮罩的身份键`, () => {
    const marker = 'fictional-sensitive-value';
    const options = api === pulse ? { apiKey: marker } : { explicitSecrets: [marker] };
    const item = { bvid: A, jobId: marker, title: 'local title', resolvedWriteRoot: 'local-root', errorCode: marker };
    const { failedItems } = reconcile([], { failedItems: [item] }, options).receiptMetaPatch;
    assert.equal(failedItems[0].bvid, A);
    assert.equal(failedItems[0].jobId, undefined);
    assert.equal(failedItems[0].title, undefined);
    assert.equal(failedItems[0].resolvedWriteRoot, undefined);
    assert.ok(!JSON.stringify(failedItems).includes(marker));
  });
}

function makePulseDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-reconcile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('双端交替写回 · 共父 A 成，次批只重试 B，C 源卡和旧回执一起留未读', (t) => {
  const dir = makePulseDir(t);
  appendMessage(dir, { id: 'shared', source: 'bilibili', meta: { bvid: C }, ts });
  const first = pushPulseReceipt({
    dedupeKey: 'porter:batch:abc',
    succeededItems: [episode(A)],
    failedItems: [episode(B), episode(C)],
  }, { pulseDataDir: dir, now: new Date(ts) });
  assert.equal(first.delivered, true);
  assert.equal(first.read, false);
  const retry = ingestPorterBatchResult(dir, {
    receipt: { dedupeKey: 'porter:batch:b-only' },
    succeededItems: [episode(B)],
  }, { now: new Date(later) });
  assert.deepEqual(retry.progressedFailureReceiptIds, [first.id]);
  assert.deepEqual(retry.resolvedFailureReceiptIds, []);
  const mid = getMessageById(dir, first.id);
  assert.equal(mid.read, false);
  assert.deepEqual(mid.meta.failedItems.map((item) => !!item.resolved), [true, false]);
  assert.deepEqual(readUnreadSummary(dir).unreadIds.sort(), ['shared', first.id].sort());

  const done = pushPulseReceipt({
    dedupeKey: 'porter:batch:c-only', succeededItems: [episode(C)],
  }, { pulseDataDir: dir, now: new Date('2026-12-01T10:00:00Z') });
  assert.deepEqual(done.resolvedFailureReceiptIds, [first.id]);
  assert.equal(readUnreadSummary(dir).unreadCount, 0);
  const settled = updateMessage(dir, first.id, { read: false });
  assert.ok(settled.meta.reconciledAt);
  ingestPorterBatchResult(dir, { succeededItems: [episode(D)] });
  assert.deepEqual(getMessageById(dir, first.id), settled);
  assert.deepEqual(readUnreadSummary(dir).unreadIds, [first.id]);
});

for (const route of ['信使', '搬运工', '搬运工关闭批次通知']) {
  test(`${route} · 同键重放保留用户手标未读，主文件与未读缓存都不变`, (t) => {
    const dir = makePulseDir(t);
    const source = appendMessage(dir, { source: 'bilibili', meta: { bvid: B } }).message;
    const dedupeKey = 'porter:batch:replay';
    const succeededItems = [{ bvid: B, pulseMessageId: source.id }];
    const deliver = () => {
      if (route === '信使') return ingestPorterBatchResult(dir, { receipt: { dedupeKey }, succeededItems });
      const submit = route === '搬运工' ? pushPulseReceipt : reconcilePulseReadState;
      return submit({ dedupeKey, succeededItems }, { pulseDataDir: dir });
    };
    const first = deliver();
    assert.deepEqual(first.markedSourceMessageIds, [source.id]);
    assert.equal(readUnreadSummary(dir).unreadCount, 0);
    updateMessage(dir, source.id, { read: false });
    const snapshot = () => ['messages.jsonl', 'unread-summary.json'].map((file) =>
      fs.readFileSync(path.join(dir, file), 'utf8'));
    const before = snapshot();
    const replay = deliver();
    assert.deepEqual(replay.markedSourceMessageIds, []);
    if (route === '信使') {
      assert.equal(first.receiptInserted, true);
      assert.equal(replay.receiptInserted, false);
      assert.equal(replay.changed, false);
    } else {
      assert.equal(replay.reason, 'duplicate');
      assert.equal(replay.reconciled, false);
    }
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(readUnreadSummary(dir).unreadIds, [source.id]);
  });
}
