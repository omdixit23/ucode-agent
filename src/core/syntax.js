// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * syntax.js — does the file still parse, after an edit.
 *
 * Only syntax, only with a tool that is already there and quick, and only when
 * the tool's own words say it is a syntax error. A missing tool, a timeout or
 * an odd message is "not checked", never "broken": a check that cries wolf
 * sends the model off rewriting code that was fine.
 *
 *   JavaScript, JSX, TypeScript   Babel (ucode carries it): JSX in a .js file,
 *                                 ESM and CommonJS in either, and TypeScript
 *                                 syntax all parse — which `node --check` does not
 *   Python                        ast.parse through python (nothing written, so no __pycache__)
 *   PHP, Ruby, shell, Go          php -l, ruby -c, bash -n, gofmt -e, when installed
 *   JSON                          JSON.parse, with comments allowed in the files that allow them
 */

import { parse } from '@babel/parser';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { onPath, pythonCommand, runQuiet } from './quiet.js';

const JSONC = /(?:^|[\\/])(?:[jt]sconfig[\w.-]*|appsettings[\w.-]*|\.eslintrc|\.babelrc|\.swcrc|tslint|devcontainer|launch|tasks|settings|extensions|renovate|biome|deno)\.json$|\.jsonc$/i;

/** What kind of check a file gets, or null when none. */
export function syntaxKind(rel) {
  const f = String(rel);
  if (/\.[cm]?jsx?$/i.test(f)) return 'js';
  if (/\.[cm]?tsx?$/i.test(f)) return 'ts';
  if (/\.py$/i.test(f)) return 'py';
  if (/\.php$/i.test(f)) return 'php';
  if (/\.rb$/i.test(f)) return 'rb';
  if (/\.(?:sh|bash)$/i.test(f)) return 'sh';
  if (/\.go$/i.test(f)) return 'go';
  if (/\.json$/i.test(f)) return 'json';
  return null;
}

function babel(text, rel, kind) {
  const base = ['topLevelAwait', 'decorators-legacy', 'decoratorAutoAccessors'];
  const ts = /\.d\.[cm]?ts$/i.test(rel) ? ['typescript', { dts: true }] : 'typescript'; // .d.ts has declarations without bodies
  const attempts = kind === 'ts'
    ? [[...base, ts, ...(/\.tsx$/i.test(rel) ? ['jsx'] : [])]]
    : [[...base, 'jsx'], [...base, 'jsx', 'flow']];
  let first = null;
  for (const plugins of attempts) {
    try {
      parse(text, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true, errorRecovery: false, plugins });
      return null;
    } catch (err) {
      first ??= err;
      if (plugins.includes('flow') || !/@flow\b/.test(text.slice(0, 2000))) break;
    }
  }
  const line = first?.loc?.line ?? 1;
  return `line ${line}: ${String(first?.message ?? first).replace(/\s*\(\d+:\d+\)$/, '')}`;
}

function json(text, rel) {
  text = text.replace(/^\uFEFF/, ''); // a BOM is fine for every reader except JSON.parse
  try { JSON.parse(text); return null; } catch (err) {
    if (JSONC.test(rel)) {
      // Comments and trailing commas are allowed here: parse it as the looser thing it is.
      try { parse(`(${text})`, { sourceType: 'script', errorRecovery: false }); return null; } catch { /* fall through */ }
    }
    return String(err.message).split('\n')[0];
  }
}

const tail = (out, n = 8) => {
  const lines = out.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  // Python prints its own internals first; what matters starts at the user's file.
  const at = lines.findLastIndex((l) => /^\s*File "[^"]*", line \d+/.test(l) && !/[\\/]Lib[\\/]|ast\.py/.test(l));
  return lines.slice(at >= 0 ? at : -n).slice(0, n).join('\n');
};

/**
 * Check one file. Returns null when it is fine or could not be checked, else
 * the problem as text for the model.
 */
export async function syntaxProblem(abs, rel, { signal } = {}) {
  const kind = syntaxKind(rel);
  if (!kind) return null;
  const opts = { cwd: path.dirname(abs), timeout: 15_000, signal };
  const file = path.basename(abs);

  if (kind === 'js' || kind === 'ts' || kind === 'json') {
    const text = await readFile(abs, 'utf8').catch(() => null);
    if (text === null || text.length > 2_000_000) return null;
    const found = kind === 'json' ? json(text, rel) : babel(text, rel, kind);
    return found ? `${rel}: ${found}` : null;
  }

  let r;
  let signature;
  if (kind === 'py') {
    const py = await pythonCommand();
    if (!py) return null;
    r = await runQuiet(py[0], [...py.slice(1), '-I', '-c','import ast,sys;ast.parse(open(sys.argv[1],"rb").read(),sys.argv[1])', file], opts);
    signature = /(?:Syntax|Indentation|Tab)Error/;
  } else if (kind === 'php' && onPath('php')) {
    r = await runQuiet('php', ['-l', file], opts);
    signature = /Parse error|syntax error/i;
  } else if (kind === 'rb' && onPath('ruby')) {
    r = await runQuiet('ruby', ['-c', file], opts);
    signature = /syntax error|SyntaxError/i;
  } else if (kind === 'sh' && onPath('bash')) {
    r = await runQuiet('bash', ['-n', file], opts);
    signature = /syntax error|unexpected/i;
  } else if (kind === 'go' && onPath('gofmt')) {
    r = await runQuiet('gofmt', ['-e', '-l', file], opts);
    signature = /:\d+:\d+: /;
  } else {
    return null;
  }
  if (r.missing || r.timedOut || r.code === 0 || !signature.test(r.out)) return null;
  return `${rel}:\n${tail(r.out)}`;
}
