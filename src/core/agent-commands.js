// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/** agent-commands.js — the slash commands. Methods of Agent; loop.js puts them on it. */

import { CREDIT, SPINNERS, blue, clip, dim, look, normaliseColour, relativeTime, setLook, shortenPath, theme } from '../ui/theme.js';
import { Failure, ToolFailure } from './failure.js';
import { GROUPS, PROVIDERS, activeProvider, fetchModels, keyVar, useProvider } from './providers.js';
import { HOME, list, load, newSession, remove, removeAll } from './history.js';
import { MEMORY_FILE, remember } from './context.js';
import { TERMINAL_NAMES, detectTerminal, resetTerminal } from './terminal.js';
import { THEMES } from './agent-tools.js';
import { USER_MCP, signCommand } from './mcp.js';
import { diffLines, parseDiff } from '../ui/diffview.js';
import { VERSION } from './version.js';
import { ask, resetConnection } from './provider.js';
import { changedCount, complete, describeUndo, relativeTo, revertEntries, undoTurn } from './undo.js';
import { confirm } from '../tools/shared.js';
import { deploy } from '../tools/deploy.js';
import { exists, statsLines } from './agent-shared.js';
import { expandCommand, loadCommands } from './commands.js';
import { loadPlugins, pluginFiles } from './plugins.js';
import { loadSkills } from './skills.js';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runDoctor } from './doctor.js';
import { runHook } from './settings.js';
import { listTasks, runningServers, stopTask, tailTask } from '../tools/shell.js';
import { sandboxStatus, setSandbox } from '../tools/sandbox.js';
import { setupDone } from './account.js';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';

