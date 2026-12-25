import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyEpisodePrefix, resolveSeriesSequencePrefix } from '../lib/naming.mjs';
import { enqueueInput, runQueueBatch } from '../lib/queue.mjs';
import { sanitizeMediaFilename } from '../lib/redact.mjs';
import { ensureStore, saveConfig } from '../lib/store.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function touchFiles(dir, names) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of names) {
    fs.writeFileSync(path.join(dir, name), Buffer.alloc(16, 1));
  }
}

test('无前缀目录与偶发数字标题不误加序号', () => {
  const base = makeTempDir('agy-porter-naming-plain-');
  try {
    const stn = path.join(base, 'STN快报', 'SE08.5');
    touchFiles(stn, [
      '【STN快报第8.5季01】任天堂史上第一个零分作品诞生了.BV184DQBWEFh.37443078478.mp4',
      '【STN快报第8.5季02】新视频.BV1Q5dZBWEeD.37443078479.mp4',
    ]);
    assert.equal(resolveSeriesSequencePrefix([base], 'STN快报/SE08.5'), '');

    const fav = path.join(base, 'B站 - 我的收藏夹');
    touchFiles(fav, [
      '01.偶然带前缀的视频.BV1AAAAAAAAA.11111111.mp4',
      '普通视频一.BV1BBBBBBBBB.22222222.mp4',
      '普通视频二.BV1CCCCCCCCC.33333333.mp4',
      '普通视频三.BV1DDDDDDDDD.44444444.mp4',
      '53颗CPU+52张显卡.BV1EEEEEEEEE.55555555.mp4',
    ]);
    assert.equal(resolveSeriesSequencePrefix([base], 'B站 - 我的收藏夹'), '');

    // 空目录与不存在目录
    assert.equal(resolveSeriesSequencePrefix([base], '不存在的系列'), '');
    assert.equal(resolveSeriesSequencePrefix([base], ''), '');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('跨盘两位点号目录续号与溢流递增', () => {
  const base = makeTempDir('agy-porter-naming-cross-');
  try {
    const diskG = path.join(base, 'diskG');
    const diskI = path.join(base, 'diskI');
    const subdir = 'B站 - up主合集/S4nya_/2.僵毁TV第二季';
    touchFiles(
      path.join(diskG, subdir),
      ['01', '02', '03', '04', '05', '06', '07'].map((n) => `${n}.【僵毁TV第二季】ep${n}.BV1PUL96PEt${n[1]}.3919505034${n[1]}.mp4`)
    );
    fs.mkdirSync(path.join(diskI, subdir), { recursive: true });

    // 主盘 01..07，备用盘空 -> 08.
    assert.equal(resolveSeriesSequencePrefix([diskG, diskI], subdir), '08.');

    // 备用盘写入 08. 后 -> 跨盘算出 09.
    touchFiles(path.join(diskI, subdir), ['08.【僵毁TV？第二季】S2E04（上）.BV1TQSMz5EdT.44772100908.mp4']);
    assert.equal(resolveSeriesSequencePrefix([diskG, diskI], subdir), '09.');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('三位下划线 / 两位下划线 / 一位无补零点号均精准续号', () => {
  const base = makeTempDir('agy-porter-naming-styles-');
  try {
    const s3 = path.join(base, 's3');
    touchFiles(s3, [
      '001_第一首.BV1AAAAAAAAA.11111111.mp4',
      '002_第二首.BV1BBBBBBBBB.22222222.mp4',
      '287_最新.BV1CCCCCCCCC.33333333.mp4',
    ]);
    assert.equal(resolveSeriesSequencePrefix([base], 's3'), '288_');

    const s2 = path.join(base, 's2');
    touchFiles(
      s2,
      Array.from({ length: 19 }, (_, i) => `${String(i + 1).padStart(2, '0')}_跑团.BV1AAAAAAAAA.11111111.mp4`)
    );
    assert.equal(resolveSeriesSequencePrefix([base], 's2'), '20_');

    const s1 = path.join(base, 's1');
    touchFiles(
      s1,
      ['1', '2', '3', '4', '5', '6', '7'].map((n) => `${n}.单期.BV1AAAAAAAAA.11111111.mp4`)
    );
    assert.equal(resolveSeriesSequencePrefix([base], 's1'), '8.');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('年份前缀不误判且不递归子目录', () => {
  const base = makeTempDir('agy-porter-naming-guard-');
  try {
    const years = path.join(base, 'years');
    touchFiles(years, [
      '2024.年度总结.BV1AAAAAAAAA.11111111.mp4',
      '2025.回顾.BV1BBBBBBBBB.22222222.mp4',
    ]);
    assert.equal(resolveSeriesSequencePrefix([base], 'years'), '');

    const parent = path.join(base, 'parent');
    touchFiles(parent, ['主合集无编号.BV1AAAAAAAAA.11111111.mp4']);
    touchFiles(path.join(parent, 'child'), [
      '01.子集一.BV1BBBBBBBBB.22222222.mp4',
      '02.子集二.BV1CCCCCCCCC.33333333.mp4',
      '03.子集三.BV1DDDDDDDDD.44444444.mp4',
    ]);
    assert.equal(resolveSeriesSequencePrefix([base], 'parent'), '');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('原符号无损保留且不重复前置序号', () => {
  const raw = '【僵毁TV？第二季】B42多人联机! (上) & 番外+特别篇-v1（完整）.BV1TQSMz5EdT.44772100908.mp4';
  const prefixed = applyEpisodePrefix(raw, '08.');
  assert.equal(prefixed, `08.${raw}`);
  const safe = sanitizeMediaFilename(prefixed, { maxLength: 180 });
  assert.equal(safe, `08.${raw}`);

  // 已有前缀绝不重复拼接
  assert.equal(applyEpisodePrefix('08.已经编号.BV1TQSMz5EdT.44772100908.mp4', '09.'), '08.已经编号.BV1TQSMz5EdT.44772100908.mp4');
  assert.equal(applyEpisodePrefix('001_已经编号.BV1TQSMz5EdT.44772100908.mp4', '002_'), '001_已经编号.BV1TQSMz5EdT.44772100908.mp4');
});

test('端到端 runQueueBatch：主盘溢流时跨盘自动续号并保留合法原符号，无前缀目录维持零前缀', async () => {
  const base = makeTempDir('agy-porter-naming-e2e-');
  const dataDir = path.join(base, 'porter-home');
  const pulseDir = path.join(base, 'pulse-home');
  const diskG = path.join(base, 'diskG');
  const diskI = path.join(base, 'diskI');
  fs.mkdirSync(pulseDir, { recursive: true });

  const numberedSubdir = 'B站 - up主合集/示例UP/2.连载第二季';
  const plainSubdir = 'B站 - up主合集/STN工作室/STN快报/SE08.5';

  touchFiles(
    path.join(diskG, numberedSubdir),
    ['01', '02', '03', '04', '05', '06', '07'].map((n) => `${n}.老集${n}.BV1OLD00000${n[1]}.100000000${n}.mp4`)
  );
  touchFiles(path.join(diskG, plainSubdir), [
    '【STN快报第8.5季01】老一期.BV1STN000001.20000000001.mp4',
    '【STN快报第8.5季02】老二期.BV1STN000002.20000000002.mp4',
  ]);

  try {
    ensureStore(dataDir);
    saveConfig(
      {
        scanRoots: [diskG, diskI],
        writeRoot: diskG,
        minFreeSpaceGb: 200,
        fallbackWriteRoots: [diskI],
        bilibili: { rateLimitMs: 0 },
      },
      dataDir
    );

    const videoMeta = {
      BV1NEW000008: {
        bvid: 'BV1NEW000008',
        cid: '30000000008',
        title: '【僵毁TV？第二季】S2E04（上）',
        owner: { name: '示例UP' },
        pubdate: 1735100000,
      },
      BV1NEW000009: {
        bvid: 'BV1NEW000009',
        cid: '30000000009',
        title: '【僵毁TV？第二季】S2E04（下）! & 彩蛋',
        owner: { name: '示例UP' },
        pubdate: 1735200000,
      },
      BV1STN000003: {
        bvid: 'BV1STN000003',
        cid: '20000000003',
        title: '【STN快报第8.5季03】新消息？',
        owner: { name: 'STN工作室' },
        pubdate: 1735300000,
      },
    };

    const mockFetch = async (url) => {
      const m = /bvid=(BV1[0-9A-Za-z]{9})/.exec(url);
      const data = m ? videoMeta[m[1]] : null;
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ code: 0, data });
        },
      };
    };

    await enqueueInput({ input: 'BV1NEW000008', targetSubdir: numberedSubdir, dataDir, pulseDataDir: pulseDir, fetchImpl: mockFetch });
    await enqueueInput({ input: 'BV1NEW000009', targetSubdir: numberedSubdir, dataDir, pulseDataDir: pulseDir, fetchImpl: mockFetch });
    await enqueueInput({ input: 'BV1STN000003', targetSubdir: plainSubdir, dataDir, pulseDataDir: pulseDir, fetchImpl: mockFetch });

    const mockExec = async (_bin, args, opts) => {
      const bvid = /BV1[0-9A-Za-z]{9}/.exec(args[0])[0];
      const meta = videoMeta[bvid];
      const baseName = `${meta.title}.${meta.bvid}.${meta.cid}`;
      fs.writeFileSync(path.join(opts.cwd, `${baseName}.mp4`), Buffer.alloc(4096, 3));
      fs.writeFileSync(path.join(opts.cwd, `${baseName}.xml`), '<i><d>ok</d></i>', 'utf8');
      return { code: 0, stdout: 'ok', stderr: '' };
    };

    const mockProbe = async () => ({ width: 1920, height: 1080, resolution: '1920x1080', fps: 30 });

    const batch = await runQueueBatch({
      dataDir,
      pulseDataDir: pulseDir,
      maxJobs: 5,
      skipDelay: true,
      // 模拟主盘仅剩 100 GB（< 200 GB 阈值），全部自动溢流到备用盘 diskI
      getFreeSpaceBytes: (rootPath) =>
        path.resolve(rootPath) === path.resolve(diskG) ? 100 * 1024 ** 3 : 900 * 1024 ** 3,
      execToolImpl: mockExec,
      probeImpl: mockProbe,
      toolsOverride: {
        bbdown: { available: true, path: 'mock-bbdown' },
        ytdlp: { available: false, path: '' },
        ffmpeg: { available: true, path: 'mock-ffmpeg' },
        ffprobe: { available: true, path: 'mock-ffprobe' },
      },
    });

    assert.equal(batch.done, 3);
    assert.equal(batch.usedFallbackCount, 3);

    const outNumbered = fs.readdirSync(path.join(diskI, numberedSubdir)).sort();
    assert.deepEqual(outNumbered, [
      '08.【僵毁TV？第二季】S2E04（上）.BV1NEW000008.30000000008.mp4',
      '08.【僵毁TV？第二季】S2E04（上）.BV1NEW000008.30000000008.xml',
      '09.【僵毁TV？第二季】S2E04（下）! & 彩蛋.BV1NEW000009.30000000009.mp4',
      '09.【僵毁TV？第二季】S2E04（下）! & 彩蛋.BV1NEW000009.30000000009.xml',
    ]);

    const outPlain = fs.readdirSync(path.join(diskI, plainSubdir)).sort();
    assert.deepEqual(outPlain, [
      '【STN快报第8.5季03】新消息？.BV1STN000003.20000000003.mp4',
      '【STN快报第8.5季03】新消息？.BV1STN000003.20000000003.xml',
    ]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
