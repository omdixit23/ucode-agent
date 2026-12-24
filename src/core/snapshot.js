// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * snapshot.js — the whole project as it was before and after each turn, for /undo.
 *
 * undo.js remembers files ucode's own tools write, for one turn. That misses
 * everything a command changes — a script that rewrites a config, a generator
 * that adds twenty files — and it forgets the moment the next turn starts. So
 * the project is snapshotted around every turn into a hidden git repository
 * of ucode's own, under ~/.ucode/snapshots: the project's own .git, its index
 * and its stash are never read for writing, and a folder with no git at all
 * gets the same undo.
 *
 * Why not just `git add -A`: it stops on a nested repository that has no
 * commit yet, and it stores one that has commits as an empty link. So the file
 * list is made here (git still decides what is ignored), nested repositories
 * are listed with their own git, and the files go in with `update-index`.
 *
 * Each ucode process has its own index file, so two ucodes in one folder never
 * wait on each other's lock, and git's index makes every snapshot after the
 * first cheap on a large project. A snapshot is a commit with no parent held by
 * a ref of its own; the oldest refs are dropped and their files garbage
 * collected, so ~/.ucode does not grow without end.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SNAPSHOT_HOME = path.join(os.homedir(), '.ucode', 'snapshots');

/** A file bigger than this is left out of snapshots: 300 MB per edit is not an undo. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** How many snapshots one project keeps. Two per turn, so about 100 turns. */
const KEEP = 200;
/** One snapshot may take this long; a folder that needs more has undo switched off, said plainly. */
const BUDGET_MS = 60_000;
/** A snapshot folder nobody has used for this long is deleted. */
const STALE_MS = 60 * 24 * 3600 * 1000;

// Anchored names are only the project's own top-level output; node_modules and
// friends are skipped wherever they are. Anything the project's .gitignore
// names is skipped as well, and a source folder that is simply called "build"
// further down is kept, which a bare `build/` would have dropped.
const EXCLUDE = [
  'node_modules/', '.next/', '.nuxt/', '.svelte-kit/', '.cache/', '.turbo/', '.venv/', 'venv/', '__pycache__/', '.ucode/',
  '.terraform/', '.gradle/', '.tox/', '.pytest_cache/', '*.log',
  '/dist/', '/build/', '/out/', '/coverage/', '/target/',
];

// Ignored folders that are only machine output: a command's window never walks or copies them.
const HEAVY = /^(node_modules|\.git|\.next|\.nuxt|\.svelte-kit|\.cache|\.turbo|\.venv|venv|__pycache__|\.ucode|\.terraform|\.gradle|\.tox|\.pytest_cache)$/;
/** An ignored file (.env and the like) is copied around a command up to this size, and this many per command. */
const SMALL_BYTES = 2 * 1024 * 1024;
const IGNORED_FILES = 400;

const LEFT_OUT = 'ucode-left-out: ';
const indexes = new Set();
process.on('exit', () => { for (const f of indexes) { try { rmSync(f, { force: true }); } catch { /* best effort */ } } });

/** Whether a copy's left-out record names this file (a name, or a folder that holds it). */
function leftOutHas(o, file) {
  if (o.cut) return true;
  return [o.big, o.locked].some((l) => l?.includes(file)) || !!o.ignored?.some((n) => n === file || (n.endsWith('/') && file.startsWith(n)));
}

/** Git's own environment must never leak in: our repo, our index, nothing of the user's. */
function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v;
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', ...extra };
}

/** Run git. Resolves { code, out (text), raw (bytes), err, timedOut }; never rejects. */
function run(args, { cwd, env = {}, input, timeout = 0 }) {
  return new Promise((resolve) => {
    const out = [];
    let err = '';
    let timedOut = false;
    let child;
    try {
      child = spawn('git', args, { cwd, windowsHide: true, env: cleanEnv(env) });
    } catch (e) {
      resolve({ code: -1, out: '', raw: Buffer.alloc(0), err: e.message });
      return;
    }
    const timer = timeout ? setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout) : null;
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
    const end = (code, e) => {
      clearTimeout(timer);
      const raw = Buffer.concat(out);
      resolve({ code, out: raw.toString('utf8'), raw, err: e ?? err, timedOut });
    };
    child.on('error', (e) => end(-1, e.message));
    child.on('close', (code) => end(code));
  });
}

/**
 * Apply the change from `base` to `other` onto `current` (git merge-file), or
 * resolve to null when they overlap, when a file is binary, or when git is
 * missing: the caller then keeps `current` as it is.
 */
