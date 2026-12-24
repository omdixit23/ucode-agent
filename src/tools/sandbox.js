// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * sandbox.js — an operating-system fence around the commands ucode runs, where
 * the system has one. Off unless the user turns it on ("sandbox": "on" in their
 * own ~/.ucode/settings.json, or /sandbox on): a project's settings are never
 * read for it, so a cloned project cannot switch it off.
 *
 *   macOS    sandbox-exec: writes only to the project, temp and package caches
 *   Linux    bubblewrap (bwrap): the same, everything else read-only
 *   Windows  none — turning it on says so, and commands run as before
 *
 * The network stays on: installs and dev servers need it. ucode never claims a
 * fence that is not there: no tool, or a tool that cannot run here, means "off".
 *
 * Paths reach macOS as -D parameters and bwrap as arguments, never pasted into
 * profile text, so no file name can escape the profile.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { USER_SETTINGS, loosen, readJson, writeJson } from '../core/settings.js';
import { getRoot } from './shared.js';

/**
 * Under the home folder: where package managers keep what they download. Only the cache folders, never a
 * tool's whole home (~/.cargo/bin, ~/go/bin, ~/.bun/bin hold programs that run later, outside the fence).
 */
const CACHES = [
  '.npm', '.cache', '.pnpm-store', '.yarn/berry', '.yarn/cache', '.bun/install/cache', '.cargo/registry', '.cargo/git',
  '.rustup/tmp', '.rustup/downloads', '.gradle', '.m2/repository', '.nuget/packages', '.bundle/cache', '.composer/cache',
  'go/pkg', '.local/share/pnpm/store', 'Library/Caches',
];

