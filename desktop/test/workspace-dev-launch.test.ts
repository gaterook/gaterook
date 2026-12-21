import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { watchDevLauncher } from '../src/workspace/dev-launch.ts';

test('a terminal interrupt forwarded again by npm quits the workspace once', () => {
  const input = new PassThrough();
  let quits = 0;
  watchDevLauncher(input, () => quits++);
  input.write('quit\nquit\n');
  assert.equal(quits, 1);
  input.end('quit\n');
  assert.equal(quits, 1);
});

test('the launcher accepts a complete quit line across reads and ignores other commands', () => {
  const input = new PassThrough();
  let quits = 0;
  watchDevLauncher(input, () => quits++);
  input.write('do-not-quit\nquit now\nqu');
  assert.equal(quits, 0);
  input.write('it\n');
  assert.equal(quits, 1);
  input.end();
});

test('closing the private launcher pipe also quits the workspace', async () => {
  const input = new PassThrough();
  let quits = 0;
  watchDevLauncher(input, () => quits++);
  const ended = once(input, 'end');
  input.end();
  await ended;
  assert.equal(quits, 1);
});
