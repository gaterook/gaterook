import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { windowSources } from '../scripts/build-native-window.mjs';
import { ComputerHelper } from '../src/main/computer-helper.ts';

test('the helper keeps to the levels of apps and speaks the format of the desktop',
  { skip: process.platform !== 'darwin' || process.env.GATEROOK_TEST_NATIVE !== '1' && 'compiles Swift: npm run test:native' }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'gaterook-computer-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const desktop = fileURLToPath(new URL('../', import.meta.url));
    const binary = join(dir, 'check');
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    execFileSync('/usr/bin/xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library', '-target', arch + '-apple-macos12.0',
      '-D', 'GATEROOK_WINDOW_TEST', ...windowSources.map(file => join('native', file)), 'test/fixtures/computer-checks.swift', '-o', binary],
    { cwd: desktop, stdio: 'inherit' });
    execFileSync(binary, [], { timeout: 20_000, stdio: 'inherit' });

    // The same program answers the desktop. Every request here ends before an app would notice it.
    const helper = new ComputerHelper(binary, () => assert.fail('nothing happens in a window'));
    t.after(() => helper.stop());
    const permissions = await helper.call('permissions');
    assert.deepEqual(Object.keys(permissions).sort(), ['control', 'id', 'screen']);
    const { found } = await helper.call('resolve', { names: ['TextEdit', 'com.apple.Terminal', 'Passwords', '/Applications/None.app', 'No such app 42'] });
    const [editor, terminal, passwords, none, unknown] = found;
    assert.deepEqual([editor.app.bundleId, editor.app.level, editor.app.signed, editor.closed], ['com.apple.TextEdit', 'full', true, false]);
    assert.match(editor.app.key, /^[0-9a-f]{64}$/);
    assert.deepEqual([terminal.app.level, terminal.app.kind], ['click', 'commands']);
    assert.deepEqual([passwords.app, passwords.closed], [null, true]);
    assert.deepEqual([none.app, none.closed, unknown.app, unknown.closed], [null, false, null, false]);
    assert((await helper.call('apps')).names.every(name => typeof name === 'string' && name));

    // An app that has another signer than the allowed one is not running as far as the helper is concerned.
    const app = { ...editor.app, key: '0'.repeat(64) };
    await assert.rejects(helper.call('windows', { app }), { code: 'gone' });
    await assert.rejects(helper.call('launch', { app }), { code: 'gone' });
    for (const [op, level, rest] of [['click', 'view'], ['type', 'click', { text: 'a' }], ['click', 'click', { right: true }], ['menu', 'click'], ['drag', 'click']])
      await assert.rejects(helper.call(op, { app: { ...app, level }, ...rest }), { code: 'level' }, op);
    await assert.rejects(helper.call('click'), { code: 'level' });

    const abort = new AbortController();
    const waiting = helper.call('resolve', { names: ['TextEdit'] }, abort.signal);
    abort.abort('The developer stopped it.');
    await assert.rejects(waiting, { code: 'cancelled', message: 'The developer stopped it.' });
    assert.equal((await helper.call('permissions')).control, permissions.control);
  });
