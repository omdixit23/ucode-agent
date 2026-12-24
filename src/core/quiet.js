// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * quiet.js — running a checker without going through the model's command tool.
 *
 * The automatic checks (types, syntax, tests) are ucode's own fixed commands,
 * not something the model asked for: they must not ask the user for approval,
 * must stop on Esc and on a time limit, and must not hand the checker the
 * user's keys. A file path goes in as an argument, never into a shell string.
 */

import { execFile, spawn } from 'node:child_process';
import { killTree } from './proc.js';
import { existsSync } from 'node:fs';
import path from 'node:path';

/** Names an environment variable must not have to be passed on to a checker. */
const SECRET = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)|^UCODE_OWNER$/i;

export function cleanEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!SECRET.test(k)) out[k] = v;
  return out;
}

/**
 * Run a program, or (with shell) one command line. Resolves
 * { code, out, timedOut, missing } and never throws: `missing` is true when
 * the program is not installed, `timedOut` when the time limit stopped it —
 * neither is the code failing a check.
 */
export function runQuiet(file, args = [], { cwd, timeout = 60_000, signal, shell = false, env } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    let child;
    try {
      child = shell
        ? spawn(file, { cwd, shell: true, windowsHide: true, detached: process.platform !== 'win32', env: env ?? cleanEnv() })
        : spawn(file, args, { cwd, windowsHide: true, detached: process.platform !== 'win32', env: env ?? cleanEnv() });
    } catch (err) {
      resolve({ code: -1, out: String(err.message), timedOut: false, missing: err.code === 'ENOENT' });
      return;
    }
    const grab = (d) => { if (out.length < 400_000) out += d; };
    child.stdout?.on('data', grab);
    child.stderr?.on('data', grab);
    const stop = () => killTree(child.pid);
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
    signal?.addEventListener?.('abort', stop, { once: true });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, out: String(err.message), timedOut: false, missing: err.code === 'ENOENT' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', stop);
      resolve({ code: code ?? -1, out, timedOut, missing: false });
    });
  });
}

const found = new Map();

/** Is this program on the PATH? Asked once per name. */
export function onPath(name) {
  if (found.has(name)) return found.get(name);
  const dirs = String(process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com', ''] : [''];
  const hit = dirs.some((d) => exts.some((e) => existsSync(path.join(d, name + e))));
  found.set(name, hit);
  return hit;
}

let python;

/**
 * The Python this machine really has, as [program, ...leading args]; null when
 * none works. `python3`, `python` and Windows' `py` are all tried and run, not
 * just looked for: the Microsoft Store's "python3" is a stub that prints an
 * advert and exits.
 */
export async function pythonCommand() {
  if (python !== undefined) return python;
  for (const cmd of [['python3'], ['python'], ['py', '-3']]) {
    if (!onPath(cmd[0])) continue;
    const r = await new Promise((resolve) => {
      execFile(cmd[0], [...cmd.slice(1), '--version'], { timeout: 8000, windowsHide: true }, (err, so, se) => resolve({ err, text: `${so}${se}` }));
    });
    if (!r.err && /^Python 3/i.test(r.text.trim())) { python = cmd; return python; }
  }
  python = null;
  return python;
}

/** Forget what was learned about the machine (for tests). */
export function forgetTools() { found.clear(); python = undefined; }