/** Is `dir` the home folder, or a folder above it? Opening that for writing would open the user's settings and keys. */
const coversHome = (dir, home) => {
  const rel = path.relative(dir, home);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** macOS: the few devices a program may always write to. */
const DEVICES = ['/dev/null', '/dev/zero', '/dev/tty', '/dev/dtracehelper'];

/** Tests only: pretend this system has a tool, { tool, file, argsFor(dirs, command) }, and that the user asked for it; null stops. */
let pretend = null;
export const pretendTool = (t) => { pretend = t; };

/** Which tool this computer has: { tool, file } or null. `pathVar` and `has` can be given to test other systems. */
export function sandboxTool({ platform = process.platform, pathVar = process.env.PATH ?? '', has = existsSync } = {}) {
  if (pretend) return pretend;
  if (platform === 'darwin') return has('/usr/bin/sandbox-exec') ? { tool: 'sandbox-exec', file: '/usr/bin/sandbox-exec' } : null;
  if (platform === 'linux') {
    for (const dir of pathVar.split(':').filter(Boolean)) {
      const file = path.posix.join(dir, 'bwrap');
      if (has(file)) return { tool: 'bwrap', file };
    }
  }
  return null;
}

/** The folders a fenced command may write to: the project, where it runs, temp and the caches that exist. */
export function writableDirs(dirs, { home = os.homedir(), tmp = os.tmpdir(), has = existsSync, real = realpathSync } = {}) {
  const found = [];
  // A project that is the whole home folder (or a drive) gets no write access to it: that is not a fence.
  for (const d of [...dirs.filter((x) => !coversHome(x, home)), tmp, '/tmp', ...CACHES.map((c) => path.join(home, c))]) {
    // Resolved, because both tools match the real path: macOS /tmp is /private/tmp.
    try { if (d && has(d)) found.push(real(d)); } catch { /* a link to nowhere */ }
  }
  return [...new Set(found)];
}

/** The macOS profile. Only parameter names appear in it, never a path. */
export function macProfile(count) {
  const roots = Array.from({ length: count }, (_, i) => `(subpath (param "W${i}"))`).join(' ');
  const devices = DEVICES.map((d) => `(literal "${d}")`).join(' ');
  return `(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* ${roots} ${devices})\n`;
}

/** Everything after the tool's own name: what makes `command` run fenced. Pure. */
export function fenceArgs(tool, dirs, command) {
  if (tool === 'sandbox-exec') {
    return ['-p', macProfile(dirs.length), ...dirs.map((d, i) => `-DW${i}=${d}`), '/bin/sh', '-c', command];
  }
  if (tool === 'bwrap') {
    return ['--ro-bind', '/', '/', '--dev', '/dev', ...dirs.flatMap((d) => ['--bind', d, d]), '--die-with-parent', '--new-session', '--', '/bin/sh', '-c', command];
  }
  throw new Error(`no such sandbox tool: ${tool}`);
}

// ---------------------------------------------------------------------------
// Is it wanted? (the user's own settings file, and only that)
// ---------------------------------------------------------------------------

let seen = { key: '', on: false };

/** "sandbox": "on" in the user's own settings. Read each time, cheaply, so /sandbox needs no restart. */
export function sandboxWanted(file = USER_SETTINGS) {
  try {
    const s = statSync(file);
    const key = `${file}:${s.mtimeMs}:${s.size}`;
    if (seen.key !== key) seen = { key, on: JSON.parse(loosen(readFileSync(file, 'utf8')))?.sandbox === 'on' };
    return seen.on;
  } catch {
    return false; // no file, or one ucode cannot read: nothing was asked for
  }
}

/** What to start instead of the shell, or null when commands run as they always did. */
export function fence(command, dirs, opts = {}) {
  if (!(opts.wanted ?? (pretend ? true : sandboxWanted()))) return null;
  const found = sandboxTool(opts);
  if (!found) return null;
  const where = writableDirs(dirs, opts);
  return { tool: found.tool, file: found.file, args: found.argsFor?.(where, command) ?? fenceArgs(found.tool, where, command) };
}

/** Did a failed, fenced command probably fail because of the fence? A hint to ask, not proof. */
export const FENCE_BLOCKED = /Read-only file system|EROFS|Operation not permitted|EPERM|bwrap:|sandbox-exec:|deny\(\d+\) file-write/i;

/** Try the tool for real: it can be installed and still unable to run (no user namespaces, already inside a sandbox). */
export function probe(found, dirs = [os.tmpdir()], run = spawnSync) {
  const r = run(found.file, fenceArgs(found.tool, writableDirs(dirs), 'true'), { timeout: 8000, windowsHide: true, encoding: 'utf8' });
  if (r.status === 0) return { ok: true };
  return { ok: false, why: String(r.stderr || r.error?.message || `it exited with ${r.status}`).trim().split('\n')[0].slice(0, 120) };
}

/** When the project is the home folder, nothing in it is writable: said plainly rather than left to surprise. */
const homeNote = ({ root = getRoot(), home = os.homedir() } = {}) =>
  (root && coversHome(root, home) ? ' This folder is your home folder, so commands here cannot write to it.' : '');

/** What /sandbox says: one plain sentence for the state it is in. */
export function sandboxStatus(opts = {}) {
  const found = sandboxTool(opts);
  const wanted = opts.wanted ?? sandboxWanted();
  if (wanted && found) return `on (${found.tool}): commands can write only to this project, temp and package caches; the network stays on.${homeNote(opts)}`;
  if (wanted) return 'set to on, but this computer has no sandbox tool, so commands are not fenced';
  return found ? 'off: commands can write anywhere you can; /sandbox on fences them' : 'off (this computer has no sandbox tool, so it cannot be turned on)';
}

/** /sandbox on|off. Returns the sentence to say. `opts.file` is the settings file (tests use their own). */
export async function setSandbox(on, opts = {}) {
  const file = opts.file ?? USER_SETTINGS;
  if (on) {
    const found = sandboxTool(opts);
    if (!found) {
      const platform = opts.platform ?? process.platform;
      const why = platform === 'linux' ? 'bubblewrap, the bwrap program, is not installed' : platform === 'darwin' ? 'sandbox-exec is missing' : 'Windows has no sandbox ucode can use';
      return `There is no sandbox on this computer (${why}), so commands are not fenced and nothing was changed.`;
    }
    const tried = probe(found, opts.dirs, opts.run);
    if (!tried.ok) return `${found.tool} is installed but cannot run here (${tried.why}), so commands are not fenced and nothing was changed.`;
  }
  await writeJson(file, { ...(await readJson(file)), sandbox: on ? 'on' : 'off' });
  seen = { key: '', on: false };
  return on ? `Sandbox on: commands can write only to this project, temp and package caches. The network stays on.${homeNote(opts)}` : 'Sandbox off.';
}
