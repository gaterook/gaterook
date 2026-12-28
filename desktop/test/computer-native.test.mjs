import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { windowSources } from '../scripts/build-native-window.mjs';
import { prepareComputerCopy } from '../scripts/dev-runtime.mjs';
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
    // The core takes no answer without these.
    for (const { twin, own, choices } of found) assert.deepEqual([typeof twin, own, choices], ['boolean', false, []]);
    assert.equal(editor.app.copy, false);
    // It offers a second copy only of the app that it belongs to, and no app runs it here.
    const copy = { arguments: ['main.cjs'], environment: { GW_DEV_HOME: dir } };
    const apps = await helper.call('apps', { copy });
    assert(apps.names.every(name => typeof name === 'string' && name));
    assert.equal(apps.copy, undefined);
    assert.equal((await helper.call('resolve', { names: ['TextEdit'], copy })).found[0].app.key, editor.app.key);

    // A standalone copy opens without command line arguments. It has its own identity even beside other builds.
    const { default: electron } = await import('electron');
    const alias = join(dir, 'checkout');
    mkdirSync(join(dir, 'build'));
    symlinkSync('build', alias, 'dir');
    const dist = join(alias, 'dist');
    mkdirSync(join(dist, 'workspace'), { recursive: true });
    writeFileSync(join(dist, 'workspace/main.cjs'), 'require("electron").app.quit();');
    const bundle = prepareComputerCopy(electron, dist, 'abcdef0123456789');
    assert.equal(bundle, realpathSync.native(join(dir, 'build', 'GateRook Test.app')));
    const resources = join(bundle, 'Contents/Resources/app');
    assert.equal(JSON.parse(readFileSync(join(resources, 'package.json'))).main, 'workspace/main.cjs');
    const resolveBuild = async () => (await helper.call('resolve', { names: [bundle], copy })).found[0].app;
    const build = await resolveBuild();
    assert.equal(build?.bundleId, 'ai.msrv.gaterook.desktop.dev.test.abcdef0123456789');
    assert.deepEqual([build.path, build.signed, build.running, build.level], [bundle, false, false, 'full']);
    assert.equal((await resolveBuild()).key, build.key);
    writeFileSync(join(resources, 'workspace/main.cjs'), 'require("electron").app.exit();');
    assert.equal(await resolveBuild(), null, 'changed resources break the seal');
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', build.bundleId, bundle]);
    assert.notEqual((await resolveBuild()).key, build.key, 'a new seal needs new permission');
    await assert.rejects(helper.call('launch', { app: build, copy }), error => ['gone', 'locked'].includes(error.code));

    // An app that has another signer than the allowed one is not running as far as the helper is concerned. While the
    // screen is locked, it says that first.
    const app = { ...editor.app, key: '0'.repeat(64) };
    for (const op of ['windows', 'launch']) await assert.rejects(helper.call(op, { app }), error => ['gone', 'locked'].includes(error.code), op);
    for (const [op, level, rest] of [['click', 'view'], ['type', 'click', { text: 'a' }], ['click', 'click', { right: true }], ['menu', 'click'], ['drag', 'click']])
      await assert.rejects(helper.call(op, { app: { ...app, level }, ...rest }), { code: 'level' }, op);
    await assert.rejects(helper.call('click'), { code: 'level' });

    const abort = new AbortController();
    const waiting = helper.call('resolve', { names: ['TextEdit'] }, abort.signal);
    abort.abort('The developer stopped it.');
    await assert.rejects(waiting, { code: 'cancelled', message: 'The developer stopped it.' });
    assert.equal((await helper.call('permissions')).control, permissions.control);

    // It ends by itself with its input and when it is asked to, so that it can put back what it has set in other apps.
    for (const end of [child => child.stdin.end(), child => child.kill()]) {
      const child = spawn(binary, ['--serve'], { stdio: ['pipe', 'pipe', 'ignore'] });
      child.stdin.write('{"id":1,"op":"permissions"}\n');
      await once(child.stdout, 'data');
      const ended = once(child, 'exit');
      end(child);
      assert.deepEqual(await ended, [0, null]);
    }
  });
