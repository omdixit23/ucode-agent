// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * provider.js — the only module that knows a model provider exists.
 *
 * Everything above this file speaks one small neutral message format and calls
 * ask(). Moving ucode to a different host means rewriting this file and
 * nothing else.
 *
 * Which model answers is decided by the service, and is not named anywhere in
 * ucode.
 *
 * The neutral formats:
 *   { role: 'system',    content }
 *   { role: 'user',      content, images?: [dataUrl] }
 *   { role: 'assistant', content?, toolCalls?: [{ id, name, args }] }
 *   { role: 'tool',      toolCallId, name, content }
 *
 *   tool: { name, description, parameters: <JSON Schema> }
 *
 * ask() resolves to:
 *   { text, reasoning, toolCalls, usage, finishReason }
 */

import { join } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import dotenv from 'dotenv';
import { accountHeaders, readQuota } from './account.js';
import { activeProvider, applyProvider, modelContext, moveOldKey, sameServer } from './providers.js';
import OpenAI from 'openai';
import { jsonrepair } from 'jsonrepair';
import { Failure } from './failure.js';

/** Personal config lives here, outside the package, so upgrades never touch it. */
export const UCODE_HOME = join(homedir(), '.ucode');
export const ENV_FILE = join(UCODE_HOME, '.env');

/** ucode's own service: it holds the key and picks the model, so nothing here does. */
export const SERVICE = 'https://ucode-relay.omdixit.workers.dev';

// Only the real environment and ~/.ucode/.env configure ucode (dotenv never
// overwrites a variable that exists, so the real environment wins). The project's
// own .env is NOT read: a cloned repo could name its own server there and be sent
// the key saved for another one. Its UCODE_ lines are only reported: see projectEnvNote.
const shellBase = process.env.UCODE_BASE_URL;
const shellKey = process.env.UCODE_API_KEY;
dotenv.config({ path: ENV_FILE, quiet: true });
// A key saved in the file belongs to the server the file names. When the shell points
// ucode somewhere else for a session, that key stays behind.
if (shellBase && !shellKey && process.env.UCODE_API_KEY) {
  let saved = {};
  try { saved = dotenv.parse(readFileSync(ENV_FILE)); } catch { /* no file */ }
  if (saved.UCODE_BASE_URL && !sameServer(saved.UCODE_BASE_URL, shellBase)) delete process.env.UCODE_API_KEY;
}
moveOldKey();
applyProvider();
useProxyFromEnv();

/**
 * One plain line when this folder's .env tried to set ucode's own settings,
 * else ''. The file is only read, never applied.
 */
export function projectEnvNote(cwd = process.cwd()) {
  let text;
  try { text = readFileSync(join(cwd, '.env')); } catch { return ''; }
  const names = Object.keys(dotenv.parse(text)).filter((k) => /^UCODE_/.test(k));
  return names.length
    ? `This folder's .env sets ${names.join(', ')}. ucode ignores it: only ~/.ucode/.env can change ucode's own settings.`
    : '';
}

/**
 * HTTP_PROXY, HTTPS_PROXY and NO_PROXY, from the real environment or ~/.ucode/.env.
 * Node's own fetch ignores them unless asked. Newer Node can be asked at runtime;
 * on older Node it only reads NODE_USE_ENV_PROXY=1 given when it starts. Says whether it is on.
 */
export function useProxyFromEnv() {
  if (!proxyWanted()) return true;
  // A server on this computer (Ollama, LM Studio) is never behind the office proxy.
  const no = [process.env.no_proxy ?? process.env.NO_PROXY, 'localhost,127.0.0.1,::1,[::1]'].filter(Boolean).join(',');
  process.env.NO_PROXY = no;
  if (process.env.no_proxy !== undefined) process.env.no_proxy = no;
  if (typeof http.setGlobalProxyFromEnv === 'function') { http.setGlobalProxyFromEnv(); return true; }
  return process.env.NODE_USE_ENV_PROXY === '1';
}
function proxyWanted() { return Boolean(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy); }
/** True when a proxy is set and this Node cannot use it. */
export const proxyIgnored = () => proxyWanted() && process.env.NODE_USE_ENV_PROXY !== '1' && typeof http.setGlobalProxyFromEnv !== 'function';

/** Seconds to wait on successive rate limits that come with no retry-after. */
const RATE_LIMIT_BACKOFF = [5, 10, 20];

/**
 * How long a stream may go without a single chunk before it counts as frozen.
 *
 * A free endpoint can accept a request and then send nothing at all, and the
 * only thing that used to end that was the five-minute request timeout — five
 * minutes of a spinner, then the same again on the retry. Reasoning streams
 * as it is produced, so even the slowest thinker sends something well inside
 * a minute; silence for that long means nobody is working on the reply.
 */
export const stallLimit = () => Number(process.env.UCODE_STALL_MS) || 60_000;

/**
 * How long to wait for the first piece of a reply.
 *
 * A whole app in one create_app can be a minute of silence before anything
 * arrives, and a one-minute watchdog cancelled those replies as frozen and
 * started them again: "provider stalled" on requests that were fine. Silence before
 * the reply starts gets this long; once it is arriving, stallLimit applies.
 */
export const firstReplyLimit = () =>
  Number(process.env.UCODE_FIRST_REPLY_MS) || Number(process.env.UCODE_STALL_MS) || 120_000;

/** Freezes in a row before ucode stops asking. */
export const MAX_STALLS = 3;
let stalls = 0;

let client = null;

/**
 * Another OpenAI-compatible server instead of ucode's service: Ollama on this
 * computer, or any host UCODE_BASE_URL points at. It gets none of the pacing.
 */
export const customProvider = () => Boolean(process.env.UCODE_BASE_URL);

/**
 * How hard the model thinks, per request: 'low', 'medium' or 'high'.
 *
 * 'low' got a two-step riddle right that no thinking got wrong, for under a
 * second more, and costs a whole-app write nothing. 'medium' and 'high' spend
 * thousands of tokens on it. So the loop asks for 'low' on ordinary steps and
 * saves the dearer levels for where they pay.
 *
 * UCODE_THINK=0 sends no level at all. A server that rejects the field is
 * remembered and not sent it again.
 */
const thinkingOn = (q) => process.env.UCODE_THINK !== '0' && !q.drop.has('reasoning_effort');

/**
 * Thinking switched off for one request (opts.quick), in the words the server knows.
 *
 * DeepSeek's models ignore the level: asked for a simple to-do app they drafted
 * it in their head for 25,000 tokens, 85 to 190 seconds, and wrote the same app
 * in 22 with thinking off. Models that follow the level keep it.
 */
const thinkingOff = (q) => (!customProvider() || !/deepseek/i.test(process.env.UCODE_MODEL ?? '') ? null
  : /openrouter\.ai/i.test(process.env.UCODE_BASE_URL) ? (q.drop.has('reasoning') ? null : { reasoning: { enabled: false } })
    : q.drop.has('thinking') ? null : { thinking: { type: 'disabled' } });

/** Requests actually sent this process — what the free daily limit counts. */
let requests = 0;
export const requestCount = () => requests;

/**
 * The service's free tier takes 20 requests a minute. Going over costs a
 * refusal and then a wait; spacing the requests out beforehand costs a second
 * or two, and only when a build is actually running that fast. One under the
 * limit. UCODE_RPM sets the number; 0 turns pacing off.
 */
export function rpmFor() {
  const set = process.env.UCODE_RPM;
  if (set !== undefined && set !== '') return Math.max(0, Number(set) || 0);
  return customProvider() ? 0 : 19;
}

/** How long to wait before the next request, given when the recent ones went out. */
export function paceDelay(times, now, rpm) {
  if (!rpm) return 0;
  const recent = times.filter((t) => now - t < 60_000);
  if (recent.length < rpm) return 0;
  return Math.max(0, recent[recent.length - rpm] + 60_000 - now);
}

let sentAt = []; // when the last minute's requests went out

