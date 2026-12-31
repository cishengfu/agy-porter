import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { redactSecrets } from '../lib/redact.mjs';

test('裸密钥不回拼原值或位置，带前缀的凭据保留字段名', () => {
  const fakeKeys = ['sk-', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'AIza'].map(prefix => prefix + 'X'.repeat(24));
  assert.equal(redactSecrets(fakeKeys.join(' / ')), fakeKeys.map(() => '[REDACTED]').join(' / '));
  assert.equal(redactSecrets('前文 ' + fakeKeys[0] + ' 后文'), '前文 [REDACTED] 后文');
  assert.equal(redactSecrets('SESSDATA=fake; Bearer fakeToken'), 'SESSDATA=[REDACTED]; Bearer [REDACTED]');
});

test('升级沿用合法绑定，非法绑定写前停机，显式参数可以修正绑定', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'porter-binding-'));
  const target = path.join(root, 'target');
  const home = path.join(root, 'home');
  t.mock.method(os, 'homedir', () => home);
  const dirs = ['src', 'src/lib', 'src/scripts', 'src/rules', 'src/ui', 'target'];
  const files = [];
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    for (const entry of [root, ...dirs.map(dir => path.join(root, dir)), ...files]) {
      assert.equal(fs.lstatSync(entry).isSymbolicLink(), false);
    }
    for (const file of files) fs.unlinkSync(file);
    for (const dir of dirs.reverse()) fs.rmdirSync(path.join(root, dir));
    fs.rmdirSync(root);
  });
  for (const dir of dirs) fs.mkdirSync(path.join(root, dir));
  function put(name, content) {
    const file = path.join(root, name);
    fs.writeFileSync(file, content);
    files.push(file);
  }

  // 原样加载安装入口。源包只提供占位资源，数据初始化和安装写入由替身记录。
  put('src/scripts/install.mjs', fs.readFileSync(new URL('../scripts/install.mjs', import.meta.url)));
  put('src/lib/redact.mjs', fs.readFileSync(new URL('../lib/redact.mjs', import.meta.url)));
  for (const file of ['plugin.json', 'README.md', 'rules/AGENTS.md', 'ui/porter.html',
    'scripts/mcp-server.mjs', 'scripts/worker.mjs', 'scripts/pipeline.mjs']) put('src/' + file, '');
  put('src/lib/store.mjs', `
    export const initialized = [], writes = new Map();
    export function ensureStore(dir) { initialized.push(dir); }
    export function atomicWriteFile(file, data) { writes.set(file, data); }
  `);
  put('target/plugin.json', '{"name":"agy-porter"}');
  put('target/mcp_config.json', '{}');
  const { parseArgs, installPlugin } = await import(pathToFileURL(path.join(root, 'src/scripts/install.mjs')));
  const { initialized, writes } = await import(pathToFileURL(path.join(root, 'src/lib/store.mjs')));
  const config = path.join(target, 'mcp_config.json');
  const run = (...args) => {
    writes.clear();
    initialized.length = 0;
    return installPlugin(parseArgs(['--target', target, ...args]));
  };
  const previous = path.join(root, '自选 A');
  const next = path.join(root, 'B');
  const bind = value => fs.writeFileSync(config, JSON.stringify({ mcpServers: {
    'agy-porter': { env: { AGY_PORTER_HOME: value, KEEP: 'local' } }, other: { command: 'untouched' },
  } }));
  assert.equal(run().dataDir, path.join(home, '.agy-porter'));
  bind(previous);
  for (const args of [[], [], ['--data-dir', next]]) {
    const expected = args.length ? next : previous;
    assert.equal(run(...args).dataDir, expected);
    assert.deepEqual(initialized, [expected]);
    const servers = JSON.parse(writes.get(config)).mcpServers;
    assert.equal(servers['agy-porter'].env.AGY_PORTER_HOME, expected);
    assert.equal(servers['agy-porter'].env.KEEP, 'local');
    assert.equal(servers.other.command, 'untouched');
    fs.writeFileSync(config, writes.get(config));
  }

  for (const bad of [null, 0, '', ' ', 'relative', 'C:relative', previous + '\0', target, config, previous + '/../other']) {
    bind(bad);
    assert.throws(() => run(), /AGY_PORTER_HOME|冲突|不是目录/);
    assert.deepEqual(initialized, []);
    assert.equal(writes.size, 0);
  }
  assert.equal(run('--data-dir', next).dataDir, next);
});

