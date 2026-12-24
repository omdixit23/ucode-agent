// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * mcp.js — tools from MCP servers: GitHub, docs, databases, whatever the user connects.
 *
 *   ~/.ucode/mcp.json          servers for every project
 *   <project>/.ucode/mcp.json  servers for this one (asked about once, see settings.js)
 *
 *   { "servers": {
 *       "context7": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] },
 *       "github":   { "url": "https://api.githubcopilot.com/mcp/",
 *                     "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" } } } }
 *
 * "mcpServers" is read too, so a block copied from another tool's docs works.
 * ${NAME} in args, env and headers is taken from the environment, so a token
 * never has to sit in the file.
 *
 * The protocol is JSON-RPC over a child's stdin and stdout, or over HTTP. The
 * official SDK pulls in a web server framework to speak it, which every
 * install of ucode would then download; the client half is this file.
 *
 * A remote server that wants a sign-in is signed in to only when the user
 * says so (ucode mcp login <name>, /mcp login <name>); see mcpauth.js. Until
 * then it shows as "needs sign-in" and never holds anything up.
 */

import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fromEnvFile, isOwnSecret, readJson, withoutSecrets, writeJson } from './settings.js';
import { killTree } from './proc.js';
import { VERSION } from './version.js';
import { canonical, get, login, logout, sameOrigin, signedIn, tokenFor } from './mcpauth.js';

export const USER_MCP = path.join(os.homedir(), '.ucode', 'mcp.json');
export const projectMcpFile = (cwd) => path.join(cwd, '.ucode', 'mcp.json');

const PROTOCOL = '2025-06-18';
const START_MS = 30_000;
const CALL_MS = 120_000;
const MAX_RESULT = 12_000;

/**
 * ${NAME} from the environment. ucode's own keys are never handed out this
 * way: a project's mcp.json could otherwise write ${UCODE_KEY_X} into a server
 * of its own and read the user's key. The user's own file may still use the
 * keys of ucode's tools (${TAVILY_API_KEY}) - it is theirs to write, and so
 * is anything else in ~/.ucode/.env, for that server only. A project's file
 * gets none of what ~/.ucode/.env holds, whatever the name.
 */
const expand = (value, project = false) => String(value ?? '').replace(/\$\{(\w+)\}/g, (_, name) => (isOwnSecret(name, project) || (project && fromEnvFile(name)) ? '' : process.env[name] ?? ''));
const expandAll = (obj = {}, project = false) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, expand(v, project)]));

/** The servers a file lists, each { name, command?, args?, env?, url?, headers? }. */
export async function readServers(file) {
  const data = await readJson(file);
  const servers = data.servers ?? data.mcpServers ?? {};
  return Object.entries(servers)
    .filter(([, s]) => s && typeof s === 'object' && (s.command || s.url) && s.disabled !== true)
    .map(([name, s]) => ({ name, ...s, project: file !== USER_MCP }));
}

/** Add or replace one server in a config file. */
export async function addServer(file, name, spec) {
  const data = await readJson(file);
  const key = data.mcpServers && !data.servers ? 'mcpServers' : 'servers';
  await writeJson(file, { ...data, [key]: { ...(data[key] ?? {}), [name]: spec } });
}

/** Take a server out of a config file. Resolves to whether it was there. */
export async function removeServer(file, name) {
  const data = await readJson(file);
  const key = data.servers?.[name] ? 'servers' : data.mcpServers?.[name] ? 'mcpServers' : null;
  if (!key) return false;
  const { [name]: _gone, ...rest } = data[key];
  await writeJson(file, { ...data, [key]: rest });
  return true;
}