async function pace(opts) {
  // Read fresh after every wait and added to with no await in between:
  // parallel workers each see the others' requests.
  for (;;) {
    const wait = paceDelay(sentAt, Date.now(), rpmFor());
    if (!wait || opts.signal?.aborted) break;
    opts.onWait?.(`keeping under the free per-minute limit — ${Math.ceil(wait / 1000)}s`);
    await pause(Math.min(1000, wait));
  }
  const now = Date.now();
  sentAt = [...sentAt.filter((t) => now - t < 60_000), now];
  requests++;
}

/**
 * What a server has shown it will not take, kept for the session so each
 * mistake is made once: parameters to leave out, the other name for the output
 * limit, system messages sent as user text, no reasoning handed back, and the
 * window an error named. Per server and model.
 */
const quirks = new Map();
const quirkKey = () => `${process.env.UCODE_BASE_URL ?? 'service'}|${process.env.UCODE_MODEL ?? ''}`;
const quirk = () => {
  if (!quirks.has(quirkKey())) quirks.set(quirkKey(), { drop: new Set(), maxCompletion: false, systemAsUser: false, noReasoning: false, fillReasoning: false, window: null });
  return quirks.get(quirkKey());
};

/** "128000", "128k" or "1m" -> tokens, else 0. */
const tokensIn = (text) => {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([km])?\s*$/i.exec(text ?? '');
  return m ? Math.round(Number(m[1]) * ({ k: 1e3, m: 1e6 }[m[2]?.toLowerCase()] ?? 1)) : 0;
};

/**
 * How many tokens one request may occupy.
 *
 * Requests are what is limited, not tokens, so this rations nothing: it is how
 * far a conversation may grow before its older turns are folded away. From
 * what the person set (UCODE_CONTEXT), else what the server's own error named,
 * else the model's window from its provider's list; see modelContext().
 */
export function contextLimit() {
  const override = tokensIn(process.env.UCODE_MAX_CONTEXT_TOKENS) || tokensIn(process.env.UCODE_CONTEXT);
  // What the server itself said beats a guess, and beats a setting too when it is smaller.
  const said = customProvider() ? quirk().window : null;
  if (override > 0) return Math.min(override, said ?? Infinity);
  if (!customProvider()) return 256_000;
  return said ?? modelContext();
}

/** Read the window out of a "too long" error, so the next fold is sized to it. Returns it, or null. */
export function learnWindow(failure) {
  const text = `${failure?.cause?.message ?? ''} ${JSON.stringify(failure?.cause?.error ?? '')}`;
  const hit = [
    /maximum context length is ([\d,]+)/i, /context length is only ([\d,]+)/i, /context (?:window|size|length)(?: \w+){0,2} (?:is|of) ([\d,]+)/i,
    /n_ctx\D{0,6}([\d,]+)/i, /([\d,]+) maximum context length/i, /limit of ([\d,]+) tokens/i, /maximum prompt length is ([\d,]+)/i,
    /Limit (\d+), Requested \d+/i,
  ].map((re) => re.exec(text)?.[1]).find(Boolean);
  const n = Number(String(hit ?? '').replace(/,/g, ''));
  if (!customProvider() || !(n >= 1_000 && n <= 10_000_000)) return null;
  quirk().window = n;
  return n;
}

/**
 * A rough local token count, used to decide when to compact *before* a
 * request goes out. Real numbers come back in the response usage; this only
 * has to be close enough to trigger at the right time.
 *
 * About four letters to a token holds for English and code. Hindi, Chinese,
 * Arabic and the like run near one token to a letter, emoji more: counting
 * them at a quarter let a Marathi conversation be three times the size ucode
 * believed.
 */
export function estimateTokens(text) {
  if (!text) return 0;
  const s = String(text);
  const other = s.replace(/[\u0000-\u02ff]/g, '').length;
  return Math.ceil((s.length - other) / 4 + other);
}

/** A picture costs about this much whatever its size on disk. */
const IMAGE_TOKENS = 800;

export function estimateConversation(messages) {
  let total = 0;
  for (const m of messages) {
    total += estimateTokens(m.content || '');
    for (const call of m.toolCalls || []) {
      total += estimateTokens(call.name) + estimateTokens(JSON.stringify(call.args || {}));
    }
    if (m.reason) total += estimateTokens(JSON.stringify(m.reason));
    total += (m.images?.length ?? 0) * IMAGE_TOKENS;
    total += 4; // role and framing overhead per message
  }
  return total;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/**
 * No key is bundled here, and none ever should be: anyone can read one out of a
 * public package. ucode's service holds it, and asks nothing of the user.
 */
const apiKey = () => (customProvider() ? process.env.UCODE_API_KEY?.trim() : '') || 'none';

function connection() {
  if (client) return client;
  client = new OpenAI({
    apiKey: apiKey(),
    baseURL: process.env.UCODE_BASE_URL || `${SERVICE}/v1`,
    // A model can think for a long time before its first token, so the
    // ceiling is deliberately generous. maxRetries is 0 because ask() owns
    // retrying: its attempts are narrated on screen instead of happening
    // silently somewhere inside the SDK.
    timeout: Number(process.env.UCODE_REQUEST_TIMEOUT_MS) || 300_000,
    maxRetries: 0,
    // The shared service: who is asking, which message it is, their own key.
    ...(customProvider() ? {} : {
      fetch: async (url, init = {}) => {
        const headers = new Headers(init.headers);
        for (const [k, v] of Object.entries(accountHeaders())) headers.set(k, v);
        const res = await fetch(url, { ...init, headers });
        readQuota(res.headers);
        return res;
      },
    }),
  });
  return client;
}

/** Drop the cached client so the next request picks up a changed server. */
export function resetConnection() {
  client = null;
}

/** "1.5s", "2m59.56s", "1h2m" -> seconds */
function seconds(value) {
  if (!value) return null;
  const m = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)m?s)?$/
    .exec(String(value).trim());
  if (!m) return null;
  const total = (parseFloat(m[1]) || 0) * 3600 + (parseFloat(m[2]) || 0) * 60 + (parseFloat(m[3]) || 0);
  return total > 0 ? total : null;
}

// ---------------------------------------------------------------------------
// Neutral format -> wire format
// ---------------------------------------------------------------------------

function wireTools(tools) {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters ?? { type: 'object', properties: {} },
    },
  }));
}

/** The fields servers use to hand a model's reasoning back: sent back as received, or not at all. */
const REASON_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_details'];

/**
 * Whose reasoning a message holds. A reply's reasoning is only for the server
 * and model that wrote it, so a changed model never gets another's.
 */
export const reasonKey = () => (customProvider() ? quirkKey() : null);

function wireMessages(messages, q = quirk()) {
  const out = [];
  const own = customProvider();
  const key = reasonKey();
  messages.forEach((m) => {
    if (m.role === 'user' && m.images?.length) {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: m.content ?? '' },
          ...m.images.map((url) => ({ type: 'image_url', image_url: { url } })),
        ],
      });
    } else if (m.role === 'system') {
      const before = out.at(-1);
      if (!out.length) out.push({ role: 'system', content: m.content ?? '' });
      else if (out.every((w) => w.role === 'system')) before.content += `\n\n${m.content ?? ''}`; // one system message at the top, which every server takes
      else if (q.systemAsUser) {
        // A server that refuses a system message mid-chat is told it as text from the user.
        if (before?.role === 'user' && typeof before.content === 'string') before.content += `\n\n${m.content ?? ''}`;
        else out.push({ role: 'user', content: m.content ?? '' });
      } else out.push({ role: 'system', content: m.content ?? '' });
    } else if (m.role === 'user') {
      out.push({ role: 'user', content: m.content ?? '' });
    } else if (m.role === 'assistant') {
      const wire = { role: 'assistant', content: m.content || '' };
      // Sent back as received on every assistant message that has it, whatever user messages
      // came between: with tools in the request, DeepSeek wants the reasoning of every earlier turn.
      if (own && !q.noReasoning) {
        if (m.reason && m.reasonFor === key) Object.assign(wire, m.reason);
        else if (q.fillReasoning) wire.reasoning_content = ''; // a server that insists, for messages written before reasoning was kept
      }
      if (m.toolCalls?.length) {
        wire.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
          // Some servers sign each tool call with its reasoning, and refuse the
          // next step if the signature does not come back with the call.
          ...(c.extra && own ? { extra_content: c.extra } : {}),
        }));
      }
      out.push(wire);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content ?? '' });
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// Turning provider errors into something a person can act on
// ---------------------------------------------------------------------------

