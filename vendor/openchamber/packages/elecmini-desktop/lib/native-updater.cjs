'use strict';

/**
 * OpenChamber 桌面壳接入 ElecMini 内置 autoUpdater。
 *
 * 内置组件位于 runtime/modules/auto-updater.js，事件模型对齐 electron-updater：
 *   checking-for-update → update-available → download-progress → update-downloaded
 *   → quitAndInstall() → error
 * 本适配器只做两件事：
 *   1. 把组件的事件翻译成 OpenChamber 前端约定的 Started/Progress/Finished；
 *   2. 把组件的 check/download/quitAndInstall 接到 desktop_*_update IPC。
 *
 * 组件自带 _setTransport 注入点；这里用它替换默认 https.get，使本地 HTTP feed
 * 可用，并让二进制文件以 Buffer 落盘（默认实现把响应拼成字符串，会损坏二进制）。
 * 不修改 ElecMini 运行时源码。
 *
 * 回滚：main.cjs 中设 OPENCHAMBER_UPDATER=legacy 可切回 lib/updater.cjs。
 */

const { autoUpdater } = require('electron');
const { noUpdateInfo } = require('./updater.cjs');

function createNativeUpdater({ version, settings, log = () => {}, onProgress = () => {}, quit = () => {} }) {
  let lastError = null;
  let lastInfo = null;
  let emittedStarted = false;
  let lastEmit = 0;

  const resolveUrl = () => {
    const raw = String(
      settings.get('desktopUpdateManifestUrl') ||
      process.env.ELECMINI_UPDATE_URL ||
      process.env.OPENCHAMBER_UPDATE_MANIFEST_URL ||
      '',
    ).trim();
    if (!raw) return '';
    const channel = typeof settings.updateChannel === 'function' ? settings.updateChannel() : 'stable';
    return raw
      .replace(/\{channel\}/g, encodeURIComponent(channel))
      .replace(/\{platform\}/g, process.platform)
      .replace(/\{arch\}/g, process.arch);
  };

  // 注入可靠 transport：支持 http/https、二进制 Buffer、错误状态检查
  autoUpdater._setTransport(async (url) => {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Update feed responded ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    const type = String(response.headers.get('content-type') || '');
    return type.includes('json') || new URL(url).pathname.endsWith('.json')
      ? buffer.toString('utf8')
      : buffer;
  });

  const emitProgress = (event, data) => {
    try {
      onProgress({ event, data });
    } catch (error) {
      log('[elecmini] update progress emit failed', error);
    }
  };

  const totalBytes = () => {
    const files = autoUpdater._cachedRelease && autoUpdater._cachedRelease.files;
    if (!Array.isArray(files)) return 0;
    return files.reduce((sum, file) => sum + (Number(file.bytes) || 0), 0);
  };

  autoUpdater.on('error', (error) => {
    lastError = error;
    log('[elecmini] autoUpdater error', error && error.message);
  });
  autoUpdater.on('checking-for-update', () => log('[elecmini] autoUpdater checking'));
  autoUpdater.on('update-available', (info) => log('[elecmini] autoUpdater available', info && info.version));
  autoUpdater.on('update-not-available', (info) => log('[elecmini] autoUpdater not available', info && info.version));
  autoUpdater.on('download-progress', (progress) => {
    const total = totalBytes();
    if (!emittedStarted) {
      emittedStarted = true;
      emitProgress('Started', { contentLength: total });
      lastEmit = Date.now();
    }
    const now = Date.now();
    const percent = Number(progress && progress.percent) || 0;
    if (now - lastEmit < 120 && percent < 100) return;
    lastEmit = now;
    emitProgress('Progress', {
      downloaded: total ? Math.round((total * percent) / 100) : Number(progress && progress.transferred) || 0,
      total: total || Number(progress && progress.total) || 0,
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    const total = totalBytes();
    emitProgress('Progress', { downloaded: total, total });
    emitProgress('Finished', { downloaded: total, total });
    log('[elecmini] autoUpdater downloaded', info && info.version);
  });

  const toAppInfo = (info, downloaded) => ({
    available: Boolean(info),
    downloaded: Boolean(downloaded),
    currentVersion: version,
    version: info ? info.version || null : null,
    body: info ? info.releaseNotes || null : null,
    date: info ? info.releaseDate || null : null,
  });

  const check = async () => {
    const url = resolveUrl();
    if (!url) return noUpdateInfo(version);
    lastError = null;
    autoUpdater.setFeedURL(url);
    autoUpdater.currentVersion = version;
    try {
      const result = await autoUpdater.checkForUpdates();
      if (lastError) throw lastError;
      lastInfo = result && result.updateInfo ? result.updateInfo : null;
      return lastInfo ? toAppInfo(lastInfo, false) : noUpdateInfo(version);
    } catch (error) {
      lastError = error;
      throw error;
    }
  };

  const downloadAndInstall = async () => {
    if (!lastInfo) {
      const info = await check();
      if (!info.available) return info;
    }
    lastError = null;
    emittedStarted = false;
    lastEmit = 0;
    try {
      const paths = await autoUpdater.downloadUpdate();
      if (lastError) throw lastError;
      if (!Array.isArray(paths) || paths.length === 0) {
        // 组件在已有下载进行时返回 []；此时 staging 尚未就绪，绝不能安装
        log('[elecmini] autoUpdater download skipped (already in progress)');
        return { ...toAppInfo(lastInfo, false), skipped: true };
      }
      log('[elecmini] autoUpdater staged', { files: paths.length });
    } catch (error) {
      lastError = error;
      throw error;
    }
    // 让 IPC 先返回，再在后台应用更新并退出（组件内部做备份/切换/回滚）
    setTimeout(() => {
      try {
        autoUpdater.quitAndInstall();
      } catch (error) {
        log('[elecmini] autoUpdater quitAndInstall failed', error);
        try { quit('update-install'); } catch { /* ignore */ }
      }
    }, 400);
    return toAppInfo(lastInfo, true);
  };

  return {
    isSupported: () => Boolean(resolveUrl()),
    check,
    downloadAndInstall,
  };
}

module.exports = { createNativeUpdater };
