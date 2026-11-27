'use strict';

/**
 * Native tray for the ElecMini desktop shell.
 *
 * ElecMini's `Tray` shim now maps onto a real Windows tray icon implemented in
 * `host/src/tray.rs` (tray-icon + muda). The shell keeps the tray small and
 * deterministic: show the main window, quit, and a live tooltip with session
 * counts coming from `desktop_tray_update` snapshots.
 */

const fs = require('node:fs');
const path = require('node:path');

function readIconDataUrl(iconPath) {
  try {
    const bytes = fs.readFileSync(iconPath);
    const ext = path.extname(iconPath).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.ico' ? 'image/x-icon' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'application/octet-stream';
    return `data:${mime};base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  }
}

function summarizeSnapshot(snapshot) {
  const sessions = snapshot && Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const approvals = snapshot && Array.isArray(snapshot.approvals) ? snapshot.approvals : [];
  const busy = sessions.filter((session) => session && (session.status === 'busy' || session.status === 'retry')).length;
  const unseen = sessions.reduce((sum, session) => sum + (session && Number.isFinite(session.unseen) ? session.unseen : 0), 0);
  return { sessions: sessions.length, approvals: approvals.length, busy, unseen };
}

function buildTooltip(counts) {
  if (counts.sessions === 0) return 'OpenChamber — no sessions';
  const bits = [];
  if (counts.approvals > 0) bits.push(`${counts.approvals} awaiting approval`);
  if (counts.busy > 0) bits.push(`${counts.busy} working`);
  if (counts.unseen > 0) bits.push(`${counts.unseen} unread`);
  return `OpenChamber — ${counts.sessions} sessions${bits.length ? ` · ${bits.join(', ')}` : ' · idle'}`;
}

/**
 * @param {object} options
 * @param {Function} options.Tray Electron Tray constructor (ElecMini shim)
 * @param {object} options.Menu Electron Menu shim
 * @param {string} options.iconPath
 * @param {() => void} options.onShow
 * @param {() => void} options.onQuit
 */
function createTray({ Tray, Menu, iconPath, onShow, onQuit, log = () => {} }) {
  if (!iconPath || !fs.existsSync(iconPath)) {
    log('[elecmini] tray icon missing', iconPath);
    return null;
  }
  const dataUrl = readIconDataUrl(iconPath);
  if (!dataUrl) {
    log('[elecmini] failed to read tray icon', iconPath);
    return null;
  }

  let tray;
  try {
    tray = new Tray(dataUrl);
  } catch (error) {
    log('[elecmini] failed to create tray', error);
    return null;
  }

  const handleShow = () => {
    try {
      onShow?.();
    } catch (error) {
      log('[elecmini] tray show failed', error);
    }
  };

  try {
    tray.setToolTip?.(buildTooltip(summarizeSnapshot(null)));
    tray.setContextMenu?.(Menu.buildFromTemplate([
      { label: 'Open OpenChamber', click: handleShow },
      { type: 'separator' },
      { label: 'Quit OpenChamber', click: () => onQuit?.() },
    ]));
    tray.on?.('click', handleShow);
    tray.on?.('double-click', handleShow);
  } catch (error) {
    log('[elecmini] failed to configure tray', error);
  }

  return {
    update(snapshot) {
      try {
        tray.setToolTip?.(buildTooltip(summarizeSnapshot(snapshot)));
      } catch (error) {
        log('[elecmini] tray tooltip update failed', error);
      }
    },
    destroy() {
      try {
        tray.destroy?.();
      } catch {
        // ignore
      }
    },
  };
}

module.exports = { createTray, readIconDataUrl, summarizeSnapshot, buildTooltip };