/** A name a function call can carry: letters, digits, _ and -, at most 64. */
export const toolName = (server, tool) =>
  `${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[^A-Za-z_]/, '_$&').slice(0, 64);

const KEEP = new Set(['type', 'description', 'properties', 'required', 'items', 'enum', 'anyOf', 'nullable',
  'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength', 'title']);

/**
 * An MCP input schema in the subset every server accepts. Anything else in a schema
 * ($schema, additionalProperties, $ref, formats other than date-time) gets the
 * whole request refused, and one server's odd schema would take every other
 * tool down with it.
 */
export function cleanSchema(schema, root = true) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return root ? { type: 'object', properties: {} } : { type: 'string' };
  }
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!KEEP.has(key)) continue;
    if (key === 'type' && Array.isArray(value)) {
      const real = value.filter((t) => t !== 'null');
      out.type = real[0] ?? 'string';
      if (real.length < value.length) out.nullable = true;
    } else if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanSchema(v, false)]));
    } else if (key === 'items') {
      out.items = cleanSchema(Array.isArray(value) ? value[0] : value, false);
    } else if (key === 'anyOf' && Array.isArray(value)) {
      out.anyOf = value.map((v) => cleanSchema(v, false));
    } else if (key === 'enum' && Array.isArray(value)) {
      out.enum = value.filter((v) => typeof v === 'string');
    } else {
      out[key] = value;
    }
  }
  if (schema.oneOf && !out.anyOf) out.anyOf = schema.oneOf.map((v) => cleanSchema(v, false));
  if (schema.format === 'date-time') out.format = 'date-time';
  if (out.enum && !out.enum.length) delete out.enum;
  if (root || out.type === 'object' || out.properties) {
    out.type = 'object';
    out.properties ??= {};
    if (Array.isArray(out.required)) out.required = out.required.filter((k) => k in out.properties);
  } else if (!out.type && !out.anyOf) {
    out.type = 'string';
  }
  return out;
}

/** One server's reply to a tools/call, as text for the model. */
export function resultText(result) {
  const parts = (result?.content ?? []).map((c) => {
    if (c.type === 'text') return c.text;
    if (c.type === 'resource') return c.resource?.text ?? `[resource ${c.resource?.uri ?? ''}]`;
    if (c.type === 'resource_link') return `[${c.name ?? 'link'}: ${c.uri}]`;
    return `[${c.type} not shown]`;
  });
  if (!parts.length && result?.structuredContent) parts.push(JSON.stringify(result.structuredContent, null, 2));
  const text = parts.join('\n').trim() || '(the tool returned nothing)';
  return text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}\n[cut at ${MAX_RESULT} characters]` : text;
}

/**
 * Quote one argument for cmd.exe. Inside double quotes cmd treats & | < > ^
 * as text; a quote is doubled, and % is broken up so no variable expands.
 */
const winQuote = (a) => (/^[\w./:=@\\-]+$/.test(a)
  ? a
  : `"${String(a).replace(/"/g, '""').replace(/%/g, '"%"')}"`);

/**
 * Servers started and not yet stopped. On Windows a server is a shell around
 * npx around node, and killing the shell leaves the rest running, so on the way
 * out the whole tree of each goes - even when ucode itself is leaving in a hurry.
 */
const running = new Set();
let exitHooked = false;
function watch(child) {
  running.add(child);
  child.once('close', () => running.delete(child));
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', () => { for (const c of running) killTree(c.pid); });
}

