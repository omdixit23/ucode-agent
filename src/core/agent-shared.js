// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/** agent-shared.js — constants and small helpers the agent files share. */

import { WRITES } from '../tools/index.js';
import { access } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { blue, dim, formatTokens, shortenPath } from '../ui/theme.js';
import { formatDuration } from '../ui/activity.js';
import { normaliseFiles } from '../tools/scaffold.js';
import os from 'node:os';
import path from 'node:path';

/**
 * Tool calls allowed in one turn.
 *
 * Scaffolding an app is dozens of writes before anything can even be run, so a
 * small ceiling stops a real job halfway through — which from the outside is
 * indistinguishable from the agent giving up for no reason. The runaway-loop
 * protection this exists for still works at 250; a loop burns through that
 * just as visibly, only later.
 */
export const MAX_STEPS = Number(process.env.UCODE_MAX_STEPS) || 250;
export const MAX_ARG_RETRIES = 2;

/**
 * How many times a reply cut off at the output limit is asked to carry on.
 * Three covers any answer a terminal should be printing; past that the model
 * is rambling and stopping is the kinder outcome.
 */
export const MAX_CONTINUATIONS = 3;

/** Read-only tools whose result line adds nothing — the user saw the output. */
/**
 * How many rows a diff adds and removes.
 *
 * The rows come through as "+12| text" and "-12| text", with a "~" heading
 * for each file in a multi-file write and an undecorated note counting what
 * was elided. Only the signs are counted.
 */
