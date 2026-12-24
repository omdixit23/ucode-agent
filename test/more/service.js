// What ucode's service, and everything between here and it, can answer with,
// and what ucode makes of it: what is said, and whether it asks again.
import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ask, explain, rpmFor, resetConnection, thoughtFilter } from '../../src/core/provider.js';
import { Agent } from '../../src/core/loop.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Run `fn` against a server; `reply(res, n)` decides what request n gets. */
async function against(reply, fn) {
  let n = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => reply(res, ++n));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const was = { UCODE_BASE_URL: process.env.UCODE_BASE_URL, UCODE_RPM: process.env.UCODE_RPM };
  process.env.UCODE_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.UCODE_RPM = '0';
  resetConnection();
  try {
    return await fn(() => n);
  } finally {
    for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    resetConnection();
    server.closeAllConnections();
    server.close();
  }
}

const json = (status, body, headers = {}) => (res) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
const event = (o) => `data: ${JSON.stringify(o)}\n\n`;
const piece = (delta, finish = null) => event({ id: 'x', choices: [{ index: 0, delta, finish_reason: finish }] });
const stream = (res, ...parts) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const p of parts) res.write(p);
};
const DONE = 'data: [DONE]\n\n';
const hi = [{ role: 'user', content: 'hi' }];
const failing = (opts = {}) => ask(hi, opts.tools ?? [], { onText() {}, ...opts }).then(() => null, (e) => e);

/** The same, as if no other server were configured. */
const onService = (fn) => {
  const was = process.env.UCODE_BASE_URL;
  delete process.env.UCODE_BASE_URL;
  try { return fn(); } finally { if (was !== undefined) process.env.UCODE_BASE_URL = was; }
};
const plainly = (err) => onService(() => explain(err));
const http_ = (status, message = `HTTP ${status}`) => Object.assign(new Error(message), { status });

