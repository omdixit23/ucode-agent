// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * context.js — what the model knows about the project before it asks.
 *
 * Two things go into the system prompt at the start of every turn:
 *
 *   the project map   every file, and the names each code file exports, so the
 *                     model can go straight to the right file instead of
 *                     spending round trips on list_dir and grep to find it
 *
 *   project memory    UCODE.md — the stack, the commands, the conventions, the
 *                     preferences — written once, remembered every session
 */

import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { declarationsIn } from '../tools/symbols.js';
import { walk } from '../tools/shared.js';

export const MEMORY_FILE = 'UCODE.md';
export const GLOBAL_MEMORY = path.join(os.homedir(), '.ucode', MEMORY_FILE);

const MAP_CHARS = 8_000;
const WALK_LIMIT = 60_000;
const MEMORY_CHARS = 6_000;
const AGENTS_TOTAL = 12_000;
const SUB_NOTE_CHARS = 1_500;
const SYMBOL_BYTES = 120_000;
const SYMBOLS_PER_FILE = 8;
const SOURCE_PER_DIR = 30;
const OTHER_PER_DIR = 6;

/** Source extensions and what to call them: what makes a folder "code". */
const LANG = {
  js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', jsx: 'JavaScript',
  ts: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript', tsx: 'TypeScript',
  vue: 'Vue', svelte: 'Svelte', astro: 'Astro', py: 'Python', go: 'Go', rs: 'Rust',
  java: 'Java', kt: 'Kotlin', kts: 'Kotlin', scala: 'Scala', groovy: 'Groovy',
  cs: 'C#', fs: 'F#', vb: 'Visual Basic', rb: 'Ruby', php: 'PHP',
  c: 'C', h: 'C', cc: 'C++', cpp: 'C++', cxx: 'C++', hpp: 'C++', hh: 'C++', m: 'Objective-C', mm: 'Objective-C',
  swift: 'Swift', dart: 'Dart', ex: 'Elixir', exs: 'Elixir', erl: 'Erlang', hs: 'Haskell',
  lua: 'Lua', sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', sql: 'SQL',
  r: 'R', jl: 'Julia', clj: 'Clojure', zig: 'Zig', nim: 'Nim', ml: 'OCaml', pl: 'Perl',
};
const CODE = new RegExp(`\\.(?:${Object.keys(LANG).join('|')})$`, 'i');
const CODE_IN_MAP = new RegExp(`\\.(?:${Object.keys(LANG).join('|')})(?![\\w-])`, 'i');

/** Files that say what a folder is: a package, a build, a project. */
const MANIFEST = /^(?:package\.json|go\.mod|Cargo\.toml|pyproject\.toml|setup\.py|requirements\.txt|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|build\.sbt|Gemfile|composer\.json|mix\.exs|pubspec\.yaml|Package\.swift|CMakeLists\.txt|Makefile|deno\.json|tsconfig\.json|Dockerfile|[\w.-]+\.(?:csproj|fsproj|sln))$/;
/** A manifest that makes a folder a package of its own, for the monorepo line. */
const PACKAGE = /^(?:package\.json|go\.mod|Cargo\.toml|pyproject\.toml|setup\.py|pom\.xml|build\.gradle(?:\.kts)?|build\.sbt|Gemfile|composer\.json|mix\.exs|pubspec\.yaml|Package\.swift|deno\.json|[\w.-]+\.(?:csproj|fsproj))$/;
const DOCS = /\.(?:md|mdx|txt|rst|adoc)$/i;
const CONFIG = /\.(?:json|ya?ml|toml|ini|cfg|conf|env|lock)$/i;

// Files the map never needs to name.
const NOISE = /(^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|.*\.map|.*\.min\.[jc]ss?|\.DS_Store|next-env\.d\.ts)$/i;

const extOf = (f) => (/\.([A-Za-z0-9]+)$/.exec(f)?.[1] ?? '').toLowerCase();

/** Parsed symbols, kept per file until the file's mtime changes. */
const symbolCache = new Map();