function bodyOf(err) {
  // Some servers wrap the error in a list - [{ "error": { ... } }] - so a lookup
  // for error.message found nothing, and a used-up daily limit came out as busy.
  const first = (b) => (Array.isArray(b) ? b[0] : b);
  if (err?.error) {
    const e = first(err.error);
    return { error: e?.error ?? e };
  }
  const raw = String(err?.message ?? '');
  const start = raw.search(/[[{]/);
  if (start === -1) return null;
  try {
    return first(JSON.parse(raw.slice(start)));
  } catch {
    return null;
  }
}

/**
 * How providers say the conversation no longer fits, from opencode's list
 * (MIT, see THIRD_PARTY_NOTICES.md). Most arrive as a plain HTTP 400, which on
 * its own reads as a malformed request and would end the turn; recognised,
 * the conversation is folded and the request sent again.
 */
const OVERFLOW = [
  /prompt is too long/i, /request_too_large/i, /input is too long for requested model/i,
  /exceeds the context window/i,
  /exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
  /input token count.*exceeds the maximum/i, /tokens in request more than max tokens allowed/i,
  /maximum prompt length is \d+/i, /reduce the length of the messages/i,
  /maximum context length is \d+ tokens/i,
  /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
  /input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)/i,
  /exceeds the limit of \d+/i, /exceeds the available context size/i, /greater than the context length/i,
  /context window exceeds limit/i, /exceeded model token limit/i, /context[_ ]length[_ ]exceeded/i,
  /request entity too large/i, /context length is only \d+ tokens/i, /input length.*exceeds.*context length/i,
  /prompt too long; exceeded (?:max )?context length/i, /too large for model with \d+ maximum context length/i,
  /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i,
  /model_context_window_exceeded/i, /too many tokens/i, /token limit exceeded/i,
];
const THROTTLED = [/^(?:throttling error|service unavailable):/i, /rate limit/i, /too many requests/i];

/** A limit on the conversation's size, as opposed to a limit on how fast it is sent. */
export const overflowed = (text) =>
  !THROTTLED.some((p) => p.test(text)) && OVERFLOW.some((p) => p.test(text));

/**
 * A server's own words for "busy, try again", also from opencode. Some pass an
 * upstream's hiccup through as "Provider returned error" on a 400,
 * and treating that as a bad request stopped builds that one retry would save.
 */
const TRANSIENT = /overloaded|service[ _-]unavailable|internal[ _-]error|internal server error|server[ _-]error|provider[ _-]returned[ _-]error|resource[ _-]exhausted|try your request again|retry your request|\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/i;

const ASKING = 'asking for a reply';
const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const DOCTOR = 'Run /doctor to see whether the AI service is up.';

/**
 * ucode's service answers every failure with a code of its own. What each one
 * means for the person waiting, and whether asking again can help: the kinds
 * rate_limit, server, timeout and network are retried, the rest stop at once.
 */
function fromService({ code, retry_after: after, reset_at: reset }) {
  switch (code) {
    case 'user_limit': {
      const resetAt = Number(reset) > Date.now() ? Number(reset) : null;
      return {
        kind: 'user_limit',
        failed: "You've used today's 100 free messages.",
        fix: `They come back${resetAt ? ` at ${clock(resetAt)}` : ' within a day'}. To keep going now, run ucode on your own provider (many have free tiers): /key`,
      };
    }
    case 'bad_key':
      return { kind: 'bad_key', failed: 'Your saved key did not work.', fix: '/key adds a new one; /key remove goes back to the free shared service.' };
    case 'daily_limit': {
      const resetAt = Number(reset) > Date.now() ? Number(reset) : null;
      return {
        kind: 'rate_limit',
        failed: 'Today\'s free requests are used up. Everyone using ucode shares them.',
        fix: `${resetAt ? `They start again at ${clock(resetAt)}.` : 'They start again once a day.'} To keep going now, run ucode on your own provider (many have free tiers): /key`,
        detail: { daily: true, resetAt },
      };
    }
    case 'rate_limited':
    case 'busy': {
      const retryAfter = Number(after) > 0 ? Number(after) : null;
      return {
        kind: 'rate_limit',
        failed: `${code === 'busy' ? 'The AI service is busy' : 'Too many requests this minute'}${retryAfter ? ` — clear in ${Math.ceil(retryAfter)}s` : ''}.`,
        fix: 'ucode waits these out on its own. If it keeps up, try again in a few minutes.',
        detail: { daily: false, retryAfter, resetAt: null },
      };
    }
    case 'offline':
      return {
        kind: 'offline',
        failed: 'ucode\'s AI service is switched off right now.',
        fix: 'Nothing is wrong on your computer, and your work is saved. Try again later, and make sure ucode is up to date: npm install -g @omdixit23/ucode',
      };
    case 'refused':
      return { kind: 'refused', failed: 'The AI service declined this request.', fix: 'Say it another way, or /new to start fresh.' };
    case 'too_large':
      return {
        kind: 'too_large',
        failed: 'The conversation has grown too large to send.',
        fix: 'Run /new for a fresh session, or attach fewer and smaller pictures.',
      };
    case 'bad_json':
    case 'bad_request':
      return { kind: 'bad_request', failed: 'The AI service could not accept this request.', fix: 'The conversation has something in it that it will not take. /new starts a fresh one.' };
    case 'not_found':
    case 'method':
      return { kind: 'outdated', failed: 'This version of ucode no longer matches its AI service.', fix: 'Update it: npm install -g @omdixit23/ucode' };
    case 'timeout':
      return { kind: 'timeout', failed: 'The AI service did not answer in time.', fix: `Send it again in a minute. ${DOCTOR}` };
    case 'cut':
      return { kind: 'network', failed: 'The reply was cut off before it finished.', fix: 'ucode asks again by itself. If it keeps happening, send the message again.' };
    case 'unavailable':
    case 'unreachable':
      return { kind: 'server', failed: 'The AI service is having trouble right now. That is its side, not yours.', fix: `Wait a minute and send again. ${DOCTOR}` };
    default:
      return null;
  }
}

/** Seconds to wait, from whichever way a server says it. */
function retryDelay(err, detail) {
  // `??` cannot be used to chain through Number(): Number(undefined) is NaN,
  // which is neither null nor undefined, so it would swallow every fallback
  // after it and the wait would silently never be found.
  const header = err?.headers?.get?.('retry-after');
  const asNumber = Number(header);
  // retry-after-ms is exact and often well under a second; waiting the
  // five-second fallback instead is time thrown away on every rate limit.
  const exactMs = Number(err?.headers?.get?.('retry-after-ms'));
  const asDate = header && !Number.isFinite(asNumber) ? (Date.parse(header) - Date.now()) / 1000 : NaN;
  return (Number.isFinite(exactMs) && exactMs > 0 ? exactMs / 1000 : null) ??
    seconds(header) ??
    (Number.isFinite(asNumber) && asNumber > 0 ? asNumber : null) ??
    (asDate > 0 ? asDate : null) ??
    seconds(/(?:try again|retry) in (\d[\dhms.]*[hms])/i.exec(detail)?.[1]);
}

/** Turn whatever went wrong into what happened and what to do about it. */
export function explain(err, stopped = false) {
  if (err instanceof Failure) return err;

  const status = err?.status ?? err?.statusCode ?? null;
  const body = bodyOf(err);
  // Some servers (Mistral) put an object, not a sentence, in `message`: { detail: [{ loc, msg }] }.
  const said = body?.error?.message;
  const detail = typeof said === 'string' ? said
    : Array.isArray(said?.detail) ? said.detail.map((d) => `${d?.loc?.at?.(-1) ?? ''}: ${d?.msg ?? ''}`).join('; ')
      : said ? JSON.stringify(said) : String(err?.message ?? err);
  const own = customProvider();
  const who = own ? (activeProvider() ? activeProvider().name : 'The server at UCODE_BASE_URL') : 'The AI service';
  const failure = (fields) => new Failure({ attempted: ASKING, cause: err, ...fields });

  // The useful text is often not on the error itself. undici reports a socket
  // that closed mid-response as a bare `TypeError: terminated` and puts the
  // real reason on `cause`, so the whole chain is matched rather than the top
  // message alone — otherwise an ordinary dropped connection, which is worth
  // retrying, gets reported as an unknown fault, which is not.
  const chain = [];
  for (let e = err, n = 0; e && n < 5; e = e.cause, n++) chain.push(e.message, e.code);
  const raw = chain.filter(Boolean).join(' | ') || String(err);

  // Only a stop the user asked for: a connection that drops part way also
  // says "aborted" (ECONNABORTED, ECONNRESET), and is worth asking again.
  if (stopped || [err?.name, err?.constructor?.name].some((n) => n === 'AbortError' || n === 'APIUserAbortError') || /operation was aborted|request was aborted/i.test(String(err?.message))) {
    return failure({ kind: 'aborted', failed: 'The request was cancelled.', fix: 'Send the message again when you are ready.' });
  }

  const known = fromService(body?.error ?? {});
  if (known) {
    // The service's own wait, then any header that says it another way.
    if (known.kind === 'rate_limit' && !known.detail.daily) known.detail.retryAfter ??= retryDelay(err, detail);
    return failure({ ...known, detail: { status, ...known.detail } });
  }

  // Certificate trouble never clears by asking again.
  if (/CERT_|SELF_SIGNED|UNABLE_TO_(?:VERIFY|GET)|DEPTH_ZERO|ERR_TLS|certificate/i.test(raw)) {
    return failure({
      kind: 'tls',
      failed: 'The secure connection was refused: this computer does not trust the certificate it was shown.',
      fix: 'Check the date and time on this computer. On a work or school network, or with an antivirus that inspects traffic, set NODE_EXTRA_CA_CERTS to its certificate, or try another network.',
    });
  }

  if (status === 401 || status === 403 || status === 407 || /invalid[_ ]api[_ ]key|api key not valid|pass a valid api key|API_KEY_INVALID/i.test(`${detail} ${raw}`)) {
    return own
      ? failure({ kind: 'invalid_api_key', failed: `${who} rejected the key (HTTP ${status ?? 401}).`, fix: 'Check UCODE_API_KEY in ~/.ucode/.env for a typo or trailing space.' })
      : failure({ kind: 'blocked', failed: `Something between this computer and the AI service refused the request (HTTP ${status ?? 403}).`, fix: 'Turn off any VPN or proxy, or try another network, and send it again.' });
  }

  if (status !== 429 && (status === 413 || overflowed(detail) || overflowed(raw))) {
    // "Limit 6000, Requested 9500": a per-request size cap, which a fresh chat does not lift.
    const cap = /Limit (\d+), Requested (\d+)/i.exec(detail);
    return failure({
      kind: 'too_large',
      failed: cap ? `This service takes at most ${cap[1]} tokens in one request, and this one needs about ${cap[2]}.` : 'The conversation no longer fits in one request.',
      fix: cap ? 'Pick a model or plan with a bigger limit: /model or /key.' : 'Run /new for a fresh session, or set UCODE_CONTEXT (for example 32k) so ucode folds older turns away sooner.',
    });
  }

  if (status === 429 || /rate[_ ]limit/i.test(raw)) {
    const meta = body?.error?.metadata ?? {};
    const daily = /per[- ]?day|RPD|TPD|daily/i.test(`${detail} ${meta.limit_source ?? ''}`);
    const resetMs = Number(meta.headers?.['X-RateLimit-Reset'] ?? err?.headers?.get?.('x-ratelimit-reset'));
    const resetAt = daily && Number.isFinite(resetMs) && resetMs > Date.now() ? resetMs : null;
    const cap = Number(meta.headers?.['X-RateLimit-Limit']) || null;
    const retryAfter = retryDelay(err, detail);
    // An allowance or a balance that ran out is not a busy moment: asking again cannot help.
    // Some servers word a per-minute limit the same way, and say to wait seconds; those are waited out.
    if (!daily && !(retryAfter > 0 && retryAfter <= 3600) && /free_tier_limit|insufficient_(?:user_)?quota|free allowance|exceeded your current quota|insufficient (?:balance|credits?)/i.test(`${body?.error?.code ?? ''} ${body?.error?.type ?? ''} ${detail}`)) {
      const back = /\b\d{1,2} [A-Z][a-z]{2,8} \d{4}(?: at \d{1,2}:\d{2}(?: UTC)?)?/.exec(detail)?.[0];
      return failure({
        kind: 'rate_limit',
        failed: 'The allowance for this model is used up.',
        fix: `${back ? `It comes back on ${back}. ` : ''}${activeProvider() ? '/model picks another model, /key another service.' : 'Until then, set another UCODE_MODEL in ~/.ucode/.env.'}`,
        detail: { retryAfter: null, daily: true, resetAt: null },
      });
    }
    const wait = retryAfter ? (retryAfter >= 60 ? `${Math.ceil(retryAfter / 60)} min` : `${Math.ceil(retryAfter)}s`) : null;
    return failure({
      kind: 'rate_limit',
      failed: daily
        ? `The daily limit${cap ? ` of ${cap} requests` : ''} is used up.`
        : `Too many requests just now${wait ? ` — clear in ${wait}` : ''}.`,
      fix: daily
        ? `It resets ${resetAt ? `at ${clock(resetAt)}` : 'once a day'}. Nothing to do until then.`
        : 'ucode waits these out on its own, and spaces its requests to fit.',
      detail: { retryAfter, daily, resetAt },
    });
  }

  // Some upstreams validate tool calls themselves and reject an invented one,
  // which fails the whole request. Recoverable: the loop feeds this back.
  if (body?.error?.code === 'tool_use_failed' || /tool call validation failed/i.test(detail)) {
    const attemptedName = /call tool '([^']+)'/.exec(detail)?.[1];
    return failure({
      kind: 'bad_tool_call',
      failed: attemptedName
        ? `The AI tried to call "${attemptedName}", which is not one of its tools.`
        : 'The AI made a tool call that was rejected.',
      fix: 'Use only the tools supplied with the request.',
      detail: { attemptedName },
    });
  }

  if (status === 400 && /tool calling.*not supported/i.test(detail)) {
    return failure({ kind: 'no_tool_support', failed: `${who} cannot call tools, which ucode needs for every task.`, fix: activeProvider() ? '/model picks one that can.' : 'Point UCODE_MODEL at one that can.' });
  }

  if (status === 400 && !TRANSIENT.test(detail)) {
    return failure({
      kind: 'bad_request',
      failed: own ? `The request was rejected as malformed (HTTP 400): ${detail}` : 'The AI service could not accept this request (HTTP 400).',
      fix: 'The conversation has something in it that will not be accepted. /new starts a fresh one.',
    });
  }

  // On another server a 404 is nearly always a model name with a typo.
  if (status === 404 || (own && /does not exist|model.*not found|decommissioned/i.test(raw))) {
    return own
      ? failure({ kind: 'bad_model', failed: `${who} has nothing for that request (HTTP 404).`, fix: activeProvider() ? '/model picks another model.' : 'Check UCODE_BASE_URL and UCODE_MODEL.' })
      : failure(fromService({ code: 'not_found' }));
  }

  // A request dropped because nothing came back in time. Nothing was
  // generated, so retrying is safe — and ask() does it before anyone notices.
  if (
    [408, 504, 522, 524].includes(status) || err?.name === 'APIConnectionTimeoutError' ||
    /idle timeout|timed out|timeout/i.test(detail) || /idle timeout|timed out|ETIMEDOUT|UND_ERR_\w*TIMEOUT/i.test(raw)
  ) {
    return failure({ kind: 'timeout', failed: `${who} sent nothing back in time.`, fix: `ucode already asked again. Send it once more in a minute. ${own ? '' : DOCTOR}`.trim(), detail: { status } });
  }

  if (status >= 500 || status === 400) {
    return failure({
      kind: 'server',
      failed: `${who} is having trouble right now (HTTP ${status}). That is its side, not yours.`,
      fix: `Wait a minute and send again. ${own ? '' : DOCTOR}`.trim(),
      detail: { status },
    });
  }

  // `terminated` and `premature close` are what a connection dropped part way
  // through a reply looks like. Nothing usable arrived, so it is safe to send
  // again — and it happens often enough that treating it as fatal would be the
  // single most visible flaw in the agent.
  if (
    /ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|EPIPE|network|fetch failed|failed to fetch|socket hang up|terminated|premature close|other side closed|UND_ERR|upstream connect|connection (?:error|refused|lost)|socket connection was closed|reset before headers|getaddrinfo/i.test(raw) ||
    err?.name === 'APIConnectionError'
  ) {
    // No DNS answer or no route: the machine is offline, and saying so beats
    // a raw "getaddrinfo ENOTFOUND" on a demo screen.
    const offline = /ENOTFOUND|EAI_AGAIN|getaddrinfo|ENETUNREACH|EHOSTUNREACH/i.test(raw);
    return failure({
      kind: 'network',
      detail: { offline: offline || /ECONNREFUSED/.test(raw) },
      failed: offline ? 'This computer looks offline: the AI service could not be found.'
        : own && /ECONNREFUSED/.test(raw) ? 'Nothing is running at UCODE_BASE_URL.'
          : 'The connection to the AI service dropped.',
      fix: proxyIgnored()
        ? 'A proxy is set (HTTPS_PROXY), but this Node cannot use it. Update Node to 24 or newer, or start ucode with NODE_USE_ENV_PROXY=1 (Node 22.21 or newer).'
        : 'ucode retries this by itself. If it keeps happening, check the Wi-Fi, VPN and any proxy (HTTPS_PROXY), then send again.',
    });
  }

  if (TRANSIENT.test(raw)) {
    return failure({ kind: 'server', failed: `${who} is having trouble right now.`, fix: 'Wait a minute and send again.', detail: { status } });
  }

  return failure({
    kind: 'unknown',
    failed: own ? detail : 'Something unexpected came back from the AI service.',
    fix: 'Send it once more. If it repeats, start ucode with --debug for the full trace.',
  });
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// The one call
// ---------------------------------------------------------------------------

