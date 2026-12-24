// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * worktree.js — helpers that really work side by side.
 *
 * Helpers used to write into one folder and take turns at every write and
 * every command. Here each gets its own copy of the project, made from what
 * is on disk right now (uncommitted and new files included), outside the
 * project, with a private git repository of its own. The project's .git is
 * never written: no branch, index, stash, HEAD, config, ref or object changes,
 * and a crash leaves nothing but a temp folder that the next start removes.
 * (`git worktree add` would put an entry inside the project's .git.)
 *
 * When the helpers are done, each one's changes are brought back into the
 * project as ordinary uncommitted edits with a 3-way merge, first helper
 * first. A file that two of them changed in the same place is not half
 * applied: the first one's version stays and the other's patch goes to the
 * lead to resolve.
 */

import { spawn, spawnSync } from 'node:child_process';
import { promises as fs, rmSync, lstatSync, unlinkSync, rmdirSync, realpathSync, mkdirSync, writeFileSync, readdirSync, constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as shared from '../tools/shared.js';
import * as undo from './undo.js';
import { mergeBuffers } from './snapshot.js';

/** More than this and a copy per helper costs more than the parallelism gives: keep the shared folder. */
export const MAX_FILES = 4000;
export const MAX_BYTES = 200 * 1024 * 1024;
const STALE_MS = 36 * 3600 * 1000;
/** Dependency folders that are linked, not copied: helpers need them to run tests. */
const DEPS = new Set(['node_modules', '.venv', 'venv']);
/** Ignored files that tests commonly need, copied (small ones only). */
const ENV_FILE = /^\.env(\.|$)/;
const PATCH_SHOWN = 6000;

const home = () => path.join(os.tmpdir(), 'ucode-helpers');
const WIN = process.platform === 'win32';
const NOTHING = WIN ? 'NUL' : '/dev/null';
const within = (child, base) => {
  const rel = path.relative(base, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/** The environment and settings git runs with. `own`: ignore the user's own git settings (the copies are ours). */
function gitEnv(own) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v;
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1' });
  if (own) Object.assign(env, { GIT_CONFIG_GLOBAL: NOTHING, GIT_CONFIG_NOSYSTEM: '1' }); // os.devNull is not a name git can open on Windows
  return env;
}
const gitFlags = (own) => (own ? ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.longpaths=true', '-c', 'core.fsmonitor=false',
  '-c', 'user.name=ucode', '-c', 'user.email=ucode@localhost', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'init.defaultBranch=main'] : []);

/** Run git. Never rejects: { code, raw, out, err }. */
function git(args, { cwd, private: own = false, input } = {}) {
  return new Promise((resolve) => {
    const out = []; let err = '';
    let child;
    try { child = spawn('git', [...gitFlags(own), ...args], { cwd, env: gitEnv(own), windowsHide: true }); } catch (e) { resolve({ code: -1, raw: Buffer.alloc(0), out: '', err: e.message }); return; }
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
    child.on('error', (e) => resolve({ code: -1, raw: Buffer.alloc(0), out: '', err: e.message }));
    child.on('close', (code) => { const raw = Buffer.concat(out); resolve({ code, raw, out: raw.toString('utf8'), err }); });
  });
}
/** The same for a copy, but waiting: it has to work while ucode is exiting. */
function gitSync(args, cwd) {
  const r = spawnSync('git', [...gitFlags(true), ...args], { cwd, env: gitEnv(true), windowsHide: true, maxBuffer: 512 << 20 });
  const raw = r.stdout ?? Buffer.alloc(0);
  return { code: r.status ?? -1, raw, out: raw.toString('utf8') };
}
const names = (r) => r.raw.toString('utf8').split('\0').filter(Boolean);

// ---------------------------------------------------------------------------
// Where helpers run
// ---------------------------------------------------------------------------

let hop = Promise.resolve();
/**
 * Run fn with `dir` as the project root. With shared.js's scoped root every
 * helper has its own and they truly overlap; without it the root is switched
 * for one call at a time (safe, but the calls take turns).
 */
export function inRoot(dir, fn) {
  if (typeof shared.runInRoot === 'function') return shared.runInRoot(dir, fn);
  const run = hop.then(async () => {
    const was = shared.getRoot();
    shared.setRoot(dir);
    try { return await fn(); } finally { shared.setRoot(was); }
  });
  hop = run.catch(() => {});
  return run;
}

/** Whether helpers' tool calls can overlap (the project root is scoped per call). */
export const overlaps = () => typeof shared.runInRoot === 'function';

// ---------------------------------------------------------------------------
// Paths a helper names
// ---------------------------------------------------------------------------

const PATHY = new Set(['path', 'cwd', 'folder', 'command']);

/** A pattern for a folder, any slash style, not the middle of a longer name. */
function rootPattern(dir) {
  const body = [...dir.replace(/[\\/]+$/, '')].map((c) => (c === '\\' || c === '/' ? '[\\\\/]' : c.replace(/[.*+?^${}()|[\]]/g, '\\$&'))).join('');
  return new RegExp(`(?<![\\w.\\-])${body}(?=[\\\\/]|$|[\\s"'\`;|&)<>,:])`, WIN ? 'gi' : 'g');
}

/**
 * A call with the real project's folder swapped for the helper's own, in the
 * places that name a path (path, cwd, folder, and the text of a command).
 * What a helper writes inside a file is never touched. A path into the real
 * project that slips through is outside the helper's root, so it still asks.
 */
export function mapArgs(args, froms, to) {
  const patterns = froms.map(rootPattern);
  const swap = (s) => patterns.reduce((t, p) => t.replace(p, () => to), s);
  const walk = (v, key) => {
    if (typeof v === 'string') return PATHY.has(key) ? swap(v) : v;
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return walk(args, '');
}

// ---------------------------------------------------------------------------
// Making and removing copies
// ---------------------------------------------------------------------------

const live = new Set();
let hooked = false;
/** Links away first (never what they point at), then the folder: a linked node_modules is never followed and emptied. */
function removeNow(dir, links) {
  for (const l of links) { try { if (lstatSync(l).isSymbolicLink()) { try { unlinkSync(l); } catch { rmdirSync(l); } } } catch { /* gone */ } }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
async function remove(tree) {
  live.delete(tree);
  try { removeNow(tree.dir, tree.links); } catch { /* a running command still holds it: the next start clears it */ }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/**
 * What a copy holds that was never brought back, saved as a patch (or null when it holds nothing).
 * For a ucode that is quitting or that died: deleting the copy must not delete the helper's work.
 */
function saveWork(dir) {
  try {
    const root = gitSync(['rev-list', '--max-parents=0', 'HEAD'], dir).out.trim().split('\n')[0];
    if (!root || gitSync(['add', '-A'], dir).code) return null;
    const patch = gitSync(['diff', '--cached', '--binary', '--no-ext-diff', root], dir).raw;
    if (!patch.length) return null;
    const logs = path.join(os.tmpdir(), 'ucode-logs');
    mkdirSync(logs, { recursive: true });
    const file = path.join(logs, `helper-work-${Date.now().toString(36)}-${path.basename(dir)}.patch`);
    writeFileSync(file, patch);
    return file;
  } catch { return null; }
}

/**
 * Copies left by a ucode that died (or by this one, long ago): removed before new ones are made.
 * Work still in them is saved first; the patch files made are returned.
 */
export async function cleanStale() {
  const dir = home();
  const saved = [];
  for (const name of await fs.readdir(dir).catch(() => [])) {
    const at = path.join(dir, name);
    const meta = await fs.readFile(path.join(at, 'owner.json'), 'utf8').then(JSON.parse, () => null);
    const age = Date.now() - (meta?.at ?? (await fs.stat(at).then((s) => s.mtimeMs, () => 0)));
    if (meta && alive(meta.pid) && age < STALE_MS) continue;
    if (!meta && age < 10 * 60_000) continue; // still being made
    for (const sub of await fs.readdir(at).catch(() => [])) {
      if (!sub.startsWith('helper-')) continue;
      const file = saveWork(path.join(at, sub));
      if (file) saved.push(file);
    }
    try { removeNow(at, meta?.links ?? []); } catch { /* try again next time */ }
  }
  return saved;
}

/** Why a project is not copied (a plain sentence, or null), from the listing and what is on disk. */
async function listProject(cwd) {
  const head = await git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd });
  if (head.code) return { why: 'no git history here', quiet: true };
  // A copy holds what git lists from the top. Below the top the files may be ignored by the bigger project
  // (an empty copy) and its node_modules and shared code are out of reach (tests fail in the copy).
  const prefix = await git(['rev-parse', '--show-prefix'], { cwd });
  if (prefix.code || prefix.out.trim()) return { why: 'this folder is inside a bigger git project' };
  const staged = await git(['ls-files', '-z', '-s'], { cwd });
  if (staged.code) return { why: 'git could not list the files', quiet: true };
  const files = new Set();
  for (const row of names(staged)) {
    const m = /^(\d+) \w+ (\d)\t([\s\S]*)$/.exec(row);
    if (!m) continue;
    if (m[1] === '160000') return { why: 'it has submodules' };
    if (m[1] === '120000') return { why: 'it has links between files' };
    if (m[2] !== '0') return { why: 'a merge is half done' };
    files.add(m[3]);
  }
  const fresh = await git(['ls-files', '-z', '--others', '--exclude-standard'], { cwd });
  for (const f of names(fresh)) {
    if (f.endsWith('/')) return { why: 'it has a repository inside it' };
    files.add(f);
  }
  const kept = [];
  let bytes = 0;
  const list = [...files];
  if (list.length > MAX_FILES) return { why: `it has over ${MAX_FILES} files` };
  for (let i = 0; i < list.length; i += 64) {
    await Promise.all(list.slice(i, i + 64).map(async (f) => {
      const st = await fs.lstat(path.join(cwd, f)).catch(() => null);
      if (!st) return; // deleted since the last commit: the copy has no such file either
      if (st.isSymbolicLink()) bytes = Infinity;
      else if (st.isFile()) { bytes += st.size; kept.push(f); }
    }));
  }
  if (bytes === Infinity) return { why: 'it has links between files' };
  if (bytes > MAX_BYTES) return { why: 'it is very large' };
  // Ignored things: dependency folders are linked, small .env files copied, the rest (builds, caches) left out.
  const ignored = await git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { cwd });
  const deps = []; const envs = [];
  for (const f of names(ignored)) {
    if (DEPS.has(path.posix.basename(f))) { deps.push(f.replace(/\/$/, '')); continue; } // a link to a folder has no slash
    if (f.endsWith('/')) continue;
    if (!ENV_FILE.test(path.posix.basename(f))) continue;
    const st = await fs.lstat(path.join(cwd, f)).catch(() => null);
    if (st?.isFile() && st.size <= 65536) envs.push(f);
  }
  return { files: kept.sort(), deps, envs };
}

async function copyAll(from, to, rels) {
  const made = new Set();
  for (let i = 0; i < rels.length; i += 24) {
    await Promise.all(rels.slice(i, i + 24).map(async (rel) => {
      const dest = path.join(to, rel);
      const d = path.dirname(dest);
      if (!made.has(d)) { await fs.mkdir(d, { recursive: true }); made.add(d); }
      await fs.copyFile(path.join(from, rel), dest, constants.COPYFILE_FICLONE);
    }));
  }
}

const glob = (rel) => `/${rel.replace(/[\\*?[\]]/g, '\\$&')}`;

/**
 * One private copy: the files, links to the dependency folders, and a git
 * repository whose one commit is the start state (what /diff-like questions
 * and the merge back compare against).
 */
async function makeCopy(cwd, listing, base, i) {
  const dir = path.join(base, `helper-${i + 1}`);
  const tree = { dir, links: [], deps: [], base: '', i };
  await fs.mkdir(dir, { recursive: true });
  await copyAll(cwd, dir, [...listing.files, ...listing.envs]);
  const opt = { cwd: dir, private: true };
  if ((await git(['init', '-q', '--template='], opt)).code) throw new Error('git init failed');
  for (const d of listing.deps) {
    const link = path.join(dir, d);
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(path.join(cwd, d), link, 'junction'); // a junction on Windows (no admin needed), a plain link elsewhere
    tree.links.push(link);
  }
  await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true });
  await fs.writeFile(path.join(dir, '.git', 'info', 'exclude'), listing.deps.map(glob).join('\n') + '\n');
  // Exactly the bytes on disk: no line-ending or filter rewriting, whatever the project's .gitattributes says.
  await fs.writeFile(path.join(dir, '.git', 'info', 'attributes'), '* -text -filter -working-tree-encoding\n');
  if ((await git(['add', '-A'], opt)).code) throw new Error('git add failed');
  // .env files are ignored by the project but a helper may change them: tracked here, they come back like any other edit.
  if (listing.envs.length && (await git(['add', '-f', '--', ...listing.envs], opt)).code) throw new Error('git add failed');
  if ((await git(['commit', '-q', '-m', 'start', '--allow-empty'], opt)).code) throw new Error('git commit failed');
  tree.deps = listing.deps;
  tree.base = (await git(['rev-parse', 'HEAD'], opt)).out.trim();
  return tree;
}

