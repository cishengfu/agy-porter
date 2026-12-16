import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(REPO_ROOT, 'ui', 'src');
const OUT_FILE = path.join(REPO_ROOT, 'ui', 'porter.html');
export const MAX_UI_BYTES = 120 * 1024;

async function main() {
  const entryJs = path.join(SRC_DIR, 'app.js');
  const templatePath = path.join(SRC_DIR, 'template.html');
  const stylesPath = path.join(SRC_DIR, 'styles.css');

  const bundled = await esbuild.build({
    entryPoints: [entryJs],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    minify: true,
  });

  const jsCode = bundled.outputFiles?.[0]?.text || '';
  if (!jsCode.trim()) throw new Error('esbuild 打包结果为空');

  const template = fs.readFileSync(templatePath, 'utf8');
  const rawCss = fs.readFileSync(stylesPath, 'utf8');
  const cssResult = await esbuild.transform(rawCss, { loader: 'css', minify: true });
  const cssCode = cssResult.code || rawCss;
  const safeJs = jsCode.replace(/<\/script/gi, '<\\/script');

  const html = template
    .replace('/*__CSS__*/', () => cssCode)
    .replace('/*__JS__*/', () => safeJs);

  const byteLen = Buffer.byteLength(html, 'utf8');
  if (byteLen === 0 || byteLen > MAX_UI_BYTES) {
    throw new Error(`porter.html 体积异常：${byteLen} bytes（上限 ${MAX_UI_BYTES} bytes）`);
  }

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, html, 'utf8');
  console.log(
    `已打包哈基搬运工单文件面板: ${OUT_FILE} (${(byteLen / 1024).toFixed(1)} KB / 上限 ${(MAX_UI_BYTES / 1024).toFixed(0)} KB)`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[agy-porter:build-ui]', err);
    process.exit(1);
  });
}
