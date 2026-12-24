// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * tests.js — running the tests a change actually affects.
 *
 * A project's whole suite is too slow to run after every edit, and running
 * nothing means the model learns a change was wrong from the user rather than
 * from the code. Both vitest and jest can be asked which tests reach a given
 * file and run only those, which is usually a second or two.
 *
 * Nothing is installed to make this work. If the project has no test runner,
 * or has one that cannot answer "which tests cover this file", the checks
 * stay as they were: this adds a signal where one is available, and is silent
 * where it is not.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { walk } from '../tools/shared.js';
import { onPath, pythonCommand } from './quiet.js';

const has = (deps, name) => Boolean(deps[name]);
const at = (dir, f) => fs.access(path.join(dir, f)).then(() => true, () => false);
const read = (dir, f) => fs.readFile(path.join(dir, f), 'utf8').catch(() => '');

/** A file that is itself a test, and so is its own related test. */
export const isTestFile = (rel) =>
  /(?:^|[\\/])(?:__tests__|tests?)[\\/]/.test(rel) || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(rel) ||
  /(?:^|[\\/])test_[^\\/]+\.py$/i.test(rel) || /_test\.py$/i.test(rel) ||
  /_test\.go$/.test(rel) || /(?:Tests?|IT)\.(?:java|kt|cs|php)$/.test(rel) || /(?:_spec|_test)\.rb$/.test(rel);

/**
 * Which runner this project uses, read from the project's own files. Runners
 * that can be pointed at the tests for a file are named; null when there is
 * none worth running.
 */
export async function testRunnerFor(dir) {
  const raw = await fs.readFile(path.join(dir, 'package.json'), 'utf8').catch(() => null);
  if (raw) {
    let pkg;
    try { pkg = JSON.parse(raw); } catch { pkg = null; }
    if (pkg) {
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      const script = String(pkg.scripts?.test ?? '');
      if (has(deps, 'vitest') || /\bvitest\b/.test(script)) return 'vitest';
      if (has(deps, 'jest') || /\bjest\b/.test(script)) return 'jest';
      if (has(deps, 'mocha') || /\bmocha\b/.test(script)) return 'mocha';
      if (/\bnode\s+(?:--[\w-]+\s+)*--test\b/.test(script)) return 'node';
      // A plain script ("node test.js") cannot be pointed at a file, but it is this project's own check.
      if (script.trim() && !/no test specified/i.test(script)) return 'npm';
    }
  }
  const mentionsPytest = async (f) => /pytest/i.test(await read(dir, f));
  if (await at(dir, 'pytest.ini') || await mentionsPytest('pyproject.toml') || await mentionsPytest('setup.cfg') || await mentionsPytest('tox.ini')) return 'pytest';
  if (await at(dir, 'go.mod')) return 'go';
  if (await at(dir, 'Cargo.toml')) return 'cargo';
  if (await at(dir, 'pom.xml')) return 'maven';
  if (await at(dir, 'build.gradle') || await at(dir, 'build.gradle.kts')) return 'gradle';
  if (await at(dir, 'phpunit.xml') || await at(dir, 'phpunit.xml.dist')) return 'phpunit';
  if (await at(dir, 'Gemfile')) {
    if (await at(dir, '.rspec') || await at(dir, 'spec')) return 'rspec';
    if (await at(dir, 'test')) return 'minitest';
  }
  const names = await fs.readdir(dir).catch(() => []);
  if (names.some((n) => /\.(?:sln|csproj|fsproj)$/i.test(n))) return 'dotnet';
  return null;
}

