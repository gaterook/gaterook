import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('macOS starts the exact app via Launch Services and keeps the development console and stop action',
  { skip: process.platform !== 'darwin', timeout: 20000 }, async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gw-launch-')));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const contents = join(dir, 'GateRook Test.app', 'Contents');
    mkdirSync(join(contents, 'MacOS'), { recursive: true });
    const executable = join(contents, 'MacOS', 'Electron');
    // An isolated background app. Never touch the user's permissions or launch their installed GateRook.
    copyFileSync('/bin/sh', executable);
    writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
      <plist version="1.0"><dict>
        <key>CFBundleIdentifier</key><string>com.example.gaterook.test.${process.pid}</string>
        <key>CFBundleExecutable</key><string>Electron</string>
        <key>CFBundlePackageType</key><string>APPL</string>
        <key>LSBackgroundOnly</key><true/>
      </dict></plist>`);
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', join(contents, '..')], { stdio: 'pipe' });
    const script = join(dir, 'desktop entry.sh');
    writeFileSync(script, `echo "parent=$PPID"
echo "home=$GW_HOME arg=$1 cwd=$GW_DEV_LAUNCH_CWD" >&2
if [ "$PPID" != 1 ]; then exit 1; fi
read -t 8 stop && echo "stopped=$stop"
if [ -n "$GW_DEV_LAUNCH_DIR" ]; then printf 3 > "$GW_DEV_LAUNCH_DIR/exit-code"; fi
exit 3
`);
    const entry = new URL('../scripts/dev-launch.mjs', import.meta.url);
    const launch = `import { launchDevRuntime } from ${JSON.stringify(entry.href)};
      launchDevRuntime(process.argv[1], process.argv.slice(2), process.env);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', launch, executable, script, 'two words'], {
      cwd: dir, env: { ...process.env, GW_HOME: join(dir, 'my home') }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    child.stdout.on('data', data => {
      stdout += data;
      if (stdout.includes('parent=1\n') && !child.killed) child.kill('SIGTERM');
    });
    const exit = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.match(stdout, /^parent=1\n/, stderr);
    assert.equal(exit, 3, 'Preserve the app exit code through the open process.');
    assert.ok(stderr.includes(`home=${dir}/my home arg=two words cwd=${dir}`), stderr);
    assert.match(stdout, /stopped=quit/);
  });
