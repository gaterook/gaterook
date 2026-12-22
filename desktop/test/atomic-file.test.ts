import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { writeFileAtomic } from '../src/main/atomic-file.ts';
import { tempDir } from './helpers.ts';

const t = tempDir('atomic');
after(t.remove);

describe('main\'s files', () => {
  it('are replaced whole, owner-only, without a temporary file left behind', () => {
    const dir = join(t.dir, 'atomic');
    mkdirSync(dir);
    const file = join(dir, 'x.json');
    writeFileAtomic(file, 'one');
    writeFileAtomic(file, Buffer.from('two'));
    assert.equal(readFileSync(file, 'utf8'), 'two');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir), ['x.json']);
  });

  it('fail without a trace when the folder is missing', () => {
    const dir = join(t.dir, 'atomic-missing');
    assert.throws(() => writeFileAtomic(join(dir, 'x.json'), 'one'), /ENOENT/);
  });
});
