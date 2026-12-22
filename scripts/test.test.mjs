import assert from 'node:assert/strict';
import test from 'node:test';
import { runTests } from './test.mjs';

const node = (code) => `node -e "${code}"`;

test('a failed part fails the run, shows its output and stops the next group', async () => {
  let text = '';
  const passed = await runTests([
    [['good', node('console.log(1111)')], ['bad', node('console.log(2222);process.exit(3)')]],
    [['later', node('0')]],
  ], part => { text += part; });
  assert.equal(passed, false);
  assert.match(text, /2222/);
  assert.match(text, /FAILED {2}bad/);
  assert.match(text, /passed {2}good/);
  assert.doesNotMatch(text, /1111|later/);
});

test('a part gets its own environment', async () => {
  let text = '';
  const check = node("process.exit(process.env.GATEROOK_TEST_GIT==='1'?0:1)");
  assert.equal(await runTests([[['git', check, { GATEROOK_TEST_GIT: '1' }]]], part => { text += part; }), true);
  assert.match(text, /passed {2}git/);
});
