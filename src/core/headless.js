// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * headless.js — `ucode -p "task"`: one job, no keyboard, then exit.
 *
 * For scripts, CI and the eval set. Progress goes to stderr and stdout holds
 * only the result: the answer, or with --output-format json one JSON object
 * about the run, or with stream-json one JSON event per line as it happens.
 * Nobody is there to approve anything, so every question is answered no —
 * unless --yes says to answer yes. --yes is not a yes to what a project
 * brings (hooks, add-ons, plugins ...): those stay out unless approved earlier
 * (see Agent.trustProject). The one who chose the folder chose to run its own
 * tests and scripts: point -p only at folders you trust.
 *
 * Exit codes: 0 done, 1 failed (or the checks still fail), 2 bad usage,
 * 3 a limit or a busy service, 130 stopped.
 *
 * stream-json events, one JSON object per line, each with a "type":
 *   start   { version, cwd, model? }          model only when you chose one
 *   tool    { label, id?, name?, input? }     a step began (id, name and input for the model's own tool calls)
 *   result  { ok, summary }                   how that step went
 *   answer  { text }                          the final answer, once
 *   end     { ok, code, files, requests, ms, error, sessionId, usage }   files: only those really written
 */

import { Readable } from 'node:stream';
import { Plain } from '../ui/plain.js';
import { Agent } from './loop.js';
import { customProvider, requestCount } from './provider.js';
import { bare } from '../ui/theme.js';
import { describe } from '../tools/index.js';
import { list } from './history.js';
import { USER_MCP, projectMcpFile, readServers } from './mcp.js';
import { setUnattended, stopServers } from '../tools/shell.js';
import { closeBrowser } from '../tools/browser.js';
import { VERSION } from './version.js';

export const EXIT = { done: 0, failed: 1, usage: 2, limit: 3, stopped: 130 };

/** Failures that mean "come back later" rather than "this went wrong". */
const LIMITS = new Set(['rate_limit', 'user_limit', 'step_limit', 'server', 'timeout', 'offline']);

/** How long the first request waits for add-ons that are still starting. */
const ADDON_WAIT_MS = 5000;

export class Headless extends Plain {
  constructor({ cwd, yes = false, emit = null }) {
    super({ cwd, input: Readable.from([]), output: process.stderr });
    this.yes = yes;
    this.emit = emit;       // stream-json: called with one event object
    this.answer = '';
    this.noKeyboard = true; // ask_user takes the first option rather than waiting
    this.headless = true;   // no one to ask about a project's add-ons: see Agent.trustProject
    this.waits = [];        // labels of steps whose tool event waits for the call's id, name and input
  }

  /** Nothing can be picked with no keyboard; ask_user checks noKeyboard first. */
  choose() {
    return Promise.resolve(null);
  }

  /**
   * The last reply is the answer and goes to stdout once, at the end; any
   * earlier one is progress and goes to stderr when the next arrives. Printing
   * every reply to both showed the answer twice in a terminal.
   */
  assistant(text, opts = {}) {
    if (opts.replay || !String(text).trim()) return super.assistant(text, opts);
    if (this.answer) super.assistant(this.answer, this.answerOpts);
    this.answer = String(text).trim();
    this.answerOpts = opts;
  }

  toolCall(label) {
    if (this.emit) {
      // The model's own calls say who they are a moment later (see announce); any other step is told as it is.
      this.waits.push(bare(label));
      queueMicrotask(() => { for (const l of this.waits.splice(0)) this.emit({ type: 'tool', label: l }); });
    }
    super.toolCall(label);
  }

  /** The model's own tool call, with what a script needs to follow it. */
  announce(call) {
    const label = bare(describe(call.name, call.args));
    const i = this.waits.indexOf(label);
    if (i >= 0) this.waits.splice(i, 1);
    this.emit?.({ type: 'tool', label, id: call.id, name: call.name, input: call.args });
  }

  toolResult(summary) {
    this.emit?.({ type: 'result', ok: true, summary: bare(summary ?? '') });
    super.toolResult(summary);
  }

  toolFailed(summary) {
    this.emit?.({ type: 'result', ok: false, summary: bare(summary ?? '') });
    super.toolFailed(summary);
  }

  confirm({ action }) {
    this.note(`${this.yes ? 'approved' : 'declined'} (no one to ask): ${action}`);
    return Promise.resolve(this.yes);
  }
}

/** The exit code for how a run ended. */
export function exitCodeFor({ error = null, stopped = false, agent = null } = {}) {
  if (stopped) return EXIT.stopped;
  if (error) return LIMITS.has(error.kind) || error.detail?.daily ? EXIT.limit : EXIT.failed;
  if (agent?.endedSilently || agent?.stuckStop || agent?.checksFailed?.problems || agent?.failedWrites?.size) return EXIT.failed;
  return EXIT.done;
}

/**
 * Add-ons are offered to the model from its first request only if they are up
 * by then, so the run waits a few seconds for them. One that is not says so.
 */
async function addOnsUp(agent, say) {
  let timer;
  const late = await Promise.race([
    Promise.resolve(agent.mcpStarting).then(() => false, () => false),
    new Promise((r) => { timer = setTimeout(() => r(true), ADDON_WAIT_MS); }),
  ]);
  clearTimeout(timer);
  if (!late) return;
  const wanted = [...await readServers(USER_MCP), ...await readServers(projectMcpFile(agent.cwd))].map((x) => x.name);
  const missing = wanted.filter((n) => !agent.mcp?.servers.has(n));
  say(`${missing.join(', ') || 'an add-on'} did not start in ${ADDON_WAIT_MS / 1000} seconds, so this run goes without ${missing.length === 1 ? 'it' : 'them'}.`);
}

/**
 * Run one prompt. Resolves to the exit code.
 *
 * `format` is text, json or stream-json (`json: true` still means json).
 * `resume` is a conversation id; `continueLast` picks up the last one here.
 */
export async function runHeadless({
  cwd, prompt, json = false, format = json ? 'json' : 'text', yes = false, plan = false,
  model = '', continueLast = false, resume = '',
  write = (s) => process.stdout.write(s),
}) {
  const stream = format === 'stream-json';
  const emit = stream ? (event) => write(`${JSON.stringify(event)}\n`) : null;
  const say = (text) => process.stderr.write(`${text}\n`);

  if (model) {
    process.env.UCODE_MODEL = model;
    const { applyProvider } = await import('./providers.js');
    applyProvider();
    if (!customProvider()) {
      say('--model needs your own provider or server. The free shared service picks its own model: /key sets up your own.');
      return EXIT.usage;
    }
  }

  const ui = new Headless({ cwd, yes, emit });
  setUnattended(true); // --yes is not a yes to leaving the sandbox
  const agent = new Agent({ cwd, ui });
  if (emit) {
    const run = agent.execute.bind(agent);
    agent.execute = (call, offered) => { ui.announce(call); return run(call, offered); };
  }
  if (plan) ui.mode = 'plan';
  const started = Date.now();
  const sent = requestCount();
  let error = null;
  let stopped = false;

  // Ctrl+C, a closed terminal or a kill: stop the turn, clean up, exit 130.
  const stop = () => { stopped = true; agent.abort?.abort(); };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];
  for (const s of signals) process.on(s, stop);

  emit?.({ type: 'start', version: VERSION, cwd, ...(customProvider() && process.env.UCODE_MODEL ? { model: process.env.UCODE_MODEL } : {}) });
  try {
    await agent.bootstrap();
    if (continueLast || resume) {
      const wanted = resume || (await list({ cwd }).catch(() => [])).find((s) => s.mine)?.id;
      if (!wanted) { say('there is no earlier conversation in this folder to continue'); return EXIT.usage; }
      if (!(await agent.resume(wanted))) return EXIT.usage;
    }
    agent.startMcp();
    await agent.trustProject().catch(() => {}); // add-ons this project brought and you approved before start here too
    await addOnsUp(agent, say);
    if (!stopped) await agent.turn(prompt);
  } catch (err) {
    error = err;
    ui.error(err);
  } finally {
    for (const s of signals) process.off(s, stop);
    stopServers();
    await agent.mcpStarting?.catch(() => {}); // an add-on still starting must not outlive the run
    agent.mcp?.close();
    await closeBrowser().catch(() => {});
    await agent.settled?.().catch(() => {});
  }

  const code = exitCodeFor({ error, stopped, agent });
  const problems = agent.checksFailed?.problems;
  const why = error ? (error.failed ?? error.message ?? String(error))
    : problems ? 'the checks still fail' : agent.endedSilently ? 'the model stopped without answering'
      : agent.stuckStop ? 'the model kept repeating a step that fails, so ucode stopped'
        : agent.failedWrites?.size ? `a change to ${[...agent.failedWrites].slice(0, 3).join(', ')} was not allowed` : null;
  const files = [...(agent.touched ?? [])];
  const usage = { in: agent.stats?.tokensIn ?? 0, out: agent.stats?.tokensOut ?? 0 };
  const sessionId = agent.session?.id ?? null;
  if (stream) {
    if (ui.answer) emit({ type: 'answer', text: ui.answer });
    emit({ type: 'end', ok: code === 0, code, files, requests: requestCount() - sent, ms: Date.now() - started, error: why, sessionId, usage });
  } else if (format === 'json') {
    write(`${JSON.stringify({
      ok: code === 0,
      code,
      answer: ui.answer,
      files,
      steps: agent.stats.steps,
      requests: requestCount() - sent,
      ms: Date.now() - started,
      error: why,
      sessionId,
      usage,
    })}\n`);
  } else if (ui.answer) {
    write(`${ui.answer}\n`);
  }
  // The checks failing is said once in words, since text mode prints only the answer.
  if (!error && problems && format === 'text') say('the checks still fail, so this is not finished');
  return code;
}
