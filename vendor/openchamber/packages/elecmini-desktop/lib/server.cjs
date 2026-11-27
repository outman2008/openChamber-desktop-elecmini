'use strict';

/**
 * Boots the OpenChamber web UI server inside the ElecMini Node sidecar.
 *
 * The Electron shell does the same thing (`startWebUiServer` from
 * `@openchamber/web`), then points a BrowserWindow at the loopback URL. Here
 * the BrowserWindow is an ElecMini window backed by WebView2.
 */

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PORT = 57123;
const LOOPBACK = '127.0.0.1';

function isPortFree(port, host = LOOPBACK, timeoutMs = 400) {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (free) => {
      if (settled) return;
      settled = true;
      try {
        server.close();
      } catch {
        // ignore
      }
      resolve(free);
    };
    server.once('error', () => finish(false));
    server.once('listening', () => finish(true));
    server.listen({ port, host, exclusive: true });
    setTimeout(() => finish(false), timeoutMs).unref?.();
  });
}

function pickUnusedPort(host = LOOPBACK) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ port: 0, host }, () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function choosePort(preferred) {
  const candidates = [Number(preferred), DEFAULT_PORT].filter((port) => Number.isFinite(port) && port > 0);
  for (const port of candidates) {
    if (await isPortFree(port)) return port;
  }
  return pickUnusedPort();
}

function applyServerEnv({ distDir, userDataDir, env = process.env }) {
  const injected = {
    OPENCHAMBER_HOST: LOOPBACK,
    OPENCHAMBER_RUNTIME: 'desktop',
    OPENCHAMBER_DESKTOP_NOTIFY: 'false',
    OPENCHAMBER_SKIP_API_COMPRESSION: env.OPENCHAMBER_SKIP_API_COMPRESSION || 'true',
    OPENCHAMBER_OPENCODE_CWD: env.OPENCHAMBER_OPENCODE_CWD || path.join(userDataDir, 'opencode'),
    NO_PROXY: env.NO_PROXY || 'localhost,127.0.0.1',
    no_proxy: env.no_proxy || 'localhost,127.0.0.1',
  };
  if (distDir) injected.OPENCHAMBER_DIST_DIR = distDir;
  Object.assign(env, injected);
  return injected;
}

function resolveServerSpecifier(env = process.env) {
  return String(env.OPENCHAMBER_SERVER_MODULE || '@openchamber/web/server/index.js');
}

function resolveBuiltInExtensionsDir({ appDir, distDir }) {
  const candidates = [
    path.join(appDir, 'node_modules', '@openchamber', 'web', 'build', 'server', 'built-in-extensions'),
    distDir ? path.join(distDir, '..', 'build', 'server', 'built-in-extensions') : null,
    path.resolve(appDir, '..', 'web', 'build', 'server', 'built-in-extensions'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * @param {object} options
 * @param {string|null} options.distDir
 * @param {string} options.userDataDir
 * @param {string} options.appDir
 * @param {number|null} [options.preferredPort]
 * @param {object} [options.env]
 * @param {string} [options.version]
 * @param {(payload: unknown) => void} [options.onDesktopNotification]
 * @param {(msg: string, detail?: unknown) => void} [options.log]
 */
async function startLocalServer({
  distDir,
  userDataDir,
  appDir,
  preferredPort = null,
  env = process.env,
  version = '0.0.0',
  onDesktopNotification = null,
  log = () => {},
}) {
  if (!distDir) {
    throw new Error('OpenChamber web dist not found (resources/web-dist or packages/web/dist)');
  }
  if (env.OPENCHAMBER_SKIP_LOCAL_SERVER === '1' && env.OPENCHAMBER_SERVER_URL) {
    const external = String(env.OPENCHAMBER_SERVER_URL).trim();
    log('[elecmini] using external server', external);
    return {
      url: external,
      port: new URL(external).port ? Number(new URL(external).port) : 0,
      handle: null,
      stop: async () => {},
    };
  }

  applyServerEnv({ distDir, userDataDir, env });
  const port = await choosePort(preferredPort);
  const specifier = resolveServerSpecifier(env);
  const mod = await import(specifier);
  if (typeof mod.startWebUiServer !== 'function') {
    throw new Error(`${specifier} does not export startWebUiServer`);
  }

  const handle = await mod.startWebUiServer({
    port,
    host: LOOPBACK,
    apiOnly: false,
    attachSignals: false,
    exitOnShutdown: false,
    uiPassword: null,
    builtInExtensionsDir: resolveBuiltInExtensionsDir({ appDir, distDir }),
    ...(typeof onDesktopNotification === 'function' ? { onDesktopNotification } : {}),
    desktopUpdater: {
      check: async () => ({
        available: false,
        currentVersion: version,
        version: null,
        body: null,
        date: null,
        installBlocked: 'desktop-host',
      }),
      install: async () => ({
        available: false,
        currentVersion: version,
        version: null,
        body: null,
        date: null,
        installBlocked: 'desktop-host',
      }),
      restart: async () => {},
    },
  });

  const actualPort = typeof handle.getPort === 'function' ? handle.getPort() || port : port;
  const url = `http://${LOOPBACK}:${actualPort}`;
  log('[elecmini] local server ready', url);

  return {
    url,
    port: actualPort,
    handle,
    stop: async () => {
      try {
        if (handle && typeof handle.stop === 'function') await handle.stop({ exitProcess: false });
      } catch {
        // best effort
      }
    },
  };
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function errorPageHtml({ message, distDir }) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>OpenChamber</title>
<style>body{font:14px/1.5 system-ui,Segoe UI,sans-serif;background:#111;color:#eee;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{max-width:640px;padding:32px;border:1px solid #333;border-radius:12px;background:#1a1a1a}
h1{font-size:18px;margin:0 0 12px}pre{white-space:pre-wrap;background:#000;padding:12px;border-radius:8px;color:#f88}</style>
</head><body><main><h1>OpenChamber 无法启动本地服务</h1>
<p>ElecMini 桌面壳未能加载 OpenChamber Web 服务。</p>
<pre>${escapeHtml(message)}</pre>
<p>Web 资源目录：<code>${escapeHtml(distDir || '(missing)')}</code></p>
</main></body></html>`;
}

/**
 * Last-resort local server so the window never shows a blank page.
 */
function createFallbackServer({ message, distDir, log = () => {} }) {
  return new Promise((resolve) => {
    const html = errorPageHtml({ message, distDir });
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    });
    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      const url = `http://${LOOPBACK}:${port}`;
      log('[elecmini] fallback error server ready', url);
      resolve({
        url,
        port,
        handle: null,
        stop: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

module.exports = {
  DEFAULT_PORT,
  LOOPBACK,
  isPortFree,
  pickUnusedPort,
  choosePort,
  startLocalServer,
  createFallbackServer,
  applyServerEnv,
};
