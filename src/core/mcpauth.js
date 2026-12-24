// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * mcpauth.js — signing in to a remote MCP server (OAuth 2.1, as the MCP
 * authorization spec describes it).
 *
 *   server answers 401 -> its protected-resource metadata -> its sign-in
 *   server's metadata -> a client id (registered on the spot, or from the
 *   config) -> browser -> http://127.0.0.1:<random port>/callback -> token.
 *
 * Only a person who types `ucode mcp login <name>` (or /mcp login <name>)
 * starts it: nothing here runs by itself, and a server that needs sign-in just
 * says so at start-up.
 *
 * What it holds to:
 *   - https only (http only on this computer: 127.0.0.1, localhost, ::1);
 *   - PKCE S256, a state that must come back unchanged, the `resource`
 *     parameter on every request, and the sign-in server's `iss` checked;
 *   - the token goes only to the server it was issued for, in the
 *     Authorization header, and nowhere else: not in a URL, a log, an
 *     environment variable, a message to the model or a command;
 *   - the token file is ~/.ucode/mcp-auth.json, owner-only, written whole to a
 *     temp file and renamed. (Windows ignores file modes: there the home
 *     folder's own permissions are what protect it.)
 */

import crypto from 'node:crypto';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openInBrowser } from './opener.js';

export const LOGIN_MS = 300_000;
const NET_MS = 15_000;
const SKEW_MS = 60_000;

export const authFile = () => path.join(os.homedir(), '.ucode', 'mcp-auth.json');

/** Plain-spoken failures: `message` is shown to the user as it is. */
const fail = (message) => Object.assign(new Error(message), { signIn: true });

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
/** https anywhere; http only to this computer. */
export function secureUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname));
  } catch {
    return false;
  }
}

/** The one spelling of a server's address: no #fragment, no lone trailing slash. */
export function canonical(url) {
  const u = new URL(String(url));
  u.hash = '';
  return `${u.origin}${u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '')}${u.search}`;
}

export const sameOrigin = (a, b) => new URL(a).origin === new URL(b).origin;

// ---------------------------------------------------------------------------
// The token file
// ---------------------------------------------------------------------------

async function readStore(file = authFile()) {
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {}; // missing, or unreadable: nobody is signed in, and signing in writes it afresh
  }
}

async function writeStore(store, file = authFile()) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    // Windows refuses a rename while another one lands on the same file: try again briefly.
    for (let n = 0; ; n++) {
      try { await fs.rename(temp, file); break; } catch (err) {
        if (n >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
        await new Promise((r) => setTimeout(r, 20 * (n + 1)));
      }
    }
  } catch (err) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Read, change, write back, one at a time: servers refresh together at start-up,
 * and a rotated refresh token that gets overwritten would sign the user out.
 * ponytail: in this process only; two ucodes at once can still step on each other.
 */
let queue = Promise.resolve();
function update(change) {
  const job = queue.then(async () => {
    const store = await readStore();
    change(store);
    await writeStore(store);
  });
  queue = job.catch(() => {});
  return job;
}

/** Who a server's token was issued by, or null when nobody is signed in to it. */
export async function signedIn(serverUrl) {
  const rec = (await readStore())[canonical(serverUrl)];
  return rec?.accessToken || rec?.refreshToken ? { issuer: rec.issuer } : null;
}

