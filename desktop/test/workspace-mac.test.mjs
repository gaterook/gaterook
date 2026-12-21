import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import desktop from '../package.json' with { type: 'json' };
import { checkCore, checkUpdater } from '../scripts/workspace-mac.mjs';
import { selectProfile } from '../scripts/workspace-local-profile.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');
function fixture(t) {
  const scratch = fileURLToPath(new URL('../../ai', import.meta.url));
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(realpathSync(scratch), 'mac-workspace-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'transition'));
  const exe = (name, data) => writeFileSync(join(dir, name), data, { mode: 0o700 });
  exe('transition/gaterook-export', 'export');
  exe('transition/grai-import', 'import');
  exe('transition/grai', 'cli');
  const bytes = 'core' + sha('export') + sha('import') + sha('cli');
  exe('gaterook-core', bytes);
  writeFileSync(join(dir, 'core.sha256'), sha(bytes));
  return { dir, hash: sha(bytes) };
}

describe('Local macOS workspace package verification', { skip: process.platform === 'win32' }, () => {
  it('isolates the ad hoc application from both development and release Keychain items and files', (t) => {
    const { dir } = fixture(t);
    const names = [];
    const app = { isPackaged: true, setName: (name) => names.push(name) };
    assert.equal(selectProfile(app, 'ignored', dir), join(dir, '.gaterook-workspace-local'));
    assert.deepEqual(names, ['GateRook Workspace Local']);
  });
  it('checks exactly the staged Go executable and required pinned helpers', (t) => {
    const { dir, hash } = fixture(t);
    assert.equal(checkCore(dir, true), hash);
    writeFileSync(join(dir, 'transition/grai-import'), 'other');
    assert.throws(() => checkCore(dir, true), /Unpinned helper/);
    writeFileSync(join(dir, 'gaterook-core'), 'stale');
    assert.throws(() => checkCore(dir, false), /Go core digest mismatch/);
  });
  it('rejects non-executable helpers and redirected digest or binary paths', (t) => {
    const { dir } = fixture(t);
    const helper = join(dir, 'transition/gaterook-export');
    chmodSync(helper, 0o611);
    assert.throws(() => checkCore(dir, true), /Missing executable bit/);
    chmodSync(helper, 0o700);
    for (const name of ['core.sha256', 'transition/grai-import', 'transition/grai', 'gaterook-core']) {
      const path = join(dir, name);
      renameSync(path, path + '.other');
      symlinkSync(path + '.other', path);
      assert.throws(() => checkCore(dir, true), /Expected a local file/);
      rmSync(path);
      renameSync(path + '.other', path);
    }
  });
  it('detects substituted updater files and a stale default ZIP digest', (t) => {
    const { dir } = fixture(t);
    const [dmg, zip] = ['local.dmg', 'local.zip'].map((file) => join(dir, file));
    const files = ['local.dmg', 'local.zip'].map((url) => {
      writeFileSync(join(dir, url), url);
      return { url, size: url.length, sha512: createHash('sha512').update(url).digest('base64') };
    });
    const manifest = { version: desktop.version, files, path: files[1].url, sha512: files[1].sha512 };
    checkUpdater(manifest, dmg, zip);
    assert.throws(() => checkUpdater({ ...manifest, version: desktop.version + '-other' }, dmg, zip));
    assert.throws(
      () => checkUpdater({ ...manifest, sha512: files[0].sha512 }, dmg, zip),
      /Default update checksum/,
    );
    writeFileSync(dmg, 'other.dmg');
    assert.throws(() => checkUpdater(manifest, dmg, zip), /Update checksum/);
  });
});
