import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { windowSources } from '../scripts/build-native-window.mjs';

test('macOS setup, live app grants, single-window selection and bounded screenshot encoding',
  { skip: process.platform !== 'darwin' }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'gaterook-permissions-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const desktop = fileURLToPath(new URL('../', import.meta.url));
    const binary = join(dir, 'check');
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    execFileSync('/usr/bin/xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library', '-target', arch + '-apple-macos12.0',
      '-D', 'GATEROOK_WINDOW_TEST', ...windowSources.map(file => join('native', file)), 'test/fixtures/computer-use.swift',
      '-o', binary], { cwd: desktop });
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'org.example.Editor', '--timestamp=none', binary]);
    execFileSync(binary, [], { timeout: 10000 });
  });
