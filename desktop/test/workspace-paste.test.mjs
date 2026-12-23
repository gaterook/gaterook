import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Requires a graphical session of its own, because it replaces what is on the clipboard.
// Run with GATEROOK_TEST_CLIPBOARD=1, for example in a container with a virtual display.
test(
  'isolated preload passes the files of a genuine paste on exactly once',
  { skip: process.env.GATEROOK_TEST_CLIPBOARD !== '1', timeout: 60000 },
  async (t) => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    mkdirSync(join(root, 'ai'), { recursive: true });
    const home = mkdtempSync(join(root, 'ai/workspace-paste-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    await build({
      entryPoints: [join(root, 'desktop/src/workspace/preload.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
      outfile: join(home, 'preload.cjs'),
    });
    const { default: electron } = await import('electron');
    const { PATH, DISPLAY, XAUTHORITY } = process.env;
    const display = { ...(DISPLAY && { DISPLAY }), ...(XAUTHORITY && { XAUTHORITY }) };
    execFileSync(electron, [join(root, 'desktop/test/fixtures/workspace-paste.cjs')], {
      env: { HOME: home, CFFIXED_USER_HOME: home, TMPDIR: home, PATH, ...display },
      timeout: 50000,
      stdio: 'inherit',
    });
  },
);