/** The command that runs everything, for telling the model how this project checks itself. */
export async function fullCommand(dir) {
  const runner = await testRunnerFor(dir);
  const wrapper = async (unix, win, plain) => (await at(dir, process.platform === 'win32' ? win : unix)) ? (process.platform === 'win32' ? win : `./${unix}`) : plain;
  switch (runner) {
    case 'pytest': return `${(await pythonCommand())?.join(' ') ?? 'python'} -m pytest`;
    case 'go': return 'go test ./...';
    case 'cargo': return 'cargo test';
    case 'maven': return `${await wrapper('mvnw', 'mvnw.cmd', 'mvn')} test`;
    case 'gradle': return `${await wrapper('gradlew', 'gradlew.bat', 'gradle')} test`;
    case 'dotnet': return 'dotnet test';
    case 'rspec': return 'bundle exec rspec';
    case 'minitest': return 'bundle exec rake test';
    case 'phpunit': return (await at(dir, 'vendor/bin/phpunit')) ? 'vendor/bin/phpunit' : 'phpunit';
    case 'vitest': return 'npx vitest run';
    case 'jest': return 'npx jest';
    case 'mocha': return 'npx mocha';
    case 'node': return 'node --test';
    case 'npm': return 'npm test';
    default: return null;
  }
}

/**
 * Quote a path for a shell, and use forward slashes so Windows agrees. A
 * name with a quote, `$`, backtick, `%` or newline in it is not passed on:
 * the command line is the one place a file name could become a command.
 */
