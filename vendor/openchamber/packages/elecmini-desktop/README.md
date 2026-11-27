# @openchamber/elecmini-desktop

OpenChamber desktop shell running on [ElecMini](https://github.com/outman2008/elecmini) instead of Electron. The UI, server, and OpenCode lifecycle are the same as `packages/electron`; only the privileged desktop boundary is reimplemented against the subset of the Electron API that ElecMini supports.

```
OpenChamber UI (packages/ui, built by packages/web)
        │  HTTP  http://127.0.0.1:<port>
        ▼
ElecMini window (tao) + system WebView (WebView2 on Windows)
        │  require('electron') → ElecMini shim
        ▼
Node sidecar (this package: main.cjs)
        │  in-process import
        └─ @openchamber/web startWebUiServer()
```

## Why not reuse `packages/electron/main.mjs` as-is

`elecmini assess --project packages/electron` reports 242 call sites: 96 native,
101 partial, 18 degraded, 25 needing a business decision, and 2 architecturally
impossible. The hard blockers are:

| Blocker | Where | Consequence |
|---|---|---|
| `import ... from 'electron'` (ESM) | `entry.mjs`, `main.mjs` | ElecMini installs a CommonJS `require()` hook only; ESM imports never reach the shim. |
| `ipcRenderer.sendSync` | `preload.mjs` | ElecMini has no synchronous IPC; it returns `undefined`. |
| `webPreferences.additionalArguments` | all windows | ElecMini injects one global initialization script and does not forward per-window argv. |
| `Notification`, `MessageChannelMain`, `webUtils` | main/preload | Not implemented by ElecMini. |
| `BrowserWindow.getAllWindows()` returns ids, not instances | throughout | The Electron window registry cannot be reused. |
| Browser panel (`WebContentsView`, CDP), auto-updater, tray, SSH host manager | `main.mjs` | Chromium- or Electron-specific subsystems. |

So this package reimplements the shell as a small CommonJS process instead of
trying to run the Electron main process unchanged.

## What runs on ElecMini

| Area | Status | Notes |
|---|---|---|
| Web UI server + OpenCode lifecycle | ✅ native | `startWebUiServer()` runs in the sidecar; same dist and server as Electron. |
| Main window, focus/minimize/maximize/close, title, fullscreen | ✅ | `window:*` RPCs. Maximize state is tracked by the shell because the shim does not expose `isMaximized()`. |
| Window theme (`nativeTheme.themeSource`) | ✅ | Mode is forwarded to the shim. |
| Open external URL / open path / reveal in folder | ✅ | Implemented with `child_process` because ElecMini's host answers `ok` without launching anything. |
| File dialogs (open/save) | ⚠️ Windows only | ElecMini's host uses `zenity`, which does not exist on Windows. On win32 the shell calls a Windows Forms dialog through PowerShell (`-STA`, encoded command). |
| `desktop_read_file` policy | ✅ | Same home/tmp allowlist and secret-file denials as Electron. |
| Desktop notifications | ✅ | Wired through `startWebUiServer({ onDesktopNotification })`. Windows toast via PowerShell, `osascript` on macOS, `notify-send` on Linux, plus `flashFrame`. No toast-click activation. |
| Remote SSH hosts | ✅ | `packages/electron/ssh-manager.mjs` is pure Node (system `ssh`, no Electron APIs), vendored into `lib/ssh/` and wired to `desktop_ssh_*` + `openchamber:ssh-instance-status` events. |
| Clipboard selection (Linux primary selection) | ⚠️ | Not exposed on Windows; commands return `''` / `false`. |
| Tray | ✅ Windows | `host/src/tray.rs` now implements `tray:*` with `tray-icon` + `muda` (click / menu-click events, tooltip, icon, flat menus). The shell renders Show/Quit and a live session tooltip from `desktop_tray_update`. Nested submenu actions are not mapped yet. |
| Launch-at-login, keep-awake, quake mode, mini-chat shortcut | ⚠️ degraded | Reported as unsupported so the UI hides the controls; the app still runs. |
| Auto-update | ✅ | Adapter over ElecMini's update core (`lib/update-core.cjs`: signed manifest + per-file sha256 + bundle digest + `applyWithRollback`). Requires a feed URL; see below. |
| Browser panel, context window, mini-chat windows | ❌ | OpenChamber's panel is an Electron `<webview>` tag. ElecMini/wry has no `webviewTag` or child-`WebContentsView`; `host/src/s4.rs` only exposes CDP for the main WebView2. The main window is focused instead. |
| Drag-and-drop file paths | ⚠️ | No `webUtils.getPathForFile`; drops fall back to uploads. |

The UI change is limited to [desktop.ts](../../ui/src/lib/desktop.ts): a shell that
reports `nativeFrame: true` no longer renders a custom window title bar, because
ElecMini always creates decorated native windows.

## ElecMini changes required

This package assumes four upstream changes (in the ElecMini checkout):

- `host/Cargo.toml`: Windows-only `tray-icon` + `image` dependencies
- `host/src/tray.rs`: native tray implementation (`tray:*` RPCs, click/menu events)
- `host/src/main.rs`: route `tray:*` to `tray::TrayState` on Windows, keep the
  explicit degraded response elsewhere
- `runtime/modules/tray.js`: serialize nested menus with stable ids and dispatch
  `tray:menu-click` back to the `MenuItem.click` callbacks

`cargo check --target x86_64-pc-windows-gnu` passes for the host crate.

## Development

```bash
# 1. Build the web UI + server once (from the repo root)
bun install
bun run build:web

# 2. Run this shell through ElecMini (needs a built ElecMini host binary)
cd packages/elecmini-desktop
ELECMINI_DIST_DIR=../web/dist elecmini run .
```

Resolution order for the web assets: `OPENCHAMBER_DIST_DIR`, `resources/web-dist`
(packaged), `node_modules/@openchamber/web/dist`, `../web/dist`.

The shell starts the server on port `57123` (or a free port), persists the chosen
port in `desktop-settings.json` under the per-user data directory, and opens the
loopback URL in the ElecMini window:

- Windows: `%APPDATA%/OpenChamber`
- macOS: `~/Library/Application Support/OpenChamber`
- Linux: `$XDG_CONFIG_HOME/openchamber` or `~/.config/OpenChamber`

Override with `OPENCHAMBER_DESKTOP_USER_DATA_DIR`.

## Updates (ElecMini core)

The shell speaks ElecMini's signed manifest format instead of `electron-updater`.
Point it at a feed with `OPENCHAMBER_UPDATE_MANIFEST_URL` (or the
`desktopUpdateManifestUrl` setting); `{channel}`, `{platform}`, `{arch}` are
substituted:

```
OPENCHAMBER_UPDATE_MANIFEST_URL=https://cdn.example.com/openchamber/{channel}/update.json
```

The manifest is ElecMini's `elecmini-update/1` document plus a download location:

```json
{
  "format": "elecmini-update/1",
  "version": "2.9.0",
  "generatedAt": "2026-11-26T00:00:00.000Z",
  "bundleSha256": "…",
  "files": [{ "path": "main.cjs", "sha256": "…", "bytes": 1234 }],
  "signature": { "algorithm": "ed25519", "value": "…" },
  "downloadUrl": "https://cdn.example.com/openchamber/2.9.0/app.zip",
  "notes": "What changed"
}
```

`desktop_download_and_install_update` downloads and extracts the zip, verifies it
with `verifyRelease` (per-file hashes + bundle digest + Ed25519 when
`OPENCHAMBER_UPDATE_PUBKEY` is set), then spawns `lib/update-apply.cjs` and quits.
The helper waits for this process to exit (Windows file locks), applies the
switch with backup/rollback, and relaunches the ElecMini launcher.

## Windows packaging (Slim SKU)

```bash
node packages/elecmini-desktop/scripts/package-windows.mjs \
  --elecmini /path/to/elecmini \
  --node /path/to/node.exe \
  --web-dist /path/to/openchamber/packages/web/dist \
  --out dist/elecmini-win
```

`--web-dist` is optional. When omitted the script uses
`<repo>/packages/web/dist`, then the UI shipped inside the published
`@openchamber/web` package. Use it when you built the UI from source (the
native-titlebar fix lives in `packages/ui/src/lib/desktop.ts`); the published
build still draws OpenChamber's own title bar on Windows and you will see two
title bars.

Run this on Windows when possible: `@openchamber/web` depends on native modules
(`node-pty`, `@parcel/watcher`, `sherpa-onnx-node`) that `npm install` resolves
for the host platform. Cross-building from Linux needs a Windows `npm`/Node
toolchain and `--platform=win32 --arch=x64` install flags.

The script:

1. builds a staging app (`dist/app`) with `main.cjs`, `preload.js`, `lib/`, and
   `@openchamber/web` installed as a production dependency;
2. copies the built UI into `resources/web-dist`;
3. calls ElecMini's `pack/build.js --sku slim --target win32-x64`.

Prerequisites produced outside this script:

- `elecmini-host.exe` built on Windows (`cargo build --release -p elecmini-host`)
  and exposed as `ELECMINI_WINDOWS_HOST` if it is not already in
  `<elecmini>/target/release/`;
- a Windows `node.exe` (`--node` or `ELECMINI_NODE_WIN`);
- code signing and the NSIS installer (ElecMini emits a directory layout +
  manifest, not a signed installer).

## Tests

```bash
cd packages/elecmini-desktop
node --test test/*.test.cjs
```

The suite covers the invoke dispatcher, degraded shapes, path policy, external
URL protocol allowlisting, the dialog bridge, and a full boot with a mocked
`electron` module (fallback server → loopback URL → window).