export async function logout(serverUrl) {
  const key = canonical(serverUrl);
  const rec = (await readStore())[key];
  if (!rec) return false;
  await update((s) => { delete s[key]; });
  // Best effort: ask the sign-in server to forget the refresh token too.
  if (rec.revocationEndpoint && rec.refreshToken && secureUrl(rec.revocationEndpoint)) {
    const body = new URLSearchParams({ token: rec.refreshToken, token_type_hint: 'refresh_token', client_id: rec.clientId });
    await fetch(rec.revocationEndpoint, { method: 'POST', body, signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
  return true;
}

// ---------------------------------------------------------------------------
// Talking to the servers
// ---------------------------------------------------------------------------

/** Parameters of a WWW-Authenticate header: resource_metadata, scope, error. */
export function parseChallenge(header) {
  const out = {};
  for (const m of String(header ?? '').matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) out[m[1]] = m[2] ?? m[3];
  return out;
}

/** A network failure in a sentence a person can use. */
export function unreachable(err, url) {
  const host = (() => { try { return new URL(url).host; } catch { return String(url); } })();
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return Object.assign(new Error(`${host} did not answer in time`), { signIn: true });
  return Object.assign(new Error(`could not reach ${host}${err?.cause?.code ? ` (${err.cause.code})` : ''}`), { signIn: true });
}

/** fetch, with plain errors. */
export const get = (url, init) => fetch(url, init).catch((err) => { throw unreachable(err, url); });

async function getJson(url) {
  if (!secureUrl(url)) throw fail(`ucode will not use ${url}: sign-in addresses must be https`);
  const res = await get(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(NET_MS) });
  if (!res.ok) return null;
  if (!secureUrl(res.url)) throw fail('a sign-in address sent ucode somewhere that is not https, so it stopped');
  return res.json().catch(() => null);
}

/** What the sign-in server said went wrong, in its words, short. */
const said = (body) => String(body?.error_description ?? body?.error ?? 'no reason given').slice(0, 200);

/**
 * Find out how to sign in to an MCP server: its sign-in server, and what that
 * server can do. { open: true } when the server wants no sign-in at all.
 */
export async function discover(serverUrl) {
  const server = new URL(serverUrl);
  const probe = await get(serverUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ucode', version: '0' } } }),
    redirect: 'manual',
    signal: AbortSignal.timeout(NET_MS),
  });
  await probe.body?.cancel().catch(() => {});
  if (probe.ok) return { open: true };
  if (probe.status !== 401) throw fail(`the server answered ${probe.status} instead of asking for a sign-in, so there is nothing to sign in to`);

  const challenge = parseChallenge(probe.headers.get('www-authenticate'));
  const base = `${server.origin}/.well-known/oauth-protected-resource`;
  const where = challenge.resource_metadata ? [challenge.resource_metadata] : [`${base}${server.pathname === '/' ? '' : server.pathname}`, base];
  let prm = null;
  for (const url of where) { prm = await getJson(url); if (prm?.authorization_servers?.length) break; }
  if (!prm?.authorization_servers?.length) throw fail('this server asks for a key but does not say how to sign in. If you have a key, put it in the config as a header (see ucode mcp add --header)');

  // The metadata must be about this server, not another one.
  if (prm.resource) {
    let res;
    try { res = new URL(prm.resource); } catch { res = null; }
    if (!res || res.origin !== server.origin || !`${server.pathname}/`.startsWith(`${res.pathname.replace(/\/$/, '')}/`)) {
      throw fail('the server\'s sign-in details are about a different address than the one you added, so ucode stopped');
    }
  }

  const issuer = String(prm.authorization_servers[0]);
  if (!secureUrl(issuer)) throw fail(`the sign-in server ${issuer} is not https, so ucode will not use it`);
  const iss = new URL(issuer);
  const path0 = iss.pathname === '/' ? '' : iss.pathname.replace(/\/$/, '');
  // RFC 8414 / OpenID discovery, in the order the MCP spec gives.
  const urls = path0
    ? [`${iss.origin}/.well-known/oauth-authorization-server${path0}`, `${iss.origin}/.well-known/openid-configuration${path0}`, `${iss.origin}${path0}/.well-known/openid-configuration`]
    : [`${iss.origin}/.well-known/oauth-authorization-server`, `${iss.origin}/.well-known/openid-configuration`];
  let meta = null;
  for (const url of urls) { meta = await getJson(url); if (meta?.issuer) break; }
  if (!meta?.issuer) throw fail(`could not read how to sign in at ${issuer}`);
  if (String(meta.issuer).replace(/\/$/, '') !== issuer.replace(/\/$/, '')) {
    throw fail(`the sign-in server says it is ${meta.issuer}, not ${issuer}, so ucode stopped`);
  }
  if (!secureUrl(meta.authorization_endpoint) || !secureUrl(meta.token_endpoint)) throw fail('the sign-in server gave addresses that are not https, so ucode stopped');
  if (!meta.code_challenge_methods_supported?.includes('S256')) throw fail('the sign-in server does not support the safe sign-in ucode needs (PKCE), so ucode stopped');

  return {
    issuer: meta.issuer,
    meta,
    resource: canonical(serverUrl),
    scope: challenge.scope ?? (prm.scopes_supported?.length ? prm.scopes_supported.join(' ') : undefined),
  };
}

/** Dynamic client registration; null when the server does not offer it. */
async function register(meta, redirectUri) {
  if (!meta.registration_endpoint || !secureUrl(meta.registration_endpoint)) return null;
  const res = await get(meta.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'ucode',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
    signal: AbortSignal.timeout(NET_MS),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.client_id) throw fail(`the sign-in server would not register ucode: ${said(body)}`);
  return { clientId: body.client_id, clientSecret: body.client_secret, authMethod: body.token_endpoint_auth_method };
}

/** One call to a token endpoint. Resolves the fields kept; throws a plain sentence. */
/** How a client with a secret proves itself: what it was registered with, else what the server offers. */
function authMethod(client, meta = {}) {
  if (!client.clientSecret) return 'none';
  if (client.authMethod) return client.authMethod;
  const offered = meta.token_endpoint_auth_methods_supported;
  return !offered || offered.includes('client_secret_basic') ? 'client_secret_basic' : 'client_secret_post';
}

async function tokenRequest(endpoint, params, client, meta = {}) {
  const body = new URLSearchParams(params);
  const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (client.clientSecret) {
    if (authMethod(client, meta) === 'client_secret_basic') headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`).toString('base64')}`;
    else body.set('client_secret', client.clientSecret);
  }
  body.set('client_id', client.clientId);
  const res = await get(endpoint, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(NET_MS) });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) {
    throw Object.assign(fail(`the sign-in server refused: ${said(json)}`), { oauth: json?.error });
  }
  if (String(json.token_type ?? 'bearer').toLowerCase() !== 'bearer') throw fail('the sign-in server gave a kind of token ucode cannot use');
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresAt: Number.isFinite(Number(json.expires_in)) ? Date.now() + Number(json.expires_in) * 1000 : undefined,
    scope: json.scope,
  };
}

