import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { adoptExistingRoots, parseBilibiliFilename } from '../lib/adopt.mjs';
import { parseBilibiliInput } from '../lib/adapters/bilibili.mjs';
import { dropInboxRequest } from '../lib/pulse-bridge.mjs';
import {
  assertSafeDirPath,
  assertWithinRoot,
  redactSecrets,
  sanitizeFilename,
  sanitizeRelativeSubdir,
} from '../lib/redact.mjs';
import {
  addSourceRule,
  approveJobs,
  cancelJobs,
  consumeInbox,
  enqueueInput,
  getQueueOverview,
  moveFileSafely,
  recoverStaleJobs,
  removeSourceRule,
  retryFailedJobs,
  runQueueBatch,
} from '../lib/queue.mjs';
import { ensureStore, getPublicConfig, readAdopted, readJobs, saveConfig, saveSecrets } from '../lib/store.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('文件名解析与 BVID 大小写敏感保持正确', () => {
  const p1 = parseBilibiliFilename('【STN快报第8.5季01】任天堂史上第一个零分作品诞生了.BV184DQBWEFh.37443078478.mp4');
  assert.equal(p1.bvid, 'BV184DQBWEFh');
  assert.equal(p1.cid, '37443078478');
  assert.match(p1.titleHint, /STN快报/);

  const p2 = parseBilibiliFilename('01.【僵毁TV】平均B42多人模式体验be_like_.bv1UePPznEkF.36439458200.mp4');
  assert.equal(p2.bvid, 'BV1UePPznEkF');
  assert.equal(p2.cid, '36439458200');

  assert.equal(parseBilibiliFilename('普通电影.mp4'), null);
});

test('安全净化与路径逃逸拦截生效', () => {
  assert.equal(sanitizeFilename('CON'), '_CON');
  assert.equal(sanitizeFilename('a<b>c:d/e?f... '), 'a_b_c_d_e_f');
  assert.throws(() => sanitizeRelativeSubdir('../escape'), /路径穿越/);
  assert.throws(() => sanitizeRelativeSubdir('C:\\Windows\\System32'), /绝对路径/);
  assert.throws(() => assertSafeDirPath('\\\\?\\C:\\bad'), /完整绝对路径/);
  assert.throws(() => assertSafeDirPath('C:relative'), /完整绝对路径/);

  const root = makeTempDir('agy-porter-root-');
  try {
    assert.throws(() => assertWithinRoot(root, path.join(root, '..', 'outside.mp4')), /越界/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  const leaked = redactSecrets('Cookie: SESSDATA=abc123456789; bili_jct=xyz987654321; secret=myUltraSecretVal', [
    'myUltraSecretVal',
  ]);
  assert.ok(!leaked.includes('abc123456789'));
  assert.ok(!leaked.includes('myUltraSecretVal'));
});

test('B 站多形态输入解析（单视频/合集/列表/收藏夹/UP主关键词/拦截非法域名）', () => {
  assert.equal(parseBilibiliInput('BV184DQBWEFh').kind, 'video');
  assert.equal(parseBilibiliInput('https://www.bilibili.com/video/BV184DQBWEFh?p=2').pageNum, 2);
  assert.equal(parseBilibiliInput('https://space.bilibili.com/12345/lists/67890?type=season').kind, 'season');
  assert.equal(parseBilibiliInput('https://space.bilibili.com/12345/lists/67890?type=series').kind, 'series');
  assert.equal(parseBilibiliInput('ml998877').kind, 'fav');
  assert.equal(parseBilibiliInput('up:12345:新番推荐').keyword, '新番推荐');
  assert.equal(parseBilibiliInput('https://evil.example.com/video/BV184DQBWEFh'), null);
  assert.equal(parseBilibiliInput('https://user:pass@www.bilibili.com/video/BV184DQBWEFh'), null);
});

test('new-only 按源首次静默、只排新增，预览不消耗基线，补缺仍见老集', async (t) => {
  const dataDir = makeTempDir('porter-new-only-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const archives = ['BV1Alpha0001', 'BV1Alpha0002', 'BV1Alpha0003', 'BV1Alpha0004'].map((bvid) => ({ bvid }));
  const sync = (extra) => enqueueInput({
    input: 'season:1001:2002', mode: 'new-only', dataDir, pulseDataDir: path.join(dataDir, 'pulse'),
    fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ code: 0, data: { archives } }) }),
    ...extra,
  });
  assert.equal((await sync({ dryRun: true })).queued, 0);
  archives.push({ bvid: 'BV1Alpha0005' });
  assert.equal((await sync()).queued, 0);
  assert.equal(readJobs(dataDir).items.length, 0);
  archives.push({ bvid: 'BV1Alpha0006' });
  assert.equal((await sync({ dryRun: true })).queued, 1);
  assert.equal((await sync({ input: 'season:1001:3003' })).queued, 0);
  assert.deepEqual((await sync()).jobs.map((j) => j.bvid), ['BV1Alpha0006']);
  assert.equal((await sync()).queued, 0);
  assert.equal((await sync({ mode: 'fill-missing' })).queued, 5);
});

