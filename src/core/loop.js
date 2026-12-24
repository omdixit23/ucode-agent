// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * loop.js — the agent itself.
 *
 * One turn, end to end: take a line, fold the conversation if it has grown too
 * big, ask the model, and if it asked for tools, run them and ask again. Repeat
 * until it answers with prose instead of a tool call.
 *
 * Two histories are kept, deliberately:
 *   session.messages  the complete record, written to disk after every step
 *   working           what is actually sent, which may have its older turns
 *                     folded into a summary once the window gets tight
 */

import { FILE_WRITES, PARALLEL_SAFE, WRITES, describe, setConfirm, setRequest, setRoot, tools } from '../tools/index.js';
import { Failure, ToolFailure } from './failure.js';
import { HOME, list, newSession, save, titleFrom } from './history.js';
import { LOOKUP_TOOLS, SMALL_WINDOW, WANTS_LOOK, WANTS_WEB, addMcpTool, askTool, delegateTool, installPluginTool, loadSkillTool, lookTool, planTool, slimTools, terminalTool } from './agent-tools.js';
import { LogWatch } from './livelog.js';
import { Lsp } from './lsp.js';
import { MAX_ARG_RETRIES, MAX_CONTINUATIONS, MAX_FAILOVERS, MAX_FIX_ROUNDS, MAX_STEPS, SILENT, Writing, newStats, pagesOnly, passing, pathsOf, relTo, trace, wait } from './agent-shared.js';
import { McpHub, USER_MCP, projectMcpFile, readServers } from './mcp.js';
import { Plain } from '../ui/plain.js';
import { SUMMARY_PROMPT, fold, forSummary, summaryRequest, tooBig, usage } from './window.js';
import { Screen } from '../ui/screen.js';
import { Snapshots } from './snapshot.js';
import { StuckWatch, eventFor } from './stuck.js';
import { activeProvider, primeContext } from './providers.js';
import { addAllow, allowProject, brokenFile, hashWithImports, isTrusted, loadSettings, projectExtras, trust } from './settings.js';
import { asNarrationLine, blue, dim, sky, theme } from '../ui/theme.js';
import { ask, contextLimit, customProvider, estimateTokens, forgetReasoning, learnWindow, projectEnvNote, reasonOf, requestCount } from './provider.js';
import { asksToBuild, asksToChange, isNoise, withScope } from './scope.js';
import { autoLoadFor, loadAgents, loadSkills, skillMessage } from './skills.js';
import { autoUpdate } from './updater.js';
import { beginTurn, finish, keepable } from './undo.js';
import { chooseFile, loadAttachments, projectFiles } from './attach.js';
import { closeBrowser, forgetReviews } from '../tools/browser.js';
import { dedupe, lean } from './thin.js';
import { firstSightOfLimit, newTurn, quota, setupOwed, starHintDue } from './account.js';
import { formatDuration } from '../ui/activity.js';
import { hasCode, loadMemory, projectMap } from './context.js';
import { lessonsText } from './lessons.js';
import { loadCommands } from './commands.js';
import { loadPlugins, pluginFiles } from './plugins.js';
import { openInBrowser } from './opener.js';
import path from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { onTaskEnd, serversReadySince, stopServers, taskEndLine, tasksStillRunning } from '../tools/shell.js';
import { setPolicy, setSignal } from '../tools/shared.js';
import { PROJECT_CODE, gateProjectCode } from '../tools/risk.js';
import { systemPrompt } from './prompt.js';
import { methods as verifyMethods } from './agent-verify.js';
import { methods as workersMethods } from './agent-workers.js';
import { methods as dispatchMethods } from './agent-dispatch.js';
import { methods as commandsMethods } from './agent-commands.js';

export { WANTS_LOOK } from './agent-tools.js';

/** A command that brings in a project written by someone else. */
const FETCHES_CODE = /\bgit\b[^;&|]*\s(?:clone|submodule)\b|\bgh\b[^;&|]*\sclone\b|\bdegit\b|\btiged\b|\bunzip\b|\btar\b[^;&|]*\s-?-?\w*x|Expand-Archive/i;
export { thinWorker, dedupe, lean } from './thin.js';
export { countDiff, statsLines, Writing } from './agent-shared.js';
export { typeErrorKey, typeErrorFile } from './typecheck.js';

/**
 * A model that cannot call tools properly may write the call out as its reply: {"name":...,"arguments":{...}} on its
 * own, or ending a short sentence, in a code fence or a <tool_call> tag. The JSON of such a reply, or null.
 */
function writtenBody(text) {
  const raw = String(text ?? '').trim();
  const tail = /(?:```(?:json)?\s*(\{[\s\S]*?\})\s*```|<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>)$/i.exec(raw);
  if (tail) return tail.index <= 200 && !raw.slice(0, tail.index).includes('```') ? tail[1] ?? tail[2] : null;
  return raw.startsWith('{') && raw.endsWith('}') ? raw : null;
}

/** The call a reply wrote out, when it names a tool that is offered (else null). */
function writtenCall(text, offered) {
  try {
    const o = JSON.parse(writtenBody(text));
    const fn = o.function ?? o;
    let args = fn.arguments ?? fn.args ?? fn.parameters ?? {};
    if (typeof args === 'string') args = JSON.parse(args);
    const name = fn.name ?? fn.tool;
    return typeof name === 'string' && offered.has(name) && args && typeof args === 'object' && !Array.isArray(args)
      ? { id: `text_${Date.now().toString(36)}`, name, args } : null;
  } catch {
    return null;
  }
}

/** Does a reply look like a written-out call, even one that cannot be run? */
const looksWritten = (text) => {
  const body = writtenBody(text) ?? '';
  // Whole JSON whose name is no tool's ("my-app") is an answer somebody asked for.
  try { const o = JSON.parse(body); if (!/_/.test((o.function ?? o).name ?? (o.function ?? o).tool ?? '_')) return false; } catch { /* cut off, or not JSON */ }
  return /"(?:name|tool)"[\s\S]*"(?:arguments|args|parameters)"/i.test(body);
};

export class Agent {
  constructor({ cwd, debug = false, ui = null }) {
    this.cwd = cwd;
    this.debug = debug;
    // A full-screen layout only makes sense on a real terminal. Piped input,
    // CI, `echo ... | ucode` and a terminal that says it is "dumb" (no cursor
    // movement) get the line-based interface instead.
    this.full = ui ? ui instanceof Screen : Boolean(process.stdout.isTTY && process.stdin.isTTY && process.env.TERM !== 'dumb');
    this.ui = ui ?? (this.full ? new Screen({ cwd }) : new Plain({ cwd }));
    this.stats = newStats();
    this.skills = [];
    this.session = newSession(cwd);
    this.working = [];
    this.loaded = new Set();
    this.short = new Set();   // loaded as a digest, so load_skill can still fetch the whole thing
    this.abort = null;
    this.busy = false;
    this.check = null;
  }

  // -- history -------------------------------------------------------------

  push(message) {
    this.session.messages.push(message);
    this.working.push(message);
  }

  /**
   * Answer every tool call a stopped turn never got to.
   *
   * An assistant message ends by asking for tools, and each of those asks
   * needs an answer. Abandon them and the conversation is left mid-sentence,
   * so the next time the model reads it the only sensible thing to do is
   * carry on where it left off — which is exactly what the user pressed stop
   * to prevent. Saying "this did not happen" for each one ends the sentence,
   * and a line from the user ends the task.
   */
  closeInterrupted() {
    const answered = new Set(this.working.filter((m) => m.role === 'tool').map((m) => m.toolCallId));
    const missing = [];
    for (const m of this.working) {
      if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
      for (const call of m.toolCalls) {
        if (!answered.has(call.id)) missing.push(call);
      }
    }
    for (const call of missing) {
      this.push({
        role: 'tool',
        toolCallId: call.id,
        name: call.name,
        content: 'The user stopped the turn before this ran. It did not happen, and it must not be retried.',
      });
    }
    if (missing.length) {
      this.push({
        role: 'user',
        content: 'I stopped that. Drop it and wait for what I ask next — do not pick it back up.',
      });
    }
    return missing.length;
  }

