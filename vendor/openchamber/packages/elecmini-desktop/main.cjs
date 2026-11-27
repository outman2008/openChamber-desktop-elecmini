'use strict';

/**
 * OpenChamber desktop shell on ElecMini.
 *
 * Replaces packages/electron's Chromium runtime with ElecMini: the UI is the
 * same React app served by `@openchamber/web`, rendered in the system WebView
 * (WebView2 on Windows). Only the privileged desktop boundary is reimplemented
 * here, using the subset of the Electron API that ElecMini actually supports.
 *
 *   require('electron') → ElecMini shim → tao window + wry WebView
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, ipcMain, dialog, nativeTheme, Menu, Tray } = require('electron');

const { resolvePaths } = require('./lib/paths.cjs');
const { SettingsStore } = require('./lib/settings.cjs');
const { startLocalServer, createFallbackServer } = require('./lib/server.cjs');
const { registerDesktopIpc } = require('./lib/desktop-ipc.cjs');
const { createDialogApi } = require('./lib/system-open.cjs');
const { createNotifier } = require('./lib/notify.cjs');
const { createTray } = require('./lib/tray.cjs');
// 内置 autoUpdater 为默认实现；OPENCHAMBER_UPDATER=legacy 可切回旧的 zip 适配器
const { createUpdater } = require('./lib/updater.cjs');
const { createNativeUpdater } = require('./lib/native-updater.cjs');
const createActiveUpdater = process.env.OPENCHAMBER_UPDATER === 'legacy'
  ? createUpdater
  : createNativeUpdater;

const APP_NAME = 'OpenChamber';
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 820;
const MIN_WIDTH = 860;
const MIN_HEIGHT = 560;

function readVersion(appDir) {
  for (const candidate of [path.join(appDir, 'package.json')]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (pkg && typeof pkg.version === 'string' && pkg.version) return pkg.version;
    } catch {
      // ignore
    }
  }
  return '0.0.0';
}

function createLogger(logDir) {
  let stream = null;
  try {
    fs.mkdirSync(logDir, { recursive: true });
    stream = fs.createWriteStream(path.join(logDir, 'desktop.log'), { flags: 'a' });
  } catch {
    stream = null;
  }
  return (message, detail) => {
    const suffix = detail === undefined ? '' : ` ${safeStringify(detail)}`;
    const line = `${new Date().toISOString()} ${message}${suffix}`;
    try {
      console.error(line);
    } catch {
      // ignore
    }
    try {
      stream?.write(`${line}\n`);
    } catch {
      // ignore
    }
  };
}

function safeStringify(value) {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function normalizeBounds(saved) {  const width = saved && Number.isFinite(saved.width) ? Math.max(MIN_WIDTH, saved.width) : DEFAULT_WIDTH;
  const height = saved && Number.isFinite(saved.height) ? Math.max(MIN_HEIGHT, saved.height) : DEFAULT_HEIGHT;
  const bounds = { width, height };
  if (saved && Number.isFinite(saved.x)) bounds.x = saved.x;
  if (saved && Number.isFinite(saved.y)) bounds.y = saved.y;
  return bounds;
}

function resolveTrayIcon(appDir, resourcesDir) {
  const candidates = [
    path.join(resourcesDir, 'icons', 'app-icon.png'),
    path.join(resourcesDir, 'icons', 'icon.ico'),
    path.resolve(appDir, '..', 'electron', 'resources', 'icons', 'app-icon.png'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Builds the desktop shell. Exported for tests; ElecMini calls it automatically
 * through the `require()` of this module.
 */
