// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * textfile.js — reading and writing text files without changing their bytes.
 *
 * Every tool used to read a file as UTF-8 and write it back as UTF-8. For a
 * Latin-1 or Windows-1252 file that turned every accented letter into U+FFFD
 * across the whole file, and for UTF-16 it said "binary". A file is now read
 * the way it is stored — UTF-8 (with or without a BOM), UTF-16, or a single-byte
 * Windows file — and written back the same way, with its BOM, its line
 * endings and its final newline kept. A character the file's encoding cannot
 * hold is refused in plain words instead of being replaced by a question mark.
 */

import { promises as fs } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { ToolFailure } from '../core/failure.js';

/** A text file bigger than this is not loaded to be edited: a string that size does not fit in memory. */
const MAX_TEXT_BYTES = 256 * 1024 * 1024;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const NAMES = { utf8: 'UTF-8', utf16le: 'UTF-16', utf16be: 'UTF-16', cp1252: 'Windows Latin-1' };

let strict;
let single;
let back;

/** byte -> char for Windows-1252, and the reverse, built once. */
function table() {
  if (!back) {
    single = new TextDecoder('windows-1252');
    back = new Map();
    for (let b = 0; b < 256; b++) back.set(single.decode(Uint8Array.of(b)), b);
  }
  return back;
}

/** Zero bytes sitting on every other byte: UTF-16 text with no BOM. */
function bareUtf16(buf) {
  const n = Math.min(buf.length, 4096) & ~1;
  if (n < 8) return null;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < n; i += 2) { if (buf[i] === 0) even++; if (buf[i + 1] === 0) odd++; }
  const half = n / 2;
  if (odd > half * 0.3 && even === 0) return 'utf16le';
  if (even > half * 0.3 && odd === 0) return 'utf16be';
  return null;
}

/** How a file is stored: { enc, bom } for text, or null for a binary file. */
export function detect(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return { enc: 'utf16le', bom: 2 };
  if (buf[0] === 0xfe && buf[1] === 0xff) return { enc: 'utf16be', bom: 2 };
  const bare = bareUtf16(buf);
  if (bare) return { enc: bare, bom: 0 };
  if (buf.subarray(0, 8192).includes(0)) return null;
  const bom = buf.subarray(0, 3).equals(UTF8_BOM) ? 3 : 0;
  strict ??= new TextDecoder('utf-8', { fatal: true });
  try {
    strict.decode(buf.subarray(bom));
    return { enc: 'utf8', bom };
  } catch {
    return { enc: 'cp1252', bom: 0 };
  }
}

function swap(buf) {
  const copy = Buffer.from(buf.subarray(0, buf.length & ~1));
  return copy.swap16();
}

/** The text of a file's bytes, with how it was stored; null when it is binary. */
export function decode(buf) {
  const kind = detect(buf);
  if (!kind) return null;
  const body = buf.subarray(kind.bom);
  let text;
  if (kind.enc === 'utf8') text = body.toString('utf8');
  else if (kind.enc === 'utf16le') text = body.toString('utf16le');
  else if (kind.enc === 'utf16be') text = swap(body).toString('utf16le');
  else { table(); text = single.decode(body); }
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  return {
    text,
    meta: {
      enc: kind.enc,
      bom: kind.bom ? buf.subarray(0, kind.bom) : null,
      eol: crlf > 0 && crlf >= lf ? '\r\n' : '\n',
      newline: /\n$/.test(text),
    },
  };
}

const UTF8_META = { enc: 'utf8', bom: null, eol: '\n', newline: false };

