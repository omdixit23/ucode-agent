// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * shared.js — the plumbing every tool sits on.
 *
 * Path resolution, the session root, confirmation, output caps, filesystem
 * errors worth reading, directory walking, glob matching, and the line diff
 * that makes an edit visible. Nothing here is a tool; everything here is what
 * the tools are built out of.
 */

import { constants, promises as fs, realpathSync, lstatSync, readlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import { ToolFailure, Declined } from '../core/failure.js';
import { isAllowed, commandKey } from '../core/settings.js';
import { commandRisk } from './risk.js';

/**
 * How much of a result the model may see.
 *
 * File reads get a larger budget than everything else on purpose. Starving the
 * model of the file it is about to edit costs far more — in wrong edits and in
 * extra round trips — than the tokens it saves. A runaway build log still
 * needs a firm lid, which is what the smaller cap is for.
 */
export const MAX_OUTPUT = Number(process.env.UCODE_MAX_TOOL_OUTPUT) || 12_000;
export const MAX_FILE_OUTPUT = Number(process.env.UCODE_MAX_FILE_OUTPUT) || 48_000;

export const READ_LINES = 600;
export const MAX_GLOB_HITS = 200;
export const MAX_GREP_HITS = 100;

/** Directories nobody means to search. */
export const SKIP = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out',
  '.next', '.nuxt', '.svelte-kit', '.cache', 'coverage', '__pycache__',
  '.venv', 'venv', '.tox', '.pytest_cache', 'target', '.gradle', '.idea',
  'vendor', 'Pods', '.terraform',
]);

// ---------------------------------------------------------------------------
// Session root
// ---------------------------------------------------------------------------

let root = process.cwd();

/** A helper works in its own copy of the project: its calls, and only its calls, see that folder as the root. */
const scope = new AsyncLocalStorage();
export const runInRoot = (dir, fn) => scope.run(path.resolve(dir), fn);
const here = () => scope.getStore() ?? root;

export function setRoot(dir) {
  root = path.resolve(dir);
  return root;
}

export function getRoot() {
  return here();
}

// ---------------------------------------------------------------------------
// Confirmation
// ---------------------------------------------------------------------------

/**
 * The UI installs the real prompt here. Keeping it as an injection point means
 * no tool owns a readline instance, and all of them stay testable.
 */
let asker = null;

export function setConfirm(fn) {
  asker = fn;
}

/**
 * What may run without asking. `askCommands` is the "commands": "ask" setting;
 * `allow` is the always-allow list; `onAlways` saves a new entry to it.
 */
let policy = { askCommands: false, allow: [], onAlways: null };

export function setPolicy(next) {
  policy = { ...policy, ...next };
}

/** Is this command, or "mcp:tool", on the always-allow list? */
export const allowedNow = (subject) => isAllowed(policy.allow, subject);

/**
 * What always asks, whatever the settings say: leaving the project, something
 * that cannot be taken back, and running code a project brought. Everything
 * else (the `command`, `write` and `mcp` kinds) is normal work in the
 * project and only asks when "commands": "ask" is set.
 */
const ALWAYS_ASK = new Set(['outside', 'danger', 'trust']);

/** Folders the user said "always" to for the rest of this session. */
const sessionDirs = new Set();
const dirKey = (d) => (process.platform === 'win32' ? path.resolve(d).toLowerCase() : path.resolve(d));
const inSessionDir = (abs) => [...sessionDirs].some((d) => {
  const rel = path.relative(d, dirKey(abs));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
});
export const forgetSessionDirs = () => sessionDirs.clear();

/**
 * Ask before acting. `always` names what an "always" answer allows from then
 * on: a command's first words, or "mcp:tool" (saved), or - for an 'outside'
 * question - the folder, which is allowed until ucode closes and not saved.
 * Callers check allowedNow() against the whole command first.
 */
