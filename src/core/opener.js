// SPDX-License-Identifier: AGPL-3.0-only - ucode, made and tested by om dixit. Additional terms: see NOTICE.
/**
 * opener.js — showing a finished page or a running server in the user's own
 * browser.
 *
 * Kept apart from the loop because it is the one place ucode starts a program
 * on a path the model chose, and that deserves to be read on its own.
 */

import path from 'node:path';
import { spawn } from 'node:child_process';

/** Is this a web address rather than a file on disk? */
const isWeb = (target) => /^https?:\/\//.test(target);

/**
 * A web address as the address it really is. Parsing it makes spaces and quotes
 * into %20 and %22, and a page address that is not an address at all (a
 * newline, a stray quote) is refused rather than handed to anything.
 */
export function cleanUrl(target) {
  try {
    // The parser quietly drops a newline or tab; one in an address is not an address.
    if (/[\u0000-\u001f]/.test(String(target))) return null;
    const url = new URL(String(target));
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Only pages inside the project are opened. A folder name comes from the
 * model, and a UNC path (\\host\share) would have explorer reach out to
 * another machine.
 */
export function insideRoot(target, root) {
  const rel = path.relative(root, target);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Open a URL or a page inside `root`. Returns whether an opener was started.
 *
 * Nothing goes through cmd: an & in a folder name or in a web address would be
 * a second command to it (`start http://a/?x=1&calc` ran calc). A file goes to
 * explorer, an address to the system's web handler, each as its own argument.
 */
export function openInBrowser(target, { root }) {
  const web = isWeb(target);
  const url = web ? cleanUrl(target) : null;
  if (web ? !url : !insideRoot(target, root)) return false;
  const [cmd, args] = process.platform === 'win32'
    ? (web ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] : ['explorer.exe', [target]])
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [web ? url : target]];
  try {
    // A missing opener (no xdg-open) fails later, as an event; unheard, it would crash ucode.
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
    return true;
  } catch {
    return false; // no browser to open — the link is in the answer
  }
}
