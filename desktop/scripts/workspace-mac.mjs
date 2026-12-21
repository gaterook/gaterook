#!/usr/bin/env node
// Local Apple Silicon rehearsal only. No Developer ID, publication or user profile.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { extractFile } from '@electron/asar';
import { getCurrentFuseWire, FuseV1Options } from '@electron/fuses';
import { build as bundle } from 'esbuild';
import { load } from 'js-yaml';
import { REFUSED_EXIT_CODE } from '../src/main/switches.ts';
import { Core } from '../src/workspace/core.ts';
import afterPack from './after-pack.mjs';
import { readApplicationVersion, syncVersions } from '../../scripts/sync-version.mjs';

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const desktop = join(root, 'desktop');
const built = join(desktop, 'dist/workspace');
const id = 'ai.msrv.gaterook.desktop.dev.workspace';
const version = readApplicationVersion(root);
const entries = ['preload.cjs', 'run-storage-preload.cjs', 'ui'];
const binaries = ['gaterook-core', 'core.sha256'];
const helpers = ['transition/gaterook-export', 'transition/grai-import', 'transition/grai'];
const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const run = (exe, args) => execFileSync(exe, args, { stdio: 'inherit', timeout: 180000 });
const read = (file) => readFileSync(file, 'utf8');
function stage(source, destination) {
  if (realpathSync(source) !== source) throw new Error('Expected a local build input');
  if (lstatSync(source).isDirectory()) {
    mkdirSync(destination, { recursive: true });
    for (const name of readdirSync(source)) stage(join(source, name), join(destination, name));
  } else {
    if (!lstatSync(source).isFile()) throw new Error('Unexpected build entry');
    copyFileSync(source, destination);
  }
}

export function checkCore(directory, transition) {
  for (const name of [...binaries, ...(transition ? helpers : [])]) {
    const path = join(directory, name);
    const entry = lstatSync(path);
    assert.ok(entry.isFile() && realpathSync(path) === path, 'Expected a local file: ' + name);
    if (name !== 'core.sha256') assert.ok(entry.mode & 0o100, 'Missing executable bit: ' + name);
  }
  const exe = join(directory, 'gaterook-core');
  const hash = digest(exe);
  assert.equal(read(join(directory, 'core.sha256')).trim(), hash, 'Go core digest mismatch');
  if (transition) {
    const data = readFileSync(exe);
    for (const name of helpers) {
      assert.ok(data.includes(digest(join(directory, name))), 'Unpinned helper ' + name);
    }
  }
  return hash;
}

export function checkUpdater(manifest, dmg, zip) {
  assert.equal(manifest.version, version);
  assert.equal(manifest.path, basename(zip));
  assert.equal(manifest.files.length, 2);
  for (const path of [dmg, zip]) {
    const asset = manifest.files.find((a) => a.url === basename(path));
    assert.ok(asset, 'Missing update artifact');
    assert.equal(asset.size, lstatSync(path).size);
    const checksum = createHash('sha512').update(readFileSync(path)).digest('base64');
    assert.equal(asset.sha512, checksum, 'Update checksum mismatch');
    if (path === zip) assert.equal(manifest.sha512, checksum, 'Default update checksum mismatch');
  }
}

function options(input, output) {
  const base = load(read(join(desktop, 'electron-builder.yml')));
  const pkg = JSON.parse(read(join(desktop, 'package.json')));
  return {
    projectDir: input,
    publish: 'never',
    config: {
      extends: null,
      appId: id,
      productName: 'GateRook',
      copyright: base.copyright,
      asar: true,
      afterPack,
      electronDist: join(root, 'node_modules/electron/dist'),
      electronVersion: pkg.devDependencies.electron,
      electronLanguages: base.electronLanguages,
      electronFuses: base.electronFuses,
      npmRebuild: false,
      directories: { output, buildResources: 'artwork' },
      artifactName: 'GateRook-' + version + '-mac-arm64.${ext}',
      files: ['package.json', 'app/**/*', '!node_modules/**/*'],
      extraResources: ['workspace', 'native', 'browser-extension', 'notices'].map((name) => ({
        from: 'resources/' + name,
        to: name,
        filter: ['**/*'],
      })),
      publish: base.publish,
      mac: { category: base.mac.category, icon: 'artwork/icon.icns', identity: null, notarize: false },
      dmg: { ...base.dmg, title: 'GateRook v3 Local', background: 'artwork/background.png', sign: false },
    },
  };
}

const main = join(desktop, 'src/workspace/main.ts');
const localProfile = join(desktop, 'scripts/workspace-local-profile.mjs');
const localMain = {
  entryPoints: [main],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['electron'],
  plugins: [
    {
      name: 'local-profile',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/profile\.ts$/ }, ({ importer }) =>
          importer === main ? { path: localProfile } : undefined,
        );
      },
    },
  ],
};

