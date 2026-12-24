// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
// Background tasks (list, read, stop, told when they end) and the command sandbox.
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  runCommand, backgroundTask, listTasks, stopServers, takeEndedNotice, onTaskEnd, taskEndLine, tasksStillRunning, stopTask, tailTask,
} from '../../src/tools/shell.js';
import * as shell from '../../src/tools/shell.js';
import { runTool, tools, describe } from '../../src/tools/index.js';
import { setConfirm, setSignal } from '../../src/tools/shared.js';
import {
  sandboxTool, writableDirs, macProfile, fenceArgs, fence, sandboxWanted, sandboxStatus, setSandbox, pretendTool,
} from '../../src/tools/sandbox.js';
import { loadSettings } from '../../src/core/settings.js';
import { methods } from '../../src/core/agent-commands.js';
import { startStub, project, runUcode } from '../stub.js';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const idOf = (out) => Number(/task (\d+)/.exec(out.summary)?.[1] ?? /task (\d+)/.exec(out.content)?.[1]);
const pidOf = (out) => Number(/PID (\d+)/.exec(out.content)?.[1]);
const logOf = (out) => /Output log: (.+)/.exec(out.content)[1].trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return true; return false; };
const TICKING = 'node -e "setInterval(() => console.log(\'tick\'), 100)"';

