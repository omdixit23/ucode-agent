// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * doctor.js — `ucode doctor` and /doctor: is everything ucode needs working?
 *
 * Every check runs at once and each has a short deadline, so the whole report
 * takes a few seconds. A problem comes with the one thing that fixes it.
 * Secret values are never printed — only whether they are there and accepted.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { theme, dim, blue } from '../ui/theme.js';
import { VERSION } from './version.js';
import { ENV_FILE, SERVICE, customProvider, explain } from './provider.js';
import { newer } from './updater.js';

const DEADLINE = 6000;
const timed = (ms = DEADLINE) => AbortSignal.timeout(ms);

function version(cmd) {
  const r = spawnSync(`${cmd} --version`, { encoding: 'utf8', shell: true, timeout: 5000 });
  return r.status === 0 ? String(r.stdout).trim().split('\n')[0] : null;
}

async function checkService() {
  const name = 'AI service';
  if (customProvider()) {
    try {
      const r = await fetch(`${process.env.UCODE_BASE_URL.replace(/\/$/, '')}/models`, { headers: { Authorization: `Bearer ${process.env.UCODE_API_KEY || 'none'}` }, signal: timed() });
      if (r.status === 401 || r.status === 403) return { ok: false, name, detail: 'the server at UCODE_BASE_URL rejected the key', fix: `Check UCODE_API_KEY in ${ENV_FILE}` };
      return { ok: true, name, detail: 'the server at UCODE_BASE_URL answers' };
    } catch (err) {
      return { ok: false, name, detail: 'no answer from UCODE_BASE_URL', fix: `Start that server, or remove UCODE_BASE_URL from ${ENV_FILE} to use ucode's own` };
    }
  }
  try {
    const r = await fetch(`${SERVICE}/health`, { signal: timed() });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.ok) {
      const f = explain(Object.assign(new Error(`HTTP ${r.status}`), { status: r.ok ? 502 : r.status, error: j?.error }));
      return { ok: false, name, detail: f.failed, fix: f.fix };
    }
    if (j.remaining === 0) return { ok: null, name, detail: 'up, but today\'s free requests are used up', fix: `They start again at ${new Date(j.reset_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` };
    return { ok: true, name, detail: Number.isFinite(j.remaining) ? `up · ${j.remaining} free requests left today, shared by everyone` : 'up' };
  } catch (err) {
    const f = explain(err);
    return { ok: false, name, detail: err.name === 'TimeoutError' ? 'no answer' : f.failed, fix: f.fix };
  }
}

async function checkVercel() {
  const token = process.env.VERCEL_TOKEN;
  if (!token) return { ok: null, name: 'Vercel', detail: 'no token — /deploy needs one', fix: `vercel.com/account/tokens → Create Token, then add VERCEL_TOKEN=... to ${ENV_FILE}` };
  try {
    const r = await fetch('https://api.vercel.com/v2/user', { headers: { Authorization: `Bearer ${token}` }, signal: timed() });
    if (!r.ok) return { ok: false, name: 'Vercel', detail: 'token rejected', fix: 'Make a new token at vercel.com/account/tokens' };
    const j = await r.json();
    return { ok: true, name: 'Vercel', detail: `ready to deploy as ${j.user?.username ?? 'you'}` };
  } catch {
    return { ok: false, name: 'Vercel', detail: 'could not reach Vercel', fix: 'Check your internet connection' };
  }
}

async function checkBrowser() {
  try {
    const { chromium } = await import('playwright-core');
    for (const channel of ['msedge', 'chrome']) {
      try {
        const b = await chromium.launch({ channel, headless: true, timeout: 8000 });
        await b.close();
        return { ok: true, name: 'Browser', detail: `${channel === 'msedge' ? 'Edge' : 'Chrome'} — look_at_app can see your apps` };
      } catch { /* try the next one */ }
    }
  } catch { /* playwright-core missing */ }
  return { ok: false, name: 'Browser', detail: 'no Edge or Chrome found', fix: 'Install Google Chrome or Microsoft Edge' };
}

async function checkVersion() {
  try {
    const r = await fetch('https://registry.npmjs.org/@omdixit23/ucode/latest', { signal: timed() });
    const latest = (await r.json()).version;
    return newer(latest, VERSION)
      ? { ok: null, name: 'ucode', detail: `${VERSION} · ${latest} is out`, fix: 'It updates itself on the next start, or: npm install -g @omdixit23/ucode' }
      : { ok: true, name: 'ucode', detail: `${VERSION} · up to date` };
  } catch {
    return { ok: true, name: 'ucode', detail: VERSION };
  }
}

function checkTools() {
  const [major] = process.versions.node.split('.').map(Number);
  const out = [
    major >= 22
      ? { ok: true, name: 'Node', detail: process.versions.node }
      : { ok: false, name: 'Node', detail: process.versions.node, fix: 'Install Node 22 or newer from nodejs.org' },
  ];
  const npm = version('npm');
  out.push(npm ? { ok: true, name: 'npm', detail: npm } : { ok: false, name: 'npm', detail: 'not found', fix: 'Reinstall Node, which includes npm' });
  const git = version('git');
  out.push(git ? { ok: true, name: 'git', detail: git.replace(/^git version /, '') } : { ok: null, name: 'git', detail: 'not found', fix: 'Optional — install git to keep history of your apps' });
  const cache = path.join(os.homedir(), '.ucode', 'cache');
  if (existsSync(cache)) out.push({ ok: true, name: 'Starter cache', detail: `${readdirSync(cache).length} ready` });
  return out;
}

/** Run every check; returns the lines to print. */
export async function runDoctor() {
  const results = [
    ...checkTools(),
    ...(await Promise.all([checkService(), checkVercel(), checkBrowser(), checkVersion()])),
  ];
  const width = Math.max(...results.map((r) => r.name.length));
  const lines = ['', `  ${blue('ucode doctor')}`];
  for (const r of results) {
    const mark = r.ok === true ? theme.ok('✓') : r.ok === false ? theme.error('✗') : theme.warn('!');
    lines.push(`  ${mark} ${r.name.padEnd(width)}  ${r.detail}`);
    if (r.fix && r.ok !== true) lines.push(`    ${' '.repeat(width)}  ${dim(`→ ${r.fix}`)}`);
  }
  const bad = results.filter((r) => r.ok === false).length;
  lines.push('', bad ? `  ${bad} thing${bad === 1 ? '' : 's'} to fix` : `  ${theme.ok('All good')}`, '');
  return lines;
}
