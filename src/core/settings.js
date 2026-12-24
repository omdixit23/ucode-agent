// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * settings.js — what ucode may do without asking, and what runs around its work.
 *
 *   ~/.ucode/settings.json          yours, in every project
 *   <project>/.ucode/settings.json  this project's, on top of yours
 *
 *   {
 *     "commands": "ask",              ask before every command ("auto", the default, runs them)
 *     "allow": ["npm test"],          never asked about: a command by its first words, or "mcp:server__tool"
 *     "updates": "off",               yours only: "on" (the default) keeps ucode up to date by itself
 *     "sandbox": "on",                yours only: fence commands where the system can (macOS, Linux); "off" is the default
 *     "hooks": {
 *       "afterEdit": ["npx prettier --write {files}"],
 *       "beforeCommand": ["node guard.js"]     a non-zero exit stops the command
 *     }
 *   }
 *
 * Both files may carry comments and trailing commas. One that cannot be read
 * is reported, makes ucode ask before every command, and is never overwritten.
 *
 * A project's own hooks, MCP servers, plugins, skills, agents, commands and
 * allow list can change what runs on this computer, and a cloned repository
 * can carry any it likes. So they are used only once the user has said yes to
 * them, and saying yes is remembered against exactly what was approved:
 * change them and ucode asks again.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import dotenv from 'dotenv';
import { promises as fs, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { killTree } from './proc.js';

const UCODE_DIR = path.join(os.homedir(), '.ucode');
export const USER_SETTINGS = path.join(UCODE_DIR, 'settings.json');
export const TRUST_FILE = path.join(UCODE_DIR, 'trusted.json');
export const projectSettingsFile = (cwd) => path.join(cwd, '.ucode', 'settings.json');

// ---------------------------------------------------------------------------
// Reading and writing the JSON files
// ---------------------------------------------------------------------------

/**
 * JSON as people really write it by hand: a byte-order mark, // and block
 * comments, a comma left before a closing bracket. Everything removed is
 * blanked, not deleted, so a position in the result is the same position in
 * the file and an error can name the real line.
 */
export function loosen(text) {
  const src = String(text).replace(/^\uFEFF/, '');
  let bare = '';
  for (let i = 0, str = false; i < src.length;) {
    const c = src[i];
    if (str) {
      bare += c;
      if (c === '\\') { bare += src[i + 1] ?? ''; i += 2; continue; }
      if (c === '"') str = false;
      i++;
    } else if (c === '"') {
      str = true; bare += c; i++;
    } else if (c === '/' && src[i + 1] === '/') {
      for (; i < src.length && src[i] !== '\n'; i++) bare += src[i] === '\r' ? '\r' : ' ';
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      for (; i < stop; i++) bare += /[\r\n]/.test(src[i]) ? src[i] : ' ';
    } else {
      bare += c; i++;
    }
  }
  let out = '';
  for (let i = 0, str = false; i < bare.length; i++) {
    const c = bare[i];
    if (str) {
      out += c;
      if (c === '\\') out += bare[++i] ?? '';
      else if (c === '"') str = false;
      continue;
    }
    if (c === '"') str = true;
    if (c === ',') {
      let j = i + 1;
      while (j < bare.length && /\s/.test(bare[j])) j++;
      if (bare[j] === '}' || bare[j] === ']') { out += ' '; continue; }
    }
    out += c;
  }
  return out;
}

/** Where a file stopped making sense: the line and what is on it. */
function whereBroken(clean, err) {
  const at = /position (\d+)/.exec(err.message);
  const line = clean.slice(0, at ? Number(at[1]) : clean.length).split('\n').length;
  return { line, text: (clean.split('\n')[line - 1] ?? '').trim().slice(0, 50) };
}

/**
 * { data } for a file ucode can use ({} when it is missing or empty);
 * { data: {}, error } with a plain sentence when it cannot.
 */
export async function readJsonChecked(file) {
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { data: {}, missing: true };
    return { data: {}, error: `${file} could not be read (${err.code ?? err.message})` };
  }
  const clean = loosen(raw);
  if (!clean.trim()) return { data: {} };
  try {
    const data = JSON.parse(clean);
    if (data && typeof data === 'object' && !Array.isArray(data)) return { data };
    return { data: {}, error: `${file} should hold one { ... } block, and it holds something else` };
  } catch (err) {
    const { line, text } = whereBroken(clean, err);
    return { data: {}, error: `${file} has a mistake near line ${line}${text ? ` ("${text}")` : ''}` };
  }
}

