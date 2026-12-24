/**
 * env.js — imported before anything else, so ucode's own files load with a
 * clean home: a developer's real ~/.ucode (their server, their key) must not
 * change what the tests see, and no test may write there.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(os.tmpdir(), 'ucode-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.UCODE_SNAPSHOTS = '0';
process.env.UCODE_LESSONS = '0';
process.env.UCODE_RPM = '0';
for (const k of Object.keys(process.env)) {
  if (/^UCODE_(BASE_URL|API_KEY|MODEL|PROVIDER|KEY_\w+|OWNER)$/.test(k)) delete process.env[k];
}
process.on('exit', () => { try { rmSync(home, { recursive: true, force: true }); } catch { /* temp */ } });

/** The agent's source: loop.js and the files split out of it. */
export const agentSource = () => readdirSync('src/core')
  .filter((f) => /^(loop|prompt|thin|agent-\w+)\.js$/.test(f))
  .map((f) => readFileSync(path.join('src/core', f), 'utf8')).join('\n');