export async function confirm(action, detail, risk = 'write', always = null) {
  if (!policy.askCommands && !ALWAYS_ASK.has(risk)) return;
  if (!asker) {
    throw new ToolFailure({
      kind: 'cannot_ask',
      attempted: action,
      failed: 'That needs the user to approve it, and there is no way to ask them from here.',
      fix: 'Run ucode in a terminal so it can prompt before acting.',
    });
  }
  const answer = await asker({ action, detail, risk, always });
  if (answer === 'always' && always) {
    if (risk === 'outside') { sessionDirs.add(dirKey(always)); return; }
    policy = { ...policy, allow: [...policy.allow, always] };
    await Promise.resolve(policy.onAlways?.(always)).catch(() => {});
    return;
  }
  if (!answer) throw new Declined(action);
}

/** Leaving the project for a folder: asked once, and "always" lasts the session for that folder (never a drive or a home folder). */
export async function askOutside(action, detail, dir) {
  if (inSessionDir(dir)) return;
  const wide = path.parse(dir).root === dir || within(os.homedir(), dir);
  await confirm(action, detail, 'outside', wide ? null : dir);
}

/** A command about to run, put to the user first when they asked for that. */
export async function approveCommand(command, where) {
  if (!policy.askCommands || allowedNow(command)) return;
  await confirm(`run ${String(command).trim()}`, `in ${where}`, 'command', commandKey(command));
}

// ---------------------------------------------------------------------------
// The request behind the call
// ---------------------------------------------------------------------------

/**
 * What the user asked for this turn, in their own words.
 *
 * A tool cannot normally see the request that led to it, and for almost
 * everything that is right — a tool should act on its arguments. The starter
 * is the exception. "Make me a plain HTML app" is not a preference to be
 * weighed against the convenience of a framework, but the model weighs it
 * anyway: it reads "app", reaches for the starter with the component library
 * in it, and the user waits through an npm install they explicitly said they
 * did not want. Keeping the request here lets create_app check the instruction
 * rather than trust the argument it was handed.
 */
let request = '';

export function setRequest(text) {
  request = String(text ?? '');
}
export const requestText = () => request;

/**
 * The stop signal of this turn (Esc). Set by the screen when a turn starts,
 * read by the tools that can run long, so Esc ends a command and everything
 * it started instead of waiting for it to finish.
 */
let signal = null;
export function setSignal(next) {
  signal = next ?? null;
}
export const turnSignal = () => signal;

/**
 * What a command would do that should never happen by accident. Two levels
 * (see risk.js): `refuse` is never run, `ask` is put to the user first.
 * A guard against accidents, not a sandbox: it reads the command text.
 */
export const commandCheck = (command, cwd) => commandRisk(command, { root: here(), cwd: cwd ?? here(), request });

/** Why a command is never run, or null. (What only needs a yes is commandCheck's `ask`.) */
export function neverRun(command) {
  const r = commandCheck(command);
  return r?.level === 'refuse' ? r.why : null;
}

