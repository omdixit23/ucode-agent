// From opencode, round two: fold on what is sent, AGENTS.md, read_url, ask_user.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Agent } from '../../src/core/loop.js';
import { loadMemory } from '../../src/core/context.js';
import { readUrl, privateAddress, htmlText } from '../../src/tools/web.js';

export default async function ({ test, section, ok, eq, tmp }) {
  section('from opencode, round two');

  // A conversation of read steps; each result `size` characters.
  const steps = (n, size) => Array.from({ length: n }, (_, i) => [
    { role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 'read_file', args: { path: `f${i}.js` } }] },
    { role: 'tool', toolCallId: `c${i}`, name: 'read_file', content: 'x'.repeat(size) },
  ]).flat();
  const foldTried = async (working) => {
    const notes = [];
    const ui = { note: (t) => notes.push(String(t)), startSpinner() {}, stopSpinner() {} };
    const stopped = new AbortController();
    stopped.abort(); // a summary request, if one is made, fails at once instead of going out
    await Agent.prototype.maybeFold.call({ working: [{ role: 'user', content: 'go' }, ...working], ui, abort: stopped, reads: new Map() });
    return notes.some((n) => /summarize/.test(n));
  };

  await test('old results already trimmed before sending do not cost a summary request', async () => {
    ok(!(await foldTried(steps(12, 50_000))), 'ten old 50k reads are cut to 300 characters each when sent');
  });

  await test('a conversation still too big after trimming is summarized as before', async () => {
    ok(await foldTried(steps(6, 150_000)), 'the newest three steps alone are over the line');
  });

  await test('AGENTS.md, else CLAUDE.md, is followed - and UCODE.md still has the last word', async () => {
    const dir = path.join(tmp, 'agents-md');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'CLAUDE.md'), 'claude rules');
    let memory = await loadMemory(dir);
    ok(memory.includes('From ./CLAUDE.md') && memory.includes('claude rules'), memory);
    await fs.writeFile(path.join(dir, 'AGENTS.md'), 'agents rules');
    await fs.writeFile(path.join(dir, 'UCODE.md'), 'ucode rules');
    memory = await loadMemory(dir);
    ok(!memory.includes('claude rules'), 'CLAUDE.md is only the fallback');
    ok(memory.indexOf('agents rules') < memory.indexOf('ucode rules'), 'UCODE.md comes after, so it wins');
  });

  const publicDns = async (h) => ({ 'docs.example.com': ['93.184.216.34'], 'evil.example.com': ['10.0.0.7'], localhost: ['127.0.0.1'] }[h] ?? [h]);
  const page = (body, init = {}) => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, ...init });

  await test('read_url gives back the words on a public page, without scripts or styles', async () => {
    const html = '<html><head><title>t</title><style>p{}</style></head><body><h1>Install</h1><script>steal()</script><p>Run npm&nbsp;i &amp; go &#x2713;</p></body></html>';
    const out = await readUrl({ url: 'https://docs.example.com/x' }, { fetchImpl: async () => page(html), lookup: publicDns });
    ok(out.content.includes('Install') && out.content.includes('Run npm i & go ✓'), out.content);
    ok(!/steal|p\{\}/.test(out.content), 'script and style are gone');
    eq(htmlText('a<br>b'), 'a\nb');
    eq(htmlText('hel<b>lo</b> <td>a</td><td>b</td>'), 'hello a b');
    for (const bad of ['<script '.repeat(40_000), '<!--'.repeat(60_000), '<'.repeat(250_000)]) {
      const t = Date.now();
      htmlText(bad);
      ok(Date.now() - t < 1500, 'a hostile page is one pass, not hours');
    }
  });

  await test('read_url never reads this computer, a private network, or a link with a password', async () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) ok(privateAddress(ip), ip);
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '172.32.0.1']) ok(!privateAddress(ip), ip);
    const never = async () => { throw new Error('nothing should be fetched'); };
    for (const url of ['http://localhost:3000', 'http://127.0.0.1/', 'http://[::1]/', 'https://evil.example.com/', 'file:///etc/passwd', 'https://me:pw@docs.example.com/', 'ftp://docs.example.com/']) {
      const err = await readUrl({ url }, { fetchImpl: never, lookup: publicDns }).catch((e) => e);
      eq(err?.kind, 'refused_url', url);
    }
    const hops = async (u) => (u.includes('docs') ? new Response('', { status: 302, headers: { location: 'http://10.0.0.5/admin' } }) : page('secret'));
    eq((await readUrl({ url: 'https://docs.example.com/' }, { fetchImpl: hops, lookup: publicDns }).catch((e) => e))?.kind, 'refused_url', 'a redirect to a private address');
    for (const ip of ['64:ff9b::a9fe:a9fe', '2002:7f00:1::', '::7f00:1', '198.18.0.1', '192.0.0.8']) ok(privateAddress(ip), ip);
    // The connection itself refuses a private address, whatever the first lookup said (rebinding).
    eq((await readUrl({ url: 'http://localhost:9/' }, { lookup: async () => ['93.184.216.34'] }).catch((e) => e))?.kind, 'refused_url', 'checked again as it connects');
  });

  await test('read_url stops at its size cap and reports a timeout instead of hanging', async () => {
    const big = new ReadableStream({ start(c) { for (let i = 0; i < 7; i++) c.enqueue(new TextEncoder().encode('a'.repeat(1024 * 1024))); c.close(); } });
    const out = await readUrl({ url: 'https://docs.example.com/big' }, { fetchImpl: async () => page(big, { headers: { 'content-type': 'text/plain' } }), lookup: publicDns });
    ok(/cut at 20,000 characters/.test(out.content), out.content.slice(-80));
    const slow = async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); };
    eq((await readUrl({ url: 'https://docs.example.com/' }, { fetchImpl: slow, lookup: publicDns }).catch((e) => e))?.kind, 'timeout');
    const pic = async () => new Response('x', { headers: { 'content-type': 'image/png' } });
    eq((await readUrl({ url: 'https://docs.example.com/a.png' }, { fetchImpl: pic, lookup: publicDns }).catch((e) => e))?.kind, 'not_text');
  });

  await test('ask_user: the pick comes back, typed answers work, esc skips, no keyboard takes the first', async () => {
    const ui = (pick, typed = '') => ({ pick: async () => pick, ask: async () => typed, note() {}, stopSpinner() {} });
    const q = { question: 'Which style?', options: ['Clean (Recommended)', 'Playful'] };
    const ask = (u, args = q) => Agent.prototype.askUser.call({ ui: u }, args);
    eq((await ask(ui(1))).summary, 'Playful');
    eq((await ask(ui(2, 'brutalist'))).summary, 'brutalist', 'the "type it" row');
    eq((await ask(ui(2, ''))).summary, 'skipped', 'typing nothing is not choosing the first');
    const typed = { ...ui(2, 'mine'), queue: ['a message for later'] };
    eq((await ask(typed)).summary, 'mine');
    eq(typed.queue, ['a message for later'], 'a message typed earlier waits its turn');
    eq((await ask(ui(null))).summary, 'skipped');
    const headless = { noKeyboard: true, note() {}, stopSpinner() {} };
    ok((await ask(headless)).content.includes('first option was taken: "Clean (Recommended)"'));
    eq((await ask(ui(0), { question: 'x?', options: ['only one'] }).catch((e) => e))?.kind, 'bad_args');
  });
}
