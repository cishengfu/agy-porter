import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { fetchBilibiliJob } from '../lib/adapters/bilibili.mjs';
import { drainInboxRequests, pushPulseReceipt } from '../lib/pulse-bridge.mjs';
import { moveFileSafely, processNextJob } from '../lib/queue.mjs';
import { sanitizeFilename, sanitizeMediaFilename } from '../lib/redact.mjs';
import { ensureStore, readAdopted, readJobs, saveConfig, saveJobs, saveSecrets, withStoreLock } from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PULSE_STORE_URL = pathToFileURL(
  fileURLToPath(new URL('../../agy-pulse/lib/store.mjs', import.meta.url))
).href;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('1. 并发目录锁竞争、同异步链重入、同 PID 孤立锁恢复与主流程异常保真', async (t) => {
  const dir = makeTempDir('agy-porter-lock-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  ensureStore(dir);

  // 并发 6 路互斥串行验证
  const trace = [];
  await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      withStoreLock(dir, async () => {
        trace.push(`enter-${i}`);
        await new Promise((r) => setTimeout(r, 12));
        trace.push(`exit-${i}`);
      })
    )
  );
  for (let i = 0; i < trace.length; i += 2) {
    assert.equal(trace[i].replace('enter', 'exit'), trace[i + 1], '并发锁未严格串行');
  }

  // 同异步链重入不死锁
  const nested = await withStoreLock(dir, async () => {
    return await withStoreLock(dir, () => 'reentrant-ok');
  });
  assert.equal(nested, 'reentrant-ok');

  // 主流程抛出原始异常不被 finally 解锁吞掉
  await assert.rejects(
    () =>
      withStoreLock(dir, () => {
        throw new Error('ORIGINAL_BUSINESS_ERR');
      }),
    /ORIGINAL_BUSINESS_ERR/
  );
  assert.equal(fs.existsSync(path.join(dir, '.agy-porter.lock')), false);

  // 同 PID 孤立残留锁可即时清理而不超时自锁
  const lockDir = path.join(dir, '.agy-porter.lock');
  fs.mkdirSync(lockDir);
  fs.writeFileSync(
    path.join(lockDir, 'owner.json'),
    JSON.stringify({ pid: process.pid, token: 'orphaned-token', createdAt: Date.now() }),
    'utf8'
  );
  const recovered = await withStoreLock(dir, () => 'recovered-ok', { timeoutMs: 800 });
  assert.equal(recovered, 'recovered-ok');
  assert.equal(fs.existsSync(lockDir), false);
});

test('2. 模拟 EXDEV 跨盘移动原子校验、冲突保护、小文件 SHA256 比对与 symlink 拦截', (t) => {
  const base = makeTempDir('agy-porter-exdev-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const srcDir = path.join(base, 'staging');
  const dstDir = path.join(base, 'target');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(dstDir, { recursive: true });

  // 模拟 renameSync 抛出 EXDEV，验证跨盘 copy + size verify + rename + unlink 链路
  const src1 = path.join(srcDir, 'video1.BV184DQBWEFh.12345.mp4');
  const dst1 = path.join(dstDir, 'video1.BV184DQBWEFh.12345.mp4');
  const content1 = Buffer.alloc(6144, 0x2a);
  fs.writeFileSync(src1, content1);

  const origRename = fs.renameSync;
  let exdevInjected = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === src1 && to === dst1 && !exdevInjected) {
      exdevInjected = true;
      const err = new Error('cross-device link not permitted');
      err.code = 'EXDEV';
      throw err;
    }
    return origRename(from, to);
  });

  const moved = moveFileSafely(src1, dst1);
  assert.equal(exdevInjected, true);
  assert.equal(moved.moved, true);
  assert.equal(fs.existsSync(src1), false);
  assert.deepEqual(fs.readFileSync(dst1), content1);

  // 同大小但不同内容的小文件（如 .xml）严禁覆盖或静默丢弃
  const xmlSrc = path.join(srcDir, 'danmaku.xml');
  const xmlDst = path.join(dstDir, 'danmaku.xml');
  fs.writeFileSync(xmlSrc, '<i><d>AAA</d></i>', 'utf8');
  fs.writeFileSync(xmlDst, '<i><d>BBB</d></i>', 'utf8');
  assert.throws(() => moveFileSafely(xmlSrc, xmlDst), /内容不同|保护原文件/);
  assert.equal(fs.readFileSync(xmlDst, 'utf8'), '<i><d>BBB</d></i>');
  assert.equal(fs.existsSync(xmlSrc), true);

  // 目标完全同内容小文件允许幂等去重
  const xmlSame = path.join(srcDir, 'danmaku2.xml');
  fs.writeFileSync(xmlSame, '<i><d>BBB</d></i>', 'utf8');
  const deduped = moveFileSafely(xmlSame, xmlDst);
  assert.equal(deduped.alreadyPresent, true);
  assert.equal(fs.existsSync(xmlSame), false);

  // symlink 源文件/目标目录逃逸拦截
  const outsideFile = path.join(base, 'outside.txt');
  fs.writeFileSync(outsideFile, 'secret', 'utf8');
  const symSrc = path.join(srcDir, 'evil-link.mp4');
  try {
    fs.symlinkSync(outsideFile, symSrc, 'file');
    assert.throws(() => moveFileSafely(symSrc, path.join(dstDir, 'evil.mp4')), /符号链接/);
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
});

