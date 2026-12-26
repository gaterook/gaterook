import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Requires a graphical session. Run with GATEROOK_TEST_CLICKS=1.
test(
  'a second copy takes the clicks of an agent while its window has no keyboard',
  { skip: process.env.GATEROOK_TEST_CLICKS !== '1' || process.platform !== 'darwin', timeout: 30000 },
  async (t) => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    mkdirSync(join(root, 'ai'), { recursive: true });
    const home = mkdtempSync(join(root, 'ai/second-copy-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    await build({
      entryPoints: ['preload', 'second-copy'].map((name) => join(root, 'desktop/src/workspace', name + '.ts')),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
      outdir: home,
      outExtension: { '.js': '.cjs' },
    });
    const { default: electron } = await import('electron');
    execFileSync(electron, [join(root, 'desktop/test/fixtures/second-copy.cjs')], {
      env: { HOME: home, CFFIXED_USER_HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      timeout: 18000,
      stdio: 'inherit',
    });
  },
);
