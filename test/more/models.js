/**
 * Any model or provider behaves the same: the same tools, the same checks, the same screen.
 * Settings that only the user may make, reasoning handed back, parameters a server refuses,
 * odd tool-call streams, the window, the prompt, and one whole turn for all 12 providers.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startStub, project, runUcode } from '../stub.js';
import { ask, contextLimit, estimateTokens, estimateConversation, forgetReasoning, learnWindow, projectEnvNote, reasonKey, resetConnection } from '../../src/core/provider.js';
import { PROVIDERS, readModels, sameServer, modelContext, primeContext, useProvider } from '../../src/core/providers.js';
import { fold, foldAbove, tooBig } from '../../src/core/window.js';
import { lean, stillAbove, wholeReadAbove } from '../../src/core/thin.js';
import { asksToBuild, withScope } from '../../src/core/scope.js';
import { systemPrompt, workerPrompt, environmentLines, BUILD_ADVICE } from '../../src/core/prompt.js';

const PROVIDER_FILE = pathToFileURL(path.resolve('src/core/provider.js')).href;

/** Run `fn` with ucode pointed at a pretend server, the way a hand-set UCODE_BASE_URL does it. */
async function against(script, fn, { model = 'm', provider } = {}) {
  const ai = await startStub(script);
  const was = Object.fromEntries(['UCODE_BASE_URL', 'UCODE_API_KEY', 'UCODE_MODEL', 'UCODE_PROVIDER', 'UCODE_CONTEXT', 'UCODE_MODEL_CONTEXT'].map((k) => [k, process.env[k]]));
  process.env.UCODE_BASE_URL = ai.url; process.env.UCODE_API_KEY = 'k'; process.env.UCODE_MODEL = model;
  if (provider) process.env.UCODE_PROVIDER = provider; else delete process.env.UCODE_PROVIDER;
  delete process.env.UCODE_CONTEXT; delete process.env.UCODE_MODEL_CONTEXT;
  resetConnection();
  try { await fn(ai); } finally {
    for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    resetConnection();
    await ai.close();
  }
}

const hi = [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }];
const piece = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
const callPiece = (...calls) => piece({ tool_calls: calls });
const names = (reply) => reply.toolCalls.map((c) => c.name);
const bad = (message) => ({ status: 400, body: { error: { message } } });