test('3. Windows 保留字/超长路径保留扩展名与弹幕同名配对 + targetSubdir symlink 逃逸拦截', async (t) => {
  const base = makeTempDir('agy-porter-winpath-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  assert.equal(sanitizeFilename('LPT1.txt'), '_LPT1.txt');
  assert.equal(sanitizeFilename('aux '), '_aux');

  // 超长标题截断时绝不能砍掉 .BVID.CID.mp4 扩展名，且 .mp4 与 .xml 保持同名主干
  const superLongTitle = '超长标题测试'.repeat(35);
  const videoName = sanitizeMediaFilename(`${superLongTitle}.BV184DQBWEFh.37443078478.mp4`, { maxLength: 100 });
  const xmlName = sanitizeMediaFilename(`${superLongTitle}.BV184DQBWEFh.37443078478.xml`, { maxLength: 100 });
  assert.ok(videoName.length <= 100);
  assert.ok(videoName.endsWith('.BV184DQBWEFh.37443078478.mp4'));
  assert.ok(xmlName.endsWith('.BV184DQBWEFh.37443078478.xml'));
  assert.equal(videoName.slice(0, -4), xmlName.slice(0, -4));

  // writeRoot 下子目录若被篡改为符号链接/Junction，processNextJob 必须拦截
  const dataDir = path.join(base, 'data');
  const pulseDir = path.join(base, 'pulse');
  const writeRoot = path.join(base, 'library');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(writeRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  ensureStore(dataDir);
  saveConfig({ writeRoot }, dataDir);
  saveJobs(
    [
      {
        id: 'job-sym-escape',
        adapter: 'bilibili',
        mediaType: 'video',
        dedupeKey: 'bilibili:video:BV184DQBWEFh',
        bvid: 'BV184DQBWEFh',
        title: '逃逸测试',
        sourceUrl: 'https://www.bilibili.com/video/BV184DQBWEFh',
        targetSubdir: 'escape-dir',
        status: 'pending',
        retries: 0,
      },
    ],
    dataDir
  );

  try {
    fs.symlinkSync(
      outsideDir,
      path.join(writeRoot, 'escape-dir'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const step = await processNextJob({
      dataDir,
      pulseDataDir: pulseDir,
      getFreeSpaceBytes: () => 500 * 1024 ** 3,
      execToolImpl: async (_bin, _args, opts) => {
        fs.writeFileSync(path.join(opts.cwd, '逃逸测试.BV184DQBWEFh.12345.mp4'), Buffer.alloc(2048, 1));
        return { code: 0, stdout: 'ok', stderr: '' };
      },
      probeImpl: async () => null,
      toolsOverride: {
        bbdown: { available: true, path: 'mock-bbdown' },
        ytdlp: { available: false, path: '' },
        ffmpeg: { available: false, path: '' },
        ffprobe: { available: false, path: '' },
      },
    });
    assert.equal(step.status, 'failed');
    assert.match(step.error, /符号链接|越界/);
    assert.equal(fs.readdirSync(outsideDir).length, 0);
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
});

test('4. Cookie 临时配置文件失败必清理、命令行零暴露与 pulse-bridge 双向互读', async (t) => {
  const base = makeTempDir('agy-porter-cookie-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const stagingDir = path.join(base, 'staging');
  const pulseDir = path.join(base, 'pulse');
  const porterDir = path.join(base, 'porter');
  fs.mkdirSync(pulseDir, { recursive: true });
  ensureStore(porterDir);

  let seenConfigDuringRun = '';
  await assert.rejects(
    () =>
      fetchBilibiliJob(
        { sourceUrl: 'https://www.bilibili.com/video/BV184DQBWEFh', bvid: 'BV184DQBWEFh', title: 't' },
        stagingDir,
        {
          config: { bilibili: { engine: 'bbdown', rateLimitMs: 1000 } },
          secrets: { bilibiliCookie: 'SESSDATA=secret_cookie_val_888' },
          toolsOverride: { bbdown: { available: true, path: 'mock-bbdown' }, ffmpeg: { available: false } },
          execToolImpl: async (_bin, args) => {
            const idx = args.indexOf('--config-file');
            assert.ok(idx !== -1);
            seenConfigDuringRun = args[idx + 1];
            assert.ok(fs.existsSync(seenConfigDuringRun));
            assert.ok(!args.some((a) => a.includes('secret_cookie_val_888')));
            return { code: 1, stdout: 'SESSDATA=secret_cookie_val_888 failed', stderr: '' };
          },
        }
      ),
    (err) => {
      assert.ok(!err.message.includes('secret_cookie_val_888'));
      return true;
    }
  );
  assert.ok(seenConfigDuringRun);
  assert.equal(fs.existsSync(seenConfigDuringRun), false, '失败后临时 Cookie 配置文件必须删除');

  // pushPulseReceipt 写入后，使用 agy-pulse store.mjs 真实读取，验证字段 100% 兼容且无时间戳抖动
  const receipt = pushPulseReceipt(
    {
      title: '哈基搬运工本批入库 1 项',
      summary: '已完成测试入库（Cookie: SESSDATA=secret_cookie_val_888）',
      body: '- ✅ 测试视频',
      dedupeKey: 'porter:batch:test-1',
    },
    { pulseDataDir: pulseDir }
  );
  assert.equal(receipt.delivered, true);

  const pulseStore = await import(PULSE_STORE_URL);
  const listed = pulseStore.listMessages(pulseDir);
  assert.equal(listed.messages.length, 1);
  assert.equal(listed.messages[0].source, 'porter');
  assert.equal(listed.messages[0].role, 'pulse');
  assert.equal(listed.messages[0].kind, 'signal');
  assert.equal(listed.messages[0].read, false);
  assert.ok(!JSON.stringify(listed.messages[0]).includes('secret_cookie_val_888'));

  // 损坏与过大 inbox JSON 隔离且不阻塞后续派单
  const inboxDir = path.join(porterDir, 'inbox');
  fs.writeFileSync(path.join(inboxDir, '01-bad.json'), '{broken json', 'utf8');
  fs.writeFileSync(path.join(inboxDir, '02-good.json'), JSON.stringify({ input: 'BV184DQBWEFh' }), 'utf8');
  const drained = drainInboxRequests({ dataDir: porterDir });
  assert.equal(drained.length, 1);
  assert.equal(fs.existsSync(path.join(inboxDir, '01-bad.json.invalid')), true);
});

test('5. MCP Server 1 MiB 超大帧截断恢复、非法参数拦截与含引号/反斜杠 Cookie 脱敏', async (t) => {
  const base = makeTempDir('agy-porter-mcpsec-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dataDir = path.join(base, 'home');
  const pulseDir = path.join(base, 'pulse');
  fs.mkdirSync(pulseDir, { recursive: true });
  ensureStore(dataDir);
  // 故意存入含双引号与反斜杠的敏感密钥，测试 JSON 序列化下仍能无损脱敏且不破坏 JSON 结构
  saveSecrets({ bilibiliCookie: 'SESSDATA=abc"def\\ghi12345' }, dataDir);

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs')], {
    env: { ...process.env, AGY_PORTER_HOME: dataDir, AGY_PULSE_HOME: pulseDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { child.kill(); } catch {}
  });

  const responses = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const waitCount = (n) =>
    new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        if (responses.length >= n) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`Timeout waiting for ${n} MCP responses, got ${responses.length}`));
        }
      }, 20);
    });

  // 1) 发送 >1 MiB 超大行，预期返回 -32600 并安全丢弃
  const hugeLine = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'porter_status', arguments: { pad: 'x'.repeat(1024 * 1024 + 512) } },
  });
  child.stdin.write(`${hugeLine}\n`);

  // 2) 非法数组 arguments 应返回可控错误而非崩溃
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'porter_status', arguments: ['bad'] } })}\n`
  );

  // 3) 正常请求（且携带含引号反斜杠密钥在输入中回显测试）仍可继续服务且不泄露密钥
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'porter_enqueue', arguments: { input: 'abc"def\\ghi12345' } },
    })}\n`
  );

  await waitCount(3);
  assert.equal(responses[0].error.code, -32600);
  assert.equal(responses[1].id, 2);
  assert.equal(responses[1].result.isError, true);
  assert.match(responses[1].result.content[0].text, /合法对象/);
  assert.equal(responses[2].id, 3);
  assert.equal(responses[2].result.isError, true);
  assert.ok(!JSON.stringify(responses[2]).includes('abc\\"def\\\\ghi12345'));
});

