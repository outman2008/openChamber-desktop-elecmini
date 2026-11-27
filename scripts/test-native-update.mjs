#!/usr/bin/env node
/**
 * ElecMini 内置 autoUpdater（runtime/modules/auto-updater.js）本地更新源。
 *
 * 与 test-auto-update.mjs 的 zip 源不同：内置组件按 manifest.files[] 逐文件下载，
 * 因此这里直接把 payload 目录按原始相对路径提供 HTTP 服务。
 *
 *   node test-native-update.mjs --port 18765 --version 2.8.102
 *
 * 设置 desktopUpdateManifestUrl = http://127.0.0.1:18765/update.json
 * 触发：
 *   await window.__OPENCHAMBER_DESKTOP__.invoke('desktop_check_for_updates', {})
 *   await window.__OPENCHAMBER_DESKTOP__.invoke('desktop_download_and_install_update', {})
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// 指向已构建的 ElecMini SKU 目录；默认仓库内相对路径，可用 OC_SKU_DIR 覆盖。
const SKU = process.env.OC_SKU_DIR || path.join(ROOT, '..', 'dist-v110-fixed', 'slim-win32-x64');
const APP = path.join(SKU, 'app');
const NODE = path.join(SKU, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const PORT = Number(arg('--port', '18765'));
const VERSION = arg('--version', '2.8.102');
const OUT = path.resolve(arg('--out', path.join(os.tmpdir(), 'oc-native-feed')));
const PAYLOAD = path.join(OUT, 'payload');
const MANIFEST = path.join(PAYLOAD, 'update.json');
const MARKER = 'ELECMINI_NATIVE_UPDATE_MARKER.txt';

fs.mkdirSync(OUT, { recursive: true });

console.log(`[native-feed] 复制 app/ -> payload（${VERSION}）...`);
fs.rmSync(PAYLOAD, { recursive: true, force: true });
fs.mkdirSync(PAYLOAD, { recursive: true });
fs.cpSync(APP, PAYLOAD, { recursive: true });
fs.writeFileSync(path.join(PAYLOAD, MARKER), `native updater ${VERSION}\n`);

const pkgPath = path.join(PAYLOAD, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.version = VERSION;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));

// 升级后可直观看到标题变化（IPC 层改写品牌名）
const payloadIpc = path.join(PAYLOAD, 'lib', 'desktop-ipc.cjs');
let ipcSrc = fs.readFileSync(payloadIpc, 'utf8');
if (!ipcSrc.includes("const BRAND = 'OpenChamber(new)';")) {
  const anchor = [
    '    desktop_set_window_title: (event, args) => {',
    '      const win = resolveWindow(event);',
    "      if (win && typeof args.title === 'string') win.setTitle(args.title);",
    '      return null;',
    '    },',
  ].join('\n');
  const repl = [
    '    desktop_set_window_title: (event, args) => {',
    '      const win = resolveWindow(event);',
    "      if (win && typeof args.title === 'string') {",
    "        const BRAND = 'OpenChamber(new)';",
    "        const rest = args.title.split('|').slice(1).join('|').trim();",
    "        win.setTitle(rest ? BRAND + ' | ' + rest : BRAND);",
    '      }',
    '      return null;',
    '    },',
  ].join('\n');
  if (!ipcSrc.includes(anchor)) throw new Error('desktop_set_window_title anchor not found');
  fs.writeFileSync(payloadIpc, ipcSrc.replace(anchor, repl));
}

const gen = spawnSync(NODE, [
  path.join(APP, 'lib', 'update-core.cjs'), '--gen',
  '--dir', PAYLOAD, '--out', MANIFEST, '--version', VERSION, '--sku', 'slim',
], { encoding: 'utf8', windowsHide: true });
if (gen.status !== 0) throw new Error(`manifest 生成失败: ${gen.stderr || gen.stdout}`);
const release = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
release.notes = `内置 autoUpdater 测试包 ${VERSION}`;
fs.writeFileSync(MANIFEST, JSON.stringify(release, null, 2));
console.log(`[native-feed] manifest: ${release.files.length} files, ${(release.bundleSha256 || '').slice(0, 12)}...`);

let requests = 0;
let bytes = 0;
const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, `http://127.0.0.1:${PORT}`).pathname);
  } catch {
    res.writeHead(400); res.end('bad path'); return;
  }
  const rel = pathname === '/update.json' ? 'update.json' : pathname.replace(/^\/+/, '');
  const file = path.resolve(PAYLOAD, rel);
  if (!file.startsWith(PAYLOAD + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404); res.end('not found'); return;
  }
  const size = fs.statSync(file).size;
  requests += 1;
  bytes += size;
  res.writeHead(200, {
    'Content-Type': file.endsWith('.json') ? 'application/json' : 'application/octet-stream',
    'Cache-Control': 'no-store',
    'Content-Length': size,
  });
  fs.createReadStream(file).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('\n===== 内置 autoUpdater 更新源已启动 =====');
  console.log(`manifest: http://127.0.0.1:${PORT}/update.json`);
  console.log(`目标版本: ${VERSION}（manifest ${release.files.length} files）`);
  console.log('settings: desktopUpdateManifestUrl = http://127.0.0.1:18765/update.json');
  console.log('Ctrl+C 停止。\n');
});

let printed = false;
setInterval(() => {
  if (requests > 0 && (requests % 2000 === 0 || (!printed && requests > 200))) {
    printed = true;
    console.log(`[native-feed] served ${requests} requests / ${(bytes / 1048576).toFixed(1)} MB`);
  }
}, 1000).unref();

process.on('SIGINT', () => server.close(() => process.exit(0)));