// ---------------------------------------------------------------------------
// Signing in
// ---------------------------------------------------------------------------

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sameText = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const PAGE = (text) => `<!doctype html><meta charset="utf-8"><title>ucode</title><body style="font:16px system-ui;margin:3rem"><p>${text}</p>`;

/**
 * Wait for the browser to come back to us once. Resolves { code }, or rejects
 * with a plain sentence: wrong state, wrong issuer, denied, timed out, stopped.
 */
function waitForCallback({ state, issuer, wantsIss, timeoutMs, signal, started }) {
  return new Promise((resolve, reject) => {
    let timer;
    const server = http.createServer((req, res) => {
      let url;
      try { url = new URL(req.url, 'http://127.0.0.1'); } catch { res.writeHead(404).end(); return; } // "//" is not an address
      const port = server.address().port;
      if (url.pathname !== '/callback' || req.headers.host !== `127.0.0.1:${port}`) { res.writeHead(404).end(); return; }
      const q = url.searchParams;
      let problem = null;
      if (!q.get('state') || !sameText(q.get('state'), state)) problem = 'the sign-in did not come back the way ucode started it (wrong state), so it was stopped';
      else if (q.get('error')) problem = `sign-in was refused${q.get('error_description') ? `: ${q.get('error_description').slice(0, 200)}` : ''}`;
      else if (q.get('iss') ? q.get('iss') !== issuer : wantsIss) problem = 'the sign-in came back from a different server than the one ucode asked, so it was stopped';
      else if (!q.get('code')) problem = 'the sign-in came back without a code, so it was stopped';
      res.writeHead(problem ? 400 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(PAGE(problem ? 'ucode could not finish signing in. You can close this tab.' : 'You are signed in. You can close this tab and go back to ucode.'));
      done(problem ? fail(problem) : null, { code: q.get('code') });
    });
    const done = (err, value) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      server.close();
      server.closeAllConnections?.();
      if (err) reject(err); else resolve(value);
    };
    const onAbort = () => done(fail('sign-in was stopped'));
    server.on('error', (err) => done(fail(`ucode could not listen for the sign-in on this computer: ${err.message}`)));
    server.listen(0, '127.0.0.1', () => {
      timer = setTimeout(() => done(fail(`nobody finished signing in within ${Math.round(timeoutMs / 60_000)} minutes, so ucode stopped waiting`)), timeoutMs);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      started(`http://127.0.0.1:${server.address().port}/callback`);
    });
  });
}

/**
 * Sign in to one remote server. `spec` is { name, url, oauth? } with the url
 * already filled in; `oauth` may carry { clientId, clientSecret, scope }.
 * `say(line)` shows progress; `open(url)` starts the browser.
 * Resolves { issuer }.
 */