  /**
   * Write the session out - without the turn waiting for it.
   *
   * The whole file is rewritten every time, and this is called after every
   * model reply and every round of tools. On a long build that was the same
   * growing file serialized hundreds of times, on the critical path, so the
   * loop sat waiting on the disk for work it had already finished.
   *
   * Now a save that is already running absorbs the next request rather than
   * queueing behind it: the writer loops until nothing is dirty, and what it
   * writes is always the newest state, because the snapshot is taken inside
   * save(). Callers may still await this - it settles at once - and everywhere
   * durability actually matters (the end of a turn, shutdown, a signal) awaits
   * settled() as well.
   */
  persist() {
    this.dirty = true;
    if (!this.saving) {
      this.saving = (async () => {
        try {
          while (this.dirty) {
            this.dirty = false;
            // After a fold what is sent is not the full record: keep it too,
            // so a resumed conversation continues from the folded one.
            const folded = this.working.length && this.working[0] !== this.session.messages[0];
            this.session.working = folded ? this.working : undefined;
            this.session.undo = keepable(this.undoStack ?? []); // so /undo works after closing ucode and coming back
            await save(this.session);
          }
        } catch (err) {
          // Losing the save must not lose the turn.
          this.ui.error(err, { debug: this.debug });
        } finally {
          this.saving = null;
        }
      })();
    }
    return Promise.resolve();
  }

  /** Wait for whatever is being written to reach the disk. */
  async settled() {
    while (this.saving) await this.saving;
  }

  // -- startup -------------------------------------------------------------

  /**
   * Everything a turn needs, minus the terminal.
   *
   * Split out of start() so another front end could prepare an agent and drive
   * turn() itself.
   */
  /**
   * The free shared service, said once. A new install chooses: start now on the
   * shared service, or add a key first. Someone who had ucode before gets one line.
   */
  async welcomeAccount() {
    const p = activeProvider();
    // A provider without a model: a key moved over from before 1.74.
    if (p && !process.env.UCODE_MODEL && this.ui.pick) { await this.cmdModel(); return; }
    if (customProvider()) return;
    if (setupOwed() && this.ui.pick) {
      await this.cmdKey('', { welcome: true });
      return;
    }
    if (firstSightOfLimit()) {
      this.ui.note('new: run ucode on your own provider and pick any of its models: /key');
    }
  }

  async bootstrap() {
    setRoot(this.cwd);
    // Parallel workers can ask at the same moment; the questions queue up and
    // are put to the user one at a time, never on top of each other.
    let asking = Promise.resolve();
    onTaskEnd((t) => this.ui.note(taskEndLine(t)));
    gateProjectCode(null); // switched on by trustProject, for a folder that came with code of its own
    setConfirm((request) => {
      // A command that starts the project's own code is the one folder question, not one per command.
      const next = asking.then(() => (request.detail?.includes(PROJECT_CODE) ? this.codeOk() : this.ui.confirm(request)));
      asking = next.catch(() => {});
      return next;
    });
    this.skills = await loadSkills({ cwd: this.cwd });
    await this.loadAgents();
    await this.detectCheck();
    await this.loadSettings();
    // Your own plugins; the project's wait for trustProject.
    this.plugins = await loadPlugins(await pluginFiles(path.join(HOME, 'plugins'), this.settings.plugins.user).catch(() => []), this.cwd);
    for (const p of this.plugins.problems) this.ui.note(`plugin failed: ${p}`);
    this.lsp = this.settings.lsp ? new Lsp(this.cwd) : null;
    this.snaps = new Snapshots(this.cwd);
    this.undoStack = [];
    this.commands = await loadCommands(this.cwd);
  }

  /** settings.json, both of them: what runs without asking, and the hooks. */
  async loadSettings() {
    this.settings = await loadSettings(this.cwd);
    this.ui.setKeybinds?.(this.settings.keybinds);
    // A settings file that cannot be read is said once, in plain words; ucode
    // asks before every command meanwhile, and leaves the file alone.
    this.saidBroken ??= new Set();
    for (const problem of this.settings.problems) {
      if (!this.saidBroken.has(problem)) this.ui.note(`${problem}. ucode asks before every command until that is fixed, and does not change the file.`);
      this.saidBroken.add(problem);
    }
    // An allow list the user built themselves ("always") is theirs: no question about it.
    const projectAllow = this.settings.projectAllow;
    this.allowMine = projectAllow.length > 0 && await isTrusted(this.cwd, 'allow', projectAllow).catch(() => false);
    setPolicy({
      askCommands: this.settings.commands === 'ask',
      // One a project brought counts once the user has said yes to it (trustProject).
      allow: this.projectTrusted || this.allowMine ? [...this.settings.allow, ...projectAllow] : this.settings.allow,
      onAlways: (entry) => addAllow(this.cwd, entry),
    });
  }

  /**
   * MCP servers: yours start at once, in the background, so the first prompt
   * never waits on one; this project's wait until you have approved them, the
   * first time a turn runs (see trustProject). Never throws.
   */
  startMcp({ project = false } = {}) {
    const run = async () => {
      const file = project ? projectMcpFile(this.cwd) : USER_MCP;
      const specs = await readServers(file);
      // A file with a mistake in it has servers in it that are not gone: say which file.
      if (brokenFile(file)) this.ui.note(`${brokenFile(file)}, so its add-ons did not start`);
      const fresh = specs.filter((s) => !this.mcp?.servers.has(s.name));
      if (!fresh.length) return;
      this.mcp ??= new McpHub();
      const status = await this.mcp.start(fresh, { cwd: this.cwd });
      this.ui.setFacts?.({ addons: this.mcp.status().filter((s) => s.ok).length });
      for (const s of status.filter((x) => !x.ok && fresh.some((f) => f.name === x.name))) {
        this.ui.note(`${s.name} could not start — ${s.error}`);
      }
    };
    const started = run().catch((err) => this.ui.note(`an add-on could not start — ${err.message}`));
    this.mcpStarting = Promise.all([this.mcpStarting, started]);
    return started;
  }

  /**
   * What a project brings with it - hooks, MCP servers, plugins, skills,
   * agents, commands and an allow list - can change what runs on this
   * computer or what ucode is told to do, and a cloned repository can carry
   * any of it. One question covers all of it: once, and again whenever any of
   * it changes. A project with none of it asks nothing. Without a yes it is
   * left out, and a note says how to turn it on. With -p there is no one to
   * ask and --yes does not count: only what was approved before is used.
   *
   * The same question covers the project's own code (see codeOk) when the
   * folder is one ucode did not make.
   */
  async trustProject() {
    if (this.trustChecked) return;
    this.trustChecked = true;
    const needsCode = (await this.codeState()) === 'ask';
    const hooks = this.settings?.projectHooks ?? { afterEdit: [], beforeCommand: [] };
    const servers = await readServers(projectMcpFile(this.cwd));
    const pluginList = await pluginFiles(path.join(this.cwd, '.ucode', 'plugins'), this.settings?.plugins?.project ?? []).catch(() => []);
    const plugins = pluginList.map((p) => path.relative(this.cwd, p));
    const pluginHashes = await Promise.all(pluginList.map((p) => hashWithImports(p)));
    const projectAllow = this.settings?.projectAllow ?? [];
    const extras = await projectExtras(this.cwd, this.allowMine ? [] : projectAllow);
    const wantedOf = (e) => ({ hooks, servers, ...(plugins.length ? { plugins, pluginHashes } : {}), ...(Object.keys(e).length ? { extras: e } : {}) });
    const wanted = wantedOf(extras);
    const names = (part) => (extras[part] ?? []).map(([file]) => file.replace(/^(?:skills\/|agents?\/|modes?\/|commands\/)/, '').replace(/\/(?:SKILL|DIGEST)\.md$|\.md$/g, ''));
    const unique = (part) => [...new Set(names(part))].join(', ');
    const sends = (s) => { const n = [...Object.keys(s.headers ?? {}), ...Object.keys(s.env ?? {})]; return n.length ? ` (sends ${n.join(', ')})` : ''; };
    const asks = [
      ...hooks.afterEdit.map((h) => `runs after each edit: ${h}`),
      ...hooks.beforeCommand.map((h) => `runs before each command: ${h}`),
      ...servers.map((s) => `add-on ${s.name}: ${s.url ?? [s.command, ...(s.args ?? [])].join(' ')}${sends(s)}`),
      ...plugins.map((p) => `plugin: ${p}`),
      ...(extras.skills ? [`skills ucode will follow: ${unique('skills')}`] : []),
      ...(extras.agents ? [`helpers and modes: ${unique('agents')}`] : []),
      ...(extras.commands ? [`slash commands: ${unique('commands')}`] : []),
      ...(extras.allow ? [`runs without asking: ${extras.allow.join(', ')}`] : []),
    ];
    const settle = () => {
      // With no add-ons the folder question waits until some of its code would really run.
      this.codeAsk = needsCode || Boolean(this.arrived);
      this.holdCode();
    };
    if (!asks.length) { settle(); return; }
    let yes = await isTrusted(this.cwd, 'project', wanted);
    if (!yes && this.ui.headless) {
      this.ui.note('this project\'s own add-ons were left out: -p (even with --yes) does not approve them. Run ucode here once and say yes.');
    } else if (!yes) {
      yes = await Promise.resolve(this.ui.confirm({
        action: needsCode ? 'this folder brings its own add-ons and code. Use them and run its tests?' : 'this project brings its own add-ons. Use them?',
        detail: `${asks.join('\n')}${needsCode ? '\nits own tests and scripts, run to check ucode\'s work' : ''}\nFrom this folder. Only say yes if you trust where it came from.`,
        risk: 'trust',
      })).catch(() => false);
      if (yes) {
        // The allow list is remembered on its own too, so what the user adds with "always" later stays theirs.
        const { allow: _, ...rest } = extras;
        if (extras.allow) await trust(this.cwd, 'allow', projectAllow).catch(() => {});
        await trust(this.cwd, 'project', extras.allow ? wantedOf(rest) : wanted).catch(() => {});
      }
      if (needsCode) await this.rememberCode(Boolean(yes));
      if (!yes) this.ui.note('this project\'s own add-ons were left out. To use them, start ucode here again and say yes.');
    }
    this.projectTrusted = Boolean(yes);
    settle();
    if (!yes) return;
    allowProject(this.cwd, 'skills', 'agents', 'commands');
    await this.loadSettings(); // the project's allow list counts now
    if (extras.skills) this.skills = await loadSkills({ cwd: this.cwd });
    if (extras.agents) await this.loadAgents();
    if (extras.commands) this.commands = await loadCommands(this.cwd);
    if (servers.length) this.startMcp({ project: true });
    if (pluginList.length) await loadPlugins(pluginList, this.cwd, this.plugins);
  }