function symbolsIn(file, text) {
  const found = [];
  const add = (name) => { if (name && !found.includes(name)) found.push(name); };

  if (/\.py$/i.test(file)) {
    for (const m of text.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/gm)) add(m[1]);
  } else if (/\.go$/i.test(file)) {
    for (const m of text.matchAll(/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)/gm)) add(m[1]);
    for (const m of text.matchAll(/^type\s+([A-Z]\w*)/gm)) add(m[1]);
  } else if (/\.rs$/i.test(file)) {
    for (const m of text.matchAll(/^pub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+(\w+)/gm)) add(m[1]);
  } else if (/\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(file)) {
    for (const m of text.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)) add(m[1]);
    if (/export\s+default\s+(?:async\s+)?function\s*\(/.test(text)) add('default');
    for (const m of text.matchAll(/export\s*\{([^}]+)\}/g)) {
      for (const part of m[1].split(',')) add(part.trim().split(/\s+as\s+/).pop());
    }
  } else {
    // Every other language: the declarations the symbol tool knows, types first.
    const decls = declarationsIn(file, text);
    for (const kind of ['class', 'type', 'function']) for (const d of decls) if (d.kind === kind) add(d.name);
  }

  return found.slice(0, SYMBOLS_PER_FILE);
}

async function symbolsFor(root, rel) {
  const abs = path.join(root, rel);
  try {
    const stat = await fs.stat(abs);
    if (stat.size > SYMBOL_BYTES) return [];
    const cached = symbolCache.get(abs);
    if (cached && cached.mtime === stat.mtimeMs) return cached.symbols;
    const symbols = symbolsIn(rel, await fs.readFile(abs, 'utf8'));
    symbolCache.set(abs, { mtime: stat.mtimeMs, symbols });
    return symbols;
  } catch {
    return [];
  }
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const top = (counts, n) => [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);

/** How a file ranks when a folder has more than fits: manifests, source, config, docs, the rest. */
const rank = (f) => (MANIFEST.test(path.posix.basename(f)) ? 0 : CODE.test(f) ? 1 : CONFIG.test(f) ? 2 : DOCS.test(f) ? 3 : 4);

/**
 * A compact outline of the project: what languages it is written in, its
 * packages when there are several, then folders with their files and what
 * each code file exports. The whole tree is counted, so a project with 500
 * documents and 300 source files still shows its source; only what is
 * written out is bounded, so a large repository costs a fixed amount of
 * context rather than all of it.
 */
export async function projectMap(root) {
  const all = (await walk(root, { limit: WALK_LIMIT })).filter((f) => !NOISE.test(f));
  if (all.length === 0) return '(the folder is empty — this is a new project)';

  // One pass over the tree: per folder its own files and, counting everything
  // below it, how many are source and what kinds of file there are.
  const dirs = new Map();
  const dirOf = (d) => {
    let e = dirs.get(d);
    if (!e) {
      e = { files: [], source: 0, total: 0, exts: new Map(), kids: new Set() };
      dirs.set(d, e);
      if (d !== '.') dirOf(path.posix.dirname(d)).kids.add(d);
    }
    return e;
  };
  dirOf('.');
  const langs = new Map();
  const manifests = [];
  for (const f of all) {
    const d = path.posix.dirname(f);
    const name = path.posix.basename(f);
    dirOf(d).files.push(f);
    const isSource = CODE.test(f);
    const ext = extOf(f) || name;
    if (isSource) langs.set(LANG[extOf(f)], (langs.get(LANG[extOf(f)]) ?? 0) + 1);
    if (PACKAGE.test(name)) manifests.push({ dir: d, name });
    for (let a = d; ; a = path.posix.dirname(a)) {
      const e = dirOf(a);
      e.total++;
      if (isSource) e.source++;
      e.exts.set(ext, (e.exts.get(ext) ?? 0) + 1);
      if (a === '.') break;
    }
  }
  const sourceCount = dirs.get('.').source;

  const head = [];
  if (sourceCount) {
    head.push(`Code: ${top(langs, 8).map(([l, n]) => `${n} ${l}`).join(', ')} (of ${all.length}${all.length >= WALK_LIMIT ? '+' : ''} files)`);
  }
  // Several packages in one repository: name each, with its language.
  const pkgs = [...new Map(manifests.filter((m) => m.dir !== '.').map((m) => [m.dir, m])).values()]
    .sort((a, b) => dirs.get(b.dir).source - dirs.get(a.dir).source || a.dir.localeCompare(b.dir));
  if (pkgs.length) {
    const shown = pkgs.slice(0, 14).map((p) => {
      const inside = all.filter((f) => f.startsWith(`${p.dir}/`) && CODE.test(f));
      const l = new Map();
      for (const f of inside) l.set(LANG[extOf(f)], (l.get(LANG[extOf(f)]) ?? 0) + 1);
      const main = top(l, 1)[0]?.[0];
      return `${p.dir} (${p.name}${inside.length ? `, ${plural(inside.length, 'source file')}${main ? `, mostly ${main}` : ''}` : ''})`;
    });
    head.push(`Packages: ${shown.join('; ')}${pkgs.length > 14 ? `; … ${pkgs.length - 14} more` : ''}`);
  }

  // Folders worth listing file by file: any with source or a manifest of its own.
  const interesting = (d) => d === '.' || dirs.get(d).source > 0 || dirs.get(d).files.some((f) => MANIFEST.test(path.posix.basename(f)));
  const depth = (d) => (d === '.' ? 0 : d.split('/').length);
  const order = [...dirs.keys()].filter(interesting)
    .sort((a, b) => depth(a) - depth(b) || dirs.get(b).source - dirs.get(a).source || a.localeCompare(b));

  const kinds = (e) => top(e.exts, 3).map(([x, n]) => `${n} ${/^\w+$/.test(x) && !x.includes('.') ? `.${x}` : x}`).join(', ');
  const blockFor = async (d) => {
    const e = dirs.get(d);
    const files = [...e.files].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const src = files.filter((f) => CODE.test(f));
    const shownSrc = src.slice(0, SOURCE_PER_DIR);
    const others = files.filter((f) => !CODE.test(f)).slice(0, OTHER_PER_DIR);
    const symbols = await Promise.all(shownSrc.map((f) => symbolsFor(root, f)));
    const lines = [d === '.' ? './' : `${d}/`];
    const take = new Set([...shownSrc, ...others]);
    for (const f of files) {
      if (!take.has(f)) continue;
      const i = shownSrc.indexOf(f);
      const name = path.posix.basename(f);
      lines.push(`  ${i >= 0 && symbols[i].length ? `${name} · ${symbols[i].join(', ')}` : name}`);
    }
    if (files.length > take.size) {
      const rest = new Map();
      for (const f of files) if (!take.has(f)) rest.set(extOf(f) || 'other', (rest.get(extOf(f) || 'other') ?? 0) + 1);
      lines.push(`  … ${files.length - take.size} more files (${top(rest, 3).map(([x, n]) => `${n} .${x}`).join(', ')})`);
    }
    // Folders with nothing to read in them: one line, not a listing.
    const quiet = [...e.kids].filter((k) => !interesting(k)).sort();
    for (const k of quiet.slice(0, 6)) lines.push(`  ${path.posix.basename(k)}/ · ${plural(dirs.get(k).total, 'file')} (${kinds(dirs.get(k))})`);
    if (quiet.length > 6) lines.push(`  … ${quiet.length - 6} more folders with no code`);
    return lines.length > 1 ? lines.join('\n') : '';   // a folder of only sub-folders says nothing itself
  };

  let size = head.join('\n').length;
  const chosen = [];
  const done0 = new Set();
  for (const d of order) {
    const block = await blockFor(d);
    if (!block) { done0.add(d); continue; }
    if (size + block.length + 1 > MAP_CHARS) break;
    chosen.push([d, block]);
    size += block.length + 1;
  }
  const done = new Set([...chosen.map(([d]) => d), ...done0]);
  const left = order.filter((d) => !done.has(d));
  const tail = [];
  if (left.length) {
    const big = left.sort((a, b) => dirs.get(b).source - dirs.get(a).source).slice(0, 5)
      .map((d) => `${d}/ (${plural(dirs.get(d).source, 'source file')})`);
    tail.push(`… ${plural(left.length, 'more folder')} not listed; most code in ${big.join(', ')}`);
  }
  if (all.length >= WALK_LIMIT) tail.push(`… the project has ${WALK_LIMIT}+ files; the rest are not counted`);

  return [...head, ...chosen.sort((a, b) => a[0].localeCompare(b[0])).map(([, b]) => b), ...tail].join('\n');
}

/**
 * Is there any code here yet?
 *
 * Answered from the map that has just been built rather than by walking the
 * tree a second time: the map's first line counts the source in the whole
 * tree, so it is right even when the files themselves are not listed. A
 * folder with no code in it has nothing to look up, rename or type-check, so
 * the tools that do those things are dead weight in every request of the turn.
 */
export function hasCode(map) {
  const text = String(map ?? '');
  return /^Code: /m.test(text) || CODE_IN_MAP.test(text);
}

async function readCapped(file, limit = MEMORY_CHARS) {
  try {
    const text = (await fs.readFile(file, 'utf8')).trim();
    if (!text) return '';
    return text.length > limit ? `${text.slice(0, limit)}\n… (cut: ${path.basename(file)} is longer than ${limit} characters)` : text;
  } catch {
    return '';
  }
}

/** The folder holding .git, at or above `dir`; null when the folder is not in a repository. */
export function gitRootOf(dir) {
  let d = path.resolve(dir);
  for (let i = 0; i < 40; i++) {
    if (existsSync(path.join(d, '.git'))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

/** A folder's own agent instructions: AGENTS.md, or CLAUDE.md where there is none. */
async function agentFileIn(dir, limit) {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const text = await readCapped(path.join(dir, name), limit);
    if (text) return { name, file: path.join(dir, name), text };
  }
  return null;
}

/**
 * Standing instructions: ~/.ucode/UCODE.md for how you like to work anywhere,
 * then the project's AGENTS.md (or CLAUDE.md) from the repository root down to
 * this folder, nearest last so it wins, then UCODE.md the same way. Nothing above
 * the repository root is read, and with no repository only this folder is.
 */
export async function loadMemory(root) {
  const here = path.resolve(root);
  const personal = await readCapped(GLOBAL_MEMORY);
  const gitTop = gitRootOf(here);
  const chain = [here];
  if (gitTop) for (let d = here; d !== gitTop && chain.length < 20;) { d = path.dirname(d); chain.push(d); }

  // Nearest first while the room lasts, so what is cut is the far-away file.
  const found = [];
  let used = 0;
  let cut = 0;
  for (const dir of chain) {
    const room = AGENTS_TOTAL - used;
    const hit = room > 200 ? await agentFileIn(dir, Math.min(MEMORY_CHARS, room)) : null;
    if (hit) { found.push(hit); used += hit.text.length; } else if (room <= 200 && (await agentFileIn(dir, 1))) cut++;
  }
  // UCODE.md walks up like the agent files do, so one in the repository root is read from a sub-folder.
  const memories = [];
  for (const dir of chain) {
    const text = await readCapped(path.join(dir, MEMORY_FILE));
    if (text) memories.push({ dir, text });
  }
  const parts = [];
  if (personal) parts.push(`From ~/.ucode/${MEMORY_FILE} (applies everywhere):\n${personal}`);
  for (const a of found.reverse()) {
    const rel = path.relative(here, a.file).split(path.sep).join('/');
    parts.push(`From ${rel.includes('/') ? rel : `./${rel}`} (${rel.includes('/') ? 'instructions for coding agents from higher up in this repository' : "this project's instructions for coding agents"}):\n${a.text}`);
  }
  if (cut) parts.push(`(${plural(cut, 'more instruction file')} higher up were left out to keep this short)`);
  for (const m of memories.reverse()) {
    parts.push(m.dir === here
      ? `From ./${MEMORY_FILE} (this project):\n${m.text}`
      : `From ${path.relative(here, path.join(m.dir, MEMORY_FILE)).split(path.sep).join('/')} (this project's memory, from higher up in this repository):\n${m.text}`);
  }
  return parts.join('\n\n');
}

/**
 * Instructions that live in a sub-folder, said when the first file in it is
 * edited: "backend/AGENTS.md says ...". `seen` remembers what was already
 * said, so each file is told once. Returns '' when there is nothing new.
 */
export async function subfolderNotes(root, file, seen) {
  const base = path.resolve(root);
  let dir = path.dirname(path.resolve(file));
  const chain = [];
  while (dir !== base && !path.relative(base, dir).startsWith('..') && !path.isAbsolute(path.relative(base, dir)) && chain.length < 20) {
    chain.push(dir);
    dir = path.dirname(dir);
  }
  const notes = [];
  let room = SUB_NOTE_CHARS * 2;
  for (const d of chain) {
    if (seen.has(d)) continue;
    seen.add(d);
    const hit = room > 0 ? await agentFileIn(d, Math.min(SUB_NOTE_CHARS, room)) : null;
    if (!hit) continue;
    room -= hit.text.length;
    notes.push(`Instructions for ${path.relative(base, d).split(path.sep).join('/')}/ (from its ${hit.name}):\n${hit.text}`);
  }
  return notes.reverse().join('\n\n');
}

/** Append one note to this project's UCODE.md, creating it if needed. */
export async function remember(root, note) {
  const file = path.join(root, MEMORY_FILE);
  let existing = '';
  try {
    existing = await fs.readFile(file, 'utf8');
  } catch {
    existing = `# Project memory\n\nucode reads this at the start of every session in this folder.\n\n`;
  }
  const line = `- ${String(note).trim().replace(/\s+/g, ' ')}\n`;
  const sep = existing.endsWith('\n') ? '' : '\n';
  await fs.writeFile(file, existing + sep + line, 'utf8');
  return file;
}