const arg = (p) => (/["`$%!\n\r]/.test(p) ? null : `"${p.replace(/\\/g, '/')}"`);
const args = (list) => list.map(arg).filter(Boolean).join(' ');

/**
 * The command that runs only the tests reaching these files, or null when
 * this runner cannot narrow it down.
 *
 * pytest has no "which tests cover this file", so it gets the test files from
 * among those changed — enough to catch a test edited into failing, and
 * honest about being less than the others. relatedCommandFor adds the tests
 * whose names match a changed source file.
 */
export function relatedCommand(runner, files, { python = 'python' } = {}) {
  const list = files.filter(Boolean);
  if (!list.length) return null;

  if (runner === 'npm') return list.some((f) => /\.(?:[cm]?[jt]sx?|json|vue|svelte)$/i.test(f)) ? 'npm test --silent' : null;
  if (runner === 'vitest') {
    return `npx --no-install vitest related --run --passWithNoTests ${args(list)}`;
  }
  if (runner === 'jest') {
    return `npx --no-install jest --findRelatedTests --passWithNoTests --silent ${args(list)}`;
  }
  if (runner === 'pytest') {
    const tests = list.filter((f) => /\.py$/i.test(f) && isTestFile(f));
    return tests.length ? `${python} -m pytest -q ${args(tests)}` : null;
  }
  if (runner === 'mocha') {
    const tests = list.filter(isTestFile);
    return tests.length ? `npx --no-install mocha ${args(tests)}` : null;
  }
  if (runner === 'node') {
    const tests = list.filter(isTestFile);
    return tests.length ? `node --test ${args(tests)}` : null;
  }
  // Go tests a package at a time: exactly the packages that hold the changed files.
  if (runner === 'go') {
    const dirs = [...new Set(list.filter((f) => /\.go$/i.test(f)).map((f) => path.dirname(f).replace(/\\/g, '/')))];
    if (!dirs.length) return null;
    return `go test ${dirs.map((d) => (d === '.' ? '.' : `./${d}`)).join(' ')}`;
  }
  // Rust cannot say which tests reach a file, but a test's name carries its module path.
  if (runner === 'cargo') {
    const rs = list.filter((f) => /\.rs$/i.test(f));
    if (!rs.length) return null;
    const whole = rs.some((f) => /(?:^|\/)(?:lib|main|mod)\.rs$/.test(f.replace(/\\/g, '/')) || /^(?:src\/)?(?:lib|main)\.rs$/.test(f));
    const tests = rs.filter((f) => /(?:^|\/)tests\/[^/]+\.rs$/.test(f.replace(/\\/g, '/'))).map((f) => path.basename(f, '.rs'));
    if (!whole && tests.length === rs.length) return `cargo test --quiet ${tests.map((t) => `--test ${t}`).join(' ')}`;
    if (!whole) return `cargo test --quiet ${[...new Set(rs.map((f) => path.basename(f, '.rs')).filter((n) => !tests.includes(n)))].slice(0, 1).join(' ')}`;
    return 'cargo test --quiet';
  }
  return null;
}

/** What a changed source file's test is probably called, per language. */
const TEST_NAMES = {
  pytest: (b) => [`test_${b}.py`, `${b}_test.py`],
  maven: (b) => [`${b}Test.java`, `${b}Tests.java`, `${b}IT.java`, `${b}Test.kt`],
  gradle: (b) => [`${b}Test.java`, `${b}Tests.java`, `${b}Test.kt`],
  dotnet: (b) => [`${b}Tests.cs`, `${b}Test.cs`],
  rspec: (b) => [`${b}_spec.rb`],
  minitest: (b) => [`${b}_test.rb`, `test_${b}.rb`],
  phpunit: (b) => [`${b}Test.php`],
  mocha: (b) => ['js', 'ts', 'mjs', 'cjs', 'jsx', 'tsx'].flatMap((e) => [`${b}.test.${e}`, `${b}.spec.${e}`]),
  node: (b) => ['js', 'ts', 'mjs', 'cjs'].flatMap((e) => [`${b}.test.${e}`, `${b}.spec.${e}`]),
};

/**
 * Like relatedCommand, but a changed source file brings its own tests along
 * when they can be found by name (foo.py -> test_foo.py, Foo.java ->
 * FooTest.java). `files` are relative to `dir`. Null when there is nothing to run.
 */
export async function relatedCommandFor(dir, runner, files) {
  const python = (await pythonCommand())?.join(' ') ?? 'python';
  const named = TEST_NAMES[runner];
  let list = files.filter(Boolean);
  if (named) {
    const wanted = new Set(list.filter((f) => !isTestFile(f)).flatMap((f) => named(path.basename(f).replace(/\.[^.]+$/, ''))));
    if (wanted.size) {
      const all = await walk(dir, { limit: 20_000 });
      list = [...new Set([...list, ...all.filter((f) => wanted.has(path.posix.basename(f)))])];
    }
  }
  const tests = list.filter((f) => isTestFile(f));
  const cls = (f) => path.basename(f).replace(/\.[^.]+$/, '');
  const wrap = async (unix, win, plain) => (await at(dir, process.platform === 'win32' ? win : unix)) ? (process.platform === 'win32' ? win : `./${unix}`) : plain;
  switch (runner) {
    case 'pytest': {
      const cmd = relatedCommand('pytest', list, { python });
      if (!cmd) return null;
      // The project's own way of running python: uv, poetry or a venv beat the global one.
      if (await at(dir, 'uv.lock') && onPath('uv')) return cmd.replace(`${python} -m pytest`, 'uv run pytest');
      if (await at(dir, 'poetry.lock') && onPath('poetry')) return cmd.replace(`${python} -m pytest`, 'poetry run pytest');
      for (const v of ['.venv', 'venv']) {
        const exe = process.platform === 'win32' ? `${v}/Scripts/python.exe` : `${v}/bin/python`;
        if (await at(dir, exe)) return cmd.replace(`${python} -m pytest`, `"${exe}" -m pytest`);
      }
      return cmd;
    }
    case 'maven': return tests.length ? `${await wrap('mvnw', 'mvnw.cmd', 'mvn')} -q -B test -Dtest=${[...new Set(tests.map(cls))].join(',')} -DfailIfNoTests=false` : null;
    case 'gradle': return tests.length ? `${await wrap('gradlew', 'gradlew.bat', 'gradle')} test -q ${[...new Set(tests.map(cls))].map((c) => `--tests "*${c}"`).join(' ')}` : null;
    case 'dotnet': return tests.length ? `dotnet test --nologo -v q --filter "${[...new Set(tests.map(cls))].map((c) => `FullyQualifiedName~${c}`).join('|')}"` : null;
    case 'rspec': return tests.length ? `bundle exec rspec ${args(tests)}` : null;
    case 'minitest': return tests.length ? `bundle exec ruby -Itest ${args(tests)}` : null;
    case 'phpunit': return tests.length ? `${(await at(dir, 'vendor/bin/phpunit')) ? 'vendor/bin/phpunit' : 'phpunit'} ${args(tests)}` : null;
    default: return relatedCommand(runner, list, { python });
  }
}

/** The program a runner needs on the machine, or null when npx finds its own. */
export function toolFor(runner) {
  return { go: 'go', cargo: 'cargo', maven: null, gradle: null, dotnet: 'dotnet', rspec: 'bundle', minitest: 'bundle', phpunit: null }[runner] ?? null;
}

/**
 * Does this output say the runner is not installed, rather than that a test
 * failed? Only a short output can: a real run prints test results.
 */
export function runnerMissing(output) {
  const out = String(output ?? '');
  if (out.length > 800 || /\b\d+\s+(?:passed|failed|tests?)\b/i.test(out)) return false;
  return /No module named pytest|could not determine executable|command not found|is not recognized as an internal|Cannot find module|not found:|cannot find the path|ENOENT|canceled due to missing packages/i.test(out)
    || /(?:^|\n)(?:\S+: \d+: )?[\w.\/-]+: not found\s*(?:\n|$)/.test(out);   // dash says "mvn: not found"
}

/** The names of the tests that failed, as far as this runner's output shows them. */
export function failedNames(runner, output) {
  const names = new Set();
  const take = (re) => { for (const m of String(output ?? '').matchAll(re)) names.add(m[1].trim()); };
  if (runner === 'pytest') take(/^FAILED\s+(\S+)/gm);
  else if (runner === 'go') take(/^\s*--- FAIL:\s+(\S+)/gm);
  else if (runner === 'cargo') take(/^test\s+(\S+)\s+\.\.\.\s+FAILED/gm);
  else if (runner === 'jest' || runner === 'mocha') { take(/^\s*●\s+(?!Console\b|Test suite failed)(.+)$/gm); take(/^\s*\d+\)\s+(.+)$/gm); }
  else if (runner === 'vitest') take(/^\s*(?:FAIL|✗|×|✕)\s+(.+?)(?:\s+\d+ms)?$/gm);
  else if (runner === 'node' || runner === 'npm') { take(/^\s*[✖✗×]\s+(.+?)(?:\s+\(\d[\d.]*ms\))?$/gm); take(/^\s*not ok \d+ - (.+)$/gm); } // Node 22 prints the second form
  else take(/^\s*(?:FAILED|FAIL|Failed)[:\s]+(.+)$/gm);
  return [...names];
}

/**
 * Where each changed file's tests run: the nearest folder at or above it,
 * not above `root`, that has a runner of its own. { dir, runner, files } each,
 * files relative to dir. A monorepo's packages each get their own run.
 */
export async function testGroups(root, files) {
  const groups = new Map();
  const seen = new Map();
  const base = path.resolve(root);
  for (const rel of files) {
    let d = path.dirname(path.resolve(base, rel));
    for (let i = 0; i < 20; i++) {
      if (!seen.has(d)) seen.set(d, await testRunnerFor(d));
      if (seen.get(d)) {
        const g = groups.get(d) ?? { dir: d, runner: seen.get(d), files: [] };
        g.files.push(path.relative(d, path.resolve(base, rel)).replace(/\\/g, '/'));
        groups.set(d, g);
        break;
      }
      if (d === base || path.dirname(d) === d) break;
      d = path.dirname(d);
    }
  }
  return [...groups.values()];
}

/** The failing part of a test run, kept to what a model can act on. */
export function summariseFailures(runner, output, limit = 40) {
  const lines = String(output ?? '').split('\n');
  const interesting = lines.filter((l) =>
    !/node:internal|node_modules/.test(l) && (
    /^\s*(?:✗|×|✕|✖|not ok|error:|FAIL|●|E\s|_{3,}|AssertionError|Expected|Received|at\s)/.test(l) ||
    /\b\d+ failed\b/i.test(l) || /^FAILED /.test(l))
  );
  const kept = (interesting.length ? interesting : lines.filter((l) => l.trim())).slice(0, limit);
  return kept.join('\n');
}
