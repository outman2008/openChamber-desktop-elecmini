#!/usr/bin/env node
/**
 * CDP 辅助：连接 WebView2 (--remote-debugging-port=9222)，观察 updater UI、截图、点按钮。
 * 用法：
 *   node cdp-updater.mjs status                 打印页面与 updater UI 状态
 *   node cdp-updater.mjs shot <file.png>         截图（含 Shadow DOM UI）
 *   node cdp-updater.mjs click <action>          点击 UI 按钮 (restart/stop/dismiss/download/retry)
 *   node cdp-updater.mjs invoke <method> [json]  调用 window.__OPENCHAMBER_DESKTOP__.invoke
 *   node cdp-updater.mjs eval <expr>             执行任意 JS 表达式并打印结果
 */
import fs from 'node:fs';

const PORT = process.env.CDP_PORT || '9222';
const cmd = process.argv[2];
const arg1 = process.argv[3];
const arg2 = process.argv[4];

async function targets() {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  if (!r.ok) throw new Error(`CDP /json/list HTTP ${r.status}`);
  return await r.json();
}

function pickPage(list) {
  const pages = list.filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
  // 优先 OpenChamber 应用页（含 desktop 桥），其次任意 http 页
  return pages.find(p => /127\.0\.0\.1|localhost|OpenChamber|openchamber/i.test(p.url)) || pages[0];
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => resolve(ws);
    ws.onerror = (e) => reject(new Error('WebSocket error: ' + (e.message || e)));
  });
}

let seq = 0;
const pending = new Map();
function onMessage(ws) {
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  };
}
function send(ws, method, params = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(ws, expression, awaitPromise = true) {
  const r = await send(ws, 'Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise, userGesture: true,
  });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  }
  return r.result?.value;
}

(async () => {
  const list = await targets();
  const page = pickPage(list);
  if (!page) throw new Error('没有可用 page target；' + JSON.stringify(list.map(t => ({ type: t.type, url: t.url }))));
  const ws = await connect(page.webSocketDebuggerUrl);
  onMessage(ws);
  await send(ws, 'Runtime.enable');
  await send(ws, 'Page.enable');

  if (cmd === 'status') {
    const s = await evaluate(ws, `(() => {
      const host = document.querySelector('elecmini-updater-ui');
      let ui = null;
      if (host) {
        const sr = host.shadowRoot;
        ui = {
          theme: host.getAttribute('data-theme'),
          text: sr ? (sr.textContent || '').replace(/\\s+/g,' ').trim().slice(0,300) : '(no shadowRoot)',
          buttons: sr ? [...sr.querySelectorAll('button[data-action]')].map(b => b.getAttribute('data-action')) : [],
          barWidth: sr ? (sr.querySelector('.eui-bar-fill')?.style.width || sr.querySelector('[class*=bar]')?.style.width || '') : '',
        };
      }
      return {
        url: location.href,
        hasBridge: !!window.__OPENCHAMBER_DESKTOP__,
        hasIpc: !!(window.__OPENCHAMBER_DESKTOP__ && window.__OPENCHAMBER_DESKTOP__.invoke),
        updaterUI: ui,
      };
    })()`);
    console.log(JSON.stringify(s, null, 2));
  } else if (cmd === 'shot') {
    if (!arg1) throw new Error('shot 需要文件路径参数');
    const r = await send(ws, 'Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(arg1, Buffer.from(r.data, 'base64'));
    console.log('saved', arg1, fs.statSync(arg1).size, 'bytes');
  } else if (cmd === 'click') {
    if (!arg1) throw new Error('click 需要 action 参数');
    const res = await evaluate(ws, `(() => {
      const host = document.querySelector('elecmini-updater-ui');
      const sr = host && host.shadowRoot;
      if (!sr) return 'no updater UI';
      const btn = sr.querySelector('button[data-action="' + ${JSON.stringify(arg1)} + '"]');
      if (!btn) return 'button not found: ' + ${JSON.stringify(arg1)} + ' | buttons=' + [...sr.querySelectorAll('button[data-action]')].map(b=>b.getAttribute('data-action')).join(',');
      btn.click();
      return 'clicked ' + ${JSON.stringify(arg1)};
    })()`);
    console.log(res);
  } else if (cmd === 'invoke') {
    const payload = arg2 ? JSON.parse(arg2) : {};
    const expr = `window.__OPENCHAMBER_DESKTOP__.invoke(${JSON.stringify(arg1)}, ${JSON.stringify(payload)})`;
    const res = await evaluate(ws, expr);
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'eval') {
    const res = await evaluate(ws, arg1);
    console.log(typeof res === 'string' ? res : JSON.stringify(res, null, 2));
  } else {
    console.error('未知命令:', cmd);
    process.exit(1);
  }
  ws.close();
})().catch(e => { console.error('ERR:', e.message); process.exit(1); });
