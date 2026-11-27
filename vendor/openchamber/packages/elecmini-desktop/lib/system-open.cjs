'use strict';

/**
 * OS integration that ElecMini's host does not provide yet.
 *
 * - `shell.openExternal` / `openPath` / `showItemInFolder` are recorded as
 *   native in ElecMini's API surface but the host currently answers `ok`
 *   without launching anything. We bypass the shim and call the OS directly.
 * - The host file dialog is implemented with zenity, which does not exist on
 *   Windows, so on win32 we fall back to a Windows Forms dialog via
 *   PowerShell. Other platforms keep using the Electron `dialog` shim.
 */

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

function parseExternalUrl(raw) {
  const target = String(raw || '').trim();
  if (!target) throw new Error('URL is required');
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    throw new Error('Invalid URL');
  }
  if (!EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed;
}

function spawnDetached(command, args, platform = process.platform) {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
  return child;
}

function openExternal(rawUrl, platform = process.platform) {
  const url = parseExternalUrl(rawUrl).toString();
  if (platform === 'win32') {
    // `start` is a cmd builtin; the empty title argument keeps quoted URLs intact.
    spawnDetached('cmd', ['/c', 'start', '', url], platform);
  } else if (platform === 'darwin') {
    spawnDetached('open', [url], platform);
  } else {
    spawnDetached('xdg-open', [url], platform);
  }
  return null;
}

function assertExistingPath(rawPath) {
  const target = String(rawPath || '').trim();
  if (!target) throw new Error('Path is required');
  const resolved = path.resolve(target);
  if (!fs.existsSync(resolved)) throw new Error(`Path does not exist: ${resolved}`);
  return resolved;
}

function openPath(rawPath, platform = process.platform) {
  const target = assertExistingPath(rawPath);
  if (platform === 'win32') {
    spawnDetached('cmd', ['/c', 'start', '', target], platform);
  } else if (platform === 'darwin') {
    spawnDetached('open', [target], platform);
  } else {
    spawnDetached('xdg-open', [target], platform);
  }
  return null;
}

function revealPath(rawPath, platform = process.platform) {
  const target = assertExistingPath(rawPath);
  if (platform === 'win32') {
    spawnDetached('explorer.exe', [`/select,${target}`], platform);
  } else if (platform === 'darwin') {
    spawnDetached('open', ['-R', target], platform);
  } else {
    const dir = fs.statSync(target).isDirectory() ? target : path.dirname(target);
    spawnDetached('xdg-open', [dir], platform);
  }
  return null;
}

function detectLanIPv4() {
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (!entry || entry.internal) continue;
      if (entry.family === 'IPv4' || entry.family === 4) return entry.address;
    }
  }
  return null;
}

function powerShellQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runPowerShell(script, timeoutMs = 120_000) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const attempts = ['powershell.exe', 'pwsh.exe', 'powershell', 'pwsh'];
  return new Promise((resolve) => {
    const tryNext = (index, lastError) => {
      if (index >= attempts.length) {
        resolve({ ok: false, output: '', error: lastError ? String(lastError.message || lastError) : 'PowerShell not found' });
        return;
      }
      execFile(
        attempts[index],
        ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          if (error && typeof error.code === 'string' && error.code === 'ENOENT') {
            tryNext(index + 1, error);
            return;
          }
          if (error) {
            resolve({ ok: false, output: String(stdout || '').trim(), error: String(error.message || error) });
            return;
          }
          resolve({ ok: true, output: String(stdout || '').trim(), error: '' });
        },
      );
    };
    tryNext(0, null);
  });
}

function buildFilterString(filters) {
  const list = Array.isArray(filters) ? filters : [];
  const parts = [];
  for (const filter of list) {
    if (!filter || typeof filter.name !== 'string') continue;
    const extensions = Array.isArray(filter.extensions) ? filter.extensions.filter(Boolean) : [];
    const pattern = extensions.length > 0 ? extensions.map((ext) => `*.${ext}`).join(';') : '*.*';
    parts.push(`${filter.name} (${pattern})|${pattern}`);
  }
  parts.push('All files (*.*)|*.*');
  return parts.join('|');
}

async function showWindowsOpenDialog(options = {}) {
  const directory = options.directory === true;
  const multiple = options.multiple === true;
  const title = typeof options.title === 'string' && options.title ? options.title : 'Select';
  const defaultPath = typeof options.defaultPath === 'string' ? options.defaultPath : '';
  if (directory) {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      `$dlg.Description = ${powerShellQuote(title)}`,
      '$dlg.ShowNewFolderButton = $true',
      defaultPath ? `$dlg.SelectedPath = ${powerShellQuote(defaultPath)}` : '',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }',
    ].filter(Boolean).join('\n');
    const result = await runPowerShell(script);
    if (!result.ok) return { canceled: true, filePaths: [] };
    const selected = result.output.trim();
    return selected ? { canceled: false, filePaths: [selected] } : { canceled: true, filePaths: [] };
  }
  const filter = buildFilterString(options.filters);
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
    `$dlg.Title = ${powerShellQuote(title)}`,
    `$dlg.Multiselect = ${multiple ? '$true' : '$false'}`,
    `$dlg.Filter = ${powerShellQuote(filter)}`,
    '$dlg.CheckFileExists = $true',
    defaultPath ? `$dlg.InitialDirectory = ${powerShellQuote(defaultPath)}` : '',
    'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write(($dlg.FileNames -join [Environment]::NewLine)) }',
  ].filter(Boolean).join('\n');
  const result = await runPowerShell(script);
  if (!result.ok) return { canceled: true, filePaths: [] };
  const filePaths = result.output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return { canceled: filePaths.length === 0, filePaths };
}

async function showWindowsSaveDialog(options = {}) {
  const title = typeof options.title === 'string' && options.title ? options.title : 'Save';
  const defaultPath = typeof options.defaultPath === 'string' ? options.defaultPath : '';
  const filter = buildFilterString(options.filters);
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dlg = New-Object System.Windows.Forms.SaveFileDialog',
    `$dlg.Title = ${powerShellQuote(title)}`,
    `$dlg.Filter = ${powerShellQuote(filter)}`,
    defaultPath ? `$dlg.FileName = ${powerShellQuote(defaultPath)}` : '',
    '$dlg.OverwritePrompt = $true',
    'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.FileName) }',
  ].filter(Boolean).join('\n');
  const result = await runPowerShell(script);
  if (!result.ok) return { canceled: true, filePath: undefined };
  const filePath = result.output.trim();
  return filePath ? { canceled: false, filePath } : { canceled: true, filePath: undefined };
}

/**
 * @param {object} deps
 * @param {string} deps.platform
 * @param {object} deps.electronDialog dialog shim from `require('electron')`
 */
function createDialogApi({ platform = process.platform, electronDialog } = {}) {
  const useWindowsForms = platform === 'win32';
  return {
    async showOpenDialog(options = {}) {
      if (useWindowsForms) return showWindowsOpenDialog(options);
      const result = await electronDialog.showOpenDialog(options);
      return result && typeof result === 'object' ? result : { canceled: true, filePaths: [] };
    },
    async showSaveDialog(options = {}) {
      if (useWindowsForms) return showWindowsSaveDialog(options);
      const result = await electronDialog.showSaveDialog(options);
      return result && typeof result === 'object' ? result : { canceled: true, filePath: undefined };
    },
  };
}

module.exports = {
  parseExternalUrl,
  openExternal,
  openPath,
  revealPath,
  detectLanIPv4,
  createDialogApi,
  showWindowsOpenDialog,
  showWindowsSaveDialog,
  buildFilterString,
  runPowerShell,
};
