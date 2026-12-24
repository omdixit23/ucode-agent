#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * ucode.js — the command.
 *
 * Parses the arguments, builds an Agent, and gets out of the way. Everything
 * of substance is under src/.
 */

import path from 'node:path';
import process from 'node:process';
import { readFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

import { VERSION } from './src/core/version.js';
import { blue, dim, sky } from './src/ui/theme.js';
import dns from 'node:dns';

// Some home connections reach the service badly over IPv6 (a 10 s connect
// timeout, then a stall). IPv4 first works everywhere.
dns.setDefaultResultOrder('ipv4first');

/**
 * The agent and the provider are loaded when a session actually starts.
 *
 * Between them they pull in the OpenAI SDK and every tool, which is most of
 * the two and a half seconds ucode used to take before printing anything at
 * all — including for `--version`, which needs none of it.
 */
const heavy = () => import('./src/core/loop.js');

const COMMANDS = ['mcp', 'doctor', 'login', 'acp'];
const FORMATS = ['text', 'json', 'stream-json'];
const FLAGS = ['--debug', '--plan', '--cwd', '--help', '--version', '--print', '--continue', '--resume', '--json', '--output-format', '--model', '--max-steps', '--yes'];

/** " - did you mean --model?" for a flag one or two letters off a real one. */
function didYouMean(flag) {
  const apart = (a, b) => {
    let row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      row = next;
    }
    return row[b.length];
  };
  const best = FLAGS.map((f) => [apart(flag, f), f]).sort((x, y) => x[0] - y[0])[0];
  return best && best[0] <= 2 && flag.length > 3 ? ` - did you mean ${best[1]}?` : '';
}

/**
 * The command line. An unknown flag is an error with a hint rather than
 * ignored: `ucode --modle x` quietly starting a normal session sent the typo
 * nowhere. `args.problem` holds what is wrong, in plain words.
 */
export function parseArgs(argv) {
  const args = { debug: false, cwd: process.cwd(), help: false, plan: false, version: false };
  // `mcp add name cmd --url x` carries flags of its own, and the others are not options at all.
  if (COMMANDS.includes(argv[0])) return args;
  const value = (flag, i) => {
    if (argv[i + 1] === undefined || (argv[i + 1].startsWith('-') && argv[i + 1] !== '-')) {
      args.problem ??= `${flag} needs a value, for example ${flag} ${flag === '--model' ? 'name' : flag === '--max-steps' ? '30' : /^(?:-C|--cwd)$/.test(flag) ? 'my-folder' : 'text'}`;
      return undefined;
    }
    return argv[i + 1];
  };

  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, joined] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const next = (name) => { const v = joined ?? value(name, i); if (joined === undefined && v !== undefined) i++; return v; };

    if (flag === '--debug') args.debug = true;
    else if (flag === '--plan') args.plan = true;
    else if (flag === '--cwd' || flag === '-C') { const v = next(flag); if (v !== undefined) { args.cwd = path.resolve(v); if (!existsSync(args.cwd)) args.problem ??= `there is no folder ${args.cwd}`; } }
    else if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--version' || flag === '-v') args.version = true;
    else if (flag === '--print' || flag === '-p') {
      if (joined !== undefined) args.print = joined;
      else args.print = argv[i + 1] && (!argv[i + 1].startsWith('-') || argv[i + 1] === '-') ? argv[++i] : '-';
    }
    else if (flag === '--continue' || flag === '-c') args.continue = true;
    else if (flag === '--resume' || flag === '-r') args.resume = next(flag);
    else if (flag === '--json') args.format = 'json';
    else if (flag === '--output-format') {
      const v = next(flag);
      if (v !== undefined && !FORMATS.includes(v)) args.problem ??= `--output-format is one of ${FORMATS.join(', ')}, not "${v}"`;
      else if (v !== undefined) args.format = v;
    }
    else if (flag === '--model' || flag === '-m') args.model = next(flag);
    else if (flag === '--max-steps') {
      const v = next(flag);
      if (v !== undefined && !(Number.isInteger(Number(v)) && Number(v) > 0)) args.problem ??= `--max-steps needs a whole number above 0, not "${v}"`;
      else if (v !== undefined) args.maxSteps = Number(v);
    }
    else if (flag === '--yes' || flag === '-y') args.yes = true;
    else if (!a.startsWith('-')) words.push(a);
    else if (a !== '-') args.problem ??= `ucode does not know the option ${flag}${didYouMean(flag)}`;
  }
  // ucode "make me a to-do app": the words are the first message. One word alone is more likely a mistyped command.
  const said = words.join(' ').trim();
  if (said === 'help') args.help = true;
  else if (said === 'version') args.version = true;
  else if (said && args.print === undefined && !COMMANDS.includes(words[0])) {
    if (/\s/.test(said)) args.first = said;
    else args.problem ??= `there is no command "${said}". To ask for something, put it in quotes: ucode "make a to-do app"`;
  }
  if (args.resume !== undefined && args.continue) args.problem ??= 'use either --continue or --resume <id>, not both';
  if (args.print === undefined && (args.format || args.model || args.maxSteps)) {
    args.problem ??= `${args.format ? '--output-format' : args.model ? '--model' : '--max-steps'} is for one-shot runs: add -p "your task"`;
  }
  return args;
}