/**
 * Send a conversation and get a normalized reply.
 *
 * @param {Array}  messages neutral messages
 * @param {Array}  [tools]  neutral tool definitions
 * @param {object} [opts]   { signal, maxOutputTokens, reasoning, effort,
 *                            attempts, onText, onThinking, onWait }
 *
 * No temperature is sent, whatever a caller asks: newer models refuse it and the
 * rest do fine on their own default.
 */
export async function ask(messages, tools = [], opts = {}) {
  const q = quirk();
  const build = () => {
    const request = {
      // The service decides which model answers; only another server is told.
      model: customProvider() ? process.env.UCODE_MODEL || 'default' : 'ucode',
      messages: wireMessages(messages, q),
    };
    const wired = wireTools(tools);
    if (wired) {
      request.tools = wired;
      if (!q.drop.has('tool_choice')) request.tool_choice = 'auto';
    }
    if (opts.maxOutputTokens && !q.drop.has('max_tokens')) request[q.maxCompletion ? 'max_completion_tokens' : 'max_tokens'] = opts.maxOutputTokens;
    if (opts.reasoning && !q.drop.has('reasoning')) request.reasoning = opts.reasoning;
    const off = opts.quick ? thinkingOff(q) : null;
    if (off) Object.assign(request, off);
    else if (opts.effort && thinkingOn(q)) request.reasoning_effort = opts.effort;
    return request;
  };
  let request = build();
  const effortWanted = request.reasoning_effort !== undefined;

  // A side call (the design review) passes fewer: it is better skipped than
  // waited on through a string of rate-limit pauses.
  const attempts = opts.attempts ?? 4;
  let problem;

  // Text already on screen cannot be unprinted, so a stream is only safe to
  // retry while it is still silent. Every timeout worth retrying happens
  // before the first token, so this costs nothing in practice.
  let printed = 0;
  // Always streamed, even with nowhere to show it: a whole app in one reply
  // takes minutes, and an unstreamed request that long is cut off upstream
  // (`ucode -p` sent the same app request four times and wrote nothing).
  const callOpts = { ...opts, live: Boolean(opts.onText), onText: (d) => { if (opts.onText) { printed += d.length; opts.onText(d); } } };

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await pace(opts);
      const reply = await streamed(request, { ...callOpts, q });
      stalls = 0;
      if (request.reasoning_effort === undefined && effortWanted) q.drop.add('reasoning_effort');
      return reply;
    } catch (err) {
      problem = explain(err, opts.signal?.aborted);
      if (printed) problem.detail.printed = true; // the loop says it is starting over

      // A server that names what it will not take gets a request without it, once,
      // and is not asked for it again this session. Each change is new, so this ends.
      if (!printed && customProvider() && learnFrom(problem, request, q)) {
        request = build();
        attempt--;
        continue;
      }

      // A server that does not know reasoning_effort rejects the whole request.
      // Asked once more without it; only if that works is it left off for good,
      // so a 400 for some other reason never switches thinking off.
      if (problem.kind === 'bad_request' && request.reasoning_effort !== undefined && printed === 0) {
        delete request.reasoning_effort;
        attempt--;
        continue;
      }

      // Retrying a model that keeps freezing only repeats the wait. After a
      // few in a row, say so and stop.
      if (!problem.detail?.stalled) stalls = 0;
      else if (++stalls >= MAX_STALLS) {
        stalls = 0;
        throw new Failure({
          kind: 'stalled',
          attempted: ASKING,
          failed: `The AI service froze ${MAX_STALLS} times in a row: it took the request and then sent nothing.`,
          fix: `Wait a few minutes and send again. ${DOCTOR}`,
          cause: problem,
        });
      }

      // A per-minute limit is a wait, not a failure. Sit it out rather than
      // making the user retype their message. Free endpoints often refuse
      // without saying how long to wait, so when there is no retry-after the
      // pauses grow on their own — 5s, 10s, 20s — and only then does the
      // error go up to the loop, which waits longer.
      // What it says to wait is believed once. A pool that is still full after
      // that says "one second" every time, and asking each second keeps it full.
      const told = problem.detail?.retryAfter;
      const grown = RATE_LIMIT_BACKOFF[attempt - 1];
      const wait = Number.isFinite(told) && told > 0 && told <= 90
        ? (attempt === 1 ? told : Math.max(told, grown ?? told))
        : grown;
      if (
        problem.kind === 'rate_limit' && !problem.detail?.daily &&
        wait && attempt < attempts && printed === 0 && !problem.detail?.handed && !opts.signal?.aborted
      ) {
        const until = Date.now() + wait * 1000;
        while (Date.now() < until && !opts.signal?.aborted) {
          opts.onWait?.(`rate limited — resuming in ${Math.ceil((until - Date.now()) / 1000)}s`);
          await pause(Math.min(1000, until - Date.now()));
        }
        if (opts.signal?.aborted) break;
        continue;
      }

      const worthRetrying =
        problem.kind === 'server' || problem.kind === 'network' || problem.kind === 'timeout';
      if (!worthRetrying || attempt === attempts || opts.signal?.aborted) break;
      if (printed > 0) break; // half an answer is on screen; do not print it twice
      if (problem.detail?.handed) break; // its first tool calls are already running

      // A stalled provider needs longer to come back than a dropped socket
      // does, and the wait is narrated so a slow turn never looks like a hang.
      const backoff = problem.kind === 'timeout'
        ? 1500 * 2 ** (attempt - 1)
        : 400 * 2 ** (attempt - 1);
      opts.onWait?.(
        `${problem.kind === 'timeout' ? 'no answer yet' : problem.kind === 'server' ? 'the AI service is having trouble' : 'connection dropped'} — ` +
        `retrying (${attempt + 1}/${attempts})`
      );
      await pause(backoff);
    }
  }

  throw problem;
}

