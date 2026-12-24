// The screen and the command line: /diff, whole answers, typing, widths, /help, -p, and a clean exit.
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import chalk from 'chalk';
import { startStub, project, runUcode } from '../stub.js';
import { Screen, keyProtocols, legacyKey } from '../../src/ui/screen.js';
import { Plain } from '../../src/ui/plain.js';
import { parseDiff, diffLines } from '../../src/ui/diffview.js';
import { bare, visLen, graphemes, trimAnswer, tidyReply, isLightTerminal, setLegacyWidth, wrapAnsi } from '../../src/ui/theme.js';
import { parseArgs } from '../../ucode.js';
import { Headless, exitCodeFor } from '../../src/core/headless.js';
import { Agent } from '../../src/core/loop.js';
import { resetConnection } from '../../src/core/provider.js';

const ESC = '\x1b';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** A Screen on a pretend terminal; `writes` is everything it printed. */
function fake(cols = 80, rows = 24) {
  const writes = [];
  const output = Object.assign(new EventEmitter(), { columns: cols, rows, isTTY: true, write(s) { writes.push(s); } });
  const input = Object.assign(new EventEmitter(), { setRawMode() {}, resume() {}, pause() {}, setEncoding() {} });
  const screen = new Screen({ cwd: 'C:/projects/app', input, output });
  screen.cols = cols;
  screen.rows = rows;
  return Object.assign(screen, { writes, fakeOutput: output, fakeInput: input });
}

/** A Headless screen whose output goes nowhere, so a test run stays readable. */
function quiet(cwd) {
  const ui = new Headless({ cwd, yes: true });
  ui.output = Object.assign(new PassThrough(), { columns: 100 });
  ui.output.resume();
  return ui;
}

/** Run `fn` with a real Agent talking to a pretend AI service, snapshots on, in a throwaway project. */
async function inProcess(files, script, fn) {
  const p = await project(files);
  const ai = await startStub(script);
  const saved = { ...process.env };
  Object.assign(process.env, { UCODE_BASE_URL: ai.url, UCODE_MODEL: 'stub', UCODE_API_KEY: 'k', UCODE_SNAPSHOTS: '1' });
  resetConnection();
  try {
    await fn({ p, ai });
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    resetConnection();
    await ai.close();
    await p.remove();
  }
}