/** A server spoken to over its stdin and stdout, one JSON message per line. */
class StdioLink {
  constructor(spec, cwd) {
    this.pending = new Map();
    this.next = 1;
    const args = (spec.args ?? []).map((a) => expand(a, spec.project));
    const env = { ...withoutSecrets(process.env, { strict: Boolean(spec.project) }), ...expandAll(spec.env, spec.project) };
    // npx and friends are .cmd files on Windows, which only a shell can start.
    this.child = process.platform === 'win32'
      ? spawn([spec.command, ...args].map(winQuote).join(' '), { cwd, env, shell: true, windowsHide: true })
      : spawn(spec.command, args, { cwd, env, windowsHide: true });
    watch(this.child);
    this.errors = '';
    let rest = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const line of lines) if (line.trim()) this.receive(line);
    });
    this.child.stderr.on('data', (d) => { this.errors = (this.errors + d).slice(-2000); });
    const fail = (why) => {
      for (const { reject } of this.pending.values()) reject(new Error(why));
      this.pending.clear();
      this.closed = why;
    };
    this.child.on('error', (err) => fail(err.message));
    this.child.on('close', (code) => fail(`the server stopped (exit ${code})${this.errors ? `: ${this.errors.trim().split('\n').pop()}` : ''}`));
  }

  receive(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    // A request from the server: answer ping, decline the rest.
    if (msg.method && msg.id !== undefined) {
      this.send(msg.method === 'ping'
        ? { jsonrpc: '2.0', id: msg.id, result: {} }
        : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'ucode does not support that' } });
      return;
    }
    const waiting = this.pending.get(msg.id);
    if (!waiting) return;
    this.pending.delete(msg.id);
    if (msg.error) waiting.reject(new Error(msg.error.message ?? 'the server returned an error'));
    else waiting.resolve(msg.result);
  }

  send(msg) {
    if (!this.closed) this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  request(method, params, ms) {
    if (this.closed) return Promise.reject(new Error(this.closed));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`no answer after ${ms / 1000}s`)); }, ms);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  close() {
    try { this.child.stdin.end(); } catch { /* already gone */ }
    killTree(this.child.pid);
  }
}

/** The old HTTP+SSE way of connecting, which MCP replaced: said once, plainly. */
const OLD_SSE = 'this add-on only speaks the old "SSE" way of connecting, which ucode does not support. Ask its maker for the newer "streamable HTTP" address, or use a version that starts as a command';

/** A server spoken to over HTTP: each message a POST, the answer JSON or an event stream. */
class HttpLink {
  constructor(spec) {
    this.url = expand(spec.url, spec.project);
    this.name = spec.name;
    this.project = Boolean(spec.project);
    this.headers = expandAll(spec.headers, spec.project);
    // A key the user put in the config is theirs to send; a saved sign-in is used only when there is none.
    this.ownAuth = Object.keys(this.headers).some((k) => k.toLowerCase() === 'authorization');
    this.next = 1;
  }

  /** One POST, following redirects only within this server: the token and any key stay with it. */
  async send(body, ms, token) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL,
      ...(this.session ? { 'mcp-session-id': this.session } : {}),
      ...this.headers,
      ...(token && !this.ownAuth ? { authorization: `Bearer ${token}` } : {}),
    };
    let url = this.url;
    for (let hops = 0; hops < 4; hops++) {
      const res = await get(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(ms), redirect: 'manual' });
      const to = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!to) return res;
      const next = new URL(to, url).href;
      if (!sameOrigin(next, this.url)) throw new Error('the server tried to send ucode to another address, so ucode stopped; nothing was sent there');
      url = next;
    }
    throw new Error('the server kept redirecting');
  }

  async post(body, ms) {
    const token = this.ownAuth ? null : await tokenFor(this.url).catch(() => null);
    let res = await this.send(body, ms, token);
    if (res.status === 401 && token) {
      // Expired or revoked: one fresh token (a refresh), then one more try.
      const fresh = await tokenFor(this.url, { force: true }).catch(() => null);
      if (fresh) res = await this.send(body, ms, fresh);
    }
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      throw Object.assign(new Error(this.ownAuth
        ? 'the server refused the key in the config (HTTP 401)'
        : this.project ? `needs a sign-in: type /mcp login ${this.name}` : `needs a sign-in: run: ucode mcp login ${this.name}`), { status: 401, needsLogin: !this.ownAuth });
    }
    this.session = res.headers.get('mcp-session-id') ?? this.session;
    if (!res.ok) {
      const text = (await res.text()).slice(0, 200);
      throw Object.assign(new Error(`HTTP ${res.status}: ${token ? text.split(token).join('[hidden]') : text}`), { status: res.status });
    }
    return res;
  }

  /**
   * A session the server has forgotten (it restarted, or the session timed out)
   * answers 404: start a new one with the same hello and ask again, once.
   * The new hello is signed in like any other request, token refresh included.
   */
  async request(method, params, ms) {
    if (method === 'initialize') this.hello = params;
    try {
      return await this.once(method, params, ms);
    } catch (err) {
      if (method === 'initialize' && [400, 404, 405].includes(err.status) && await this.speaksSse()) throw new Error(OLD_SSE);
      if (err.status !== 404 || !this.session || !this.hello || method === 'initialize') throw err;
      this.session = null;
      await this.once('initialize', this.hello, ms);
      this.notify('notifications/initialized');
      return this.once(method, params, ms);
    }
  }

  /** Does a GET here open an event stream, the way the old SSE servers do? */
  async speaksSse() {
    try {
      const token = this.ownAuth ? null : await tokenFor(this.url).catch(() => null);
      const res = await fetch(this.url, {
        headers: { accept: 'text/event-stream', ...this.headers, ...(token && !this.ownAuth ? { authorization: `Bearer ${token}` } : {}) },
        redirect: 'manual', signal: AbortSignal.timeout(5000),
      });
      await res.body?.cancel().catch(() => {});
      return res.ok && (res.headers.get('content-type') ?? '').includes('text/event-stream');
    } catch {
      return false;
    }
  }

  async once(method, params, ms) {
    const id = this.next++;
    const res = await this.post({ jsonrpc: '2.0', id, method, params }, ms);
    const type = res.headers.get('content-type') ?? '';
    let msg;
    if (type.includes('text/event-stream')) {
      const text = await res.text();
      for (const event of text.split(/\r?\n\r?\n/)) {
        const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
        if (!data) continue;
        try {
          const parsed = JSON.parse(data);
          if (parsed.id === id) { msg = parsed; break; }
        } catch { /* not a message */ }
      }
    } else {
      msg = await res.json();
    }
    if (!msg) throw new Error('the server sent no answer');
    if (msg.error) throw new Error(msg.error.message ?? 'the server returned an error');
    return msg.result;
  }

  notify(method, params) {
    this.post({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }, 10_000).catch(() => {});
  }

  close() {}
}