test('等长大文件的首尾采样均参与冲突判定，冲突保留两件，相同内容可去重', (t) => {
  const root = makeTempDir('porter-sample-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'pending.mp4');
  const dst = path.join(root, 'archived.mp4');
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 17);
  fs.writeFileSync(dst, bytes);
  for (const offset of [0, bytes.length - 1]) {
    const different = Buffer.from(bytes);
    different[offset]++;
    fs.writeFileSync(src, different);
    assert.throws(() => moveFileSafely(src, dst), { code: 'FILE_CONFLICT' });
    assert.deepEqual(fs.readFileSync(src), different);
    assert.deepEqual(fs.readFileSync(dst), bytes);
  }
  fs.writeFileSync(src, bytes);
  assert.equal(moveFileSafely(src, dst).alreadyPresent, true);
  assert.equal(fs.existsSync(src), false);
});

test('双盘只读存量认领防重下 + 全流程搬运归档 + 信使双向桥接', async () => {
  const base = makeTempDir('agy-porter-e2e-');
  const dataDir = path.join(base, 'porter-home');
  const pulseDir = path.join(base, 'pulse-home');
  const diskF = path.join(base, 'diskF');
  const diskG = path.join(base, 'diskG');
  fs.mkdirSync(pulseDir, { recursive: true });

  const realPulseMessages = path.join(os.homedir(), '.agy-pulse', 'messages.jsonl');
  const beforeRealPulse = fs.statSync(realPulseMessages, { throwIfNoEntry: false });

  const existDir = path.join(diskF, 'B站 - up主合集', 'STN工作室', 'STN快报', 'SE08.5');
  fs.mkdirSync(existDir, { recursive: true });
  const existingVideo = path.join(existDir, '【STN快报第8.5季01】老视频.BV184DQBWEFh.37443078478.mp4');
  const existingXml = path.join(existDir, '【STN快报第8.5季01】老视频.BV184DQBWEFh.37443078478.xml');
  fs.writeFileSync(existingVideo, Buffer.alloc(4096, 1));
  fs.writeFileSync(existingXml, '<i/>', 'utf8');

  try {
    ensureStore(dataDir);
    saveConfig(
      {
        scanRoots: [diskF, diskG],
        writeRoot: diskG,
        writeSidecarIndex: true,
        bilibili: { rateLimitMs: 500 },
      },
      dataDir
    );
    saveSecrets({ bilibiliCookie: 'SESSDATA=supersecretcookie123' }, dataDir);
    const pub = getPublicConfig(dataDir);
    assert.equal(pub.credentials.hasBilibiliCookie, true);
    assert.ok(!JSON.stringify(pub).includes('supersecretcookie123'));

    // 1. 只读存量认领
    const adoptRes = await adoptExistingRoots({ dataDir });
    assert.equal(adoptRes.uniqueVideos, 1);
    assert.equal(adoptRes.danmakuMatched, 1);
    assert.ok(fs.existsSync(existingVideo)); // 严禁改动老文件

    // 2. 模拟 B 站合集包含 1 条老视频 + 1 条新视频，验证自动跳过老视频仅入队新视频
    const mockFetch = async (url) => {
      if (url.includes('seasons_archives_list')) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              code: 0,
              data: {
                meta: { name: 'STN快报' },
                page: { total: 2 },
                archives: [
                  { bvid: 'BV184DQBWEFh', title: '【STN快报第8.5季01】老视频', pubdate: 1700000000 },
                  { bvid: 'BV1Q5dZBWEeD', title: '【STN快报第8.5季02】新视频', pubdate: 1700086400 },
                ],
              },
            });
          },
        };
      }
      if (url.includes('web-interface/view')) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              code: 0,
              data: {
                bvid: 'BV1M9ZFB8ESA',
                cid: 37847500018,
                title: '【STN快报第8.5季03】信使派单视频',
                owner: { name: 'STN工作室' },
                pubdate: 1700172800,
              },
            });
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const enq = await enqueueInput({
      input: 'https://space.bilibili.com/1001/lists/2002?type=season',
      targetSubdir: 'B站 - up主合集/STN工作室/STN快报/SE08.5',
      dataDir,
      pulseDataDir: pulseDir,
      fetchImpl: mockFetch,
    });
    assert.equal(enq.skippedAdopted, 1);
    assert.equal(enq.queued, 1);
    assert.equal(enq.jobs[0].bvid, 'BV1Q5dZBWEeD');

    // 3. 模拟哈基信使投递派单到 inbox（带人工放行标记），严格隔离到临时 pulseDir
    dropInboxRequest(
      {
        input: 'https://www.bilibili.com/video/BV1M9ZFB8ESA',
        targetSubdir: 'B站 - up主合集/STN工作室/STN快报/SE08.5',
        autoApprove: false,
      },
      { porterDataDir: dataDir }
    );
    const inboxRes = await consumeInbox({ dataDir, pulseDataDir: pulseDir, fetchImpl: mockFetch });
    assert.equal(inboxRes.ingested, 1);
    assert.equal(getQueueOverview(dataDir).counts.awaiting_approval, 1);

    // 审批放行
    const approved = await approveJobs({ all: true, dataDir, pulseDataDir: pulseDir });
    assert.equal(approved.approved, 1);

    // 4. 模拟 BBDown 拉取最高画质（验证绝不传 -q 限制画质，默认禁强换 host，且通过临时 config-file 传递 Cookie 不暴露命令行）
    const capturedArgs = [];
    const mockExec = async (_bin, args, opts) => {
      capturedArgs.push(args);
      assert.ok(!args.includes('-q'), '严禁硬编码画质上限 -q');
      const hostIdx = args.indexOf('--force-replace-host');
      assert.ok(hostIdx >= 0 && args[hostIdx + 1] === 'false', '应禁用强制替换失效镜像 host');
      assert.ok(args.includes('--allow-pcdn'), '应允许回退 PCDN 防止 403');
      assert.ok(!args.some((a) => a.includes('supersecretcookie123')), 'Cookie 不得暴露在命令行参数中');
      const bvidMatch = /BV1[0-9A-Za-z]{9}/.exec(args[0]);
      const bvid = bvidMatch[0];
      const workDir = opts.cwd;
      fs.writeFileSync(path.join(workDir, `测试视频.${bvid}.999888777.mp4`), Buffer.alloc(8192, 7));
      fs.writeFileSync(path.join(workDir, `测试视频.${bvid}.999888777.xml`), '<i><d>danmaku</d></i>', 'utf8');
      // 模拟 BBDown -dd 自动生成的同名弹幕 .ass（应被过滤）以及真正带语言后缀的外挂字幕（应保留）
      fs.writeFileSync(path.join(workDir, `测试视频.${bvid}.999888777.ass`), '[Script Info]', 'utf8');
      fs.writeFileSync(path.join(workDir, `测试视频.${bvid}.999888777.zh-CN.ass`), '[Script Info]', 'utf8');
      return { code: 0, stdout: '8K 超高清 混流完成', stderr: '' };
    };

    const mockProbe = async () => ({
      width: 7680,
      height: 4320,
      resolution: '7680x4320',
      fps: 60,
      videoCodec: 'av1',
      audioCodec: 'flac',
      hdr: true,
      durationSec: 1200,
    });

    const batch = await runQueueBatch({
      dataDir,
      pulseDataDir: pulseDir,
      maxJobs: 5,
      skipDelay: true,
      getFreeSpaceBytes: () => 500 * 1024 ** 3,
      execToolImpl: mockExec,
      probeImpl: mockProbe,
      toolsOverride: {
        bbdown: { available: true, path: 'mock-bbdown' },
        ytdlp: { available: false, path: '' },
        ffmpeg: { available: true, path: 'mock-ffmpeg' },
        ffprobe: { available: true, path: 'mock-ffprobe' },
      },
    });

    assert.equal(batch.done, 2);
    assert.equal(batch.succeeded, 2);
    assert.equal(batch.archivedCount, 2);
    assert.equal(batch.usedFallbackCount, 0);
    assert.equal(batch.archivedPaths.length, 2);
    assert.equal(batch.failed, 0);
    assert.equal(capturedArgs.length, 2);

    // 验证扁平落盘至 G 盘 + 同名 xml + 过滤同名弹幕 ass（保留 .zh-CN.ass 外挂字幕）+ 集中索引 + 去重账本 + 信使回执
    const outDir = path.join(diskG, 'B站 - up主合集', 'STN工作室', 'STN快报', 'SE08.5');
    const outFiles = fs.readdirSync(outDir);
    assert.ok(outFiles.some((f) => f.includes('BV1Q5dZBWEeD') && f.endsWith('.mp4')));
    assert.ok(outFiles.some((f) => f.includes('BV1Q5dZBWEeD') && f.endsWith('.xml')));
    assert.ok(!outFiles.some((f) => f === '测试视频.BV1Q5dZBWEeD.999888777.ass'));
    assert.ok(outFiles.some((f) => f === '测试视频.BV1Q5dZBWEeD.999888777.zh-CN.ass'));
    assert.ok(outFiles.includes('.porter-index.json'));

    const adoptedEntries = readAdopted(dataDir).entries;
    assert.equal(Object.keys(adoptedEntries).length, 3);
    assert.equal(adoptedEntries['bilibili:video:BV1Q5dZBWEeD'].origin, 'downloaded');

    const pulseLines = fs.readFileSync(path.join(pulseDir, 'messages.jsonl'), 'utf8').trim().split(/\r?\n/);
    assert.ok(pulseLines.length >= 2, '临时 pulseDir 应同时收到待放行通知与批次入库回执');
    assert.ok(pulseLines.some((l) => /等待人工放行/.test(l)));
    assert.match(pulseLines[pulseLines.length - 1], /本批入库 2 项/);

    // 断言真实 ~/.agy-pulse/messages.jsonl 未被单测写入任何字节
    const afterRealPulse = fs.statSync(realPulseMessages, { throwIfNoEntry: false });
    assert.equal(Boolean(afterRealPulse), Boolean(beforeRealPulse));
    if (beforeRealPulse && afterRealPulse) {
      assert.equal(afterRealPulse.size, beforeRealPulse.size);
      assert.equal(afterRealPulse.mtimeMs, beforeRealPulse.mtimeMs);
    }

    // 验证订阅源增删 + 取消/重试/恢复僵尸任务
    const added = await addSourceRule(
      { input: 'https://space.bilibili.com/1001/lists/2002?type=season', label: 'STN快报' },
      dataDir
    );
    assert.equal(added.total, 1);
    const removed = await removeSourceRule(added.source.id, dataDir);
    assert.equal(removed.remaining, 0);

    // 僵尸任务恢复测试
    const jobs = readJobs(dataDir).items;
    jobs.push({ id: 'job-stale', status: 'downloading', dedupeKey: 'bilibili:video:BV1AAAAAAAAA' });
    fs.writeFileSync(path.join(dataDir, 'jobs.json'), JSON.stringify({ schemaVersion: 1, items: jobs }), 'utf8');
    const rec = await recoverStaleJobs(dataDir);
    assert.equal(rec.recovered, 1);
    const cancelled = await cancelJobs({ jobIds: ['job-stale'], dataDir });
    assert.equal(cancelled.cancelled, 1);
    const retried = await retryFailedJobs({ all: true, dataDir });
    assert.equal(retried.retried, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
