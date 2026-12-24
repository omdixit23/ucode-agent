// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * acp.js — `ucode acp`: ucode as an agent for editors that speak the Agent
 * Client Protocol (Zed, JetBrains), JSON-RPC one message per line over stdio.
 *
 *   initialize, session/new, session/load, session/prompt, session/cancel
 *   -> session/update: agent_message_chunk, tool_call (+ kind, locations),
 *      tool_call_update (+ diffs, command output), plan
 *   <- session/request_permission: ucode's own questions (confirm()), the
 *      same ones the terminal asks, and nothing more
 *
 * It is the same Agent as everywhere else with a small UI that turns what the
 * terminal would draw into messages. Only JSON-RPC may reach stdout, so the
 * rest of ucode's stdout is sent to stderr while this runs.
 *
 * One turn runs at a time (ucode's tool state is shared); a second session's
 * prompt waits for its turn. The editor sees the diffs because the protocol
 * carries them for it to show: ucode itself prints no code.
 */

import path from 'node:path';
import readline from 'node:readline';
import { Readable, Writable } from 'node:stream';
import { statSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Agent } from './loop.js';
import { Declined } from './failure.js';
import { McpHub } from './mcp.js';
import { Plain } from '../ui/plain.js';
import { VERSION } from './version.js';
import { bare } from '../ui/theme.js';
import { pathsOf } from './agent-shared.js';
import { FILE_WRITES, describe, setConfirm, setRoot } from '../tools/index.js';
import { gateProjectCode } from '../tools/risk.js';
import { stopServers } from '../tools/shell.js';
import { closeBrowser } from '../tools/browser.js';

export const ACP_VERSION = 1;

const INVALID = -32602;
const NOT_FOUND = -32601;
const UNKNOWN_SESSION = -32002;
const INTERNAL = -32603;
const rpcError = (code, message) => Object.assign(new Error(message), { code });

/** The coarse kind an editor draws an icon for. */
export function kindOf(name) {
  if (['read_file', 'read_files', 'load_skill'].includes(name)) return 'read';
  if (['list_dir', 'glob', 'grep', 'find_symbol', 'outline', 'type_of', 'web_search'].includes(name)) return 'search';
  if (FILE_WRITES.has(name) || name === 'add_block') return 'edit';
  if (['run_command', 'run_commands', 'background_task', 'deploy'].includes(name)) return 'execute';
  if (name === 'read_url') return 'fetch';
  if (name === 'update_plan') return 'think';
  return 'other';
}

const text = (t) => ({ type: 'content', content: { type: 'text', text: t } });
const tail = (s, n) => (s.length > n ? `…${s.slice(-n)}` : s);

/** A file as text for a diff: null when it is not there, undefined when it is binary or huge. */
async function textOf(abs) {
  try {
    const st = await fs.stat(abs);
    if (!st.isFile() || st.size > 400_000) return undefined;
    const body = await fs.readFile(abs, 'utf8');
    return body.includes('\0') ? undefined : body;
  } catch {
    return null;
  }
}

const sink = () => new Writable({ write: (_c, _e, done) => done() });

/** What the terminal would draw, as session/update messages. */
class AcpUi extends Plain {
  constructor({ cwd, sessionId, update, ask }) {
    super({ cwd, input: Readable.from([]), output: sink() });
    this.noKeyboard = true; // ask_user takes its first option: the editor has no picker for it
    this.sessionId = sessionId;
    this.update = update;       // (update) => void: one session/update
    this.ask = ask;             // (params) => Promise: one session/request_permission
    this.running = new Map();   // tool call id -> true, while it runs
    this.lastProgress = 0;
    this.waiting = new Set();   // resolvers of questions put to the editor
    this.asked = 0;
  }

  say(line) {
    const t = bare(line).trim();
    if (t) this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${t}\n\n` } });
  }

  note(line) { this.say(line); }
  assistant(reply, { replay = false } = {}) { if (!replay) this.say(reply); }
  error(err) { this.say(err?.failed ? `${err.failed}${err.fix ? ` ${err.fix}` : ''}` : (err?.message ?? String(err))); }
  choose() { return Promise.resolve(null); }

  // The tool lines are drawn by the wrapper around execute (see instrument), which knows the call.
  toolCall() {}
  toolResult() {}
  toolFailed() {}
  diffStat() {}
  runStat() {}

  plan(items) {
    this.update({
      sessionUpdate: 'plan',
      entries: (items ?? []).map((i) => ({ content: String(i.text ?? ''), priority: 'medium', status: i.done ? 'completed' : 'pending' })),
    });
  }

  /** A command's live output goes to the call that is running it, a few times a second. */
  progress(lines) {
    const id = [...this.running.keys()].at(-1);
    if (!id || Date.now() - this.lastProgress < 300) return;
    this.lastProgress = Date.now();
    this.update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', content: [text(tail(lines.join('\n'), 2000))] });
  }

  /** ucode's question, put to the editor. Anything but a clear yes is a no. */
  async confirm({ action, detail, risk, always }) {
    const running = [...this.running.keys()];
    const id = running.length === 1 ? running[0] : `ask-${++this.asked}`;
    const options = [
      { optionId: 'allow', name: 'Yes', kind: 'allow_once' },
      ...(always ? [{ optionId: 'always', name: risk === 'outside' ? 'Always, for this folder until ucode closes' : `Always allow ${bare(always)}`, kind: 'allow_always' }] : []),
      { optionId: 'reject', name: 'No', kind: 'reject_once' },
    ];
    const gone = new Promise((resolve) => this.waiting.add(resolve));
    let outcome;
    try {
      outcome = await Promise.race([
        this.ask({ toolCall: { toolCallId: id, title: bare(action), status: 'pending', content: [text(bare(detail ?? ''))] }, options }),
        gone.then(() => null),
      ]);
    } catch {
      outcome = null; // the editor did not understand the question: that is a no
    }
    const picked = outcome?.outcome?.outcome === 'selected' ? outcome.outcome.optionId : null;
    if (picked === 'allow' || picked === 'always') this.update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress' });
    return picked === 'always' && always ? 'always' : picked === 'allow' || picked === 'always';
  }

  /** The editor cancelled: every open question is a no. */
  cancelQuestions() {
    for (const resolve of this.waiting) resolve();
    this.waiting.clear();
  }
}

/**
 * Report each tool call as a tool_call and finish it with a tool_call_update:
 * kind, the files it touched, a diff of what changed in them, and for a
 * command its output.
 */
function instrument(agent, ui) {
  const run = agent.execute.bind(agent);
  agent.execute = async (call, offered) => {
    const abs = pathsOf(call).map((p) => path.resolve(agent.cwd, p));
    const kind = kindOf(call.name);
    const label = agent.mcp?.has(call.name) ? call.name : bare(describe(call.name, call.args));
    const title = abs.length && !/\//.test(label) ? `${label}: ${abs.map((p) => { const r = path.relative(agent.cwd, p); return r.startsWith('..') || path.isAbsolute(r) ? p : r || '.'; }).join(', ')}` : label;
    const before = kind === 'edit' ? new Map(await Promise.all(abs.map(async (p) => [p, await textOf(p)]))) : null;
    ui.running.set(call.id, true);
    ui.update({ sessionUpdate: 'tool_call', toolCallId: call.id, title, name: call.name, kind, status: 'pending', locations: abs.map((p) => ({ path: p })) });
    const done = await run(call, offered);
    ui.running.delete(call.id);
    const diffs = [];
    for (const [p, was] of before ?? []) {
      const now = await textOf(p);
      if (now !== undefined && was !== undefined && now !== was) diffs.push({ type: 'diff', path: p, oldText: was, newText: now ?? '' });
    }
    const failed = Boolean(done.err);
    const note = failed
      ? (done.err instanceof Declined ? 'you said no' : bare(`${done.err.kind ? `${done.err.kind}: ` : ''}${done.err.failed ?? done.err.message}`))
      : (kind === 'execute' ? tail(String(done.out?.content ?? ''), 3000) : bare(done.out?.summary ?? ''));
    ui.update({ sessionUpdate: 'tool_call_update', toolCallId: call.id, status: failed ? 'failed' : 'completed', content: [...diffs, ...(note ? [text(note)] : [])] });
    return done;
  };
}

/** The prompt's blocks as the one message ucode takes. */
export function promptText(blocks) {
  const parts = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b?.type === 'text') parts.push(String(b.text ?? ''));
    else if (b?.type === 'resource_link') parts.push(`(the user pointed at ${fileOf(b.uri)})`);
    else if (b?.type === 'resource' && typeof b.resource?.text === 'string') {
      const fence = '`'.repeat(Math.max(3, ...[...b.resource.text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
      parts.push(`${fileOf(b.resource.uri)}:\n${fence}\n${b.resource.text}\n${fence}`);
    }
  }
  return parts.join('\n\n').trim();
}

