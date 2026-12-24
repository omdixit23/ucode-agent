// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * grepworker.js — the search that runs without ripgrep, in a thread of its own.
 *
 * A regular expression such as ^(a+)+$ can take longer than the age of the
 * universe on a line of 40 letters, and while it runs nothing else in ucode
 * can: not Esc, not the screen. In a thread the search can be switched off
 * from outside when it takes too long, and what it found by then is kept.
 *
 * Gets { base, files, pattern, flags, max } and posts { hits, found, read }
 * after every few files, and { done: true } at the end.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { decode, eachLine } from './textfile.js';

/** Files over this are read a line at a time instead of whole. */
const STREAM_OVER = 16 * 1024 * 1024;
const show = (rel, n, line) => {
  const text = line.trim();
  return `${rel}:${n}: ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`;
};

const { base, files, pattern, flags, max } = workerData;
const re = new RegExp(pattern, flags);
const hits = [];
const found = new Set();
let read = 0;

async function search(rel) {
  const abs = path.join(base, rel);
  const st = await fs.stat(abs);
  if (st.size > STREAM_OVER) {
    const fh = await fs.open(abs, 'r');
    const head = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(head, 0, 4096, 0).finally(() => fh.close());
    if (head.subarray(0, bytesRead).includes(0)) return;
    await eachLine(abs, (line, n) => {
      if (re.test(line)) { found.add(rel); hits.push(show(rel, n, line)); }
      return hits.length < max;
    }, { maxMs: 600_000 });
    return;
  }
  const got = decode(await fs.readFile(abs));
  if (!got) return; // binary
  const lines = got.text.split(/\r?\n/);
  for (let i = 0; i < lines.length && hits.length < max; i++) {
    if (re.test(lines[i])) { found.add(rel); hits.push(show(rel, i + 1, lines[i])); }
  }
}

const report = (done = false) => parentPort.postMessage({ hits, found: found.size, read, done });

let last = Date.now();
for (let i = 0; i < files.length && hits.length < max; i++) {
  try { await search(files[i]); } catch { /* unreadable: stepped over */ }
  read++;
  if (Date.now() - last > 200) { report(); last = Date.now(); } // so a stop from outside keeps what was found
}
report(true);
