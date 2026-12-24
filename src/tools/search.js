// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * search.js — finding things: what is in a directory, which files match a
 * name pattern, and which lines match a regular expression.
 */

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { ToolFailure } from '../core/failure.js';
import {
  resolveIn, guard, result, fsFailure, bytes, globToRegExp,
  SKIP, MAX_GLOB_HITS, MAX_GREP_HITS, WALK_WIDTH,
} from './shared.js';

/** A search that runs longer than this is stopped, and says so. */
const searchMs = () => Number(process.env.UCODE_GREP_MS) || 20_000;
const WALK_LIMIT = 20_000;
const GIT_LIMIT = 500_000; // git lists a file in microseconds; the walk reads the disk for each

/** Whether git tracks anything under this folder: a folder it tracks is source, whatever it is called. */
const trackedCache = new Map();
function tracked(abs) {
  if (!trackedCache.has(abs)) {
    trackedCache.set(abs, new Promise((resolve) => {
      let done = false;
      const end = (v) => { if (!done) { done = true; resolve(v); } };
      const child = spawn('git', [...GIT_OPTS, 'ls-files', '-z', '--', '.'], { cwd: abs, env: gitEnv(), windowsHide: true });
      child.on('error', () => end(false));
      child.stdout.once('data', () => { end(true); child.kill(); });
      child.on('close', () => end(false));
    }));
  }
  return trackedCache.get(abs);
}

/**
 * Git, run so that a project's own config cannot make it run anything: no file-system
 * monitor, no inherited GIT_ settings, no prompts, nothing written. Resolves its output
 * ('' for "nothing found", which git grep says with code 1), or null when git is missing,
 * this is not a repository, or it took too long.
 */
const GIT_OPTS = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.quotepath=false'];
function gitEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^GIT_/i.test(k)) delete env[k];
  return Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });
}

function git(args, cwd, { ms = searchMs(), ok = [0] } = {}) {
  return new Promise((resolve) => {
    const child = spawn('git', [...GIT_OPTS, ...args], { cwd, env: gitEnv(), windowsHide: true });
    const chunks = [];
    let done = false;
    const end = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { child.kill(); end(null); }, ms);
    child.on('error', () => end(null));
    child.stdout.on('data', (d) => chunks.push(d));
    child.stdin.on('error', () => {});
    child.on('close', (code) => end(ok.includes(code) ? Buffer.concat(chunks).toString('utf8') : null));
  });
}

/** Is this folder inside a git work tree, and not itself ignored? An ignored folder named on purpose is for the walker. */
async function gitReady(abs) {
  if (process.env.UCODE_GIT_SEARCH === '0') return false;
  return (await git(['check-ignore', '-q', '--', '.'], abs, { ms: 5000, ok: [1] })) !== null;
}

/**
 * The files git knows under a folder (tracked, and untracked but not ignored) without
 * walking the disk, which on a big repository is the slow part. Same answer as scan()'s
 * walk: { files, skipped, capped }, build and vendor folders left out unless git tracks
 * them. null when git cannot say, and the walk is used instead.
 */
async function gitScan(base) {
  if (!(await gitReady(base))) return null;
  const list = (...a) => git(['ls-files', '-z', ...a, '--', '.'], base);
  const [cached, others, gone] = await Promise.all([list('--cached'), list('--others', '--exclude-standard'), list('--deleted')]);
  if (cached === null || others === null || gone === null) return null;
  const split = (t) => t.split('\0').filter(Boolean);
  const missing = new Set(split(gone));
  const kept = split(cached).filter((f) => !missing.has(f));
  // A build or vendor folder git tracks something in is source: every such folder on a path is looked up.
  const prefixes = (f) => {
    const parts = f.split('/');
    return parts.flatMap((p, i) => (i < parts.length - 1 && SKIP.has(p) ? [parts.slice(0, i + 1).join('/')] : []));
  };
  const trackedDirs = new Set(kept.flatMap(prefixes));
  const skipped = new Set();
  const files = [];
  for (const f of [...kept, ...split(others)]) {
    const off = prefixes(f).find((d) => !trackedDirs.has(d));
    if (off) skipped.add(off); else files.push(f);
  }
  const capped = files.length > GIT_LIMIT;
  return { files: capped ? files.slice(0, GIT_LIMIT) : files, skipped: [...skipped], capped, limit: GIT_LIMIT };
}

