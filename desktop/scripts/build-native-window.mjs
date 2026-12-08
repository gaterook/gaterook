import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** Separate from the unlock binary so window access and key-store access keep distinct code identities. */
export function buildNativeWindow({ root, dist, release }) {
  if (process.platform !== 'darwin') return;
  const arch = { arm64: 'arm64', x64: 'x86_64' }[process.arch];
  if (!arch) throw new Error('Window management supports arm64 and x64 Macs.');
  mkdirSync(join(dist, 'native'), { recursive: true });
  const target = join(dist, 'native', 'gaterook-window');
  execFileSync('/usr/bin/xcrun', ['swiftc', '-swift-version', '5', '-O', '-target', arch + '-apple-macos12.0',
    '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker',
    join(root, 'native', 'WindowInfo.plist'), ...(release ? [] : ['-D', 'GATEROOK_WINDOW_DEV']),
    ...['window-macos.swift', 'window-buttons.swift', 'window-caller.swift'].map(s => join(root, 'native', s)), '-o', target],
  { stdio: 'inherit' });
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'ai.msrv.gaterook.window',
    '--timestamp=none', target], { stdio: 'inherit' });
}
