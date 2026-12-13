// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * plugins.js — opencode-style plugins.
 *
 * A plugin is an ES module in ~/.ucode/plugins or <project>/.ucode/plugins (or
 * named under "plugin" in settings.json). Its default export is an async
 * function given { cwd, directory } that returns any of:
 *   tool: { name: { description, parameters, execute(args, ctx) } }
 *   'tool.execute.before': (input, output) => {}   output.args can be changed
 *   'tool.execute.after':  (input, output) => {}   output.content can be changed
 * The project's plugins load only once the user trusts the folder.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

/** The .js/.mjs files in a plugins folder, plus named ones from settings. */
export async function pluginFiles(dir, named = []) {
  const own = (await fs.readdir(dir).catch(() => [])).filter((f) => /\.m?js$/.test(f)).map((f) => path.join(dir, f));
  const require = createRequire(path.join(dir, 'x.js'));
  // A name that is not installed must not take the others down: its path
  // fails to load and is reported like any broken plugin.
  const find = (n) => { try { return require.resolve(n); } catch { return path.join(dir, 'node_modules', n); } };
  const extra = named.map((n) => (/^[.~/\\]|^[a-z]:/i.test(n) ? path.resolve(dir, '..', n) : find(n)));
  return [...own, ...extra];
}

/** Load plugins; one that fails is reported, never fatal. */
export async function loadPlugins(files, cwd, into = { tools: [], before: [], after: [], problems: [] }) {
  for (const file of files) {
    try {
      const mod = await import(pathToFileURL(file).href);
      const init = mod.default ?? Object.values(mod).find((v) => typeof v === 'function');
      const hooks = (await init?.({ cwd, directory: cwd })) ?? {};
      for (const [name, t] of Object.entries(hooks.tool ?? {})) {
        into.tools.push({
          name, description: String(t.description ?? name),
          parameters: t.parameters ?? t.args ?? { type: 'object', properties: {} },
          execute: t.execute,
        });
      }
      if (hooks['tool.execute.before']) into.before.push(hooks['tool.execute.before']);
      if (hooks['tool.execute.after']) into.after.push(hooks['tool.execute.after']);
    } catch (err) {
      into.problems.push(`${file}: ${err.message}`);
    }
  }
  return into;
}
