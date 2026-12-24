// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * rename.js — renaming a name everywhere it is that name.
 *
 * Most failed edits are a find-and-replace that matched too much: renaming
 * `id` rewrites `width`, `idle` and every `id` inside a string or a comment,
 * and the model then spends three steps undoing it. The fix is not a bigger
 * regular expression — it is to stop treating code as text.
 *
 * For JavaScript and TypeScript the project's own TypeScript does the rename,
 * the way an editor does: it knows which uses are the same variable, follows
 * an import to the file that exports it, and writes `{ id: key }` for a
 * shorthand property. Without TypeScript (or for other languages) a word-level
 * rename walks the file as code: it knows where a string, a regular
 * expression, a template, an f-string and a comment begin and end per
 * language, renames only a whole name in actual code, and says what it left
 * alone — so a rename that missed something is never a silent one.
 */

import { promises as fs, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ToolFailure } from '../core/failure.js';
import { remember, settle } from '../core/undo.js';
import { resolveIn, guard, result, walk, writeTracked, getRoot } from './shared.js';
import { decode, encode } from './textfile.js';

/** File type -> the language rules its text follows. */
const LANG = [
  [/\.[cm]?ts$/i, 'ts'], // no markup in a plain .ts file, so `<T>x` is a cast there
  [/\.(?:[cm]?[jt]sx?)$/i, 'js'],
  [/\.pyw?$/i, 'py'],
  [/\.(?:java|kts?|c|h|cc|cpp|hpp|cs|go|rs|swift|scala|dart)$/i, 'c'],
];
const SOURCE = /\.(?:[cm]?[jt]sx?|pyw?|java|kts?|c|h|cc|cpp|hpp|cs|go|rs|swift|scala|dart)$/i;
const IDENT = /^[A-Za-z_$][\w$]*$/;
const wordChar = (c) => c !== undefined && /[\w$]/.test(c);
const langOf = (file) => LANG.find(([re]) => re.test(file))?.[1];

/** After one of these a `/` begins a regular expression rather than dividing. */
const REGEX_AFTER = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const REGEX_WORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'yield', 'await']);

/**
 * Rename `from` to `to` in one file's text, skipping strings and comments.
 * `lang` is 'js' (markup allowed), 'ts', 'py' or 'c'; without it every comment style is honoured.
 * Returns the new text, the 1-based lines that changed, and the places the
 * name was left alone: [{ line, in: 'a string' | 'a comment' | 'a pattern' }].
 */
