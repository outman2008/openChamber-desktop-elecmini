'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-elecmini-'));
const distDir = path.join(tempRoot, 'web-dist');
fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>OpenChamber</title>');

const instances = [];
let seq = 0;

class FakeBrowserWindow extends EventEmitter {
  constructor(options = {}) {
    super();
    this.id = ++seq;
    this.options = options;
    this.destroyed = false;
    this.url = '';
    this.webContents = new EventEmitter();
    this.webContents.send = () => {};
    instances.push(this);
  }
  isDestroyed() { return this.destroyed; }
  isMinimized() { return false; }
  getBounds() { return { width: 1280, height: 820 }; }
  loadURL(url) { this.url = url; return Promise.resolve(); }
  setTitle() {}
  show() {}
  focus() {}
  minimize() {}
  maximize() {}
  close() { this.destroyed = true; this.emit('closed'); }
  isFullScreen() { return false; }
}

const ipcHandlers = new Map();
const fakeElectron = {
  app: {
    whenReady: () => Promise.resolve(),
    quit: () => {},
    exit: () => {},
    on: () => {},
  },
  BrowserWindow: FakeBrowserWindow,
  ipcMain: { handle: (channel, fn) => ipcHandlers.set(channel, fn), on: () => {} },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
  },
  nativeTheme: { themeSource: 'system' },
  Menu: {
    buildFromTemplate: (template) => ({ template }),
    setApplicationMenu: () => {},
  },
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return originalLoad.call(this, request, parent, isMain);
};

process.env.ELECMINI_DESKTOP_NO_AUTOSTART = '1';
process.env.ELECMINI_DESKTOP_DISABLE_TRAY = '1';
process.env.OPENCHAMBER_DESKTOP_USER_DATA_DIR = path.join(tempRoot, 'userdata');
process.env.OPENCHAMBER_DIST_DIR = distDir;

const { createDesktopShell } = require('../main.cjs');

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('shell boots the fallback server and loads a loopback URL', async () => {
  const shell = createDesktopShell({ appDir: path.resolve(__dirname, '..'), platform: 'win32' });
  const { win, server } = await shell.startPromise;
  assert.ok(win, 'main window created');
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(win.url, server.url);
  assert.ok(instances.length >= 1);
  assert.equal(instances[0].options.title, 'OpenChamber');
  assert.equal(instances[0].options.width, 1280);
  assert.ok(ipcHandlers.has('openchamber:invoke'));
  await shell.shutdown('test');
});
