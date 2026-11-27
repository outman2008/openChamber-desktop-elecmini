'use strict';

/**
 * Auto-update adapter for the ElecMini desktop shell.
 *
 * OpenChamber's Electron build uses `electron-updater`. ElecMini has a different
 * updater core (`pack/update.js`): signed manifest (`elecmini-update/1`) with
 * per-file sha256 + bundle digest + a staged apply with rollback. This module
 * connects the shell's `desktop_*_update` commands to that core.
 *
 * Feed convention (set `OPENCHAMBER_UPDATE_MANIFEST_URL` or the
 * `desktopUpdateManifestUrl` setting):
 *   https://example.com/openchamber/{channel}/update.json
 * with `{channel}`, `{platform}`, `{arch}` placeholders. The manifest must add a
 * `downloadUrl` (or `url`) pointing at a zip whose contents are the app files
 * listed in `files`.
 */

const fsp = require('node:fs/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const core = require('./update-core.cjs');

const MANIFEST_FORMAT = 'elecmini-update/1';

function parseVersion(value) {
  return String(value || '')
    .split('-')[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  const length = Math.max(a.length, b.length, 3);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function resolveManifestUrl({ channel, template }) {
  const raw = String(template || process.env.OPENCHAMBER_UPDATE_MANIFEST_URL || '').trim();
  if (!raw) return null;
  return raw
    .replace(/\{channel\}/g, encodeURIComponent(channel || 'stable'))
    .replace(/\{platform\}/g, process.platform)
    .replace(/\{arch\}/g, process.arch);
}

async function fetchJson(url, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) throw new Error(`Update feed responded ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function downloadToFile(url, destination, timeoutMs = 10 * 60_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!response.ok || !response.body) throw new Error(`Update download responded ${response.status}`);
    const file = fs.createWriteStream(destination);
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await new Promise((resolve, reject) => file.write(Buffer.from(value), (error) => (error ? reject(error) : resolve())));
      }
    } finally {
      await new Promise((resolve) => file.end(resolve));
    }
    return destination;
  } finally {
    clearTimeout(timer);
  }
}

function noUpdateInfo(version) {
  return {
    available: false,
    downloaded: false,
    currentVersion: version,
    version: null,
    body: null,
    date: null,
  };
}

function validateManifest(release) {
  if (!release || typeof release !== 'object') throw new Error('Update manifest is not an object');
  if (release.format !== MANIFEST_FORMAT) throw new Error(`Unsupported update manifest format: ${String(release.format)}`);
  if (typeof release.version !== 'string' || !release.version.trim()) throw new Error('Update manifest is missing version');
  if (!Array.isArray(release.files) || release.files.length === 0) throw new Error('Update manifest is missing files');
  if (typeof release.bundleSha256 !== 'string' || !release.bundleSha256) throw new Error('Update manifest is missing bundleSha256');
}

function resolveDownloadUrl(release, manifestUrl) {
  const raw = typeof release.downloadUrl === 'string' ? release.downloadUrl
    : typeof release.url === 'string' ? release.url
      : release.download && typeof release.download.url === 'string' ? release.download.url
        : '';
  if (!raw) return null;
  return new URL(raw, manifestUrl).toString();
}

function createUpdater({ version, appDir, settings, log = () => {}, quit = () => {} }) {
  let pending = null;

  const channel = () => settings.updateChannel();
  const manifestUrl = () => resolveManifestUrl({ channel: channel(), template: settings.get('desktopUpdateManifestUrl') });

  const check = async () => {
    const url = manifestUrl();
    if (!url) return noUpdateInfo(version);
    const release = await fetchJson(url);
    validateManifest(release);
    const signature = core.verifySignature(release, process.env.OPENCHAMBER_UPDATE_PUBKEY || undefined);
    if (!signature.ok) throw new Error(`Update signature check failed: ${signature.problems.join('; ')}`);
    const available = compareVersions(release.version, version) > 0;
    pending = available ? { release, manifestUrl: url } : null;
    return {
      available,
      downloaded: false,
      currentVersion: version,
      version: available ? release.version : null,
      body: typeof release.notes === 'string' ? release.notes : typeof release.body === 'string' ? release.body : null,
      date: typeof release.generatedAt === 'string' ? release.generatedAt : null,
    };
  };

  const downloadAndInstall = async () => {
    if (!pending) {
      const info = await check();
      if (!info.available) return info;
    }
    const { release, manifestUrl: url } = pending;
    const downloadUrl = resolveDownloadUrl(release, url);
    if (!downloadUrl) throw new Error('Update manifest has no downloadUrl');

    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'openchamber-update-'));
    const archive = path.join(tempRoot, 'update.zip');
    const staging = path.join(tempRoot, 'staging');
    await fsp.mkdir(staging, { recursive: true });

    log('[elecmini] downloading update', { version: release.version, url: downloadUrl });
    await downloadToFile(downloadUrl, archive);

    const extractZip = require('extract-zip');
    await extractZip(archive, { dir: staging });

    const verification = core.verifyRelease(release, staging, process.env.OPENCHAMBER_UPDATE_PUBKEY || undefined);
    if (!verification.ok) {
      throw new Error(`Update verification failed: ${verification.problems.join('; ')}`);
    }

    const backupDir = path.join(path.dirname(appDir), `app-backup-${Date.now()}`);
    const helper = path.join(__dirname, 'update-apply.cjs');
    log('[elecmini] staging update, applying after exit', { staging, backupDir });
    const child = spawn(
      process.execPath,
      [helper, String(process.pid), staging, appDir, backupDir],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.on('error', (error) => log('[elecmini] failed to spawn update helper', error));
    child.unref();

    setTimeout(() => {
      try {
        quit('update-install');
      } catch {
        // ignore
      }
    }, 500);

    return {
      available: true,
      downloaded: true,
      currentVersion: version,
      version: release.version,
      body: typeof release.notes === 'string' ? release.notes : null,
      date: typeof release.generatedAt === 'string' ? release.generatedAt : null,
    };
  };

  return {
    isSupported: () => Boolean(manifestUrl()),
    check,
    downloadAndInstall,
  };
}

module.exports = { createUpdater, compareVersions, resolveManifestUrl, noUpdateInfo, MANIFEST_FORMAT };
