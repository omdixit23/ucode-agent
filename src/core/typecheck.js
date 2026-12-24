// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * typecheck.js — the project's own TypeScript, run the way its build runs it.
 *
 * Three things go wrong with a type check that is only "run tsc":
 *
 *   - It looks at the nearest tsconfig, which in a Vite or monorepo layout is a
 *     solution file (`files: []` plus references) that checks nothing. The
 *     check reported "clean" while the real projects were broken.
 *   - It leaves things behind: composite projects write .tsbuildinfo into the
 *     user's tree. Everything here is written under the temp folder.
 *   - It cannot tell what the edit broke from what was already broken, because
 *     it looks only after the edit. `errorsBefore` builds the program again as
 *     it was before the turn — from the contents of the files the turn
 *     replaced — so an edit that breaks a file it never touched is caught.
 *
 * Nothing is installed: no typescript in the project (or up to its git root), no check.
 * The project's own typescript is code that came with it: the caller runs
 * this only for a project the user trusts (see Agent.codeOk).
 */

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runQuiet } from './quiet.js';

export const TS_FILE = /\.[cm]?[jt]sx?$/i;
const TMP = path.join(os.tmpdir(), 'ucode-types');
/** Type checks per turn: a big monorepo is not rebuilt end to end after every edit. */
const MAX_PROJECTS = 4;

/** The identity of a type error, without its line number. */
export function typeErrorKey(line) {
  const m = /^(.*?)[(](\d+),(\d+)[)]:\s*(error TS\d+:.*)$/.exec(String(line).trim());
  return m ? `${m[1]}|${m[4]}` : String(line).trim();
}

/** The file an error line is about, or null. */
export function typeErrorFile(line) {
  const m = /^(.*?)[(]\d+,\d+[)]:/.exec(String(line).trim());
  return m ? m[1].trim() : null;
}

/** tsc's own "referenced project not built" notices are not the user's errors. */
const NOISE = /error TS(?:6305|6306|6307|6310|6377):/;

const norm = (f) => {
  const p = path.resolve(f).replace(/\\/g, '/');
  return process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
};

/** The project's git root: the nearest folder at or above `dir` with a .git, or `dir` itself. */
function gitRoot(dir) {
  for (let d = path.resolve(dir), i = 0; i < 40; i++, d = path.dirname(d)) {
    if (existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) break;
  }
  return path.resolve(dir);
}

/**
 * The nearest typescript at or above `dir`: { tsc, lib } or null. Hoisted
 * installs count, but only up to `top` (the project's git root): a
 * node_modules in a parent folder is not this project's.
 */
export function findTypescript(dir, top = gitRoot(dir)) {
  const stop = path.resolve(top);
  let d = path.resolve(dir);
  for (let i = 0; i < 40; i++) {
    const lib = path.join(d, 'node_modules', 'typescript', 'lib');
    if (existsSync(path.join(lib, 'tsc.js')) && existsSync(path.join(lib, 'typescript.js'))) {
      return { tsc: path.join(lib, 'tsc.js'), lib: path.join(lib, 'typescript.js') };
    }
    const up = path.dirname(d);
    if (d === stop || up === d) return null;
    d = up;
  }
  return null;
}

const tsCache = new Map();
function loadTs(lib) {
  if (!tsCache.has(lib)) tsCache.set(lib, createRequire(lib)(lib));
  return tsCache.get(lib);
}

/** The nearest tsconfig.json at or above the file, not leaving `root`. */
function nearestConfig(abs, root) {
  let d = path.dirname(abs);
  const top = path.resolve(root);
  for (let i = 0; i < 40; i++) {
    const c = path.join(d, 'tsconfig.json');
    if (existsSync(c)) return c;
    const up = path.dirname(d);
    if (d === top || up === d) return null;
    d = up;
  }
  return null;
}

/**
 * The tsconfig files that really check `abs`. A solution file (no files of its
 * own, only references) points at the projects that do; those are returned
 * instead, whichever of them lists the file.
 */
