'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTray, summarizeSnapshot, buildTooltip, readIconDataUrl } = require('../lib/tray.cjs');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-elecmini-tray-'));
const iconPath = path.join(tempDir, 'icon.png');
// The tray module only base64-encodes the file; host decoding is tested there.
fs.writeFileSync(iconPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

class FakeTray {
  constructor(image) {
    FakeTray.last = this;
    this.image = image;
    this.handlers = new Map();
    this.tooltip = '';
    this.menu = null;
    this.destroyed = false;
  }
  on(event, handler) { this.handlers.set(event, handler); }
  setToolTip(value) { this.tooltip = value; }
  setContextMenu(menu) { this.menu = menu; }
  destroy() { this.destroyed = true; }
}

const fakeMenu = { buildFromTemplate: (template) => ({ items: template }) };

test('summarizes tray snapshots', () => {
  const counts = summarizeSnapshot({
    sessions: [
      { status: 'busy', unseen: 0 },
      { status: 'idle', unseen: 2 },
      { status: 'retry', unseen: 1 },
    ],
    approvals: [{}, {}],
  });
  assert.deepEqual(counts, { sessions: 3, approvals: 2, busy: 2, unseen: 3 });
  assert.match(buildTooltip(counts), /3 sessions/);
  assert.match(buildTooltip(counts), /2 awaiting approval/);
  assert.equal(buildTooltip(summarizeSnapshot({})), 'OpenChamber — no sessions');
});

test('creates a tray with a show/quit menu and updates the tooltip', () => {
  const shown = [];
  const quit = [];
  const tray = createTray({
    Tray: FakeTray,
    Menu: fakeMenu,
    iconPath,
    onShow: () => shown.push(true),
    onQuit: () => quit.push(true),
    log: () => {},
  });
  assert.ok(tray);
  assert.match(readIconDataUrl(iconPath), /^data:image\/png;base64,/);
  tray.update({ sessions: [{ status: 'busy', unseen: 0 }], approvals: [] });
  const instance = FakeTray.last;
  assert.equal(instance.tooltip, 'OpenChamber — 1 sessions · 1 working');
  assert.deepEqual(instance.menu.items.map((item) => item.label || item.type), ['Open OpenChamber', 'separator', 'Quit OpenChamber']);
  instance.handlers.get('click')();
  assert.equal(shown.length, 1);
  instance.menu.items[2].click();
  assert.equal(quit.length, 1);
  tray.destroy();
  assert.equal(instance.destroyed, true);
});

test('returns null when the icon is missing', () => {
  const tray = createTray({
    Tray: FakeTray,
    Menu: fakeMenu,
    iconPath: path.join(tempDir, 'missing.png'),
    log: () => {},
  });
  assert.equal(tray, null);
});

test.after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});
