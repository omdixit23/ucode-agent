// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * lsp.js — language-server errors after edits, the way opencode feeds them back.
 *
 * Only for TS, Python, Go and Rust, and only when that server is installed. A
 * server starts the first time a matching file is written, never for an HTML/JS
 * build. Nothing waits on it: an edit tells the server and returns at once, and
 * any errors that arrive are added to the next tool result.
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const SERVERS = [
  { ext: /\.(ts|tsx|mts|cts)$/, cmd: 'typescript-language-server', args: ['--stdio'], lang: (f) => (f.endsWith('x') ? 'typescriptreact' : 'typescript') },
  { ext: /\.py$/, cmd: 'pyright-langserver', args: ['--stdio'], lang: () => 'python' },
  { ext: /\.go$/, cmd: 'gopls', args: [], lang: () => 'go' },
  { ext: /\.rs$/, cmd: 'rust-analyzer', args: [], lang: () => 'rust' },
];

export class Lsp {
  constructor(root) {
    this.root = root;
    this.servers = new Map();
    this.errors = new Map();    // uri -> error lines
    this.reported = new Map();  // uri -> what was last told to the model
    process.once('exit', () => { for (const s of this.servers.values()) s.child.kill(); });
  }

  start(spec) {
    if (this.servers.has(spec.cmd)) return this.servers.get(spec.cmd);
    // TypeScript 7 is its own language server; older ones go through typescript-language-server.
    let [cmd, args] = [spec.cmd, spec.args];
    if (cmd === 'typescript-language-server') {
      const ts = path.join(this.root, 'node_modules', 'typescript');
      let major = 0;
      try { major = Number(JSON.parse(readFileSync(path.join(ts, 'package.json'), 'utf8')).version.split('.')[0]); } catch { /* no TS here */ }
      if (major >= 7) [cmd, args] = ['node', [path.join(ts, 'bin', 'tsc'), '--lsp', '--stdio']];
    }
    // One command string under a shell on Windows, where the servers are .cmd shims.
    const win = process.platform === 'win32';
    const child = spawn(win ? [cmd, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ') : cmd, win ? [] : args, {
      cwd: this.root, shell: win, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const s = { child, id: 0, docs: new Map(), pending: new Map(), dead: false };
    this.servers.set(spec.cmd, s);
    child.on('error', () => { s.dead = true; });
    child.on('exit', () => { s.dead = true; });
    child.stdin.on('error', () => { s.dead = true; });
    let buf = Buffer.alloc(0);
    child.stdout.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const head = buf.indexOf('\r\n\r\n');
        if (head < 0) return;
        const len = Number(/content-length:\s*(\d+)/i.exec(buf.subarray(0, head).toString())?.[1]);
        if (buf.length < head + 4 + len) return;
        const body = buf.subarray(head + 4, head + 4 + len).toString();
        buf = buf.subarray(head + 4 + len);
        try { this.onMessage(s, JSON.parse(body)); } catch { /* a bad frame is skipped */ }
      }
    });
    const root = pathToFileURL(this.root).href;
    s.ready = this.request(s, 'initialize', {
      processId: process.pid, rootUri: root, workspaceFolders: [{ uri: root, name: path.basename(this.root) }],
      capabilities: { textDocument: { publishDiagnostics: {}, synchronization: {} }, workspace: { configuration: true } },
    }).then(() => this.send(s, { method: 'initialized', params: {} }));
    s.ready.catch(() => { s.dead = true; });
    return s;
  }

  send(s, msg) {
    if (s.dead) return;
    const json = JSON.stringify({ jsonrpc: '2.0', ...msg });
    s.child.stdin.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
  }

  request(s, method, params) {
    const id = ++s.id;
    this.send(s, { id, method, params });
    return new Promise((resolve, reject) => {
      s.pending.set(id, { resolve, reject });
      setTimeout(() => reject(new Error(`${method} timed out`)), 30_000).unref();
    });
  }

  onMessage(s, msg) {
    if (msg.method === 'textDocument/publishDiagnostics') {
      this.setErrors(msg.params.uri, msg.params.diagnostics);
    } else if (msg.id != null && msg.method) {
      // Requests from the server need an answer or some servers stall.
      this.send(s, { id: msg.id, result: msg.method === 'workspace/configuration' ? (msg.params?.items ?? []).map(() => null) : null });
    } else if (msg.id != null) {
      const p = s.pending.get(msg.id);
      if (msg.error) p?.reject(new Error(msg.error.message));
      else p?.resolve(msg.result);
      s.pending.delete(msg.id);
    }
  }

  setErrors(uri, diagnostics = []) {
    const file = path.relative(this.root, fileURLToPath(uri));
    this.errors.set(uri, diagnostics.filter((d) => d.severity === 1)
      .map((d) => `${file}:${d.range.start.line + 1}:${d.range.start.character + 1}: ${d.message.split('\n')[0]}`));
  }

  /** A file was written: tell its server. Returns at once. */
  touch(abs) {
    const spec = SERVERS.find((x) => x.ext.test(abs));
    if (!spec) return;
    const s = this.start(spec);
    if (s.dead) return;
    s.ready.then(async () => {
      const text = await readFile(abs, 'utf8');
      const uri = pathToFileURL(abs).href;
      const version = (s.docs.get(uri) ?? 0) + 1;
      s.docs.set(uri, version);
      if (version === 1) this.send(s, { method: 'textDocument/didOpen', params: { textDocument: { uri, languageId: spec.lang(abs), version, text } } });
      else this.send(s, { method: 'textDocument/didChange', params: { textDocument: { uri, version }, contentChanges: [{ text }] } });
      // Servers that answer pull requests (TypeScript 7); push-only ones refuse and that is fine.
      const r = await this.request(s, 'textDocument/diagnostic', { textDocument: { uri } }).catch(() => null);
      if (r?.items) this.setErrors(uri, r.items);
    }).catch(() => {});
  }

  /** Errors that changed since the model last heard, or ''. */
  drain() {
    const lines = [];
    for (const [uri, errs] of this.errors) {
      const key = errs.join('\n');
      if (this.reported.get(uri) === key || (!errs.length && !this.reported.get(uri))) continue;
      this.reported.set(uri, key);
      lines.push(...(errs.length ? errs : [`${path.relative(this.root, fileURLToPath(uri))}: no errors now`]));
    }
    return lines.slice(0, 20).join('\n');
  }
}
