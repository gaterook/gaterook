// The development home of ui/scripts/dev.mjs: the folder the core of one run of the loop keeps its data in.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** The file that marks a folder as a development home made here: only such a folder is ever cleared. */
export const DEV_HOME_MARKER = '.gaterook-dev-home';

/**
 * Gets the home of this run ready. Without `keep` it starts empty, and a folder is cleared only when this script may
 * call it its own: the default home (`ui/target/dev-home`, also one made before the marker existed), a folder that
 * holds the marker of an earlier run, or one that is empty or new. `--home` can name a real GateRook home by mistake:
 * any other folder is refused and left as it is. With `keep` the folder is used as found, and one that was not made
 * here is not marked either, so no later run takes it for a development home.
 */
export function prepareHome({ home, keep, defaultHome }) {
  if (existsSync(home) && !statSync(home).isDirectory()) {
    throw new Error(`${home} is not a folder: --home names the folder of the development home`);
  }
  const marker = join(home, DEV_HOME_MARKER);
  const own = resolve(home) === resolve(defaultHome) || existsSync(marker) || !existsSync(home)
    || readdirSync(home).length === 0;
  if (!keep) {
    if (!own) {
      throw new Error(`refusing to clear ${home}: it isn't a development home (no ${DEV_HOME_MARKER} in it). `
        + 'Name an empty or new folder, or add --keep to use the folder as it is.');
    }
    rmSync(home, { recursive: true, force: true });
  }
  mkdirSync(home, { recursive: true });
  if (own) writeFileSync(marker, 'Made by ui/scripts/dev.mjs; cleared at the start of every run without --keep.\n');
}
