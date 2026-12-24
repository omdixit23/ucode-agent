// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * undo.js — what every file looked like before this turn touched it.
 *
 * ucode edits files on its own. Until now there was no way back from that: a
 * turn that went wrong left the work in whatever state it reached, and the
 * only recovery was git, if the project had git and the user had committed.
 * An agent that writes to your disk without an undo is asking for a kind of
 * trust it has not earned.
 *
 * So the original of every file is kept the first time a turn writes to it —
 * the first time only, because the point of an undo is the state before the
 * turn, not before the last of six edits to the same file. A file that did not
 * exist is remembered as absent, and undoing removes it again.
 *
 * What a turn changed is decided per tool call, never per turn: the paths
 * ucode's own tools wrote, plus what each command or add-on call changed (the
 * difference of two cheap looks at the project, see Snapshots.mark). Edits the
 * person makes while a turn runs are in neither, so they are never counted and
 * never undone. At the end of the turn the bytes go into the store under a ref,
 * so the list can be saved with the conversation and /undo works after closing.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_FILE_BYTES, mergeBuffers } from './snapshot.js';

/** key -> { abs, was, now, wm, nm }: how a file was before ucode first changed it this turn, and after the last change.
 *  was/now: bytes, a blob name, null (not there) or 'big' (no copy kept); wm/nm: the file mode. */
let ledger = new Map();
let armed = false;
const key = (abs) => (process.platform === 'win32' ? abs.toLowerCase() : abs); // a Windows path may differ only in case
const modeOf = (st) => (st.mode & 0o111 ? '100755' : '100644');
const isSha = (v) => typeof v === 'string' && /^[0-9a-f]{40,64}$/.test(v);

/** A new turn: nothing remembered yet, and from here on writes are recorded. */
export function beginTurn() {
  ledger = new Map();
  armed = true;
}

/**
 * Remember a file as it is now, if this turn has not already seen it.
 *
 * Bytes, not text: a file that is not UTF-8 has to come back exactly as it
 * was. Never throws: failing to record an undo is a reason to have no undo,
 * never a reason to fail the write.
 */
export async function remember(abs) {
  if (!armed || ledger.has(key(abs))) return;
  const rec = { abs, was: null, now: undefined, wm: '100644', nm: '100644' };
  try {
    const st = await fs.stat(abs);
    rec.wm = modeOf(st);
    rec.was = st.size > MAX_FILE_BYTES ? 'big' : await fs.readFile(abs);
  } catch (err) {
    rec.was = err.code === 'ENOENT' || err.code === 'ENOTDIR' ? null : 'big'; // a file that could not be read is not a file that was not there
  }
  ledger.set(key(abs), rec);
}

/** What is in the file now, as ucode's own: read into the record. */
async function look(rec) {
  try {
    const st = await fs.stat(rec.abs);
    rec.nm = modeOf(st);
    rec.now = st.size > MAX_FILE_BYTES ? 'big' : await fs.readFile(rec.abs);
  } catch (err) {
    rec.now = err.code === 'ENOENT' ? null : 'big';
  }
}

/** Call after writing: what ucode left in the file, so /undo can tell if you changed it since. */
export async function settle(abs) {
  const rec = armed && ledger.get(key(abs));
  if (rec && rec.was !== 'big') await look(rec);
}

/** What a command or add-on call changed (from Snapshots.since): the first "was" this turn wins, the last "now". */
export function noteChange(abs, was, now, wm, nm) {
  if (!armed) return;
  const rec = ledger.get(key(abs));
  if (rec) { rec.now = now; rec.nm = nm; } else ledger.set(key(abs), { abs, was, now, wm, nm });
}

/** Forget everything under a folder: a helper's temporary copy is not the user's project. */
export function forgetUnder(dir) {
  const prefix = path.resolve(dir) + path.sep;
  for (const [k, rec] of ledger) if (path.resolve(rec.abs).startsWith(prefix)) ledger.delete(k);
}

/** How many files this turn has changed so far. */
export function changedCount() {
  return ledger.size;
}

const same = (a, b) => (a === null || b === null ? a === b : typeof a === 'string' || typeof b === 'string' ? a === b && a !== 'big' : a.equals(b));

/** The project-relative name of a path, with forward slashes; a path outside the project stays as it is. */
function nameOf(cwd, abs) {
  const rel = path.relative(cwd, abs);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : abs;
}

