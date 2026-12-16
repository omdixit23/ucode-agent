// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * Your own provider: a key you paste once, then that provider's own models,
 * called directly from this computer. ucode's free shared service is the other
 * way to run, and is not in this list.
 *
 * Every provider here speaks the same OpenAI-style API, so each one is only an
 * address, where to get a key, and how to read its model list. Choosing one
 * sets UCODE_BASE_URL, UCODE_API_KEY and UCODE_MODEL for this process, which
 * the rest of ucode already knows how to use.
 */
import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOME = join(homedir(), '.ucode');
const ENV = join(HOME, '.env');

export const PROVIDERS = [
  { id: 'openrouter', name: 'OpenRouter', group: 'free', base: 'https://openrouter.ai/api/v1', verify: '/key', keys: 'openrouter.ai/keys → Create key' },
  { id: 'nvidia', name: 'NVIDIA', group: 'free', base: 'https://integrate.api.nvidia.com/v1', verify: 'chat', keys: 'build.nvidia.com → Get API Key' },
  { id: 'google', name: 'Google AI', group: 'free', base: 'https://generativelanguage.googleapis.com/v1beta/openai', keys: 'aistudio.google.com/apikey → Create API key' },
  { id: 'groq', name: 'Groq', group: 'free', base: 'https://api.groq.com/openai/v1', keys: 'console.groq.com/keys → Create API Key' },
  { id: 'cerebras', name: 'Cerebras', group: 'free', base: 'https://api.cerebras.ai/v1', keys: 'cloud.cerebras.ai → API Keys' },
  { id: 'mistral', name: 'Mistral', group: 'free', base: 'https://api.mistral.ai/v1', keys: 'console.mistral.ai/api-keys → Create new key' },
  { id: 'github', name: 'GitHub Models', group: 'free', base: 'https://models.github.ai/inference', models: 'https://models.github.ai/catalog/models', verify: 'chat', keys: 'github.com/settings/tokens → fine-grained token with "Models" read access' },
  { id: 'ollama', name: 'Ollama', group: 'offline', base: 'http://localhost:11434/v1', noKey: true, keys: 'ollama.com → install, then: ollama pull <model>' },
  { id: 'lmstudio', name: 'LM Studio', group: 'offline', base: 'http://localhost:1234/v1', noKey: true, keys: 'lmstudio.ai → load a model, start the local server' },
  { id: 'openai', name: 'OpenAI', group: 'paid', base: 'https://api.openai.com/v1', keys: 'platform.openai.com/api-keys → Create new secret key' },
  { id: 'anthropic', name: 'Anthropic', group: 'paid', base: 'https://api.anthropic.com/v1', models: 'https://api.anthropic.com/v1/models?limit=1000', keys: 'console.anthropic.com → API Keys → Create Key' },
  { id: 'deepseek', name: 'DeepSeek', group: 'paid', base: 'https://api.deepseek.com/v1', keys: 'platform.deepseek.com/api_keys → Create new API key' },
];

export const GROUPS = { free: 'free tier', offline: 'offline, no key', paid: 'paid' };
export const providerById = (id) => PROVIDERS.find((p) => p.id === id) ?? null;
export const keyVar = (p) => `UCODE_KEY_${p.id.toUpperCase()}`;

/** The provider in use, or null on the shared service or a hand-set UCODE_BASE_URL. */
export const activeProvider = () => providerById(process.env.UCODE_PROVIDER?.trim());

/**
 * Point this process at the chosen provider, once it has a model. A hand-set
 * UCODE_BASE_URL wins: someone who wrote one in on purpose keeps it.
 */
export function applyProvider() {
  const p = activeProvider();
  if (!p || !process.env.UCODE_MODEL) return;
  if (process.env.UCODE_BASE_URL && process.env.UCODE_BASE_URL !== p.base) return;
  process.env.UCODE_BASE_URL = p.base;
  process.env.UCODE_API_KEY = p.noKey ? 'none' : (process.env[keyVar(p)] ?? '');
}

/** Write these settings to ~/.ucode/.env (a null value takes the line out) and into this process. */
export function saveSettings(values) {
  // One line each: a pasted newline must never become a setting of its own.
  if (Object.values(values).some((v) => /[\r\n]/.test(v ?? ''))) throw new Error('a setting cannot span lines');
  let text = '';
  try { text = fs.readFileSync(ENV, 'utf8'); } catch {}
  const lines = text.split(/\r?\n/).filter((l) => l && !Object.keys(values).some((k) => l.startsWith(`${k}=`)));
  for (const [k, v] of Object.entries(values)) {
    if (v === null || v === undefined) delete process.env[k];
    else { lines.push(`${k}=${v}`); process.env[k] = v; }
  }
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(ENV, lines.join('\n') + '\n', { mode: 0o600 });
}

