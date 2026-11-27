#!/usr/bin/env node
/**
 * ElecMini 差异更新（delta）与资源热更新（resource）测试源。
 *
 * delta —— 整包差分（需重启，只下载块级差异）：
 *   node test-delta-resource.mjs --mode delta --port 18766 --from 2.8.104 --to 2.8.105
 *   manifest 内嵌 deltas[] + versionCode，客户端按 fromCode 选包，
 *   用 pack/delta.js 以本地 app/ 为 base 重建，再走 verifyRelease + applyWithRollback。
 *
 * resource —— 资源热更新（只替换 app/，reload 页面，不重启进程）：
 *   node test-delta-resource.mjs --mode resource --port 18767 --code 1
 *   manifest 带 resources[]（resourceCode 单调递增），客户端 checkForResourceUpdates
 *   -> downloadResourceUpdate -> applyResource -> reload。
 *
 * 公共参数：--reuse 复用已生成的 payload（跳过 17625 文件的复制，省 3-4 分钟）
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// 指向已构建的 ElecMini SKU 目录；默认仓库内相对路径，可用 OC_SKU_DIR 覆盖。
const SKU = process.env.OC_SKU_DIR || path.join(ROOT, '..', 'dist-v110-fixed', 'slim-win32-x64');
const APP = path.join(SKU, 'app');
const PACK = path.join(SKU, 'pack');
const NODE = path.join(SKU, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const MODE = arg('--mode', 'delta');
const PORT = Number(arg('--port', MODE === 'delta' ? '18766' : '18767'));
const FROM = arg('--from', '2.8.104');
const TO = arg('--to', '2.8.105');
const CODE = arg('--code', '1');
const REUSE = process.argv.includes('--reuse');
const FEED = path.join(ROOT, '.test-feeds', MODE);
const PAYLOAD = path.join(FEED, 'payload');

const code = (v) => {
  const s = String(v).replace(/^[vV]/, '').split('+')[0].split('-')[0];
  const n = s.match(/\d+/g) || [];
  return parseInt(n[0] || '0', 10) * 1e6 + parseInt(n[1] || '0', 10) * 1e3 + parseInt(n[2] || '0', 10);
};
const sha256file = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function currentVersion() {
  return JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8')).version;
}

function preparePayload() {
  if (REUSE && fs.existsSync(path.join(PAYLOAD, 'package.json'))) {
    console.log('[feed] 复用已有 payload:', PAYLOAD);
    return;
  }
  console.log(`[feed] 复制 app/ -> payload（17625 文件，约 3-4 分钟）...`);
  fs.rmSync(PAYLOAD, { recursive: true, force: true });
  fs.mkdirSync(PAYLOAD, { recursive: true });
  fs.cpSync(APP, PAYLOAD, { recursive: true });
}

/* ---------------- delta ---------------- */
function buildDelta() {
  preparePayload();
  const pkgPath = path.join(PAYLOAD, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.version = TO;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  fs.writeFileSync(path.join(PAYLOAD, 'ELECMINI_DELTA_MARKER.txt'), `delta updater ${FROM} -> ${TO}\n`);

  // 少量代码改动，便于视觉确认（窗口标题带 DeltaOK）；兼容单行/多行两种既有写法
  const ipcPath = path.join(PAYLOAD, 'lib', 'desktop-ipc.cjs');
  let src = fs.readFileSync(ipcPath, 'utf8');
  if (!src.includes("const BRAND = 'DeltaOK';")) {
    const oldBrand = "const BRAND = 'OpenChamber(new)';";
    const oneLine = "if (win && typeof args.title === 'string') win.setTitle(args.title);";
    if (src.includes(oldBrand)) {
      src = src.replace(oldBrand, "const BRAND = 'DeltaOK';");
    } else if (src.includes(oneLine)) {
      const eol = src.includes('\r\n') ? '\r\n' : '\n';
      const at = src.indexOf(oneLine);
      const lineStart = src.lastIndexOf('\n', at) + 1;
      const indent = src.slice(lineStart).match(/^\s*/)[0];
      const repl = [
        "if (win && typeof args.title === 'string') {",
        `${indent}  const BRAND = 'DeltaOK';`,
        `${indent}  const rest = args.title.split('|').slice(1).join('|').trim();`,
        `${indent}  win.setTitle(rest ? BRAND + ' | ' + rest : BRAND);`,
        `${indent}}`,
      ].join(eol);
      src = src.replace(oneLine, repl);
    } else {
      throw new Error('desktop_set_window_title 结构未识别，无法注入 DeltaOK');
    }
    fs.writeFileSync(ipcPath, src);
    console.log('[feed] desktop-ipc.cjs 品牌已改为 DeltaOK（行尾保持）');
  }

  // 1) 生成全量 manifest（verifyRelease 的信任根）
  const mfPath = path.join(PAYLOAD, 'update.json');
  const gen = spawnSync(NODE, [
    path.join(APP, 'lib', 'update-core.cjs'), '--gen',
    '--dir', PAYLOAD, '--out', mfPath, '--version', TO, '--sku', 'slim',
  ], { encoding: 'utf8', windowsHide: true });
  if (gen.status !== 0) throw new Error(`manifest 生成失败: ${gen.stderr || gen.stdout}`);

  // 2) 生成差分包
  const dDir = path.join(FEED, 'deltas');
  fs.mkdirSync(dDir, { recursive: true });
  const dFile = path.join(dDir, `c${code(TO)}-c${code(FROM)}.zip`);
  fs.rmSync(dFile, { force: true });
  console.log(`[feed] 生成差分包 ${path.basename(dFile)} ...`);
  const dg = spawnSync(NODE, [
    path.join(PACK, 'delta.js'), '--gen',
    '--base', APP, '--target', PAYLOAD,
    '--from', FROM, '--to', TO, '--out', dFile,
  ], { encoding: 'utf8', windowsHide: true });
  if (dg.status !== 0) throw new Error(`差分包生成失败: ${dg.stderr || dg.stdout}`);
  console.log(dg.stdout.trim());

  // 3) manifest 补 versionCode + deltas
  const release = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
  release.versionCode = code(TO);
  release.notes = `delta 测试包 ${FROM} -> ${TO}`;
  release.deltas = [{
    fromVersion: FROM,
    fromCode: code(FROM),
    toVersion: TO,
    toCode: code(TO),
    file: `deltas/${path.basename(dFile)}`,
    url: `http://127.0.0.1:${PORT}/deltas/${path.basename(dFile)}`,
    bytes: fs.statSync(dFile).size,
    sha256: sha256file(dFile),
    encoding: 'zip',
  }];
  fs.writeFileSync(mfPath, JSON.stringify(release, null, 2));

  const fullBytes = release.files.reduce((s, f) => s + (f.bytes || 0), 0);
  console.log(`\n[native-feed] 全量 ${release.files.length} files / ${(fullBytes / 1048576).toFixed(1)} MB`);
  console.log(`[native-feed] 差分 1 包 / ${(release.deltas[0].bytes / 1024).toFixed(1)} KB（压缩比 ${(release.deltas[0].bytes / fullBytes * 100).toFixed(3)}%）`);
  return { mfPath, root: FEED };
}

/* ---------------- resource ---------------- */
function buildResource() {
  preparePayload();
  const cur = currentVersion();
  const indexHtml = path.join(PAYLOAD, 'resources', 'web-dist', 'index.html');
  let html = fs.readFileSync(indexHtml, 'utf8');
  if (!html.includes('__HOT_UPDATE_MARKER__')) {
    const marker = `    <script>window.__HOT_UPDATE_MARKER__ = "resource-c${CODE}@${new Date().toISOString()}";</script>\n    <div id="hot-update-badge" style="position:fixed;left:12px;bottom:12px;z-index:2147483647;background:#0b7a3b;color:#fff;font:600 12px/1.4 system-ui;padding:6px 10px;border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.25)">HOT UPDATE c${CODE}</div>\n`;
    if (html.includes('</body>')) html = html.replace('</body>', marker + '  </body>');
    else html += '\n' + marker;
    fs.writeFileSync(indexHtml, html);
  }

  const outDir = path.join(FEED, 'resources');
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`[feed] 生成资源包 resource-code=${CODE}（约 17625 文件，耗时数分钟）...`);
  const rg = spawnSync(NODE, [
    path.join(PACK, 'resource.js'), '--gen',
    '--app-dir', PAYLOAD, '--out', outDir,
    '--resource-code', CODE, '--version', cur, '--sku', 'slim',
  ], { encoding: 'utf8', windowsHide: true });
  if (rg.status !== 0) throw new Error(`资源包生成失败: ${rg.stderr || rg.stdout}`);
  console.log(rg.stdout.trim());

  const zipPath = path.join(outDir, `resource-c${CODE}.zip`);
  const mfPath = path.join(FEED, 'update.json');
  const release = {
    format: 'elecmini-update/1',
    version: cur,
    versionCode: code(cur),
    sku: 'slim',
    generatedAt: new Date().toISOString(),
    updater: 'velopack',
    channel: 'stable',
    bundleSha256: sha256file(path.join(outDir, 'resource.json')),
    files: [],
    notes: `resource 热更新测试 resourceCode=${CODE}`,
    resources: [{
      sku: 'slim',
      resourceCode: Number(CODE),
      version: cur,
      url: `http://127.0.0.1:${PORT}/resources/resource-c${CODE}.zip`,
      manifest: `http://127.0.0.1:${PORT}/resources/resource.json`,
    }],
  };
  fs.writeFileSync(mfPath, JSON.stringify(release, null, 2));
  console.log(`\n[native-feed] 资源包 ${(fs.statSync(zipPath).size / 1048576).toFixed(1)} MB, resourceCode=${CODE}, app 版本保持 ${cur}`);
  return { mfPath, root: FEED };
}