/**
 * The turn is over: the list of what it changed, ready to keep.
 *
 * Bytes go into the store (and under a ref, so nothing prunes them), which
 * turns every value into a blob name that survives closing ucode. Without
 * copies they stay as bytes in memory and the list lives only as long as this run.
 */
export async function finish(snaps, cwd, label = 'turn') {
  const recs = [...ledger.values()];
  ledger = new Map();
  if (!recs.length) return [];
  for (const r of recs) if (r.now === undefined) await look(r); // a write that never finished: what is there is what counts
  if (snaps && (await snaps.ready().catch(() => false))) {
    const at = [];
    for (const r of recs) for (const f of ['was', 'now']) if (Buffer.isBuffer(r[f])) at.push([r, f]);
    const shas = await snaps.putBlobs(at.map(([r, f]) => r[f])).catch(() => []);
    at.forEach(([r, f], i) => { if (shas[i]) r[f] = shas[i]; });
    await snaps.hold(recs.flatMap((r) => [r.was, r.now]).filter(isSha), label).catch(() => {});
  }
  return recs.filter((r) => !same(r.was, r.now)).map((r) => ({ file: nameOf(cwd, r.abs), was: r.was, now: r.now, wm: r.wm, nm: r.nm }));
}

/** The undo list as it goes into the saved conversation: a turn whose bytes live only in memory, or that is too long to keep, is saved as lost. */
export function keepable(stack) {
  return stack.map((e) => {
    const mem = e.changes?.some((c) => Buffer.isBuffer(c.was) || Buffer.isBuffer(c.now));
    if (e.changes && !mem && e.changes.length <= 2000) return e;
    return { ...e, changes: null, lost: e.lost ?? (mem ? 'ucode kept no copies of this folder then' : 'it changed too many files to keep a list of them') };
  });
}

/** Put a file back: a link as a link, a script still runnable. */
async function put(abs, bytes, mode) {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  if (mode === '120000' && (await fs.rm(abs, { force: true }).then(() => fs.symlink(bytes.toString('utf8'), abs).then(() => true, () => false), () => false))) return;
  await fs.writeFile(abs, bytes);
  if (mode === '100755') await fs.chmod(abs, 0o755).catch(() => {});
}

/** Remove a file, and the folders that held only it (never the project itself). */
async function drop(abs, cwd) {
  await fs.rm(abs, { force: true });
  if (!cwd) return;
  for (let dir = path.dirname(abs); dir.length > cwd.length && dir.startsWith(cwd); dir = path.dirname(dir)) {
    if (!(await fs.rmdir(dir).then(() => true, () => false))) break;
  }
}

/**
 * Take back what a list of changes did (or bring it back, with redo), and say what was done.
 *
 * A file comes back only when it is still as ucode left it. One you have edited
 * since is mixed when the two changes do not overlap, and otherwise left alone
 * and named in `kept`. Returns { restored, removed, merged, kept, unsure, failed, bad }
 * rather than throwing, because a partial undo is still worth reporting; `bad`
 * holds the changes that failed, so they can be tried again.
 */
export async function revertChanges(changes, { redo = false, cwd = process.cwd(), snaps = null } = {}) {
  const out = { restored: [], removed: [], merged: [], kept: [], unsure: [], failed: [], bad: [] };
  const base = cwd ? path.resolve(cwd) : null;
  for (let i = 0; i < changes.length; i += 100) {
    const chunk = changes.slice(i, i + 100);
    const blobs = snaps ? await snaps.blobMap(chunk.flatMap((c) => [c.was, c.now]).filter(isSha)).catch(() => new Map()) : new Map();
    const bytes = (v) => {
      if (!isSha(v)) return v;
      if (!blobs.has(v)) throw new Error('that copy is gone');
      return blobs.get(v);
    };
    for (const c of chunk) {
      try {
        const abs = path.resolve(base ?? '', c.file);
        const target = redo ? c.now : c.was; // where the file goes
        const left = redo ? c.was : c.now; // where ucode last had it, which is what has to be there now
        // No copy of one side (too large, or another program had it open): nothing to compare, nothing to put back.
        if (target === 'big' || left === 'big' || c.file.endsWith('/')) { out.unsure.push(c.file); continue; }
        const st = await fs.lstat(abs).catch(() => null);
        if (st && (st.size > MAX_FILE_BYTES || st.isDirectory())) { out.unsure.push(c.file); continue; }
        const cur = st ? (st.isSymbolicLink() ? Buffer.from(await fs.readlink(abs)) : await fs.readFile(abs)) : null;
        const to = bytes(target);
        const from = bytes(left);
        if (same(cur, to)) continue;
        if (same(cur, from)) {
          if (to === null) { await drop(abs, base); out.removed.push(c.file); }
          else { await put(abs, to, redo ? c.nm : c.wm); out.restored.push(c.file); }
        } else if (cur && to && from) {
          const merged = await mergeBuffers(cur, from, to);
          if (merged === null) out.kept.push(c.file);
          else { await fs.writeFile(abs, merged); out.merged.push(c.file); }
        } else {
          out.kept.push(c.file); // you deleted, or made, a file the turn also touched
        }
      } catch (err) {
        out.failed.push(`${c.file}: ${err.message}`);
        out.bad.push(c);
      }
    }
  }
  return out;
}