async function prepare(input, transition) {
  const pkg = JSON.parse(read(join(desktop, 'package.json')));
  const resources = join(input, 'resources');
  for (const subdir of ['artwork', 'app', 'resources/workspace', 'resources/native', 'resources/notices'])
    mkdirSync(join(input, subdir), { recursive: true });
  if (transition) mkdirSync(join(resources, 'workspace/transition'));
  writeFileSync(
    join(input, 'package.json'),
    JSON.stringify({
      name: pkg.name,
      productName: 'GateRook',
      author: pkg.author,
      license: pkg.license,
      description: 'Local GateRook developer workspace rehearsal',
      version,
      main: 'app/main.cjs',
    }),
  );
  for (const path of entries) stage(join(built, path), join(input, 'app', path));
  // Compile the distinct developer identity directly into this local app.
  const result = await bundle({ ...localMain, outfile: join(input, 'app/main.cjs'), metafile: true });
  const sources = Object.keys(result.metafile.inputs).map((path) => resolve(path));
  assert.ok(
    sources.includes(localProfile) && !sources.some((path) => path.startsWith(join(desktop, 'test') + sep)),
  );
  for (const path of [...binaries, ...(transition ? helpers : [])])
    stage(join(built, path), join(resources, 'workspace', path));
  checkCore(join(resources, 'workspace'), transition);
  for (const path of ['gaterook-window', 'gaterook-browser-key'])
    stage(join(desktop, 'dist/native', path), join(resources, 'native', path));
  stage(join(built, 'browser-extension'), join(resources, 'browser-extension'));
  for (const file of ['LICENSE', 'LICENSES.chromium.html'])
    stage(join(root, 'node_modules/electron/dist', file), join(resources, 'notices', file));
  stage(join(root, 'ui/dist/workspace/3rdpartylicenses.txt'), join(resources, 'notices/ui.txt'));
  stage(join(root, 'assets/gaterook/gaterook-icon-macos.icns'), join(input, 'artwork/icon.icns'));
  for (const scale of ['', '@2x'])
    stage(
      join(root, 'assets/gaterook/gaterook-dmg-background' + scale + '.png'),
      join(input, 'artwork/background' + scale + '.png'),
    );
}

async function verifyApp(app, input, transition) {
  const resources = join(app, 'Contents/Resources');
  run(process.execPath, [join(desktop, 'scripts/verify-mac-update-permissions.mjs'), app]);
  run('/usr/bin/codesign', ['--verify', '--strict', '--deep', app]);
  const metadata = (key) =>
    execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', join(app, 'Contents/Info.plist')], {
      encoding: 'utf8',
    }).trim();
  assert.equal(metadata('CFBundleIdentifier'), id);
  assert.equal(metadata('CFBundleShortVersionString'), version);
  const wire = await getCurrentFuseWire(app);
  assert.equal(wire.version, '1');
  for (const [name, enabled] of Object.entries(
    load(read(join(desktop, 'electron-builder.yml'))).electronFuses,
  )) {
    const index = FuseV1Options[name[0].toUpperCase() + name.slice(1)];
    assert.equal(wire[index], (enabled ? '1' : '0').charCodeAt(0), 'Unexpected Electron fuse: ' + name);
  }
  const update = load(read(join(resources, 'app-update.yml')));
  assert.equal(update.provider, 'github');
  assert.equal(update.owner, 'gaterook');
  assert.equal(update.repo, 'gaterook');
  const asar = join(resources, 'app.asar');
  const manifest = JSON.parse(extractFile(asar, 'package.json').toString());
  assert.equal(manifest.main, 'app/main.cjs');
  assert.equal(manifest.version, version);
  for (const file of ['main.cjs', 'preload.cjs', 'run-storage-preload.cjs', 'ui/index.html']) {
    assert.ok(
      extractFile(asar, 'app/' + file).equals(readFileSync(join(input, 'app', file))),
      'Unexpected ' + file,
    );
  }
  for (const path of [
    'native/gaterook-window',
    'native/gaterook-browser-key',
    'browser-extension/manifest.json',
  ]) {
    assert.equal(digest(join(resources, path)), digest(join(input, 'resources', path)));
  }
  const workspace = join(resources, 'workspace');
  assert.equal(checkCore(workspace, transition), checkCore(join(input, 'resources/workspace'), transition));
  for (const path of ['gaterook-core', ...(transition ? helpers : [])])
    run('/usr/bin/codesign', ['--verify', '--strict', join(workspace, path)]);
  return digest(asar);
}

async function checkReplacement(work, installed, updated) {
  const home = join(work, 'profile');
  mkdirSync(home, { mode: 0o700 });
  const key = randomBytes(32);
  const profile = randomUUID();
  try {
    for (const app of [installed, updated]) {
      const core = new Core();
      try {
        await core.start(join(app, 'Contents/Resources/workspace'), home, key, profile);
        const snapshot = await core.call('workspace.snapshot', {});
        assert.equal(snapshot.started, app === updated);
        if (app === installed) await core.call('workspace.welcome', {});
      } finally {
        await core.stop();
      }
    }
  } finally {
    key.fill(0);
  }
  console.log('Installed and ZIP Go cores passed first start and encrypted profile continuity.');
}

