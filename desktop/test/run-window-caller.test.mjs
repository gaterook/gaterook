import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildNativeWindow } from '../scripts/build-native-window.mjs';

test('a process outside GateRook cannot request Accessibility access through the packaged helper',
  { skip: process.platform !== 'darwin' }, async t => {
    const dist = await mkdtemp(join(tmpdir(), 'gaterook-window-caller-'));
    t.after(() => rm(dist, { recursive: true, force: true }));
    buildNativeWindow({ root: fileURLToPath(new URL('../', import.meta.url)), dist, release: true });
    const result = spawnSync(join(dist, 'native', 'gaterook-window'), ['dr_123456789abc', 'press_button', String(process.pid)], {
      input: JSON.stringify({ button: 'Save', expiresAtMs: Date.now() + 30_000 }), encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 7);
    assert.equal(result.stdout, '');
  });
