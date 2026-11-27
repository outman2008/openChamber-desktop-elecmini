'use strict';

/**
 * `openchamber:invoke` dispatcher for the ElecMini desktop shell.
 *
 * The renderer (packages/ui/src/lib/desktop.ts) calls
 * `window.__OPENCHAMBER_DESKTOP__.invoke(command, args)`. Commands that the
 * Electron shell implements with Chromium-only APIs are answered with explicit
 * degraded values here instead of throwing, so the UI can fall back cleanly.
 */

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { detectLanIPv4, openExternal, openPath, revealPath, parseExternalUrl } = require('./system-open.cjs');

const MAX_READ_BYTES = 50 * 1024 * 1024;
const MAX_THEME_BYTES = 2 * 1024 * 1024;
const DENIED_SEGMENTS = ['.ssh', '.aws', '.gnupg', '.gpg', '.config/gh', '.config/openchamber/credentials'];
const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript-jsx',
  '.jsx': 'text/javascript-jsx',
  '.html': 'text/html',
  '.css': 'text/css',
  '.py': 'text/x-python',
};

function idleUpdateSnapshot() {
  return { phase: 'idle', reason: null, remainingMs: 0, version: null, channel: null };
}

function noUpdateInfo(version) {
  return {
    available: false,
    downloaded: false,
    currentVersion: version,
    version: null,
    body: null,
    date: null,
    installBlocked: 'desktop-host',
  };
}

function readTrimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** Same path policy as packages/electron/main.mjs `desktop_read_file`. */
function assertReadableFile(rawPath) {
  const target = path.resolve(String(rawPath || ''));
  const home = os.homedir() || '';
  const tmp = os.tmpdir() || '';
  const underHome = home && (target === home || target.startsWith(home + path.sep));
  const underTmp = tmp && (target === tmp || target.startsWith(tmp + path.sep));
  if (!underHome && !underTmp) throw new Error('File is outside the allowed workspace');
  const relNormalized = underHome ? target.slice(home.length + 1).split(path.sep).join('/') : '';
  if (DENIED_SEGMENTS.some((segment) => relNormalized === segment || relNormalized.startsWith(`${segment}/`))) {
    throw new Error('Access to this path is not allowed');
  }
  const base = path.basename(target).toLowerCase();
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.pem') || base.endsWith('.key')) {
    throw new Error('Access to this path is not allowed');
  }
  return target;
}

function probeWithTimeout(url, timeoutMs) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal, cache: 'no-store' })
    .then(async (response) => {
      const latencyMs = Date.now() - startedAt;
      if (!response.ok) return { status: 'wrong-service', latencyMs };
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        return { status: 'wrong-service', latencyMs };
      }
      if (!payload || payload.status !== 'ok') return { status: 'wrong-service', latencyMs };
      const apiVersion = payload.compatibility && payload.compatibility.apiVersion;
      if (Number.isFinite(apiVersion) && apiVersion !== 1) return { status: 'incompatible', latencyMs };
      return { status: 'ok', latencyMs };
    })
    .catch(() => ({ status: 'unreachable', latencyMs: Date.now() - startedAt }))
    .finally(() => clearTimeout(timer));
}

/**
 * @param {object} ctx
 * @param {string} ctx.version
 * @param {string} ctx.platform
 * @param {import('./settings.cjs').SettingsStore} ctx.settings
 * @param {{showOpenDialog: Function, showSaveDialog: Function}} ctx.dialogs
 * @param {object} ctx.state mutable shell state ({maximized, minimized, pinned, windows, mainWindow, localOrigin})
 * @param {object} ctx.nativeTheme
 * @param {(msg: string, detail?: unknown) => void} ctx.log
 */
