/**
 * race.js — the same jobs, the same AI model, ucode against another agent.
 *
 *   node test/evals/race.js --selfcheck
 *   node test/evals/race.js --agents ucode,opencode --runs 3 --out results.json [job ...]
 *
 * The server, model and key come from UCODE_BASE_URL, UCODE_MODEL and
 * UCODE_API_KEY in ~/.ucode/.env. Both agents talk to a counter on this
 * computer that adds the key, so neither ever holds it and both are measured
 * the same way. Each run gets an empty home, so no personal setup helps either.
 * Every run is written to --out as it ends, losses included.
 */
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JOBS } from './jobs.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const opt = (name, or) => { const i = argv.indexOf(`--${name}`); return i < 0 ? or : argv.splice(i, 2)[1]; };
const selfcheck = argv.includes('--selfcheck');
const AGENTS = opt('agents', 'ucode,opencode').split(',');
const RUNS = Number(opt('runs', 1));
const AT_ONCE = Number(opt('at-once', 2));
const LIMIT_MS = Number(opt('seconds', 240)) * 1000;
const OUT = opt('out', null);
const names = argv.filter((a) => !a.startsWith('--'));
const jobs = names.length ? JOBS.filter((j) => names.includes(j.name)) : JOBS;

const put = async (dir, files) => {
  for (const [f, t] of Object.entries(files ?? {})) { await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true }); await fs.writeFile(path.join(dir, f), t); }
};
const sh = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
const tree = (dir, at = '') => readdirSync(path.join(dir, at), { withFileTypes: true }).flatMap((e) => {
  const rel = at ? `${at}/${e.name}` : e.name;
  if (e.name === '.git') return [];
  return e.isDirectory() ? tree(dir, rel) : [[rel, readFileSync(path.join(dir, rel)).toString('latin1')]];
});

async function setUp(job) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `race-${job.name}-`)));
  const dir = path.join(base, 'project'); const home = path.join(base, 'home');
  await fs.mkdir(dir); await fs.mkdir(home);
  await put(dir, job.files);
  if (job.git) {
    sh(dir, 'init', '-q'); sh(dir, 'config', 'user.name', 'Race'); sh(dir, 'config', 'user.email', 'race@example.com');
    sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'start'); await put(dir, job.dirty);
  }
  return { base, dir, home, before: new Map(tree(dir)) };
}

/** What is wrong with the result, or null. */
async function judge(job, { dir, before }, run) {
  const now = new Map(tree(dir));
  for (const f of job.unchanged ? before.keys() : job.keep ?? []) if (now.get(f) !== before.get(f)) return `${f} was changed or deleted`;
  try { return await job.check(dir, run); } catch (err) { return `check: ${err.message}`.slice(0, 200); }
}
const clean = (base) => fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});

if (selfcheck) {
  let bad = 0;
  await Promise.all(jobs.map(async (job) => {
    const p = await setUp(job);
    const untouched = await judge(job, p, { answer: '' });
    if (typeof job.good === 'function') job.good(p.dir); else await put(p.dir, job.good);
    const solved = job.good ? await judge(job, p, { answer: '' }) : null;
    if (!untouched || solved) { bad++; console.log(`  ${job.name}: ${untouched ? '' : 'passes with nothing done; '}${solved ? `the right answer fails: ${solved}` : ''}`); }
    await clean(p.base);
  }));
  console.log(bad ? `  ${bad} bad checks` : `  all ${jobs.length} checks fail on the untouched files and pass on a right answer`);
  process.exit(bad ? 1 : 0);
}

const env = Object.fromEntries(readFileSync(path.join(os.homedir(), '.ucode', '.env'), 'utf8').split(/\r?\n/)
  .map((l) => /^\s*(UCODE_\w+)\s*=\s*"?([^"]*?)"?\s*$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
const upstream = env.UCODE_BASE_URL?.replace(/\/$/, ''); const model = env.UCODE_MODEL;
if (!upstream || !model) { console.error('  UCODE_BASE_URL and UCODE_MODEL are not set in ~/.ucode/.env'); process.exit(2); }

/** The counter in the middle: /<run id>/v1/... goes to the real server with the key added. */
const counts = new Map();
const middle = http.createServer((req, res) => {
  const [, id, rest] = /^\/([\w.-]+)\/v1(\/.*)$/.exec(req.url) ?? [];
  const c = counts.get(id);
  if (!c) { res.writeHead(404).end(); return; }
  const parts = []; req.on('data', (d) => parts.push(d));
  req.on('end', async () => {
    const chat = rest.startsWith('/chat/completions');
    let body = Buffer.concat(parts);
    if (chat) { c.requests++; const j = JSON.parse(body); j.model = model; body = JSON.stringify(j); c.sent += body.length; }
    try {
      const gone = new AbortController(); res.on('close', () => gone.abort());
      const up = await fetch(upstream + rest, { method: req.method, headers: { authorization: `Bearer ${env.UCODE_API_KEY}`, 'content-type': 'application/json' }, body: req.method === 'GET' ? undefined : body, signal: gone.signal });
      if (!up.ok) c.errors[up.status] = (c.errors[up.status] ?? 0) + 1;
      const keep = {}; for (const h of ['content-type', 'retry-after']) if (up.headers.get(h)) keep[h] = up.headers.get(h);
      res.writeHead(up.status, keep);
      let tail = '';
      for await (const chunk of up.body ?? []) { res.write(chunk); tail = (tail + Buffer.from(chunk).toString('latin1')).slice(-4000); }
      const n = (k) => Number([...tail.matchAll(new RegExp(`"${k}":\\s*(\\d+)`, 'g'))].at(-1)?.[1] ?? 0);
      if (chat) { c.tokensIn += n('prompt_tokens'); c.tokensOut += n('completion_tokens'); }
      res.end();
    } catch { if (!res.destroyed) c.errors.network = (c.errors.network ?? 0) + 1; if (!res.headersSent) res.writeHead(502); res.end(); }
  });
});
await new Promise((r) => middle.listen(0, '127.0.0.1', r));
const local = (id) => `http://127.0.0.1:${middle.address().port}/${id}/v1`;