const fileOf = (uri) => { try { return uri.startsWith('file:') ? fileURLToPath(uri) : String(uri); } catch { return String(uri); } };
const pairs = (list) => Object.fromEntries((Array.isArray(list) ? list : []).filter((x) => x?.name).map((x) => [x.name, String(x.value ?? '')]));

/** The editor's MCP servers as ucode's own kind. They count as a project's: none of ucode's keys reach them. */
export function mcpSpecs(list) {
  return (Array.isArray(list) ? list : []).filter((m) => m?.name).map((m) => (m.url
    ? { name: m.name, url: m.url, headers: pairs(m.headers), project: true, ...(m.type === 'sse' ? { type: 'sse' } : {}) }
    : { name: m.name, command: m.command, args: m.args ?? [], env: pairs(m.env), project: true }));
}

/**
 * Serve one editor over `input`/`output` until the input ends. Resolves when
 * everything is closed.
 */
export async function runAcp({ input = process.stdin, output = process.stdout, say = (t) => process.stderr.write(`${t}\n`) } = {}) {
  // Anything else that prints must not corrupt the protocol.
  const raw = output.write.bind(output);
  const guarded = output === process.stdout;
  const stdoutWrite = process.stdout.write;
  if (guarded) process.stdout.write = (...a) => process.stderr.write(...a);

  const sessions = new Map();
  const calls = new Map(); // our requests to the editor, by id
  let next = 1;
  let turn = Promise.resolve(); // one turn at a time
  let working = 0; // prompts accepted and not finished, running or waiting for their turn

  const send = (msg) => raw(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  const ask = (sessionId) => (params) => new Promise((resolve, reject) => {
    const id = next++;
    calls.set(id, { resolve, reject });
    send({ id, method: 'session/request_permission', params: { sessionId, ...params } });
  });

  /**
   * Building a session sets ucode's shared tool state (folder, question handler,
   * settings), which a running turn is using: two folders at once would mix.
   * So while a message is being worked on, a new or loaded session is refused
   * at once instead of left waiting (ponytail: a per-session tool state would
   * allow it).
   */
  function inTurn(job) {
    if (working) throw rpcError(INVALID, 'ucode is busy with a message in another conversation. Open this one when it finishes');
    const run = turn.then(job);
    turn = run.catch(() => {});
    return run;
  }

  async function makeSession({ cwd, mcpServers }, resumeId) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw rpcError(INVALID, 'cwd must be an absolute path');
    try { if (!statSync(cwd).isDirectory()) throw new Error('not a folder'); } catch { throw rpcError(INVALID, `${cwd} is not a folder on this computer`); }
    const s = { cwd };
    const holder = { id: null };
    const update = (u) => { if (holder.id) send({ method: 'session/update', params: { sessionId: holder.id, update: u } }); };
    s.ui = new AcpUi({ cwd, sessionId: null, update, ask: (p) => ask(holder.id)(p) });
    s.agent = new Agent({ cwd, ui: s.ui });
    instrument(s.agent, s.ui);
    await s.agent.bootstrap();
    if (resumeId && !(await s.agent.resume(resumeId))) throw rpcError(UNKNOWN_SESSION, `there is no saved conversation ${resumeId}`);
    s.id = holder.id = s.agent.session.id;
    s.specs = mcpSpecs(mcpServers);
    sessions.set(s.id, s);
    return s;
  }

  /** After the editor has its answer: ucode's own servers, then the editor's. */
  function startMcp(s) {
    s.mcpReady = (async () => {
      await new Promise((r) => setTimeout(r, 0)); // after the answer has gone out; the first prompt still waits for this
      await s.agent.startMcp();
      const fresh = s.specs.filter((x) => !s.agent.mcp?.servers.has(x.name));
      if (!fresh.length) return;
      s.agent.mcp ??= new McpHub();
      for (const st of await s.agent.mcp.start(fresh, { cwd: s.cwd })) {
        if (st.ok || !fresh.some((x) => x.name === st.name)) continue;
        s.ui.note(st.needsLogin
          ? `${st.name} needs a sign-in. Add it to ucode once with: ucode mcp add ${st.name} --url <its address>, then: ucode mcp login ${st.name}`
          : `${st.name} could not start — ${st.error}`);
      }
    })().catch((err) => s.ui.note(`an add-on could not start — ${err.message}`));
  }

  async function closeSession(s) {
    await s.mcpReady?.catch(() => {});
    await s.agent.mcpStarting?.catch(() => {});
    s.agent.mcp?.close();
    await s.agent.settled?.().catch(() => {});
  }

  const find = (params) => {
    const s = sessions.get(params?.sessionId);
    if (!s) throw rpcError(UNKNOWN_SESSION, `no session ${params?.sessionId}`);
    return s;
  };

  /**
   * Point ucode's shared tool state (folder, question handler, settings) at this
   * session before its turn. Every turn: building another session's agent
   * changes the same shared state.
   */
  async function activate(s) {
    setRoot(s.cwd);
    let asking = Promise.resolve();
    setConfirm((request) => { const n = asking.then(() => s.ui.confirm(request)); asking = n.catch(() => {}); return n; });
    await s.agent.loadSettings();
    // The question about a folder's own code is switched on per folder (Agent.trustProject), process-wide: put back this session's, whatever opened since.
    const a = s.agent;
    gateProjectCode(a.codeAsk ? (cwd) => a.codeAllowed === undefined && !a.isOwnApp(cwd ?? a.cwd) : null);
  }

  const methods = {
    initialize: () => ({
      protocolVersion: ACP_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: true, sse: false },
      },
      agentInfo: { name: 'ucode', title: 'ucode', version: VERSION },
      authMethods: [],
    }),

    authenticate: () => ({}),

    'session/new': async (params) => {
      const s = await inTurn(() => makeSession(params ?? {}));
      startMcp(s);
      return { sessionId: s.id };
    },

    'session/load': async (params) => {
      // An id is a file name in ~/.ucode/sessions: nothing else may be read through it.
      if (!/^[\w-]{1,80}$/.test(String(params?.sessionId ?? ''))) throw rpcError(UNKNOWN_SESSION, `no saved conversation ${String(params?.sessionId).slice(0, 80)}`);
      const old = sessions.get(params.sessionId);
      if (old?.busy) throw rpcError(INVALID, 'ucode is still working in that conversation');
      const s = await inTurn(() => {
        if (old?.busy) throw rpcError(INVALID, 'ucode is still working in that conversation');
        return makeSession(params, params.sessionId);
      });
      if (old) await closeSession(old); // its add-ons would otherwise keep running until ucode acp ends
      // The whole conversation again, as the editor would have seen it.
      for (const m of s.agent.session.messages) {
        if (m.role === 'user' && m.content?.trim() && !/^(?:The user added this|I stopped that)/.test(m.content)) {
          s.ui.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: m.content } });
        } else if (m.role === 'assistant') {
          if (m.content?.trim()) s.ui.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: m.content } });
          for (const c of m.toolCalls ?? []) {
            s.ui.update({ sessionUpdate: 'tool_call', toolCallId: c.id, title: bare(describe(c.name, c.args)), name: c.name, kind: kindOf(c.name), status: 'completed' });
          }
        }
      }
      startMcp(s);
      return {};
    },

    'session/prompt': (params) => {
      const s = find(params);
      const message = promptText(params.prompt);
      if (!message) throw rpcError(INVALID, 'the prompt is empty');
      if (s.busy) throw rpcError(INVALID, 'ucode is still working on the last message in this session');
      s.busy = true;
      s.cancelled = false;
      s.started = false;
      working++;
      const queued = turn.then(async () => {
        try {
          if (s.cancelled) return { stopReason: 'cancelled' }; // cancelled while waiting for another conversation's turn
          s.started = true;
          await activate(s);
          await Promise.race([s.mcpReady, new Promise((r) => setTimeout(r, 5000))]); // add-ons get a moment to join
          if (!s.cancelled) await s.agent.turn(message);
          return { stopReason: s.cancelled ? 'cancelled' : 'end_turn' };
        } catch (err) {
          if (s.cancelled || err?.kind === 'aborted') return { stopReason: 'cancelled' };
          if (err?.kind === 'step_limit') return { stopReason: 'max_turn_requests' };
          throw rpcError(INTERNAL, bare(err?.failed ? `${err.failed}${err.fix ? ` ${err.fix}` : ''}` : (err?.message ?? String(err))));
        } finally {
          s.busy = false;
          working--;
          await s.agent.settled?.().catch(() => {});
        }
      });
      turn = queued.catch(() => {});
      // A cancel that lands while it still waits answers at once, not when the other turn ends.
      return Promise.race([queued, new Promise((r) => { s.skip = () => r({ stopReason: 'cancelled' }); })]);
    },
  };

  /** Esc: stop the turn, and everything it started. */
  function cancel(params) {
    const s = sessions.get(params?.sessionId);
    if (!s?.busy) return;
    s.cancelled = true;
    if (!s.started) s.skip?.();
    s.ui.cancelQuestions();
    const stop = () => { s.agent.abort?.abort(); s.ui.stopSpinner(); };
    stop();
    // A cancel that lands before the turn has set up its stop switch.
    const timer = setInterval(() => { if (!s.busy || s.agent.abort) { clearInterval(timer); stop(); } }, 50);
    setTimeout(() => clearInterval(timer), 5000).unref?.();
  }

  const handle = async (msg) => {
    if (msg.method === undefined) { // the editor's answer to a question of ours
      const waiting = calls.get(msg.id);
      calls.delete(msg.id);
      if (msg.error) waiting?.reject(new Error(msg.error.message ?? 'the editor refused'));
      else waiting?.resolve(msg.result);
      return;
    }
    if (msg.method === 'session/cancel') return cancel(msg.params);
    if (msg.id === undefined) return; // a notification we do not use
    try {
      const fn = methods[msg.method];
      if (!fn) throw rpcError(NOT_FOUND, `ucode does not know ${msg.method}`);
      send({ id: msg.id, result: (await fn(msg.params)) ?? null });
    } catch (err) {
      send({ id: msg.id, error: { code: err.code ?? INTERNAL, message: err.message ?? 'something went wrong' } });
    }
  };

  const lines = readline.createInterface({ input });
  // A closed editor window or a kill is the same as the input ending: stop everything and leave nothing behind.
  const signals = ['SIGTERM', 'SIGHUP', 'SIGINT', 'SIGBREAK'];
  const bye = () => lines.close();
  for (const sig of signals) process.once(sig, bye);
  const pending = new Set();
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'that was not JSON' } }); return; }
    if (!msg || typeof msg !== 'object') { send({ id: null, error: { code: -32600, message: 'not a JSON-RPC message' } }); return; }
    const job = handle(msg).catch((err) => say(`ucode acp: ${err.message}`)).finally(() => pending.delete(job));
    pending.add(job);
  });
  await new Promise((resolve) => lines.once('close', resolve));

  // The editor went away: stop what is running, and leave nothing behind.
  for (const s of sessions.values()) { s.cancelled = true; s.ui.cancelQuestions(); s.agent.abort?.abort(); }
  await Promise.allSettled([...pending]);
  for (const s of sessions.values()) await closeSession(s);
  stopServers();
  await closeBrowser().catch(() => {});
  for (const sig of signals) process.off(sig, bye);
  if (guarded) process.stdout.write = stdoutWrite;
}