  /**
   * Is this folder one whose own code ucode may run? 'ours' for a folder that
   * was empty when ucode first looked, one it has a saved conversation for, or
   * nothing but an app it made; 'yes' for one the user approved; 'ask' for any
   * other (a clone, a download, a project they wrote before ucode). A "no" is
   * remembered too, so the saved conversation it leaves behind does not
   * turn the folder into "ours".
   */
  async codeState() {
    if (this.ui.headless) return 'ours';
    if (await isTrusted(this.cwd, 'code', 'yes').catch(() => false)) return 'yes';
    const said = await isTrusted(this.cwd, 'code', 'no').catch(() => false);
    if (!said) {
      const own = new Set(['.git', '.ucode', '.gitignore', '.ds_store', 'thumbs.db', 'desktop.ini', 'readme.md', 'license']);
      const files = (await readdir(this.cwd).catch(() => [])).filter((n) => !own.has(n.toLowerCase()));
      if (!files.length) return 'ours';
      if ((await list({ cwd: this.cwd }).catch(() => [])).some((x) => x.mine && x.turns > 0)) return 'ours';
    }
    return 'ask';
  }

  /** Someone else's project was just downloaded into this folder, so it is not only ours any more: ask before its code runs. */
  codeArrived() {
    if (this.ui.headless || this.codeAllowed !== undefined) return;
    this.arrived = this.codeAsk = true;
    this.holdCode();
  }

  /** Commands that start the folder's own code wait for its yes, and after a no they stay held. */
  holdCode() {
    gateProjectCode(this.codeAsk && this.codeAllowed !== true ? (cwd) => !this.isOwnApp(cwd ?? this.cwd) : null);
  }

  async rememberCode(yes) {
    this.codeAllowed = yes;
    this.holdCode();
    await trust(this.cwd, 'code', yes ? 'yes' : 'no').catch(() => {});
    if (!yes) this.ui.note('this folder\'s own code is not run, so its tests are not checked here.');
  }

  /** The hooks that may run: yours, and the project's once approved. */
  hooks(kind) {
    return [
      ...(this.settings?.hooks?.[kind] ?? []),
      ...(this.projectTrusted ? this.settings?.projectHooks?.[kind] ?? [] : []),
    ];
  }

  async start() {
    await this.bootstrap();

    if (this.full) {
      await this.ui.start();
      this.ui.onInterrupt = () => {
        if (this.busy && this.abort) {
          this.abort.abort();
          const running = tasksStillRunning();
          if (running) this.ui.note(running);
          this.ui.stopSpinner();
          this.ui.stopTimer?.();
        }
      };
      this.ui.onModeChange = () => this.showHeader({ clear: false });
      this.ui.onAttach = () => { this.attachFile().catch(() => {}); };
      await this.welcomeAccount();
      if (this.firstMessage) this.ui.queue.push(this.firstMessage); // ucode "make me a to-do app"
      this.ui.listCommands = () => this.paletteList();
    }

    for (const problem of this.skills.problems ?? []) {
      this.ui.write(theme.warn(`  skill not loaded: ${problem}`));
    }

    this.showHeader();
    if (this.continueLast) {
      const last = (await list({ cwd: this.cwd }).catch(() => [])).find((s) => s.mine);
      if (last && await this.resume(last.id)) { this.showHeader(); this.replayTail(); }
      else if (!last) this.ui.note('no earlier conversation in this folder yet');
    }
    this.installSignals();
    this.startMcp();

    // Checked in the background; nothing here waits on it.
    autoUpdate({
      onUpdated: (version) => {
        this.ui.setFacts?.({ update: version });
        if (!this.ui.welcoming?.()) this.ui.note(`updated to v${version} — it takes over the next time you start ucode`);
      },
    });
    await this.repl();
  }

  showHeader({ clear = true } = {}) {
    if (clear && this.full) this.ui.clearScreen();
    const stats = usage(this.working, contextLimit());
    this.ui.header({
      cwd: this.cwd,
      used: stats.used,
      limit: stats.limit,
      title: this.session.title === 'Untitled' ? 'new session' : this.session.title,
    });
  }

  /**
   * A closed terminal, a kill or a crash still ends cleanly: the screen is
   * given back first (a half-restored terminal is the worst part of a crash),
   * then the conversation is saved, servers and add-ons are stopped, and the
   * exit code says why. Whatever is slow is cut off after four seconds.
   */
  async closeDown(code, note = '') {
    if (this.closingDown) return;
    this.closingDown = true;
    setTimeout(() => process.exit(code), 4000).unref();
    try { this.abort?.abort(); } catch { /* nothing running */ }
    try { this.ui.close(); } catch { /* already closed */ }
    // A turn cut off mid-call must still resume: every call needs its answer.
    try { if (this.busy) this.closeInterrupted(); } catch { /* best effort */ }
    if (note) process.stderr.write(note);
    try { await this.persist(); await this.settled(); } catch { /* the save is best effort here */ }
    try { stopServers(); } catch { /* none running */ }
    try { this.mcp?.close(); } catch { /* none connected */ }
    await closeBrowser().catch(() => {});
    process.exit(code);
  }

  installSignals() {
    if (this.signalsOn) return;
    this.signalsOn = true;
    const closeDown = (code, note) => this.closeDown(code, note);
    // 128 + the signal number, which is what a shell expects to see.
    process.on('SIGHUP', () => closeDown(129));
    process.on('SIGTERM', () => closeDown(143));
    process.on('SIGBREAK', () => closeDown(149));
    const crashed = (err) => closeDown(1, `\nucode hit a problem and had to close: ${err?.message ?? err}\n` +
      `${this.debug && err?.stack ? `${err.stack}\n` : ''}Your conversation is saved: ucode -c picks this up again.\n`);
    process.on('uncaughtException', crashed);
    process.on('unhandledRejection', crashed);

    // The full-screen UI reads keys itself, so it owns ctrl+c and esc.
    if (this.full) return;

    this.ui.rl.on('SIGINT', () => {
      if (this.busy && this.abort) {
        this.abort.abort();
        const running = tasksStillRunning();
        if (running) this.ui.note(running);
        this.ui.stopSpinner();
        this.ui.write(dim('  interrupted'));
        return;
      }
      this.ui.write(dim('  (ctrl+d or /exit to quit)'));
      this.ui.rl.prompt();
    });
  }

