// Build the desktop app into desktop/dist/workspace: the Go core, the Electron bundles, the built UI and the macOS helpers.
// With --test it goes to desktop/.dev/test/dist, for the copy that runs beside a GateRook at work.
import { build } from 'esbuild';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { devFolder } from '../desktop/scripts/dev-home.mjs';
import { prepareComputerCopy } from '../desktop/scripts/dev-runtime.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const { test, computer } = parseArgs({ options: { test: { type: 'boolean' }, computer: { type: 'boolean' } } }).values;
if (computer && process.platform !== 'darwin') throw new Error('Computer control needs macOS.');
const copy = computer ? randomBytes(8).toString('hex') : '';
let folder = devFolder(test);
if (copy) {
  const copies = join(devFolder(true), 'copies');
  mkdirSync(copies, { recursive: true });
  folder = join(copies, copy);
  mkdirSync(folder, { mode: 0o700 });
}
const dist = join(folder, 'dist');
const out = join(dist, 'workspace');
mkdirSync(out, { recursive: true });
const exe = join(out, process.platform === 'win32' ? 'gaterook-core.exe' : 'gaterook-core');
execFileSync('go', ['build', '-trimpath', '-o', exe, './cmd/gaterook-core'], {
  cwd: join(root, 'backend'),
  stdio: 'inherit',
});
writeFileSync(join(out, 'core.sha256'), createHash('sha256').update(readFileSync(exe)).digest('hex'));
// A development window shows which commit it runs. Without Git, for example in a source archive, it shows none.
const { stdout } = spawnSync('git', ['describe', '--always', '--dirty', '--abbrev=8', '--exclude=*'], { cwd: root, encoding: 'utf8' });
const revision = stdout?.trim() ?? '';
const define = { BUILD: JSON.stringify(revision), COMPUTER_COPY: JSON.stringify(copy) };
for (const entry of ['main', 'preload']) {
  await build({
    entryPoints: [join(root, 'desktop/src/workspace', entry + '.ts')],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    external: ['electron'],
    define,
    outfile: join(out, entry + '.cjs'),
  });
}
for (const subdir of ['ui', 'browser-extension']) rmSync(join(out, subdir), { recursive: true, force: true });
cpSync(join(root, 'desktop/browser-extension'), join(out, 'browser-extension'), { recursive: true });
cpSync(join(root, 'ui/dist/workspace/browser'), join(out, 'ui'), { recursive: true });
cpSync(join(root, 'assets/gaterook/gaterook-mark-mono.png'), join(out, 'menu-bar.png'));
import { buildNativeWindow, buildNativeBrowserKey } from '../desktop/scripts/build-native-window.mjs';
await build({
  entryPoints: [join(root, 'desktop/src/preload/run-storage.ts')],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['electron'],
  outfile: join(out, 'run-storage-preload.cjs'),
});
buildNativeWindow({ root: join(root, 'desktop'), dist, release: false });
buildNativeBrowserKey({ root: join(root, 'desktop'), dist });
if (copy) {
  const electron = createRequire(new URL('../desktop/package.json', import.meta.url))('electron');
  const bundle = prepareComputerCopy(electron, dist, copy);
  console.log(`GateRook Test · ${copy} · ${revision}\nUse this path for request and open in workspace_computer:\n${bundle}`);
}
