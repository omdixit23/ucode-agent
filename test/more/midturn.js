// Brought over from opencode: both ends of long output, messages that join a turn, cut-off calls.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Screen } from '../../src/ui/screen.js';
import { Agent } from '../../src/core/loop.js';
import { readCall } from '../../src/core/provider.js';
import { ends, getRoot, setRoot } from '../../src/tools/shared.js';
import { runCommand } from '../../src/tools/shell.js';

export default async function ({ test, section, ok, eq, tmp }) {
  section('from opencode');

  await test('both ends of a long output are kept, and a short one is left alone', () => {
    eq(ends('short', 100), 'short');
    const out = ends(`START${'x'.repeat(5000)}END`, 100, 'a.log');
    ok(out.startsWith('START') && out.endsWith('END'), out);
    ok(/left out; all of it is in a\.log/.test(out), out);
  });

  await test('a command that prints too much still shows how it ended, with all of it in a file', async () => {
    const was = getRoot();
    const dir = path.join(tmp, 'longout');
    await fs.mkdir(dir, { recursive: true });
    setRoot(dir);
    try {
      await fs.writeFile(path.join(dir, 'long.js'), "for (let i = 0; i < 20000; i++) console.log('line ' + i);\nconsole.error('THE ERROR');\nprocess.exitCode = 3;\n");
      const out = await runCommand({ command: 'node long.js' });
      eq(out.exitCode, 3);
      ok(out.content.includes('exit code: 3') && out.content.includes('line 0'), 'the start');
      ok(out.content.includes('THE ERROR'), 'and the end');
      ok(out.content.length <= 12_200, String(out.content.length));
      const file = /all of it is in (\S+\.log)/.exec(out.content)?.[1];
      ok(file, out.content.slice(3000, 4200));
      const whole = await fs.readFile(path.join(dir, file), 'utf8');
      ok(whole.includes('line 10000') && whole.includes('THE ERROR'), 'the file has the middle too');
    } finally {
      setRoot(was);
    }
  });

  await test('a message sent mid-turn joins it; a command and what follows wait', () => {
    const take = (queue, attachments = []) => {
      const ui = { queue: [...queue], attachments };
      return [Screen.prototype.takeQueued.call(ui), ui.queue];
    };
    eq(take(['make it blue', ' ', 'and bigger']), [['make it blue', 'and bigger'], []]);
    eq(take(['make it blue', '/new', 'a quiz app']), [['make it blue'], ['/new', 'a quiz app']]);
    eq(take(['look at this'], ['a.png']), [[], ['look at this']], 'a message with files is a turn of its own');
    eq(take([]), [[], []]);
  });

  await test('a call cut off at the length limit is told to be smaller, not that its JSON is wrong', async () => {
    const raw = '{"path":"a.js","content":"half';
    const call = readCall({ id: '1', name: 'write_file', raw, cutOff: true });
    const err = await Agent.prototype.dispatch.call({}, call, new Set(['write_file'])).then(() => null, (e) => e);
    ok(/length limit/.test(err.failed) && /smaller calls/.test(err.fix), `${err.failed} ${err.fix}`);
    ok(!readCall({ id: '1', name: 'write_file', raw: '{"path":"a.js","content":"whole"}', cutOff: true }).cutOff, 'one that had finished runs');
  });
}