/**
 * Every file under a folder, like shared.js's walk, but it says what it left
 * out: { files, skipped (folders, relative), capped }. Build and vendor
 * folders are stepped over unless git tracks them — a "build" folder that is
 * part of the project's source must not vanish from a search without a word.
 * In a git work tree git lists them (see gitScan).
 */
export async function scan(base, { includeSkipped = false, limit = WALK_LIMIT } = {}) {
  if (!includeSkipped) {
    const listed = await gitScan(base);
    if (listed) return listed;
  }
  const files = [];
  const skipped = [];
  let level = [''];
  let capped = false;
  while (level.length && !capped) {
    const next = [];
    for (let i = 0; i < level.length && !capped; i += WALK_WIDTH) {
      const listed = await Promise.all(level.slice(i, i + WALK_WIDTH).map((relDir) =>
        fs.readdir(path.join(base, relDir), { withFileTypes: true }).then(
          (entries) => ({ relDir, entries }), () => ({ relDir, entries: [] }))));
      for (const { relDir, entries } of listed) {
        for (const entry of entries) {
          const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            if (!includeSkipped && SKIP.has(entry.name) && !(await tracked(path.join(base, rel)))) { skipped.push(rel); continue; }
            next.push(rel);
          } else if (entry.isFile()) {
            if (files.length >= limit) { capped = true; break; }
            files.push(rel);
          }
        }
        if (capped) break;
      }
    }
    level = next;
  }
  return { files, skipped, capped };
}

/** The build and vendor folders near the top of a project that git does not track (for ripgrep, which does its own walking). */
async function findSkipped(base, depth = 4) {
  const found = [];
  let level = [''];
  for (let d = 0; d < depth && level.length; d++) {
    const next = [];
    const listed = await Promise.all(level.map((relDir) =>
      fs.readdir(path.join(base, relDir), { withFileTypes: true }).catch(() => [])
        .then((entries) => ({ relDir, entries }))));
    const dirs = listed.flatMap(({ relDir, entries }) => entries.filter((e) => e.isDirectory()).map((e) => ({ name: e.name, rel: relDir ? `${relDir}/${e.name}` : e.name })));
    // One git question per vendor folder, all asked at once.
    const loose = await Promise.all(dirs.map((d) => SKIP.has(d.name) && tracked(path.join(base, d.rel)).then((t) => !t)));
    dirs.forEach((d, i) => (loose[i] ? found : next).push(d.rel));
    level = next;
  }
  return found;
}

/** The sentence that tells the model what a search did not look at, and how to look there. */
function coverage({ skipped: all = [], capped = false, limit = WALK_LIMIT }, show) {
  // Version-control folders are always stepped over; naming them on every search would only point the model into .git.
  const skipped = all.filter((d) => !/(^|\/)\.(?:git|hg|svn)$/.test(d));
  const out = [];
  if (skipped.length) {
    const named = skipped.slice(0, 6).map((d) => `${d}/`).join(', ') + (skipped.length > 6 ? ` and ${skipped.length - 6} more` : '');
    out.push(`Not searched: ${named} (build, vendor and cache folders that git does not track). To look inside one, give it as the path, for example path: "${skipped[0]}".`);
  }
  if (capped) out.push(`Stopped after ${limit} files, so some of ${show} was not searched. Search one folder at a time with path.`);
  return out.length ? `\n[${out.join(' ')}]` : '';
}

