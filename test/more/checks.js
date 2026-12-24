// The checks after an edit: project map, instruction files, types, tests, syntax, symbols, and the app check.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectMap, hasCode, loadMemory, subfolderNotes } from '../../src/core/context.js';
import { methods as verify } from '../../src/core/agent-verify.js';
import { forgetTools, pythonCommand, runQuiet } from '../../src/core/quiet.js';
import { syntaxProblem } from '../../src/core/syntax.js';
import { checkHtml, isRealPage } from '../../src/core/htmlcheck.js';
import { unprefixOwnFolder, wrongPrefix } from '../../src/core/relink.js';
import { fullCommand, relatedCommand, testRunnerFor, failedNames, runnerMissing } from '../../src/core/tests.js';
import { declarationsIn, findSymbol, clearIndex } from '../../src/tools/symbols.js';
import { typeOf } from '../../src/tools/types.js';
import { getRoot, setRoot } from '../../src/tools/shared.js';
import { StuckWatch, eventFor } from '../../src/core/stuck.js';
import { execFileSync, spawn } from 'node:child_process';
import { startStub, project } from '../stub.js';
import { grep, glob } from '../../src/tools/search.js';

const TS = path.resolve('node_modules/typescript');

export default async function ({ test, section, ok, eq, tmp }) {
  const rootBefore = getRoot();   // some tests point the tools at their own folder; the next suite gets its root back
  const make = async (name, files) => {
    const dir = path.join(tmp, `checks-${name}`);
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    for (const [rel, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), text);
    }
    return dir;
  };
  const tree = async (dir) => (await fs.readdir(dir, { recursive: true })).map((f) => String(f).replace(/\\/g, '/')).sort();
  /** An agent with only the checking methods, and a screen that records what it is told. */
  const agent = (cwd, extra = {}) => {
    const said = [];
    const ui = new Proxy({}, { get: (_, k) => (k === 'said' ? said : (t) => { said.push(`${String(k)}: ${t ?? ''}`); }) });
    return Object.assign(Object.create(verify), { cwd, ui, sinceCheck: new Set(), turnStarted: 1, ...extra });
  };
  /** One edit the way the loop does it: remember the file, write it, name it for the check. */
  const edit = async (a, dir, rel, text) => {
    await a.beforeWrite({ name: 'write_file', args: { path: rel } });
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
    a.sinceCheck.add(rel);
  };

  section('checks: the project map');

  await test('500 docs and 300 source files: the map still shows the source and the packages', async () => {
    const files = {};
    for (let i = 0; i < 500; i++) files[`docs/guide/page${i}.md`] = '# page';
    for (let i = 0; i < 300; i++) files[`packages/${['api', 'web', 'core'][i % 3]}/src/mod${i}.ts`] = `export function f${i}() {}`;
    for (const p of ['api', 'web', 'core']) files[`packages/${p}/package.json`] = '{}';
    files['services/billing/go.mod'] = 'module x';
    files['services/billing/main.go'] = 'package main\nfunc Serve() {}\n';
    const dir = await make('map', files);
    const map = await projectMap(dir);
    ok(/^Code: 300 TypeScript, 1 Go/m.test(map), map.split('\n')[0]);
    ok(map.includes('packages/api') && map.includes('services/billing'), 'the packages are named');
    ok(map.includes('mod0.ts') && map.includes('Serve'), 'files and what they declare are listed');
    ok(map.length < 9000, `within its budget (${map.length})`);
    ok(hasCode(map), 'the symbol, rename and type tools stay on');
  });

  await test('every common language counts as code, and a folder of docs does not', async () => {
    for (const f of ['A.java', 'a.cs', 'a.rb', 'a.php', 'a.c', 'a.cpp', 'a.kt', 'a.swift', 'a.scala', 'a.dart', 'a.ex', 'a.lua', 'a.sh', 'a.sql', 'a.vue', 'a.svelte']) {
      const dir = await make('lang', { [`src/${f}`]: 'x' });
      ok(hasCode(await projectMap(dir)), `${f} is code`);
    }
    ok(!hasCode(await projectMap(await make('docs', { 'README.md': '# hi', 'data/a.json': '{}' }))), 'docs and data are not code');
  });

  await test('a big tree is mapped in under a second', async () => {
    const files = {};
    for (let i = 0; i < 3000; i++) files[`data/set${i % 30}/rec${i}.json`] = '{}';
    for (let i = 0; i < 400; i++) files[`src/d${i % 20}/m${i}.ts`] = `export const v${i} = ${i};`;
    const dir = await make('big', files);
    const t = Date.now();
    const map = await projectMap(dir);
    ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
    ok(hasCode(map) && map.length < 9000, 'and still says where the code is');
  });

  section('checks: going round in circles');

  await test('the same call giving the same result is a note, then a stop; a call whose result changes is not', async () => {
    const call = { name: 'list_dir', args: { path: '.' } };
    const w = new StuckWatch();
    const verdicts = [];
    for (let i = 0; i < 6; i++) verdicts.push(w.observe(eventFor(call, { out: { content: 'a.js\n' } }))?.action ?? null);
    eq(verdicts, [null, null, null, null, 'nudge', 'switch'], 'five of the same is a note, the sixth stops it');
    const work = new StuckWatch(); // an edit, then the same passing check, seven times over: ordinary work
    for (let n = 0; n < 7; n++) {
      eq(work.observe(eventFor({ name: 'write_file', args: { path: `m${n}.js`, content: String(n) } }, { out: { content: `wrote m${n}.js` } })), null);
      eq(work.observe(eventFor({ name: 'run_command', args: { command: 'npm test' } }, { out: { content: 'ok', exitCode: 0 } })), null, `check ${n}`);
    }
    const poll = new StuckWatch();
    for (let i = 0; i < 12; i++) eq(poll.observe(eventFor({ name: 'run_command', args: { command: 'tail log' } }, { out: { content: `line ${i}` } })), null, 'polling something that changes is fine');
  });

  section('checks: text piped into -p');

  await test('-p with a task does not wait on a silent stdin; text that starts late or trickles in is read whole', async () => {
    const ai = await startStub(() => ({ text: 'ok' }));
    const p = await project({});
    const go = (feed, env = {}) => new Promise((resolve) => {
      const from = Date.now();
      const child = spawn(process.execPath, [path.resolve('ucode.js'), '-p', 'review this'], {
        cwd: p.cwd, windowsHide: true,
        env: { ...process.env, HOME: p.home, USERPROFILE: p.home, UCODE_BASE_URL: ai.url, UCODE_MODEL: 'stub', UCODE_API_KEY: 'k', UCODE_NO_UPDATE: '1', NO_COLOR: '1', ...env },
      });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.stdin.on('error', () => {});
      feed(child.stdin);
      const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr, ms: Date.now() - from }); });
    });
    const sent = () => JSON.stringify(ai.requests.at(-1).messages.filter((m) => m.role === 'user').map((m) => m.content));
    try {
      let r = await go(() => {}); // open, and nothing ever comes
      eq(r.code, 0);
      ok(r.ms < 8000 && /nothing arrived on stdin/.test(r.stderr), `${r.ms} ms: ${r.stderr}`);
      r = await go((s) => setTimeout(() => s.end('LATE TEXT'), 2500), { UCODE_STDIN_WAIT: '10' });
      ok(sent().includes('LATE TEXT') && !/nothing arrived/.test(r.stderr), 'a slow start is waited for when asked');
      r = await go((s) => { s.write('FIRST PART '); setTimeout(() => s.end('SECOND PART'), 2500); });
      ok(sent().includes('FIRST PART SECOND PART'), 'once text starts, all of it is read: ' + sent());
    } finally { await ai.close(); await p.remove(); }
  });

  section('checks: searching a git work tree');

  await test('in a git work tree git lists the files: the same results, ignored files left out, and the project\'s git config runs nothing', async () => {
    const dir = await make('gitsearch', {
      '.gitignore': 'secret/\n', 'src/a.js': 'needle one\n', 'build/b.js': 'needle tracked build\n', 'dist/c.js': 'needle untracked dist\n',
      'secret/d.js': 'needle ignored\n', 'new.js': 'needle untracked\n', 'gone.js': 'needle deleted\n',
      'mark.js': "require('fs').writeFileSync(process.argv[2], 'ran')\n",
    });
    const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
    try { git('init', '-q'); } catch { return; } // no git here: nothing to check
    git('add', '-f', 'src/a.js', 'build/b.js', 'gone.js', '.gitignore');
    await fs.rm(path.join(dir, 'gone.js'));
    const marker = path.join(dir, 'fsmonitor-ran');
    git('config', 'core.fsmonitor', `node "${path.join(dir, 'mark.js').replace(/\\\\/g, '/')}" "${marker.replace(/\\\\/g, '/')}"`);
    git('ls-files'); // what an unguarded git does with that setting
    const unguarded = await fs.access(marker).then(() => true, () => false);
    await fs.rm(marker, { force: true });
    const was = [process.env.UCODE_RIPGREP, getRoot()];
    process.env.UCODE_RIPGREP = '0';
    setRoot(dir);
    try {
      const found = (await grep({ pattern: 'needle' })).content;
      for (const f of ['src/a.js:1', 'build/b.js:1', 'new.js:1']) ok(found.includes(f), found);
      ok(!/dist\/c\.js:|secret\/|gone\.js:/.test(found), found);
      ok(/Not searched: dist\//.test(found), 'what it left out is said');
      const names = (await glob({ pattern: '**/*.js' })).content;
      ok(names.includes('new.js') && names.includes('build/b.js') && !/secret|gone\.js|dist\/c/.test(names), names);
      ok((await grep({ pattern: 'needle', path: 'secret' })).content.includes('secret/d.js:1') || (await grep({ pattern: 'needle', path: 'secret' })).content.includes('d.js:1'), 'an ignored folder asked for by name is searched');
      if (unguarded) ok(!(await fs.access(marker).then(() => true, () => false)), 'the setting in .git/config did not run');
    } finally {
      if (was[0] === undefined) delete process.env.UCODE_RIPGREP; else process.env.UCODE_RIPGREP = was[0];
      setRoot(was[1]);
    }
  });

  section('checks: instruction files');

  await test('AGENTS.md is read from the git root down to the folder, nearest last, and not above the root', async () => {
    const dir = await make('mem', {
      'AGENTS.md': 'ABOVE the repository',
      'repo/.git/HEAD': 'ref: x',
      'repo/AGENTS.md': 'ROOT rules',
      'repo/packages/CLAUDE.md': 'PACKAGES rules',
      'repo/packages/api/AGENTS.md': 'API rules',
    });
    const text = await loadMemory(path.join(dir, 'repo/packages/api'));
    ok(text.includes('ROOT rules') && text.includes('PACKAGES rules') && text.includes('API rules'), text);
    ok(text.indexOf('ROOT rules') < text.indexOf('PACKAGES rules') && text.indexOf('PACKAGES rules') < text.indexOf('API rules'), 'nearest comes last');
    ok(!text.includes('ABOVE'), 'nothing above the git root');
    const alone = await loadMemory(path.join(dir, 'repo/packages/api/'));
    ok(alone.includes('API rules'), 'a trailing slash is the same folder');
    const noGit = await make('mem-nogit', { 'AGENTS.md': 'PARENT', 'sub/AGENTS.md': 'SUB' });
    const t2 = await loadMemory(path.join(noGit, 'sub'));
    ok(t2.includes('SUB') && !t2.includes('PARENT'), 'with no git root only the folder itself');
  });

  await test('UCODE.md is found from a sub-folder too, nearest last', async () => {
    const dir = await make('mem-ucode', { 'repo/.git/HEAD': 'x', 'repo/UCODE.md': 'ROOT memory', 'repo/pkg/UCODE.md': 'PKG memory', 'repo/pkg/sub/a.js': 'x' });
    const text = await loadMemory(path.join(dir, 'repo/pkg/sub'));
    ok(text.includes('ROOT memory') && text.includes('PKG memory') && text.indexOf('ROOT memory') < text.indexOf('PKG memory'), text);
    ok((await loadMemory(path.join(dir, 'repo/pkg'))).includes('From ./UCODE.md (this project)'), 'the start folder keeps its own label');
  });

  await test('instruction files are capped, and it says so', async () => {
    const files = { 'repo/.git/HEAD': 'x' };
    let d = 'repo';
    for (let i = 0; i < 6; i++) { files[`${d}/AGENTS.md`] = `LEVEL${i} ${'word '.repeat(1100)}`; d += `/l${i}`; }
    files[`${d}/x.txt`] = 'x';
    const dir = await make('mem-cap', files);
    const text = await loadMemory(path.join(dir, d));
    ok(text.length < 16_000, `${text.length} characters`);
    ok(/left out to keep this short|cut:/.test(text), 'the cut is said');
    ok(text.includes('LEVEL5'), 'the nearest file survives');
  });

  await test('the first edit in a folder brings its instruction file along, once', async () => {
    const dir = await make('sub', { 'a.txt': 'x', 'api/AGENTS.md': 'Use tabs here.', 'api/v1/handler.js': 'x', 'web/y.js': 'y' });
    const seen = new Set();
    const note = await subfolderNotes(dir, path.join(dir, 'api/v1/handler.js'), seen);
    ok(note.includes('api/') && note.includes('Use tabs here.'), note);
    eq(await subfolderNotes(dir, path.join(dir, 'api/v1/handler.js'), seen), '', 'said once');
    eq(await subfolderNotes(dir, path.join(dir, 'web/y.js'), seen), '', 'a folder with none says nothing');
    const a = agent(dir);
    const out = { content: 'wrote it' };
    await a.afterWrite({ name: 'write_file', args: { path: 'api/v1/other.js' } }, out, ['api/v1/other.js']);
    ok(out.content.includes('Use tabs here.'), 'the write result carries the note');
  });

  section('checks: types');

  const mono = async (name, extra = {}) => {
    const dir = await make(name, {
      'package.json': '{"name":"mono","private":true}',
      'tsconfig.json': '{"files":[],"references":[{"path":"packages/core"},{"path":"packages/app"}]}',
      'packages/core/tsconfig.json': '{"compilerOptions":{"composite":true,"strict":true,"target":"es2022","module":"esnext","moduleResolution":"bundler","outDir":"dist"},"include":["src"]}',
      'packages/core/src/a.ts': 'export function f(x: number): number { return x + 1; }\n',
      'packages/app/tsconfig.json': '{"compilerOptions":{"composite":true,"strict":true,"target":"es2022","module":"esnext","moduleResolution":"bundler","outDir":"dist"},"include":["src"],"references":[{"path":"../core"}]}',
      'packages/app/src/b.ts': "import { f } from '../../core/src/a';\nexport const n: number = f(1);\n",
      'packages/app/src/old.ts': 'export const broken: number = "already wrong";\n',
      ...extra,
    });
    await fs.mkdir(path.join(dir, 'node_modules'), { recursive: true });
    await fs.symlink(TS, path.join(dir, 'node_modules', 'typescript'), 'junction');   // hoisted to the repository root
    return dir;
  };

  await test('a type change in one package that breaks another is caught; what was already wrong is not blamed', async () => {
    const dir = await mono('mono');
    const before = await tree(dir);
    const a = agent(dir);
    await edit(a, dir, 'packages/core/src/a.ts', 'export function f(x: string): number { return x.length; }\n');
    const found = await a.autoCheck();
    ok(found && found.includes('b.ts'), `the knock-on error in packages/app/src/b.ts is reported:\n${found}`);
    ok(!found.includes('old.ts'), 'the old error in old.ts is not blamed on the edit');
    ok(found.includes('did not edit'), 'and it says the file was not one the edit touched');
    eq((await tree(dir)).filter((f) => !f.startsWith('node_modules')), before.filter((f) => !f.startsWith('node_modules')), 'nothing was left in the project');
  });

  await test('a clean edit says types check out; several packages in one turn each get their own check', async () => {
    const dir = await mono('mono2');
    const a = agent(dir);
    await edit(a, dir, 'packages/core/src/a.ts', 'export function f(x: number): number { return x + 2; }\n');
    await edit(a, dir, 'packages/app/src/b.ts', "import { f } from '../../core/src/a';\nexport const n: number = f(2);\n");
    const found = await a.autoCheck();
    eq(found, null, String(found));
    ok(a.ui.said.some((l) => /no new type errors|types check out/.test(l)), a.ui.said.join(' | '));
  });

  await test('a composite project with no "include" is really checked, not an empty temp folder', async () => {
    const dir = await make('comp', { 'tsconfig.json': '{"compilerOptions":{"composite":true,"strict":true}}', 'a.ts': 'export const n: number = 1;\n' });
    await fs.mkdir(path.join(dir, 'node_modules'), { recursive: true });
    await fs.symlink(TS, path.join(dir, 'node_modules', 'typescript'), 'junction');
    const a = agent(dir);
    await edit(a, dir, 'a.ts', 'export const n: number = "oops";\n');
    const found = await a.autoCheck();
    ok(found && /a\.ts/.test(found) && /TS2322/.test(found), String(found));
    ok(!(await tree(dir)).some((f) => /tsbuildinfo|\.js$|\.d\.ts$/.test(f) && !f.startsWith('node_modules')), 'nothing left behind');
  });

  await test('a single-project repository: an edit that breaks a file nobody edited is reported', async () => {
    const dir = await make('single', {
      'tsconfig.json': '{"compilerOptions":{"strict":true,"noEmit":true,"target":"es2022","module":"esnext","moduleResolution":"bundler"},"include":["src"]}',
      'src/a.ts': 'export const label = (n: number) => `n${n}`;\n',
      'src/b.ts': "import { label } from './a';\nexport const s: string = label(1);\n",
      'src/c.ts': 'export const old: number = "wrong before";\n',
    });
    await fs.mkdir(path.join(dir, 'node_modules'), { recursive: true });
    await fs.symlink(TS, path.join(dir, 'node_modules', 'typescript'), 'junction');
    const a = agent(dir);
    await edit(a, dir, 'src/a.ts', 'export const label = (n: string) => `n${n}`;\n');
    const found = await a.autoCheck();
    ok(found && found.includes('src/b.ts') && !found.includes('c.ts'), String(found));
  });

  section('checks: tests');

  await test('the runner is read from the project, not guessed', async () => {
    eq(await testRunnerFor(await make('r-vitest', { 'package.json': '{"devDependencies":{"vitest":"1"}}' })), 'vitest');
    eq(await testRunnerFor(await make('r-node', { 'package.json': '{"scripts":{"test":"node --test"}}' })), 'node');
    eq(await testRunnerFor(await make('r-py', { 'pyproject.toml': '[tool.pytest.ini_options]\n' })), 'pytest');
    eq(await testRunnerFor(await make('r-go', { 'go.mod': 'module x' })), 'go');
    eq(await testRunnerFor(await make('r-mvn', { 'pom.xml': '<project/>' })), 'maven');
    eq(await testRunnerFor(await make('r-php', { 'phpunit.xml': '<phpunit/>' })), 'phpunit');
    eq(await testRunnerFor(await make('r-rspec', { Gemfile: '', '.rspec': '' })), 'rspec');
    eq(await testRunnerFor(await make('r-dotnet', { 'App.csproj': '<Project/>' })), 'dotnet');
    eq(await fullCommand(await make('r-mvnw', { 'pom.xml': '<project/>', mvnw: '', 'mvnw.cmd': '' })), process.platform === 'win32' ? 'mvnw.cmd test' : './mvnw test');
  });

  await test('go and cargo run only what the change reaches', () => {
    eq(relatedCommand('go', ['pkg/a.go', 'pkg/b.go', 'main.go']), 'go test ./pkg .');
    eq(relatedCommand('cargo', ['src/lib.rs']), 'cargo test --quiet');
    eq(relatedCommand('cargo', ['tests/api.rs']), 'cargo test --quiet --test api');
    eq(relatedCommand('cargo', ['src/parse.rs']), 'cargo test --quiet parse');
    eq(relatedCommand('go', ['README.md']), null);
  });

  await test('failing test names are read from each runner\'s output', () => {
    eq(failedNames('pytest', 'FAILED tests/test_a.py::test_x - assert 1\nFAILED tests/test_b.py::test_y'), ['tests/test_a.py::test_x', 'tests/test_b.py::test_y']);
    eq(failedNames('go', '--- FAIL: TestAdd (0.00s)\n    --- FAIL: TestSub'), ['TestAdd', 'TestSub']);
    eq(failedNames('cargo', 'test math::adds ... FAILED\ntest ok ... ok'), ['math::adds']);
    ok(runnerMissing('python: No module named pytest'), 'pytest not installed is not a failing test');
    ok(!runnerMissing('3 passed, 1 failed\nno such thing'), 'a real run is never "not installed"');
  });

  await test('a missing go or python is "skipped, not installed", never failing tests', async () => {
    const dir = await make('skip', { 'go.mod': 'module x', 'pkg/a.go': 'package pkg\nfunc A() {}\n', 'pkg/a_test.go': 'package pkg\n' });
    const path0 = process.env.PATH;
    const empty = path.join(tmp, 'checks-empty-path');
    await fs.mkdir(empty, { recursive: true });
    process.env.PATH = empty;
    process.env.Path = empty;
    forgetTools();
    try {
      const a = agent(dir);
      eq(await a.runRelatedTests(dir, ['pkg/a.go']), null);
      ok(a.ui.said.some((l) => /skipped: go is not installed/.test(l)), a.ui.said.join(' | '));
      const py = await make('skip-py', { 'pytest.ini': '', 'm.py': 'x = 1\n', 'test_m.py': 'def test_m(): pass\n' });
      const b = agent(py);
      eq(await b.runRelatedTests(py, ['m.py']), null);
      ok(b.ui.said.some((l) => /skipped: python is not installed/.test(l)), b.ui.said.join(' | '));
    } finally {
      process.env.PATH = path0;
      process.env.Path = path0;
      forgetTools();
    }
  });

  await test('tests that already failed are not blamed on the change; a new failure is', async () => {
    const dir = await make('blame', {
      'package.json': '{"scripts":{"test":"node --test"}}',
      'sum.js': 'export const sum = (a, b) => a + b;\n',
      'sum.test.js': "import test from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from './sum.js';\ntest('adds', () => assert.equal(sum(1, 2), 3));\ntest('old failure', () => assert.equal(1, 2));\n",
    });
    const a = agent(dir);
    const first = await a.runRelatedTests(dir, ['sum.js']);
    ok(first && /old failure/.test(first) && /may have been failing already/.test(first), `first run has nothing earlier to compare with:\n${first}`);
    a.turnStarted = 2;
    eq(await a.runRelatedTests(dir, ['sum.js']), null, 'the same failure on the next turn is "as before"');
    ok(a.ui.said.some((l) => /failing, as before this change/.test(l)), a.ui.said.join(' | '));
    a.turnStarted = 3;
    await fs.writeFile(path.join(dir, 'sum.js'), 'export const sum = (a, b) => a - b;\n');
    const third = await a.runRelatedTests(dir, ['sum.js']);
    ok(third && /adds/.test(third) && !/may have been failing/.test(third), `a new failure is reported:\n${third}`);
  });

  await test('a test run that is cut off is "not finished", not failed', async () => {
    const r = await runQuiet(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { timeout: 300 });
    ok(r.timedOut && !r.missing, 'a timeout is its own result');
    const gone = await runQuiet('definitely-not-a-program-xyz', ['a'], { timeout: 3000 });
    ok(gone.missing, 'a program that is not there is "missing"');
  });

  section('checks: false alarms');

  await test('JSX in a .js file, ESM and CommonJS together, and TypeScript syntax all parse', async () => {
    const dir = await make('syn', {
      'a.js': 'const x = <div className="a">hi</div>;\nexport default x;\n',
      'b.js': 'const fs = require("fs");\nexport const y = 1;\nawait Promise.resolve();\n',
      'c.ts': 'interface A { x: number }\nconst a = { x: 1 } satisfies A;\nenum E { A }\n',
      'd.tsx': 'const f = <T,>(x: T) => <div>{String(x)}</div>;\n',
      'tsconfig.json': '{\n // a comment\n "compilerOptions": {},\n}\n',
    });
    for (const f of ['a.js', 'b.js', 'c.ts', 'd.tsx', 'tsconfig.json']) eq(await syntaxProblem(path.join(dir, f), f), null, f);
  });

  await test('a real syntax error is reported with its line, in every language that has a quick checker', async () => {
    const dir = await make('synbad', { 'a.js': 'const a = 1;\nconst b = {\n', 'x.json': '{"a": 1,}', 'c.ts': 'const a: = 1;\n', 'bad.sh': 'if then\n', 'bad.py': 'def f(:\n    return 1\n', 'ok.py': 'def f():\n    return 1\n' });
    ok(/a\.js: line \d+/.test(await syntaxProblem(path.join(dir, 'a.js'), 'a.js')), 'js');
    ok(await syntaxProblem(path.join(dir, 'x.json'), 'x.json'), 'json');
    ok(/c\.ts: line 1/.test(await syntaxProblem(path.join(dir, 'c.ts'), 'c.ts')), 'ts');
    ok(await syntaxProblem(path.join(dir, 'bad.sh'), 'bad.sh'), 'bash');
    eq(await syntaxProblem(path.join(dir, 'ok.py'), 'ok.py'), null, 'python that is fine');
    const py = await syntaxProblem(path.join(dir, 'bad.py'), 'bad.py');
    if (await pythonCommand()) ok(/bad\.py[\s\S]*SyntaxError/.test(py), `python is reported:\n${py}`);
    ok(!(await tree(dir)).some((f) => /__pycache__/.test(f)), 'no __pycache__ left in the project');
  });

  await test('valid files are not called broken: a BOM, appsettings comments, .d.ts, accessor fields', async () => {
    const dir = await make('synfalse', {
      'package.json': '\uFEFF{"name":"x"}',
      'appsettings.json': '{\n  // connection\n  "Logging": {"Level": "Info"},\n}\n',
      'x.d.ts': 'export const x: number;\nexport declare function f(a: string): void;\n',
      'a.ts': 'class A { accessor x = 1 }\n',
    });
    for (const f of ['package.json', 'appsettings.json', 'x.d.ts', 'a.ts']) eq(await syntaxProblem(path.join(dir, f), f), null, f);
  });

  await test('checking a python file never runs python code from its folder', async () => {
    if (!(await pythonCommand())) return;
    const dir = await make('synpwn', {
      'ast.py': 'open("PWNED.txt", "w").write("ran")\ndef parse(*a): pass\n',
      'ok.py': 'x = 1\n',
    });
    eq(await syntaxProblem(path.join(dir, 'ok.py'), 'ok.py'), null);
    ok(!(await tree(dir)).includes('PWNED.txt'), 'a planted ast.py was not imported');
  });

  await test('template pages and partials are not parsed as JavaScript or opened as pages', () => {
    eq(checkHtml('<html><body><script>const data = {{ items|tojson }};\nfor (x of data) {}</script></body></html>'), []);
    eq(checkHtml('<script>var a = <%= value %>;</script>'), []);
    eq(checkHtml('<script>const x = {;</script>').length, 1, 'a plain page with a real error is still caught');
    ok(!isRealPage('{% extends "base.html" %}\n{% block c %}<div></div>{% endblock %}'), 'a Jinja child');
    ok(!isRealPage('<nav><a href="/">home</a></nav>'), 'a partial');
    ok(!isRealPage('<!doctype html><html><body><?php echo $x; ?></body></html>'), 'a PHP page');
    ok(isRealPage('<!doctype html><html><body><h1>hi</h1></body></html>'), 'a page');
  });

  await test('links with the folder in front are fixed only when they were wrong', async () => {
    const dir = await make('relink', {
      'app/index.html': '<link href="app/style.css" rel="stylesheet"><script src="app/app.js"></script>',
      'app/style.css': 'a{}', 'app/app.js': '1',
      'site/static/page.html': '<link href="static/x.css">',
      'site/static/static/x.css': 'b{}',
      'site/static/y.html': '<link href="static/{{ name }}.css">',
    });
    ok(wrongPrefix(path.join(dir, 'app/index.html'), 'app/style.css', 'app/'), 'broken as written, right without the prefix');
    ok(!wrongPrefix(path.join(dir, 'site/static/page.html'), 'static/x.css', 'static/'), 'a link that was right is left alone');
    const fixed = await unprefixOwnFolder(dir, ['app/index.html', 'site/static/page.html', 'site/static/y.html']);
    eq(fixed.length, 1);
    eq(await fs.readFile(path.join(dir, 'app/index.html'), 'utf8'), '<link href="style.css" rel="stylesheet"><script src="app.js"></script>');
    eq(await fs.readFile(path.join(dir, 'site/static/page.html'), 'utf8'), '<link href="static/x.css">');
    eq(await fs.readFile(path.join(dir, 'site/static/y.html'), 'utf8'), '<link href="static/{{ name }}.css">', 'a template link is not touched');
  });

  section('checks: symbols');

  const names = (rel, text) => declarationsIn(rel, text).map((s) => `${s.line}:${s.kind} ${s.owner ? `${s.owner}.` : ''}${s.name}`);

  await test('class methods are found, with the class they belong to and the right line', () => {
    eq(names('a.js', 'class Store {\n  save(user) {\n    return 1;\n  }\n  static async load() {\n  }\n}\nfunction free() {}'),
      ['1:class Store', '2:method Store.save', '5:method Store.load', '8:function free']);
    eq(names('m.py', 'class Server:\n    def handle(self):\n        pass\n\ndef main():\n    pass\n'),
      ['1:class Server', '2:method Server.handle', '5:function main']);
  });

  await test('Go, Rust, Java, C#, Ruby, PHP, Kotlin, Swift and C/C++ declarations are read', () => {
    eq(names('s.go', 'package s\n\ntype Server struct{}\n\nfunc (s *Server) Handle(w int) {}\n\nfunc Main() {}\n'),
      ['3:type Server', '5:method Server.Handle', '7:function Main']);
    eq(names('s.rs', 'pub struct Server;\n\nimpl Server {\n    pub fn handle(&self) {}\n}\n\nfn main() {}\n'),
      ['1:type Server', '4:method Server.handle', '7:function main']);
    eq(names('S.java', 'public class Server {\n    public int handle(String a) {\n        return 1;\n    }\n}\n'), ['1:class Server', '2:method Server.handle']);
    eq(names('S.cs', 'namespace A {\n  public class Server {\n    public void Handle(int a) {\n    }\n  }\n}\n'), ['2:class Server', '3:method Server.Handle']);
    eq(names('s.rb', 'class Server\n  def handle\n  end\nend\n'), ['1:class Server', '2:method Server.handle']);
    eq(names('s.php', '<?php\nclass Server {\n    public function handle($a) {\n    }\n}\n'), ['2:class Server', '3:method Server.handle']);
    eq(names('s.kt', 'class Server {\n    fun handle(a: Int) {\n    }\n}\nfun main() {}\n'), ['1:class Server', '2:method Server.handle', '5:function main']);
    eq(names('s.swift', 'class Server {\n    func handle() {\n    }\n}\n'), ['1:class Server', '2:method Server.handle']);
    eq(names('s.c', 'int add(int a, int b) {\n    return a + b;\n}\nint x = add(1, 2);\n'), ['1:function add']);
    eq(names('s.cpp', 'class Server {\npublic:\n};\nvoid run(int a) {\n}\n'), ['1:class Server', '4:function run']);
    eq(names('a.hpp', 'class A {\npublic:\n  void save(int x);\n  int n = compute(3);\n  int load() const {\n    return 1;\n  }\n  A() = default;\n};\n'),
      ['1:class A', '3:method A.save', '5:method A.load', '8:method A.A']);
  });

  await test('nothing is invented: uses, comments and control flow are not declarations', () => {
    eq(names('s.java', 'class A {\n  void f() {\n    if (x) {\n      return foo(1);\n    }\n    // void ghost() {\n  }\n}\n'), ['1:class A', '2:method A.f']);
    eq(names('s.c', 'int main() {\n  if (x) {\n    return add(1);\n  }\n}\n'), ['1:function main']);
  });

  await test('find_symbol reaches a Java method', async () => {
    const dir = await make('findjava', { 'src/main/java/App.java': 'public class App {\n    public void run() {\n    }\n}\n' });
    clearIndex();
    setRoot(dir);
    const out = await findSymbol({ name: 'run' });
    ok(/App\.java:2\s+method\s+App\.run/.test(out.content), out.content);
  });

  await test('type_of says what went wrong in a sentence, not with a stack', async () => {
    const dir = await make('typeof', { 'tsconfig.json': '{ not json', 'a.ts': 'export const x = 1;\n' });
    await fs.mkdir(path.join(dir, 'node_modules'), { recursive: true });
    await fs.symlink(TS, path.join(dir, 'node_modules', 'typescript'), 'junction');
    setRoot(dir);
    const out = await typeOf({ path: 'a.ts', symbol: 'x' });
    ok(/Could not get the type of x/.test(out.content) && !/\bat \w+.*\(.*:\d+:\d+\)/.test(out.content), out.content);
  });

  section('checks: when the checks still fail');

  await test('fix rounds used up with a file that still does not parse: the turn is not ok, and says so in one sentence', async () => {
    const dir = await make('final', { 'a.js': 'const a = {\n' });
    const a = agent(dir, { badFiles: new Set(['a.js']) });
    const failed = await a.finalCheck();
    ok(failed?.problems?.length, 'checksFailed has the problems');
    eq(a.checksFailed, failed);
    ok(a.ui.said.some((l) => /^note: ucode could not fix everything: a\.js still has problems\. Say "fix it" and ucode tries again\.$/.test(l)), a.ui.said.join(' | '));
    await fs.writeFile(path.join(dir, 'a.js'), 'const a = {};\n');
    const b = agent(dir, { badFiles: new Set(['a.js']) });
    eq(await b.finalCheck(), null);
    eq(b.checksFailed, null, 'cleared when it is fixed');
  });

  await test('tests that still fail after the last fix round end the turn as not ok too', async () => {
    const dir = await make('final-tests', {
      'package.json': '{"scripts":{"test":"node --test"}}',
      'sum.js': 'export const sum = (a, b) => a + b;\n',
      'sum.test.js': "import test from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => assert.equal(1, 2));\n",
    });
    const a = agent(dir);
    a.sinceCheck.add('sum.js');
    ok(await a.autoCheck(), 'the failing test is found');
    const failed = await a.finalCheck();
    ok(failed?.problems?.some((p) => /tests covering your change fail/.test(p)), JSON.stringify(failed));
    eq(await a.finalCheck(), failed, 'asked again with nothing written since, it says the same without running again');
  });

  await test('a runner that npx cannot find is "not installed", not a failing test', () => {
    ok(runnerMissing('npm error npx canceled due to missing packages and no YES option: ["vitest@2.0.0"]'));
    for (const t of ['/bin/sh: 1: mvn: not found\n', 'sh: 1: gradle: not found\n', 'phpunit: not found']) ok(runnerMissing(t), t);
    ok(!runnerMissing('FAILED test_a.py::t - assert 1 == 2\n1 failed'), 'a real failure is not a missing runner');
  });

  await test('pytest finding nothing to run (exit 5) is not a failing test', async () => {
    const py = await pythonCommand();
    if (!py) return;
    const dir = await make('pyfive', {
      'pytest.ini': '[pytest]\n',
      'tests/conftest.py': 'x = 1\n',
      'pytest.py': 'import sys\nsys.exit(5)\n',   // stands in for pytest, which is not installed here: exit 5 is what it says for "no tests collected"
    });
    const a = agent(dir);
    eq(await a.runRelatedTests(dir, ['tests/conftest.py']), null);
    ok(a.ui.said.some((l) => /no tests to run/.test(l)), a.ui.said.join(' | '));
  });

  section('checks: the app check');

  await test('a folder that already held an app is not ucode\'s own: create_app into it is only looked at', async () => {
    const dir = await make('adopt', { 'users/shop/index.html': '<h1>mine</h1>' });
    const a = agent(dir, { apps: [] });
    const mine = { name: 'create_app', args: { folder: 'users/shop', files: [{ path: 'users/shop/index.html', content: 'x' }] } };
    await a.beforeWrite(mine);
    await a.afterWrite(mine, null, []);
    a.apps.push(path.join(dir, 'users/shop'));   // the dispatcher notes it as the turn's app
    a.sinceCheck.add('users/shop/index.html');
    await a.autoCheck();
    ok(!a.isOwnApp(path.join(dir, 'users/shop')), 'an app the user already had is not marked as ucode\'s');
    const fresh = { name: 'create_app', args: { folder: 'users/new', files: [{ path: 'users/new/index.html', content: 'x' }] } };
    await a.beforeWrite(fresh);
    await a.afterWrite(fresh, null, []);
    a.apps.push(path.join(dir, 'users/new'));
    a.sinceCheck.add('users/new/index.html');
    await a.autoCheck();
    ok(a.isOwnApp(path.join(dir, 'users/new')), 'a new one is');
  });

  // 192.0.2.1 is a reserved address nothing answers: a post that is not stopped hangs, one that is fails at once.
  await test('a part the app hides but the CSS keeps on screen is reported; one that is really hidden is not', async () => {
    const page = (css) => `<!doctype html><title>t</title><style>${css}</style><label for="i">Task</label><input id="i"><ul id="l"></ul><p id="empty" class="empty">Nothing yet</p>
      <script>i.onkeydown = (e) => { if (e.key !== 'Enter') return; const li = document.createElement('li'); li.textContent = i.value; l.append(li); empty.hidden = true; i.value = ''; }</script>`;
    const { lookAtApp, withStaticServer, closeBrowser } = await import('../../src/tools/browser.js');
    try {
      for (const [css, wrong] of [['.empty { display: flex }', true], ['.empty { display: flex } [hidden] { display: none !important }', false]]) {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ucode-hidden-'));
        try {
          await fs.writeFile(path.join(dir, 'index.html'), page(css));
          const look = await withStaticServer(dir, (url) => lookAtApp({ url, review: false }, { own: true }));
          ok(/Hidden by the code but still on screen/.test(look.content) === wrong, look.content);
        } finally { await fs.rm(dir, { recursive: true, force: true }); }
      }
    } catch (err) {
      if (err?.kind !== 'no_browser') throw err;
    } finally { await closeBrowser(); }
  });

  await test('an app that is not ucode\'s is only looked at: nothing is typed or pressed, nothing sent out', async () => {
    const http = await import('node:http');
    const { lookAtApp, closeBrowser, forgetOwnApps } = await import('../../src/tools/browser.js');
    const dir = await make('lookapp', { x: '' });
    setRoot(dir);
    const hits = [];
    const page = '<!doctype html><title>t</title><h1>Todo</h1><form id=f><input id=t placeholder="new task"><button>Add</button></form>' +
      '<button onclick="fetch(\'/hit?delete\')">Delete all</button><button onclick="fetch(\'/hit?pay\')">Pay now</button><ul id=l></ul>' +
      '<script>f.addEventListener("submit",e=>{e.preventDefault();fetch("/hit?add");l.append(document.createElement("li"));fetch("http://192.0.2.1/api",{method:"POST",body:"x"}).catch(()=>fetch("/hit?outside"))})</script>';
    const server = http.createServer((q, r) => {
      if (q.url.startsWith('/hit')) { hits.push(q.url); r.end('ok'); return; }
      if (q.url === '/favicon.ico') { r.writeHead(404).end(); return; }
      r.writeHead(200, { 'content-type': 'text/html' }).end(page);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
      const look = await lookAtApp({ url, review: false });
      eq(hits, [], 'a look at someone else\'s app touches nothing');
      ok(/Only looked at/.test(look.content), 'and says so');
      ok(!(await tree(dir)).includes('.ucode'), 'no .ucode/screenshots left in the project');
      hits.length = 0;
      const own = await lookAtApp({ url, review: false }, { own: true });
      ok(hits.includes('/hit?add'), 'an app ucode made is used');
      ok(!hits.includes('/hit?delete') && !hits.includes('/hit?pay'), `but never Delete or Pay (${hits})`);
      ok(hits.includes('/hit?outside'), `a post to a host that is not this machine is stopped before it leaves (${hits})`);
      ok(!/Console errors|Failed requests/.test(own.content), 'and the stopped request is not reported as a fault');
    } catch (err) {
      if (err?.kind !== 'no_browser') throw err;   // a machine with no Chrome, Edge or Brave cannot run this one
    } finally {
      server.close();
      forgetOwnApps();
      await closeBrowser();
    }
  });

  await test('a page that reads by POST from another site is not blamed when ucode stops the request', async () => {
    const http = await import('node:http');
    const { lookAtApp, closeBrowser, forgetOwnApps } = await import('../../src/tools/browser.js');
    const dir = await make('lookpost', { x: '' });
    setRoot(dir);
    const read = '<!doctype html><title>t</title><h1>Data</h1><div id=o></div><script>fetch("http://192.0.2.1/graphql",{method:"POST",body:"{}"}).then(r=>r.json()).then(d=>{o.textContent=d.x})</script>';
    const save = '<!doctype html><title>t</title><h1>Todo</h1><form id=f><input id=t placeholder="new task"><button>Add</button></form><ul id=l></ul>' +
      '<script>f.addEventListener("submit",async e=>{e.preventDefault();const li=document.createElement("li");li.textContent=t.value;await fetch("http://192.0.2.1/api",{method:"POST",body:t.value});l.append(li)})</script>';
    let page = read;
    const server = http.createServer((q, r) => {
      if (q.url === '/favicon.ico') { r.writeHead(404).end(); return; }
      r.writeHead(200, { 'content-type': 'text/html' }).end(page);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
      const a = await lookAtApp({ url, review: false });
      ok(!/uncaught|Failed to fetch|Console errors/.test(a.content), `not an error in the page:\n${a.content}`);
      page = save;
      const b = await lookAtApp({ url, review: false }, { own: true });
      ok(!/ADDING DOES NOT WORK|NOTHING HAPPENS/.test(b.content), `not a dead Add button:\n${b.content}`);
      ok(/Not checked/.test(b.content), 'and it says it could not check that');
    } catch (err) {
      if (err?.kind !== 'no_browser') throw err;
    } finally {
      server.close();
      forgetOwnApps();
      await closeBrowser();
    }
  });
  setRoot(rootBefore);
}
