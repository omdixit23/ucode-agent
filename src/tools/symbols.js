// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * symbols.js — a map of what this codebase declares, so "where is the tip
 * calculated" is one lookup rather than five greps.
 *
 * grep finds every line that mentions a name; almost all of them are uses,
 * and the one that matters is the declaration. This reads each source file
 * once and records only the declarations: functions, classes, components,
 * types, and the route a Next.js page answers on.
 *
 * The scan is by pattern, not by a parser. A parser would be exact but would
 * mean carrying TypeScript itself and paying its start-up on every lookup;
 * declarations are one of the few things regular expressions read reliably,
 * because they sit at the start of a line in formatted code. What this can
 * miss is a declaration written unusually — and a miss costs a grep, which
 * is where we started.
 *
 * The index is held per directory and rebuilt when a file's modified time
 * moves, so an edit is picked up without a rescan of everything.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolveIn, guard, result, walk } from './shared.js';

/** Files worth reading for declarations. */
const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|kts|cs|rb|php|swift|c|h|cc|cpp|cxx|hpp|hh)$/i;

/** How much of a file to read; a declaration past this is a generated file's. */
const MAX_BYTES = 400_000;

// Each rule: kind, a line pattern, which group is the name, and optionally
// `member` (only as a direct member of a class) or `top` (only at column 0).
// A rule whose kind is 'function' becomes a 'method' when it sits directly in
// a class — that is how Python, Ruby, PHP, Kotlin, Swift and Rust share one.
const JS = [
  // export function foo(...) / export default function foo(...)
  { kind: 'function', re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/ },
  // class Foo / export class Foo
  { kind: 'class', re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, scope: true },
  // const foo = (...) => / const foo = async (...) => / const foo = function
  { kind: 'function', re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/ },
  { kind: 'function', re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function/ },
  // type Foo = / interface Foo / enum Foo
  { kind: 'type', re: /^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*[<=]/ },
  { kind: 'type', re: /^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'type', re: /^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/ },
  // Inside a class: save(user) {  /  static async load() {  /  handle = () => {
  { kind: 'method', member: true, re: /^\s+(?:(?:public|private|protected|static|async|override|abstract|declare)\s+)*\*?\s*(#?[A-Za-z_$][\w$]*)\s*(?:<[^>(]*>)?\s*\(([^)]*)\)\s*(?::\s*[^{;=]+?)?\s*\{\s*$/,
    skip: (m) => /^(?:if|for|while|switch|catch|function|return|else|do|try|with|constructor)$/.test(m[1]) || /=>|function/.test(m[2]) },
  { kind: 'method', member: true, re: /^\s+(?:(?:public|private|protected|static|readonly|override|declare)\s+)*(#?[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/ },
];

const PY = [
  { kind: 'function', re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, member: 'either' },
  { kind: 'class', re: /^\s*class\s+([A-Za-z_]\w*)/, scope: true },
];

const GO = [
  { kind: 'method', re: /^func\s+\(\s*(?:\w+\s+)?\*?([\w.]+)(?:\[[^\]]*\])?\s*\)\s*(\w+)\s*[(\[]/, name: 2, ownerGroup: 1 },
  { kind: 'function', re: /^func\s+(\w+)\s*[(\[]/ },
  { kind: 'type', re: /^type\s+(\w+)(?:\[[^\]]*\])?\s+(?:struct|interface|func|map|chan|\*|\[|\w)/ },
];

const RUST = [
  { kind: 'function', re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:const|async|unsafe|default)\s+|extern\s+"[^"]*"\s+)*fn\s+(\w+)/, member: 'either' },
  { kind: 'type', re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|union|type)\s+(\w+)/, scope: true },
  { kind: 'scope', re: /^\s*(?:unsafe\s+)?impl\b(?:<[^>]*>)?\s+(?:[\w:<>,\s&']+?\s+for\s+)?([\w:]+)/, scope: true },
];

const MOD = '(?:public|private|protected|internal|static|final|abstract|sealed|partial|open|override|virtual|async|sealed|readonly|unsafe|new|extern|synchronized|native|default|strictfp|non-sealed)';
const NOT_A_METHOD = /^(?:if|for|foreach|while|switch|catch|using|lock|return|new|throw|else|do|try|when|fixed|synchronized|case)$/;
const NOT_A_TYPE = /^(?:return|new|throw|else|case|yield|await|assert|goto|using|var|in|is|as|not)$/;

const JAVA = [
  { kind: 'class', re: new RegExp(`^\\s*(?:${MOD}\\s+)*(?:class|record)\\s+(\\w+)`), scope: true },
  { kind: 'type', re: new RegExp(`^\\s*(?:${MOD}\\s+)*(?:@?interface|enum)\\s+(\\w+)`), scope: true },
  { kind: 'method', member: true, re: new RegExp(`^\\s+(?:${MOD}\\s+)*(?:<[^>]+>\\s+)?([\\w<>\\[\\],.?]+(?:\\s+[\\w<>\\[\\],.?]+)*)\\s+(\\w+)\\s*\\([^;{=]*\\)\\s*(?:throws\\s+[\\w., ]+)?\\s*\\{?\\s*$`),
    name: 2, skip: (m) => NOT_A_METHOD.test(m[2]) || NOT_A_TYPE.test(m[1].split(/\s+/)[0]) },
];

const CSHARP = [
  { kind: 'class', re: new RegExp(`^\\s*(?:${MOD}\\s+)*(?:class|record(?:\\s+class)?|struct|record\\s+struct)\\s+(\\w+)`), scope: true },
  { kind: 'type', re: new RegExp(`^\\s*(?:${MOD}\\s+)*(?:interface|enum)\\s+(\\w+)`), scope: true },
  { kind: 'method', member: true, re: new RegExp(`^\\s+(?:${MOD}\\s+)+(?:[\\w<>\\[\\],.?]+\\s+)+(\\w+)\\s*(?:<[^>]+>)?\\s*\\(`), skip: (m, line) => NOT_A_METHOD.test(m[1]) || /;\s*$/.test(line) && !/\)\s*;\s*$/.test(line) },
];

const KOTLIN = [
  { kind: 'class', re: /^\s*(?:(?:public|private|protected|internal|open|abstract|sealed|data|inner|inline|value|annotation|fun)\s+)*(?:class|object)\s+(\w+)/, scope: true },
  { kind: 'type', re: /^\s*(?:(?:public|private|protected|internal|sealed|fun)\s+)*(?:interface|enum\s+class|typealias)\s+(\w+)/, scope: true },
  { kind: 'function', re: /^\s*(?:(?:public|private|protected|internal|open|override|abstract|inline|suspend|operator|infix|tailrec|external)\s+)*fun\s+(?:<[^>]+>\s+)?(?:[\w.<>?]+\.)?(\w+)\s*\(/, member: 'either' },
];

const SWIFT = [
  { kind: 'class', re: /^\s*(?:(?:public|private|fileprivate|internal|open|final|@\w+(?:\([^)]*\))?)\s+)*(?:class|struct|actor)\s+(\w+)/, scope: true },
  { kind: 'type', re: /^\s*(?:(?:public|private|fileprivate|internal|open|indirect|@\w+(?:\([^)]*\))?)\s+)*(?:enum|protocol|extension|typealias)\s+(\w+)/, scope: true },
  { kind: 'function', re: /^\s*(?:(?:public|private|fileprivate|internal|open|final|static|class|override|mutating|nonmutating|@\w+(?:\([^)]*\))?)\s+)*func\s+(\w+)/, member: 'either' },
];

const RUBY = [
  { kind: 'class', re: /^\s*class\s+([A-Z]\w*(?:::\w+)*)/, scope: true },
  { kind: 'type', re: /^\s*module\s+([A-Z]\w*(?:::\w+)*)/, scope: true },
  { kind: 'function', re: /^\s*def\s+(?:self\.)?(\w+[?!=]?)/, member: 'either' },
];

const PHP = [
  { kind: 'class', re: /^\s*(?:(?:abstract|final|readonly)\s+)*class\s+(\w+)/, scope: true },
  { kind: 'type', re: /^\s*(?:interface|trait|enum)\s+(\w+)/, scope: true },
  { kind: 'function', re: /^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?(\w+)\s*\(/, member: 'either' },
];

const KEYWORD_CALL = /^(?:if|for|while|switch|return|sizeof|catch|else|do|case|defined|typeof|alignof|static_assert|__attribute__)$/;
const CPP = [
  { kind: 'class', re: /^\s*(?:template\s*<[^>]*>\s*)?(?:typedef\s+)?(?:class|struct)\s+(?:\w+\s+)?(\w+)\s*(?:final\s*)?(?::[^;{]*)?\{?\s*$/, scope: true },
  { kind: 'type', re: /^\s*(?:typedef\s+)?(?:enum(?:\s+class|\s+struct)?|union|namespace)\s+(\w+)\s*(?::[^;{]*)?\{?\s*$/, scope: true },
  // A definition at column 0: a return type, a name, parameters, and no ';'
  { kind: 'function', top: true, re: /^(?:(?:static|inline|extern|virtual|constexpr|const|unsigned|signed|struct|friend|explicit|template\s*<[^>]*>)\s+)*[A-Za-z_][\w:<>,]*(?:\s*[*&]+\s*|\s+)(~?[A-Za-z_][\w:]*)\s*\([^;]*$/,
    skip: (m, line) => KEYWORD_CALL.test(m[1]) || /;\s*$/.test(line) || /^\s*(?:return|else|goto|typedef)\b/.test(line) },
  // Directly inside a class or struct: save(int x); / int load() const { / Foo() = default; (declarations count)
  { kind: 'method', member: true, re: /^\s+(?:(?:static|inline|virtual|constexpr|explicit|friend|override|final|unsigned|signed|template\s*<[^>]*>)\s+)*(?:[A-Za-z_][\w:<>,]*(?:\s*[*&]+\s*|\s+)(?:const\s+)?)?(~?[A-Za-z_]\w*)\s*\(/,
    skip: (m, line) => KEYWORD_CALL.test(m[1]) || /^\s*(?:return|else|goto|typedef|using|delete|throw)\b/.test(line) || (/=/.test(line.split('(')[0]) && !/operator/.test(line)) },   // 'int n = compute(3);' is a field
];

const BY_EXT = {
  js: JS, jsx: JS, mjs: JS, cjs: JS, ts: JS, tsx: JS, mts: JS, cts: JS, vue: JS, svelte: JS,
  py: PY, go: GO, rs: RUST, java: JAVA, cs: CSHARP, kt: KOTLIN, kts: KOTLIN, swift: SWIFT,
  rb: RUBY, php: PHP, c: CPP, h: CPP, cc: CPP, cpp: CPP, cxx: CPP, hpp: CPP, hh: CPP,
};
const COMMENT_LINE = /^\s*(?:\/\/|\*(?=\s|\/|$)|\/\*|#)/;

/** A capitalised function in a .tsx file is a component, and worth saying so. */
const isComponent = (name, rel) => /^[A-Z]/.test(name) && /\.[jt]sx$/i.test(rel);

/**
 * The URL a Next.js app-router file answers on: src/app/blog/[slug]/page.tsx
 * is /blog/[slug]. Route groups in brackets-as-parens are not part of the path.
 */
export function routeFor(rel) {
  const m = rel.replace(/\\/g, '/').match(/(?:^|\/)app\/(.*)\/(page|route|layout)\.[jt]sx?$/i);
  if (!m) {
    if (/(?:^|\/)app\/(page|route|layout)\.[jt]sx?$/i.test(rel.replace(/\\/g, '/'))) return '/';
    return null;
  }
  const url = m[1].split('/').filter((s) => s && !/^\(.*\)$/.test(s)).join('/');
  return `/${url}`;
}

/**
 * Every declaration in one file's text, with the line it sits on.
 *
 * Classes (and Rust impl blocks) are tracked by indentation, so a method
 * knows which class holds it and only a direct member counts as a method.
 */
export function declarationsIn(rel, text) {
  const rules = BY_EXT[/\.([A-Za-z0-9]+)$/.exec(rel)?.[1]?.toLowerCase()] ?? JS;
  const found = [];
  const lines = text.split('\n');
  const scopes = [];          // { indent, name, member } for the classes around this line
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 400 || !line.trim()) continue;
    if (inBlock) { if (line.includes('*/')) inBlock = false; continue; }
    if (/^\s*\/\*/.test(line) && !line.includes('*/')) { inBlock = true; continue; }
    if (COMMENT_LINE.test(line)) continue;
    if (rules === CPP && /^\s*(?:public|private|protected|signals|slots)\s*:\s*$/.test(line)) continue;   // a label is not a member
    const indent = line.length - line.trimStart().length;
    while (scopes.length && indent <= scopes.at(-1).indent) scopes.pop();
    const holder = scopes.at(-1);
    if (holder && holder.member === null) holder.member = indent;
    const direct = holder && indent === holder.member ? holder.name : null;

    for (const rule of rules) {
      if (rule.top && indent !== 0) continue;
      if (rule.member === true && !direct) continue;
      const m = line.match(rule.re);
      if (!m || rule.skip?.(m, line)) continue;
      const name = m[rule.name ?? 1];
      if (rule.scope) scopes.push({ indent, name, member: null });
      if (rule.kind === 'scope') break;     // an impl block: a place for methods, not a name
      let kind = rule.kind;
      if (kind === 'function' && rule.member === 'either' && direct) kind = 'method';
      found.push({
        name,
        kind: isComponent(name, rel) && kind === 'function' ? 'component' : kind,
        ...(rule.ownerGroup ? { owner: m[rule.ownerGroup] } : kind === 'method' && direct ? { owner: direct } : {}),
        file: rel,
        line: i + 1,
        text: line.trim().slice(0, 160),
      });
      break; // one declaration to a line
    }
  }
  return found;
}

const indexes = new Map(); // root -> { files: Map<rel, {at, symbols}> }

/**
 * Read the declarations of every source file under `root`, reusing what was
 * read before for files whose modified time has not moved.
 */
export async function buildIndex(root) {
  let index = indexes.get(root);
  if (!index) { index = { files: new Map() }; indexes.set(root, index); }

  const rels = (await walk(root, {})).filter((rel) => SOURCE.test(rel));
  const seen = new Set();

  await Promise.all(rels.map(async (rel) => {
    seen.add(rel);
    const abs = path.join(root, rel);
    let stat;
    try { stat = await fs.stat(abs); } catch { return; }
    if (stat.size > MAX_BYTES) return;
    const had = index.files.get(rel);
    if (had && had.at === stat.mtimeMs) return; // unchanged since last time
    const text = await fs.readFile(abs, 'utf8').catch(() => null);
    if (text === null) return;
    index.files.set(rel, { at: stat.mtimeMs, symbols: declarationsIn(rel, text) });
  }));

  for (const rel of [...index.files.keys()]) if (!seen.has(rel)) index.files.delete(rel);

  const symbols = [];
  for (const { symbols: s } of index.files.values()) symbols.push(...s);
  return { symbols, fileCount: index.files.size };
}

/** Forget what was read, so the next lookup starts clean. */
export function clearIndex() { indexes.clear(); }

const KINDS = new Set(['function', 'class', 'type', 'component', 'method']);

/**
 * Where a name is declared. An exact match wins; failing that, anything
 * containing it, so a half-remembered name still lands.
 */
export async function findSymbol({ name, kind, path: p = '.' }) {
  const wanted = String(name ?? '').trim();
  if (!wanted) {
    return result('Pass the name of a function, component, class or type to look for.', 'nothing to look for');
  }

  const target = resolveIn(p || '.', 'find_symbol', 'path');
  await guard(target, `read ${target.abs}`);

  const { symbols, fileCount } = await buildIndex(target.abs);
  const pool = kind && KINDS.has(kind) ? symbols.filter((s) => s.kind === kind) : symbols;

  const lower = wanted.toLowerCase();
  let hits = pool.filter((s) => s.name === wanted);
  let how = 'exactly';
  if (!hits.length) {
    hits = pool.filter((s) => s.name.toLowerCase() === lower);
    how = 'ignoring case';
  }
  if (!hits.length) {
    hits = pool.filter((s) => s.name.toLowerCase().includes(lower));
    how = 'containing';
  }

  if (!hits.length) {
    return result(
      `Nothing declared as "${wanted}" in ${target.show} (read ${fileCount} source files).\n` +
      'It may be imported from a package, spelled differently, or built at runtime — grep will find uses.',
      'not declared here'
    );
  }

  hits.sort((a, b) => a.name.length - b.name.length || a.file.localeCompare(b.file));
  const shown = hits.slice(0, 25);
  const lines = shown.map((s) => {
    const route = routeFor(s.file);
    return `${s.file}:${s.line}  ${s.kind}  ${s.owner ? `${s.owner}.` : ''}${s.name}${route ? `  [route ${route}]` : ''}\n    ${s.text}`;
  });

  const more = hits.length > shown.length ? `\n[${hits.length - shown.length} more]` : '';
  return result(
    `Declared ${how} "${wanted}":\n\n${lines.join('\n')}${more}`,
    `${hits.length} declaration${hits.length === 1 ? '' : 's'}`
  );
}

/**
 * What a file declares, and what a folder's files declare — the shape of the
 * code without reading all of it.
 */
export async function outline({ path: p = '.' }) {
  const target = resolveIn(p || '.', 'outline', 'path');
  await guard(target, `read ${target.abs}`);

  const stat = await fs.stat(target.abs).catch(() => null);
  if (stat?.isFile()) {
    const text = await fs.readFile(target.abs, 'utf8').catch(() => '');
    const found = declarationsIn(target.show, text);
    if (!found.length) return result(`${target.show} declares nothing this can see.`, 'nothing declared');
    return result(
      `${target.show}\n` + found.map((s) => `  ${s.line}: ${s.kind} ${s.owner ? `${s.owner}.` : ''}${s.name}`).join('\n'),
      `${found.length} declaration${found.length === 1 ? '' : 's'}`
    );
  }

  const { symbols, fileCount } = await buildIndex(target.abs);
  if (!symbols.length) return result(`No declarations found under ${target.show}.`, 'nothing declared');

  const byFile = new Map();
  for (const s of symbols) {
    if (!byFile.has(s.file)) byFile.set(s.file, []);
    byFile.get(s.file).push(s);
  }

  const files = [...byFile.keys()].sort();
  const shown = files.slice(0, 60);
  const body = shown.map((f) => {
    const route = routeFor(f);
    const names = byFile.get(f).map((s) => s.name).slice(0, 12).join(', ');
    return `${f}${route ? `  [route ${route}]` : ''}\n  ${names}`;
  });

  const more = files.length > shown.length ? `\n[${files.length - shown.length} more files]` : '';
  return result(
    `${symbols.length} declarations across ${fileCount} files in ${target.show}:\n\n${body.join('\n')}${more}`,
    `${symbols.length} declarations`
  );
}