export function renameIn(text, from, to, lang) {
  const out = [];
  const lines = [];
  const skipped = [];
  let line = 1;
  let i = 0;
  const n = text.length;

  const slashComments = lang !== 'py';
  const hashComments = lang === 'py' || lang === undefined;
  const regexes = lang === 'js' || lang === 'ts' || lang === undefined;
  const templates = regexes;
  const markup = lang === 'js'; // JSX: the text between tags is page text, not code

  // Where we are: code, or inside something that is not code.
  let mode = 'code';
  let quote = '';
  let triple = false;
  let fstring = false;
  // Template literals and f-strings hold code in braces, so the nesting is tracked.
  const stack = [];
  let jsx = 0; // elements open in the markup being read
  let closing = false; // inside a closing tag
  let tagName = false; // the next word is the tag's name
  let lastSig = '';
  let lastWord = '';
  let inRegexClass = false;

  const sees = (at, what) => {
    if (text[at] !== from[0] || !text.startsWith(from, at)) return;
    if (wordChar(text[at - 1]) || wordChar(text[at + from.length])) return;
    if (skipped[skipped.length - 1]?.line !== line) skipped.push({ line, in: what });
  };
  const where = { string: 'a string', template: 'a string', 'line-comment': 'a comment', 'block-comment': 'a comment', regex: 'a pattern', 'jsx-text': 'page text' };
  // Back from markup to code once the outermost element closes.
  const leave = () => { mode = 'code'; lastSig = ')'; lastWord = ''; };

  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '\n') line++;

    if (mode === 'line-comment') {
      if (c === '\n') mode = 'code'; else sees(i, where[mode]);
      out.push(c); i++; continue;
    }
    if (mode === 'block-comment') {
      if (c === '*' && next === '/') { out.push('*/'); i += 2; mode = 'code'; continue; }
      sees(i, where[mode]);
      out.push(c); i++; continue;
    }
    if (mode === 'regex') {
      if (c === '\\') { out.push(c, next ?? ''); i += 2; continue; }
      if (c === '[') inRegexClass = true;
      else if (c === ']') inRegexClass = false;
      else if (c === '/' && !inRegexClass) { mode = 'code'; lastSig = ')'; }
      else if (c === '\n') mode = 'code'; // not a regex after all
      sees(i, where.regex);
      out.push(c); i++; continue;
    }
    if (mode === 'string') {
      if (c === '\\') { out.push(c, next ?? ''); i += 2; continue; }
      if (fstring && c === '{' && next === '{') { out.push('{{'); i += 2; continue; }
      if (fstring && c === '{') {
        stack.push({ back: 'string', quote, triple, fstring, depth: 0 });
        mode = 'code'; out.push(c); i++; continue;
      }
      if (triple ? text.startsWith(quote.repeat(3), i) : c === quote) {
        mode = 'code'; lastSig = quote; lastWord = '';
        const len = triple ? 3 : 1;
        out.push(text.slice(i, i + len)); i += len; quote = ''; triple = false; fstring = false;
        continue;
      }
      if (c === '\n' && !triple) { mode = 'code'; quote = ''; fstring = false; } // an unterminated quote
      else sees(i, where.string);
      out.push(c); i++; continue;
    }
    if (mode === 'template') {
      if (c === '\\') { out.push(c, next ?? ''); i += 2; continue; }
      if (c === '`') { mode = stack.pop()?.back ?? 'code'; lastSig = '`'; out.push(c); i++; continue; }
      if (c === '$' && next === '{') { stack.push({ back: 'template', depth: 0 }); mode = 'code'; out.push('${'); i += 2; continue; }
      sees(i, where.template);
      out.push(c); i++; continue;
    }

    if (mode === 'jsx-text') {
      if (c === '{') { stack.push({ back: 'jsx-text', depth: 0, jsx }); jsx = 0; mode = 'code'; lastSig = '{'; out.push(c); i++; continue; }
      if (c === '<' && /[A-Za-z_$>/]/.test(next ?? '')) {
        closing = next === '/'; tagName = true; mode = 'jsx-tag';
        out.push(closing ? '</' : '<'); i += closing ? 2 : 1; continue;
      }
      sees(i, where[mode]);
      out.push(c); i++; continue;
    }
    if (mode === 'jsx-tag') {
      if (c === '"' || c === "'") { // an attribute's text: it has no escapes
        const end = text.indexOf(c, i + 1);
        const stop = end === -1 ? n : end + 1;
        for (let k = i; k < stop; k++) { if (text[k] === '\n') line++; sees(k, 'a string'); }
        out.push(text.slice(i, stop)); i = stop; continue;
      }
      if (c === '{') { stack.push({ back: 'jsx-tag', depth: 0, jsx }); jsx = 0; mode = 'code'; lastSig = '{'; out.push(c); i++; continue; }
      if (c === '/' && next === '>') { out.push('/>'); i += 2; if (jsx) mode = 'jsx-text'; else leave(); continue; }
      if (c === '>') {
        out.push(c); i++;
        if (closing) { jsx--; if (jsx > 0) mode = 'jsx-text'; else { jsx = 0; leave(); } } else { jsx++; mode = 'jsx-text'; }
        continue;
      }
      if (/[A-Za-z_$]/.test(c)) {
        let j = i;
        while (j < n && /[\w$.:-]/.test(text[j])) j++;
        const token = text.slice(i, j);
        const first = token.split('.')[0]; // <Card.Title>: the component is the first part
        if (tagName && first === from) {
          out.push(to, token.slice(first.length));
          if (lines[lines.length - 1] !== line) lines.push(line);
        } else {
          if (!tagName && token === from) sees(i, 'a tag attribute');
          out.push(token);
        }
        tagName = false; i = j; continue;
      }
      out.push(c); i++; continue;
    }

    // mode === 'code'
    if (markup && c === '<' && /[A-Za-z_$>]/.test(next ?? '') && (REGEX_AFTER.has(lastSig) || REGEX_WORDS.has(lastWord))) {
      jsx = 0; closing = false; tagName = true; mode = 'jsx-tag'; out.push(c); i++; continue;
    }
    if (slashComments && c === '/' && next === '/') { mode = 'line-comment'; out.push('//'); i += 2; continue; }
    if (slashComments && c === '/' && next === '*') { mode = 'block-comment'; out.push('/*'); i += 2; continue; }
    if (hashComments && c === '#') { mode = 'line-comment'; out.push(c); i++; continue; }
    if (lang === 'js' && c === '#' && next === '!' && i === 0) { mode = 'line-comment'; out.push(c); i++; continue; }
    if (c === '"' || c === "'") {
      mode = 'string'; quote = c;
      triple = lang === 'py' && text.startsWith(c.repeat(3), i);
      // An f-string's prefix was read as a word just before the quote.
      fstring = lang === 'py' && /^(?:[rRbBuU]?[fF]|[fF][rRbB]?)$/.test(lastWord) && text.slice(i - lastWord.length, i) === lastWord;
      const len = triple ? 3 : 1;
      out.push(text.slice(i, i + len)); i += len; continue;
    }
    if (templates && c === '`') { mode = 'template'; out.push(c); i++; continue; }
    if (lang === 'c' && c === '`') { // Go raw strings: no escapes at all
      const end = text.indexOf('`', i + 1);
      const stop = end === -1 ? n : end + 1;
      for (let k = i; k < stop; k++) { if (text[k] === '\n') line++; sees(k, 'a string'); }
      out.push(text.slice(i, stop)); i = stop; continue;
    }
    if (regexes && c === '/' && (REGEX_AFTER.has(lastSig) || REGEX_WORDS.has(lastWord)) && next !== '/' && next !== '*' && next !== '>' && lastSig !== '<') {
      mode = 'regex'; inRegexClass = false; out.push(c); i++; continue;
    }
    if (c === '{' && stack.length) stack[stack.length - 1].depth++;
    if (c === '}' && stack.length) {
      const top = stack[stack.length - 1];
      if (top.depth === 0) {
        stack.pop();
        mode = top.back;
        if (top.jsx !== undefined) jsx = top.jsx;
        if (top.back === 'string') { quote = top.quote; triple = top.triple; fstring = top.fstring; }
        out.push(c); i++; continue;
      }
      top.depth--;
    }

    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < n && wordChar(text[j])) j++;
      const word = text.slice(i, j);
      if (word === from && !wordChar(text[i - 1])) {
        out.push(to);
        if (lines[lines.length - 1] !== line) lines.push(line);
      } else {
        out.push(word);
      }
      lastWord = word; lastSig = word[word.length - 1];
      i = j;
      continue;
    }

    if (!/\s/.test(c)) { lastSig = c; if (!/[\w$]/.test(c)) lastWord = ''; }
    out.push(c);
    i++;
  }

  return { text: out.join(''), lines, skipped };
}

