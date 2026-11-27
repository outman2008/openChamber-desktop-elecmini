# Windows build & verification

This repo is self-contained: the ElecMini source and the adapted OpenChamber
shell are vendored under `vendor/`. You do not need separate checkouts.

## Prerequisites

- Windows 10/11 x64 with WebView2 runtime (preinstalled on Win11)
- Node.js 22+ (`node`, `npm` on PATH)
- Rust with the MSVC target (`rustup default stable-msvc`, VS Build Tools)
- PowerShell 5.1+

## 1. Build and run

From the repo root:

```powershell
powershell -ExecutionPolicy Bypass -File .\build-windows.ps1
```

The script:

1. runs `cargo build --release` in `vendor/elecmini/host`
2. runs `vendor/openchamber/packages/elecmini-desktop/scripts/package-windows.mjs`
   (this runs `npm install --omit=dev` for `@openchamber/web`, so it needs network)
3. launches `dist/slim-win32-x64/launcher.js`

Options: `-NoRun` (build only), `-SkipHostBuild` (reuse an existing host binary),
`-NodeExe <path>`, `-WebDist <path>` (use a locally built OpenChamber web UI),
`-Out <path>`.

Manual launch:

```powershell
& ".\dist\slim-win32-x64\bin\node.exe" ".\dist\slim-win32-x64\launcher.js"
```

## 2. What to verify

- [ ] Window opens with the OpenChamber UI served from `127.0.0.1`
- [ ] Only the Windows native title bar is visible
- [ ] Tray icon appears; tooltip shows session counts; Show / Quit work
- [ ] A desktop notification fires
- [ ] Settings → file / folder pickers open native dialogs
- [ ] SSH: add a host, connect, see status and logs
- [ ] Auto-update UI appears when a local feed is configured

## 3. Verify auto-update

Full update (default port 18765):

```powershell
node scripts\test-native-update.mjs --port 18765 --version 2.8.104
$env:ELECMINI_UPDATE_URL = 'http://127.0.0.1:18765/update.json'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9222'
```

Delta / resource updates:

```powershell
node scripts\test-delta-resource.mjs --mode delta --port 18766 --from 2.8.104 --to 2.8.105
node scripts\test-delta-resource.mjs --mode resource --port 18767 --code 1
$env:ELECMINI_APP_VERSION = '2.8.104'
```

Observe / control the built-in UI over CDP:

```powershell
node scripts\cdp-updater.mjs status
node scripts\cdp-updater.mjs shot out.png
node scripts\cdp-updater.mjs click restart
```

## Known limits on this target

- Tray menus only expose Show / Quit; per-session and approval entries are disabled.
- Notification clicks do not route back into the app.
- Browser panel / mini-chat windows need Electron's `<webview>`, unavailable in ElecMini.
- `minimize_to_tray`, launch-at-login, keep-awake, quake mode report as unsupported.
- The build emits a directory layout, not a signed installer.
