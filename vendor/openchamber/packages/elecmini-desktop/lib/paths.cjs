'use strict';

/**
 * Path resolution for the ElecMini desktop shell.
 *
 * ElecMini mounts the app directory as `<sku>/app` and runs `main.cjs` from
 * there. The web UI/dist and the server package live either in
 * `resources/web-dist` (packaged) or in the monorepo workspace (dev).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function platformConfigBase(platform, env) {
  const home = os.homedir();
  if (platform === 'win32') {
    return env.APPDATA || path.join(home, 'AppData', 'Roaming');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support');
  }
  return env.XDG_CONFIG_HOME || path.join(home, '.config');
}

function resolveUserDataDir({ platform = process.platform, env = process.env } = {}) {
  const override = String(env.OPENCHAMBER_DESKTOP_USER_DATA_DIR || '').trim();
  if (override) return path.resolve(override);
  return path.join(platformConfigBase(platform, env), 'OpenChamber');
}

function uniqueExisting(candidates) {
  const seen = new Set();
  const out = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (fs.existsSync(resolved)) out.push(resolved);
  }
  return out;
}

function resolvePaths({ appDir = path.resolve(__dirname, '..'), platform = process.platform, env = process.env } = {}) {
  const userDataDir = resolveUserDataDir({ platform, env });
  const resourcesDir = path.resolve(env.OPENCHAMBER_RESOURCES_DIR || path.join(appDir, 'resources'));
  // Packaged layout first, then local monorepo checkout.
  const distCandidates = uniqueExisting([
    env.OPENCHAMBER_DIST_DIR,
    path.join(resourcesDir, 'web-dist'),
    path.join(appDir, 'node_modules', '@openchamber', 'web', 'dist'),
    path.resolve(appDir, '..', 'web', 'dist'),
  ]);
  return {
    appDir,
    resourcesDir,
    userDataDir,
    distDir: distCandidates[0] || null,
    preloadPath: path.join(appDir, 'preload.js'),
    settingsFile: path.join(userDataDir, 'desktop-settings.json'),
    hostsFile: path.join(userDataDir, 'desktop-hosts.json'),
    logDir: path.join(userDataDir, 'logs'),
  };
}

module.exports = { resolvePaths, resolveUserDataDir, platformConfigBase };
