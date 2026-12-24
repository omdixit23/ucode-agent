// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * web.js — looking things up outside the project.
 *
 * Tavily, because it returns prose per result rather than search-engine
 * markup: the difference between something a model can use directly and
 * something it has to parse its way out of first.
 *
 * The key is separate from the model key. Without one the tool explains how to
 * turn it on and tells the model to answer from what it knows and say so —
 * which is a far better outcome than an opaque 401 mid-task.
 */

import { ToolFailure } from '../core/failure.js';
import { result } from './shared.js';

export async function webSearch({ query, max_results = 5 }) {
  if (typeof query !== 'string' || !query.trim()) {
    throw new ToolFailure({
      kind: 'bad_args',
      attempted: 'searching the web',
      failed: 'The "query" argument was missing or empty.',
      fix: 'Pass what you want to look up, as a string.',
    });
  }

  const search = query.trim();
  const key = (process.env.TAVILY_API_KEY ?? '').trim();

  if (!key) {
    throw new ToolFailure({
      kind: 'no_search_key',
      attempted: `searching the web for "${search}"`,
      failed: 'Web search is not set up: it needs a search key, and none is set (TAVILY_API_KEY). read_url still works for any page whose link you have.',
      fix:
        'Answer from what you already know and say plainly that you could not check, ' +
        'so the user knows it may be out of date. If they gave you a link, read it with read_url. ' +
        'Tell them: a free key at https://tavily.com (1000 searches a month, no card) ' +
        'in ~/.ucode/.env as TAVILY_API_KEY=... turns web search on.',
    });
  }

  const count = Math.min(Math.max(Number(max_results) || 5, 1), 10);
  let response;

  try {
    response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        api_key: key,
        query: search,
        max_results: count,
        search_depth: 'basic',
        include_answer: true,
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new ToolFailure({
      kind: err.name === 'TimeoutError' ? 'search_timeout' : 'network',
      attempted: `searching the web for "${search}"`,
      failed: err.name === 'TimeoutError'
        ? 'The search took more than 30 seconds.'
        : `Could not reach the search API: ${err.message}`,
      fix: 'Try once more. If it keeps failing, answer without it and say the search did not work.',
      cause: err,
    });
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new ToolFailure({
      kind: response.status === 401 ? 'bad_search_key' : 'search_failed',
      attempted: `searching the web for "${search}"`,
      failed: `The search API returned HTTP ${response.status}. ${body.slice(0, 200)}`,
      fix: response.status === 401
        ? 'TAVILY_API_KEY is wrong or expired — check it at https://tavily.com'
        : 'Retry once, then answer without it and say the search failed.',
    });
  }

  const data = await response.json().catch(() => ({}));
  const results = data.results ?? [];

  if (results.length === 0) return result(`Nothing came back for "${search}".`, 'no results');

  const body = results
    .map((r, i) =>
      `${i + 1}. ${r.title}\n   ${r.url}\n   ${(r.content ?? '').replace(/\s+/g, ' ').trim()}`)
    .join('\n\n');

  return result(
    (data.answer ? `In short: ${data.answer}\n\n` : '') + body,
    `${results.length} result${results.length === 1 ? '' : 's'}`
  );
}

// ---------------------------------------------------------------------------
// read_url — one page the user linked, as text. The limits are opencode's
// webfetch (MIT, see THIRD_PARTY_NOTICES.md): http(s) only, no password in the
// link, every redirect checked again, 5 MB, 30 seconds. One thing it does not
// do and this does: nothing on this computer or a private network is fetched,
// because the link may come from a page or a file rather than from the user.
// ---------------------------------------------------------------------------

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 20_000;
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 10;

/** An address on this computer, a private network, or one that is not routable. */
export function privateAddress(ip) {
  const v4 = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/i.exec(ip);
  if (v4) {
    const [a, b, c] = [Number(v4[1]), Number(v4[2]), Number(v4[3])];
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && c === 0);
  }
  const v6 = ip.toLowerCase();
  // Loopback, unique-local, link- and site-local, multicast, and the forms that
  // carry an IPv4 address inside (mapped, compatible, NAT64, 6to4).
  return v6 === '::' || v6 === '::1' || /^(?:f[cd]|fe[89a-f]|ff|64:ff9b:|2002:|::ffff:)/.test(v6) ||
    /^::[\da-f]{1,4}:[\da-f]{1,4}$/.test(v6);
}

const REFUSED = 'is on this computer or a private network, and read_url only reads public pages.';

async function checkLink(raw, lookup) {
  let url;
  try { url = new URL(raw); } catch { url = null; }
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return 'Only http:// and https:// links can be read.';
  if (url.username || url.password) return 'The link has a user name or password in it; links like that are not read.';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  try { addresses = await lookup(host); } catch { return `${host} could not be found.`; }
  // Checked here for a clear message; pinnedFetch checks again at the moment it
  // connects, so a name that answers differently the second time gets nowhere.
  if (!addresses.length || addresses.some(privateAddress)) return `${host} ${REFUSED}`;
  return null;
}

/**
 * fetch, but the address it connects to is checked as it connects: a DNS
 * server that gives a public address to the check and 127.0.0.1 to the
 * connection (rebinding) is refused there. No compression is asked for, so
 * the byte cap counts what is read.
 */
