import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { windowSources } from '../scripts/build-native-window.mjs';
import { sendWindowInput } from '../src/main/run-window.ts';

test('macOS setup, single-window selection, screenshots and authorized input protocol',
  { skip: process.platform !== 'darwin' || process.env.GATEROOK_TEST_NATIVE !== '1' && 'compiles Swift: npm run test:native' }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'gaterook-permissions-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const desktop = fileURLToPath(new URL('../', import.meta.url));
    const binary = join(dir, 'check');
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    execFileSync('/usr/bin/xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library', '-target', arch + '-apple-macos12.0',
      '-D', 'GATEROOK_WINDOW_TEST', ...windowSources.map(file => join('native', file)), 'test/fixtures/computer-use.swift',
      'test/fixtures/window-input-tests.swift', '-o', binary], { cwd: desktop });
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'org.example.Editor', '--timestamp=none', binary]);
    execFileSync(binary, [], { timeout: 10000 });
    let reviews = 0;
    const insert = (approve) => sendWindowInput(binary, 'e'.repeat(64), 'dr_123456789abc', 'a'.repeat(64),
      { action: 'type_text', text: 'Résumé 💡' }, new AbortController().signal, Date.now() + 10_000, async () => {
        reviews++;
        if (!approve) throw new Error('STALE');
      });
    await insert(true);
    await assert.rejects(insert(false), { code: 'cancelled' });
    assert.equal(reviews, 2);
  });
