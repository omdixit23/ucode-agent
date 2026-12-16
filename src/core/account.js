// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * Who is asking, for the free shared service: a random id made once on this
 * computer, which message a request belongs to, how many free messages are
 * left today. Nothing personal. (Your own key goes straight to its provider:
 * see providers.js.)
 */
import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const HOME = join(homedir(), '.ucode');
const ID_FILE = join(HOME, 'id');
const SEEN = join(HOME, 'seen-daily-limit');
const SETUP = join(HOME, 'setup-done');
const STAR = join(HOME, 'star-hint');

/**
 * The "how do you want to run ucode?" question is still owed: never answered,
 * and not someone who was already using ucode before it was asked.
 */
export const setupOwed = () => !fs.existsSync(SETUP) && !fs.existsSync(ID_FILE);
export const setupDone = () => { try { fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(SETUP, ''); } catch {} };

/** True once ever, and never for the owner: the quiet line asking for a star. */
export function starHintDue() {
  if (process.env.UCODE_OWNER?.trim() || fs.existsSync(STAR)) return false;
  try { fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(STAR, ''); } catch { return false; }
  return true;
}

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

export function accountHeaders() {
  const h = { 'X-Ucode-Id': userId() };
  if (turn) h['X-Ucode-Turn'] = turn;
  if (process.env.UCODE_OWNER?.trim()) h['X-Ucode-Owner'] = process.env.UCODE_OWNER.trim();
  return h;
}

export function readQuota(headers) {
  const left = headers.get('x-ucode-left');
  if (left !== null) {
    quota.left = Number(left);
    quota.reset = Number(headers.get('x-ucode-reset')) || null;
  }
}

/** True once: the one-line notice about the daily limit, for people who had ucode before it. */
export function firstSightOfLimit() {
  if (fs.existsSync(SEEN)) return false;
  try { fs.writeFileSync(SEEN, ''); } catch {}
  return true;
}