export const methods = {

  /**
   * Whether this screen can show a list to choose from. Piped input and -p
   * cannot, and a command that needs one says so rather than crashing.
   */
  canPick(what) {
    if (this.ui.pick) return true;
    this.ui.note(`${what} needs a terminal you can type in: run ucode with no pipe in front of it`);
    return false;
  },

  /** Free shared service, or your own provider: pick, paste a key, pick a model. */
  async cmdKey(arg = '', { welcome = false } = {}) {
    if (process.env.UCODE_BASE_URL && !activeProvider()) {
      this.ui.note('you set your own server (UCODE_BASE_URL), so there is nothing to choose here');
      return;
    }
    if (/^remove$/i.test(arg.trim())) {
      useProvider(null);
      resetConnection();
      this.ui.note('back on the free shared service (100 messages a day)');
      return;
    }
    if (!this.canPick('/key')) return;
    const now = activeProvider();
    const rows = [
      { label: 'Free shared service', sub: '100 messages a day, nothing to set up', id: null },
      ...PROVIDERS.map((p) => ({ label: `${p.name}${now?.id === p.id ? '  ✓' : ''}`, sub: GROUPS[p.group], id: p.id })),
    ];
    const at = await this.ui.pick(rows, {
      title: welcome ? 'How do you want to run ucode?' : 'Run ucode on',
      active: now ? rows.findIndex((r) => r.id === now.id) : 0,
      searchable: true,
    });
    if (welcome) setupDone(); // Esc keeps the free service: asked once, not at every start
    if (at === null || at === undefined) return;
    setupDone();
    const p = PROVIDERS.find((x) => x.id === rows[at].id);
    if (!p) {
      if (now) { useProvider(null); resetConnection(); }
      this.ui.note('free shared service: 100 messages a day. /key changes this any time');
      return;
    }

    let key = '';
    if (!p.noKey) {
      this.ui.write('');
      this.ui.write(`  ${p.name} key: ${dim(p.keys)}`);
      this.ui.write(dim('  Saved only on this computer (~/.ucode/.env) and sent only to ' + p.name + '.'));
      key = String((await (this.ui.secret ? this.ui.secret('paste your key here:') : this.ui.ask())) ?? '').trim();
      if (!key) { this.ui.note('no key added: still on ' + (now?.name ?? 'the free shared service')); return; }
      if (!/^[\x21-\x7e]{8,512}$/.test(key)) { this.ui.write(theme.warn('  That does not look like a key: it should be one line with no spaces. Try /key again.')); return; }
    } else {
      this.ui.write(`  ${p.name}: ${dim(p.keys)}`);
    }

    this.ui.note(`checking with ${p.name}…`);
    const got = await fetchModels(p, key);
    if (got.error && !got.soft) { this.ui.write(theme.warn('  ' + got.error + ' Try /key again.')); return; }
    useProvider(p, { key });
    resetConnection();
    this.ui.setFacts?.({ left: null });
    await this.cmdModel('', got);
  },

  /** Pick one of your provider's models; free ones come first. */
  async cmdModel(arg = '', got = null) {
    const p = activeProvider();
    if (!p) {
      this.ui.note(process.env.UCODE_BASE_URL ? 'set UCODE_MODEL in ~/.ucode/.env to change the model' : 'the free shared service picks its model for you. /key runs ucode on your own provider and its models');
      return;
    }
    let model = arg.trim();
    if (!model) {
      got ??= await fetchModels(p, process.env[keyVar(p)]);
      if (got.models?.length && this.ui.pick) {
        const now = process.env.UCODE_MODEL;
        const at = await this.ui.pick(
          got.models.map((m) => ({ label: m.id + (m.id === now ? '  ✓' : ''), sub: m.free ? 'free' : undefined })),
          { title: `${p.name} models`, active: Math.max(0, got.models.findIndex((m) => m.id === now)), searchable: true }
        );
        if (at === null || at === undefined) {
          if (!now) this.ui.note('no model chosen yet, so the free shared service answers until you pick one with /model');
          return;
        }
        model = got.models[at].id;
      } else {
        if (got.error) this.ui.write(theme.warn('  ' + got.error));
        this.ui.write(dim(`  type a ${p.name} model name and press enter (empty to cancel):`));
        model = String((await this.ui.ask()) ?? '').trim();
        if (!model) return;
      }
    }
    useProvider(p, { model });
    resetConnection();
    this.ui.write(`  ${theme.ok('✓')} ${p.name} · ${model}. /model changes it, /key changes provider.`);
  },

  cmdPrivacy() {
    for (const line of [
      '',
      '  Your messages and code go through ucode\'s relay to free AI services',
      '  from NVIDIA and OpenRouter. The relay keeps no messages and no code.',
      '  With your own provider (/key), ucode talks to it directly and the relay sees nothing.',
      dim('  For one day it keeps two counts, to keep the free service fair: one for a random id, one for your internet address.'),
      '',
    ]) this.ui.write(line);
  },

  /** /agent: every agent; a main one becomes the mode, a helper is explained. */
  async cmdAgent(arg = '') {
    const all = [{ name: 'build', primary: true, description: 'edits files and runs commands' },
      { name: 'plan', primary: true, description: 'reads and researches, changes nothing' }, ...(this.agents ?? [])];
    if (!arg.trim() && !this.canPick('/agent')) return;
    const chosen = arg.trim() ? all.findIndex((a) => a.name === arg.trim())
      : await this.ui.pick(all.map((a) => `${a.name} · ${a.primary ? 'main' : 'helper'} — ${clip(a.description, 50)}`), { title: 'Agents' });
    const a = all[chosen];
    if (!a) return;
    if (a.primary) this.ui.toggleMode?.(a.name);
    else this.ui.note(`helper agent — type "@${a.name} <task>" to hand it work`);
  },

  cmdStats() {
    return this.show('Stats', statsLines(this.stats, this.working?.length ?? 0).slice(2));
  },

  async cmdDoctor() {
    this.ui.startSpinner('checking your setup');
    try {
      const lines = await runDoctor();
      this.ui.stopSpinner();
      await this.show('Doctor', lines.slice(2));
    } finally {
      this.ui.stopSpinner();
    }
  },

  /**
   * /deploy puts an app online — only when the user types it.
   *
   *   /deploy          the app made most recently (this session, else the newest folder here)
   *   /deploy <folder> that one
   *   /deploy all      every app in this folder, one link each
   */
  async cmdDeploy(arg) {
    const wanted = (arg ?? '').trim();
    const apps = await this.appFolders();
    let folders;
    if (wanted === 'all') folders = apps;
    else if (wanted) folders = [wanted];
    else {
      const made = this.apps?.at(-1);
      folders = [made ? path.relative(this.cwd, made).split(path.sep).join('/') || '.' : (apps[0] ?? '.')];
    }
    if (!folders.length) {
      this.ui.note('no apps here to deploy — build one first, or /deploy <folder>');
      return;
    }
    for (const folder of folders) {
      this.ui.toolCall(`Deploying ${folder}`);
      this.ui.startSpinner('getting ready to deploy');
      try {
        const out = await deploy({ folder }, { onOutput: (lines) => this.ui.updateSpinner(lines.at(-1)) });
        this.ui.stopSpinner();
        this.ui.toolResult(out.summary);
        this.ui.write(out.content.split('\n').map((l) => `  ${l}`).join('\n'));
      } catch (err) {
        this.ui.stopSpinner();
        if (err instanceof ToolFailure) this.ui.error(err);
        else throw err;
      }
    }
  },

  /** App folders here, newest first: the folder itself if it is one, else its subfolders with a page or package.json. */
  async appFolders() {
    if (await exists(path.join(this.cwd, 'index.html'))) return ['.'];
    const found = [];
    for (const entry of await readdir(this.cwd, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const dir = path.join(this.cwd, entry.name);
      if ((await exists(path.join(dir, 'index.html'))) || (await exists(path.join(dir, 'package.json')))) {
        found.push({ name: entry.name, at: statSync(dir).mtimeMs });
      }
    }
    return found.sort((a, b) => b.at - a.at).map((f) => f.name);
  },

  // -- slash commands ------------------------------------------------------

  async command(input) {
    const [name, ...rest] = input.split(/\s+/);
    const arg = rest.join(' ').trim();

    switch (name) {
      case '/help':
        return this.cmdHelp();

      // One thing, one command, however you happen to spell it.
      case '/session':
      case '/sessions':
      case '/resume':
        return this.cmdSessions(arg);

      case '/new':      return this.cmdNew();
      case '/remember': return this.cmdRemember(arg);
      case '/skills':   return this.cmdSkills();
      case '/clear':    this.showHeader(); return;
      case '/search':   return this.cmdSearch(arg);
      case '/copy':     return this.cmdCopy();
      case '/stats':
      case '/status':   return this.cmdStats();
      case '/undo':     return this.cmdUndo(arg);
      case '/redo':     return this.cmdRedo();
      case '/fork':     return this.cmdFork();
      case '/export':   return this.cmdExport();
      case '/children': return this.cmdChildren();
      case '/agent':    return this.cmdAgent(arg);
      case '/doctor':   return this.cmdDoctor();
      case '/look':     return this.cmdLook(arg);
      case '/deploy':   return this.cmdDeploy(arg);
      case '/init':     return this.cmdInit();
      case '/diff':     return this.cmdDiff(arg);
      case '/commit':   return this.cmdCommit(arg);
      case '/review':   return this.cmdReview();
      case '/mcp':
      case '/mcps':     return this.cmdMcp(arg);
      case '/compact':  return this.maybeFold({ force: true });
      case '/key':      return this.cmdKey(arg);
      case '/model':    return this.cmdModel(arg);
      case '/privacy':  return this.cmdPrivacy();
      case '/tasks':    return this.cmdTasks(arg);
      case '/sandbox':  return this.cmdSandbox(arg);
      case '/rename':
        if (!arg) { this.ui.note('give the new name: /rename <name>'); return; }
        this.session.title = arg.trim().slice(0, 80);
        this.ui.setFacts?.({ title: this.session.title });
        this.ui.note(`renamed to ${this.session.title}`);
        return;
      case '/permissions': return this.cmdPermissions(arg);
      case '/theme':
      case '/themes':   return this.cmdTheme(arg);
      case '/exit':
      case '/quit':     return 'exit';

      default: {
        // One of the user's own, from .ucode/commands/<name>.md.
        if (this.snaps) await this.trustProject().catch(() => {});
        this.commands = await loadCommands(this.cwd);
        const own = this.commands.get(name.slice(1).toLowerCase());
        if (own) return this.turn(expandCommand(own.body, arg));
        this.ui.write(theme.warn(`  no such command: ${name}`));
        this.ui.note('/help lists them.');
      }
    }
  },

  /** /tasks: what is running in the background; /tasks 2 reads one, /tasks stop 2 (or all) ends it. */
  async cmdTasks(arg = '') {
    const [first = '', second = ''] = arg.trim().split(/\s+/);
    const all = listTasks();
    if (!all.length) { this.ui.note('nothing is running in the background; ask ucode to start a command in the background and it shows up here'); return; }
    if (/^stop$/i.test(first)) {
      const running = all.filter((t) => t.state === 'running');
      const ids = /^all$/i.test(second) ? running.map((t) => t.id) : second ? [Number(second)] : running.length === 1 ? [running[0].id] : [];
      if (!ids.length) { this.ui.note('which one? /tasks stop 2, or /tasks stop all'); return; }
      for (const id of ids) this.ui.note(stopTask(id, 'user') ? `stopped task ${id}` : `task ${id} is not running`);
      return;
    }
    if (/^\d+$/.test(first)) {
      const t = all.find((x) => x.id === Number(first));
      const lines = tailTask(first);
      if (!t || !lines) { this.ui.note(`there is no task ${first}: /tasks lists them`); return; }
      return this.show(`Task ${t.id}: ${t.name}`, lines.length ? lines.map((l) => `  ${l}`) : [dim('  (nothing printed yet)')]);
    }
    const rows = all.map((t) => `  ${String(t.id).padEnd(3)} ${(t.state === 'running' ? 'running' : t.state === 'stopped' ? 'stopped' : `ended ${t.code}`).padEnd(10)} ${t.ran.padEnd(8)} ${clip(t.name, 34).padEnd(36)} ${dim(t.last)}`);
    return this.show('Background tasks', [...rows, '', dim('  /tasks 2 shows what it printed · /tasks stop 2 stops it · /tasks stop all')]);
  },

  /** /sandbox: say what it is, or turn it on or off (the user's own settings only). */
  async cmdSandbox(arg = '') {
    const word = arg.trim().toLowerCase();
    if (word !== 'on' && word !== 'off') { this.ui.note(`sandbox ${sandboxStatus()}${word ? '; say /sandbox on or /sandbox off' : ''}`); return; }
    try {
      this.ui.note(await setSandbox(word === 'on'));
    } catch (err) {
      this.ui.note(err.message);
    }
  },

  /** Run git in the project; resolves to { code, out }. */
  git(args) {
    return new Promise((resolve) => {
      let out = '';
      const child = spawn('git', args, { cwd: this.cwd, windowsHide: true });
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      child.on('error', (err) => resolve({ code: -1, out: err.message }));
      child.on('close', (code) => resolve({ code, out: out.trim() }));
    });
  },

  /** /init: read the project and write what ucode should know into UCODE.md. */
  cmdInit() {
    return this.turn(
      `Read this project - its package files, README, config and the main source folders - and write ${MEMORY_FILE} ` +
      'in the project root for a coding agent that has never seen it: what it is, the stack, the commands to ' +
      'install, run, test and build, the folder layout, and the conventions the code follows. Under 60 lines, ' +
      `facts only. If ${MEMORY_FILE} exists, update it and keep anything the user wrote. Do not change any other file.`,
    );
  },

  /**
   * /diff: the real changes — added and removed lines, numbered — since the
   * session began, or with "last" only in the last turn. ucode's own copies of
   * the folder make this work with no git; in a git folder without them it
   * falls back to what git has not committed.
   */
  async cmdDiff(arg = '') {
    const last = /^last\b/i.test(arg.trim());
    const from = last ? this.undoStack?.at(-1)?.id : this.undoStack?.[0]?.id;
    const quiet = ['-c', 'core.quotepath=false'];
    const flags = ['diff', '--no-color', '--no-ext-diff', '--no-renames', '-U2'];
    let patch = null;
    let label = '';
    let skipped = 0;

    if (from && (await this.snaps?.ready())) {
      const now = await this.snaps.take('now');
      const out = now ? await this.snaps.git([...quiet, ...flags, from, now]) : null;
      if (out?.code === 0) { patch = out.out; label = last ? 'in the last turn' : 'this session'; }
    }
    if (patch === null && !last) {
      const out = await this.git([...quiet, ...flags, 'HEAD']);
      if (out.code === 0) {
        patch = out.out;
        label = 'not committed yet';
        const fresh = (await this.git(['ls-files', '--others', '--exclude-standard'])).out.split('\n').filter(Boolean);
        // A new file is a patch against nothing, so its lines show like any other change
        // (git exits 1 when the files differ, which is the point).
        const shown = fresh.slice(0, 100);
        const news = await Promise.all(shown.map((f) => this.git([...quiet, 'diff', '--no-color', '--no-index', '-U2', '--', '/dev/null', f])));
        patch += news.map((n) => (n.code === 1 ? `\n${n.out}` : '')).join('');
        skipped = fresh.length - shown.length;
      }
    }
    if (patch === null) {
      this.ui.note(last ? 'nothing has changed in the last turn' : 'nothing to compare yet: no turn has changed this folder, and it is not a git folder');
      return;
    }
    const files = parseDiff(patch);
    if (!files.length) { this.ui.note(last ? 'nothing has changed in the last turn' : 'nothing has changed yet'); return; }
    await this.show('What changed', diffLines(files, { label }));
    if (skipped) this.ui.note(`${skipped} more new files not shown`);
  },

  /** /commit [message]: commit everything, with a message written from the diff when none is given. */
  async cmdCommit(message) {
    const status = await this.git(['status', '--porcelain']);
    if (status.code !== 0) { this.ui.note('this folder is not a git repository'); return; }
    if (!status.out) { this.ui.note('nothing to commit'); return; }
    let text = message;
    if (!text) {
      this.ui.startSpinner('writing a commit message');
      const diff = (await this.git(['diff', 'HEAD'])).out || status.out;
      try {
        const reply = await ask([
          { role: 'system', content: 'Write a git commit message for this diff: a subject line under 70 characters in the imperative, then a blank line and up to three short lines on why. Reply with the message only.' },
          { role: 'user', content: diff.slice(0, 30_000) },
        ], [], { effort: 'low' });
        text = reply.text.replace(/^```\w*\n?|```$/g, '').trim();
      } finally {
        this.ui.stopSpinner();
      }
    }
    if (!text) { this.ui.note('no message — /commit <message> to give one'); return; }
    this.ui.write(`\n${text.split('\n').map((l) => `  ${l}`).join('\n')}\n`);
    const yes = await this.ui.confirm({ action: 'commit everything with this message', detail: `${status.out.split('\n').length} files`, risk: 'command' });
    if (!yes) { this.ui.note('not committed'); return; }
    await this.git(['add', '-A']);
    const done = await this.git(['commit', '-m', text]);
    this.ui.write(done.code === 0 ? `  ${theme.ok('✓')} committed` : theme.error(`  ${done.out.split('\n')[0]}`));
  },

  /** /review: read the uncommitted changes for bugs, without changing anything. */
  async cmdReview() {
    const diff = await this.git(['diff', 'HEAD']);
    if (diff.code !== 0 || !diff.out) { this.ui.note('no uncommitted changes to review (this needs git)'); return; }
    this.readOnly = true;
    try {
      await this.turn(
        'Review these uncommitted changes for bugs: wrong logic, missed edge cases, broken error handling, ' +
        'security holes. Read the surrounding code where you need it. List each real problem as file:line, ' +
        `what goes wrong and the fix - most serious first. If there are none, say so in one line.\n\n\`\`\`diff\n${diff.out.slice(0, 40_000)}\n\`\`\``,
      );
    } finally {
      this.readOnly = false;
    }
  },

  /** /mcp: which servers are connected, and how to add one. */
  async cmdMcp(arg = '') {
    await this.mcpStarting;
    // /mcp login <name>: opens your browser; asked for, so never by itself.
    if (/^(login|logout)\b/.test(arg)) {
      // Esc / ctrl+c stop the wait (they act on a busy agent that has an abort switch).
      const waiting = /^login\b/.test(arg);
      if (waiting) { this.busy = true; this.abort = new AbortController(); this.ui.note('press Esc to stop waiting for the sign-in'); }
      try {
        for (const line of await signCommand(this.mcp, arg, { say: (t) => this.ui.note(t), signal: this.abort?.signal })) this.ui.note(line);
      } finally {
        if (waiting) { this.busy = false; this.abort = null; }
      }
      this.ui.setFacts?.({ addons: this.mcp?.status().filter((s) => s.ok).length ?? 0 });
      return;
    }
    const status = this.mcp?.status() ?? [];
    await this.show('MCP servers', [
      ...(status.length ? [] : [dim('  no MCP servers yet')]),
      ...status.map((s) => `  ${s.ok ? theme.ok('●') : theme.error('●')} ${blue(s.name)}  ${dim(s.ok ? `${s.tools} tools` : s.needsLogin ? `needs a sign-in: /mcp login ${s.name}` : s.error)}`),
      '',
      dim('  add one:  ucode mcp add <name> <command> [args...]   or   ucode mcp add <name> --url <url>'),
      dim(`  or edit ${USER_MCP} (every project) or .ucode/mcp.json (this one)`),
    ]);
  },

  /**
   * /theme                   how ucode looks now, and what can change
   * /theme reset             ucode's own blue again
   * /theme terminal reset    the terminal back as it was
   * /theme orange | #ff8c2b  a new accent, at once
   * /theme <anything else>   asked for in words: "/theme make the terminal navy with a bigger font"
   */
  async cmdTheme(arg) {
    const said = arg.trim();
    if (!said) {
      // opencode's theme list (<leader>t): pick one, it applies at once.
      const names = Object.keys(THEMES);
      const pick = await this.ui.pick?.(names.map((n) => `${n}  ${THEMES[n]}`), { title: `Themes — now ${look.accent}` });
      if (pick != null && names[pick]) {
        setLook({ accent: THEMES[names[pick]] });
        this.showHeader({ clear: false });
        this.ui.note(`theme ${names[pick]}`);
        return;
      }
      if (this.ui.pick) return;
      await this.show('Theme', [
        `  ${blue('accent')}   ${look.accent}   ${dim('light')} ${look.light}   ${dim('deep')} ${look.deep}`,
        `  ${blue('spinner')}  ${look.spinner}  ${dim(`(${Object.keys(SPINNERS).join(', ')})`)}`,
        `  ${blue('terminal')} ${TERMINAL_NAMES[detectTerminal()]}`,
        '',
        dim('  /theme orange · /theme reset · /theme terminal reset · or just ask: "make ucode green and my terminal navy"'),
      ]);
      return;
    }
    if (/^reset$/i.test(said)) {
      setLook({}, { reset: true });
      this.showHeader({ clear: false });
      this.ui.note('ucode is back to its own blue');
      return;
    }
    if (/^terminal\s+reset$/i.test(said)) {
      const done = await resetTerminal();
      this.ui.note(done.message);
      return;
    }
    if (/^\S+$/.test(said) && normaliseColour(said)) {
      setLook({ accent: said });
      this.showHeader({ clear: false });
      this.ui.note(`ucode is ${look.accent} now — until you close it`);
      return;
    }
    this.lookTurn = true;
    try {
      await this.turn(`Change how ucode or this terminal looks: ${said}`);
    } finally {
      this.lookTurn = false;
    }
  },

  /** /permissions [ask|auto]: whether commands are asked about, and what is always allowed. */
  async cmdPermissions(arg) {
    const want = arg.trim().toLowerCase();
    if (want === 'ask' || want === 'auto') {
      const { projectSettingsFile, readJson, writeJson } = await import('./settings.js');
      const file = projectSettingsFile(this.cwd);
      await writeJson(file, { ...(await readJson(file)), commands: want });
      await this.loadSettings();
    }
    await this.show('Permissions', [
      `  commands  ${blue(this.settings.commands === 'ask' ? 'ask first' : 'run without asking')}  ${dim('/permissions ask · /permissions auto')}`,
      `  allowed   ${this.settings.allow.length ? this.settings.allow.join(' · ') : dim('nothing yet — answer "a" at a prompt to add')}`,
    ]);
  },

  /**
   * Look at the running app, because the user asked to.
   *
   * This used to happen on its own, which meant a browser being driven while
   * someone was reading, and a window taking the screen mid-thought. It is
   * the same check as before; the difference is who starts it.
   */
  async cmdLook(url) {
    const { lookAtApp } = await import('../tools/browser.js');
    const server = runningServers().at(-1);
    const at = (url ?? '').trim() || server?.url;
    if (!at) {
      this.ui.write(theme.warn('  nothing is running to look at.'));
      this.ui.note('start the app first, or pass a URL: /look http://localhost:3000');
      return;
    }
    this.ui.toolCall(`Looking at ${at}`);
    try {
      const out = await lookAtApp({ url: at });
      this.ui.write(out.content);
      // The model gets it too, so the next thing it says is about what is
      // actually on the page rather than what it believes it built.
      this.push({ role: 'user', content: `I looked at ${at}. This is what is there:

${out.content}` });
    } catch (err) {
      this.ui.write(theme.error(`  ${err.failed ?? err.message}`));
    }
  },

  /**
   * Take back what ucode changed, and nothing else.
   *
   * Every turn has a copy of the project from before it and from after it, so
   * only the files the turn changed come back, and only when they are still as
   * ucode left them. A file you edited afterwards is mixed with the undo when
   * git can do that cleanly, otherwise it stays as you have it and is named.
   * Files the turn did not change, and files you made, are never touched.
   */
  async cmdUndo(arg = '') {
    const n = Math.max(1, Number.parseInt(arg, 10) || 1);
    const usable = await this.snaps?.ready();
    const mark = (out) => (complete(out) ? theme.ok('✓') : theme.warn('!'));
    if (!this.undoStack?.length) {
      // No turn kept (nothing changed yet, or ucode was closed since): the files ucode wrote itself this turn, if any.
      if (!changedCount()) {
        this.ui.note(this.undoNotKept ? 'nothing to undo — ucode did not keep the undo list of that conversation when it was closed.'
          : usable ? (this.snaps.trouble ? `nothing to undo — ucode could not keep a copy of the project for the last turn (${this.snaps.trouble}).` : 'nothing to undo — the last turn changed no files.')
            : `nothing to undo — ucode keeps no copies of this folder: ${this.snaps?.why ?? 'it is not set up'}.`);
        return;
      }
      const out = relativeTo(this.cwd, await undoTurn());
      const [first, ...rest] = describeUndo(out);
      this.ui.write(`  ${mark(out)} ${first}${usable ? '' : ` (only the files ucode wrote itself: ${this.snaps?.why ?? 'no copies of this folder'})`}`);
      for (const line of rest) this.ui.write(`    ${line}`);
      return;
    }
    const take = Math.min(n, this.undoStack.length);
    const undone = this.undoStack.splice(this.undoStack.length - take, take);
    const target = undone[0];
    const out = await revertEntries(undone, { cwd: this.cwd, snaps: this.snaps });
    // A file that could not be put back stays in the list, so /undo can try it again once the lock is gone;
    // only what did come back can be redone.
    const bad = new Set(out.bad);
    const left = undone.map((e) => (e.changes?.some((c) => bad.has(c)) ? { ...e, changes: e.changes.filter((c) => bad.has(c)) } : null)).filter(Boolean);
    const done = undone.map((e) => (e.changes ? { ...e, changes: e.changes.filter((c) => !bad.has(c)) } : e)).filter((e) => !e.changes || e.changes.length);
    this.undoStack.push(...left);
    // The turns' messages go too, kept for /redo (opencode hides, then commits) - when all of it came back.
    // Only this conversation's own turns: a turn from before /new or /resume leaves the chat alone.
    const here = target.sid === this.session.id && !left.length;
    const messages = here && target.at != null ? this.session.messages.splice(target.at) : [];
    let working = [];
    if (here && target.folds === (this.folds ?? 0) && this.working.length >= target.wat) working = this.working.splice(target.wat);
    else if (messages.length) this.working = [...this.session.messages]; // folded since: rebuilt from the record
    if (done.length) (this.redoStack ??= []).push({ undone: done, messages, working, sid: this.session.id });
    await this.persist();
    if (messages.length) { this.showHeader(); this.replayTail(); }
    const [first, ...rest] = describeUndo(out);
    this.ui.write(`  ${mark(out)} ${first} — ${complete(out) ? 'back to before' : 'not all of it is back to before'} "${clip(target.input, 50)}"`);
    for (const line of [...rest, ...(usable ? this.snaps.notes() : [])]) this.ui.write(`    ${line}`);
    if (!usable) this.ui.write(`    only the files ucode wrote itself: ${this.snaps?.why ?? 'no copies of this folder'}`);
  },

  /** install_plugin: into ~/.ucode/plugins, listed in settings, loaded now. */
  async installPlugin(source) {
    const dir = path.join(HOME, 'plugins');
    await mkdir(dir, { recursive: true });
    const fail = (failed) => { throw new ToolFailure({ kind: 'plugin_failed', attempted: `installing ${source}`, failed, fix: 'Check the name or link, or look up the right one with web_search.' }); };
    const npmName = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(@[\w.^~-]+)?$/i.test(source) && !source.includes('..');
    if (!/^https:\/\//.test(source) && !npmName) fail('that is not an npm package name or an https link');
    // An add-on runs on every launch, so it is never installed without a yes.
    await confirm(`install the add-on ${source}`, 'It will run on this computer every time ucode starts.', 'trust');
    let files;
    if (/^https:\/\//.test(source)) {
      const res = await fetch(source).catch((e) => fail(e.message));
      if (!res.ok) fail(`the link answered ${res.status}`);
      const file = path.join(dir, path.basename(new URL(source).pathname).replace(/[^\w.-]/g, '') || 'plugin.js');
      await writeFile(file, await res.text(), 'utf8');
      files = [file];
    } else {
      const { code, output } = await runHook(`npm i --ignore-scripts --prefix "${dir}" ${source}`, { cwd: dir, timeout: 180_000 });
      if (code !== 0) fail(clip(output, 400));
      const name = source.replace(/(.)@[^/]*$/, '$1');
      const { USER_SETTINGS, readJson, writeJson } = await import('./settings.js');
      const s = await readJson(USER_SETTINGS);
      await writeJson(USER_SETTINGS, { ...s, plugin: [...new Set([...(s.plugin ?? []), name])] });
      files = await pluginFiles(dir, [name]).then((f) => f.slice(-1)).catch((e) => fail(e.message));
    }
    this.plugins ??= { tools: [], before: [], after: [], problems: [] };
    const before = this.plugins.tools.length, problems = this.plugins.problems.length;
    await loadPlugins(files, this.cwd, this.plugins);
    if (this.plugins.problems.length > problems) fail(this.plugins.problems.at(-1));
    const added = this.plugins.tools.slice(before).map((t) => t.name);
    return { content: `Installed and on. New tools: ${added.join(', ') || 'none (it adds hooks)'}.`, summary: `plugin ${source} installed` };
  },

  /** /redo: what the last /undo took back — files and messages — returns, by the same rules as /undo. */
  async cmdRedo() {
    const last = this.redoStack?.pop();
    if (!last) { this.ui.note('nothing to redo'); return; }
    const out = await revertEntries(last.undone, { redo: true, cwd: this.cwd, snaps: this.snaps });
    if (last.sid === this.session.id) {
      this.session.messages.push(...last.messages);
      if (last.working.length) this.working.push(...last.working); else this.working = [...this.session.messages];
    }
    this.undoStack.push(...last.undone);
    await this.persist();
    this.showHeader();
    this.replayTail();
    const [first, ...rest] = describeUndo(out, { redo: true });
    this.ui.write(`  ${complete(out) ? theme.ok('✓') : theme.warn('!')} redone — ${first}`);
    for (const line of rest) this.ui.write(`    ${line}`);
  },

  /** /fork: a new conversation holding everything before a message you pick. */
  async cmdFork() {
    const users = this.session.messages.map((m, i) => [m, i]).filter(([m]) => m.role === 'user' && typeof m.content === 'string' && m.content.trim() && !m.skill);
    if (!users.length) { this.ui.note('nothing to fork from yet'); return; }
    if (!this.canPick('/fork')) return;
    const pick = await this.ui.pick(users.map(([m]) => clip(m.content.split('\n')[0], 70)).reverse(), { title: 'Fork from message' });
    if (pick == null) return;
    const [, at] = users[users.length - 1 - pick];
    const parent = this.session;
    this.session = { ...newSession(this.cwd), title: `fork: ${parent.title}`, messages: parent.messages.slice(0, at) };
    this.working = [...this.session.messages];
    this.undoStack = []; this.redoStack = [];
    await this.persist();
    this.showHeader();
    this.replayTail();
    this.ui.note(`forked — this is a new conversation; "${clip(parent.title, 40)}" is unchanged`);
  },

  /** /export: the conversation as markdown, opened in $EDITOR when there is one. */
  async cmdExport() {
    const body = this.session.messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim() && !m.skill)
      .map((m) => `## ${m.role === 'user' ? 'You' : 'ucode'}\n\n${m.content.trim()}`).join('\n\n');
    const file = path.join(HOME, 'exports', `${this.session.id}.md`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `# ${this.session.title}\n\n${body}\n`, 'utf8');
    const editor = process.env.VISUAL || process.env.EDITOR;
    if (editor) spawn(editor, [file], { shell: true, stdio: 'ignore', detached: true }).unref();
    this.ui.note(`exported to ${file}`);
    return file;
  },

  /** /children: the helpers' own conversations (opencode's subagent picker). */
  async cmdChildren() {
    const kids = this.session.children ?? [];
    if (!kids.length) { this.ui.note('no helper conversations yet'); return; }
    if (!this.canPick('/children')) return;
    const pick = await this.ui.pick(kids.map((k) => `${k.name} · ${k.messages.length} messages`), { title: 'Helper conversations' });
    if (pick == null) return;
    const lines = kids[pick].messages.filter((m) => m.role !== 'system').flatMap((m) => [
      m.role === 'user' ? blue('› task') : m.role === 'tool' ? dim(`  ${m.name}`) : '',
      ...String(m.content || (m.toolCalls ?? []).map((c) => `→ ${c.name}`).join(' ')).split('\n').slice(0, 12).map((l) => `  ${l}`),
    ]).filter(Boolean);
    await this.show(kids[pick].name, lines);
  },

  /**
   * Everything ucode can do, in words, grouped by what a person wants to do.
   * /help shows all of it; typing "/" shows the commands from it with the same
   * sentences. Nothing is left out because it is advanced.
   */
  helpGroups() {
    const groups = [
      ['Get started', [
        ['/help', 'this list: every command, key and option'],
        ['/init', `read this project and write ${MEMORY_FILE}, a note about it`],
        ['/resume', 'pick up an earlier conversation (also /session, /sessions); /session delete 2,5 removes saved ones'],
        ['/new', 'save this conversation and start a fresh one'],
        ['/remember <note>', `add a standing note to ${MEMORY_FILE} that ucode reads every time`],
        ['/clear', 'clear the screen, keep the conversation'],
        ['/exit', 'save and quit (also ctrl+d, or /quit)'],
      ]],
      ['While it works', [
        ['esc', 'stop what it is doing right now'],
        ['type anything', 'while it works: your words are added to the job'],
        ['ctrl+c', 'stop what it is doing; with nothing running it clears what you typed'],
        ['shift+tab', 'switch between build (can edit) and plan (only reads); ctrl+b does the same, ucode --plan starts in plan'],
        ['/compact', 'sum up the earlier messages now, to free up room'],
        ['/stats', 'time, model steps, tokens and requests this session (also /status)'],
        ['/agent', 'pick which agent does the work'],
        ['/children', 'what the helpers did, one by one'],
        ['helpers', 'in a git project, helpers working together each get their own copy and are merged back; a clash is shown to you, not lost'],
        ['/tasks', 'commands running in the background: /tasks 2 shows what task 2 printed, /tasks stop 2 stops it (all of them stop when ucode closes)'],
        ['/look [url]', 'open the running app and say what is on the page'],
        ['/deploy [folder]', 'put the app online and get its link'],
        ['/search <words>', 'look something up on the web'],
      ]],
      ['See and undo changes', [
        ['/diff', 'the real changes this session, line by line (/diff last: only the last turn)'],
        ['/undo [n]', 'put the project back as it was before the last turn, or the last n'],
        ['/redo', 'bring back what the last /undo took away'],
        ['/fork', 'start a new conversation from an earlier message'],
        ['/commit [message]', 'commit the changes to git, with a message written for you'],
        ['/review', 'check the changes that are not committed for bugs, changing nothing'],
        ['/export', 'save the conversation as a text file'],
        ['/copy', 'copy the last reply'],
      ]],
      ['Models and keys', [
        ['/key', 'use the free shared service, or your own provider and key (/key remove goes back)'],
        ['/model [name]', "pick one of your provider's models"],
        ['/privacy', 'where your messages and your code go'],
        ['/doctor', 'check that everything ucode needs is working'],
      ]],
      ['Projects and add-ons', [
        ['/skills', 'what ucode knows how to do: notes in .ucode/skills, yours or built in'],
        ['/mcp', 'the add-ons (MCP servers) that are connected; add one with: ucode mcp add <name> <command>'],
        ['/mcp login <name>', 'sign in to a remote add-on that asks for it (opens your browser); /mcp logout <name> signs out'],
        ['agents', 'helpers you describe in .ucode/agents/<name>.md; hand them work with @name and the task'],
        ['GitHub Action', 'run ucode from an issue or pull request comment (/ucode <request>): see action.yml in the ucode repository'],
        ['hooks', 'commands that run after each edit or before each command, set in .ucode/settings.json'],
        ['plugins', 'extra tools for ucode, written in .ucode/plugins'],
        ['your commands', '.ucode/commands/<name>.md becomes /name; its first line is shown here'],
        ['@', 'type @ and part of a file name, then tab: puts that file in your message'],
        ['+ file', 'the button (or ctrl+o) that adds a picture or a file to your message'],
      ]],
      ['Settings and help', [
        ['/permissions', 'ask before running commands, or run them freely; what is always allowed'],
        ['/sandbox [on|off]', 'fence commands so they can write only to this project, temp and package caches (macOS and Linux; off by default)'],
        ['/theme [what]', 'change how ucode or your terminal looks, or just ask in words'],
        ['/rename <name>', 'give this conversation a name'],
        ['enter', 'send. A new line: shift+enter, alt+enter, ctrl+j, or end the line with \\'],
        ['↑ ↓ home end', 'earlier messages; ← → home end and ctrl+← → move; ctrl+w, ctrl+u, ctrl+k delete'],
        ['pgup pgdn', 'scroll the conversation (the mouse wheel does too)'],
        ['ctrl+x', 'then u undo, r redo, x export, n new, l conversations, t themes, a agents, q quit'],
        ['ucode -p "task"', 'one task with no keyboard, for scripts: prints the answer and exits'],
        ['', '  also --output-format text|json|stream-json (--json is json), --model, --max-steps, -y yes to all'],
        ['ucode -c', 'pick up the last conversation here (ucode --resume <id> picks one)'],
        ['ucode -C <dir>', 'work in another folder; --debug shows details when something breaks'],
        ['ucode mcp list', 'the add-ons from the command line; ucode mcp remove <name> takes one away'],
        ['ucode mcp login <name>', 'sign in to a remote add-on from the command line (opens your browser); ucode mcp logout <name> signs out'],
        ['ucode acp', 'for editors that speak the Agent Client Protocol (Zed, JetBrains): the editor starts it and ucode works inside it'],
        ['ucode doctor', 'the same check as /doctor, without opening ucode'],
        ['ucode -h, -v', 'ucode --help lists the options; ucode --version prints the version'],
      ]],
    ];
    const own = [...(this.commands?.values() ?? [])].map((c) => [`/${c.name}`, `yours: ${c.description}`]);
    if (own.length) groups.find(([title]) => title === 'Projects and add-ons')[1].push(...own);
    return groups;
  },

  /** The slash commands with what each does: the list that opens on "/". */
  helpRows() {
    return this.helpGroups().flatMap(([, rows]) => rows).filter(([command]) => command.startsWith('/'));
  },

  /** The palette's list: each command by its bare name, with what it does. */
  paletteList() {
    return this.helpRows().map(([command, what]) => ({ name: command.split(' ')[0], what }));
  },

  cmdHelp() {
    const out = [];
    for (const [title, rows] of this.helpGroups()) {
      out.push(`  ${blue.bold(title)}`);
      for (const [command, what] of rows) out.push(`    ${command ? blue(command.padEnd(18)) : ' '.repeat(18)} ${dim(what)}`);
      out.push('');
    }
    // The licence's "Appropriate Legal Notices": who made it, the licence, no warranty.
    out.push(dim(`  ucode ${VERSION} · ${CREDIT} · free software under the AGPL-3.0, with no warranty — see LICENSE and NOTICE`));
    return this.show('Everything ucode can do', out);
  },

  /** Information for the user: a popup where there is a screen to draw it on, lines where there is not. */
  async show(title, lines) {
    if (this.ui.panel) { await this.ui.panel(title, lines); return; }
    this.ui.blank();
    this.ui.write(`  ${blue(title)}`);
    for (const line of lines.slice(0, lines.findLastIndex((l) => l !== '') + 1)) this.ui.write(line);
    this.ui.blank();
  },

  /**
   * One row per saved conversation.
   *
   * A list of titles and timestamps is not enough to recognise your own work
   * by — half of them start "Fix the". So each row carries what it was about
   * and how far it got, and the ones from this folder are marked, because that
   * is nearly always the one being looked for.
   */
  describeSession(s, width, i) {
    const room = Math.max(24, Math.min(46, width - 34));
    const mark = s.mine ? blue('●') : dim('○');
    const when = relativeTime(s.updatedAt).padEnd(9);
    const turns = `${s.turns} turn${s.turns === 1 ? '' : 's'}`.padEnd(9);
    const where = s.mine ? 'here' : shortenPath(s.cwd, 26);

    return {
      // Numbered in the picker, so /session delete 3 has something to point at.
      label: `${i === undefined ? '' : `${dim(String(i + 1).padStart(2))} `}${mark} ${clip(s.title, room).padEnd(room)}  ${dim(when)}${dim(turns)}${dim(where)}`,
      sub: s.preview ? dim(`     ${clip(s.preview, width - 10)}`) : '',
    };
  },

  async cmdSessions(arg) {
    if (arg === '--clear' || arg === 'clear') {
      const yes = await this.ui.confirm({
        action: 'delete every saved conversation',
        detail: 'This cannot be undone.',
        risk: 'write',
      });
      if (!yes) {
        this.ui.note('cancelled');
        return;
      }
      await removeAll();
      this.ui.note('all sessions deleted');
      return;
    }

    // /session delete 3   or   /session delete 2,5,7
    const del = /^(?:delete|del|rm|remove)\b\s*(.*)$/i.exec(arg ?? '');
    if (del) return this.deleteSessions(del[1]);

    const sessions = await list({ cwd: this.cwd });
    if (!sessions.length) {
      this.ui.note('no saved conversations yet');
      return;
    }

    for (const bad of sessions.unreadable ?? []) {
      this.ui.write(theme.warn(`  could not read session file: ${bad}`));
    }

    const shown = sessions.slice(0, 25);
    const width = this.ui.width ? this.ui.width() : 80;
    let index;

    if (arg) {
      const n = Number(arg);
      if (!Number.isInteger(n) || n < 1 || n > shown.length) {
        this.ui.write(theme.warn(`  "${arg}" is not one of 1-${shown.length}`));
        return;
      }
      index = n - 1;
    } else if (this.ui.pick) {
      // The picker stays open while you delete, so clearing out several old
      // conversations is d d, d d, d d — then Enter on the one you want.
      let active = 0;
      for (;;) {
        const here = shown.filter((s) => s.mine).length;
        const picked = await this.ui.pick(
          shown.map((s, i) => this.describeSession(s, width, i)),
          {
            title: 'Resume a conversation',
            active,
            deletable: true,
            hint:
              `↑↓ move · enter to continue · d twice to delete · esc to cancel` +
              (here ? ` — ${here} from this folder` : ''),
          }
        );
        if (picked === null) return;
        if (typeof picked === 'object' && picked.delete !== undefined) {
          const doomed = shown[picked.delete];
          active = picked.delete;
          if (doomed.id === this.session.id) {
            this.ui.flash?.('that is the conversation you are in — /new first, then delete it');
            continue;
          }
          await remove(doomed.id);
          shown.splice(picked.delete, 1);
          this.ui.flash?.(`deleted · ${clip(doomed.title, 50)}`);
          if (!shown.length) {
            this.ui.note('no saved conversations left');
            return;
          }
          active = Math.min(active, shown.length - 1);
          continue;
        }
        index = picked;
        break;
      }
    } else {
      this.ui.blank();
      this.ui.note('/session delete <number> removes one, or several: /session delete 2,5');
      index = await this.ui.choose(
        'continue which?',
        shown.map((s, i) => this.describeSession(s, width, i).label)
      );
      if (index === null) return;
    }

    if (this.session.messages.length) await this.persist();
    if (await this.resume(shown[index].id)) {
      this.showHeader();
      this.replayTail();
    }
  },

  /** /session delete 3, or 2,5,7 — numbers as the session list shows them. */
  async deleteSessions(spec) {
    const sessions = (await list({ cwd: this.cwd })).slice(0, 25);
    const numbers = [...new Set(String(spec).split(/[\s,]+/).filter(Boolean).map(Number))];
    const bad = numbers.filter((n) => !Number.isInteger(n) || n < 1 || n > sessions.length);
    if (!numbers.length || bad.length) {
      this.ui.write(theme.warn(`  usage: /session delete <number>[,<number>…] — numbers from 1 to ${sessions.length}`));
      return;
    }
    for (const n of numbers) {
      const s = sessions[n - 1];
      if (s.id === this.session.id) {
        this.ui.note(`skipped ${n} — that is the conversation you are in`);
        continue;
      }
      await remove(s.id);
      this.ui.note(`deleted ${n} · ${s.title}`);
    }
  },

  async resume(id) {
    try {
      const loaded = await load(id);
      this.session = loaded;
      this.redoStack = [];
      // What each turn changed was saved with the conversation: with it, /undo works as before closing.
      // A conversation saved by an older ucode has none, and /undo says why.
      this.undoStack = Array.isArray(loaded.undo) ? loaded.undo : [];
      this.undoNotKept = !Array.isArray(loaded.undo) && loaded.messages.some((m) => m.role === 'user');
      // The folded copy, when the conversation had been folded: what was sent is what carries on.
      this.working = [...(loaded.working ?? loaded.messages)];
      this.loaded = new Set(loaded.messages.filter((m) => m.skill).map((m) => m.skill));
      this.short = new Set(loaded.messages.filter((m) => m.skill && m.short).map((m) => m.skill));
      return true;
    } catch (err) {
      this.ui.error(err, { debug: this.debug });
      if (!this.ui.noKeyboard) this.ui.note('Starting a fresh one instead.');
      return false;
    }
  },

  /** The whole conversation back on screen, so a resumed session reads like it never closed. */
  replayTail() {
    for (const m of this.session.messages) {
      if (m.role === 'user' && m.content?.trim()) {
        if (this.ui.userMessage) this.ui.userMessage(m.content, { silent: true });
        else this.ui.write(`${blue('›')} ${dim(String(m.content).split('\n')[0])}`);
      } else if (m.role === 'assistant' && m.content?.trim() && !m.toolCalls?.length) {
        this.ui.assistant(m.content, { replay: true, silent: true });
      }
    }
    if (this.ui.scroll !== undefined) this.ui.scroll = 0;
    this.ui.render?.();
    if (this.session.messages.length) this.ui.write(dim('  ── picking up here ──\n'));
  },

  /** Add a line to this project's UCODE.md, read at the start of every turn. */
  async cmdRemember(note) {
    if (!note) {
      this.ui.note(`usage: /remember <something ucode should always know here> — saved to ${MEMORY_FILE}`);
      return;
    }
    try {
      const file = await remember(this.cwd, note);
      this.ui.note(`remembered · ${path.relative(this.cwd, file) || MEMORY_FILE}`);
    } catch (err) {
      this.ui.error(new Failure({
        kind: 'memory_unwritable',
        attempted: `saving to ${MEMORY_FILE}`,
        failed: err.message,
        fix: 'Check that this folder is writable.',
      }), { debug: this.debug });
    }
  },

  async cmdNew() {
    if (this.session.messages.length) {
      await this.persist();
      this.ui.note(`saved · ${this.session.title}`);
    }
    this.session = newSession(this.cwd);
    this.working = [];
    this.redoStack = [];
    this.loaded = new Set();
    this.short = new Set();   // loaded as a digest, so load_skill can still fetch the whole thing
    this.showHeader();
  },

  async cmdSkills() {
    // Re-read from disk. Skills load once at startup, so one written during
    // this session would otherwise stay invisible — and load_skill would fail
    // on a name the user can see in the folder.
    this.skills = await loadSkills({ cwd: this.cwd });
    await this.loadAgents();
    for (const problem of this.skills.problems ?? []) {
      this.ui.write(theme.warn(`  skill not loaded: ${problem}`));
    }

    if (!this.skills.length) {
      this.ui.note('no skills found — add a folder with a SKILL.md under .ucode/skills');
      return;
    }

    await this.show('Skills', [
      ...this.skills.flatMap((s) => {
        const live = this.loaded.has(s.name);
        const how = live && this.short.has(s.name) ? dim('  · short form') : '';
        const auto = s.triggers.length ? dim('  · loads itself') : '';
        return [`  ${live ? blue('●') : dim('○')} ${blue(s.name)}${how}${auto}`, `    ${dim(s.description)}`];
      }),
      '',
      dim('  ● already loaded here · ucode pulls one in when the task matches'),
    ]);
  },

  async cmdSearch(query) {
    if (!query) {
      this.ui.note('usage: /search <what you want to look up>');
      return;
    }
    await this.turn(
      `Search the web for: ${query}\n\nUse web_search, then summarise what you found and cite the URLs.`
    );
  },

  /** Copy the last reply. Every platform ships a clipboard pipe. */
  async cmdCopy() {
    const last = [...this.session.messages]
      .reverse()
      .find((m) => m.role === 'assistant' && m.content?.trim());

    if (!last) {
      this.ui.note('nothing to copy yet');
      return;
    }

    const tool = process.platform === 'win32' ? 'clip'
      : process.platform === 'darwin' ? 'pbcopy'
      : 'xclip -selection clipboard';

    try {
      await new Promise((resolve, reject) => {
        const child = spawn(tool, { shell: true, windowsHide: true });
        child.on('error', reject);
        child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
        child.stdin.end(last.content);
      });
      const lines = last.content.split('\n').length;
      this.ui.note(`copied ${lines} line${lines === 1 ? '' : 's'}`);
    } catch (err) {
      this.ui.error(new Failure({
        kind: 'clipboard_failed',
        attempted: 'copying the last reply',
        failed: `${tool} could not run: ${err.message}`,
        fix: process.platform === 'linux'
          ? 'Install xclip (apt install xclip), or select the text with the mouse.'
          : 'Select the text with the mouse instead.',
      }), { debug: this.debug });
    }
  },
};