function createInvokeHandler(ctx) {
  const { version, platform, settings, dialogs, state, nativeTheme, log } = ctx;

  // SSH host manager is pure Node (packages/electron/ssh-manager.mjs), so it
  // runs unchanged on ElecMini. Load it lazily to keep startup fast.
  let sshManagerPromise = null;
  const getSshManager = () => {
    if (!sshManagerPromise) {
      const settingsFilePath = ctx.paths && ctx.paths.settingsFile;
      if (!settingsFilePath) return Promise.reject(new Error('SSH manager is not configured'));
      sshManagerPromise = import('./ssh/ssh-manager.mjs').then(({ ElectronSshManager }) => new ElectronSshManager({
        settingsFilePath,
        appVersion: version,
        emit: (event, detail) => state.emitAll?.(event, detail),
        platform,
      }));
      ctx._sshManagerPromise = sshManagerPromise;
    }
    return sshManagerPromise;
  };

  const resolveWindow = (event) => {
    const winId = event && event.sender ? event.sender.id : null;
    const fromEvent = winId != null ? state.windows.get(winId) : null;
    const target = fromEvent || state.mainWindow;
    if (target && typeof target.isDestroyed === 'function' && target.isDestroyed()) return null;
    return target || null;
  };

  const focusMain = () => {
    const win = state.mainWindow;
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false;
    try {
      if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore?.();
      win.show?.();
      win.focus?.();
      state.minimized = false;
    } catch {
      // best effort
    }
    return true;
  };

  const toggleMaximized = (win) => {
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return { maximized: false };
    try {
      if (state.maximized) {
        if (typeof win.unmaximize === 'function') win.unmaximize();
        else if (typeof win.restore === 'function') win.restore();
        state.maximized = false;
      } else {
        win.maximize();
        state.maximized = true;
      }
    } catch (error) {
      log('[elecmini] window maximize toggle failed', error);
    }
    return { maximized: state.maximized };
  };

  const commands = {
    desktop_get_app_version: () => version,

    desktop_get_current_window_state: (event) => {
      const win = resolveWindow(event);
      return {
        maximized: Boolean(state.maximized && win),
        visible: Boolean(win) && !state.minimized,
      };
    },
    desktop_focus_window: (event) => Boolean(resolveWindow(event)) && focusMain(),
    desktop_focus_main_window: () => {
      focusMain();
      return { focused: true };
    },
    desktop_minimize_current_window: (event) => {
      const win = resolveWindow(event);
      if (win) {
        win.minimize();
        state.minimized = true;
      }
      return null;
    },
    desktop_toggle_current_window_maximized: (event) => toggleMaximized(resolveWindow(event)),
    desktop_close_current_window: (event) => {
      const win = resolveWindow(event);
      if (win) win.close();
      return null;
    },
    desktop_is_window_fullscreen: (event) => {
      const win = resolveWindow(event);
      try {
        return Boolean(win && typeof win.isFullScreen === 'function' && win.isFullScreen());
      } catch {
        return false;
      }
    },
    desktop_set_window_title: (event, args) => {
      const win = resolveWindow(event);
      if (win && typeof args.title === 'string') win.setTitle(args.title);
      return null;
    },
    desktop_set_window_theme: (_event, args) => {
      const mode = typeof args.themeMode === 'string' ? args.themeMode : '';
      const variant = typeof args.themeVariant === 'string' ? args.themeVariant : '';
      if (mode === 'system' || mode === 'light' || mode === 'dark') {
        if (nativeTheme) nativeTheme.themeSource = mode;
      } else if (variant === 'light' || variant === 'dark') {
        if (nativeTheme) nativeTheme.themeSource = variant;
      }
      return null;
    },
    desktop_set_window_pinned: () => ({ pinned: false }),
    desktop_get_window_pinned: () => ({ pinned: false }),
    desktop_start_window_drag: () => null,

    desktop_notify: (_event, args) => {
      void ctx.notify?.(args);
      return null;
    },
    desktop_clear_session_notifications: () => null,

    desktop_get_launch_at_login: () => ({ supported: false, enabled: false }),
    desktop_set_launch_at_login: () => ({ supported: false, enabled: false }),
    desktop_get_minimize_to_tray: () => ({ supported: false, enabled: false }),
    desktop_set_minimize_to_tray: () => ({ supported: false, enabled: false }),
    desktop_get_keep_awake: () => ({ supported: false, enabled: false, active: false }),
    desktop_set_keep_awake: () => ({ supported: false, enabled: false, active: false }),

    desktop_get_mini_chat_global_shortcut: () => ({ supported: false, combo: null, active: false }),
    desktop_set_mini_chat_global_shortcut: () => ({ supported: false, combo: null, active: false }),

    desktop_get_quake_mode: () => ({
      supported: false,
      enabled: false,
      combo: null,
      storedCombo: null,
      active: false,
      heightFraction: 0.5,
    }),
    desktop_set_quake_mode_enabled: () => commands.desktop_get_quake_mode(),
    desktop_set_quake_mode_shortcut: () => commands.desktop_get_quake_mode(),
    desktop_set_quake_mode_height: () => commands.desktop_get_quake_mode(),

    desktop_get_update_channel: () => ({ channel: settings.updateChannel() }),
    desktop_set_update_channel: (_event, args) => {
      settings.setUpdateChannel(args.channel);
      return { channel: settings.updateChannel() };
    },
    desktop_get_auto_update: () => {
      const supported = Boolean(state.updater?.isSupported?.());
      return { supported, enabled: supported && settings.get('desktopAutoUpdateEnabled') !== false };
    },
    desktop_set_auto_update: (_event, args) => {
      const supported = Boolean(state.updater?.isSupported?.());
      if (supported) settings.set('desktopAutoUpdateEnabled', args.enabled !== false);
      return { supported, enabled: supported && settings.get('desktopAutoUpdateEnabled') !== false };
    },
    desktop_check_for_updates: async () => {
      if (!state.updater?.isSupported?.() || settings.get('desktopAutoUpdateEnabled') === false) {
        return noUpdateInfo(version);
      }
      return state.updater.check();
    },
    desktop_download_and_install_update: async () => {
      if (!state.updater?.isSupported?.()) return noUpdateInfo(version);
      return state.updater.downloadAndInstall();
    },
    desktop_restart: () => {
      state.relaunch?.();
      return null;
    },
    desktop_get_idle_update: () => idleUpdateSnapshot(),
    desktop_queue_idle_update: () => idleUpdateSnapshot(),
    desktop_cancel_idle_update: () => idleUpdateSnapshot(),

    desktop_tray_actions_ready: () => Boolean(state.tray),
    desktop_tray_update: (_event, args) => {
      state.tray?.update?.(args || {});
      return null;
    },
    desktop_set_tray_locale: () => null,
    desktop_set_locale: () => null,
    desktop_set_menu_shortcuts: () => null,
    desktop_show_app_menu: () => null,

    desktop_set_close_tab_target: () => null,
    desktop_set_window_runtime_key: () => null,

    desktop_open_external_url: (_event, args) => {
      const target = readTrimmed(args.url);
      if (!target) throw new Error('URL is required');
      const parsed = parseExternalUrl(target);
      if (state.localOrigin && parsed.origin === state.localOrigin) return null;
      return openExternal(parsed.toString(), platform);
    },
    desktop_open_path: (_event, args) => openPath(readTrimmed(args.path), platform),
    desktop_reveal_path: (_event, args) => revealPath(readTrimmed(args.path), platform),
    desktop_open_in_app: (_event, args) => {
      // No per-editor app launching in the ElecMini shell; open with the OS default.
      if (readTrimmed(args.projectPath)) openPath(readTrimmed(args.projectPath), platform);
      return null;
    },
    desktop_open_file_in_app: (_event, args) => {
      if (readTrimmed(args.filePath)) openPath(readTrimmed(args.filePath), platform);
      return null;
    },
    desktop_open_in_app_over_ssh: () => null,

    desktop_read_file: async (_event, args) => {
      const target = assertReadableFile(args.path);
      const stats = await fsp.stat(target);
      if (stats.size > MAX_READ_BYTES) throw new Error('File is too large. Maximum size is 50MB.');
      const bytes = await fsp.readFile(target);
      return {
        mime: MIME_BY_EXT[path.extname(target).toLowerCase()] || 'application/octet-stream',
        base64: bytes.toString('base64'),
        size: bytes.length,
      };
    },
    desktop_save_markdown_file: async (_event, args) => {
      const defaultFileName = readTrimmed(args.defaultFileName);
      if (!defaultFileName) throw new Error('Default file name is required');
      const result = await dialogs.showSaveDialog({
        title: 'Save Markdown',
        defaultPath: defaultFileName,
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      });
      if (!result || result.canceled || !result.filePath) return null;
      await fsp.writeFile(result.filePath, typeof args.content === 'string' ? args.content : '', 'utf8');
      return result.filePath;
    },
    desktop_pick_theme_file: async () => {
      const result = await dialogs.showOpenDialog({
        title: 'Select theme file',
        properties: ['openFile'],
        filters: [{ name: 'Theme', extensions: ['json', 'jsonc', 'yaml', 'yml', 'css'] }],
      });
      if (!result || result.canceled || !result.filePaths || !result.filePaths[0]) return null;
      const filePath = result.filePaths[0];
      const stats = await fsp.stat(filePath);
      if (stats.size > MAX_THEME_BYTES) throw new Error('Theme file is too large');
      return {
        name: path.basename(filePath),
        size: stats.size,
        text: await fsp.readFile(filePath, 'utf8'),
      };
    },

    desktop_get_lan_address: () => detectLanIPv4(),
    desktop_collect_local_diagnostics: () => ({
      events: [],
      coverage: [{ source: 'elecmini desktop', status: 'unavailable' }],
    }),

    desktop_install_id_get: () => settings.installId(),
    desktop_local_client_token_get: () => settings.localClientToken(),

    desktop_hosts_get: () => {
      const hosts = Array.isArray(settings.get('desktopHosts')) ? settings.get('desktopHosts') : [];
      const defaultHostId = readTrimmed(settings.get('desktopDefaultHostId')) || null;
      return {
        hosts,
        defaultHostId,
        initialHostChoiceCompleted: settings.get('desktopInitialHostChoiceCompleted') === true,
        localOrigin: state.localOrigin || null,
      };
    },
    desktop_hosts_set: (_event, args) => {
      const input = args.input || args.config || {};
      settings.update({
        desktopHosts: Array.isArray(input.hosts) ? input.hosts : [],
        desktopDefaultHostId: readTrimmed(input.defaultHostId) || null,
        ...(typeof input.initialHostChoiceCompleted === 'boolean'
          ? { desktopInitialHostChoiceCompleted: input.initialHostChoiceCompleted }
          : {}),
      });
      return null;
    },
    desktop_host_probe: (_event, args) => {
      const target = readTrimmed(args.url);
      if (!target) return { status: 'unreachable', latencyMs: 0 };
      return probeWithTimeout(target, 6_000);
    },
    desktop_host_update_server: () => null,
    desktop_switch_to_local: () => false,
    desktop_managed_opencode_compatible: () => false,
    desktop_remote_password_login: () => ({ ok: false, error: 'unsupported' }),
    desktop_open_host_session: () => ({ opened: false }),

    desktop_take_pending_host_actions: () => [],
    desktop_take_pending_extension_installs: () => [],
    desktop_take_pending_session_links: () => [],
    desktop_take_context_window_restore: () => [],

    desktop_ssh_status: async (_event, args) => (await getSshManager()).statusesWithDefaults(readTrimmed(args.id) || undefined),
    desktop_ssh_logs: async (_event, args) => (await getSshManager()).logsForInstance(readTrimmed(args.id), Number(args.limit) || 200),
    desktop_ssh_logs_clear: async (_event, args) => {
      (await getSshManager()).clearLogsForInstance(readTrimmed(args.id));
      return null;
    },
    desktop_ssh_instances_get: async () => (await getSshManager()).readInstances(),
    desktop_ssh_instances_set: async (_event, args) => {
      const manager = await getSshManager();
      const config = args.config && typeof args.config === 'object'
        ? args.config
        : { instances: Array.isArray(args.instances) ? args.instances : [] };
      await manager.setInstances(config);
      // The manager rewrites desktopHosts in the shared settings file.
      settings.invalidate?.();
      return null;
    },
    desktop_ssh_import_hosts: async () => (await getSshManager()).importHosts(),
    desktop_ssh_connect: async (_event, args) => {
      await (await getSshManager()).connect(readTrimmed(args.id));
      return null;
    },
    desktop_ssh_disconnect: async (_event, args) => {
      await (await getSshManager()).disconnect(readTrimmed(args.id));
      return null;
    },

    desktop_get_installed_apps: () => ({ supported: false, apps: [], hasCache: false, isCacheStale: false }),
    desktop_filter_installed_apps: () => [],
    desktop_fetch_app_icons: () => [],

    desktop_clear_cache: () => null,
    desktop_capture_page_rect: () => null,
    desktop_space_preview_prepare: () => null,
    desktop_relay_dev_tunnel_close_all: () => null,
    desktop_dev_tunnel_close: () => null,
    desktop_dev_tunnel_open: () => { throw new Error('Dev tunnels are not supported by the ElecMini desktop shell'); },

    desktop_open_context_window: () => { focusMain(); return null; },
    desktop_reveal_context_window: () => null,
    desktop_open_draft_mini_chat_window: () => { focusMain(); return null; },
    desktop_open_session_mini_chat_window: () => { focusMain(); return null; },
    desktop_new_window: () => null,
    desktop_new_window_for_host: () => null,
    desktop_new_window_at_url: () => null,
    desktop_open_ssh_window: () => null,
  };

  const unsupportedBrowserCommands = new Set([
    'desktop_browser_drive',
    'desktop_browser_stage_upload',
    'desktop_browser_fetch_favicon',
    'desktop_browser_clear_data',
    'desktop_browser_capture_page',
    'desktop_browser_set_color_scheme',
    'desktop_browser_keep_page_focused',
  ]);

  return async function handleInvoke(event, command, args = {}) {
    const name = String(command || '');
    const safeArgs = args && typeof args === 'object' ? args : {};
    if (unsupportedBrowserCommands.has(name)) {
      return { ok: false, error: 'unsupported' };
    }
    const fn = commands[name];
    if (!fn) {
      log(`[elecmini] unsupported desktop command: ${name}`);
      throw new Error(`ElecMini desktop: unsupported command '${name}'`);
    }
    return fn(event, safeArgs);
  };
}

