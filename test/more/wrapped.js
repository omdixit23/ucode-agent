// Some OpenAI-compatible servers wrap every error in a list: [{ "error": { ... } }].
// With UCODE_BASE_URL pointed at one, its errors are still read for what they are.
import http from 'node:http';
import OpenAI from 'openai';
import { explain } from '../../src/core/provider.js';

async function says(status, error, headers = {}) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify([{ error }])); });
  }).listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const client = new OpenAI({ apiKey: 'x', baseURL: url, maxRetries: 0 });
  const was = process.env.UCODE_BASE_URL;
  process.env.UCODE_BASE_URL = url;
  try {
    await client.chat.completions.create({ model: 'any', messages: [{ role: 'user', content: 'hi' }] });
    throw new Error('expected an error');
  } catch (err) {
    return explain(err);
  } finally {
    if (was === undefined) delete process.env.UCODE_BASE_URL; else process.env.UCODE_BASE_URL = was;
    server.close();
  }
}

export default async function ({ test, section, ok, eq }) {
  section('errors wrapped in a list');

  await test('a used-up daily allowance is said as that, and never waited on', async () => {
    const f = await says(429, { code: 429, message: 'You exceeded your quota: requests per day. Please retry in 39s.' });
    eq(f.kind, 'rate_limit');
    ok(f.detail.daily, 'daily, though it says to retry in seconds');
  });

  await test('a per-minute limit is waited exactly as long as the server says', async () => {
    const f = await says(429, { code: 429, message: 'Too many requests. Please retry in 12s.' });
    eq(f.detail.daily, false);
    eq(f.detail.retryAfter, 12);
  });

  await test('a bad key is a bad key, not a malformed request that folds the conversation', async () => {
    const f = await says(400, { code: 400, message: 'Please pass a valid API key', status: 'INVALID_ARGUMENT' });
    eq(f.kind, 'invalid_api_key');
    ok(/UCODE_API_KEY/.test(f.fix), f.fix);
  });

  await test('a retired model is final', async () => {
    eq((await says(404, { code: 404, message: 'This model is no longer available to new users.' })).kind, 'bad_model');
  });

  await test('busy is a server problem, so it is asked again', async () => {
    eq((await says(503, { code: 503, message: 'This model is currently experiencing high demand.' })).kind, 'server');
  });
}
