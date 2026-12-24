// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * scope.js — keeping a new app to what was asked for.
 *
 * In the system prompt and the build-app skill alone, the model still built
 * "make me a tasks app" as a tasks app plus a pomodoro timer, a kanban board
 * and analytics — twice running — and the extra views were where the builds
 * broke. So the rule also rides on the request itself, the last thing the
 * model reads before it starts.
 */

import { BUILD_ADVICE } from './prompt.js';

export const SCOPE_NOTE =
  '(From ucode: if this asks for a new app, build it complete and well made, but as the one app asked ' +
  'for - no extra views or tools such as timers, calendars, kanban boards, analytics, stats or an ' +
  'editor for making your own, unless the request names them.)';

/**
 * A request for an app, a game or a site to be made: a making word (or "I want
 * a", or just "a website for my bakery"), then a phrase whose last word is
 * one of those things.
 *
 * It used to take any "make a ..." for one, so "create a list endpoint for the
 * users API" and "build a tool that parses nginx logs" got an app's design
 * direction and scope note, and the model redesigned the project. The word
 * that names the thing is its last, before any "for", "that" or "with": a
 * "list endpoint" is an endpoint, a "todo list" is a list.
 */
const VERB = String.raw`(?:make|build|create|design|generate|develop|code|write|craft|whip\s+up|put\s+together)`;
const DET = String.raw`(?:an?|the|some|my|our|your)`;
const APPS = new Set(['app', 'application', 'game', 'website', 'site', 'webpage', 'portfolio', 'blog', 'tracker', 'calculator', 'quiz', 'dashboard',
  'planner', 'converter', 'timer', 'stopwatch', 'clock', 'list', 'form', 'page', 'board', 'store', 'shop',
  'wiki', 'toe', 'snake', 'sudoku', 'wordle', 'chess', 'hangman', 'pong', 'tetris', 'minesweeper', 'checkers', '2048']);
/** Too general alone: "a list of ...", "a form", "a page" are as often a piece of code as the thing. */
const WEAK = new Set(['list', 'form', 'page', 'board', 'store', 'shop', 'site']);
/** What "make me a ..." cannot be: it makes code, not something for the person. */
const CODE = new Set(['endpoint', 'api', 'route', 'function', 'method', 'class', 'module', 'util', 'utils', 'utility', 'helper', 'library', 'lib', 'package',
  'script', 'parser', 'validator', 'hook', 'middleware', 'cli', 'command', 'query', 'migration', 'test', 'tests', 'schema', 'handler', 'service', 'plugin',
  'regex', 'wrapper', 'serializer', 'scraper', 'integration', 'interface', 'type', 'model', 'controller', 'branch', 'commit', 'copy', 'backup', 'file',
  'folder', 'directory', 'config', 'table', 'index', 'patch', 'fix', 'workflow', 'pipeline', 'dockerfile', 'image', 'container', 'repo', 'readme', 'docs',
  // words, not software: "make me a summary / poem / commit message"
  'message', 'summary', 'explanation', 'poem', 'story', 'email', 'letter', 'essay', 'plan', 'joke', 'paragraph', 'description', 'answer', 'sentence', 'report', 'reply', 'title', 'setup', 'checklist']);
/** Where the thing's name ends: "a tool THAT parses ...", "an app FOR dogs", "a blog WITH comments". */
// A hyphen is part of a word, not an end: "to-do", "at-home", "drag-and-drop".
const ENDS = /(?<![\w-])(?:that|which|who|whose|for|to|with|of|in|on|at|using|from|about|called|named|where|so|and|but|because|like|by|into|if|when|than)(?![\w-])|[,;:()]/i;
const NOT_NAME = new Set(['fix', 'add', 'update', 'change', 'edit', 'open', 'deploy', 'test', 'check', 'review', 'debug', 'explain', 'run', 'show', 'why', 'what', 'how',
  'the', 'this', 'that', 'our', 'your', 'is', 'are', 'does', 'not', 'it', 'its', 'remove', 'delete', 'rename', 'refactor', 'look', 'read', 'find', 'start', 'stop']);

