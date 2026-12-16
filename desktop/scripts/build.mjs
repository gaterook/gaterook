#!/usr/bin/env node
// Bundles main and preload with esbuild into desktop/dist (ARCHITECTURE.md §7.1):
//   dist/main.cjs               main process: our code, @gaterook/broker and electron-updater in one file (`electron`
//                               stays external), so the installer packs no node_modules at all
//   dist/preload.cjs            the sandboxed preload: requires `electron` only
//   dist/transport-preload.cjs  the preload of the hidden transport page of team sessions: requires `electron` only
//   dist/run-storage-preload.cjs the preload of a task run browser's pages (imported Local Storage): `electron` only
//   dist/transport.js           that page's script: the browser's WebRTC, no imports at all
//
//   node scripts/build.mjs             development build: dev-only switches, variables and the smoke are in
//   node scripts/build.mjs --release   release build: __GW_DEV_BUILD__ is false and every dev-only branch is dropped
//
// Type checking is `npm run typecheck` (tsc --noEmit); esbuild only strips types.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildNativeUnlock } from './build-native-unlock.mjs';
import { buildNativeBrowserKey, buildNativeWindow } from './build-native-window.mjs';
import { syncVersions } from '../../scripts/sync-version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
syncVersions(join(root, '..'));
const release = process.argv.includes('--release');
const dist = join(root, 'dist');
rmSync(dist, { recursive: true, force: true });

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  external: ['electron'],
  define: { __GW_DEV_BUILD__: release ? 'false' : 'true' },
  // Folds `if (DEV_BUILD …)` away in a release, so its bundle has no development code paths.
  minifySyntax: release,
  sourcemap: release ? false : 'linked',
  legalComments: 'none',
  logLevel: 'warning',
  absWorkingDir: root,
};

await build({ ...common, entryPoints: ['src/main/main.ts'], outfile: join(dist, 'main.cjs') });
await build({ ...common, entryPoints: ['src/preload/preload.ts'], outfile: join(dist, 'preload.cjs') });
await build({ ...common, entryPoints: ['src/preload/transport-preload.ts'], outfile: join(dist, 'transport-preload.cjs') });
await build({ ...common, entryPoints: ['src/preload/run-storage.ts'], outfile: join(dist, 'run-storage-preload.cjs') });
// A page script, not Node code: one self-contained file for Electron's own Chromium.
await build({ ...common, platform: 'browser', format: 'iife', target: 'chrome140', external: [],
  entryPoints: ['src/transport/renderer.ts'], outfile: join(dist, 'transport.js') });
buildNativeUnlock({ root, dist });
buildNativeWindow({ root, dist, release });
buildNativeBrowserKey({ root, dist });

// Runtime and installer icons consume the versioned application assets without redrawing the artwork.
mkdirSync(join(dist, 'icons'), { recursive: true });
for (const name of ['gaterook-icon.png', 'gaterook-mark-mono.png', 'gaterook-icon-macos.png']) {
  copyFileSync(join(root, '..', 'assets', 'gaterook', name), join(dist, 'icons', name));
}

// The preloads run sandboxed: only `electron` can be required there. The transport page's script requires nothing.
for (const [name, allowed] of [['preload.cjs', ['electron']], ['transport-preload.cjs', ['electron']],
  ['run-storage-preload.cjs', ['electron']], ['transport.js', []]]) {
  const text = readFileSync(join(dist, name), 'utf8');
  const required = [...text.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]);
  if (required.some((r) => !allowed.includes(r))) {
    console.error(`${name} requires ${required.join(', ')}: ${allowed.length ? 'only electron is' : 'nothing is'} available there`);
    process.exit(1);
  }
}
if (release) {
  const main = readFileSync(join(dist, 'main.cjs'), 'utf8');
  // The smoke runner, macOS launcher and no-sandbox opt-out exist only in development bundles. The development
  // variables of layout.ts stay, but a release never reads them (resolveLayout's `dev` is false there).
  for (const marker of ['gw-smoke-runner', 'GW_DEV_ALLOW_NO_SANDBOX', 'GW_DEV_LAUNCH_']) {
    if (main.includes(marker)) {
      console.error(`the release bundle still contains ${marker}: development code wasn't dropped`);
      process.exit(1);
    }
  }
}
console.log(`desktop: ${release ? 'release' : 'development'} build in ${dist}`);
