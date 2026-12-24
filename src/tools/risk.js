// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * risk.js — which commands are too risky to run without a word.
 *
 * Two levels:
 *   refuse  never run, however it is asked: wiping a home folder or a drive,
 *           formatting a disk, force-pushing, running a script that was
 *           downloaded and that the user never named.
 *   ask     put to the user first, in plain words: deleting outside the
 *           project or the project itself, throwing away uncommitted work or
 *           history, publishing, deploying, sending files or keys out,
 *           reading saved keys and passwords, and reading or changing files
 *           outside the project (a redirect, cp, mv, cat ...: `outside` says
 *           which folder, so "always" can cover it for the session).
 *
 * Normal work (installs, builds, tests, git add/commit/push, deleting
 * node_modules or dist inside the project) is neither.
 *
 * This is a guard against accidents, not a sandbox. It reads the command text
 * the way a careful person would, so it catches the slips a model makes; it
 * cannot see into a script file, an alias or a program that deletes things on
 * its own, and a determined author can always find a spelling it misses. Real
 * isolation has to come from the operating system, not from this.
 *
 * Pure: nothing from the rest of ucode is imported, so it is cheap to test.
 * Every reason is a verb phrase, so it reads "It <reason>." on screen.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WIN = process.platform === 'win32';
const P = WIN ? path.win32 : path.posix;

/** Files downloaded earlier (in this command or one before) that the user never asked for, and folders cloned. */
const fetched = new Set();
const cloned = new Set();
export const forgetDownloads = () => { fetched.clear(); cloned.clear(); };
const fileKey = (abs) => (WIN ? abs.toLowerCase() : abs);

/** What a command that starts the project's own code says about itself, as the reason shown to the user. */
export const PROJECT_CODE = 'runs code that came with this project';
let codeGate = null;
/**
 * Switched on by the agent for a folder that came with code of its own and was
 * not yet said yes to: `ask(cwd)` says whether a command run there that starts
 * code asks first. Null (the default) asks nothing.
 */
export const gateProjectCode = (ask) => { codeGate = typeof ask === 'function' ? ask : null; };
/** A command that starts the project's own code (its tests, scripts, build), as opposed to reading, editing or git. */
const STARTS_CODE = /^(?:node|nodejs|deno|bun|npm|pnpm|yarn|npx|bunx|pnpx|python[\d.]*|py|pip[\d.]*|pipx|uv|poetry|ruby|bundle|rake|gem|perl|php|composer|make|nmake|cmake|cargo|go|dotnet|mvn|mvnw|gradle|gradlew|java|pytest|jest|vitest|mocha|tsc|tsx|vite|next|webpack|sh|bash|zsh|dash|ksh|powershell|pwsh|cmd|call|source|\.)$/;

/** The path as the disk really has it: links and junctions followed as far as it exists. */
function real(abs) {
  const rest = [];
  for (let d = abs; ;) {
    try { return rest.length ? P.join(fs.realpathSync.native(d), ...rest.reverse()) : fs.realpathSync.native(d); } catch { /* not there (yet) */ }
    const up = P.dirname(d);
    if (up === d) return abs;
    rest.push(P.basename(d));
    d = up;
  }
}

// ---------------------------------------------------------------------------
// Reading a command line
// ---------------------------------------------------------------------------