export async function login(spec, {
  say = () => {}, open = (url) => openInBrowser(url, { root: process.cwd() }), signal, timeoutMs = LOGIN_MS,
} = {}) {
  const serverUrl = spec.url;
  if (!secureUrl(serverUrl)) throw fail(`${spec.name} is at ${serverUrl}, which is not https, so ucode will not sign in to it`);
  say(`checking how to sign in to ${spec.name} (${new URL(serverUrl).origin})`);
  const found = await discover(serverUrl);
  if (found.open) throw fail(`${spec.name} does not ask for a sign-in`);
  if (signal?.aborted) throw fail('sign-in was stopped'); // Esc during the look-up: no browser

  const state = b64url(crypto.randomBytes(32));
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const { meta, issuer, resource } = found;
  let client = spec.oauth?.clientId ? { clientId: spec.oauth.clientId, clientSecret: spec.oauth.clientSecret } : null;
  const scope = spec.oauth?.scope ?? found.scope;

  let redirectUri;
  let early = null; // the browser step failed before anyone could come back
  const stopper = new AbortController();
  signal?.addEventListener('abort', () => stopper.abort(), { once: true });
  const browse = async (uri) => {
    client ??= await register(meta, uri);
    if (!client) throw fail(`${spec.name} does not let ucode sign itself in. Ask its maker for a client id and put it in the config: "oauth": { "clientId": "..." }`);
    const url = new URL(meta.authorization_endpoint);
    for (const [k, v] of Object.entries({
      response_type: 'code', client_id: client.clientId, redirect_uri: uri, code_challenge: challenge,
      code_challenge_method: 'S256', state, resource, ...(scope ? { scope } : {}),
    })) url.searchParams.set(k, v);
    say(`opening your browser to sign in. If nothing opens, go to:\n  ${url.href}`);
    open(url.href);
  };
  const result = await waitForCallback({
    state, issuer: meta.issuer, wantsIss: meta.authorization_response_iss_parameter_supported === true, timeoutMs, signal: stopper.signal,
    started: (uri) => { redirectUri = uri; browse(uri).catch((err) => { early = err; stopper.abort(); }); },
  }).catch((err) => { throw early ?? err; });

  const tokens = await tokenRequest(meta.token_endpoint, {
    grant_type: 'authorization_code', code: result.code, redirect_uri: redirectUri, code_verifier: verifier, resource,
  }, client, meta);
  await update((s) => {
    s[canonical(serverUrl)] = {
      server: canonical(serverUrl), issuer: meta.issuer, clientId: client.clientId,
      ...(client.clientSecret ? { clientSecret: client.clientSecret, authMethod: authMethod(client, meta) } : {}),
      tokenEndpoint: meta.token_endpoint, ...(meta.revocation_endpoint ? { revocationEndpoint: meta.revocation_endpoint } : {}),
      ...tokens, savedAt: new Date().toISOString(),
    };
  });
  return { issuer: meta.issuer };
}

// ---------------------------------------------------------------------------
// Using the token
// ---------------------------------------------------------------------------

const refreshing = new Map(); // server key -> the refresh in flight (refresh tokens are single use)

/**
 * The access token for this server: the saved one, or a fresh one when it has
 * expired (or `force`). null when nobody is signed in or the refresh was
 * refused - the caller then says "sign in again".
 */
export async function tokenFor(serverUrl, { force = false } = {}) {
  const key = canonical(serverUrl);
  const rec = (await readStore())[key];
  if (!rec || rec.server !== key) return null;
  if (!force && rec.accessToken && (!rec.expiresAt || rec.expiresAt - SKEW_MS > Date.now())) return rec.accessToken;
  if (!rec.refreshToken) return null;
  if (!refreshing.has(key)) {
    const job = (async () => {
      try {
        const now = await tokenRequest(rec.tokenEndpoint, {
          grant_type: 'refresh_token', refresh_token: rec.refreshToken, resource: key,
        }, { clientId: rec.clientId, clientSecret: rec.clientSecret, authMethod: rec.authMethod });
        await update((s) => { s[key] = { ...s[key], ...now, refreshToken: now.refreshToken ?? rec.refreshToken, savedAt: new Date().toISOString() }; });
        return now.accessToken;
      } catch (err) {
        // Refused for good (revoked, expired): forget it, so "sign in again" is true.
        if (err.oauth === 'invalid_grant') await update((s) => { delete s[key]; }).catch(() => {});
        return null;
      } finally {
        refreshing.delete(key);
      }
    })();
    refreshing.set(key, job);
  }
  return refreshing.get(key);
}