export async function mergeBuffers(current, base, other) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ucode-merge-'));
  try {
    const names = [current, base, other].map((_, i) => path.join(dir, `f${i}`));
    await Promise.all([current, base, other].map((b, i) => fs.writeFile(names[i], b)));
    const m = await run(['merge-file', '-p', ...names], { cwd: dir });
    return m.code === 0 ? m.raw : null;
  } catch {
    return null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const nul = (buf) => buf.toString('utf8').split('\0').filter(Boolean);

export class Snapshots {
  constructor(cwd, { home = SNAPSHOT_HOME, keep = KEEP } = {}) {
    this.cwd = path.resolve(cwd);
    this.home = home;
    this.keep = keep;
    const id = createHash('sha1').update(this.cwd.toLowerCase()).digest('hex').slice(0, 16);
    this.gitDir = path.join(home, `${id}.git`);
    this.index = path.join(this.gitDir, `index.${process.pid}-${(Snapshots.count = (Snapshots.count ?? 0) + 1)}`);
    this.usable = null; // decided once, by ready()
    this.why = null; // when it is off: why, in plain words
    this.big = []; // files left out because they are too large
    this.unreadable = []; // files git could not read (locked by another program)
    this.queue = Promise.resolve();
    this.taken = 0;
    this.ignoredNow = [];
    this.left = new Map(); // snapshot id -> what it left out
    this.trouble = null; // why the last copy could not be made, when it was not a matter of time
  }

  git(args, opts = {}) {
    return run([
      `--git-dir=${this.gitDir}`, `--work-tree=${this.cwd}`,
      '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.longpaths=true',
      '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false',
      '-c', 'user.name=ucode', '-c', 'user.email=ucode@localhost', '-c', 'commit.gpgsign=false',
      ...args,
    ], { cwd: this.cwd, ...opts, env: { GIT_INDEX_FILE: this.index, ...opts.env } });
  }

  /** Whether this folder can be snapshotted; when not, `why` says so in plain words. */
  async ready() {
    if (this.usable !== null) return this.usable;
    this.usable = false;
    if (process.env.UCODE_SNAPSHOTS === '0') { this.why = 'it is switched off (UCODE_SNAPSHOTS=0)'; return false; }
    if (this.cwd === path.resolve(os.homedir()) || this.cwd === path.parse(this.cwd).root) {
      this.why = 'this is your home folder or a whole drive, which is too big and mixed to keep copies of';
      return false;
    }
    try {
      await fs.access(path.join(this.gitDir, 'HEAD'));
    } catch {
      await fs.mkdir(path.dirname(this.gitDir), { recursive: true });
      const init = await run(['init', '-q', '--bare', this.gitDir], { cwd: path.dirname(this.gitDir) });
      // Another ucode starting in the same folder at the same moment may have made it first.
      let made = init.code === 0;
      for (let i = 0; !made && init.code !== -1 && i < 20; i++) {
        made = await fs.access(path.join(this.gitDir, 'HEAD')).then(() => true, () => false);
        if (!made) await new Promise((r) => setTimeout(r, 50));
      }
      if (!made) {
        this.why = init.code === -1 ? 'git is not installed' : 'git could not start a store for the copies';
        return false;
      }
    }
    await fs.mkdir(path.join(this.gitDir, 'info'), { recursive: true });
    await fs.writeFile(path.join(this.gitDir, 'info', 'exclude'), `${EXCLUDE.join('\n')}\n`);
    // The project's .gitattributes must not change what is stored: with `* text=auto` git hashes the
    // converted text while store() sends the raw bytes, and the copy fails. info/attributes wins over it.
    await fs.writeFile(path.join(this.gitDir, 'info', 'attributes'), '* -text -eol -filter -ident -working-tree-encoding\n');
    await fs.writeFile(path.join(this.gitDir, 'used'), String(Date.now())).catch(() => {});
    indexes.add(this.index);
    // A start from the last process's index is a cheap one: git only rereads files that changed.
    await fs.copyFile(path.join(this.gitDir, 'index'), this.index).catch(() => {});
    this.tidy().catch(() => {});
    this.usable = true;
    return true;
  }

  /** Old index files of ucodes that are gone, and snapshot folders of projects nobody has opened for ages. */
  async tidy() {
    const now = Date.now();
    for (const name of await fs.readdir(this.gitDir).catch(() => [])) {
      if (!/^index\.\d+/.test(name) || path.join(this.gitDir, name) === this.index) continue;
      const file = path.join(this.gitDir, name);
      const st = await fs.stat(file).catch(() => null);
      if (st && now - st.mtimeMs > 24 * 3600 * 1000) await fs.rm(file, { force: true });
    }
    for (const name of await fs.readdir(this.home).catch(() => [])) {
      if (!name.endsWith('.git') || path.join(this.home, name) === this.gitDir) continue;
      const st = await fs.stat(path.join(this.home, name, 'used')).catch(() => fs.stat(path.join(this.home, name, 'HEAD')).catch(() => null));
      if (st && now - st.mtimeMs > STALE_MS) await fs.rm(path.join(this.home, name), { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Every file the project has that a snapshot should hold, with the ones left out. */
  async files(deadline) {
    const left = () => Math.max(1000, deadline - Date.now());
    const cached = await this.git(['ls-files', '-z', '--cached'], { timeout: left() });
    const others = await this.git(['ls-files', '-z', '--others', '--exclude-standard'], { timeout: left() });
    const ignored = await this.git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { timeout: left() });
    if (cached.timedOut || others.timedOut || ignored.timedOut) throw Object.assign(new Error('slow'), { slow: true });
    this.ignoredNow = nul(ignored.out);
    const found = new Set(nul(cached.out));
    for (const entry of nul(others.out)) {
      if (!entry.endsWith('/')) found.add(entry);
      else for (const f of await this.nested(entry.slice(0, -1), 0, left())) found.add(f);
    }
    return [...found];
  }

  /** The files of a repository inside the project, listed by its own git (it may have no commits yet). */
  async nested(dir, depth, timeout) {
    const abs = path.join(this.cwd, dir);
    const list = await run(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: abs, timeout });
    let names;
    if (list.code === 0) {
      names = nul(list.out);
      const ign = await run(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { cwd: abs, timeout });
      this.ignoredNow.push(...nul(ign.out).map((n) => `${dir}/${n}`));
    }
    else names = (await this.walkFiles(abs)).slice(0, 20_000); // a broken repository: its folder, plainly
    const out = [];
    for (const name of names) {
      if (name.endsWith('/') && depth < 3) out.push(...(await this.nested(`${dir}/${name.slice(0, -1)}`, depth + 1, timeout)));
      else if (!name.endsWith('/')) out.push(`${dir}/${name}`);
    }
    return out;
  }

  async walkFiles(abs, rel = '') {
    const out = [];
    for (const e of await fs.readdir(path.join(abs, rel), { withFileTypes: true }).catch(() => [])) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) out.push(...(await this.walkFiles(abs, r)));
      else if (e.isFile() || e.isSymbolicLink()) out.push(r);
    }
    return out;
  }

  /** Record the project as it is now. Resolves to the snapshot id, or null. */
  take(label = 'snapshot') {
    // One at a time: they share one index file.
    const next = this.queue.then(() => this.capture(label), () => this.capture(label));
    this.queue = next.catch(() => {});
    return next;
  }

  async capture(label) {
    if (!(await this.ready())) return null;
    const deadline = Date.now() + BUDGET_MS;
    const left = () => Math.max(1000, deadline - Date.now());
    try {
      // Twice: a file that changes between being hashed and being stored makes the first try fail.
      for (let round = 0; round < 2; round++) {
        const names = await this.files(deadline);
        const keep = [];
        const gone = [];
        const big = [];
        for (let i = 0; i < names.length; i += 64) {
          await Promise.all(names.slice(i, i + 64).map(async (name) => {
            const st = await fs.lstat(path.join(this.cwd, name)).catch(() => null);
            if (!st || !(st.isFile() || st.isSymbolicLink())) gone.push(name);
            else if (st.size > MAX_FILE_BYTES) big.push(name);
            else keep.push(name);
          }));
        }
        this.big = big;
        const skipped = new Set();
        for (let attempt = 0; ; attempt++) {
          // Only the hashes go into the index here; the files are stored below, in one pack.
          const add = await this.git(['update-index', '--add', '--remove', '--info-only', '-z', '--stdin'], {
            input: [...keep.filter((n) => !skipped.has(n)), ...gone].join('\0') + '\0', timeout: left(),
          });
          if (add.timedOut) throw Object.assign(new Error('slow'), { slow: true });
          if (add.code === 0) break;
          // A file another program holds open cannot be read: leave it out, keep the rest.
          const bad = [...add.err.matchAll(/unable to index file '?(.+?)'?\r?$|open\("(.+?)"\)/gm)].map((m) => m[1] ?? m[2]);
          const fresh = bad.filter((n) => !skipped.has(n));
          if (!fresh.length || attempt === 2) return this.fail(add.err);
          for (const n of fresh) skipped.add(n);
        }
        this.unreadable = [...skipped];
        if (big.length || skipped.size) {
          await this.git(['update-index', '--force-remove', '-z', '--stdin'], { input: [...big, ...skipped].join('\0') + '\0' });
        }
        await this.store(left());
        const tree = await this.git(['write-tree']);
        if (tree.code !== 0) { this.fail(tree.err); continue; }
        // What this copy left out goes in the message, so a later undo can tell "absent" from "not kept".
        const record = this.leftOutRecord(big);
        const message = `${label}\n\n${LEFT_OUT}${JSON.stringify(record)}\n`;
        const commit = await this.git(['commit-tree', tree.out.toString().trim()], { input: message });
        if (commit.code !== 0) return this.fail(commit.err);
        const id = commit.out.toString().trim();
        const ref = `refs/ucode/${String(Date.now()).padStart(14, '0')}-${process.pid}-${++this.taken}`;
        await this.git(['update-ref', ref, id]);
        await this.keepIndex();
        this.trouble = null;
        this.left.set(id, record);
        if (this.taken % 20 === 1) this.pruned = this.prune();
        return id;
      }
      return null;
    } catch (err) {
      if (err.slow) {
        this.usable = false;
        this.why = `keeping copies of this many files takes longer than ${BUDGET_MS / 1000} seconds`;
      }
      return null;
    }
  }

  /** A copy could not be made for a reason other than being slow: remember the reason for /undo. */
  fail(err) {
    this.trouble = String(err || 'git refused it').trim().split('\n')[0].slice(0, 160);
    return null;
  }

  /** The names this copy does not hold although the files exist: ignored, too large, locked. */
  leftOutRecord(big) {
    const all = { ignored: this.ignoredNow, big, locked: this.unreadable };
    // Too long to keep: say "unknown", and an undo then leaves every file it cannot compare alone.
    return JSON.stringify(all).length > 1_000_000 ? { cut: true, big, locked: this.unreadable } : all;
  }

  /** What the copy `id` left out: { ignored, big, locked, cut }. */
  async leftOut(id) {
    if (this.left.has(id)) return this.left.get(id);
    const c = await this.git(['cat-file', 'commit', id]);
    const at = c.out.indexOf(LEFT_OUT);
    let parsed = {};
    try { if (at >= 0) parsed = JSON.parse(c.out.slice(at + LEFT_OUT.length).split('\n')[0]); } catch { /* older copy: nothing known */ }
    this.left.set(id, parsed);
    return parsed;
  }

  /**
   * Put the contents of every file the index names into the store.
   *
   * Written through `fast-import` as a pack: git's own way of storing twenty
   * thousand new files one by one took a minute on Windows, a pack takes a
   * second. Only blobs the store does not have yet are sent.
   */
  async store(timeout) {
    this.stored ??= new Set();
    const ls = await this.git(['ls-files', '-s', '-z']);
    const entries = nul(ls.out).map((r) => /^(\d+) ([0-9a-f]+) \d\t([\s\S]*)$/.exec(r)).filter(Boolean)
      .map((m) => ({ mode: m[1], sha: m[2], file: m[3] })).filter((e) => !this.stored.has(e.sha));
    if (!entries.length) return;
    const shas = [...new Set(entries.map((e) => e.sha))];
    const check = await this.git(['cat-file', '--batch-check'], { input: `${shas.join('\n')}\n`, timeout });
    const missing = new Set(check.out.toString().split('\n').filter((l) => l.endsWith(' missing')).map((l) => l.split(' ')[0]));
    for (const sha of shas) if (!missing.has(sha)) this.stored.add(sha);
    const want = new Map();
    for (const e of entries) if (missing.has(e.sha) && !want.has(e.sha)) want.set(e.sha, e);
    const todo = [...want.values()];
    let parts = [];
    let size = 0;
    const flush = async () => {
      if (parts.length) await this.git(['fast-import', '--quiet'], { input: Buffer.concat(parts), timeout });
      parts = []; size = 0;
    };
    for (let i = 0; i < todo.length; i += 64) {
      const read = await Promise.all(todo.slice(i, i + 64).map((e) => (e.mode === '120000'
        ? fs.readlink(path.join(this.cwd, e.file)).then(Buffer.from)
        : fs.readFile(path.join(this.cwd, e.file))).catch(() => null)));
      for (const buf of read) {
        if (!buf) continue; // gone since it was listed: the tree will say so, and the round runs again
        parts.push(Buffer.from(`blob\ndata ${buf.length}\n`), buf, Buffer.from('\n'));
        size += buf.length;
      }
      if (size > 64 * 1024 * 1024) await flush();
    }
    await flush();
    for (const sha of want.keys()) this.stored.add(sha);
  }

  /** What the last snapshot left out, as plain sentences for /undo. */
  notes() {
    const list = (names) => names.slice(0, 4).join(', ') + (names.length > 4 ? ` and ${names.length - 4} more` : '');
    const out = [];
    if (this.big.length) out.push(`not kept in copies, because they are over ${MAX_FILE_BYTES / 1048576} MB: ${list(this.big)}`);
    if (this.unreadable.length) out.push(`not kept in copies, because another program had them open: ${list(this.unreadable)}`);
    return out;
  }

  /** The index of this process, kept for the next one, so its first snapshot is not a full read. */
  async keepIndex() {
    const temp = path.join(this.gitDir, `index.tmp-${process.pid}`);
    await fs.copyFile(this.index, temp).then(() => fs.rename(temp, path.join(this.gitDir, 'index'))).catch(() => fs.rm(temp, { force: true }));
  }

  /** Forget the oldest snapshots past KEEP and let git delete what only they held. */
  async prune() {
    const refs = (await this.git(['for-each-ref', '--format=%(refname)', 'refs/ucode'])).out.split('\n').filter(Boolean).sort();
    if (refs.length <= this.keep) { await this.git(['gc', '--auto', '-q']); return 0; }
    const drop = refs.slice(0, refs.length - this.keep);
    await this.git(['update-ref', '--stdin', '-z'], { input: drop.map((r) => `delete ${r}\0\0`).join('') });
    await this.git(['gc', '-q', '--prune=1.hour.ago']);
    this.stored = new Set(); // what gc deleted is no longer there
    return drop.length;
  }

  /** What differs between two snapshots: [{ status: 'A'|'M'|'D', file, from, to }], ids as git's blob names or null. */
  async diff(a, b) {
    const d = await this.git(['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', a, b]);
    if (d.code !== 0) return [];
    const parts = d.out.toString('utf8').split('\0');
    const out = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) (\w)/.exec(parts[i]);
      if (!m) continue;
      const zero = (s) => (/^0+$/.test(s) ? null : s);
      out.push({ status: m[5], file: parts[i + 1], modeFrom: m[1], modeTo: m[2], from: zero(m[3]), to: zero(m[4]) });
    }
    return out;
  }

  /** Files that differ between a snapshot and now: [{ status: 'A'|'M'|'D', file }]. */
  async changedSince(id) {
    const now = await this.take('now');
    if (!now) return [];
    return (await this.diff(id, now)).map(({ status, file }) => ({ status, file }));
  }

  // -- what one command changed ------------------------------------------------------------------
  //
  // A whole copy takes over a second at 20,000 files; git's own stat check against the index
  // takes a tenth of that. So around a command or an add-on call only the files that differ from
  // the last copy are looked at, before and after: what the call changed is the difference of
  // the two, and what the person did in between is never in it.

  /**
   * These files as they are on disk now, written into the store:
   * Map file -> { sha, mode } | null (not there) | { big } (too large or unreadable: no copy, only a stamp to see a change by).
   */
  async hashFiles(files, limit = MAX_FILE_BYTES) {
    const out = new Map();
    const todo = [];
    for (let i = 0; i < files.length; i += 64) {
      await Promise.all(files.slice(i, i + 64).map(async (f) => {
        const abs = path.resolve(this.cwd, f);
        const st = await fs.lstat(abs).catch(() => null);
        if (!st || !(st.isFile() || st.isSymbolicLink())) { out.set(f, null); return; }
        const stamp = { big: `${st.size}:${st.mtimeMs}` };
        if (st.size > limit || /[\r\n]/.test(f)) { out.set(f, stamp); return; }
        if (st.isSymbolicLink()) {
          const h = await this.git(['hash-object', '-w', '--stdin'], { input: await fs.readlink(abs).catch(() => '') });
          out.set(f, h.code === 0 ? { sha: h.out.trim(), mode: '120000' } : stamp);
          return;
        }
        out.set(f, { sha: null, mode: st.mode & 0o111 ? '100755' : '100644', stamp });
        todo.push(f);
      }));
    }
    const hash = async (names) => {
      const h = await this.git(['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: `${names.join('\n')}\n`, timeout: 60_000 });
      return h.code === 0 ? h.out.split('\n').filter(Boolean) : null;
    };
    for (let i = 0; i < todo.length; i += 200) {
      const names = todo.slice(i, i + 200);
      let shas = await hash(names);
      // One file another program holds open fails the whole batch: ask about each, and give that one a stamp.
      if (!shas) shas = await Promise.all(names.map(async (n) => (await hash([n]))?.[0] ?? null));
      names.forEach((n, k) => {
        const st = out.get(n);
        out.set(n, shas[k] ? { sha: shas[k], mode: st.mode } : { big: st.stamp.big });
      });
    }
    return out;
  }

  /** Every file that is not as the last copy has it, as it is now (see hashFiles). */
  async dirty() {
    const [changed, fresh] = await Promise.all([
      this.git(['diff-files', '-z', '--name-only'], { timeout: 60_000 }),
      this.git(['ls-files', '-z', '--others', '--exclude-standard'], { timeout: 60_000 }),
    ]);
    const names = new Set(nul(changed.out));
    for (const e of nul(fresh.out)) {
      if (!e.endsWith('/')) names.add(e);
      else for (const f of await this.nested(e.slice(0, -1), 0, 60_000)) names.add(f);
    }
    return this.hashFiles([...names]);
  }

  /** The files the last copy has, as { sha, mode }: Map file -> state (a file it does not have is missing). */
  async indexed(files) {
    const out = new Map();
    for (let i = 0; i < files.length; i += 100) {
      const ls = await this.git(['ls-files', '-s', '-z', '--', ...files.slice(i, i + 100)]);
      for (const rec of nul(ls.out)) {
        const m = /^(\d+) ([0-9a-f]+) \d\t([\s\S]*)$/.exec(rec);
        if (m) out.set(m[3], { sha: m[2], mode: m[1] });
      }
    }
    return out;
  }

  /**
   * The ignored files a command could still ruin (.env, notes, build output), which no copy holds:
   * { files: Map file -> { stamp, state }, opaque: Set of folders too big to follow }.
   */
  async ignored() {
    const files = new Map();
    const opaque = new Set();
    const budget = { n: IGNORED_FILES };
    const list = await this.git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { timeout: 60_000 });
    const names = [];
    const walk = async (rel) => {
      for (const e of await fs.readdir(path.join(this.cwd, rel), { withFileTypes: true }).catch(() => [])) {
        if (HEAVY.test(e.name)) continue;
        if (e.isDirectory()) await walk(`${rel}/${e.name}`);
        else if (--budget.n < 0) throw new Error('many');
        else names.push(`${rel}/${e.name}`);
      }
    };
    for (const e of nul(list.out)) {
      if (!e.endsWith('/')) { if (--budget.n >= 0) names.push(e); continue; }
      const dir = e.slice(0, -1);
      if (HEAVY.test(path.posix.basename(dir))) continue;
      const had = names.length;
      try { await walk(dir); } catch { names.length = had; opaque.add(dir); }
    }
    this.ignoredStates ??= new Map(); // file -> { stamp, state }: a file whose size and time are unchanged is not read again
    const fresh = [];
    const stamps = new Map();
    for (const f of names) {
      const st = await fs.lstat(path.join(this.cwd, f)).catch(() => null);
      stamps.set(f, st ? `${st.size}:${st.mtimeMs}` : null);
      const known = this.ignoredStates.get(f);
      if (known && known.stamp === stamps.get(f)) files.set(f, known); else fresh.push(f);
    }
    for (const [f, state] of await this.hashFiles(fresh, SMALL_BYTES)) {
      const rec = { stamp: stamps.get(f), state };
      this.ignoredStates.set(f, rec);
      files.set(f, rec);
    }
    files.truncated = budget.n < 0;
    return { files, opaque };
  }

  /** Before a command or add-on call: what to compare with afterwards (null when there are no copies). */
  async mark() {
    if (!(await this.ready())) return null;
    const [dirty, ignored] = await Promise.all([this.dirty(), this.ignored()]);
    return { dirty, ignored };
  }

  /**
   * What the call between mark() and now changed:
   * [{ file, was, now, wm, nm }], was/now being a blob name, null (not there) or 'big' (no copy kept).
   */
  async since(mark) {
    const [dirty, ignored] = await Promise.all([this.dirty(), this.ignored()]);
    const out = [];
    const same = (a, b) => (a === null || b === null ? a === b : a.big || b.big ? a.big === b.big : a.sha === b.sha);
    const add = (file, a, b) => {
      if (same(a, b)) return;
      const sha = (s) => (s === null ? null : s.big ? 'big' : s.sha);
      out.push({ file, was: sha(a), now: sha(b), wm: a?.mode ?? '100644', nm: b?.mode ?? '100644' });
    };
    const names = [...new Set([...mark.dirty.keys(), ...dirty.keys()])];
    const indexed = await this.indexed(names.filter((f) => !(mark.dirty.has(f) && dirty.has(f))));
    for (const f of names) add(f, mark.dirty.has(f) ? mark.dirty.get(f) : indexed.get(f) ?? null, dirty.has(f) ? dirty.get(f) : indexed.get(f) ?? null);
    // A file the scan did not reach (too many ignored files) is not "made" or "deleted": only a look tells.
    for (const f of new Set([...mark.ignored.files.keys(), ...ignored.files.keys()])) {
      const a = mark.ignored.files.get(f)?.state ?? null;
      const b = ignored.files.get(f)?.state ?? null;
      if (a === null && mark.ignored.files.truncated) continue;
      if (b === null && ignored.files.truncated && (await fs.lstat(path.join(this.cwd, f)).catch(() => null))) continue;
      add(f, a, b);
    }
    // A folder too big to copy that is gone now: said as a file with no copy.
    for (const dir of mark.ignored.opaque) {
      if (!(await fs.lstat(path.join(this.cwd, dir)).catch(() => null))) out.push({ file: `${dir}/`, was: 'big', now: null, wm: '100644', nm: '100644' });
    }
    return out;
  }

  /** Write byte strings into the store; resolves their blob names, in order (null for one that could not be written). */
  async putBlobs(bufs) {
    if (!bufs.length) return [];
    const marks = path.join(this.gitDir, `marks.${process.pid}`);
    const input = Buffer.concat(bufs.flatMap((b, i) => [Buffer.from(`blob\nmark :${i + 1}\ndata ${b.length}\n`), b, Buffer.from('\n')]));
    const r = await this.git(['fast-import', '--quiet', `--export-marks=${marks}`], { input, timeout: 60_000 });
    const made = new Map((await fs.readFile(marks, 'utf8').catch(() => '')).split('\n').map((l) => l.split(' ')).filter((p) => p[1]).map((p) => [Number(p[0].slice(1)), p[1]]));
    await fs.rm(marks, { force: true });
    return r.code === 0 ? bufs.map((_, i) => made.get(i + 1) ?? null) : bufs.map(() => null);
  }

  /** Hold blobs under a ref of their own, so pruning and gc do not take what an undo still needs. */
  async hold(shas, label) {
    if (!shas.length) return;
    const own = path.join(this.gitDir, `keep.${process.pid}`);
    const env = { GIT_INDEX_FILE: own };
    try {
      await this.git(['update-index', '--add', '--index-info'], { input: `${[...new Set(shas)].map((s) => `100644 ${s}\t${s}`).join('\n')}\n`, env });
      const tree = await this.git(['write-tree', '--missing-ok'], { env });
      const commit = await this.git(['commit-tree', tree.out.trim()], { input: `kept: ${label}\n` });
      if (commit.code === 0) await this.git(['update-ref', `refs/ucode/${String(Date.now()).padStart(14, '0')}-${process.pid}-k${++this.taken}`, commit.out.trim()]);
    } finally {
      await fs.rm(own, { force: true });
    }
  }

  /** The bytes of blobs: Map name -> Buffer (a name the store does not have is missing). */
  async blobMap(shas) {
    const out = new Map();
    const want = [...new Set(shas)];
    if (!want.length) return out;
    const r = await this.git(['cat-file', '--batch'], { input: `${want.join('\n')}\n`, timeout: 60_000 });
    let at = 0;
    const raw = r.raw;
    while (at < raw.length) {
      const nl = raw.indexOf(10, at);
      if (nl < 0) break;
      const m = /^([0-9a-f]+) blob (\d+)$/.exec(raw.toString('utf8', at, nl));
      if (!m) { at = nl + 1; continue; }
      out.set(m[1], raw.subarray(nl + 1, nl + 1 + Number(m[2])));
      at = nl + 1 + Number(m[2]) + 1;
    }
    return out;
  }

  /** The blob each of these files has in a snapshot: Map file -> { sha, mode }. */
  async blobs(id, files) {
    const out = new Map();
    for (let i = 0; i < files.length; i += 100) {
      const ls = await this.git(['ls-tree', '-r', '-z', id, '--', ...files.slice(i, i + 100)]);
      for (const rec of nul(ls.out)) {
        const m = /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]*)$/.exec(rec);
        if (m) out.set(m[3], { sha: m[2], mode: m[1] });
      }
    }
    return out;
  }

  async blob(sha) {
    const c = await this.git(['cat-file', 'blob', sha]);
    if (c.code !== 0) throw new Error(c.err.trim().split('\n')[0] || 'that copy is gone');
    return c.raw;
  }

  async put(file, sha, mode) {
    const abs = path.join(this.cwd, file);
    const data = await this.blob(sha);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    if (mode === '120000') {
      await fs.rm(abs, { force: true });
      if (await fs.symlink(data.toString('utf8'), abs).then(() => true, () => false)) return;
    }
    await fs.writeFile(abs, data);
    if (mode === '100755') await fs.chmod(abs, 0o755).catch(() => {});
  }

  /** Remove a file, and the folders that held only it. */
  async drop(file) {
    const abs = path.join(this.cwd, file);
    await fs.rm(abs, { force: true });
    for (let dir = path.dirname(abs); dir.length > this.cwd.length && dir.startsWith(this.cwd); dir = path.dirname(dir)) {
      if (!(await fs.rmdir(dir).then(() => true, () => false))) break;
    }
  }

  /** The 3-way merge of the user's edit with the reversal of ours, from blob names: the text, or null. */
  async merge(current, ours, theirs) {
    try {
      return await mergeBuffers(await this.blob(current), await this.blob(ours), await this.blob(theirs));
    } catch {
      return null;
    }
  }

  /**
   * Take back what one change did: the files that differ between `back` and
   * `from` go to how `back` had them — but only the files that changed, and
   * only when they are still as `from` left them. A file the user has edited
   * since is merged cleanly when git can do that, otherwise it stays as it is
   * and is named. Files the change did not touch are never looked at.
   *
   * Undo is revert(before, after); redo is revert(after, before).
   */
  async revert(back, from) {
    const out = { restored: [], removed: [], merged: [], kept: [], unsure: [], failed: [] };
    const changes = await this.diff(back, from);
    if (!changes.length) return out;
    const now = await this.take('now');
    if (!now) { out.failed.push('the project could not be read just now, so nothing was changed'); return out; }
    const here = await this.blobs(now, changes.map((c) => c.file));
    // A file a copy does not hold may still exist (ignored, too large, locked): absent there is not "did not exist".
    const outs = await Promise.all([back, from, now].map((id) => this.leftOut(id)));
    for (const c of changes) {
      const was = c.from; // how `back` had it (null: not there)
      const left = c.to; // how the change left it
      const cur = here.get(c.file)?.sha ?? null;
      if (outs.some((o) => leftOutHas(o, c.file))) { out.unsure.push(c.file); continue; }
      try {
        if (cur === was) continue; // already how it was
        if (cur === left) {
          if (was === null) { await this.drop(c.file); out.removed.push(c.file); }
          else { await this.put(c.file, was, c.modeFrom); out.restored.push(c.file); }
        } else if (cur && was && left) {
          const text = await this.merge(cur, left, was);
          if (text === null) out.kept.push(c.file);
          else {
            await fs.writeFile(path.join(this.cwd, c.file), text);
            out.merged.push(c.file);
          }
        } else {
          out.kept.push(c.file); // the user deleted, or made, a file the change also touched
        }
      } catch (err) {
        out.failed.push(`${c.file}: ${err.message}`);
      }
    }
    return out;
  }

  /**
   * Take back turns, or bring them back: [{ id (before), after, input }], undo
   * newest first and redo oldest first, one turn at a time so that something
   * the user did between two turns is told apart from what the turns did.
   */
  async revertTurns(entries, { redo = false } = {}) {
    const total = { restored: [], removed: [], merged: [], kept: [], unsure: [], failed: [] };
    for (const e of redo ? entries : [...entries].reverse()) {
      if (!e.after) { total.failed.push(`the turn "${e.input}": no copy of what it left was kept, so its files were not touched`); continue; }
      const out = redo ? await this.revert(e.after, e.id) : await this.revert(e.id, e.after);
      for (const k of Object.keys(total)) total[k].push(...out[k]);
    }
    for (const k of Object.keys(total)) total[k] = [...new Set(total[k])];
    return total;
  }

  /**
   * Put the whole project back the way it was at a snapshot, everything: files
   * made since are removed, files changed or deleted since come back. /undo
   * does not use this (it would take the user's own later edits with it); it is
   * for putting back a state that is known to be wanted whole.
   */
  async restore(id) {
    const out = { restored: [], removed: [], failed: [] };
    const now = await this.take('now');
    if (!now) return out;
    for (const c of await this.diff(id, now)) {
      try {
        if (c.from === null) { await this.drop(c.file); out.removed.push(c.file); }
        else { await this.put(c.file, c.from, c.modeFrom); out.restored.push(c.file); }
      } catch (err) {
        out.failed.push(`${c.file}: ${err.message}`);
      }
    }
    return out;
  }
}
