// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * updater.js — staying current without anyone running npm by hand.
 *
 * On every launch ucode asks the registry, in the background, whether a newer
 * version exists. If one does, it installs it globally, detached, while you
 * work. The version you are running carries on untouched; the next launch is
 * the new one. Nothing about starting ucode waits on any of this.
 *
 * It stays out of the way in four cases: a development checkout (updating
 * would overwrite the `npm link` that points at your working copy), when
 * UCODE_NO_UPDATE is set or "updates": "off" is in ~/.ucode/settings.json, and
 * when another ucode is already updating. A version that would not install is
 * remembered (update.json) and not tried on every launch.
 */

import { spawn } from 'node:child_process';
import { existsSync, rmSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonChecked, USER_SETTINGS } from './settings.js';
import { VERSION } from './version.js';

const PACKAGE = '@omdixit23/ucode';
const PACKAGE_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOME = path.join(os.homedir(), '.ucode');
const LOCK = path.join(HOME, 'update.lock');
const LOG = path.join(HOME, 'update.log');
/** What the last check found, and a version that would not install: so a launch does not have to ask. */
const STATE = path.join(HOME, 'update.json');
const LOCK_TTL = 10 * 60_000;
/** The longest a launch waits for an install: past it ucode starts and the install carries on. */
const START_WAIT = 8_000;

/** A plain version, 1.2.3. Anything else came from somewhere it should not have. */
export const isPlainVersion = (v) => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v);

/** "1.10.0" > "1.9.3" — numeric, part by part. */
export function newer(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}

function isDevCheckout() {
  return existsSync(path.join(PACKAGE_ROOT, '.git'));
}

/** Off for a development checkout, with UCODE_NO_UPDATE, or with "updates": "off" in the user's own settings.json. */
async function disabled(checkout = isDevCheckout()) {
  if (process.env.UCODE_NO_UPDATE || checkout || !VERSION) return true;
  return (await readJsonChecked(USER_SETTINGS)).data.updates === 'off';
}

async function readState() {
  try { return JSON.parse(await fs.readFile(STATE, 'utf8')) ?? {}; } catch { return {}; }
}

async function saveState(patch) {
  try {
    await fs.mkdir(HOME, { recursive: true });
    await fs.writeFile(STATE, JSON.stringify({ ...(await readState()), ...patch }));
  } catch { /* an update note is not worth a failure */ }
}

async function latestVersion() {
  const res = await fetch(`https://registry.npmjs.org/${PACKAGE}/latest`, {
    signal: AbortSignal.timeout(5_000),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) return null;
  const version = (await res.json())?.version;
  return isPlainVersion(version) ? version : null;
}

/**
 * npm, started without a shell string. Run with this node's own copy of npm
 * when it is next to it; npm.cmd on Windows only starts through cmd, and then
 * every word is a fixed argument (the version has been checked) - nothing is
 * glued into a line for a shell to read.
 */
export function npmInstall(version, options) {
  const args = ['install', '-g', `${PACKAGE}@${version}`, '--no-audit', '--no-fund'];
  const dir = path.dirname(process.execPath);
  const cli = [path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find(existsSync);
  const opts = { windowsHide: true, ...options };
  if (cli) return spawn(process.execPath, [cli, ...args], opts);
  return process.platform === 'win32' ? spawn('cmd.exe', ['/d', '/s', '/c', 'npm', ...args], opts) : spawn('npm', args, opts);
}

/** Is that process still running? A lock held by a dead one is not a lock. */
function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/**
 * Take the update lock, unless a live process holds it.
 *
 * The lock used to be dropped by the parent watching the installer exit — but
 * the installer is detached and ucode usually leaves first, so the handler
 * never ran and the lock sat there blocking every update until it aged out.
 * Now the holder is checked for a pulse, so a lock left by a process that has
 * gone is simply taken over.
 */
async function takeLock() {
  try {
    const stat = await fs.stat(LOCK);
    const holder = parseInt(await fs.readFile(LOCK, 'utf8').catch(() => ''), 10);
    if (alive(holder) && Date.now() - stat.mtimeMs < LOCK_TTL) return false;
  } catch { /* no lock — good */ }
  await fs.mkdir(HOME, { recursive: true });
  await fs.writeFile(LOCK, String(process.pid));
  return true;
}

export async function releaseLock() {
  await fs.rm(LOCK, { force: true }).catch(() => {});
}

/**
 * Install the newer version; true once it is on disk.
 *
 * Used at startup, where a few seconds once per release is the point: the
 * alternative is being told an update exists and running the old one anyway.
 * But it never holds the first screen for more than START_WAIT. If npm is
 * still going then, ucode starts and npm finishes on its own. A version that
 * would not install is remembered and not tried again.
 */
export async function installNow(version, { wait = START_WAIT } = {}) {
  if (!isPlainVersion(version) || !(await takeLock())) return false;
  try {
    const child = npmInstall(version, { stdio: 'ignore', detached: true });
    const done = await new Promise((resolve) => {
      const late = setTimeout(() => resolve(null), wait); // still going
      child.on('exit', (code) => { clearTimeout(late); resolve(code === 0); });
      child.on('error', () => { clearTimeout(late); resolve(false); });
    });
    if (done === null) {
      child.unref();
      child.on('exit', async (code) => { if (code !== 0) await saveState({ failed: version }); await releaseLock(); });
      return false;
    }
    if (!done) await saveState({ failed: version });
    await releaseLock();
    return done;
  } catch {
    await saveState({ failed: version });
    await releaseLock();
    return false;
  }
}

/**
 * The newer version found by the last check, if there is one and it has not
 * failed before. Reads a note, asks no one: starting never waits on the network.
 */
export async function pendingUpdate({ checkout } = {}) {
  try {
    if (await disabled(checkout)) return null;
    const { latest, failed } = await readState();
    return isPlainVersion(latest) && newer(latest, VERSION) && latest !== failed ? latest : null;
  } catch {
    return null;
  }
}

/**
 * Check, and install if there is something newer.
 *
 * @param {object} o
 * @param {(v: string) => void} [o.onUpdated]  called when the install finishes
 */
export async function autoUpdate({ onUpdated } = {}) {
  try {
    if (await disabled()) return;
    const latest = await latestVersion();
    if (!latest) return;
    await saveState({ latest, checkedAt: Date.now() });
    if (!newer(latest, VERSION) || latest === (await readState()).failed) return;
    if (!(await takeLock())) return;

    const log = await fs.open(LOG, 'w');
    const child = npmInstall(latest, { detached: true, stdio: ['ignore', log.fd, log.fd] });
    await log.close();
    child.unref();

    // The lock is cleared by whoever took it. This process may well be gone
    // before npm finishes, so it cannot be left to an exit handler here.
    child.on('exit', async (code) => {
      await releaseLock();
      if (code === 0) onUpdated?.(latest); else await saveState({ failed: latest });
    });
    child.on('error', async () => { await releaseLock(); await saveState({ failed: latest }); });
    // And if this process leaves first, release it on the way out.
    process.once('exit', () => { try { rmSync(LOCK, { force: true }); } catch {} });
  } catch {
    // An update check must never be the reason ucode misbehaves. Offline,
    // registry down, no permission to install globally: all silently skipped.
  }
}
