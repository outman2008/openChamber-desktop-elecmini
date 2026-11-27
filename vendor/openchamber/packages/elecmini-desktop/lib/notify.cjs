'use strict';

/**
 * Desktop notifications for the ElecMini shell.
 *
 * ElecMini does not export Electron's `Notification` class (contract-fill skips
 * modules that are not exported at all), so notifications are delivered with
 * OS-native tools:
 *   - Windows: Windows.UI.Notifications toast via PowerShell
 *   - macOS: osascript display notification
 *   - Linux: notify-send (zenity fallback)
 *
 * Click-to-open is not available without a toast activation callback; the
 * window is flashed instead so the user notices the update.
 */

const { execFile } = require('node:child_process');

const DEDUPE_WINDOW_MS = 2_000;

function escapePowerShellLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runPowerShell(script, timeoutMs = 15_000) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { timeout: timeoutMs, windowsHide: true },
      (error) => resolve(!error),
    );
  });
}

function windowsToast({ title, body }) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
    '$template = [Windows.UI.Notifications.ToastTemplateType]::ToastText02',
    '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent($template)',
    '$texts = $xml.GetElementsByTagName("text")',
    `$texts.Item(0).AppendChild($xml.CreateTextNode(${escapePowerShellLiteral(title)})) > $null`,
    `$texts.Item(1).AppendChild($xml.CreateTextNode(${escapePowerShellLiteral(body)})) > $null`,
    '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
    '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("OpenChamber").Show($toast)',
  ].join('\n');
  return runPowerShell(script);
}

function macToast({ title, body }) {
  const escape = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return new Promise((resolve) => {
    execFile(
      'osascript',
      ['-e', `display notification "${escape(body)}" with title "${escape(title)}"`],
      { timeout: 10_000 },
      (error) => resolve(!error),
    );
  });
}

function linuxToast({ title, body }) {
  return new Promise((resolve) => {
    execFile('notify-send', ['-a', 'OpenChamber', title, body], { timeout: 10_000 }, (error) => {
      if (!error) {
        resolve(true);
        return;
      }
      resolve(false);
    });
  });
}

function normalizeNotificationInput(rawInput) {
  const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : 'OpenChamber';
  const body = typeof input.body === 'string' ? input.body : '';
  return {
    title,
    body,
    sessionId: typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : null,
    directory: typeof input.directory === 'string' && input.directory.trim() ? input.directory.trim() : null,
    requireHidden: Boolean(input.requireHidden ?? input.require_hidden),
  };
}

/**
 * @param {object} options
 * @param {string} options.platform
 * @param {() => boolean} options.isAnyWindowFocused
 * @param {() => Array<{ flashFrame?: Function }>} [options.windows]
 * @param {(msg: string, detail?: unknown) => void} [options.log]
 */
function createNotifier({ platform = process.platform, isAnyWindowFocused = () => false, getWindows = () => [], log = () => {} } = {}) {
  const recent = new Map();

  const flash = () => {
    for (const win of getWindows()) {
      try {
        win.flashFrame?.(true);
      } catch {
        // ignore
      }
    }
  };

  const isDuplicate = (payload) => {
    const key = `${payload.title}\u0000${payload.body}`;
    const now = Date.now();
    for (const [existing, timestamp] of recent) {
      if (now - timestamp > DEDUPE_WINDOW_MS) recent.delete(existing);
    }
    if (recent.has(key)) return true;
    recent.set(key, now);
    return false;
  };

  return {
    isSupported: () => platform === 'win32' || platform === 'darwin' || platform === 'linux',
    async show(rawInput) {
      const payload = normalizeNotificationInput(rawInput);
      if (!payload.title && !payload.body) return { shown: false, reason: 'empty' };
      if (payload.requireHidden && isAnyWindowFocused()) return { shown: false, reason: 'window-focused' };
      if (isDuplicate(payload)) return { shown: false, reason: 'duplicate' };

      flash();

      let shown = false;
      try {
        if (platform === 'win32') shown = await windowsToast(payload);
        else if (platform === 'darwin') shown = await macToast(payload);
        else shown = await linuxToast(payload);
      } catch (error) {
        log('[elecmini] notification failed', error);
      }
      if (!shown) log('[elecmini] native notification unavailable, flashed window instead');
      return { shown, reason: shown ? 'shown' : 'native-unavailable' };
    },
  };
}

module.exports = { createNotifier, normalizeNotificationInput, windowsToast, runPowerShell };