/** "plain html", "vanilla js", "simple static page". */
const WANTS_PLAIN = /\b(?:plain|pure|vanilla|static|simple|basic|raw|just)\s+(?:html|js|javascript|css)\b/i;
/** "an html app", "one html page". */
const HTML_THING = /\bhtml\s+(?:app|page|site|website|file|thing)\b/i;
/** "no framework", "without react", "don't use next". */
const NO_FRAMEWORK =
  /\b(?:no|without|not?\s+use|don'?t\s+use|do\s+not\s+use|skip)\s+(?:a\s+|any\s+)?(?:framework|frameworks|react|next\.?js|next|npm|node|build\s+step|bundler)\b/i;
/** Naming one on purpose outranks every hint above. */
const NAMES_FRAMEWORK = /\b(?:next\.?js|nextjs|react|tailwind|shadcn|typescript|database|api\s+routes?|server\s+side|auth)\b/i;

/**
 * Did the user rule out a framework in so many words?
 *
 * Saying "no react" settles it on its own. Asking for "an html app" settles it
 * only when the same breath does not also ask for Next.js — "export this
 * Next.js app as static html" names the framework on purpose, and a request
 * that specific is not one to overrule.
 */
export function askedForPlainHtml() {
  if (NO_FRAMEWORK.test(request)) return true;
  if (!WANTS_PLAIN.test(request) && !HTML_THING.test(request)) return false;
  return !NAMES_FRAMEWORK.test(request);
}

/** "build it in index.html", "save it as game.html" — a bare page name, no folder. */
const NAMED_PAGE = /\b(?:in|into|as|to|called|named)\s+[`"']?([\w-][\w.-]*\.html?)\b(?!\/)/i;

/** The page the user named for the app, or null. */
export function namedPage() {
  return NAMED_PAGE.exec(request)?.[1] ?? null;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Where a path really is: links and junctions followed, as far as the path
 * exists. A file that is not there yet is its nearest existing folder plus
 * the rest, so a new file inside a link that points out is seen as out.
 */
function realPath(abs) {
  const rest = [];
  for (let at = abs, hops = 0; ;) {
    try { return path.join(realpathSync.native(at), ...rest.reverse()); } catch {
      // A link whose target is not there (yet) is still a link: writing to it
      // creates the target, wherever that is. Follow it instead of stopping at it.
      try {
        if (hops++ < 40 && lstatSync(at).isSymbolicLink()) { at = path.resolve(path.dirname(at), readlinkSync(at)); continue; }
      } catch { /* not a link */ }
      const up = path.dirname(at);
      if (up === at) return abs;
      rest.push(path.basename(at));
      at = up;
    }
  }
}
const within = (child, base) => {
  const rel = path.relative(base, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

export function resolveIn(input, tool, argName = 'path') {
  if (typeof input !== 'string' || !input.trim()) {
    throw new ToolFailure({
      kind: 'bad_args',
      attempted: `running ${tool}`,
      failed: `The "${argName}" argument was missing or was not a string.`,
      fix: `Call ${tool} again with ${argName} set to a path relative to the project root.`,
    });
  }
  const root = here();
  const abs = path.resolve(root, input.trim());
  // Compared as they really are on disk, so a link inside the project that
  // leads out is outside, and a project that itself sits behind a link (or
  // macOS's /private/tmp) is still its own inside.
  const real = realPath(abs);
  const inside = within(real, realPath(root));
  const rel = path.relative(root, abs);
  return {
    abs,
    real,
    inside,
    // Short when it is in the project, fully spelled out when it is not — the
    // display string is also the warning.
    show: inside ? (rel === '' ? '.' : rel.split(path.sep).join('/')) : (within(abs, root) ? real : abs),
  };
}

/** ucode's own files: what it saved for the model to read, and its skills. */
const OWN_READS = () => [
  path.join(os.tmpdir(), 'ucode-logs'),
  path.join(os.homedir(), '.ucode', 'skills'),
  fileURLToPath(new URL('../../skills', import.meta.url)),
];

/** Reaching outside the project folder always needs a yes; so does anything that runs on every start. */
export async function guard(target, action) {
  const reads = /^(?:read|list|search) /.test(action);
  // ucode's own temp, log and skill files are no one else's business.
  if (reads && OWN_READS().some((d) => within(target.real ?? target.abs, d) || within(target.abs, d))) return;
  // ucode's own settings and add-ons, shell start-up files, keys and git hooks
  // run code or hold secrets: changing one asks, even from inside the project.
  const risk = reads || !(startsCode(target.abs) || startsCode(target.real ?? target.abs)) ? 'outside' : 'trust';
  if (target.inside && risk !== 'trust') return;
  if (risk === 'outside' && inSessionDir(target.real ?? target.abs)) return;
  // "Always" for a folder lasts this session; never for a drive, a home folder or a file that runs code.
  const dir = /^(?:list|search|run a command in) /.test(action) ? target.abs : path.dirname(target.abs);
  const wide = path.parse(dir).root === dir || within(os.homedir(), dir);
  await confirm(action, `${target.abs}\nThat is outside this project (${here()}).`, risk, risk === 'outside' && !wide ? dir : null);
}

/**
 * A file that runs code later, on its own, or holds the keys to something:
 * ucode's own folder, shell start-up files, ssh and git settings, git hooks,
 * scheduled jobs, login items.
 */
export function startsCode(abs) {
  const p = path.resolve(abs).replace(/\\/g, '/').toLowerCase();
  const home = os.homedir().replace(/\\/g, '/').toLowerCase();
  return p === `${home}/.ucode` || p.startsWith(`${home}/.ucode/`) ||
    p === `${home}/.ssh` || p.startsWith(`${home}/.ssh/`) ||
    /\/\.(?:bashrc|bash_profile|bash_login|bash_logout|bash_aliases|zshrc|zshenv|zprofile|zlogin|zlogout|profile|inputrc)$/.test(p) ||
    // Tool settings that hold tokens or redirect where code comes from: the user's own, not a project's.
    /^\.(?:gitconfig|npmrc|yarnrc|pypirc|netrc|git-credentials)$/.test(p.startsWith(`${home}/`) ? p.slice(home.length + 1) : '') ||
    /\/\.config\/(?:fish|git|systemd\/user|autostart)(?:\/|$)/.test(p) ||
    /\/\.git\/(?:hooks\/|config$|info\/attributes$)/.test(p) ||
    /\/(?:library\/launch(?:agents|daemons)|etc\/cron[\w.]*|var\/spool\/cron|etc\/systemd|etc\/profile(?:\.d)?|etc\/environment|etc\/sudoers(?:\.d)?)(?:\/|$)/.test(p) ||
    /\/documents\/(?:windows)?powershell\//.test(p) || /\/start menu\/programs\/startup\//.test(p);
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export function cap(text, limit = MAX_OUTPUT) {
  const s = String(text ?? '');
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}\n... [cut here — ${s.length - limit} more characters]`;
}

/**
 * Both ends of a long output: how it started and, the part that matters in a
 * failed build, how it ended. Cut from the end it lost exactly the errors.
 */
export function ends(text, limit, where = '', much = 'all') {
  const s = String(text ?? '');
  if (s.length <= limit) return s;
  const head = Math.floor(limit * 0.3);
  const tail = limit - head;
  return `${s.slice(0, head)}\n... [${s.length - limit} characters left out${where ? `; ${much} of it is in ${where}` : ''}]\n${s.slice(-tail)}`;
}

/** Every tool resolves to this shape: what the model reads, plus a one-liner. */
export function result(content, summary, limit = MAX_OUTPUT) {
  return { content: cap(content, limit), summary };
}

// ---------------------------------------------------------------------------
// Filesystem errors, translated
// ---------------------------------------------------------------------------

export function fsFailure(err, attempted, target) {
  const code = err?.code;
  const common = { attempted, cause: err };

  if (code === 'ENOENT') {
    return new ToolFailure({
      ...common,
      kind: 'not_found',
      failed: `Nothing exists at ${target}.`,
      fix: 'Check the path with list_dir or glob first. Paths are relative to the project root.',
    });
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new ToolFailure({
      ...common,
      kind: 'permission_denied',
      failed: `The operating system refused access to ${target} (${code}).`,
      fix: 'Check the permissions, or whether another program has the file open and locked.',
    });
  }
  if (code === 'EISDIR') {
    return new ToolFailure({
      ...common,
      kind: 'is_directory',
      failed: `${target} is a directory, not a file.`,
      fix: 'Use list_dir to see inside it.',
    });
  }
  if (code === 'ENOTDIR') {
    return new ToolFailure({
      ...common,
      kind: 'not_directory',
      failed: `Something along the path ${target} is a file, not a directory.`,
      fix: 'Re-check each segment of the path with list_dir.',
    });
  }
  return new ToolFailure({
    ...common,
    kind: 'io_error',
    failed: `${code ? `${code}: ` : ''}${err?.message ?? String(err)}`,
    fix: 'Confirm the path exists and is readable, then try once more.',
  });
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

export const looksBinary = (buf) => buf.includes(0);

/**
 * Split into lines the way a person counts them: a file ending in a newline
 * has that many lines, not one more empty one at the bottom.
 */
export function toLines(text) {
  const lines = String(text).split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function clip(text, n = 60) {
  const s = String(text ?? '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

// ---------------------------------------------------------------------------
// Diffs
// ---------------------------------------------------------------------------

/**
 * The changed region between two texts, with real line numbers on both sides.
 *
 * No diff algorithm is needed for what the tools actually do. Trimming the
 * identical lines off the top and the bottom leaves exactly the block that
 * changed, and the trimmed counts are the line numbers — removed lines
 * numbered where they were in the old file, added lines numbered where they
 * now are in the new one. Getting that right matters: a diff whose numbers
 * are decorative is worse than a diff with no numbers, because it invites you
 * to jump to a line that has nothing to do with the change.
 */
export function changedRegion(oldText, newText) {
  const before = toLines(oldText);
  const after = toLines(newText);

  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;

  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) tail++;

  return {
    removed: before.slice(head, before.length - tail).map((text, i) => ({ n: head + i + 1, text })),
    added: after.slice(head, after.length - tail).map((text, i) => ({ n: head + i + 1, text })),
  };
}

/**
 * Render a change for the screen as `-12| old` / `+12| new` rows.
 *
 * `offset` shifts both sides when the region being diffed is an excerpt rather
 * than a whole file — an edit_file replacement knows the line it landed on, so
 * the numbers shown are the file's numbers rather than the excerpt's.
 * A row with no number is a note about what was left out, never part of the
 * change itself.
 */
export function renderDiff({ removed, added }, { offset = 0, max = 16 } = {}) {
  const out = [];
  const room = Math.max(2, Math.floor(max / 2));

  for (const line of removed.slice(0, room)) out.push(`-${line.n + offset}| ${line.text}`);
  if (removed.length > room) out.push(`-… ${removed.length - room} more removed`);

  for (const line of added.slice(0, room)) out.push(`+${line.n + offset}| ${line.text}`);
  if (added.length > room) out.push(`+… ${added.length - room} more added`);

  return out;
}

/** The first lines of a brand-new file, so creating one shows something. */
export function renderNewFile(content, max = 16) {
  const lines = toLines(content);
  const out = lines.slice(0, max).map((text, i) => `+${i + 1}| ${text}`);
  if (lines.length > max) out.push(`+… ${lines.length - max} more lines`);
  return out;
}

// ---------------------------------------------------------------------------
// Walking and globbing
// ---------------------------------------------------------------------------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A small glob: `**`, `*`, `?` and `{a,b}`. */
export function globToRegExp(pattern) {
  let re = '';
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') { re += '(?:[^/]*/)*'; i += 3; }  // spans directories
        else { re += '.*'; i += 2; }
      } else { re += '[^/]*'; i += 1; }
    } else if (c === '?') {
      re += '[^/]'; i += 1;
    } else if (c === '{') {
      const end = pattern.indexOf('}', i);
      if (end === -1) { re += '\\{'; i += 1; }
      else {
        const alts = pattern.slice(i + 1, end).split(',').map((a) => escapeRe(a.trim()));
        re += `(?:${alts.join('|')})`;
        i = end + 1;
      }
    } else {
      re += escapeRe(c); i += 1;
    }
  }
  // Windows paths are case-insensitive, so matching should be too.
  return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
}

/**
 * Every file under a directory, as posix-style relative paths.
 * Build and vendor folders are skipped unless the caller says otherwise, and
 * an unreadable directory is stepped over rather than aborting the walk.
 */
export async function walk(base, { includeSkipped = false, limit = 20_000 } = {}) {
  const files = [];
  let level = [''];

  // A level of the tree at a time, with every directory on that level read at
  // once. Reading them one after another spends most of a large walk waiting
  // on the disk for directories that did not depend on each other.
  while (level.length && files.length < limit) {
    const next = [];
    for (let i = 0; i < level.length && files.length < limit; i += WALK_WIDTH) {
      const slice = level.slice(i, i + WALK_WIDTH);
      const listed = await Promise.all(slice.map((relDir) =>
        fs.readdir(path.join(base, relDir), { withFileTypes: true }).then(
          (entries) => ({ relDir, entries }),
          () => ({ relDir, entries: [] })   // unreadable: step over it
        )
      ));

      // Results are consumed in the order the directories were queued, so the
      // walk comes out the same every time however the reads finished.
      for (const { relDir, entries } of listed) {
        for (const entry of entries) {
          const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            if (!includeSkipped && SKIP.has(entry.name)) continue;
            next.push(rel);
          } else if (entry.isFile()) {
            files.push(rel);
          }
        }
      }
    }
    level = next;
  }

  return files.slice(0, limit);
}