/** How each agent is started. A path as the name runs that copy of ucode, to compare versions. */
async function command(agent, job, p, id) {
  if (agent === 'opencode') {
    const conf = path.join(p.home, '.config', 'opencode'); await fs.mkdir(conf, { recursive: true });
    await fs.writeFile(path.join(conf, 'opencode.json'), JSON.stringify({
      $schema: 'https://opencode.ai/config.json', model: 'race/race', small_model: 'race/race', autoupdate: false, share: 'disabled', permission: 'allow',
      provider: { race: { npm: '@ai-sdk/openai-compatible', name: 'race', options: { baseURL: local(id), apiKey: 'none' }, models: { race: { name: 'race', tool_call: true, limit: { context: 1_000_000, output: 32_000 } } } } },
    }));
    return { exe: process.env.OPENCODE_EXE ?? 'opencode', args: ['run', '--standalone', '--auto', '--format', 'json', '-m', 'race/race', job.prompt], env: {} };
  }
  const at = agent === 'ucode' ? ROOT : agent;
  return { exe: process.execPath, args: [path.join(at, 'ucode.js'), '-p', job.prompt, '--json', '--yes', '-C', p.dir], env: { UCODE_BASE_URL: local(id), UCODE_MODEL: model, UCODE_API_KEY: 'none', UCODE_OPEN: '0', UCODE_NO_UPDATE: '1' } };
}

function answerOf(agent, stdout) {
  const lines = stdout.trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (agent !== 'opencode') return lines.at(-1)?.answer ?? '';
  return lines.filter((l) => l.type === 'text').map((l) => l.part?.text ?? '').join('\n');
}

const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(UCODE_|OPENCODE_(?!EXE)|OPENAI|ANTHROPIC|OPENROUTER|GEMINI|NVIDIA|XDG_|VERCEL)/i.test(k)));

async function once(agent, job, n) {
  const id = `${path.basename(agent)}-${job.name}-${n}`.replace(/[^\w.-]/g, '_');
  const c = { requests: 0, sent: 0, tokensIn: 0, tokensOut: 0, errors: {} }; counts.set(id, c);
  const p = await setUp(job); const cmd = await command(agent, job, p, id); const from = Date.now();
  const r = await new Promise((resolve) => {
    const child = spawn(cmd.exe, cmd.args, { cwd: p.dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...baseEnv, HOME: p.home, USERPROFILE: p.home, XDG_CONFIG_HOME: path.join(p.home, '.config'), XDG_DATA_HOME: path.join(p.home, '.local', 'share'), XDG_STATE_HOME: path.join(p.home, '.local', 'state'), XDG_CACHE_HOME: path.join(p.home, '.cache'), PYTHONDONTWRITEBYTECODE: '1', ...cmd.env } });
    let out = ''; let err = ''; let late = false;
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { late = true; if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); else child.kill('SIGKILL'); }, LIMIT_MS);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: e.message, late }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err, late }); });
  });
  const ms = Date.now() - from; const answer = answerOf(agent, r.out);
  let problem = await judge(job, p, { answer });
  if (r.late) problem = `${problem ? `${problem}; ` : ''}ran out of time`;
  // The server refusing to answer is nobody's loss: such a run is marked, and not scored.
  const starved = Boolean(problem) && !r.late && (c.requests === 0 || Object.values(c.errors).reduce((a, b) => a + b, 0) >= c.requests);
  await clean(p.base);
  return { agent: path.basename(agent), job: job.name, run: n, pass: !problem, problem, starved, seconds: Math.round(ms / 100) / 10, code: r.code, ...c, answer: answer.slice(0, 1500), ...(problem ? { stderr: r.err.slice(-800) } : {}) };
}

const queue = [];
for (let n = 1; n <= RUNS; n++) for (const job of jobs) for (const agent of n % 2 ? AGENTS : [...AGENTS].reverse()) queue.push([agent, job, n]);
const results = OUT && existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : [];
const had = (a, j, n) => results.some((r) => r.agent === path.basename(a) && r.job === j.name && r.run === n && !r.starved);
const todo = queue.filter((q) => !had(...q));
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (let q; (q = todo.shift());) {
    const r = await once(...q); results.push(r);
    if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 1));
    console.log(`  ${r.agent.padEnd(10)} ${r.job.padEnd(16)} ${r.starved ? 'NO SERVER' : r.pass ? 'pass' : `FAIL ${r.problem}`}  ${r.seconds}s ${r.requests} requests ${JSON.stringify(r.errors) === '{}' ? '' : JSON.stringify(r.errors)}`);
  }
}));
middle.close();
console.log('');
for (const a of new Set(results.map((r) => r.agent))) {
  const mine = results.filter((r) => r.agent === a && !r.starved); const sum = (k) => mine.reduce((s, r) => s + r[k], 0); const per = (k) => Math.round(sum(k) / Math.max(1, mine.length));
  console.log(`  ${a.padEnd(10)} ${mine.filter((r) => r.pass).length}/${mine.length} jobs · ${per('seconds')}s, ${Math.round(sum('requests') / Math.max(1, mine.length) * 10) / 10} requests, ${Math.round(per('tokensIn') / 1000)}k tokens read a job`);
}