function leafConfigs(ts, config, abs, depth = 0) {
  const read = ts.readConfigFile(config, ts.sys.readFile);
  const json = read.config ?? {};
  const refs = Array.isArray(json.references) ? json.references : [];
  const own = (Array.isArray(json.files) && json.files.length > 0) || json.include !== undefined;
  if (!refs.length || own || depth > 3) return [config];
  const hits = [];
  for (const ref of refs) {
    let p = path.resolve(path.dirname(config), String(ref?.path ?? ''));
    if (!/\.json$/i.test(p)) p = path.join(p, 'tsconfig.json');
    if (!existsSync(p)) continue;
    const inner = ts.readConfigFile(p, ts.sys.readFile).config ?? {};
    const innerSolution = Array.isArray(inner.references) && inner.references.length && !inner.include && !(inner.files?.length);
    if (innerSolution) { hits.push(...leafConfigs(ts, p, abs, depth + 1)); continue; }
    const parsed = ts.parseJsonConfigFileContent(inner, ts.sys, path.dirname(p), undefined, p);
    if (parsed.fileNames.some((f) => norm(f) === norm(abs))) hits.push(p);
  }
  return hits;
}

/** A tsconfig's `references`, as config file paths. */
function referencesOf(ts, config) {
  const json = ts.readConfigFile(config, ts.sys.readFile).config ?? {};
  return (Array.isArray(json.references) ? json.references : []).map((ref) => {
    const p = path.resolve(path.dirname(config), String(ref?.path ?? ''));
    return /\.json$/i.test(p) ? p : path.join(p, 'tsconfig.json');
  }).filter((p) => existsSync(p));
}

/**
 * Projects that reference `leaf` (one step, found from the solution configs
 * above it): an edit to a package's types can break the packages built on it
 * without touching a file of theirs. ponytail: references only; packages that
 * reach each other through node_modules links are not followed.
 */
function dependentsOf(ts, leaf, root) {
  const out = [];
  const top = path.resolve(root);
  for (let d = path.dirname(path.dirname(leaf)), i = 0; i < 20; i++) {
    const solution = path.join(d, 'tsconfig.json');
    if (existsSync(solution)) {
      for (const sibling of referencesOf(ts, solution)) {
        if (norm(sibling) !== norm(leaf) && referencesOf(ts, sibling).some((r) => norm(r) === norm(leaf))) out.push(sibling);
      }
    }
    if (d === top || path.dirname(d) === d) break;
    d = path.dirname(d);
  }
  return out;
}

/** Would typeProjects find a typescript to run for these files? Runs nothing. */
export function hasTypescript(root, files) {
  const top = gitRoot(root);
  return files.some((abs) => {
    if (!TS_FILE.test(abs)) return false;
    const config = nearestConfig(abs, root);
    return Boolean(config && findTypescript(path.dirname(config), top));
  });
}

/**
 * Every project that has to be checked for these changed files, once each:
 * [{ config, dir, tsc, lib }]. A file with no tsconfig, or no typescript to
 * check it with, gets none — plain syntax checking handles it.
 */
export function typeProjects(root, files) {
  const out = new Map();
  const top = gitRoot(root);
  for (const abs of files) {
    if (!TS_FILE.test(abs)) continue;
    try {
      const config = nearestConfig(abs, root);
      const tsInfo = config && findTypescript(path.dirname(config), top);
      if (!tsInfo) continue;
      const ts = loadTs(tsInfo.lib);
      for (const leaf of leafConfigs(ts, config, abs)) {
        for (const c of [leaf, ...dependentsOf(ts, leaf, root)]) {
          if (!out.has(c) && out.size < MAX_PROJECTS) out.set(c, { config: c, dir: path.dirname(c), ...(findTypescript(path.dirname(c), top) ?? tsInfo) });
        }
      }
    } catch { /* a tsconfig that will not parse is the compiler's to say */ }
  }
  return [...out.values()];
}

const stash = (key, ext) => {
  mkdirSync(TMP, { recursive: true });
  return path.join(TMP, `${createHash('sha1').update(key).digest('hex').slice(0, 16)}${ext}`);
};