// ---------------------------------------------------------------------------
// With the project's own TypeScript
// ---------------------------------------------------------------------------

/** The project's typescript, found the way its build finds it; null if it has none. */
async function projectTypeScript(from) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const entry = path.join(dir, 'node_modules', 'typescript', 'lib', 'typescript.js');
    if (existsSync(entry)) {
      try {
        const mod = await import(pathToFileURL(entry).href);
        const ts = mod.default ?? mod;
        return ts.createLanguageService ? { ts, dir } : null;
      } catch { return null; }
    }
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * Rename through TypeScript's language service. Resolves to
 * { edits: Map(abs -> [{ start, end, text }]), groups, outside } or null when
 * TypeScript cannot be had here (the word-level rename then runs).
 */
async function renameWithTypeScript(from, to, files, scope, more = []) {
  const found = await projectTypeScript(getRoot());
  if (!found) return null;
  const { ts, dir } = found;
  // The rest of the project is in the program too, so uses outside the path are found (and reported).
  let names = [...new Set([...files, ...more])];
  let options = { allowJs: true, checkJs: false, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, noEmit: true };
  const config = ts.findConfigFile(getRoot(), ts.sys.fileExists);
  if (config) {
    const read = ts.readConfigFile(config, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(read.config ?? {}, ts.sys, path.dirname(config));
    options = { ...parsed.options, allowJs: true, noEmit: true };
    names = [...new Set([...parsed.fileNames, ...names])];
  }
  const host = {
    getScriptFileNames: () => names,
    getScriptVersion: () => '1',
    getScriptSnapshot: (file) => {
      try { return ts.ScriptSnapshot.fromString(ts.sys.readFile(file) ?? readFileSync(file, 'utf8')); } catch { return undefined; }
    },
    getCurrentDirectory: () => dir,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  };
  const service = ts.createLanguageService(host, ts.createDocumentRegistry());
  try {
    const program = service.getProgram();
    const inScope = (abs) => scope(abs);
    const covered = new Set();
    const edits = new Map();
    const groups = [];
    const outside = new Set();
    const prefs = { providePrefixAndSuffixTextForRename: true, allowRenameOfImportPath: false };
    for (const file of files) {
      const source = program.getSourceFile(file);
      if (!source) continue;
      const hits = [];
      const visit = (node) => {
        if (node.kind === ts.SyntaxKind.Identifier && node.text === from) hits.push(node.getStart(source));
        ts.forEachChild(node, visit);
      };
      visit(source);
      for (const at of hits) {
        if (covered.has(`${file}:${at}`)) continue;
        const info = service.getRenameInfo(file, at, prefs);
        if (!info.canRename) { covered.add(`${file}:${at}`); continue; } // a built-in, or a name from a library
        const spots = service.findRenameLocations(file, at, false, false, prefs) ?? [];
        const group = [];
        for (const s of spots) {
          const key = `${s.fileName}:${s.textSpan.start}`;
          covered.add(key);
          const abs = path.normalize(s.fileName);
          if (!inScope(abs)) { outside.add(abs); continue; }
          const list = edits.get(abs) ?? [];
          if (!list.some((e) => e.start === s.textSpan.start)) {
            list.push({ start: s.textSpan.start, end: s.textSpan.start + s.textSpan.length, text: `${s.prefixText ?? ''}${to}${s.suffixText ?? ''}` });
            edits.set(abs, list);
            group.push(abs);
          }
        }
        if (group.length) groups.push({ file: file, at });
      }
    }
    return { edits, groups, outside: [...outside] };
  } finally {
    service.dispose();
  }
}

// ---------------------------------------------------------------------------

/** Write every file, or none: a file that cannot be written puts the others back. */
async function writeAll(changes) {
  const done = [];
  for (const c of changes) {
    try {
      await remember(c.abs);
      await writeTracked(c.abs, c.data);
      await settle(c.abs);
      done.push(c);
    } catch (err) {
      for (const d of [c, ...done.reverse()]) await writeTracked(d.abs, d.buf).catch(() => {});
      throw new ToolFailure({
        kind: 'io_error',
        attempted: `renaming in ${c.rel}`,
        failed: `${c.rel} could not be written (${err.code ?? err.message}). Every file was put back as it was, so nothing changed.`,
        fix: 'Check that the file is not open in another program or read-only, then try again.',
      });
    }
  }
}

const lineOf = (text, at) => text.slice(0, at).split('\n').length;

/** Rename a name across every source file under a path. */
export async function renameSymbol({ name, to, path: p = '.' }) {
  const from = String(name ?? '').trim();
  const into = String(to ?? '').trim();

  if (!IDENT.test(from) || !IDENT.test(into)) {
    throw new ToolFailure({
      kind: 'bad_args',
      attempted: `renaming ${from || '(nothing)'} to ${into || '(nothing)'}`,
      failed: 'Both names must be plain identifiers: letters, digits, _ or $, not starting with a digit.',
      fix: 'To change something that is not an identifier, use edit_file or multi_edit.',
    });
  }
  if (from === into) {
    throw new ToolFailure({
      kind: 'bad_args',
      attempted: `renaming ${from}`,
      failed: 'The old and new names are the same.',
      fix: 'Pass the name you want it to become.',
    });
  }

  const target = resolveIn(p || '.', 'rename_symbol', 'path');
  await guard(target, `rename ${from} to ${into} under ${target.abs}`);

  const stat = await fs.stat(target.abs).catch(() => null);
  const rels = stat?.isFile() ? [''] : (await walk(target.abs, {})).filter((rel) => SOURCE.test(rel));

  // Every file that mentions the name, as text.
  const files = [];
  for (const rel of rels) {
    const abs = rel ? path.join(target.abs, rel) : target.abs;
    const buf = await fs.readFile(abs).catch(() => null);
    const got = buf && decode(buf);
    if (!got || !got.text.includes(from)) continue;
    files.push({ rel: rel || target.show, abs, buf, ...got });
  }

  const changed = [];
  const notes = [];
  const left = []; // where the name was left alone
  let total = 0;
  const plan = new Map(); // abs -> new text

  // JavaScript and TypeScript first, through the project's own TypeScript.
  let typed = null;
  const jsFiles = files.filter((f) => langOf(f.abs) === 'js');
  if (jsFiles.length) {
    try {
      const inside = (abs) => stat?.isFile() ? abs.toLowerCase() === target.abs.toLowerCase() : !path.relative(target.abs, abs).startsWith('..') && !path.isAbsolute(path.relative(target.abs, abs));
      const wide = path.resolve(target.abs) === path.resolve(getRoot()) ? [] : (await walk(getRoot(), {}))
        .filter((rel) => /\.[cm]?[jt]sx?$/i.test(rel)).slice(0, 5000).map((rel) => path.normalize(path.join(getRoot(), rel)));
      typed = await renameWithTypeScript(from, into, jsFiles.map((f) => path.normalize(f.abs)), inside, wide);
    } catch {
      typed = null; // TypeScript failed here: the word-level rename below does the job
    }
  }
  if (typed) {
    for (const f of jsFiles) {
      const list = typed.edits.get(path.normalize(f.abs));
      if (!list?.length) continue;
      let text = f.text;
      for (const e of [...list].sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
      // Offsets are in the text TypeScript read; a BOM is not part of ours.
      plan.set(f.abs, { text, lines: [...new Set(list.map((e) => lineOf(f.text, e.start)))].sort((a, b) => a - b) });
    }
    if (typed.groups.length > 1) {
      notes.push(`"${from}" was ${typed.groups.length} separate things (${typed.groups.slice(0, 4).map((g) => `${path.relative(getRoot(), g.file).split(path.sep).join('/')}:${lineOf(jsFiles.find((f) => path.normalize(f.abs) === path.normalize(g.file))?.text ?? '', g.at)}`).join(', ')}${typed.groups.length > 4 ? ', …' : ''}); all of them were renamed. If you meant only one, say which and undo this.`);
    }
    if (typed.outside.length) {
      notes.push(`It is also used in ${typed.outside.slice(0, 4).map((f) => path.relative(getRoot(), f).split(path.sep).join('/')).join(', ')}, outside ${target.show}, which were left as they are: run it again with a wider path to change those too.`);
    }
  }
  for (const f of files) {
    if (typed && langOf(f.abs) === 'js') {
      // The name inside strings and comments is not a rename; say how many places.
      const word = renameIn(f.text, from, '\u0000', 'js');
      for (const s of word.skipped) left.push({ rel: f.rel, ...s });
      continue;
    }
    const r = renameIn(f.text, from, into, langOf(f.abs));
    for (const s of r.skipped) left.push({ rel: f.rel, ...s });
    if (r.lines.length && r.text !== f.text) plan.set(f.abs, { text: r.text, lines: r.lines });
  }

  const writes = [];
  for (const f of files) {
    const got = plan.get(f.abs);
    if (!got) continue;
    // Whole file encoded first: a character the file cannot hold is found before anything is written.
    writes.push({ abs: f.abs, rel: f.rel, buf: f.buf, data: encode(got.text, f.meta, f.rel) });
    changed.push({ rel: f.rel, lines: got.lines });
    total += got.lines.length;
  }
  await writeAll(writes);

  if (!changed.length) {
    return result(
      `Nothing to rename: "${from}" does not appear as a name in any code under ${target.show}.\n` +
      (left.length
        ? `It does appear ${left.length === 1 ? 'once' : `${left.length} times`} inside strings or comments, which are left alone: ${left.slice(0, 8).map((s) => `${s.rel}:${s.line}`).join(', ')}.`
        : 'It may be spelled differently, or be in a language this tool does not know.'),
      'no occurrences'
    );
  }

  const shown = changed.slice(0, 40).map((f) => `${f.rel} (${f.lines.length} line${f.lines.length === 1 ? '' : 's'}: ${f.lines.slice(0, 12).join(', ')}${f.lines.length > 12 ? '…' : ''})`);
  const more = changed.length > shown.length ? `\n[${changed.length - shown.length} more files]` : '';
  const kept = left.length
    ? `\nLeft alone, because they are inside a string, a comment, a pattern or page text (${left.length}): ${left.slice(0, 10).map((s) => `${s.rel}:${s.line} (${s.in})`).join(', ')}${left.length > 10 ? ', …' : ''}. If the name should change there too, edit it directly.`
    : '';
  const how = typed ? '' : '\nThis was done by reading the code word by word, not by the project\'s own TypeScript, so two different things with the same name are renamed together: read the result if the name is common.';

  return result(
    `Renamed ${from} to ${into} in ${changed.length} file${changed.length === 1 ? '' : 's'}:\n\n${shown.join('\n')}${more}${kept}${notes.length ? `\n${notes.join('\n')}` : ''}${how}`,
    `${total} line${total === 1 ? '' : 's'} in ${changed.length} file${changed.length === 1 ? '' : 's'}`
  );
}