/** The words of the name the phrase begins with, in lower case. */
const nameOf = (phrase) => (phrase.split(ENDS)[0].toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []).slice(0, 6);

/** Is this name (a, b, c, thing) an app-like thing? `bare` when it came with no "a" or "the" before it. */
function isApp(name, bare) {
  const head = name.at(-1).split('-').at(-1); // "stop-watch" is a watch
  if (!APPS.has(head)) return false;
  if (WEAK.has(head) && name.length < 2) return false;
  return !(bare && head.endsWith('s') && head !== 'toe' && !/^(?:bus|chess|class)$/.test(head)); // "make apps" asks what it can do
}

/** Asking, not telling: "what can you make?", "how does it work". */
const QUESTION = /\?\s*$|^\s*(?:what|how|why|when|where|who|which|does|do|is|are|should|would|can|could)\b/i;
/** "can you make me a quiz?" is a request wearing a question's clothes. */
const POLITE = /^\s*(?:please\s+)?(?:can|could|would|will)\s+you\s+(?:please\s+)?/i;

/** Does this message ask for something to be built? Never for a question. */
export function asksToBuild(input) {
  // "to do", "to-do" and "todo" are one word; "drag and drop" is one thing
  const text = String(input ?? '').replace(/\bto[\s-]do\b/gi, 'todo').replace(/\bdrag and drop\b/gi, 'drag-and-drop');
  const polite = POLITE.test(text);
  if (QUESTION.test(text) && !polite) return false;
  const ask = polite ? text.replace(POLITE, '').replace(/\?\s*$/, '') : text;
  if (/^\s*(?:what|how|why|when|where|who|which)\b/i.test(ask)) return false;

  // make [me] [a] <name>
  const make = new RegExp(`\\b${VERB}\\s+(me\\s+|us\\s+)?(?:(${DET})\\s+)?([^.?!\\n]{1,80})`, 'i').exec(ask);
  if (make) {
    const name = nameOf(make[3]);
    // "make me a ...": for the person, unless it is code or words ("write me a poem"); a lone "list" or "form" is as often a piece of code
    if (make[1] && make[2] && !/^write/i.test(make[0])) return name.length > 0 && !CODE.has(name.at(-1)) && !(WEAK.has(name.at(-1)) && name.length < 2);
    if (name.length && isApp(name, !make[2])) return true;
    if (/^(?:page|site)\b/i.test(name.at(-1)) && /\bfor\s+(?:my|our)\b/i.test(make[3])) return true; // "a page for my band"
  }
  // I want / I need a <name>
  const want = new RegExp(`\\bi(?:\\s+would|'d)?\\s+(?:want|need|like)\\s+(?:to\\s+have\\s+)?(?:an?|some)\\s+([^.?!\\n]{1,80})`, 'i').exec(ask);
  if (want && isApp(nameOf(want[1]), false)) return true;

  // "a website for my bakery", "todo app", "snake game": no verb, a short phrase that is the thing.
  const words = nameOf(ask);
  const first = ask.toLowerCase().match(/[\p{L}\p{N}-]+/u)?.[0];
  const phrase = ask.split(/[.?!\n]/)[0].trim().split(/\s+/);
  const nominal = /^(?:an?\s+|my\s+)?(?:[\p{L}-]+\s+){0,2}(?:app|website|web\s?site|landing\s+page|portfolio|blog|game|dashboard|tracker|calculator|quiz)\s+(?:for|about)\b/iu.test(ask);
  if (nominal && !phrase.slice(0, 3).some((w) => NOT_NAME.has(w.toLowerCase()))) return true;
  return phrase.length >= 2 && phrase.length <= 5 && !NOT_NAME.has(first) && words.length === phrase.length && isApp(words, true) && !WEAK.has(words.at(-1));
}

/**
 * A design direction for one build, so two apps never come out the same.
 *
 * Left to itself the model reaches for the same tone, the same system font and
 * whatever accent the starter shipped with. Handing it a direction - a tone,
 * a pair of typefaces, an accent - is a choice already made, which is free; a
 * generic build caught afterwards costs a fix round. Every font is a free
 * Google Font with a system fallback, so an offline page still renders.
 */
