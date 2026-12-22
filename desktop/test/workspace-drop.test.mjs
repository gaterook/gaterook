import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Requires a graphical session. Run with GATEROOK_TEST_CLICKS=1. Its window stays hidden.
test(
  'isolated preload passes the paths of a genuine drop on exactly once',
  {
    skip: process.env.GATEROOK_TEST_CLICKS !== '1' || process.platform !== 'darwin',
    timeout: 30000,
  },
  async (t) => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    mkdirSync(join(root, 'ai'), { recursive: true });
    const home = mkdtempSync(join(root, 'ai/workspace-drop-'));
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
    execFileSync(electron, [join(root, 'desktop/test/fixtures/workspace-drop.cjs')], {
      env: { HOME: home, CFFIXED_USER_HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      timeout: 18000,
      stdio: 'inherit',
    });
  },
);