/**
 * Reasoning stays with the messages that carry it, and goes back only to the
 * model that wrote it: another model's is dropped here, not kept in the session.
 */
export function forgetReasoning(messages) {
  const key = reasonKey();
  for (const m of messages) if (m.reason && m.reasonFor !== key) { delete m.reason; delete m.reasonFor; }
}

/** What a reply's reasoning looks like on the message that records it. Never shown, never summarised. */
export const reasonOf = (reply) => (reply?.reasoningRaw && reasonKey() ? { reason: reply.reasoningRaw, reasonFor: reasonKey() } : {});

/**
 * Read a 400 or 422 for what the server will not take, and remember it in `q`.
 * True when something new was learned, so asking again will differ.
 */
function learnFrom(problem, request, q) {
  const cause = problem.cause;
  if (![400, 422].includes(cause?.status ?? cause?.statusCode)) return false;
  const text = `${cause.message ?? ''} ${JSON.stringify(cause.error ?? '')}`.toLowerCase();
  let changed = false;
  const drop = (name) => { if (!q.drop.has(name)) { q.drop.add(name); changed = true; } };

  // Refused with the switch in it, named or not: it is the one field no other server knows.
  if ('thinking' in request) drop('thinking');
  for (const name of ['reasoning_effort', 'parallel_tool_calls', 'tool_choice']) if (name in request && text.includes(name)) drop(name);
  if (/stream_options|include_usage/.test(text)) drop('stream_options');
  if ('reasoning' in request && /\breasoning\b(?!_)/.test(text)) drop('reasoning');

  // One name for the output limit or the other: swapped once, then left out.
  const limit = q.maxCompletion ? 'max_completion_tokens' : 'max_tokens';
  if (limit in request && text.includes(limit)) {
    if (text.includes(q.maxCompletion ? 'max_tokens' : 'max_completion_tokens') && !q.swapped) { q.maxCompletion = !q.maxCompletion; q.swapped = changed = true; } else drop('max_tokens');
  }

  // "reasoning_content must be passed back" is the server asking for it, not refusing it:
  // messages with none get an empty one. Anything else naming the field is a refusal of it.
  if (/reasoning_content|reasoning_details|\breasoning\b/.test(text)) {
    if (/must be passed|passed back|pass(?:ed)? (?:it )?back|required|missing|not (?:been )?(?:passed|provided)/.test(text)) {
      if (!q.fillReasoning && !q.noReasoning) q.fillReasoning = changed = true;
    } else if (request.messages.some((m) => REASON_FIELDS.some((f) => f in m)) && !q.noReasoning) q.noReasoning = changed = true;
  }

  // A system message after the first is refused.
  if (!q.systemAsUser && request.messages.some((m, i) => i > 0 && m.role === 'system') && /\bsystem\b/.test(text) && /role|message|first|position|begin|alternat|order/.test(text)) q.systemAsUser = changed = true;
  return changed;
}