export const DIRECTIONS = [
  { tone: 'calm', display: 'DM Serif Display', body: 'DM Sans', accent: '#c2410c', base: 'light' },
  { tone: 'technical', display: 'JetBrains Mono', body: 'IBM Plex Sans', accent: '#16a34a', base: 'dark' },
  { tone: 'playful', display: 'Baloo 2', body: 'Nunito', accent: '#e11d48', base: 'light' },
  { tone: 'editorial', display: 'Fraunces', body: 'Source Sans 3', accent: '#b45309', base: 'light' },
  { tone: 'clinical', display: 'IBM Plex Sans', body: 'IBM Plex Sans', accent: '#0369a1', base: 'light' },
  { tone: 'industrial', display: 'Space Grotesk', body: 'Space Grotesk', accent: '#eab308', base: 'dark' },
  { tone: 'warm', display: 'Bricolage Grotesque', body: 'Figtree', accent: '#ea580c', base: 'light' },
  { tone: 'dense', display: 'Manrope', body: 'Manrope', accent: '#2563eb', base: 'light' },
  { tone: 'retro', display: 'Righteous', body: 'Rubik', accent: '#db2777', base: 'dark' },
  { tone: 'natural', display: 'Lora', body: 'Karla', accent: '#4d7c0f', base: 'light' },
  { tone: 'bold', display: 'Archivo Black', body: 'Archivo', accent: '#dc2626', base: 'light' },
  { tone: 'soft', display: 'Quicksand', body: 'Mulish', accent: '#0e7490', base: 'light' },
];

/** The direction note for one build. `pick` is for tests. */
export function directionNote(pick = Math.random) {
  const d = DIRECTIONS[Math.floor(pick() * DIRECTIONS.length) % DIRECTIONS.length];
  const type = d.display === d.body ? `"${d.display}"` : `"${d.display}" for headings and "${d.body}" for text`;
  return '(From ucode: design direction for this build, unless the request sets its own - ' +
    `tone ${d.tone}; type ${type}, from Google Fonts with a system fallback; accent ${d.accent} ` +
    `on a ${d.base} base. In the same reply as your first tool call, say in one line the app's name, ` +
    'its tone, its accent and the one memorable detail it will have, then build to exactly that.)';
}

/**
 * A change to code that already exists - the other half of what ucode is for.
 *
 * Every rule in the system prompt about building is about a new app: design
 * it, write it whole, hand it over. Asked to fix a bug in a real project, a
 * model following those rules redesigns the page. So a change request in a
 * folder with code in it carries its own note instead.
 */
export const EDIT_NOTE =
  '(From ucode: this is a change to an existing project. Find the code first - find_symbol, grep ' +
  'or outline - then read only the files involved, together in one read_files. Make the smallest ' +
  'change that does it, in the style the code already uses. Do not redesign, rename or reformat ' +
  'what works, and do not start a new app. Then run the project\'s checks.)';

const CHANGE = /\b(?:fix|bug|error|broken|crash|fails?|change|update|refactor|rename|add|remove|delete|improve|optimi[sz]e|clean ?up|move|replace|support|implement|make it|make the)\b/i;

/** Does this message ask for a change to code that is already here? */
export const asksToChange = (input) => !asksToBuild(input) && CHANGE.test(input);

/**
 * The request as the model sees it. One that asks for an app carries how to
 * build one, the scope note and a design direction; a change in a folder with code in it
 * carries the note for working in an existing project.
 */
export function withScope(input, { hasCode = false, pick = Math.random } = {}) {
  if (asksToBuild(input)) return `${input}\n\n${BUILD_ADVICE}\n${directionNote(pick)}\n${SCOPE_NOTE}`;
  if (hasCode && asksToChange(input)) return `${input}\n\n${EDIT_NOTE}`;
  return input;
}

/** A message with no letters or digits in it ("+", "?", "...") — nothing to answer or build. */
export const isNoise = (input) => !/[\p{L}\p{N}]/u.test(String(input ?? ''));