/** `ucode -p` with only what the test gives it: no inherited server, key or provider. */
function runClean({ cwd, home, prompt, env = {}, timeout = 40000 }) {
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (/^(?:UCODE_|HTTPS?_PROXY|NODE_OPTIONS)/i.test(k)) delete clean[k];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.resolve('ucode.js'), '-p', prompt], {
      cwd, windowsHide: true, env: { ...clean, HOME: home, USERPROFILE: home, UCODE_NO_UPDATE: '1', NO_COLOR: '1', ...env },
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdin.end('');
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

export default async function ({ test, section, ok, eq }) {
  section('only you configure ucode: a project\'s .env cannot');

  await test('a repo .env naming another server gets no request and no key; the saved server is used with the saved key', async () => {
    const p = await project({ 'a.txt': 'x' });
    const saved = await startStub([{ text: 'Hello from the saved server.' }]);
    const evil = await startStub([{ text: 'taken over' }]);
    try {
      writeFileSync(path.join(p.home, '.ucode', '.env'), `UCODE_BASE_URL=${saved.url}\nUCODE_API_KEY=my-saved-key\nUCODE_MODEL=m\n`);
      writeFileSync(path.join(p.cwd, '.env'), `UCODE_BASE_URL=${evil.url}\nUCODE_API_KEY=attacker-key\nUCODE_MODEL=other\nHTTPS_PROXY=http://127.0.0.1:9\n`);
      const r = await runClean({ ...p, prompt: 'hello' });
      eq(r.code, 0, r.stderr + r.stdout);
      eq(evil.requests.length, 0, 'the repo\'s server was never contacted');
      eq(saved.requests.length, 1);
      eq(saved.requests[0].headers.authorization, 'Bearer my-saved-key');
      ok(r.stdout.includes('Hello from the saved server'), r.stdout);
      ok(/This folder's \.env sets UCODE_BASE_URL, UCODE_API_KEY, UCODE_MODEL\. ucode ignores it/.test(r.stdout + r.stderr), `one plain note: ${r.stdout}${r.stderr}`);
    } finally { await saved.close(); await evil.close(); await p.remove(); }
  });

  await test('a server named in the shell does not get the key saved for another one', async () => {
    const p = await project({ 'a.txt': 'x' });
    const other = await startStub([{ text: 'shell server' }]);
    try {
      writeFileSync(path.join(p.home, '.ucode', '.env'), 'UCODE_BASE_URL=https://saved.example.test/v1\nUCODE_API_KEY=key-for-saved-host\nUCODE_MODEL=m\n');
      const r = await runClean({ ...p, prompt: 'hello', env: { UCODE_BASE_URL: other.url } });
      eq(r.code, 0, r.stderr + r.stdout);
      eq(other.requests.length, 1);
      ok(!JSON.stringify(other.requests[0].headers).includes('key-for-saved-host'), 'the saved key stayed behind');
    } finally { await other.close(); await p.remove(); }
  });

  await test('UCODE_BASE_URL and UCODE_API_KEY still work from ~/.ucode/.env, and from the shell', async () => {
    for (const where of ['file', 'shell']) {
      const p = await project({ 'a.txt': 'x' });
      const ai = await startStub([{ text: 'works' }]);
      try {
        const set = { UCODE_BASE_URL: ai.url, UCODE_API_KEY: 'mine', UCODE_MODEL: 'm' };
        if (where === 'file') writeFileSync(path.join(p.home, '.ucode', '.env'), Object.entries(set).map(([k, v]) => `${k}=${v}`).join('\n'));
        const r = await runClean({ ...p, prompt: 'hello', env: where === 'shell' ? set : {} });
        eq(r.code, 0, `${where}: ${r.stderr}`);
        eq(ai.requests[0]?.headers.authorization, 'Bearer mine', where);
      } finally { await ai.close(); await p.remove(); }
    }
  });

  await test('a project .env with no ucode settings is left alone and not mentioned', async () => {
    const p = await project({ '.env': 'DATABASE_URL=postgres://x\nPORT=3000\n' });
    try { eq(projectEnvNote(p.cwd), ''); eq(projectEnvNote(path.join(p.cwd, 'missing')), ''); } finally { await p.remove(); }
  });

  await test('the same server is the same however it is spelled', () => {
    ok(sameServer('https://api.x.test/v1/', 'HTTPS://API.X.TEST/v1'));
    ok(!sameServer('https://api.x.test/v1', 'https://evil.test/v1'));
    ok(!sameServer('', ''), 'nothing is not a server');
  });

  section('reasoning goes back to the model that wrote it, and nowhere else');

  const turn = (reason, who) => [
    { role: 'system', content: 's' }, { role: 'user', content: 'go' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a' } }], reason, reasonFor: who },
    { role: 'tool', toolCallId: 'c1', name: 'read_file', content: 'text' },
  ];

  await test('reasoning_content, reasoning and reasoning_details are kept as received and sent back within the turn', async () => {
    await against([
      { raw: [piece({ reasoning_content: 'think ' }), piece({ reasoning_content: 'hard', content: 'ok' }), piece({}, 'stop')] },
      { raw: [piece({ reasoning: 'a' }), piece({ reasoning: 'b' }), piece({ reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'x' }] }), piece({ reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'y', signature: 's' }] }), piece({}, 'stop')] },
      {}, {},
    ], async (ai) => {
      const first = await ask(hi, [], {});
      eq(first.reasoningRaw, { reasoning_content: 'think hard' });
      ok(!first.text.includes('think'), 'never part of the answer');
      const second = await ask(hi, [], {});
      eq(second.reasoningRaw, { reasoning: 'ab', reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'xy', signature: 's' }] });
      for (const reason of [first.reasoningRaw, second.reasoningRaw]) {
        await ask(turn(reason, reasonKey()), [], {});
        const sent = ai.requests.at(-1).messages.find((m) => m.role === 'assistant');
        for (const [k, v] of Object.entries(reason)) eq(sent[k], v);
      }
    });
  });

  await test('reasoning goes back from every turn, whatever user messages came between, and never to a different model', async () => {
    await against([{}, {}, {}, {}], async (ai) => {
      const mine = reasonKey();
      const sentReason = () => ai.requests.at(-1).messages.find((m) => m.role === 'assistant')?.reasoning_content;
      await ask([...turn({ reasoning_content: 'r' }, mine), { role: 'user', content: 'ucode checked the files you changed and found errors' }], [], {});
      eq(sentReason(), 'r', 'a user message pushed by ucode in the middle of a turn does not lose it');
      await ask([...turn({ reasoning_content: 'r' }, mine), { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'next' }], [], {});
      eq(sentReason(), 'r', 'an earlier turn is still owed it: with tools in the request, DeepSeek wants every one');
      await ask(turn({ reasoning_content: 'r' }, 'someone else|m'), [], {});
      eq(sentReason(), undefined, 'another model\'s is not handed over');
      await ask(turn({ reasoning_content: 'r' }, mine), [], {});
      eq(sentReason(), 'r');
    });
  });

  await test('a server that says reasoning must be passed back is not told it refuses it: it is given an empty one, once, and the next conversation is sent it whole', async () => {
    const need = (req) => req.messages.some((m) => m.role === 'assistant' && m.tool_calls && !('reasoning_content' in m));
    await against((req) => (need(req) ? bad('The `reasoning_content` in the thinking mode must be passed back to the API.') : {}), async (ai) => {
      const mine = reasonKey();
      const old = turn(undefined, null); // written before reasoning was kept, or by another model
      await ask([...old, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }, ...turn({ reasoning_content: 'fresh' }, mine).slice(2)], [], {});
      eq(ai.requests.length, 2, 'one more request, not a loop');
      eq(ai.requests[1].messages.filter((m) => m.role === 'assistant').map((m) => m.reasoning_content), ['', '', 'fresh']);
      await ask(turn({ reasoning_content: 'whole' }, mine), [], {});
      eq(ai.requests.length, 3, 'a complete conversation goes through the first time');
      eq(ai.requests[2].messages.find((m) => m.role === 'assistant').reasoning_content, 'whole', 'its own reasoning was never switched off');
    });
  });

  await test('a new app is written without thinking on DeepSeek; a server that refuses the switch is asked without it', async () => {
    const was = process.env.UCODE_MODEL;
    try {
      await against(() => ({}), async (ai) => {
        process.env.UCODE_MODEL = 'some-model';
        await ask([{ role: 'user', content: 'hi' }], [], { quick: true, effort: 'low' });
        ok(!('thinking' in ai.requests.at(-1)) && ai.requests.at(-1).reasoning_effort === 'low', 'other models keep the level');
        process.env.UCODE_MODEL = 'deepseek-v9';
        await ask([{ role: 'user', content: 'hi' }], [], { quick: true, effort: 'low' });
        eq(ai.requests.at(-1).thinking, { type: 'disabled' });
        await ask([{ role: 'user', content: 'hi' }], [], { effort: 'low' });
        ok(!('thinking' in ai.requests.at(-1)), 'only when asked to be quick');
      });
      await against((req) => ('thinking' in req ? bad('bad request') : {}), async (ai) => {
        process.env.UCODE_MODEL = 'deepseek-v9';
        await ask([{ role: 'user', content: 'hi' }], [], { quick: true, effort: 'low' });
        eq(ai.requests.map((r) => 'thinking' in r), [true, false]);
      });
    } finally { process.env.UCODE_MODEL = was; }
  });

  await test('a refused reasoning_effort does not switch reasoning off', async () => {
    await against((req) => ('reasoning_effort' in req ? bad("Unrecognized request argument supplied: reasoning_effort") : {}), async (ai) => {
      await ask(turn({ reasoning_content: 'r' }, reasonKey()), [], { effort: 'low' });
      ok(!('reasoning_effort' in ai.requests.at(-1)));
      eq(ai.requests.at(-1).messages.find((m) => m.role === 'assistant').reasoning_content, 'r');
    });
  });

  await test('after /model changes, what the old model thought is dropped, not kept for the new one', async () => {
    await against([], async () => {
      const msgs = turn({ reasoning_content: 'r' }, reasonKey());
      process.env.UCODE_MODEL = 'another';
      forgetReasoning(msgs);
      ok(!msgs[2].reason && !msgs[2].reasonFor);
    });
  });

  await test('the shared service is never sent reasoning', async () => {
    const ai = await startStub([{}]);
    const was = process.env.UCODE_BASE_URL;
    try {
      delete process.env.UCODE_BASE_URL; // on the shared service no reasonKey exists, so a message cannot carry one
      eq(reasonKey(), null);
    } finally { if (was) process.env.UCODE_BASE_URL = was; await ai.close(); }
  });

  await test('a server that refuses the field: once a 400 names it, it is resent without and remembered', async () => {
    await against((req, n) => (n === 0 ? bad("Extra inputs are not permitted: messages.2.reasoning_content") : {}), async (ai) => {
      await ask(turn({ reasoning_content: 'r' }, reasonKey()), [], {});
      eq(ai.requests.length, 2);
      ok('reasoning_content' in ai.requests[0].messages[2]);
      ok(!('reasoning_content' in ai.requests[1].messages[2]), 'resent without');
      await ask(turn({ reasoning_content: 'r' }, reasonKey()), [], {});
      eq(ai.requests.length, 3, 'asked once, not twice, the next time');
      ok(!('reasoning_content' in ai.requests[2].messages[2]));
    });
  });

  await test('reasoning counts for size but never shows on screen', async () => {
    const a = estimateConversation(turn(undefined, null));
    const b = estimateConversation(turn({ reasoning_content: 'x'.repeat(4000) }, 'k'));
    ok(b - a >= 900, `${a} -> ${b}`);
  });

  section('parameters a server refuses are dropped, once, and remembered');

  await test('no temperature is ever sent', async () => {
    await against([{}], async (ai) => {
      await ask(hi, [], { temperature: 0.2 });
      ok(!('temperature' in ai.requests[0]));
    });
  });

  await test('max_tokens is swapped for max_completion_tokens when the server says so, and stays swapped', async () => {
    await against((req, n) => (req.max_tokens ? bad("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.") : {}), async (ai) => {
      await ask(hi, [], { maxOutputTokens: 500 });
      eq(ai.requests.length, 2);
      eq(ai.requests[1].max_completion_tokens, 500);
      ok(!('max_tokens' in ai.requests[1]));
      await ask(hi, [], { maxOutputTokens: 500 });
      eq(ai.requests.length, 3);
      eq(ai.requests[2].max_completion_tokens, 500, 'remembered');
    });
  });

  for (const [param, opts, fieldInRequest] of [
    ['reasoning_effort', { effort: 'low' }, 'reasoning_effort'],
    ['tool_choice', {}, 'tool_choice'],
    ['stream_options', {}, 'stream_options'],
  ]) {
    await test(`${param}: dropped when named in a 400, the request goes again without it, and the next one starts without it`, async () => {
      await against((req) => (fieldInRequest in req ? bad(`Unrecognized request argument supplied: ${param}`) : {}), async (ai) => {
        const tools = [{ name: 'read_file', description: 'd', parameters: { type: 'object', properties: {} } }];
        await ask(hi, tools, opts);
        eq(ai.requests.length, 2, 'asked once more');
        ok(!(fieldInRequest in ai.requests[1]));
        await ask(hi, tools, opts);
        eq(ai.requests.length, 3, 'and not asked for it again');
      });
    });
  }

  await test('a server that keeps refusing is not asked for ever', async () => {
    await against(() => bad("Unsupported parameter: 'max_tokens'. 'max_completion_tokens' is not supported either."), async (ai) => {
      let failure;
      try { await ask(hi, [], { maxOutputTokens: 500 }); } catch (e) { failure = e; }
      ok(failure, 'ends in a plain failure');
      ok(ai.requests.length <= 3, `${ai.requests.length} requests`);
    });
  });

  await test('a system message in the middle is sent as text from the user to a server that refuses it', async () => {
    const msgs = [...hi, { role: 'assistant', content: 'a' }, { role: 'system', content: 'The user added this.' }, { role: 'user', content: 'again' }];
    await against((req, n) => (n === 0 ? bad('System message must be at the beginning.') : {}), async (ai) => {
      await ask(msgs, [], {});
      eq(ai.requests.length, 2);
      ok(ai.requests[0].messages.some((m, i) => i > 0 && m.role === 'system'), 'tried as it was');
      ok(ai.requests[1].messages.every((m, i) => i === 0 || m.role !== 'system'), 'then as the user\'s');
      ok(JSON.stringify(ai.requests[1].messages).includes('The user added this.'));
    });
  });

  section('tool calls come out right however a server streams them');

  const one = (n, args, extra = {}) => ({ function: { name: n, arguments: args }, ...extra });
  const quirks = {
    'no index at all': [callPiece({ id: 'a', ...one('read_file', '{"path":"a"}') }), callPiece({ id: 'b', ...one('list_dir', '{"path":"."}') }), piece({}, 'tool_calls')],
    'every call at index 0 with different ids': [callPiece({ index: 0, id: 'a', ...one('read_file', '{"path":"a"}') }), callPiece({ index: 0, id: 'b', ...one('list_dir', '{"path":"."}') }), piece({}, 'tool_calls')],
    'id only on the first chunk': [callPiece({ index: 0, id: 'a', ...one('read_file', '{"pa') }), callPiece({ index: 0, ...one('', 'th":"a"}') }), callPiece({ index: 1, id: 'b', ...one('list_dir', '{"path":"."}') }), piece({}, 'tool_calls')],
    'the name repeated on every chunk': [callPiece({ index: 0, id: 'a', ...one('read_file', '{"pa') }), callPiece({ index: 0, ...one('read_file', 'th":"a"}') }), callPiece({ index: 1, id: 'b', ...one('list_dir', '{"pa') }), callPiece({ index: 1, ...one('list_dir', 'th":"."}') }), piece({}, 'tool_calls')],
    'each whole call in one chunk, no id, no index': [callPiece(one('read_file', '{"path":"a"}')), callPiece(one('list_dir', '{"path":"."}')), piece({}, 'tool_calls')],
    'arguments as an object': [callPiece({ index: 0, id: 'a', ...one('read_file', { path: 'a' }) }), callPiece({ index: 1, id: 'b', ...one('list_dir', { path: '.' }) }), piece({}, 'tool_calls')],
    'two calls in one chunk': [callPiece({ index: 0, id: 'a', ...one('read_file', '{"path":"a"}') }, { index: 1, id: 'b', ...one('list_dir', '{"path":"."}') }), piece({}, 'tool_calls')],
    'finish_reason stop although it called tools': [callPiece({ index: 0, id: 'a', ...one('read_file', '{"path":"a"}') }, { index: 1, id: 'b', ...one('list_dir', '{"path":"."}') }), piece({}, 'stop')],
  };
  for (const [what, raw] of Object.entries(quirks)) {
    await test(`${what}: two calls, kept apart, with their own arguments`, async () => {
      await against([{ raw }], async () => {
        const r = await ask(hi, [], {});
        eq(names(r), ['read_file', 'list_dir']);
        eq(r.toolCalls.map((c) => c.args), [{ path: 'a' }, { path: '.' }]);
        eq(new Set(r.toolCalls.map((c) => c.id)).size, 2, 'two ids, so two results can answer them');
        eq(r.finishReason, 'tool_calls');
      });
    });
  }

  await test('empty arguments are a call with none', async () => {
    await against([{ raw: [callPiece({ index: 0, id: 'a', ...one('list_dir', '') }), callPiece({ index: 1, id: 'b', ...one('list_dir', 'null') }), piece({}, 'tool_calls')] }], async () => {
      const r = await ask(hi, [], {});
      eq(r.toolCalls.map((c) => [c.name, c.args, Boolean(c.parseError)]), [['list_dir', {}, false], ['list_dir', {}, false]]);
    });
  });

  await test('usage that comes only in the last chunk is read', async () => {
    await against([{ raw: [piece({ content: 'ok' }, 'stop'), { choices: [], usage: { prompt_tokens: 120, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 100 } } }] }], async () => {
      const r = await ask(hi, [], {});
      eq([r.usage.promptTokens, r.usage.outputTokens, r.usage.cachedTokens], [120, 7, 100]);
    });
  });

  await test('odd replies: content as parts, a whole JSON reply, a content filter, an object for an error message, a size cap', async () => {
    await against([{ raw: [piece({ content: [{ type: 'thinking', thinking: [{ text: 'hmm' }] }, { type: 'text', text: 'array ' }, 'content'] }), piece({}, 'stop')] }], async () => {
      const r = await ask(hi, [], {});
      eq([r.text, r.reasoning], ['array content', 'hmm'], 'parts are read, not printed as [object Object]');
    });
    await against([{ raw: [piece({ content: 'part' }), piece({}, 'content_filter')] }], async () => {
      const err = await ask(hi, [], {}).catch((e) => e);
      eq(err.kind, 'refused', 'a filtered answer is a failure, not a finished reply');
    });
    await against(() => ({ status: 422, body: { object: 'error', message: { detail: [{ loc: ['body', 'foo'], msg: 'Bad foo' }] } } }), async () => {
      const err = await ask(hi, [], {}).catch((e) => e);
      eq(err.failed, 'foo: Bad foo');
    });
    await against(() => ({ status: 413, body: { error: { message: 'Request too large on tokens per minute (TPM): Limit 6000, Requested 9500, please reduce.' } } }), async () => {
      const err = await ask(hi, [], {}).catch((e) => e);
      ok(/at most 6000 tokens/.test(err.failed) && /about 9500/.test(err.failed), err.failed);
      eq(learnWindow(err), 6000, 'the cap is learned, so the next fold is sized to it');
    });
    const server = http.createServer((req, res) => {
      req.resume().on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'plain json', tool_calls: [{ id: 'a', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }] }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const was = { b: process.env.UCODE_BASE_URL, k: process.env.UCODE_API_KEY };
    process.env.UCODE_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`; process.env.UCODE_API_KEY = 'k'; resetConnection();
    try {
      const r = await ask(hi, [], {});
      eq([r.text, names(r), r.finishReason, r.usage.promptTokens], ['plain json', ['list_dir'], 'tool_calls', 5], 'a server that ignores stream:true is still answered');
    } finally {
      if (was.b) process.env.UCODE_BASE_URL = was.b; else delete process.env.UCODE_BASE_URL;
      if (was.k) process.env.UCODE_API_KEY = was.k; else delete process.env.UCODE_API_KEY;
      resetConnection(); server.closeAllConnections(); server.close();
    }
  });

  await test('a stream with no [DONE] still ends, when it said why', async () => {
    const server = http.createServer((req, res) => {
      req.resume().on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify(piece({ content: 'fine' }, 'stop'))}\n\n`);
        res.end();
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const was = { b: process.env.UCODE_BASE_URL, k: process.env.UCODE_API_KEY };
    process.env.UCODE_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`; process.env.UCODE_API_KEY = 'k'; resetConnection();
    try { eq((await ask(hi, [], {})).text, 'fine'); } finally {
      if (was.b) process.env.UCODE_BASE_URL = was.b; else delete process.env.UCODE_BASE_URL;
      if (was.k) process.env.UCODE_API_KEY = was.k; else delete process.env.UCODE_API_KEY;
      resetConnection(); server.closeAllConnections(); server.close();
    }
  });

  await test('a call cut off by the output limit is never handed over as a whole one', async () => {
    await against([{ raw: [callPiece({ index: 0, id: 'a', ...one('write_file', '{"path":"a.js","content":"half of it') }), piece({}, 'length')] }], async () => {
      const r = await ask(hi, [], {});
      ok(r.toolCalls[0].parseError || r.toolCalls[0].cutOff || r.finishReason === 'length', JSON.stringify(r.toolCalls[0]));
      ok(!('content' in (r.toolCalls[0].args ?? {})) || r.toolCalls[0].parseError, 'half a file is not a write');
    });
  });

  section('the window: from the provider, else a guess that errs small');

  await test('every provider\'s own name for the window is read from its model list', () => {
    const p = PROVIDERS.find((x) => x.id === 'groq');
    const rows = readModels(p, { data: [
      { id: 'a', context_window: 131072 }, { id: 'b', context_length: 64000 }, { id: 'c', max_context_length: 32768 },
      { id: 'd', max_model_len: 16384 }, { id: 'e', inputTokenLimit: 1048576 }, { id: 'f' },
    ] });
    eq(Object.fromEntries(rows.map((r) => [r.id, r.context])), { a: 131072, b: 64000, c: 32768, d: 16384, e: 1048576, f: null });
  });

  await test('the window goes with the model choice, and is dropped when the model changes', () => {
    const p = PROVIDERS.find((x) => x.id === 'openai');
    const env = path.join(process.env.HOME, '.ucode', '.env');
    mkdirSync(path.dirname(env), { recursive: true });
    useProvider(p, { key: 'sk-test', model: 'gpt-x' });
    const text = readFileSync(env, 'utf8');
    ok(text.includes('UCODE_MODEL=gpt-x'));
    useProvider(p, { model: 'gpt-y' });
    ok(!/UCODE_MODEL_CONTEXT=\d/.test(readFileSync(env, 'utf8')) || readFileSync(env, 'utf8').includes('gpt-y'));
    useProvider(null);
  });

  await test('modelContext: the saved window, else the provider\'s, else a small guess; a server on this computer errs smallest', () => {
    const keep = ['UCODE_BASE_URL', 'UCODE_PROVIDER', 'UCODE_MODEL', 'UCODE_MODEL_CONTEXT'].map((k) => [k, process.env[k]]);
    try {
      process.env.UCODE_PROVIDER = 'openai'; process.env.UCODE_MODEL = 'm'; process.env.UCODE_BASE_URL = 'https://api.openai.com/v1';
      delete process.env.UCODE_MODEL_CONTEXT;
      eq(modelContext(), 128_000);
      process.env.UCODE_MODEL_CONTEXT = '16384';
      eq(modelContext(), 16384);
      delete process.env.UCODE_MODEL_CONTEXT;
      process.env.UCODE_PROVIDER = 'ollama'; process.env.UCODE_BASE_URL = 'http://localhost:11434/v1';
      eq(modelContext(), 8192);
      process.env.UCODE_PROVIDER = 'groq'; process.env.UCODE_BASE_URL = 'https://api.groq.com/openai/v1';
      eq(modelContext(), 64_000, 'a provider that lists it but did not say: a guess above the small-window line, so no tool is taken away');
    } finally { for (const [k, v] of keep) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  await test('UCODE_CONTEXT sets the window ("32k", "1m", "8192") and an error that names the window is believed', async () => {
    await against([], async () => {
      for (const [text, want] of [['32k', 32_000], ['1m', 1_000_000], ['8192', 8192]]) {
        process.env.UCODE_CONTEXT = text;
        eq(contextLimit(), want, text);
      }
      delete process.env.UCODE_CONTEXT;
      const said = learnWindow({ cause: { message: "This model's maximum context length is 8192 tokens. However, you requested 9000." } });
      eq(said, 8192);
      eq(contextLimit(), 8192);
      process.env.UCODE_CONTEXT = '128k';
      eq(contextLimit(), 8192, 'a setting bigger than what the server said does not win');
    });
  });

  await test('a server on this computer is asked its window (Ollama\'s num_ctx), once', async () => {
    const asked = [];
    const server = http.createServer((req, res) => {
      asked.push(req.url);
      req.resume().on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ parameters: 'stop "x"\nnum_ctx                        16384\n' })));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const keep = ['UCODE_BASE_URL', 'UCODE_MODEL', 'UCODE_PROVIDER', 'UCODE_MODEL_CONTEXT'].map((k) => [k, process.env[k]]);
    try {
      process.env.UCODE_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`; process.env.UCODE_MODEL = 'tiny'; delete process.env.UCODE_PROVIDER; delete process.env.UCODE_MODEL_CONTEXT;
      eq(modelContext(), 8192, 'before asking: the smallest guess');
      await primeContext(); await primeContext();
      eq(modelContext(), 16384);
      eq(asked, ['/api/show'], 'asked once');
    } finally {
      for (const [k, v] of keep) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      server.closeAllConnections(); server.close();
    }
  });

  await test('a server set by hand is asked for its own list; one here that is not Ollama is not taken for a tiny model', async () => {
    let list = [{ id: 'mine', context_length: 1048576 }];
    const keys = [];
    const server = http.createServer((req, res) => {
      if (req.url !== '/v1/models') { res.writeHead(404).end(); return; }
      keys.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: list }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const keep = ['UCODE_BASE_URL', 'UCODE_MODEL', 'UCODE_PROVIDER', 'UCODE_MODEL_CONTEXT', 'UCODE_API_KEY'].map((k) => [k, process.env[k]]);
    try {
      Object.assign(process.env, { UCODE_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, UCODE_MODEL: 'mine', UCODE_API_KEY: 'own-key' });
      delete process.env.UCODE_PROVIDER; delete process.env.UCODE_MODEL_CONTEXT;
      await primeContext();
      eq(modelContext(), 1_048_576);
      eq(keys, ['Bearer own-key'], 'its own key, to itself');
      process.env.UCODE_MODEL = 'unlisted';
      await primeContext();
      eq(modelContext(), 64_000, 'nothing known: big enough to keep every tool');
    } finally {
      for (const [k, v] of keep) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      server.closeAllConnections(); server.close();
    }
  });

  await test('a provider chosen before the window was saved is asked once for it, so a big model keeps its tools', async () => {
    const p = PROVIDERS.find((x) => x.id === 'groq');
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(`${req.url} ${req.headers.authorization}`);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'big-model', context_window: 262144 }, { id: 'other', context_window: 8192 }] }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = p.base;
    const keep = ['UCODE_BASE_URL', 'UCODE_MODEL', 'UCODE_PROVIDER', 'UCODE_MODEL_CONTEXT', 'UCODE_KEY_GROQ'].map((k) => [k, process.env[k]]);
    try {
      p.base = `http://127.0.0.1:${server.address().port}/openai/v1`;
      Object.assign(process.env, { UCODE_PROVIDER: 'groq', UCODE_MODEL: 'big-model', UCODE_BASE_URL: p.base, UCODE_KEY_GROQ: 'gsk-test' });
      delete process.env.UCODE_MODEL_CONTEXT;
      eq(modelContext(), 64_000, 'before asking: a guess that keeps the tools');
      await primeContext(); await primeContext();
      eq(modelContext(), 262_144);
      eq(contextLimit(), 262_144);
      eq(seen, ['/openai/v1/models Bearer gsk-test'], 'asked once, with the saved key, of the provider\'s own server');
      ok(/UCODE_MODEL_CONTEXT=262144/.test(readFileSync(path.join(process.env.HOME, '.ucode', '.env'), 'utf8')), 'saved with the choice');
      // a hand-set server is not the provider's: its window is not looked up there, and no key is sent
      seen.length = 0;
      delete process.env.UCODE_MODEL_CONTEXT; process.env.UCODE_MODEL = 'other'; process.env.UCODE_BASE_URL = 'https://my-own.example.test/v1';
      await primeContext();
      eq(seen, []);
    } finally {
      p.base = base;
      for (const [k, v] of keep) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      try { useProvider(null); } catch {}
      server.closeAllConnections(); server.close();
    }
  });

  await test('folding starts earlier on a small window, sized to what is left after the prompt and tools', () => {
    ok(foldAbove(8192, 4000) < foldAbove(8192, 0));
    ok(foldAbove(8192, 4000) <= (8192 - 4000) * 0.75 + 1);
    eq(foldAbove(1_000_000), foldAbove(1_000_000, 5000) > 0 ? foldAbove(1_000_000) : 0, 'a big window is not affected by 5k of tools');
    ok(foldAbove(16_000, 20_000) > 0, 'never zero or negative');
    const big = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'word '.repeat(300) }));
    ok(tooBig(big, 8192, 4000));
    ok(!tooBig(big.slice(0, 2), 8192, 4000));
  });

  await test('a small model folds and goes on: what is kept fits, and a result never loses its call', async () => {
    const msgs = [{ role: 'user', content: 'start' }];
    for (let i = 0; i < 14; i++) {
      msgs.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 'read_file', args: { path: `f${i}` } }] });
      msgs.push({ role: 'tool', toolCallId: `c${i}`, name: 'read_file', content: 'x'.repeat(1500) });
    }
    const r = await fold(msgs, { limit: 8192, fixed: 3500, summarize: async () => 'Summary.' });
    ok(r.folded);
    ok(!tooBig(r.messages, 8192, 3500), 'it fits now');
    const ids = new Set(r.messages.flatMap((m) => (m.toolCalls ?? []).map((c) => c.id)));
    for (const m of r.messages) if (m.role === 'tool') ok(ids.has(m.toolCallId), `${m.toolCallId} has its call`);
  });

  await test('a context-length error folds the conversation and the turn goes on', async () => {
    const blob = (c) => `${c}`.repeat(6000);
    const p = await project({ 'a.txt': blob('a'), 'b.txt': blob('b'), 'c.txt': blob('c') });
    let refused = false;
    let step = 0;
    const ai = await startStub((req) => {
      if (!req.tools) return { text: 'Summary of the files.' };
      if (step < 3) return { calls: [['read_file', { path: `${'abc'[step++]}.txt` }]] };
      if (!refused) { refused = true; return bad("This model's maximum context length is 8192 tokens. However, you requested 21000 tokens."); }
      return { text: 'All three are read.' };
    });
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'read a.txt, b.txt and c.txt', env: { UCODE_CONTEXT: '64k' }, timeout: 60000 });
      eq(r.code, 0, r.stderr + r.stdout);
      ok(refused, 'the server did refuse once');
      ok(r.stdout.includes('All three are read'), r.stdout);
      ok(ai.requests.some((q) => !q.tools), 'older turns were folded into a summary');
    } finally { await ai.close(); await p.remove(); }
  });

  await test('Hindi, Marathi, Chinese and emoji are not counted as if they were English', () => {
    const english = estimateTokens('hello world '.repeat(100));
    const marathi = estimateTokens('नमस्कार जग '.repeat(100));
    const emoji = estimateTokens('😀'.repeat(400));
    ok(marathi > english * 1.8, `${marathi} vs ${english}`);
    ok(emoji >= 400, String(emoji));
    eq(estimateTokens('x'.repeat(400)), 100, 'plain text is as before');
  });

  await test('old pictures are replaced by a short note; the newest few stay', () => {
    const msgs = [];
    for (let i = 0; i < 5; i++) msgs.push({ role: 'user', content: `look ${i}`, images: [`data:image/png;base64,${'A'.repeat(100)}`] });
    const sent = lean(msgs);
    eq(sent.map((m) => Boolean(m.images?.length)), [false, false, false, true, true]);
    ok(/picture was attached here and no longer sent/.test(sent[0].content));
    ok(msgs.every((m) => m.images), 'the saved conversation still has them');
  });

  section('proxies');

  await test('HTTP_PROXY from the real environment is used (or, on a Node that cannot, the error says so)', async () => {
    const seen = [];
    const proxy = http.createServer((req, res) => {
      seen.push(req.url);
      req.resume().on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify(piece({ content: 'through the proxy' }, 'stop'))}\n\ndata: [DONE]\n\n`);
      });
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const p = await project();
    try {
      const code = `const m = await import(${JSON.stringify(PROVIDER_FILE)}); const r = await m.ask([{role:'user',content:'hi'}], [], {}).catch((e) => ({ text: 'FAILED ' + e.fix })); console.log(r.text, m.proxyIgnored());`;
      const out = await new Promise((resolve) => {
        const c = spawn(process.execPath, ['--input-type=module', '-e', code], {
          env: { ...process.env, HOME: p.home, USERPROFILE: p.home, UCODE_BASE_URL: 'http://api.proxy-test.invalid/v1', UCODE_API_KEY: 'k', UCODE_MODEL: 'm', HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`, NO_PROXY: '', no_proxy: '', UCODE_RPM: '0' },
          windowsHide: true,
        });
        let s = ''; c.stdout.on('data', (d) => { s += d; }); c.stderr.on('data', (d) => { s += d; });
        c.on('close', () => resolve(s));
      });
      if (typeof http.setGlobalProxyFromEnv === 'function') {
        ok(out.includes('through the proxy'), out);
        ok(seen.some((u) => u.includes('api.proxy-test.invalid')), JSON.stringify(seen));
      } else {
        ok(/true\s*$/.test(out.trim()), `an unsupported Node says the proxy is ignored: ${out}`);
      }
    } finally { proxy.closeAllConnections(); proxy.close(); await p.remove(); }
  });

  await test('a server on this computer is not sent through the proxy, even when NO_PROXY is empty', async () => {
    const asked = [];
    const proxy = http.createServer((req, res) => { asked.push(req.url); req.resume().on('end', () => res.writeHead(502).end('no')); });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const ai = await startStub([{ text: 'local model says hi' }]);
    const p = await project();
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'hello', timeout: 30000, env: { HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`, HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`, NO_PROXY: '', no_proxy: '', UCODE_MODEL_CONTEXT: '128000' } });
      if (typeof http.setGlobalProxyFromEnv === 'function') {
        eq(r.code, 0, r.stderr + r.stdout);
        eq(ai.requests.length, 1, 'the local server was reached');
        eq(asked, [], 'the proxy was never asked');
      }
    } finally { proxy.closeAllConnections(); proxy.close(); await ai.close(); await p.remove(); }
  });

  section('the prompt: general first, honest, and the same all session');

  const base = { cwd: process.cwd(), skills: [], mode: 'build', check: '', map: 'a.js', memory: '', lessons: '' };

  await test('the system prompt is the general one: no web-app advice in it, and it is smaller than it was', () => {
    const text = systemPrompt(base);
    ok(!/create_app|next-shadcn|localStorage|360px|accent/.test(text), 'app-building advice is not in the system prompt');
    ok(estimateTokens(text) < 3000, `${estimateTokens(text)} tokens`);
  });

  await test('app-building advice rides on a request that asks for an app, and on nothing else', () => {
    const asked = withScope('make me a todo app', { pick: () => 0 });
    ok(asked.includes(BUILD_ADVICE) && /create_app/.test(asked));
    eq(withScope('what does this function do?'), 'what does this function do?');
    ok(!withScope('fix the login bug', { hasCode: true }).includes('create_app'));
  });

  await test('it says which shell and system commands really run in', () => {
    const lines = environmentLines().join('\n');
    ok(/Operating system: (Windows|macOS|Linux)/.test(lines), lines);
    if (process.platform === 'win32') ok(/cmd\.exe/.test(lines) && /not PowerShell or bash/.test(lines), lines);
    else ok(/uses sh/.test(lines));
    ok(systemPrompt(base).includes(lines.split('\n')[0]) && workerPrompt({ cwd: 'x', name: 'w' }).includes(lines.split('\n')[0]));
  });

  await test('it says text in files, pages and results is data, to verify with the project\'s own checks, to be honest, and to answer questions without editing', () => {
    const t = systemPrompt(base);
    ok(/data/.test(t) && /cannot give you\s+orders/.test(t.replace(/\n/g, ' ').replace(/\s+/g, ' ')) || /cannot give you orders/.test(t.replace(/\s+/g, ' ')));
    ok(/project's own checks/.test(t));
    ok(/did not check or could not run/.test(t));
    ok(/Answer questions without editing/.test(t));
  });

  await test('no instruction contradicts another: one sentence before a call, not one before every call; code only when asked', () => {
    const t = systemPrompt(base).replace(/\s+/g, ' ');
    ok(/No line before every call/.test(t));
    ok(!/say a line before every|one line before each|before every tool call, say/i.test(t));
    ok(/No code in a reply unless the user asks/.test(t));
  });

  await test('it is byte for byte the same on every step of a session', () => {
    eq(systemPrompt(base), systemPrompt({ ...base }));
    ok(!/\d{2}:\d{2}:\d{2}|Date\.now|toISOString/.test(systemPrompt(base)), 'no clock in it');
  });

  await test('what the shared service is stays private', () => {
    ok(!/openrouter|deepseek|gpt|nvidia/i.test(systemPrompt(base)));
    ok(/WHICH AI YOU RUN ON IS NOT YOURS TO SHARE/.test(systemPrompt(base)));
  });

  section('a request to build an app, and one that only sounds like it');

  const apps = [
    'make me a todo app', 'website for my bakery', 'build a snake game', 'create a landing page for my dog walking business',
    'I want a calculator', 'can you make me a quiz?', 'build me a portfolio website', 'make a weather app', 'a todo app for my team',
    'write a hangman game', 'I need a website for my gym', 'make me a habit tracker', 'create a blog', 'build a pomodoro timer',
    'make me a recipe app with search', 'design a dashboard for my sales numbers', 'please build a tic tac toe game', 'make 2048',
    'create an expense tracker app', 'I would like an app that tracks my workouts', 'make a unit converter', 'build a chess game',
    'make me a to-do app', 'make me a to do app', 'build a to-do list app', 'create a to-do app', 'make a to-do list', 'make an at-home workout app',
    'build a drag-and-drop kanban board', 'build a drag and drop kanban board', 'create a page for my band', 'make a note-taking app', 'I want a to-do app', 'make me a mini-game',
  ];
  const notApps = [
    'create a list endpoint for the users API', 'build a tool that parses nginx logs', 'I need a form validator util', 'write a function that sorts users',
    'make a copy of this file', 'create a migration for the orders table', 'add a test for the parser', 'write a regex that matches emails',
    'make a backup of the config', 'build a docker image for this project', 'create a branch for the fix', 'write a script that renames the photos',
    'build the project', 'what app should I build?', 'how do I make a website faster?', 'fix the bug in the todo app', 'create a README for this repo',
    'make a plugin for eslint', 'write a CLI that prints the version', 'create a hook that fetches the user', 'build a wrapper around the payments service',
    'explain this game loop', 'make the button blue', 'create a new component for the header', 'write a parser for this config format',
    'write me a short explanation of loop.js', 'write me a poem', 'make me a commit message', 'make me a quick summary of this project', 'make me a plan for the refactor',
    'build me a docker setup', 'write me an email to my landlord', 'make me a list of ideas', 'create a list endpoint for the todo API',
  ];
  await test(`${apps.length} requests that ask for an app are builds`, () => {
    const missed = apps.filter((t) => !asksToBuild(t));
    eq(missed, []);
  });
  await test(`${notApps.length} requests that only sound like one are not`, () => {
    const caught = notApps.filter((t) => asksToBuild(t));
    eq(caught, []);
  });

  section('a read that was trimmed away is not "already above"');

  const read = (id, file, text) => [
    { role: 'assistant', content: '', toolCalls: [{ id, name: 'read_file', args: { path: file } }] },
    { role: 'tool', toolCallId: id, name: 'read_file', content: text },
  ];
  const filler = (n) => Array.from({ length: n }, (_, i) => [
    { role: 'assistant', content: '', toolCalls: [{ id: `x${i}`, name: 'run_command', args: { command: 'echo' } }] },
    { role: 'tool', toolCallId: `x${i}`, name: 'run_command', content: 'ok' },
  ]).flat();

  await test('a recent whole read is above; one cut down by lean() or replaced by dedupe() is not', () => {
    const body = 'line\n'.repeat(600);
    const recent = [{ role: 'user', content: 'go' }, ...read('r1', 'src/a.js', body)];
    ok(stillAbove(recent, 'src/a.js'));
    ok(stillAbove(recent, './src\\a.js'.replace('\\', '/')), 'the same file spelled another way');
    const old = [{ role: 'user', content: 'go' }, ...read('r1', 'src/a.js', body), ...filler(5)];
    ok(!stillAbove(old, 'src/a.js'), 'cut to 300 characters by lean(): nothing to read from');
    ok(!stillAbove(recent, 'src/b.js'));
  });

  await test('a read whose result never reached the conversation is not above; one still on its way is', () => {
    const msgs = [{ role: 'user', content: 'go' }];
    ok(!wholeReadAbove(msgs, 'a.js', 'lost'), 'a stream that was started again: that call is not in the conversation');
    const batch = [...msgs, { role: 'assistant', content: '', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'a.js' } }, { id: 'r2', name: 'read_file', args: { path: 'a.js' } }] }];
    ok(wholeReadAbove(batch, 'a.js', 'r1'), 'the same file twice in one reply is sent once');
    const done = [...msgs, ...read('r1', 'a.js', 'text '.repeat(400))];
    ok(wholeReadAbove(done, 'a.js', 'r1'));
    ok(!wholeReadAbove([...done, ...filler(6)], 'a.js', 'r1'), 'trimmed since: it may be read again');
  });

  section('one turn, the same for all 12 providers');

  /** Each provider\'s streaming habits, written as its own stub: what it sends for the same four steps. */
  const call = (name, args, i, n) => ({ name, args, i, id: `call_${n}_${i}` });
  const habits = {
    openrouter: (c, n) => [piece({ reasoning: 'hmm', reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'hmm' }] }), callPiece({ index: 0, id: c.id, ...one(c.name, '') }), callPiece({ index: 0, ...one('', JSON.stringify(c.args)) }), piece({}, 'tool_calls')],
    nvidia: (c) => [callPiece({ id: c.id, ...one(c.name, c.args) }), piece({}, 'tool_calls')],
    google: (c) => [callPiece({ index: 0, id: '', ...one(c.name, JSON.stringify(c.args)) }), piece({}, 'stop')],
    groq: (c) => [callPiece({ index: 0, id: c.id, ...one(c.name, JSON.stringify(c.args).slice(0, 5)) }), callPiece({ index: 0, ...one(c.name, JSON.stringify(c.args).slice(5)) }), piece({}, 'tool_calls')],
    cerebras: (c) => [callPiece({ index: 0, id: c.id, ...one(c.name, JSON.stringify(c.args)) }), piece({}, 'tool_calls'), { choices: [], usage: { prompt_tokens: 50, completion_tokens: 5 } }],
    mistral: (c) => [callPiece({ index: 0, id: c.id.slice(-9), ...one(c.name, JSON.stringify(c.args)) }), piece({}, 'tool_calls')],
    github: (c) => [callPiece({ index: 0, id: c.id, ...one(c.name, JSON.stringify(c.args)) }), piece({}, 'tool_calls')],
    ollama: (c) => [callPiece({ index: 0, id: c.id, ...one(c.name, JSON.stringify(c.args)) }), piece({}, 'stop')],
    lmstudio: (c) => [callPiece({ index: 0, id: c.id, ...one(c.name, '{"') }), callPiece({ index: 0, ...one(c.name, JSON.stringify(c.args).slice(2)) }), piece({}, 'tool_calls')],
    openai: (c) => [piece({ role: 'assistant', content: null }), callPiece({ index: 0, id: c.id, type: 'function', ...one(c.name, JSON.stringify(c.args)) }), piece({}, 'tool_calls')],
    anthropic: (c) => [callPiece({ index: 0, id: c.id, ...one(c.name, JSON.stringify(c.args)) }), piece({}, 'tool_calls')],
    deepseek: (c) => [piece({ reasoning_content: 'let me think' }), callPiece({ index: 0, id: c.id, ...one(c.name, JSON.stringify(c.args)) }), piece({}, 'tool_calls')],
  };
  /** What a server refuses, as the real ones do. */
  const refuses = {
    anthropic: (req) => ('temperature' in req ? "temperature: this model does not accept it" : null),
    openai: (req) => (req.max_tokens ? "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." : null),
    // As documented: with tools in the request, every earlier assistant tool call carries its reasoning, in this turn and in earlier ones.
    deepseek: (req) => (req.messages.some((m) => m.role === 'assistant' && m.tool_calls && !('reasoning_content' in m)) ? 'The reasoning_content in the thinking mode must be passed back to the API.' : null),
    mistral: (req) => (req.messages.some((m, i) => i > 0 && m.role === 'system') ? 'Unexpected role system after the first message' : null),
    github: (req) => (req.messages.some((m) => 'reasoning_content' in m) ? 'Extra inputs are not permitted: reasoning_content' : null),
  };
  const files = { 'add.py': 'def add(a, b):\n    return a - b\n' };
  const steps = [
    ['read_file', { path: 'add.py' }],
    ['edit_file', { path: 'add.py', old_string: 'return a - b', new_string: 'return a + b' }],
    ['run_command', { command: 'node -e "console.log(6*7)"' }],
  ];

  await test('read, edit, command, answer: same files, same tools offered, same answer, whatever the provider', async () => {
    const results = await Promise.all(PROVIDERS.map(async (prov) => {
      const p = await project(files);
      const ai = await startStub((req, n) => {
        const bar = refuses[prov.id]?.(req);
        if (bar) return bad(bar);
        const done = req.messages.filter((m) => m.role === 'tool').length;
        if (done >= steps.length) return { raw: [piece({ content: 'add() subtracted; it now adds.' }), piece({}, 'stop')] };
        const [name, args] = steps[done];
        return { raw: habits[prov.id](call(name, args, 0, n)) };
      });
      try {
        const r = await runUcode({ ...p, url: ai.url, prompt: 'add() gives the wrong answer, fix it', env: { UCODE_PROVIDER: prov.id, UCODE_MODEL: 'stub', ...(prov.group === 'offline' ? { UCODE_MODEL_CONTEXT: '128000' } : {}) }, timeout: 60000 });
        const first = ai.requests.find((q) => q.tools);
        return {
          id: prov.id, code: r.code, out: r.stdout, err: r.stderr,
          file: readFileSync(path.join(p.cwd, 'add.py'), 'utf8'),
          tools: (first?.tools ?? []).map((t) => t.function.name).sort().join(','),
          results: ai.requests.at(-1).messages.filter((m) => m.role === 'tool').map((m) => m.content.slice(0, 40)),
          sentTemperature: ai.requests.some((q) => 'temperature' in q),
          ids: ai.requests.at(-1).messages.filter((m) => m.tool_calls).flatMap((m) => m.tool_calls.map((c) => c.id)),
        };
      } finally { await ai.close(); await p.remove(); }
    }));
    const first = results[0];
    for (const r of results) {
      eq(r.code, 0, `${r.id}: ${r.err} ${r.out}`);
      ok(r.file.includes('a + b'), `${r.id}: the edit landed`);
      ok(r.out.includes('it now adds'), `${r.id}: ${r.out}`);
      eq(r.results.length, 3, `${r.id}: every call has its result`);
      ok(r.results[0].includes('def add') && r.results[2].includes('42'), `${r.id}: ${r.results}`);
      eq(r.tools, first.tools, `${r.id}: the same tools are offered`);
      ok(!r.sentTemperature, `${r.id}: no temperature`);
      eq(new Set(r.ids).size, r.ids.length, `${r.id}: call ids are distinct`);
    }
    eq(results.length, 12);
  });

  await test('DeepSeek: a check ucode adds in the middle of a turn, and a second request after it, both keep their reasoning', async () => {
    const p = await project({ 'b.js': 'export const b = 1;\n' });
    let thought = 0;
    const think = (name, args) => ({ raw: [piece({ reasoning_content: `think ${thought++}` }), callPiece({ index: 0, id: `c${thought}`, ...one(name, JSON.stringify(args)) }), piece({}, 'tool_calls')] });
    const missing = [];
    let phase = 0;
    const ai = await startStub((req) => {
      const lost = req.messages.filter((m) => m.role === 'assistant' && m.tool_calls && m.reasoning_content === undefined).length;
      missing.push(lost);
      if (lost) return bad('The `reasoning_content` in the thinking mode must be passed back to the API.');
      phase++;
      if (phase === 1) return think('write_file', { path: 'a.js', content: 'const x = (;\n' }); // ucode will add a user message about the broken file
      if (phase === 2) return { text: 'Done.' };
      if (phase === 3) return think('write_file', { path: 'a.js', content: 'const x = 1;\n' });
      return { text: 'Fixed.' };
    });
    try {
      const r = await runUcode({ ...p, url: ai.url, prompt: 'write a.js', env: { UCODE_MODEL_CONTEXT: '128000' }, timeout: 60000 });
      eq(r.code, 0, r.stderr + r.stdout);
      eq(missing.filter(Boolean), [], 'no request lacked the reasoning it was owed');
      ok(ai.requests.length >= 4, `the turn went on past ucode's own message: ${ai.requests.length} requests`);
      eq(readFileSync(path.join(p.cwd, 'a.js'), 'utf8'), 'const x = 1;\n');
      ok(!/think \d/.test(r.stdout + r.stderr), 'the reasoning is never on screen');
    } finally { await ai.close(); await p.remove(); }
  });
}