export default async function ({ test, section, ok, eq }) {
  // -- /diff ---------------------------------------------------------------
  section('/diff shows the real changes');

  const PATCH = [
    'diff --git a/add.py b/add.py', 'index 1..2 100644', '--- a/add.py', '+++ b/add.py',
    '@@ -1,3 +1,3 @@', ' def add(a, b):', '-    return a - b', '+    return a + b', ' print(add(1, 2))',
    'diff --git a/new.txt b/new.txt', 'new file mode 100644', '--- /dev/null', '+++ b/new.txt',
    '@@ -0,0 +1,2 @@', '+hello', '+world',
  ].join('\n');

  await test('a patch becomes files with numbered added and removed lines', () => {
    const files = parseDiff(PATCH);
    eq(files.map((f) => [f.file, f.status, f.added, f.removed]), [['add.py', 'changed', 1, 1], ['new.txt', 'new', 2, 0]]);
    eq(files[0].hunks[0].rows.map((r) => [r.kind, r.n]), [[' ', 1], ['-', 2], ['+', 2], [' ', 3]]);
  });

  await test('with no colour at all every changed line still starts with + or -', () => {
    const level = chalk.level;
    chalk.level = 0;
    try {
      const text = diffLines(parseDiff(PATCH)).map(bare);
      ok(text.some((l) => /^\s+2 - {5}return a - b/.test(l)), text.join('\n'));
      ok(text.some((l) => /^\s+2 \+ {5}return a \+ b/.test(l)), text.join('\n'));
      ok(text[0].includes('2 files changed') && text[0].includes('+3 -1'), text[0]);
    } finally { chalk.level = level; }
  });

  await test('a long change is capped with a note that says which file to open', () => {
    const rows = Array.from({ length: 150 }, (_, i) => `+line ${i}`);
    const files = parseDiff(['diff --git a/big.js b/big.js', '--- a/big.js', '+++ b/big.js', '@@ -0,0 +1,150 @@', ...rows].join('\n'));
    const text = diffLines(files, { perFile: 60 }).map(bare);
    ok(text.some((l) => /90 more changed lines .* open big\.js/.test(l)), text.at(-1));
    ok(text.length < 70, 'the rest is not printed');
  });

  await test('the /diff panel scrolls with the arrows and pages, and esc closes it', () => {
    const rows = Array.from({ length: 120 }, (_, i) => `+line ${i}`);
    const files = parseDiff(['diff --git a/big.js b/big.js', '--- a/big.js', '+++ b/big.js', '@@ -0,0 +1,120 @@', ...rows].join('\n'));
    const s = fake(80, 24);
    s.panel('What changed', diffLines(files, { perFile: 200 }));
    const first = () => s.popupLines(s.width(), 14).map(bare).find((r) => /\+ line \d+/.test(r));
    ok(/\+ line 0/.test(first()), first());
    s.onKey(`${ESC}[6~`);
    ok(!/\+ line 0 /.test(first()) && /\+ line \d+/.test(first()), 'page down moved on');
    s.onKey(`${ESC}[5~`);
    ok(/\+ line 0/.test(first()), 'and back');
    s.onKey(ESC);
    eq(s.panelOpen, null);
  });

  await test('a file with control codes or a huge line cannot move the cursor or tear the panel', () => {
    const files = parseDiff(['diff --git a/x.js b/x.js', '--- a/x.js', '+++ b/x.js', '@@ -0,0 +1 @@', `+a${ESC}[2Jb${'x'.repeat(5000)}`].join('\n'));
    const text = diffLines(files).join('\n');
    ok(!text.includes(`${ESC}[2J`), 'no escape code from the file');
    ok(Math.max(...diffLines(files).map(visLen)) < 280, 'cut short');
  });

  await test('/diff works with no git: it uses ucode\'s own copies, per session and per turn', async () => {
    await inProcess({ 'add.py': 'def add(a, b):\n    return a - b\n', 'keep.txt': 'same\n' }, [
      { calls: [['edit_file', { path: 'add.py', old_string: 'return a - b', new_string: 'return a + b' }], ['write_file', { path: 'new.txt', content: 'hello\nworld\n' }]] },
      { text: 'Fixed add().' },
      { calls: [['write_file', { path: 'second.txt', content: 'two\n' }]] },
      { text: 'Added a file.' },
    ], async ({ p }) => {
      const out = [];
      const ui = quiet(p.cwd);
      ui.write = (s) => out.push(bare(String(s)));
      ui.note = (s) => out.push(`NOTE ${s}`);
      const agent = new Agent({ cwd: p.cwd, ui });
      await agent.bootstrap();
      await agent.turn('add() gives the wrong answer, fix it');
      out.length = 0;
      await agent.cmdDiff('');
      let text = out.join('\n');
      ok(/add\.py/.test(text) && /2 - {5}return a - b/.test(text) && /2 \+ {5}return a \+ b/.test(text), text);
      ok(/new\.txt/.test(text) && /1 \+ hello/.test(text), text);
      ok(!/keep\.txt/.test(text), 'a file nobody touched is not listed');
      await agent.turn('and one more file');
      out.length = 0;
      await agent.cmdDiff('last');
      text = out.join('\n');
      ok(/second\.txt/.test(text) && !/add\.py/.test(text), `only the last turn: ${text}`);
      out.length = 0;
      await agent.cmdDiff('');
      ok(/3 files changed/.test(out.join('\n')), 'the whole session still has all three');
    });
  });

  await test('a turn that changed files ends with one quiet line, and prints no code of its own', async () => {
    await inProcess({ 'a.js': 'const a = 1;\n' }, [
      { calls: [['edit_file', { path: 'a.js', old_string: 'const a = 1;', new_string: 'const a = 22222;' }]] },
      { text: 'Changed a.' },
    ], async ({ p }) => {
      const sink = new PassThrough();
      let printed = '';
      sink.on('data', (d) => { printed += d; });
      const ui = new Plain({ cwd: p.cwd, input: Readable.from([]), output: sink });
      const agent = new Agent({ cwd: p.cwd, ui });
      await agent.bootstrap();
      await agent.turn('change a');
      ui.close();
      const text = bare(printed);
      ok(/1 file changed · \/diff shows what changed/.test(text), text);
      ok(!text.includes('22222'), 'the changed code is not printed by itself');
    });
  });

  // -- answers -------------------------------------------------------------
  section('closing answers keep every word');

  await test('seven review findings are all shown; a restated request and long pasted code are not', () => {
    const findings = Array.from({ length: 7 }, (_, i) => `${i + 1}. Problem ${i} in file${i}.js: the check is wrong.`);
    const code = ['```js', ...Array.from({ length: 40 }, (_, i) => `const x${i} = ${i};`), '```'];
    const reply = ['You asked me to review the code.', 'Findings:', ...findings, ...code, 'Run npm test to confirm.'].join('\n');
    const shown = trimAnswer(tidyReply(reply));
    for (const f of findings) ok(shown.includes(f), `missing: ${f}`);
    ok(shown.includes('Run npm test to confirm.'), 'the last line is there');
    ok(!shown.includes('const x20'), 'pasted code is still left out');
    ok(!/You asked me/.test(shown), 'the restated request is still left out');
  });

  await test('a long paragraph is not cut mid-way', () => {
    const para = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} says something specific.`).join(' ');
    eq(trimAnswer(para), para);
  });

  // -- typing --------------------------------------------------------------
  section('typing');

  await test('shift+enter (both terminal protocols), alt+enter, ctrl+j and a trailing backslash add a line; enter sends', async () => {
    const s = fake();
    s.onData(`a${ESC}[13;2u`);
    s.onData(`b${ESC}[27;2;13~`);
    s.onData(`c${ESC}\r`);
    s.onData('d\n');
    eq(s.buffer, 'a\nb\nc\nd\n');
    const t = fake();
    t.onData('line one\\');
    t.onKey('\r');
    eq(t.buffer, 'line one\n', 'the backslash became a new line and nothing was sent');
    t.onData('line two');
    const sent = t.nextLine();
    t.onKey('\r');
    eq(await sent, 'line one\nline two');
  });

  await test('an 800-line paste stays one paste: shown as a short mark, sent whole, and the screen holds', async () => {
    const s = fake();
    const big = Array.from({ length: 800 }, (_, i) => `line ${i}`).join('\n');
    const all = `${ESC}[200~${big}${ESC}[201~`;
    for (let i = 0; i < all.length; i += 997) s.onData(all.slice(i, i + 997));   // arrives in pieces, markers cut anywhere
    eq(s.buffer, '[pasted 800 lines]');
    eq(s.inputLines(78).rows.length, 1, 'one row in the box');
    s.render();
    const sent = s.nextLine();
    s.onKey('\r');
    eq(await sent, big, 'the whole text, not the mark');
  });

  await test('a paste from a terminal with no paste markers is one paste too', async () => {
    const s = fake();
    const text = Array.from({ length: 300 }, (_, i) => `row ${i}`).join('\r\n');
    for (let i = 0; i < text.length; i += 700) s.onData(text.slice(i, i + 700));
    eq(s.buffer, '[pasted 300 lines]');
    const sent = s.nextLine();
    s.onKey('\r');
    eq(await sent, text.replace(/\r\n/g, '\n'));
  });

  await test('home, end, delete, ctrl+arrows, ctrl+w, ctrl+u and ctrl+k edit the line', () => {
    const s = fake();
    s.onData('hello world foo');
    s.onKey(`${ESC}[H`); eq(s.cursor, 0);
    s.onKey(`${ESC}[F`); eq(s.cursor, 15);
    s.onKey(`${ESC}[1;5D`); eq(s.cursor, 12);
    s.onKey(`${ESC}[3~`); eq(s.buffer, 'hello world oo');
    s.onKey('\x17'); eq(s.buffer, 'hello oo');
    s.onKey('\x15'); eq(s.buffer, 'oo');
    s.onKey(`${ESC}[H`); s.onKey('\x0b'); eq(s.buffer, '');
  });

  await test('up and down recall earlier messages, and down comes back to what was being typed', () => {
    const s = fake();
    for (const m of ['first', 'second']) { s.onData(m); s.onKey('\r'); }
    s.onData('draft');
    s.onKey(`${ESC}[A`); eq(s.buffer, 'second');
    s.onKey(`${ESC}[A`); eq(s.buffer, 'first');
    s.onKey(`${ESC}[B`); s.onKey(`${ESC}[B`); eq(s.buffer, 'draft');
  });

  await test('an emoji, a flag, a skin tone, a family, an accent, Hindi and Japanese each delete as one character', () => {
    const cases = [['a😀', 'a'], ['a🇮🇳', 'a'], ['a👍🏽', 'a'], ['a👨‍👩‍👧', 'a'], ['ae\u0301', 'a'], ['a日本', 'a日'], ['aनमस्ते', 'aनम']];
    for (const [typed, left] of cases) {
      const s = fake();
      s.onData(typed);
      s.onKey('\x7f');
      eq(s.buffer, left, JSON.stringify(typed));
    }
    const s = fake();
    s.onData('a👨‍👩‍👧');
    s.onKey(`${ESC}[D`);
    eq(s.cursor, 1, 'the arrow key steps over the whole family');
  });

  await test('alt+key and an escape sequence cut across two reads do not stop the turn; a lone Esc does', async () => {
    const s = fake();
    let stops = 0;
    s.onInterrupt = () => { stops++; };
    s.status.busy = true;
    s.onData(`${ESC}b`);
    s.onData(`${ESC}[1;`); s.onData('5C');
    s.onData(ESC); s.onData('f');
    eq(stops, 0, 'none of those is Esc');
    s.onData(ESC);
    await new Promise((r) => setTimeout(r, 150));
    eq(stops, 1, 'a real Esc still stops it');
  });

  await test('protocols for telling shift+enter apart are asked for only where they are known to work, and taken back', () => {
    eq(keyProtocols({ TERM: 'xterm-256color' }), { on: '', off: '' });
    eq(keyProtocols({ TERM: 'dumb', KITTY_WINDOW_ID: '1' }), { on: '', off: '' });
    eq(keyProtocols({ UCODE_KEYS: '0', KITTY_WINDOW_ID: '1' }), { on: '', off: '' });
    const kitty = keyProtocols({ KITTY_WINDOW_ID: '1' });
    ok(kitty.on && kitty.off, 'kitty gets both');
    eq(legacyKey(13, 2), `${ESC}\r`, 'shift+enter reads as alt+enter');
    eq(legacyKey(13, 1), '\r');
    eq(legacyKey(27, 1), ESC);
  });

  await test('the terminal is given back on exit: paste mode, mouse, alternate screen, cursor, key protocols', async () => {
    process.env.KITTY_WINDOW_ID = '1';
    try {
      const s = fake();
      await s.start();
      s.writes.length = 0;
      s.stop();
      const out = s.writes.join('');
      for (const code of [`${ESC}[<1u`, `${ESC}[?2004l`, `${ESC}[?1049l`, `${ESC}[?25h`]) ok(out.includes(code), `missing ${JSON.stringify(code)}`);
    } finally { delete process.env.KITTY_WINDOW_ID; }
  });

  await test('screens that start and stop leave nothing on the keyboard or the window (no MaxListenersExceededWarning)', async () => {
    const warned = [];
    const onWarn = (w) => warned.push(w.name);
    process.on('warning', onWarn);
    try {
      const input = Object.assign(new EventEmitter(), { setRawMode() {}, resume() {}, pause() {}, setEncoding() {} });
      const output = Object.assign(new EventEmitter(), { columns: 80, rows: 24, isTTY: true, write() {} });
      for (let i = 0; i < 15; i++) {
        const s = new Screen({ cwd: '.', input, output });
        await s.start();
        s.close();
      }
      eq(input.listenerCount('data'), 0, 'keyboard readers left behind');
      eq(output.listenerCount('resize'), 0, 'resize readers left behind');
      const before = process.stdin.eventNames().reduce((n, e) => n + process.stdin.listenerCount(e), 0);
      for (let i = 0; i < 15; i++) new Plain({ cwd: '.', input: process.stdin, output: new PassThrough() });
      const after = process.stdin.eventNames().reduce((n, e) => n + process.stdin.listenerCount(e), 0);
      eq(after, before, 'a Plain that asked nothing holds nothing');
      await new Promise((r) => setImmediate(r));
      ok(!warned.includes('MaxListenersExceededWarning'), warned.join());
    } finally { process.off('warning', onWarn); }
  });

  await test('the wheel scrolls /help, the "/" list and the conversation, each when it is the one open', () => {
    const D = `${ESC}[B`;
    const s = fake();
    s.panel('help', Array.from({ length: 80 }, (_, i) => `line ${i}`));
    let moved = 0;
    const scrollBy = s.scrollBy.bind(s);
    s.scrollBy = (n) => { moved++; scrollBy(n); };
    s.onData(D + D + D);
    eq(s.panelOpen.scroll, 3);
    eq(moved, 0, 'the hidden conversation did not move');
    s.closePanel();
    s.buffer = '/'; s.cursor = 1; s.paletteIndex = 0;
    s.onData(D + D + D);
    eq(s.paletteIndex, 3);
    s.buffer = ''; s.cursor = 0;
    s.onData(D + D + D);
    eq(moved, 1, 'with nothing open, a wheel notch scrolls the conversation');
  });

  await test('Up on an empty line recalls the last message, but not right after the wheel', () => {
    const s = fake();
    s.history = ['old message'];
    s.wheelAt = Date.now();
    s.onKey(`${ESC}[A`);
    eq(s.buffer, '', 'a wheel step is not a recall');
    s.wheelAt = 0;
    s.onKey(`${ESC}[A`);
    eq(s.buffer, 'old message');
  });

  await test('a Windows path at the end of the line sends; a line ending in a backslash of its own makes a new line', () => {
    const s = fake();
    s.onData('look in C:\\proj\\');
    s.onKey('\r');
    eq(s.buffer, '', 'sent, not turned into a new line');
  });

  await test('a reply that only reads the request back loses that line; news and instructions in an opening line stay', () => {
    const keeps = [
      "I'll add that the tests still fail on Windows.\nOpen index.html to see it.",
      'The task: list is not saved after reload, because save() is never called. I fixed it.\nReload to check.',
      'You need to run npm install first.\nThen run npm start.',
      'Summary: 3 files are broken.\nSee above.',
    ];
    for (const t of keeps) eq(trimAnswer(tidyReply(t, 'fix my app')), t);
    eq(trimAnswer('You asked for a tasks app with filters.\n\nTide is built — open tide/index.html.'), 'Tide is built — open tide/index.html.');
  });

  await test('/help lists shift+tab, ctrl+c, --json, --help, --version and the mcp commands', () => {
    const text = Agent.prototype.helpGroups.call({ commands: new Map() }).flatMap(([, rows]) => rows).map((r) => r.join(' ')).join('\n');
    for (const k of ['shift+tab', 'ctrl+c', '--json', '--help', '--version', 'mcp list', 'mcp remove', 'ucode doctor']) ok(text.includes(k), k);
  });

  await test('/diff shows the lines of a new file in a git folder with no turn yet; the count is real files', async () => {
    const { execSync } = await import('node:child_process');
    const { writeFile } = await import('node:fs/promises');
    await inProcess({ 'a.txt': 'one\n' }, [
      { calls: [['run_command', { command: 'node -e "require(\'fs\').writeFileSync(\'a.txt\',\'changed\')"' }]] },
      { text: 'Changed it.' },
      { calls: [['write_file', { path: 'b.txt', content: 'x\n' }]] },
      { calls: [['write_file', { path: './b.txt', content: 'y\n' }]] },
      { text: 'Wrote it.' },
    ], async ({ p }) => {
      execSync('git init -q && git add -A && git -c user.name=a -c user.email=a@a commit -qm i', { cwd: p.cwd, stdio: 'ignore' });
      await writeFile(path.join(p.cwd, 'mine.txt'), 'hello\nworld\n');
      const sink = new PassThrough();
      let printed = '';
      sink.on('data', (d) => { printed += d; });
      const ui = new Plain({ cwd: p.cwd, input: Readable.from([]), output: sink });
      const agent = new Agent({ cwd: p.cwd, ui });
      await agent.bootstrap();
      await agent.cmdDiff('');
      const text = bare(printed);
      ok(/mine\.txt\s+new · \+2 -0/.test(text) && /\+ ?hello/.test(text) && !/binary/.test(text), text);
      printed = '';
      await agent.turn('change a');
      ok(/1 file changed · \/diff shows what changed/.test(bare(printed)), `a file changed by a command is counted: ${bare(printed)}`);
      printed = '';
      await agent.turn('write b twice');
      ok(/1 file changed ·/.test(bare(printed)), `two spellings of one file are one file: ${bare(printed)}`);
      ui.close();
    });
  });

  // -- widths and resizing -------------------------------------------------
  section('every script has a width');

  await test('Hindi, Marathi, Thai, Arabic, flags, skin tones and families take the columns a terminal gives them', () => {
    setLegacyWidth(false);
    // Letters and spacing vowel signs take a cell, signs that sit on a letter do not (the usual wcwidth).
    eq(visLen('किताब'), 5);
    eq(visLen('नमस्ते'), 4);
    eq(visLen('मराठी'), 5);
    eq(visLen('สวัสดี'), 4);
    eq(visLen('🇮🇳'), 2);
    eq(visLen('👍🏽'), 2);
    eq(visLen('👨‍👩‍👧'), 2);
    eq(visLen('日本語'), 6);
    eq(visLen('e\u0301'), 1);
    eq(graphemes('a🇮🇳é').length, 3);
  });

  await test('the old Windows console gives every code point a cell (measured there), so rows never run past the edge', () => {
    try {
      setLegacyWidth(true);
      // Measured on conhost by writing each and reading the cursor column back.
      eq(visLen('किताब'), 5);
      eq(visLen('नमस्ते'), 6);
      eq(visLen('e\u0301'), 2);
      eq(visLen('🇮🇳'), 4);
      eq(visLen('👍🏽'), 4);
      const hindi = 'किताब की कीमत बताओ और मराठी भाषा में पूरी जानकारी दीजिए ताकि सभी लोग इसे आसानी से समझ सकें '.repeat(3);
      for (const row of wrapAnsi(hindi, 60)) ok(visLen(row) <= 60, `${visLen(row)} columns: ${row}`);
    } finally { setLegacyWidth(false); }
  });


  await test('a line of mixed scripts is cut and wrapped by columns, never inside a character', () => {
    const s = fake(24, 12);
    s.userMessage('hello 日本語 🇮🇳 मराठी สวัสดี 👨‍👩‍👧 world '.repeat(4));
    s.render();
    for (const row of s.shown) ok(visLen(row ?? '') <= 24, `too wide: ${JSON.stringify(row)}`);
  });

  await test('a resize redraws at once from a clean screen, and a very narrow window still fits', async () => {
    const s = fake(80, 24);
    await s.start();
    s.userMessage('hello 日本語 world '.repeat(5));
    for (const [cols, rows] of [[40, 12], [12, 6], [3, 3], [200, 50]]) {
      s.writes.length = 0;
      s.fakeOutput.columns = cols;
      s.fakeOutput.rows = rows;
      s.fakeOutput.emit('resize');
      ok(s.writes.join('').startsWith(`${ESC}[2J`), `${cols}x${rows}: cleared first`);
      for (const row of s.shown) ok(visLen(row ?? '') <= cols, `${cols}x${rows}: too wide`);
    }
    s.stop();
  });

  await test('every popup fits a narrow window', () => {
    for (const cols of [12, 20, 30, 45]) {
      const s = fake(cols, 14);
      s.render();
      s.onData('/');
      s.render();
      s.buffer = '';
      s.cursor = 0;
      s.panel('A title that is long', ['one line', 'x'.repeat(100)]);
      s.render();
      s.closePanel();
      s.pick(['first', 'second'], { title: 'pick' });
      s.render();
      for (const row of s.shown) ok(visLen(row ?? '') <= cols, `${cols}: ${JSON.stringify(row)}`);
    }
  });

  // -- colour --------------------------------------------------------------
  section('with no colour, and on a light terminal');

  await test('the chosen row in a list is marked with a character as well as a colour', () => {
    const level = chalk.level;
    chalk.level = 0;
    try {
      const s = fake(60, 20);
      s.pick(['first', 'second']);
      const rows = s.popupLines(s.width(), 12).map(bare);
      ok(rows.some((r) => /›first/.test(r)), rows.join('\n'));
      ok(!rows.some((r) => /›second/.test(r)), 'only the chosen one');
    } finally { chalk.level = level; }
  });

  await test('a light terminal is told by COLORFGBG or UCODE_LIGHT', () => {
    eq(isLightTerminal({ COLORFGBG: '0;15' }), true);
    eq(isLightTerminal({ COLORFGBG: '15;0' }), false);
    eq(isLightTerminal({ COLORFGBG: '0;default;15' }), true);
    eq(isLightTerminal({ UCODE_LIGHT: '1', COLORFGBG: '15;0' }), true);
    eq(isLightTerminal({ UCODE_LIGHT: '0', COLORFGBG: '0;15' }), false);
    eq(isLightTerminal({}), false);
  });

  await test('the terminal\'s answer about its background colour is not typed into the box', () => {
    const s = fake();
    s.onData(`${ESC}]11;rgb:1e1e/1e1e/1e1e${ESC}\\`);
    eq(s.buffer, '');
  });

  // -- /help ---------------------------------------------------------------
  section('/help lists everything');

  await test('every command the program answers is in /help with a sentence, grouped', async () => {
    const source = readFileSync(path.join(ROOT, 'src', 'core', 'agent-commands.js'), 'utf8');
    const names = [...source.matchAll(/case '(\/[a-z]+)'/g)].map((m) => m[1]);
    ok(names.length > 25, `found only ${names.length} commands`);
    const agent = new Agent({ cwd: ROOT, ui: new Plain({ cwd: ROOT, input: Readable.from([]), output: new PassThrough() }) });
    const groups = agent.helpGroups();
    eq(groups.map(([title]) => title), ['Get started', 'While it works', 'See and undo changes', 'Models and keys', 'Projects and add-ons', 'Settings and help']);
    const text = groups.flatMap(([, rows]) => rows.map(([a, b]) => `${a} ${b}`)).join('\n');
    for (const name of names) ok(text.includes(name) || text.includes(name.replace(/s$/, '')), `${name} is not in /help`);
    for (const word of ['skills', 'agents', 'hooks', 'plugins', 'MCP', '@', '-p', '--resume', 'ucode -c']) ok(text.includes(word), `/help never mentions ${word}`);
    for (const [, rows] of groups) for (const [a, b] of rows) ok(a === '' || b.length > 8, `${a} has no sentence`);
    const palette = agent.paletteList();
    ok(palette.find((c) => c.name === '/diff')?.what.includes('line by line'), 'typing / shows the same sentence');
  });

  await test('/help shows each group and @ is explained', async () => {
    const sink = new PassThrough();
    let printed = '';
    sink.on('data', (d) => { printed += d; });
    const agent = new Agent({ cwd: ROOT, ui: new Plain({ cwd: ROOT, input: Readable.from([]), output: sink }) });
    agent.cmdHelp();
    const text = bare(printed);
    ok(text.includes('See and undo changes') && text.includes('Settings and help'), text);
    ok(/@ +type @ and part of a file name/.test(text), 'the @ line');
  });

  // -- ucode -p ------------------------------------------------------------
  section('ucode -p');

  await test('an option that does not exist is an error with a hint, not ignored', () => {
    ok(/does not know the option --modle - did you mean --model\?/.test(parseArgs(['-p', 'x', '--modle', 'a']).problem));
    ok(parseArgs(['-p', 'x', '--output-format', 'xml']).problem.includes('text, json, stream-json'));
    ok(parseArgs(['-p', 'x', '--max-steps', 'many']).problem.includes('whole number'));
    ok(parseArgs(['--model', 'x']).problem.includes('-p'), 'a one-shot option without -p');
    ok(parseArgs(['-c', '--resume', 'abc']).problem.includes('either'));
    const good = parseArgs(['-p', 'do it', '--output-format', 'stream-json', '--model', 'm', '--max-steps', '5', '-y', '--resume', 'id1']);
    eq([good.problem, good.print, good.format, good.model, good.maxSteps, good.yes, good.resume], [undefined, 'do it', 'stream-json', 'm', 5, true, 'id1']);
    eq(parseArgs(['--json', '-p', 'x']).format, 'json', '--json still works');
  });

  await test('the exit code says how the run ended: 0 done, 1 failed, 3 limit or busy, 130 stopped', () => {
    eq(exitCodeFor({}), 0);
    eq(exitCodeFor({ error: { kind: 'bad_key' } }), 1);
    eq(exitCodeFor({ error: { kind: 'rate_limit' } }), 3);
    eq(exitCodeFor({ error: { kind: 'server' } }), 3, 'a busy service');
    eq(exitCodeFor({ error: { kind: 'unknown', detail: { daily: true } } }), 3, 'the daily limit');
    eq(exitCodeFor({ error: { kind: 'step_limit' } }), 3);
    eq(exitCodeFor({ agent: { checksFailed: { problems: ['a.js does not parse'] } } }), 1, 'the checks still fail');
    eq(exitCodeFor({ stopped: true, error: { kind: 'aborted' } }), 130);
  });

  await test('stream-json is one event per line (start, tool, answer, end) and stdout holds nothing else', async () => {
    const p = await project({ 'a.txt': 'x' });
    const ai = await startStub([{ calls: [['read_file', { path: 'a.txt' }]] }, { text: 'It holds x.' }]);
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'what is in a.txt', args: ['--output-format', 'stream-json'] });
      eq(r.code, 0, r.stderr);
      const events = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
      eq(events.map((e) => e.type), ['start', 'tool', 'answer', 'end']);
      eq(events.at(-2).text, 'It holds x.');
      eq([events.at(-1).ok, events.at(-1).code], [true, 0]);
    } finally { await ai.close(); await p.remove(); }
  });

  await test('--json still prints one object, and text prints only the answer', async () => {
    const p = await project();
    const ai = await startStub(() => ({ text: 'Hello.' }));
    try {
      const j = await runUcode({ ...p, url: ai.url, prompt: 'hi', args: ['--json'] });
      eq([j.json?.ok, j.json?.answer, j.json?.code], [true, 'Hello.', 0]);
      const t = await runUcode({ ...p, url: ai.url, prompt: 'hi' });
      eq(t.stdout, 'Hello.\n');
    } finally { await ai.close(); await p.remove(); }
  });

  await test('text piped in is added to the task', async () => {
    const p = await project();
    const ai = await startStub([{ text: 'Looks fine.' }]);
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'review this', input: '- old\n+ new\n' });
      eq(r.code, 0, r.stderr);
      eq(ai.requests[0].messages.at(-1).content, 'review this\n\n- old\n+ new');
    } finally { await ai.close(); await p.remove(); }
  });

  await test('--continue picks the last conversation up; a wrong --resume id is a usage error', async () => {
    const p = await project();
    const ai = await startStub([{ text: 'first answer' }, { text: 'second answer' }]);
    try {
      await runUcode({ ...p, url: ai.url, prompt: 'remember the word kiwi' });
      const r = await runUcode({ ...p, url: ai.url, prompt: 'what word?', args: ['--continue'] });
      eq(r.stdout, 'second answer\n');
      ok(ai.requests.at(-1).messages.some((m) => String(m.content).includes('kiwi')), 'the earlier message came along');
      const bad = await runUcode({ ...p, url: ai.url, prompt: 'x', args: ['--resume', 'no-such-id'] });
      eq(bad.code, 2);
    } finally { await ai.close(); await p.remove(); }
  });

  await test('--max-steps stops a model that never finishes, with exit code 3', async () => {
    const p = await project({ 'a.txt': 'x' });
    const ai = await startStub(() => ({ calls: [['list_dir', { path: '.' }]] }));
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'loop forever', args: ['--max-steps', '3'] });
      eq(r.code, 3, r.stderr);
      eq(ai.requests.length, 3);
    } finally { await ai.close(); await p.remove(); }
  });

  await test('with no keyboard the daily limit is the answer, not a wait of hours', async () => {
    const started = Date.now();
    const waited = await Agent.prototype.waitForReset.call({ ui: { noKeyboard: true } }, { detail: { daily: true, resetAt: Date.now() + 6 * 3600_000 } });
    eq(waited, false);
    ok(Date.now() - started < 500, 'it came back at once');
  });

  await test('/permissions and every other command that asks, with input piped in, answer instead of crashing', async () => {
    const p = await project();
    const ai = await startStub(() => ({ text: 'ok' }));
    try {
      for (const [input, wanted] of [['/permissions\n', /Permissions/], ['/key\n', /needs a terminal you can type in|your own server/], ['/agent\n', /needs a terminal you can type in/], ['/mcp\n', /MCP servers/]]) {
        const r = await runUcode({ ...p, url: ai.url, input, timeout: 30000 });
        const text = r.stdout + r.stderr;
        ok(wanted.test(bare(text)), `${input.trim()}: ${text.slice(-300)}`);
        ok(!/readline was closed|Something broke inside ucode|is not a function/.test(text), `${input.trim()} crashed: ${text.slice(-300)}`);
        eq(r.code, 0, input);
      }
    } finally { await ai.close(); await p.remove(); }
  });

  // -- stopping and closing ------------------------------------------------
  section('stopping and closing');

  await test('Esc stops a running command at once and the turn ends within a second', async () => {
    await inProcess({ 'a.txt': 'x' }, [{ calls: [['run_command', { command: 'node -e "setTimeout(()=>{},30000)"' }]] }, { text: 'done' }], async ({ p }) => {
      const ui = quiet(p.cwd);
      const agent = new Agent({ cwd: p.cwd, ui });
      await agent.bootstrap();
      let esc = 0;
      const timer = setInterval(() => { if (agent.abort && !esc && Date.now() - started > 2500) { esc = Date.now(); agent.abort.abort(); } }, 50);
      const started = Date.now();
      await agent.turn('run the long command');
      clearInterval(timer);
      ok(esc, 'the command was still running when Esc was pressed');
      ok(Date.now() - esc < 1000, `the turn took ${Date.now() - esc} ms to end after Esc`);
    });
  });

  const closing = async (how) => {
    const p = await project();
    const script = `
      import { Readable } from 'node:stream';
      const { Agent } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/core/loop.js')).href)});
      const { Plain } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/ui/plain.js')).href)});
      const ui = new Plain({ cwd: process.cwd(), input: Readable.from([]), output: process.stderr });
      const agent = new Agent({ cwd: process.cwd(), ui });
      await agent.bootstrap();
      agent.push({ role: 'user', content: 'hello there' });
      agent.session.title = 'saved on hangup';
      agent.installSignals();
      setTimeout(() => { const how = ${JSON.stringify(how)}; if (how === 'throw') throw new Error('boom'); process.emit(how); }, 30);
      setTimeout(() => process.exit(99), 8000);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: p.cwd, env: { ...process.env, HOME: p.home, USERPROFILE: p.home }, windowsHide: true,
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    const sessions = path.join(p.home, '.ucode', 'sessions');
    const saved = existsSync(sessions) ? readdirSync(sessions).length : 0;
    await p.remove();
    return { code, saved, err };
  };

  await test('a closed terminal or a kill saves the conversation and exits with the signal\'s code', async () => {
    for (const [how, code] of [['SIGHUP', 129], ['SIGTERM', 143], ['SIGBREAK', 149]]) {
      const r = await closing(how);
      eq(r.code, code, `${how}: ${r.err.slice(-200)}`);
      ok(r.saved > 0, `${how}: the conversation was not saved`);
    }
  });

  await test('a crash says so, how to come back, and still exits', async () => {
    const r = await closing('throw');
    eq(r.code, 1);
    ok(/ucode -c picks this up again/.test(r.err), r.err.slice(-300));
  });

  // -- helpers -------------------------------------------------------------
  section('helpers that work at the same time');

  await test('a helper that throws still reports the files it had touched', async () => {
    const { methods } = await import('../../src/core/agent-workers.js');
    const fakeAgent = {
      async workerLoop(task, index, touched) { touched.add('a.js'); throw new Error('the model went away'); },
    };
    const r = await methods.runWorker.call(fakeAgent, { name: 'one', instructions: 'x' }, 0);
    eq(r.touched, ['a.js']);
    ok(/Failed: the model went away/.test(r.summary), r.summary);
  });

  await test('a helper stuck on one failing step is stopped and says so; nothing is switched', async () => {
    const p = await project({ 'a.txt': 'x' });
    const isWorker = (req) => String(req.messages[0].content).startsWith('You are a ucode worker');
    let lead = 0;
    const ai = await startStub((req) => {
      if (isWorker(req)) return { calls: [['edit_file', { path: 'a.txt', old_string: 'zzz', new_string: 'yyy' }]] };
      return ++lead === 1 ? { calls: [['delegate', { tasks: [{ name: 'one', instructions: 'edit a.txt' }] }]] } : { text: 'Doing it myself.' };
    });
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'use a helper on a.txt', env: { UCODE_CONTEXT: '200000' }, timeout: 60000 });
      eq(r.code, 0, r.stderr);
      const result = ai.requests.at(-1).messages.filter((m) => m.role === 'tool').at(-1).content;
      ok(/Stopped: it kept repeating a step that fails/.test(result), result);
      ok(/Files changed: none/.test(result), `a refused edit is not a changed file: ${result}`);
      ok(ai.requests.filter(isWorker).length < 10, 'it did not run to its step limit');
    } finally { await ai.close(); await p.remove(); }
  });
}
