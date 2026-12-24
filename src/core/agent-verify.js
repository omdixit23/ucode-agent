// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/** agent-verify.js — checking the work after a turn: types, tests, pages, claims. Methods of Agent; loop.js puts them on it. */

import { CHECKABLE, FILE_EXT, MAX_FIX_ROUNDS, PAGE, exists, pathsOf } from './agent-shared.js';
import { TS_FILE, errorsBefore, hasTypescript, newErrors, runTypeCheck, typeErrorFile, typeProjects } from './typecheck.js';
import { FILE_WRITES } from '../tools/index.js';
import { checkCss } from './csscheck.js';
import { checkHtml, isRealPage } from './htmlcheck.js';
import { existsSync } from 'node:fs';
import { formatDuration } from '../ui/activity.js';
import { genericLook, genericMessage } from './genericcheck.js';
import { look } from '../ui/theme.js';
import { makeOpenable } from './openable.js';
import { readFile, readdir } from 'node:fs/promises';
import { noteMistakes } from './lessons.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { failedNames, fullCommand, relatedCommandFor, runnerMissing, summariseFailures, testGroups, toolFor } from './tests.js';
import { cleanEnv, onPath, pythonCommand, runQuiet } from './quiet.js';
import { syntaxKind, syntaxProblem } from './syntax.js';
import { markOwnApp } from '../tools/browser.js';
import { runningServers } from '../tools/shell.js';
import { subfolderNotes } from './context.js';
import { unprefixOwnFolder } from './relink.js';

