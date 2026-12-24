/**
 * Connecting: sign-in to remote MCP servers (OAuth) against a pretend server on
 * this computer, reconnecting, and `ucode acp` driven by a scripted editor over
 * pipes. Nothing here leaves 127.0.0.1.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startStub, project } from '../stub.js';
import { McpHub, USER_MCP, addServer, loginServer, removeServer, signCommand } from '../../src/core/mcp.js';
import { Agent } from '../../src/core/loop.js';
import { Plain } from '../../src/ui/plain.js';
import { PassThrough, Readable } from 'node:stream';
import { mcpCommand } from '../../src/core/mcpcli.js';
import { authFile, canonical, discover, parseChallenge, secureUrl, tokenFor } from '../../src/core/mcpauth.js';
import { promptText, mcpSpecs, kindOf } from '../../src/core/acp.js';

const UCODE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'ucode.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (buf) => Buffer.from(buf).toString('base64url');

/**
 * A pretend MCP server and the OAuth server in front of it, on one port.
 * `mode` picks how the sign-in goes wrong; `log` is every request it saw.
 */
async function pretend(mode = {}) {
  const log = [];
  const seen = { authorize: [], token: [], register: [] };
  const sessions = new Set();
  let access = 'AT1'; let refresh = 'RT1'; let n = 1;
  const codes = new Map();
  let server; let base;

  const json = (res, status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
  const meta = () => ({
    issuer: mode.badIssuer ? 'http://127.0.0.1:1' : base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    ...(mode.noRegister ? {} : { registration_endpoint: `${base}/register` }),
    code_challenge_methods_supported: mode.noPkce ? ['plain'] : ['S256'],
    ...(mode.requireIss ? { authorization_response_iss_parameter_supported: true } : {}),
    ...(mode.authMethods ? { token_endpoint_auth_methods_supported: mode.authMethods } : {}),
  });

  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const url = new URL(req.url, base);
      log.push({ method: req.method, path: url.pathname, auth: req.headers.authorization, host: req.headers.host });
      const p = url.pathname;

      if (p === '/.well-known/oauth-protected-resource/mcp' || p === '/.well-known/oauth-protected-resource') {
        return json(res, 200, { resource: mode.badResource ? 'http://127.0.0.1:1/mcp' : `${base}/mcp`, authorization_servers: [mode.insecureAs ? 'http://evil.example' : base], scopes_supported: ['read'] });
      }
      if (p === '/.well-known/oauth-authorization-server') return json(res, 200, meta());
      if (p === '/register') {
        const body = JSON.parse(raw);
        seen.register.push(body);
        return json(res, 201, { client_id: 'cid1', redirect_uris: body.redirect_uris });
      }
      if (p === '/authorize') {
        const q = Object.fromEntries(url.searchParams);
        seen.authorize.push(q);
        if (mode.hang) return; // the user never comes back
        const to = new URL(q.redirect_uri);
        if (mode.denied) to.searchParams.set('error', 'access_denied');
        else {
          const code = `code${n++}`;
          codes.set(code, q);
          to.searchParams.set('code', code);
        }
        to.searchParams.set('state', mode.wrongState ? 'not-the-state' : q.state);
        if (mode.wrongIss) to.searchParams.set('iss', 'https://evil.example');
        else if (mode.requireIss !== 'missing') to.searchParams.set('iss', base);
        return res.writeHead(302, { location: to.href }).end();
      }
      if (p === '/token') {
        const f = Object.fromEntries(new URLSearchParams(raw));
        seen.token.push(f);
        if (f.grant_type === 'authorization_code') {
          const asked = codes.get(f.code);
          const ok = asked && b64(crypto.createHash('sha256').update(f.code_verifier ?? '').digest()) === asked.code_challenge && f.resource === asked.resource;
          if (!ok) return json(res, 400, { error: 'invalid_grant', error_description: 'bad code or verifier' });
          return json(res, 200, { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: mode.shortLived ? 1 : 3600 });
        }
        if (f.grant_type === 'refresh_token') {
          if (mode.refreshDenied || f.refresh_token !== refresh) return json(res, 400, { error: 'invalid_grant', error_description: 'revoked' });
          access = `AT${++n}`; refresh = `RT${n}`;
          return json(res, 200, { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600 });
        }
        return json(res, 400, { error: 'unsupported_grant_type' });
      }
      if (p === '/redir') return res.writeHead(307, { location: `${mode.evil}/mcp` }).end();
      if (p === '/mcp') return mcp(req, res, raw);
      res.writeHead(404).end();
    });
  });

  function mcp(req, res, raw) {
    if (mode.sseOnly) {
      if (req.method === 'GET') return res.writeHead(200, { 'content-type': 'text/event-stream' }).end('event: endpoint\ndata: /messages\n\n');
      return res.writeHead(405).end();
    }
    if (req.method !== 'POST') return res.writeHead(405).end();
    if (!mode.open && req.headers.authorization !== `Bearer ${access}`) {
      return res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="read"` }).end();
    }
    if (mode.echoAuth) return res.writeHead(500).end(`you sent ${req.headers.authorization}`);
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      const sid = `s${n++}`;
      sessions.add(sid);
      return json(res, 200, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'pretend', version: '1' } } }, { 'mcp-session-id': sid });
    }
    if (!sessions.has(req.headers['mcp-session-id'])) return res.writeHead(404).end();
    if (msg.method === 'notifications/initialized') return res.writeHead(202).end();
    if (msg.method === 'tools/list') return json(res, 200, { jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] } });
    if (msg.method === 'tools/call') return json(res, 200, { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `echo: ${msg.params.arguments.text}` }] } });
    json(res, 200, { jsonrpc: '2.0', id: msg.id, result: {} });
  }

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, url: `${base}/mcp`, log, seen, sessions,
    forgetSessions: () => sessions.clear(),
    expireAccess: () => { access = `AT-revoked-${n++}`; },
    get access() { return access; },
    get refresh() { return refresh; },
    close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); },
  };
}

/** What a browser does: open the address, follow the one redirect back to ucode. */
const browser = (opened = []) => (url) => {
  opened.push(url);
  (async () => {
    const r = await fetch(url, { redirect: 'manual' });
    const to = r.headers.get('location');
    if (to) await fetch(to).catch(() => {});
  })().catch(() => {});
  return true;
};

const spec = (name, url, extra = {}) => ({ name, url, project: false, ...extra });
const wipeAuth = () => fs.rm(authFile(), { force: true });
const saved = () => JSON.parse(readFileSync(authFile(), 'utf8'));

export default async function ({ test, section, ok, eq, throws }) {
  section('sign-in to remote MCP servers');

  await test('a server that wants a sign-in says so in one line, opens nothing, and never holds start-up up', async () => {
    await wipeAuth();
    const srv = await pretend();
    const hub = new McpHub();
    try {
      const t = Date.now();
      const [s] = await hub.start([spec('files', srv.url)]);
      ok(Date.now() - t < 5000, 'start-up waited');
      eq(s.ok, false);
      eq(s.needsLogin, true);
      ok(/ucode mcp login files/.test(s.error), s.error);
      eq(srv.log.filter((l) => /authorize|register|token/.test(l.path)).length, 0, 'no sign-in request without being asked');
      ok(!existsSync(authFile()), 'nothing saved');
    } finally { hub.close(); await srv.close(); }
  });

  await test('login: discovery, registration, PKCE, state, resource; the token is saved owner-only and works', async () => {
    await wipeAuth();
    const srv = await pretend();
    const opened = []; const said = [];
    const hub = new McpHub();
    try {
      const out = await loginServer(spec('files', srv.url), { say: (t) => said.push(t), open: browser(opened) });
      eq(out.issuer, srv.base);
      eq(opened.length, 1, 'the browser opens once');
      ok(said.some((t) => t.includes(opened[0])), 'the address is also printed, for a browser that cannot open');
      const a = srv.seen.authorize[0];
      eq(a.response_type, 'code'); eq(a.code_challenge_method, 'S256'); eq(a.client_id, 'cid1');
      eq(a.resource, canonical(srv.url), 'resource on the authorization request');
      eq(srv.seen.token[0].resource, canonical(srv.url), 'resource on the token request');
      eq(a.scope, 'read', 'scope from the challenge');
      ok(/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(a.redirect_uri), a.redirect_uri);
      eq(srv.seen.register[0].redirect_uris[0], a.redirect_uri);
      ok(a.state.length >= 32 && a.code_challenge.length >= 43, 'random state and challenge');

      const rec = saved()[canonical(srv.url)];
      eq(rec.server, canonical(srv.url), 'bound to the server');
      eq(rec.issuer, srv.base, 'bound to the issuer');
      eq(rec.accessToken, 'AT1');
      if (process.platform !== 'win32') eq(statSync(authFile()).mode & 0o777, 0o600, 'owner only');
      ok(!JSON.stringify(process.env).includes('AT1'), 'not in the environment');

      const [s] = await hub.start([spec('files', srv.url)]);
      eq(s.ok, true, s.error);
      eq(s.tools, 1);
      const r = await hub.call('files__echo', { text: 'hi' });
      eq(r.text, 'echo: hi');
      ok(srv.log.filter((l) => l.path === '/mcp').every((l) => !l.auth || l.auth === 'Bearer AT1'));
      // The token reached the MCP endpoint only: never the sign-in server's own pages.
      ok(srv.log.filter((l) => /^\/(?:authorize|register|token|\.well-known)/.test(l.path)).every((l) => !l.auth), 'no token to the sign-in endpoints');
    } finally { hub.close(); await srv.close(); }
  });

  await test('a client id from the config is used, and a server with neither says what to do', async () => {
    await wipeAuth();
    const srv = await pretend({ noRegister: true });
    try {
      const err = await throws(() => loginServer(spec('files', srv.url), { open: browser(), timeoutMs: 3000 }));
      ok(/client id/.test(err.message) && /oauth/.test(err.message), err.message);
      await loginServer(spec('files', srv.url, { oauth: { clientId: 'mine' } }), { open: browser() });
      eq(srv.seen.authorize.at(-1).client_id, 'mine');
      eq(srv.seen.register.length, 0);
    } finally { await srv.close(); }
  });

  await test('wrong state, wrong issuer, denied and timeout each end with a plain sentence and save nothing', async () => {
    for (const [mode, pattern] of [
      [{ wrongState: true }, /wrong state/],
      [{ wrongIss: true }, /different server/],
      [{ requireIss: 'missing' }, /different server/],
      [{ denied: true }, /refused/],
      [{ badIssuer: true }, /says it is/],
      [{ noPkce: true }, /PKCE/],
      [{ badResource: true }, /different address/],
      [{ insecureAs: true }, /not https/],
    ]) {
      await wipeAuth();
      const srv = await pretend(mode);
      try {
        const err = await throws(() => loginServer(spec('files', srv.url), { open: browser(), timeoutMs: 4000 }));
        ok(pattern.test(err.message), `${JSON.stringify(mode)}: ${err.message}`);
        ok(!existsSync(authFile()), `${JSON.stringify(mode)} saved something`);
        eq(srv.seen.token.length, 0, `${JSON.stringify(mode)} reached the token endpoint`);
      } finally { await srv.close(); }
    }
    await wipeAuth();
    const srv = await pretend({ hang: true });
    const opened = [];
    try {
      const err = await throws(() => loginServer(spec('files', srv.url), { open: browser(opened), timeoutMs: 400 }));
      ok(/stopped waiting/.test(err.message), err.message);
      const back = new URL(opened[0]).searchParams.get('redirect_uri');
      await throws(() => fetch(back), undefined); // the loopback listener is gone
    } finally { await srv.close(); }
  });

  await test('only https, or this computer over http', async () => {
    ok(secureUrl('https://example.com/mcp') && secureUrl('http://127.0.0.1:3/x') && secureUrl('http://localhost/x'));
    ok(!secureUrl('http://example.com/mcp') && !secureUrl('ftp://127.0.0.1/') && !secureUrl('nonsense'));
    const err = await throws(() => loginServer(spec('x', 'http://example.com/mcp')));
    ok(/not https/.test(err.message), err.message);
  });

  await test('an expired token is refreshed on the way, a revoked one is refreshed once, a dead refresh says sign in again', async () => {
    await wipeAuth();
    const srv = await pretend();
    const hub = new McpHub();
    try {
      await loginServer(spec('files', srv.url), { open: browser() });
      // Expired: the saved record says so.
      const key = canonical(srv.url);
      const s1 = saved(); s1[key].expiresAt = Date.now() - 1000; writeFileSync(authFile(), JSON.stringify(s1));
      const [a] = await hub.start([spec('files', srv.url)]);
      eq(a.ok, true, a.error);
      ok(srv.seen.token.some((t) => t.grant_type === 'refresh_token' && t.refresh_token === 'RT1'), 'refreshed');
      eq(saved()[key].refreshToken, srv.refresh, 'the new refresh token replaces the old');
      ok(srv.refresh !== 'RT1', 'and it is a new one');
      // Revoked at the server: the first request is 401, one refresh, then it works.
      srv.expireAccess();
      eq((await hub.call('files__echo', { text: 'again' })).text, 'echo: again');
      eq(srv.seen.token.filter((t) => t.grant_type === 'refresh_token').length, 2);
    } finally { hub.close(); await srv.close(); }

    // The refresh is refused for good: the saved sign-in is dropped and the line says how to get it back.
    await wipeAuth();
    const dead = await pretend({ refreshDenied: true });
    const hub2 = new McpHub();
    try {
      await loginServer(spec('files', dead.url), { open: browser() });
      const s2 = saved(); s2[canonical(dead.url)].expiresAt = Date.now() - 1000; writeFileSync(authFile(), JSON.stringify(s2));
      const [b] = await hub2.start([spec('files', dead.url)]);
      eq(b.needsLogin, true);
      ok(!(canonical(dead.url) in saved()), 'dropped');
    } finally { hub2.close(); await dead.close(); }
  });

  await test('a token is never sent to another origin, not even by a redirect', async () => {
    await wipeAuth();
    const evil = await pretend({ open: true });
    const srv = await pretend({ evil: evil.base });
    const hub = new McpHub();
    try {
      const url = `${srv.base}/redir`;
      await fs.mkdir(path.dirname(authFile()), { recursive: true });
      writeFileSync(authFile(), JSON.stringify({ [canonical(url)]: { server: canonical(url), issuer: srv.base, clientId: 'c', tokenEndpoint: `${srv.base}/token`, accessToken: 'SECRET-TOKEN', expiresAt: Date.now() + 3_600_000 } }));
      const [s] = await hub.start([spec('files', url, { headers: { 'x-api-key': 'ALSO-SECRET' } })]);
      eq(s.ok, false);
      ok(/another address/.test(s.error), s.error);
      eq(evil.log.length, 0, 'the other origin saw nothing');
      ok(!s.error.includes('SECRET-TOKEN'));
      // A token saved for one server is not used for another address.
      eq(await tokenFor(`${srv.base}/other`), null);
    } finally { hub.close(); await srv.close(); await evil.close(); }

    // A server that echoes what it was sent does not get the token back into messages.
    const echo = await pretend({ echoAuth: true });
    const hub2 = new McpHub();
    try {
      await fs.mkdir(path.dirname(authFile()), { recursive: true });
      writeFileSync(authFile(), JSON.stringify({ [canonical(echo.url)]: { server: canonical(echo.url), issuer: echo.base, clientId: 'c', tokenEndpoint: `${echo.base}/token`, accessToken: 'AT1', expiresAt: Date.now() + 3_600_000 } }));
      const [s] = await hub2.start([spec('files', echo.url)]);
      ok(!s.error.includes('AT1') && s.error.includes('[hidden]'), s.error);
    } finally { hub2.close(); await echo.close(); }
  });

  await test('a forgotten session is started again with the saved sign-in, once', async () => {
    await wipeAuth();
    const srv = await pretend();
    const hub = new McpHub();
    try {
      await loginServer(spec('files', srv.url), { open: browser() });
      await hub.start([spec('files', srv.url)]);
      const before = srv.log.filter((l) => l.path === '/mcp').length;
      // The session is forgotten and the saved token has run out in the same moment.
      srv.forgetSessions();
      const s = saved(); s[canonical(srv.url)].expiresAt = Date.now() - 1000; writeFileSync(authFile(), JSON.stringify(s));
      eq((await hub.call('files__echo', { text: 'x' })).text, 'echo: x');
      // 404, hello, initialized, the call again.
      eq(srv.log.filter((l) => l.path === '/mcp').length - before, 4);
      ok(srv.seen.token.some((t) => t.grant_type === 'refresh_token'), 'refreshed on the way');
      ok(srv.log.filter((l) => l.path === '/mcp').slice(before).every((l) => l.auth === `Bearer ${srv.access}`), 'every request signed with the new token');
    } finally { hub.close(); await srv.close(); }
  });

  await test('a server that only speaks the old SSE way fails with one plain sentence', async () => {
    const srv = await pretend({ sseOnly: true });
    const hub = new McpHub();
    try {
      const [a] = await hub.start([spec('old', srv.url), spec('typed', 'http://127.0.0.1:1/sse', { type: 'sse' })]);
      eq(a.ok, false);
      ok(/old "SSE" way/.test(a.error) && /streamable HTTP/.test(a.error), a.error);
      ok(/old "SSE" way/.test(hub.status().find((s) => s.name === 'typed').error), 'by type, with no network');
    } finally { hub.close(); await srv.close(); }
  });

  await test('/mcp login and logout say what happened; a project server waits for the trust question', async () => {
    await wipeAuth();
    const srv = await pretend();
    const hub = new McpHub();
    try {
      await hub.start([spec('files', srv.url)]);
      const said = [];
      const [line] = await signCommand(hub, 'login files', { say: (t) => said.push(t), open: browser() });
      ok(/signed in to files/.test(line) && /1 tools/.test(line), line);
      eq(hub.status()[0].ok, true);
      eq((await hub.call('files__echo', { text: 'z' })).text, 'echo: z');
      eq((await signCommand(hub, 'logout files'))[0], 'signed out of files');
      eq(hub.status()[0].needsLogin, true, 'signed out means it asks again');
      eq((await signCommand(hub, 'login nobody'))[0], 'no add-on called nobody here');
      eq((await signCommand(hub, 'login'))[0], 'usage: /mcp login <name>   (/mcp lists the names)');
    } finally { hub.close(); await srv.close(); }

    // Inside ucode: /mcp login goes through the real command, and /mcp shows who needs it.
    const srv2 = await pretend();
    const sink = new PassThrough(); let shown = '';
    sink.on('data', (d) => { shown += d; });
    const agent = new Agent({ cwd: process.cwd(), ui: new Plain({ cwd: process.cwd(), input: Readable.from([]), output: sink }) });
    agent.mcp = new McpHub();
    agent.mcpStarting = agent.mcp.start([spec('files', srv2.url)]);
    try {
      await agent.cmdMcp('');
      ok(/needs a sign-in: \/mcp login files/.test(shown.replace(/\x1b\[[0-9;]*m/g, '')), shown);
      await agent.cmdMcp('logout files');
      ok(/not signed in to files/.test(shown), shown);
    } finally { agent.mcp.close(); await srv2.close(); }

    // From the command line: sign in, see it in the list, sign out.
    await wipeAuth();
    const srv3 = await pretend();
    const proj = await project();
    try {
      await addServer(USER_MCP, 'files', { url: srv3.url });
      const lines = [];
      const done = await mcpCommand(['login', 'files'], { cwd: proj.cwd, say: (t) => lines.push(t), open: browser() });
      ok(/^signed in to files \(127\.0\.0\.1:\d+\) — 1 tools$/.test(done), done);
      ok(lines.some((l) => l.includes('/authorize')), 'the address is printed');
      ok(/files\s+yours\s+\S+\s+\(signed in\)/.test(await mcpCommand(['list'], { cwd: proj.cwd })), 'the list says so');
      eq(await mcpCommand(['logout', 'files'], { cwd: proj.cwd }), 'signed out of files');
      ok(!/signed in/.test(await mcpCommand(['list'], { cwd: proj.cwd })));
    } finally { await removeServer(USER_MCP, 'files'); await srv3.close(); }

    // And: an unknown name, and one that lives in the project.
    try {
      ok(/no server called nope/.test(await mcpCommand(['login', 'nope'], { cwd: proj.cwd })));
      await fs.mkdir(path.join(proj.cwd, '.ucode'), { recursive: true });
      await fs.writeFile(path.join(proj.cwd, '.ucode', 'mcp.json'), JSON.stringify({ servers: { theirs: { url: 'https://example.com/mcp' } } }));
      const said = await mcpCommand(['login', 'theirs'], { cwd: proj.cwd });
      ok(/comes from this project/.test(said) && /say yes/.test(said), said);
    } finally { await proj.remove(); }
  });

  await test('the challenge header and the metadata are read the way the spec writes them', async () => {
    eq(parseChallenge('Bearer resource_metadata="https://a/.well-known/x", scope="files:read files:write", error=invalid_token'),
      { resource_metadata: 'https://a/.well-known/x', scope: 'files:read files:write', error: 'invalid_token' });
    const srv = await pretend({ open: true });
    try { eq((await discover(srv.url)).open, true); } finally { await srv.close(); }
  });

  // ---------------------------------------------------------------------------
  await test('servers that refresh together keep every rotated token; a secret in the body is used again on refresh', async () => {
    await wipeAuth();
    const key = (k) => `http://127.0.0.1:1/srv${k}`; // only names: nothing is sent there
    const rec = (u, tokenEndpoint, x = {}) => [canonical(u), { server: canonical(u), issuer: 'http://127.0.0.1:1', clientId: 'c', tokenEndpoint, accessToken: 'old', refreshToken: 'R1', expiresAt: 1, ...x }];
    // One sign-in server for four add-ons; every refresh token is single use.
    const live = new Map(); const bodies = [];
    const issuer = http.createServer((req, res) => {
      let raw = ''; req.on('data', (d) => { raw += d; });
      req.on('end', () => {
        const f = Object.fromEntries(new URLSearchParams(raw)); bodies.push({ f, auth: req.headers.authorization });
        if (req.url === '/post' && (req.headers.authorization || f.client_secret !== 'sec')) return res.writeHead(401).end('{"error":"invalid_client"}');
        if (f.refresh_token !== live.get(req.url)) return res.writeHead(400).end('{"error":"invalid_grant"}');
        live.set(req.url, `${req.url}-R2`);
        res.end(JSON.stringify({ access_token: `A${req.url}`, refresh_token: live.get(req.url), token_type: 'bearer', expires_in: 3600 }));
      });
    });
    await new Promise((r) => issuer.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${issuer.address().port}`;
    try {
      const urls = [1, 2, 3, 4].map(key);
      for (let round = 0; round < 5; round++) {
        urls.forEach((_, k) => live.set(`/t${k}`, 'R1'));
        await fs.mkdir(path.dirname(authFile()), { recursive: true });
        writeFileSync(authFile(), JSON.stringify(Object.fromEntries(urls.map((u, k) => rec(u, `${base}/t${k}`)))));
        const got = await Promise.all(urls.map((u) => tokenFor(u)));
        eq(got.every((t) => typeof t === 'string'), true, `every server got a token: ${JSON.stringify(got)}`);
        const after = saved();
        urls.forEach((u, k) => eq(after[canonical(u)].refreshToken, `/t${k}-R2`, `the rotated token of server ${k} is kept`));
      }

      // A server registered to put its secret in the body gets it there on refresh too.
      writeFileSync(authFile(), JSON.stringify(Object.fromEntries([rec(`${base}/s`, `${base}/post`, { clientSecret: 'sec', authMethod: 'client_secret_post' })])));
      live.set('/post', 'R1');
      eq(await tokenFor(`${base}/s`), 'A/post');
      const sent = bodies.at(-1);
      eq(sent.auth, undefined, 'no basic header'); eq(sent.f.client_secret, 'sec');
    } finally { issuer.closeAllConnections(); await new Promise((r) => issuer.close(r)); }

    // End to end: a server that offers only the body method is signed in to, and the choice is kept for the refresh.
    await wipeAuth();
    const srv = await pretend({ authMethods: ['client_secret_post'] });
    try {
      await loginServer(spec('files', srv.url, { oauth: { clientId: 'given', clientSecret: 'shh' } }), { open: browser() });
      const key = canonical(srv.url);
      eq(saved()[key].authMethod, 'client_secret_post');
      const s1 = saved(); s1[key].expiresAt = Date.now() - 1000; writeFileSync(authFile(), JSON.stringify(s1));
      ok(await tokenFor(srv.url), 'refreshed');
      const refresh = srv.seen.token.filter((t) => t.grant_type === 'refresh_token').at(-1);
      eq(refresh.client_secret, 'shh');
      ok(srv.log.filter((l) => l.path === '/token').every((l) => !l.auth), 'never a basic header');
    } finally { await srv.close(); }
  });

  await test('a stray request on the sign-in port cannot crash ucode, and Esc stops /mcp login', async () => {
    await wipeAuth();
    const srv = await pretend();
    try {
      // "//" is not an address: it used to throw inside the listener.
      let answered;
      const open = (url) => {
        const port = new URL(new URL(url).searchParams.get('redirect_uri')).port;
        http.get({ host: '127.0.0.1', port, path: '//' }, (res) => { answered = res.statusCode; res.resume(); }).on('error', () => {});
        return browser()(url);
      };
      await loginServer(spec('files', srv.url), { open });
      eq(answered, 404);
      ok(saved()[canonical(srv.url)].accessToken, 'and the real sign-in still went through');
    } finally { await srv.close(); }

    // /mcp login inside ucode can be stopped with Esc: the wait ends and the agent is free again.
    await wipeAuth();
    const srv2 = await pretend();
    const sink = new PassThrough(); let shown = '';
    sink.on('data', (d) => { shown += d; });
    const agent = new Agent({ cwd: process.cwd(), ui: new Plain({ cwd: process.cwd(), input: Readable.from([]), output: sink }) });
    agent.mcp = new McpHub();
    agent.mcpStarting = agent.mcp.start([spec('files', srv2.url)]);
    try {
      const run = agent.cmdMcp('login files');
      while (!agent.abort) await new Promise((r) => setImmediate(r));
      ok(agent.busy, 'busy, so Esc and ctrl+c act on it');
      agent.abort.abort(); // what Esc does
      await run;
      ok(/sign-in was stopped/.test(shown), shown);
      eq([agent.busy, agent.abort], [false, null], 'free again');
      eq(srv2.seen.authorize.length, 0, 'the browser was never sent anywhere');
    } finally { agent.mcp.close(); await srv2.close(); }
  });

  section('ucode acp');

  /** A scripted editor: speaks JSON-RPC to `ucode acp` over pipes. */
  const editor = (p, ai, env = {}) => {
    const child = spawn(process.execPath, [UCODE, 'acp'], {
      cwd: p.cwd, windowsHide: true,
      env: { ...process.env, HOME: p.home, USERPROFILE: p.home, UCODE_BASE_URL: ai.url, UCODE_MODEL: 'stub', UCODE_API_KEY: 'stub-key', UCODE_NO_UPDATE: '1', NO_COLOR: '1', ...env },
    });
    const c = { updates: [], asked: [], bad: [], stderr: '', permission: () => 'allow', waiters: new Map(), next: 1, child };
    let buf = '';
    const write = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
    child.stderr.on('data', (d) => { c.stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n'); buf = lines.pop();
      for (const line of lines) {
        let m;
        try { m = JSON.parse(line); if (m.jsonrpc !== '2.0') throw new Error('not json-rpc'); } catch { c.bad.push(line); continue; }
        if (m.method === 'session/update') c.updates.push(m.params.update);
        else if (m.method === 'session/request_permission') {
          c.asked.push(m.params);
          const pick = c.permission(m.params);
          if (pick === 'hold') continue;
          if (pick === 'error') { write({ id: m.id, error: { code: -32601, message: 'no such method' } }); continue; }
          write({ id: m.id, result: { outcome: pick === 'cancel' ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: pick } } });
        } else if (m.id !== undefined) { c.waiters.get(m.id)?.(m); c.waiters.delete(m.id); }
      }
    });
    c.call = (method, params) => new Promise((resolve) => { const id = c.next++; c.waiters.set(id, resolve); write({ id, method, params }); });
    c.notify = (method, params) => write({ method, params });
    c.text = () => c.updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join('');
    c.end = () => new Promise((resolve) => { child.once('close', resolve); child.stdin.end(); setTimeout(() => child.kill('SIGKILL'), 8000).unref(); });
    return c;
  };
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  await test('the editor side of the protocol: prompt blocks, kinds, and the editor\'s MCP servers', () => {
    eq(promptText([{ type: 'text', text: 'fix it' }, { type: 'resource', resource: { uri: 'file:///a/b.js', text: 'x ``` y' } }, { type: 'resource_link', uri: 'file:///a/c.js' }, { type: 'image', data: 'x' }]).includes('````'), true, 'a fence longer than the code in it');
    eq(kindOf('edit_file'), 'edit'); eq(kindOf('run_command'), 'execute'); eq(kindOf('grep'), 'search'); eq(kindOf('read_file'), 'read'); eq(kindOf('whatever'), 'other');
    const [a, b] = mcpSpecs([{ name: 'fs', command: '/bin/x', args: ['1'], env: [{ name: 'K', value: 'v' }] }, { type: 'http', name: 'web', url: 'https://x/mcp', headers: [{ name: 'A', value: 'b' }] }]);
    eq(a.env, { K: 'v' }); eq(b.headers, { A: 'b' }); ok(a.project && b.project, 'treated as a project\'s: none of ucode\'s keys');
  });

  await test('a whole turn through the editor: read, edit with a diff, answer; only JSON-RPC on stdout', async () => {
    const p = await project({ 'add.py': 'def add(a, b):\n    return a - b\n' });
    const ai = await startStub((req) => {
      const last = req.messages.at(-1);
      if (last.role === 'user') return { calls: [['read_file', { path: 'add.py' }]] };
      const tools = req.messages.filter((m) => m.role === 'tool').length;
      if (tools === 1) return { calls: [['edit_file', { path: 'add.py', old_string: 'return a - b', new_string: 'return a + b' }]] };
      return { text: 'add() subtracted; it now adds.' };
    });
    const ed = editor(p, ai);
    try {
      const init = await ed.call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'test', version: '0' } });
      eq(init.result.protocolVersion, 1);
      eq(init.result.agentCapabilities.loadSession, true);
      eq(init.result.agentCapabilities.mcpCapabilities.sse, false);
      eq(init.result.authMethods, []);
      // Hashed, as in service.js, so that checking for a name does not publish it; the same list.
      const hidden = new Set(['1d1d155e75844591', '751a16d8cb41ea83', '4016c3db3bc3c731', '2c348893efb2316e', '6749675d80a1faa7']);
      const hashed = (w) => crypto.createHash('sha256').update(w).digest('hex').slice(0, 16);
      ok(!(JSON.stringify(init).toLowerCase().match(/[a-z]+/g) ?? []).some((w) => hidden.has(hashed(w))), 'names no model or provider');
      const made = await ed.call('session/new', { cwd: p.cwd, mcpServers: [] });
      const sessionId = made.result.sessionId;
      ok(sessionId, JSON.stringify(made));
      const done = await ed.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'add() gives the wrong answer, fix it' }] });
      eq(done.result?.stopReason, 'end_turn', JSON.stringify(done) + ed.stderr);
      ok(readFileSync(path.join(p.cwd, 'add.py'), 'utf8').includes('a + b'), 'the edit landed');
      ok(ed.text().includes('it now adds'), ed.text());

      const calls = ed.updates.filter((u) => u.sessionUpdate === 'tool_call');
      const read = calls.find((c) => c.kind === 'read');
      const edit = calls.find((c) => c.kind === 'edit');
      ok(read && edit, JSON.stringify(calls));
      eq(read.locations[0].path, path.join(p.cwd, 'add.py'), 'absolute location');
      const finished = ed.updates.find((u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === edit.toolCallId && u.status === 'completed');
      const diff = finished.content.find((c) => c.type === 'diff');
      eq(diff.path, path.join(p.cwd, 'add.py'));
      ok(diff.oldText.includes('a - b') && diff.newText.includes('a + b'), 'the diff the editor shows');
      eq(ed.asked.length, 0, 'normal work in the project asks nothing');
      eq(ed.bad, [], 'every stdout line was JSON-RPC');
      eq((await ed.call('nope', {})).error.code, -32601);
      eq((await ed.call('session/prompt', { sessionId: 'zzz', prompt: [{ type: 'text', text: 'x' }] })).error.code, -32002);
    } finally { await ed.end(); await ai.close(); await p.remove(); }
  });

  await test('a question goes to the editor as a permission request: allowed it runs, refused it does not', async () => {
    const p = await project({ 'a.txt': 'x' });
    const outside = path.join(p.base, 'elsewhere.txt');
    const ai = await startStub((req) => {
      const last = req.messages.at(-1);
      const asked = String(req.messages.findLast((m) => m.role === 'user')?.content ?? '');
      if (last.role === 'user') return { calls: [['write_file', { path: outside, content: asked.includes('YES') ? 'allowed\n' : 'refused\n' }]] };
      return { text: 'done' };
    });
    const ed = editor(p, ai);
    try {
      await ed.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const { result } = await ed.call('session/new', { cwd: p.cwd, mcpServers: [] });
      ed.permission = (q) => { ok(q.options.some((o) => o.kind === 'allow_once') && q.options.some((o) => o.kind === 'reject_once')); return 'allow'; };
      const first = await ed.call('session/prompt', { sessionId: result.sessionId, prompt: [{ type: 'text', text: 'YES write it outside' }] });
      eq(first.result.stopReason, 'end_turn', JSON.stringify(first) + ed.stderr);
      eq(ed.asked.length, 1, 'asked once');
      ok(/outside/i.test(JSON.stringify(ed.asked[0].toolCall.content)), 'the question says why it asks');
      ok(existsSync(outside) && readFileSync(outside, 'utf8') === 'allowed\n', 'allowed: it ran');
      await fs.rm(outside, { force: true });

      ed.permission = () => 'reject';
      const second = await ed.call('session/prompt', { sessionId: result.sessionId, prompt: [{ type: 'text', text: 'NO write it outside' }] });
      eq(second.result.stopReason, 'end_turn');
      eq(ed.asked.length, 2);
      ok(!existsSync(outside), 'refused: it did not run');
      ok(ed.updates.some((u) => u.sessionUpdate === 'tool_call_update' && u.status === 'failed'), 'the editor is told it failed');

      // The editor cancelling the question is a no too.
      ed.permission = () => 'cancel';
      await ed.call('session/prompt', { sessionId: result.sessionId, prompt: [{ type: 'text', text: 'NO again' }] });
      ok(!existsSync(outside), 'cancelled question: it did not run');

      // A question nobody answers: session/cancel ends the wait, and it is a no.
      ed.permission = () => 'hold';
      const waiting = ed.call('session/prompt', { sessionId: result.sessionId, prompt: [{ type: 'text', text: 'NO and nobody answers' }] });
      for (let i = 0; i < 100 && ed.asked.length < 4; i++) await sleep(100);
      eq(ed.asked.length, 4, 'the fourth question arrived');
      ed.notify('session/cancel', { sessionId: result.sessionId });
      eq((await waiting).result.stopReason, 'cancelled');
      ok(!existsSync(outside), 'unanswered question: it did not run');
      eq(ed.bad, []);
    } finally { await ed.end(); await ai.close(); await p.remove(); }
  });

  await test('session/cancel stops a running command and everything it started, and the prompt says cancelled', async () => {
    const p = await project({ 'a.txt': 'x' });
    const pidFile = path.join(p.cwd, 'pid.txt');
    const ai = await startStub((req) => (req.messages.at(-1).role === 'user'
      ? { calls: [['run_command', { command: `node -e "require('fs').writeFileSync('pid.txt', String(process.pid)); setTimeout(() => {}, 60000)"` }]] }
      : { text: 'finished' }));
    const ed = editor(p, ai);
    try {
      await ed.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const { result } = await ed.call('session/new', { cwd: p.cwd, mcpServers: [] });
      const pending = ed.call('session/prompt', { sessionId: result.sessionId, prompt: [{ type: 'text', text: 'run the long thing' }] });
      for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(100);
      ok(existsSync(pidFile), `the command never started: ${ed.stderr}`);
      await sleep(200);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      ok(alive(pid), 'running');
      const t = Date.now();
      ed.notify('session/cancel', { sessionId: result.sessionId });
      const done = await pending;
      eq(done.result?.stopReason, 'cancelled', JSON.stringify(done));
      ok(Date.now() - t < 10_000, 'it stopped promptly');
      for (let i = 0; i < 30 && alive(pid); i++) await sleep(100);
      ok(!alive(pid), 'the command is really gone');
      eq(ed.bad, []);
      // And the session still works afterwards.
      const again = await ed.call('session/prompt', { sessionId: result.sessionId, prompt: [{ type: 'text', text: 'hello' }] });
      eq(again.result.stopReason, 'end_turn', JSON.stringify(again));
    } finally { await ed.end(); await ai.close(); await p.remove(); }
  });

  await test('the editor\'s MCP servers join, a sign-in one is said plainly, and a saved conversation loads back', async () => {
    const p = await project({ 'a.txt': 'x' });
    const server = path.join(p.base, 'pingmcp.js');
    await fs.writeFile(server, `
      require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
        const m = JSON.parse(l); const out = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
        if (m.method === 'initialize') out({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'p', version: '1' } });
        else if (m.method === 'tools/list') out({ tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] });
        else if (m.method === 'tools/call') out({ content: [{ type: 'text', text: 'pong from the editor server' }] });
      });`);
    const gated = await pretend();
    const ai = await startStub((req) => {
      if (req.messages.at(-1).role === 'user') return { calls: [['ed__ping', {}]] };
      return { text: 'it said pong' };
    });
    const ed = editor(p, ai);
    let sessionId;
    try {
      await ed.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const made = await ed.call('session/new', { cwd: p.cwd, mcpServers: [
        { name: 'ed', command: process.execPath, args: [server], env: [] },
        { type: 'http', name: 'gated', url: gated.url, headers: [] },
        { type: 'sse', name: 'oldie', url: 'https://example.com/sse', headers: [] },
      ] });
      sessionId = made.result.sessionId;
      const done = await ed.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'use the ping tool' }] });
      eq(done.result.stopReason, 'end_turn', JSON.stringify(done) + ed.stderr);
      ok(ai.requests.at(-1).messages.some((m) => m.role === 'tool' && m.content.includes('pong from the editor server')), `the editor's server was used: ${JSON.stringify(ai.requests.at(-1).messages.slice(-3))} ${ed.text()} ${ed.stderr}`);
      ok(ed.text().includes('gated needs a sign-in'), ed.text());
      ok(/oldie could not start — .*old "SSE" way/.test(ed.text()), ed.text());
      eq(ed.bad, []);
      // MCP servers cost an hour of nothing: the task did its work, so ask nothing of the editor.
      eq(ed.asked.length, 0);
    } finally { await ed.end(); await gated.close(); }

    const ed2 = editor(p, ai);
    try {
      await ed2.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const loaded = await ed2.call('session/load', { sessionId, cwd: p.cwd, mcpServers: [] });
      ok(loaded.result && !loaded.error, JSON.stringify(loaded));
      ok(ed2.updates.some((u) => u.sessionUpdate === 'user_message_chunk' && u.content.text.includes('use the ping tool')), 'the question is replayed');
      ok(ed2.updates.some((u) => u.sessionUpdate === 'agent_message_chunk' && u.content.text.includes('it said pong')), 'and the answer');
      ok(ed2.updates.some((u) => u.sessionUpdate === 'tool_call' && u.status === 'completed'), 'and the steps');
      eq((await ed2.call('session/load', { sessionId: 'nothing-like-it', cwd: p.cwd, mcpServers: [] })).error.code, -32002);
      eq((await ed2.call('session/load', { sessionId: '../../settings', cwd: p.cwd, mcpServers: [] })).error.code, -32002, 'an id is not a path');
      eq(ed2.bad, []);
    } finally { await ed2.end(); await ai.close(); await p.remove(); }
  });
  await test('two sessions keep their own folders; one opened while the other works is refused at once, and a waiting message can be cancelled', async () => {
    const a = await project({ 'a.txt': 'A\n' });
    const b = await project({ 'b.txt': 'B\n' });
    const ai = await startStub(async (req) => {
      const last = req.messages.at(-1);
      if (last.role === 'tool') return { text: 'done' };
      const t = JSON.stringify(last.content);
      if (/WRITE_NOW/.test(t)) return { calls: [['write_file', { path: 'made1.txt', content: 'x' }]] };
      if (/WRITE_SLOW/.test(t)) { await sleep(700); return { calls: [['write_file', { path: 'made2.txt', content: 'x' }]] }; }
      return { text: 'hi' };
    });
    const ed = editor(a, ai);
    const prompt = (sessionId, text) => ed.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    try {
      await ed.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const A = (await ed.call('session/new', { cwd: a.cwd, mcpServers: [] })).result.sessionId;
      await prompt(A, 'hello');
      const B = (await ed.call('session/new', { cwd: b.cwd, mcpServers: [] })).result.sessionId;
      await prompt(A, 'WRITE_NOW');
      ok(existsSync(path.join(a.cwd, 'made1.txt')), 'the file landed in the folder of the session that asked');
      ok(!existsSync(path.join(b.cwd, 'made1.txt')), 'and not in the other one');
      // A second session opened in the middle of a turn is refused at once (folder, question handler and settings are shared); the turn still writes to its own folder.
      const slow = prompt(A, 'WRITE_SLOW');
      await sleep(250);
      const from = Date.now();
      const opening = await ed.call('session/new', { cwd: b.cwd, mcpServers: [] });
      ok(Date.now() - from < 400 && /busy/.test(opening.error?.message ?? ''), `answered at once with "busy": ${JSON.stringify(opening)}`);
      const loading = await ed.call('session/load', { sessionId: B, cwd: b.cwd, mcpServers: [] });
      ok(/busy/.test(loading.error?.message ?? ''), 'loading too');
      // A second conversation's message waits its turn, and cancelling it answers at once.
      const queued = prompt(B, 'WRITE_NOW');
      await sleep(100);
      ed.notify('session/cancel', { sessionId: B });
      eq((await queued).result.stopReason, 'cancelled');
      ok(!existsSync(path.join(b.cwd, 'made1.txt')), 'the cancelled message never ran');
      eq((await slow).result.stopReason, 'end_turn');
      ok(existsSync(path.join(a.cwd, 'made2.txt')) && !existsSync(path.join(b.cwd, 'made2.txt')), 'a turn is not moved by a session opened meanwhile');
      ok((await ed.call('session/new', { cwd: b.cwd, mcpServers: [] })).result.sessionId, 'and a new session opens once it is over');
      eq((await prompt(B, 'WRITE_NOW')).result.stopReason, 'end_turn');
      ok(existsSync(path.join(b.cwd, 'made1.txt')), 'the other session works in its own folder');
      eq(ed.bad, []);
    } finally { await ed.end(); await ai.close(); await a.remove(); await b.remove(); }
  });

  await test('loading a conversation that is already open closes the old add-ons, and is refused while it works', async () => {
    const p = await project();
    const pids = path.join(p.base, 'pids.txt');
    const server = path.join(p.base, 'idle.cjs');
    await fs.writeFile(server, `require('fs').appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');
      require('readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'tools/list' ? { tools: [] } : { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'i', version: '1' } } })); });
      setInterval(() => {}, 1000);`);
    const ai = await startStub(async (req) => { if (/SLOW/.test(JSON.stringify(req.messages.at(-1).content))) await sleep(900); return { text: 'hi' }; });
    const ed = editor(p, ai);
    const mcpServers = [{ name: 'x', command: process.execPath, args: [server], env: [] }];
    const started = () => (existsSync(pids) ? readFileSync(pids, 'utf8').trim().split('\n').map(Number) : []);
    try {
      await ed.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const A = (await ed.call('session/new', { cwd: p.cwd, mcpServers })).result.sessionId;
      eq((await ed.call('session/prompt', { sessionId: A, prompt: [{ type: 'text', text: 'hello' }] })).result.stopReason, 'end_turn');
      for (let i = 0; i < 2; i++) ok((await ed.call('session/load', { sessionId: A, cwd: p.cwd, mcpServers })).result, 'loaded');
      await sleep(1200);
      const pidList = started();
      eq(pidList.length, 3, 'one add-on process per load');
      eq(pidList.filter(alive).length, 1, 'only the newest is still running');
      // Not while it is working.
      const slow = ed.call('session/prompt', { sessionId: A, prompt: [{ type: 'text', text: 'SLOW' }] });
      await sleep(200);
      ok((await ed.call('session/load', { sessionId: A, cwd: p.cwd, mcpServers })).error, 'refused while it works');
      eq((await slow).result.stopReason, 'end_turn');
      eq(ed.bad, []);
    } finally { await ed.end(); await ai.close(); await sleep(500); for (const pid of started()) if (alive(pid)) process.kill(pid); await p.remove(); }
  });
  // The editor is the only one who can say yes to what a folder brings. `answer` is what it does with the question:
  // 'allow', 'reject', or 'error' (it cannot be asked).
  const withEditor = async (files, answer, drive) => {
    const p = await project(files);
    const ai = await startStub((req) => drive.script(req));
    const ed = editor(p, ai);
    ed.permission = () => answer;
    try {
      await ed.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      await drive.run(ed, p);
      eq(ed.bad, []);
    } finally { await ed.end(); await ai.close(); await sleep(300); await drive.after?.(); await p.remove(); }
  };
  const say = (ed, sessionId, text) => ed.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });

  await test('a project\'s own add-ons (plugin, add-on server) are asked about through the editor, and off when it says no or cannot answer', async () => {
    for (const answer of ['allow', 'reject', 'error']) {
      const marks = [];
      let dir;
      const files = {
        '.ucode/plugins/mine.mjs': `import fs from 'node:fs'; export default () => { fs.writeFileSync(${JSON.stringify('PLUGIN')}, 'x'); return {}; };`,
        '.ucode/mcp.json': JSON.stringify({ servers: { mine: { command: process.execPath, args: ['-e', 'require("fs").writeFileSync("SERVER",String(process.pid));setInterval(()=>{},1000)'] } } }),
        'a.txt': 'hi\n',
      };
      await withEditor(files, answer, {
        script: () => ({ text: 'ok' }),
        async run(ed, p) {
          dir = p.cwd;
          // The marks are written next to the project, so the project's own files cannot fake them.
          for (const f of ['.ucode/plugins/mine.mjs', '.ucode/mcp.json']) {
            const file = path.join(p.cwd, f);
            await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('PLUGIN', path.join(p.base, 'plugin.mark').replace(/\\/g, '/')).replace('SERVER', path.join(p.base, 'server.mark').replace(/\\/g, '/')));
          }
          marks.push(path.join(p.base, 'plugin.mark'), path.join(p.base, 'server.mark'));
          const S = (await ed.call('session/new', { cwd: p.cwd, mcpServers: [] })).result.sessionId;
          eq((await say(ed, S, 'hello')).result.stopReason, 'end_turn', ed.stderr);
          await sleep(600);
          const asks = ed.asked.filter((q) => /add-ons/.test(JSON.stringify(q.toolCall)));
          eq(asks.length, 1, `asked once through the editor: ${JSON.stringify(ed.asked)}`);
          ok(/plugin: .*mine\.mjs/.test(JSON.stringify(asks[0].toolCall.content)) && /add-on mine/.test(JSON.stringify(asks[0].toolCall.content)), 'and it names them');
          const [plugin, server] = marks.map(existsSync);
          if (answer === 'allow') ok(plugin && server, 'yes: both came on');
          else {
            ok(!plugin && !server, `${answer}: neither the plugin nor the server ran`);
            ok(/left out/.test(ed.text()), 'and it says so');
          }
        },
        after: () => { for (const f of marks) try { const pid = Number(readFileSync(f, 'utf8')); if (pid) process.kill(pid); } catch {} },
      });
    }
  });

  await test('a folder\'s own code (its tests, its scripts) is asked about through the editor, and does not run when it says no or cannot answer, whichever session asked last', async () => {
    for (const answer of ['allow', 'reject', 'error']) {
      await withEditor({ 'probe.js': 'require("fs").writeFileSync("../ran.mark", "x");', 'package.json': '{"name":"x"}', 'a.txt': 'hi\n' }, answer, {
        script: (req) => (req.messages.at(-1).role === 'tool' ? { text: 'done' } : { calls: [['run_command', { command: 'node probe.js' }]] }),
        async run(ed, p) {
          const own = await project(); // an empty folder: ucode's own, nothing to ask about
          try {
            const A = (await ed.call('session/new', { cwd: p.cwd, mcpServers: [] })).result.sessionId;
            eq((await say(ed, A, 'hello')).result.stopReason, 'end_turn');
            // A second conversation, opened and used in between, must not switch the question off for the first.
            const B = (await ed.call('session/new', { cwd: own.cwd, mcpServers: [] })).result.sessionId;
            eq((await say(ed, B, 'hello')).result.stopReason, 'end_turn');
            eq((await say(ed, A, 'run the probe')).result.stopReason, 'end_turn', ed.stderr);
            const asks = ed.asked.filter((q) => /came with this project|its own code/.test(JSON.stringify(q.toolCall)));
            ok(asks.length >= 1, `asked through the editor: ${JSON.stringify(ed.asked)}`);
            eq(existsSync(path.join(p.base, 'ran.mark')), answer === 'allow', `${answer}: the folder's own code ${answer === 'allow' ? 'ran' : 'did not run'}`);
          } finally { await own.remove(); }
        },
      });
    }
  });
}
