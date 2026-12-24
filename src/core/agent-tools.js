// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/** agent-tools.js — the tools that belong to the agent itself: plan, ask, delegate, skills, look, add-ons. */

import { COLOUR_WORD, SPINNERS } from '../ui/theme.js';

/** Parallel workers at once, and how many steps each may take. */
export const MAX_WORKERS = 3;
export const WORKER_STEPS = Number(process.env.UCODE_WORKER_STEPS) || 60;

/** Workers build; they do not plan, delegate further, or load skills themselves. */
// create_app too: a worker builds a part of the app the lead already made.
/** Built-in themes for /theme, opencode's names, as ucode accents. */
export const THEMES = {
  ucode: '#4d8dff', tokyonight: '#7aa2f7', catppuccin: '#b4a7e5', gruvbox: '#d8a657', nord: '#88c0d0',
  everforest: '#a7c080', kanagawa: '#7e9cd8', ayu: '#e6b673', 'one-dark': '#61afef', dracula: '#a990e0',
  'rose-pine': '#d7a6a1', matrix: '#5cc98a',
};
/** A window under this many tokens gets the short prompt and short tool descriptions. */
export const SMALL_WINDOW = 48_000;
/** Left out for a small window: what a model with little room can do without. */
const SMALL_DROP = new Set(['delegate', 'add_mcp', 'install_plugin', 'add_block', 'update_plan', 'change_look', 'change_terminal']);

/** A schema with its explanations taken out (the keys named "description" in properties stay). */
const bare = (v) => Array.isArray(v) ? v.map(bare)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !(k === 'description' && typeof x === 'string')).map(([k, x]) => [k, bare(x)])) : v;

/** The tools for a small window: fewer, each described in a sentence. */
export const slimTools = (list) => list.filter((t) => !SMALL_DROP.has(t.name))
  .map((t) => ({ ...t, description: t.description.split(/(?<=[.!?])\s/)[0], parameters: bare(t.parameters) }));

export const WORKER_EXCLUDED = new Set(['delegate', 'update_plan', 'load_skill', 'create_app', 'ask_user', 'add_mcp', 'install_plugin']);

/** Asking beats guessing on a real fork in the road. Wording after opencode's question tool (MIT). */
export const askTool = {
  name: 'ask_user',
  description:
    'Ask the user one multiple-choice question and wait for the answer. Only for a decision ' +
    'that is genuinely theirs and changes what you build - not for things you can settle yourself, ' +
    'and never to ask permission to carry on. Give 2 to 6 short options; if you recommend one, put ' +
    'it first and add "(Recommended)". A way to type their own answer is added for you.',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The question, ending with a question mark.' },
      options: { type: 'array', description: '2 to 6 short choices.', items: { type: 'string' } },
    },
    required: ['question', 'options'],
  },
};

/** Installing an MCP server the user asked for, live in this session (opencode: `opencode mcp add`). */
export const installPluginTool = {
  name: 'install_plugin',
  description:
    'Install a ucode plugin for the user and turn it on now: an npm package name, or a link ' +
    'to a plugin .js file. It goes in ~/.ucode/plugins and its tools are usable at once.',
  parameters: {
    type: 'object',
    properties: { source: { type: 'string', description: 'npm package name, or https link to a .js file' } },
    required: ['source'],
  },
};

export const addMcpTool = {
  name: 'add_mcp',
  description:
    'Install an MCP server the user asked for: saves it to their ucode config and connects it ' +
    'now, so its tools are yours from the next step. Local server: command and args, e.g. "npx" ' +
    'with ["-y", "@upstash/context7-mcp"]. Remote server: url, plus headers if it needs them. ' +
    'Write a token as ${ENV_NAME}, never the secret itself.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Short name, letters, digits, - _ . only.' },
      command: { type: 'string' },
      args: { type: 'array', items: { type: 'string' } },
      url: { type: 'string' },
      headers: { type: 'object', additionalProperties: { type: 'string' } },
      project: { type: 'boolean', description: 'Only for this project instead of every project.' },
    },
    required: ['name'],
  },
};

export const planTool = {
  name: 'update_plan',
  description:
    'Keep a short checklist the user can see, for work with three or more steps. ' +
    'Send the whole list every time: at most 6 items, a few words each, with done: true ' +
    'on the finished ones. Update it as items finish. Skip it for small tasks.',
  parameters: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        description: 'The whole plan, in order. At most 6.',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'A few words: "Build the upload box".' },
            done: { type: 'boolean', description: 'True once it is finished.' },
          },
          required: ['text'],
        },
      },
    },
    required: ['items'],
  },
};

export const delegateTool = {
  name: 'delegate',
  description:
    'Build independent parts in parallel. Up to 3 workers run at once, each with the ' +
    'same tools as you. Use it when the work splits cleanly into parts that touch ' +
    'different files - e.g. the API route, the upload component and the results view. ' +
    'A worker sees only its instructions, so make them complete: the files it owns, ' +
    'what to build, the exact interfaces (props, types, request and response shapes) ' +
    'it must match, and the design rules. Set up shared files (package.json, design ' +
    'tokens, shared types) yourself first. You get back each worker\'s summary and ' +
    'the files it changed; wire the parts together and check the whole afterwards.',
  parameters: {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        description: 'Up to 3 independent pieces of work.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Two or three words: "api route", "upload ui".' },
            instructions: { type: 'string', description: 'Everything the worker needs to do its part completely.' },
            agent: { type: 'string', description: 'Optional: a helper agent from the project to do this part.' },
          },
          required: ['name', 'instructions'],
        },
      },
    },
    required: ['tasks'],
  },
};

