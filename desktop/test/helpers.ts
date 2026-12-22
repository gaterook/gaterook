// Shared bits of the unit tests: throwaway folders.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A fresh folder (real path: macOS's /var is a symlink to /private/var), removed by the returned function. */
export function tempDir(name: string): { dir: string; remove: () => void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `gw-desktop-${name}-`)));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
