import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installPlugin } from '../scripts/install.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMcpClient(dataDir, pulseDir) {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs')], {
    env: { ...process.env, AGY_PORTER_HOME: dataDir, AGY_PULSE_HOME: pulseDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buf = '';
  const pending = new Map();
  let nextId = 1;

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout: ${method}`));
      }, 8000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const close = () => {
    try {
      child.kill();
    } catch {
      // ignore
    }
  };

  return { call, close };
}

test('MCP Server 完整 JSON-RPC 握手、侧边栏 HTML 资源与凭据脱敏防护', async () => {
  const base = makeTempDir('agy-porter-mcp-');
  const dataDir = path.join(base, 'home');
  const pulseDir = path.join(base, 'pulse');
  const scanDir = path.join(base, 'videos');
  fs.mkdirSync(pulseDir, { recursive: true });
  fs.mkdirSync(scanDir, { recursive: true });
  fs.writeFileSync(path.join(scanDir, '测试视频.BV184DQBWEFh.123456.mp4'), Buffer.alloc(2048, 2));

  const client = createMcpClient(dataDir, pulseDir);
  try {
    const init = await client.call('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'agy-porter');

    const tools = await client.call('tools/list');
    const names = tools.result.tools.map((t) => t.name);
    assert.ok(names.includes('porter_open'));
    assert.ok(names.includes('porter_status'));
    assert.ok(names.includes('porter_adopt'));
    assert.ok(names.includes('porter_ui_snapshot'));

    const resRead = await client.call('resources/read', { uri: 'ui://agy-porter/app.html' });
    const html = resRead.result.contents[0].text;
    assert.match(html, /哈基搬运工 · AGY Porter/);
    assert.ok(Buffer.byteLength(html, 'utf8') < 120 * 1024);

    // 写入 Cookie + 磁盘阈值与备用溢流目录后，确认 MCP 输出绝不泄露明文且配置生效
    const overflowDir = path.join(base, 'overflow-videos');
    fs.mkdirSync(overflowDir, { recursive: true });
    const cfgRes = await client.call('tools/call', {
      name: 'porter_ui_config',
      arguments: {
        scanRoots: [scanDir],
        writeRoot: scanDir,
        minFreeSpaceGb: 120,
        fallbackWriteRoots: [overflowDir],
        bilibiliCookie: 'SESSDATA=ultra_secret_mcp_cookie_999',
      },
    });
    assert.ok(!JSON.stringify(cfgRes).includes('ultra_secret_mcp_cookie_999'));
    assert.equal(cfgRes.result.structuredContent.config.credentials.hasBilibiliCookie, true);
    assert.equal(cfgRes.result.structuredContent.config.minFreeSpaceGb, 120);
    assert.deepEqual(cfgRes.result.structuredContent.config.fallbackWriteRoots, [overflowDir]);

    // porter_status 展示磁盘安全阈值与备用溢流目录
    const statusRes = await client.call('tools/call', { name: 'porter_status', arguments: {} });
    const statusText = statusRes.result.content[0].text;
    assert.match(statusText, /磁盘余量安全阈值：120 GB/);
    assert.ok(statusText.includes(overflowDir));

    // 通过 MCP 调用存量认领
    const adoptRes = await client.call('tools/call', {
      name: 'porter_adopt',
      arguments: {},
    });
    const adoptJson = JSON.parse(adoptRes.result.content[0].text);
    assert.equal(adoptJson.uniqueVideos, 1);

    // 打开面板快照校验
    const openRes = await client.call('tools/call', { name: 'porter_open', arguments: {} });
    assert.equal(openRes.result.structuredContent.totalAdopted, 1);
    assert.equal(openRes.result.structuredContent.counts.pending, 0);
  } finally {
    client.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('installPlugin 安全隔离安装、二进制图标无损复制与越界防覆盖', () => {
  const base = makeTempDir('agy-porter-inst-');
  const targetDir = path.join(base, 'plugin');
  const dataDir = path.join(base, 'data');

  try {
    const res = installPlugin({ targetDir, dataDir });
    assert.equal(res.targetDir, targetDir);
    assert.ok(fs.existsSync(path.join(targetDir, 'ui', 'porter.html')));
    assert.ok(fs.existsSync(path.join(targetDir, 'scripts', 'mcp-server.mjs')));
    assert.ok(fs.existsSync(path.join(targetDir, 'scripts', 'worker.mjs')));
    assert.ok(fs.existsSync(path.join(targetDir, 'mcp_config.json')));
    assert.ok(fs.existsSync(path.join(dataDir, 'config.json')));

    // 验证 PNG 图标完整无损复制（PNG 魔数 89 50 4E 47）
    const logoBytes = fs.readFileSync(path.join(targetDir, 'assets', 'logo.png'));
    assert.deepEqual([...logoBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

    // 幂等重装应成功
    installPlugin({ targetDir, dataDir });

    // 禁止覆盖其他插件目录
    const otherDir = path.join(base, 'other');
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, 'plugin.json'), JSON.stringify({ name: 'other-plugin' }), 'utf8');
    assert.throws(() => installPlugin({ targetDir: otherDir, dataDir }), /属于其他插件/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
