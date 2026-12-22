import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildNativeWindow } from '../scripts/build-native-window.mjs';

test('a process outside GateRook cannot enumerate apps, request access or use the packaged helper',
  { skip: process.platform !== 'darwin' || process.env.GATEROOK_TEST_NATIVE !== '1' && 'compiles Swift: npm run test:native' }, async t => {
    const dist = await mkdtemp(join(tmpdir(), 'gaterook-window-caller-'));
    t.after(() => rm(dist, { recursive: true, force: true }));
    buildNativeWindow({ root: fileURLToPath(new URL('../', import.meta.url)), dist, release: true });
    const result = spawnSync(join(dist, 'native', 'gaterook-window'), ['dr_123456789abc', 'press_button', String(process.pid)], {
      input: JSON.stringify({ instance: 'a'.repeat(64), button: 'Save', expiresAtMs: Date.now() + 30_000 }),
      encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 7);
    assert.equal(result.stdout, '');
    for (const args of [['--apps'], ['--enable'], ['--review'], ['--permissions'], ['--screen-access'], ['--control-access'], ['--task-control'],
      ['--task-screen'], ['dr_123456789abc', 'select_window'], ['dr_123456789abc', 'screenshot'],
      ['dr_123456789abc', 'click'], ['dr_123456789abc', 'type_text']]) {
      const denied = spawnSync(join(dist, 'native', 'gaterook-window'), [...args, String(process.pid)], {
        input: JSON.stringify({ instance: 'a'.repeat(64), expiresAtMs: Date.now() + 30_000 }), encoding: 'utf8', timeout: 5000,
      });
      assert.ifError(denied.error);
      assert.equal(denied.status, 7);
      assert.equal(denied.stdout, '');
    }
  });
