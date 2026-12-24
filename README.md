<div align="center">

# ucode

**A free, open-source AI coding agent for your terminal.**<br>
Say what you want. It writes the code, runs it, opens the app and checks its own work.

[![npm](https://img.shields.io/npm/v/@omdixit23/ucode?color=4d8dff&label=npm)](https://www.npmjs.com/package/@omdixit23/ucode)
[![downloads](https://img.shields.io/npm/dm/@omdixit23/ucode?color=4d8dff)](https://www.npmjs.com/package/@omdixit23/ucode)
[![tests](https://github.com/omdixit23/ucode-agent/actions/workflows/test.yml/badge.svg)](https://github.com/omdixit23/ucode-agent/actions/workflows/test.yml)
[![license](https://img.shields.io/badge/license-AGPL--3.0-4d8dff)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522-4d8dff)](https://nodejs.org)
[![stars](https://img.shields.io/github/stars/omdixit23/ucode-agent?style=social)](https://github.com/omdixit23/ucode-agent/stargazers)

<img src="https://raw.githubusercontent.com/omdixit23/ucode-agent/main/.github/ucode-hero.png" alt="ucode in Windows Terminal: a short conversation where it adds a dark mode toggle, with the prompt and the context meter at the bottom" width="900">

</div>

```bash
npm i -g @omdixit23/ucode   # needs Node 22 or newer
ucode                       # in any folder
```

The first time, ucode asks how you want to run it. Pick **Free shared service**: no key, no account. Then type
what you want, for example:

- `make me a simple to-do app`
- `the login button does nothing, fix it`
- `explain what this project does`

Don't like what it did? Type `/undo`. Everything ucode can do is listed in `/help`.

If it helps you, a ⭐ helps other people find it.

## What it does

| | |
| --- | --- |
| **Builds apps** | from one sentence, starting from a small page that already works, or Next.js when you need a server |
| **Checks its work** | types, syntax and the tests that touch what it changed; then it opens an app it made in your own Chrome, Edge or Brave, types and clicks, and fixes what is broken |
| **Tells you the truth** | if something is still broken when it stops, it says so |
| **Edits real code** | finds the right place first, makes the smallest change, and keeps the file's own spacing, line endings and accents |
| **Takes it back** | `/undo` puts the project back as it was before the last request, including what commands changed; edits you made yourself since then are kept |
| **Asks when it matters** | risky things, like deleting files outside the project or `git push --force`, need your yes; ordinary work does not |
| **Works with helpers** | up to three at once on parts that touch different files |
| **Runs things in the background** | a dev server or a long build keeps going while you carry on; `/tasks` shows them |
| **Works anywhere** | your terminal, a script or CI, inside an editor, or from a GitHub comment |

## The AI behind it

**Free shared service.** Each person gets 100 messages a day. The day starts with your first message and lasts 24
hours, and one message is one thing you ask, however many steps it takes. It is shared by everyone, so it can be
busy or run out for the day; ucode says so, and an open ucode carries on by itself when it knows the time it comes back.

**Your own provider.** Type `/key` and pick one of 12: OpenRouter, NVIDIA, Google AI, Groq, Cerebras, Mistral and
GitHub Models (all with free tiers), OpenAI, Anthropic and DeepSeek (paid), or Ollama and LM Studio on your own
computer. `/model` changes the model. `/key remove` goes back to the free service. Your key is saved only on your
computer, in `~/.ucode/.env`, sent only to that provider, and never given to the commands ucode runs.

**Your own server.** Anything that speaks the OpenAI format works, with no internet if it runs on your computer:

```
UCODE_BASE_URL=http://localhost:11434/v1
UCODE_MODEL=name
```

Put those two lines in `~/.ucode/.env` (and `UCODE_API_KEY` if your server needs one). A better model does better
work: ucode can only be as clever as the AI you run it on.

### Privacy

- **Free service:** your messages and code go through ucode's relay to free AI services from **NVIDIA** and
  **OpenRouter**. **Those services may keep them and train on them**, so do not use it on code you are not free to share.
- **The relay keeps no messages and no code.** For one day it keeps two counts, so the free service stays fair: one for a
  random id made on your computer, and one for your internet address.
- **Your own provider or server:** ucode talks to it directly. The relay sees nothing.

`/privacy` says the same inside ucode.

## Commands

Type `/` for the list, or press `ctrl+p`.

| | |
| --- | --- |
| `/help` | everything ucode can do |
| `/undo [n]` · `/redo` | take back the last request, or the last n · bring it back |
| `/diff` | the real changes this session, line by line (`/diff last`: only the last request) |
| `/commit [message]` | commit the changes, with a message written for you |
| `/review` | check the uncommitted changes for bugs, changing nothing |
| `/look [url]` | open the running app and say what is on the page |
| `/deploy [folder]` | put the app online on Vercel and get its link |
| `/tasks` | what runs in the background; `/tasks 2` shows its output, `/tasks stop 2` stops it |
| `/resume` | earlier conversations; `/session delete 2,5` removes saved ones |
| `/new` · `/fork` | a fresh conversation · a new one from an earlier message |
| `/export` · `/copy` | save the conversation as a file · copy the last reply |
| `/rename <name>` | name this conversation |
| `/compact` | sum up earlier messages now, to free up room |
| `/init` · `/remember <note>` | write `UCODE.md`, a note about this project · add a line to it |
| `/agent` · `/children` | pick which agent works · what the helpers did |
| `/skills` | what ucode knows how to do |
| `/mcp` | connected add-ons; `/mcp login <name>` signs in to one |
| `/search <words>` | look something up on the web (needs a free Tavily key) |
| `/key` · `/model` | provider and key · model |
| `/permissions [ask\|auto]` | ask before every command, or only before risky ones |
| `/sandbox [on\|off]` | let commands write only inside this project (macOS and Linux) |
| `/theme [what]` | how ucode or your terminal looks; or just ask in words |
| `/stats` · `/doctor` | time, steps and tokens · check that everything ucode needs works |
| `/privacy` | where your messages and code go |
| `/clear` · `/exit` | clear the screen · save and quit |

**Keys.** `esc` stops what it is doing. `shift+tab` switches between build (can edit) and plan (only reads).
`ctrl+o` adds a picture or file, and `@` then part of a name then `tab` adds a project file. `ctrl+c` stops, or clears
what you typed. `ctrl+d` quits. You can type while it works: your words join the job.

## Going further

### Add-ons (MCP servers)

```
ucode mcp add context7 npx -y @upstash/context7-mcp
ucode mcp add notes --url https://mcp.example.com/mcp
ucode mcp login notes
ucode mcp list
ucode mcp remove notes
```

ucode asks before an add-on's tool runs; answer `a` to always allow it. Some remote add-ons need you to sign in:
`login` opens your browser, and the sign-in is saved on your computer and sent only to that add-on. `ucode mcp logout notes`
removes it. The old "SSE" kind of server is not supported.

### In your editor

`ucode acp` speaks the Agent Client Protocol, which editors such as Zed and JetBrains use to run agents. Your editor starts
it. In Zed's `settings.json`:

```json
{ "agent_servers": { "ucode": { "command": "ucode", "args": ["acp"] } } }
```

ucode reads saved files, so save before you ask, and it runs commands itself, not in the editor's terminal. Pictures are not
supported there yet.

### In scripts and CI

```
ucode -p "fix the failing test"
git diff | ucode -p "review this"
ucode -p "make a quiz app" --yes --json
```

The answer goes to stdout and progress to stderr. Without `--yes`, anything that needs a yes is a no. `--output-format
stream-json` prints one line per event. Point `-p` only at folders you trust: it runs the folder's own tests and scripts
without asking. A project's own add-ons stay off, even with `--yes`, until you have said yes to them once in ucode itself. Exit codes: 0 done, 1 failed, gave up or still broken, 2 wrong options, 3 limit or busy, 130 stopped.

### From a GitHub comment

Add this workflow, with your own provider's key as a secret. Then comment `/ucode fix the failing test` on an issue or pull request.

```yaml
on:
  issue_comment:
    types: [created]
permissions:
  contents: write
  pull-requests: write
  issues: write
jobs:
  ucode:
    if: startsWith(github.event.comment.body, '/ucode')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false   # required: keeps GitHub's token away from the AI
      - uses: omdixit23/ucode-agent@main
        with:
          api-key: ${{ secrets.UCODE_API_KEY }}
          provider: openrouter
          model: <a model from your provider>
```

Only people who can write to the repository can start it, and it never runs on a pull request from a fork. Changes come back as a
pull request. For stricter safety, replace `@v7` and `@main` with exact commit ids.

### Helpers and background tasks

Ask for helpers in a git project and each works in its own temporary copy, so they do not trip over each other. Their changes
are merged back as ordinary uncommitted edits. If two changed the same lines, the first stays and the other's version is
kept for ucode to sort out. Without git, or in a workspace or a very large project, they share the folder and take turns.

Background tasks stop when ucode closes. `esc` stops what ucode is doing, not your tasks.

### Sandbox

Off by default. `/sandbox on` lets commands write only to this project, temporary folders and package caches. The internet stays
on. It uses `sandbox-exec` on macOS and needs `bubblewrap` on Linux. Windows has nothing like it, so there ucode says it cannot.

### Make it yours

| | |
| --- | --- |
| `UCODE.md` | notes about a project, read every time (`~/.ucode/UCODE.md` for all projects) |
| `.ucode/commands/explain.md` | becomes `/explain`; `$ARGUMENTS` is what you type after it |
| `.ucode/skills/<name>/SKILL.md` | know-how ucode loads when it is needed; an `auto: endpoint, migration` line loads it on those words |
| `.ucode/agents/<name>.md` | a helper you describe; give it work with `@name` |
| `.ucode/plugins/` | extra tools, written in JavaScript |
| `.ucode/settings.json` | permissions and hooks |

All of these also work from `~/.ucode/` for every project. A project's own commands, hooks, plugins and add-ons ask for your yes
once before they are used. In a folder ucode did not make, it also asks once before it first runs the project's own code, such as
its tests. An empty folder, or an app ucode made, never asks.

```json
{
  "commands": "ask",
  "allow": ["npm test", "git status"],
  "hooks": {
    "afterEdit": ["npx prettier --write {files}"],
    "beforeCommand": ["node guard.js"]
  }
}
```

A `beforeCommand` hook that exits with an error stops the command; it finds the command in `UCODE_COMMAND`.

## How it looks

```
              ██╗   ██╗ ██████╗ ██████╗ ██████╗ ███████╗
              ██║   ██║██╔════╝██╔═══██╗██╔══██╗██╔════╝
              ██║   ██║██║     ██║   ██║██║  ██║█████╗
              ██║   ██║██║     ██║   ██║██║  ██║██╔══╝
              ╚██████╔╝╚██████╗╚██████╔╝██████╔╝███████╗
               ╚═════╝  ╚═════╝ ╚═════╝ ╚═════╝ ╚══════╝

  ──────────────────────────────────────────────────────────────────────
  ❯ Ask anything…   try: add a dark mode toggle that remembers the choice
  ──────────────────────────────────────────────────────────────────────
     BUILD    + file                                   ctrl+p commands

                                    made and tested by om dixit · v1.75.0
```

"Make ucode orange and my terminal navy" works too. A new look for ucode lasts until you close it. A change to Windows
Terminal is kept, with the old settings backed up; `/theme terminal reset` puts them back.

## Options

```
  ucode "make a quiz"   start, with that as your first message

  -C, --cwd <dir>       work in another folder
  -c, --continue        pick up the last conversation in this folder
  -r, --resume <id>     pick up a saved conversation
      --plan            start in plan mode: read, change nothing
  -p, --print <task>    do one task with no keyboard, print the answer, exit
  -y, --yes             with -p: say yes to anything that would be asked
      --output-format   with -p: text, json or stream-json (--json is json)
      --model <name>    with -p: use this model (your own provider or server)
      --max-steps <n>   with -p: stop after n steps
      --debug           show details when something breaks
  -v, --version · -h, --help
```

`ucode doctor` checks that everything works, without opening ucode.

## Settings

ucode keeps its things in `~/.ucode/`: `.env` (keys), `settings.json`, `mcp.json`, `sessions/` and `snapshots/` (for `/undo`).
App screenshots go in your temporary folder, not your project.

- `VERCEL_TOKEN` in `~/.ucode/.env` is needed for `/deploy`; `TAVILY_API_KEY` (free) for web search.
- ucode updates itself in the background. `"updates": "off"` in `~/.ucode/settings.json` stops that.
- `UCODE_OPEN=0` stops it opening a finished page in your browser. `UCODE_THINK=0` turns off asking the AI to think.
- `UCODE_CONTEXT=32k` sets the AI's memory size, when ucode cannot find it out.
- `UCODE_TRACE=1` writes the time of every AI call and tool to `~/.ucode/trace.jsonl`.

A project's own `.env` cannot change ucode's settings.

## Development

```bash
git clone https://github.com/omdixit23/ucode-agent
cd ucode-agent
npm install
npm link      # makes `ucode` run this copy
npm test      # no network needed
```

The agent is in `src/core/loop.js`, everything about AI services in `src/core/provider.js`, the tools in `src/tools/` and the screen in
`src/ui/`. `test/evals/race.js` gives ucode and other agents the same 24 jobs on the same AI and checks the results; its scores,
lost ones included, are in `test/evals/results/`.

Had the old `ucode-agent` package? Remove it first (`npm rm -g ucode-agent`); both install the `ucode` command.

## Licence

ucode is free software under the **GNU AGPL v3** ([LICENSE](LICENSE)) with
three additional terms ([NOTICE](NOTICE)): every copy and every changed version
keeps the credit "made and tested by om dixit" on screen, a changed version is
marked as changed, and the ucode name and logo stay ucode's.

| What | Licence |
| --- | --- |
| ucode's code | AGPL-3.0-only, with the terms in [NOTICE](NOTICE) |
| `templates/` and `skills/` — what goes into the apps you build | [MIT No Attribution](templates/LICENSE) — the apps are yours, no credit needed |
| The documentation | [CC BY 4.0](LICENSE-DOCS) |
| Code adapted from other projects | its own — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) |
| Releases up to 1.66.0 | MIT OR Apache-2.0, unchanged |

Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).