/**
 * The config tsc is pointed at. A plain project is used as it is. One with
 * references or `composite` (which writes build output next to the sources,
 * and wants its references built) gets a throwaway config in the temp folder
 * that extends it and turns those off — the files still come from the
 * project, and nothing is written into it.
 */
function configToRun(ts, project) {
  const json = ts.readConfigFile(project.config, ts.sys.readFile).config ?? {};
  if (!(json.references?.length) && !json.compilerOptions?.composite) return project.config;
  const parsed = ts.parseJsonConfigFileContent(json, ts.sys, project.dir, undefined, project.config);
  const options = {
    noEmit: true, composite: false, declaration: false, declarationMap: false, emitDeclarationOnly: false,
    rootDir: null, outDir: null, incremental: true, tsBuildInfoFile: stash(`${project.config}:info`, '.tsbuildinfo'),
  };
  // A config's @types folders are found from where the config sits; it now
  // sits in the temp folder, so name them from the project instead.
  if (!parsed.options.typeRoots) {
    const roots = [];
    for (let d = project.dir, i = 0; i < 40; i++, d = path.dirname(d)) {
      if (existsSync(path.join(d, 'node_modules', '@types'))) roots.push(path.join(d, 'node_modules', '@types'));
      if (path.dirname(d) === d) break;
    }
    options.typeRoots = roots;
  }
  const file = stash(`${project.config}:run`, '.json');
  const wrapper = { extends: project.config, compilerOptions: options, references: [] };
  // With no files/include anywhere in the chain, tsc's default (everything under
  // the config's folder) would now mean the temp folder: name the project's.
  if (parsed.raw?.include === undefined && parsed.raw?.files === undefined) {
    wrapper.include = [`${project.dir.replace(/\\/g, '/')}/**/*`];
    if (parsed.raw?.exclude === undefined) {
      // The default excludes follow outDir, which is switched off above.
      wrapper.exclude = ['node_modules', 'bower_components', 'jspm_packages', ...(parsed.options.outDir ? [parsed.options.outDir] : [])].map((e) => (path.isAbsolute(e) ? e : `${project.dir.replace(/\\/g, '/')}/${e}`));
    }
  }
  writeFileSync(file, JSON.stringify(wrapper));
  return file;
}

/** Run the check for one project. Resolves { errors: [lines], failed: text|null }. */
export async function runTypeCheck(project, { signal, timeout = 180_000 } = {}) {
  const ts = loadTs(project.lib);
  const config = configToRun(ts, project);
  const base = [project.tsc, '-p', config, '--noEmit', '--pretty', 'false'];
  const info = stash(`${project.config}:quick`, '.tsbuildinfo');
  let r = await runQuiet(process.execPath, [...base, '--incremental', '--tsBuildInfoFile', info], { cwd: project.dir, timeout, signal });
  // TypeScript before 4.0 refuses --incremental alongside --noEmit.
  if (r.code !== 0 && /TS5074|TS6304|'--incremental'/.test(r.out)) r = await runQuiet(process.execPath, base, { cwd: project.dir, timeout, signal });
  if (r.timedOut) return { errors: [], failed: 'the type check took too long, so it was not finished' };
  const errors = r.out.split('\n').map((l) => l.trim()).filter((l) => /error TS\d+/.test(l) && !NOISE.test(l));
  if (r.code !== 0 && !errors.length) {
    const why = r.out.split('\n').find((l) => l.trim()) ?? `exit ${r.code}`;
    return { errors: [], failed: `the type check could not run: ${why.slice(0, 160)}` };
  }
  return { errors, failed: null };
}

