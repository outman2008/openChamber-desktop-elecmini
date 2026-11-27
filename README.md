# OpenChamber Desktop on ElecMini

> **本项目的主要目的是演示 [ElecMini](https://github.com/outman2008/elecmini) 的使用** ——
> 如何把一个原本基于 Electron 的桌面应用（OpenChamber）适配到 ElecMini（系统 WebView2 壳）上运行，
> 以及如何接入 ElecMini 内置的三套自动更新能力：全量更新、差异更新（delta）和资源热更新（resource）。

这不是一个可独立运行的产品，也不包含 OpenChamber 业务代码或预编译安装包。
它是一组**适配层源码 + 补丁 + 验证脚本 + 实战文档**，用来说明「一个 Electron 应用要迁到 ElecMini，具体要改哪些地方、怎么验证」。

## ElecMini 是什么

ElecMini 用操作系统自带的 WebView2（Windows）/ WKWebView（macOS）替代 Electron 的 Chromium，
体积从 ~150MB 降到几 MB。它提供一层 Electron 兼容 shim（`require('electron')`、
`ipcRenderer`、`contextBridge` 等），让现有 Electron 应用的大部分代码无需重写即可运行。
本仓库记录的适配工作，就是这套 shim 在真实应用上的落地案例。

## 演示了什么

| 主题 | 对应文件 | 说明 |
| --- | --- | --- |
| autoUpdater 适配 | [`adapter/native-updater.cjs`](adapter/native-updater.cjs) | 把 ElecMini 内置 `autoUpdater` 的事件翻译成应用前端约定的 `Started/Progress/Finished`，并接到 `desktop_*_update` IPC。含本地 HTTP feed 的 transport 注入、二进制响应以 Buffer 落盘的修复。 |
| preload / IPC 桥 | [`adapter/preload.js`](adapter/preload.js) | 在 ElecMini 的页面 realm 中用受限的 `require('electron')` shim 复刻 Electron preload 的全局对象；`ipcRenderer.on` 用标准 `(_event, payload)` 签名。 |
| 更新集成片段 | 本文件下方「main.cjs 集成要点」 | 展示 `main.cjs` 如何装配 updater、注册 IPC handler、启动后自动检查。 |
| 全量更新验证 | [`scripts/test-native-update.mjs`](scripts/test-native-update.mjs) | 起一个本地 HTTP 更新源，逐文件 manifest 供内置 autoUpdater 下载。 |
| 差异更新验证 | [`scripts/test-delta-resource.mjs`](scripts/test-delta-resource.mjs) | `--mode delta`：生成 delta 包（1.14MB vs 全量 350MB），验证按 `versionCode` 选包并重建。 |
| 资源热更新验证 | [`scripts/test-delta-resource.mjs`](scripts/test-delta-resource.mjs) | `--mode resource`：只替换 `app/` 资源并 reload 页面，**进程不重启**。 |
| UI 自动化观察 | [`scripts/cdp-updater.mjs`](scripts/cdp-updater.mjs) | 通过 WebView2 的 CDP 端口读取更新 UI 状态、截图、点「立即重启」。 |
| 托盘 / 原生标题栏补丁 | [`patches/`](patches/) | `elecmini-tray.patch`（ElecMini 侧托盘）、`openchamber-ui-native-frame.patch`（应用侧去掉双标题栏）。 |
| 构建脚本 | [`build-windows.ps1`](build-windows.ps1) | Windows 上把应用 dist 与 ElecMini SKU 组装成可运行目录。 |
| 实战排障记录 | [`docs/`](docs/) | 真实踩过的坑：模型列表黑框（合成层问题）、Windows 测试 bundle 说明。 |

## main.cjs 集成要点

以下是本案例中 `main.cjs` 与更新相关的关键接线（完整业务文件不在本仓库）：

```js
const { createNativeUpdater } = require('./lib/native-updater.cjs');
// OPENCHAMBER_UPDATER=legacy 可切回旧的 zip 适配器
const createActiveUpdater = process.env.OPENCHAMBER_UPDATER === 'legacy'
  ? createUpdater
  : createNativeUpdater;

state.updater = createActiveUpdater({
  version, appDir, settings, log,
  // 进度必须转发，否则前端进度条停在 0%
  onProgress: (payload) => state.emitAll('openchamber:update-progress', payload),
  quit: (reason) => void shutdown(reason || 'update-install'),
});
state.state = state; // ctx 即 state 本身，需自引用供 IPC handler 使用
```

IPC handler（在应用的 desktop IPC 注册处）：

```js
desktop_check_for_updates: async () => {
  if (!state.updater?.isSupported?.()) return noUpdateInfo(version);
  return state.updater.check();
},
desktop_download_and_install_update: async () => {
  if (!state.updater?.isSupported?.()) return noUpdateInfo(version);
  return state.updater.downloadAndInstall();
},
```

## 快速上手

1. 按 [`docs/TESTING-WINDOWS.md`](docs/TESTING-WINDOWS.md) 准备好 Windows + WebView2 + Node 22+ 环境，
   并构建出 ElecMini SKU 目录（包含 `app/`、`bin/`、`runtime/`、`pack/`）。
2. 把 `adapter/` 下的文件按注释中的相对路径放进你的应用壳。
3. 用 `OC_SKU_DIR` 指向构建产物后再跑验证脚本：

```bash
export OC_SKU_DIR=/path/to/slim-win32-x64

# 全量更新源（默认 18765）
node scripts/test-native-update.mjs --port 18765 --version 2.8.104

# 差异更新源（18766）
node scripts/test-delta-resource.mjs --mode delta --port 18766 --from 2.8.104 --to 2.8.105

# 资源热更新源（18767）
node scripts/test-delta-resource.mjs --mode resource --port 18767 --code 1
```

4. 启动应用时设置更新源与调试端口：

```bash
export ELECMINI_UPDATE_URL=http://127.0.0.1:18765/update.json
export WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222
# 验证 delta / resource 时要显式给当前版本，否则 autoCheck 在 app 加载前拿到 0.0.0
export ELECMINI_APP_VERSION=2.8.104
```

5. 用 CDP 工具观察更新 UI：

```bash
node scripts/cdp-updater.mjs status      # 查看角标状态
node scripts/cdp-updater.mjs shot out.png # 截图
node scripts/cdp-updater.mjs click restart # 点“立即重启”
```

## 上游修复

本适配过程中发现并已提交到 ElecMini 上游的两个修复（见
[elecmini](https://github.com/outman2008/elecmini) 的 `1fa2efe`、`2497fae`）：

- `ipcRenderer.on` 回调签名对齐 Electron 标准 `(event, payload)`；
- updater UI 的 `autoCheck` 同时检查 `resourceUpdater`，使资源热更新可自动触发。

配套回归单测在 ElecMini 仓库的 `runtime/updater-ui.test.js` 与 `runtime/preload-runtime.test.js`。

## 已知限制

- 脚本默认针对 Windows + WebView2；其他平台需自行调整启动参数。
- 本地 HTTP 源在传输 100MB 级资源包后，undici 复用连接可能报 `ECONNRESET`；
  验证脚本的 transport 里加了 `Connection: close` 与重试。生产环境用 HTTPS 不受影响。
- 这些脚本依赖真实的 ElecMini SKU 构建产物，仓库本身不含 `dist/`、`node_modules/` 或业务源码。

## License

MIT
