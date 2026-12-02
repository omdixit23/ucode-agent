// "Build it in index.html": the page lands where the user said, not in a folder the model made up.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { toNamedPage, createApp } from '../../src/tools/scaffold.js';
import { namedPage, setRequest, getRoot, setRoot } from '../../src/tools/shared.js';
import { Agent } from '../../src/core/loop.js';
import { withStaticServer } from '../../src/tools/browser.js';

export default async function ({ test, section, ok, eq, tmp }) {
  section('a page the user named');

  await test('the request names a bare page, and only a bare page', () => {
    const named = (text) => { setRequest(text); return namedPage(); };
    eq(named('Build an expense tracker in index.html (one file)'), 'index.html');
    eq(named('save it as game.htm please'), 'game.htm');
    eq(named('put it in app/index.html'), null);
    eq(named('a todo app that keeps data in localStorage'), null);
    setRequest('');
  });

  await test('a new folder holding one page comes back to the named page', () => {
    const none = () => false;
    const page = '<!doctype html><link rel="stylesheet" href="styles.css"><a href="https://x.dev">x</a>';
    eq(toNamedPage('write_file', { path: 'ledger/index.html', content: 'x' }, 'index.html', none), { path: 'index.html', content: 'x' });
    eq(toNamedPage('create_app', { folder: 'ledger', name: 'L', files: [{ path: 'ledger/index.html', content: page }, { path: 'styles.css', content: 'a{}' }] }, 'index.html', none),
      { folder: '.', name: 'L', files: [{ path: 'index.html', content: page }, { path: 'styles.css', content: 'a{}' }] });
    eq(toNamedPage('batch_write', { files: [{ path: 'ledger\\index.html', content: 'x' }] }, 'home.html', none).files[0].path, 'home.html');
  });

  await test('anything less clear-cut is left alone', () => {
    const none = () => false;
    const p = (content) => [{ path: 'a/index.html', content }];
    eq(toNamedPage('write_file', { path: 'ledger/index.html', content: 'x' }, null, none), null, 'nothing named');
    eq(toNamedPage('write_file', { path: 'index.html', content: 'x' }, 'index.html', none), null, 'already in the root');
    eq(toNamedPage('write_file', { path: 'src/index.html', content: 'x' }, 'index.html', (r) => r === 'src'), null, 'a folder that exists');
    eq(toNamedPage('batch_write', { files: p('<script src="app.js"></script>') }, 'index.html', none), null, 'links a file it does not carry');
    eq(toNamedPage('batch_write', { files: [...p('x'), { path: 'a/two.html', content: 'y' }] }, 'index.html', none), null, 'two pages');
    eq(toNamedPage('batch_write', { files: [...p('x'), { path: 'a/js/app.js', content: 'y' }] }, 'index.html', none), null, 'nested');
    eq(toNamedPage('batch_write', { files: [...p('<link href="styles.css">'), { path: 'a/styles.css', content: 'y' }] }, 'index.html', (r) => r === 'styles.css'), null, 'would land on a file already there');
  });

  await test('create_app in the root writes just the page when the user named it', async () => {
    const was = getRoot();
    const dir = path.join(tmp, 'named');
    await fs.mkdir(dir, { recursive: true });
    setRoot(dir);
    try {
      setRequest('Build a timer in index.html');
      await createApp({ folder: '.', name: 'Timer', files: [{ path: 'index.html', content: '<!doctype html><title>t</title>' }] });
      eq(await fs.readdir(dir), ['index.html']);
      setRequest('Build a timer');
      let refused = false;
      await createApp({ folder: '.', files: [{ path: 'index.html', content: 'x' }] }).catch(() => { refused = true; });
      ok(refused, 'with no page named, the root is still refused');
      setRequest('fix the bug in index.html');
      refused = false;
      await createApp({ folder: '.', files: [{ path: 'index.html', content: 'x' }, { path: 'src/app.js', content: 'y' }] }).catch(() => { refused = true; });
      ok(refused, 'and so is a whole project poured into the root');

      // The loop never aims a write at a page that is already there.
      const agent = new Agent({ cwd: dir });
      setRequest('make another app like the one in index.html');
      const call = { name: 'write_file', args: { path: 'ledger/index.html', content: 'new' } };
      agent.aimAtNamedPage(call);
      eq(call.args.path, 'ledger/index.html');
      setRequest('build a clock in clock.html');
      agent.aimAtNamedPage(call);
      eq(call.args.path, 'clock.html');
    } finally {
      setRequest('');
      setRoot(was);
    }
  });

  await test('the look opens the named page when there is no index.html', async () => {
    const dir = path.join(tmp, 'look-named');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'timer.html'), '<p>timer</p>');
    const home = (u) => fetch(`${u}/`).then((r) => r.text());
    eq(await withStaticServer(dir, home), '<p>timer</p>');
    await fs.writeFile(path.join(dir, 'index.html'), '<p>index</p>');
    eq(await withStaticServer(dir, home), '<p>index</p>');
  });
}
