// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * mcpcli.js — `ucode mcp add | list | remove`, the way to connect a server
 * without editing JSON by hand. Servers go in ~/.ucode/mcp.json (every
 * project) unless --project puts them in this folder's .ucode/mcp.json.
 *
 *   ucode mcp add context7 npx -y @upstash/context7-mcp
 *   ucode mcp add github --url https://api.githubcopilot.com/mcp/ --header "Authorization=Bearer ${GITHUB_TOKEN}"
 *   ucode mcp login <name> | logout <name>   sign in to a remote server that asks for it (opens your browser)
 */

import { USER_MCP, projectMcpFile, readServers, addServer, removeServer, loginServer, McpHub, serverUrl, signedIn } from './mcp.js';
import { logout } from './mcpauth.js';
import { brokenFile } from './settings.js';

export async function mcpCommand(argv, { cwd = process.cwd(), say = (t) => process.stdout.write(`${t}\n`), open } = {}) {
  const project = argv.includes('--project');
  const args = argv.filter((a) => a !== '--project');
  const file = project ? projectMcpFile(cwd) : USER_MCP;
  const [action, name, ...rest] = args;

  if (action === 'add') {
    if (!name || !rest.length) return 'usage: ucode mcp add <name> <command> [args...]   or   ucode mcp add <name> --url <url>';
    let spec;
    if (rest[0] === '--url') {
      const headers = {};
      for (let i = 2; i < rest.length; i++) {
        if (rest[i] === '--header' && rest[i + 1]?.includes('=')) {
          const [k, ...v] = rest[++i].split('=');
          headers[k] = v.join('=');
        }
      }
      spec = { url: rest[1], ...(Object.keys(headers).length ? { headers } : {}) };
    } else {
      spec = { command: rest[0], args: rest.slice(1) };
    }
    await addServer(file, name, spec);
    // Try it now, so a typo shows up here rather than mid-build.
    const hub = new McpHub();
    const [status] = await hub.start([{ name, ...spec, project }], { cwd });
    hub.close();
    return status.ok
      ? `added ${name} to ${file} — ${status.tools} tools, ready next time you start ucode`
      : `added ${name} to ${file}, but it did not start: ${status.error}`;
  }

  if (action === 'remove' || action === 'rm') {
    if (!name) return 'usage: ucode mcp remove <name>';
    return (await removeServer(file, name)) ? `removed ${name}` : `no server called ${name} in ${file}`;
  }

  if (action === 'login' || action === 'logout') {
    if (!name) return `usage: ucode mcp ${action} <name>`;
    const spec = (await readServers(USER_MCP)).find((s) => s.name === name);
    if (!spec) {
      const inProject = (await readServers(projectMcpFile(cwd))).some((s) => s.name === name);
      return inProject
        ? `${name} comes from this project, so ucode asks you first: start ucode in this folder, say yes to the project's add-ons, then type /mcp ${action} ${name}`
        : `no server called ${name} in ${USER_MCP}. ucode mcp list shows the names`;
    }
    if (!spec.url) return `${name} runs on this computer, so there is no sign-in for it`;
    if (action === 'logout') return (await logout(serverUrl(spec))) ? `signed out of ${name}` : `you were not signed in to ${name}`;
    try {
      const { issuer } = await loginServer(spec, { say: (t) => say(`  ${t}`), ...(open ? { open } : {}) });
      // Prove it: connect with the new token.
      const hub = new McpHub();
      const [status] = await hub.start([spec], { cwd });
      hub.close();
      return status.ok ? `signed in to ${name} (${new URL(issuer).host}) — ${status.tools} tools` : `signed in, but ${name} did not start: ${status.error}`;
    } catch (err) {
      throw new Error(`could not sign in to ${name}: ${err.message}`); // a failed sign-in is a failed command: exit 1
    }
  }

  const [mine, here] = await Promise.all([readServers(USER_MCP), readServers(projectMcpFile(cwd))]);
  const line = (s, where, on) => `  ${s.name.padEnd(16)} ${where.padEnd(8)} ${s.url ?? [s.command, ...(s.args ?? [])].join(' ')}${on ? '  (signed in)' : ''}`;
  const on = async (s) => Boolean(s.url && await signedIn(serverUrl(s)).catch(() => null));
  const rows = [
    ...await Promise.all(mine.map(async (s) => line(s, 'yours', await on(s)))),
    ...await Promise.all(here.map(async (s) => line(s, 'project', await on(s)))),
  ];
  // A file ucode cannot read is said, not shown as "no servers": its servers are not gone.
  const broken = [USER_MCP, projectMcpFile(cwd)].map(brokenFile).filter(Boolean);
  if (broken.length) rows.push(...broken.map((b) => `  ${b}`));
  return rows.length ? rows.join('\n') : 'no MCP servers yet — ucode mcp add <name> <command> [args...]';
}