function createDesktopShell({ appDir = __dirname, platform = process.platform } = {}) {
  const paths = resolvePaths({ appDir, platform });
  const version = readVersion(appDir);
  const log = createLogger(paths.logDir);
  const settings = new SettingsStore(paths.settingsFile);
  const dialogs = createDialogApi({ platform, electronDialog: dialog });

  const state = {
    version,
    platform,
    paths,
    settings,
    dialogs,
    log,
    nativeTheme,
    windows: new Map(),
    mainWindow: null,
    localOrigin: null,
    server: null,
    maximized: false,
    minimized: false,
    quitting: false,
  };

  const emit = (win, event, detail) => {
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return;
    try {
      win.webContents.send('openchamber:emit', { event, detail });
    } catch (error) {
      log('[elecmini] failed to emit renderer event', error);
    }
  };
  state.emit = emit;
  state.emitAll = (event, detail) => {
    for (const win of state.windows.values()) emit(win, event, detail);
  };

  const showMainWindow = () => {
    const win = state.mainWindow;
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return;
    try {
      if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore?.();
      win.show?.();
      win.focus?.();
      state.minimized = false;
    } catch (error) {
      log('[elecmini] failed to focus main window', error);
    }
  };
  state.showMainWindow = showMainWindow;

  state.relaunch = () => {
    try {
      const child = spawn(process.execPath, process.argv.slice(1), {
        cwd: process.cwd(),
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', (error) => log('[elecmini] relaunch failed', error));
      child.unref();
    } catch (error) {
      log('[elecmini] relaunch failed', error);
    }
    setTimeout(() => {
      void shutdown('relaunch');
    }, 100);
  };

  state.updater = createActiveUpdater({
    version,
    appDir,
    settings,
    log,
    // 前端进度条监听 openchamber:update-progress（Started/Progress/Finished）。
    // 不转发时进度条会一直停在 0%。
    onProgress: (payload) => {
      try {
        state.emitAll('openchamber:update-progress', payload);
      } catch (error) {
        log('[elecmini] failed to emit update progress', error);
      }
    },
    quit: (reason) => {
      void shutdown(reason || 'update-install');
    },
  });

  // createInvokeHandler 从 ctx 解构 state；ctx 即 state 本身，需自引用。
  state.state = state;
  const ipc = registerDesktopIpc({ ipcMain, dialogs, ctx: state });
  state.shutdownSsh = ipc.shutdownSsh;

  const notifier = createNotifier({
    platform,
    isAnyWindowFocused: () => {
      for (const win of state.windows.values()) {
        try {
          if (typeof win.isFocused === 'function' && win.isFocused()) return true;
        } catch {
          // ignore
        }
      }
      return false;
    },
    getWindows: () => Array.from(state.windows.values()),
    log,
  });
  state.notify = (payload) => notifier.show(payload);

  let boundsTimer = null;
  const persistBounds = (win) => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      try {
        const bounds = win.getBounds();
        state.settings.saveBounds(bounds);
      } catch {
        // ignore
      }
    }, 400);
    boundsTimer.unref?.();
  };

  function createMainWindow(url) {
    const bounds = normalizeBounds(state.settings.bounds());
    const win = new BrowserWindow({
      ...bounds,
      title: APP_NAME,
      backgroundColor: '#101010',
      webPreferences: {
        // ElecMini injects appDir/preload.js for every window; the path is
        // recorded for parity with Electron call sites.
        preload: paths.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    state.windows.set(win.id, win);
    state.mainWindow = win;

    win.on('maximize', () => {
      state.maximized = true;
    });
    win.on('resize', () => persistBounds(win));
    win.on('closed', () => {
      state.windows.delete(win.id);
      if (state.mainWindow === win) state.mainWindow = null;
      if (!state.quitting && state.windows.size === 0) {
        void shutdown('window-all-closed');
      }
    });

    win.webContents.on('did-finish-load', () => {
      log('[elecmini] renderer loaded', url);
    });

    Promise.resolve(win.loadURL(url)).catch((error) => {
      log('[elecmini] failed to load renderer', error);
    });
    return win;
  }

  async function shutdown(reason) {
    if (state.quitting) return;
    state.quitting = true;
    log(`[elecmini] shutting down (${reason})`);
    try {
      state.tray?.destroy?.();
    } catch {
      // ignore
    }
    try {
      if (typeof state.shutdownSsh === 'function') await state.shutdownSsh();
    } catch (error) {
      log('[elecmini] failed to stop SSH manager', error);
    }
    try {
      if (state.server && typeof state.server.stop === 'function') await state.server.stop();
    } catch {
      // ignore
    }
    try {
      app.quit();
    } catch {
      // ignore
    }
  }

  async function boot() {
    log(`[elecmini] ${APP_NAME} ${version} starting`, {
      platform,
      distDir: paths.distDir,
      userDataDir: paths.userDataDir,
    });

    let server;
    try {
      if (!paths.distDir) {
        throw new Error('OpenChamber web assets not found. Build @openchamber/web or set OPENCHAMBER_DIST_DIR.');
      }
      server = await startLocalServer({
        distDir: paths.distDir,
        userDataDir: paths.userDataDir,
        appDir,
        preferredPort: state.settings.get('desktopLocalPort'),
        version,
        onDesktopNotification: (payload) => {
          void state.notify?.(payload);
        },
        log,
      });
    } catch (error) {
      log('[elecmini] local server failed to start', error);
      server = await createFallbackServer({ message: String(error && error.message ? error.message : error), distDir: paths.distDir, log });
    }
    state.server = server;
    try {
      state.localOrigin = new URL(server.url).origin;
    } catch {
      state.localOrigin = null;
    }
    if (server.port) state.settings.set('desktopLocalPort', server.port);

    applyApplicationMenu(log);
    const win = createMainWindow(server.url);

    // 启动后检查更新（内置 UI 有 autoCheck；这里仅把结果广播给渲染进程）。
    if (state.updater?.isSupported?.()) {
      setTimeout(() => {
        state.updater.check().then((info) => {
          if (!info || !info.available) return;
          state.emitAll('elecmini:update-available', info);
        }).catch((error) => log('[elecmini] auto update check failed', error));
      }, 1200);
    }

    if (process.env.ELECMINI_DESKTOP_DISABLE_TRAY !== '1') {
      state.tray = createTray({
        Tray,
        Menu,
        iconPath: resolveTrayIcon(appDir, paths.resourcesDir),
        onShow: showMainWindow,
        onQuit: () => {
          void shutdown('tray-quit');
        },
        log,
      });
    }

    return { win, server };
  }

  const startPromise = app.whenReady().then(boot).catch((error) => {
    log('[elecmini] startup failed', error);
    try {
      app.exit(1);
    } catch {
      // ignore
    }
    throw error;
  });

  // ElecMini's host exits when the last window closes; still release the
  // in-process HTTP server on process signals.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      void shutdown(`signal:${signal}`).finally(() => process.exit(0));
    });
  }
  process.on('uncaughtException', (error) => log('[elecmini] uncaught exception', error));
  process.on('unhandledRejection', (error) => log('[elecmini] unhandled rejection', error));
  process.on('exit', () => {
    try {
      state.server?.stop?.();
    } catch {
      // ignore
    }
  });

  return { state, boot, startPromise, createMainWindow, shutdown };
}

function applyApplicationMenu(log) {
  // ElecMini records the menu structure but does not render a native menu bar.
  // Registering one keeps accelerator-intent parity and costs nothing.
  try {
    const menu = Menu.buildFromTemplate([
      {
        label: APP_NAME,
        submenu: [
          { role: 'quit', label: 'Quit OpenChamber' },
        ],
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
    ]);
    Menu.setApplicationMenu(menu);
  } catch (error) {
    log?.('[elecmini] failed to build application menu', error);
  }
}

let shell = null;
if (process.env.ELECMINI_DESKTOP_NO_AUTOSTART !== '1') {
  shell = createDesktopShell();
}

module.exports = { createDesktopShell, getShell: () => shell };