/** The bytes for a text in a file's encoding. Throws ToolFailure for a character it cannot hold. */
export function encode(text, meta = UTF8_META, show = 'the file') {
  const bom = meta.bom ?? Buffer.alloc(0);
  if (meta.enc === 'utf8') return bom.length ? Buffer.concat([bom, Buffer.from(text, 'utf8')]) : Buffer.from(text, 'utf8');
  if (meta.enc === 'utf16le') return Buffer.concat([bom, Buffer.from(text, 'utf16le')]);
  if (meta.enc === 'utf16be') return Buffer.concat([bom, swap(Buffer.from(text, 'utf16le'))]);
  const map = table();
  const out = Buffer.alloc(text.length);
  let n = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    const byte = code < 0x80 ? code : map.get(ch);
    if (byte === undefined) {
      throw new ToolFailure({
        kind: 'cannot_encode',
        attempted: `saving ${show}`,
        failed: `${show} is stored as ${NAMES[meta.enc]} text, which cannot hold the character "${ch}". Nothing was written, so the file is as it was.`,
        fix: `Leave that character out or use a plain letter, or write the file as UTF-8 by choosing a new file name.`,
      });
    }
    out[n++] = byte;
  }
  return out.subarray(0, n);
}

/**
 * A model's text made to look like the file it replaces: that file's line
 * endings, and its final newline. A file with no line breaks of its own, or a
 * new one, is left exactly as written.
 */
export function inStyleOf(text, meta) {
  if (!meta) return text;
  let out = text;
  if (meta.eol === '\r\n' && !out.includes('\r')) out = out.replace(/\n/g, '\r\n');
  if (meta.newline && out !== '' && !/\n$/.test(out)) out += meta.eol;
  return out;
}

/** Read a file as text. Throws ToolFailure (kind "binary") for one that is not. */
export async function readText(abs, show = abs) {
  const size = (await fs.stat(abs)).size;
  if (size > MAX_TEXT_BYTES) {
    throw new ToolFailure({
      kind: 'too_big',
      attempted: `reading ${show}`,
      failed: `${show} is ${Math.round(size / 1048576)} MB, too big to change as text in one piece.`,
      fix: 'Read part of it with read_file offset and limit, find things in it with grep, or change it with run_command and a tool made for that (sed, a script).',
    });
  }
  const buf = await fs.readFile(abs);
  const got = decode(buf);
  if (!got) {
    throw new ToolFailure({
      kind: 'binary',
      attempted: `reading ${show}`,
      failed: `${show} is a binary file (${buf.length} bytes), not text.`,
      fix: 'ucode reads and edits text only. Inspect it with run_command and a tool built for the format.',
    });
  }
  return { ...got, buf };
}

/** Write text the way the file was stored. A file that is not there yet is plain UTF-8. */
export async function writeText(abs, text, meta, show) {
  await fs.writeFile(abs, encode(text, meta, show));
}

const LINE_CAP = 4000;

/**
 * Walk a (possibly huge) UTF-8 file one line at a time without holding it in
 * memory. `each(line, n)` returns false to stop. A line longer than LINE_CAP
 * characters is cut: a 400 MB single line is a minified bundle, not something
 * to read. Resolves to { lines, bytes, stopped }.
 */
export async function eachLine(abs, each, { maxMs = 60_000 } = {}) {
  const fh = await fs.open(abs, 'r');
  const buf = Buffer.alloc(1 << 20);
  const dec = new StringDecoder('utf8');
  const until = Date.now() + maxMs;
  let cur = '';
  let long = false;
  let n = 1;
  let bytes = 0;
  let stopped = false;
  const finish = (line) => {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    const go = each(long ? `${line}…` : line, n);
    n++; cur = ''; long = false;
    return go !== false;
  };
  try {
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      bytes += bytesRead;
      let rest = dec.write(buf.subarray(0, bytesRead));
      for (let at = rest.indexOf('\n'); at !== -1; at = rest.indexOf('\n')) {
        const piece = rest.slice(0, at);
        if (cur.length < LINE_CAP) cur += piece.slice(0, LINE_CAP - cur.length); else long = true;
        if (piece.length > LINE_CAP) long = true;
        rest = rest.slice(at + 1);
        if (!finish(cur)) { stopped = true; break; }
      }
      if (stopped) break;
      if (cur.length + rest.length > LINE_CAP) { cur += rest.slice(0, Math.max(0, LINE_CAP - cur.length)); long = true; } else cur += rest;
      if (Date.now() > until) { stopped = true; break; }
    }
    if (!stopped && (cur || long)) finish(cur);
  } finally {
    await fh.close();
  }
  return { lines: n - 1, bytes, stopped };
}
