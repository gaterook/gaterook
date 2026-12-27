import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { devFolder, prepareDevHome } from '../scripts/dev-home.mjs';
import { selectProfile } from '../src/workspace/profile.ts';

const folder = t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gw-home-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('a second copy gets a new profile, and later the same one again', t => {
  const dir = folder(t);
  const home = join(dir, 'dev', 'second');
  assert.equal(prepareDevHome(home), home);
  if (process.platform !== 'win32') assert.equal(statSync(home).mode & 0o777, 0o700);
  // A start that failed before it wrote the key leaves only a part of this.
  for (const name of ['electron', 'workspace', '.DS_Store']) mkdirSync(join(home, name));
  assert.equal(prepareDevHome(home), home);
  writeFileSync(join(home, 'profile.key'), '');
  symlinkSync(home, join(dir, 'link'), 'junction');
  assert.equal(prepareDevHome(join(dir, 'link')), home, 'the application takes no path with a link');
});

test('the copy for tests shares neither its build nor its profile with the usual one', () => {
  const [usual, tests] = [devFolder(false), devFolder(true)];
  assert.equal(relative(usual, tests), join('.dev', 'test'), 'Git leaves it out');
  const profile = folder => selectProfile({ isPackaged: false, setName() {} }, join(folder, 'dist/workspace'), 'home');
  assert.deepEqual([usual, tests].map(profile), [usual, tests].map(folder => join(folder, '.dev/workspace-dev')));
});

test('a folder with something else is no profile and stays as it is', t => {
  const home = folder(t);
  for (const name of ['electron', 'gateway.db']) writeFileSync(join(home, name), 'data of GateRook 2');
  assert.throws(() => prepareDevHome(home), /holds gateway\.db\. Name a new folder/);
  assert.deepEqual(readdirSync(home), ['electron', 'gateway.db']);
});

test('the start refuses an option that it does not know instead of opening the usual profile', t => {
  const start = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../../scripts/start-workspace.mjs', import.meta.url)), ...args],
    { cwd: folder(t), encoding: 'utf8', timeout: 20_000 });
  const home = folder(t);
  writeFileSync(join(home, 'gateway.db'), '');
  for (const [args, reason] of [[['--no-build'], /Unknown option '--no-build'/], [['second'], /Unexpected argument 'second'/],
    [['--home'], /argument missing/], [['--home', home], /holds gateway\.db/]]) {
    const { status, stderr } = start(...args);
    assert.equal(status, 1, args.join(' '));
    assert.match(stderr, reason);
    assert.doesNotMatch(stderr, /\n\s+at /, 'a stack trace says nothing to the person');
  }
});