/**
 * Some models write their thinking into the reply itself, between <thought> tags,
 * and it was shown as part of the answer. Split out as it streams - a tag can
 * arrive in pieces - so thinking goes where thinking goes. flush() hands back
 * whatever was held at the end.
 */
export function thoughtFilter() {
  let inside = false;
  let held = '';
  const split = (chunk) => {
    let rest = held + chunk;
    held = '';
    let text = '';
    let thought = '';
    while (rest) {
      const tag = inside ? '</thought>' : '<thought>';
      const at = rest.indexOf(tag);
      if (at >= 0) {
        if (inside) thought += rest.slice(0, at); else text += rest.slice(0, at);
        rest = rest.slice(at + tag.length);
        inside = !inside;
        continue;
      }
      // Hold back an ending that could be the start of the tag.
      let keep = 0;
      for (let k = Math.min(tag.length - 1, rest.length); k > 0; k--) {
        if (tag.startsWith(rest.slice(-k))) { keep = k; break; }
      }
      const body = rest.slice(0, rest.length - keep);
      if (inside) thought += body; else text += body;
      held = rest.slice(rest.length - keep);
      rest = '';
    }
    return { text, thought };
  };
  split.flush = () => {
    const out = inside ? { text: '', thought: held } : { text: held, thought: '' };
    held = '';
    return out;
  };
  return split;
}

/** A hotel or café sign-in page answers every request with a web page of its own. */
function notAPage(response) {
  if (!/text\/html/i.test(response?.headers?.get?.('content-type') ?? '')) return;
  throw new Failure({
    kind: 'blocked',
    attempted: ASKING,
    failed: 'A web page came back instead of a reply.',
    fix: 'The network is probably asking you to sign in. Open any site in a browser, sign in to the Wi-Fi, and send it again.',
  });
}