/**
 * Take back turns, or bring them back (entries as the loop keeps them): undo
 * newest first and redo oldest first, one turn at a time, so that something
 * done between two turns is told apart from what the turns did. An entry
 * without a list of changes is a plain pair of whole-project copies.
 */
export async function revertEntries(entries, { redo = false, cwd, snaps } = {}) {
  const total = { restored: [], removed: [], merged: [], kept: [], unsure: [], failed: [], bad: [] };
  for (const e of redo ? entries : [...entries].reverse()) {
    let out;
    if (e.changes) out = await revertChanges(e.changes, { redo, cwd, snaps });
    else if (e.after && snaps) out = await snaps.revertTurns([e], { redo });
    else out = { failed: [`the turn "${e.input}": ${e.lost ?? 'no copy of what it left was kept'}, so its files were not touched`] };
    for (const k of Object.keys(total)) total[k].push(...(out[k] ?? []));
  }
  for (const k of Object.keys(total)) if (k !== 'bad') total[k] = [...new Set(total[k])];
  return total;
}

/** Put back every file the ledger holds (a run with no copies of the project), and say what was done. */
export async function undoTurn(handled = new Set()) {
  const recs = [...ledger.values()].filter((r) => !handled.has(r.abs.toLowerCase()));
  ledger = new Map();
  for (const r of recs) if (r.now === undefined) await look(r);
  return revertChanges(recs.map((r) => ({ file: r.abs, was: r.was, now: r.now, wm: r.wm, nm: r.nm })), { cwd: null });
}

const files = (n) => `${n} file${n === 1 ? '' : 's'}`;
const list = (names) => names.slice(0, 5).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '');

/** Whether everything that was asked came back: a tick is only for that. */
export const complete = (out) => !out.failed.length && !out.unsure?.length;

/** What an undo or redo did, in plain words: one line each for done, mixed, kept and failed. */
export function describeUndo(out, { redo = false } = {}) {
  const lines = [];
  const done = [];
  if (out.restored.length) done.push(`${files(out.restored.length)} ${redo ? 'brought back' : 'put back'}`);
  if (out.removed.length) done.push(`${out.removed.length} removed`);
  if (out.merged.length) done.push(`${out.merged.length} mixed with your own edits`);
  lines.push(done.join(', ') || (out.failed.length || out.unsure?.length ? 'nothing could be put back' : 'nothing to change'));
  if (out.removed.length && !redo) lines.push(`removed: ${list(out.removed)} (/redo brings them back)`);
  if (out.merged.length) lines.push(`mixed with your own edits: ${list(out.merged)}`);
  if (out.kept.length) lines.push(`left as they are, because you changed them after ucode did: ${list(out.kept)}`);
  if (out.unsure?.length) lines.push(`ucode holds no copy of how these were (too large, or another program had them open), so they are left as they are: ${list(out.unsure)}`);
  for (const f of out.failed) lines.push(`could not ${redo ? 'redo' : 'undo'} ${f}`);
  return lines;
}

/** The result of undoTurn() with names relative to the project, like the snapshots give. */
export function relativeTo(cwd, out) {
  const rel = (a) => path.relative(cwd, a).split(path.sep).join('/') || a;
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, k === 'failed' || k === 'bad' ? v : v.map(rel)]));
}