const slashed = (t) => (WIN ? t.toLowerCase() : t).replace(/\\/g, '/');

/**
 * Does anything in a dependency folder lead back into the project: a workspace link, an editable
 * install? A helper's tests would then run the project's own code, not the helper's edited copy of it.
 * Only the top of the folder is looked at (and scopes, python's lib and site-packages): cheap, and where these live.
 */
async function leadsBack(dir, inside, roots, depth = 0) {
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const at = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      const to = await fs.realpath(at).catch(() => null);
      if (to && within(to, roots.real) && !within(to, inside.real)) return true;
    } else if (e.isFile() && /\.(?:pth|egg-link)$|^__editable__/.test(e.name)) {
      const lines = slashed((await fs.readFile(at, 'utf8').catch(() => '')).slice(0, 65536)).split(/\r?\n/);
      if (lines.some((l) => roots.text.some((r) => l.includes(r)) && !inside.text.some((r) => l.includes(r)))) return true;
    } else if (e.isDirectory() && depth < 4 && /^(?:@.+|lib|lib64|python[\d.]*|site-packages)$/i.test(e.name) && await leadsBack(at, inside, roots, depth + 1)) return true;
  }
  return false;
}

/**
 * Copies for `count` helpers, or `{ why }` when the shared folder is the better
 * way (and `quiet` when that is just the ordinary case, not worth a word).
 * `{ trees, base, linked }` otherwise: each tree has `dir`, `map(args)` (the
 * project's folder swapped for its own) and `run(fn)` (fn with its dir as root).
 */
