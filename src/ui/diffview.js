// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * diffview.js — /diff: what changed, file by file, with line numbers.
 *
 * Code is shown only when asked for: this is what /diff prints, and nothing in
 * a turn prints a change by itself. Every changed line starts with + or -, so
 * it reads the same with NO_COLOR as it does tinted.
 */

import { ADDED, REMOVED, clip, dim, bright } from './theme.js';

/** A line of a file as one safe row: no control codes a terminal would obey, and a minified line cut short. */
const row = (text) => clip(String(text).replace(/\t/g, '    ').replace(/[\x00-\x1f\x7f]/g, ''), 240);

/**
 * A unified diff as files: [{ file, status, added, removed, binary, hunks }],
 * a hunk being { rows: [{ kind: '+' | '-' | ' ', n, text }] } with `n` the
 * line number in the new file (the old one for a removed line).
 */
export function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldN = 0;
  let newN = 0;

  for (const raw of String(text ?? '').replace(/\r/g, '').split('\n')) {
    if (raw.startsWith('diff --git ')) {
      file = { file: raw.slice(11).split(' b/').pop(), status: 'changed', added: 0, removed: 0, binary: false, hunks: [] };
      files.push(file);
      hunk = null;
    } else if (!file) {
      continue;
    } else if (raw.startsWith('new file mode')) file.status = 'new';
    else if (raw.startsWith('deleted file mode')) file.status = 'deleted';
    else if (raw.startsWith('Binary files') || raw.startsWith('GIT binary patch')) file.binary = true;
    else if (raw.startsWith('+++ b/')) file.file = raw.slice(6).replace(/\t$/, '');
    else if (raw.startsWith('--- a/') && file.status === 'deleted') file.file = raw.slice(6).replace(/\t$/, '');
    else if (raw.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(raw);
      if (!m) continue;
      oldN = Number(m[1]);
      newN = Number(m[2]);
      hunk = { rows: [] };
      file.hunks.push(hunk);
    } else if (hunk && raw.startsWith('+')) { hunk.rows.push({ kind: '+', n: newN++, text: raw.slice(1) }); file.added++; }
    else if (hunk && raw.startsWith('-')) { hunk.rows.push({ kind: '-', n: oldN++, text: raw.slice(1) }); file.removed++; }
    else if (hunk && raw.startsWith(' ')) { hunk.rows.push({ kind: ' ', n: newN++, text: raw.slice(1) }); oldN++; }
  }
  return files;
}

/**
 * The files as lines for a panel: a heading per file, then its changed lines
 * with numbers. A file past `perFile` lines, and anything past `total`, is
 * summed up in one note that says where to read the rest.
 */
export function diffLines(files, { perFile = 60, total = 400, label = 'what changed' } = {}) {
  const out = [];
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  out.push(`  ${bright(`${files.length} file${files.length === 1 ? '' : 's'} changed`)}  ${dim(`+${added} -${removed}`)}  ${dim(label)}`);

  let shown = 0;
  let skipped = 0;
  files.forEach((f) => {
    if (shown >= total) { skipped++; return; }
    out.push('');
    const stat = f.binary ? 'binary file' : `+${f.added} -${f.removed}`;
    out.push(`  ${bright.bold(f.file)}  ${dim(`${f.status === 'changed' ? '' : `${f.status} · `}${stat}`)}`);
    const width = String(Math.max(1, ...f.hunks.flatMap((h) => h.rows.map((r) => r.n)))).length;
    let rows = 0;
    let hidden = 0;
    f.hunks.forEach((h, hi) => {
      if (hi > 0 && rows < perFile) out.push(dim(`  ${' '.repeat(width)}   ⋯`));
      for (const r of h.rows) {
        if (rows >= perFile || shown >= total) { if (r.kind !== ' ') hidden++; continue; }
        rows++;
        shown++;
        const n = dim(String(r.n).padStart(width));
        if (r.kind === '+') out.push(`  ${n} ${ADDED(`+ ${row(r.text)} `)}`);
        else if (r.kind === '-') out.push(`  ${n} ${REMOVED(`- ${row(r.text)} `)}`);
        else out.push(`  ${n}   ${dim(row(r.text))}`);
      }
    });
    if (hidden) out.push(dim(`  … ${hidden} more changed line${hidden === 1 ? '' : 's'} — open ${f.file} to see ${hidden === 1 ? 'it' : 'them'}`));
  });
  if (skipped) out.push('', dim(`  … ${skipped} more file${skipped === 1 ? '' : 's'} changed — /diff only shows the first ones; open them to see the rest`));
  return out;
}
