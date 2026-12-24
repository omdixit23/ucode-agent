/** Whole turns: the real `ucode -p` against a pretend AI service. */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { startStub, project, runUcode } from '../stub.js';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CORE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const url = (f) => JSON.stringify(pathToFileURL(path.join(CORE, f)).href);
/** A session in its own process: `body` may use agent, fs and out (what was printed). */
const session = (p, ai, body) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs'; import { Readable, PassThrough } from 'node:stream';
    const { Agent } = await import(${url('core/loop.js')}); const { Plain } = await import(${url('ui/plain.js')});
    const sink = new PassThrough(); let out = ''; sink.on('data', (d) => { out += d; });
    const agent = new Agent({ cwd: process.cwd(), ui: new Plain({ cwd: process.cwd(), input: Readable.from([]), output: sink }) });
    await agent.bootstrap(); agent.codeAllowed = true; const seen = {}; const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
    ${body}
    console.log(JSON.stringify({ ...seen, out })); process.exit(0);`], {
    cwd: p.cwd, windowsHide: true,
    env: { ...process.env, HOME: p.home, USERPROFILE: p.home, UCODE_BASE_URL: ai.url, UCODE_MODEL: 'stub', UCODE_API_KEY: 'k', UCODE_NO_UPDATE: '1', UCODE_SNAPSHOTS: '1', NO_COLOR: '1' },
  });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', () => { try { resolve(JSON.parse(stdout.trim().split('\n').pop())); } catch { resolve({ out: stdout + stderr }); } });
});

export default async function ({ test, section, ok, eq }) {
  section('whole turns');

  await test('reads, edits, answers: the change is on disk and the answer is printed', async () => {
    const p = await project({ 'add.py': 'def add(a, b):\n    return a - b\n' });
    const ai = await startStub([
      { calls: [['read_file', { path: 'add.py' }]] },
      { calls: [['edit_file', { path: 'add.py', old_string: 'return a - b', new_string: 'return a + b' }]] },
      { text: 'add() subtracted; it now adds.' },
    ]);
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'add() gives the wrong answer, fix it' });
      eq(r.code, 0, r.stderr);
      ok(readFileSync(path.join(p.cwd, 'add.py'), 'utf8').includes('a + b'), 'the edit landed');
      ok(r.stdout.includes('it now adds'), r.stdout);
      const results = ai.requests.at(-1).messages.filter((m) => m.role === 'tool');
      ok(results.some((m) => m.content.includes('return a - b')), 'the model was sent the file it read');
      eq(ai.requests.at(-1).messages.filter((m) => m.role === 'assistant' && m.tool_calls).length, results.length, 'every call has its result');
    } finally { await ai.close(); await p.remove(); }
  });

  await test('a command runs in the project and its output goes back to the model', async () => {
    const p = await project({ 'a.txt': 'x' });
    const ai = await startStub([{ calls: [['run_command', { command: 'node -e "console.log(6*7)"' }]] }, { text: 'It prints 42.' }]);
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'what does node say 6*7 is?' });
      eq(r.code, 0, r.stderr);
      ok(ai.requests[1].messages.some((m) => m.role === 'tool' && m.content.includes('42')), 'output reached the model');
    } finally { await ai.close(); await p.remove(); }
  });

  await test('a refused key ends the run with a plain message and a failing exit code', async () => {
    const p = await project();
    const ai = await startStub(() => ({ status: 401, body: { error: { message: 'bad key' } } }));
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'hello' });
      ok(r.code !== 0, 'must not report success');
      ok(!/\bat .*\.js:\d+/.test(r.stdout + r.stderr), 'no stack trace');
      ok(!existsSync(path.join(p.cwd, '.ucode')), 'nothing left in the project');
    } finally { await ai.close(); await p.remove(); }
  });

  await test('/undo takes back what a command changed, keeps what you wrote since, and /redo returns it', async () => {
    const p = await project({ 'a.txt': 'one\n', 'mine.txt': 'before\n' });
    const ai = await startStub([
      { calls: [['run_command', { command: 'node -e "const f=require(\'fs\');f.writeFileSync(\'a.txt\',\'two\\n\');f.writeFileSync(\'made.txt\',\'x\')"' }]] },
      { text: 'Changed a.txt.' },
    ]);
    try {
      const s = await session(p, ai, `
        await agent.turn('change a'); seen.turn = [read('a.txt'), read('made.txt')];
        fs.writeFileSync('mine.txt', 'my own later edit\\n');
        await agent.cmdUndo(''); seen.undone = [read('a.txt'), read('made.txt'), read('mine.txt')];
        await agent.cmdRedo(); seen.redone = [read('a.txt'), read('made.txt'), read('mine.txt')];`);
      eq(s.turn, ['two\n', 'x'], s.out);
      eq(s.undone, ['one\n', null, 'my own later edit\n'], s.out);
      eq(s.redone, ['two\n', 'x', 'my own later edit\n'], s.out);
    } finally { await ai.close(); await p.remove(); }
  });

  await test('what you edit between two of its calls is never counted or undone', async () => {
    const p = await project({ 'a.txt': 'one\n', 'c.txt': 'cee\n', 'mine.txt': 'v1\n' });
    const cmd = (f, t) => ['run_command', { command: `node -e "require('fs').writeFileSync('${f}','${t}')"` }];
    const ai = await startStub(async (_, n) => {
      // The person types into mine.txt while the model is thinking about its second step.
      if (n === 1) await import('node:fs').then((fs) => fs.writeFileSync(path.join(p.cwd, 'mine.txt'), 'my work\n'));
      return [{ calls: [cmd('a.txt', 'two')] }, { calls: [cmd('c.txt', 'sea')] }, { text: 'done' }][n];
    });
    try {
      const s = await session(p, ai, `
        await agent.turn('change a and c'); seen.turn = [read('a.txt'), read('c.txt'), read('mine.txt')];
        await agent.cmdUndo(''); seen.undone = [read('a.txt'), read('c.txt'), read('mine.txt')];`);
      eq(s.turn, ['two', 'sea', 'my work\n'], s.out);
      eq(s.undone, ['one\n', 'cee\n', 'my work\n'], s.out);
      ok(/2 files changed/.test(s.out), 'only its own two are counted: ' + s.out);
    } finally { await ai.close(); await p.remove(); }
  });

  await test('a turn that only reads never waits for a copy of the project; one that writes takes it before the write', async () => {
    const p = await project({ 'a.txt': 'one\n' });
    const ai = await startStub([{ calls: [['read_file', { path: 'a.txt' }]] }, { text: 'read' }, { calls: [['write_file', { path: 'a.txt', content: 'two\n' }]] }, { text: 'wrote' }]);
    try {
      const s = await session(p, ai, `
        let taken = 0; const take = agent.snaps.take.bind(agent.snaps); agent.snaps.take = (...a) => { taken++; return take(...a); };
        await agent.turn('look'); seen.readTakes = taken;
        await agent.turn('change'); seen.writeTakes = taken; seen.file = read('a.txt'); seen.stack = agent.undoStack.length;`);
      eq([s.readTakes, s.writeTakes, s.file, s.stack], [0, 1, 'two\n', 1], s.out);
    } finally { await ai.close(); await p.remove(); }
  });

  await test('a tool call written out as text runs; one that cannot run is sent back once', async () => {
    const p = await project({ 'a.js': 'export const x = 1;\n' });
    const ai = await startStub([
      { text: 'I will read it.\n```json\n{"name":"read_file","arguments":{"path":"a.js"}}\n```' },
      { text: '<tool_call>{"name":"no_such_tool","arguments":{}}</tool_call>' },
      { text: 'fin' },
    ]);
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'look at a.js' });
      eq(r.code, 0, r.stderr);
      ok(ai.requests[1].messages.some((m) => m.role === 'tool' && m.content.includes('export const x')), 'the written call ran and its result came back');
      ok(ai.requests[2].messages.at(-1).content.includes('written out as text'), 'a call that cannot run is said so, once');
      eq(ai.requests.length, 3);
    } finally { await ai.close(); await p.remove(); }
  });

  await test('folding keeps what you last asked word for word, and an empty summary folds nothing', async () => {
    const { fold } = await import('../../src/core/window.js');
    const big = 'x'.repeat(6000);
    const messages = [{ role: 'user', content: 'first job' }, { role: 'assistant', content: big }, { role: 'user', content: 'the current request' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', args: {} }] }, { role: 'tool', toolCallId: 'c1', content: big }, { role: 'assistant', content: big }];
    const r = await fold(messages, { limit: 4000, force: true, summarize: async () => 'short summary' });
    ok(r.folded && r.messages.some((m) => m.role === 'user' && m.content === 'the current request'), 'the request survives: ' + JSON.stringify(r.messages.map((m) => m.role)));
    let threw = false;
    try { await fold(messages, { limit: 4000, force: true, summarize: async () => '  ' }); } catch { threw = true; }
    ok(threw, 'a blank summary is a failure, not a fold');
  });

  await test('code still broken when the fix rounds run out: one plain sentence and a failing exit code', async () => {
    const p = await project({ 'a.js': 'const a = 1;\n' });
    const ai = await startStub((_, n) => (n === 0 ? { calls: [['write_file', { path: 'a.js', content: 'const a = ;\n' }]] } : { text: 'All done.' }));
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'change a.js' });
      eq(r.code, 1, r.stdout + r.stderr);
      eq((r.stdout + r.stderr).match(/could not fix everything/g)?.length, 1, r.stdout + r.stderr);
    } finally { await ai.close(); await p.remove(); }
  });
}
