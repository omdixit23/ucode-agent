// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * headless.js — `ucode -p "task"`: one job, no keyboard, then exit.
 *
 * For scripts, CI and the eval set. Progress goes to stderr, the answer to
 * stdout (or, with --json, one JSON object describing the run), and the exit
 * code says whether it worked. Nobody is there to approve anything, so every
 * question is answered no — unless --yes says to answer yes.
 */

import { Readable } from 'node:stream';
import { Plain } from '../ui/plain.js';
import { Agent } from './loop.js';
import { requestCount } from './provider.js';
import { stopServers } from '../tools/shell.js';
import { closeBrowser } from '../tools/browser.js';

export class Headless extends Plain {
  constructor({ cwd, yes = false }) {
    super({ cwd, input: Readable.from([]), output: process.stderr });
    this.yes = yes;
    this.answer = '';
    this.noKeyboard = true; // ask_user takes the first option rather than waiting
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

  confirm({ action }) {
    this.note(`${this.yes ? 'approved' : 'declined'} (no one to ask): ${action}`);
    return Promise.resolve(this.yes);
  }
}

/** Run one prompt. Resolves to the exit code. */
export async function runHeadless({ cwd, prompt, json = false, yes = false, plan = false, write = (s) => process.stdout.write(s) }) {
  const ui = new Headless({ cwd, yes });
  const agent = new Agent({ cwd, ui });
  if (plan) ui.mode = 'plan';
  const started = Date.now();
  const sent = requestCount();
  let error = null;
  try {
    await agent.bootstrap();
    agent.startMcp(); // add-on tools join once ready; the first request does not wait
    await agent.turn(prompt);
  } catch (err) {
    error = err;
    ui.error(err);
  } finally {
    stopServers();
    await agent.mcpStarting?.catch(() => {}); // an add-on still starting must not outlive the run
    agent.mcp?.close();
    await closeBrowser().catch(() => {});
    await agent.settled?.().catch(() => {});
  }

  const ok = !error && !agent.endedSilently;
  if (json) {
    write(`${JSON.stringify({
      ok,
      answer: ui.answer,
      files: [...(agent.touched ?? [])],
      steps: agent.stats.steps,
      requests: requestCount() - sent,
      ms: Date.now() - started,
      error: error ? (error.failed ?? error.message ?? String(error)) : null,
    })}\n`);
  } else if (ui.answer) {
    write(`${ui.answer}\n`);
  }
  return ok ? 0 : 1;
}