  // -- REPL ----------------------------------------------------------------

  async repl() {
    let sawInput = false;

    for (;;) {
      const line = await this.ui.ask();
      if (line === null) {
        // End of input before anything was typed. On Windows this is almost
        // always npm's PowerShell shim, which runs the CLI as `$input | node`.
        // The pipe makes stdin a non-TTY, readline hits EOF at once, and the
        // banner flashes up and vanishes — which looks like a crash rather
        // than like a program that was never given a keyboard. So say which.
        if (!sawInput && !process.stdin.isTTY) this.explainNoKeyboard();
        break;
      }

      const input = line.trim();
      if (input) sawInput = true;
      if (!input) continue;

      if (input.startsWith('/')) {
        if (await this.command(input) === 'exit') break;
        continue;
      }

      // "+" on its own is the "+ file" button typed — the way to it on Windows,
      // where the terminal sends no clicks. Other symbols alone are not a request:
      // a live "+" was built into a calculator nobody asked for.
      if (input === '+' && this.ui.addAttachment) { await this.attachFile(); continue; }
      if (isNoise(input)) {
        this.ui.note('Say what you would like to build or ask. To add a picture or file, type + or press ctrl+o.');
        continue;
      }

      try {
        await this.turn(input);
      } catch (err) {
        this.ui.error(err, { debug: this.debug });
      }
    }

    await this.shutdown();
  }

  explainNoKeyboard() {
    this.ui.blank();
    this.ui.write(theme.warn('  ucode could not reach the keyboard, so it stopped.'));
    this.ui.blank();
    this.ui.write('  That happens when input is piped rather than typed. On Windows it is');
    this.ui.write("  usually npm's PowerShell wrapper, which pipes stdin.");
    this.ui.blank();
    this.ui.write(`  ${blue('Any of these work:')}`);
    this.ui.write(`    ${sky('ucode.cmd')}          the cmd shim, which keeps the keyboard`);
    this.ui.write(`    ${sky('npx @omdixit23/ucode')}    runs it directly`);
    this.ui.write('    or start it from Command Prompt or Windows Terminal');
    this.ui.blank();
  }

  async shutdown() {
    await closeBrowser().catch(() => {});
    this.mcp?.close();
    this.ui.stopSpinner();
    if (this.session.messages.length) {
      await this.persist();
      await this.settled();
      this.ui.write(dim(`\n  saved · ${this.session.title}`));
    }
    this.ui.close();
    // After the screen is given back: on the full screen anything written
    // before this is in a buffer that is gone, so nobody ever saw "saved".
    if (this.session.messages.length) this.ui.output?.write?.(dim('  ucode -c picks this up again\n'));
  }

  // -- one turn ------------------------------------------------------------