export async function openTrees(cwd, count) {
  const saved = await cleanStale().catch(() => []);
  const more = (o) => (saved.length ? { ...o, saved } : o);
  const listing = await listProject(cwd).catch((e) => ({ why: `it could not be read (${e.message})`, quiet: true }));
  if (listing.why) return more(listing);
  // A dependency folder that really lives somewhere else is not ours to link into a helper's reach.
  const realCwd = realpathSync.native(cwd);
  const roots = { real: realCwd, text: [...new Set([slashed(path.resolve(cwd)), slashed(realCwd)])] };
  for (const d of listing.deps) {
    const real = await fs.realpath(path.join(cwd, d)).catch(() => path.join(cwd, d));
    if (!within(real, realCwd)) return more({ why: `${d} points outside the project, so it is not shared with helpers` });
    if (await leadsBack(real, { real, text: [...new Set([slashed(real), slashed(path.join(cwd, d))])] }, roots)) return more({ why: `${d} links back into the project, so helpers' tests would run the project's own code` });
  }
  const base = path.join(home(), `${process.pid}-${Date.now().toString(36)}`);
  await fs.mkdir(base, { recursive: true });
  // Written before anything is linked, so a crash at any point leaves a folder the next start knows how to clear.
  const links = Array.from({ length: count }, (_, i) => listing.deps.map((d) => path.join(base, `helper-${i + 1}`, d))).flat();
  await fs.writeFile(path.join(base, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now(), links }));
  const trees = [];
  try {
    const made = await Promise.all(Array.from({ length: count }, (_, i) => makeCopy(cwd, listing, base, i)));
    trees.push(...made);
  } catch (err) {
    try { removeNow(base, links); } catch { /* the next start clears it */ }
    return more({ why: listing.deps.length ? `${listing.deps[0]} could not be linked (${err.message})` : `a copy could not be made (${err.message})` });
  }
  const froms = [...new Set([path.resolve(cwd), realCwd])];
  for (const t of trees) {
    t.map = (args) => mapArgs(args, froms, t.dir);
    t.run = (fn) => inRoot(t.dir, fn);
    t.home = base;
    live.add(t);
  }
  if (!hooked) {
    hooked = true;
    process.on('exit', () => { // only copies still open here: ucode is quitting before their work was merged back
      for (const t of live) {
        const file = saveWork(t.dir);
        if (file) process.stderr.write(`ucode: a helper's work was not merged back before quitting. It is saved as a patch in ${file}\n`);
        try { removeNow(t.dir, t.links); } catch { /* the next start clears it */ }
      }
      for (const home of new Set([...live].map((t) => t.home))) { // the folder holding them, once it holds nothing else
        try { if (readdirSync(home).join() === 'owner.json') { unlinkSync(path.join(home, 'owner.json')); rmdirSync(home); } } catch { /* the next start clears it */ }
      }
    });
  }
  const kinds = [listing.deps.length ? `${listing.deps.map((d) => path.posix.basename(d)).filter((v, i, a) => a.indexOf(v) === i).join(', ')} linked, not copied: helpers need them to run tests` : '', listing.envs.length ? '.env files copied' : ''].filter(Boolean);
  return more({ trees, base, linked: kinds.join('; ') });
}