export default async function ({ test, section, ok, eq }) {
  section('the service: every answer it can give');

  const later = Date.now() + 3 * 3600_000;
  for (const [status, code, kind, requests, says] of [
    [429, 'daily_limit', 'rate_limit', 1, /free requests are used up/],
    [503, 'offline', 'offline', 1, /switched off/],
    [422, 'refused', 'refused', 1, /declined/],
    [413, 'too_large', 'too_large', 1, /too large/],
    [400, 'bad_request', 'bad_request', 1, /could not accept/],
    [400, 'bad_json', 'bad_request', 1, /could not accept/],
    [404, 'not_found', 'outdated', 1, /no longer matches/],
    [405, 'method', 'outdated', 1, /no longer matches/],
    [503, 'unavailable', 'server', 2, /having trouble/],
    [502, 'unreachable', 'server', 2, /having trouble/],
    [502, 'cut', 'network', 2, /cut off/],
    [504, 'timeout', 'timeout', 2, /did not answer in time/],
  ]) {
    await test(`${code}: ${requests === 1 ? 'stops at once' : 'asks again'}, and says what to do`, async () => {
      await against(json(status, { error: { code, message: 'x', reset_at: later } }), async (count) => {
        const f = await failing({ attempts: 2 });
        eq(f.kind, kind);
        eq(count(), requests);
        ok(says.test(f.failed), f.failed);
        ok(f.fix.length > 10, 'there is a next step');
        ok(!/model/i.test(`${f.failed} ${f.fix}`), `${f.failed} ${f.fix}`);
      });
    });
  }

  await test('the daily limit carries its reset time and is never waited on as a short one', () => {
    const f = plainly(Object.assign(http_(429), { error: { code: 'daily_limit', reset_at: later } }));
    ok(f.detail.daily);
    eq(f.detail.resetAt, later);
    ok(/start again at/.test(f.fix), f.fix);
    eq(plainly(Object.assign(http_(429), { error: { code: 'daily_limit' } })).detail.resetAt, null, 'without one, no made-up time');
  });

  await test('a short limit is waited exactly as long as it says, then asked again', async () => {
    await against((res, n) => (n === 1
      ? json(429, { error: { code: 'rate_limited', message: 'x', retry_after: 1 } })(res)
      : (stream(res, piece({ content: 'ok' }), piece({}, 'stop'), DONE), res.end())), async (count) => {
      const started = Date.now();
      eq((await ask(hi, [], { onText() {} })).text, 'ok');
      eq(count(), 2);
      ok(Date.now() - started >= 900, 'it waited');
    });
  });

  section('the service: a reply that breaks part way');

  await test('a stream that ends without saying why is cut off, not finished', async () => {
    await against((res, n) => {
      stream(res, piece({ tool_calls: [{ index: 0, id: 'a', function: { name: 'write_file', arguments: '{"path":"a.js","content":"half' } }] }));
      if (n > 1) res.write(piece({}, 'tool_calls') + DONE);
      res.end();
    }, async (count) => {
      const reply = await ask(hi, [], { onText() {} });
      eq(count(), 2, 'asked again: the half-written file was never handed over');
      eq(reply.finishReason, 'tool_calls');
    });
  });

  await test('an error inside the stream is that error, not an empty answer', async () => {
    await against((res) => { stream(res, piece({ content: 'hel' }), event({ error: { code: 'cut', message: 'x' } })); res.end(); }, async (count) => {
      const f = await failing();
      eq(f.kind, 'network');
      eq(count(), 1, 'half of it is on screen, so it is not printed twice');
    });
    await against((res) => { stream(res, event({ error: { code: 'offline', message: 'x' } })); res.end(); }, async (count) => {
      eq((await failing()).kind, 'offline');
      eq(count(), 1);
    });
  });

  await test('a dropped connection does not run the calls it already handed over a second time', async () => {
    await against((res) => {
      stream(res,
        piece({ tool_calls: [{ index: 0, id: 'a', function: { name: 'read_file', arguments: '{"path":"a"}' } }] }),
        piece({ tool_calls: [{ index: 1, id: 'b', function: { name: 'read_file', arguments: '{"pa' } }] }));
      setTimeout(() => res.destroy(), 50);
    }, async (count) => {
      const handed = [];
      const f = await failing({ onToolCall: (c) => handed.push(c.id) });
      eq(handed, ['a']);
      eq(f.kind, 'network');
      eq(count(), 1);
    });
  });

  await test('a busy reply part way does not run the calls it already handed over again', async () => {
    await against((res) => {
      stream(res,
        piece({ tool_calls: [{ index: 0, id: 'a', function: { name: 'read_file', arguments: '{"path":"a"}' } }] }),
        piece({ tool_calls: [{ index: 1, id: 'b', function: { name: 'read_file', arguments: '{"pa' } }] }),
        event({ error: { code: 'busy', message: 'x', retry_after: 1 } }));
      res.end();
    }, async (count) => {
      const handed = [];
      const f = await failing({ onToolCall: (c) => handed.push(c.id) });
      eq(handed, ['a']);
      eq(f.kind, 'rate_limit');
      eq(count(), 1);
    });
  });

  await test('esc between calls leaves none of them without a result, and the turn is not called done', async () => {
    const agent = new Agent({ cwd: process.cwd() });
    agent.session = { messages: [], usage: {} };
    agent.working = [{ role: 'user', content: 'go' }, { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'read_file' }, { id: 'b', name: 'read_file' }] }, { role: 'tool', toolCallId: 'a', name: 'read_file', content: 'x' }];
    agent.closeInterrupted();
    const answered = agent.working.filter((m) => m.role === 'tool').map((m) => m.toolCallId);
    eq(answered, ['a', 'b']);
    const turn = Agent.prototype.turn.toString();
    ok(/finished = !this\.abort\.signal\.aborted/.test(turn), 'a stopped run is not a finished one');
  });

  await test('a reply with nothing in it is an error', async () => {
    for (const body of [{}, { choices: [] }, { choices: [{}] }]) {
      await against(json(200, body), async () => {
        eq((await ask(hi, [], { attempts: 1 }).then(() => null, (e) => e))?.kind, 'network');
      });
    }
  });

  await test('a Wi-Fi sign-in page is not mistaken for a reply', async () => {
    const page = (res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>Sign in</html>'); };
    for (const opts of [{ onText() {} }, {}]) {
      await against(page, async (count) => {
        const f = await ask(hi, [], opts).then(() => null, (e) => e);
        eq(f.kind, 'blocked');
        ok(/sign in/i.test(f.fix), f.fix);
        eq(count(), 1);
      });
    }
  });

  section('the service: what stands in between');

  await test('offline, dropped, refused, untrusted and broken are each told apart', () => {
    const net = (code) => Object.assign(new Error('Connection error.'), { name: 'APIConnectionError', cause: Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) }) });
    ok(/looks offline/.test(plainly(net('ENOTFOUND')).failed));
    ok(/looks offline/.test(plainly(net('ENETUNREACH')).failed));
    ok(/dropped/.test(plainly(net('ECONNRESET')).failed));
    eq(plainly(net('UND_ERR_CONNECT_TIMEOUT')).kind, 'timeout');
    eq(plainly(net('SELF_SIGNED_CERT_IN_CHAIN')).kind, 'tls');
    eq(plainly(net('CERT_HAS_EXPIRED')).kind, 'tls');
    eq(plainly(new TypeError('terminated')).kind, 'network');
    eq(plainly(net('ECONNABORTED')).kind, 'network', 'a dropped connection is not the user pressing stop');
    eq(plainly(Object.assign(new Error('aborted'), { code: 'ECONNRESET' })).kind, 'network');
    eq(onService(() => explain(new Error('anything'), true)).kind, 'aborted', 'and pressing stop is not a fault');
    for (const s of [401, 403, 407]) eq(plainly(http_(s, '<html>denied</html>')).kind, 'blocked', String(s));
    for (const s of [500, 502, 503, 520, 530]) eq(plainly(http_(s, '<html>error</html>')).kind, 'server', String(s));
    for (const s of [408, 504, 522, 524]) eq(plainly(http_(s)).kind, 'timeout', String(s));
    eq(plainly(http_(404)).kind, 'outdated');
    eq(plainly(http_(429, '<html>')).kind, 'rate_limit');
    eq(plainly(Object.assign(new Error('Request was aborted.'), { name: 'APIUserAbortError' })).kind, 'aborted');
    const odd = plainly(new Error('zzz secret detail'));
    eq(odd.kind, 'unknown');
    ok(!/zzz/.test(odd.failed), 'raw text from elsewhere is not put on screen');
  });

  await test('another server\'s wrong key and missing server are named as that', () => {
    const was = process.env.UCODE_BASE_URL;
    process.env.UCODE_BASE_URL = 'http://localhost:11434/v1';
    try {
      ok(explain(http_(401)).fix.includes('UCODE_API_KEY'));
      ok(/Nothing is running/.test(explain(Object.assign(new Error('x'), { name: 'APIConnectionError', cause: { code: 'ECONNREFUSED' } })).failed));
      ok(explain(http_(404)).fix.includes('UCODE_MODEL'));
    } finally {
      if (was === undefined) delete process.env.UCODE_BASE_URL; else process.env.UCODE_BASE_URL = was;
    }
  });

  await test('waiting out trouble says so, and esc ends it', async () => {
    const agent = new Agent({ cwd: process.cwd() });
    const notes = [];
    agent.ui = { note: (t) => notes.push(t), startSpinner() {}, updateSpinner() {}, stopSpinner() {} };
    agent.failovers = 0;
    ok(await agent.failover({ kind: 'rate_limit', detail: { retryAfter: 1 } }));
    eq(notes, ['the AI service was busy — asking it again']);
    agent.abort = new AbortController();
    agent.abort.abort();
    ok(!(await agent.failover({ kind: 'server' })), 'stopped by hand');
    agent.abort = null;
    agent.failovers = 99;
    ok(!(await agent.failover({ kind: 'server' })), 'and it does not go on for ever');
  });

  await test('requests are paced under the service\'s limit', () => {
    const was = process.env.UCODE_RPM;
    delete process.env.UCODE_RPM;
    try { eq(onService(() => rpmFor()), 19); } finally { if (was !== undefined) process.env.UCODE_RPM = was; }
  });

  section('the service: which AI it is stays its own business');

  await test('nothing that ships names a model', () => {
    const files = ['ucode.js', 'package.json', 'README.md', 'CITATION.cff', '.env.example'];
    const walk = (dir) => {
      for (const name of readdirSync(path.join(ROOT, dir))) {
        const at = `${dir}/${name}`;
        if (statSync(path.join(ROOT, at)).isDirectory()) walk(at);
        else if (/\.(?:js|mjs|json|md|html|css|tsx?|txt)$/.test(name)) files.push(at);
      }
    };
    // skills/ and templates/ ship too; the apps they teach may name other AI products, so only the hashed name is checked there.
    walk('src'); walk('skills'); walk('templates'); walk('test');
    // DeepSeek and Google AI Studio are named as providers you can pick (/key), not as what answers.
    const names = /gemini|gemma|flash-lite|\bglm\b|\bkimi\b|\bqwen|\bllama\d/i;
    // Hashed, so that checking for a name does not publish it.
    // The companies are named (/privacy says where your code goes); the models are not.
    const hidden = new Set(['1d1d155e75844591', '751a16d8cb41ea83', '4016c3db3bc3c731', '2c348893efb2316e', '6749675d80a1faa7']);
    const hash = (w) => createHash('sha256').update(w).digest('hex').slice(0, 16);
    const named = (l, f) => (/^(?:skills|templates|test)\//.test(f) ? false : names.test(l)) || (l.toLowerCase().match(/[a-z]+/g) ?? []).some((w) => hidden.has(hash(w)));
    for (const f of files) {
      let text;
      try { text = readFileSync(path.join(ROOT, f), 'utf8'); } catch { continue; } // not everything is in every checkout
      const line = text.split('\n').find((l) => named(l, f));
      ok(!line, `${f}: ${line?.trim().slice(0, 120)}`);
    }
  });

  section('thinking in the reply');

  await test('<thought> text goes to reasoning, even when a tag arrives in pieces', () => {
    const split = thoughtFilter();
    const parts = ['<tho', 'ught>The user wants', ' a file.</th', 'ought>Reading ', 'it now.'].map(split);
    parts.push(split.flush());
    eq(parts.map((p) => p.text).join(''), 'Reading it now.');
    eq(parts.map((p) => p.thought).join(''), 'The user wants a file.');
    const plain = thoughtFilter();
    eq(plain('a < b, and <th'), { text: 'a < b, and ', thought: '' });
    eq(plain.flush(), { text: '<th', thought: '' }, 'held text that never became a tag is given back');
  });
}
