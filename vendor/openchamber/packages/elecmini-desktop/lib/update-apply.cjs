'use strict';

/**
 * Applies a downloaded ElecMini update after the shell exits.
 *
 * Spawned detached by lib/updater.cjs with:
 *   <parent pid> <staging dir> <app dir> <backup dir>
 * Waits for the parent to exit so Windows releases loaded .node files, applies
 * the switch with rollback, then relaunches the ElecMini launcher.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const core = require('./update-core.cjs');

const [parentPidRaw, stagingDir, appDir, backupDir] = process.argv.slice(2);
const parentPid = Number(parentPidRaw);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForExit(pid, timeoutMs = 120_000) {
  const startedAt = Date.now();
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() - startedAt > timeoutMs) return false;
    await sleep(250);
  }
}

function relaunch() {
  const skuDir = path.dirname(appDir);
  const launcher = path.join(skuDir, 'launcher.js');
  if (!fs.existsSync(launcher)) return;
  try {
    const child = spawn(process.execPath, [launcher], { cwd: skuDir, detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // ignore
  }
}

(async () => {
  try {
    if (!Number.isFinite(parentPid) || !stagingDir || !appDir || !backupDir) {
      throw new Error('invalid update helper arguments');
    }
    await waitForExit(parentPid);
    await sleep(500);
    const result = core.applyWithRollback(appDir, stagingDir, backupDir);
    if (!result.ok) {
      process.stderr.write(`[update] apply failed; rolled back. ${result.log.join(' | ')}\n`);
      process.exit(1);
    }
    relaunch();
    process.exit(0);
  } catch (error) {
    process.stderr.write(`[update] ${error && error.message ? error.message : String(error)}\n`);
    process.exit(1);
  }
})();