async function usage() {
  process.stdout.write(
    `\n  ${blue('ucode')} — a terminal coding agent\n\n` +
    '  ucode [options] ["what you want"]\n\n' +
    '    -C, --cwd <dir>    work in another directory\n' +
    '    -c, --continue     pick up the last conversation in this folder\n' +
    '    -r, --resume <id>  pick up a saved conversation (/resume lists them)\n' +
    '        --plan         start in plan mode: read and research, change nothing\n' +
    '        --debug        print stack traces when something breaks\n' +
    '    -v, --version      print the version\n' +
    '    -h, --help         this message\n' +
    '    doctor             check that everything ucode needs is working\n' +
    '    mcp add <name> <command> [args...]   connect an MCP server (--url <url> for a remote one)\n' +
    '    mcp list | mcp remove <name>\n' +
    '    mcp login <name> | mcp logout <name>   sign in to a remote add-on that asks for it (opens your browser, only when you run this)\n' +
    '    acp                use ucode from an editor that speaks the Agent Client Protocol (Zed, JetBrains): the editor starts this\n\n' +
    `  ${blue('One task, no keyboard')}  (for scripts and CI; the answer goes to stdout, progress to stderr)\n` +
    '    -p, --print <task> do one task, print the answer, exit. Text piped in is added to the task:\n' +
    '                       git diff | ucode -p "review this"\n' +
    '    -y, --yes          say yes to anything that would be asked (otherwise it is a no)\n' +
    '        --output-format text | json | stream-json   what stdout holds (--json is json)\n' +
    '                       stream-json prints one JSON line per event: start, tool, result, answer, end\n' +
    '        --model <name> use this model (needs your own provider or server, see /key)\n' +
    '        --max-steps <n> stop after n steps\n' +
    '    Exit code: 0 done · 1 failed or checks still failing · 2 bad usage · 3 limit or busy · 130 stopped\n\n' +
    '  No key and no setup needed.\n\n' +
    `  ${sky('Offline')}  UCODE_BASE_URL=http://localhost:11434/v1 UCODE_MODEL=<name> ucode  (Ollama, or any compatible server)\n\n`
  );
}

const PIPED_MAX = 400_000;

/**
 * What was piped into stdin, up to a limit. Waits `waitMs` for the first bytes: a parent
 * that left stdin open and silent (every execFile and many CI wrappers) must not hold up
 * a run that has its task on the command line. Once bytes arrive it reads to the end
 * however slowly they come, and on giving up it only stops reading: the pipe is not
 * closed, so the program feeding it is not cut off with a broken pipe.
 */
