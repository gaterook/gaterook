// A macOS development runtime with the product's Dock/menu name. Keep the executable named Electron: Electron
// uses that basename to distinguish a development launch from an installed application.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PRODUCT = 'GateRook';
const BUNDLE_ID = 'ai.msrv.gaterook.desktop.dev';
const FORMAT = 3;
const ICON_FILE = 'GateRook.icns';
const DEFAULT_ICON = fileURLToPath(new URL('../../assets/gaterook/gaterook-icon-macos.icns', import.meta.url));

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error(`Could not prepare the macOS development runtime: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return result.stdout;
}

function plist(file) {
  return JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file]));
}

/**
 * Return a launchable Electron executable. macOS gets a cached, locally signed copy under the supplied ignored
 * cache directory; Windows and Linux use the original runtime. No installed dependency is modified.
 */
export function prepareDevRuntime(electron, cacheDir, { platform = process.platform, iconPath = DEFAULT_ICON } = {}) {
  if (platform !== 'darwin') return electron;
  const sourceExecutable = realpathSync(electron);
  const sourceBundle = dirname(dirname(dirname(sourceExecutable)));
  if (basename(sourceExecutable) !== 'Electron' || !sourceBundle.endsWith('.app')) {
    throw new Error('Expected the development Electron.app runtime with its original Electron executable.');
  }
  const sourceInfo = join(sourceBundle, 'Contents', 'Info.plist');
  const info = plist(sourceInfo);
  if (info.CFBundleExecutable !== 'Electron') {
    throw new Error('The development runtime must keep CFBundleExecutable set to Electron.');
  }
  const icon = readFileSync(iconPath);
  // Refresh the cached bundle after either an Electron update or a change to the canonical macOS icon.
  const fingerprint = createHash('sha256').update(JSON.stringify({ format: FORMAT, sourceExecutable, product: PRODUCT,
    bundleIdentifier: BUNDLE_ID }))
    .update(readFileSync(sourceInfo)).update(readFileSync(sourceExecutable)).update(icon).digest('hex');
  const destination = join(cacheDir, fingerprint.slice(0, 24));
  const bundle = join(destination, `${PRODUCT}.app`);
  const executable = join(bundle, 'Contents', 'MacOS', 'Electron');
  const marker = join(destination, 'runtime.json');
  const ready = () => {
    try {
      return JSON.parse(readFileSync(marker, 'utf8')).fingerprint === fingerprint && existsSync(executable);
    } catch {
      return false;
    }
  };
  if (ready()) return executable;
  if (existsSync(destination)) {
    throw new Error(`The development runtime cache is incomplete. Remove ${destination} and start again.`);
  }

  mkdirSync(cacheDir, { recursive: true });
  const temporary = mkdtempSync(join(cacheDir, '.prepare-'));
  try {
    const temporaryBundle = join(temporary, `${PRODUCT}.app`);
    makeBundle(sourceBundle, temporaryBundle, PRODUCT, BUNDLE_ID, icon);
    writeFileSync(join(temporary, 'runtime.json'), JSON.stringify({ fingerprint, sourceExecutable, product: PRODUCT,
      bundleIdentifier: BUNDLE_ID }) + '\n');
    try {
      renameSync(temporary, destination);
    } catch (error) {
      // Two local launchers can prepare the same runtime at once. Use the first complete copy.
      if (!ready()) throw error;
    }
    return executable;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function makeBundle(sourceBundle, bundle, product, identifier, icon, dist) {
  // APFS can clone file contents; preserve framework symlinks instead of flattening the bundle.
  cpSync(sourceBundle, bundle, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true,
    mode: constants.COPYFILE_FICLONE });
  const info = join(bundle, 'Contents', 'Info.plist');
  // Notification permissions belong to this development app, independently of other Electron apps and releases.
  run('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', identifier, info]);
  run('/usr/bin/plutil', ['-replace', 'CFBundleName', '-string', product, info]);
  run('/usr/bin/plutil', ['-replace', 'CFBundleDisplayName', '-string', product, info]);
  run('/usr/bin/plutil', ['-replace', 'CFBundleIconFile', '-string', ICON_FILE, info]);
  run('/usr/bin/plutil', ['-replace', 'NSUserNotificationAlertStyle', '-string', 'alert', info]);
  writeFileSync(join(bundle, 'Contents', 'Resources', ICON_FILE), icon);
  if (dist) {
    // Electron loads this entry point even when macOS starts the app with no arguments.
    const app = join(bundle, 'Contents', 'Resources', 'app');
    renameSync(dist, app);
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'gaterook-test', main: 'workspace/main.cjs' }));
  }
  // Re-sign the outer bundle ad hoc for local use. Keep nested Electron binaries, entitlements and helper names intact.
  run('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', identifier,
    '--preserve-metadata=entitlements,flags,runtime', bundle]);
}

/** Give each build its own app identity and path. An approval for an earlier copy cannot open a new build. */
export function prepareComputerCopy(electron, dist, id, iconPath = DEFAULT_ICON) {
  const executable = realpathSync(electron);
  const source = dirname(dirname(dirname(executable)));
  if (!/^[a-f0-9]{16}$/.test(id) || basename(executable) !== 'Electron' || !source.endsWith('.app')) {
    throw new Error('Expected a new copy ID and the original Electron.app runtime.');
  }
  const product = 'GateRook Test';
  const bundle = join(dirname(dist), product + '.app');
  makeBundle(source, bundle, product, BUNDLE_ID + '.test.' + id, readFileSync(iconPath), dist);
  return realpathSync.native(bundle);
}
