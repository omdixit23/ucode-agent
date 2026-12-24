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
  { id: 'nvidia', name: 'NVIDIA', group: 'free', base: 'https://integrate.api.nvidia.com/v1', window: 64_000, verify: 'chat', keys: 'build.nvidia.com → Get API Key' },
  { id: 'google', name: 'Google AI', group: 'free', base: 'https://generativelanguage.googleapis.com/v1beta/openai', window: 128_000, keys: 'aistudio.google.com/apikey → Create API key' },
  { id: 'groq', name: 'Groq', group: 'free', base: 'https://api.groq.com/openai/v1', keys: 'console.groq.com/keys → Create API Key' },
  { id: 'cerebras', name: 'Cerebras', group: 'free', base: 'https://api.cerebras.ai/v1', keys: 'cloud.cerebras.ai → API Keys' },
  { id: 'mistral', name: 'Mistral', group: 'free', base: 'https://api.mistral.ai/v1', window: 128_000, keys: 'console.mistral.ai/api-keys → Create new key' },
  { id: 'github', name: 'GitHub Models', group: 'free', base: 'https://models.github.ai/inference', models: 'https://models.github.ai/catalog/models', verify: 'chat', keys: 'github.com/settings/tokens → fine-grained token with "Models" read access' },
  { id: 'ollama', name: 'Ollama', group: 'offline', base: 'http://localhost:11434/v1', noKey: true, keys: 'ollama.com → install, then: ollama pull <model>' },
  { id: 'lmstudio', name: 'LM Studio', group: 'offline', base: 'http://localhost:1234/v1', noKey: true, keys: 'lmstudio.ai → load a model, start the local server' },
  { id: 'openai', name: 'OpenAI', group: 'paid', base: 'https://api.openai.com/v1', window: 128_000, keys: 'platform.openai.com/api-keys → Create new secret key' },
  { id: 'anthropic', name: 'Anthropic', group: 'paid', base: 'https://api.anthropic.com/v1', window: 200_000, models: 'https://api.anthropic.com/v1/models?limit=1000', keys: 'console.anthropic.com → API Keys → Create Key' },
  { id: 'deepseek', name: 'DeepSeek', group: 'paid', base: 'https://api.deepseek.com/v1', window: 128_000, keys: 'platform.deepseek.com/api_keys → Create new API key' },
];

/** Context windows seen in a provider's list: `provider|model` -> tokens. */
const listed = new Map();

export const GROUPS = { free: 'free tier', offline: 'offline, no key', paid: 'paid' };
export const providerById = (id) => PROVIDERS.find((p) => p.id === id) ?? null;
export const keyVar = (p) => `UCODE_KEY_${p.id.toUpperCase()}`;

/** The same server, however it is spelled: case and a trailing slash do not matter. */
export function sameServer(a, b) {
  const clean = (u) => String(u ?? '').trim().replace(/\/+$/, '').toLowerCase();
  return clean(a) !== '' && clean(a) === clean(b);
}

/** The provider in use, or null on the shared service or a hand-set UCODE_BASE_URL. */
export const activeProvider = () => providerById(process.env.UCODE_PROVIDER?.trim());

/**
 * Point this process at the chosen provider, once it has a model. A hand-set
 * UCODE_BASE_URL wins: someone who wrote one in on purpose keeps it.
 */
export function applyProvider() {
  const p = activeProvider();
  if (!p || !process.env.UCODE_MODEL) return;
  if (process.env.UCODE_BASE_URL && !sameServer(process.env.UCODE_BASE_URL, p.base)) return;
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
    saveSettings({ UCODE_PROVIDER: null, UCODE_MODEL: null, UCODE_MODEL_CONTEXT: null });
    delete process.env.UCODE_BASE_URL;
    delete process.env.UCODE_API_KEY;
    return;
  }
  // Another provider's model would only 404 here.
  const keep = activeProvider()?.id === p.id ? {} : { UCODE_MODEL: null, UCODE_MODEL_CONTEXT: null };
  // The window the provider listed for this model goes with the choice, so it is known without asking again.
  const context = model ? listed.get(`${p.id}|${model}`) : undefined;
  saveSettings({ UCODE_PROVIDER: p.id, ...keep, ...(key ? { [keyVar(p)]: key } : {}), ...(model ? { UCODE_MODEL: model, UCODE_MODEL_CONTEXT: context ? String(context) : null } : {}) });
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

/** What each provider calls a model's window: the list says it one way or another. */
const contextOf = (m) => {
  const n = [m.context_length, m.context_window, m.max_context_length, m.max_model_len, m.inputTokenLimit, m.limits?.max_input_tokens, m.top_provider?.context_length]
    .map(Number).find((v) => v > 0);
  return n || null;
};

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
    rows.push({ id, free, context: contextOf(m) });
  }
  const seen = new Set();
  return rows
    .filter((r) => !seen.has(r.id) && seen.add(r.id))
    .sort((a, b) => Number(b.free) - Number(a.free) || a.id.localeCompare(b.id));
}

const authHeaders = (p, key) => ({
  ...(key && !p.noKey ? { Authorization: `Bearer ${key}` } : {}),
  ...(p.id === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : {}),
});

/**
 * The provider's models, read with this key: doubles as the check that the
 * key works. Returns { models } or { error } in words for the person.
 */
