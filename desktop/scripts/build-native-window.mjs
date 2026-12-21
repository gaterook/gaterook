import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const windowSources = [
  'window-macos.swift', 'window-app.swift', 'window-buttons.swift', 'window-caller.swift',
  'computer-permissions.swift', 'screen-capture.swift', 'window-input.swift', 'window-input-review.swift',
];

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
    ...windowSources.map(s => join(root, 'native', s)), '-o', target],
  { stdio: 'inherit' });
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'ai.msrv.gaterook.window',
    '--timestamp=none', target], { stdio: 'inherit' });
}

/**
 * The helper that reads a browser's Safe Storage password for a cookie import (browser-key-macos.swift): an identity
 * of its own, so that the person's "Always Allow" for a browser's item trusts this helper only.
 */
export function buildNativeBrowserKey({ root, dist }) {
  if (process.platform !== 'darwin') return;
  const arch = { arm64: 'arm64', x64: 'x86_64' }[process.arch];
  if (!arch) throw new Error('Browser sign-in import supports arm64 and x64 Macs.');
  mkdirSync(join(dist, 'native'), { recursive: true });
  const target = join(dist, 'native', 'gaterook-browser-key');
  execFileSync('/usr/bin/xcrun', ['swiftc', '-swift-version', '5', '-O', '-target', arch + '-apple-macos12.0',
    '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker',
    join(root, 'native', 'BrowserKeyInfo.plist'), join(root, 'native', 'browser-key-macos.swift'), '-o', target],
  { stdio: 'inherit' });
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'ai.msrv.gaterook.browser-key',
    '--timestamp=none', target], { stdio: 'inherit' });
}