/** Whether `rg` runs here, asked once. UCODE_RIPGREP=0 never uses it. */
let hasRipgrep;
function ripgrepReady() {
  if (process.env.UCODE_RIPGREP === '0') return Promise.resolve(false);
  hasRipgrep ??= new Promise((resolve) => {
    const child = spawn('rg', ['--version'], { windowsHide: true, stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
  return hasRipgrep;
}

/**
 * The same search through ripgrep, with the same rules as the walk below: the
 * same folders skipped (near the top), hidden files and .gitignored ones searched, the same
 * line format. Resolves to { hits, files }, or null when ripgrep is missing or
 * cannot read the pattern.
 */
async function ripgrep(pattern, dir, { filter, ignoreCase, skipped }) {
  if (!(await ripgrepReady())) return null;
  const args = ['--line-number', '--no-heading', '--color', 'never', '--hidden', '--no-ignore', '--sort', 'path'];
  // These are never source; the other build and vendor folders go by what was
  // found near the top and not tracked by git, so a tracked "build" is searched.
  args.push('-g', '!node_modules/', '-g', '!.git/');
  for (const skip of skipped) args.push('-g', `!/${skip}/`);
  if (filter) args.push('-g', filter);
  if (ignoreCase) args.push('-i');
  args.push('-e', pattern, '--', '.');
  return collect('rg', args, dir, (line) => {
    const m = /^(.*?):(\d+):(.*)$/.exec(line);
    return m && [m[1].replace(/^\.[\\/]/, '').replace(/\\/g, '/'), m[2], m[3]];
  });
}

/**
 * The same search through git, in a work tree and with no glob to limit it: files git
 * tracks, and untracked ones that are not ignored. PCRE reads a pattern almost as
 * JavaScript does; one it cannot read (or a git built without it) is null, and the walk runs.
 */
async function gitGrep(pattern, dir, { ignoreCase, skipped }) {
  if (!(await gitReady(dir))) return null;
  const args = ['grep', '-n', '-I', '-P', '--null', '--color=never', '--untracked', '--exclude-standard'];
  if (ignoreCase) args.push('-i');
  args.push('-e', pattern, '--', '.', ':(exclude,glob)**/node_modules/**', ...skipped.map((s) => `:(exclude,literal)${s}`));
  return collect('git', args, dir, (line) => {
    const m = /^([^\0]+)\0(\d+)\0(.*)$/.exec(line); // with --null, a NUL follows the file name and the line number
    return m && [m[1], m[2], m[3]];
  });
}

/** Run a search program and read its `file:line:text` lines, as parse(line) -> [file, line, text] says. */
function collect(program, args, dir, parse) {
  const own = program === 'git';
  return new Promise((resolve) => {
    const hits = [];
    const files = new Set();
    let rest = '';
    let done = false;
    const child = spawn(program, own ? [...GIT_OPTS, ...args] : args, { cwd: dir, env: own ? gitEnv() : process.env, windowsHide: true });
    const finish = (value) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { child.kill(); finish({ hits, files: files.size, timedOut: true }); }, searchMs() * 3);
    child.on('error', () => finish(null));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const lines = (rest + chunk).split(/\r?\n/);
      rest = lines.pop();
      for (const line of lines) {
        const m = parse(line);
        if (!m || hits.length >= MAX_GREP_HITS) continue;
        const text = m[2].trim();
        files.add(m[0]);
        hits.push(`${m[0]}:${m[1]}: ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`);
      }
      if (hits.length >= MAX_GREP_HITS) { child.kill(); finish({ hits, files: files.size }); }
    });
    // 0 found, 1 nothing found, 2 an error such as a pattern it cannot read.
    child.on('close', (code) => finish(code === 0 || code === 1 || hits.length ? { hits, files: files.size } : null));
  });
}

export async function listDir({ path: p = '.' }) {
  const target = resolveIn(p || '.', 'list_dir');
  await guard(target, `list ${target.abs}`);
  const attempted = `listing ${target.show}`;

  let entries;
  try {
    entries = await fs.readdir(target.abs, { withFileTypes: true });
  } catch (err) {
    throw fsFailure(err, attempted, target.show);
  }

  const dirs = entries.filter((e) => e.isDirectory()).map((e) => `${e.name}/`);

  // Every size looked up at once rather than one stat after another.
  const files = await Promise.all(
    entries
      .filter((e) => !e.isDirectory())
      .map(async (entry) => {
        if (!entry.isFile()) return `${entry.name} (link or device)`;
        try {
          return `${entry.name} (${bytes((await fs.stat(path.join(target.abs, entry.name))).size)})`;
        } catch {
          // A file that disappeared between the listing and the stat is not
          // worth failing the whole call over.
          return entry.name;
        }
      })
  );

  dirs.sort();
  files.sort();

  return result(
    `${target.show}/\n${[...dirs, ...files].join('\n') || '(empty)'}`,
    `${dirs.length} dir${dirs.length === 1 ? '' : 's'}, ${files.length} file${files.length === 1 ? '' : 's'}`
  );
}

export async function glob({ pattern, path: p = '.' }) {
  if (typeof pattern !== 'string' || !pattern.trim()) {
    throw new ToolFailure({
      kind: 'bad_args',
      attempted: 'matching files by name',
      failed: 'The "pattern" argument was missing or empty.',
      fix: 'Pass something like "**/*.js" or "src/**/*.{ts,tsx}".',
    });
  }

  const target = resolveIn(p || '.', 'glob');
  await guard(target, `search ${target.abs}`);

  const re = globToRegExp(pattern.trim());
  // If the pattern names an ignored folder outright, the user meant it.
  const includeSkipped = [...SKIP].some((d) => pattern.includes(d));
  const seen = await scan(target.abs, { includeSkipped });
  const all = seen.files;
  const matched = all.filter((rel) => re.test(rel));
  const left = coverage(seen, target.show);

  if (matched.length === 0) {
    return result(`Nothing matched "${pattern}" under ${target.show}. Looked at ${all.length} files.${left}`, 'no matches');
  }

  // Newest first: when hunting through an unfamiliar codebase, the files
  // somebody touched recently are nearly always the ones that matter.
  const dated = await Promise.all(
    matched.slice(0, 2000).map(async (rel) => {
      try {
        return { rel, at: (await fs.stat(path.join(target.abs, rel))).mtimeMs };
      } catch {
        return { rel, at: 0 };
      }
    })
  );
  dated.sort((a, b) => b.at - a.at);

  const shown = dated.slice(0, MAX_GLOB_HITS).map((f) => f.rel);
  const extra = matched.length > shown.length
    ? `\n[${matched.length - shown.length} more not shown]`
    : '';

  return result(
    shown.join('\n') + extra + left,
    `${matched.length} match${matched.length === 1 ? '' : 'es'}`
  );
}

export async function grep({ pattern, path: p = '.', glob: filter, ignore_case = false }) {
  if (typeof pattern !== 'string' || pattern === '') {
    throw new ToolFailure({
      kind: 'bad_args',
      attempted: 'searching file contents',
      failed: 'The "pattern" argument was missing or empty.',
      fix: 'Pass a regular expression, for example "function\\\\s+\\\\w+".',
    });
  }

  let re;
  try {
    re = new RegExp(pattern, ignore_case ? 'i' : '');
  } catch (err) {
    throw new ToolFailure({
      kind: 'bad_args',
      attempted: 'searching file contents',
      failed: `"${pattern}" is not a valid regular expression: ${err.message}`,
      fix: 'Escape the metacharacters ( . * + ? [ ] ( ) { } | \\ ) or use a simpler pattern.',
      cause: err,
    });
  }

  const target = resolveIn(p || '.', 'grep');
  await guard(target, `search ${target.abs}`);

  const stat = await fs.stat(target.abs).catch((err) => {
    throw fsFailure(err, 'searching file contents', target.show);
  });

  // A directory goes to ripgrep when it is installed: it is many times faster
  // on a real project, and it cannot be frozen by a pattern. A pattern ripgrep
  // reads differently (lookarounds, back-references) makes it fail, and the
  // search below runs instead.
  let seen = { files: [], skipped: [], capped: false };
  const hitsLine = (hits, files) => `${hits} match${hits === 1 ? '' : 'es'} in ${files} file${files === 1 ? '' : 's'}`;
  const limited = filter ? ` (limited to ${filter})` : '';
  const capNote = `\n[stopped at ${MAX_GREP_HITS} matches — narrow the pattern, or pass a glob]`;
  if (!stat.isFile()) {
    seen.skipped = await findSkipped(target.abs);
    const fast = (await ripgrep(pattern, target.abs, { filter, ignoreCase: ignore_case, skipped: seen.skipped })) ??
      // ucode's glob is not git's, so a search limited by one goes through the walk below.
      (filter ? null : await gitGrep(pattern, target.abs, { ignoreCase: ignore_case, skipped: seen.skipped }));
    if (fast) {
      const left = coverage(seen, target.show);
      const slow = fast.timedOut ? `\n[The search was stopped after ${searchMs() * 3 / 1000} seconds. Search a smaller folder with path.]` : '';
      if (!fast.hits.length) return result(`No line matched /${pattern}/ under ${target.show}${limited}.${slow}${left}`, 'no matches');
      return result(fast.hits.join('\n') + (fast.hits.length >= MAX_GREP_HITS ? capNote : '') + slow + left, hitsLine(fast.hits.length, fast.files));
    }
  }

  let base = target.abs;
  let candidates;
  if (stat.isFile()) {
    base = path.dirname(target.abs);
    candidates = [path.basename(target.abs)];
  } else {
    seen = await scan(target.abs);
    candidates = seen.files;
    if (filter) {
      const fre = globToRegExp(filter);
      candidates = candidates.filter((rel) => fre.test(rel));
    }
  }

  // No ripgrep: the search runs in a thread that can be switched off. A
  // pattern like ^(a+)+$ takes forever on a long line, and would freeze ucode.
  const got = await searchInThread({ base, files: candidates, pattern, flags: ignore_case ? 'i' : '', max: MAX_GREP_HITS });
  const left = coverage(seen, target.show);
  const slow = got.timedOut
    ? `\n[The search was stopped after ${searchMs() / 1000} seconds, having read ${got.read} of ${candidates.length} files: this pattern is very slow on some text ` +
      '(nested repeats such as (a+)+ can take forever). Write a simpler pattern, or search a smaller folder with path.]'
    : '';

  if (got.hits.length === 0) {
    return result(`No line matched /${pattern}/ under ${target.show}${limited}. Read ${got.read} files.${slow}${left}`, 'no matches');
  }
  return result(got.hits.join('\n') + (got.hits.length >= MAX_GREP_HITS ? capNote : '') + slow + left, hitsLine(got.hits.length, got.found));
}

/** Run the search of grepworker.js; resolves { hits, found, read, timedOut } with whatever was found. */
function searchInThread(data) {
  return new Promise((resolve) => {
    let last = { hits: [], found: 0, read: 0 };
    let worker;
    const end = (extra = {}) => { clearTimeout(timer); worker?.terminate(); resolve({ ...last, ...extra }); };
    const timer = setTimeout(() => end({ timedOut: true }), searchMs());
    try {
      worker = new Worker(new URL('./grepworker.js', import.meta.url), { workerData: data });
    } catch (err) {
      end({ timedOut: false });
      return;
    }
    worker.on('message', (m) => { last = m; if (m.done) end(); });
    worker.on('error', () => end());
    worker.on('exit', () => end());
  });
}
