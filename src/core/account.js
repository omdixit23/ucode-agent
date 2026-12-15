// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * Who is asking, for the free shared service: a random id made once on this
 * computer, which message a request belongs to, how many free messages are
 * left today, and the person's own key if they added one. Nothing personal.
 */
import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const HOME = join(homedir(), '.ucode');
const ID_FILE = join(HOME, 'id');
const ENV = join(HOME, '.env');
const SEEN = join(HOME, 'seen-daily-limit');

/** A brand-new install: nothing of ucode's on this computer yet. */
export const firstRun = !fs.existsSync(HOME);

let id = null;
export function userId() {
  if (id) return id;
  try { id = fs.readFileSync(ID_FILE, 'utf8').trim(); } catch {}
  if (!/^[\w-]{16,64}$/.test(id ?? '')) {
    id = randomUUID();
    try { fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(ID_FILE, id); } catch {}
  }
  return id;
}

let turn = null;
/** A new message from the person: every request until the next one counts as this one. */
export const newTurn = () => { turn = randomUUID(); };

export const quota = { left: null, reset: null };
let onShared = null;
/** Called when their own key did not answer and the shared service did instead. */
export const onSharedFallback = (f) => { onShared = f; };

export const ownKey = () => Boolean(process.env.UCODE_KEY?.trim());

export function accountHeaders() {
  const h = { 'X-Ucode-Id': userId() };
  if (turn) h['X-Ucode-Turn'] = turn;
  if (ownKey()) h['X-Ucode-Key'] = process.env.UCODE_KEY.trim();
  if (process.env.UCODE_OWNER?.trim()) h['X-Ucode-Owner'] = process.env.UCODE_OWNER.trim();
  return h;
}

export function readQuota(headers) {
  const left = headers.get('x-ucode-left');
  if (left !== null) {
    quota.left = Number(left);
    quota.reset = Number(headers.get('x-ucode-reset')) || null;
  }
  if (headers.get('x-ucode-shared') === '1') onShared?.();
}

/** Which kind of key this is, by its shape. */
export const keyKind = (k) =>
  /^nvapi-[\w-]{20,}$/.test(k) ? 'NVIDIA' : /^sk-or-[\w-]{20,}$/.test(k) ? 'OpenRouter' : null;

export async function checkKey(key, service) {
  try {
    const r = await fetch(`${service}/v1/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ucode-Key': key },
      body: '{}',
      signal: AbortSignal.timeout(30_000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** Save the key to ~/.ucode/.env (or take it out), so nobody has to open the file. */
export function saveKey(key) {
  let text = '';
  try { text = fs.readFileSync(ENV, 'utf8'); } catch {}
  const lines = text.split(/\r?\n/).filter((l) => l && !/^UCODE_KEY=/.test(l));
  if (key) lines.push(`UCODE_KEY=${key}`);
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(ENV, lines.join('\n') + '\n', { mode: 0o600 });
  if (key) process.env.UCODE_KEY = key;
  else delete process.env.UCODE_KEY;
}

/** True once: the one-line notice about the daily limit, for people who had ucode before it. */
export function firstSightOfLimit() {
  if (fs.existsSync(SEEN)) return false;
  try { fs.writeFileSync(SEEN, ''); } catch {}
  return true;
}
