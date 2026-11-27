'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createInvokeHandler, registerDesktopIpc, idleUpdateSnapshot, noUpdateInfo } = require('../lib/desktop-ipc.cjs');
const { buildFilterString } = require('../lib/system-open.cjs');

function fakeSettings(initial = {}) {
  const root = { desktopUpdateChannel: 'stable', desktopLocalClientToken: '', desktopInstallId: 'install-1', desktopHosts: [], ...initial };
  return {
    get: (key, fallback) => (Object.prototype.hasOwnProperty.call(root, key) ? root[key] : fallback),
    update: (patch) => Object.assign(root, patch),
    updateChannel: () => root.desktopUpdateChannel || 'stable',
    setUpdateChannel: (channel) => { root.desktopUpdateChannel = channel; return root.desktopUpdateChannel; },
    localClientToken: () => root.desktopLocalClientToken,
    installId: () => root.desktopInstallId,
    _root: root,
  };
}

function createHarness(overrides = {}) {
  const win = {
    id: 7,
    destroyed: false,
    minimized: false,
    title: '',
    isDestroyed() { return this.destroyed; },
    isMinimized() { return this.minimized; },
    minimize() { this.minimized = true; },
    maximize() { this.maximized = true; },
    unmaximize() { this.maximized = false; },
    show() {},
    focus() {},
    close() { this.destroyed = true; },
    setTitle(value) { this.title = value; },
    isFullScreen() { return false; },
  };
  const state = {
    windows: new Map([[7, win]]),
    mainWindow: win,
    localOrigin: 'http://127.0.0.1:57123',
    maximized: false,
    minimized: false,
    emitted: [],
    emitAll(event, detail) { this.emitted.push({ event, detail }); },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-elecmini-ipc-'));
  const notifications = [];
  const ctx = {
    version: '2.8.0',
    platform: 'win32',
    settings: fakeSettings(),
    paths: { settingsFile: path.join(dir, 'desktop-settings.json') },
    dialogs: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [path.join(os.homedir(), 'notes.md')] }),
      showSaveDialog: async () => ({ canceled: true }),
    },
    state,
    nativeTheme: { themeSource: 'system' },
    notify: (payload) => notifications.push(payload),
    log: () => {},
    ...overrides,
  };
  return { ctx, win, state, notifications, dir };
}

test('returns the app version', async () => {
  const { ctx } = createHarness();
  const invoke = createInvokeHandler(ctx);
  assert.equal(await invoke({ sender: { id: 7 } }, 'desktop_get_app_version', {}), '2.8.0');
});

test('reports window state and toggles maximize', async () => {
  const { ctx, state } = createHarness();
  const invoke = createInvokeHandler(ctx);
  assert.deepEqual(await invoke({ sender: { id: 7 } }, 'desktop_get_current_window_state', {}), {
    maximized: false,
    visible: true,
  });
  assert.deepEqual(await invoke({ sender: { id: 7 } }, 'desktop_toggle_current_window_maximized', {}), { maximized: true });
  assert.equal(state.maximized, true);
  assert.deepEqual(await invoke({ sender: { id: 7 } }, 'desktop_toggle_current_window_maximized', {}), { maximized: false });
});

test('theme command forwards to nativeTheme', async () => {
  const { ctx } = createHarness();
  const invoke = createInvokeHandler(ctx);
  await invoke({ sender: { id: 7 } }, 'desktop_set_window_theme', { themeMode: 'dark' });
  assert.equal(ctx.nativeTheme.themeSource, 'dark');
});

test('degrades features ElecMini cannot provide instead of throwing', async () => {
  const { ctx } = createHarness();
  const invoke = createInvokeHandler(ctx);
  assert.deepEqual(await invoke(null, 'desktop_get_launch_at_login', {}), { supported: false, enabled: false });
  assert.deepEqual(await invoke(null, 'desktop_get_minimize_to_tray', {}), { supported: false, enabled: false });
  assert.deepEqual(await invoke(null, 'desktop_get_keep_awake', {}), { supported: false, enabled: false, active: false });
  assert.deepEqual(await invoke(null, 'desktop_get_installed_apps', {}), {
    supported: false,
    apps: [],
    hasCache: false,
    isCacheStale: false,
  });
  assert.equal(await invoke(null, 'desktop_notify', {}), null);
  assert.deepEqual(await invoke(null, 'desktop_take_pending_session_links', {}), []);
});

test('desktop_notify forwards to the native notifier', async () => {
  const { ctx, notifications } = createHarness();
  const invoke = createInvokeHandler(ctx);
  await invoke(null, 'desktop_notify', { title: 'Done', body: 'Agent finished' });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, 'Done');
});