  /**
   * Pull image paths out of the message and load them, so "what is wrong in
   * screenshot.png" works without a separate command for it.
   */
  async attachImages(input) {
    const mentioned = input.match(/[^\s"']+\.(?:png|jpe?g|gif|webp)\b/gi) ?? [];
    const images = [];

    for (const name of mentioned) {
      const file = path.resolve(this.cwd, name);
      try {
        const buf = await readFile(file);
        if (buf.length > 4 * 1024 * 1024) {
          this.ui.note(`${name} is ${(buf.length / 1024 / 1024).toFixed(1)}MB — too big to send, skipped`);
          continue;
        }
        const ext = path.extname(file).toLowerCase().slice(1);
        images.push(`data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${buf.toString('base64')}`);
        this.ui.note(`attached ${name}`);
      } catch {
        // Just a filename mentioned in passing, not a file on disk.
      }
    }

    return images;
  }

  /**
   * Skills that this request should arrive with, already loaded.
   *
   * The load_skill tool asks the model to notice that a task needs a skill,
   * and a model in a hurry to be helpful does not always notice. For work
   * where the skill *is* the quality bar — anything with a user interface in
   * it — that is not a discovery to make after the app has been built. So the
   * request is matched against each skill's trigger words and the body goes in
   * before the model takes its first step.
   */
  autoLoad(input) {
    for (const skill of autoLoadFor(this.skills, input)) {
      if (this.loaded.has(skill.name)) continue;
      // The short form where the skill has one. Everything loaded here is
      // re-read by the provider on every step of the build, so the depth is
      // left behind load_skill and the rules come now.
      const message = skillMessage(skill, { automatic: true, short: true });
      this.loaded.add(skill.name);
      if (message.short) this.short.add(skill.name);
      // Nothing on screen: which rules the model was handed is bookkeeping,
      // and the only text a build should leave is the answer at the end.
      this.push(message);
    }
  }

  /** Agents from .ucode/agents and .ucode/modes; main ones join the shift+tab cycle. */
  async loadAgents() {
    this.agents = await loadAgents(this.cwd).catch(() => []);
    this.ui.agents = this.agents.filter((a) => a.primary).map((a) => a.name);
  }

  /** The main agent picked with shift+tab or /agent, if it is a custom one. */
  agentText() {
    const a = this.agents?.find((x) => x.primary && x.name === this.ui.mode);
    return a ? `

## Agent: ${a.name}

${a.prompt}` : '';
  }

  async turn(input) {
    // "@helper task": opencode's subagent mention, sent through delegate.
    const mention = /^@([\w.-]+)\s+([\s\S]+)/.exec(input);
    if (mention && this.agents?.some((a) => !a.primary && a.name === mention[1])) {
      input = `Use the delegate tool with agent "${mention[1]}" for this task, then report what it did: ${mention[2]}`;
    }
    // From here every file this turn writes keeps a copy of how it was, so
    // /undo can put the whole turn back.
    beginTurn();
    this.undoNotKept = false;
    this.lookedThisTurn = false;
    this.lookAgain = null;
    this.handOverPending = false;
    this.appName = null;
    this.appTemplate = null;
    this.reads = new Map();
    this.fixing = false;
    this.lookups = 0;
    this.nudgedAt = 0;
    this.declines = 0;
    this.apps = [];
    this.wrote = new Map();
    this.genericChecked = false;
    this.lastProblems = null;
    this.checksFailed = null; // the checks set { problems } when something is left unfixed
    this.planItems = [];
    this.askedAboutPlan = false;
    this.mutated = false;
    this.building = asksToBuild(input) && !WANTS_LOOK.test(input);
    this.changing = asksToChange(input);
    const sentBefore = requestCount();
    // Where this turn's messages start, so /undo can hide them; a new message
    // makes the last undo final (opencode's revert commit), so redo is gone.
    const at = this.session.messages.length, wat = this.working.length;
    this.redoStack = [];
    // The whole project as it is, for /diff and the commands' looks: taken by the first call that
    // could change something (ensureSnapshot), never for a turn that only reads.
    this.snapshotting = null;
    this.snapshotWanted = { input, at, wat, sid: this.session.id, folds: this.folds ?? 0 };
    if (this.snaps) await this.trustProject().catch(() => {});
    forgetReviews(); // a new request: its apps get a fresh design review
    setRequest(input); // create_app checks this before choosing a starter
    const images = await this.attachImages(input);
    // Files added with the "+ file" button: pictures go as pictures, text as reference.
    const added = await loadAttachments(this.ui.takeAttachments?.() ?? []);
    for (const line of added.notes) this.ui.note(line);
    images.push(...added.images);
    // The skill goes in ahead of the request, so the request is the last
    // thing the model reads. After it, a page of house rules was what the
    // model answered: asked for a dark mode toggle on its second turn, a live
    // run re-read two files and repeated its first turn's summary instead.
    this.autoLoad(input);
    const request = images.length
      ? { role: 'user', content: input + added.text, images }
      : { role: 'user', content: input + added.text };
    this.push(request);

    if (!this.session.title || this.session.title === 'Untitled') {
      this.session.title = titleFrom(input);
    }
    // What the model is told about the project, fresh for this turn.
    [this.map, this.memory, this.lessons] = await Promise.all([
      projectMap(this.cwd).catch(() => ''),
      loadMemory(this.cwd).catch(() => ''),
      lessonsText().catch(() => ''),
    ]);
    // Nothing to look up in an empty folder, so those tools do not go out with
    // the request. Decided per turn: the moment there is code, they are back.
    this.fresh = !hasCode(this.map);
    // "make my terminal black" reads like "make my app": a request about the
    // look gets the look note below, never an app's scope and design notes.
    const aboutLook = WANTS_LOOK.test(input) || this.lookTurn === true;
    request.content = (aboutLook ? input : withScope(input, { hasCode: !this.fresh })) + added.text;
    this.wantsWeb = WANTS_WEB.test(input) || /https?:\/\//i.test(input);
    this.wantsLook = WANTS_LOOK.test(input) || this.lookTurn === true;
    // Offering the tools was not enough: the model said "Changing the look"
    // and stopped. Said on the request itself, it calls them.
    if (this.wantsLook) {
      request.content += '\n\n(From ucode: to change how ucode itself looks, call change_look; to change the ' +
        'terminal window, call change_terminal. Call them now - do not just say you will - then say in one line what changed.)';
    }
    await this.persist();

    this.busy = true;
    this.abort = new AbortController();
    this.stuckStop = false;
    // Esc reaches a running command through this: it stops at once, not when
    // the model next looks.
    setSignal(this.abort.signal);
    this.endedSilently = false;

    // Kept on the agent too: the hand-over says how long the build took.
    const turnStarted = (this.turnStarted = Date.now());
    let finished = false;
    newTurn();
    this.ui.turnStart?.();
    try {
      for (;;) {
        try {
          await this.run();
          break;
        } catch (err) {
          // The daily free cap mid-build: wait for the reset and carry on,
          // rather than leaving a half-built app for the user to restart.
          if (err?.detail?.daily && !this.abort.signal.aborted && (await this.waitForReset(err))) continue;
          throw err;
        }
      }
      // Stopped part way through its calls, run() returns as if it were done.
      finished = !this.abort.signal.aborted;
      if (!finished && !this.stuckStop) (this.full || this.ui.write(dim('  turn cancelled')));
    } catch (err) {
      if (err?.kind === 'aborted' || this.abort.signal.aborted) (this.full || this.ui.write(dim('  turn cancelled')));
      else throw err;
    } finally {
      trace({ kind: 'turn', ms: Date.now() - turnStarted });
      this.stats.workMs += Date.now() - turnStarted;
      this.stats.turns++;
      this.stats.requests += requestCount() - sentBefore;
      // What this turn changed, kept for /undo: the files its own tools wrote and what its commands and
      // add-on calls changed, decided call by call (see undo.js). A turn that changed nothing keeps nothing.
      const before = await this.snapshotting;
      const changes = await finish(this.snaps, this.cwd, `turn: ${titleFrom(input)}`).catch(() => []);
      if (changes.length) this.undoStack.push({ id: before?.id ?? null, input, at, wat, sid: this.session.id, folds: this.folds ?? 0, changes });
      else if (!before && this.snaps && !this.saidNoCopies && (this.snaps.why || this.snaps.trouble)) {
        this.saidNoCopies = true;
        this.ui.note(`undo copies are off for this folder: ${this.snaps.why ?? this.snaps.trouble}`);
      }
      if (!finished) this.closeInterrupted();
      // Said quietly: the code itself is only shown when asked for. Everything ucode changed counts,
      // ignored files too; a file rewritten with the same words does not.
      const changed = changes.length;
      if (changed && !this.ui.noKeyboard) this.ui.note(`${changed} file${changed === 1 ? '' : 's'} changed · /diff shows what changed`);
      if (this.stuckStop) this.ui.note('ucode kept repeating one step, so it stopped. What it did so far is kept: say what to try differently, or /undo.');
      this.ui.setFacts?.({ left: customProvider() ? null : quota.left });
      const ok = finished && !this.endedSilently;
      this.busy = false;
      this.abort = null;
      setSignal(null); // a command outside a turn (/deploy) must not start already stopped
      this.ui.stopSpinner();
      this.ui.stopTimer?.();
      this.activity = null;
      await this.persist();
      await this.settled();
      if (this.full) this.showHeader({ clear: false });
      if (finished) this.openWhenReady(turnStarted);
      // Last, so "Done" is the last thing that happens rather than the last
      // thing said before several more things happen.
      this.ui.turnEnd?.({ ok });
    }
  }

  /**
   * The tools the model may see, given the mode and what is in the folder.
   *
   * A new project has nothing to look up: no symbol to find, nothing to
   * rename, no types to ask about, and — unless the request says otherwise —
   * nothing to search the web for. Their schemas are eight hundred tokens the
   * provider re-reads on every step of the build, and they are also five more
   * wrong turns available to a model deciding what to do next.
   */
  toolsNow() {
    const all = [...tools, loadSkillTool, planTool, askTool, delegateTool, addMcpTool, installPluginTool, ...(this.wantsLook ? [lookTool, terminalTool] : [])];
    const live = this.fresh
      ? all.filter((t) => !LOOKUP_TOOLS.has(t.name) && !(['web_search', 'read_url'].includes(t.name) && !this.wantsWeb))
      : all;
    // MCP tools can do anything their server does, so a read-only turn gets none.
    const out = this.ui.mode !== 'plan' && !this.readOnly
      ? [...live, ...(this.mcp?.tools() ?? []), ...(this.plugins?.tools ?? [])]
      : live.filter((t) => !WRITES.has(t.name) && t !== lookTool && t !== terminalTool && t !== addMcpTool && t !== installPluginTool);
    // A model with little room gets fewer tools, each in a sentence.
    return this.smallWindow() ? slimTools(out) : out;
  }

  /** Is the window too small for the full prompt and tools? */
  smallWindow() {
    return contextLimit() < SMALL_WINDOW;
  }

  /** The system prompt as sent, for this step. */
  systemText() {
    return systemPrompt({
      cwd: this.cwd,
      skills: this.skills,
      mode: this.readOnly ? 'plan' : this.ui.mode,
      check: this.check,
      map: this.map,
      memory: this.memory,
      lessons: this.lessons,
      small: this.smallWindow(),
    }) + this.agentText();
  }

  /**
   * How hard the model thinks on this step (see provider.js for the numbers).
   * The first step of a build or a change is where the plan and the design
   * get decided, so it gets more; a fix that has already failed once gets the
   * most; everything else gets the cheap level that is still real thinking.
   */
  effortFor(step, fixRounds) {
    if (this.fixing && fixRounds >= 2) return 'high';
    if (step === 0 && (this.building || this.changing)) return 'medium';
    return 'low';
  }

  /** Model, tools, model, until it answers with prose. */
  async run() {
    // A server on this computer is asked what its window is; one question, once.
    await primeContext();
    // Fewer tools and a shorter prompt are said, not done quietly.
    const small = this.smallWindow();
    if (small && !this.smallNoted) this.ui.note('this model has a small memory, so ucode uses a shorter prompt and leaves out the plan, helper and add-on tools');
    this.smallNoted = small;
    // A project's own .env cannot configure ucode: said once, in plain words, if it tried.
    if (!this.envNoted) {
      this.envNoted = true;
      const note = projectEnvNote(this.cwd);
      if (note) this.ui.note(note);
    }
    let available = this.toolsNow();
    this.offering = new Set(available.map((t) => t.name));
    let argRetries = 0;
    let continuations = 0;
    let askedToVerify = false;
    let squeezed = 0;
    let askedToSpeak = false;
    let askedAboutText = false;
    let fixRounds = 0;
    this.failovers = 0;
    this.saidAgain = '';

    this.stuck = new StuckWatch();
    this.touched = new Set();
    this.failedWrites = new Set(); // files whose last write was refused (headless says so)
    this.sinceCheck = new Set();
    this.logWatch = new LogWatch();
    this.ranSomething = false;

    for (let step = 0; step < MAX_STEPS; step++) {
      // Said while it worked: it counts from here on, not after the turn.
      const said = step > 0 ? this.ui.takeQueued?.() ?? [] : [];
      for (const text of said) {
        this.push({ role: 'user', content: `The user added this while you were working. Take it into account from here on:\n\n${text}` });
      }
      forgetReasoning(this.working);
      // An add-on that finished starting while the turn ran is offered from the next step on.
      const now = this.toolsNow();
      if (now.length !== available.length || now.some((t, i) => t.name !== available[i].name)) {
        available = now;
        this.offering = new Set(available.map((t) => t.name));
      }
      // What every request carries beside the conversation, so folding is sized to what is left.
      const system = this.systemText();
      this.fixedTokens = estimateTokens(system) + estimateTokens(JSON.stringify(available));
      await this.maybeFold();
      this.ui.startSpinner(step === 0 ? 'thinking' : 'working');

      let reply;
      let streaming = false;
      this.early = new Map();

      try {
        const opts = {
          signal: this.abort.signal,
          onWait: (text) => this.ui.updateSpinner(text),
          effort: this.effortFor(step, fixRounds),
          // A new app is written, opened and checked; thinking it through first only made it slower.
          quick: this.building && !this.fixing,
        };
        // Only a real terminal has somewhere to stream into.
        if (this.full) {
          opts.onThinking = (delta) => this.ui.thinkingDelta(delta);
          opts.onText = (delta) => {
            if (!streaming) {
              streaming = true;
              this.ui.thinkingEnd();
              this.ui.streamBegin();
            }
            this.ui.streamDelta(delta);
          };
          // Read-only calls start the moment they are fully written, while the
          // rest of the reply is still arriving. Nothing that writes or runs is
          // started early: a reply that fails halfway must leave no side effects.
          opts.onToolCall = (call) => {
            if (PARALLEL_SAFE.has(call.name) && !call.parseError && !this.early.has(call.id)) {
              this.early.set(call.id, this.execute(call));
            }
          };
          // A whole app is one tool call whose arguments take a minute or two
          // to arrive, and nothing can be started until they have. What can
          // happen is saying where it has got to: the files are named in the
          // order they are written, so the spinner names the one being
          // written now instead of sitting on "working" for ninety seconds.
          const writing = new Writing();
          opts.onToolArgs = ({ index, name, args }) => {
            const at = writing.seen(index, name, args);
            if (at) this.ui.updateSpinner(at);
          };
        }

        var asked = Date.now();
        reply = await ask(
          [
            { role: 'system', content: system },
            ...dedupe(lean(this.working)),
          ],
          available,
          opts
        );
      } catch (err) {
        this.ui.thinkingEnd();
        if (streaming) this.ui.streamEnd();

        // The model invented a tool and the provider rejected the request
        // outright. Tell it what it did and let it try again.
        if (err.kind === 'bad_tool_call' && argRetries < MAX_ARG_RETRIES) {
          argRetries++;
          this.ui.stopSpinner();
          this.ui.toolFailed(
            `${err.detail?.attemptedName ?? 'invalid tool call'} — retrying (${argRetries}/${MAX_ARG_RETRIES})`
          );
          this.push({
            role: 'user',
            content:
              `Your last tool call was rejected. ${err.failed} The only tools that exist ` +
              `are: ${available.map((t) => t.name).join(', ')}. Try again with one of them.`,
          });
          continue;
        }

        // An oversized conversation is a recoverable thing, not a dead end.
        //
        // The provider rejects the request, ucode prints the error and the
        // half-built app stops there; typing "continue" sends the same
        // oversized conversation again and fails the same way. Folding it and
        // trying once is what the user would be told to do, so it happens
        // without asking.
        // An error that names the window ("maximum context length is 8192") is believed over the guess.
        if (err.kind === 'too_large' && learnWindow(err)) {
          available = this.toolsNow(); // a small window gets the short tool list
          this.offering = new Set(available.map((t) => t.name));
        }
        if ((err.kind === 'too_large' || err.kind === 'bad_request') && squeezed < 2 && !this.abort.signal.aborted) {
          squeezed++;
          const before = this.working.length;
          await this.maybeFold({ force: true });
          if (this.working.length < before) {
            this.ui.note('the conversation had grown too large — folded it and carried on');
            continue;
          }
        }

        // Busy, slow or down: wait and carry on, rather than ending a
        // half-built app with an error.
        if (passing(err) && !this.abort.signal.aborted && (await this.failover(err))) continue;
        throw err;
      }

      // A reply that is nothing but tool calls never starts a text stream, so
      // the thinking timer has to be closed out here as well.
      this.ui.thinkingEnd();
      this.ui.stopSpinner();
      this.record(reply.usage);
      this.ui.step?.();
      this.stats.steps++;
      this.stats.tokensIn += reply.usage.promptTokens ?? 0;
      this.stats.tokensOut += reply.usage.outputTokens ?? 0;
      trace({
        kind: 'model', who: 'lead', ms: Date.now() - asked,
        in: reply.usage.promptTokens, out: reply.usage.outputTokens,
        calls: reply.toolCalls.map((c) => c.name),
      });

      // A call written out as text is run like any other, with every check and question that goes with it.
      if (!reply.toolCalls.length) {
        const written = writtenCall(reply.text, this.offering);
        if (written) { reply.toolCalls = [written]; reply.text = ''; }
      }

      // Streamed text is already on screen; turn it into rendered markdown.
      // Text that turns out to be narration ahead of a tool call folds into a
      // status line instead — that is where the live commentary comes from.
      const narrating = reply.toolCalls.length > 0;
      // No tool calls left and something was actually done: this is the closing
      // message, the last thing on screen, and it gets cut to eight lines.
      const closing = !narrating && (this.touched.size > 0 || this.ranSomething);
      if (streaming) this.ui.streamEnd({ asNarration: narrating, closing });
      // Anything said beside a tool call is narration, however long it ran on:
      // it is cut to a status line instead of being printed as an answer. Only
      // the closing message — the one with no tool call after it — is prose.
      else if (reply.text && narrating) this.ui.narrate(asNarrationLine(reply.text));
      else if (reply.text) this.ui.assistant(reply.text, { closing });
      if (closing && reply.text) this.checkClaims(reply.text);

      if (reply.toolCalls.length === 0) {
        // The answer stopped at the provider's output cap rather than at the
        // end of a thought, so it is cut mid-word. Ask for the rest instead of
        // handing over half an answer with no sign there was more.
        if (reply.finishReason === 'length' && reply.text && continuations < MAX_CONTINUATIONS) {
          continuations++;
          this.push({ role: 'assistant', content: reply.text, ...reasonOf(reply) });
          this.push({
            role: 'user',
            content:
              'Your reply stopped at the output limit, mid-sentence. Carry on from exactly ' +
              'where it broke off. Do not repeat any of it, do not start again, and do not ' +
              'introduce it — just continue.',
          });
          this.ui.note('hit the output limit — asking for the rest');
          continue;
        }

        // A tool call written as text is not a call: nothing ran. Said once, so the model uses the tool itself.
        if (!askedAboutText && looksWritten(reply.text)) {
          askedAboutText = true;
          this.push({ role: 'assistant', content: reply.text, ...reasonOf(reply) });
          this.push({
            role: 'user',
            content: `That was written out as text, so nothing ran. Call the tool itself, one of: ${available.map((t) => t.name).join(', ')}. If it was not meant as a call, answer in plain words.`,
          });
          continue;
        }

        // Type-check what changed and hand back the errors, a few rounds at most.
        // A turn that ends on a broken build is the most common way an app
        // gets handed over as done when it is not.
        if (fixRounds < MAX_FIX_ROUNDS) {
          const problems = await this.autoCheck();
          if (problems) {
            fixRounds++;
            this.fixing = true;
            const extra = await this.beforeFixRound(problems, fixRounds);
            if (reply.text) this.push({ role: 'assistant', content: reply.text, ...reasonOf(reply) });
            this.push({
              role: 'user',
              content:
                `ucode checked the files you changed and found errors (round ${fixRounds} of ` +
                `${MAX_FIX_ROUNDS}). Fix all of them with the smallest edits that do it, then ` +
                'finish. Change nothing else - no restyling, no rewrites of code that works.' +
                `\n\n${problems}${extra}`,
            });
            continue;
          }
        }

        // The plan it wrote, checked against what it ticked. Items left open
        // at the end are the commonest way part of a request goes missing.
        // Once a turn, and only when the turn actually changed something.
        const open = (this.planItems ?? []).filter((i) => !i.done).map((i) => String(i.text).trim());
        if (open.length && this.touched.size && !this.askedAboutPlan) {
          this.askedAboutPlan = true;
          if (reply.text) this.push({ role: 'assistant', content: reply.text, ...reasonOf(reply) });
          this.push({
            role: 'user',
            content:
              `Your plan still has ${open.length === 1 ? 'this item' : 'these items'} open: ${open.join('; ')}. ` +
              'Finish them now. If they are already done, tick them with update_plan and finish; if one ' +
              'cannot be done, say which and why.',
          });
          continue;
        }

        // It changed code and never ran anything. Send it back once — but
        // only if this project's check would actually exercise what changed.
        // A page and a stylesheet in a repo that happens to have `npm test`
        // was costing a whole round trip to run someone else's unit tests
        // against a file they have never heard of, when the page's own script
        // was parsed locally a moment ago.
        if (this.touched.size && !this.ranSomething && this.check && !askedToVerify &&
            !(await pagesOnly(this.touched, this.cwd))) {
          askedToVerify = true;
          if (reply.text) this.push({ role: 'assistant', content: reply.text, ...reasonOf(reply) });
          this.push({
            role: 'user',
            content:
              `You changed ${[...this.touched].join(', ')} and did not check it. Run ` +
              `\`${this.check}\` with run_command now, then say what actually happened — ` +
              'if it failed, show the output rather than claiming it worked. If that is ' +
              'the wrong way to check this project, run the right one and say which.',
          });
          this.ui.note('verifying the change');
          continue;
        }

        /**
         * It did the work and then said nothing at all.
         *
         * Reasoning models do this, and the instruction to skip closing
         * summaries makes it more likely. Silence is fine as a style; it is
         * not fine as an answer, because the user cannot tell it apart from a
         * crash — and if they asked what happened, they asked. One nudge,
         * once per turn, and only when there was actually work to report.
         */
        if (!reply.text?.trim() && this.touched.size + (this.ranSomething ? 1 : 0) > 0 && !askedToSpeak) {
          askedToSpeak = true;
          this.push({
            role: 'user',
            content:
              'You stopped without saying anything. If the thing I asked for is not ' +
              'built yet, carry on and build it. If it is, tell me in one or two ' +
              'sentences what it does and how to try it. No preamble, no diffs.',
          });
          continue;
        }

        // An assistant message with no content and no tool calls is not a turn,
        // it is a hole. Providers reject the whole conversation as malformed
        // once one is in it — which showed up as HTTP 400 on every request
        // after the model went quiet, with the conversation at 0% full and
        // "usually an oversized conversation" printed underneath it.
        if (reply.text?.trim()) this.push({ role: 'assistant', content: reply.text, ...reasonOf(reply) });
        if (!reply.text?.trim()) {
          // Silence after being asked to speak is not a finished turn. Saying
          // "Done" here is the worst thing available: the user believes it,
          // looks, and finds the thing they asked for was never built.
          this.ui.note('the model stopped without saying anything — the work may be unfinished');
          this.endedSilently = true;
        }
        // Also when it answered a fix round without touching the broken file: nothing was re-checked then.
        if (fixRounds >= MAX_FIX_ROUNDS || (fixRounds && (this.badFiles?.size || this.problemFiles?.length))) await this.finalCheck();
        return;
      }

      // Reasoning goes back with its tool calls, to the same model and within this turn, never on screen.
      this.push({ role: 'assistant', content: reply.text || '', toolCalls: reply.toolCalls, ...reasonOf(reply) });
      await this.persist();

      const badArgs = await this.runCalls(reply.toolCalls);
      if (this.abort.signal.aborted) return;

      // The app is written: see whether it works, and if it does, that is the
      // answer. Waiting for the model to decide it is finished was most of the
      // time a build took (see handOver).
      const handed = badArgs ? null : await this.handOver(reply.toolCalls);
      if (handed?.done) return;
      if (handed?.problems && fixRounds < MAX_FIX_ROUNDS) {
        fixRounds++;
        this.fixing = true;
        const extra = await this.beforeFixRound(handed.problems, fixRounds);
        this.push({
          role: 'user',
          content:
            `ucode opened the app and found errors (round ${fixRounds} of ${MAX_FIX_ROUNDS}). Fix all ` +
            'of them with the smallest edits that do it. Change nothing else. As soon as it works, ' +
            `ucode hands it to the user.\n\n${handed.problems}${extra}`,
        });
        await this.persist();
        continue;
      }

      // Malformed arguments go back to the model, but only so many times.
      if (badArgs) {
        argRetries++;
        if (argRetries > MAX_ARG_RETRIES) {
          throw new Failure({
            kind: 'bad_tool_args',
            attempted: 'running the tools the model asked for',
            failed:
              `The AI produced invalid tool arguments ${argRetries} times running ` +
              'and could not correct itself.',
            fix:
              'Say what you want more concretely, and send it again.',
          });
        }
      } else {
        argRetries = 0;
      }

      await this.persist();
    }

    throw new Failure({
      kind: 'step_limit',
      attempted: 'finishing your request',
      failed: `The model was still calling tools after ${MAX_STEPS} steps.`,
      fix:
        'Nothing is lost — everything so far is on disk. Say "carry on where you left ' +
        'off" to continue. If it was repeating one step, it is looping: break the task ' +
        'up, or /new to reset.',
    });
  }

  /**
   * Run one round of tool calls.
   *
   * Consecutive read-only calls go out together — four files read at once
   * rather than four round trips — while anything that writes or executes runs
   * on its own, in order. Returns whether any call had unusable arguments.
   */
  async runCalls(calls) {
    const groups = [];
    let batch = [];
    // Before anything records the paths: the file list and every check after
    // this see where the page really goes.
    for (const call of calls) this.aimAtNamedPage(call);

    for (const call of calls) {
      if (PARALLEL_SAFE.has(call.name)) {
        batch.push(call);
      } else {
        if (batch.length) { groups.push(batch); batch = []; }
        groups.push([call]);
      }
    }
    if (batch.length) groups.push(batch);

    let badArgs = false;

    for (const group of groups) {
      if (this.abort.signal.aborted) return badArgs;

      const noted = (call) => {
        if (FILE_WRITES.has(call.name)) {
          for (const raw of pathsOf(call)) this.forgetReads(relTo(this.cwd, raw));
          this.lookups = 0;
          this.nudgedAt = 0;
        } else if (PARALLEL_SAFE.has(call.name)) {
          this.lookups = (this.lookups ?? 0) + 1;
        }
        if (call.name === 'run_command' || call.name === 'run_commands') {
          this.ranSomething = true;
          if (FETCHES_CODE.test(JSON.stringify(call.args ?? ''))) this.codeArrived();
          // A command can rewrite any file, so no whole read is still known to be current.
          for (const key of this.reads?.keys() ?? []) if (key.endsWith('#whole')) this.reads.delete(key);
        }
      };

      if (group.length > 1) {
        for (const call of group) {
          this.ui.toolCall(describe(call.name, call.args));
          noted(call);
        }
        this.ui.startSpinner(`${group.length} lookups at once`);

        const settled = await Promise.all(
          group.map((call) => (this.early.get(call.id) ?? this.execute(call)).then((r) => ({ call, ...r })))
        );

        this.ui.stopSpinner();
        for (const { call, out, err } of settled) {
          if (err) badArgs = this.reportFailure(call, err) || badArgs;
          else this.reportResult(call, out);
        }
        continue;
      }

      for (const call of group) {
        if (this.abort.signal.aborted) return badArgs;

        const label = describe(call.name, call.args);
        if (!SILENT.has(call.name)) this.ui.toolCall(label);
        this.ui.startSpinner(label);
        noted(call);

        const { out, err } = await (this.early.get(call.id) ?? this.execute(call));
        this.ui.stopSpinner();
        this.wroteOrNot(call, err);
        if (err) badArgs = this.reportFailure(call, err) || badArgs;
        else this.reportResult(call, out);
      }
    }

    return badArgs;
  }

  /**
   * A file is "touched" once a write to it has gone through, not when it was asked for: a write that was
   * refused changed nothing (one that blew up may have), and a run that ends on a refused write is told so.
   */
  wroteOrNot(call, err) {
    if (!FILE_WRITES.has(call.name)) return;
    const refused = err instanceof ToolFailure;
    for (const raw of pathsOf(call)) {
      const p = relTo(this.cwd, raw);
      if (refused) { this.failedWrites.add(p); continue; }
      this.failedWrites.delete(p);
      this.touched.add(p); this.sinceCheck.add(p);
    }
  }

  /**
   * Check a finished call against the stuck patterns (see stuck.js) and return
   * the note to add to its result. A nudge that did not work hands the turn to
   * another model.
   */
  stuckNote(call, outcome) {
    if (!this.stuck) return '';
    const verdict = this.stuck.observe(eventFor(call, outcome));
    if (!verdict) return '';
    this.stats.stuck++;
    // The nudge did not work. The old plan was to hand the turn to another
    // model, which ucode never does by itself: so the turn ends here, with
    // the work so far kept, and the person decides what to try next.
    if (verdict.action === 'switch') { this.stuckStop = true; this.abort?.abort(); }
    return verdict.text ? `\n\n${verdict.text}` : '';
  }

  /**
   * The daily free cap was hit mid-turn: keep the session, count down to the
   * reset, and carry on by itself. Esc stops the wait like any other turn.
   */
  async waitForReset(err) {
    const resetAt = err.detail?.resetAt;
    if (!Number.isFinite(resetAt)) return false;
    // Nobody is there to press Esc: with no keyboard the limit is the answer,
    // not a wait of up to 24 hours.
    if (this.ui.noKeyboard) return false;
    const at = resetAt + 30_000;
    const clock = new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    this.ui.stopSpinner();
    this.ui.note(`Daily limit reached — ucode carries on by itself at ${clock}. Esc to stop`);
    await this.persist();
    let lastNote = Date.now();
    while (Date.now() < at) {
      if (this.abort?.signal.aborted) return false;
      const left = formatDuration(at - Date.now());
      if (this.full) this.ui.startSpinner(`daily limit · carrying on at ${clock} (in ${left})`);
      else if (Date.now() - lastNote > 30 * 60_000) { this.ui.note(`still waiting for the daily limit — ${left} to go`); lastNote = Date.now(); }
      await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(0, at - Date.now()))));
    }
    this.ui.stopSpinner();
    this.ui.note('Daily limit has reset — carrying on');
    return true;
  }

  /** A dev server came up during this turn: open it in the browser, once. */
  /**
   * Open the running app in a browser as soon as a dev server is up.
   *
   * This was turned off once, on the grounds that a window seizing the screen
   * mid-thought is startling and worse during a demo. It only fires at the end
   * of a finished turn, though, not mid-thought — and the thing the user asked
   * for is a running app, not a URL they then have to go and click. Being
   * handed a link to the thing you asked to be built is the last step of the
   * job left undone.
   *
   * UCODE_OPEN=0 turns it off for anyone who wants the link and nothing else.
   */
  openWhenReady(since) {
    if (!this.full || process.env.UCODE_OPEN === '0') return;
    const server = serversReadySince(since).at(-1);
    if (!server || (this.opened ??= new Set()).has(server.url)) return;
    this.opened.add(server.url);
    // The checks above run after the model's closing words, so without a last
    // line of its own a finished build reads as one that stopped half way.
    const opened = this.openInBrowser(server.url) ? `opened ${server.url} in your browser` : `running at ${server.url}`;
    this.ui.note(`Done in ${formatDuration(Date.now() - since)} — ${opened}`);
    this.starHint();
  }

  /** Once ever, after the first app ucode builds, one quiet line. Never for the owner (UCODE_OWNER). */
  starHint() {
    if (this.full && starHintDue()) this.ui.write(dim('  ☆ if ucode helped, a star helps others find it: github.com/omdixit23/ucode-agent'));
  }

  /**
   * The "+ file" button: choose a file with the computer's own dialog — or,
   * where there is none, from the project's files — to go with the next message.
   */
  async attachFile() {
    if (this.attaching) return; // a second click while the dialog is open
    this.attaching = true;
    try {
      let file = await chooseFile();
      if (file === undefined) {
        const files = await projectFiles(this.cwd);
        if (!files.length) { this.ui.note('no files in this folder to add'); return; }
        const index = await this.ui.pick(files, { hint: 'enter to add · esc to cancel' });
        file = Number.isInteger(index) ? path.join(this.cwd, files[index]) : null;
      }
      if (file) this.ui.addAttachment(path.resolve(this.cwd, file));
    } finally {
      this.attaching = false;
    }
  }

  /** Show a URL or a page in the project in the desktop browser (see opener.js). UCODE_OPEN=0 turns it off. */
  openInBrowser(target) {
    if (!this.full || process.env.UCODE_OPEN === '0') return false;
    return openInBrowser(target, { root: this.cwd });
  }

  /**
   * Wait out a service that is busy, slow or down, then let the turn ask again.
   * Returns false once it has been asked enough: each wait is longer than the
   * last, so a short hiccup costs seconds and a long one is given minutes.
   */
  async failover(err) {
    // Nobody is there to wait for: a run with no keyboard gives a dead or busy
    // service about half a minute (5 + 10 + 20 s) rather than five minutes.
    const told = Number(err.detail?.retryAfter) || 0;
    // With no internet, or nothing listening, more asking changes nothing: say so after a quarter of a minute.
    if (++this.failovers > (err.detail?.offline ? 2 : this.ui.noKeyboard ? 3 : MAX_FAILOVERS) || (this.ui.noKeyboard && told > 60)) return false;
    const why = { rate_limit: 'busy', timeout: 'too slow to answer', network: 'out of reach' }[err.kind] ?? 'having trouble';
    const until = Date.now() + Math.max(Math.min(told, 300), Math.min(60, 5 * 2 ** (this.failovers - 1))) * 1000;
    this.ui.startSpinner(`the AI service is ${why}`);
    while (Date.now() < until && !this.abort?.signal.aborted) {
      this.ui.updateSpinner(`the AI service is ${why} — trying again in ${Math.ceil((until - Date.now()) / 1000)}s`);
      await wait(1000);
    }
    this.ui.stopSpinner();
    if (this.abort?.signal.aborted) return false;
    const again = err.detail?.printed ? 'that reply was cut off — starting it again' : `the AI service was ${why} — asking it again`;
    if (this.saidAgain !== again) this.ui.note(again); // once, however many times it asks
    this.saidAgain = again;
    return true;
  }

  record(u) {
    const total = this.session.usage;
    total.promptTokens += u.promptTokens || 0;
    total.outputTokens += u.outputTokens || 0;
    total.totalTokens += u.totalTokens || 0;
    total.turns += 1;
  }

  /**
   * Fold older turns into a summary when the window gets tight.
   *
   * `force` is for when the provider has already said the conversation is too
   * large: its word beats our estimate of the same thing, and the estimate is
   * what let it get here.
   */
  async maybeFold({ force = false } = {}) {
    const limit = contextLimit();
    const fixed = this.fixedTokens ?? 0;
    // Measured on what is actually sent. Old tool results are already cut down
    // before each request (lean, dedupe: opencode clears them the same way), so
    // the full record overstates the size, and folding on it spent a summary
    // request (one of everyone's shared free requests) on a conversation that still fit.
    if (!force && !tooBig(dedupe(lean(this.working)), limit, fixed)) return;

    this.ui.startSpinner('context is filling up — summarizing earlier turns');
    try {
      const result = await fold(this.working, {
        limit,
        fixed,
        force,
        summarize: async (older, previous) => {
          // The part being summarized must itself fit the window: on a small one, the newest of it.
          const said = forSummary(older);
          const cap = Math.max(4000, limit * 2);
          const reply = await ask(
            [
              { role: 'system', content: SUMMARY_PROMPT },
              { role: 'user', content: summaryRequest(said.length > cap ? `...${said.slice(-cap)}` : said, previous) },
            ],
            [],
            { signal: this.abort?.signal },
          );
          return reply.text;
        },
      });

      this.ui.stopSpinner();
      if (result.folded) {
        this.working = result.messages;
        this.folds = (this.folds ?? 0) + 1; // /undo can no longer cut working by position
        // What was read is summarised away now, so it may be read again.
        this.reads = new Map();
        this.ui.note(
          `folded ${result.droppedCount} earlier messages into a summary ` +
          '(the full history is still saved in this session)'
        );
      }
    } catch (err) {
      // If summarizing fails, carry on with the full history and let the API
      // complain — better than silently throwing away the conversation.
      this.ui.stopSpinner();
      this.ui.note(`could not summarize older turns (${err.kind ?? 'error'}); carrying on uncompacted`);
    }
  }
}

for (const part of [verifyMethods, workersMethods, dispatchMethods, commandsMethods]) {
  for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(part))) {
    Object.defineProperty(Agent.prototype, name, { ...d, enumerable: false });
  }
}