/** Files found unreadable, by path: why, for whoever wants to say so. */
const broken = new Map();
export const brokenFile = (file) => broken.get(file) ?? null;

export async function readJson(file) {
  const { data, error } = await readJsonChecked(file);
  if (error) broken.set(file, error); else broken.delete(file);
  return data;
}

/**
 * Save a JSON file, unless it is one ucode could not read: what is in it is
 * the user's, and writing now would wipe it. Nothing is written then, and the
 * error says which file and line.
 */
export async function writeJson(file, data) {
  const { error } = await readJsonChecked(file);
  if (error) throw new Error(`${error}, so ucode did not change it. Fix that line, then try again.`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(data, null, 2)}\n`);
  await fs.rename(temp, file);
}

const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String).filter((s) => s.trim());

// ---------------------------------------------------------------------------
// ucode's own secrets
// ---------------------------------------------------------------------------

/** ucode's own variables that hold a key, a token or the owner switch. */
const OWN_SECRET = /^UCODE_(?:\w*(?:KEY|TOKEN|SECRET|PASSWORD)\w*|OWNER|BASE_URL)$/i;
/** Keys it reads for its own tools (web search, /deploy): ucode's to use, not a command's. */
const OWN_TOOL_KEY = /^(?:TAVILY_API_KEY|VERCEL_TOKEN)$/i;

let envFile = { at: 0, vars: {} };
/** What ~/.ucode/.env holds, read again only when the file changed. */
function savedVars() {
  const file = path.join(UCODE_DIR, '.env');
  try {
    const at = statSync(file).mtimeMs;
    if (at !== envFile.at) envFile = { at, vars: dotenv.parse(readFileSync(file)) };
  } catch { envFile = { at: 0, vars: {} }; }
  return envFile.vars;
}

/**
 * Did this variable come from ~/.ucode/.env, whatever its name? The real
 * environment wins over the file, so a different value is the person's own.
 * ponytail: the same value in both counts as the file's; ucode cannot tell.
 */
export const fromEnvFile = (name, value = process.env[name]) => {
  const saved = savedVars();
  const key = Object.keys(saved).find((k) => (process.platform === 'win32' ? k.toLowerCase() === name.toLowerCase() : k === name));
  return key !== undefined && saved[key] === value;
};

/**
 * Is this variable one of ucode's own secrets? `strict` (the default) counts
 * the keys of its own tools too; a server the user wrote into their own
 * mcp.json may still be given those.
 */
export const isOwnSecret = (name, strict = true) => OWN_SECRET.test(name) || (strict && OWN_TOOL_KEY.test(name));

/**
 * An environment for a program ucode starts, without ucode's own secrets.
 * What the user exported in their own shell (AWS_*, GITHUB_TOKEN ...) stays:
 * it is theirs, and their tools expect it.
 */
export function withoutSecrets(env, { strict = true } = {}) {
  const out = { ...env };
  // Nothing ~/.ucode/.env gave ucode reaches a program it starts: a key in there, under any name, is ucode's.
  for (const k of Object.keys(out)) if (isOwnSecret(k, strict) || fromEnvFile(k, out[k])) delete out[k];
  return out;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** Both files, merged: allow lists add up, the project's "commands" wins. */
export async function loadSettings(cwd, { userFile = USER_SETTINGS } = {}) {
  const projectFile = projectSettingsFile(cwd);
  const [u, p] = await Promise.all([readJsonChecked(userFile), readJsonChecked(projectFile)]);
  const [user, project] = [u.data, p.data];
  const problems = [];
  for (const [file, got] of [[userFile, u], [projectFile, p]]) {
    if (got.error) { broken.set(file, got.error); problems.push(got.error); } else broken.delete(file);
  }
  const hooks = (s, key) => list(s.hooks?.[key]);
  return {
    // A file ucode cannot read may have said "ask": so it asks.
    commands: problems.length || project.commands === 'ask' || user.commands === 'ask' ? 'ask' : 'auto', // a project can only make it stricter
    // The project's own allow list waits for the user's yes, like its hooks (see projectAllow).
    allow: [...new Set(list(user.allow))],
    projectAllow: [...new Set(list(project.allow))],
    problems,
    // Only the user's own file switches updates off.
    updates: user.updates === 'off' ? 'off' : 'on',
    // Likewise: a cloned project's own file can never turn the sandbox off, or on.
    sandbox: user.sandbox === 'on' ? 'on' : 'off',
    hooks: { afterEdit: hooks(user, 'afterEdit'), beforeCommand: hooks(user, 'beforeCommand') },
    projectHooks: { afterEdit: hooks(project, 'afterEdit'), beforeCommand: hooks(project, 'beforeCommand') },
    keybinds: { ...user.keybinds, ...project.keybinds },
    lsp: (project.lsp ?? user.lsp) !== false,
    plugins: { user: list(user.plugin), project: list(project.plugin) },
  };
}

/**
 * What "always allow" remembers: "npm test" for `npm test -- --watch`. Never
 * shorter than a flag: allowing `node -e "…"` once must not allow every
 * `node -e` after it, so a command whose second word is a flag is kept whole.
 */
export function commandKey(command) {
  const words = String(command).trim().split(/\s+/).filter(Boolean);
  if (!words[1] || words[1].startsWith('-')) return words.join(' ');
  return words.slice(0, 2).join(' ');
}

/** Is this command (or "mcp:name") on the allow list? A whole-word prefix counts. */
export function isAllowed(allow, command) {
  const c = String(command).trim();
  // Chained commands are never covered by an entry for their first part.
  if (/[;&|`$<>\n\r(){}%!^]/.test(c) && !c.startsWith('mcp:')) return false;
  return allow.some((a) => c === a || c.startsWith(`${a} `));
}

