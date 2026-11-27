# OpenChamber on ElecMini — Windows test bundle

This bundle contains everything changed for the ElecMini desktop target. It is a
source drop, not a prebuilt installer: the WebView host and the npm runtime have
to be built on the Windows machine.

## Layout

```
openchamber/packages/elecmini-desktop/   desktop shell (drop into the OpenChamber repo)
openchamber/packages/ui/src/lib/desktop.ts   native-titlebar fix
openchamber/patches/openchamber-ui-native-frame.patch
elecmini/host/... , elecmini/runtime/modules/tray.js   ElecMini tray changes
elecmini/patches/elecmini-tray.patch
build-windows.ps1
```

## Prerequisites

- Windows 10/11 x64 with the WebView2 runtime (preinstalled on Win11)
- Node.js 22+ (`node`, `npm` on PATH)
- Rust with the MSVC target (`rustup default stable-msvc`, VS Build Tools)
- PowerShell 5.1+

## 1. Apply the ElecMini changes

Either copy the files over an ElecMini checkout (same relative paths), or:

```powershell
cd C:\src\elecmini
git apply C:\path\to\bundle\elecmini\patches\elecmini-tray.patch
```

This adds `host/src/tray.rs`, the Windows-only `tray-icon`/`image` deps, the
`tray:*` routing in `host/src/main.rs`, and nested-menu support in
`runtime/modules/tray.js`.

## 2. Apply the OpenChamber UI change (recommended)

Copy `openchamber/packages/ui/src/lib/desktop.ts` over the same file in your
OpenChamber checkout, or:

```powershell
cd C:\src\openchamber
git apply C:\path\to\bundle\openchamber\patches\openchamber-ui-native-frame.patch
```

Without this, the Windows build keeps Electron-style frameless chrome and you
will see two title bars (native + in-app). Everything still works; it is only
cosmetic.

## 3. Put the desktop package in place

The recommended layout is inside the OpenChamber repo:

```
C:\src\openchamber\packages\elecmini-desktop\
```

## 4. Build and package

```powershell
cd C:\path\to\bundle
powershell -ExecutionPolicy Bypass -File .\build-windows.ps1 `
  -Elecmini C:\src\elecmini `
  -OpenChamber C:\src\openchamber
```

The script:

1. runs `cargo build --release` in `<elecmini>\host`
2. runs `<openchamber>\packages\elecmini-desktop\scripts\package-windows.mjs`
   (this also runs `npm install --omit=dev` for `@openchamber/web` and native
   modules, so it needs network access)
3. prints the launcher command

If you did not patch/build the OpenChamber UI, omit `-OpenChamber`; the script
uses the package from this bundle and the UI published inside
`@openchamber/web` (expect the two-titlebar cosmetic issue).

## 5. Run

```powershell
C:\path\to\bundle\dist\slim-win32-x64\bin\node.exe C:\path\to\bundle\dist\slim-win32-x64\launcher.js
```

Run it from a terminal so the ElecMini host stderr is visible. User data:
`%APPDATA%\OpenChamber` (`desktop-settings.json`, `desktop-hosts.json`, `logs`).

## What to verify

- [ ] Window opens with the OpenChamber UI served from `127.0.0.1`
- [ ] Windows native title bar only (if the UI patch was applied)
- [ ] Tray icon appears; tooltip shows session counts; Show / Quit work
- [ ] A desktop notification fires (system toast; click does not navigate yet)
- [ ] Settings → file / folder pickers open native dialogs
- [ ] SSH: add a host, connect, see status and logs
- [ ] Auto-update: see the optional section below

## Optional: auto-update smoke test

The updater validates an ElecMini `elecmini-update/1` manifest and a zip.

```powershell
# 1. Make a fake release that changes one file
New-Item -ItemType Directory -Force .\rel\app | Out-Null
Copy-Item .\dist\slim-win32-x64\app\package.json .\rel\app\package.json
# edit "version" to 9.9.9 in rel\app\package.json
Compress-Archive .\rel\app\* .\rel\app.zip -Force
node .\dist\slim-win32-x64\app\lib\update-core.cjs --gen --dir .\rel\app --out .\rel\update.json --version 9.9.9
```

Add a `downloadUrl` to `rel\update.json` pointing at `http://127.0.0.1:8000/app.zip`,
serve `rel` with `npx serve -l 8000 rel`, then start OpenChamber with:

```powershell
$env:OPENCHAMBER_UPDATE_MANIFEST_URL = "http://127.0.0.1:8000/update.json"
```

Open Settings → updates, check, download/install. The app should quit, apply the
file with backup/rollback, and relaunch. Set `OPENCHAMBER_UPDATE_PUBKEY` to the
Ed25519 public key PEM to also test signature verification (unsigned manifests
are accepted and still checked against the per-file and bundle SHA-256).

## Known limits on this target

- Tray menus only expose Show / Quit; per-session and approval entries are
  rendered disabled.
- Notification clicks do not route back into the app.
- Browser panel / mini-chat windows are unavailable (no Electron `<webview>`
  tag in ElecMini).
- `minimize_to_tray`, launch-at-login, keep-awake, quake mode are reported as
  unsupported.
- The bundle is a directory layout; signing and the NSIS installer are external.
