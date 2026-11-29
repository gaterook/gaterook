import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildNativeUnlock } from './build-native-unlock.mjs';

test('the Windows unlock helper rejects invalid requests under AddressSanitizer', (t) => {
  assert.ok(process.platform === 'win32' && process.arch === 'x64',
    'Run this check in an x64 Visual Studio Developer Command Prompt on Windows.');

  // Give the instrumented build its own source tree, compiler cache and output directory.
  const root = mkdtempSync(join(tmpdir(), 'gaterook-unlock-asan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'native'));
  copyFileSync(new URL('../native/unlock-windows.cpp', import.meta.url), join(root, 'native', 'unlock-windows.cpp'));
  // CL prepends compiler options before the builder's /link arguments. This is a dedicated test process.
  process.env.CL = '/fsanitize=address /Z7';
  const helper = buildNativeUnlock({ root });
  const imports = execFileSync('dumpbin.exe', ['/nologo', '/dependents', helper], { encoding: 'utf8' });
  assert.match(imports, /clang_rt\.asan_dynamic-x86_64\.dll/i, 'the test binary must load the ASan runtime');

  const inputs = [
    ['empty input', ''],
    ['empty object', '{}'],
    ['unknown operation', JSON.stringify({ operation: 'unrecognized' })],
  ];
  for (const size of [4095, 4096, 4097]) {
    inputs.push([`request of ${size} bytes`, '{}'.padEnd(size)]);
  }
  for (const length of [0, 1, 127, 128, 129]) {
    // An empty challenge causes rejection before any Windows Hello key operation.
    inputs.push([`account of ${length} characters`, JSON.stringify({
      operation: 'hello-key-sign', account: 'a'.repeat(length), challenge: '',
    })]);
  }
  for (const handle of ['', '0', '-1', 'not-a-handle', '18446744073709551616']) {
    // None of these values identifies a window or allows the password dialog to open.
    inputs.push([`window handle ${JSON.stringify(handle)}`, JSON.stringify({
      operation: 'verify-password', windowHandle: handle,
    })]);
  }

  for (const [description, input] of inputs) {
    const result = spawnSync(helper, [], { input, encoding: 'utf8', timeout: 10_000, windowsHide: true });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${description}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /AddressSanitizer/i, description);
    assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: 'invalid-request' }, description);
  }
});