/* ---------------- HTTP ---------------- */
function serve(root) {
  let requests = 0;
  let bytes = 0;
  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, `http://127.0.0.1:${PORT}`).pathname);
    } catch {
      res.writeHead(400); res.end('bad path'); return;
    }
    let file;
    if (pathname === '/update.json') {
      file = MODE === 'delta' ? path.join(root, 'payload', 'update.json') : path.join(root, 'update.json');
    } else {
      // delta 源的逐文件全量回退路径在 payload/ 下；deltas/ 在根下
      const direct = path.resolve(root, pathname.replace(/^\/+/, ''));
      const inPayload = path.resolve(root, 'payload', pathname.replace(/^\/+/, ''));
      file = fs.existsSync(direct) ? direct : inPayload;
    }
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      console.log(`[serve] 404 ${pathname}`);
      res.writeHead(404); res.end('not found'); return;
    }
    const size = fs.statSync(file).size;
    requests += 1;
    bytes += size;
    if (size > 1048576) console.log(`[serve] ${pathname} -> ${(size / 1048576).toFixed(1)} MB`);
    res.writeHead(200, {
      'Content-Type': file.endsWith('.json') ? 'application/json' : 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Content-Length': size,
    });
    fs.createReadStream(file).pipe(res);
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`\n===== ${MODE} 更新源已启动 =====`);
    console.log(`manifest: http://127.0.0.1:${PORT}/update.json`);
    if (MODE === 'delta') console.log(`目标: ${FROM} -> ${TO}（versionCode ${code(FROM)} -> ${code(TO)}）`);
    else console.log(`目标: resourceCode ${CODE}（app 版本保持 ${currentVersion()}）`);
    console.log(`期望日志: [elecmini] autoUpdater staged { files: ... }`);
    console.log('Ctrl+C 停止。\n');
  });
  setInterval(() => {
    if (requests) console.log(`[serve] 累计 ${requests} 请求 / ${(bytes / 1048576).toFixed(2)} MB`);
  }, 5000).unref();
  process.on('SIGINT', () => server.close(() => process.exit(0)));
}

if (MODE === 'delta') serve(buildDelta().root);
else if (MODE === 'resource') serve(buildResource().root);
else { console.error('--mode 必须是 delta 或 resource'); process.exit(1); }