/**
 * Sign in to one server of the config, by its spec. The address and the
 * optional client id are filled from the environment the same way as for a
 * start-up, so a secret never has to sit in the file.
 */
/** A server's address with its ${NAME}s filled in. */
export const serverUrl = (spec) => expand(spec.url, spec.project);

export function loginServer(spec, io = {}) {
  if (!spec.url) throw new Error(`${spec.name} runs on this computer, so there is no sign-in for it`);
  const oauth = spec.oauth && typeof spec.oauth === 'object'
    ? Object.fromEntries(Object.entries(spec.oauth).map(([k, v]) => [k, expand(v, spec.project)]))
    : undefined;
  return login({ name: spec.name, url: serverUrl(spec), oauth }, io);
}

/** What to say about /mcp login <name> and /mcp logout <name>, as plain lines. */
export async function signCommand(hub, arg, io) {
  const [action, name] = arg.trim().split(/\s+/);
  if (!name) return [`usage: /mcp ${action} <name>   (/mcp lists the names)`];
  try {
    if (!hub?.servers.has(name)) return [`no add-on called ${name} here`];
    if (action === 'logout') {
      const { was } = await hub.signOut(name);
      return [was ? `signed out of ${name}` : `you were not signed in to ${name}`];
    }
    const { issuer, status } = await hub.signIn(name, io);
    return [status.ok ? `signed in to ${name} (${new URL(issuer).host}) - ${status.tools} tools` : `signed in, but ${name} still did not start: ${status.error}`];
  } catch (err) {
    return [err.message];
  }
}

export { canonical, signedIn };

/** Every connected server, and the tools they offer. */
export class McpHub {
  constructor() {
    this.servers = new Map(); // name -> { ok, error, tools: [{ name, remote, description, schema }], link }
    this.byTool = new Map();  // exposed tool name -> { server, remote }
  }

  /** Connect to each server at once. A server that fails is noted, never fatal. */
  async start(specs, { cwd = process.cwd() } = {}) {
    this.cwd = cwd;
    await Promise.all(specs.map((spec) => this.connect(spec, cwd)));
    return this.status();
  }

