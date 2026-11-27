'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { compareVersions, resolveManifestUrl, createUpdater, noUpdateInfo } = require('../lib/updater.cjs');

test('compares semantic versions numerically', () => {
  assert.equal(compareVersions('2.8.0', '2.7.9'), 1);
  assert.equal(compareVersions('2.8.0', '2.8.0'), 0);
  assert.equal(compareVersions('2.8.0', '2.10.0'), -1);
  assert.equal(compareVersions('2.8.0-beta.1', '2.8.0'), 0);
  assert.equal(compareVersions('3.0.0', '2.99.99'), 1);
});

test('resolves the manifest URL placeholders', () => {
  const url = resolveManifestUrl({ channel: 'beta', template: 'https://cdn.example.com/openchamber/{channel}/{platform}-{arch}/update.json' });
  assert.equal(url, `https://cdn.example.com/openchamber/beta/${process.platform}-${process.arch}/update.json`);
  assert.equal(resolveManifestUrl({ channel: 'stable', template: '' }), null);
});

test('check() is a no-op when no feed is configured', async () => {
  const previous = process.env.OPENCHAMBER_UPDATE_MANIFEST_URL;
  delete process.env.OPENCHAMBER_UPDATE_MANIFEST_URL;
  try {
    const updater = createUpdater({
      version: '2.8.0',
      appDir: '/tmp/app',
      settings: { updateChannel: () => 'stable', get: () => undefined },
    });
    assert.equal(updater.isSupported(), false);
    assert.deepEqual(await updater.check(), noUpdateInfo('2.8.0'));
  } finally {
    if (previous === undefined) delete process.env.OPENCHAMBER_UPDATE_MANIFEST_URL;
    else process.env.OPENCHAMBER_UPDATE_MANIFEST_URL = previous;
  }
});

test('fails closed on a tampered manifest signature', async () => {
  const release = {
    format: 'elecmini-update/1',
    version: '9.9.9',
    bundleSha256: 'a'.repeat(64),
    files: [{ path: 'main.cjs', sha256: 'b'.repeat(64), bytes: 1 }],
    signature: { algorithm: 'ed25519', value: 'not-a-real-signature' },
  };
  const updater = createUpdater({
    version: '2.8.0',
    appDir: '/tmp/app',
    settings: {
      updateChannel: () => 'stable',
      get: (key) => (key === 'desktopUpdateManifestUrl' ? 'https://cdn.example.com/update.json' : undefined),
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => release });
  try {
    await assert.rejects(() => updater.check(), /signature/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
