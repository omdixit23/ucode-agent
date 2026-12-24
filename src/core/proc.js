// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * proc.js — stopping a program and everything it started.
 *
 * Lives here, not in tools/shell.js, because settings.js (hooks) and mcp.js
 * (add-on servers) need it too and both sit below the tools.
 */

import { spawnSync } from 'node:child_process';

/**
 * Kill a command and everything it started.
 *
 * Killing only the shell leaves the dev server it launched still running, and
 * on Windows a surviving grandchild that inherited our stdio keeps the pipe
 * open — so 'close' never fires and the loop waits forever.
 *
 * On Windows the order matters: taskkill /T finds the children through the
 * shell, so the shell has to be alive while it looks. Killing the shell first
 * (as this once did) orphaned the real process, which ran on. taskkill runs
 * to the end here; the plain kill is only the fallback when it cannot.
 */
export function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    let gone = false;
    try {
      gone = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 8000 }).status === 0;
    } catch { /* fall back below */ }
    if (!gone) { try { process.kill(pid); } catch { /* already gone */ } }
  } else {
    // Every descendant, found before anything dies: once the parent is gone
    // its children are re-parented and can no longer be traced to it.
    const all = [];
    try {
      const rows = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000 }).stdout.split('\n');
      const kids = new Map();
      for (const row of rows) {
        const [p, pp] = row.trim().split(/\s+/).map(Number);
        if (p && pp) kids.set(pp, [...(kids.get(pp) ?? []), p]);
      }
      for (let i = 0, queue = [pid]; i < queue.length; i++) for (const k of kids.get(queue[i]) ?? []) { all.push(k); queue.push(k); }
    } catch { /* no ps: the group kill below still gets what it can */ }
    try { process.kill(-pid, 'SIGKILL'); } catch { /* not a group leader */ }
    for (const p of [...all.reverse(), pid]) { try { process.kill(p, 'SIGKILL'); } catch { /* already gone */ } }
  }
}