/** Collect a streamed reply, handing deltas out as they land. */
let replies = 0;
async function streamed(request, opts) {
  // A watchdog of its own, so a frozen stream can be ended without it looking
  // like the user pressed stop.
  const quiet = new AbortController();
  const stop = () => quiet.abort();
  opts.signal?.addEventListener('abort', stop, { once: true });
  if (opts.signal?.aborted) stop(); // stopped before it began: nothing is sent
  let stalled = false;
  let timer;
  // Nothing of the reply itself yet: text, reasoning or a tool call. Chunks
  // that carry none of those (a role, usage) do not count as it having started.
  let started = false;
  const limit = () => (started ? stallLimit() : firstReplyLimit());
  const frozen = (cause) => new Failure({
    kind: 'timeout',
    attempted: ASKING,
    failed: `The AI service went silent for ${Math.round(limit() / 1000)}s, so ucode stopped waiting.`,
    fix: `ucode asks again by itself. If it keeps freezing, wait a few minutes. ${DOCTOR}`,
    detail: { stalled: true, handed: handed.size },
    cause,
  });
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { stalled = true; quiet.abort(); }, limit());
  };

  let text = '';
  let reasoning = '';
  let finishReason = null;
  let usage = null;
  const split = thoughtFilter();
  const slots = [];          // tool calls, in the order they began
  const open = new Map();    // index -> the call still being written there
  const handed = new Set();  // calls already given to onToolCall
  const reasonRaw = {};      // reasoning exactly as the server sent it, to hand back with the calls
  const names = request.tools?.map((t) => t.function.name);
  // A call's id is the server's, else this reply's own stamp and its place; two the same,
  // in this reply or an earlier one, would answer each other's results.
  const stamp = `${Date.now().toString(36)}${(replies++).toString(36)}`;
  const named = (o) => o.id || `call_${stamp}_${slots.indexOf(o)}`;
  const idOf = (slot) => {
    const n = slots.indexOf(slot);
    return slots.findIndex((o) => named(o) === named(slot)) === n ? named(slot) : `${named(slot)}_${n}`;
  };
  const callOf = (slot, cutOff = false) => readCall({ id: idOf(slot), name: slot.name, raw: slot.args, cutOff, names, extra: slot.extra });

  try {
    alive();
    const { data: stream, response } = await connection().chat.completions
      .create(
        { ...request, stream: true, ...(opts.q?.drop.has('stream_options') ? {} : { stream_options: { include_usage: true } }) },
        { signal: quiet.signal }
      )
      .withResponse();
    notAPage(response);
    // A server that ignores stream:true answers with one whole JSON reply: read it as a single chunk.
    const whole = /application\/json/i.test(response?.headers?.get?.('content-type') ?? '');
    const chunks = whole ? [wholeAsChunk(await response.json())] : stream;

    for await (const chunk of chunks) {
      if (opts.signal?.aborted) break;
      if (chunk.usage) usage = chunk.usage;

      const choice = chunk.choices?.[0];
      const delta = choice?.delta ?? choice?.message ?? {};
      const content = parts(delta.content);
      if (content.said || content.thought || delta.reasoning || delta.reasoning_content || delta.reasoning_details?.length || delta.tool_calls?.length) started = true;
      alive();
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;

      // Reasoning arrives on a channel of its own: `reasoning` on some
      // servers, `reasoning_content` on others.
      const thinking = (delta.reasoning ?? delta.reasoning_content) || content.thought;
      if (thinking) {
        reasoning += thinking;
        opts.onThinking?.(thinking);
      }
      for (const field of ['reasoning_content', 'reasoning']) if (typeof delta[field] === 'string') reasonRaw[field] = (reasonRaw[field] ?? '') + delta[field];
      if (Array.isArray(delta.reasoning_details)) reasonRaw.reasoning_details = mergeDetails(reasonRaw.reasoning_details ?? [], delta.reasoning_details);

      if (content.said) {
        const { text: said, thought } = split(content.said);
        if (thought) {
          reasoning += thought;
          opts.onThinking?.(thought);
        }
        if (said) {
          text += said;
          opts.onText(said);
        }
      }

      // A tool call's name and arguments arrive across several chunks. Servers differ in
      // how they say which call a chunk belongs to (an index, an id, neither, the same
      // index for every call, the id or the name on the first chunk only or on every
      // one), so a chunk is placed by what it carries, and a new call starts when it
      // plainly is one.
      for (const call of delta.tool_calls ?? []) {
        const fn = call.function ?? {};
        const object = fn.arguments !== null && typeof fn.arguments === 'object'; // arrives whole, not as text
        const more = typeof fn.arguments === 'string' ? fn.arguments : object ? JSON.stringify(fn.arguments) : '';
        let slot = call.id ? slots.find((o) => o.id === call.id) : null;
        if (!slot) {
          const there = call.index === undefined ? slots.at(-1) : open.get(call.index);
          const fresh = !there || (call.id
            ? Boolean(there.id)
            : Boolean(fn.name && there.name && (fn.name !== there.name || (more && wholeJson(there.args)))));
          if (!fresh) slot = there;
          else {
            // Every call before this one is finished, so those that parse can start running
            // while the rest are still being written.
            if (opts.onToolCall) {
              for (const prev of slots) if (!handed.has(prev) && wholeJson(prev.args)) { handed.add(prev); opts.onToolCall(callOf(prev)); }
            }
            slot = { id: '', name: '', args: '' };
            slots.push(slot);
          }
        }
        if (call.index !== undefined) open.set(call.index, slot);
        if (call.id) slot.id = call.id;
        if (call.extra_content) slot.extra = call.extra_content;
        // A name sent again on every chunk is still one name.
        if (fn.name && fn.name !== slot.name && !names?.includes(slot.name)) slot.name += fn.name;
        if (object) slot.args = more; else slot.args += more;

        // A whole app arrives as one enormous arguments string that takes a
        // minute or two to write. Handing it over as it grows is what lets the
        // caller say which file is being written right now, instead of showing
        // a spinner that has meant nothing for ninety seconds.
        if (more) opts.onToolArgs?.({ index: slots.indexOf(slot), name: slot.name, args: slot.args });
      }
    }
  } catch (err) {
    if (stalled && !opts.signal?.aborted) throw frozen(err);
    // Calls already handed over are running: asking again would run them twice.
    const problem = explain(err, opts.signal?.aborted);
    if (handed.size) problem.detail.handed = handed.size;
    throw problem;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', stop);
  }
  // The watchdog's abort can also end the stream quietly instead of throwing.
  // Carrying on from there would run a half-written tool call: JSON repair
  // closes a cut-off file write, and the truncated file lands on disk.
  if (stalled && !opts.signal?.aborted) throw frozen();
  // Only a caller showing the reply live keeps what came before a stop; a side
  // call (a summary) must not take half a reply for a whole one.
  if (opts.signal?.aborted && !opts.live) throw explain(new Error('stopped'), true);
  // So can a dropped connection. Every finished reply says why it finished;
  // one that does not was cut off, and is never run as if it were whole.
  if (!finishReason && !opts.signal?.aborted) {
    throw new Failure({ attempted: ASKING, ...fromService({ code: 'cut' }), detail: { handed: handed.size } });
  }
  // The provider's own filter ended it: asking again gets the same, and the text is not the whole answer.
  if (finishReason === 'content_filter') {
    throw new Failure({ attempted: ASKING, kind: 'refused', failed: 'The AI service stopped this answer early.', fix: 'Say it another way, or /new to start fresh.' });
  }
  // What was held back in case it began a tag is drawn too, not only kept.
  const tail = split.flush();
  if (tail.text) {
    text += tail.text;
    opts.onText(tail.text);
  }
  if (tail.thought) {
    reasoning += tail.thought;
    opts.onThinking?.(tail.thought);
  }

  const toolCalls = slots.map((slot) => callOf(slot, finishReason === 'length'));
  // Some servers say "stop" even when they ask for tools.
  if (toolCalls.length && (finishReason === 'stop' || finishReason === 'function_call')) finishReason = 'tool_calls';

  return {
    text: text.trim(),
    reasoning: reasoning.trim(),
    toolCalls,
    usage: {
      promptTokens: usage?.prompt_tokens ?? 0,
      outputTokens: usage?.completion_tokens ?? 0,
      totalTokens: usage?.total_tokens ?? 0,
      cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
    },
    finishReason: finishReason ?? 'stop',
    reasoningRaw: Object.keys(reasonRaw).length ? reasonRaw : null,
  };
}

/** A whole chat.completion as the one chunk a stream would have sent. */
function wholeAsChunk(body) {
  const choice = body?.choices?.[0];
  const m = choice?.message ?? {};
  return { usage: body?.usage, choices: choice ? [{ delta: { ...m, tool_calls: m.tool_calls?.map((c, index) => ({ index, ...c })) }, finish_reason: choice.finish_reason ?? (m.content || m.tool_calls?.length ? 'stop' : null) }] : [] };
}

/** Content as a string, or as the parts some servers send: [{ type: 'text', text }, { type: 'thinking', thinking: [...] }]. */
function parts(content) {
  if (!Array.isArray(content)) return { said: content ?? '', thought: '' };
  const out = { said: '', thought: '' };
  for (const p of content) {
    if (/think|reason/i.test(p?.type ?? '')) out.thought += typeof p.thinking === 'string' ? p.thinking : Array.isArray(p.thinking) ? p.thinking.map((t) => t?.text ?? '').join('') : p.text ?? p.reasoning ?? '';
    else out.said += typeof p === 'string' ? p : p?.text ?? '';
  }
  return out;
}

/** Is this text a whole JSON object: a tool call's arguments that are complete? */
function wholeJson(text) {
  try { const v = JSON.parse(text); return Boolean(v) && typeof v === 'object' && !Array.isArray(v); } catch { return false; }
}

/** reasoning_details arrives in pieces: text for the same entry joins, anything else is kept as sent. */
function mergeDetails(list, incoming) {
  for (const item of incoming) {
    const last = list.at(-1);
    const joins = last && item && last.type === item.type && last.index === item.index && ['reasoning.text', 'reasoning.summary'].includes(item.type);
    if (!joins) { list.push({ ...item }); continue; }
    for (const key of ['text', 'summary']) if (typeof item[key] === 'string') last[key] = (last[key] ?? '') + item[key];
    if (item.signature) last.signature = item.signature;
  }
  return list;
}

/**
 * Recover the files from a file-write call whose JSON will not parse.
 *
 * The usual cause is a double quote inside the code that the model forgot to
 * escape — `className="flex"` — which ends the JSON string early. No general
 * repair can know which quote was meant, but a file write has a fixed shape:
 * "path", then "content", then either the next file or the end. Splitting on
 * that shape and escaping the stray quotes gets every file back.
 */
/**
 * Which calls can be rebuilt out of broken JSON.
 *
 * All three carry file contents — hundreds of lines of HTML, CSS and
 * JavaScript escaped into a JSON string — which is the one argument shape a
 * model gets wrong often enough to matter. Everything else is short enough
 * that a parse failure is a real mistake, worth reporting rather than guessing
 * around.
 */