// What a baseline run does, in a child process: the program as it was before
// the turn. `over` maps a file to the text it had then, or null if it did not exist.
const BASELINE = String.raw`
const fs = require('fs'), path = require('path'), { createRequire } = require('module');
const [lib, config, overFile, cwd] = process.argv.slice(2);
const ts = createRequire(lib)(lib);
const win = process.platform === 'win32' || process.platform === 'darwin';
const norm = (f) => { const p = path.resolve(f).replace(/\\/g, '/'); return win ? p.toLowerCase() : p; };
const over = new Map(Object.entries(JSON.parse(fs.readFileSync(overFile, 'utf8'))).map(([k, v]) => [norm(k), { abs: k, text: v }]));
const state = (f) => over.get(norm(f));
const host0 = {
  ...ts.sys,
  fileExists: (f) => { const o = state(f); return o ? o.text !== null : ts.sys.fileExists(f); },
  readFile: (f, e) => { const o = state(f); return o ? (o.text === null ? undefined : o.text) : ts.sys.readFile(f, e); },
  readDirectory: (root, exts, excl, incl, depth) => {
    const found = ts.sys.readDirectory(root, exts, excl, incl, depth).filter((f) => state(f)?.text !== null);
    const seen = new Set(found.map(norm));
    for (const o of over.values()) {
      if (o.text !== null && !seen.has(norm(o.abs)) && !ts.sys.fileExists(o.abs) && norm(o.abs).startsWith(norm(root) + '/')
          && exts.some((x) => o.abs.endsWith(x)) && !/\/node_modules\//.test(norm(o.abs))) found.push(o.abs);
    }
    return found;
  },
};
const cfg = ts.readConfigFile(config, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(cfg.config, host0, path.dirname(config), undefined, config);
const options = { ...parsed.options, noEmit: true, incremental: false, composite: false, tsBuildInfoFile: undefined };
const host = ts.createCompilerHost(options);
const getSourceFile = host.getSourceFile.bind(host);
host.fileExists = host0.fileExists;
host.readFile = host0.readFile;
host.getSourceFile = (f, lang, ...rest) => {
  const o = state(f);
  if (!o) return getSourceFile(f, lang, ...rest);
  return o.text === null ? undefined : ts.createSourceFile(f, o.text, lang);
};
const program = ts.createProgram({ rootNames: parsed.fileNames, options, host });
for (const d of ts.getPreEmitDiagnostics(program)) {
  if (d.category !== ts.DiagnosticCategory.Error) continue;
  const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n').split('\n')[0];
  if (!d.file) { console.log('error TS' + d.code + ': ' + msg); continue; }
  const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
  console.log(path.relative(cwd, d.file.fileName).replace(/\\/g, '/') + '(' + (line + 1) + ',' + (character + 1) + '): error TS' + d.code + ': ' + msg);
}
`;

/**
 * The errors this project had before the turn started, as the lines tsc
 * would have printed, or null when they cannot be worked out (then the
 * caller falls back to blaming only the files that were edited).
 */
export async function errorsBefore(project, originals, { signal, timeout = 150_000 } = {}) {
  try {
    const config = configToRun(loadTs(project.lib), project);
    const overFile = stash(`${project.config}:over`, '.json');
    writeFileSync(overFile, JSON.stringify(Object.fromEntries(originals)));
    const script = stash('baseline', '.cjs');
    if (!existsSync(script) || readFileSync(script, 'utf8') !== BASELINE) writeFileSync(script, BASELINE);
    const r = await runQuiet(process.execPath, [script, project.lib, config, overFile, project.dir], { cwd: project.dir, timeout, signal });
    if (r.timedOut || r.code !== 0) return null;
    return r.out.split('\n').map((l) => l.trim()).filter((l) => /error TS\d+/.test(l) && !NOISE.test(l));
  } catch {
    return null;
  }
}

/** The errors in `now` that `before` did not already have, counting repeats. */
export function newErrors(now, before) {
  const left = new Map();
  for (const l of before) left.set(typeErrorKey(l), (left.get(typeErrorKey(l)) ?? 0) + 1);
  const fresh = [];
  for (const l of now) {
    const k = typeErrorKey(l);
    const n = left.get(k) ?? 0;
    if (n > 0) left.set(k, n - 1);
    else fresh.push(l);
  }
  return fresh;
}