export async function fetchModels(p, key, timeout = 20_000) {
  const headers = authHeaders(p, key);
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
    await localWindows(p, models);
    for (const m of models) if (m.context) listed.set(`${p.id}|${m.id}`, m.context);
    return { models };
  } catch {
    return p.noKey
      ? { error: `Nothing answered at ${p.base}. Start ${p.name} first.` }
      : { error: `Could not reach ${p.name}. Check your internet connection.`, soft: true };
  }
}

/** A short look at a server: its own answer, or null. */
async function local(url, init, ms = 2000) {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

/** What Ollama says one model's window is: the num_ctx it is run with, else what is loaded now. */
async function ollamaWindow(origin, model) {
  const shown = await local(`${origin}/api/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }) });
  const set = /^\s*num_ctx\s+(\d+)/m.exec(shown?.parameters ?? '');
  if (set) return Number(set[1]);
  const running = (await local(`${origin}/api/ps`))?.models?.find((m) => m.name === model || m.model === model);
  return Number(running?.context_length) || null;
}

/** Offline servers do not put the window in their model list; their own API knows it. */
async function localWindows(p, models) {
  if (p.group !== 'offline') return;
  const origin = new URL(p.base).origin;
  if (p.id === 'ollama') {
    await Promise.all(models.slice(0, 40).map(async (m) => { m.context ??= await ollamaWindow(origin, m.id); }));
  } else if (p.id === 'lmstudio') {
    const info = new Map(((await local(`${origin}/api/v0/models`))?.data ?? []).map((m) => [m.id, Number(m.loaded_context_length) || Number(m.max_context_length) || null]));
    for (const m of models) m.context ??= info.get(m.id) ?? null;
  }
}

/** Windows asked of a server at run time: `base|model` -> tokens. A model not loaded yet has none to tell, so a few asks are allowed. */
const primed = new Map();
const tried = new Map();

/**
 * Ask once what the window is, when nothing saved it: Ollama's num_ctx for a server on this
 * computer, else the provider's own model list. Someone who chose their model before 1.74 has
 * no saved window, and a guess would have hidden tools from a 262k model. The answer is saved
 * with the choice, so it is asked once.
 */
export async function primeContext() {
  const base = process.env.UCODE_BASE_URL, model = process.env.UCODE_MODEL;
  const key = `${base}|${model}`;
  if (!base || !model || process.env.UCODE_MODEL_CONTEXT || primed.has(key) || (tried.get(key) ?? 0) >= 3) return;
  const p = activeProvider();
  const own = p && sameServer(base, p.base); // the provider's own server only: its key goes nowhere else
  tried.set(key, (tried.get(key) ?? 0) + 1);
  const direct = own ? p.group === 'offline' : isLocal(base); // a server on this computer is asked directly, a hosted one for its list
  const origin = new URL(base).origin;
  const n = (direct ? await ollamaWindow(origin, model) : own ? await listedWindow(p, model) : null)
    // A server set by hand is asked for its own list, with the key set for it.
    ?? (own ? null : await handSetWindow(base, model))
    // On this computer but not Ollama: often a router to big models, so its tools are not taken away on a guess.
    ?? (direct && !own && !(await local(`${origin}/api/version`)) ? 64_000 : null);
  if (!n) return;
  primed.set(key, n);
  if (own && !direct) try { saveSettings({ UCODE_MODEL_CONTEXT: String(n) }); } catch { /* read-only home: it is asked again next time */ }
}

/** What a hand-set server's own model list says. */
async function handSetWindow(base, model) {
  const key = process.env.UCODE_API_KEY;
  const data = await local(`${base.replace(/\/+$/, '')}/models`, { headers: key ? { Authorization: `Bearer ${key}` } : {} }, 4000);
  const m = (Array.isArray(data?.data) ? data.data : []).find((x) => x?.id === model);
  return m ? contextOf(m) : null;
}

/** The provider's list is read with the saved key (one request, no chat), looking for this model's window. */
async function listedWindow(p, model) {
  const data = await local(p.models ?? `${p.base}/models`, { headers: authHeaders(p, p.noKey ? '' : process.env[keyVar(p)]) }, 4000);
  return readModels(p, data).find((m) => m.id === model)?.context ?? null;
}

const isLocal = (base) => /^https?:\/\/(?:localhost|127\.|\[::1\])/i.test(base ?? '');

/**
 * The window of the model in use, as well as it is known: saved with the
 * choice, listed by the provider, asked of the server, else a guess that errs
 * small (ucode folds earlier; too big would be refused).
 */
export function modelContext() {
  const saved = Number(process.env.UCODE_MODEL_CONTEXT);
  if (saved > 0) return saved;
  const p = activeProvider(), model = process.env.UCODE_MODEL ?? '', base = process.env.UCODE_BASE_URL;
  const known = listed.get(`${p?.id}|${model}`) ?? primed.get(`${base}|${model}`);
  if (known) return known;
  // A server on this computer runs the model at whatever window it was started with, not the model's own.
  if (p ? p.group === 'offline' : isLocal(base)) return 8_192;
  // A hand-set server keeps the old guess; a context error corrects it (learnWindow). A hosted
  // provider that did not say is guessed above the small-window line: below it, tools are taken away.
  return p ? p.window ?? 64_000 : 128_000;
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