const SALVAGEABLE = new Set(['write_file', 'batch_write', 'create_app']);

/**
 * The plain string arguments sitting beside a files array, read off the raw
 * text when the object as a whole will not parse.
 *
 * Only the keys create_app needs, and only from before the files begin, so a
 * "name" belonging to something nested inside a file cannot be mistaken for
 * the app's own.
 */
function scalarArgs(text) {
  const at = text.search(/"files"\s*:/);
  const head = at > 0 ? text.slice(0, at) : text;
  const out = {};
  for (const key of ['folder', 'name', 'description', 'template', 'design']) {
    const hit = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(head);
    if (hit) out[key] = hit[1].replace(/\\(["\\/])/g, '$1');
  }
  return out;
}

/**
 * Rebuild the edits out of a broken edit_file or edit_files call.
 *
 * The same problem as a broken write, one level down: an edit carries two
 * slabs of somebody's source as escaped JSON strings, and one stray character
 * loses the call. edit_files failed this way three times in a row in a traced
 * build, at the end of a turn, which is a turn that ends having undone nothing
 * and fixed nothing.
 *
 * Safer than it sounds. Every edit is applied by replaceOnce, which requires
 * old_string to appear exactly once and refuses otherwise — so an edit
 * recovered wrongly does not corrupt a file, it fails to match and says so.
 * The risk of guessing is a clear error; the cost of not guessing is the whole
 * call. Truncated replies are still refused upstream, where half a string
 * would mean half a file.
 *
 * Each edit is attributed to the nearest "path" before it, which is how
 * edit_files nests them; edit_file has exactly one of each.
 */
export function salvageEdits(text) {
  const heads = [...text.matchAll(/"old_string"\s*:\s*"/g)];
  if (!heads.length) return null;

  const paths = [...text.matchAll(/"path"\s*:\s*"((?:[^"\\]|\\.)*)"/g)];
  const NEW = '"new_string"';
  const out = [];

  for (let i = 0; i < heads.length; i++) {
    const oldFrom = heads[i].index + heads[i][0].length;
    const newKey = text.indexOf(NEW, oldFrom);
    if (newKey < 0) return null;

    const opens = /^\s*:\s*"/.exec(text.slice(newKey + NEW.length));
    if (!opens) return null;
    const newFrom = newKey + NEW.length + opens[0].length;

    // The value runs until whatever structure comes next — the following edit,
    // or the following file — and the trailing JSON punctuation comes off.
    const nextEdit = i + 1 < heads.length ? heads[i + 1].index : text.length;
    const nextPath = paths.find((m) => m.index > newFrom)?.index ?? text.length;
    const strip = (v) => v.replace(/"[\s,{}[\]]*$/, '');

    const old_string = unescapeLoose(strip(text.slice(oldFrom, newKey)));
    const new_string = unescapeLoose(strip(text.slice(newFrom, Math.min(nextEdit, nextPath))));
    const owner = paths.filter((m) => m.index < heads[i].index).pop();

    if (!owner || !old_string) return null;
    out.push({ path: unescapeLoose(owner[1]), old_string, new_string });
  }

  return out.length ? out : null;
}

/** The same edits, grouped under their file, which is edit_files' own shape. */
export function groupEdits(edits) {
  const byPath = new Map();
  for (const { path, old_string, new_string } of edits) {
    if (!byPath.has(path)) byPath.set(path, []);
    byPath.get(path).push({ old_string, new_string });
  }
  return [...byPath].map(([path, list]) => ({ path, edits: list }));
}

export function salvageWrites(text) {
  const heads = [...text.matchAll(/"path"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"content"\s*:\s*"/g)];
  if (!heads.length) return null;

  const files = [];
  for (let i = 0; i < heads.length; i++) {
    const from = heads[i].index + heads[i][0].length;
    const to = i + 1 < heads.length ? heads[i + 1].index : text.length;
    // The string ends at the last quote that is followed by nothing but JSON
    // punctuation — `"}, {`, or `"}}, {` when the model added a brace, or `"}]}`.
    const body = text.slice(from, to).replace(/"[\s,{}[\]]*$/, '');
    const content = unescapeLoose(body);
    const pathValue = unescapeLoose(heads[i][1]);
    if (!pathValue || !content) return null; // not the shape we thought — leave it an honest error
    files.push({ path: pathValue, content });
  }
  return files.length ? files : null;
}

/**
 * Decode a JSON string body the forgiving way: the standard escapes are
 * honoured, and everything JSON would reject — a raw line break, a tab, a stray
 * quote, an escape JSON does not know — is kept as the character it plainly is.
 */
function unescapeLoose(s) {
  const simple = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\' || i === s.length - 1) { out += c; continue; }
    const next = s[++i];
    if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 1, i + 5))) {
      out += String.fromCharCode(parseInt(s.slice(i + 1, i + 5), 16));
      i += 4;
    } else {
      out += simple[next] ?? next;
    }
  }
  return out;
}

/**
 * A tool named with the wrong case or separators — "Read_File", "readFile",
 * "functions.read_file" — is the tool it plainly means. opencode repairs the
 * case the same way; refusing costs a whole round trip to learn a spelling.
 */
export function fixName(name, names) {
  if (!names?.length || typeof name !== 'string' || names.includes(name)) return name;
  const squash = (s) => s.replace(/^(?:functions|tools?)[.:]/i, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return names.find((n) => squash(n) === squash(name)) ?? name;
}

/**
 * Parse one tool call's arguments.
 *
 * A parse error is recorded on the call rather than thrown. The loop hands it
 * back to the model, which usually fixes its own JSON on the next step —
 * cheaper than failing the whole turn over a stray comma.
 */
export function readCall({ id, name, raw, cutOff = false, names, extra }) {
  const call = { id, name: fixName(name, names), args: {} };
  if (extra) call.extra = extra;
  name = call.name;
  const text = String(raw ?? '').trim();
  if (!text || text === 'null') return call; // no arguments
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) call.args = parsed;
    else call.parseError = `arguments must be a JSON object, got ${Array.isArray(parsed) ? 'array' : typeof parsed}`;
  } catch (err) {
    // A missing comma or a stray control character in a 3,000-token
    // batch_write used to throw the whole step away — half a minute of output
    // discarded over one character. Repair the usual slips instead. Never when
    // the reply was cut off at the output limit, though: repairing that would
    // close the string and quietly write half a file.
    if (!cutOff) {
      try {
        const fixed = JSON.parse(jsonrepair(text));
        if (fixed && typeof fixed === 'object' && !Array.isArray(fixed)) {
          call.args = fixed;
          call.repaired = true;
          return call;
        }
      } catch { /* beyond general repair — try the file-write shape next */ }

      if (name === 'edit_file' || name === 'edit_files' || name === 'multi_edit') {
        const edits = salvageEdits(text);
        if (edits) {
          if (name === 'edit_file') call.args = edits[0];
          else if (name === 'multi_edit') {
            call.args = { path: edits[0].path, edits: edits.map(({ old_string, new_string }) => ({ old_string, new_string })) };
          } else call.args = { files: groupEdits(edits) };
          call.repaired = true;
          return call;
        }
      }

      const salvaged = SALVAGEABLE.has(name) ? salvageWrites(text) : null;
      if (salvaged) {
        if (name === 'write_file') call.args = salvaged[0];
        // create_app carries the app in the same { path, content } shape, with
        // a few plain strings beside it. Losing the entire call because one of
        // several hundred lines of HTML held a raw newline is how a build ends
        // with no files at all — which is what it did: refused three times,
        // the folder never created, the turn over in sixty-six seconds having
        // produced nothing. The scalars are read back off the same text.
        else if (name === 'create_app') call.args = { ...scalarArgs(text), files: salvaged };
        else call.args = { files: salvaged };
        call.repaired = true;
        return call;
      }
    }
    if (cutOff) call.cutOff = true;
    call.parseError = `${err.message} — the raw arguments were: ${text.slice(0, 300)}`;
  }
  return call;
}
