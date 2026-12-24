// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/** agent-dispatch.js — running one tool call and reporting what came back. Methods of Agent; loop.js puts them on it. */

import { Declined, ToolFailure } from './failure.js';
import { FILE_WRITES, MUTATING, PARALLEL_SAFE, runTool } from '../tools/index.js';
import { LOOKUP_NUDGE, PAGE, QUIET, WHOLE_READ_LINES, countDiff, countTool, pathsOf, trace } from './agent-shared.js';
import { MAX_FILE_OUTPUT, allowedNow, confirm, namedPage, turnSignal } from '../tools/shared.js';
import { McpHub, USER_MCP, addServer, projectMcpFile } from './mcp.js';
import { TERMINAL_NAMES, customizeTerminal, detectTerminal, resetTerminal } from './terminal.js';
import { WHOLE_WRITES, fileKey, stillAbove, wholeReadAbove } from './thin.js';
import { clip, normaliseColour, setLook } from '../ui/theme.js';
import { existsSync } from 'node:fs';
import { findSkill, skillMessage } from './skills.js';
import { list, titleFrom } from './history.js';
import { normaliseFiles, toNamedPage } from '../tools/scaffold.js';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { noteChange } from './undo.js';
import { runHook } from './settings.js';

/** Tools that change files without saying which. */
const UNSAID_WRITES = new Set(['run_command', 'run_commands', 'create_app', 'add_block', 'deploy']);