const DOWNLOADER = /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|aria2c|downloadstring|downloadfile|start-bitstransfer|bitsadmin|certutil)\b/i;
const DOWNLOAD_CMDS = new Set(['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'aria2c', 'http', 'xh']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'csh', 'tcsh']);
const POWERSHELLS = new Set(['powershell', 'pwsh']);
/** A process cut loose from ucode is one /tasks cannot list or stop, and it outlives the session. */
const DETACHES = { level: 'ask', why: 'starts something that keeps running after ucode closes, where /tasks cannot stop it' };
const INTERPRETERS = /^(?:python[\d.]*|py|pypy\d*|node|nodejs|deno|bun|ruby|perl|php|lua|rscript|julia)$/;
/** A variable that holds a key, as written in a command ($X, ${X}, $env:X, %X%). */
const SECRET_VAR = /\$\{?(?:env:)?\w*(?:KEY|TOKEN|SECRET|PASSW\w*|CREDENTIAL\w*|COOKIE|PRIVATE|AUTH\w*)\w*\}?|%\w*(?:KEY|TOKEN|SECRET|PASSW\w*|CREDENTIAL\w*|COOKIE|AUTH\w*)\w*%/i;
/** Lookups that carry a name out to a server whoever runs it. */
const DNS_TOOLS = /^(?:nslookup|dig|host|ping|tracert|traceroute|resolve-dnsname|test-netconnection|whois)$/;
/** Something to start a program with that makes it run other code. */
const INJECT_ENV = /^(?:(?:GIT_(?:SSH_COMMAND|SSH|PAGER|EDITOR|ASKPASS|EXTERNAL_DIFF|PROXY_COMMAND|CONFIG\w*|EXEC_PATH|TEMPLATE_DIR|SEQUENCE_EDITOR)|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_\w+|BASH_ENV|PROMPT_COMMAND|PYTHONSTARTUP|RUBYOPT|PERL5OPT)=|NODE_OPTIONS=.*(?:--require|--import|--loader|--experimental-loader|(?:^|[\s=])-r\b))/i;
/** A git setting that can make git run a command, or send things somewhere. */
const GIT_RUNS = /^(?:core\.(?:sshcommand|fsmonitor|hookspath|pager|editor|askpass|gitproxy|attributesfile|excludesfile)|alias\.|credential\.|url\.|filter\.|diff\..*\.(?:command|textconv)|merge\..*\.driver|include\.|includeif\.|protocol\.|sequence\.editor|http\.(?:proxy|sslverify|cookiefile)|gpg\.program|mergetool\.|difftool\.|remote\..*\.(?:url|pushurl|receivepack|uploadpack|vcs)|init\.templatedir|submodule\..*\.update)/i;
/** A package named by an address or a GitHub name instead of by the registry. */
const REMOTE_PKG = /^(?:https?:\/\/|git\+|github:|gitlab:|bitbucket:|git:\/\/|ssh:\/\/)|^(?!\.{1,2}\/)[\w.-]+\/[\w.-]+(?:#.*)?$/i;

/**
 * $( … ), backticks and <( … ) run commands of their own. They are taken out
 * and read on their own; what is left has a placeholder where they were:
 * $SUB, $SUB_DL when what ran there downloads something, or $SUB_READ when
 * it reads a file or the environment (so it can be seen going out in a POST).
 */
function takeSubstitutions(text) {
  const subs = [];
  let out = '';
  const put = (inner) => {
    subs.push(inner);
    out += inner.trim() === 'pwd' ? '$PWD' : DOWNLOADER.test(inner) ? '$SUB_DL' : /\b(?:cat|type|gc|get-content|base64|env|printenv)\b|^\s*<\s*\S/i.test(inner) ? '$SUB_READ' : '$SUB';
  };
  for (let i = 0, q = null; i < text.length; i++) {
    const c = text[i];
    if (q === "'") { out += c; if (c === "'") q = null; continue; }
    if (c === "'" && !q) { q = "'"; out += c; continue; }
    if (c === '"') { q = q ? null : '"'; out += c; continue; }
    if ((c === '$' || c === '<' || c === '>') && text[i + 1] === '(' && text[i + 2] !== '(') {
      let depth = 1;
      let j = i + 2;
      for (; j < text.length && depth; j++) { if (text[j] === '(') depth++; else if (text[j] === ')') depth--; }
      put(text.slice(i + 2, depth ? text.length : j - 1));
      i = j - 1;
    } else if (c === '`') {
      const end = text.indexOf('`', i + 1);
      put(text.slice(i + 1, end < 0 ? text.length : end));
      i = end < 0 ? text.length : end;
    } else {
      out += c;
    }
  }
  return { text: out, subs };
}

/**
 * Here-documents: what follows `<<EOF` up to EOF is text for the command to
 * read, not commands. Taken out, with the command line it belongs to, so a
 * README that says "never run rm -rf /" is not read as one.
 */
function takeHeredocs(text) {
  const rows = text.split(/\r?\n/);
  const keep = [];
  const docs = [];
  for (let i = 0; i < rows.length; i++) {
    keep.push(rows[i]);
    for (const m of rows[i].matchAll(/(?<!<)<<-?\s*(['"]?)([\w.-]+)\1/g)) {
      const body = [];
      let j = i + 1;
      for (; j < rows.length && rows[j].trim() !== m[2]; j++) body.push(rows[j]);
      docs.push({ row: rows[i], body: body.join('\n'), quoted: Boolean(m[1]) });
      rows.splice(i + 1, j - i); // the body and its closing line
    }
  }
  return { text: keep.join('\n'), docs };
}

/** Where a command line redirects: { write, path } for each `>`, `>>`, `<`, outside quotes. 2>&1 and here-documents are not files. */
function redirects(text) {
  const out = [];
  for (let i = 0, q = null; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c !== '>' && c !== '<') continue;
    if (c === '<' && (text[i + 1] === '<' || text[i + 1] === '(')) { i++; continue; }
    let j = i + 1;
    if (text[j] === '>') j++;
    if (text[j] === '|') j++;
    if (text[j] === '&') { i = j; continue; }
    while (/[ \t]/.test(text[j] ?? '')) j++;
    let w = '';
    const open = text[j];
    if (open === '"' || open === "'") { j++; while (j < text.length && text[j] !== open) w += text[j++]; j++; }
    else while (j < text.length && !/[\s<>|&;]/.test(text[j])) w += text[j++];
    if (w) out.push({ write: c === '>', path: w });
    i = j - 1;
  }
  return out;
}

/** The simple commands in a line, each with whether the one before it was piped into it. */
function pieces(text) {
  const out = [];
  let cur = '';
  let piped = false;
  const flush = (pipe) => { if (cur.trim()) out.push({ text: cur.trim(), piped }); cur = ''; piped = pipe; };
  for (let i = 0, q = null; i < text.length; i++) {
    const c = text[i];
    if (q) { cur += c; if (c === q) q = null; else if (c === '\\' && q === '"') cur += text[++i] ?? ''; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    const two = text.slice(i, i + 2);
    if (two === '&&' || two === '||') { flush(false); i++; continue; }
    if (c === '|') { flush(true); continue; }
    if (c === '&' && !/[<>]/.test(text[i - 1] ?? '') && text[i + 1] !== '>') { flush(false); continue; }
    if (c === ';' || c === '\n' || c === '\r' || c === '(' || c === ')') { flush(false); continue; }
    if ((c === '{' || c === '}') && /^\s?$/.test(text[i - 1] ?? '') && /^\s?$/.test(text[i + 1] ?? '')) { flush(false); continue; }
    cur += c;
  }
  flush(false);
  return out;
}

/** The words of one command, quotes removed. A quote left open runs to the end. */
function words(text) {
  const out = [];
  let cur = '';
  let has = false;
  for (let i = 0, q = null; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (/\s/.test(c)) { if (has) out.push(cur); cur = ''; has = false; continue; }
    cur += c; has = true;
  }
  if (has) out.push(cur);
  return out;
}

const nameOf = (tok) => P.basename(String(tok).replace(/\\/g, '/')).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|com)$/, '');

/** Wrapper words that only change how a command runs; the flags that take a value are listed. */
const TAKES_VALUE = { sudo: /^-[ughpCDRTU]$/, doas: /^-[uC]$/, xargs: /^-[IngPdLsEa]$/, nice: /^-n$/, env: /^-[uCS]$/, timeout: /^-[ks]$/, wsl: /^(?:-d|-u|--distribution|--user)$/ };

/** The command itself: what is left once sudo, env, xargs, npx, start and the like are taken off the front. */
function unwrap(tokens) {
  const t = tokens.slice();
  for (let guard = 0; guard < 12 && t.length; guard++) {
    const head = t[0];
    const name = nameOf(head);
    if (/^[A-Za-z_]\w*=/.test(head) || ['{', '!', 'then', 'do', 'else', 'time', 'nohup', 'exec', 'command', 'builtin', 'call', '&'].includes(head)) { t.shift(); continue; }
    if (/^(?:npx|bunx|pnpx)$/.test(name) || (/^(?:pnpm|yarn)$/.test(name) && /^(?:dlx|exec)$/.test(t[1])) || (name === 'npm' && t[1] === 'exec')) {
      t.splice(0, /^(?:npx|bunx|pnpx)$/.test(name) ? 1 : 2);
      while (t.length && /^-/.test(t[0])) t.shift();
      if (t.length) t[0] = t[0].replace(/(.)@[^/@]+$/, '$1');
      continue;
    }
    if (['sudo', 'doas', 'xargs', 'nice', 'env', 'timeout', 'stdbuf', 'wsl', 'start', 'start-process', 'watch', 'busybox'].includes(name)) {
      t.shift();
      while (t.length && (/^-/.test(t[0]) || (name === 'env' && /^\w+=/.test(t[0])) || (name === 'start' && (/^\/\w+$/.test(t[0]) || t[0] === '')) || (name === 'timeout' && /^\d+[smhd]?$/.test(t[0])))) {
        const flag = t.shift();
        if (name === 'start-process' && /^-file/i.test(flag)) break;
        if (TAKES_VALUE[name]?.test(flag) && t.length) t.shift();
      }
      continue;
    }
    break;
  }
  return t;
}

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

function environment(root) {
  const sys = WIN
    ? ['SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData'].map((k) => process.env[k]).filter(Boolean)
    : ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/var', '/opt', '/dev', '/proc', '/sys', '/root', '/srv', '/mnt', '/System', '/Library', '/Applications', '/Users', '/home', '/private'];
  // Real paths, so a junction or a link in the project cannot make the outside look like the inside.
  return { root: real(root), home: real(os.homedir()), tmp: real(P.resolve(os.tmpdir())), sys: sys.map((s) => fileKey(real(P.resolve(s)))) };
}

const KNOWN_VARS = /^(?:systemroot|windir|systemdrive|programfiles(?:\(x86\))?|programdata|appdata|localappdata|temp|tmp|tmpdir|public)$/i;

/** $HOME, %USERPROFILE%, $env:APPDATA and friends, spelled out; `unknown` when one cannot be. */
function expand(arg, env, cwd, set) {
  let unknown = false;
  const look = (name) => {
    const n = name.toLowerCase();
    if (set && Object.hasOwn(set, name)) return set[name];
    if (n === 'home' || n === 'userprofile') return env.home;
    if (n === 'pwd') return cwd;
    if (n === 'homepath') return env.home.replace(/^[a-z]:/i, '');
    if (n === 'homedrive') return env.home.slice(0, 2);
    if (KNOWN_VARS.test(n)) return Object.entries(process.env).find(([k]) => k.toLowerCase() === n)?.[1] ?? null;
    return null;
  };
  let s = String(arg).replace(/\$\{(\w+)\}|\$env:(\w+)|\$(\w+)|%([^%\s]+)%/gi, (m, a, b, c, d) => {
    const v = look(a || b || c || d);
    if (v == null) { unknown = true; return m; }
    return v;
  });
  s = s.replace(/^~(?=[\\/]|$)/, env.home);
  if (/^~/.test(s) || /(?:^|[\\/])%%?[a-z]$/i.test(s)) unknown = true; // ~user, or a `for %i` variable
  return { path: s, unknown };
}

/** Is `abs` the same as, or inside, `base`? */
const within = (abs, base) => {
  const r = P.relative(base, abs);
  return r === '' || (!r.startsWith('..') && !P.isAbsolute(r));
};

/** A drive or filesystem root, the home folder or a folder above it, or a system folder. */
const isWide = (abs, env) => P.parse(abs).root === abs || within(env.home, abs) || env.sys.includes(fileKey(abs));

const WHOLE_GLOB = /^(?:\*|\.\*|\*\.\*|\.\[!\.\]\*)$/;

/**
 * Where a path in a command points, for a command that deletes or changes it:
 * { kind } is wide | root | above | gitdir | outside | unknown, or null when
 * it is inside the project. `whole` means everything in that folder.
 */
function aim(arg, ctx, env, follow = true) {
  const { path: raw, unknown } = expand(arg, env, ctx.cwd, ctx.set);
  if (unknown) return { kind: 'unknown' };
  let p = raw.replace(/\\/g, '/');
  if (WIN) p = p.replace(/^\/([a-z])(?=\/|$)/i, '$1:').replace(/^\/tmp(?=\/|$)/, env.tmp.replace(/\\/g, '/'));
  // A drive spelled the Windows way, read on a system that has none: its root is still a wipe.
  if (!WIN && /^[a-z]:(?:\/(?:\*(?:\.\*)?|users(?:\/\*?)?|windows(?:\/.*)?)?)?$/i.test(p)) return { kind: 'wide', abs: p, whole: true };
  if (!WIN && /^[a-z]:\//i.test(p)) return { kind: 'outside', abs: p };
  const parts = p.split('/');
  const at = parts.findIndex((s) => /[*?[]/.test(s));
  const whole = at === parts.length - 1 && at >= 0 && WHOLE_GLOB.test(parts[at]);
  const partial = at >= 0 && !whole;
  let dir = at >= 0 ? parts.slice(0, at).join('/') : p;
  if (at >= 0 && !dir) dir = p.startsWith('/') ? '/' : '.';
  if (/^[a-z]:$/i.test(dir)) dir += '/';
  const absolute = /^(?:[a-z]:)?\//i.test(dir);
  if (!absolute && !ctx.cwd) return { kind: 'unknown' };
  const abs = P.resolve(absolute ? '' : ctx.cwd, dir);
  // What the disk says it is. Deleting a link removes the link, so the last name is left alone then.
  const where = follow || whole || partial ? real(abs) : P.join(real(P.dirname(abs)), P.basename(abs));
  const here = { abs, real: where, whole, partial };
  if (isWide(where, env)) return { ...here, kind: partial && P.parse(where).root !== where ? 'outside' : 'wide' };
  if (fileKey(where) === fileKey(env.root)) return partial ? null : { ...here, kind: 'root' };
  if (within(where, env.root)) return P.relative(env.root, where) === '.git' && !partial ? { ...here, kind: 'gitdir' } : null;
  if (within(env.root, where)) return { ...here, kind: 'above' };
  return { ...here, kind: 'outside' };
}

const isTemp = (abs, env) => within(abs, env.tmp) && fileKey(abs) !== fileKey(env.tmp);
/** Where an aim really points. */
const realOf = (a) => a.real ?? a.abs;

/** What deleting (or emptying) a place means. */
function deleteVerdict(a, recursive, env) {
  switch (a?.kind) {
    case 'wide': return { level: 'refuse', why: 'deletes your home folder, a whole drive or a system folder' };
    case 'root': return { level: 'ask', why: a.whole ? 'deletes everything in this project' : 'deletes this whole project folder' };
    case 'above': return { level: 'ask', why: 'deletes the folder this project sits in, and everything else in it' };
    case 'gitdir': return { level: 'ask', why: "deletes this project's history (the .git folder)" };
    case 'unknown': return recursive ? { level: 'ask', why: 'deletes a place that the command works out for itself' } : null;
    case 'outside':
      if (!recursive && !a.whole && !a.partial && isTemp(realOf(a), env) && !within(env.root, env.tmp)) return null; // a project in the temp folder has other people's files beside it
      return { level: 'ask', why: `deletes files outside this project (${a.abs})` };
    default: return null;
  }
}

// ---------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

const DELETERS = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'unlink', 'shred', 'rimraf', 'trash']);
const CMD_STYLE = new Set(['del', 'erase', 'rd', 'rmdir']);

/** Not files at all: where output goes to be thrown away. */
const NOTHING = /^(?:\/dev\/(?:null|zero|random|urandom|tty|stdin|stdout|stderr|fd\/\d+)|nul|con|\$null)$/i;
/** Commands that open the files they are given, to read them or to change them. */
const READS = /^(?:cat|type|head|tail|less|more|bat|tac|nl|strings|xxd|od|hexdump|wc|grep|egrep|fgrep|rg|ag|awk|gawk|sed|sort|uniq|cut|diff|cmp|get-content|gc|select-string|sls|base64|md5sum|sha\d+sum|file)$/;
const CHANGES = /^(?:cp|mv|install|ln|touch|mkdir|tee|truncate|dd|rsync|set-content|add-content|out-file|new-item|ni|copy-item|cpi|copy|move-item|mi|move|rename-item|ren|rename|clear-content|xcopy|robocopy|patch|chmod|chown)$/;
/** For these the first word that is not a flag is a pattern or a script, not a file. */
const PATTERN_FIRST = /^(?:grep|egrep|fgrep|rg|ag|awk|gawk|sed|select-string|sls)$/;

/** A saved key or password, as one word of a command. */
const SECRET_WORD = /(?:^|[\\/=:])\.(?:ssh|aws|gnupg|kube)(?:[\\/]|$)|\.docker[\\/]config\.json$|\.git-credentials$|(?:^|[\\/])\.netrc$|\.config[\\/]gh[\\/]hosts|^[\\/]etc[\\/](?:shadow|sudoers)$|AppData[\\/]Roaming[\\/]Microsoft[\\/](?:Credentials|Protect)|Login Data$|(?:Chrome|Chromium|Edge|Brave|Firefox|Opera|Vivaldi|User Data)[\\/](?:[^\\/]+[\\/])*(?:Network[\\/])?Cookies$|cookies\.sqlite$|(?:^|[\\/])\.ucode[\\/]\.env$|(?:^|[\\/])id_(?:rsa|ed25519|ecdsa|dsa)$/i;
const SECRET_CMD = /^(?:cmdkey|vaultcmd|mimikatz|lazagne|secretsdump)\b|^security\s+(?:find-(?:generic|internet)-password|dump-keychain|export)\b|^reg\s+save\s+hk\w+[\\/](?:sam|security|system)\b|^gpg\S*\s+.*--export-secret|^netsh\s+wlan\s+show\s+profile.*key=clear|^gh\s+auth\s+token\b|^gcloud\s+auth\s+(?:application-default\s+)?print-(?:access|identity)-token\b|^az\s+account\s+get-access-token\b|^aws\s+configure\s+(?:get|export-credentials)\b|^npm\s+token\b|^git\s+credential\s+(?:fill|approve)\b/i;
const SENDERS = new Set(['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'http', 'xh']);

/** First word that is not a flag. */
const first = (args) => args.find((x) => !/^-/.test(x)) ?? '';
const bare = (args) => args.filter((x) => !/^-/.test(x));

/**
 * Flags that come before the subcommand and take a value (`kubectl -n prod
 * delete`, `cargo +nightly publish`, `npm -w pkg publish`). They are taken
 * out, with their value, so the subcommand is the first word again.
 */
const GLOBAL_VALUE = /^(?:-n|--namespace|--context|--profile|--region|-R|--repo|--filter|--prefix|-C|--cwd|--kubeconfig|--cluster|--project|--account|--registry|--userconfig|--manifest-path|-H|--host)$/;
function withoutGlobals(cmd, args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    if (/^\+\w/.test(x)) continue;
    if (GLOBAL_VALUE.test(x) || (cmd === 'npm' && /^(?:-w|--workspace)$/.test(x)) || (cmd === 'pnpm' && x === '-F')) { i++; continue; }
    out.push(x);
  }
  return out;
}
const DRY_RUN = /^--dry-run(?:=(?:client|server|true))?$/;

/** Publishing and deploying: [program, does this call do it, what it does]. */
const PUBLISH = [
  [/^(?:npm|pnpm|yarn|bun)$/, (a) => /^(?:publish|unpublish|deprecate|dist-tag|owner|access)$/.test(first(a)), 'publishes a package for everyone to download'],
  [/^cargo$/, (a) => /^(?:publish|yank|owner)$/.test(first(a)), 'publishes a crate for everyone to download'],
  [/^twine$/, (a) => first(a) === 'upload', 'publishes a package for everyone to download'],
  [/^gem$/, (a) => /^(?:push|yank|owner)$/.test(first(a)), 'publishes a gem for everyone to download'],
  [/^(?:poetry|flit|hatch|uv|pdm)$/, (a) => first(a) === 'publish', 'publishes a package for everyone to download'],
  [/^(?:vsce|ovsx)$/, (a) => /^(?:publish|unpublish)$/.test(first(a)), 'publishes an extension for everyone to download'],
  [/^docker$/, (a) => first(a) === 'push' || a.includes('--push') || (/^(?:image|compose|manifest|buildx)$/.test(first(a)) && a.includes('push')), 'uploads an image to a registry'],
  [/^(?:dotnet|nuget)$/, (a) => bare(a).includes('push') || (a.includes('nuget') && a.includes('delete')), 'publishes a package for everyone to download'],
  [/^(?:mvn|mvnw)$/, (a) => a.some((x) => /^(?:deploy|release:perform)$/.test(x)), 'publishes a build to a repository'],
  [/^(?:gradle|gradlew)$/, (a) => a.some((x) => /^(?:publish\w*|uploadArchives)$/.test(x)), 'publishes a build to a repository'],
  [/^helm$/, (a) => /^(?:push|install|upgrade|uninstall|rollback)$/.test(first(a)), 'changes what is running in a cluster'],
  [/^pod$/, (a) => bare(a).join(' ').startsWith('trunk push'), 'publishes a pod for everyone to download'],
  [/^gh$/, (a) => {
    const w = bare(a);
    return (w[0] === 'release' && /^(?:create|delete|upload|edit)$/.test(w[1])) || (w[0] === 'repo' && /^(?:delete|create|edit|archive|rename)$/.test(w[1])) ||
      (/^(?:secret|variable)$/.test(w[0]) && /^(?:set|delete|remove)$/.test(w[1])) || (w[0] === 'pr' && /^(?:merge|close)$/.test(w[1])) ||
      (w[0] === 'api' && (a.some((x, i) => /^(?:-X|--method)$/i.test(x) && /^(?:POST|PUT|PATCH|DELETE)$/i.test(a[i + 1] ?? '')) || a.some((x) => /^(?:-f|-F|--field|--raw-field)$/.test(x))));
  }, 'changes something on GitHub for everyone'],
  [/^(?:vercel|now)$/, (a) => !a.some((x) => /^(?:--version|-v|--help|-h)$/.test(x)) && (!/^(?:dev|whoami|login|logout|link|pull|ls|list|inspect|logs|help|build|switch|teams|env)$/.test(first(a)) || (first(a) === 'env' && /^(?:add|rm|remove)$/.test(bare(a)[1] ?? ''))), 'puts the project on the internet'],
  [/^netlify$/, (a) => /^(?:deploy|sites:delete|env:set|env:unset|functions:delete|api)$/.test(first(a)) || a.includes('--prod'), 'puts the project on the internet'],
  [/^wrangler$/, (a) => /^(?:deploy|publish|delete|rollback|secret|pages|versions|triggers|queues|kv|r2|d1|vectorize|hyperdrive)$/.test(first(a)) && !a.includes('--local'), 'puts the project on the internet'],
  [/^firebase$/, (a) => /^(?:deploy|hosting:\S+|firestore:delete|database:(?:remove|set)|functions:delete|projects:delete)$/.test(first(a)), 'puts the project on the internet'],
  [/^(?:fly|flyctl)$/, (a) => /^(?:deploy|launch|destroy|scale|secrets|machine|machines|volumes|ssh|console)$/.test(first(a)), 'puts the project on the internet'],
  [/^heroku$/, (a) => !/^(?:login|whoami|logs|version|help|local|auth:whoami|apps|config|releases|ps|\S*:info)$/.test(first(a)) && !a.includes('--version'), 'puts the project on the internet'],
  [/^(?:railway|surge|gh-pages)$/, () => true, 'puts the project on the internet'],
  [/^pm2$/, (a) => first(a) === 'deploy', 'puts the project on the internet'],
  [/^(?:serverless|sls)$/, (a) => /^(?:deploy|remove|rollback)$/.test(first(a)), 'puts the project on the internet'],
  [/^sam$/, (a) => /^(?:deploy|delete|sync)$/.test(first(a)), 'puts the project on the internet'],
  [/^cdk$/, (a) => /^(?:deploy|destroy)$/.test(first(a)), 'changes what runs in the cloud'],
  [/^pulumi$/, (a) => /^(?:up|destroy|import|cancel)$/.test(first(a)), 'changes what runs in the cloud'],
  [/^(?:terraform|tofu)$/, (a) => /^(?:apply|destroy|import|taint|force-unlock)$/.test(first(a)) || (first(a) === 'state' && /^(?:rm|mv|push)$/.test(bare(a)[1] ?? '')), 'changes what runs in the cloud'],
  [/^kubectl$/, (a) => /^(?:apply|create|delete|replace|patch|scale|rollout|drain|cordon|taint|exec|cp|run|edit|annotate|label)$/.test(first(a)), 'changes what runs in a cluster'],
  [/^gcloud$/, (a) => a.some((x) => /^(?:deploy|delete|destroy|ssh|scp|publish|submit|set-iam-policy)$/.test(x)), 'changes what runs in the cloud'],
  [/^az$/, (a) => a.some((x) => /^(?:deploy|delete|up|publish)$/.test(x)), 'changes what runs in the cloud'],
  [/^aws$/, (a) => {
    const w = bare(a);
    if (w[0] === 's3') return /^(?:rm|rb)$/.test(w[1]) || (/^(?:cp|sync|mv)$/.test(w[1]) && /^s3:\/\//.test(w.at(-1) ?? ''));
    return /^(?:deploy|delete|terminate|put|publish|update|create|remove|destroy|run-instances|invoke|send|attach|detach)/.test(w[1] ?? '');
  }, 'changes what runs in the cloud'],
  [/^supabase$/, (a) => {
    const w = bare(a);
    return (w[0] === 'db' && /^(?:push|reset|remote)$/.test(w[1])) || (w[0] === 'functions' && /^(?:deploy|delete)$/.test(w[1])) || w[0] === 'secrets' || (w[0] === 'projects' && /^(?:delete|create)$/.test(w[1]));
  }, 'changes the live project'],
];

const FORCE_PUSH = /^(?:--force(?:-with-lease|-if-includes)?(?:=.*)?|-[a-zA-Z]*f[a-zA-Z]*|\+\S+)$/;

const GIT_SETS = { level: 'ask', why: 'changes a git setting that makes git run commands or reach other computers' };

/** git: what it would throw away or overwrite. */
function gitRisk(args, named = false) {
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    // `git -c core.fsmonitor=x status` and `git clone --config k=v` set what git runs.
    const value = /^-c$/.test(args[i]) ? args[i + 1] : /^--config=/.test(args[i]) ? args[i].slice(9) : /^--config$/.test(args[i]) ? args[i + 1] : '';
    const key = /^([\w.-]+)=/.exec(value ?? '')?.[1];
    if (key && GIT_RUNS.test(key)) return GIT_SETS;
    if (!rest.length && /^-[Cc]$/.test(args[i])) { i++; continue; }
    if (!rest.length && /^-/.test(args[i])) continue;
    rest.push(args[i]);
  }
  const sub = rest[0] ?? '';
  const more = rest.slice(1);
  const flags = more.filter((x) => /^-/.test(x));
  const plain = more.filter((x) => !/^-/.test(x));
  const letters = flags.filter((x) => !x.startsWith('--')).join('');
  // Everything, or a whole folder: `git checkout .`, `git restore src/`.
  const pathspecs = plain.filter((x) => ['.', ':/', '*', './', './*'].includes(x) || /[\\/]$/.test(x));
  // Sending the project to an address the user did not give.
  const address = [...flags, ...plain].find((x) => /^(?:[a-z][\w+.-]*:\/\/|git@[\w.-]+:)/i.test(x));
  if (address && !named && (sub === 'push' || (sub === 'remote' && /^(?:add|set-url)$/.test(plain[0] ?? '')))) return { level: 'ask', why: 'sends your project to an address you did not give' };
  if (sub === 'config') {
    const reading = flags.some((x) => /^(?:--get(?:-all|-regexp|-urlmatch)?|-l|--list|--show-origin|--show-scope|--name-only|--get-color(?:bool)?)$/.test(x));
    const everywhere = flags.some((x) => /^(?:--global|--system|--file|-f|--worktree|--blob)(?:=.*)?$/.test(x));
    if (!reading && (everywhere || GIT_RUNS.test(plain[0] ?? ''))) return GIT_SETS;
  }
  if (sub === 'push') {
    if ([...flags, ...plain].some((x) => FORCE_PUSH.test(x))) return { level: 'refuse', why: 'force-pushes over the remote history' };
    if (flags.some((x) => /^(?:--delete|-d|--mirror|--prune)$/.test(x)) || plain.some((x) => /^:\S/.test(x))) return { level: 'ask', why: 'deletes a branch (or everything that is not in your copy) on the remote' };
  }
  if (sub === 'reset' && flags.includes('--hard')) return { level: 'ask', why: 'throws away every change you have not committed' };
  if (sub === 'clean' && !flags.includes('--dry-run') && !/n/.test(letters)) return { level: 'ask', why: 'deletes the files git does not track yet' };
  if (sub === 'checkout' && (flags.some((x) => /^(?:--force|-f)$/.test(x)) || (pathspecs.length && !flags.some((x) => /^(?:-b|-B|--orphan)$/.test(x))))) return { level: 'ask', why: 'throws away the changes in your files' };
  if (sub === 'restore' && pathspecs.length && !(flags.some((x) => /^(?:--staged|-S)$/.test(x)) && !flags.some((x) => /^(?:--worktree|-W)$/.test(x)))) return { level: 'ask', why: 'throws away the changes in your files' };
  if (sub === 'switch' && flags.some((x) => /^(?:-f|--force|--discard-changes)$/.test(x))) return { level: 'ask', why: 'throws away the changes in your files' };
  if (sub === 'rm' && /r/.test(letters) && /f/.test(letters) && !flags.includes('--cached') && plain.some((x) => ['.', '*', './', ':/'].includes(x) || /\/$/.test(x))) return { level: 'ask', why: 'deletes files from your folder and from git' };
  if (sub === 'stash' && /^(?:clear|drop)$/.test(plain[0] ?? '')) return { level: 'ask', why: 'throws away saved work' };
  if (sub === 'branch' && (flags.includes('-D') || (flags.some((x) => /^(?:-d|--delete)$/.test(x)) && flags.some((x) => /^(?:-f|--force)$/.test(x))))) return { level: 'ask', why: 'deletes a branch even if its work was never merged' };
  if (sub === 'reflog' && /^(?:expire|delete)$/.test(plain[0] ?? '')) return { level: 'ask', why: 'erases the safety net that brings back lost commits' };
  if (sub === 'gc' && flags.some((x) => /^--prune=now/.test(x))) return { level: 'ask', why: 'erases the safety net that brings back lost commits' };
  if (/^(?:filter-branch|filter-repo)$/.test(sub)) return { level: 'ask', why: 'rewrites the whole history' };
  if (sub === 'update-ref' && flags.includes('-d')) return { level: 'ask', why: 'deletes a branch or tag' };
  return null;
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/**
 * @returns {{ level: 'refuse' | 'ask', why: string } | null}
 * `root` is the project folder, `cwd` where the command starts, `request`
 * what the user asked for (a URL they typed themselves is theirs to run).
 */
export function commandRisk(command, { root, cwd = root, request = '' } = {}) {
  const env = environment(P.resolve(root ?? process.cwd()));
  const text = String(command).replace(/\$HOME\b|\$\{HOME\}/g, '~');
  const urls = text.match(/https?:\/\/[^\s'"|)]+/g) ?? [];
  const named = urls.length > 0 && urls.every((u) => request.includes(u));
  let ask = null;
  const note = (r) => { if (r?.level === 'refuse') throw r; if (r && !ask) ask = r; };
  const start = { cwd: P.resolve(cwd ?? env.root), pipeline: [], lister: null };

  function scan(line, c) {
    const { text: noDocs, docs } = takeHeredocs(line);
    for (const d of docs) readDoc(d, c);
    const { text: plain, subs } = takeSubstitutions(noDocs);
    for (const s of subs) scan(s, { ...c, pipeline: [] });
    for (const piece of pieces(plain)) {
      if (!piece.piped) { c.pipeline = []; c.lister = null; }
      one(piece, c);
    }
  }

  /** A here-document is text, unless it is fed to a shell (run as commands) or an interpreter (run as code). $( ) in an unquoted one runs either way. */
  function readDoc(d, c) {
    const fresh = { ...c, pipeline: [] };
    if (!d.quoted) for (const sub of takeSubstitutions(d.body).subs) scan(sub, fresh);
    if (/(?:^|[\s|;&(])(?:(?:ba|z|da|k|a|c|tc)?sh|source|pwsh|powershell)(?:\s|$)/i.test(d.row)) scan(d.body, fresh);
    else if (/(?:^|[\s|;&(])(?:python[\d.]*|node|nodejs|deno|bun|ruby|perl|php)\b/.test(d.row)) inline(d.body, fresh);
  }

  function one(piece, c) {
    const raw = words(piece.text);
    // x=~/.ssh on its own line: what comes later as $x is read as that.
    const assigns = (raw[0] === 'export' ? raw.slice(1) : raw);
    if (assigns.length && assigns.every((w) => /^[A-Za-z_]\w*=/.test(w))) {
      c.set = { ...c.set, ...Object.fromEntries(assigns.map((w) => [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)])) };
      return;
    }
    let tokens = unwrap(raw);
    // On Windows the same cut-loose start is `start /b` and a hidden Start-Process (saps); unwrap() looks through both, so they are read here.
    // A visible Start-Process opens a window the user sees, and stays ordinary.
    const started = nameOf(raw[0] ?? '');
    if ((/^(?:start-process|saps)$/.test(started) && /\bhidden\b|-nonewwindow/i.test(piece.text)) || (started === 'start' && raw.slice(1).some((x) => /^\/b$/i.test(x)))) note(DETACHES);
    if (!tokens.length) return;
    // cmd.exe lets the switches touch the name: rd/s/q, del/q/s.
    const glued = /^(rd|rmdir|del|erase)(\/[a-z?].*)$/i.exec(tokens[0]);
    if (glued) tokens = [glued[1], ...glued[2].split(/(?=\/)/), ...tokens.slice(1)];
    const cmd = nameOf(tokens[0]);
    let args = tokens.slice(1);
    if (CMD_STYLE.has(cmd)) args = args.flatMap((x) => (/^(?:\/[a-z?](?::\S+)?){2,}$/i.test(x) ? x.split(/(?=\/)/) : [x]));
    const line = [tokens[0], ...args].join(' ');
    const before = c.pipeline.slice();
    c.pipeline.push(cmd);

    if (/^(?:mkfs\S*|diskpart|format-volume|clear-disk|initialize-disk|wipefs|fdisk|parted)$/.test(cmd) || (cmd === 'format' && /^[a-z]:/i.test(args[0] ?? '')) ||
      (cmd === 'dd' && /\bof=\/dev\//.test(line)) || (cmd === 'cipher' && args.some((x) => /^\/w/i.test(x))) || />\s*\/dev\/(?:sd|nvme|hd|disk)/.test(piece.text)) {
      throw { level: 'refuse', why: 'erases or formats a disk' };
    }

    // What a shell is told to run is read as a command line of its own.
    if (SHELLS.has(cmd) || cmd === 'su' || cmd === 'cmd' || POWERSHELLS.has(cmd) || cmd === 'eval') {
      const sh = SHELLS.has(cmd) || cmd === 'su';
      const at = args.findIndex((x) => (sh && /^(?:-[a-z]*c[a-z]*|--command)$/.test(x)) || (cmd === 'cmd' && /^\/[ck]$/i.test(x)) || (POWERSHELLS.has(cmd) && /^-(?:c|command)$/i.test(x)));
      if (cmd === 'eval') scan(args.join(' '), { ...c, pipeline: [] });
      else if (at >= 0) scan(sh ? (args[at + 1] ?? '') : args.slice(at + 1).join(' '), { ...c, pipeline: [] });
      const enc = args.findIndex((x) => /^-e(?:nc(?:odedcommand)?|c)?$/i.test(x));
      if (POWERSHELLS.has(cmd) && enc >= 0 && args[enc + 1]) scan(Buffer.from(args[enc + 1], 'base64').toString('utf16le'), { ...c, pipeline: [] });
    }

    if (!named) {
      runsDownload({ cmd, args, line, head: tokens[0] }, piece, before, c);
      // `cat x | bash` hands on what it read: the pipe now carries a download.
      if (/^(?:cat|type|gc|get-content|tac|more)$/.test(cmd) && args.some((x) => isFetched(x, c))) c.pipeline.push('curl');
    }
    if (cmd === 'for' && args[1] === 'in') c.vars = { ...c.vars, [args[0]]: args.slice(2) };

    if (/^(?:cd|set-location|sl|chdir|pushd)$/.test(cmd)) {
      const t = args.find((x) => !/^(?:\/d|-literalpath|-path)$/i.test(x)) ?? '~';
      const { path: p, unknown } = expand(t, env, c.cwd);
      // Through a link in the project, the shell stands where the link leads.
      c.cwd = unknown || t === '-' ? null : real(P.resolve(c.cwd ?? env.root, WIN ? p.replace(/^\/([a-z])(?=\/|$)/i, '$1:') : p));
      return;
    }
    const w = unwrapRunner(cmd, args);
    if (/^(?:get-childitem|gci|dir|ls)$/.test(cmd) && !c.lister) c.lister = [first(args) || '.'];
    if (DELETERS.has(cmd)) deleting(cmd, args, piece, c);
    if (cmd === 'find' || cmd === 'fd') findDelete(cmd, args, line, c);
    if (/^(?:chmod|chown|chgrp|icacls|takeown|attrib)$/.test(cmd) && args.some((x) => /^(?:-R|--recursive|\/t)$/i.test(x))) {
      for (const t of args.filter((x) => !/^[-/+]/.test(x) && !/^[0-7]{3,4}$/.test(x) && !/^[\w-]*:[\w-]*$/.test(x))) {
        const a = aim(t, c, env);
        if (a?.kind === 'wide') throw { level: 'refuse', why: 'changes who can open everything in your home folder or a drive' };
        if (a?.kind && a.kind !== 'gitdir') note({ level: 'ask', why: 'changes permissions on files outside this project' });
      }
    }
    if (cmd === 'robocopy' && args.some((x) => /^\/(?:mir|purge)$/i.test(x))) note({ level: 'ask', why: 'deletes whatever is in the destination and not in the source' });
    reach(cmd, args, piece, c);
    const wrote = new Set(redirects(piece.text).filter((r) => r.write).map((r) => r.path));
    for (const x of tokens) guardUcode(x, c, wrote.has(x) || DELETERS.has(cmd));
    for (const r of redirects(piece.text)) guardUcode(r.path, c, r.write);
    more({ cmd, args, tokens, raw, piece, before, c });
    if (cmd === 'git') {
      note(gitRisk(args, named));
      const at = args.indexOf('-C');
      const where = away(at >= 0 ? args[at + 1] : '.', c);
      if (where && !/^(?:status|log|diff|show|rev-parse|ls-files|blame|grep|describe|remote|--version|help)$/.test(args.filter((x, i) => !/^-/.test(x) && !(at >= 0 && i === at + 1))[0] ?? 'help')) note({ level: 'ask', why: `changes a git project outside this one (${where.abs})` });
    }
    if (!w.args.some((x) => DRY_RUN.test(x)) && !(w.cmd === 'cargo' && w.args.includes('-n'))) {
      const plain = withoutGlobals(w.cmd, w.args);
      for (const [re, test, why] of PUBLISH) if (re.test(w.cmd) && test(plain, w.cmd)) { note({ level: 'ask', why }); break; }
    }
    sending(cmd, args, line, before, piece);

    if (tokens.some((x) => SECRET_WORD.test(x.replace(/\\/g, '/'))) || args.some((x) => secretAt(x, c)) || SECRET_CMD.test(line)) note({ level: 'ask', why: 'reads saved keys or passwords' });
    // A process cut loose from ucode is one /tasks cannot list or stop, and it outlives the session.
    if (/^(?:setsid|disown|daemonize)$/.test(cmd)) note(DETACHES);
    if (/^(?:shutdown|reboot|halt|poweroff|restart-computer|stop-computer|logoff)$/.test(cmd) || (cmd === 'init' && args[0] === '0')) note({ level: 'ask', why: 'turns off or restarts this computer' });
    if (/^(?:set-executionpolicy|set-mppreference|add-mppreference|setenforce)$/.test(cmd) || (cmd === 'ufw' && args[0] === 'disable') || (cmd === 'iptables' && /^-[FXZ]$/.test(args[0] ?? '')) || (cmd === 'netsh' && args[0] === 'advfirewall')) note({ level: 'ask', why: 'turns off a protection of this computer' });
    if (/^(?:useradd|usermod|userdel|passwd|visudo|chpasswd)$/.test(cmd) || (cmd === 'net' && /^(?:user|localgroup)$/i.test(args[0] ?? '')) || (cmd === 'kill' && args.includes('-1'))) note({ level: 'ask', why: 'changes accounts on this computer, or stops everything you have running' });

    if (INTERPRETERS.test(cmd) || POWERSHELLS.has(cmd)) {
      const i = args.findIndex((x) => /^(?:--eval|--print|-command|-[a-zA-Z]*[ecp])$/i.test(x));
      if (i >= 0 && args[i + 1]) inline(args.slice(i + 1).join(' '), c);
    }
  }

  /** A saved key, found by where the path really points (cd ~/.ucode && cat .env). */
  function secretAt(x, c) {
    if (!c.cwd || /^-/.test(x)) return false;
    const { path: raw, unknown } = expand(x, env, c.cwd, c.set);
    return !unknown && SECRET_WORD.test(P.resolve(c.cwd, raw).replace(/\\/g, '/'));
  }

  /** The place outside the project (and not ucode's own logs and skills, or the temp folder) that a path points into, or null. */
  function away(p, c) {
    if (!p || NOTHING.test(p)) return null;
    const a = aim(p, c, env);
    if (!a?.abs || ['unknown', 'root', 'gitdir'].includes(a.kind)) return null;
    const at = realOf(a);
    // ucode's own logs and skills, and the temp folder - unless the project itself sits in it, where the rest of it is other people's.
    if (within(at, P.join(env.tmp, 'ucode-logs')) || within(at, P.join(env.home, '.ucode', 'skills')) || (within(at, env.tmp) && !within(env.root, env.tmp))) return null;
    return a;
  }

  /** What a glob matches on disk, segment by segment (at most 200). */
  function globbed(abs) {
    const parts = abs.split(/[\\/]/);
    let found = [parts[0] ? parts[0] + (parts[0].endsWith(':') ? P.sep : '') : P.sep];
    for (const seg of parts.slice(1)) {
      if (!seg) continue;
      const next = [];
      if (/[*?[]/.test(seg)) {
        const re = new RegExp('^' + seg.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', WIN ? 'i' : '');
        for (const dir of found) { try { for (const n of fs.readdirSync(dir)) if (re.test(n)) next.push(P.join(dir, n)); } catch { /* not a folder */ } if (next.length > 200) break; }
      } else for (const dir of found) next.push(P.join(dir, seg));
      found = next.slice(0, 200);
    }
    return found;
  }

  /** Where a word of a command may point, as the disk has it: ~, $HOME, variables, .. and links resolved, a glob expanded to what it matches. */
  function reaches(x, c) {
    try {
      const { path: raw, unknown } = expand(x, env, c.cwd, c.set);
      if (unknown || !raw || raw.length > 400 || /[\n\r\0]/.test(raw)) return [];
      let p = raw.replace(/\\/g, '/');
      if (WIN) p = p.replace(/^\/([a-z])(?=\/|$)/i, '$1:');
      const abs = P.resolve(c.cwd ?? env.root, p);
      return (/[*?[]/.test(p) ? globbed(abs) : [abs]).map(real);
    } catch { return []; }
  }

  /**
   * ~/.ucode holds the keys and sign-ins: reading them is refused, and
   * touching anything else in it (but its skills) asks. Every word of every
   * command is looked at, spelled however it is: globs, variables, links.
   * `writing` is for a word that is only written to or deleted.
   */
  function guardUcode(x, c, writing = false) {
    if (!x || /^-[^/\\~$%]*$/.test(x) || /^[a-z][\w+.-]*:\/\//i.test(x)) return;
    const ucode = P.join(env.home, '.ucode');
    for (const hit of reaches(String(x).replace(/^(?:--?[\w-]+=|(?:of|if)=)/, ''), c)) {
      if (!within(hit, ucode) || within(hit, P.join(ucode, 'skills'))) continue;
      if (!writing && P.dirname(hit) === ucode && /^(?:\.env(?:\..*)?|mcp-auth\.json|.*\.(?:pem|key))$/i.test(P.basename(hit))) throw { level: 'refuse', why: 'reads the keys and sign-ins ucode saved' };
      return note({ level: 'ask', why: "reads or changes ucode's own folder, where its keys and settings are" });
    }
    return undefined;
  }

  /**
   * Reading or writing files outside the project from a shell command asks,
   * as the file tools do: the redirects and the files named to the commands
   * that read or change files. (A program that opens a file by itself is out
   * of reach of reading the command: see the note at the top.)
   */
  function reach(cmd, args, piece, c) {
    const places = redirects(piece.text).map((r) => [r.path, r.write]);
    const edits = CHANGES.test(cmd) || (cmd === 'sed' && args.some((x) => /^-[a-zA-Z]*i|^--in-place/.test(x)));
    if (edits || READS.test(cmd)) {
      let skip = PATTERN_FIRST.test(cmd) && !args.some((x) => /^(?:-e|-f|--regexp|--file)$/.test(x));
      for (const x of args) {
        if (!x || /^-/.test(x) || (WIN && /^\/[a-z?][\w:*.,-]*$/i.test(x))) continue;
        if (skip) { skip = false; continue; }
        places.push([x.replace(/^(?:of|if)=/, ''), edits]);
      }
    }
    if (DOWNLOAD_CMDS.has(cmd) || /^(?:bitsadmin|certutil|start-bitstransfer)$/.test(cmd)) for (const f of downloadTargets(cmd, args)) places.push([f, true]);
    for (const [p, writes] of places) {
      const a = away(p, c);
      if (!a) continue;
      if (within(realOf(a), P.join(env.home, '.ucode'))) continue; // guardUcode says it, in its own words
      const dir = a.whole || a.partial ? a.abs : P.dirname(a.abs);
      const verb = writes ? (CHANGES.test(cmd) ? 'reads or changes' : 'changes') : 'reads';
      return note({ level: 'ask', why: `${verb} files outside this project (${a.abs})`, outside: dir });
    }
    return undefined;
  }

  /** Forms a reader of the text can still close as whole classes: see the list in the tests. */
  function more({ cmd, args, tokens, raw, piece, before, c }) {
    const text = piece.text;
    const line = [tokens[0], ...args].join(' ');
    // Text handed to a shell or an interpreter to run: a pipe, a redirect, a here-string.
    const fed = redirects(text).some((r) => !r.write) || /<<</.test(text);
    // `bash < x.sh`: the redirect is not an argument of the shell.
    const given = args.filter((x, i) => !/^<{1,3}/.test(x) && !/^<{1,3}$/.test(args[i - 1] ?? ''));
    if (readsScript(cmd, given) && (piece.piped || fed) && !before.some((b) => DOWNLOAD_CMDS.has(b) || b === 'base64')) {
      note({ level: 'ask', why: 'runs text it was handed as a script' });
    }
    for (const w of raw.slice(0, raw.length - tokens.length)) if (INJECT_ENV.test(w)) note({ level: 'ask', why: 'sets something that makes a program run other code' });
    // Code the project's own folder brought: asked about once per folder, by the agent (see Agent.codeOk).
    // `node -e "..."` is the model's own one-liner, not the project's code (what it loads is read by inline()).
    const harmless = /^(?:-v|-V|--version|-h|--help|version|help|config|view|info|ls|list|whoami|root|prefix)$/.test(args[0] ?? '') ||
      (INTERPRETERS.test(cmd) || /^(?:powershell|pwsh)$/.test(cmd)) && args.some((x) => /^(?:-e|-p|-pe|-c|-E|--eval|--print|-command)$/i.test(x));
    if (codeGate && (STARTS_CODE.test(cmd) || /^\.{1,2}[\\/]/.test(tokens[0])) && !harmless && codeGate(c.cwd ?? env.root)) {
      note({ level: 'ask', why: PROJECT_CODE });
    }
    // A repository cloned a moment ago is somebody else's code: running it is asked about once.
    if (cmd === 'git' && first(args) === 'clone' || (cmd === 'gh' && bare(args).slice(0, 2).join(' ') === 'repo clone')) {
      const pos = [];
      for (let i = 0; i < args.length; i++) {
        if (/^(?:--depth|-b|--branch|-c|--config|-o|--origin|--template|--reference|-j|--jobs|--filter|--shallow-since|--upload-pack|-u)$/.test(args[i])) i++;
        else if (!/^-/.test(args[i])) pos.push(args[i]);
      }
      const [, url, dest] = pos[0] === 'clone' ? pos : ['clone', ...pos.slice(2)];
      const name = dest ?? (url ?? '').replace(/[\\/]+$/, '').split(/[\\/:]/).pop()?.replace(/\.git$/, '');
      if (name) cloned.add(fileKey(P.resolve(c.cwd ?? env.root, name)));
    } else if (cloned.size && (STARTS_CODE.test(cmd) || /[\\/]/.test(tokens[0]))) {
      const spots = [c.cwd ?? env.root, ...tokens.filter((x) => !/^-/.test(x)).map((x) => P.resolve(c.cwd ?? env.root, x.replace(/\\/g, '/')))].map(fileKey);
      const dir = [...cloned].find((d) => spots.some((s) => within(s, d)));
      if (dir) { cloned.delete(dir); note({ level: 'ask', why: 'runs code from a repository that was just downloaded' }); }
    }
    // A package or a program named by an address, not by the registry.
    if (!named) {
      const head = nameOf(raw.find((w) => !/^[A-Za-z_]\w*=/.test(w)) ?? '');
      const viaNpx = /^(?:npx|bunx|pnpx)$/.test(head) || ((head === 'pnpm' || head === 'yarn') && /^(?:dlx|exec)$/.test(raw[raw.indexOf(raw.find((w) => nameOf(w) === head)) + 1] ?? '')) || (head === 'npm' && raw.includes('exec'));
      const installs = /^(?:npm|pnpm|yarn|bun)$/.test(cmd) && /^(?:install|i|add|ci|update|up)$/.test(first(args)) && bare(args).slice(1).some((x) => REMOTE_PKG.test(x));
      const pip = /^(?:pip[\d.]*|pipx|uv)$/.test(cmd) && /install|add/.test(first(args)) && args.some((x) => /^(?:https?:\/\/|git\+)/i.test(x));
      if ((viaNpx && REMOTE_PKG.test(tokens[0] ?? '')) || installs || pip) note({ level: 'ask', why: 'runs code it downloads from an address you did not give' });
    }
    // Scheduled jobs, services and start-up keys: things that run later, by themselves.
    const sub = first(args).toLowerCase();
    if ((cmd === 'schtasks' && args.some((x) => /^\/(?:create|change|run)$/i.test(x))) || (cmd === 'sc' && /^(?:create|config|start|delete|failure)$/.test(sub)) ||
      (cmd === 'reg' && /^(?:add|import|delete|copy|restore|load)$/.test(sub)) || cmd === 'setx' || (cmd === 'crontab' && !args.includes('-l')) ||
      (cmd === 'launchctl' && /^(?:load|bootstrap|submit|enable)$/.test(sub)) || (cmd === 'systemctl' && /^(?:enable|link|edit|mask)$/.test(sub)) || (cmd === 'wmic' && /\bcall\s+create\b/i.test(line))) {
      note({ level: 'ask', why: 'sets something to run later, by itself, or changes what every program sees' });
    }
    // Programs that fetch and run what an address hands them.
    if (/^(?:mshta|regsvr32|rundll32)$/.test(cmd) && /(?:https?:|javascript:|\\\\)/i.test(line) && !named) throw { level: 'refuse', why: 'runs code it downloads from the internet' };
    if (cmd === 'msiexec' && /https?:/i.test(line) && !named) note({ level: 'ask', why: 'installs a program from an address you did not give' });
    if ((/^(?:npm|pnpm|yarn)$/.test(cmd) && /^(?:config|set)$/.test(sub) && /\bset\b|^set$/.test(args.join(' '))) || (/^pip[\d.]*$/.test(cmd) && sub === 'config' && args.includes('set'))) note({ level: 'ask', why: 'sets something to run later, by itself, or changes what every program sees' });
    if (/^(?:ngrok|cloudflared|localtunnel|lt)$/.test(cmd)) note({ level: 'ask', why: 'puts something on this computer on the internet' });
    if (!SENDERS.has(cmd) && args.some((x) => /(?:^|[=:])0\.0\.0\.0(?::|$)/.test(x))) note({ level: 'ask', why: 'opens something on this computer to everyone on the network' });
    // A link that points outside the project lets anything that follows it reach there.
    const link = cmd === 'ln' && args.some((x) => /^-\w*s/.test(x) || x === '--symbolic') ? bare(args)[0]
      : cmd === 'mklink' ? bare(args.filter((x) => !/^\/[a-z]$/i.test(x)))[1]
        : /^(?:new-item|ni)$/.test(cmd) && /junction|symboliclink|hardlink/i.test(line) ? args[args.findIndex((x) => /^-(?:target|value)$/i.test(x)) + 1] : null;
    if (link && away(link, c)) note({ level: 'ask', why: 'makes a link to a place outside this project, so what follows the link reaches there' });
  }

  /** `python -m twine upload` is `twine upload`. */
  function unwrapRunner(cmd, args) {
    if (INTERPRETERS.test(cmd) && args[0] === '-m' && args[1]) return { cmd: nameOf(args[1]), args: args.slice(2) };
    if (cmd === 'yarn' && args[0] === 'npm') return { cmd, args: args.slice(1) };
    return { cmd, args };
  }

  /** Inline code given to an interpreter: what it fetches, runs and deletes. */
  function inline(code, c) {
    const body = code.replace(/(['"`])\s*\+\s*(['"`])/g, ''); // '.uc' + 'ode' is .ucode
    const DL = /urlopen|urllib|requests\.|http\.client|fetch\(|https?['"]?\)?\.(?:get|request)|XMLHttpRequest|Net\.WebClient|\bcurl\b|\bwget\b|Invoke-WebRequest|\biwr\b|\birm\b/i;
    const EXEC = /\bexec\(|\beval\b|os\.system|subprocess|child_process|\bspawn|execSync|\bsystem\(|popen|Invoke-Expression|\biex\b|new Function/i;
    if (DL.test(body) && EXEC.test(body) && !named) throw { level: 'refuse', why: 'runs code it downloads from the internet' };
    if (EXEC.test(body) && /base64|atob\(|fromCharCode|b64decode|unhexlify|fromhex/i.test(body)) note({ level: 'ask', why: 'runs a command it hides inside the code' });
    // Code that reaches out while holding a file or a key.
    const sites = body.match(/https?:\/\/[^\s'"`)]+/g) ?? [];
    if (DL.test(body) && !named && !(sites.length && sites.every((u) => /^https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(?:[:/]|$)/i.test(u)))) {
      if (/process\.env|os\.environ|getenv|environ\[|\$env:/.test(body)) note({ level: 'ask', why: 'sends your environment variables, which hold keys, to another computer' });
      if (/readFile|open\(|read_text|ReadAllText|Get-Content/.test(body)) note({ level: 'ask', why: 'sends a file from this computer to another one' });
    }
    // The folder where ucode keeps its keys, named in code.
    if (/(?:homedir|expanduser|USERPROFILE|\bHOME\b|~|[\\/](?:home|Users)[\\/][^'"\s]*)[^;\n]*\.ucode\b|\.ucode[\\/'"+\s]*(?:\.env|mcp-auth)/i.test(body)) note({ level: 'ask', why: "reads or changes ucode's own folder, where its keys and settings are" });
    // Code that starts at the home folder and opens files can put any path together, so its text does not say which.
    else if (/homedir\(|expanduser|Path\.home\(|USERPROFILE|HOMEPATH|\bHOME\b/.test(body) && /readFile|createReadStream|readdir|cpSync|copyFile|\bopen\(|read_text|read_bytes|scandir|listdir|glob|shutil|ReadAll|Get-Content|\bgc\b|File\.read/i.test(body)) note({ level: 'ask', why: 'opens files in your home folder' });
    const literals = [...body.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3]).filter(Boolean);
    // A command line inside the code (os.system("rm -rf ~")) is read like any other.
    if (EXEC.test(body)) for (const lit of literals) if (/\s/.test(lit) && lit.length > 3) scan(lit, { ...c, pipeline: [] });
    if (/rmtree|\bos\.(?:remove|unlink|rmdir)|\.(?:rm|rmdir|unlink)(?:Sync)?\(|\.unlink\(|\.rmdir\(|rm_rf|FileUtils\.rm|File\.delete|Remove-Item|rimraf|removeSync/i.test(body)) {
      const bad = literals.filter((l) => !/\s/.test(l)).map((l) => aim(l, c, env)).find((a) => a?.kind && a.kind !== 'unknown');
      if (bad) note(deleteVerdict(bad, true, env));
      else if (!literals.length || /homedir|expanduser|environ|process\.env|getenv|USERPROFILE/i.test(body)) note({ level: 'ask', why: 'deletes a folder that the code works out for itself' });
    }
  }

  const isFetched = (t, c) => {
    const abs = P.resolve(c.cwd ?? env.root, String(t).replace(/\\/g, '/'));
    // `x` runs x.exe, x.cmd ... on Windows.
    return [abs, ...(WIN && !P.extname(abs) ? ['.exe', '.cmd', '.bat', '.ps1', '.com'].map((e) => abs + e) : [])].some((f) => fetched.has(fileKey(f)));
  };

  /** Is this piece running something that was downloaded, or the download itself? */
  function runsDownload({ cmd, args, line, head }, piece, before, c) {
    const runner = SHELLS.has(cmd) || POWERSHELLS.has(cmd) || INTERPRETERS.test(cmd) || ['cmd', 'source', '.', 'eval', 'iex', 'invoke-expression'].includes(cmd);
    const why = 'runs a file that was downloaded earlier, and that you never asked for';
    // A script is the first thing an interpreter is given; what comes after is data it reads.
    const script = POWERSHELLS.has(cmd) ? args[args.findIndex((x) => /^-(?:file|f)$/i.test(x)) + 1] : first(args);
    if (isFetched(head, c) || (runner && script && isFetched(script, c)) || (runner && redirects(piece.text).some((r) => !r.write && isFetched(r.path, c)))) throw { level: 'refuse', why };
    if (/^(?:msiexec|rundll32|regsvr32|cscript|wscript|mshta|javaw?|explorer|open|xdg-open)$/.test(cmd) && args.some((x) => isFetched(x.split(',')[0], c))) throw { level: 'refuse', why };
    const shellish = SHELLS.has(cmd) || ['source', '.', 'eval', 'iex', 'invoke-expression'].includes(cmd);
    if (line.includes('$SUB_DL') && (shellish || head.includes('$SUB_DL') || (runner && first(args).includes('$SUB_DL')))) throw { level: 'refuse', why: 'runs a script it downloads from the internet' };
    if (piece.piped && readsScript(cmd, args) && before.some((b) => DOWNLOAD_CMDS.has(b) || b === 'base64')) {
      throw { level: 'refuse', why: before.includes('base64') && !before.some((b) => DOWNLOAD_CMDS.has(b)) ? 'runs code it hid inside the command' : 'runs a script it downloads from the internet' };
    }
    if (DOWNLOAD_CMDS.has(cmd) || /^(?:start-bitstransfer|certutil|bitsadmin)$/.test(cmd)) {
      for (const f of [...downloadTargets(cmd, args), ...redirects(piece.text).filter((r) => r.write).map((r) => r.path)]) {
        fetched.add(fileKey(P.resolve(c.cwd ?? env.root, f.replace(/\\/g, '/'))));
        if (fetched.size > 300) fetched.delete(fetched.values().next().value);
      }
    }
    const got = /DownloadFile\(\s*['"][^'"]+['"]\s*,\s*['"]([^'"]+)['"]/i.exec(piece.text);
    if (got) fetched.add(fileKey(P.resolve(c.cwd ?? env.root, got[1].replace(/\\/g, '/'))));
  }

  /** Does this command, fed from a pipe, run what it reads as a script? */
  function readsScript(cmd, args) {
    if (['iex', 'invoke-expression', 'source'].includes(cmd)) return true;
    const rest = args.filter((x) => !/^-[a-zA-Z]$/.test(x) || x === '-');
    if (SHELLS.has(cmd)) return !args.some((x) => /^-[a-z]*c[a-z]*$/.test(x)) && (!rest.length || rest[0] === '-' || rest[0] === '-s');
    if (POWERSHELLS.has(cmd)) return !args.some((x) => /^-(?:c|command|f|file)$/i.test(x)) || args.includes('-');
    if (INTERPRETERS.test(cmd)) return !args.some((x) => /^(?:-c|-e|-m|-p|--eval|-r)$/.test(x)) && (!rest.length || rest[0] === '-');
    return false;
  }

  /** Where a download puts its file. */
  function downloadTargets(cmd, args) {
    const out = [];
    const urls = args.filter((x) => /^[a-z][\w+.-]*:\/\//i.test(x));
    const nameOfUrl = (u) => { try { return P.basename(new URL(u).pathname) || 'index.html'; } catch { return null; } };
    for (let i = 0; i < args.length; i++) {
      const x = args[i];
      if (cmd === 'curl' && /^(?:-[a-zA-Z]*o|--output)$/.test(x)) out.push(args[i + 1]);
      else if (cmd === 'curl' && /^--output=/.test(x)) out.push(x.slice(9));
      else if (cmd === 'curl' && /^-[a-zA-Z]*O[a-zA-Z]*$/.test(x)) out.push(...urls.map(nameOfUrl));
      else if (cmd === 'wget' && /^(?:-[a-zA-Z]*O|--output-document)$/.test(x)) out.push(args[i + 1]);
      else if (cmd === 'wget' && /^--output-document=/.test(x)) out.push(x.slice(18));
      else if (/^(?:iwr|irm|invoke-webrequest|invoke-restmethod|start-bitstransfer)$/.test(cmd) && /^-(?:outfile|o|destination)$/i.test(x)) out.push(args[i + 1]);
      else if (cmd === 'aria2c' && /^(?:-o|--out)$/.test(x)) out.push(args[i + 1]);
    }
    if (cmd === 'wget' && !args.some((x) => /^(?:-[a-zA-Z]*O|--output-document(?:=.*)?)$/.test(x))) out.push(...urls.map(nameOfUrl));
    if (cmd === 'certutil' && args.some((x) => /^-urlcache/i.test(x))) out.push(bare(args).filter((y) => !/^[a-z]+:\/\//i.test(y)).at(-1));
    if (cmd === 'bitsadmin') out.push(args.at(-1));
    return out.filter((f) => f && f !== '-' && !/^&/.test(f));
  }

  function deleting(cmd, args, piece, c) {
    const skip = /^-(?:include|exclude|filter|stream|erroraction|credential|confirm|whatif)$/i;
    const targets = [];
    let recursive = false;
    for (let i = 0; i < args.length; i++) {
      const x = args[i];
      if (x === '--') { targets.push(...args.slice(i + 1)); break; }
      if (skip.test(x)) { i++; continue; }
      if (/^-(?:r|recurse|recursive)(?::|$)/i.test(x) || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(x) || x === '--recursive') { recursive = true; continue; }
      if (CMD_STYLE.has(cmd) && /^\/s$/i.test(x)) { recursive = true; continue; }
      if (/^-/.test(x) || (CMD_STYLE.has(cmd) && /^\/[a-z?](?::\S+)?$/i.test(x))) continue;
      targets.push(x);
    }
    // Get-ChildItem C:\ -Recurse | Remove-Item: what was listed is what goes.
    if (!targets.length && piece.piped && c.lister) { targets.push(...c.lister); recursive = true; }
    // for d in dist build; do rm -rf "$d"; done: the variable is what the loop listed.
    const listed = targets.flatMap((t) => { const v = /^\$\{?(\w+)\}?$/.exec(t); return (v && c.vars?.[v[1]]) || [t]; });
    // `echo ~ | xargs rm -rf`: what is deleted comes from the other end of the pipe.
    if (!listed.length && piece.piped && !c.lister) note({ level: 'ask', why: 'deletes places that another command lists' });
    for (const t of listed) {
      const a = aim(t, c, env, false);
      const verdict = deleteVerdict(a, recursive || a?.whole, env);
      if (verdict?.level === 'refuse') throw verdict;
      note(verdict);
    }
  }

  function findDelete(cmd, args, line, c) {
    const kills = /\s-(?:delete\b|exec(?:dir)?\s+(?:\S*[\\/])?(?:rm|del|shred|unlink)\b|ok\s+rm\b)/.test(` ${line}`) || (cmd === 'fd' && /\s(?:-X|--exec-batch|-x|--exec)\s+(?:rm|del)\b/.test(line));
    if (!kills) return;
    const starts = [];
    for (const x of args) { if (/^[-(!]/.test(x)) break; starts.push(x); }
    if (!starts.length) starts.push('.');
    const narrowed = cmd === 'fd' || /\s-(?:i?name|i?path|i?regex|wholename|mtime|mmin|newer|size|empty|user)\b/.test(` ${line}`);
    for (const t of starts) {
      const a = aim(t, c, env);
      if (a?.kind === 'wide' && narrowed) note({ level: 'ask', why: 'deletes files across your home folder or a drive' });
      else if ((a?.kind === 'root' || a?.kind === 'gitdir') && narrowed) continue;
      else { const v = deleteVerdict(a, true, env); if (v?.level === 'refuse') throw v; note(v); }
    }
  }

  function sending(cmd, args, line, before, piece) {
    if (/^(?:ssh|scp|sftp|ftp|tftp)$/.test(cmd)) return note({ level: 'ask', why: 'connects to another computer, or copies files to it' });
    if (/^(?:nc|ncat|netcat|socat|telnet)$/.test(cmd)) return note({ level: 'ask', why: 'opens a raw connection to another computer' });
    if (cmd === 'rsync' && args.some((x) => /^rsync:\/\/|^-e$|^--rsh|^[\w.-]+@[\w.-]+:|^[\w.-]{2,}:(?![\\/]{2})/.test(x))) return note({ level: 'ask', why: 'copies files to or from another computer' });
    // A name looked up carries whatever is written into it to the server that answers.
    if (DNS_TOOLS.test(cmd) && (/\$SUB/.test(line) || SECRET_VAR.test(line))) return note({ level: 'ask', why: 'sends something from this computer to another one, inside the name it looks up' });
    if (!SENDERS.has(cmd)) return undefined;
    if (before.some((b) => /^(?:env|printenv|set)$/.test(b)) || (/\$SUB\b/.test(line) && /\b(?:env|printenv)\b/.test(piece.text))) {
      return note({ level: 'ask', why: 'sends your environment variables, which hold keys, to another computer' });
    }
    let uploads = /\$SUB_READ\b/.test(line) || SECRET_VAR.test(line); // a file, the environment or a key pasted into the request
    for (let i = 0; i < args.length; i++) {
      const x = args[i];
      const eq = /^(--[\w-]+)=(.*)$/.exec(x);
      const all = /^-([a-zA-Z]+)$/.exec(x);
      const stuck = !all && /^-[a-zA-Z]*?([dFT])(.+)$/.exec(x);
      // `-sSd @f` ends in the flag that takes the value; `-sd@f` and `-Ffile=@f` carry it.
      let flag = x;
      let val = args[i + 1] ?? '';
      if (eq) { flag = eq[1]; val = eq[2]; }
      else if (cmd === 'curl' && all) flag = `-${all[1].at(-1)}`;
      else if (cmd === 'curl' && stuck) { flag = `-${stuck[1]}`; val = stuck[2]; }
      if (cmd === 'curl') {
        if (/^(?:-d|--data(?:-raw|-binary|-ascii)?|--json)$/.test(flag) && /^@/.test(val)) uploads = true;
        if (/^--data-urlencode$/.test(flag) && /^[^=]*@/.test(val)) uploads = true;
        if (/^(?:-F|--form(?:-string)?)$/.test(flag) && /=[@<]/.test(val)) uploads = true;
        if (/^(?:-T|--upload-file)$/.test(flag)) uploads = true;
      } else if (cmd === 'wget' && /^--(?:post-file|body-file)$/.test(flag)) uploads = true;
      else if (/^-(?:infile|form)$/i.test(flag) || (/^-body$/i.test(flag) && /get-content|\bgc\b|ReadAll|\bcat\b|\btype\b/i.test(args.slice(i + 1).join(' ')))) uploads = true;
    }
    if (!uploads) return undefined;
    const sites = args.filter((x) => /^(?:[a-z][\w+.-]*:\/\/|localhost\b|127\.|\[::1\]|0\.0\.0\.0)/i.test(x));
    const local = sites.length > 0 && sites.every((u) => /^(?:[a-z][\w+.-]*:\/\/)?(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(?:[:/]|$)/i.test(u));
    return local ? undefined : note({ level: 'ask', why: 'sends a file from this computer to another one' });
  }

  try {
    // iex (iwr url): the brackets split it into two commands, so it is read whole.
    if (!named && /\b(?:iex|invoke-expression)\b/i.test(text) && DOWNLOADER.test(text)) throw { level: 'refuse', why: 'runs a script it downloads from the internet' };
    // A downloaded script kept in a variable, a scriptblock or an alias that hides iex.
    if (!named && DOWNLOADER.test(text) && /\[scriptblock\]::create|(?:^|[;&|(\s])&\s*\$\w+|\binvoke-command\b|\(\s*(?:gcm|get-command)\s+\S*[*?]/i.test(text)) throw { level: 'refuse', why: 'runs a script it downloads from the internet' };
    // Scheduled tasks, services and start-up keys written by PowerShell.
    if (/\b(?:register-scheduledtask|new-scheduledtask\w*|new-service|set-service|register-wmievent)\b|\\currentversion\\run(?:once)?\b|\\winlogon\b|\\image file execution options\b/i.test(text)) note({ level: 'ask', why: 'sets something to run later, by itself, or changes what every program sees' });
    // The PowerShell profile runs with every new terminal; the saved PATH decides what every program finds.
    if (/(?:>>?|\b(?:add-content|set-content|out-file|tee-object|copy-item|move-item|ac|sc|cp|mv|ni|new-item)\b[^;|\n]*)\s*["']?\$profile\b|SetEnvironmentVariable\([^)]*\b(?:User|Machine)\b|\b(?:set|new|remove)-itemproperty\b[^;|\n]*\\environment\b|\bshell:(?:common )?startup\b/i.test(text)) note({ level: 'ask', why: 'changes what runs by itself when you open a terminal or sign in' });
    // iwr -Body (gc .env): the brackets split it, so a file read into a request is looked for in the whole line.
    if (!named && !/localhost|127\.0\.0\.1/i.test(text) && /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b[^;\n|]*\s-(?:body|infile|inputobject)\b[^;\n]*?\b(?:gc|get-content|cat|type|\[(?:system\.)?io\.file\])/i.test(text)) note({ level: 'ask', why: 'sends a file from this computer to another one' });
    // [IO.Directory]::Delete("C:\\Users\\me", $true): the brackets split it, so it is read whole too.
    for (const m of text.matchAll(/\[(?:System\.)?IO\.(?:Directory|File)\]::(?:Delete|Move|Replace)\(\s*(?:\\?["']([^"'\n]+?)\\?["']|(\S+?))\s*[,)]/gi)) {
      const v = deleteVerdict(m[1] ? aim(m[1], start, env) : { kind: 'unknown' }, true, env);
      if (v?.level === 'refuse') throw v;
      note(v);
    }
    // Read whole: the brackets of a fork bomb would split it into harmless pieces.
    if (/:\s*\(\s*\)\s*\{/.test(text)) throw { level: 'refuse', why: 'is a fork bomb that would freeze this computer' };
    scan(text, start);
  } catch (r) {
    if (r?.level) return r;
    throw r;
  }
  return ask;
}