/** Tools that only mean anything once there is code in the folder. */
export const LOOKUP_TOOLS = new Set(['find_symbol', 'outline', 'rename_symbol', 'type_of']);

/**
 * A request about ucode's own look, or the terminal's - not an app's. Only
 * then do the two tools below go out: "make it purple" about an app must not
 * repaint ucode instead.
 */
// "ur theme" and "how u look" too: "chnage ur theme to silver" got "I do not
// have a theme to change", because the tool was never offered.
// But a bare "ucode" or "terminal" is not enough: "print 'hi from ucode'" and
// "a terminal-style login page" repainted ucode silver mid-build. The name
// counts only with a change verb before it or a look word after it.
export const SELF = String.raw`(?:ucode|(?:the|my|this|your|ur) terminal|this window|yourself|urself)`;
export const LOOK_WORD = String.raw`(?:colou?rs?|look|theme|style|banner|spinner|font|accent|background)`;
// "make this terminal app faster" is about an app too, so a change verb needs a
// colour or a look word right after the name, with only small words between.
const SMALL = String.raw`(?:look|looks|go|be|to|a|an|the|bit|more|less|all|into|like|in|use|with|have|really|very|nice|cool|dark|light|deep|pale|bright|hot|neon|pastel|its|my|and|,)`;
export const WANTS_LOOK = new RegExp(String.raw`\b(?:` +
  String.raw`(?:make|change|turn|paint|recolou?r|set|switch) ${SELF}(?:'s)?(?: ${SMALL})*? (?:${LOOK_WORD}|${COLOUR_WORD}|darker|lighter|brighter|prettier|nicer|dark|light|#[0-9a-f]{3,6})|` +
  String.raw`${SELF}(?:'s)? (?:own )?${LOOK_WORD}(?! (?:job|task|process|worker)s?)|` +
  String.raw`(?:your|ur|yr) (?:own )?${LOOK_WORD}(?! (?:job|task|process|worker)s?)|` +
  String.raw`how (?:you|u|ucode) looks?` +
  String.raw`)\b`, 'i');

export const lookTool = {
  name: 'change_look',
  description:
    'Change how ucode itself looks in the terminal - only when the user asks about ucode, not about an app. ' +
    'Sets the accent colour (borders, wordmark, chips; a lighter and a deeper step are worked out from it) ' +
    'and the spinner. It lasts until ucode is closed; the next launch is ucode\'s own blue again. reset: true goes back now. ' +
    'The credit under the logo ("made and tested by om dixit") is fixed: say so if asked to change it.',
  parameters: {
    type: 'object',
    properties: {
      accent: { type: 'string', description: 'A hex colour like "#ff8c2b", or a name like "orange", "teal", "pink".' },
      light: { type: 'string', description: 'Optional: the lighter step (labels, the top of the wordmark).' },
      deep: { type: 'string', description: 'Optional: the deeper step (the bottom of the wordmark).' },
      spinner: { type: 'string', enum: Object.keys(SPINNERS), description: 'The spinner shape.' },
      reset: { type: 'boolean', description: 'Go back to the default look.' },
    },
  },
};

export const terminalTool = {
  name: 'change_terminal',
  description:
    'Change the terminal window ucode is running in - its background, text colour, cursor, font, font size, or ' +
    'see-through opacity - only when the user asks about their terminal. Windows Terminal keeps the change; ' +
    'Terminal.app changes this window; other terminals change colours for this session. The user approves it ' +
    'first. reset: true puts the terminal back.',
  parameters: {
    type: 'object',
    properties: {
      background: { type: 'string', description: 'Hex like "#1e1e2e" or a name like "navy".' },
      foreground: { type: 'string', description: 'The text colour.' },
      cursor: { type: 'string', description: 'The cursor colour.' },
      font: { type: 'string', description: 'A font installed on this computer, e.g. "Cascadia Code" or "Menlo".' },
      font_size: { type: 'integer', description: 'Font size, 6 to 48.' },
      opacity: { type: 'integer', description: 'How solid the window is, 20 to 100 (Windows Terminal only).' },
      reset: { type: 'boolean', description: 'Put the terminal back as it was.' },
    },
  },
};

/** A request that plainly wants the internet keeps web_search in a new project. */
export const WANTS_WEB = /\b(?:search|google|web|online|internet|latest|current|news|docs|documentation|api reference|look up|find out about)\b/i;

/** Skills reach the model as one extra tool, so bodies load only when wanted. */
export const loadSkillTool = {
  name: 'load_skill',
  description:
    'Load the full instructions for one of the skills listed in your system prompt. ' +
    'Call it the moment a task matches one — before planning, before writing anything ' +
    '— then follow what it says.',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string', description: 'The skill name, exactly as listed.' } },
    required: ['name'],
  },
};