/** All the copies (and the folder holding them) taken away. */
export async function closeTrees(opened) {
  if (!opened?.trees) return;
  for (const t of opened.trees) await remove(t);
  await fs.rm(opened.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Bringing changes back
// ---------------------------------------------------------------------------

const sameBytes = (a, b) => (a === null || b === null ? a === b : a.equals(b));

/** Does this relative name stay inside the project, and is it not git's own? */
const fine = (rel) => rel && !path.isAbsolute(rel) && !rel.split(/[\\/]/).some((p) => p === '..' || p === '.git');

/** The folder a file would go in must really be inside the project (no link leading out). */
async function insideReally(cwd, abs) {
  const top = await fs.realpath(cwd).catch(() => path.resolve(cwd));
  let at = path.dirname(abs);
  for (;;) {
    try { return within(await fs.realpath(at), top); } catch { const up = path.dirname(at); if (up === at) return false; at = up; }
  }
}

async function saveLog(name, data) {
  const dir = path.join(os.tmpdir(), 'ucode-logs');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await fs.writeFile(file, data);
  return file;
}

/**
 * One helper's changes into the project: { applied, merged, clashes, ignored, changed }.
 * `wrote`: what the helper wrote with its file tools, which count even where the project's .gitignore
 * says "ignore" (config.local.json, data/). `before(file)` is awaited before each write, so the turn's
 * "before" copy exists. Every write is recorded for /undo.
 */
export async function bringBack(cwd, tree, { before = async () => {}, wrote = [] } = {}) {
  const out = { applied: [], merged: [], clashes: [], ignored: [], changed: 0 };
  const opt = { cwd: tree.dir, private: true };
  if ((await git(['add', '-A'], opt)).code) throw new Error('git add failed');
  const mine = [];
  for (const w of wrote) {
    const rel = path.relative(tree.dir, path.resolve(tree.dir, w)).split(path.sep).join('/');
    if (!fine(rel) || tree.deps.some((d) => rel === d || rel.startsWith(`${d}/`))) continue;
    if ((await fs.lstat(path.join(tree.dir, rel)).catch(() => null))?.isFile()) mine.push(rel);
  }
  if (mine.length) await git(['add', '-f', '--', ...mine], opt);

  const diff = names(await git(['diff', '--cached', '--name-status', '-z', '--no-renames', tree.base], opt));
  const entries = [];
  for (let i = 0; i + 1 < diff.length; i += 2) entries.push({ status: diff[i][0], rel: diff[i + 1] });

  /** A clash: the patch for the lead, and a binary file saved whole (a patch for it says only "differs"). */
  const clash = async (why, ...rels) => {
    const rel = rels.at(-1);
    const patch = (await git(['diff', '--cached', '--no-ext-diff', tree.base, '--', ...rels], opt)).out;
    const c = { file: rel, why, patch };
    if (/^Binary files /m.test(patch)) {
      const bytes = await fs.readFile(path.join(tree.dir, rel)).catch(() => null);
      if (bytes) c.saved = await saveLog(`helper-clash-${Date.now().toString(36)}-${out.clashes.length + 1}-${path.basename(rel)}`, bytes).catch(() => null);
    }
    out.clashes.push(c);
  };

  // A rename that only changes the case of a name reads as "add Utils.js, delete utils.js". On a case-blind disk
  // (Windows, macOS) those are the same file, and doing both would delete it: it is done as one rename.
  const gone = new Map(entries.filter((e) => e.status === 'D').map((e) => [e.rel.toLowerCase(), e]));
  const done = new Set();
  const cwdAbs = path.resolve(cwd);
  for (const add of entries) {
    const del = add.status === 'A' ? gone.get(add.rel.toLowerCase()) : null;
    if (!del || del.rel === add.rel || done.has(del)) continue;
    const [from, to] = [del.rel, add.rel];
    const oldAbs = path.resolve(cwd, from); const newAbs = path.resolve(cwd, to);
    const st = await fs.lstat(oldAbs).catch(() => null);
    if (!fine(from) || !fine(to) || !st?.isFile() || !within(newAbs, cwdAbs) || !(await insideReally(cwd, newAbs))) continue;
    const other = await fs.lstat(newAbs).catch(() => null);
    const sameFile = Boolean(other) && path.basename(realpathSync.native(newAbs)) === path.basename(oldAbs);
    if (other && !sameFile) continue; // two real files on a case-sensitive disk: the ordinary way
    const theirs = await fs.readFile(path.join(tree.dir, to)).catch(() => null);
    if (theirs === null) continue;
    const base = (await git(['cat-file', 'blob', `${tree.base}:${from}`], opt)).raw;
    const ours = await fs.readFile(oldAbs);
    let bytes = ours; // a plain rename keeps whatever the project holds now
    if (!sameBytes(theirs, base)) {
      bytes = sameBytes(ours, base) ? theirs : await mergeBuffers(ours, base, theirs);
      if (bytes === null) { out.changed++; await clash('another helper changed the same place', from, to); done.add(add).add(del); continue; }
    }
    await before(from); await before(to);
    await undo.remember(oldAbs);
    if (!sameFile) await undo.remember(newAbs);
    await fs.rename(oldAbs, newAbs);
    if (!bytes.equals(ours)) await fs.writeFile(newAbs, bytes);
    await undo.settle(oldAbs);
    if (!sameFile) await undo.settle(newAbs);
    out.changed++; out.applied.push(to);
    done.add(add).add(del);
  }

  for (const e of entries) {
    if (done.has(e)) continue;
    const { status, rel } = e;
    out.changed++;
    if (!fine(rel)) { await clash('its name is not allowed', rel); continue; }
    const abs = path.resolve(cwd, rel);
    if (!within(abs, cwdAbs) || !(await insideReally(cwd, abs))) { await clash('it is outside the project', rel); continue; }
    const theirs = status === 'D' ? null : await fs.readFile(path.join(tree.dir, rel)).catch(() => null);
    const base = status === 'A' ? null : (await git(['cat-file', 'blob', `${tree.base}:${rel}`], opt)).raw;
    const st = await fs.lstat(abs).catch(() => null);
    if (st && !st.isFile()) { await clash(st.isSymbolicLink() ? 'it is a link' : 'it is not a file', rel); continue; }
    if (status === 'T' || (status !== 'D' && theirs === null)) { await clash('its kind changed', rel); continue; }
    const ours = st ? await fs.readFile(abs) : null;
    if (sameBytes(theirs, base)) { out.changed--; continue; }
    if (sameBytes(ours, theirs)) { out.applied.push(rel); continue; } // already there, put there by someone else
    let bytes; let how = 'applied';
    if (sameBytes(ours, base)) bytes = theirs;
    else if (ours && base && theirs) {
      bytes = await mergeBuffers(ours, base, theirs);
      if (bytes === null) { await clash('another helper changed the same place', rel); continue; }
      how = 'merged';
    } else {
      await clash(ours === null ? 'another helper deleted it' : theirs === null ? 'another helper changed a file this one deleted' : 'a different file with that name is already in the project', rel);
      continue;
    }
    await before(rel);
    await undo.remember(abs);
    if (bytes === null) await fs.rm(abs, { force: true });
    else {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      // A new file keeps its mode (a script made executable); an old one keeps its own.
      if (ours === null && how === 'applied') await fs.copyFile(path.join(tree.dir, rel), abs);
      else await fs.writeFile(abs, bytes);
    }
    await undo.settle(abs);
    (how === 'merged' ? out.merged : out.applied).push(rel);
  }
  // Ignored things its commands made (build output, caches) are not carried back, but never silently.
  const left = names(await git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], opt));
  out.ignored = left.filter((f) => !tree.deps.includes(f.replace(/\/$/, '')));
  // What the helper did in the copy never lands in /undo's own record: only the project's files do.
  undo.forgetUnder?.(tree.dir);
  return out;
}

