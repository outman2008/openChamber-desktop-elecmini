/*
 * OpenChamber renderer preload for the ElecMini desktop shell.
 *
 * ElecMini injects this file as an initialization script into the page realm
 * (there is no Electron contextIsolation), so it must only use the restricted
 * `require('electron')` shim: contextBridge + ipcRenderer.
 *
 * It reproduces the globals that packages/electron/preload.mjs and
 * main.mjs#buildInitScript expose, so packages/ui takes the desktop code path.
 */

const { contextBridge, ipcRenderer } = require('electron');

const platform = (() => {
  const ua = String((typeof navigator !== 'undefined' && navigator.userAgent) || '');
  if (/Windows/i.test(ua)) return 'win32';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'darwin';
  return 'linux';
})();

const origin = (() => {
  try {
    return typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : '';
  } catch {
    return '';
  }
})();

const listeners = new Map();

const dispatchNativeEvent = (event, detail) => {
  const set = listeners.get(event);
  if (set) {
    for (const handler of Array.from(set)) {
      try {
        handler({ payload: detail });
      } catch (error) {
        console.error(`[elecmini:preload] listener failed for ${event}:`, error);
      }
    }
  }
  try {
    const domEvent = detail === undefined ? new Event(event) : new CustomEvent(event, { detail });
    window.dispatchEvent(domEvent);
  } catch (error) {
    console.error(`[elecmini:preload] failed to dispatch DOM event ${event}:`, error);
  }
};

ipcRenderer.on('openchamber:emit', (_event, payload) => {
  if (!payload || typeof payload !== 'object') return;
  const event = typeof payload.event === 'string' ? payload.event : '';
  if (!event) return;
  dispatchNativeEvent(event, payload.detail);
});

const addListener = (event, handler) => {
  if (!listeners.has(event)) listeners.set(event, new Set());
  const set = listeners.get(event);
  set.add(handler);
  return () => {
    const current = listeners.get(event);
    if (!current) return;
    current.delete(handler);
    if (current.size === 0) listeners.delete(event);
  };
};

const invoke = (command, args) => ipcRenderer.invoke('openchamber:invoke', { command, args: args || {} });

const desktopBridge = {
  invoke,
  openDialog: (options) => ipcRenderer.invoke('openchamber:dialog:open', options || {}),
  grantFileAccess: (filePath) => ipcRenderer.invoke('openchamber:file:grant-existing', filePath),
  openExternal: (url) => invoke('desktop_open_external_url', { url }),
  listen: async (event, handler) => addListener(event, handler),
  // ElecMini has no webUtils.getPathForFile; drag-and-drop falls back to upload.
  pathForFile: () => '',
  pickThemeFile: () => invoke('desktop_pick_theme_file', {}),
};

if (origin) {
  contextBridge.exposeInMainWorld('__OPENCHAMBER_LOCAL_ORIGIN__', origin);
  contextBridge.exposeInMainWorld('__OPENCHAMBER_API_BASE_URL__', origin);
}

contextBridge.exposeInMainWorld('__OPENCHAMBER_ELECTRON__', {
  runtime: 'electron',
  arch: '',
  // The native tray is implemented for Windows in host/src/tray.rs; other
  // platforms still hit ElecMini's P2 fallback.
  trayEnabled: platform === 'win32',
  nativeFrame: true,
});

contextBridge.exposeInMainWorld('__OPENCHAMBER_PLATFORM__', platform);
contextBridge.exposeInMainWorld('__OPENCHAMBER_DESKTOP__', desktopBridge);

// [FIX] OpenChamber 2.8 前端用 __OPENCHAMBER_DESKTOP_BOOT_OUTCOME__ 判定桌面启动结果，
// 缺失时 FT() 返回 "not-injected"，splash 永不移除（白屏）。ElecMini 本地服务器已就绪，
// 故注入 { target:"local", status:"ok" }。
contextBridge.exposeInMainWorld('__OPENCHAMBER_DESKTOP_BOOT_OUTCOME__', {
  target: 'local',
  status: 'ok',
});
