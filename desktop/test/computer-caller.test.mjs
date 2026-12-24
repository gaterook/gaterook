import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildNativeWindow } from '../scripts/build-native-window.mjs';

test('a program other than GateRook gets nothing from the packaged helper',
  { skip: process.platform !== 'darwin' || process.env.GATEROOK_TEST_NATIVE !== '1' && 'compiles Swift: npm run test:native' }, async t => {
    const dist = await mkdtemp(join(tmpdir(), 'gaterook-computer-caller-'));
    t.after(() => rm(dist, { recursive: true, force: true }));
    buildNativeWindow({ root: fileURLToPath(new URL('../', import.meta.url)), dist, release: true });
    for (const command of ['--serve', '--permissions', '--review', '--anything']) {
      const denied = spawnSync(join(dist, 'native', 'gaterook-window'), [command, String(process.pid)], {
        input: JSON.stringify({ id: 1, op: 'apps' }) + '\n', encoding: 'utf8', timeout: 5000,
      });
      assert.ifError(denied.error);
      assert.equal(denied.status, 7, command);
      assert.equal(denied.stdout, '', command);
    }
  });