/** The note for a clash the lead has to resolve: plain words, then the patch (all of it, in a file, when long). */
export async function clashNote(name, c, n) {
  let shown = c.patch.trim();
  let tail = '';
  if (shown.length > PATCH_SHOWN) {
    const file = await saveLog(`helper-clash-${Date.now().toString(36)}-${n}.patch`, c.patch).catch(() => null);
    shown = `${shown.slice(0, PATCH_SHOWN)}\n... (cut)`;
    if (file) tail = `\nThe whole patch is saved in ${file}; read it with read_file.`;
  }
  if (c.saved) tail += `\nIts own version of ${c.file} is saved as ${c.saved} (a binary file has no readable patch): copy it over by hand if it is the one to keep.`;
  return `- ${c.file}: ${c.why}. The first helper's version is in the project, and ${name}'s change to it was NOT applied. ` +
    `Read ${c.file}, then make ${name}'s change by hand if it is still wanted. ${name}'s patch:\n\`\`\`diff\n${shown}\n\`\`\`${tail}`;
}

/** A helper's whole work as a patch, kept when bringing it back failed in a way nobody expected. */
export async function rescue(tree) {
  const patch = (await git(['diff', '--cached', '--binary', '--no-ext-diff', tree.base], { cwd: tree.dir, private: true })).raw;
  return patch.length ? saveLog(`helper-work-${Date.now().toString(36)}-${tree.i + 1}.patch`, patch).catch(() => null) : null;
}