export const methods = {

  reportResult(call, out) {
    // A build or type check that just passed already verified everything
    // changed so far; the automatic check at the end would only repeat it.
    if (call.name === 'run_command' && out.exitCode === 0 &&
        /(?:next build|npm run build|pnpm (?:run )?build|tsc)/.test(call.args?.command ?? '')) {
      // The pages stay. A build proves the project compiles, which is not the
      // same claim as the page working — and clearing everything here meant a
      // Next.js app, where a passing `npm run build` is part of every turn,
      // never reached the look at all. That is the one check that opens the
      // thing and presses its buttons, skipped on the whole framework.
      const pages = [...(this.sinceCheck ?? [])].filter((f) => PAGE.test(f));
      this.sinceCheck?.clear();
      for (const p of pages) this.sinceCheck?.add(p);
    }
    if (!QUIET.has(call.name)) this.ui.toolResult(out.summary);
    // The change as its two numbers, not as a copy of the file. The diff rows
    // are still built by the tool — the model reads them in the result — they
    // simply do not go on screen.
    if (out.diff?.length) this.ui.diffStat?.(countDiff(out.diff));
    // A look is the most thorough thing ucode runs — two widths, screenshots,
    // a designer's review, and now the app actually driven — and it was the
    // quietest line on screen, saying only that it had happened. Its verdict
    // goes on the same line, the way a change carries its two numbers.
    // Which app folders this turn actually made, so a second one can be
    // refused before it is built and any leftovers can be counted at the end.
    if (WHOLE_WRITES.has(call.name)) for (const f of this.writesOf(call)) this.wrote?.set(f.abs, f.size);
    if (call.name === 'create_app' && call.args?.folder) {
      const made = path.resolve(this.cwd, String(call.args.folder));
      // A page written into the root is not an app folder: the root holds the user's other files.
      if (made !== path.resolve(this.cwd) && !(this.apps ??= []).includes(made)) this.apps.push(made);
      if (call.args.name) this.appName = String(call.args.name);
      this.appTemplate = String(call.args.template || 'plain-html');
    }

    if (call.name === 'look_at_app') {
      const found = /^(\d+) problem/.exec(out.summary ?? '');
      this.ui.runStat?.(found ? `${found[1]} to fix` : 'clean');
    }
    this.push({ role: 'tool', toolCallId: call.id, name: call.name, content: out.content + this.stuckNote(call, { out }) + this.lookupNote(call) });
  },

  /**
   * Reading on and on while ucode's list of errors waits. A live fix round
   * read a 1000-line app.js in seventeen slices, changed nothing, and ran the
   * free key into its per-minute limit: every read resends the conversation.
   */
  lookupNote(call) {
    if (!this.fixing || !PARALLEL_SAFE.has(call.name)) return '';
    if (this.lookups < LOOKUP_NUDGE || this.lookups - this.nudgedAt < LOOKUP_NUDGE) return '';
    this.nudgedAt = this.lookups;
    return `\n\nSTOP reading - that is ${this.lookups} lookups since ucode listed the errors, and nothing has been ` +
      'changed yet. What you need is already above. Make the fix now with edit_file or multi_edit; ucode ' +
      'checks the app again straight after.';
  },

  /** Lines in a file small enough to send whole in one read, or null. */
  async wholeSize(file) {
    try {
      const text = await readFile(path.resolve(this.cwd, file), 'utf8');
      if (text.includes('\0')) return null;
      const lines = text.split('\n').length;
      // The line-number gutter adds about eight characters a line to what read_file sends.
      return lines <= WHOLE_READ_LINES && text.length + lines * 8 <= MAX_FILE_OUTPUT ? { lines } : null;
    } catch {
      return null;
    }
  },

  /** Show a tool failure, hand it to the model, and say if it was bad arguments. */
  reportFailure(call, err) {
    if (!(err instanceof ToolFailure)) throw err;

    // Bad arguments are the model talking to itself. "old_string and new_string
    // are identical" is a correction it will make on the next step, and it means
    // nothing to whoever is watching except that something went wrong. It goes
    // to the model, which can act on it, and not to the screen. A refusal the
    // user made, and anything that actually failed, still shows.
    if (err instanceof Declined) this.ui.toolFailed('declined');
    else if (err.kind !== 'bad_args') this.ui.toolFailed(`${err.kind}: ${err.failed}`);

    // Declines that keep coming are not decisions, they are a wall.
    //
    // A traced build ran 250 steps and 32 minutes before dying on the step
    // limit because every command it tried was declined — a piped session
    // cannot answer "go ahead? [y/N]", so the answer is always no. The model
    // read each refusal as being about that command, picked a different one,
    // and was refused again. Nothing ever told it the refusals were the room
    // rather than the request.
    //
    // Two are a person saying no to two things. The third is the wall, and it
    // is worth naming, because the way out is to finish without commands
    // rather than to keep hunting for one that is allowed.
    this.declines = err instanceof Declined ? (this.declines ?? 0) + 1 : 0;
    this.push({
      role: 'tool',
      toolCallId: call.id,
      name: call.name,
      content: err.forModel()
        + (err instanceof Declined ? '' : this.stuckNote(call, { err }))
        + (this.declines >= 3
          ? '\n\nThat is the third command declined in a row. They are not being refused one by one — '
            + 'nothing can be run in this session at all, and the next one will be declined too. '
            + 'Stop trying to run things: finish the work with the files you have, and say plainly '
            + 'in your reply which steps someone will need to run themselves.'
          : ''),
    });
    return err.kind === 'bad_args';
  },

  /**
   * "Build it in index.html": the page goes where the user said, not into a
   * folder the model made up. Never onto a page that is already there — the
   * user's own, or one written earlier this turn. See toNamedPage.
   */
  aimAtNamedPage(call) {
    if (!WHOLE_WRITES.has(call.name)) return;
    const page = namedPage();
    const isThere = (p) => existsSync(path.resolve(this.cwd, p));
    if (!page || isThere(page)) return;
    const aimed = toNamedPage(call.name, call.args, page, isThere);
    if (aimed) call.args = aimed;
  },

  /** The files a whole-file write names, resolved the way the tool will resolve them. */
  writesOf(call) {
    const a = call.args ?? {};
    const list = call.name === 'write_file' ? [{ path: a.path, content: a.content }] : normaliseFiles(a.files);
    return list
      .filter((f) => typeof f?.path === 'string' && typeof f?.content === 'string')
      .map((f) => ({ abs: path.resolve(this.cwd, f.path), size: f.content.length, path: f.path }));
  },

  /**
   * A model that has just made todo-app/ sometimes writes app.js beside it
   * instead of in it: the page never gets its script, and the hand-over, which
   * watches the app folder, never fires. A bare name the app already has, and
   * this folder does not, goes into the app.
   */
  intoApp(call) {
    const app = this.apps?.at(-1);
    if (!app) return;
    const fix = (p) => {
      if (typeof p !== 'string' || path.isAbsolute(p) || existsSync(path.resolve(this.cwd, p))) return p;
      const inside = path.join(app, p);
      if (path.relative(app, inside).startsWith('..') || !existsSync(inside)) return p;
      return path.relative(this.cwd, inside).split(path.sep).join('/');
    };
    const a = call.args ?? {};
    if (call.name === 'write_file') a.path = fix(a.path);
    else if (call.name === 'batch_write') a.files = normaliseFiles(a.files).map((f) => (f && typeof f === 'object' ? { ...f, path: fix(f.path) } : f));
  },

  async dispatch(call, offered = this.offering) {
    // The model emitted arguments that were not valid JSON. Hand the parser's
    // own complaint straight back so it can correct itself next step.
    if (call.cutOff) {
      throw new ToolFailure({
        kind: 'bad_args',
        attempted: `calling ${call.name}`,
        failed: 'The reply reached its length limit before the arguments were complete, so nothing was run.',
        fix: 'Break it into smaller calls - fewer files, or part of one file at a time - and call it again with complete arguments.',
      });
    }
    if (call.parseError) {
      throw new ToolFailure({
        kind: 'bad_args',
        attempted: `calling ${call.name}`,
        failed: `The arguments were not valid JSON: ${call.parseError}`,
        fix: `Call ${call.name} again with the arguments as one well-formed JSON object.`,
      });
    }

    // A tool that was not offered does not run, whatever the model calls it.
    // The list it is sent is the list that exists: plan mode withholds every
    // tool that writes, and a new project is not sent the ones that look code
    // up — and a model naming one from memory was, until this check, executing
    // it. A withheld tool has to be refused, not just left out of the menu.
    // A worker is checked against its own, narrower list, not the lead's.
    if (!offered?.has(call.name)) {
      throw new ToolFailure({
        kind: 'no_such_tool',
        attempted: `calling ${call.name}`,
        failed: `${call.name} is not available${this.ui.mode === 'plan' ? ' in plan mode' : ' in this project'}.`,
        fix: `Use one of the tools you were given: ${[...offered ?? []].join(', ')}.`,
      });
    }

    // Reading the same unchanged file over and over.
    //
    // A traced build of a one-page app spent 53 of its 80 tool calls on
    // read_file, most of them the same handful of files again and again — six
    // seconds and a few thousand tokens each, for text that was already in the
    // conversation. The prompt has asked it not to since 1.27; asking is not
    // working, so the third read of a file nothing has written to since says
    // so instead of sending the file a third time.
    //
    // Two reads are left alone: the first is the work, and the second is
    // usually a fair re-check after an edit. Only the third is a loop. And it
    // is keyed on the file being untouched since — the moment anything writes
    // to it, the count starts again and a real re-read goes through.
    //
    // Counted per page, not per file: paging through a long file with offset
    // is new text every time, and a live run was refused four pages in a row
    // of a 900-line file it had only ever seen the start of.
    //
    // A write starts the count again (forgetReads). It used to be skipped only
    // while the file sat in sinceCheck, which the checks empty every fix round:
    // after round one, every read of a file the model had just edited was
    // refused as "unchanged", and a live build spent sixty steps being told so.
    if (call.name === 'read_file' && call.args?.path) {
      const file = String(call.args.path);

      // A file that fits is sent whole the first time, and not again until
      // something writes to it. Slices were the loop: a live fix round read one
      // app.js in seventeen of them, never edited, and hit the per-minute limit.
      // The lead only — a worker has its own conversation, without the lead's reads.
      if (offered === this.offering) {
        const whole = `${fileKey(file)}#whole`;
        if (this.reads.has(whole) && wholeReadAbove(this.working, file, this.reads.get(whole))) {
          return {
            content: `All of ${file} is already above: you read the whole file and nothing has written to it ` +
              'since. Use that text instead of reading it again. If something in it needs changing, change it ' +
              'now with edit_file or multi_edit.',
            summary: 'unchanged, already read in full',
          };
        }
        // Marked before the await, so two reads of one file in a parallel batch send it once.
        this.reads.set(whole, call.id);
        const size = await this.wholeSize(file);
        if (size) call.args = { ...call.args, offset: 1, limit: size.lines };
        else this.reads.delete(whole);
      }
      const key = `${fileKey(file)}#${Number(call.args.offset) || 1}:${Number(call.args.limit) || 0}`;
      const seen = (this.reads ??= new Map()).get(key) ?? 0;
      if (seen >= 2 && stillAbove(this.working, file)) {
        this.reads.set(key, seen + 1);
        return {
          content: `You have already read that part of ${file} ${seen} times this turn and nothing has written ` +
          'to it since, so it is unchanged and already above. Use what is there. If you need a part ' +
          'you have lost, say which and read the files you still need together in one read_files.',
          summary: 'unchanged since you last read it',
        };
      }
      this.reads.set(key, seen + 1);
    }

    // A file written this turn, about to be replaced by a sliver of itself.
    // A model that "verifies" by writing again can put a few bytes over a
    // finished app, and the app is gone. Checking a file is a read.
    if (WHOLE_WRITES.has(call.name) && this.wrote?.size) {
      for (const f of this.writesOf(call)) {
        const had = this.wrote.get(f.abs);
        if (had >= 2000 && f.size < had / 4) {
          throw new ToolFailure({
            kind: 'would_shrink',
            attempted: `writing ${f.path}`,
            failed: `You wrote ${f.path} earlier this turn (${had} characters), and this would replace it with ${f.size}.`,
            fix: 'Nothing was written. To check a file, read it with read_files; do not write it again. '
              + 'To change part of it, use edit_file.',
          });
        }
      }
    }

    // Starting a second app instead of fixing the first.
    //
    // A traced build hit a problem in todo/, abandoned it and made todo-fixed/
    // — three create_app calls, two folders, one broken, the app typed twice.
    // Starting over is never the cheap way out of a problem in a file, and it
    // leaves the user to work out which folder is the real one.
    if (call.name === 'create_app' && call.args?.folder && (this.apps ?? []).length) {
      const wanted = path.resolve(this.cwd, String(call.args.folder));
      const already = this.apps.filter((f) => f !== wanted);
      if (already.length && !this.apps.includes(wanted)) {
        const show = already.map((f) => path.basename(f)).join(', ');
        throw new ToolFailure({
          kind: 'already_building',
          attempted: `creating ${call.args.folder}`,
          failed: `You already made ${show} this turn, and it is still there.`,
          fix:
            `Fix ${show} instead of starting again — whatever is wrong with it is a smaller `
            + 'job than writing the whole app a second time, and a half-finished folder left '
            + `beside the real one is worse than either. If ${show} genuinely cannot be saved, `
            + 'delete it first, then create this one.',
        });
      }
    }

    if (call.name === 'write_file' || call.name === 'batch_write') this.intoApp(call);

    if (call.name === 'load_skill') return this.loadSkill(call.args?.name);
    if (call.name === 'update_plan') return this.updatePlan(call.args?.items);
    if (call.name === 'ask_user') return this.askUser(call.args ?? {});
    if (call.name === 'add_mcp') return this.addMcp(call.args ?? {});
    if (call.name === 'install_plugin') return this.installPlugin(String(call.args?.source ?? '').trim());
    const pluginTool = this.plugins?.tools.find((t) => t.name === call.name);
    if (pluginTool) {
      try {
        const r = await this.watching(() => pluginTool.execute(call.args ?? {}, { cwd: this.cwd }));
        return { content: typeof r === 'string' ? r : JSON.stringify(r ?? ''), summary: call.name };
      } catch (err) {
        throw new ToolFailure({ kind: 'plugin_failed', attempted: `running plugin tool ${call.name}`,
          failed: String(err?.message ?? err), fix: 'Try other arguments, or do it another way.' });
      }
    }
    if (call.name === 'delegate') return this.delegate(call.args?.tasks);
    if (call.name === 'change_look') return this.changeLook(call.args ?? {});
    if (call.name === 'change_terminal') return this.changeTerminal(call.args ?? {});
    if (this.mcp?.has(call.name)) return this.callMcp(call);

    // The snapshot /undo goes back to has to be on disk before anything changes.
    if (MUTATING.has(call.name)) {
      this.mutated = true;
      await this.ensureSnapshot();
    }
    if (call.name === 'run_command' || call.name === 'run_commands') await this.beforeCommand(call);

    // Output reaches the screen as the command produces it, so a slow build is
    // something you watch rather than something you sit out in silence.
    if (FILE_WRITES.has(call.name)) await this.beforeWrite(call);
    // The file tools say which files they wrote; these do not, so what they changed is
    // what differs just after them from just before.
    const run = () => runTool(call.name, call.args ?? {}, {
      onOutput: (lines) => this.ui.progress(lines),
      worker: offered !== this.offering, // the note that a task ended is for the lead
    });
    const out = await (UNSAID_WRITES.has(call.name) ? this.watching(run) : run());
    if (FILE_WRITES.has(call.name)) await this.afterEdit(call, out);
    return out;
  },

  /**
   * The copy of the project /diff and the commands' looks compare with. It is taken the first time a turn
   * is about to change something, and the change waits for it: a turn that only reads never pays for it.
   */
  ensureSnapshot() {
    const w = this.snapshotWanted ?? { input: 'a change' };
    this.snapshotting ??= (this.snaps?.take(`before: ${titleFrom(w.input)}`) ?? Promise.resolve(null))
      .then((id) => (id ? { id, ...w } : null), () => null);
    return this.snapshotting;
  },

  /**
   * Run one call that changes files without saying which, and keep what it changed for /undo:
   * the difference of the project just before and just after it. The person's own edits made
   * while the model thought are in neither look, so they are never counted and never undone.
   * (Edits made during the call itself cannot be told from its own.)
   */
  async watching(run) {
    // A helper in its own copy of the project changes that copy, not this folder.
    if (!this.snaps || path.resolve(this.cwd) !== this.snaps.cwd) return run();
    this.mutated = true;
    await this.ensureSnapshot(); // the first look needs the copy from before the turn's first change to compare with
    const w = { mark: await this.snaps.mark().catch(() => null) };
    this.window = w; // a question to the person during the call (see bootstrap) takes the look again after the answer
    try {
      return await run();
    } finally {
      this.window = null;
      if (w.mark) for (const c of await this.snaps.since(w.mark).catch(() => [])) noteChange(path.resolve(this.cwd, c.file), c.was, c.now, c.wm, c.nm);
    }
  },

  /** change_look: ucode's own colours and spinner, saved and shown at once. */
  changeLook(args) {
    const changes = {};
    for (const key of ['accent', 'light', 'deep', 'spinner']) {
      if (args[key] !== undefined) changes[key] = args[key];
    }
    if (!args.reset && !Object.keys(changes).length) {
      throw new ToolFailure({
        kind: 'bad_args', attempted: 'changing how ucode looks',
        failed: 'Nothing to change was given.', fix: 'Pass accent or spinner - or reset: true. The credit under the logo cannot change.',
      });
    }
    for (const key of ['accent', 'light', 'deep']) {
      if (changes[key] && !normaliseColour(changes[key])) {
        throw new ToolFailure({
          kind: 'bad_args', attempted: 'changing ucode\'s colour',
          failed: `"${changes[key]}" is not a colour ucode can read.`, fix: 'Use a hex like "#ff8c2b" or a name like "orange".',
        });
      }
    }
    const now = setLook(changes, { reset: Boolean(args.reset) });
    this.showHeader({ clear: false });
    this.ui.render?.();
    return {
      content: `ucode now looks like this: accent ${now.accent}, spinner ${now.spinner}. It is on screen now and lasts until ucode is closed.`,
      summary: `accent ${now.accent} · ${now.spinner}`,
    };
  },

  /** change_terminal: the terminal window itself, after the user says yes. */
  async changeTerminal(args) {
    const name = TERMINAL_NAMES[detectTerminal()];
    if (args.reset) {
      await confirm(`put ${name} back the way it was`, 'Undoes the changes ucode made to it.', 'write');
      const done = await resetTerminal();
      return { content: done.message, summary: done.ok ? 'terminal reset' : 'nothing to reset' };
    }
    const wanted = Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k} ${v}`);
    await confirm(`change ${name}: ${wanted.join(', ')}`, 'ucode keeps a backup; "/theme terminal reset" puts it back.', 'write');
    let done;
    try {
      done = await customizeTerminal(args);
    } catch (err) {
      throw new ToolFailure({ kind: 'bad_args', attempted: `changing ${name}`, failed: err.message, fix: 'Correct the values and try again.' });
    }
    if (!done.ok) {
      throw new ToolFailure({ kind: 'not_supported', attempted: `changing ${name}`, failed: done.message, fix: 'Tell the user what this terminal allows instead.' });
    }
    return { content: done.message, summary: 'terminal changed' };
  },

  /** add_mcp: save the server, then start it in this session. */
  async addMcp({ name, command, args, url, headers, project }) {
    const fail = (failed, fix) => { throw new ToolFailure({ kind: 'bad_args', attempted: `adding MCP server ${name}`, failed, fix }); };
    if (!/^[\w.-]{1,40}$/.test(String(name ?? ''))) fail('the name must be letters, digits, - _ . only', 'Pick a short plain name.');
    if (!command && !/^https?:\/\//.test(String(url ?? ''))) fail('neither a command nor an http(s) url was given', 'Give command (and args) for a local server, or url for a remote one.');
    const spec = command
      ? { command: String(command), args: Array.isArray(args) ? args.map(String) : [] }
      : { url: String(url), ...(headers && typeof headers === 'object' ? { headers } : {}) };
    // Always asked, whatever the settings: it is saved for good, runs on every
    // future start, and ${VARS} in it are filled from the environment.
    await confirm(
      `add the add-on "${name}" for good`,
      spec.command ? `It runs this on your computer every time ucode starts:\n${[spec.command, ...spec.args].join(' ')}` : `It connects to ${spec.url} every time ucode starts.`,
      'trust', null,
    );
    const file = project ? projectMcpFile(this.cwd) : USER_MCP;
    // A file with a mistake in it is left as it is: saving would wipe what the user wrote.
    const save = () => addServer(file, name, spec).catch((err) => { fail(err.message, 'Tell the user in one plain sentence which file to fix.'); });
    if (this.mcp?.servers.get(name)?.ok) {
      await save();
      return { content: `Saved ${name} to ${file}. A server of that name is already running; the new settings apply next time ucode starts.`, summary: `saved ${name}` };
    }
    this.mcp ??= new McpHub();
    this.mcp.servers.delete(name);
    // Tried as a project's server would be: the model wrote it, so it gets none of ucode's own keys.
    const s = (await this.mcp.start([{ name, ...spec, project: true }], { cwd: this.cwd })).find((x) => x.name === name);
    if (!s?.ok && !s?.needsLogin) fail(`it did not start, so it was not saved: ${s?.error ?? 'no answer'}`, 'Check the command or URL in its docs and call add_mcp again.');
    await save();
    if (s.needsLogin) return { content: `Saved ${name} to ${file}. It needs the user to sign in first: tell them to type /mcp login ${name}.`, summary: `${name} needs a sign-in` };
    return { content: `Installed ${name} (saved to ${file}) and connected: ${s.tools} tools, usable now.`, summary: `${name} connected` };
  },

  /** A tool from an MCP server: asked about first, unless always allowed. */
  async callMcp(call) {
    const subject = `mcp:${call.name}`;
    if (!allowedNow(subject)) {
      await confirm(`use ${call.name}`, clip(JSON.stringify(call.args ?? {}), 300), 'mcp', subject);
    }
    let answer;
    try {
      answer = await (this.mcp.readOnly?.(call.name) ? this.mcp.call(call.name, call.args ?? {}) : this.watching(() => this.mcp.call(call.name, call.args ?? {})));
    } catch (err) {
      throw new ToolFailure({
        kind: 'mcp_failed',
        attempted: `calling ${call.name}`,
        failed: err.message,
        fix: 'Try once more if it looks temporary; otherwise carry on without it and say so.',
      });
    }
    if (answer.isError) {
      throw new ToolFailure({
        kind: 'tool_error',
        attempted: `calling ${call.name}`,
        failed: clip(answer.text, 2000),
        fix: 'Correct the arguments and call it again, or carry on without it.',
      });
    }
    return { content: answer.text, summary: `${this.mcp.serverOf(call.name)} answered` };
  },

  /** beforeCommand hooks: any that exits non-zero stops the command. */
  async beforeCommand(call) {
    const hooks = this.hooks('beforeCommand');
    if (!hooks.length) return;
    const commands = call.name === 'run_commands'
      ? (Array.isArray(call.args?.commands) ? call.args.commands : []).map((c) => c?.command)
      : [call.args?.command];
    for (const command of commands.filter(Boolean)) {
      for (const hook of hooks) {
        const { code, output } = await runHook(hook, { cwd: this.cwd, env: { UCODE_COMMAND: String(command) }, signal: turnSignal() });
        if (code !== 0) {
          throw new ToolFailure({
            kind: 'blocked_by_hook',
            attempted: `running ${clip(String(command), 80)}`,
            failed: `A beforeCommand hook stopped it (${hook}): ${clip(output || `exit ${code}`, 500)}`,
            fix: 'Do it another way, or ask the user to change the hook in .ucode/settings.json.',
          });
        }
      }
    }
  },

  /** afterEdit hooks (a formatter, say) on the files a write just changed. */
  async afterEdit(call, out) {
    const hooks = this.hooks('afterEdit');
    const files = pathsOf(call);
    await this.afterWrite(call, out, files);
    // Language servers hear about the write; their errors come with a later result.
    // They load the project's own TypeScript, so in a folder that came with code they wait for its yes.
    const may = this.ui.headless || !this.codeAsk || this.codeAllowed === true || this.isOwnApp?.(this.cwd);
    if (this.lsp && may && call.name !== 'create_app') for (const f of files) this.lsp.touch(path.resolve(this.cwd, f));
    if (!hooks.length || !files.length) return;
    for (const hook of hooks) {
      const { code, output } = await runHook(hook, { cwd: this.cwd, files });
      if (code !== 0 && out && typeof out.content === 'string') {
        out.content += `\n\n(The afterEdit hook \`${hook}\` failed: ${clip(output || `exit ${code}`, 400)})`;
      }
    }
  },

  /** Run a call and settle to { out } or { err } — never throws. */
  async execute(call, offered = this.offering) {
    const started = Date.now();
    // Plugin hooks (opencode's tool.execute.before/after); none = no cost.
    const hook = (h, out) => Promise.resolve().then(() => h({ tool: call.name, callID: call.id, args: call.args }, out)).catch(() => {});
    for (const h of this.plugins?.before ?? []) { const o = { args: call.args ?? {} }; await hook(h, o); call.args = o.args; }
    try {
      const out = await this.dispatch(call, offered);
      for (const h of this.plugins?.after ?? []) await hook(h, out);
      const errs = this.lsp?.drain();
      if (errs && typeof out?.content === 'string') out.content += `\n\nLanguage server errors (fix them):\n${errs}`;
      trace({ kind: 'tool', name: call.name, ms: Date.now() - started }); countTool(this.stats, call, out); return { out };
    } catch (err) {
      trace({ kind: 'tool', name: call.name, ms: Date.now() - started, err: err?.kind }); countTool(this.stats, call, null, err); return { err };
    }
  },

  /**
   * ask_user: one multiple-choice question. On the full screen it is ucode's
   * own picker; in a plain terminal a numbered list; with no one at the
   * keyboard (ucode -p) the first option is taken and the model is told so.
   */
  async askUser({ question, options }) {
    const asked = String(question ?? '').trim();
    const choices = (Array.isArray(options) ? options : []).map((o) => String(o ?? '').trim()).filter(Boolean).slice(0, 6);
    if (!asked || choices.length < 2) {
      throw new ToolFailure({
        kind: 'bad_args',
        attempted: 'asking the user a question',
        failed: 'It needs a "question" and at least two "options".',
        fix: 'Call ask_user again with both, or make the choice yourself and say which.',
      });
    }
    const own = 'Something else (type it)';
    this.ui.stopSpinner?.();
    if (this.ui.noKeyboard) {
      this.ui.note(`no one to ask, so took the first option: ${choices[0]}`);
      return { content: `No one is at the keyboard, so the first option was taken: "${choices[0]}". Carry on with it, and say in your reply that you chose it.`, summary: choices[0] };
    }
    const index = this.ui.pick
      ? await this.ui.pick([...choices, own], { title: asked, hint: '↑↓ move · enter to choose · esc to skip' })
      : await this.ui.choose(asked, [...choices, own], { allowNone: false });
    const skipped = { content: 'The user closed the question without answering. Make the most sensible choice yourself, carry on, and say which you picked.', summary: 'skipped' };
    // A turn stopped while the picker was open: the loop sees the stop after this returns.
    if (!Number.isInteger(index) || this.abort?.signal.aborted) return skipped;
    let answer = choices[index];
    if (index === choices.length) {
      // Anything typed while the model was working is a message for later, not this answer.
      const held = this.ui.queue?.splice(0) ?? [];
      this.ui.note?.('type your answer and press enter');
      answer = String((await this.ui.ask()) ?? '').trim();
      this.ui.queue?.unshift(...held);
      if (!answer) return skipped;
    }
    this.ui.note?.(`${asked} → ${answer}`);
    return { content: `The user answered "${asked}" with: "${answer}". Carry on with that in mind.`, summary: answer };
  },

  updatePlan(items) {
    const list = (Array.isArray(items) ? items : [])
      .filter((i) => i && String(i.text ?? '').trim())
      .slice(0, 6);
    this.planItems = list;
    this.ui.plan(list);
    const done = list.filter((i) => i.done).length;
    return { content: `Plan updated: ${done} of ${list.length} done.`, summary: `${done}/${list.length}` };
  },

  /** A file was written: every page of it read so far is news again. */
  forgetReads(file) {
    const prefix = `${fileKey(file)}#`;
    for (const key of this.reads?.keys() ?? []) if (key.startsWith(prefix)) this.reads.delete(key);
  },

  loadSkill(name) {
    const skill = findSkill(this.skills, name);
    if (!skill) {
      // The available names go in `failed` rather than only in `fix`: the
      // transcript shows the failure line, and a bare "no such skill" leaves
      // the user guessing at what this session actually has.
      const available = this.skills.map((s) => s.name).join(', ') || '(none)';
      throw new ToolFailure({
        kind: 'no_such_skill',
        attempted: `loading the "${name}" skill`,
        failed: `There is no skill called "${name}". This session has: ${available}.`,
        fix: 'Use one of those names, or carry on without one.',
      });
    }

    // Loaded in full already: nothing to do. Loaded as a digest: this is the
    // model asking for the depth, which is exactly what the digest points at.
    if (this.loaded.has(skill.name) && !this.short.has(skill.name)) {
      return { content: `The "${skill.name}" skill is already loaded above. Follow it.`, summary: 'already loaded' };
    }

    this.loaded.add(skill.name);
    this.short.delete(skill.name);
    this.push(skillMessage(skill));
    return {
      content: `Loaded "${skill.name}". Its instructions are in your context now — follow them.`,
      summary: `${skill.name} · ${skill.body.split('\n').length} lines`,
    };
  },
};
