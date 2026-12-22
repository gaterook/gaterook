import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readApplicationVersion, syncVersions } from './sync-version.mjs';

function fixture(t, version = '2.7.3-rc.1') {
  const scratch = new URL('../ai/', import.meta.url);
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(new URL('version-test-', scratch));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packages = {};
  for (const directory of ['', 'ui', 'desktop']) {
    mkdirSync(join(root, directory), { recursive: true });
    packages[directory] = { name: directory || 'gaterook', version: '1.2.0', devDependencies: { unrelated: '1.2.0' } };
    writeFileSync(join(root, directory, 'package.json'),
      JSON.stringify(directory ? packages[directory] : { ...packages[''], version }, null, 2) + '\n');
  }
  packages['unrelated-package'] = { version: '1.2.0' };
  packages['node_modules/unrelated'] = { version: '1.2.0', resolved: 'https://example.com/unrelated.tgz', integrity: 'unchanged' };
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ version: '1.2.0', lockfileVersion: 3, packages }, null, 2) + '\n');
  return root;
}

const json = (root, file) => JSON.parse(readFileSync(join(root, file), 'utf8'));

test('one change of the root version updates every Go and npm mirror without changing dependencies', (t) => {
  const root = fixture(t);
  const before = json(root, 'package-lock.json');
  assert.equal(readApplicationVersion(root), '2.7.3-rc.1');
  assert.throws(() => syncVersions(root, { check: true }), /mirrors are stale/);
  assert.deepEqual(json(root, 'package-lock.json'), before);
  const go = join('backend', 'internal', 'appversion', 'version.go');
  assert.deepEqual(syncVersions(root).changed,
    [join('ui', 'package.json'), join('desktop', 'package.json'), 'package-lock.json', go]);
  assert.match(readFileSync(join(root, go), 'utf8'), /^const Version = "2\.7\.3-rc\.1"$/m);
  writeFileSync(join(root, go), 'package appversion\nconst Version = "1.2.0"\n');
  assert.throws(() => syncVersions(root, { check: true }), /version.go/);
  assert.deepEqual(syncVersions(root).changed, [go]);
  const lock = json(root, 'package-lock.json');
  assert.equal(lock.version, '2.7.3-rc.1');
  for (const directory of ['', 'ui', 'desktop']) {
    assert.equal(json(root, join(directory, 'package.json')).version, '2.7.3-rc.1');
    assert.equal(lock.packages[directory].version, '2.7.3-rc.1');
    assert.equal(lock.packages[directory].devDependencies.unrelated, '1.2.0');
  }
  for (const path of ['unrelated-package', 'node_modules/unrelated']) {
    assert.deepEqual(lock.packages[path], before.packages[path]);
  }
  const modified = statSync(join(root, 'package-lock.json')).mtimeMs;
  assert.deepEqual(syncVersions(root).changed, []);
  assert.deepEqual(syncVersions(root, { check: true }).changed, []);
  assert.equal(statSync(join(root, 'package-lock.json')).mtimeMs, modified);
});

test('rejects a missing or invalid version before changing any mirror', (t) => {
  for (const version of [null, 3, '', '1.2', '01.2.3', '1.2.3-01', '1.2.3-rc..1', '1.2.3+']) {
    const root = fixture(t, version);
    assert.throws(() => syncVersions(root), /semantic application version/);
    assert.equal(json(root, 'ui/package.json').version, '1.2.0');
  }
});

test('validates the lockfile before writing package manifests', (t) => {
  const root = fixture(t, '3.1.0-SNAPSHOT');
  const lock = json(root, 'package-lock.json');
  delete lock.packages.desktop;
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lock));
  assert.throws(() => syncVersions(root), /missing workspace desktop/);
  assert.equal(json(root, 'ui/package.json').version, '1.2.0');
});
