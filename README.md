# OpenChamber Desktop on ElecMini

> **本项目主要用于演示 [ElecMini](https://github.com/outman2008/elecmini) 的使用** ——
> 如何把一个原本基于 Electron 的桌面应用（OpenChamber）适配到 ElecMini（系统 WebView2 壳）上运行，
> 以及如何接入 ElecMini 内置的三套自动更新能力：全量更新、差异更新（delta）和资源热更新（resource）。

仓库自带编译所需的全部源码（`vendor/`）：ElecMini 运行时/宿主 + OpenChamber 桌面壳，
在 Windows 上按下方命令即可**一键编译并运行**，无需另外 clone 上游仓库。

## ElecMini 是什么

ElecMini 用操作系统自带的 WebView2（Windows）/ WKWebView（macOS）替代 Electron 的 Chromium，
体积从 ~150MB 降到几 MB。它提供一层 Electron 兼容 shim（`require('electron')`、
`ipcRenderer`、`contextBridge` 等），让现有 Electron 应用的大部分代码无需重写即可运行。
本仓库就是这套 shim 在真实应用上的落地案例。

## 一键编译运行（Windows）

前置条件：Windows 10/11 x64 + WebView2 运行时（Win11 自带）、Node.js 22+、Rust MSVC 工具链
（`rustup default stable-msvc` + VS Build Tools）、PowerShell 5.1+。

```powershell
cd openChamber-desktop-elecmini
powershell -ExecutionPolicy Bypass -File .\build-windows.ps1
```

脚本会依次：编译 ElecMini host（`cargo build --release`）→ 组装 Slim SKU → 启动应用。
默认产出 `dist/slim-win32-x64/`。仅编译不启动可加 `-NoRun`；已有 host 可加 `-SkipHostBuild`。

```powershell
# 只编译，不启动
powershell -ExecutionPolicy Bypass -File .\build-windows.ps1 -NoRun
# 手动启动
& ".\dist\slim-win32-x64\bin\node.exe" ".\dist\slim-win32-x64\launcher.js"
```

用户数据目录：`%APPDATA%\OpenChamber`（`desktop-settings.json`、`logs`）。

## 仓库结构与演示内容

| 路径 | 说明 |
| --- | --- |
| [`vendor/elecmini/`](vendor/elecmini/) | ElecMini 上游源码（打包/运行时/host），内置 autoUpdater 与更新 UI。 |
| [`vendor/openchamber/packages/elecmini-desktop/`](vendor/openchamber/packages/elecmini-desktop/) | OpenChamber 桌面壳源码：`main.cjs`、`preload.js`、`lib/`、`scripts/`、`test/`。 |
| [`vendor/openchamber/packages/ui/src/lib/desktop.ts`](vendor/openchamber/packages/ui/src/lib/desktop.ts) | 原生标题栏修复（原生窗口不再叠加自绘标题栏）。 |
| 内置 autoUpdater 接线 | `main.cjs` 默认用 `lib/native-updater.cjs`；转发 `Started/Progress/Finished` 进度事件，并接 `desktop_*_update` IPC。`OPENCHAMBER_UPDATER=legacy` 可切回旧 zip 适配器。 |
| [`scripts/test-native-update.mjs`](scripts/test-native-update.mjs) | 全量更新源（默认 18765）：生成逐文件 manifest + HTTP 服务。 |
| [`scripts/test-delta-resource.mjs`](scripts/test-delta-resource.mjs) | `--mode delta`：1.14MB 差分包 vs 350MB 全量；`--mode resource`：只更新资源、页面 reload、进程不重启。 |
| [`scripts/cdp-updater.mjs`](scripts/cdp-updater.mjs) | 通过 WebView2 CDP 查看更新 UI 状态、截图、点「立即重启」。 |
| [`scripts/diag-resource.cjs`](scripts/diag-resource.cjs) | 资源热更新诊断辅助脚本。 |
| [`patches/`](patches/) | 托盘与原生标题栏补丁（供对照；vendored 源码已包含对应实现）。 |
| [`docs/TESTING-WINDOWS.md`](docs/TESTING-WINDOWS.md) | Windows 环境准备、构建与验证清单。 |

更新 UI 的主题与位置配置位于桌面壳的 `package.json`（`elecmini.updaterUI`），默认 `light` / `bottom-right`。

## 验证自动更新

```bash
# 1) 启动本地更新源
node scripts/test-native-update.mjs --port 18765 --version 2.8.104

# 2) 设置更新源与调试端口（PowerShell）
$env:ELECMINI_UPDATE_URL = 'http://127.0.0.1:18765/update.json'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9222'
# delta / resource 验证时需显式给当前版本，避免 app 加载前拿到 0.0.0
$env:ELECMINI_APP_VERSION = '2.8.104'

# 3) 启动应用（见上方 build-windows.ps1），另开终端用 CDP 观察
node scripts/cdp-updater.mjs status
node scripts/cdp-updater.mjs shot out.png
node scripts/cdp-updater.mjs click restart
```

差异更新与资源热更新用同一脚本的两种模式：

```bash
node scripts/test-delta-resource.mjs --mode delta --port 18766 --from 2.8.104 --to 2.8.105
node scripts/test-delta-resource.mjs --mode resource --port 18767 --code 1
```

## 已知限制

- 构建脚本针对 Windows + WebView2；其他平台需自行调整启动参数。
- 本地 HTTP 源传输 100MB 级资源包后，undici 复用连接可能报 `ECONNRESET`；
  验证脚本的 transport 已加 `Connection: close` 与重试。生产环境用 HTTPS 不受影响。
- 托盘菜单仅 Show / Quit；通知点击暂不回跳；`<webview>` 子窗口在 ElecMini 下不可用。
- 打包产物未签名、未做 NSIS 安装包；这部分属于发布流程，不在演示范围。

## License

MIT
