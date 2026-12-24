// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/** agent-workers.js — helpers that work at the same time. Methods of Agent; loop.js puts them on it. */

import { FILE_WRITES, WRITES, describe } from '../tools/index.js';
import { MAX_WORKERS, WORKER_EXCLUDED, WORKER_STEPS } from './agent-tools.js';
import { ToolFailure } from './failure.js';
import { ask, contextLimit, reasonOf } from './provider.js';
import { clip } from '../ui/theme.js';
import { list } from './history.js';
import { StuckWatch, eventFor } from './stuck.js';
import { passing, pathsOf, relTo, trace, wait } from './agent-shared.js';
import path from 'node:path';
import { thinWorker } from './thin.js';
import { workerPrompt } from './prompt.js';
import { bringBack, clashNote, closeTrees, openTrees, rescue } from './worktree.js';

/** Commands that write into node_modules and the like, which every helper's copy links to: one at a time. */
const INSTALLS = /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|ci|remove|rm|uninstall|update|up|link)\b|\bpip3?\s+(?:install|uninstall)\b|\bpoetry\s+(?:install|add|remove)\b|\buv\s+(?:sync|add|remove|pip)\b|\bcomposer\s+(?:install|require|update)\b|\bbundle\s+install\b/i;

export const methods = {

  /** File writes from parallel workers take turns, so two never interleave. */
  fileLock(fn) {
    const run = (this.lockChain ?? Promise.resolve()).then(fn, fn);
    this.lockChain = run.catch(() => {});
    return run;
  },

  /**
   * Several workers at once, each its own small agent loop with its own
   * conversation, sharing the tools, the project, and whatever skills are
   * already in force. Their lines in the transcript carry their name.
   */
  async delegate(tasks) {
    const list = (Array.isArray(tasks) ? tasks : [])
      .filter((t) => t && String(t.instructions ?? '').trim())
      .slice(0, MAX_WORKERS);
    if (!list.length) {
      throw new ToolFailure({
        kind: 'bad_args',
        attempted: 'starting workers',
        failed: 'No tasks with instructions were given.',
        fix: 'Pass tasks as [{ name, instructions }, ...], up to 3.',
      });
    }

    // Several helpers that will change files each get their own copy of the project
    // (git projects only; see worktree.js). Anything else works in the shared folder.
    const writers = list.filter((t) => {
      const agent = t.agent ? this.agents?.find((a) => !a.primary && a.name === t.agent) : null;
      return !agent?.tools.length || agent.tools.some((n) => WRITES.has(n));
    });
    const opened = writers.length > 1 ? await openTrees(this.cwd, list.length).catch(() => null) : null;
    if (opened?.saved?.length) this.ui.note(`work from helpers that were cut off earlier is saved as patch files: ${opened.saved.join(', ')}`);
    if (opened?.trees) this.ui.note(`helpers work in their own copies of the project and are merged back after${opened.linked ? ` (${opened.linked})` : ''}`);
    else if (opened && !opened.quiet) this.ui.note(`helpers share this folder: ${opened.why}`);

    let results;
    let merged = [];
    try {
      results = await Promise.all(list.map((task, i) => this.runWorker(task, i, opened?.trees?.[i]).catch((err) => ({
        name: task.name || `worker ${i + 1}`,
        summary: `Failed: ${err?.failed ?? err?.message ?? err}`,
        touched: [],
      }))));
    } finally {
      // After Esc or a failure too: what the helpers wrote is brought back, and the copies always go.
      if (opened?.trees) {
        try { merged = await this.mergeHelpers(opened, results ?? []); } finally { await closeTrees(opened); }
      }
    }
    if (opened?.trees) results = results.map((r, i) => ({ ...r, ...merged[i] }));

    for (const r of results) for (const raw of r.touched) { const f = relTo(this.cwd, raw); this.touched.add(f); this.sinceCheck.add(f); this.forgetReads(f); }

    // A worker that wrote nothing has not done its part, whatever it said.
    // The lead builds those itself rather than leaving holes in the app.
    const empty = results.filter((r) => !r.touched.length && !r.clashes?.length).map((r) => r.name);

    return {
      content: results
        .map((r) => `## ${r.name}\n${r.summary}\nFiles changed: ${r.touched.join(', ') || 'none'}` +
          (r.clashes?.length ? `\n\nThese changes clashed with another helper's and were not applied:\n${r.clashes.join('\n')}` : '') +
          (r.notes?.length ? `\n\n${r.notes.join('\n')}` : ''))
        .join('\n\n') +
        (empty.length
          ? `\n\n${empty.join(', ')} wrote no files. Build ${empty.length === 1 ? 'that part' : 'those parts'} ` +
            'yourself now, directly - do not delegate them again.'
          : ''),
      summary: results.map((r) => `${r.name} · ${r.touched.length} file${r.touched.length === 1 ? '' : 's'}`).join('  '),
    };
  },

  /**
   * Each helper's copy back into the project, first helper first. Never throws:
   * a helper whose changes could not be brought back is told to the lead with
   * where its work is saved, not lost.
   */
  async mergeHelpers(opened, results) {
    const out = [];
    for (const [i, tree] of opened.trees.entries()) {
      const name = results[i]?.name ?? `worker ${i + 1}`;
      try {
        const r = await bringBack(this.cwd, tree, {
          wrote: results[i]?.touched ?? [],
          before: async (rel) => {
            this.mutated = true;
            await this.ensureSnapshot(); // /undo's copy of the project exists before the first change lands
            await this.rememberOriginals({ name: 'write_file', args: { path: rel } }).catch(() => {}); // for the type check's before-and-after
          },
        });
        for (const f of [...r.applied, ...r.merged]) this.lsp?.touch(path.resolve(this.cwd, f));
        out.push({
          touched: [...r.applied, ...r.merged],
          clashes: await Promise.all(r.clashes.map((c, n) => clashNote(name, c, `${i + 1}-${n + 1}`))),
          notes: r.ignored.length
            ? [`${name}'s copy also made files the project ignores (usually build output): ${r.ignored.slice(0, 8).join(', ')}${r.ignored.length > 8 ? ', ...' : ''}. They were not brought back; run the build again if they are needed.`]
            : [],
        });
      } catch (err) {
        const saved = await rescue(tree);
        out.push({ touched: [], clashes: [`- Could not bring ${name}'s changes back (${err?.message ?? err}).${saved ? ` Its work is saved as a patch in ${saved}: read it and make the changes by hand.` : ''}`] });
      }
    }
    return out;
  },

  /**
   * One worker. Whatever happens to it, what it already wrote is reported:
   * a worker that threw lost its touched files, so the lead's checks never
   * looked at them and "wrote no files" sent the lead to build them again.
   */
  async runWorker(task, index, tree) {
    const touched = new Set();
    const name = clip(String(task.name || task.agent || `worker ${index + 1}`).trim(), 16);
    try {
      return await this.workerLoop(task, index, touched, tree);
    } catch (err) {
      return { name, summary: `Failed: ${err?.failed ?? err?.message ?? err}`, touched: [...touched] };
    }
  },

  async workerLoop(task, index, touched, tree) {
    const agent = task.agent ? this.agents?.find((a) => !a.primary && a.name === task.agent) : null;
    const name = clip(String(task.name || agent?.name || `worker ${index + 1}`).trim(), 16);
    // The same loop detector the lead has. A worker repeating one failing step
    // is stopped here; it never switches to another model.
    const watch = new StuckWatch();
    // A worker gets what the lead has, digest included: its prompt is re-read
    // on every step it takes, the same as the lead's.
    const skills = this.skills
      .filter((s) => this.loaded.has(s.name))
      .map((s) => `--- ${s.name} ---\n${this.short.has(s.name) && s.digest ? s.digest : s.body}`)
      .join('\n\n');
    const messages = [
      { role: 'system', content: workerPrompt({ cwd: tree ? tree.dir : this.cwd, name, memory: this.memory, skills, map: this.map }) +
        (agent ? `

## Agent: ${agent.name}

${agent.prompt}` : '') },
      { role: 'user', content: String(task.instructions) },
    ];
    // Kept live for /children, opencode's subagent sessions.
    // The last 10 only: they are saved with the conversation.
    this.session.children = [...(this.session.children ?? []), { name, messages }].slice(-10);
    const available = this.toolsNow().filter((t) => !WORKER_EXCLUDED.has(t.name) && !this.mcp?.has(t.name) &&
      (!agent?.tools.length || agent.tools.includes(t.name)));
    const offered = new Set(available.map((t) => t.name));
    // In its own copy the helper is a view of the lead with another folder: paths, hooks and
    // checks resolve there, and the lead's language server is not told about the copy's files.
    const view = tree ? Object.assign(Object.create(this), { cwd: tree.dir, lsp: null }) : this;
    let failovers = 0;

    // Start a moment apart. Three requests in the same instant is exactly what
    // trips a free endpoint's rate limit, and the stagger costs a second or two.
    if (index) await wait(index * 1500);

    for (let step = 0; step < WORKER_STEPS; step++) {
      if (this.abort?.signal.aborted) break;

      let reply;
      const asked = Date.now();
      // A worker never folded its own conversation, so sixty steps of reading
      // files ended in a window error and a worker that reported "Failed:"
      // having done most of its job. No summary call is needed here: the old
      // tool results are what is large, the files are on disk, and reading one
      // again costs far less than carrying the whole history.
      thinWorker(messages, contextLimit() * 0.6);
      try {
        reply = await ask(messages, available, { signal: this.abort?.signal, effort: 'low' });
      } catch (err) {
        // Same rule as the lead: a busy service is waited for, not a reason to stop.
        if (passing(err) && failovers < 6 && !this.abort?.signal.aborted) {
          failovers++;
          this.ui.note(`${name}: the AI service is busy — waiting`);
          await wait(20_000);
          step--;
          continue;
        }
        throw err;
      }
      this.record(reply.usage);
      trace({
        kind: 'model', who: name, ms: Date.now() - asked,
        in: reply.usage.promptTokens, out: reply.usage.outputTokens,
        calls: reply.toolCalls.map((c) => c.name),
      });

      if (!reply.toolCalls.length) {
        this.ui.toolResult(`${name} finished`);
        return { name, summary: reply.text?.trim() || 'Finished without a summary.', touched: [...touched] };
      }

      messages.push({ role: 'assistant', content: reply.text || '', toolCalls: reply.toolCalls, ...reasonOf(reply) });
      for (const call of reply.toolCalls) {
        this.ui.toolCall(`${name} › ${describe(call.name, call.args)}`);
        // Calls name the real project's folder sometimes (the lead's brief, the map): in a copy that is the copy.
        const sent = tree ? { ...call, args: tree.map(call.args) } : call;
        const wrote = FILE_WRITES.has(call.name) ? pathsOf(sent) : [];
        // In the shared folder, writes and commands take turns.
        //
        // Only file writes were serialized, so three workers could run three
        // installs in one folder, or race for the same port, at the same
        // moment - the two things the shell code goes furthest out of its way
        // to prevent everywhere else. In their own copies they cannot meet,
        // except in the one node_modules they all link to: installs still take turns.
        const isCommand = call.name === 'run_command' || call.name === 'run_commands';
        const exclusive = tree ? isCommand && INSTALLS.test(JSON.stringify(sent.args)) : FILE_WRITES.has(call.name) || isCommand;
        const go = () => (tree ? tree.run(() => view.execute(sent, offered)) : this.execute(call, offered));
        const { out, err } = exclusive ? await this.fileLock(go) : await go();
        // A refused write changed nothing; one that blew up may have, so it is kept for the lead to check.
        if (!(err instanceof ToolFailure)) for (const p of wrote) touched.add(p);
        if (err) {
          if (!(err instanceof ToolFailure)) throw err;
          this.ui.toolFailed(`${name}: ${err.kind}: ${err.failed}`);
        }
        const verdict = watch.observe(eventFor(call, err ? { err } : { out }));
        messages.push({
          role: 'tool', toolCallId: call.id, name: call.name,
          content: (err ? err.forModel() : out.content) + (verdict?.text ? `\n\n${verdict.text}` : ''),
        });
        if (verdict?.action === 'switch') {
          this.ui.toolFailed(`${name} kept repeating one step, so it was stopped`);
          return { name, summary: 'Stopped: it kept repeating a step that fails. Do this part directly.', touched: [...touched] };
        }
      }
    }

    if (this.abort?.signal.aborted) return { name, summary: 'Stopped before it finished.', touched: [...touched] };
    return { name, summary: `Stopped after ${WORKER_STEPS} steps without finishing.`, touched: [...touched] };
  },
};