export function countDiff(rows = []) {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    const line = String(row ?? '');
    if (line.startsWith('~')) continue;
    // "… 218 more removed" / "… 508 more added" stand for rows not shown.
    const more = /^\s*[….]+\s*(\d+)\s+more\s+(added|removed)/.exec(line);
    if (more) {
      if (more[2] === 'added') added += Number(more[1]);
      else removed += Number(more[1]);
      continue;
    }
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

export const QUIET = new Set(['read_file', 'read_files', 'list_dir', 'glob', 'grep', 'web_search', 'update_plan']);

/** Tools that draw their own line, so they get no "● Doing X" line of their own. */
export const SILENT = new Set(['update_plan']);

/** How many rounds of "the type check found errors, fix them" one turn may take. */
export const MAX_FIX_ROUNDS = 3;

/** A file up to this many lines is sent whole on its first read, whatever slice was asked for. */
export const WHOLE_READ_LINES = 1500;

/** Lookups in a row, during a fix round with nothing changed, before ucode says to stop reading. */
export const LOOKUP_NUDGE = 5;

/** Files worth checking after they change. */
/** A file with a page in it — something a browser can be pointed at. */
export const PAGE = /\.(?:html?|tsx|jsx)$/i;

export const CHECKABLE = /\.(?:[cm]?[jt]sx?|py|html?|go|rs)$/i;

/**
 * Failures that are the provider's and not the model's: busy, slow, down, or
 * unreachable. None of them should end a build — the turn moves to another
 * model and carries on from exactly where it was.
 */
export const TRANSIENT = new Set(['rate_limit', 'timeout', 'server', 'network', 'no_content']);
/** Will a little patience get past this? Not the daily cap. */
export const passing = (err) => TRANSIENT.has(err.kind) && !err.detail?.daily;
export const MAX_FAILOVERS = 8;

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * UCODE_TRACE=1 writes one JSON line per model call and per tool to
 * ~/.ucode/trace.jsonl (or to the path UCODE_TRACE names): how long it took,
 * tokens in and out, what was called. It is how "it feels slow" becomes a
 * number with a cause attached.
 */
export const TRACE_FILE = process.env.UCODE_TRACE
  ? (process.env.UCODE_TRACE === '1' ? path.join(os.homedir(), '.ucode', 'trace.jsonl') : process.env.UCODE_TRACE)
  : null;

/**
 * The conversation as sent, with bulky history thinned.
 *
 * Every file the model writes travels inside its own tool call, so a
 * thirty-file app is re-sent in full on every later step — tens of thousands
 * of tokens the provider has to read before it can answer, growing with
 * each file. Beyond the last few steps that text is replaced by a note of its
 * size; the files are on disk, and the model re-reads one when it needs it.
 * Call ids and results stay paired, and the saved session keeps everything.
 */

/** Names a closing message can point at as files, for checkClaims. */
export const FILE_EXT = /\.(?:[cm]?[jt]sx?|json|html?|css|s[ac]ss|less|md|mdx|txt|py|go|rs|java|rb|php|vue|svelte|ya?ml|toml|xml|svg|png|jpe?g|gif|webp|ico|sh|ps1|sql|env|lock|csv)$/i;

export function trace(event) {
  if (!TRACE_FILE) return;
  try { appendFileSync(TRACE_FILE, `${JSON.stringify({ at: Date.now(), ...event })}
`); } catch { /* never fatal */ }
}

/** What /stats reports, counted as the session goes. */
export function newStats() {
  return {
    started: Date.now(), workMs: 0, turns: 0, steps: 0, tokensIn: 0, tokensOut: 0,
    tools: {}, failed: 0, written: 0, edited: 0, commands: 0, builds: 0, stuck: 0, requests: 0,
  };
}

export const BUILD_COMMAND = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b|\bnext\s+build\b|\bvite\s+build\b/;

export function countTool(stats, call, out, err) {
  stats.tools[call.name] = (stats.tools[call.name] ?? 0) + 1;
  if (err) { stats.failed++; return; }
  const a = call.args ?? {};
  if (call.name === 'write_file') stats.written++;
  if (call.name === 'batch_write') stats.written += a.files?.length ?? 0;
  if (call.name === 'edit_file' || call.name === 'multi_edit') stats.edited++;
  if (call.name === 'edit_files') stats.edited += new Set((a.edits ?? []).map((e) => e.path)).size || 1;
  if (call.name === 'run_command') {
    stats.commands++;
    if (BUILD_COMMAND.test(a.command ?? '')) stats.builds++;
  }
  if (call.name === 'run_commands') stats.commands += a.commands?.length ?? 0;
}

/** The /stats box. */
export function statsLines(st, messages) {
  const n = (v) => Number(v).toLocaleString();
  const top = Object.entries(st.tools).sort((x, y) => y[1] - x[1]).slice(0, 6)
    .map(([k, v]) => `${k} ${v}`).join(' · ') || 'none yet';
  const plural = (v, w) => `${v} ${w}${v === 1 ? '' : 's'}`;
  const rows = [
    ['Session', `${formatDuration(Date.now() - st.started)} open · ${formatDuration(st.workMs)} working · ${plural(st.turns, 'request')}`],
    ['Model', `${n(st.steps)} steps · ${formatTokens(st.tokensIn)} in · ${formatTokens(st.tokensOut)} out`],
    ...(st.requests ? [['Requests', `${n(st.requests)} sent — what the free daily limit counts`]] : []),
    ['Tools', top],
    ['Files', `${st.written} written · ${st.edited} edited`],
    ['Commands', `${st.commands} run · ${plural(st.builds, 'build')}${st.failed ? ` · ${plural(st.failed, 'tool call')} failed` : ''}`],
    ['Context', `${messages} messages${st.stuck ? ` · ${plural(st.stuck, 'loop')} caught` : ''}`],
  ];
  const w = Math.max(...rows.map(([k]) => k.length));
  return ['', `  ${blue('Stats')}`, ...rows.map(([k, v]) => `  ${dim(k.padEnd(w))}  ${v}`), ''];
}

/** One spelling per file: "./a.txt" and "a.txt" are the same file, counted and checked once. */
export function relTo(cwd, p) {
  const rel = path.relative(cwd, path.resolve(cwd, p)).replace(/\\/g, '/');
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p;
}

/** The files a writing tool call touches. */
export function pathsOf(call) {
  const a = call.args ?? {};
  // create_app writes the app in the same call it scaffolds it, so those
  // files are changes like any other: they are checked, and they are counted.
  if (call.name === 'batch_write' || call.name === 'edit_files' || call.name === 'create_app') {
    // Read the way the tools read it: the list can arrive as a JSON string or
    // a { path: contents } map, and a string has a .length but no .map.
    return normaliseFiles(a.files).map((f) => f?.path).filter((p) => typeof p === 'string' && p);
  }
  return a.path ? [a.path] : [];
}

/**
 * Is everything that changed part of a page that has nothing to run?
 *
 * The verify nudge exists so an app is not handed over untested. It costs a
 * whole round trip, so it has to be about the thing that was built: a folder
 * with an index.html and no package.json cannot be started or tested, and its
 * files were parsed on the spot as they were written. Running the surrounding
 * repository's `npm test` against it proves nothing and takes half a minute.
 */
export async function pagesOnly(paths, root) {
  const folders = new Map();
  for (const rel of paths) {
    const dir = String(rel).replace(/\\/g, '/').split('/')[0];
    if (!dir || dir.includes('.')) return false;    // a file at the root belongs to the project
    if (!folders.has(dir)) {
      folders.set(dir, (await exists(path.join(root, dir, 'index.html'))) &&
                       !(await exists(path.join(root, dir, 'package.json'))));
    }
    if (!folders.get(dir)) return false;
  }
  return folders.size > 0;
}

/**
 * Reads the file paths out of a tool call's arguments while they stream.
 *
 * The arguments of a call that writes an app are tens of kilobytes of JSON
 * arriving over a minute or more. Only the paths are wanted, they appear in
 * the order the files are written, and each one is complete long before the
 * content that follows it — so a plain scan for the next `"path": "..."`
 * says exactly where the model has got to.
 *
 * Scanning resumes from where it left off rather than re-reading the whole
 * string on every delta, which is the difference between a few thousand
 * characters of work and a few million over one call.
 */
export const PATH_IN_ARGS = /"path"\s*:\s*"((?:[^"\\]|\\.)*)"/g;

export class Writing {
  constructor() {
    this.at = new Map();      // call index -> how far it has been scanned
    this.count = new Map();   // call index -> files named so far
    this.last = null;
  }

  /** The line to show, or null when nothing new has been named. */
  seen(index, name, args) {
    if (!WRITES.has(name)) return null;
    const from = this.at.get(index) ?? 0;
    if (args.length <= from) return null;

    // Overlap by the length of the longest thing a path match can straddle,
    // so a path split across two deltas is not missed.
    const window = args.slice(Math.max(0, from - 512));
    this.at.set(index, args.length);

    let found = null;
    let extra = 0;
    PATH_IN_ARGS.lastIndex = 0;
    for (const match of window.matchAll(PATH_IN_ARGS)) {
      if (match[1] === this.last) continue;
      found = match[1];
      extra++;
    }
    if (!found) return null;

    const total = (this.count.get(index) ?? 0) + extra;
    this.count.set(index, total);
    this.last = found;
    return `writing ${shortenPath(found, 42)}${total > 1 ? ` · ${total} files so far` : ''}`;
  }
}

export const exists = (p) => access(p).then(() => true, () => false);