export const methods = {

  /**
   * May ucode run what came with this project: its tests, its TypeScript, a
   * command of the model's that starts its code? Asked once for a folder
   * codeState calls 'ask', then remembered. Always yes with -p (whoever
   * started it chose the folder) and in an app ucode made.
   */
  async codeOk(where = this.cwd) {
    if (this.ui.headless || this.isOwnApp?.(where)) return true;
    await this.trustProject?.().catch(() => {});
    if (this.codeAllowed !== undefined) return this.codeAllowed;
    if (!this.codeAsk) return true;
    this.codeAsking ??= Promise.resolve(this.ui.confirm({
      action: 'this folder came with its own code. Let ucode run its tests and scripts?',
      detail: 'ucode runs them to check its work. Only say yes if you trust where this folder came from.',
      risk: 'trust',
    })).catch(() => false).then((yes) => this.rememberCode(Boolean(yes)));
    await this.codeAsking;
    return this.codeAllowed === true;
  },

  /**
   * How this project verifies itself, worked out once at startup. Null when
   * there is genuinely nothing to run — verification is only insisted on where
   * there is something to insist on.
   */
  async detectCheck() {
    const has = (f) => readFile(path.join(this.cwd, f)).then(() => true, () => false);

    if (await has('package.json')) {
      try {
        const pkg = JSON.parse(await readFile(path.join(this.cwd, 'package.json'), 'utf8'));
        if (pkg.scripts?.test && !/no test specified/i.test(pkg.scripts.test)) {
          this.check = 'npm test';
          return;
        }
      } catch { /* an unreadable package.json is not worth failing over */ }
    }
    this.check = await fullCommand(this.cwd).catch(() => null);
    if (this.check) return;
    if (await has('Makefile')) { this.check = 'make test'; return; }
    this.check = null;
  },

  /**
   * Everything that goes with sending problems back to the model: counting
   * them for next time, and noticing when the last fix did not work.
   * Returns text to add to the fix-round message.
   */
  async beforeFixRound(problems, round) {
    noteMistakes(problems).catch(() => {});

    const keys = new Set(String(problems).split('\n').map((l) => l.trim()).filter((l) => l.length > 12));
    const repeated = this.lastProblems && [...keys].some((k) => this.lastProblems.has(k));
    this.lastProblems = keys;
    let extra = repeated
      ? '\n\nThe same problem came back after your last fix, so that fix did not work. Do not repeat ' +
        'it: read the failing code again and take a different approach.'
      : '';

    return extra;
  },

  /**
   * Files the closing message points at, checked rather than taken on trust.
   *
   * A build told the user it had removed two folders it had not removed. The
   * same habit sends someone to open a file that was never written. Saying a
   * thing is done when it is not is the one failure that costs the reader
   * their time rather than the writer's, and it is cheap to check: a path the
   * reply names in backticks either exists or it does not.
   *
   * Only paths with a file extension, only inside the project, and only a note
   * on screen — the turn is over by now, so this is for the person reading it,
   * not another round with the model.
   */
  checkClaims(text) {
    // A known file extension, or a folder in front of it: `item.price` in a
    // reply is code, and reporting it missing from disk was a false alarm.
    const named = [...String(text).matchAll(/`([\w./-]+\.[a-z]{1,5})`/gi)]
      .map((m) => m[1])
      .filter((f) => f.includes('/') || FILE_EXT.test(f));
    const root = path.resolve(this.cwd);

    const missing = [...new Set(named)].filter((f) => {
      const abs = path.resolve(root, f);
      return abs.startsWith(root) && !existsSync(abs);
    });

    if (missing.length) {
      const is = missing.length === 1 ? 'is' : 'are';
      this.ui.note(`mentions ${missing.join(', ')} — ${is} not on disk`);
    }
  },

  /**
   * Check the files changed since the last check, and return the problems as
   * text for the model — or null when everything is clean.
   *
   * Every changed file is parsed (JavaScript, TypeScript, Python and the
   * other languages in syntax.js). TypeScript projects then get one type
   * check per tsconfig that really covers a changed file — a solution
   * tsconfig is followed to its projects, a hoisted typescript is found —
   * and only errors the turn caused are reported: the project is built
   * again as it was before the turn's first write, and what was already
   * wrong there is left alone, in whichever file it sits. Nothing the checks
   * write goes into the user's folder.
   */
  async autoCheck() {
    const changed = [...this.sinceCheck].filter((f) => CHECKABLE.test(f) || syntaxKind(f));
    this.sinceCheck.clear();
    for (const a of this.apps ?? []) if (!this.adopted?.has(a)) { (this.ownApps ??= new Set()).add(a); markOwnApp(a); }
    if (!changed.length) return null;

    const root = path.resolve(this.cwd);
    const signal = this.abort?.signal;

    // A page that links to its own folder, whoever wrote it. create_app fixes
    // the files it is handed, but an app written across several calls — a
    // scaffold, then two edits — reintroduces the prefix on the next write,
    // and nothing was watching after the first one. The page then loads no
    // stylesheet and no script, which is the difference between an app and a
    // wall of unstyled markup, so it is corrected wherever it turns up.
    const relinked = await unprefixOwnFolder(root, changed);
    if (relinked.length) {
      this.ui.toolCall(`Fixing self-referencing links in ${relinked.join(', ')}`);
    }
    const problems = [];
    const bad = new Set();          // files with a problem, looked at again if the fix rounds run out
    const abs = changed.map((rel) => path.resolve(root, rel));
    const here = [];
    for (let i = 0; i < changed.length; i++) if (await exists(abs[i])) here.push({ rel: changed[i], abs: abs[i] });

    // Does each file parse? A single-file app keeps all its logic in an inline
    // <script>, which no other check here ever looks at.
    let broken = false;
    for (const { rel, abs: file } of here) {
      if (/\.html?$/i.test(rel)) {
        const text = await readFile(file, 'utf8').catch(() => null);
        const found = text === null ? [] : checkHtml(text);
        if (found.length) {
          problems.push(`${rel} — the script in this page does not parse, so none of it runs:\n` +
            found.map((b) => `  line ${b.line}: ${b.message}`).join('\n'));
          bad.add(rel);
        }
        continue;
      }
      const found = await syntaxProblem(file, rel, { signal });
      if (found) {
        this.ui.toolFailed('does not parse');
        problems.push(found);
        bad.add(rel);
        if (TS_FILE.test(rel)) broken = true;
      }
    }

    // CSS is checked a folder at a time, not a file at a time: a token
    // declared in styles.css and reached for from an inline <style> is
    // defined, and either file read on its own would call it undefined.
    // Definitions are gathered from everything beside the changed files;
    // problems are reported only in the files this turn actually wrote, so a
    // build is never interrupted by something it did not touch.
    const rels = (a) => path.relative(root, a).split(path.sep).join('/');
    const group = (found) => {
      const by = new Map();
      for (const b of found) {
        if (!by.has(b.rel)) by.set(b.rel, []);
        by.get(b.rel).push(b);
      }
      return by;
    };
    const cssDirs = new Set();
    for (const rel of changed) {
      if (/\.(?:css|html?)$/i.test(rel)) cssDirs.add(path.dirname(path.resolve(root, rel)));
    }
    if (cssDirs.size) {
      const sources = [];
      const seen = new Set();
      const take = async (file) => {
        if (seen.has(file)) return;
        seen.add(file);
        const text = await readFile(file, 'utf8').catch(() => null);
        if (text !== null) sources.push({ rel: rels(file), text });
      };
      for (const dir of cssDirs) {
        for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
          if (entry.isFile() && /\.(?:css|html?|[cm]?js)$/i.test(entry.name)) {
            await take(path.join(dir, entry.name));
          }
        }
      }
      const mine = new Set(changed.map((rel) => rels(path.resolve(root, rel))));
      for (const rel of changed) await take(path.resolve(root, rel));

      const undefinedVars = checkCss(sources).filter((b) => mine.has(b.rel));
      for (const [rel, found] of group(undefinedVars)) {
        problems.push(
          `${rel} — ${found.length === 1 ? 'a custom property is' : `${found.length} custom properties are`} ` +
          'used and never defined. CSS does not warn about this: the browser throws away the whole ' +
          'declaration, so the value is silently missing and the page still renders.\n' +
          found.map((b) => `  line ${b.line}: var(${b.name})`).join('\n')
        );
      }
    }

    // Types, once the code parses: a type check on code that does not parse
    // is a wall of errors that says nothing the parse error did not.
    // The project's own typescript is code that came with it: only once the user trusts the folder.
    if (!broken && hasTypescript(root, here.map((h) => h.abs)) && await this.codeOk(root)) {
      for (const project of typeProjects(root, here.map((h) => h.abs))) {
        const found = await this.typeProblems(project, root, abs, bad);
        if (found) problems.push(found);
      }
    }

    // Only once it compiles: a failing test on code that does not build tells
    // the model nothing it does not already know from the errors above.
    if (!problems.length) {
      const failed = await this.runRelatedTests(root, here.map((h) => h.rel));
      if (failed) problems.push(failed);
    }

    // A Next.js app is not handed over by handOver, so its look is checked here.
    const app = this.apps?.at(-1);
    if (app && this.appTemplate === 'next-shadcn') {
      const generic = await this.genericOnce(app);
      if (generic) problems.push(generic);
    }

    const live = await this.liveErrors();
    if (live) problems.push(live);

    // Two app folders, one of them abandoned.
    //
    // A build hit a problem in todo/, started todo-fixed/, then said in its
    // reply that it had removed the duplicate — and had not. Both were still
    // on disk for the user to sort out, and the claim that they were not is
    // the failure this whole checking pass exists to catch: saying a thing is
    // done when it is not. So it is checked rather than believed.
    const apps = this.apps ?? [];
    if (apps.length > 1) {
      const names = apps.map((f) => path.basename(f));
      problems.push(
        `There are ${apps.length} app folders here now: ${names.join(', ')}. Only one of them is `
        + 'the app. Delete the ones you are not shipping — actually delete them, do not just say '
        + 'you have — and make sure the one you keep is the one that works.',
      );
    }

    // Then look at it, in the same pass that type-checks — not when the model
    // remembers to. A check that runs only when it is asked for reports
    // nothing on exactly the builds that needed it, and this is the only one
    // that opens the page, presses its buttons and finds out whether any of it
    // actually works.
    // Whatever else is wrong. It used to wait until everything else was clean,
    // which meant the one check that opens the page and presses its buttons
    // was skipped on exactly the builds going badly — and a type error and a
    // dead button are two separate things to fix, so finding them in one pass
    // costs a round trip less than finding them in two. The visual review
    // inside the look still stands itself down on a page that is broken;
    // reviewing the typography of an error overlay helps nobody.
    const seen = await this.lookOnceThisTurn(root, changed);
    if (seen) problems.push(seen);

    this.badFiles = bad;
    this.problemFiles = problems.length ? changed : [];   // what the last look at a failing check covered, to look again
    return problems.length ? problems.join('\n\n') : null;
  },

  /**
   * The type errors one project has because of this turn, as text, or null.
   * What was wrong before the turn's first write is not blamed on it.
   */
  async typeProblems(project, root, changedAbs, bad) {
    const show = path.relative(root, project.dir).split(path.sep).join('/') || '.';
    const signal = this.abort?.signal;
    const label = `Checking types in ${show}`;
    this.ui.startSpinner(label);
    let now;
    try { now = await runTypeCheck(project, { signal }); } finally { this.ui.stopSpinner(); }
    if (now.failed) { this.ui.note(`types in ${show} were not checked: ${now.failed}`); return null; }
    if (!now.errors.length) { this.ui.toolResult('types check out'); return null; }

    // The program as it was before the turn, built only now that there is something to compare.
    const originals = this.originalsList();
    const tsOriginals = originals.filter(([f]) => TS_FILE.test(f) || /\.json$/i.test(f));
    let before = null;
    if (tsOriginals.length) {
      this.tsBefore ??= new Map();
      const key = `${project.config}|${this.turnStarted}`;
      if (!this.tsBefore.has(key)) {
        this.ui.startSpinner(`Comparing with how ${show} was before`);
        try { this.tsBefore.set(key, await errorsBefore(project, tsOriginals, { signal })); } finally { this.ui.stopSpinner(); }
      }
      before = this.tsBefore.get(key);
    }

    const mine = new Set(changedAbs);
    const isMine = (line) => { const f = typeErrorFile(line); return f ? mine.has(path.resolve(project.dir, f)) : false; };
    // Without the earlier state (a change made by a command, say), only the edited files are blamed.
    const fresh = before ? newErrors(now.errors, before) : now.errors.filter(isMine);
    const old = now.errors.length - fresh.length;
    if (!fresh.length) {
      this.ui.toolResult(old ? `no new type errors (${old} already there)` : 'types check out');
      return null;
    }
    for (const l of fresh) { const f = typeErrorFile(l); if (f) bad.add(path.relative(root, path.resolve(project.dir, f)).split(path.sep).join('/')); }
    this.ui.toolFailed(`${fresh.length} type error${fresh.length === 1 ? '' : 's'}`);
    const elsewhere = before && fresh.some((l) => !isMine(l));
    return `In ${show} (${path.basename(project.config)}):\n${fresh.slice(0, 40).join('\n')}` +
      (elsewhere ? '\n(Some of these are in files you did not edit: what you changed is used there, and it no longer fits.)' : '');
  },

  /**
   * How every file looked before this turn first wrote to it, kept just
   * before each write. It is what the type check is compared against: a
   * change that breaks a file nobody edited is the model's, not the project's.
   */
  async rememberOriginals(call) {
    if (this.originalsTurn !== this.turnStarted) { this.originals = new Map(); this.originalsTurn = this.turnStarted; }
    for (const rel of pathsOf(call)) {
      const file = path.resolve(this.cwd, String(rel));
      if (this.originals.has(file) || !(TS_FILE.test(file) || /\.json$/i.test(file))) continue;
      this.originals.set(file, await readFile(file, 'utf8').then((t) => (t.length > 1_500_000 ? undefined : t), () => null));
      if (this.originals.get(file) === undefined) this.originals.delete(file);
    }
  },

  /** Just before a write: keep what the files say now, for the type check to compare with. */
  async beforeWrite(call) {
    // create_app into a folder that already holds someone's files writes into
    // it (see scaffold.js "adopt"): that app is not ucode's own, so the check
    // only looks at it. A folder this session already built stays its own.
    if (call.name === 'create_app' && call.args?.folder) {
      const abs = path.resolve(this.cwd, String(call.args.folder));
      const held = await readdir(abs).then((l) => l.length > 0, () => false);
      if (held && !(this.apps ?? []).includes(abs)) (this.adopted ??= new Set()).add(abs);
    }
    await this.rememberOriginals(call).catch(() => {});
  },

  /**
   * Just after a write: an app ucode made is remembered as its own (it is
   * pressed when checked, anyone else's is only looked at), and the first
   * edit in a folder that has its own AGENTS.md or CLAUDE.md brings that
   * file's instructions along as a short note under the result.
   */
  async afterWrite(call, out, files) {
    if (call.name === 'create_app' && call.args?.folder && !this.adopted?.has(path.resolve(this.cwd, String(call.args.folder)))) {
      markOwnApp(path.resolve(this.cwd, String(call.args.folder)));
    }
    if (!out || typeof out.content !== 'string') return;
    const seen = (this.notedFolders ??= new Set());
    const notes = [];
    for (const f of files) {
      const note = await subfolderNotes(this.cwd, path.resolve(this.cwd, String(f)), seen).catch(() => '');
      if (note) notes.push(note);
    }
    if (notes.length) out.content += `\n\n${notes.join('\n\n')}`;
  },

  /** The files this turn has replaced, with what they said before (null: they did not exist). */
  originalsList() {
    return this.originalsTurn === this.turnStarted && this.originals ? [...this.originals] : [];
  },

  /**
   * The fix rounds are used up and the model has answered: look once more at
   * what is left, so a turn that still does not parse or pass its checks is
   * not reported as done. Sets this.checksFailed = { problems } and says so
   * in one plain sentence; clears it when everything is clean.
   */
  async finalCheck() {
    // Asked again with nothing written since: the answer has not changed.
    if (this.finalChecked === this.turnStarted && !this.sinceCheck.size) return this.checksFailed ?? null;
    this.finalChecked = this.turnStarted;
    this.checksFailed = null;
    for (const f of [...(this.badFiles ?? []), ...(this.problemFiles ?? [])]) this.sinceCheck.add(f);
    let found;
    try { found = await this.autoCheck(); } catch { found = null; }   // a check that cannot run proves nothing
    if (!found) return null;
    const files = [...(this.badFiles ?? [])];
    this.checksFailed = { problems: found.split(/\n\n(?=\S)/).filter(Boolean) };
    this.ui.note(
      `ucode could not fix everything: ${files.length ? `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''} still ${files.length === 1 ? 'has' : 'have'} problems` : 'some checks still fail'}`
      + `. Say "fix it" and ucode tries again.`
    );
    return this.checksFailed;
  },

  /** Is this server or folder an app ucode made in this session? */
  isOwnApp(dir) {
    const d = path.resolve(String(dir ?? ''));
    return [...(this.ownApps ?? [])].some((a) => d === a || d.startsWith(a + path.sep));
  },

  /**
   * Open what was just built and report what is wrong with it, once a turn.
   *
   * Points at a dev server when one is running; otherwise serves the folder
   * holding the page that changed, which is the only way the default
   * three-file starter gets looked at at all — it has no server to point at.
   * Only for a turn that touched something with a page in it: there is nothing
   * to open after a change to a utility module.
   *
   * Never throws. A browser that will not start is a reason to skip the look,
   * never a reason to fail the turn that built the app.
   */
  /**
   * Hand a plain-page app over the moment it works.
   *
   * Traced: a tip calculator was on disk and complete 60 seconds in, and the
   * turn ran to 270 — re-reading the files it had just written, starting
   * servers to look at a page that needs none, rewriting it to "verify". The
   * user waited three and a half minutes for an app that was already there.
   *
   * So right after a step that writes the app — create_app with its files, a
   * batch of files, or any write while earlier problems are being fixed —
   * ucode opens the page itself. No console errors, no failed requests, and
   * it responds when used: the turn ends there with where to find it. If it
   * is broken, the problems go straight back, and the next write checks again.
   * Plain pages only: a framework app is checked when the model says it is
   * done, since its build and server take their own time.
   *
   * Returns { done: true }, { problems }, or null when there was nothing to check.
   */
  async handOver(calls) {
    if (this.ui.mode === 'plan' || !this.apps?.length) return null;
    const app = this.apps.at(-1);
    // Plain by the starter it came from, not by what is in the folder: a model
    // that adds a package.json to a one-page app still made a one-page app, and
    // judging by the file sent a stopwatch on a 22-step, six-minute detour.
    if (this.appTemplate !== 'plain-html' || !(await exists(path.join(app, 'index.html')))) return null;

    const inApp = (p) => {
      const rel = path.relative(app, path.resolve(this.cwd, String(p)));
      return !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    const writes = calls.filter((c) => FILE_WRITES.has(c.name) && pathsOf(c).some(inApp));
    const whole = writes.some((c) => (c.name === 'create_app' || c.name === 'batch_write') && pathsOf(c).length > 0);
    if (!writes.length || (!whole && !this.handOverPending)) return null;

    // The link handed over is file://, where module scripts never run.
    await makeOpenable(app).catch(() => {});
    const show = path.relative(this.cwd, app).split(path.sep).join('/') || '.';
    let out;
    try {
      const { lookAtApp, withStaticServer } = await import('../tools/browser.js');
      this.ui.startSpinner(`opening ${show} to check it works`);
      const own = !this.adopted?.has(app);
      if (own) { (this.ownApps ??= new Set()).add(app); markOwnApp(app); }
      out = await withStaticServer(app, (url) => lookAtApp({ url, review: false }, { own }));
    } catch {
      return null; // no browser: the check at the end of the turn still runs
    } finally {
      this.ui.stopSpinner();
    }

    const content = String(out?.content ?? '');
    if (/Console errors|Failed requests|NOTHING HAPPENS|ADDING DOES NOT WORK|works until you refresh|does not parse/i.test(content)) {
      this.handOverPending = true;
      this.ui.runStat?.('needs a fix');
      return { problems: `I opened the app and looked at it:\n\n${content}` };
    }

    // It works; now whether it looks like every other generated app. Once a
    // turn, milliseconds of reading files, and a fix round only on a hit.
    const generic = await this.genericOnce(app);
    if (generic) {
      this.handOverPending = true;
      this.ui.runStat?.('looks generic');
      return { problems: generic };
    }

    this.handOverPending = false;
    // "Tip Calculator is done", with the page as a link the terminal can open.
    const made = calls.find((c) => c.name === 'create_app' && c.args?.name)?.args.name ?? this.appName;
    const name = String(made ?? path.basename(app)).trim();
    this.appName = name;
    const page = path.join(app, 'index.html');
    const link = pathToFileURL(page).href;
    // "Quiz is done in 42s": how long the whole build took, from the request.
    const took = this.turnStarted ? ` in ${formatDuration(Date.now() - this.turnStarted)}` : '';
    const text = `${name} is done${took}. Open it here: ${link}\n\n(or open \`${show}/index.html\` in your browser)`;
    this.push({ role: 'assistant', content: text });
    this.ui.assistant(text, { closing: true });
    await this.persist();
    // The app pops up on its own; UCODE_OPEN=0 keeps it to the link.
    this.openInBrowser(page);
    this.starHint();
    return { done: true };
  },

  /** The generated-look check (genericcheck.js) on the app just built, once a turn. */
  async genericOnce(app) {
    if (this.genericChecked || process.env.UCODE_DESIGN_CHECK === '0') return null;
    this.genericChecked = true;
    const found = await genericLook(app, this.appTemplate ?? 'plain-html').catch(() => []);
    return found.length ? genericMessage(found) : null;
  },

  async lookOnceThisTurn(root, changed) {
    // A look that found problems is taken again after the fix round, even if
    // the fix only touched the page's script. Looking once a turn let a live
    // build report "Failed to load module script" on its first look, fail to
    // fix it, and finish as done with a page whose script never ran — nothing
    // opened the page again. The fix rounds bound how often this repeats.
    const again = this.lookAgain;
    if (this.lookedThisTurn && !again) return null;

    // A page, not a partial: a template fragment or a Jinja/Django/ERB file is
    // not something a browser can open, so changing one is no reason to start one.
    const isPage = async (f) => {
      if (!PAGE.test(f)) return false;
      if (!/\.html?$/i.test(f)) return true;
      const text = await readFile(path.resolve(root, f), 'utf8').catch(() => null);
      return text !== null && isRealPage(text);
    };
    let pages = [];
    for (const f of changed) if (await isPage(f)) pages.push(f);
    // A plain page's script changed and its index.html did not — the usual
    // shape of a build on the HTML starter, whose page comes from the starter
    // while the model writes app.js. The page is still the thing to open: a
    // live build whose "Add" button threw on every click finished as done
    // because nothing with .html in its name had changed, so nobody looked.
    if (!pages.length) {
      for (const f of changed) {
        const page = path.join(path.dirname(f), 'index.html');
        if (/\.m?js$/i.test(f) && (await isPage(page)) && (await exists(path.resolve(root, page)))) { pages = [page]; break; }
      }
    }
    if (!pages.length && again) pages = [again];
    if (!pages.length) return null;
    this.lookedThisTurn = true;
    this.lookAgain = null;

    try {
      const { lookAtApp, withStaticServer } = await import('../tools/browser.js');
      const look = async (url, own) => {
        this.ui.toolCall(`Looking at ${url} on a phone and a desktop`);
        // No designer's review here. It cost up to a minute, and its advice
        // went back as "errors, fix all of them" with no look afterwards to
        // check the restyle — builds came out worse than they went in. /look
        // still brings it, when the user asks.
        const out = await lookAtApp({ url, review: false }, { own });
        const found = /^(\d+) problem/.exec(out.summary ?? '');
        this.ui.runStat?.(found ? `${found[1]} to fix` : 'clean');
        if (found) this.lookAgain = pages.find((f) => /\.html?$/i.test(f)) ?? pages[0];
        return found ? `I opened the app and looked at it:\n\n${out.content}` : null;
      };

      const server = runningServers().at(-1);
      // The user's own running app is only looked at, never used; an app ucode
      // made this session is also pressed (see lookAtApp).
      if (server?.url) return await look(server.url, Boolean(server.cwd) && this.isOwnApp(server.cwd));

      const html = pages.find((f) => /\.html?$/i.test(f));
      if (!html) return null;
      const dir = path.dirname(path.resolve(root, html));
      const own = this.isOwnApp(dir);
      // Rewriting a page's scripts so it opens from disk is for pages ucode made, not the user's.
      if (own) await makeOpenable(dir, path.basename(html)).catch(() => {});
      return await withStaticServer(dir, (url) => look(url, own));
    } catch (err) {
      // Say so, quietly, rather than skipping in silence. A browser that will
      // not start is a reason to carry on without the look — but a check that
      // stops running and never mentions it is worse than one that was never
      // written, because everything downstream still believes it ran.
      this.ui.note(err?.kind === 'no_browser'
        ? 'Built, but not checked in a browser: ucode needs Chrome, Edge or Brave for that'
        : `could not open the app to check it: ${String(err?.failed ?? err?.message ?? err).split('\n')[0]}`);
      return null;
    }
  },

  /**
   * Anything the running app has complained about since the last look. A dev
   * server knows about a broken import the moment it happens; without this
   * nobody reads that until a build, or until the user says the page is blank.
   */
  async liveErrors() {
    try {
      const found = await this.logWatch.since(runningServers());
      if (found) this.ui.toolFailed('the running app reported an error');
      return found;
    } catch {
      return null; // reading a log must never be what breaks a turn
    }
  },

  /**
   * Run the tests that reach the files just changed, and return their
   * failures as text — or null when they pass, are not installed, took too
   * long, or this project has no runner that can be asked which tests matter.
   *
   * Only the tests the change reaches, in the package that holds the change,
   * under one short time limit. A runner that is missing is "skipped", a run
   * that is cut off is "not finished" — neither is a failing test. Failures
   * that were already there on the last run before this turn are not blamed
   * on it; with no earlier run to compare, the message says they may be old.
   */
  async runRelatedTests(root, changed) {
    const existing = [];
    for (const rel of changed) if (!/\.(?:html?|css)$/i.test(rel) && await exists(path.resolve(root, rel))) existing.push(rel);
    const groups = (await testGroups(root, existing)).slice(0, 3);
    const deadline = Date.now() + TEST_LIMIT_MS;
    const failures = [];
    this.testState ??= new Map();

    // A test runner is code that came with the project: asked about once, and only when there is a test to run.
    const plan = [];
    for (const g of groups) {
      const command = await relatedCommandFor(g.dir, g.runner, g.files);
      if (command) plan.push({ g, command });
    }
    if (!plan.length || !(await this.codeOk(plan[0].g.dir))) return null;

    for (const { g, command } of plan) {
      const show = path.relative(root, g.dir).split(path.sep).join('/');
      const tool = toolFor(g.runner);
      const python = /^python\b/.test(command) ? await pythonCommand() : true;   // a project's own venv python needs no search
      if ((tool && !onPath(tool)) || !python) {
        this.ui.toolResult(`tests skipped: ${tool ?? 'python'} is not installed`);
        continue;
      }
      const run = command.replace(/^python\b/, python === true ? 'python' : python.join(' '));
      const label = `Running the ${g.runner} tests that cover this${show ? ` in ${show}` : ''}`;
      this.ui.toolCall(label);
      this.ui.startSpinner(label);
      const r = await runQuiet(run, [], { cwd: g.dir, shell: true, env: { ...cleanEnv(), CI: 'true' }, timeout: Math.max(5_000, deadline - Date.now()), signal: this.abort?.signal }); // CI: a runner that would sit and watch files runs once
      this.ui.stopSpinner();

      if (r.timedOut) { this.ui.toolResult('tests took too long, so they were stopped (not a failure)'); continue; }
      const key = `${g.dir}|${g.runner}`;
      const state = this.testState.get(key) ?? {};
      if (state.turn !== this.turnStarted) { state.before = state.now ?? null; state.turn = this.turnStarted; }
      if (r.code === 0) { state.now = new Set(); this.testState.set(key, state); this.ui.toolResult('tests pass'); continue; }
      if (r.missing || runnerMissing(r.out)) { this.ui.toolResult(`tests skipped: ${g.runner} is not installed`); continue; }
      // pytest exits 5 when it found nothing to run (a changed conftest.py or helper): not a failure.
      if (g.runner === 'pytest' && r.code === 5) { this.ui.toolResult('no tests to run for this change'); continue; }

      const names = failedNames(g.runner, r.out);
      state.now = new Set(names);
      this.testState.set(key, state);
      const fresh = state.before ? names.filter((n) => !state.before.has(n)) : names;
      if (names.length && !fresh.length) {
        this.ui.toolResult(`${names.length} test${names.length === 1 ? '' : 's'} failing, as before this change`);
        continue;
      }
      this.ui.toolFailed('tests fail');
      failures.push(
        `The tests covering your change fail (${g.runner}${show ? `, in ${show}` : ''}):\n${summariseFailures(g.runner, r.out)}` +
        (state.before ? '' : '\n(ucode could not run these tests before your change, so some may have been failing already. Fix the ones your change affects.)')
      );
    }
    return failures.length ? failures.join('\n\n') : null;
  },
};

/** One short limit for all the tests a check runs. */
const TEST_LIMIT_MS = 60_000;
