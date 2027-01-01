import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { runPostArchiveHook } from '../lib/pipeline.mjs';
import { ensureStore, readJobs, readState, saveConfig, saveJobs, withStoreLock } from '../lib/store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = (name) => path.join(root, 'scripts', name + '.mjs');

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'porter-entry-'));
  t.after(() => {
    assert.equal(path.dirname(base), path.resolve(os.tmpdir()));
    assert.equal(fs.lstatSync(base).isSymbolicLink(), false);
    fs.rmSync(base, { recursive: true, force: true });
  });
  const file = (name) => path.join(base, name);
  const dataDir = file('data');
  const hook = file('hook.mjs');
  const hits = file('hits');
  fs.writeFileSync(hook, `
    import fs from 'node:fs';
    fs.appendFileSync(${JSON.stringify(hits)}, 'x');
    console.log('{"ok":true,"mode":"fixture"}');
  `);

  // 对所有入口及其子进程替换磁盘、工具探测和下载。仅放行本仓 worker 与计数替身。
  const preload = file('offline.mjs');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    import path from 'node:path';
    import os from 'node:os';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    os.hostname = () => 'porter-fixture';
    fs.statfsSync = () => ({ bavail: 100_000_000, bsize: 4096 });
    globalThis.fetch = () => { throw new Error('network forbidden'); };
    cp.spawnSync = (cmd) => {
      if (!['where.exe', 'which'].includes(cmd)) throw new Error('unexpected tool');
      return { status: 1, stdout: '', stderr: '' };
    };
    const spawn = cp.spawn;
    cp.spawn = (cmd, args, options) => {
      if (cmd !== process.execPath || !${JSON.stringify([script('worker'), hook])}.includes(args[0])) {
        throw new Error('unexpected command');
      }
      return spawn(cmd, args, options);
    };
    syncBuiltinESMExports();
    const { bilibiliAdapter } = await import(${JSON.stringify(new URL('../lib/adapters/bilibili.mjs', import.meta.url).href)});
    bilibiliAdapter.fetch = async (job, staging) => {
      fs.writeFileSync(path.join(staging, job.id + '.mp4'), Buffer.alloc(4096, 1));
    };
  `);
  const env = {
    PATH: path.dirname(process.execPath),
    HOME: file('home'), USERPROFILE: file('home'), APPDATA: file('app'), LOCALAPPDATA: file('local'),
    TEMP: file('tmp'), TMP: file('tmp'), TMPDIR: file('tmp'),
    XDG_CONFIG_HOME: file('config'), XDG_CACHE_HOME: file('cache'), XDG_DATA_HOME: file('share'),
    XDG_STATE_HOME: file('state'), XDG_RUNTIME_DIR: file('runtime'),
    AGY_PORTER_HOME: dataDir, AGY_PULSE_HOME: file('pulse'), AGY_PULSE_NO_STARTUP_POLL: '1',
    AGY_SHELL_SOURCE_ROOT: file('shell'), AGY_PROJECTS_DIR: file('projects'),
    NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
  };
  for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const dir of [env.HOME, env.TMP, env.AGY_PULSE_HOME]) fs.mkdirSync(dir);
  const cli = (entry, args = [], input = '') => spawnSync(process.execPath, [entry, ...args], {
    cwd: base, env, input, windowsHide: true, encoding: 'utf8', timeout: 15_000,
  });
  function run(entry, onlyInbox = false) {
    const manual = entry.startsWith('porter_');
    const req = { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: entry, arguments: { maxJobs: 1, consumeInboxOnly: onlyInbox } } };
    const res = manual ? cli(script('mcp-server'), [], JSON.stringify(req) + '\n')
      : cli(script(entry), entry === 'worker' ? ['--once', '--max-jobs=1', '--json'] : ['--skip-pulse', '--json']);
    assert.equal(res.status, 0, res.error?.message || res.stderr || res.stdout);
    const msg = JSON.parse(res.stdout);
    if (entry === 'pipeline') return { ...msg.steps.porter, postArchive: msg.steps.postArchive };
    if (!manual) return msg;
    assert.equal(msg.error, undefined);
    assert.ok(!msg.result.isError, msg.result.content[0].text);
    return msg.result.structuredContent?.runResult ?? JSON.parse(msg.result.content[0].text);
  }
  function configure(enablePulse = false) {
    ensureStore(dataDir);
    saveConfig({ writeRoot: file('archive'), pulseBridge: { enabled: enablePulse } }, dataDir);
    fs.writeFileSync(path.join(dataDir, 'pipeline.json'), JSON.stringify({
      maxJobs: 1, postArchiveCommand: ['node', hook],
    }));
  }
  return { dataDir, file, hits, cli, run, configure };
}

test('worker 与 pipeline 的帮助和错误参数在初始化前退出，不回退到环境目录', (t) => {
  const { dataDir, file, cli } = fixture(t);
  const explicit = file('explicit');
  for (const name of ['worker', 'pipeline']) {
    for (const flag of ['--help', '-h']) {
      const help = cli(script(name), ['--data-dir', explicit, flag]);
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /--help/);
    }
    const invalid = [['--unknown'], ['--data-dir='], ['--pulse-dir', '--typo'], ['--pulse-data-dir']];
    if (name === 'worker') invalid.push(['--max-jobs', '0'], ['--max-jobs=2x'], ['--max-jobs', '--unknown']);
    else invalid.push(['--config', '--bad'], ['--config=']);
    for (const args of invalid) {
      const bad = cli(script(name), ['--data-dir', explicit, ...args]);
      assert.equal(bad.status, 1, args.join(' '));
      assert.match(bad.stderr, /参数|路径|正整数/);
    }
    assert.equal(fs.existsSync(explicit), false);
    assert.equal(fs.existsSync(dataDir), false);
  }
});

test('owner.json 原子发布，持锁进程暂停期间第二进程不能进入，释放后可进入', async (t) => {
  const { dataDir, file, cli } = fixture(t);
  const owner = path.join(dataDir, '.agy-porter.lock', 'owner.json');
  const probe = file('probe.mjs');
  fs.writeFileSync(probe, `
    import { withStoreLock } from ${JSON.stringify(new URL('../lib/store.mjs', import.meta.url).href)};
    try {
      await withStoreLock(process.env.AGY_PORTER_HOME, () => console.log('entered'), { timeoutMs: 200 });
    } catch (err) {
      console.log(err.code);
    }
  `);
  let published;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === owner) {
      assert.equal(path.dirname(from), path.dirname(owner));
      assert.equal(fs.existsSync(owner), false);
      published = JSON.parse(fs.readFileSync(from, 'utf8'));
    }
    return rename(from, to);
  });
  await withStoreLock(dataDir, () => {
    assert.equal(published?.pid, process.pid);
    const other = cli(probe);
    assert.equal(other.status, 0, other.stderr);
    assert.equal(other.stdout.trim(), 'LOCK_TIMEOUT');
    assert.deepEqual(JSON.parse(fs.readFileSync(owner, 'utf8')), published);
  });
  const next = cli(probe);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.stdout.trim(), 'entered');
  assert.equal(fs.existsSync(path.dirname(owner)), false);
});

test('新鲜坏锁保留，超过 2 秒的半截 JSON 和缺失 owner 可回收', async (t) => {
  const { dataDir } = fixture(t);
  const lock = path.join(dataDir, '.agy-porter.lock');
  const owner = path.join(lock, 'owner.json');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(owner, '{"pid":');
  await assert.rejects(withStoreLock(dataDir, () => assert.fail(), { timeoutMs: 100 }), { code: 'LOCK_TIMEOUT' });
  assert.equal(fs.readFileSync(owner, 'utf8'), '{"pid":');
  const old = new Date(Date.now() - 2500);
  fs.utimesSync(owner, old, old);
  assert.equal(await withStoreLock(dataDir, () => 'ok', { timeoutMs: 500 }), 'ok');
  fs.mkdirSync(lock);
  fs.utimesSync(lock, old, old);
  assert.equal(await withStoreLock(dataDir, () => 'ok', { timeoutMs: 500 }), 'ok');
  assert.equal(fs.existsSync(lock), false);
});

for (const [busy, idle, firstOk] of [
  ['pipeline', 'worker', true], ['worker', 'porter_run', false],
  ['porter_run', 'porter_ui_run', true], ['porter_ui_run', 'pipeline', false],
]) {
  test(`双进程交错：${busy} 入库撞锁，${idle} 空轮只补一次`, async (t) => {
    const { dataDir, configure, run, hits, cli } = fixture(t);
    configure();
    saveJobs([{ id: 'sample', title: 'sample', status: 'pending', adapter: 'bilibili',
      bvid: 'BV184DQBWEFh', dedupeKey: 'bilibili:video:BV184DQBWEFh' }], dataDir);
    // 仅在第一进程已经进入命令替身后启动第二进程，等第二进程退出才结束第一批。
    let second;
    const first = await runPostArchiveHook({
      dataDir, archivedCount: 1,
      execChildImpl: async () => {
        second = run(busy);
        if (firstOk) return { ok: true, exitCode: 0, durationMs: 1, stdout: '{"ok":true}' };
        return { ok: false, exitCode: 7, durationMs: 1, error: 'fixture failure' };
      },
    });
    assert.equal(first.ok, firstOk, first.error);
    if (!firstOk) assert.equal(first.error, 'fixture failure');
    assert.equal(second.archivedCount, 1);
    assert.equal(second.postArchive.reason, 'lock_held');
    assert.equal(readJobs(dataDir).items[0].status, 'done');
    assert.equal(readState(dataDir).postArchiveDirty, true);
    assert.equal(fs.existsSync(hits), false);
    if (idle.startsWith('porter_')) run(idle, true);
    if (idle === 'worker') {
      const skip = cli(script('worker'), ['--once', '--skip-post-archive', '--json']);
      assert.equal(skip.status, 0, skip.stderr);
      assert.equal(JSON.parse(skip.stdout).postArchive, undefined);
    }
    assert.equal(readState(dataDir).postArchiveDirty, true);
    const replay = run(idle);
    assert.equal(replay.archivedCount, 0);
    assert.equal(replay.postArchive.summary.mode, 'fixture');
    assert.equal(readState(dataDir).postArchiveDirty, false);
    const clean = run(idle);
    assert.equal(clean.postArchive?.reason, idle === 'pipeline' ? 'no_new_archives' : undefined);
    assert.equal(fs.readFileSync(hits, 'utf8'), 'x');
  });
}

test('定时 CLI 仅补投终态回执，下一轮不再启动 worker 或后处理', (t) => {
  const { dataDir, file, configure, run, hits } = fixture(t);
  configure(true);
  const dedupeKey = 'porter:batch:fixture';
  saveJobs([{ id: 'done', status: 'done', title: 'fixture', bvid: 'BV184DQBWEFh',
    pendingReceipt: { dedupeKey, at: Date.now(), notify: true } }], dataDir);
  const replay = run('pipeline');
  assert.equal(replay.skipped, false);
  assert.equal(replay.pendingCheck.queuedJobsCount, 0);
  assert.equal(replay.processed, 0);
  assert.equal(replay.archivedCount, 0);
  assert.equal(replay.postArchive.reason, 'no_new_archives');
  assert.equal(readJobs(dataDir).items[0].pendingReceipt, undefined);
  assert.equal(run('pipeline').reason, 'no_pending_work');
  assert.equal(JSON.parse(fs.readFileSync(file('pulse/messages.jsonl'), 'utf8')).dedupeKey, dedupeKey);
  assert.equal(fs.existsSync(hits), false);
});

for (const entry of ['worker', 'pipeline', 'porter_run', 'porter_ui_run']) {
  test(`${entry} 从持久化降级任务回流合集，触发一次归档后处理`, (t) => {
    const { dataDir, file, configure, run, hits } = fixture(t);
    configure(true);
    const bvid = 'BV1Test00Abc';
    const id = 'pls-fixture';
    const dedupeKey = 'bili:src:' + bvid;
    const detectedSeason = { seasonId: '123', seasonTitle: '示例合集', epCount: 3, mid: '42' };
    const source = { id, source: 'bilibili', kind: 'signal', dedupeKey, read: false,
      meta: { bvid, ownerMid: '42', sourceId: 'src', triageDegraded: true, triageRoute: 'single_download' } };
    fs.writeFileSync(file('pulse/messages.jsonl'), JSON.stringify(source) + '\n');
    saveJobs([{ id: 'sample', title: 'sample', status: 'pending', adapter: 'bilibili',
      bvid, dedupeKey: 'bilibili:video:' + bvid, triageDegraded: true, detectedSeason,
      ownerMid: '42', pulseMessageId: id, pulseSourceId: 'src', pulseDedupeKey: dedupeKey }], dataDir);
    const result = run(entry);
    assert.equal(result.archivedCount, 1);
    if (entry.startsWith('porter_')) assert.deepEqual(result.succeededItems[0].detectedSeason, detectedSeason);
    else assert.equal(result.detectedSeasonCount, 1);
    const [msg, receipt] = fs.readFileSync(file('pulse/messages.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(msg.meta.detectedSeason, detectedSeason);
    assert.deepEqual(receipt.meta.succeededItems[0].detectedSeason, detectedSeason);
    assert.equal(fs.readFileSync(hits, 'utf8'), 'x');
  });
}
