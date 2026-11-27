'use strict';

/**
 * Small JSON settings store mirroring the fields the OpenChamber UI reads from
 * the Electron main process. ElecMini has no `app.getPath('userData')` that is
 * per-app, so the shell owns the file.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_UPDATE_CHANNEL = 'stable';
const UPDATE_CHANNELS = new Set(['stable', 'beta']);

function defaultSettings() {
  return {
    desktopLocalPort: null,
    desktopLocalClientToken: '',
    desktopHosts: [],
    desktopDefaultHostId: null,
    desktopMinimizeToTrayEnabled: false,
    desktopKeepAwakeEnabled: false,
    desktopLaunchAtLoginEnabled: false,
    desktopUpdateChannel: DEFAULT_UPDATE_CHANNEL,
    desktopAutoUpdateEnabled: true,
    desktopMenuShortcuts: {},
    desktopLocale: null,
    desktopWindowBounds: null,
    desktopSplashColors: null,
    desktopInstallId: '',
  };
}

class SettingsStore {
  constructor(file) {
    this.file = file;
    this._root = null;
    this._mtimeMs = -1;
  }

  _statMtime() {
    try {
      return fs.statSync(this.file).mtimeMs;
    } catch {
      return 0;
    }
  }

  _load() {
    // The SSH host manager writes `desktopHosts` / `desktopSshInstances` into
    // this file directly, so refresh whenever it changes on disk.
    if (this._root && this._statMtime() === this._mtimeMs) return this._root;
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      raw = {};
    }
    this._root = { ...defaultSettings(), ...(raw && typeof raw === 'object' ? raw : {}) };
    this._mtimeMs = this._statMtime();
    if (!this._root.desktopInstallId) {
      this._root.desktopInstallId = crypto.randomUUID();
      this._flush();
    }
    return this._root;
  }

  invalidate() {
    this._root = null;
    this._mtimeMs = -1;
  }

  _flush() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this._root, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
      this._mtimeMs = this._statMtime();
    } catch {
      // Settings persistence must never take the app down.
    }
  }

  read() {
    return { ...this._load() };
  }

  get(key, fallback = undefined) {
    const root = this._load();
    return Object.prototype.hasOwnProperty.call(root, key) ? root[key] : fallback;
  }

  set(key, value) {
    const root = this._load();
    root[key] = value;
    this._flush();
    return value;
  }

  update(patch) {
    const root = this._load();
    Object.assign(root, patch || {});
    this._flush();
    return { ...root };
  }

  localClientToken() {
    return typeof this.get('desktopLocalClientToken') === 'string'
      ? this.get('desktopLocalClientToken').trim()
      : '';
  }

  installId() {
    return String(this.get('desktopInstallId') || '');
  }

  updateChannel() {
    const channel = String(this.get('desktopUpdateChannel') || '');
    return UPDATE_CHANNELS.has(channel) ? channel : DEFAULT_UPDATE_CHANNEL;
  }

  setUpdateChannel(channel) {
    const next = UPDATE_CHANNELS.has(String(channel)) ? String(channel) : DEFAULT_UPDATE_CHANNEL;
    this.set('desktopUpdateChannel', next);
    return next;
  }

  bounds() {
    const value = this.get('desktopWindowBounds');
    if (!value || typeof value !== 'object') return null;
    const width = Number(value.width);
    const height = Number(value.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 320 || height < 240) return null;
    const out = { width: Math.round(width), height: Math.round(height) };
    for (const key of ['x', 'y']) {
      const n = Number(value[key]);
      if (Number.isFinite(n)) out[key] = Math.round(n);
    }
    return out;
  }

  saveBounds(bounds) {
    if (!bounds || typeof bounds !== 'object') return;
    const width = Number(bounds.width);
    const height = Number(bounds.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) return;
    const value = { width: Math.round(width), height: Math.round(height) };
    for (const key of ['x', 'y']) {
      const n = Number(bounds[key]);
      if (Number.isFinite(n)) value[key] = Math.round(n);
    }
    this.set('desktopWindowBounds', value);
  }
}

module.exports = { SettingsStore, defaultSettings, DEFAULT_UPDATE_CHANNEL, UPDATE_CHANNELS };