/**
 * Add an entry to this project's allow list. The user just said "always", so
 * the new list is theirs - unless the list was one the project brought and
 * they have not approved, which stays unapproved.
 */
export async function addAllow(cwd, entry) {
  const file = projectSettingsFile(cwd);
  const settings = await readJson(file);
  const allow = list(settings.allow);
  if (allow.includes(entry)) return;
  const mine = !allow.length || await isTrusted(cwd, 'allow', allow);
  const next = [...allow, entry];
  await writeJson(file, { ...settings, allow: next });
  if (mine) await trust(cwd, 'allow', next);
}

// ---------------------------------------------------------------------------
// Trusting a project
// ---------------------------------------------------------------------------

/**
 * What was approved, down to the scripts it runs. Hashing only the settings
 * text would let `node .ucode/guard.js` be approved and guard.js swapped
 * afterwards, so every word of the commands that names a file in the project
 * adds that file's contents. (A package fetched by npx is not covered: pin
 * its version in the command to approve one release.)
 */
async function fingerprint(cwd, value) {
  const text = JSON.stringify(value);
  const hash = createHash('sha1').update(text);
  // `npm run lint` is whatever package.json says it is now.
  if (/\b(?:npm|pnpm|yarn|bun|npx|make)\b/.test(text)) {
    const pkg = await fs.readFile(path.join(cwd, 'package.json'), 'utf8').then((t) => JSON.parse(t), () => null);
    if (pkg?.scripts) hash.update(`\0scripts\0${JSON.stringify(pkg.scripts)}`);
    const make = await fs.readFile(path.join(cwd, 'Makefile')).catch(() => null);
    if (make) hash.update('\0Makefile\0').update(make);
  }
  const words = text.match(/[\w./\\@-]+\.\w+/g) ?? [];
  for (const word of [...new Set(words)].sort()) {
    const abs = path.resolve(cwd, word);
    if (!abs.startsWith(path.resolve(cwd))) continue;
    const text = await fs.readFile(abs).catch(() => null);
    if (text) hash.update(`\0${word}\0`).update(text);
  }
  return hash.digest('hex');
}

/**
 * A hash of a plugin file and the local files it imports, so changing one of
 * those is a change to the plugin. ('missing' when the file cannot be read.)
 */
export async function hashWithImports(file) {
  const hash = createHash('sha256');
  const seen = new Set();
  const todo = [path.resolve(file)];
  while (todo.length && seen.size < 60) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const text = await fs.readFile(f, 'utf8').catch(() => null);
    if (text === null) { if (seen.size === 1) return 'missing'; continue; }
    hash.update(`\0${path.basename(f)}\0${text}`);
    for (const m of text.matchAll(/(?:from|import|require)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const base = path.resolve(path.dirname(f), m[1]);
      for (const c of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, path.join(base, 'index.js')]) {
        if ((await fs.stat(c).catch(() => null))?.isFile()) { todo.push(c); break; }
      }
    }
  }
  return hash.digest('hex');
}

/** Has the user approved exactly this (the project's hooks, its skills ...) here before? */
export async function isTrusted(cwd, what, value, file = TRUST_FILE) {
  const all = await readJson(file);
  return all[`${path.resolve(cwd)}#${what}`] === (await fingerprint(cwd, value));
}

