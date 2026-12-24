/**
 * stub.js — a pretend AI service, and a way to run the real `ucode -p` against
 * it. The one thing unit tests cannot show is a whole turn: what is sent, what
 * runs, what lands on disk, and what the user is told.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UCODE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ucode.js');

/**
 * `script` is the replies in order, or a function (request, n) => reply.
 * A reply is { text }, { calls: [[name, args], ...] }, { status, body } for an
 * error, or { raw: [chunk, ...] } for a provider's own odd streaming.
 */
export async function startStub(script) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      if (!req.url.endsWith('/chat/completions')) { res.writeHead(404).end('{}'); return; }
      const json = JSON.parse(body);
      const n = requests.push({ ...json, headers: req.headers }) - 1;
      const reply = (typeof script === 'function' ? await script(json, n) : script[n]) ?? { text: 'Done.' };
      if (reply.status) { res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers }).end(JSON.stringify(reply.body ?? {})); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      const chunks = reply.raw ?? [
        ...(reply.text ? [{ choices: [{ index: 0, delta: { content: reply.text } }] }] : []),
        ...(reply.calls ?? []).map(([name, args], i) => ({
          choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `call_${n}_${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
        })),
        { choices: [{ index: 0, delta: {}, finish_reason: reply.calls ? 'tool_calls' : 'stop' }] },
      ];
      for (const c of chunks) send(c);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); },
  };
}

/** A throwaway home and project; `files` is { 'a.js': 'text' }. */
export async function project(files = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ucode-turn-')));
  const cwd = path.join(base, 'proj');
  const home = path.join(base, 'home');
  await fs.mkdir(path.join(home, '.ucode'), { recursive: true });
  await fs.mkdir(cwd, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(cwd, rel)), { recursive: true });
    await fs.writeFile(path.join(cwd, rel), text);
  }
  return { base, cwd, home, remove: () => fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {}) };
}

/** Run `ucode -p <prompt>` for real. Resolves { code, stdout, stderr, json, ms }. */
export function runUcode({ cwd, home, url, prompt, args = [], env = {}, input = '', timeout = 40000 }) {
  return new Promise((resolve) => {
    const from = Date.now();
    const child = spawn(process.execPath, [UCODE, ...(prompt === undefined ? [] : ['-p', prompt]), ...args], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home, UCODE_BASE_URL: url, UCODE_MODEL: 'stub', UCODE_API_KEY: 'stub-key', UCODE_NO_UPDATE: '1', NO_COLOR: '1', ...env },
      windowsHide: true,
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('close', (code) => {
      clearTimeout(timer);
      let json = null; try { json = JSON.parse(stdout); } catch { /* not --json */ }
      resolve({ code, stdout, stderr, json, ms: Date.now() - from });
    });
  });
}