/** Choose a provider and model and save them; null goes back to the shared service. */
export function useProvider(p, { key, model } = {}) {
  if (!p) {
    saveSettings({ UCODE_PROVIDER: null, UCODE_MODEL: null });
    delete process.env.UCODE_BASE_URL;
    delete process.env.UCODE_API_KEY;
    return;
  }
  // Another provider's model would only 404 here.
  const keep = activeProvider()?.id === p.id ? {} : { UCODE_MODEL: null };
  saveSettings({ UCODE_PROVIDER: p.id, ...keep, ...(key ? { [keyVar(p)]: key } : {}), ...(model ? { UCODE_MODEL: model } : {}) });
  delete process.env.UCODE_BASE_URL;
  applyProvider();
}

/** The environment for programs ucode starts, with every saved key taken out. */
export function withoutKeys(env) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (/^UCODE_(KEY(_\w+)?|API_KEY)$/.test(k)) delete out[k];
  return out;
}

/** Not chat models: they cannot run ucode at all. */
const NOT_CHAT = /embed|rerank|guard|reward|safety|moderation|whisper|tts|transcribe|dall-e|image|audio|realtime|clip|parse|retriever|search-preview|ocr|pii|detector|translate|calibration|decider/i;

/**
 * Turn a provider's model list into the picker's rows: only models that can
 * call tools where the list says, free ones first, then by name.
 */
export function readModels(p, body) {
  const list = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  const rows = [];
  for (const m of list) {
    const id = String(m?.id ?? m?.name ?? '').trim();
    if (!/^[\w.:/@+-]{1,200}$/.test(id) || NOT_CHAT.test(id)) continue;
    const tools = m.supported_parameters ?? m.capabilities;
    if (Array.isArray(tools) && tools.length && !tools.some((t) => /tool/i.test(t))) continue;
    if (tools && !Array.isArray(tools) && typeof tools === 'object' && tools.function_calling === false) continue;
    const price = m.pricing;
    const free = p.group !== 'paid' && (p.id !== 'openrouter' || id.endsWith(':free') || (price && Number(price.prompt) === 0 && Number(price.completion) === 0));
    rows.push({ id, free, context: Number(m.context_length) || null });
  }
  const seen = new Set();
  return rows
    .filter((r) => !seen.has(r.id) && seen.add(r.id))
    .sort((a, b) => Number(b.free) - Number(a.free) || a.id.localeCompare(b.id));
}

/**
 * The provider's models, read with this key: doubles as the check that the
 * key works. Returns { models } or { error } in words for the person.
 */
export async function fetchModels(p, key, timeout = 20_000) {
  const headers = {};
  if (key && !p.noKey) headers.Authorization = `Bearer ${key}`;
  if (p.id === 'anthropic') Object.assign(headers, { 'x-api-key': key, 'anthropic-version': '2023-06-01' });
  try {
    const r = await fetch(p.models ?? `${p.base}/models`, { headers, signal: AbortSignal.timeout(timeout) });
    const refused = { error: `${p.name} did not accept that key. Check you copied all of it.` };
    if (r.status === 401 || r.status === 403) return refused;
    if (!r.ok) return r.status === 400 && /key/i.test(await r.text()) ? refused : { error: `${p.name} answered HTTP ${r.status} for its model list.`, soft: true };
    const models = readModels(p, await r.json());
    if (!models.length) return { error: `${p.name} listed no models ucode can use.`, soft: true };
    // Some lists are public, so they say nothing about the key: ask once with it.
    if (p.verify && key) {
      // Some listed models are not chat models and answer 404 whatever the key: try a few.
      const tries = p.verify === 'chat' ? models.slice(0, 6) : [null];
      for (const m of tries) {
        const check = m
          ? await fetch(`${p.base}/chat/completions`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: m.id, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }), signal: AbortSignal.timeout(timeout) })
          : await fetch(`${p.base}${p.verify}`, { headers, signal: AbortSignal.timeout(timeout) });
        if (check.status === 401 || check.status === 403) return refused;
        if (check.status !== 404) break;
      }
    }
    return { models };
  } catch {
    return p.noKey
      ? { error: `Nothing answered at ${p.base}. Start ${p.name} first.` }
      : { error: `Could not reach ${p.name}. Check your internet connection.`, soft: true };
  }
}

/**
 * Keys saved before 1.74 went through ucode's service. They now go straight
 * to the provider they belong to; the model is asked for on the next start.
 */
export function moveOldKey() {
  const old = process.env.UCODE_KEY?.trim();
  if (!old || process.env.UCODE_PROVIDER) return;
  const p = /^nvapi-/.test(old) ? providerById('nvidia') : /^sk-or-/.test(old) ? providerById('openrouter') : null;
  try {
    saveSettings({ UCODE_KEY: null, ...(p ? { UCODE_PROVIDER: p.id, [keyVar(p)]: old } : {}) });
  } catch {}
}