/** How many directories, or files, are read at the same time. */
export const WALK_WIDTH = 32;

// ---------------------------------------------------------------------------
// Files as ucode last left them
// ---------------------------------------------------------------------------

/**
 * abs path -> the modification time ucode last saw, after reading or writing it.
 *
 * An agent that rewrites a whole file is trusting that the file still says what
 * it said when it was read. That holds right up until someone has the editor
 * open beside the terminal, saves a change mid-turn, and has it overwritten
 * without a word — the one failure here that costs work nobody can get back,
 * since the undo only holds what the turn itself replaced.
 *
 * So every read and every write leaves a stamp, and a whole-file overwrite
 * checks it first. Edits do not need the check: they read the file again a
 * moment before they touch it, and match their old_string against what is
 * actually there.
 */
const known = new Map();

/**
 * One key per file. Windows and macOS do not care about case, so "App.js" and
 * "app.js" are the same file there — and keyed apart, ucode's own write under
 * one spelling read as somebody else's edit under the other.
 */
const stampKey = (abs) => (process.platform === 'win32' || process.platform === 'darwin' ? abs.toLowerCase() : abs);

/** Record a file as ucode now knows it. Never throws: a missing stamp only costs the check. */
export async function noteFile(abs) {
  try {
    known.set(stampKey(abs), (await fs.stat(abs)).mtimeMs);
  } catch {
    known.delete(stampKey(abs));
  }
}