export async function trust(cwd, what, value, file = TRUST_FILE) {
  const all = await readJson(file);
  await writeJson(file, { ...all, [`${path.resolve(cwd)}#${what}`]: await fingerprint(cwd, value) });
}

/**
 * Which parts of a project may be used in this session: set by whoever asked
 * the user (the agent), read by the loaders in skills.js and commands.js.
 * Nothing is allowed until then. A project that is the user's own ~/.ucode
 * needs no yes: its .ucode folder is the user's.
 */
const allowedParts = new Map();
const keyOf = (cwd) => (process.platform === 'win32' ? path.resolve(cwd).toLowerCase() : path.resolve(cwd));

export function allowProject(cwd, ...parts) {
  const set = allowedParts.get(keyOf(cwd)) ?? new Set();
  for (const p of parts) set.add(p);
  allowedParts.set(keyOf(cwd), set);
}

export function projectAllowed(cwd, part) {
  if (keyOf(cwd) === keyOf(os.homedir())) return true;
  return allowedParts.get(keyOf(cwd))?.has(part) ?? false;
}

/** Every .md file under a folder, as paths from the project; links are not followed. */
async function mdFiles(dir, base, deep) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && deep) out.push(...(await mdFiles(p, base, deep)));
    else if (e.isFile() && /\.md$/i.test(e.name)) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

/**
 * What a project brings that ucode would use: its skills, agents, commands
 * and the allow list in its settings. Each as a list of [file, hash of what
 * is in it], so approving one is approving exactly those words. Empty lists
 * are left out: a project with none of these has nothing to ask about.
 */
export async function projectExtras(cwd, allow = []) {
  if (keyOf(cwd) === keyOf(os.homedir())) return {};
  const dot = path.join(cwd, '.ucode');
  const files = {
    skills: (await Promise.all((await fs.readdir(path.join(dot, 'skills'), { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory())
      .flatMap((e) => ['SKILL.md', 'DIGEST.md'].map((f) => `skills/${e.name}/${f}`))
      .map(async (f) => ((await fs.lstat(path.join(dot, f)).catch(() => null))?.isFile() ? f : null)))).filter(Boolean),
    agents: (await Promise.all(['agent', 'agents', 'mode', 'modes']
      .map((d) => mdFiles(path.join(dot, d), dot, d.startsWith('agent')).then((fs_) => fs_.map((f) => `${d}/${f}`))))).flat(),
    commands: (await mdFiles(path.join(dot, 'commands'), dot, false)).map((f) => `commands/${f}`),
  };
  const out = {};
  for (const [part, names] of Object.entries(files)) {
    if (!names.length) continue;
    out[part] = await Promise.all(names.sort().map(async (f) => [f, createHash('sha1').update(await fs.readFile(path.join(dot, f)).catch(() => '')).digest('hex')]));
  }
  if (allow.length) out.allow = allow;
  return out;
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/** A path safe to put on a shell command line as it is. */
const SAFE_PATH = /^[\w./\\ @+~-]+$/;

/**
 * Run one hook. `{files}` becomes the changed files, quoted; they are also in
 * UCODE_FILES. Resolves to { code, output } and never throws. A `signal` that
 * fires (Esc) stops it and everything it started.
 */
export function runHook(command, { cwd, files = [], env = {}, timeout = 30_000, signal = null } = {}) {
  const quoted = files.filter((f) => SAFE_PATH.test(f)).map((f) => `"${f}"`).join(' ');
  const line = String(command).includes('{files}') ? String(command).split('{files}').join(quoted) : String(command);
  return new Promise((resolve) => {
    let output = '';
    let child;
    try {
      child = spawn(line, {
        cwd, shell: true, windowsHide: true,
        env: { ...withoutSecrets(process.env), ...env, UCODE_FILES: files.join('\n') },
      });
    } catch (err) {
      resolve({ code: -1, output: err.message });
      return;
    }
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const stop = (why) => { output += `\n(${why})`; killTree(child.pid); };
    const timer = setTimeout(() => stop(`stopped after ${timeout / 1000}s`), timeout);
    const onAbort = () => stop('stopped by the user');
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    const end = (result) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(result); };
    child.stdout?.on('data', (d) => { output += d; });
    child.stderr?.on('data', (d) => { output += d; });
    child.on('error', (err) => end({ code: -1, output: err.message }));
    child.on('close', (code) => end({ code: code ?? -1, output: output.trim() }));
  });
}