/**
 * Wires the three renderer channels used by the OpenChamber preload.
 *
 * @param {object} options
 * @param {object} options.ipcMain
 * @param {object} options.dialogs `createDialogApi(...)` result
 * @param {object} options.ctx see `createInvokeHandler`
 */
function registerDesktopIpc({ ipcMain, dialogs, ctx }) {
  const invokeCtx = { ...ctx, dialogs };
  const handleInvoke = createInvokeHandler(invokeCtx);
  const shutdownSsh = async () => {
    const pending = invokeCtx._sshManagerPromise;
    if (!pending) return;
    const manager = await pending.catch(() => null);
    await manager?.shutdownAll?.();
  };

  ipcMain.handle('openchamber:invoke', async (event, payload) => {
    const command = payload && typeof payload === 'object' ? payload.command : payload;
    const args = payload && typeof payload === 'object' ? payload.args : {};
    return handleInvoke(event, command, args || {});
  });

  ipcMain.handle('openchamber:dialog:open', async (event, options = {}) => {
    const opts = options && typeof options === 'object' ? options : {};
    const result = await dialogs.showOpenDialog({
      title: typeof opts.title === 'string' ? opts.title : undefined,
      defaultPath: typeof opts.defaultPath === 'string' && opts.defaultPath ? opts.defaultPath : undefined,
      filters: Array.isArray(opts.filters) ? opts.filters : undefined,
      directory: opts.directory === true,
      multiple: opts.multiple === true,
    });
    if (!result || result.canceled) return null;
    const filePaths = Array.isArray(result.filePaths) ? result.filePaths : [];
    const grant = (filePath) => (opts.directory ? { path: filePath } : { path: filePath });
    if (opts.returnGrant) {
      if (opts.multiple) return filePaths.map(grant);
      return filePaths[0] ? grant(filePaths[0]) : null;
    }
    if (opts.multiple) return filePaths;
    return filePaths[0] || null;
  });

  ipcMain.handle('openchamber:file:grant-existing', async (_event, filePath) => {
    const target = readTrimmed(filePath);
    if (!target) throw new Error('Path is required');
    return { path: path.resolve(target) };
  });

  return { handleInvoke, shutdownSsh };
}

module.exports = {
  createInvokeHandler,
  registerDesktopIpc,
  assertReadableFile,
  idleUpdateSnapshot,
  noUpdateInfo,
  MIME_BY_EXT,
};
