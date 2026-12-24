/** What the beginner critic found: resizing, stray words, unknown test scripts, look words, leftovers. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters as bare } from 'node:util';
import { parseArgs } from '../../ucode.js';
import { WANTS_LOOK } from '../../src/core/agent-tools.js';
import { relatedCommandFor, testRunnerFor } from '../../src/core/tests.js';
import { createApp } from '../../src/tools/scaffold.js';
import { setRoot } from '../../src/tools/shared.js';
import { Screen } from '../../src/ui/screen.js';

export default async function ({ test, eq, ok, section }) {
  section('the first ten minutes');

  await test('a narrower window wraps the answers already on screen, and a wider one joins them again', () => {
    const output = { columns: 100, rows: 30, write() {}, on() {}, off() {} };
    const screen = new Screen({ cwd: process.cwd(), input: { on() {}, off() {} }, output });
    screen.cols = 100; screen.rows = 30;
    const words = 'Here is a fairly long answer for a beginner to read so that it must wrap in any narrow terminal window you might use.';
    screen.userMessage('hello');
    screen.assistant(words);
    screen.write(`  ${words}`);
    const flat = () => bare(screen.lines.join(' ')).replace(/\s+/g, ' ');
    const wide = screen.lines.length;
    for (const cols of [50, 24, 100]) {
      screen.cols = cols;
      screen.reflow();
      eq(flat().split('might use.').length - 1, 2, `both whole at ${cols}`);
      ok(screen.lines.every((l) => bare(l).length <= screen.width()), `nothing wider than the window at ${cols}`);
    }
    eq(screen.lines.length, wide, 'and back as it was');
  });

  await test('words after ucode are the first message; a lone unknown word is a mistake', () => {
    eq(parseArgs(['make me a to-do app']).first, 'make me a to-do app');
    eq(parseArgs(['make', 'me', 'a', 'quiz']).first, 'make me a quiz');
    ok(/no command "dcotor"/.test(parseArgs(['dcotor']).problem));
    eq(parseArgs(['help']).help, true);
    eq(parseArgs(['-p', 'x']).first, undefined);
    eq(parseArgs(['-p', 'x']).problem, undefined);
    ok(/no folder/.test(parseArgs(['-C', path.join(os.tmpdir(), 'ucode-not-here')]).problem));
  });

  await test('only a request about ucode or the terminal\'s look offers the look tools', () => {
    for (const s of ['make ucode orange and my terminal navy', 'turn the terminal a bit darker', 'set my terminal to a dark blue', 'change your background to red']) ok(WANTS_LOOK.test(s), s);
    for (const s of ['make my terminal snake game use bright colours', 'make this terminal app faster', 'change my terminal todo app to save to a file',
      'make ucode.js shorter', 'turn the terminal into a progress bar', 'make this window resizable', 'your background job fails']) ok(!WANTS_LOOK.test(s), s);
  });

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ucode-beginner-'));

  await test('a project tested by a plain script is tested with npm test', async () => {
    const say = (test) => fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test } }));
    await say('node test.js');
    eq(await testRunnerFor(dir), 'npm');
    eq(await relatedCommandFor(dir, 'npm', ['cart.js']), 'npm test --silent');
    eq(await relatedCommandFor(dir, 'npm', ['notes.md']), null);
    await say('echo "Error: no test specified" && exit 1');
    eq(await testRunnerFor(dir), null);
  });

  await test('a page with its own styles leaves no unused starter files beside it', async () => {
    const back = process.cwd();
    setRoot(dir);
    try {
      await createApp({ folder: 'one', name: 'One', files: [{ path: 'one/index.html', content: '<!doctype html><title>One</title><style>p{color:red}</style><p>hi</p>' }], install: false });
      const left = await fs.readdir(path.join(dir, 'one'));
      ok(!left.some((f) => ['styles.css', 'app.js', 'TEMPLATE.md'].includes(f)), left.join(' '));
      await createApp({ folder: 'two', name: 'Two', files: [{ path: 'two/index.html', content: '<!doctype html><link rel="stylesheet" href="styles.css"><script src="app.js"></script>' }], install: false });
      ok((await fs.readdir(path.join(dir, 'two'))).includes('styles.css'), 'a linked one stays');
    } finally { setRoot(back); }
  });

  await fs.rm(dir, { recursive: true, force: true });
}
