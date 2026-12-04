// node --test scripts/ui-dev-home.test.mjs
// ui/scripts/dev-home.mjs: the UI development loop clears only a home it made, never whatever --home names.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEV_HOME_MARKER, prepareHome } from '../ui/scripts/dev-home.mjs';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gw-dev-home-')));
after(() => rmSync(dir, { recursive: true, force: true }));

let seq = 0;
/** A folder of its own for one test: the default home in it, and room for others beside it. */
function scratch() {
  const root = join(dir, `t${++seq}`);
  mkdirSync(root, { recursive: true });
  return { root, defaultHome: join(root, 'ui', 'target', 'dev-home') };
}

/** A folder that looks like a home GateRook really uses. */
function realHome(path) {
  mkdirSync(join(path, 'logs'), { recursive: true });
  writeFileSync(join(path, 'gateway.db'), 'database');
  writeFileSync(join(path, 'logs', 'core.log'), 'log');
  return path;
}

describe('the home of the UI development loop', () => {
  it('refuses to clear a folder it did not make, and leaves it as it is', () => {
    const { root, defaultHome } = scratch();
    const home = realHome(join(root, 'gaterook-home'));
    assert.throws(() => prepareHome({ home, keep: false, defaultHome }), /refusing to clear .*isn't a development home/);
    assert.equal(readFileSync(join(home, 'gateway.db'), 'utf8'), 'database');
    assert.equal(readFileSync(join(home, 'logs', 'core.log'), 'utf8'), 'log');
    assert.deepEqual(readdirSync(home).sort(), ['gateway.db', 'logs']);
  });

  it('uses such a folder as it is with --keep, without marking it as its own', () => {
    const { root, defaultHome } = scratch();
    const home = realHome(join(root, 'gaterook-home'));
    prepareHome({ home, keep: true, defaultHome });
    assert.deepEqual(readdirSync(home).sort(), ['gateway.db', 'logs']);
    // A later run without --keep still refuses it.
    assert.throws(() => prepareHome({ home, keep: false, defaultHome }), /refusing to clear/);
    assert.equal(readFileSync(join(home, 'gateway.db'), 'utf8'), 'database');
  });

  it('starts the default home empty on every run, also one made before the marker existed', () => {
    const { defaultHome } = scratch();
    prepareHome({ home: defaultHome, keep: false, defaultHome });
    assert.deepEqual(readdirSync(defaultHome), [DEV_HOME_MARKER]);

    // A home of an earlier version of the script: data, no marker.
    rmSync(join(defaultHome, DEV_HOME_MARKER));
    writeFileSync(join(defaultHome, 'gateway.db'), 'last run');
    prepareHome({ home: defaultHome, keep: false, defaultHome });
    assert.deepEqual(readdirSync(defaultHome), [DEV_HOME_MARKER]);

    // The same folder named with --home, in another spelling, is still the default.
    writeFileSync(join(defaultHome, 'gateway.db'), 'last run');
    prepareHome({ home: join(defaultHome, '..', 'dev-home'), keep: false, defaultHome });
    assert.deepEqual(readdirSync(defaultHome), [DEV_HOME_MARKER]);
  });

  it('makes a home in a new or empty folder and clears it on the next run', () => {
    const { root, defaultHome } = scratch();
    const fresh = join(root, 'homes', 'one');
    prepareHome({ home: fresh, keep: false, defaultHome });
    assert.deepEqual(readdirSync(fresh), [DEV_HOME_MARKER]);
    writeFileSync(join(fresh, 'gateway.db'), 'last run');
    prepareHome({ home: fresh, keep: false, defaultHome });
    assert.deepEqual(readdirSync(fresh), [DEV_HOME_MARKER]);

    const empty = join(root, 'homes', 'two');
    mkdirSync(empty, { recursive: true });
    prepareHome({ home: empty, keep: false, defaultHome });
    assert.deepEqual(readdirSync(empty), [DEV_HOME_MARKER]);
  });

  it('keeps the data of its own home with --keep', () => {
    const { root, defaultHome } = scratch();
    const home = join(root, 'homes', 'kept');
    prepareHome({ home, keep: true, defaultHome });
    writeFileSync(join(home, 'gateway.db'), 'last run');
    prepareHome({ home, keep: true, defaultHome });
    assert.deepEqual(readdirSync(home).sort(), [DEV_HOME_MARKER, 'gateway.db']);
    prepareHome({ home, keep: false, defaultHome });
    assert.deepEqual(readdirSync(home), [DEV_HOME_MARKER]);
  });

  it('refuses a file named as the home, and leaves it', () => {
    const { root, defaultHome } = scratch();
    const file = join(root, 'notes.txt');
    writeFileSync(file, 'keep me');
    for (const keep of [false, true]) {
      assert.throws(() => prepareHome({ home: file, keep, defaultHome }), /is not a folder/);
    }
    assert.equal(readFileSync(file, 'utf8'), 'keep me');
  });

  it('stops the loop before anything is built or started when --home names a folder it did not make', () => {
    const { root } = scratch();
    const home = realHome(join(root, 'gaterook-home'));
    const script = fileURLToPath(new URL('../ui/scripts/dev.mjs', import.meta.url));
    // Should the script ever get past the home, it finds no Maven and no Java here: nothing is built or started.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
    env.JAVA_HOME = join(root, 'no-java');
    const run = spawnSync(process.execPath, [script, '--home', home], { encoding: 'utf8', timeout: 60_000, env });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /^\[dev\] refusing to clear .*isn't a development home/);
    assert.equal(run.stdout, '');
    assert.equal(readFileSync(join(home, 'gateway.db'), 'utf8'), 'database');
    assert.deepEqual(readdirSync(home).sort(), ['gateway.db', 'logs']);
  });
});
