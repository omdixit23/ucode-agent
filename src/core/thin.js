// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/** thin.js — keeping the conversation small: repeated reads and old results. */

import { estimateConversation } from './provider.js';
import path from 'node:path';

/** Tool results worth re-sending in full only while they are recent. */
export const THIN_RESULTS = new Set([
  'read_file', 'read_files', 'grep', 'glob', 'list_dir', 'run_command', 'run_commands',
  'look_at_app', 'web_search', 'read_url', 'edit_file', 'multi_edit', 'edit_files',
  // create_app hands back the starter's files in full so they are never read.
  // That is worth a round trip once and nothing at all after the next few
  // steps, by which point they are on disk like any other file.
  'create_app',
]);

/** Replace long strings in old tool arguments with a note of their size. */
export function thinArgs(value) {
  if (typeof value === 'string') {
    return value.length > 400
      ? `[${value.length} characters, already applied — read the file if you need its current text]`
      : value;
  }
  if (Array.isArray(value)) return value.map(thinArgs);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, thinArgs(v)]));
  }
  return value;
}

/**
 * Shrink a worker's conversation in place, oldest tool results first.
 *
 * Nothing is removed, so every tool call keeps its answer and the transcript
 * stays valid - a long result is replaced by a note of its size. The last few
 * steps are left whole, which is the part a worker is actually working from.
 */
export function thinWorker(messages, budget, keep = 12) {
  if (estimateConversation(messages) <= budget) return messages;
  const from = Math.max(2, messages.length - keep);
  for (let i = 0; i < from; i++) {
    const m = messages[i];
    if (m.role !== 'tool' || (m.content?.length ?? 0) < 400 || m.thinned) continue;
    m.content = `[${m.content.length} characters, trimmed to stay inside the window - read the file again if you still need it]`;
    m.thinned = true;
  }
  return messages;
}

/** Tools whose result is the contents of one named thing, so re-reads repeat. */
export const RE_READ = new Set(['read_file', 'read_files', 'list_dir', 'grep', 'glob']);

/** The thing a call was about, when two calls for it return the same text. */
export function subjectOf(call) {
  if (!RE_READ.has(call?.name)) return null;
  const a = call.args ?? {};
  const what = a.path ?? (Array.isArray(a.paths) ? a.paths.join('|') : null) ?? a.pattern;
  if (typeof what !== 'string' || !what) return null;
  // grep and glob also depend on what was asked, not only where.
  const extra = call.name === 'grep' || call.name === 'glob' ? `|${a.pattern ?? ''}|${a.glob ?? ''}` : '';
  return `${call.name}:${what}${extra}`;
}

/**
 * Send each file once.
 *
 * Reading a file four times over a long task puts four copies of it in the
 * conversation, and the first three are worth nothing: the model reads the
 * newest and the older ones only cost tokens and invite it to answer from a
 * stale copy. Every superseded copy becomes a line saying where the current
 * one is. The newest is always kept whole, so nothing the model needs is
 * taken away, and the saved session still holds the lot.
 */
export const READ_AGAIN = 'This was read again later';
export function dedupe(messages) {
  const subject = new Map(); // toolCallId -> subject
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
    for (const c of m.toolCalls) {
      const s = subjectOf(c);
      if (s) subject.set(c.id, s);
    }
  }
  if (!subject.size) return messages;

  const newest = new Map(); // subject -> index of the last result for it
  messages.forEach((m, i) => {
    if (m.role !== 'tool') return;
    const s = subject.get(m.toolCallId);
    if (s) newest.set(s, i);
  });

  return messages.map((m, i) => {
    if (m.role !== 'tool') return m;
    const s = subject.get(m.toolCallId);
    if (!s || newest.get(s) === i) return m;
    // Short results are not worth a note in place of themselves.
    if ((m.content?.length ?? 0) < 400) return m;
    const what = s.slice(s.indexOf(':') + 1).split('|')[0];
    return {
      ...m,
      content:
        `[${m.content.length} characters. ${READ_AGAIN}, and the current ` +
        `contents of ${what} are further down this conversation — use those, not this.]`,
    };
  });
}

