import assert from 'node:assert/strict';
import test from 'node:test';
import { runTests, sandboxMode } from './test.mjs';

const node = (code) => `node -e "${code}"`;

test('only an independent macOS sandbox_apply refusal selects the nested checks', () => {
  const refused = { status: 71, stdout: '', stderr: 'sandbox-exec: sandbox_apply: Operation not permitted\n' };
  assert.equal(sandboxMode('linux', () => assert.fail('no probe on Linux')), 'native');
  assert.equal(sandboxMode('darwin', (file, args) => {
    assert.equal(file, '/usr/bin/sandbox-exec');
    assert.deepEqual(args, ['-p', '(version 1)(allow default)', '/usr/bin/true']);
    return refused;
  }), 'nested');
  assert.equal(sandboxMode('darwin', () => ({ status: 0, stdout: '', stderr: '' })), 'native');
  for (const change of [{ status: 1 }, { stdout: 'started' }, { stderr: 'invalid profile' }, { error: new Error() }]) {
    assert.throws(() => sandboxMode('darwin', () => ({ ...refused, ...change })));
  }
});

/** Runs the groups and keeps what they print. */
async function outcome(groups) {
  let text = '';
  const passed = await runTests(groups, part => { text += part; });
  return { passed, text };
}

test('a failed part fails the run, shows its output and stops the next group', async () => {
  const { passed, text } = await outcome([
    [['good', [node('console.log(1111)')]], ['bad', [node('console.log(2222);process.exit(3)'), node('console.log(3333)')]]],
    [['later', [node('0')]]],
  ]);
  assert.equal(passed, false);
  assert.match(text, /2222/);
  assert.match(text, /FAILED {2}bad/);
  assert.match(text, /passed {2}good/);
  assert.doesNotMatch(text, /1111|3333|later/);
});

test('a part gets its own environment', async () => {
  const check = node("process.exit(process.env.GATEROOK_TEST_GIT==='1'?0:1)");
  const { passed, text } = await outcome([[['git', [check], { env: { GATEROOK_TEST_GIT: '1' } }]]]);
  assert.equal(passed, true);
  assert.match(text, /passed {2}git/);
});

test('a listed test that was renamed or skipped fails the run', async () => {
  const lines = ['--- PASS: TestKept (0.00s)', '--- SKIP: TestSkipped (0.00s)', '  ✔ keeps "this" (1.2ms)'];
  const print = [process.execPath, '-e', `console.log(${JSON.stringify(lines.join('\n'))})`];
  const kept = ['TestKept', 'keeps "this"'];
  assert.equal((await outcome([[['core', [print], { names: kept }]]])).passed, true);
  const { passed, text } = await outcome([[['core', [print], { names: [...kept, 'TestSkipped', 'TestRenamed'] }]]]);
  assert.equal(passed, false);
  assert.match(text, /did not run:\n {2}TestSkipped\n {2}TestRenamed\n/);
  assert.match(text, /FAILED {2}core/);
});