async function smokeWindow(work, installed) {
  const resources = join(installed, 'Contents/Resources');
  const fixture = join(desktop, 'test/fixtures/workspace-mac-window.mjs');
  // This second bundle lives outside both package input and output and is
  // launched only with development Electron, never with the installed executable.
  const script = join(work, 'window-test.cjs');
  const home = join(work, 'window-home');
  mkdirSync(home, { mode: 0o700 });
  await bundle({
    ...localMain,
    outfile: script,
    define: {
      SMOKE_HOME: JSON.stringify(home),
      INSTALLED_RESOURCES: JSON.stringify(resources),
      __dirname: JSON.stringify(join(resources, 'app.asar/app')),
    },
    plugins: [
      ...localMain.plugins,
      {
        name: 'isolated-window-test',
        setup(builder) {
          builder.onResolve({ filter: /^(electron|\.\/(core|browser)\.ts)$/ }, ({ importer }) =>
            importer === main ? { path: fixture } : undefined,
          );
        },
      },
    ],
  });
  execFileSync(join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), [script], {
    stdio: 'inherit',
    timeout: 25000,
    env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home },
  });
  assert.ok(existsSync(join(home, 'welcome.png')), 'No welcome screenshot');
}

async function buildLocal(transition, smoke) {
  syncVersions(root, { check: true });
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    throw new Error('Requires an Apple Silicon Mac.');
  const ai = join(root, 'ai');
  mkdirSync(ai, { recursive: true });
  assert.equal(realpathSync(ai), ai);
  const work = mkdtempSync(join(ai, 'workspace-mac-'));
  console.log('Local packaging directory:', work);
  const input = join(work, 'input'),
    output = join(work, 'output');
  const home = join(work, 'home'),
    tmp = join(work, 'tmp');
  for (const dir of [home, tmp]) mkdirSync(dir, { mode: 0o700 });
  // Keep the packaging process independent of user signing and publication credentials.
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, {
    HOME: home,
    CFFIXED_USER_HOME: home,
    TMPDIR: tmp,
    PATH: dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin',
    npm_config_offline: 'true',
    LANG: 'en_US.UTF-8',
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    ELECTRON_BUILDER_CACHE: join(ai, 'workspace-mac-cache'),
  });
  await prepare(input, transition);
  const { build, Platform, Arch } = await import('electron-builder');
  const { signAsync } = await import('@electron/osx-sign');
  const target = (types) => Platform.MAC.createTarget(types, Arch.arm64);
  await build({ ...options(input, output), targets: target(['dir']) });
  const app = join(output, 'mac-arm64/GateRook.app');
  const resources = join(app, 'Contents/Resources');
  await signAsync({
    app,
    platform: 'darwin',
    identity: '-',
    identityValidation: false,
    gatekeeperAssess: false,
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    ignore: (path) => path.startsWith(resources + sep),
    optionsForFile: (path) => ({
      hardenedRuntime: false,
      timestamp: 'none',
      entitlements: join(
        desktop,
        'build',
        path === app ? 'entitlements.mac.plist' : 'entitlements.mac.inherit.plist',
      ),
    }),
  });
  const asar = await verifyApp(app, input, transition);
  await build({ ...options(input, output), targets: target(['dmg', 'zip']), prepackaged: app });
  const base = join(output, 'GateRook-' + version + '-mac-arm64');
  const dmg = base + '.dmg',
    zip = base + '.zip';
  checkUpdater(load(read(join(output, 'latest-mac.yml'))), dmg, zip);
  run('/usr/bin/hdiutil', ['verify', dmg, '-quiet']);
  const mount = join(work, 'mounted'),
    installed = join(work, 'installed/GateRook.app'),
    updated = join(work, 'updated/GateRook.app');
  for (const dir of ['mounted', 'installed', 'updated']) mkdirSync(join(work, dir));
  run('/usr/bin/hdiutil', [
    'attach',
    dmg,
    '-mountpoint',
    mount,
    '-readonly',
    '-nobrowse',
    '-noautoopen',
    '-quiet',
  ]);
  try {
    assert.equal(readlinkSync(join(mount, 'Applications')), '/Applications');
    run('/usr/bin/ditto', [join(mount, 'GateRook.app'), installed]);
  } finally {
    run('/usr/bin/hdiutil', ['detach', mount, '-quiet']);
  }
  run('/usr/bin/ditto', ['-x', '-k', zip, join(work, 'updated')]);
  for (const candidate of [installed, updated]) {
    assert.equal(await verifyApp(candidate, input, transition), asar);
    // Exercise the packaged Electron bootstrap up to its pre-Keychain guard.
    const child = spawnSync(
      join(candidate, 'Contents/MacOS/GateRook'),
      ['--user-data-dir=' + join(tmp, 'denied')],
      { timeout: 15000 },
    );
    assert.equal(child.status, REFUSED_EXIT_CODE, 'Expected the app to refuse a redirected profile');
  }
  console.log('Both installed launchers refused profile redirection before unlocking credentials.');
  await checkReplacement(work, installed, updated);
  if (smoke) await smokeWindow(work, installed);
  for (const artifact of [dmg, zip]) console.log(digest(artifact), artifact);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({
    options: { 'with-transition': { type: 'boolean' }, smoke: { type: 'boolean' } },
  });
  await buildLocal(values['with-transition'] === true, values.smoke === true);
}
