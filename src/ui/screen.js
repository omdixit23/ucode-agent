// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * screen.js — the full-screen interface.
 *
 * Used whenever stdout is a real terminal. Everything else — piped input, CI,
 * `echo ... | ucode` — falls back to plain.js, which is why both exist.
 *
 * The layout, top to bottom:
 *
 *   ╭──────────────────────────────────────────────────╮
 *   │  UCODE wordmark                    dir / keys    │
 *   ╰──────────────────────────────────────────────────╯
 *
 *    the conversation, scrolling with the wheel or PgUp
 *
 *   ╭──────────────────────────────────────────────────╮
 *   │ › what you are typing, growing downward as it     │
 *   │                                                  │
 *   │ ◆ Build                                       4% │
 *   ╰──────────────────────────────────────────────────╯
 *
 * Both boxes are drawn rather than ruled off, because a box says "this is a
 * thing you use" where a horizontal rule only says "something changes here".
 *
 * The status sits inside the input box rather than under it: it describes the
 * thing you are typing into, so it belongs within the same border. It carries
 * two facts and no more — which mode is live, and how full the window is. Anything else down there competes with what the user
 * is actually looking at, which is what they just typed.
 *
 * The transcript is a buffer of pre-rendered lines and the whole frame is
 * repainted whenever anything changes. At terminal sizes that is cheap, and
 * it rules out every partial-update bug at once.
 */

import { appendFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import {
  theme, blue, sky, deep, dim, edge, ADDED, REMOVED, BANNER, BANNER_WIDTH, SPINNER, SELECTED, BOX, CREDIT,
  boxTop, boxBottom, boxRow, visLen, padVis, clip, wrapAnsi, graphemes, clusterWidth, bright,
  shortenPath, asLabel, ensureColour, planLine, bare, narration, narrationMark, groupKind, groupLabel, groupTarget, runLine, planRows, tidyReply, trimAnswer,
  bannerPaint, RAIL, modeChip, ADD_CHIP, asNarrationLine, setLightMode } from './theme.js';
import { FRAME_MS, spinnerGlyph, formatDuration, doneLine, workingLine, bannerSweep, SWEEP_MS } from './activity.js';
import { gitBranch } from '../core/git.js';
import { projectFiles } from '../core/attach.js';
import { renderer, render } from './markdown.js';
import { badge } from './plain.js';
import { VERSION } from '../core/version.js';

/**
 * One line of narration, in the model's own words: "Reading screen.js".
 * Anything longer than this is prose, and prose belongs in the answer.
 */
export const MAX_LABEL = 120;

export function isLabel(text) {
  const t = String(text ?? '').trim();
  return t.length > 0 && t.length <= MAX_LABEL && !t.includes('\n');
}

/** A slash command that is not echoed into the conversation: all but /deploy. */
export const isQuietCommand = (text) => /^\/\S/.test(String(text).trim()) && !/^\/deploy\b/i.test(String(text).trim());

export const COMMANDS = [
  '/help', '/session', '/sessions', '/resume',
  '/new', '/remember', '/skills', '/clear', '/search', '/copy', '/exit',
  '/stats', '/doctor', '/deploy', '/look', '/undo', '/redo', '/fork', '/export', '/children', '/agent',
  '/init', '/diff', '/commit', '/review', '/mcp', '/permissions', '/theme', '/compact', '/rename', '/status', '/key', '/model', '/privacy',
];

/** Default keybinds, opencode's names and keys; settings "keybinds" override. */
export const KEYBINDS = {
  leader: 'ctrl+x',
  messages_undo: '<leader>u', messages_redo: '<leader>r', session_export: '<leader>x',
  session_new: '<leader>n', session_list: '<leader>l', theme_list: '<leader>t',
  agent_list: '<leader>a', agent_cycle: 'shift+tab', session_child_list: '<leader>down',
  session_fork: 'none', app_exit: '<leader>q',
};
const BIND_COMMANDS = {
  messages_undo: '/undo', messages_redo: '/redo', session_export: '/export', session_new: '/new',
  session_list: '/resume', theme_list: '/theme', agent_list: '/agent', session_child_list: '/children',
  session_fork: '/fork', app_exit: '/exit',
};

// ANSI ----------------------------------------------------------------------
const ESC = '\x1b';
const ALT_ON = `${ESC}[?1049h`;
const ALT_OFF = `${ESC}[?1049l`;

/**
 * Mouse setup, decided by measurement rather than by documentation.
 *
 * 1007 is alternate scroll: inside the alternate screen the terminal turns
 * wheel events into arrow keys. On Windows that is the only way a wheel ever
 * reaches the program, because ConPTY forwards no mouse input at all — a probe
 * that enabled every tracking mode received nothing from a scroll.
 *
 * And mouse tracking suppresses alternate scroll. So on Windows tracking is
 * deliberately not requested: it delivers nothing there, and asking for it
 * would cost the wheel. Elsewhere tracking works, so the mode chip is
 * clickable on those platforms.
 */
const TRACK = process.platform === 'win32'
  ? '' : `${ESC}[?1000h${ESC}[?1002h${ESC}[?1015h${ESC}[?1006h`;
const UNTRACK = process.platform === 'win32'
  ? '' : `${ESC}[?1006l${ESC}[?1015l${ESC}[?1002l${ESC}[?1000l`;

const PASTE_ON = `${ESC}[?2004h`;
const PASTE_OFF = `${ESC}[?2004l`;
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;
/** More than this many lines or characters pasted at once is shown as "[pasted N lines]". */
const PASTE_LINES = 6;
const PASTE_CHARS = 800;

/**
 * Keyboard protocols that let Shift+Enter be told from Enter. Asked for only
 * where the terminal is known to speak them: anywhere else the request could
 * print as junk. Every other terminal still has Alt+Enter, Ctrl+J and a
 * trailing backslash. Taken back on the way out (stop()).
 */
export function keyProtocols(env = process.env) {
  const program = env.TERM_PROGRAM ?? '';
  const term = env.TERM ?? '';
  if (env.UCODE_KEYS === '0' || term === 'dumb') return { on: '', off: '' };
  if (env.KITTY_WINDOW_ID || term === 'xterm-kitty' || term === 'xterm-ghostty' || program === 'WezTerm' || program === 'ghostty') {
    return { on: `${ESC}[>1u`, off: `${ESC}[<1u` };       // kitty: disambiguate escape codes
  }
  if (program === 'iTerm.app') return { on: `${ESC}[>4;1m`, off: `${ESC}[>4;0m` };   // modifyOtherKeys, level 1
  return { on: '', off: '' };
}
const MOUSE_ON = `${ESC}[?1007h${TRACK}`;
const MOUSE_OFF = `${UNTRACK}${ESC}[?1007l`;
const HIDE = `${ESC}[?25l`;
const SHOW = `${ESC}[?25h`;
const HOME = `${ESC}[H`;
const CLEAR_LINE = `${ESC}[K`;
/** Written out rather than inline, so no edit can turn it into a real break. */
const NEWLINE = String.fromCharCode(10);
const at = (row, col) => `${ESC}[${row};${col}H`;
const title = (t) => `${ESC}]0;${t}\x07`;

/**
 * Every paint is wrapped in these. Autowrap off means a row that is one cell
 * wider than we counted loses its last cell instead of wrapping onto the next
 * row and scrolling the whole frame up — that scroll was the glitch. The
 * synchronized-update pair makes terminals that support it show the frame in
 * one go; the rest ignore it.
 */
const PAINT_BEGIN = `${ESC}[?2026h${ESC}[?7l`;
const PAINT_END = `${ESC}[?7h${ESC}[?2026l`;

/**
 * Text as it may be drawn: colour codes kept, everything that moves the cursor
 * gone. A carriage return from a CRLF file sent the padding back over the
 * line, a tab took eight cells while it was counted as one, and a clear-screen
 * from a tool's output wiped the frame mid-paint.
 *
 * The SGR colour codes (\x1b[..m) are matched first and kept. An earlier
 * version only excluded them from the CSI branch, so the bare-\x1b fallback
 * stripped the ESC off every colour code and left "[36m" littered across
 * coloured lines — visible only in a real terminal, never in tests, which is
 * why the glitch survived the suite.
 */
function printable(text) {
  return String(text)
    .replace(/\t/g, '    ')
    .replace(/\x1b\[[0-9;]*m|(\x1b(?:\[[0-?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[()#][0-9A-Za-z]|[\x30-\x7e])?|[\x00-\x09\x0b-\x1a\x1c-\x1f\x7f])/g, (m, bad) => (bad ? '' : m));
}

/**
 * Fixed rows below the header: the gap under it, the gap above the input box,
 * the input box's two borders, the blank row inside it, and the status row.
 */
const CHROME_BELOW = 6;

/** How long one sentence of reasoning holds the line before the next takes it. */
const THOUGHT_HOLD_MS = 1100;

/** Reasoning that is about the request rather than about the work. */
const RESTATEMENT = /^(?:the user|they|so the user|user)|^(?:i (?:need|should|will need) to (?:understand|figure|work out|check what))|^(?:let me (?:understand|re-?read|look at the (?:request|prompt)))|^(?:the (?:request|prompt|task) (?:is|asks|says))/i;

/** The window size asked of macOS Terminal when it opens smaller than this. */
const MAC_COLS = 120;
const MAC_ROWS = 34;

/** The wordmark only earns its place with room for the facts column beside it. */
const WORDMARK_NEEDS = BANNER_WIDTH + 30;

/** What the empty input box says before anything is typed. */
const PLACEHOLDER = 'Ask anything…';

/**
 * What it says instead while the agent has the turn.
 *
 * The status row beside it already says "esc to stop", so this carries the
 * half nothing else on screen does: that the box is still live, and a line
 * typed into it now is kept and sent when the turn ends rather than lost. The
 * short form is for a terminal too narrow to hold the sentence, where a cut
 * one would read as a glitch.
 */
const WORKING_HINT = 'Working… type to add to what it is doing';
const WORKING_HINT_SHORT = 'Working…';
const WORKING_HINT_NEEDS = WORKING_HINT.length + 8;

/**
 * Three things to try, under the box, on a screen with nothing on it yet.
 *
 * A wordmark over an empty field is handsome and tells you nothing you can act
 * on — the first thing a new user has to do is guess what this accepts. Three
 * greyed lines answer that in one glance, and they say something about the
 * range of it too: build something new, understand something that exists,
 * change something small. They are dim, and they are gone the moment anything
 * is on the screen.
 */
const SUGGESTIONS = [
  'build me a landing page for a coffee shop',
  'explain what this project does and how it fits together',
  'add a dark mode toggle that remembers the choice',
];

/** A quiet rule across the composer. */
const rule = (width) => chalk.hex('#30363d')('─'.repeat(Math.max(0, width)));
/** A composer row: the prompt glyph (or its space) and the text after it. */
const composerRow = (lead, content, width) => padVis(`${lead} ${content}`, width);

/** One example, inside the empty box on the start screen; a new one each launch. */
const EXAMPLE = SUGGESTIONS[Math.floor(Math.random() * SUGGESTIONS.length)];
const PROMPT = '❯';

/** The width of the `try` label, so the three lines share one left edge. */
const SUGGEST_LABEL = 6;

/** Rows the suggestions occupy under the box: one of air, then the three. */
const SUGGEST_ROWS = SUGGESTIONS.length + 1;
export class Screen {
  constructor({ cwd, input = process.stdin, output = process.stdout } = {}) {
    this.cwd = cwd;
    this.input = input;
    this.output = output;

    this.lines = [];        // the rendered transcript
    this.sources = new Map(); // what wrapped rows were made from, by the row they start at (see reflow)
    this.scroll = 0;        // rows scrolled up from the bottom
    this.buffer = '';       // what is being typed
    this.cursor = 0;
    this.history = [];
    this.historyIndex = -1;
    this.draft = '';        // what was being typed when history recall began
    this.pastes = new Map(); // "[pasted 800 lines]" -> the whole text, until it is sent
    this.held = '';         // the start of an escape sequence waiting for its end
    this.pasting = null;

    this.status = { busy: false, text: '', frame: 0, since: 0 };
    this.facts = {};

    this.waiters = [];
    this.queue = [];
    this.closed = false;

    // 'build' may edit and run; 'plan' is read-only. Ctrl+B swaps them, and
    // the chip is clickable wherever the terminal forwards clicks.
    this.mode = 'build';
    this.chipTo = 0;
    // The "+ file" button: its columns on the status row, and the files it has
    // added so far, which go with the next message. Ctrl+O does the same.
    this.plusFrom = 0;
    this.plusTo = 0;
    this.attachments = [];
    this.onAttach = null;
    this.onInterrupt = null;
    this.onModeChange = null;
    this.spinTimer = null;
    this.paintedBusy = false;  // whose turn the frame on screen was drawn for
    this.paintedLines = null; // transcript length at the last paint; growth since then belongs underneath a scrolled-back view
    this.activity = null; // the turn in flight: when it began, how many steps
    this.tick = 0;        // animation frames painted, for the spinner
    this.intro = 0;       // when the launch sweep began, 0 once it is over
    this.introTimer = null;
    this.pendingPrompt = null;
    this.lastPrompt = '';  // the last thing the user said, for the echo check
    this.facts.branch = gitBranch(cwd);

    this.cols = output.columns || 80;
    this.rows = output.rows || 24;
    this.md = renderer(this.width() - 2);
  }

  // -- lifecycle -----------------------------------------------------------

  async start() {
    ensureColour(this.output);
    this.protocols = keyProtocols();
    this.output.write(ALT_ON + MOUSE_ON + PASTE_ON + this.protocols.on + HIDE + title(`ucode — ${path.basename(this.cwd)}`));
    this.input.setRawMode?.(true);
    this.input.resume();
    this.input.setEncoding('utf8');
    this.dataListener = (chunk) => this.onData(chunk);
    this.input.on('data', this.dataListener);

    this.onResize = () => {
      this.cols = this.output.columns || 80;
      this.rows = this.output.rows || 24;
      this.reflow();
      this.shown = null;
      // Cleared first: rows a smaller or larger window left behind must not show through.
      this.output.write(`${ESC}[2J`);
      this.render();
    };
    this.output.on('resize', this.onResize);

    // macOS Terminal opens at 80×24, and with the header and the input box
    // that leaves a letterbox for the conversation. Ask for more room — never
    // less — and give the window back its own size on the way out.
    if (process.env.TERM_PROGRAM === 'Apple_Terminal' && !this.grownFrom
      && (this.cols < MAC_COLS || this.rows < MAC_ROWS)) {
      this.grownFrom = [this.rows, this.cols];
      this.output.write(`${ESC}[8;${Math.max(this.rows, MAC_ROWS)};${Math.max(this.cols, MAC_COLS)}t`);
    }

    // Ask the terminal what colour its background is, so a light one gets
    // readable text. Terminals that do not know the question stay silent.
    if (this.output.isTTY && !process.env.UCODE_LIGHT && process.env.TERM !== 'dumb') this.output.write(`${ESC}]11;?\x07`);

    this.render();
    this.startIntro();
  }

  /**
   * The light that crosses the wordmark once, at launch.
   *
   * Half a second, on the start screen only, and abandoned the instant there is
   * anything else to look at. Below 256 colours there are no shades to fade
   * through, so it is skipped rather than flickered.
   */
  startIntro() {
    if (!this.output.isTTY || chalk.level < 2 || !this.welcoming()) return;
    this.intro = Date.now();
    this.introTimer = setInterval(() => {
      if (this.closed || !this.welcoming() || Date.now() - this.intro >= SWEEP_MS) this.stopIntro();
      else this.render();
    }, FRAME_MS);
    this.introTimer.unref?.();
  }

  stopIntro() {
    if (this.introTimer) clearInterval(this.introTimer);
    this.introTimer = null;
    if (!this.intro) return;
    this.intro = 0;
    if (!this.closed) this.render();
  }

  stop() {
    this.activity = null;
    if (this.introTimer) clearInterval(this.introTimer);
    this.introTimer = null;
    this.intro = 0;
    this.stopSpinner();
    this.stopTimer();
    this.output.off?.('resize', this.onResize);
    // Taken off stdin: a Screen that was started and closed left its reader
    // behind, and each one counted towards MaxListenersExceededWarning.
    if (this.dataListener) this.input.off?.('data', this.dataListener);
    this.dataListener = null;
    clearTimeout(this.heldTimer);
    this.held = '';
    this.input.setRawMode?.(false);
    this.input.pause();
    this.output.write((this.protocols?.off ?? '') + PASTE_OFF + MOUSE_OFF + ALT_OFF + SHOW);
    if (this.grownFrom) {
      this.output.write(`${ESC}[8;${this.grownFrom[0]};${this.grownFrom[1]}t`);
      this.grownFrom = null;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stop();
    while (this.waiters.length) this.waiters.shift()(null);
  }

  /**
   * Every column the terminal has.
   *
   * Capped at 100 for a release, and it was wrong: on a wide monitor the frame
   * sat in the left half of the screen with the rest of it empty, which reads
   * as the window having failed to open rather than as a measured column. The
   * interface fills what it is given. Prose inside it is still held to 100 by
   * the markdown renderer, which is where that limit belongs — the boxes are
   * the shape of the window, not of a paragraph.
   */
  width() {
    return Math.max(30, this.cols);
  }

  /** Usable width inside a box: two borders and a space of padding each side. */
  inner() {
    return Math.max(8, this.width() - 4);
  }

  // -- transcript ----------------------------------------------------------

  /**
   * Append without painting.
   *
   * Anything replacing a region of the transcript has to build the whole
   * region and then render once. Painting between the delete and the re-add
   * puts a frame on screen with the text missing, and at streaming speed that
   * reads as flicker.
   */
  add(text = '') {
    for (const raw of printable(text).split('\n')) {
      const rows = this.wrapped(raw);
      if (rows.length > 1) this.sources.set(this.lines.length, { rows, make: () => this.wrapped(raw) });
      else this.sources.delete(this.lines.length);
      this.lines.push(...rows);
    }
  }

  wrapped(raw) {
    const width = this.width();
    return visLen(raw) <= width ? [raw] : [...wrapAnsi(raw, width)];
  }

  /**
   * The transcript again for the window as it is now. Rows are wrapped when
   * they are added, so a window made narrower cut the end off every line of
   * the answers already in it. What a set of rows was made from is in
   * `sources`; a row with no source is wrapped as it stands.
   */
  reflow() {
    this.md = renderer(this.width() - 2);
    const old = this.lines;
    const from = this.sources;
    const moved = [];
    this.lines = [];
    this.sources = new Map();
    for (let i = 0; i < old.length;) {
      const at = this.lines.length;
      const made = from.get(i);
      const same = made && made.rows.every((r, n) => typeof old[i + n] === 'string' && stripVTControlCharacters(old[i + n]) === stripVTControlCharacters(r));
      const rows = same ? made.make() : typeof old[i] === 'string' ? this.wrapped(old[i]) : [old[i]];
      const raw = old[i];
      if (same) this.sources.set(at, { rows, make: made.make });
      else if (rows.length > 1) this.sources.set(at, { rows, make: () => this.wrapped(raw) });
      const took = same ? made.rows.length : 1;
      for (let n = 0; n < took; n++) moved[i + n] = at + Math.min(n, rows.length - 1);
      this.lines.push(...rows);
      i += took;
    }
    // Lines that are still counting up, and a reply still arriving, keep their place.
    for (const run of new Set([this.run, ...(this.segment?.values() ?? [])])) if (run) run.at = moved[run.at] ?? run.at;
    if (this.streamAt !== undefined) this.streamAt = moved[this.streamAt] ?? this.lines.length;
    this.paintedLines = this.lines.length;
  }

  push(text = '') {
    this.add(text);
    this.soon();
  }

  /**
   * Collapse a burst of pushes into one frame.
   *
   * Printing a list one line at a time repaints the screen per line — a model
   * list of fifty entries drew a hundred frames back to back, which is visible
   * as a cascade. A microtask runs before any I/O, so everything pushed in one
   * synchronous stretch becomes a single render, while a push after an await
   * still paints immediately.
   */
  soon() {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      this.render();
    });
  }

  write(text = '') { this.push(text); }
  blank() { this.push(''); }
  note(text) {
    // On the start screen a note would end it ("now using …" after /model):
    // it shows in the status row for a moment instead.
    // One too long for that row is said in full instead.
    if (this.welcoming() && visLen(text) < this.width() - 24) { this.flash(text); return; }
    this.push(dim(`  ${text}`));
  }

  clearScreen() {
    this.lines = [];
    this.sources = new Map();
    this.scroll = 0;
    this.paintedLines = null;
    this.shown = null;
    this.render();
  }

  /**
   * The reply, at full strength, with room either side.
   *
   * `closing` says this is the last thing the turn will say. It is then also
   * the last thing left on screen. Restated requests and stock lines go; every
   * word of the rest stays — see trimAnswer.
   */
  assistant(text, { closing = false, replay = false, silent = false } = {}) {
    if (!text?.trim()) return;
    // A replayed answer goes back exactly as it was first shown: no tidying,
    // no trimming, no re-read of the request. Tidy-up exists to keep a live
    // answer short; on a resumed one it rewrites history, which is why a
    // resumed session read like only fragments had survived.
    const tidy = tidyReply(text, 4, this.lastPrompt);
    const body = replay ? String(text) : (closing ? trimAnswer(tidy) : tidy);
    if (!body.trim()) return;
    this.endRun();
    if (this.lines.at(-1)?.trim()) this.add(''); // one clear row between turns, not two

    // No bullet, and no indent. A mark on every reply made the answer read as
    // one more step in the list above it, and on "Hey! How can I help you
    // today?" it was a bullet on a greeting. The answer already wins the page
    // by being the only thing on it at full strength; it does not also need to
    // be labelled.
    const make = () => {
      const lines = render(this.md, body).split('\n');
      const first = lines.findIndex((l) => l.trim());
      return printable(lines.map((l, i) => `${i === first ? blue('◆') : ' '} ${l}`).join('\n')).split('\n').flatMap((l) => this.wrapped(l));
    };
    const rows = make();
    const at = this.lines.length;
    this.lines.push(...rows);
    for (let i = 0; i < rows.length; i++) this.sources.delete(at + i);
    this.sources.set(at, { rows, make });

    this.add('');
    if (!silent) this.render();
  }

  /**
   * Something the user said, marked down its left edge in the same blue as the
   * box it was typed into.
   *
   * A long session is mostly the agent's output — tool calls, diffs, answers.
   * Your own messages are the landmarks you scroll back looking for, so they
   * get a mark of their own. It was a full box, and forty turns of that is a
   * ladder of rules across the page: two horizontal lines per message, each as
   * loud as the input box, none of them saying anything the rail does not.
   */
  userMessage(text, { silent = false } = {}) {
    // Kept so the reply can be checked against it: an answer that opens by
    // saying the request back is repeating the line directly above it.
    this.lastPrompt = String(text ?? '');
    this.scroll = 0; // sending something is the one thing that jumps to the bottom
    const room = Math.max(8, this.width() - 2);   // the rail and the space after it

    const rows = [];
    for (const paragraph of String(text).replace(/\r/g, '').split('\n')) {
      for (const line of wrapAnsi(paragraph, room)) rows.push(line);
    }

    // Room between what you asked for and what came back: without it the reply
    // starts against your own message and the two read as one block of text.
    if (this.lines.at(-1)?.trim()) this.add('');
    rows.forEach((row, i) => this.add(`${i ? ' ' : blue.bold(PROMPT)} ${bright.bold(row)}`));
    this.add('');
    if (!silent) this.render();
  }

  /**
   * A tool call, as it happens: "● Listing src".
   *
   * This lives in the transcript rather than only on the status line. The
   * status line overwrites itself and is empty by the end of the turn, so work
   * announced only there scrolls past unseen — and the diff underneath ends up
   * with nothing above it explaining where it came from.
   */
  toolCall(label) {
    // U+25CF, not U+23FA: the latter carries emoji presentation, which Windows
    // Terminal draws as a white circle on a blue tile.
    // Trimmed here rather than at paint time: runLine hands back a coloured
    // string, and asLabel's regexes run off the end of one of those into the
    // escape sequence instead of the last word.
    const clean = asLabel(label);
    const kind = groupKind(clean);
    // One line per kind of work for as long as the model is working on one
    // thing. Reading, writing and reading again used to draw six lines that
    // said three things; now the "Reading files" line it already has is the
    // one that counts up, wherever it sits.
    const run = (this.segment ??= new Map()).get(kind);

    if (run && this.lines[run.at] !== undefined) {
      run.count++;
      run.label = clean;
      run.targets.push(groupTarget(clean));
      this.run = run;
      this.paintRun();
    } else {
      const fresh = {
        kind, count: 1, at: 0, label: clean,
        targets: [groupTarget(clean)], added: 0, removed: 0,
      };
      this.push(`${narrationMark(kind)} ${runLine(fresh)}`);
      fresh.at = this.lines.length - 1;
      this.run = fresh;
      this.segment.set(kind, fresh);
    }
    this.updateSpinner(label);
  }

  /**
   * The model speaking — or a plan, or a failure — ends the segment.
   *
   * Up to that point a kind of work keeps one line and counts up on it. After
   * it, the next read is a new piece of work and deserves its own line, which
   * is what makes the transcript read as a sequence of things done rather
   * than a set of running totals.
   */
  /**
   * Stop adding to the current run, but keep the lines already on screen.
   *
   * A kind of work gets one line for the whole turn. Starting a fresh set
   * whenever the model spoke meant "Creating Tide from the HTML starter" five
   * times down the page and "Reading files" four, each saying the same thing
   * about a different moment. One line that counts up says all of it and
   * costs one row.
   */
  endRun() { this.run = null; }

  /** A new turn starts with a clean page's worth of lines. */
  newSegment() { this.run = null; this.segment = new Map(); }

  /** Redraw the run's single line from what it has accumulated. */
  /**
   * Redraw the run's single line from what it has accumulated.
   *
   * While its step is still running the text shimmers, which is the only
   * thing on screen saying "this is happening now" once the per-step result
   * lines are gone. It settles to plain dim the moment the step finishes, so
   * the finished ones above stay quiet.
   */
  paintRun() {
    if (!this.run) return;
    this.lines[this.run.at] = `${narrationMark(this.run.kind)} ${runLine(this.run)}`;
    this.render();
  }

  /**
   * A change, as its two numbers.
   *
   * The diff itself used to go into the transcript. A 539-line file printed
   * there buries the answer under a copy of something already on disk, so
   * what is kept is the shape of the change: how much arrived, how much left.
   */
  /**
   * A one-word verdict on the step that just ran — "clean", "3 to fix".
   *
   * Same rule as diffStat: it goes on the line that named the step. Nothing
   * goes underneath a bullet, and a result line per tool doubles the height of
   * the transcript to say "ok".
   */
  runStat(text) {
    if (!this.run || !text) return;
    this.run.stat = text;
    this.paintRun();
  }

  diffStat({ added = 0, removed = 0 } = {}) {
    if (!this.run) return;
    this.run.added += added;
    this.run.removed += removed;
    this.paintRun();
  }

  /** The checklist, when the model updates it. One line, wrapped if it must. */
  plan(items) {
    const rows = planRows(items);
    if (!rows.length) return;
    this.endRun();          // a plan is not another step of whatever came before
    for (const row of rows) this.push(row);
  }

  /**
   * What came of a step.
   *
   * Nothing goes underneath the bullet any more: a line of its own for every
   * result doubles the height of the transcript to say "ok". The bullet
   * already names the step, and a change adds its numbers to that same line.
   * Only a failure earns a line of its own.
   */
  toolResult() {}

  /**
   * Something went wrong, and the model is the one who can do anything about it.
   *
   * A red line of machinery — a failed edit, a command that exited non-zero —
   * reads as the tool being broken, when almost always it is a step the model
   * corrects on its own a second later. It goes to the model; the screen stays
   * for what is being built. Whatever is genuinely unrecoverable surfaces as
   * the model saying so in words, which is the form worth reading.
   */
  toolFailed() {
    this.endRun();
  }

  /**
   * The change itself, under the result.
   *
   * A line-number gutter, then the sign and the code tinted right across the
   * row. The numbers are the point: a diff you cannot navigate from is a
   * picture of a change rather than a record of one.
   */
  diff(lines) {
    const gutter = 6;
    // Two spaces of indent, the gutter, one space, then the tint fills the
    // rest. One column over and every row wraps, splitting the whole diff.
    const room = Math.max(12, this.width() - gutter - 3);

    for (const line of lines) {
      // A file heading in a multi-file write.
      if (line.startsWith('~')) {
        this.add(`  ${dim(' '.repeat(gutter))} ${sky(line.slice(1))}`);
        continue;
      }

      const added = line.startsWith('+');
      const rest = line.slice(1);
      // Tools emit "<line>| <text>". A row with no number is the "12 more
      // lines" note, which is not part of the change, so it stays dim.
      const parsed = /^(\d+)\|\s?([\s\S]*)$/.exec(rest);
      if (!parsed) {
        this.add(`  ${dim(' '.repeat(gutter))} ${dim(rest)}`);
        continue;
      }

      const [, number, body] = parsed;
      const tint = added ? ADDED : REMOVED;
      this.add(
        `  ${dim(number.padStart(gutter))} ` +
        // Tabs would leave the tint ending short of the row, so they widen.
        tint(padVis(clip(`${added ? '+' : '-'} ${body.replace(/\t/g, '  ')}`, room), room))
      );
    }
    this.render(); // a sixteen-line diff is one frame, not sixteen
  }

  /** Captured output under a command, dimmed so it reads as evidence. */
  commandOutput(lines) {
    for (const line of lines) this.add(`    ${dim(line)}`);
    this.render();
  }

  /**
   * A running command's output, live — on the status line and nowhere else.
   *
   * Only the newest line, gone as soon as the next arrives. Appending each one
   * instead would mean a test run leaving sixty lines of "ok" in the
   * conversation permanently, which is noise the moment it scrolls. What
   * survives a command is decided when it ends: nothing if it worked, the tail
   * if it did not.
   */
  progress(lines) {
    const last = lines[lines.length - 1]?.trim();
    if (last) this.updateSpinner(last);
  }

  /**
   * The model's own account of the step it is taking, before it takes it.
   *
   * Not called status(): `this.status` holds the spinner state, and a method
   * of the same name would be shadowed by it on every instance.
   */
  /**
   * What the model says beside a tool call — "I will build the app now" — is
   * not an answer, and printing it made a build read like a running commentary
   * nobody asked for. It moves the spinner, and nothing stays on screen: the
   * only prose in the transcript is the answer at the end.
   */
  narrate(text) {
    const line = asLabel(text);
    if (line) this.updateSpinner(line);
  }

  // -- streaming -----------------------------------------------------------
  // A reply is collected while it arrives and shown once it is complete — and
  // only if it turns out to be the answer. Painted as it streamed, every
  // "Let me build this" flashed up and vanished again when a tool call
  // followed it. The spinner keeps running meanwhile.

  streamBegin() {
    this.streamAt = this.lines.length;
    this.streamBuf = '';
  }

  streamDelta(delta) {
    if (this.streamAt === undefined) this.streamBegin();
    this.streamBuf += delta;
  }

  /**
   * Finish a streamed reply.
   *
   * `asLabel` says the text turned out to be narration ahead of a tool call
   * rather than an answer, in which case one short line folds down into the
   * status line it was always meant to be.
   */
  streamEnd({ asNarration = false, closing = false } = {}) {
    if (this.streamAt === undefined) return '';
    const text = this.streamBuf;
    this.lines.length = this.streamAt;
    this.streamAt = undefined;
    this.streamBuf = '';

    // Mid-build the model's prose is commentary on work that has not happened
    // yet, so it is condensed to one line rather than printed whole — long or
    // short, it never becomes a block of text above the file being written.
    if (asNarration) {
      const line = asNarrationLine(text);
      if (line) this.narrate(line);
      else this.render();
    }
    else if (text.trim()) { this.stopSpinner(); this.assistant(text, { closing }); }
    else this.render();
    return text;
  }

  // -- thinking ------------------------------------------------------------
  // A reasoning model does all its working before it says anything. None of it
  // is printed: it is long, repetitive, and guesses drawn from it read worse
  // than silence. The spinner counts the seconds so the wait is visibly alive,
  // and the transcript gets one line afterwards saying how long it took.

  /**
   * The model's reasoning does not go on screen.
   *
   * It was surfaced here to fill the wait before the first tool call, and what
   * it actually filled it with was the model talking to itself: "I need to
   * build this", "The user wants a tasks app". Nobody needs their own request
   * read back to them, and half-formed working-out is not something to publish.
   * What the model *says* is its reply, and that is the only thing shown.
   */
  thinkingDelta() {}

  thinkingEnd() {}

  error(err, { debug = false } = {}) {
    const known = err && typeof err === 'object' && err.attempted;
    this.push('');
    if (known) {
      this.push(`${theme.error('✗')} ${bright(`Failed while ${err.attempted}.`)}`);
      this.push(`  ${err.failed}`);
      if (err.fix) this.push(`  ${blue('→')} ${err.fix}`);
      if (err.kind) this.push(dim(`  (${err.kind})`));
    } else {
      this.push(`${theme.error('✗')} ${bright('Something broke inside ucode.')}`);
      this.push(`  ${err?.message ?? String(err)}`);
      this.push(`  ${blue('→')} That is a bug in ucode rather than in your project. Re-run with --debug.`);
    }
    if (debug) {
      const stack = (known && err.cause?.stack) || err?.stack;
      if (stack) this.push(dim(stack));
    }
    this.push('');
  }

  // -- header --------------------------------------------------------------

  setFacts(facts) {
    this.facts = { ...this.facts, ...facts };
    this.render();
  }

  /** Same shape as the plain UI's header(), so the loop needs no branch. */
  header({ cwd, used, limit, title: sessionTitle }) {
    if (cwd && cwd !== this.facts.cwd) this.facts.branch = gitBranch(cwd);
    this.setFacts({
      cwd,
      title: sessionTitle,
      percent: limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0,
    });
  }

  /**
   * How many rows the header box occupies.
   *
   * The frame has to be exactly as tall as the terminal or every row below the
   * shortfall is off by that much — including the one the caret is parked on.
   * So this is derived, never assumed.
   */
  headerHeight() {
    return 2;
  }

  headerLines() {
    const width = this.width();
    const name = ` ${blue('◆')} ${blue.bold('ucode')} ${dim(VERSION ? `v${VERSION}` : '')}`;
    const credit = dim(CREDIT);
    // The credit always stays; the folder gets whatever room is left, or none.
    const room = width - visLen(name) - visLen(credit) - 6;
    const branch = this.facts.branch ? `:${this.facts.branch}` : '';
    const where = room >= 12 ? `   ${dim(clip(shortenPath(this.facts.cwd ?? this.cwd, room - branch.length) + branch, room))}` : '';
    const left = name + where;
    const gap = Math.max(2, width - visLen(left) - visLen(credit) - 1);
    return [left + ' '.repeat(gap) + credit, ''];
  }

  // -- input box -----------------------------------------------------------

  /** The typed line, wrapped to the inside of a box `width` characters across. */
  /**
   * The typed text, laid out as rows inside the box.
   *
   * A line break in the buffer is a row of its own before any wrapping is
   * considered. Slicing the text into fixed widths without looking for one
   * put the newline into the frame instead, and the terminal obeyed it — the
   * pasted text walked out of the box and over the transcript beside it.
   *
   * `starts` records where each row begins in the text, so the caret can be
   * placed by looking up rather than by counting characters a second way and
   * hoping the two agree.
   */
  inputLines(width = this.inner()) {
    // No arrow in front: it was drawn over the first character of the row,
    // which is the arrow itself only when nothing else is there - a question
    // waiting for an answer lost its first letter ("o ahead? [y/N]").
    const prefix = this.pendingPrompt ? `${this.pendingPrompt} ` : '';
    const full = prefix + (this.masked ? '•'.repeat(this.buffer.length) : this.buffer);

    const rows = [];
    const starts = [];
    let at = 0;

    // Wrapped by columns, one character at a time as a person sees it: a
    // Japanese or emoji line takes two cells a character, and a Hindi syllable
    // with its vowel sign is one.
    for (const para of full.split(NEWLINE)) {
      let row = '';
      let used = 0;
      let rowAt = at;
      let pos = at;
      for (const g of graphemes(para)) {
        const w = clusterWidth(g);
        if (row && used + w > width) { rows.push(row); starts.push(rowAt); row = ''; used = 0; rowAt = pos; }
        row += g;
        used += w;
        pos += g.length;
      }
      rows.push(row);
      starts.push(rowAt);
      at += para.length + 1; // the newline itself
    }

    if (rows.length === 0) { rows.push(prefix); starts.push(0); }
    return { rows, prefix, width, starts };
  }

  /** Which row the caret sits on, and how far along it. */
  caretAt(width) {
    const { rows, prefix, starts } = this.inputLines(width);
    const index = prefix.length + this.cursor;
    let row = 0;
    while (row + 1 < starts.length && starts[row + 1] <= index) row++;
    return { row, col: visLen(rows[row].slice(0, index - starts[row])), rows };
  }

  viewportHeight() {
    return Math.max(
      3,
      this.rows - this.headerHeight() - CHROME_BELOW - this.inputLines().rows.length
    );
  }

  /**
   * The input box: what you are typing, and directly under it, inside the same
   * border, the three things worth knowing while you type.
   *
   * The status used to sit outside the box on the last row of the screen,
   * which made it a separate object floating under the input. Inside the
   * border it reads as part of the thing you are using — the box says "this is
   * where you work", and the row underneath says what you are working with.
   */
  inputBox(width = this.width()) {
    const { rows } = this.inputLines(width - 4);
    const border = this.borderPaint();
    const busy = this.busy();
    // Nothing typed yet: a quiet prompt where the text will go. The caret sits
    // on its first letter and typing replaces it.
    const empty = !this.buffer && !this.pendingPrompt;
    const hint = !busy ? (this.welcoming() ? `${PLACEHOLDER}   try: ${EXAMPLE}` : PLACEHOLDER)
      : (width >= WORKING_HINT_NEEDS ? WORKING_HINT : WORKING_HINT_SHORT);
    const lead = busy ? dim(PROMPT) : blue.bold(PROMPT);
    const painted = rows.map((row, i) =>
      i === 0
        ? composerRow(lead, empty ? dim(hint) : row, width)
        : composerRow(' ', row, width)
    );
    return [
      rule(width),
      ...painted,
      // A blank row between the two. Sitting directly under the caret, the
      // status read as a second line of the thing being typed; one row of air
      // separates what you are writing from what you are writing it with.
      rule(width),
      ' ' + this.statusRow(width),
      '',
    ];
  }

  /** Is the agent holding the turn? */
  busy() {
    return this.status.busy || !!this.activity;
  }

  /**
   * The input box's edge, which says whose turn it is.
   *
   * Bold blue while the box is yours, quiet while the agent has it. The status
   * row inside the same box already carries the words; this is the half you
   * catch without reading, from the corner of your eye, in the one place on
   * screen you were already looking.
   */
  borderPaint() {
    return this.busy() ? deep : edge;
  }

  /**
   * Repaint after something that may have changed whose turn it is.
   *
   * The cheap path redraws one row, which is right twelve times a second for a
   * spinner and wrong at a turn boundary: the border above and below would
   * still be the old weight while the status row had the new one, and the box
   * would be drawn in two colours. A whole frame costs nothing twice a turn.
   */
  paintBusy() {
    if (this.busy() === this.paintedBusy) this.paintStatus();
    else this.render();
  }

  // -- status row ----------------------------------------------------------

  modeChip() {
    return modeChip(this.mode);
  }

  /**
   * How full the context window is, as a bare number.
   *
   * It turns amber at 75% because that is where turns start being folded away
   * into a summary — the one moment the number predicts something you would
   * want to know before it happens.
   */
  percentChip() {
    const percent = Math.round(this.facts.percent ?? 0);
        const filled = Math.round(percent / 10);
    const bar = blue('━'.repeat(filled)) + chalk.hex('#30363d')('━'.repeat(10 - filled));
    return `${bar} ${percent >= 75 ? theme.warn(`${percent}%`) : dim(`${percent}%`)} ${dim('context')}`;
  }

  /**
   * Which mode is live, and how full the window is. Nothing else earns a place.
   *
   * The spinner used to borrow the middle of this row while something ran. It
   * has a row of its own outside the box now, so the only thing that ever
   * appears between the buttons and the percentage is a flash — a reply to
   * something you just pressed, gone a moment later.
   */
  statusRow(width = this.width()) {
    const inner = width - 2;             // the space between the two borders
    const chip = this.modeChip();
    const left = ` ${chip}  ${ADD_CHIP}`;

    // How long the turn has taken, back in the box beside the other two facts
    // about the session. It is not on the live line: that line says what is
    // being done, and a clock ticking in the middle of it competes with the
    // words for no reason. Under a second there is no number worth reading.
    const now = Date.now();
    const since = this.activity?.start ?? this.status.since ?? 0;
    const running = this.busy() && since && now - since >= 1000;
    const freeLeft = this.facts.left;
    const low = freeLeft != null && freeLeft <= 20 ? `${theme.warn(`${freeLeft} free messages left today`)}   ` : '';
    const right = `${low}${running ? `${dim(formatDuration(now - since))}   ` : ''}${this.welcoming() ? dim('ctrl+p commands') : this.percentChip()} `;
    // Where a click on the bottom row still counts as hitting the mode chip.
    this.chipTo = 2 + visLen(chip);
    this.plusFrom = this.chipTo + 3;                     // after the two spaces
    this.plusTo = this.plusFrom + visLen(ADD_CHIP) - 1;

    const between = Math.max(1, inner - visLen(left) - visLen(right));
    const files = this.attachments.map((f) => path.basename(f)).join(', ');
    // Room for the three spaces after it and at least one before.
    const room = between - 4;
    const middle = this.flashText ? dim(clip(this.flashText, room))
        : files ? sky(clip(`+ ${files}`, room)) : '';

    const tail = middle ? `${middle}   ` : '';
    const pad = Math.max(1, inner - visLen(left) - visLen(tail) - visLen(right));
    return padVis(left + ' '.repeat(pad) + tail + right, inner);
  }

  /**
   * What is happening right now: the spinner, what it is doing, how long it has
   * been doing it, and the way out.
   *
   * It used to live in whatever space the status row had spare between the
   * model name and the percentage — inside the box you type into, which is the
   * one place on screen that is about you rather than about the agent. Out
   * here it sits directly under the steps it belongs to, in the same column,
   * and has room for a bar instead of a shimmer.
   */
  activityLine(width = this.width()) {
    if (!this.busy()) return '';
    const now = Date.now();
    return workingLine({
      glyph: spinnerGlyph(this.tick, now),
      label: this.status.busy ? this.status.text : 'working',
      hint: 'esc to stop',
      room: Math.max(4, width),
      t: now,
    });
  }

  /**
   * Which row the live line is painted on, 1-based, or 0 when it is not shown.
   *
   * It is the last line of the conversation, so its row moves as the
   * conversation grows and stops moving once the viewport is full. Scrolled
   * back, or with the picker open, it is not on screen at all and the cheap
   * repaint has nothing to do.
   */
  activityRowAt() {
    if (this.scroll > 0 || this.picker) return 0;
    const index = Math.min(this.lines.length + 1, this.viewportHeight()) - 1;
    return index < 0 ? 0 : this.headerHeight() + 2 + index;
  }

  /**
   * Repaint only the moving rows, leaving the caret where the user left it.
   *
   * It is the second row from the bottom now — the box's own border is below
   * it — so the row is written with its borders rather than as a bare line.
   */
  paintStatus() {
    if (this.closed) return;
    // On the start screen the status row is mid-screen, not second from the
    // bottom, so the cheap single-row repaint would draw it in the wrong place.
    if (this.welcoming()) {
      this.render();
      return;
    }
    const [row, col] = this.caret();
    const width = this.width();
    const liveAt = this.activityRowAt();
    if (this.shown) { if (liveAt) this.shown[liveAt - 1] = null; this.shown[this.rows - 2] = null; }
    this.output.write(
      PAINT_BEGIN + HIDE +
      (liveAt ? at(liveAt, 1) + CLEAR_LINE + padVis(this.activityLine(width), width) : '') +
      at(this.rows - 1, 1) + CLEAR_LINE + ' ' + this.statusRow(width) +
      at(row, col) + SHOW + PAINT_END
    );
  }

  /**
   * The escape codes for the rows of a frame that differ from what is on
   * screen. Writing all of them every time is what made typing flicker; a
   * terminal only has to redraw the lines that changed.
   */
  changedRows(frame, width) {
    if (!this.shown || this.shown.length !== this.rows) this.shown = new Array(this.rows).fill(null);
    const out = [];
    for (let i = 0; i < this.rows; i++) {
      // Never wider than the window itself: on a very narrow one the right edge is lost, not wrapped.
      const line = padVis(frame[i] ?? '', Math.max(1, Math.min(width, this.cols)));
      if (this.shown[i] === line) continue;
      this.shown[i] = line;
      out.push(at(i + 1, 1) + CLEAR_LINE + line);
    }
    return out;
  }

  /** opencode's keybinds: "<leader>u", "ctrl+r", "shift+tab", "none"; commas give alternatives. */
  setKeybinds(custom = {}) {
    const all = { ...KEYBINDS, ...custom };
    const seq = (k) => {
      k = k.trim().toLowerCase();
      const named = { tab: '\t', 'shift+tab': `${ESC}[Z`, escape: ESC, return: '\r', up: `${ESC}[A`, down: `${ESC}[B`,
        left: `${ESC}[D`, right: `${ESC}[C`, f2: `${ESC}OQ`, space: ' ' }[k];
      if (named) return named;
      const ctrl = /^ctrl\+([a-z])$/.exec(k);
      return ctrl ? String.fromCharCode(ctrl[1].charCodeAt(0) - 96) : k.length === 1 ? k : null;
    };
    this.leaderKey = seq(String(all.leader ?? 'ctrl+x'));
    // A letter as the leader would eat that letter from every message.
    if (!this.leaderKey || (this.leaderKey >= ' ' && !this.leaderKey.startsWith(ESC))) this.leaderKey = '\x18';
    this.binds = Object.entries(all).filter(([a]) => a !== 'leader').flatMap(([action, spec]) =>
      String(spec ?? 'none').split(',').filter((k) => k.trim() !== 'none').map((k) => {
        const leader = k.trim().startsWith('<leader>');
        return { action, leader, key: seq(leader ? k.trim().slice(8) : k) };
      })).filter((b) => b.key);
  }

  /** A keybind's action: a slash command, sent as if typed, or the agent cycle. */
  runBind(action) {
    if (action === 'agent_cycle') { this.toggleMode(); return; }
    const [draft, at] = [this.buffer, this.cursor]; // what you were typing stays
    this.buffer = BIND_COMMANDS[action];
    this.cursor = this.buffer.length;
    this.onKey('\r');
    if (draft) { this.buffer = draft; this.cursor = at; this.render(); }
  }

  /** build → plan → each main agent from .ucode/modes (opencode's agent_cycle). */
  toggleMode(to = null) {
    const all = ['build', 'plan', ...(this.agents ?? [])];
    this.mode = to ?? all[(all.indexOf(this.mode) + 1) % all.length];
    this.flash(this.mode === 'plan'
      ? 'plan mode — reads and researches, changes nothing'
      : this.mode === 'build' ? 'build mode — free to edit files and run commands' : `${this.mode} agent`);
    this.onModeChange?.(this.mode);
    this.render();
  }

  /** A message on the status line that fades on its own. */
  flash(text) {
    this.flashText = text;
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => {
      this.flashText = null;
      this.paintStatus();
    }, 2500);
    this.flashTimer.unref?.();
    this.paintStatus();
  }

  // -- spinner -------------------------------------------------------------

  startSpinner(text = 'thinking') {
    // `since` is what makes a long think legible: the label may not change for
    // a minute, so the seconds beside it are the proof it is still alive.
    this.status = { busy: true, text: asLabel(text), frame: 0, since: Date.now() };
    this.startTimer();
    this.paintBusy();
  }

  updateSpinner(text) {
    if (!this.status.busy) return;
    this.status.text = asLabel(text);
    this.paintStatus();
  }

  stopSpinner() {
    if (!this.activity) this.stopTimer();
    if (this.status.busy) {
      this.status = { busy: false, text: '', frame: 0, since: 0 };
      this.paintBusy();
    }
  }

  // -- the turn in flight ----------------------------------------------------

  /** A turn begins: the timer and step count run until turnEnd(). */
  turnStart() {
    this.newSegment();
    this.activity = { start: Date.now(), steps: 0, movedAt: 0 };
    this.startTimer();
    this.paintBusy();
  }

  /** One more model step in this turn. */
  step() {
    if (!this.activity) return;
    this.activity.steps++;
    this.activity.movedAt = Date.now();
  }

  /** The turn is over: leave "✓ Done in 6m 12s · 25 steps" under the answer. */
  turnEnd({ ok = true } = {}) {
    const a = this.activity;
    this.activity = null;
    if (!this.status.busy) this.stopTimer();
    // Nothing is written when a turn finishes. The reply is the end of the
    // turn, and a timing line under it is bookkeeping the reader did not ask
    // for. A turn that stopped *without* finishing still says so, because
    // silence there is indistinguishable from a crash.
    if (a && !ok) {
      this.push(`  ${doneLine(Date.now() - a.start, a.steps, { ok })}`);
    }
    this.paintBusy();
  }

  /** The animation clock: only the status row repaints, about twelve times a second. */
  startTimer() {
    if (this.spinTimer) return;
    this.spinTimer = setInterval(() => {
      // Only the status row repaints on a tick. Animating a transcript line
      // meant redrawing the whole frame twelve times a second, and the input
      // box was being rebuilt under the user's cursor as they typed.
      this.tick++;
      this.paintStatus();
    }, FRAME_MS);
    this.spinTimer.unref?.();
  }

  stopTimer() {
    if (!this.spinTimer) return;
    clearInterval(this.spinTimer);
    this.spinTimer = null;
  }

  // -- input ---------------------------------------------------------------

  nextLine() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /**
   * What was typed while the turn ran, for it to take into account now. Stops
   * at a command, which waits for the turn to end, and leaves a message that
   * has files with it whole.
   */
  takeQueued() {
    const said = [];
    while (!this.attachments.length && this.queue.length && !this.queue[0].trim().startsWith('/')) {
      const text = this.queue.shift();
      if (text.trim()) said.push(text);
    }
    return said;
  }

  ask() {
    return this.nextLine();
  }

  /** A line typed as dots, kept out of history: for a key. */
  async secret(prompt) {
    this.masked = true;
    this.pendingPrompt = prompt;
    this.render();
    try {
      return await this.nextLine();
    } finally {
      this.masked = false;
      this.pendingPrompt = null;
      this.render();
    }
  }

  submit(text) {
    const waiter = this.waiters.shift();
    if (waiter) waiter(text);
    else this.queue.push(text);
  }

  /**
   * A question, as a popup over the input box: Yes, No, and - where there is
   * something to remember - Always. Answered as it always was, y, n or a and
   * enter; or the arrows and enter, starting on No, so an enter pressed out of
   * habit never runs anything; esc is no. A key on its own answers nothing:
   * the question can pop up mid-sentence, and the "a" of "and then" is not
   * "always". Whatever else is typed stays a message and is sent as one.
   */
  confirm({ action, detail, risk, always }) {
    // As plain text: a colour or cursor code inside a command could make it
    // show as something other than what runs. Stripped, all of it shows.
    const plainText = (s) => bare(printable(String(s ?? '')));
    this.push('');
    this.push(`${chalk.inverse(theme.warn(badge(risk)))} ${bright(plainText(action))}`);
    this.scroll = 0;
    return new Promise((resolve) => {
      const options = [
        { label: 'Yes', value: true, key: 'y', word: 'yes' },
        { label: 'No', value: false, key: 'n', word: 'no' },
        ...(always ? [{ label: `Always allow ${plainText(always)}`, value: 'always', key: 'a', word: 'always' }] : []),
      ];
      this.asking = {
        title: `${badge(risk).trim()} · ${plainText(action)}`,
        detail: plainText(detail).split('\n').filter(Boolean),
        options,
        index: 1,
        scroll: 0,
        resolve: (yes) => {
          this.asking = null;
          this.push(dim(yes === 'always' ? `  approved — ${always} is always allowed here now` : yes ? '  approved' : '  declined'));
          this.push('');
          this.render();
          resolve(yes);
        },
      };
      this.render();
    });
  }

  /**
   * Which answer enter gives now: the one typed, if what is typed is one;
   * the highlighted one when nothing is typed; -1 when what is typed is a
   * message rather than an answer.
   */
  askedPick() {
    const a = this.asking;
    const said = this.buffer.trim().toLowerCase();
    if (!said) return a.index;
    return a.options.findIndex((o) => said === o.key || said === o.word);
  }

  /**
   * Information in a popup over the input box - /stats, /help, /mcp and the
   * rest - instead of more lines in the conversation. Arrows scroll it; esc,
   * enter or q closes it, and the promise settles then.
   */
  panel(title, lines) {
    // Cleaned like the transcript: MCP errors, file names and git output are not ours.
    const all = lines.flatMap((l) => printable(String(l)).split(NEWLINE));
    const filled = (l) => bare(l).trim() !== '';
    const body = all.slice(Math.max(0, all.findIndex(filled)), all.findLastIndex(filled) + 1);
    return new Promise((resolve) => {
      this.panelOpen = { title, lines: body, scroll: 0, resolve };
      this.render();
    });
  }

  closePanel() {
    const resolve = this.panelOpen?.resolve;
    this.panelOpen = null;
    this.render();
    resolve?.();
  }

  /**
   * The commands that match what has been typed after "/", for the palette.
   * Matches at the start of the name come first, then anywhere in it.
   */
  paletteItems() {
    if (this.picker || this.asking || this.panelOpen || this.pendingPrompt) return [];
    const typed = this.buffer;
    if (!typed.startsWith('/') || /\s/.test(typed)) return this.fileItems();
    const q = typed.slice(1).toLowerCase();
    const all = this.listCommands?.() ?? COMMANDS.map((name) => ({ name, what: '' }));
    const first = all.filter((c) => c.name.slice(1).toLowerCase().startsWith(q));
    const then = all.filter((c) => !first.includes(c) && c.name.toLowerCase().includes(q));
    return [...first, ...then];
  }

  /** "@" and a few letters: the project's files that match, to complete with tab or enter. */
  fileItems() {
    const m = /(?:^|\s)@([^\s@]*)$/.exec(this.buffer.slice(0, this.cursor));
    if (!m || this.dismissedAt === this.buffer) return [];
    if (!this.fileList && !this.loadingFiles) {
      this.loadingFiles = projectFiles(this.cwd, 800).then((list) => {
        this.fileList = list.map((f) => f.split(path.sep).join('/'));
        this.render();
      }, () => { this.fileList = []; }).finally(() => { this.loadingFiles = null; });
    }
    const q = m[1].toLowerCase();
    const from = this.cursor - m[1].length - 1;
    const base = (f) => f.slice(f.lastIndexOf('/') + 1).toLowerCase();
    const files = (this.fileList ?? []).filter((f) => f.toLowerCase().includes(q));
    const ranked = [...files.filter((f) => base(f).startsWith(q)), ...files.filter((f) => !base(f).startsWith(q))];
    return ranked.slice(0, 40).map((f) => ({ name: `@${f}`, what: '', from }));
  }

  /**
   * Whatever floats over the input box right now - a picker, a question, a
   * panel or the command palette - as framed rows `width` wide, at most
   * `room` tall. Empty when there is nothing to show.
   */
  popupLines(width, room) {
    const inner = Math.max(10, width - 4);
    let title = null;
    let rows = [];       // { text, chosen?, warn? }
    let index = 0;
    let hint = '';
    let scroll = null;

    if (this.picker) {
      const { armed } = this.picker;
      title = this.picker.title ?? null;
      index = this.picker.index;
      // Conversation titles come from what was said, so they are cleaned like the transcript.
      this.pickerView().forEach(({ item }, i) => {
        const body = typeof item === 'string' ? item : item.label;
        rows.push({ text: printable(body), chosen: i === index, warn: i === armed, item: i });
        if (typeof item !== 'string' && item.sub) rows.push({ text: printable(item.sub), sub: true, item: i });
      });
      hint = armed !== null && armed !== undefined
        ? 'press d again to delete this conversation · any other key keeps it'
        : this.picker.searchable
          ? `${this.picker.query ? `search: ${printable(this.picker.query)}` : 'type to search'} · ${this.picker.hint}`
          : this.picker.hint;
    } else if (this.asking) {
      // Wrapped, never cut, and scrolled with pgup/pgdn when it is taller than
      // the room: what is being approved has to be readable in full. The
      // answers stay in view below it.
      const a = this.asking;
      const pick = this.askedPick();
      const text = [
        ...wrapAnsi(a.title, inner).map((t) => bright.bold(t)),
        ...(a.detail.length ? [''] : []),
        ...a.detail.flatMap((t) => wrapAnsi(t, inner)).map((t) => dim(t)),
      ];
      const fit = Math.max(1, room - 3 - a.options.length - 1);  // borders, hint, the gap above the answers
      a.scroll = Math.min(Math.max(0, a.scroll), Math.max(0, text.length - fit));
      rows = [
        ...text.slice(a.scroll, a.scroll + fit).map((t) => ({ text: t })),
        { text: '' },
        ...a.options.map((o, i) => ({ text: `${o.key}  ${o.label}`, chosen: i === pick })),
      ];
      scroll = 0;
      hint = (text.length > fit ? `${a.scroll + fit}/${text.length} · pgup pgdn · ` : '')
        + (pick < 0 ? 'enter sends what you typed as a message · esc no'
          : `y, n${a.options.length > 2 ? ', a' : ''} or ↑↓, then enter · esc no`);
    } else if (this.panelOpen) {
      title = this.panelOpen.title;
      rows = this.panelOpen.lines.flatMap((text) => wrapAnsi(text, inner)).map((text) => ({ text }));
      scroll = this.panelOpen.scroll;
      hint = '↑↓ scroll · esc closes';
    } else {
      const items = this.paletteItems();
      if (!items.length) return [];
      index = Math.min(this.paletteIndex ?? 0, items.length - 1);
      const nameWidth = Math.min(20, Math.max(...items.map((c) => c.name.length)) + 3);
      // Your own commands' descriptions come from files in the project, so they are cleaned too.
      rows = items.map((c, i) => {
        const what = printable(c.what ?? '');
        return { text: printable(c.name.padEnd(nameWidth)) + dim(what), plain: printable(c.name.padEnd(nameWidth)) + what, chosen: i === index };
      });
      hint = items[0]?.from === undefined ? 'enter runs · tab completes · esc closes' : 'enter or tab adds the file · esc closes';
    }

    // Fit: borders, a title and its gap, the hint - and the rows in what is left.
    const fixed = 2 + (title ? 2 : 0) + (hint ? 1 : 0);
    const space = Math.max(1, room - fixed);
    let first = 0;
    if (scroll !== null) {
      first = Math.min(Math.max(0, scroll), Math.max(0, rows.length - space));
      if (this.panelOpen) this.panelOpen.scroll = first;
    } else {
      const at = Math.max(0, rows.findIndex((r) => r.chosen));
      first = Math.min(Math.max(0, at - Math.floor(space / 2)), Math.max(0, rows.length - space));
    }
    const shown = rows.slice(first, first + space);

    const paint = sky;
    const line = (content) => boxRow(` ${content}`, width, paint);
    const out = [boxTop(width, paint)];
    if (title) out.push(line(bright.bold(clip(title, inner))), line(''));
    for (const r of shown) {
      if (r.warn) out.push(line(theme.warn(`✗ ${bare(r.text)}`)));
      // Without colour the chosen row would look like every other: it gets a ›.
      else if (r.chosen) out.push(paint(BOX.v) + SELECTED(padVis(`${chalk.level === 0 ? '›' : ' '}${clip(bare(r.plain ?? r.text), inner)}`, width - 2)) + paint(BOX.v));
      // boxRow cuts at the border by what shows; clip() counts colour codes
      // as letters and could cut one in half, leaving "22…" on screen.
      else out.push(line(r.sub ? `  ${r.text}` : r.text));
    }
    const more = rows.length > shown.length ? `${first + shown.length}/${rows.length} · ` : '';
    if (hint) out.push(line(dim(clip(more + hint, inner))));
    out.push(boxBottom(width, paint));
    return out;
  }

  /**
   * A modal list: arrows move, Enter picks, Esc cancels.
   *
   * Only while this is open do the arrows stop scrolling the transcript. They
   * cannot be given up permanently, because under alternate scroll the mouse
   * wheel arrives as arrow keys.
   */
  pick(items, { title = null, active = 0, hint = 'enter to choose · esc to cancel', deletable = false, searchable = false } = {}) {
    this.picker = {
      title,
      items,
      // With searchable, typing narrows the list to rows that contain it.
      searchable,
      query: '',
      index: Math.min(Math.max(0, active), Math.max(0, items.length - 1)),
      hint,
      // With deletable, `d` twice on a row resolves { delete: index }. Twice,
      // because a single stray keypress should never cost a conversation.
      deletable,
      armed: null,
    };
    this.render();
    return new Promise((resolve) => { this.pickerResolve = resolve; });
  }

  /** The rows on show: all of them, or those matching what was typed. { item, i } with i the original index. */
  pickerView() {
    const { items, query } = this.picker;
    const q = query.toLowerCase();
    return items.map((item, i) => ({ item, i }))
      .filter(({ item }) => !q || String(typeof item === 'string' ? item : item.label).toLowerCase().includes(q));
  }

  closePicker(value) {
    const resolve = this.pickerResolve;
    this.picker = null;
    this.pickerResolve = null;
    this.render();
    resolve?.(value);
  }

  /** A numbered list, answered on the input line. */
  async choose(prompt, items, { allowNone = true } = {}) {
    items.forEach((item, i) => this.push(`  ${blue(String(i + 1).padStart(2))}. ${item}`));
    if (allowNone) this.push(dim('   0. none — start fresh'));
    this.push('');

    this.pendingPrompt = prompt;
    this.render();

    const answer = await this.nextLine();
    this.pendingPrompt = null;

    const trimmed = String(answer ?? '').trim();
    if (trimmed === '' || trimmed === '0') return null;

    const index = Number(trimmed);
    if (!Number.isInteger(index) || index < 1 || index > items.length) {
      this.push(theme.warn(`  "${trimmed}" is not one of 1-${items.length}.`));
      return null;
    }
    return index - 1;
  }

  // -- keyboard and mouse --------------------------------------------------

  /**
   * Scroll the transcript, clamped at both ends.
   *
   * When there is nothing above the fold, say so. Silence is indistinguishable
   * from broken input, and the difference matters: one means the conversation
   * simply fits, the other means the terminal is not forwarding keys at all.
   */
  scrollBy(delta) {
    const max = Math.max(0, this.lines.length - this.viewportHeight());
    if (max === 0) {
      this.flash('nothing above — it all fits on screen');
      return;
    }
    const before = this.scroll;
    this.scroll = Math.min(Math.max(0, this.scroll + delta), max);
    if (this.scroll === before && delta > 0) this.flash('already at the top');
    // One wheel notch arrives as three arrow keys in one chunk; one frame, not three.
    this.soon();
  }

  /**
   * Text arriving as a paste rather than as typing.
   *
   * A terminal in bracketed-paste mode wraps pasted text in markers, which is
   * the only way to tell forty lines pasted at once from forty lines typed
   * very fast. Without it every newline in the paste reads as Enter, so a
   * pasted block submits itself a line at a time and arrives as forty
   * messages. Inside the markers a newline is just a character.
   *
   * A big paste (more than a few lines) is shown as "[pasted 800 lines]" and
   * the whole text is kept aside and sent in its place: eight hundred rows in
   * the input box pushed the screen apart. Pieces of one paste that arrive in
   * separate reads (a terminal with no markers) are joined into that one.
   */
  onPaste(text, { more = false } = {}) {
    const clean = String(text).replace(/\r\n?/g, '\n');
    const burst = more && this.burst && this.burst.end === this.cursor ? this.burst : null;
    const whole = (burst?.text ?? '') + clean;
    const start = burst ? burst.start : this.cursor;
    const lines = whole.split('\n').length;
    let shown = whole;
    if (lines > PASTE_LINES || whole.length > PASTE_CHARS) {
      shown = `[pasted ${lines} lines]`;
      let n = 1;
      while (this.pastes.has(shown) && this.pastes.get(shown) !== whole) shown = `[pasted ${lines} lines #${++n}]`;
      this.pastes.set(shown, whole);
    }
    const before = this.buffer.slice(0, start);
    const after = this.buffer.slice(burst ? burst.end : this.cursor);
    this.buffer = before + shown + after;
    this.cursor = start + shown.length;
    this.burst = more ? { start, end: this.cursor, text: whole } : null;
    this.paletteIndex = 0;
    this.render();
  }

  /** The text to send: every "[pasted N lines]" put back as the paste it stands for. */
  expandPastes(text) {
    return String(text).replace(/\[pasted \d+ lines(?: #\d+)?\]/g, (token) => this.pastes.get(token) ?? token);
  }

  /** Raw terminal input: pastes first, then everything else as keys. */
  onData(chunk) {
    clearTimeout(this.heldTimer);
    let data = this.held + chunk;
    this.held = '';
    // Pasted text: it is wrapped in markers and must not be read as keys, or
    // its newlines submit it in pieces. The markers themselves may arrive cut
    // in two, and an 800-line paste arrives in many reads.
    for (;;) {
      if (this.pasting !== null) {
        const end = data.indexOf(PASTE_END);
        if (end === -1) {
          const keep = partialTail(data, PASTE_END);
          this.pasting += data.slice(0, data.length - keep.length);
          this.held = keep;
          return;
        }
        this.onPaste(this.pasting + data.slice(0, end));
        this.pasting = null;
        data = data.slice(end + PASTE_END.length);
        continue;
      }
      const start = data.indexOf(PASTE_START);
      if (start === -1) break;
      if (start > 0) this.onTyped(data.slice(0, start));
      this.pasting = '';
      data = data.slice(start + PASTE_START.length);
    }
    if (data) this.onTyped(data);
  }

  onTyped(data) {
    // UCODE_DEBUG_KEYS=1 logs every byte the terminal sends to
    // ~/.ucode/keys.log. Whether mouse reporting works at all depends on the
    // terminal forwarding it; this is how to find out.
    if (process.env.UCODE_DEBUG_KEYS) {
      appendFile(path.join(homedir(), '.ucode', 'keys.log'), `${JSON.stringify(data)}\n`).catch(() => {});
    }

    // A sequence cut off at the end of the read (a lone Esc, "Esc [", "Esc [ 1 ;")
    // waits for the rest rather than being read as an Esc key, which would
    // stop the turn. A real Esc press is a lone Esc: it goes through after a moment.
    // The terminal's answer about its background colour is not typing.
    data = data.replace(/\x1b\]11;rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)(?:\x07|\x1b\\)/gi, (all, r, g, b) => {
      const part = (h) => parseInt(h, 16) / (16 ** h.length - 1);
      setLightMode(0.299 * part(r) + 0.587 * part(g) + 0.114 * part(b) > 0.6);
      this.reflow(); // answers already on screen take the light colours too
      this.render();
      return '';
    });
    const tail = /\x1b(?:\[M[\s\S]{0,2}|\[[0-9;<?]*|\](?:11;[^\x07\x1b]*)?|O)?$/.exec(data);
    if (tail) {
      this.held = tail[0];
      data = data.slice(0, tail.index);
      this.heldTimer = setTimeout(() => {
        const held = this.held;
        this.held = '';
        if (held === ESC) this.onKey(ESC);   // anything longer was never a key
      }, (tail[0] === ESC ? 50 : 120));
      this.heldTimer.unref?.();
    }
    if (!data) return;

    // Pull mouse reports out of the chunk wherever they sit. Anchoring the
    // match to the whole chunk meant a wheel event arriving alongside any
    // other byte was silently treated as typing.
    let rest = '';
    let index = 0;
    // Two encodings: SGR (ESC [ < b ; x ; y M|m), and the legacy form
    // (ESC [ M then three bytes offset by 32) for terminals that ignore 1006.
    const mouse = /\x1b\[<(\d+);(\d+);(\d+)([Mm])|\x1b\[M([\s\S])([\s\S])([\s\S])/g;
    let match;

    while ((match = mouse.exec(data)) !== null) {
      rest += data.slice(index, match.index);
      index = match.index + match[0].length;
      if (match[1] !== undefined) {
        this.onMouse(Number(match[1]), Number(match[2]), Number(match[3]), match[4]);
      } else {
        this.onMouse(
          match[5].charCodeAt(0) - 32,
          match[6].charCodeAt(0) - 32,
          match[7].charCodeAt(0) - 32,
          'M'
        );
      }
    }
    rest += data.slice(index);

    // A chunk carrying a line break *and* other text did not come from a
    // keyboard: nobody types a newline in the middle of a burst. Many
    // terminals, Windows ones especially, send a paste with no markers at
    // all, so without this every newline in it reads as Enter and the paste
    // submits itself a line at a time. The reads that follow within a moment
    // are the rest of the same paste, whatever they end with.
    const now = Date.now();
    if (looksPasted(rest) || (this.burstUntil > now && rest && !rest.includes(ESC))) {
      this.burstUntil = now + 60;
      this.onPaste(rest, { more: true });
      return;
    }
    this.burst = null;

    const keys = splitKeys(rest);
    // A wheel notch arrives as arrow keys, several in one read: that scrolls
    // the conversation (under a question too, so reading back never moves the
    // answer to Yes). One arrow on its own is a key press, and while a list or
    // popup is open the arrows are its own: they scroll /help, move the picker.
    if (keys.length > 1 && keys.every((k) => k === `${ESC}[A` || k === `${ESC}[B`)
      && (this.asking || !(this.panelOpen || this.picker || this.paletteItems().length))) {
      this.wheelAt = Date.now();
      this.scrollBy(keys[0] === `${ESC}[A` ? 3 : -3);
      return;
    }
    for (const key of keys) this.onKey(key);
  }

  onMouse(button, col, row, press) {
    // Wheel reports set bit 6; bit 0 says which way.
    if (button >= 64) {
      this.wheelAt = Date.now();
      this.scrollBy(button % 2 === 0 ? 3 : -3);
      return;
    }
    if (press !== 'M' || button !== 0) return;
    if (this.welcoming()) {
      const g = this.welcomeGeometry();
      const statusRow = g.boxTop + g.inputRows + 3;          // 1-based
      if (row !== statusRow) return;
      if (col > g.left + 1 && col <= g.left + this.chipTo) this.toggleMode();
      else if (col >= g.left + this.plusFrom && col <= g.left + this.plusTo) this.onAttach?.();
      return;
    }
    // The mode chip and the "+ file" button, at the left of the bottom row.
    if (row !== this.rows - 1) return;
    if (col >= 2 && col <= this.chipTo) this.toggleMode();
    else if (col >= this.plusFrom && col <= this.plusTo) this.onAttach?.();
  }


  /** A file chosen with "+ file", to go with the next message. */
  addAttachment(file) {
    if (!this.attachments.includes(file)) this.attachments.push(file);
    this.render();
  }

  /** The files for the message being sent; the button starts empty again. */
  takeAttachments() {
    const files = this.attachments;
    this.attachments = [];
    this.render();
    return files;
  }

  // -- editing the line ----------------------------------------------------
  // All of it by whole characters as a person sees them: an emoji, a flag, an
  // accented letter or a Hindi syllable is deleted and stepped over as one.

  insert(text) {
    this.buffer = this.buffer.slice(0, this.cursor) + text + this.buffer.slice(this.cursor);
    this.cursor += text.length;
  }

  /** Take out [from, to). A "[pasted N lines]" mark goes whole. */
  erase(from, to) {
    if (from >= to) return;
    const pasteMark = /\[pasted \d+ lines(?: #\d+)?\]/g;
    for (const m of this.buffer.matchAll(pasteMark)) {
      const [a, b] = [m.index, m.index + m[0].length];
      if (from < b && to > a) { from = Math.min(from, a); to = Math.max(to, b); }
    }
    this.buffer = this.buffer.slice(0, from) + this.buffer.slice(to);
    this.cursor = from;
  }

  before(i) {
    let at = 0;
    for (const g of graphemes(this.buffer)) { if (at + g.length >= i) return at; at += g.length; }
    return 0;
  }

  after(i) {
    let at = 0;
    for (const g of graphemes(this.buffer)) { at += g.length; if (at > i) return at; }
    return this.buffer.length;
  }

  wordLeft(i) {
    return this.buffer.slice(0, i).replace(/\S+\s*$|\s+$/, '').length;
  }

  wordRight(i) {
    return i + (/^\s*\S*/.exec(this.buffer.slice(i))?.[0].length ?? 0);
  }

  /** Up or down one line of what is being written, keeping the column. */
  moveLine(by) {
    const start = this.buffer.lastIndexOf(NEWLINE, this.cursor - 1) + 1;
    const col = this.cursor - start;
    if (by < 0) {
      const prevStart = this.buffer.lastIndexOf(NEWLINE, start - 2) + 1;
      this.cursor = Math.min(prevStart + col, start - 1);
    } else {
      const end = this.buffer.indexOf(NEWLINE, this.cursor);
      const nextEnd = this.buffer.indexOf(NEWLINE, end + 1);
      this.cursor = Math.min(end + 1 + col, nextEnd < 0 ? this.buffer.length : nextEnd);
    }
  }

  onKey(key) {
    // A question takes the arrows, pgup/pgdn, esc and enter; letters are typing.
    if (this.asking) {
      const a = this.asking;
      if (key === `${ESC}[5~` || key === `${ESC}[6~`) { a.scroll += key === `${ESC}[5~` ? -5 : 5; this.render(); return; }
      if (key === `${ESC}[A` || key === `${ESC}[D`) { a.index = Math.max(0, a.index - 1); this.render(); return; }
      if (key === `${ESC}[B` || key === `${ESC}[C` || key === '\t') { a.index = Math.min(a.options.length - 1, a.index + 1); this.render(); return; }
      if (key === ESC || key === '\x03') { a.resolve(false); return; }
      if (key === '\r' || key === '\n') {
        const pick = a.options[this.askedPick()];
        if (pick) { this.buffer = ''; this.cursor = 0; a.resolve(pick.value); return; }
        // Not an answer: a message, sent below as any other, and the question stays.
      }
    }

    // A panel scrolls, and anything that means "done" closes it.
    if (this.panelOpen) {
      const step = { [`${ESC}[A`]: -1, [`${ESC}[B`]: 1, [`${ESC}[5~`]: -10, [`${ESC}[6~`]: 10 }[key];
      if (step) { this.panelOpen.scroll = Math.max(0, this.panelOpen.scroll + step); this.render(); return; }
      if (key === ESC || key === '\r' || key === '\n' || key === 'q' || key === ' ' || key === '\x03') { this.closePanel(); return; }
      return;
    }

    // The command palette: shown while a "/command" is being typed, and the
    // file list while an "@name" is.
    const palette = this.paletteItems();
    if (palette.length) {
      const last = palette.length - 1;
      const at = Math.min(this.paletteIndex ?? 0, last);
      const hit = palette[at];
      // A command replaces the line; a file replaces just the "@name" and keeps typing.
      const complete = () => {
        if (hit.from === undefined) { this.buffer = hit.name; this.cursor = hit.name.length; }
        else {
          this.buffer = `${this.buffer.slice(0, hit.from)}${hit.name} ${this.buffer.slice(this.cursor)}`;
          this.cursor = hit.from + hit.name.length + 1;
        }
        this.paletteIndex = 0;
      };
      if (key === `${ESC}[A`) { this.paletteIndex = at === 0 ? last : at - 1; this.render(); return; }
      if (key === `${ESC}[B`) { this.paletteIndex = at === last ? 0 : at + 1; this.render(); return; }
      if (key === '\t') { complete(); this.render(); return; }
      if (key === ESC) {
        if (hit.from === undefined) { this.buffer = ''; this.cursor = 0; }
        else { this.dismissedAt = this.buffer; }
        this.paletteIndex = 0; this.render(); return;
      }
      if (key === '\r') {
        complete();
        if (hit.from !== undefined) { this.render(); return; }
      }
    }

    // An open picker owns the keyboard until it closes.
    if (this.picker) {
      const view = this.pickerView();
      const last = view.length - 1;
      if (this.picker.deletable && (key === 'd' || key === 'D' || key === `${ESC}[3~`)) {
        if (this.picker.armed === this.picker.index) { this.closePicker({ delete: this.picker.index }); return; }
        this.picker.armed = this.picker.index;
        this.render();
        return;
      }
      this.picker.armed = null;   // any other key takes the delete back
      if (key === `${ESC}[A`) { this.picker.index = Math.max(0, this.picker.index - 1); this.render(); return; }
      if (key === `${ESC}[B`) { this.picker.index = Math.max(0, Math.min(last, this.picker.index + 1)); this.render(); return; }
      if (key === '\r' || key === '\n') { if (view[this.picker.index]) this.closePicker(view[this.picker.index].i); return; }
      if (key === ESC || key === '\x03') { this.closePicker(null); return; }
      if (this.picker.searchable) {
        if (key === '\x7f' || key === '\b') this.picker.query = this.picker.query.slice(0, -1);
        else if (/^[\x20-\x7e]+$/.test(key)) this.picker.query += key;
        else return;
        this.picker.index = 0;
        this.render();
      }
      return;
    }

    // Keybinds: the leader, then a key; or a direct key such as shift+tab.
    if (!this.binds) this.setKeybinds();
    if (this.asking) this.leaderOn = false; // a question is open: keys answer it or type
    else if (this.leaderOn) {
      this.leaderOn = false;
      const hit = this.binds.find((b) => b.leader && b.key === key);
      if (hit) this.runBind(hit.action);
      else this.render();
      return;
    }
    if (!this.asking && key === this.leaderKey) { this.leaderOn = true; this.flash('ctrl+x — then u undo · r redo · x export · n new · l sessions · t themes · a agents · ↓ helpers · q quit'); return; }
    const direct = this.binds.find((b) => !b.leader && b.key === key);
    if (!this.asking && direct && (direct.key.startsWith(ESC) || direct.key < ' ') && direct.key !== '\r') { this.runBind(direct.action); return; }

    switch (key) {
      // Ctrl+J, Alt+Enter and Shift+Enter (where the terminal can tell it
      // apart from Enter) add a line; so does a line ending in a backslash (but not a Windows
      // path such as C:\proj\, which has another inside it: that sends).
      case '\n':
      case `${ESC}\r`:
        this.insert(NEWLINE);
        break;

      case '\r': {
        if (this.cursor === this.buffer.length && /(^|\s)[^\s\\]*\\$/.test(this.buffer) && !this.masked && !this.pendingPrompt) {
          this.buffer = this.buffer.slice(0, -1) + NEWLINE;
          this.cursor = this.buffer.length;
          break;
        }
        const shown = this.buffer;
        const text = this.expandPastes(shown);   // sent whole, shown as "[pasted 800 lines]"
        this.buffer = '';
        this.cursor = 0;
        this.historyIndex = -1;
        this.draft = '';
        if (text.trim() && !this.masked) {
          if (this.history[0] !== shown) this.history.unshift(shown);
          // Answers to a y/N or a numbered pick are not messages, so they are
          // not echoed: the prompt reports its own outcome.
          // Nor are commands: they answer in a popup or a line of their own,
          // and an echoed "/stats" was chat that said nothing - and it ended
          // the start screen. /deploy stays, because it starts real work.
          if (isQuietCommand(text)) {
            if (this.busy()) this.flash(`${text.trim()} runs when this turn ends`);
          } else if (!this.pendingPrompt) {
            this.userMessage(shown);
            for (const f of this.attachments) this.push(dim(`  + ${path.basename(f)}`));
          }
        }
        this.render();
        this.submit(text);
        return;
      }

      case '\x7f':  // backspace
      case '\b':
        this.erase(this.before(this.cursor), this.cursor);
        this.paletteIndex = 0;
        break;

      case `${ESC}[3~`: // delete
        this.erase(this.cursor, this.after(this.cursor));
        break;

      case `${ESC}[3;5~`:   // ctrl+delete
      case `${ESC}d`:       // alt+d
        this.erase(this.cursor, this.wordRight(this.cursor));
        break;

      case `${ESC}\x7f`:    // alt+backspace
        this.erase(this.wordLeft(this.cursor), this.cursor);
        break;

      case '\x0b': {        // ctrl+k — to the end of the line
        const end = this.buffer.indexOf(NEWLINE, this.cursor);
        this.erase(this.cursor, end === this.cursor ? end + 1 : end < 0 ? this.buffer.length : end);
        break;
      }

      case '\x03':  // ctrl+c
        if (this.status.busy && this.onInterrupt) this.onInterrupt();
        else { this.buffer = ''; this.cursor = 0; }
        break;

      case '\x04':  // ctrl+d
        this.close();
        return;

      case '\x02':  // ctrl+b — swap plan and build
        this.toggleMode();
        return;

      case '\x10':  // ctrl+p — the command list, as typing / does
        if (!this.buffer) { this.buffer = '/'; this.cursor = 1; }
        break;

      case '\x01':  // ctrl+a — start of the line
        this.cursor = this.cursor ? this.buffer.lastIndexOf('\n', this.cursor - 1) + 1 : 0;
        break;

      case '\x05': { // ctrl+e — end of the line
        const end = this.buffer.indexOf('\n', this.cursor);
        this.cursor = end < 0 ? this.buffer.length : end;
        break;
      }

      case '\x17':  // ctrl+w — delete the word before the cursor
        this.erase(this.wordLeft(this.cursor), this.cursor);
        break;

      case '\x0f':  // ctrl+o — the "+ file" button, for terminals that send no clicks
        this.onAttach?.();
        return;

      case '\x15': { // ctrl+u — to the start of the line; on an empty line, the attached files
        if (!this.buffer) this.attachments = [];
        const from = this.buffer.lastIndexOf(NEWLINE, this.cursor - 1) + 1;
        this.erase(from === this.cursor ? Math.max(0, from - 1) : from, this.cursor);
        break;
      }

      case ESC:     // esc — stop the turn in flight
        if (this.onInterrupt) this.onInterrupt();
        return;

      case '\t': {
        const hit = COMMANDS.find((c) => c.startsWith(this.buffer));
        if (hit) { this.buffer = hit; this.cursor = hit.length; }
        break;
      }

      // Up and down move through the lines of a message being written, and
      // then through what was sent before. With nothing sent yet they scroll
      // the conversation; PgUp, PgDn and ctrl+arrows always do.
      case `${ESC}[A`: {
        const line = this.buffer.lastIndexOf(NEWLINE, this.cursor - 1);
        if (this.cursor > 0 && line >= 0) { this.moveLine(-1); break; }
        // On an empty line one Up recalls the last message, unless the person is reading
        // back (scrolled up, or the wheel just turned): on Windows a wheel step is an arrow.
        if (!this.buffer && (!this.history.length || this.scroll > 0 || Date.now() - (this.wheelAt ?? 0) < 400)) { this.scrollBy(2); return; }
        if (!this.history.length) break;
        if (this.historyIndex === -1) this.draft = this.buffer;
        this.historyIndex = Math.min(this.historyIndex + 1, this.history.length - 1);
        this.buffer = this.history[this.historyIndex] ?? '';
        this.cursor = this.buffer.length;
        break;
      }

      case `${ESC}[B`: {
        if (this.buffer.indexOf(NEWLINE, this.cursor) >= 0) { this.moveLine(1); break; }
        if (this.historyIndex === -1) { if (!this.buffer) { this.scrollBy(-2); return; } break; }
        this.historyIndex -= 1;
        this.buffer = this.historyIndex === -1 ? this.draft : (this.history[this.historyIndex] ?? '');
        this.cursor = this.buffer.length;
        break;
      }

      case `${ESC}[1;5A`: this.scrollBy(2); return;   // ctrl+up
      case `${ESC}[1;5B`: this.scrollBy(-2); return;  // ctrl+down
      case `${ESC}[5~`: this.scrollBy(this.viewportHeight()); return;
      case `${ESC}[6~`: this.scrollBy(-this.viewportHeight()); return;

      // Home and End: the ends of the line being written; with nothing
      // written, the top and bottom of the conversation.
      case `${ESC}[H`:
      case `${ESC}[1~`:
      case `${ESC}[7~`:
        if (!this.buffer) { this.scrollBy(this.lines.length); return; }
        this.cursor = this.buffer.lastIndexOf(NEWLINE, this.cursor - 1) + 1;
        break;
      case `${ESC}[F`:
      case `${ESC}[4~`:
      case `${ESC}[8~`: {
        if (!this.buffer) { this.scroll = 0; this.render(); return; }
        const end = this.buffer.indexOf(NEWLINE, this.cursor);
        this.cursor = end < 0 ? this.buffer.length : end;
        break;
      }

      case `${ESC}[C`: this.cursor = this.after(this.cursor); break;
      case `${ESC}[D`: this.cursor = this.before(this.cursor); break;
      case `${ESC}[1;5C`:   // ctrl+right
      case `${ESC}[1;3C`:   // alt+right
      case `${ESC}[5C`:
      case `${ESC}f`:       // alt+f
        this.cursor = this.wordRight(this.cursor);
        break;
      case `${ESC}[1;5D`:
      case `${ESC}[1;3D`:
      case `${ESC}[5D`:
      case `${ESC}b`:       // alt+b
        this.cursor = this.wordLeft(this.cursor);
        break;

      default:
        if (key >= ' ' && !key.startsWith(ESC)) {
          this.insert(key);
          this.paletteIndex = 0;
        } else {
          return;
        }
    }

    this.render();
  }

  // -- painting ------------------------------------------------------------

  render() {
    // The bars before your messages follow the theme, old ones included.
    const rail = blue(RAIL);
    if (this.rail && this.rail !== rail) this.lines = this.lines.map((l) => (typeof l === 'string' ? l.split(this.rail).join(rail) : l));
    this.rail = rail;
    if (this.closed) return;
    if (this.welcoming()) {
      this.renderWelcome();
      return;
    }

    const width = this.width();
    const height = this.viewportHeight();

    // Scrolled back, the view stays on what is being read while output grows
    // underneath: every line added since the last paint extends the scroll by
    // the same amount, so the same rows stay on screen. Snapping to the
    // bottom on every streamed line fought the wheel sixteen times a second.
    // A streamed reply truncates its tail and rebuilds it on every delta, so
    // the growth since the last paint is net — but the tail sits below a
    // scrolled-back viewport, and net growth still moves the scroll by exactly
    // the amount that keeps the visible rows put.
    if (this.scroll > 0 && this.paintedLines != null) {
      const grown = this.lines.length - this.paintedLines;
      this.scroll = Math.min(Math.max(0, this.scroll + grown), Math.max(0, this.lines.length - height));
    }
    this.paintedLines = this.lines.length;

    // The live line is the last line of the conversation, not a fixture above
    // the input box. Pinned down there it sat at the bottom of the screen while
    // the message that started it was at the top, with the empty middle of the
    // viewport between them — so the thing being done looked unrelated to the
    // thing that had been asked. On the end of the transcript it arrives
    // directly under the prompt, which is where the eye already is.
    const live = this.activityLine(width);
    const said = live ? [...this.lines, live] : this.lines;

    const end = Math.max(0, said.length - this.scroll);
    const start = Math.max(0, end - height);
    const window = said.slice(start, end);
    while (window.length < height) window.push('');
    // A popup sits on the conversation's last rows, directly over the input box.
    const pop = this.popupLines(width, height);
    window.splice(Math.max(0, window.length - pop.length), pop.length, ...pop.slice(-height));

    const frame = [
      ...this.headerLines(),
      '',
      ...window,
      // Always one clear row between the last thing said and the box you type
      // in. Without it the newest line of output sits against the border and
      // reads as part of the input rather than as the answer above it.
      '',
      ...this.inputBox(),
    ];

    // The cursor is hidden for the duration of the paint. Without this it is
    // dragged through every line as the frame is written, which shows up as a
    // dot flickering above the input box on every keystroke.
    const out = [PAINT_BEGIN, HIDE, ...this.changedRows(frame, width)];

    const [row, col] = this.caret();
    out.push(at(row, col) + SHOW + PAINT_END);
    this.paintedBusy = this.busy();
    this.output.write(out.join(''));
  }

  /**
   * Where the typing caret belongs, 1-based.
   *
   * Column three is the first character inside the box: border, a space of
   * padding, then the text.
   */
  caret() {
    if (this.welcoming()) {
      const g = this.welcomeGeometry();
      const { row, col } = this.caretAt(g.boxWidth - 4);
      // g.boxTop is 0-based and the typed lines start one below the border.
      return [g.boxTop + 2 + row, g.left + 3 + col];
    }

    const { row, col: at, rows } = this.caretAt();
    const col = 3 + at;
    // Counting up from the bottom: the box border is the last row, the status
    // row is above it, then the blank row, then the typed lines.
    const firstRow = this.rows - 2 - rows.length;
    return [firstRow + row, col];
  }

  // -- start screen ----------------------------------------------------------

  /**
   * Nothing has been said yet, so there is nothing to scroll: the screen is the
   * wordmark and the place to type, centred, and nothing else.
   *
   * It comes back after /clear and /new too, since those empty the transcript —
   * a fresh conversation starts from the same quiet screen as a fresh launch.
   */
  welcoming() {
    return this.lines.length === 0;
  }

  /** Where everything on the start screen goes, 0-based rows. */
  welcomeGeometry() {
    const cols = this.width();
    const boxWidth = Math.max(30, Math.min(cols - 4, 84));
    const left = Math.max(0, Math.floor((cols - boxWidth) / 2));
    const big = cols >= BANNER_WIDTH + 4 && this.rows >= 18;
    const art = big ? BANNER : ['u c o d e'];
    const inputRows = this.inputLines(boxWidth - 4).rows.length;
    const boxRows = inputRows + 4;                         // borders, typed rows, gap, status
    const suggest = this.rows >= boxRows + art.length + SUGGEST_ROWS + 6;
    const block = art.length + 2 + boxRows + (suggest ? SUGGEST_ROWS : 0);
    // A touch above true centre reads as centred; exact centre looks low.
    const top = Math.max(0, Math.floor((this.rows - block) / 2) - 1);
    return { cols, boxWidth, left, big, art, inputRows, boxRows, suggest, top, boxTop: top + art.length + 2 };
  }

  renderWelcome() {
    const g = this.welcomeGeometry();
    const frame = new Array(this.rows).fill('');

    // The wordmark lit from the top: sky at the crown, deep in the shadow
    // rows. Across the rows rather than along them — a name split down its
    // middle reads as two words, where a name that fades downward reads as
    // one object with a light on it.
    const elapsed = this.intro ? Date.now() - this.intro : Infinity;
    g.art.forEach((line, i) => {
      const pad = ' '.repeat(Math.max(0, Math.floor((g.cols - line.length) / 2)));
      frame[g.top + i] = pad + (g.big ? bannerSweep(line, i, g.art.length, elapsed) : blue.bold(line));
    });

    const indent = ' '.repeat(g.left);
    this.inputBox(g.boxWidth).forEach((row, i) => {
      frame[g.boxTop + i] = indent + row;
    });

    // A popup goes above the box, over the wordmark if it has to.
    const pop = this.popupLines(g.boxWidth, Math.max(3, g.boxTop));
    pop.forEach((row, i) => {
      const at = g.boxTop - pop.length + i;
      if (at >= 0) frame[at] = indent + row;
    });

    // Three things to try, aligned with the text inside the box above them.
    if (g.suggest) {
      const at = g.boxTop + g.boxRows + 1;
      // Where you are and the keys worth knowing, as opencode does under its box.
      const where = this.facts.cwd ? shortenPath(this.facts.cwd, 32).replaceAll('\\', '/') + (this.facts.branch ? `:${this.facts.branch}` : '') : '';
      const parts = [where && dim(where), `${sky('shift+tab')} ${dim('mode')}`, `${sky('ctrl+o')} ${dim('file')}`, `${sky('esc')} ${dim('stop')}`].filter(Boolean);
      while (parts.length > 1 && visLen(parts.join('   ')) > g.boxWidth - 2) parts.pop();
      frame[at] = `${indent} ${parts.join('   ')}`;
    }

    // The version, in the corner, and nothing else on the screen.
    if (VERSION) {
      const mcp = this.facts.addons ? dim(`${this.facts.addons} MCP server${this.facts.addons === 1 ? '' : 's'} · `) : '';
      const tag = mcp + dim(`${CREDIT} · ${this.facts.update ? `v${VERSION} · v${this.facts.update} installed, starts next time` : `v${VERSION}`}`);
      frame[this.rows - 1] = ' '.repeat(Math.max(0, g.cols - visLen(tag) - 2)) + tag;
    }

    const out = [PAINT_BEGIN, HIDE, ...this.changedRows(frame, g.cols)];
    const [row, col] = this.caret();
    out.push(at(row, col) + SHOW + PAINT_END);
    this.paintedBusy = this.busy();
    this.output.write(out.join(''));
  }
}

/**
 * Split a raw stdin chunk into keys, keeping escape sequences whole.
 *
 * Application cursor key mode (DECCKM) makes a terminal send ESC O A for the
 * up arrow rather than ESC [ A. Both are normalised to the bracket form here
 * so the key handler only ever sees one of them.
 */
/**
 * Did this arrive as a paste, judged by shape rather than by markers?
 *
 * Someone pressing Enter sends one carriage return on its own. A paste sends
 * a line break with text around it, in a single read. That difference is all
 * there is to go on when a terminal does not implement bracketed paste, and
 * it is enough.
 *
 * Anything carrying an escape sequence is left alone: that is a key or a
 * mouse report, and reading one as text would put gibberish in the input.
 */
export function looksPasted(chunk) {
  const text = String(chunk ?? '');
  if (text.length < 2 || text.includes(ESC)) return false;
  const breaks = (text.match(/[\r\n]/g) ?? []).length;
  if (breaks === 0) return false;
  // One trailing break is someone finishing a line, not pasting one.
  if (breaks === 1 && /[\r\n]$/.test(text)) return false;
  return true;
}

/** The longest end of `text` that is the start of `marker`: a marker cut in two by a read. */
function partialTail(text, marker) {
  for (let n = Math.min(marker.length - 1, text.length); n > 0; n--) {
    if (marker.startsWith(text.slice(-n))) return text.slice(-n);
  }
  return '';
}

/**
 * A key reported the new way (kitty "ESC [ code ; mods u", xterm
 * modifyOtherKeys "ESC [ 27 ; mods ; code ~") as the key it has always been.
 * Shift+Enter, Alt+Enter and Ctrl+Enter all become "Alt+Enter", which adds a
 * line; Esc, Ctrl+letter and Alt+letter come out as their old bytes.
 */
export function legacyKey(code, mods) {
  const m = Math.max(0, (Number(mods) || 1) - 1);       // 1 shift, 2 alt, 4 ctrl
  const alt = Boolean(m & 2);
  const ctrl = Boolean(m & 4);
  const chr = String.fromCodePoint(code);
  if (code === 13) return m & 7 ? `${ESC}\r` : '\r';
  if (code === 27) return ESC;
  if (code === 9) return m & 1 ? `${ESC}[Z` : '\t';
  if (code === 127 || code === 8) return alt ? `${ESC}\x7f` : '\x7f';
  if (ctrl && !alt && /[a-z]/i.test(chr)) return String.fromCharCode(chr.toLowerCase().charCodeAt(0) - 96);
  if (m & ~1 && !(m & 8) && !ctrl && alt && code >= 32) return ESC + chr;
  if (!(m & ~1) && code >= 32) return chr;           // a plain or shifted character
  return '';
}

export function splitKeys(chunk) {
  const keys = [];
  let i = 0;

  while (i < chunk.length) {
    const c = chunk[i];
    if (c !== ESC) { keys.push(c); i++; continue; }

    const rest = chunk.slice(i);
    const csi = /^\x1b\[[0-9;?]*[A-Za-z~]/.exec(rest);
    if (csi) {
      i += csi[0].length;
      const [params, final] = [csi[0].slice(2, -1).split(';'), csi[0].at(-1)];
      if (final === 'u') { const k = legacyKey(Number(params[0]), params[1]); if (k) keys.push(k); }
      else if (final === '~' && params[0] === '27' && params.length === 3) { const k = legacyKey(Number(params[2]), params[1]); if (k) keys.push(k); }
      else keys.push(csi[0]);
      continue;
    }

    const ss3 = /^\x1bO([A-Za-z])/.exec(rest);
    if (ss3) { keys.push(`${ESC}[${ss3[1]}`); i += ss3[0].length; continue; }

    // Alt+key arrives as Esc and the key in one read. It is one key, not an
    // Esc press followed by a letter: Esc stops the turn in flight.
    if (rest.length > 1 && rest[1] !== ESC && rest[1] !== '[') {
      const next = String.fromCodePoint(rest.codePointAt(1));
      keys.push(ESC + next);
      i += 1 + next.length;
      continue;
    }

    keys.push(ESC);
    i++;
  }

  return keys;
}
