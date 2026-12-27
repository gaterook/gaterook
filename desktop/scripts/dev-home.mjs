// The folders of a development copy. Copies that run at the same time need a profile each.
import { mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Holds `dist` with the build and `.dev` with the signed runtime and the usual profile. The copy for tests has all of
 * that apart, so its next build changes nothing under a GateRook that runs beside it.
 */
export const devFolder = test => fileURLToPath(new URL(test ? '../.dev/test/' : '../', import.meta.url));

/** What a development build keeps in its profile, and what Finder adds. */
const OWN = new Set(['electron', 'profile.key', 'workspace', '.DS_Store']);

/** Creates the folder if it is new. A folder that holds something else, such as data of GateRook 2, stays as it is. */
export function prepareDevHome(path) {
  const home = resolve(path);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const other = readdirSync(home).find(name => !OWN.has(name));
  if (other) throw new Error(`${home} is no profile of a development build, because it holds ${other}. Name a new folder.`);
  return realpathSync(home);
}