export async function pinnedFetch(url, { signal, headers = {} } = {}) {
  const { request } = await import(url.startsWith('https:') ? 'node:https' : 'node:http');
  const dns = await import('node:dns');
  const { Readable } = await import('node:stream');
  const lookup = (host, opts, done) => dns.lookup(host, { ...opts, all: true }, (err, list) => {
    if (err) return done(err);
    if (!list.length || list.some((a) => privateAddress(a.address))) {
      return done(Object.assign(new Error(`${host} ${REFUSED}`), { code: 'EPRIVATE' }));
    }
    return opts?.all ? done(null, list) : done(null, list[0].address, list[0].family);
  });
  return new Promise((resolve, reject) => {
    const req = request(url, { headers: { ...headers, 'accept-encoding': 'identity' }, signal, lookup }, (res) => {
      const fields = Object.entries(res.headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, String(v)]]));
      const empty = [204, 205, 304].includes(res.statusCode) ? (res.resume(), null) : Readable.toWeb(res);
      resolve(new Response(empty, { status: res.statusCode, headers: new Headers(fields) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** HTML as plain text: the words a reader sees, without scripts, styles or markup. */
export function htmlText(html) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  // Each pattern ends at the end of the text when its closing part never comes,
  // so a hostile page full of "<script " or "<!--" is one pass, not hours.
  return html.slice(0, 1_000_000)
    .replace(/<(script|style|noscript|template|svg|iframe|head)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/<(?:br|hr)\b[^>]*>?/gi, '\n')
    .replace(/<\/?(?:p|div|section|article|header|footer|main|nav|li|ul|ol|tr|table|h[1-6]|pre|blockquote)\b[^>]*>?/gi, '\n')
    .replace(/<\/?t[dh]\b[^>]*>?/gi, ' ')
    .replace(/<[^>]*>?/g, '') // inline tags vanish: "hel<b>lo</b>" is "hello"
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] !== '#') return named[e.toLowerCase()] ?? m;
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    })
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n[\s]*/g, '\n')
    .trim();
}

/** Read up to max bytes of a body; true in `cut` when there was more. */
async function readCapped(res, max) {
  const chunks = [];
  let size = 0;
  let cut = false;
  for await (const chunk of res.body ?? []) {
    if (size + chunk.length > max) { chunks.push(chunk.subarray(0, max - size)); cut = true; break; }
    chunks.push(chunk);
    size += chunk.length;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), cut };
}

const lookupAll = async (host) => {
  const { lookup } = await import('node:dns/promises');
  return (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
};

export async function readUrl({ url }, { fetchImpl = pinnedFetch, lookup = lookupAll } = {}) {
  const attempted = `reading ${String(url ?? '').slice(0, 120)}`;
  if (typeof url !== 'string' || !url.trim()) {
    throw new ToolFailure({ kind: 'bad_args', attempted: 'reading a web page', failed: 'The "url" argument was missing or empty.', fix: 'Pass the full link, starting with https://.' });
  }
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let at = url.trim();
  let res;
  try {
    for (let hop = 0; ; hop++) {
      const refused = await checkLink(at, lookup);
      if (refused) throw new ToolFailure({ kind: 'refused_url', attempted, failed: refused, fix: 'Read the file from the project instead, or ask the user for a public link.' });
      res = await fetchImpl(at, { redirect: 'manual', signal, headers: { accept: 'text/html, text/plain, text/markdown, application/json;q=0.9, */*;q=0.1', 'user-agent': 'ucode' } });
      const next = res.headers.get('location');
      if (![301, 302, 303, 307, 308].includes(res.status) || !next) break;
      await res.body?.cancel().catch(() => {}); // free the socket before the next hop
      if (hop >= MAX_REDIRECTS) throw new ToolFailure({ kind: 'redirects', attempted, failed: `The page sent more than ${MAX_REDIRECTS} redirects.`, fix: 'Ask the user for the final link.' });
      at = new URL(next, at).href;
    }
    if (!res.ok) {
      throw new ToolFailure({ kind: 'http_error', attempted, failed: `The page answered with HTTP ${res.status}.`, fix: res.status === 404 ? 'Check the link with the user.' : 'Try once more, then carry on without it and say so.' });
    }
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (type && !/^text\/|json|xml|javascript/.test(type)) {
      throw new ToolFailure({ kind: 'not_text', attempted, failed: `That link is ${type}, not a page with text in it.`, fix: 'Only text pages can be read; ask the user what they need from it.' });
    }
    const { text, cut } = await readCapped(res, MAX_BYTES);
    let body = /html/.test(type) || /^\s*<(?:!doctype html|html)\b/i.test(text) ? htmlText(text) : text.trim();
    const long = body.length > MAX_TEXT;
    if (long) body = body.slice(0, MAX_TEXT);
    const note = long || cut ? `\n\n[cut at ${MAX_TEXT.toLocaleString()} characters; the page is longer]` : '';
    // Its own limit, above the usual tool cap, so the page and the "cut" note both arrive.
    return result(`${at}\n\n${body || '(the page has no readable text)'}${note}`, `${body.length.toLocaleString()} characters`, MAX_TEXT + 2_000);
  } catch (err) {
    if (err instanceof ToolFailure) throw err;
    if (err?.code === 'EPRIVATE' || err?.cause?.code === 'EPRIVATE') {
      throw new ToolFailure({ kind: 'refused_url', attempted, failed: err.message, fix: 'Read the file from the project instead, or ask the user for a public link.' });
    }
    const timedOut = err?.name === 'TimeoutError' || signal.aborted;
    throw new ToolFailure({
      kind: timedOut ? 'timeout' : 'network',
      attempted,
      failed: timedOut ? `The page took more than ${TIMEOUT_MS / 1000} seconds.` : `Could not reach the page: ${err?.message ?? err}`,
      fix: 'Try once more. If it keeps failing, carry on without it and say the page could not be read.',
      cause: err,
    });
  }
}