test('ssh manager is available and reads instances through the settings file', async () => {
  const { ctx } = createHarness();
  const invoke = createInvokeHandler(ctx);
  assert.deepEqual(await invoke(null, 'desktop_ssh_instances_get', {}), { instances: [] });
  const statuses = await invoke(null, 'desktop_ssh_status', {});
  assert.ok(Array.isArray(statuses));
  const logs = await invoke(null, 'desktop_ssh_logs', { id: 'missing', limit: 10 });
  assert.ok(Array.isArray(logs));
});

test('update channel and auto-update preferences', async () => {
  const { ctx } = createHarness();
  const invoke = createInvokeHandler(ctx);
  assert.deepEqual(await invoke(null, 'desktop_get_update_channel', {}), { channel: 'stable' });
  assert.deepEqual(await invoke(null, 'desktop_set_update_channel', { channel: 'beta' }), { channel: 'beta' });
  assert.deepEqual(await invoke(null, 'desktop_get_auto_update', {}), { supported: false, enabled: false });
  assert.deepEqual(await invoke(null, 'desktop_check_for_updates', {}), noUpdateInfo('2.8.0'));
  assert.deepEqual(await invoke(null, 'desktop_get_idle_update', {}), idleUpdateSnapshot());
});

test('rejects unsupported external URL protocols', async () => {
  const { ctx } = createHarness();
  const invoke = createInvokeHandler(ctx);
  await assert.rejects(() => invoke(null, 'desktop_open_external_url', { url: 'javascript:alert(1)' }), /Unsupported URL protocol/);
  await assert.rejects(() => invoke(null, 'desktop_open_external_url', { url: '' }), /URL is required/);
});

test('local URLs are not handed to the OS browser', async () => {
  const { ctx } = createHarness();
  const invoke = createInvokeHandler(ctx);
  assert.equal(await invoke(null, 'desktop_open_external_url', { url: 'http://127.0.0.1:57123/session/1' }), null);
});

test('read_file keeps the Electron path policy', async () => {
  const { ctx } = createHarness();
  const invoke = createInvokeHandler(ctx);
  await assert.rejects(
    () => invoke(null, 'desktop_read_file', { path: path.join(path.parse(os.homedir()).root, 'outside.txt') }),
    /outside the allowed workspace/,
  );
  await assert.rejects(
    () => invoke(null, 'desktop_read_file', { path: path.join(os.homedir(), '.ssh', 'id_ed25519') }),
    /not allowed/,
  );
});

test('unknown commands surface an explicit error', async () => {
  const { ctx } = createHarness();
  const invoke = createInvokeHandler(ctx);
  await assert.rejects(() => invoke(null, 'desktop_no_such_command', {}), /unsupported command/);
});

test('registerDesktopIpc forwards the preload payload shape', async () => {
  const handlers = new Map();
  const ipcMain = {
    handle(channel, fn) { handlers.set(channel, fn); },
  };
  const { ctx, state } = createHarness();
  registerDesktopIpc({ ipcMain, dialogs: ctx.dialogs, ctx });
  const handler = handlers.get('openchamber:invoke');
  assert.equal(typeof handler, 'function');
  const value = await handler({ sender: { id: 7 } }, { command: 'desktop_get_app_version', args: {} });
  assert.equal(value, '2.8.0');
  assert.equal(handlers.has('openchamber:dialog:open'), true);
  assert.equal(handlers.has('openchamber:file:grant-existing'), true);
  assert.ok(state.mainWindow);
});

test('dialog bridge returns plain paths when no grant is requested', async () => {
  const handlers = new Map();
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn) };
  const { ctx } = createHarness();
  registerDesktopIpc({ ipcMain, dialogs: ctx.dialogs, ctx });
  const selected = await handlers.get('openchamber:dialog:open')({ sender: { id: 7 } }, { directory: false });
  assert.equal(selected, path.join(os.homedir(), 'notes.md'));
  const granted = await handlers.get('openchamber:dialog:open')({ sender: { id: 7 } }, { returnGrant: true });
  assert.deepEqual(granted, { path: path.join(os.homedir(), 'notes.md') });
});

test('windows filter string includes a fallback entry', () => {
  const filter = buildFilterString([{ name: 'Markdown', extensions: ['md', 'mdx'] }]);
  assert.equal(filter, 'Markdown (*.md;*.mdx)|*.md;*.mdx|All files (*.*)|*.*');
  assert.equal(buildFilterString([]), 'All files (*.*)|*.*');
});
