// The data lane: ucode never loses the user's work. Undo that takes back only what ucode
// changed, snapshots that survive odd names and big folders, files that keep their encoding,
// searches that cannot freeze, sessions that resume.
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Snapshots, MAX_FILE_BYTES } from '../../src/core/snapshot.js';
import { describeUndo } from '../../src/core/undo.js';
import { setRoot } from '../../src/tools/shared.js';
import { readFile, editFile, editFiles, writeFile, batchWrite } from '../../src/tools/files.js';
import { createApp } from '../../src/tools/scaffold.js';
import { grep, glob } from '../../src/tools/search.js';
import { repairCalls, save, load, list, sessionFile, newSession } from '../../src/core/history.js';
import { renameSymbol, renameIn } from '../../src/tools/rename.js';
import { beginTurn, undoTurn } from '../../src/core/undo.js';
import { webSearch } from '../../src/tools/web.js';

export default async function ({ test, section, ok, eq, throws, tmp, sandbox }) {
  const hasGit = spawnSync('git', ['--version']).status === 0;
  const text = (p) => fs.readFile(p, 'utf8');
  const has = (p) => fs.access(p).then(() => true, () => false);
  let n = 0;
  /** A project folder with these files, and a Snapshots for it with a store of its own. */
  const make = async (files = {}, opts = {}) => {
    const dir = path.join(tmp, `data-${++n}`);
    await fs.mkdir(dir, { recursive: true });
    for (const [rel, body] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), body);
    }
    const home = path.join(tmp, `data-store-${n}`);
    return { dir, home, snaps: new Snapshots(dir, { home, ...opts }), p: (rel) => path.join(dir, rel) };
  };
  const skipIf = (name, skip, fn) => test(name, skip ? () => {} : fn);
  const on = async (fn) => {
    const was = process.env.UCODE_SNAPSHOTS;
    delete process.env.UCODE_SNAPSHOTS;
    try { return await fn(); } finally { process.env.UCODE_SNAPSHOTS = was; }
  };
  /** One turn: before, what the turn does, after. */
  const turn = async (s, change) => {
    const id = await s.snaps.take('before');
    await change();
    return { id, after: await s.snaps.take('after'), input: 'a turn' };
  };

  if (!hasGit) { section('data (git is missing: snapshot tests skipped)'); return; }

  section('undo takes back only what ucode changed');

  await test('your own later edits and new files stay; the turn\'s changes go', () => on(async () => {
    const s = await make({ 'a.txt': 'one', 'mine.txt': 'x' });
    const t = await turn(s, async () => { await fs.writeFile(s.p('a.txt'), 'two'); await fs.writeFile(s.p('c.txt'), 'by ucode'); });
    await fs.writeFile(s.p('mine.txt'), 'x2'); // the user, afterwards
    await fs.writeFile(s.p('u.txt'), 'made by the user');
    const out = await s.snaps.revertTurns([t]);
    eq(out.failed, []);
    eq(out.restored, ['a.txt']);
    eq(out.removed, ['c.txt']);
    eq(await text(s.p('a.txt')), 'one');
    ok(!(await has(s.p('c.txt'))), 'the file ucode made is gone');
    eq(await text(s.p('mine.txt')), 'x2', 'the user\'s edit is kept');
    eq(await text(s.p('u.txt')), 'made by the user', 'the user\'s new file is kept');
  }));

  await test('a file you edited elsewhere is mixed in; the same spot is kept and named', () => on(async () => {
    const lines = (f) => Array.from({ length: 12 }, (_, i) => f(i + 1)).join('\n');
    const base = lines((i) => `line ${i}`);
    const s = await make({ 'm.txt': base, 'k.txt': base });
    const t = await turn(s, async () => {
      for (const f of ['m.txt', 'k.txt']) await fs.writeFile(s.p(f), base.replace('line 2', 'ucode 2'));
    });
    await fs.writeFile(s.p('m.txt'), base.replace('line 2', 'ucode 2').replace('line 11', 'MINE 11'));
    await fs.writeFile(s.p('k.txt'), base.replace('line 2', 'MINE 2'));
    const out = await s.snaps.revertTurns([t]);
    eq(out.merged, ['m.txt']);
    eq(await text(s.p('m.txt')), base.replace('line 11', 'MINE 11'), 'ucode\'s change is taken back, yours stays');
    eq(out.kept, ['k.txt']);
    eq(await text(s.p('k.txt')), base.replace('line 2', 'MINE 2'), 'a clash leaves your file as it is');
    const said = describeUndo(out).join(' | ');
    ok(/k\.txt/.test(said) && /changed them after ucode/.test(said), said);
  }));

  await test('a file you deleted stays deleted; one you changed that ucode removed is kept', () => on(async () => {
    const s = await make({ 'a.txt': 'a', 'b.txt': 'b' });
    const t = await turn(s, async () => { await fs.writeFile(s.p('a.txt'), 'a2'); await fs.rm(s.p('b.txt')); });
    await fs.rm(s.p('a.txt'));
    await fs.writeFile(s.p('b.txt'), 'my own b');
    const out = await s.snaps.revertTurns([t]);
    eq(out.kept.sort(), ['a.txt', 'b.txt']);
    ok(!(await has(s.p('a.txt'))));
    eq(await text(s.p('b.txt')), 'my own b');
  }));

  await test('redo brings the turn back the same way, and leaves your files alone', () => on(async () => {
    const s = await make({ 'a.txt': 'one', 'mine.txt': 'x' });
    const t = await turn(s, async () => { await fs.writeFile(s.p('a.txt'), 'two'); await fs.writeFile(s.p('c.txt'), 'new'); });
    await s.snaps.revertTurns([t]);
    await fs.writeFile(s.p('mine.txt'), 'x3');
    const out = await s.snaps.revertTurns([t], { redo: true });
    eq(out.failed, []);
    eq(await text(s.p('a.txt')), 'two');
    eq(await text(s.p('c.txt')), 'new');
    eq(await text(s.p('mine.txt')), 'x3');
  }));

  await test('two turns are taken back one at a time, newest first, with your edit between them kept', () => on(async () => {
    const s = await make({ 'a.txt': 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n' });
    const t1 = await turn(s, async () => fs.writeFile(s.p('a.txt'), 'l1\nT1\nl3\nl4\nl5\nl6\nl7\nl8\n'));
    await fs.writeFile(s.p('a.txt'), 'l1\nT1\nl3\nl4\nl5\nl6\nl7\nmine\n');
    const t2 = await turn(s, async () => fs.writeFile(s.p('a.txt'), 'l1\nT1\nl3\nT2\nl5\nl6\nl7\nmine\n'));
    const out = await s.snaps.revertTurns([t1, t2]);
    eq(out.failed, []);
    eq(await text(s.p('a.txt')), 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nmine\n');
  }));

  await test('a turn with no copy of what it left is refused for its files, not guessed', () => on(async () => {
    const s = await make({ 'a.txt': 'one' });
    const id = await s.snaps.take('before');
    await fs.writeFile(s.p('a.txt'), 'two');
    const out = await s.snaps.revertTurns([{ id, input: 'x' }]);
    eq(out.restored, []);
    eq(await text(s.p('a.txt')), 'two');
    ok(out.failed.length === 1);
  }));

  section('snapshots on real folders');

  await test('accented, spaced and odd names are saved and put back', () => on(async () => {
    const names = ['é ü (q).txt', 'naïve résumé.txt', 'a#b\'c.txt', 'dir é/inner ö.txt', '日本語.txt'];
    const s = await make(Object.fromEntries(names.map((f) => [f, `was ${f}`])));
    const t = await turn(s, async () => { for (const f of names) await fs.writeFile(s.p(f), 'changed'); await fs.writeFile(s.p('ñew file.txt'), 'x'); });
    const out = await s.snaps.revertTurns([t]);
    eq(out.failed, []);
    eq(out.restored.length, names.length);
    for (const f of names) eq(await text(s.p(f)), `was ${f}`);
    ok(!(await has(s.p('ñew file.txt'))));
  }));

  await test('nested repositories, with and without a commit, are saved too', () => on(async () => {
    const s = await make({ 'top.txt': 't', 'withcommit/a.txt': 'a', 'nocommit/b.txt': 'b' });
    const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd });
    git(s.p('withcommit'), 'init', '-q'); git(s.p('withcommit'), 'add', '.'); git(s.p('withcommit'), 'commit', '-qm', 'one');
    git(s.p('nocommit'), 'init', '-q');
    const t = await turn(s, async () => { await fs.writeFile(s.p('withcommit/a.txt'), 'a2'); await fs.writeFile(s.p('nocommit/b.txt'), 'b2'); });
    const names = await s.snaps.files(Date.now() + 30_000);
    ok(names.includes('withcommit/a.txt') && names.includes('nocommit/b.txt'), names.join(','));
    ok(!names.some((f) => f.includes('/.git/')), 'the nested repositories\' own files are not copied');
    const out = await s.snaps.revertTurns([t]);
    eq(out.failed, []);
    eq(await text(s.p('withcommit/a.txt')), 'a');
    eq(await text(s.p('nocommit/b.txt')), 'b');
  }));

  await test('the project\'s own git index, stash and refs are never touched', () => on(async () => {
    const s = await make({ 'a.txt': 'a' });
    const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: s.dir, encoding: 'utf8' });
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'one');
    await fs.writeFile(s.p('a.txt'), 'a2'); await fs.writeFile(s.p('new.txt'), 'n');
    const before = { index: await fs.readFile(s.p('.git/index')), status: git('status', '--porcelain').stdout, refs: git('for-each-ref').stdout };
    await s.snaps.take('x'); await s.snaps.take('y');
    ok(before.index.equals(await fs.readFile(s.p('.git/index'))), 'index unchanged');
    eq(git('status', '--porcelain').stdout, before.status);
    eq(git('for-each-ref').stdout, before.refs);
  }));

  await test('two ucodes in one folder do not wait on each other\'s lock', () => on(async () => {
    const a = await make({ 'a.txt': 'a' });
    const b = { snaps: new Snapshots(a.dir, { home: a.home }) };
    const [x, y] = await Promise.all([a.snaps.take('one'), b.snaps.take('two')]);
    ok(x && y, 'both took a snapshot');
    ok(a.snaps.index !== b.snaps.index, 'each has its own index file');
  }));

  await test('a file over the size limit is left out and named, not copied', () => on(async () => {
    const s = await make({ 'small.txt': 's' });
    const big = Buffer.alloc(MAX_FILE_BYTES + 1024, 1);
    await fs.writeFile(s.p('huge.bin'), big);
    const t = await turn(s, async () => fs.writeFile(s.p('small.txt'), 'changed'));
    eq(s.snaps.big, ['huge.bin']);
    const out = await s.snaps.revertTurns([t]);
    eq(out.restored, ['small.txt']);
    ok((await fs.stat(s.p('huge.bin'))).size === big.length, 'the big file was not touched');
  }));

  await test('old snapshots are dropped past the limit and the newest still works', () => on(async () => {
    const s = await make({ 'a.txt': 'a0' }, { keep: 3 });
    let last;
    for (let i = 1; i <= 7; i++) { await fs.writeFile(s.p('a.txt'), `a${i}`); last = await s.snaps.take(`s${i}`); }
    const dropped = await s.snaps.prune();
    eq(dropped, 4);
    const refs = (await s.snaps.git(['for-each-ref', 'refs/ucode'])).out.trim().split('\n');
    eq(refs.length, 3);
    await fs.writeFile(s.p('a.txt'), 'later');
    eq((await s.snaps.restore(last)).failed, []);
    eq(await text(s.p('a.txt')), 'a7');
  }));

  await test('more than 3,000 files still get snapshots, and a later one is cheap', () => on(async () => {
    const s = await make();
    await fs.mkdir(s.p('src'), { recursive: true });
    const batch = [];
    for (let i = 0; i < 3300; i++) batch.push(fs.writeFile(s.p(`src/f${i}.js`), `export const n = ${i};\n`));
    await Promise.all(batch);
    const t0 = Date.now();
    const first = await s.snaps.take('first');
    const firstMs = Date.now() - t0;
    ok(first, `snapshot taken (why off: ${s.snaps.why})`);
    await fs.writeFile(s.p('src/f7.js'), 'changed');
    const t1 = Date.now();
    const second = await s.snaps.take('second');
    ok(second && Date.now() - t1 < Math.max(firstMs, 4000), `second took ${Date.now() - t1} ms, first ${firstMs} ms`);
    eq((await s.snaps.diff(first, second)).map((c) => c.file), ['src/f7.js']);
  }));

  await test('when copies cannot be kept it says why, in plain words', async () => {
    const was = process.env.UCODE_SNAPSHOTS;
    process.env.UCODE_SNAPSHOTS = '0';
    try {
      const s = await make({ 'a.txt': 'a' });
      eq(await s.snaps.take('x'), null);
      ok(/switched off/.test(s.snaps.why), s.snaps.why);
    } finally { process.env.UCODE_SNAPSHOTS = was; }
  });

  await test('a whole home folder or drive is refused with a reason', () => on(async () => {
    const os = await import('node:os');
    const s = { snaps: new Snapshots(os.homedir(), { home: path.join(tmp, 'data-store-home') }) };
    eq(await s.snaps.take('x'), null);
    ok(/home folder/.test(s.snaps.why), s.snaps.why);
  }));

  // ---------------------------------------------------------------------------
  // Files keep their bytes
  // ---------------------------------------------------------------------------

  /** A folder the file tools work in, with these files. */
  const work = async (files) => {
    const w = await make(Object.fromEntries(Object.entries(files).filter(([, v]) => typeof v === 'string')));
    for (const [rel, body] of Object.entries(files)) if (typeof body !== 'string') await fs.writeFile(w.p(rel), body);
    setRoot(w.dir);
    return w;
  };
  const inside = async (files, fn) => { const w = await work(files); try { return await fn(w); } finally { setRoot(sandbox); } };

  section('files keep their encoding');

  await test('a Latin-1 file keeps its accents and every other byte when it is edited', () => inside({ 'menu.txt': Buffer.from('caf\xe9 au lait\r\nth\xe9 vert\r\n', 'latin1') }, async (w) => {
    await editFile({ path: 'menu.txt', old_string: 'au lait', new_string: 'noir' });
    eq(await fs.readFile(w.p('menu.txt')), Buffer.from('caf\xe9 noir\r\nth\xe9 vert\r\n', 'latin1'));
    const shown = (await readFile({ path: 'menu.txt' })).content;
    ok(shown.includes('café noir') && !shown.includes('\ufffd'), shown);
  }));

  await test('a character the file cannot hold is refused and nothing is written', () => inside({ 'menu.txt': Buffer.from('caf\xe9\n', 'latin1') }, async (w) => {
    const err = await editFile({ path: 'menu.txt', old_string: 'caf\xe9', new_string: 'カフェ' }).then(() => null, (e) => e);
    ok(err && /cannot hold/.test(err.failed ?? err.message), String(err?.failed ?? err));
    eq(await fs.readFile(w.p('menu.txt')), Buffer.from('caf\xe9\n', 'latin1'));
  }));

  await test('UTF-16 text is read and written as UTF-16, with its mark', () => inside({
    'w.txt': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello world\r\nline two\r\n', 'utf16le')]),
  }, async (w) => {
    await editFile({ path: 'w.txt', old_string: 'line two', new_string: 'line 2' });
    eq(await fs.readFile(w.p('w.txt')), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello world\r\nline 2\r\n', 'utf16le')]));
  }));

  await test('a UTF-8 mark, CRLF and a missing final newline all survive a whole-file write', () => inside({
    'a.txt': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('one\r\ntwo', 'utf8')]),
  }, async (w) => {
    await writeFile({ path: 'a.txt', content: 'one\nthree' });
    eq(await fs.readFile(w.p('a.txt')), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('one\r\nthree', 'utf8')]));
  }));

  await test('a binary file is refused in plain words, not read as text', () => inside({ 'x.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13, 0xff, 0xfe, 0]) }, async () => {
    const err = await readFile({ path: 'x.png' }).then(() => null, (e) => e);
    ok(err && /binary/.test(err.failed ?? ''), String(err?.failed ?? err));
    const err2 = await editFile({ path: 'x.png', old_string: 'a', new_string: 'b' }).then(() => null, (e) => e);
    ok(err2 && /binary/.test(err2.failed ?? ''));
  }));

  await skipIf('an edit keeps the file\'s mode', process.platform === 'win32', () => inside({ 'run.sh': '#!/bin/sh\necho a\n' }, async (w) => {
    await fs.chmod(w.p('run.sh'), 0o755);
    await editFile({ path: 'run.sh', old_string: 'echo a', new_string: 'echo b' });
    eq((await fs.stat(w.p('run.sh'))).mode & 0o777, 0o755);
  }));

  await test('a re-indented edit in a tab file comes out in tabs, even from a model that wrote spaces', () => inside({
    'a.go': 'func f() {\n\tif x {\n\t\treturn 1\n\t}\n}\n',
  }, async (w) => {
    await editFile({ path: 'a.go', old_string: '    if x {\n        return 1\n    }', new_string: '    if x {\n        y := 2\n        return y\n    }' });
    eq(await text(w.p('a.go')), 'func f() {\n\tif x {\n\t\ty := 2\n\t\treturn y\n\t}\n}\n');
  }));

  section('editing several files is all or nothing');

  await test('one edit that does not match leaves every file as it was', () => inside({ 'a.js': 'let a = 1;\n', 'b.js': 'let b = 1;\n' }, async (w) => {
    const err = await editFiles({ files: [
      { path: 'a.js', edits: [{ old_string: 'a = 1', new_string: 'a = 2' }] },
      { path: 'b.js', edits: [{ old_string: 'nope', new_string: 'x' }] },
    ] }).then(() => null, (e) => e);
    ok(err, 'refused');
    eq(await text(w.p('a.js')), 'let a = 1;\n');
  }));

  await skipIf('a write that fails half way puts the earlier files back', process.platform === 'win32' ? false : process.getuid?.() === 0, () => inside({ 'a.js': 'let a = 1;\n', 'b.js': 'let b = 1;\n' }, async (w) => {
    await fs.chmod(w.p('b.js'), 0o444);
    try {
      const err = await editFiles({ files: [
        { path: 'a.js', edits: [{ old_string: 'a = 1', new_string: 'a = 2' }] },
        { path: 'b.js', edits: [{ old_string: 'b = 1', new_string: 'b = 2' }] },
      ] }).then(() => null, (e) => e);
      ok(err, 'the write to the locked file failed');
      eq(await text(w.p('a.js')), 'let a = 1;\n', 'the first file was put back');
      ok(/put back|nothing changed/.test(err.failed ?? ''), err.failed);
    } finally { await fs.chmod(w.p('b.js'), 0o644); }
  }));

  await skipIf('the same file twice in different letter case is one file on Windows and macOS', !['win32', 'darwin'].includes(process.platform), () => inside({ 'App.js': 'let a = 1;\n' }, async () => {
    const err = await editFiles({ files: [
      { path: 'App.js', edits: [{ old_string: 'a = 1', new_string: 'a = 2' }] },
      { path: 'app.js', edits: [{ old_string: 'a = 2', new_string: 'a = 3' }] },
    ] }).then(() => null, (e) => e);
    ok(err && /twice/.test(err.failed ?? ''), String(err?.failed ?? err));
  }));

  section('rename_symbol');

  /** The project's own TypeScript, which rename_symbol uses when the project has it. */
  const typed = async (w) => {
    await fs.mkdir(w.p('node_modules'), { recursive: true });
    await fs.symlink(path.resolve('node_modules', 'typescript'), w.p('node_modules/typescript'), 'junction');
  };

  await test('a rename is part of the turn, so /undo takes it back', () => inside({
    'a.js': 'export const id = 1;\n', 'b.js': "import { id } from './a.js';\nconsole.log(id);\n",
  }, async (w) => {
    beginTurn();
    await renameSymbol({ name: 'id', to: 'key' });
    ok((await text(w.p('b.js'))).includes('key'), 'renamed');
    const out = await undoTurn();
    eq(out.failed, []);
    eq(await text(w.p('a.js')), 'export const id = 1;\n');
    eq(await text(w.p('b.js')), "import { id } from './a.js';\nconsole.log(id);\n");
  }));

  await test('JSX text with an apostrophe, a # in C, and an f-string are all read as code should be', () => inside({
    'v.jsx': "const id = 1;\nexport const V = () => <p>don't touch id here {id}</p>;\n",
    'c.c': '#include <stdio.h>\n#define SHOW(x) x\nint id = 1; /* id */ int y = id; char *s = "id";\n',
    'p.py': 'id = 2\nprint(f"id is {id} and id")\n# id\n',
  }, async (w) => {
    await typed(w);
    await renameSymbol({ name: 'id', to: 'key' });
    eq(await text(w.p('v.jsx')), "const key = 1;\nexport const V = () => <p>don't touch id here {key}</p>;\n");
    eq(await text(w.p('c.c')), '#include <stdio.h>\n#define SHOW(x) x\nint key = 1; /* id */ int y = key; char *s = "id";\n');
    eq(await text(w.p('p.py')), 'key = 2\nprint(f"id is {key} and id")\n# id\n');
  }));

  await test('a name used outside the given path is reported, not changed', () => inside({
    'lib/a.js': 'export const id = 1;\n', 'app/b.js': "import { id } from '../lib/a.js';\nconsole.log(id);\n",
  }, async (w) => {
    await typed(w);
    const out = await renameSymbol({ name: 'id', to: 'key', path: 'lib' });
    ok(/outside/.test(out.content), out.content);
    ok((await text(w.p('app/b.js'))).includes('{ id }'));
  }));

  section('searching cannot freeze ucode and says what it did not look at');

  await test('a catastrophic pattern is stopped and said so, in the slow search', async () => {
    const was = [process.env.UCODE_RIPGREP, process.env.UCODE_GREP_MS];
    process.env.UCODE_RIPGREP = '0'; process.env.UCODE_GREP_MS = '1500';
    try {
      await inside({ 'ok.txt': 'needle\n', 'evil.txt': `${'a'.repeat(45)}b\n` }, async () => {
        const from = Date.now();
        const out = await grep({ pattern: '^(a+)+$' });
        ok(Date.now() - from < 6000, `took ${Date.now() - from} ms`);
        ok(/stopped after/.test(out.content) && /simpler pattern/.test(out.content), out.content);
        const fine = await grep({ pattern: 'needle' });
        ok(fine.content.includes('ok.txt:1: needle'), fine.content);
      });
    } finally {
      for (const [k, v] of [['UCODE_RIPGREP', was[0]], ['UCODE_GREP_MS', was[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  await test('build and vendor folders are named when skipped; a tracked one is searched', () => inside({
    'src/build/a.js': 'needle in a tracked build folder\n', 'vendor/x.js': 'needle vendor\n', 'dist/d.js': 'needle dist\n', 'top.js': 'needle top\n',
  }, async (w) => {
    spawnSync('git', ['init', '-q'], { cwd: w.dir });
    spawnSync('git', ['add', 'src/build/a.js'], { cwd: w.dir });
    const out = await grep({ pattern: 'needle' });
    ok(out.content.includes('src/build/a.js:1') && out.content.includes('top.js:1'), out.content);
    ok(!out.content.includes('vendor/x.js') && !out.content.includes('dist/d.js'));
    ok(/Not searched: .*dist\/.*vendor\//.test(out.content) && /path: "dist"/.test(out.content), out.content);
    const inVendor = await grep({ pattern: 'needle', path: 'vendor' });
    ok(inVendor.content.includes('x.js:1'), inVendor.content);
    const g = await glob({ pattern: '**/*.js' });
    ok(/Not searched/.test(g.content) && g.content.includes('src/build/a.js'), g.content);
  }));

  await test('a file of 70 MB is read in parts and searched line by line', async () => {
    const was = process.env.UCODE_RIPGREP;
    process.env.UCODE_RIPGREP = '0';
    try {
      await inside({ 'small.txt': 'x\n' }, async (w) => {
        const row = Buffer.from('abcdefghi\n');
        const chunk = Buffer.concat(Array(1024 * 100).fill(row)); // ~1 MB
        const fh = await fs.open(w.p('huge.log'), 'w');
        for (let i = 0; i < 70; i++) await fh.write(chunk);
        await fh.write('the needle line\n');
        await fh.close();
        const part = await readFile({ path: 'huge.log', offset: 7_000_000, limit: 3 });
        ok(/7000000 \| abcdefghi/.test(part.content), part.content.slice(0, 200));
        ok(/read in parts/.test(part.content) || /lines 7000000-7000002/.test(part.summary), part.summary);
        const found = await grep({ pattern: 'needle', path: 'huge.log' });
        ok(/huge\.log:\d+: the needle line/.test(found.content), found.content);
      });
    } finally { if (was === undefined) delete process.env.UCODE_RIPGREP; else process.env.UCODE_RIPGREP = was; }
  });

  section('sessions');

  await test('a session cut off in the middle of a turn is repaired so any provider accepts it', () => {
    const messages = [
      { role: 'user', content: 'build it' },
      { role: 'assistant', toolCalls: [{ id: 'c1', name: 'write_file' }, { id: 'c2', name: 'run_command' }] },
      { role: 'tool', toolCallId: 'c1', name: 'write_file', content: 'ok' },
      { role: 'tool', toolCallId: 'ghost', name: 'x', content: 'a result nobody asked for' },
    ];
    eq(repairCalls(messages), 2);
    eq(messages.map((m) => m.role + (m.toolCallId ?? '')), ['user', 'assistant', 'toolc1', 'toolc2']);
    ok(/may or may not have happened/.test(messages[3].content) && !/did not happen/.test(messages[3].content), 'a kill does not say what it cannot know');
    eq(repairCalls(messages), 0, 'a good conversation is left alone');
  });

  await test('load repairs, save is owner-only and whole, and a broken file does not break the list', async () => {
    const home = path.join(tmp, 'data-sessions');
    const s = newSession(tmp);
    s.messages.push({ role: 'user', content: 'hi' }, { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file' }] });
    await save(s, { home });
    if (process.platform !== 'win32') eq((await fs.stat(sessionFile(s.id, home))).mode & 0o777, 0o600);
    eq((await fs.readdir(path.join(home, 'sessions'))).filter((f) => f.endsWith('.tmp')), [], 'no temp file left behind');
    await fs.writeFile(path.join(home, 'sessions', 'broken.json'), '{"messages": [');
    const back = await load(s.id, { home });
    eq(back.messages.at(-1).role, 'tool');
    eq(back.messages.at(-1).toolCallId, 'c1');
    const all = await list({ home });
    eq(all.length, 1);
    eq(all.unreadable, ['broken.json']);
  });

  await test('after a fold the saved session holds the folded copy too, and resume uses it', async () => {
    const { Agent } = await import('../../src/core/loop.js');
    const home = path.join(tmp, 'data-fold');
    const session = newSession(tmp);
    session.messages.push({ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' });
    const fake = { session, working: [{ role: 'user', content: 'SUMMARY of one and two' }, session.messages[2]], dirty: false, saving: null, ui: { error() {} } };
    const realSave = (await import('../../src/core/history.js')).save;
    // persist() saves to the real sessions folder, which env.js moved to a temp home.
    Agent.prototype.persist.call(fake);
    await Agent.prototype.settled.call(fake);
    const back = await load(session.id);
    eq(back.messages.length, 3, 'the full record is kept');
    eq(back.working.map((m) => m.content), ['SUMMARY of one and two', 'three']);
    void realSave; void home;
  });

  section('web search without a key');

  await test('says what is missing and that read_url still works', async () => {
    const was = process.env.TAVILY_API_KEY;
    delete process.env.TAVILY_API_KEY;
    try {
      const err = await webSearch({ query: 'latest node version' }).then(() => null, (e) => e);
      ok(err, 'it refuses');
      ok(/needs a search key/.test(err.failed) && /read_url/.test(err.failed), err.failed);
    } finally { if (was !== undefined) process.env.TAVILY_API_KEY = was; }
  });

  section('/undo and /redo as the user sees them');

  /** An agent stand-in with the parts /undo touches. */
  const stand = async (s, undoStack) => {
    const { Agent } = await import('../../src/core/loop.js');
    const said = [];
    const fake = {
      cwd: s.dir, snaps: s.snaps, undoStack, redoStack: [], folds: 0, working: [], persist: async () => {}, showHeader() {}, replayTail() {},
      session: { id: 's1', messages: [] },
      ui: { write: (l) => said.push(l), note: (l) => said.push(l) },
    };
    for (const name of ['cmdUndo', 'cmdRedo']) fake[name] = Agent.prototype[name].bind(fake);
    return { fake, said };
  };

  await test('/undo keeps your later work and says which files it left, in plain words', () => on(async () => {
    beginTurn(); // /undo now also reads ucode's own record of the turn: start it empty
    const s = await make({ 'a.txt': 'one', 'mine.txt': 'x' });
    const t = await turn(s, async () => { await fs.writeFile(s.p('a.txt'), 'two'); await fs.writeFile(s.p('c.txt'), 'new'); });
    await fs.writeFile(s.p('mine.txt'), 'x2');
    await fs.writeFile(s.p('c.txt'), 'new, and then I changed it');
    const { fake, said } = await stand(s, [{ ...t, at: 0, wat: 0, sid: 's1', folds: 0 }]);
    await fake.cmdUndo();
    eq(await text(s.p('a.txt')), 'one');
    eq(await text(s.p('mine.txt')), 'x2');
    eq(await text(s.p('c.txt')), 'new, and then I changed it');
    const out = said.join('\n');
    ok(/1 file put back/.test(out) && /c\.txt/.test(out) && /changed them after ucode/.test(out), out);
    said.length = 0;
    await fake.cmdRedo();
    eq(await text(s.p('a.txt')), 'two');
    eq(await text(s.p('mine.txt')), 'x2');
    ok(/redone/.test(said.join('\n')), said.join('\n'));
  }));

  await test('/undo with no copies says why and still undoes what ucode wrote itself', async () => {
    const { remember } = await import('../../src/core/undo.js');
    const s = await make({ 'a.txt': 'one' });
    s.snaps.why = 'it is switched off (UCODE_SNAPSHOTS=0)';
    s.snaps.ready = async () => false;
    const { fake, said } = await stand(s, []);
    beginTurn(); // nothing written yet this turn
    await fake.cmdUndo();
    ok(/keeps no copies of this folder: it is switched off/.test(said.join('\n')), said.join('\n'));
    said.length = 0;
    beginTurn();
    await remember(s.p('a.txt'));
    await fs.writeFile(s.p('a.txt'), 'two');
    await fake.cmdUndo();
    eq(await text(s.p('a.txt')), 'one');
    ok(/only the files ucode wrote itself/.test(said.join('\n')), said.join('\n'));
  });

  await test('a submodule\'s files are saved and put back', () => on(async () => {
    const s = await make({ 'top.txt': 't' });
    const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...a], { cwd, encoding: 'utf8' });
    const lib = path.join(tmp, `data-lib-${n}`);
    await fs.mkdir(lib, { recursive: true });
    await fs.writeFile(path.join(lib, 'x.txt'), 'x');
    git(lib, 'init', '-q'); git(lib, 'add', '.'); git(lib, 'commit', '-qm', 'one');
    git(s.dir, 'init', '-q');
    const added = git(s.dir, 'submodule', 'add', lib, 'sub');
    ok(added.status === 0, added.stderr);
    const t = await turn(s, async () => fs.writeFile(s.p('sub/x.txt'), 'x2'));
    const out = await s.snaps.revertTurns([t]);
    eq(out.failed, []);
    eq(await text(s.p('sub/x.txt')), 'x');
  }));

  await test('a text file too big to load whole is refused in plain words', async () => {
    await inside({ 'a.txt': 'x' }, async (w) => {
      const fh = await fs.open(w.p('big.txt'), 'w');
      await fh.truncate(300 * 1024 * 1024); // sparse: no real disk is used
      await fh.close();
      const err = await editFile({ path: 'big.txt', old_string: 'a', new_string: 'b' }).then(() => null, (e) => e);
      ok(err && /too big/.test(err.failed ?? ''), String(err?.failed ?? err));
    });
  });

  await test('the copies of a project nobody has opened for months are deleted, a recent one is not', () => on(async () => {
    const s = await make({ 'a.txt': 'a' });
    await s.snaps.take('x');
    const old = path.join(s.home, 'old.git');
    const recent = path.join(s.home, 'recent.git');
    for (const d of [old, recent]) { await fs.mkdir(d, { recursive: true }); await fs.writeFile(path.join(d, 'used'), '1'); }
    const longAgo = new Date(Date.now() - 100 * 24 * 3600 * 1000);
    await fs.utimes(path.join(old, 'used'), longAgo, longAgo);
    await s.snaps.tidy();
    ok(!(await has(old)), 'the old one is gone');
    ok(await has(recent), 'the recent one stays');
    ok(await has(s.snaps.gitDir), 'this project\'s own copies stay');
  }));
  section('review findings: undo and copies');

  await test('a project whose .gitattributes changes line endings still gets copies and a faithful undo', () => on(async () => {
    const s = await make({ '.gitattributes': '* text=auto\n*.sh text eol=lf\n', 'a.txt': 'one\r\ntwo\r\n', 'run.sh': 'echo 1\r\n' });
    const t = await turn(s, async () => { await fs.writeFile(s.p('a.txt'), 'changed\r\n'); await fs.writeFile(s.p('run.sh'), 'echo 2\r\n'); });
    ok(t.id && t.after, `copies were made (${s.snaps.trouble ?? s.snaps.why})`);
    const out = await s.snaps.revertTurns([t]);
    eq(out.failed, []);
    eq(await fs.readFile(s.p('a.txt')), Buffer.from('one\r\ntwo\r\n'), 'the CRLF bytes come back exactly');
    eq(await fs.readFile(s.p('run.sh')), Buffer.from('echo 1\r\n'));
  }));

  await test('a file that was only left out of the "before" copy (ignored) is not deleted when .gitignore changes', () => on(async () => {
    const s = await make({ '.gitignore': 'secret.txt\n', 'secret.txt': 'my precious' });
    const t = await turn(s, async () => fs.writeFile(s.p('.gitignore'), 'node_modules\n'));
    const out = await s.snaps.revertTurns([t]);
    eq(out.removed, []);
    eq(out.unsure, ['secret.txt']);
    eq(await text(s.p('secret.txt')), 'my precious');
    eq(await text(s.p('.gitignore')), 'secret.txt\n', 'what the turn changed does come back');
    ok(/secret\.txt/.test(describeUndo(out).join(' ')) && /holds no copy/.test(describeUndo(out).join(' ')));
  }));

  await test('a file over the size limit is never deleted or overwritten by undo', () => on(async () => {
    const s = await make({ 'data.csv': Buffer.alloc(MAX_FILE_BYTES + 1024, 'a'), 'db.txt': 'small\n' });
    const t = await turn(s, async () => {
      await fs.writeFile(s.p('data.csv'), 'header only\n'); // a big file shrinks
      await fs.writeFile(s.p('db.txt'), Buffer.alloc(MAX_FILE_BYTES + 1024, 'b')); // a small one grows past the limit
    });
    await fs.appendFile(s.p('db.txt'), 'USER LINE');
    const out = await s.snaps.revertTurns([t]);
    eq(out.removed, []);
    eq(out.unsure.sort(), ['data.csv', 'db.txt']);
    eq(await text(s.p('data.csv')), 'header only\n');
    eq((await fs.stat(s.p('db.txt'))).size, MAX_FILE_BYTES + 1024 + 9, 'the user\'s later line is still there');
  }));

  await test('/undo also takes back a .gitignored file ucode wrote (.env), once, next to the copied files', () => on(async () => {
    const { remember, settle, finish } = await import('../../src/core/undo.js');
    const base = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n');
    const s = await make({ '.gitignore': '.env\n', '.env': 'A=1', 'a.txt': base });
    const id = await s.snaps.take('before');
    beginTurn();
    for (const [f, body] of [['.env', 'A=2'], ['a.txt', base.replace('line 2', 'ucode 2')]]) {
      await remember(s.p(f)); await fs.writeFile(s.p(f), body); await settle(s.p(f));
    }
    const changes = await finish(s.snaps, s.dir, 'edit');
    eq(changes.map((c) => c.file).sort(), ['.env', 'a.txt'], 'the count has the ignored file in it');
    await fs.writeFile(s.p('a.txt'), base.replace('line 2', 'ucode 2').replace('line 11', 'MINE 11'));
    const { fake, said } = await stand(s, [{ id, input: 'edit', at: 0, wat: 0, sid: 's1', folds: 0, changes }]);
    await fake.cmdUndo();
    eq(await text(s.p('.env')), 'A=1');
    eq(await text(s.p('a.txt')), base.replace('line 11', 'MINE 11'), 'merged once');
    ok(/1 file put back, 1 mixed with your own edits/.test(said.join('\n')), said.join('\n'));
  }));

  await test('when a copy cannot be made, /undo says why instead of "changed no files"', async () => {
    const s = await make({ 'a.txt': 'a' });
    s.snaps.ready = async () => true;
    s.snaps.trouble = 'git could not write the tree';
    const { fake, said } = await stand(s, []);
    beginTurn();
    await fake.cmdUndo();
    ok(/could not keep a copy/.test(said.join('\n')) && /git could not write the tree/.test(said.join('\n')), said.join('\n'));
  });

  section('review findings: sessions, rename, reading, searching');

  await test('a skill loaded in the middle of a turn does not cost the real tool results', () => {
    const messages = [
      { role: 'user', content: 'go' },
      { role: 'assistant', toolCalls: [{ id: 'k1', name: 'load_skill' }, { id: 'k2', name: 'write_file' }] },
      { role: 'user', content: 'SKILL TEXT', skill: true }, // pushed before the results
      { role: 'tool', toolCallId: 'k1', name: 'load_skill', content: 'Loaded' },
      { role: 'tool', toolCallId: 'k2', name: 'write_file', content: 'WROTE a.js' },
      { role: 'assistant', content: 'done' },
    ];
    eq(repairCalls(messages), 0, 'nothing was lost, so nothing is made up');
    eq(messages.map((m) => m.content ?? ''), ['go', '', 'Loaded', 'WROTE a.js', 'SKILL TEXT', 'done']);
  });

  await test('rename leaves page text in JSX alone and renames the tags, props and code that use the name', () => {
    const a = renameIn('export default () => <p>Your total: {total} total</p>;\n', 'total', 'sum', 'js');
    eq(a.text, 'export default () => <p>Your total: {sum} total</p>;\n');
    ok(a.skipped.some((s) => s.in === 'page text'), JSON.stringify(a.skipped));
    const b = renameIn('const C = () => (\n  <Card id={id} label="id">\n    don\'t {rows.map((id) => <li key={id}>{id}</li>)}\n  </Card>\n);\nconst x = id < 3 && id > 2;\n', 'id', 'key', 'js');
    eq(b.text, 'const C = () => (\n  <Card id={key} label="id">\n    don\'t {rows.map((key) => <li key={key}>{key}</li>)}\n  </Card>\n);\nconst x = key < 3 && key > 2;\n');
    eq(renameIn('const a = <Card><Card /></Card>; Card();', 'Card', 'Panel', 'js').text, 'const a = <Panel><Panel /></Panel>; Panel();');
    eq(renameIn('const a = <string>total;', 'total', 'sum', 'ts').text, 'const a = <string>sum;', 'a cast in a .ts file is not markup');
  });

  await test('a huge file full of non-ASCII text is read in parts, whichever way the first 64 KB ends', async () => {
    await inside({ 'x.txt': 'x' }, async (w) => {
      for (const lead of ['', 'x', 'xx']) {
        const body = Buffer.from(`${lead}${'नमस्ते दुनिया '.repeat(4)}\n`.repeat(2400));
        const fh = await fs.open(w.p(`h${lead.length}.txt`), 'w');
        await fh.write(body);
        await fh.truncate(65 * 1024 * 1024); // sparse: over the 64 MB limit without the disk space
        await fh.close();
        const r = await readFile({ path: `h${lead.length}.txt`, limit: 1 }).then((v) => v, (e) => e);
        ok(r.content?.includes('नमस्ते'), `lead ${lead.length}: ${r.failed ?? r.content}`);
      }
    });
  });

  await test('a search in a git project does not name .git as unsearched', async () => {
    await inside({ 'i.js': 'hello' }, async (w) => {
      ok(spawnSync('git', ['init', '-q'], { cwd: w.dir }).status === 0);
      const g = await grep({ pattern: 'hello' });
      ok(g.content.includes('i.js') && !/\.git/.test(g.content), g.content);
    });
  });


  section('what the file tools tell the model');

  await test('batch_write that stops half way says which files landed and which did not', async () => {
    await inside({ 'ro.txt': 'locked\n' }, async (w) => {
      await fs.chmod(w.p('ro.txt'), 0o444);
      try {
        const err = await batchWrite({ files: [{ path: 'n1.txt', content: 'one\n' }, { path: 'ro.txt', content: 'x\n' }, { path: 'n3.txt', content: 'three\n' }] }).then(() => null, (e) => e);
        ok(err, 'the locked file is refused');
        ok(/Already written: n1\.txt\. Not written: ro\.txt, n3\.txt/.test(err.fix ?? ''), String(err.fix));
      } finally { await fs.chmod(w.p('ro.txt'), 0o644); }
    });
  });

  await test('edit_file with the same text twice is a miss when the text is not there, and "already as wanted" when it is', async () => {
    await inside({ 'a.js': 'let a = 1;\n' }, async (w) => {
      const err = await editFile({ path: 'a.js', old_string: 'nowhere', new_string: 'nowhere' }).then(() => null, (e) => e);
      eq(err?.kind, 'no_match');
      const ok2 = await editFile({ path: 'a.js', old_string: 'a = 1', new_string: 'a = 1' });
      ok(/Already as wanted/.test(ok2.content), ok2.content);
      eq(await text(w.p('a.js')), 'let a = 1;\n');
    });
  });

  await test('one read fills at most a quarter of a small window and says where to carry on', async () => {
    await inside({ 'big.txt': Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(80)}`).join('\n') }, async () => {
      const was = [process.env.UCODE_BASE_URL, process.env.UCODE_CONTEXT];
      process.env.UCODE_BASE_URL = 'http://127.0.0.1:1/v1'; process.env.UCODE_CONTEXT = '8k';
      try {
        const r = await readFile({ path: 'big.txt' });
        ok(r.content.length < 8000 * 3 * 0.3, `${r.content.length} characters`);
        ok(/Continue with offset=\d+/.test(r.content), r.content.slice(-120));
      } finally { for (const [k, v] of [['UCODE_BASE_URL', was[0]], ['UCODE_CONTEXT', was[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
    });
  });

  await test('create_app into a folder that already has presets and styles leaves them alone', async () => {
    await inside({ 'web/presets/mine.json': '{"name":"mine"}', 'web/src/app/globals.css': ':root {\n  --background: #fafafa;\n}\n', 'web/src/app/page.tsx': 'old' }, async (w) => {
      await createApp({ folder: 'web', template: 'next-shadcn', install: false, files: [{ path: 'src/app/page.tsx', content: 'new' }] }).catch(() => {});
      ok(await has(w.p('web/presets/mine.json')), 'their presets folder is still there');
      ok((await text(w.p('web/src/app/globals.css'))).includes('#fafafa'), 'their styles are untouched');
    });
  });

}