function panel(view) {
  const fields = new Map();
  const calls = [];
  const snapshot = { counts: {}, config: { credentials: { hasBilibiliCookie: true } }, initialView: view };
  let click;
  const root = {
    set innerHTML(html) {
      fields.clear();
      for (const [tag, id] of html.matchAll(/<(?:input|select|textarea)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
        fields.set(id, { value: tag.match(/\bvalue="([^"]*)"/)?.[1] ?? '', checked: /\bchecked\b/.test(tag) });
      }
      this.html = html;
    },
  };
  const document = {
    getElementById: id => id === 'app' ? root : fields.get(id),
    addEventListener(type, fn) { if (type === 'click') click = fn; },
  };
  class App {
    connect() { return new Promise(() => {}); }
    async callServerTool(call) {
      calls.push(structuredClone(call));
      if (this.fail) return { isError: true, content: [{ text: '模拟拒绝' }] };
      if (call.arguments.clearCookie) snapshot.config.credentials.hasBilibiliCookie = false;
      return { structuredContent: snapshot };
    }
  }
  const source = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from\s*['"][^'"]+['"];/, '');
  const app = vm.runInNewContext(source + '\n;app', { App, document });
  app.ontoolresult({ structuredContent: snapshot });
  return {
    fields, app,
    async press(act) {
      assert.ok(root.html.includes('data-act="' + act + '"'));
      const before = calls.length;
      await click({ target: { closest: () => ({ dataset: { act } }) } });
      assert.equal(calls.length, before + 1);
      return calls.at(-1);
    },
  };
}

test('保存或清除成功即重绘空框，再保存目录不回传旧值；失败保留输入', async () => {
  const { fields, press, app } = panel('settings');
  const cookie = () => fields.get('cfg-cookie').value;
  fields.get('cfg-cookie').value = 'placeholder-A';
  app.fail = true;
  await press('save-config');
  assert.equal(cookie(), 'placeholder-A');
  app.fail = false;
  const save = await press('save-config');
  assert.equal(save.name, 'porter_ui_config');
  assert.equal(save.arguments.bilibiliCookie, 'placeholder-A');
  assert.equal(cookie(), '');
  fields.get('cfg-cookie').value = 'placeholder-B';
  const clear = await press('clear-cookie');
  assert.deepEqual(clear.arguments, { clearCookie: true });
  assert.equal(cookie(), '');
  fields.get('cfg-write-root').value = 'mock-library';
  const again = await press('save-config');
  assert.equal(again.arguments.writeRoot, 'mock-library');
  assert.equal(again.arguments.bilibiliCookie, undefined);
});

test('补缺与追新预演、入队均不发送 limit；仅最新 N 期发送数量', async () => {
  const { fields, press } = panel('queue');
  for (const act of ['enqueue-dry', 'enqueue-commit']) {
    for (const mode of ['fill-missing', 'new-only', 'latest-n']) {
      fields.get('enqueue-inputs').value = 'BV1AAAAAAAAA';
      fields.get('enqueue-mode').value = mode;
      fields.get('enqueue-limit').value = act === 'enqueue-dry' ? '3' : '8';
      const call = await press(act);
      assert.equal(call.name, 'porter_ui_enqueue');
      assert.equal(call.arguments.mode, mode);
      assert.equal(call.arguments.dryRun, act === 'enqueue-dry');
      if (mode === 'latest-n') assert.equal(call.arguments.limit, act === 'enqueue-dry' ? 3 : 8);
      else assert.ok(!Object.hasOwn(call.arguments, 'limit'));
    }
  }
});
