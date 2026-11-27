# 模型列表黑框 —— 定位与修复

## 现象

OpenChamber（ElecMini / WebView2）打开「选择模型」下拉层时，标题栏（搜索框 + 当前模型）
正常，下面的模型列表整块变成**纯黑色矩形**，只露出最上面一两行，底部还留着
「↑↓ 导航 / Tab 切换」提示。

## 定位过程（CDP 实测，不是猜）

用 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222` 重开应用，
接 CDP 直接读 DOM 和像素：

| 探针 | 结果 | 说明 |
| --- | --- | --- |
| `document.elementsFromPoint(500,250)` | `role=option` 的模型行 | DOM 结构、文字、颜色全部正常（文字色 `rgb(38,37,33)`，背景透明） |
| 弹层根 `.oc-glass-popover` | `bg: color(srgb .95 .95 .94 / .5)` + `backdrop-filter: blur(22px)` | 玻璃拟态，非黑 |
| 滚动容器 `.oc-sticky-fade-scroller` | `mask-image: linear-gradient(...28px..., #000 52px ...)` | 滚动渐隐用的 mask |
| 截图纯黑像素统计 | 112,692 px，bbox `398,51 → 771,460` | 与滚动容器 rect `398,42 → 772,407` 基本重合 |

**DOM 是白的，屏幕是黑的 ⇒ 不是样式写错，是合成/栅格化问题。**

隔离实验（每次只改一个变量再截图，统计纯黑像素）：

| 实验 | 纯黑像素 | 结论 |
| --- | --- | --- |
| 原始状态 | 112,692 | 复现 |
| 隐藏弹层根 | 36 | 黑框确实来自弹层 |
| 隐藏 `.oc-sticky-fade-root` | 36 | 来自滚动区 |
| 隐藏 `[role=option]` | 84 | 来自列表行 |
| 去掉 `backdrop-filter` | 112,692 | 无关 |
| 给滚动容器加不透明背景 | 112,692 | 无关 |
| **去掉 `mask-image`** | **118** | 元凶 |
| **保留 mask + `transform: translateZ(0)`** | **84** | 修好了 |

## 根因

Chromium 133（WebView2 133.0.3065.82）在
「`mask-image` 滚动渐隐 + `overflow:auto` + 半透明 `backdrop-filter` 浮层」
组合下，没有为滚动内容单独分配合成层，未初始化的 tile 直接被画成 `#000`
（顶部可见那一两行是已栅格化的第一块，正好对上 mask 的 28–52px 渐隐边界）。
所以这是**渲染层问题**，改颜色/改 z-index/改背景都没用。

## 修复

给被 mask 的滚动容器强制提升为独立合成层，滚动渐隐效果保留：

```css
[data-scroll-shadow="true"] { transform: translateZ(0); }
```

- 已注入 `slim-win32-x64/app/resources/web-dist/index.html`（`<style id="elecmini-win-mask-fix">`）
- 同时注入 `node_modules/@openchamber/web/dist/index.html`，避免重新打包时丢修复
- 可重复执行：`node apply-win32-mask-fix.mjs`（幂等，已打过补丁会跳过）

## 验证

新实例（干净启动、不改任何运行时样式）打开模型下拉层：

| 场景 | 纯黑像素 |
| --- | --- |
| 下拉层打开 | 84（全是文字字形像素） |
| 列表滚动 240px 后 | 84 |

列表 18 个模型全部可见，玻璃背景与上下滚动渐隐都正常，其余界面无异常。

## 备注

- 同类风险：应用里所有带 `data-scroll-shadow` 的滚动区（聊天流、文件列表）都可能踩到，
  这条全局规则一并覆盖。
- 如果后续升级 WebView2/Chromium 后想回收这层 hack，删掉该 `<style>` 块复测即可。