/**
 * Write a file and stamp it, so the next overwrite knows this change was ours.
 *
 * Written beside the file and renamed over it, so a write that fails or is cut off (full disk, a kill)
 * never leaves half a file where a whole one was. Where a rename cannot work - the file is locked or a
 * link, has other names, or the folder refuses new files - it is written in place instead.
 *
 * @param {string} abs
 * @param {string} data
 * @param {BufferEncoding} [encoding]
 */
export async function writeTracked(abs, data, encoding = 'utf8') {
  const st = await fs.lstat(abs).catch(() => null);
  if (st) await fs.access(abs, constants.W_OK); // a read-only file stays as it is: the rename below would replace it
  const beside = !st || (st.isFile() && st.nlink === 1);
  const temp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}-${Date.now().toString(36)}.ucode-tmp`);
  let done = false;
  if (beside) {
    try {
      await fs.writeFile(temp, data, encoding);
      if (st) await fs.chmod(temp, st.mode & 0o7777); // an executable script stays executable
      await fs.rename(temp, abs);
      done = true;
    } catch {
      await fs.rm(temp, { force: true }).catch(() => {});
    }
  }
  if (!done) await fs.writeFile(abs, data, encoding);
  await noteFile(abs);
}

/** Forget a file, so the next write to it goes through unchallenged. */
export function forgetFile(abs) {
  known.delete(stampKey(abs));
}

/**
 * Refuse to overwrite a file that somebody else has changed since ucode read it.
 *
 * It keeps firing until the file is read again — which is what the message tells
 * the model to do, and what stamps the new time — so a blind second try cannot
 * overwrite the edit either. A file ucode has never seen is not guarded,
 * because there is nothing to compare it against and a first write is not a
 * clobber.
 */
export async function assertUnchanged(abs, show) {
  const seen = known.get(stampKey(abs));
  if (seen === undefined) return;

  let now;
  try {
    now = (await fs.stat(abs)).mtimeMs;
  } catch {
    return; // gone, or unreadable — the write itself will say so
  }
  // Filesystems report times at different resolutions; a millisecond of slack
  // costs nothing and stops a same-second write reading as someone else's.
  if (Math.abs(now - seen) < 1) return;

  throw new ToolFailure({
    kind: 'changed_on_disk',
    attempted: `overwriting ${show}`,
    failed: `${show} has changed on disk since you last read it — someone else has edited it.`,
    fix:
      `Read ${show} again, fold your change into what is there now, and write it once more. ` +
      'Writing the version you had would throw their edit away.',
  });
}