function readPiped(waitMs) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    let text = '';
    let cut = false;
    let done = false;
    const end = (idle = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdin.pause();
      resolve({ text: text.trim(), cut, idle });
    };
    const timer = setTimeout(() => end(true), waitMs);
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk) => {
      clearTimeout(timer);
      text += chunk;
      if (text.length > PIPED_MAX) { text = text.slice(0, PIPED_MAX); cut = true; end(); }
    });
    for (const e of ['end', 'close', 'error']) stdin.on(e, () => end()); // stdin gone: use what arrived
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) return usage();

  if (args.problem) {
    process.stderr.write(`ucode: ${args.problem}\nucode --help lists what it can do.\n`);
    process.exitCode = 2;
    return;
  }

  if (process.argv[2] === 'login') {
    process.stdout.write('  ucode needs no key any more. Just run ucode.\n');
    return;
  }

  if (process.argv[2] === 'doctor') {
    const { runDoctor } = await import('./src/core/doctor.js');
    process.stdout.write(`${(await runDoctor()).join('\n')}\n`);
    return;
  }

  if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (process.argv[2] === 'acp') {
    // The editor owns stdin and stdout: nothing but JSON-RPC may be printed there.
    const { runAcp } = await import('./src/core/acp.js');
    await runAcp();
    process.stdout.write('', () => process.exit(0));
    return;
  }

  if (process.argv[2] === 'mcp') {
    const { mcpCommand } = await import('./src/core/mcpcli.js');
    try {
      process.stdout.write(`${await mcpCommand(process.argv.slice(3))}\n`);
    } catch (err) {
      process.stderr.write(`ucode: ${err.message}\n`); // e.g. an mcp.json with a mistake in it, left as it was
      process.exitCode = 1;
    }
    return;
  }

  if (args.print !== undefined) {
    // The task, then anything piped in (git diff | ucode -p "review this").
    // A terminal has no pipe to read, so it never waits there.
    let prompt = args.print === '-' ? '' : args.print;
    // Only a task given on the command line may go on without it, after one second.
    const waitMs = Number(process.env.UCODE_STDIN_WAIT) * 1000 || (prompt ? 1_000 : 10_000);
    const piped = process.stdin.isTTY ? { text: '' } : await readPiped(waitMs);
    if (piped.idle && prompt) process.stderr.write(`ucode: nothing arrived on stdin in ${waitMs / 1000} second${waitMs === 1000 ? '' : 's'}, so it went on with the task alone (UCODE_STDIN_WAIT=30 waits longer)\n`);
    if (piped.text) prompt = prompt ? `${prompt}\n\n${piped.text}` : piped.text;
    if (piped.cut) process.stderr.write('ucode: the piped text was longer than 400,000 characters, so the end was left off\n');
    prompt = prompt.trim();
    if (!prompt) {
      process.stderr.write('ucode -p needs a task: ucode -p "fix the failing test"\n');
      process.exitCode = 2;
      return;
    }
    if (args.maxSteps) process.env.UCODE_MAX_STEPS = String(args.maxSteps); // read when the loop loads
    const { runHeadless } = await import('./src/core/headless.js');
    const code = await runHeadless({
      cwd: args.cwd, prompt, format: args.format ?? 'text', yes: args.yes, plan: args.plan,
      model: args.model ?? '', continueLast: args.continue, resume: args.resume ?? '',
    });
    // A one-shot run ends here, whatever handle something left open.
    process.stdout.write('', () => process.exit(code));
    return;
  }

  // Update before the session starts, not after it ends.
  //
  // Installing in the background and taking effect "next time" means the run
  // you are doing now — the one that might be a demo — is the old one, and you
  // have no way to know. So if there is something newer, it goes on now and
  // this process hands over to it. What is "newer" is a note from the last
  // background check, so starting asks no one; the install gets a few seconds
  // at most, and a slow one carries on after ucode has started.
  //
  // Only when a person is sitting there. Handing over means re-running this
  // process, and a run whose input is a pipe has that input consumed by the
  // handover — `cat prompt.txt | ucode` printed "updating…" and then did
  // nothing at all. Piped runs take the background update and carry on.
  if (!args.version && process.stdin.isTTY &&
      process.argv[2] !== 'login' && process.argv[2] !== 'doctor') {
    const { pendingUpdate, installNow } = await import('./src/core/updater.js');
    const waiting = await pendingUpdate();
    if (waiting) {
      process.stdout.write(`  updating to v${waiting}…\n`);
      if (await installNow(waiting)) {
        const { spawnSync } = await import('node:child_process');
        const run = spawnSync(process.execPath, [process.argv[1], ...process.argv.slice(2)], {
          stdio: 'inherit',
          env: { ...process.env, UCODE_NO_UPDATE: '1' }, // the new one must not check again
        });
        process.exit(run.status ?? 0);
      }
      // It did not take. Carry on with the version already here rather than
      // making a failed update the reason ucode will not start.
    }
  }

  const { Agent } = await heavy();

  const agent = new Agent({ cwd: args.cwd, debug: args.debug });
  agent.firstMessage = args.first;
  if (args.plan) agent.ui.mode = 'plan';
  agent.continueLast = args.continue;

  try {
    await agent.start();
  } catch (err) {
    agent.ui.error(err, { debug: args.debug });
    await agent.persist().catch(() => {});
    agent.ui.close();
    process.exitCode = 1;
  } finally {
    // Take the dev servers down with the session that started them, however it
    // ended. killTree was written for this and nothing ever called it, so every
    // build left its server running: twenty-four builds in an afternoon left
    // seventy-three node processes alive, the oldest for three and a half
    // hours, holding the ports the next run wanted.
    try {
      const { stopServers } = await import('./src/tools/shell.js');
      stopServers();
    } catch { /* nothing started, or already gone */ }
  }
}

/**
 * Was this file launched, or imported?
 *
 * Importing it — which another front end would do to reuse Agent — must not
 * open a terminal session. The obvious check is comparing `import.meta.url`
 * with argv[1], and it is wrong: after `npm link`, argv[1] arrives as the path
 * through the symlink in the global node_modules while `import.meta.url` has
 * already been resolved to the real file. The two never match, so the command
 * starts, matches nothing, and exits successfully having done absolutely
 * nothing — which is a great deal harder to diagnose than a crash.
 *
 * Comparing real paths is what actually answers the question.
 */
function launchedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;

  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(self);
  } catch {
    return pathToFileURL(entry).href === import.meta.url;
  }
}

if (launchedDirectly()) main();