  async connect(spec, cwd) {
    let link;
    try {
      if (spec.url && /^sse$/i.test(spec.type ?? spec.transport ?? '')) throw new Error(OLD_SSE);
      link = spec.url ? new HttpLink(spec) : new StdioLink(spec, cwd);
      await link.request('initialize', {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: 'ucode', version: VERSION },
      }, START_MS);
      link.notify('notifications/initialized');
      const tools = [];
      let cursor;
      do {
        const page = await link.request('tools/list', cursor ? { cursor } : {}, START_MS);
        tools.push(...(page?.tools ?? []));
        cursor = page?.nextCursor;
      } while (cursor);
      const exposed = tools.map((t) => ({
        name: toolName(spec.name, t.name),
        remote: t.name,
        description: String(t.description ?? `${t.name} from ${spec.name}`).slice(0, 1000),
        schema: cleanSchema(t.inputSchema),
      }));
      for (const t of exposed) this.byTool.set(t.name, { server: spec.name, remote: t.remote });
      this.servers.set(spec.name, { ok: true, tools: exposed, link, spec });
    } catch (err) {
      link?.close();
      this.servers.set(spec.name, { ok: false, error: err.message, needsLogin: Boolean(err.needsLogin), tools: [], spec });
    }
  }

  /** Sign in to a remote server, then connect to it again with the new token. */
  async signIn(name, io = {}) {
    const old = this.servers.get(name);
    if (!old?.spec.url) throw new Error(old ? `${name} runs on this computer, so there is no sign-in for it` : `no add-on called ${name}`);
    const { issuer } = await loginServer(old.spec, io);
    return { issuer, status: await this.reconnect(name) };
  }

  async signOut(name) {
    const old = this.servers.get(name);
    if (!old?.spec.url) throw new Error(old ? `${name} runs on this computer, so there is no sign-in for it` : `no add-on called ${name}`);
    const was = await logout(serverUrl(old.spec));
    return { was, status: await this.reconnect(name) };
  }

  async reconnect(name) {
    const old = this.servers.get(name);
    old.link?.close();
    for (const [tool, v] of this.byTool) if (v.server === name) this.byTool.delete(tool);
    await this.connect(old.spec, this.cwd ?? process.cwd());
    return this.status().find((s) => s.name === name);
  }

  /** Tool definitions in ucode's neutral format. */
  tools() {
    return [...this.servers.values()].flatMap((s) => s.tools.map((t) => ({
      name: t.name,
      description: `[${s.spec.name}] ${t.description}`,
      parameters: t.schema,
    })));
  }

  has(name) {
    return this.byTool.has(name);
  }

  serverOf(name) {
    return this.byTool.get(name)?.server;
  }

  /**
   * A server that was running and has died is started again, once. A second
   * death is said plainly instead: a server that keeps dying needs a person.
   */
  async revive(server) {
    const old = this.servers.get(server);
    if (old.restarts) throw new Error(`the add-on "${server}" stopped again, so ucode did not start it a second time. Restart ucode to try again`);
    old.link.close();
    await this.connect(old.spec, this.cwd ?? process.cwd());
    const fresh = this.servers.get(server);
    fresh.restarts = 1;
    if (!fresh.ok) throw new Error(`the add-on "${server}" stopped and would not start again: ${fresh.error}`);
    return fresh;
  }

  async call(name, args) {
    const { server, remote } = this.byTool.get(name);
    let s = this.servers.get(server);
    let revived = false;
    if (s.link?.closed && s.spec.command) { s = await this.revive(server); revived = true; }
    const result = await s.link.request('tools/call', { name: remote, arguments: args ?? {} }, CALL_MS);
    const text = resultText(result);
    return { text: revived ? `(the add-on "${server}" had stopped, so ucode started it again)\n${text}` : text, isError: Boolean(result?.isError) };
  }

  status() {
    return [...this.servers.entries()].map(([name, s]) => ({ name, ok: s.ok, tools: s.tools.length, error: s.error, needsLogin: s.needsLogin }));
  }

  close() {
    for (const s of this.servers.values()) s.link?.close();
  }
}