test('6. 前端 XSS 转义与无剪贴板权限沙盒安全降级验证', async () => {
  const uiCode = fs
    .readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from\s*['"][^'"]+['"];/, '');

  class MockApp {
    connect() {
      return new Promise(() => {});
    }
    getHostContext() {
      return {};
    }
  }

  let toastShown = '';
  let selectedAll = false;
  const fakeDoc = {
    getElementById(id) {
      if (id === 'worker-cmd') {
        return {
          value: 'node worker.mjs',
          focus() {},
          select() { selectedAll = true; },
        };
      }
      if (id === 'toast') {
        return {
          classList: { add() {}, remove() {} },
          set textContent(v) { toastShown = v; },
        };
      }
      return null;
    },
    addEventListener() {},
  };

  const ui = vm.runInNewContext(uiCode + '\n;({ state, renderQueueView, renderSourcesView, copyTextareaValue })', {
    App: MockApp,
    document: fakeDoc,
    navigator: {},
    setTimeout,
    clearTimeout,
  });

  const html = ui.renderQueueView({
    counts: { pending: 1, awaiting_approval: 0, downloading: 0, verifying: 0, archiving: 0, done: 0, failed: 0 },
    totalJobs: 1,
    totalAdopted: 0,
    recentJobs: [
      {
        id: 'j1',
        title: '<img src=x onerror=alert(1)>',
        bvid: 'BV184DQBWEFh',
        targetSubdir: '<script>evil()</script>',
        origin: 'agy-pulse',
        status: 'failed',
        lastError: '<b>err</b>',
        quality: { resolution: '1920x1080', fps: '60<svg onload=alert(2)>' },
      },
    ],
  });
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('<script>evil'));
  assert.ok(!html.includes('<svg onload'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));

  await ui.copyTextareaValue('worker-cmd', '独立 Worker 启动命令');
  assert.equal(selectedAll, true);
  assert.match(toastShown, /Ctrl\+C/);
});
