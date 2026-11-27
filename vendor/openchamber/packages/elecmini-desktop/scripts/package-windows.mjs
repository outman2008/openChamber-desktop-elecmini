#!/usr/bin/env node
/**
 * Assembles a Windows x64 "Slim" ElecMini bundle for OpenChamber.
 *
 * ElecMini's packer produces an on-disk layout (`bin/`, `runtime/`, `app/`,
 * `launcher.js`) plus a manifest. It does not build an NSIS installer or sign
 * binaries; those remain external steps (see packages/elecmini-desktop/README.md).
 *
 * Requirements:
 *   - elecmini repo checked out (ELECMINI_ROOT or --elecmini)
 *   - Windows host binary: target/release/elecmini-host.exe in that repo
 *   - Windows node.exe: --node <path> or ELECMINI_NODE_WIN
 *
 * Usage:
 *   node packages/elecmini-desktop/scripts/package-windows.mjs \
 *     --elecmini /path/to/elecmini \
 *     --node /path/to/node.exe \
 *     --out dist/elecmini-win
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(packageDir, '..', '..');

function parseArgs(argv) {
  const args = {
    elecmini: process.env.ELECMINI_ROOT || '',
    node: process.env.ELECMINI_NODE_WIN || '',
    out: path.join(packageDir, 'dist', 'win-x64'),
    stage: path.join(packageDir, 'dist', 'app'),
    version: '',
    webDist: '',
    skipInstall: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--elecmini') args.elecmini = argv[++i];
    else if (key === '--node') args.node = argv[++i];
    else if (key === '--out') args.out = path.resolve(argv[++i]);
    else if (key === '--stage') args.stage = path.resolve(argv[++i]);
    else if (key === '--version') args.version = argv[++i];
    else if (key === '--web-dist') args.webDist = path.resolve(argv[++i]);
    else if (key === '--skip-install') args.skipInstall = true;
    else if (key === '--dry-run') args.dryRun = true;
  }
  return args;
}

async function readPackageVersion() {
  try {
    const pkg = JSON.parse(await fsp.readFile(path.join(packageDir, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function copyDir(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  await fsp.cp(from, to, { recursive: true, force: true });
}

async function writeStagingApp(stage, version) {
  await fsp.rm(stage, { recursive: true, force: true });
  await fsp.mkdir(stage, { recursive: true });

  for (const file of ['main.cjs', 'preload.js']) {
    await fsp.copyFile(path.join(packageDir, file), path.join(stage, file));
  }
  await copyDir(path.join(packageDir, 'lib'), path.join(stage, 'lib'));

  const manifest = {
    name: 'openchamber-elecmini',
    productName: 'OpenChamber',
    version,
    private: true,
    main: 'main.cjs',
    description: 'OpenChamber desktop on ElecMini (system WebView)',
    dependencies: {
      '@openchamber/web': version,
      'extract-zip': '^2.0.1',
    },
    elecmini: {
      updaterUI: {
        enabled: true,
        theme: 'light',
        position: 'bottom-right',
      },
    },
  };
  await fsp.writeFile(path.join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return stage;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
  }
}

async function installRuntime(stage) {
  console.log('[package] installing @openchamber/web runtime dependencies...');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  run(npm, ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: stage });
}

async function locateWebDist(stage, explicit = '') {
  const candidates = [
    explicit,
    path.join(repoRoot, 'packages', 'web', 'dist'),
    path.join(stage, 'node_modules', '@openchamber', 'web', 'dist'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function bundleWebAssets(stage, explicitDist = '') {
  const webDist = await locateWebDist(stage, explicitDist);
  if (!webDist) {
    throw new Error('Could not find @openchamber/web dist. Run `bun run build:web` or allow npm install to fetch @openchamber/web.');
  }
  const target = path.join(stage, 'resources', 'web-dist');
  await fsp.rm(target, { recursive: true, force: true });
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.cp(webDist, target, { recursive: true, force: true });
  const iconSources = [
    path.join(packageDir, 'resources', 'icons'),
    path.join(repoRoot, 'packages', 'electron', 'resources', 'icons'),
  ];
  const icons = iconSources.find((candidate) => fs.existsSync(candidate));
  if (icons) {
    await fsp.cp(icons, path.join(stage, 'resources', 'icons'), { recursive: true, force: true });
  }
  console.log(`[package] web assets -> ${path.relative(process.cwd(), target)} (from ${webDist})`);
}

function resolveElecminiRoot(explicit) {
  const candidates = [
    explicit,
    process.env.ELECMINI_ROOT,
    path.join(repoRoot, 'node_modules', 'elecmini'),
    path.join(repoRoot, '..', 'elecmini'),
    path.join(repoRoot, '..', 'elecmini-src'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'pack', 'build.js'))) return path.resolve(candidate);
  }
  throw new Error('elecmini repository not found. Pass --elecmini <path> or set ELECMINI_ROOT.');
}

function stageWindowsHost(elecminiRoot, dryRun) {
  const hostDest = path.join(elecminiRoot, 'target', 'release', 'elecmini-host.exe');
  if (fs.existsSync(hostDest)) return hostDest;
  const localHost = path.join(elecminiRoot, 'host', 'target', 'release', 'elecmini-host.exe');
  if (fs.existsSync(localHost)) {
    if (!dryRun) {
      fs.mkdirSync(path.dirname(hostDest), { recursive: true });
      fs.copyFileSync(localHost, hostDest);
    }
    return hostDest;
  }
  const source = process.env.ELECMINI_WINDOWS_HOST || '';
  if (source && fs.existsSync(source)) {
    if (!dryRun) {
      fs.mkdirSync(path.dirname(hostDest), { recursive: true });
      fs.copyFileSync(source, hostDest);
    }
    return hostDest;
  }
  if (dryRun) return hostDest;
  throw new Error(
    `Windows host binary missing: ${hostDest}\n`
    + 'Build it on Windows with:\n'
    + '  cargo build --release -p elecmini-host --target x86_64-pc-windows-msvc\n'
    + 'then pass ELECMINI_WINDOWS_HOST=<path to elecmini-host.exe>.',
  );
}

function resolveWindowsNode(explicit, dryRun) {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`node.exe not found: ${explicit}`);
    return explicit;
  }
  if (dryRun) return '<node.exe>';
  throw new Error('Windows node.exe required: pass --node <path> or set ELECMINI_NODE_WIN.');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const version = args.version || await readPackageVersion();
  console.log(`[package] OpenChamber ${version} -> ElecMini Slim win32-x64`);
  console.log(`[package] staging: ${args.stage}`);

  await writeStagingApp(args.stage, version);
  if (!args.skipInstall) {
    if (args.dryRun) console.log('[package] (dry-run) skip npm install');
    else await installRuntime(args.stage);
  }
  await bundleWebAssets(args.stage, args.webDist);

  const elecminiRoot = resolveElecminiRoot(args.elecmini);
  const host = stageWindowsHost(elecminiRoot, args.dryRun);
  const node = resolveWindowsNode(args.node, args.dryRun);

  console.log(`[package] elecmini: ${elecminiRoot}`);
  console.log(`[package] host: ${host}`);
  console.log(`[package] node: ${node}`);

  const packArgs = [
    path.join(elecminiRoot, 'pack', 'build.js'),
    '--sku', 'slim',
    '--target', 'win32-x64',
    '--app', args.stage,
    '--out', args.out,
    '--node', node,
  ];
  if (args.dryRun) packArgs.push('--dry-run');
  // ElecMini pack/build.js 忽略 --app，只认 ELECMINI_PACK_APP 环境变量。
  run(process.execPath, packArgs, {
    cwd: elecminiRoot,
    env: { ...process.env, ELECMINI_PACK_APP: args.stage },
  });

  console.log('\n[package] done.');
  console.log(`  bundle: ${path.join(args.out, 'slim-win32-x64')}`);
  console.log('  Remaining external steps: code signing, NSIS installer, WebView2 bootstrapper (Full SKU).');
}

main().catch((error) => {
  console.error(`[package] failed: ${error.message}`);
  process.exit(1);
});