/** The note lean() leaves where it cut a result, which says the text is no longer here. */
export const TRIMMED = 'trimmed to keep the conversation fast';

/** Pictures still sent: the newest few. Each one is a request-sized weight on every step after it. */
const IMAGES_KEPT = 2;

/** Older pictures become a line saying so; the session on disk keeps them. */
function thinImages(messages) {
  let left = IMAGES_KEPT;
  let out = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m.images?.length || left-- > 0) continue;
    out ??= [...messages];
    const { images, ...rest } = m;
    out[i] = { ...rest, content: `${m.content ?? ''}\n\n[${images.length} picture${images.length === 1 ? ' was' : 's were'} attached here and no longer sent, to keep the conversation small. Ask for it again if you need it.]` };
  }
  return out ?? messages;
}

export function lean(messages, keep = 3) {
  return thinImages(leanResults(messages, keep));
}

function leanResults(messages, keep) {
  let seen = 0;
  let cut = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant' && messages[i].toolCalls?.length && ++seen === keep) { cut = i; break; }
  }
  if (cut <= 0) return messages;
  return messages.map((m, i) => {
    if (i >= cut) return m;
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return { ...m, toolCalls: m.toolCalls.map((c) => ({ ...c, args: thinArgs(c.args) })) };
    }
    if (m.role === 'tool' && THIN_RESULTS.has(m.name) && (m.content?.length ?? 0) > 1500) {
      return {
        ...m,
        content: `${m.content.slice(0, 300)}
… [${m.content.length} characters from an earlier step, ${TRIMMED} — run the tool again if you need this now]`,
      };
    }
    return m;
  });
}

/**
 * Is the whole text of an earlier read of this file still in what is sent?
 *
 * lean() cuts old results and dedupe() points them at a newer copy, so a read
 * that happened can have left nothing to read. Refusing a second read as
 * "already above" is only true while the text really is. A read whose result
 * never reached the conversation (a reply that was started again) is not above either.
 */
export function stillAbove(messages, file) {
  const sent = dedupe(lean(messages));
  const want = fileKey(file);
  const calls = new Set();
  for (const m of sent) {
    for (const c of m.role === 'assistant' ? m.toolCalls ?? [] : []) {
      const paths = c.name === 'read_file' ? [c.args?.path] : c.name === 'read_files' ? c.args?.paths ?? [] : [];
      if (paths.some((p) => typeof p === 'string' && fileKey(p) === want)) calls.add(c.id);
    }
  }
  // The refusals themselves are results of the same call, and are not the file.
  const refusal = /^(?:All of .+ is already above|You have already read that part)/;
  return sent.some((m) => m.role === 'tool' && calls.has(m.toolCallId) && !m.thinned && !refusal.test(m.content ?? '') &&
    !m.content?.includes(TRIMMED) && !m.content?.includes(READ_AGAIN));
}

/**
 * Should a second whole read of `file` be refused? `by` is the id of the call that marked it read.
 * Yes while that call's result is still on its way (a parallel batch), or its text is still
 * in what is sent. A call that never reached the conversation (a reply started again) read nothing.
 */
export function wholeReadAbove(messages, file, by) {
  const issued = messages.some((m) => m.role === 'assistant' && m.toolCalls?.some((c) => c.id === by));
  if (issued && !messages.some((m) => m.role === 'tool' && m.toolCallId === by)) return true;
  return stillAbove(messages, file);
}

/** One spelling per file for the read counts: "./a/b.js", "a\b.js" and "a/b.js" are one file. */
export const fileKey = (p) => { const k = path.normalize(String(p)).split(path.sep).join('/'); return process.platform === 'win32' || process.platform === 'darwin' ? k.toLowerCase() : k; };

/** Tools that write whole files, whose sizes are remembered for the turn. */
export const WHOLE_WRITES = new Set(['write_file', 'batch_write', 'create_app']);