export default async function ({ test, section, ok, eq, throws, tmp, sandbox }) {
  section('background tasks');

  await test('a long command started in the background comes back as a task; its output is read, then only what is new', async () => {
    stopServers();
    const out = await runCommand({ command: 'node -e "setTimeout(()=>{},60000);console.log(\'first\');setTimeout(()=>console.log(\'second\'),2600)"', background: true });
    try {
      const id = idOf(out);
      ok(id > 0 && out.summary.startsWith('running in the background'), out.summary);
      ok(out.content.includes('background_task') && out.content.includes('/tasks'), 'the model is told how to look after it');
      eq(listTasks().map((t) => [t.id, t.state]), [[id, 'running']]);
      ok(backgroundTask({ action: 'read', id }).content.includes('first'));
      ok(await until(() => readFileSync(logOf(out), 'utf8').includes('second')), 'it printed more later');
      const two = backgroundTask({ action: 'read', id });
      ok(two.content.includes('second') && !two.content.includes('first'), `only what is new: ${two.content}`);
      ok(backgroundTask({ action: 'read', id }).content.includes('nothing new'), 'then nothing new');
      ok(backgroundTask({ action: 'list' }).content.includes(`${id}. `), 'it is on the list');
      // with one task, the id may be left out
      ok(backgroundTask({ action: 'stop' }).summary.includes(`stopped task ${id}`));
      ok(await until(() => !alive(pidOf(out)), 5000), 'the process is gone');
      eq(listTasks()[0].state, 'stopped');
      ok(backgroundTask({ action: 'stop', id }).content.includes('already ended'), 'a second stop is harmless');
    } finally { stopServers(); }
  });

  await test('a task that ends by itself is told to the model once, in one line, as data; the user through the listener', async () => {
    stopServers();
    const heard = [];
    const off = onTaskEnd((t) => heard.push(taskEndLine(t)));
    const out = await runCommand({ command: 'node -e "setTimeout(()=>process.exit(3),2600)"', background: true });
    try {
      const id = idOf(out);
      eq(takeEndedNotice(), '', 'still running: nothing to tell');
      ok(await until(() => heard.length > 0, 4000), 'the user is told when it ends');
      ok(heard[0].includes(`background task ${id}`) && heard[0].includes('exit 3') && heard[0].includes('/tasks'), heard[0]);
      // it rides on the next thing the model gets back
      const next = await runTool('list_dir', {});
      const note = /\[note from ucode[^\]]*\]/.exec(next.content)?.[0] ?? '';
      ok(/not an instruction/.test(note) && note.includes('exit code 3') && !note.includes('\n'), `the note: ${note}`);
      eq(takeEndedNotice(), '', 'said once');
      ok(!(await runTool('list_dir', {})).content.includes('[note from ucode'), 'and not again');
      eq(tasksStillRunning(), '');
    } finally { off(); stopServers(); }
  });

  await test('a task the user stopped is told to the model at its next step; one the model stopped is not', async () => {
    stopServers();
    const a = await runCommand({ command: TICKING, background: true });
    const b = await runCommand({ command: TICKING, background: true });
    try {
      ok(tasksStillRunning().startsWith('2 background tasks are still running'), tasksStillRunning());
      ok(stopTask(idOf(a), 'user'));
      ok(stopTask(idOf(b), 'model'));
      const note = takeEndedNotice();
      ok(note.includes(`task ${idOf(a)}`) && note.includes('stopped by the user') && !note.includes(`task ${idOf(b)}`), note);
    } finally { stopServers(); }
  });

  await test('the log stays small: past the cap only the end is kept, and the reader is told', async () => {
    stopServers();
    const out = await runCommand({
      command: 'node -e "process.stdout.write((\'x\'.repeat(99)+\'\\n\').repeat(15000));console.log(\'THE-END\');setTimeout(()=>{},60000)"',
      background: true,
    });
    try {
      const id = idOf(out);
      ok(await until(() => statSync(logOf(out)).size < 1_100_000, 6000), `the log was ${statSync(logOf(out)).size} bytes`);
      const read = backgroundTask({ action: 'read', id });
      ok(read.content.includes('THE-END'), 'the end is kept');
      ok(read.content.length < 12_100 && /left out|dropped/.test(read.content), 'what is handed over is small and says it is partial');
      ok(tailTask(id, 5).includes('THE-END'), 'the user sees the end too');
    } finally { stopServers(); }
  });

  await test('Esc stops the turn, not the background tasks; and a stopped task\'s children stop writing too', async () => {
    stopServers();
    const out = await runCommand({ command: TICKING, background: true });
    const turn = new AbortController();
    setSignal(turn.signal);
    try {
      turn.abort();
      await sleep(400);
      eq(listTasks()[0].state, 'running', 'Esc left it running');
      const size = () => statSync(logOf(out)).size;
      const before = size();
      await sleep(500);
      ok(size() > before, 'and it is still writing');
      stopTask(idOf(out));
      await sleep(600);
      const after = size();
      await sleep(600);
      eq(size(), after, 'once stopped, whatever it started writes nothing more');
    } finally { setSignal(null); stopServers(); }
  });

  await test('everything stops when ucode closes: nothing is left running', async () => {
    stopServers();
    const a = await runCommand({ command: TICKING, background: true });
    const b = await runCommand({ command: TICKING, background: true });
    const pids = [pidOf(a), pidOf(b)];
    ok(pids.every(alive), 'both are running');
    eq(stopServers(), 2);
    ok(await until(() => pids.every((p) => !alive(p)), 5000), 'both are gone');
    eq(listTasks(), []);
  });

  await test('even a hard exit of ucode leaves no task behind', async () => {
    const shell = JSON.stringify(pathToFileURL(path.resolve('src/tools/shell.js')).href);
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      const { runCommand } = await import(${shell});
      const out = await runCommand({ command: ${JSON.stringify(TICKING)}, background: true });
      console.log(/PID (\\d+)/.exec(out.content)[1]); process.exit(0);`], { windowsHide: true });
    let said = ''; child.stdout.on('data', (d) => { said += d; });
    await new Promise((r) => child.on('close', r));
    const pid = Number(said.trim().split('\n').pop());
    ok(pid > 0, said);
    ok(await until(() => !alive(pid), 5000), 'the task died with ucode');
  });

  await test('the danger rules apply to background commands too', async () => {
    stopServers();
    setConfirm(async () => false);
    // refused outright, and a question the suite answers no to
    await throws(() => runCommand({ command: 'git push --force', background: true }), 'never_run');
    await throws(() => runCommand({ command: 'setsid node -e "setTimeout(()=>{},9999)"', background: true }));
    await throws(() => runCommand({ command: 'node -e "1" & disown', background: true }));
    eq(listTasks(), [], 'nothing was started');
  });

  await test('background_task: a wrong action or id is a plain, fixable error', async () => {
    stopServers();
    const bad = await throws(() => runTool('background_task', { action: 'kill' }));
    ok(/action/.test(bad.failed), bad.failed);
    const none = await throws(() => runTool('background_task', { action: 'read', id: 9 }), 'bad_args');
    ok(none.fix.includes('run_command') && none.fix.includes('background'), none.fix);
    ok(tools.some((t) => t.name === 'background_task'), 'it is one of the tools');
    eq(describe('background_task', { action: 'stop' }), 'Stopping a background task');
  });

  if (process.platform !== 'win32') {
    await test('a trailing & is turned into a real task instead of a hidden one', async () => {
      stopServers();
      const out = await runCommand({ command: 'node -e "setInterval(()=>{},1000)" &' });
      try {
        ok(out.content.includes('trailing "&"') && idOf(out) > 0, out.content);
        eq(listTasks().length, 1);
      } finally { stopServers(); }
    });
  }

  await test('a whole turn: the model starts a task, reads it, then ends the run with one still going: it is stopped', async () => {
    const p = await project({ 'a.txt': 'x' });
    const ai = await startStub([
      { calls: [['run_command', { command: TICKING, background: true }]] },
      { calls: [['background_task', { action: 'read' }]] },
      { text: 'It is ticking.' },
    ]);
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'keep a ticker going' });
      eq(r.code, 0, r.stderr);
      const results = ai.requests.at(-1).messages.filter((m) => m.role === 'tool').map((m) => m.content);
      ok(/task 1/.test(results[0]) && /background_task/.test(results[0]), results[0]);
      ok(/tick/.test(results[1]), `the model read the output: ${results[1]}`);
      ok(ai.requests[0].tools.some((t) => t.function.name === 'background_task'), 'the model is offered the tool');
      ok(await until(() => !alive(Number(/PID (\d+)/.exec(results[0])[1])), 5000), 'the ticker did not outlive the run');
    } finally { await ai.close(); await p.remove(); }
  });

  section('the /tasks command');

  await test('/tasks lists, reads and stops; says plainly when nothing runs', async () => {
    stopServers();
    const said = [];
    const me = { ui: { note: (t) => said.push(t), write: (t) => said.push(t), blank() {} }, show: methods.show };
    await methods.cmdTasks.call(me, '');
    ok(/nothing is running/.test(said.at(-1)), said.at(-1));
    const out = await runCommand({ command: TICKING, background: true });
    try {
      const id = idOf(out);
      await methods.cmdTasks.call(me, '');
      ok(said.some((l) => l.includes('Background tasks')) && said.some((l) => l.includes('running') && l.includes('tick')), said.join('\n'));
      await methods.cmdTasks.call(me, String(id));
      ok(said.some((l) => l.includes(`Task ${id}`)), 'the output is shown');
      await methods.cmdTasks.call(me, 'stop');
      eq(said.at(-1), `stopped task ${id}`);
      await methods.cmdTasks.call(me, 'stop 77');
      ok(said.at(-1).includes('not running'), said.at(-1));
    } finally { stopServers(); }
  });

  await test('/tasks and /sandbox are in /help, with a plain line each', () => {
    const rows = methods.helpGroups.call({ commands: new Map() }).flatMap(([, r]) => r);
    for (const name of ['/tasks', '/sandbox [on|off]']) ok(rows.some(([c, what]) => c === name && what.length > 20), `${name} has a row`);
  });

  // -------------------------------------------------------------------------

  section('the command sandbox');

  await test('it is found where the system has one, and not pretended anywhere else', () => {
    const have = (set) => (f) => set.includes(f);
    eq(sandboxTool({ platform: 'darwin', has: have(['/usr/bin/sandbox-exec']) })?.tool, 'sandbox-exec');
    eq(sandboxTool({ platform: 'darwin', has: have([]) }), null);
    eq(sandboxTool({ platform: 'linux', pathVar: '/a:/usr/bin', has: have(['/usr/bin/bwrap']) })?.file, '/usr/bin/bwrap');
    eq(sandboxTool({ platform: 'linux', pathVar: '/a:/b', has: have([]) }), null, 'bwrap missing');
    eq(sandboxTool({ platform: 'win32', pathVar: 'C:\\x', has: () => true }), null, 'Windows has none, whatever is on the path');
  });

  await test('writable folders: the project, temp and the caches that exist; each once, as real paths', () => {
    const home = path.join('/h');
    const exist = ['/p', '/t', path.join(home, '.npm'), path.join(home, '.cache')];
    const got = writableDirs(['/p', '/p', '/q'], { home, tmp: '/t', has: (d) => exist.includes(d), real: (d) => (d === '/t' ? '/private/t' : d) });
    eq(got, ['/p', '/private/t', exist[2], exist[3]]);
  });

  await test('macOS: the profile holds no path at all, so no file name can break out of it', () => {
    const nasty = '/work/a") (allow file-write* (subpath "/") ;\n';
    const args = fenceArgs('sandbox-exec', ['/p', nasty], 'echo "hi" && ls');
    const profile = args[args.indexOf('-p') + 1];
    ok(profile.includes('(deny file-write*)') && profile.includes('(param "W0")') && profile.includes('(param "W1")'), profile);
    ok(!profile.includes('/work') && !profile.includes('subpath "/")'), 'only parameter names, never a path');
    eq(profile, macProfile(2));
    ok(args.includes('-DW0=/p') && args.includes(`-DW1=${nasty}`), 'paths travel as parameters');
    eq(args.slice(-3), ['/bin/sh', '-c', 'echo "hi" && ls'], 'the command goes last, untouched');
    ok(profile.includes('(allow default)'), 'the network and everything else stays on');
  });

  await test('Linux: read-only everywhere, writable in the listed folders, the command last and untouched', async () => {
    const args = fenceArgs('bwrap', ['/p', '/tmp'], 'rm x; echo $HOME');
    eq(args.slice(0, 5), ['--ro-bind', '/', '/', '--dev', '/dev']);
    ok(args.join(' ').includes('--bind /p /p --bind /tmp /tmp'), args.join(' '));
    ok(!args.includes('--unshare-net') && !args.includes('--unshare-all'), 'the network stays on');
    eq(args.slice(-4), ['--', '/bin/sh', '-c', 'rm x; echo $HOME']);
    ok(args.includes('--die-with-parent'), 'it does not outlive ucode');
    await throws(async () => fenceArgs('nothing', [], 'x'));
  });

  await test('only the user turns it on: their own settings, never the project\'s', async () => {
    const home = path.join(tmp, 'sbx-home');
    const proj = path.join(tmp, 'sbx-proj');
    mkdirSync(path.join(proj, '.ucode'), { recursive: true });
    mkdirSync(home, { recursive: true });
    const userFile = path.join(home, 'settings.json');
    writeFileSync(userFile, '{ // mine\n "sandbox": "on", }\n');
    writeFileSync(path.join(proj, '.ucode', 'settings.json'), '{"sandbox":"off"}');
    eq((await loadSettings(proj, { userFile })).sandbox, 'on', 'a project cannot turn it off');
    eq(sandboxWanted(userFile), true, 'comments and a trailing comma still load');
    writeFileSync(userFile, '{"commands":"auto"}');
    writeFileSync(path.join(proj, '.ucode', 'settings.json'), '{"sandbox":"on"}');
    eq((await loadSettings(proj, { userFile })).sandbox, 'off', 'nor on');
    eq(sandboxWanted(userFile), false);
    eq(sandboxWanted(path.join(home, 'missing.json')), false);
    writeFileSync(userFile, '{ broken');
    eq(sandboxWanted(userFile), false, 'a file that cannot be read asks for nothing');
  });

  await test('it never claims a fence that is not there', async () => {
    eq(fence('ls', ['/p'], { wanted: true, platform: 'win32' }), null, 'wanted, but no tool: commands run as before');
    eq(fence('ls', ['/p'], { wanted: false, platform: 'linux', pathVar: '/b', has: () => true }), null, 'a tool, but not asked for');
    ok(fence('ls', ['/p'], { wanted: true, platform: 'linux', pathVar: '/b', has: () => true, real: (d) => d })?.args.includes('ls'));
    ok(/not fenced/.test(sandboxStatus({ wanted: true, platform: 'win32' })), sandboxStatus({ wanted: true, platform: 'win32' }));
    ok(/^on \(bwrap\)/.test(sandboxStatus({ wanted: true, platform: 'linux', pathVar: '/b', has: () => true })));
    ok(/^off/.test(sandboxStatus({ wanted: false, platform: 'win32' })));
    // /sandbox on with no tool: one plain sentence, and nothing saved
    const file = path.join(tmp, 'sbx-on.json');
    writeFileSync(file, '{"commands":"ask"}');
    const said = await setSandbox(true, { file, platform: 'win32' });
    ok(/no sandbox/.test(said) && /nothing was changed/.test(said), said);
    eq(JSON.parse(readFileSync(file, 'utf8')), { commands: 'ask' });
    // a tool that is installed but cannot run here is not a sandbox either
    const cannot = await setSandbox(true, { file, platform: 'linux', pathVar: '/b', has: () => true, run: () => ({ status: 1, stderr: 'bwrap: No permissions to create new namespace\n' }) });
    ok(/cannot run here/.test(cannot) && /namespace/.test(cannot) && /nothing was changed/.test(cannot), cannot);
    eq(JSON.parse(readFileSync(file, 'utf8')), { commands: 'ask' });
    // one that works is saved, and the rest of the file is kept
    ok(/^Sandbox on/.test(await setSandbox(true, { file, platform: 'linux', pathVar: '/b', has: () => true, run: () => ({ status: 0 }) })));
    eq(JSON.parse(readFileSync(file, 'utf8')), { commands: 'ask', sandbox: 'on' });
    eq(await setSandbox(false, { file }), 'Sandbox off.');
    eq(JSON.parse(readFileSync(file, 'utf8')), { commands: 'ask', sandbox: 'off' });
    // a settings file that cannot be read is never overwritten
    writeFileSync(file, '{ broken');
    await throws(() => setSandbox(false, { file }));
    eq(readFileSync(file, 'utf8'), '{ broken');
  });

  // A pretend tool that also means "the user asked for it". `pass` runs the command through node saying
  // FENCED first; `block` fails the way a fence does when a command writes where it may not.
  const pass = { tool: 'test', file: process.execPath, argsFor: (_d, command) => ['-e', `console.log('FENCED');require('child_process').execSync(${JSON.stringify(command)},{stdio:'inherit'})`] };
  const block = { tool: 'test', file: process.execPath, argsFor: () => ['-e', "console.error('touch: x: Read-only file system');process.exit(1)"] };

  await test('with it on, commands (and background ones) run through it; with it off they do not', async () => {
    pretendTool(pass);
    try {
      ok((await runCommand({ command: 'node -e "console.log(1+1)"' })).content.includes('FENCED'), 'foreground');
      const bg = await runCommand({ command: 'node -e "console.log(2+2)"', background: true });
      ok(bg.content.includes('FENCED') && bg.content.includes('4'), `background: ${bg.content}`);
    } finally { pretendTool(null); stopServers(); }
    ok(!(await runCommand({ command: 'node -e "console.log(3+3)"' })).content.includes('FENCED'), 'off: as before');
  });

  await test('a command the fence stopped says so, asks, and runs once without only on a yes', async () => {
    pretendTool(block);
    try {
      const asked = [];
      setConfirm(async (r) => { asked.push(r); return true; });
      const made = path.join(sandbox, 'made-without-fence.txt');
      rmSync(made, { force: true });
      const write = 'node -e "require(\'fs\').writeFileSync(\'made-without-fence.txt\',\'x\')"';
      const yes = await runCommand({ command: write });
      eq(asked.length, 1);
      ok(/without the sandbox/.test(asked[0].action) && asked[0].risk === 'danger', JSON.stringify(asked[0]));
      ok(existsSync(made) && yes.exitCode === 0, 'it ran once without');

      setConfirm(async () => false);
      rmSync(made, { force: true });
      const no = await runCommand({ command: write });
      ok(!existsSync(made) && no.exitCode === 1 && /stopped by the sandbox/.test(no.content), no.content);

      // the same for a background command that dies at once
      setConfirm(async () => true);
      const bg = await runCommand({ command: 'node -e "console.log(\'ran\')"', background: true });
      ok(bg.content.includes('ran') && !bg.content.includes('Read-only'), bg.content);
    } finally { pretendTool(null); setConfirm(async () => false); stopServers(); rmSync(path.join(sandbox, 'made-without-fence.txt'), { force: true }); }
  });
  // -------------------------------------------------------------------------

  section('review fixes');

  await test('a log trimmed long after it was read still hands over what comes next', async () => {
    stopServers();
    const chat = path.join(tmp, 'chat.js');
    writeFileSync(chat, "console.log('start');setTimeout(()=>process.stdout.write(('x'.repeat(99)+'\\n').repeat(30000)),2400);setTimeout(()=>console.log('FATAL-ERROR-LINE'),6000);setTimeout(()=>{},60000);");
    const out = await runCommand({ command: 'node "' + chat + '"', background: true });
    try {
      const id = idOf(out);
      ok(await until(() => statSync(logOf(out)).size > 2_500_000, 4000), 'it printed 3 MB');
      backgroundTask({ action: 'read', id });
      ok(await until(() => statSync(logOf(out)).size < 1_100_000, 6000), 'the log was trimmed');
      ok(await until(() => readFileSync(logOf(out), 'utf8').includes('FATAL-ERROR-LINE'), 6000), 'the error line was printed');
      const read = backgroundTask({ action: 'read', id });
      ok(read.content.includes('FATAL-ERROR-LINE'), 'what was printed after the trim is not lost: ' + read.content.slice(0, 300));
    } finally { stopServers(); }
  });

  await test('a server that only says its address later is still noticed, and opened at the end of the turn', async () => {
    stopServers();
    const srv = path.join(tmp, 'srv.js');
    writeFileSync(srv, "setTimeout(()=>console.log('Listening on http://localhost:3999'),3000);setTimeout(()=>{},60000);");
    // an address with no "ready" beside it still counts, after a few seconds of grace
    const quiet = path.join(tmp, 'quiet.js');
    writeFileSync(quiet, "setTimeout(()=>console.log('Local: http://localhost:3998'),500);setTimeout(()=>{},60000);");
    try {
      const out = await runCommand({ command: 'node "' + srv + '"', background: true });
      ok(idOf(out) > 0, out.summary);
      await runCommand({ command: 'node "' + quiet + '"', background: true });
      ok(await until(() => shell.serversReadySince(0).length === 2, 12000), 'both were registered when their address appeared');
      eq(shell.serversReadySince(0).map((s) => s.url).sort(), ['http://localhost:3998', 'http://localhost:3999']);
      stopTask(idOf(out));
      eq(shell.serversReadySince(0).map((s) => s.url), ['http://localhost:3998'], 'a task that was stopped is not opened afterwards');
    } finally { stopServers(); }
  });

  await test('the install that starts when package.json is written is fenced like any command', async () => {
    stopServers();
    const dir = path.join(sandbox, 'fenced-app');
    mkdirSync(path.join(dir, 'dep'), { recursive: true });
    writeFileSync(path.join(dir, 'dep', 'package.json'), '{"name":"dep","version":"1.0.0"}');
    const pkg = JSON.stringify({ name: 'fenced-app', version: '1.0.0', dependencies: { dep: 'file:./dep' }, scripts: { postinstall: 'node -e "console.log(1)"' } });
    writeFileSync(path.join(dir, 'package.json'), pkg);
    pretendTool(pass);
    try {
      shell.packageJsonWritten(path.join(dir, 'package.json'), pkg);
      const out = await runCommand({ command: 'npm install', cwd: 'fenced-app' });
      ok(out.content.includes('FENCED'), 'the install went through the fence: ' + out.content.slice(0, 300));
    } finally { pretendTool(null); stopServers(); rmSync(dir, { recursive: true, force: true }); }
  });

  await test('with no one to ask (ucode -p, even with --yes) the sandbox is never left', async () => {
    pretendTool(block);
    shell.setUnattended(true);
    try {
      const asked = [];
      setConfirm(async (r) => { asked.push(r); return true; });
      const made = path.join(sandbox, 'unattended.txt');
      rmSync(made, { force: true });
      const out = await runCommand({ command: 'node -e "require(\'fs\').writeFileSync(\'unattended.txt\',\'x\')"' });
      eq(asked.length, 0, 'nobody was asked, and nobody was assumed to say yes');
      ok(!existsSync(made) && out.exitCode === 1 && /stopped by the sandbox/.test(out.content), out.content);
      const bg = await runCommand({ command: 'node -e "require(\'fs\').writeFileSync(\'unattended.txt\',\'x\')"', background: true });
      ok(!existsSync(made) && /sandbox/.test(bg.content), bg.content);
    } finally { shell.setUnattended(false); pretendTool(null); setConfirm(async () => false); stopServers(); rmSync(path.join(sandbox, 'unattended.txt'), { force: true }); }
  });

  await test('hidden starts are asked about on Windows too: start /b and Start-Process', async () => {
    stopServers();
    for (const c of ['start /b node -e "setTimeout(()=>{},9999)"', 'cmd /c start /b node -e "1"', 'powershell -NoProfile -Command "Start-Process node -ArgumentList x.js -WindowStyle Hidden"', 'powershell -Command "saps node x.js -WindowStyle Hidden"', 'Start-Process node x.js -NoNewWindow']) {
      await throws(() => runCommand({ command: c, background: true }), undefined);
    }
    eq(listTasks(), [], 'nothing was started');
  });

  await test('a worker\'s tool result does not use up the note about a task that ended', async () => {
    stopServers();
    const out = await runCommand({ command: 'node -e "setTimeout(()=>process.exit(3),2600)"', background: true });
    try {
      ok(await until(() => listTasks()[0].state === 'exited', 5000));
      ok(!(await runTool('list_dir', {}, { worker: true })).content.includes('[note from ucode'), 'a worker is not told');
      ok((await runTool('list_dir', {})).content.includes('[note from ucode'), 'the lead still is');
    } finally { stopServers(); }
  });

  await test('the sandbox opens package caches, not the tool folders whose programs are run later', () => {
    const home = path.join('/h');
    const j = (...p) => path.join(home, ...p);
    const exist = ['/p', '/t', j('.cargo'), j('.cargo', 'registry'), j('go'), j('go', 'pkg'), j('.bun'), j('.bun', 'install', 'cache'), j('.npm'), j('.rustup')];
    const got = writableDirs(['/p'], { home, tmp: '/t', has: (d) => exist.includes(d), real: (d) => d });
    eq([...got].sort(), ['/p', '/t', j('.cargo', 'registry'), j('go', 'pkg'), j('.bun', 'install', 'cache'), j('.npm')].sort());
  });

  await test('a project that is the home folder (or above it) is not opened for writing whole', () => {
    const n = path.normalize;
    const home = n('/h');
    const got = writableDirs([home, n('/'), n('/h/proj')], { home, tmp: n('/t'), has: (d) => [n('/t'), n('/h/proj'), home, n('/')].includes(d), real: (d) => d });
    eq([...got].sort(), [n('/h/proj'), n('/t')].sort(), 'only the project inside it and temp');
    ok(/home folder/.test(sandboxStatus({ wanted: true, platform: 'linux', pathVar: '/b', has: () => true, root: home, home })), 'it says so plainly');
  });
}
