import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessageBoxOptions } from 'electron';
import { rendererMethods } from '../src/workspace/renderer-methods.ts';
import {
  confirmMerge,
  confirmNewPull,
  confirmPull,
  confirmSettings,
  type KnownRun,
} from '../src/workspace/review-actions.ts';

const run: KnownRun = {
  id: 'run-1',
  title: 'ORD-482 · Fix failing order sync',
  checkouts: [{ id: 'orders', name: 'orders-service', base: 'main', branch: 'update/run-1', direct: false }],
};
const pull = {
  number: 15,
  state: 'open',
  draft: false,
  scope: 'example/orders',
  account: 'developer',
  title: 'Fix failing order sync',
  head: 'update/run-1',
  headSHA: 'a'.repeat(40),
  base: 'main',
  method: 'merge',
};
function setup(answer = 1, change: object = {}) {
  const dialogs: MessageBoxOptions[] = [];
  const calls: [string, object][] = [];
  const confirm = async (options: MessageBoxOptions) => {
    dialogs.push(options);
    return { response: answer };
  };
  const core = {
    call: async (method: string, input: object) => {
      calls.push([method, input]);
      return { ...pull, ...change };
    },
  };
  return { dialogs, calls, confirm, core };
}
const known = new Map([[run.id, run]]);

test('the page can ask for the pull request of a run', () => {
  for (const method of ['pull.read', 'pull.merge', 'pull.draft'] as const)
    assert(rendererMethods.includes(method));
});

test('only automatic edits of a known run need consent, and no spelling goes around it', async () => {
  const direct = { ...run, id: 'run-2', checkouts: [{ ...run.checkouts![0]!, direct: true }] };
  const runs = new Map([
    [run.id, run],
    [direct.id, direct],
  ]);
  const { dialogs, confirm } = setup();
  await confirmSettings(
    confirm,
    { id: 'run-1', agent: 'cursor', model: '', effort: '', fast: true, ultra: false },
    runs,
  );
  await confirmSettings(confirm, { id: 'run-1', revision: 3, mode: 'manual' }, runs);
  assert.equal(dialogs.length, 0);
  await confirmSettings(confirm, { id: 'run-1', revision: 3, mode: 'auto' }, runs);
  await confirmSettings(confirm, { id: 'run-2', revision: 3, mode: 'auto' }, runs);
  assert.equal(dialogs[0]!.message, 'Allow automatic text edits for this run?');
  assert.doesNotMatch(dialogs[0]!.detail!, /Original folder/);
  assert.match(
    dialogs[1]!.detail!,
    /\nOriginal folder: "orders-service" · "main"\nFrom now on the agent can edit text/,
  );
  assert.deepEqual(
    [dialogs[0]!.buttons, dialogs[0]!.defaultId, dialogs[0]!.cancelId],
    [['Cancel', 'Allow edits'], 0, 0],
  );
  // A folder without Git has no branch to name, and no way back.
  const plain = { ...run, checkouts: [{ ...run.checkouts![0]!, base: '', branch: '', direct: true }] };
  const other = setup();
  await confirmSettings(
    other.confirm,
    { id: 'run-1', revision: 3, mode: 'auto' },
    new Map([[run.id, plain]]),
  );
  assert.match(
    other.dialogs[0]!.detail!,
    /\nOriginal folder: "orders-service" · no Git, so changes cannot be undone\n/,
  );
  await confirmSettings(confirm, { id: 'run-2', revision: 3, mode: 'bypass' }, runs);
  assert.equal(dialogs[2]!.message, 'Allow commands without approval for this run?');
  assert.match(
    dialogs[2]!.detail!,
    /\nOriginal folder: "orders-service" · "main"\nThe agent can edit text and run shell/,
  );
  assert.match(dialogs[2]!.detail!, /with your user rights, also outside the working folder/);
  assert.deepEqual(
    [dialogs[2]!.buttons, dialogs[2]!.defaultId, dialogs[2]!.cancelId],
    [['Cancel', 'Allow commands'], 0, 0],
  );
  await assert.rejects(confirmSettings(setup(0).confirm, { id: 'run-1', mode: 'bypass' }, runs), /CANCELLED/);
  await assert.rejects(confirmSettings(setup(0).confirm, { id: 'run-1', mode: 'auto' }, runs), /CANCELLED/);
  for (const input of [
    { id: 'run-3', mode: 'auto' },
    { id: 'run-1', Mode: 'auto' },
    { id: 'run-1', mode: 'manual', MODE: 'auto' },
    { id: 'run-1', mode: 'Auto' },
    { id: 'run-1', mode: 'Bypass' },
    { id: 'run-1', mode: ['bypass'] },
    { id: 'run-1', mode: ['auto'] },
  ]) {
    const asked = setup();
    await assert.rejects(confirmSettings(asked.confirm, input, runs), /INVALID_INPUT/);
    assert.equal(asked.dialogs.length, 0);
  }
});

test('a local merge names the branch, the repository and the run, with Cancel as the default', async () => {
  const { dialogs, confirm } = setup();
  await confirmMerge(confirm, { id: 'run-1', folder: 'orders', digest: 'd', target: 'release "2"' }, known);
  const [question] = dialogs;
  assert.equal(question!.message, 'Merge the reviewed commits into "release \\"2\\""?');
  assert.match(question!.detail!, /^ORD-482 · Fix failing order sync\n"orders-service" · "update\/run-1"\n/);
  assert.match(question!.detail!, /Nothing is pushed\.$/);
  assert.deepEqual([question!.buttons, question!.defaultId, question!.cancelId], [['Cancel', 'Merge'], 0, 0]);
  await assert.rejects(
    confirmMerge(setup(0).confirm, { id: 'run-1', folder: 'orders', target: 'main' }, known),
    /CANCELLED/,
  );
});

test('a local merge of an unknown run, folder or branch is refused without a question', async () => {
  for (const input of [
    { id: 'run-2', folder: 'orders', target: 'main' },
    { id: 'run-1', folder: 'other', target: 'main' },
    { id: 'run-1', folder: 'orders' },
    { id: 'run-1', folder: 'orders', target: '' },
    { id: 'run-1', folder: 'orders', target: ['main'] },
    { id: 'run-1', folder: 'orders', target: 'x'.repeat(251) },
  ]) {
    const { dialogs, confirm } = setup();
    await assert.rejects(confirmMerge(confirm, input, known), /INVALID_INPUT/);
    assert.equal(dialogs.length, 0);
  }
});

test('merging a pull request asks about what GitHub has and acts on exactly that', async () => {
  for (const [method, result] of [
    ['merge', 'GitHub adds a merge commit to that branch.'],
    ['squash', 'GitHub squashes the commits into one on that branch.'],
    ['rebase', 'GitHub rebases the commits onto that branch.'],
  ]) {
    const { dialogs, calls, confirm, core } = setup(1, { method });
    const input = await confirmPull(confirm, 'pull.merge', { id: 'run-1', folder: 'orders' }, core);
    assert.deepEqual(calls, [['pull.read', { id: 'run-1', folder: 'orders' }]]);
    assert.equal(dialogs[0]!.message, 'Merge pull request #15 into "main" as developer?');
    assert.deepEqual(dialogs[0]!.detail!.split('\n'), [
      'example/orders',
      `update/run-1 (${pull.headSHA}) → main`,
      'Fix failing order sync',
      result,
    ]);
    assert.deepEqual([dialogs[0]!.buttons, dialogs[0]!.defaultId], [['Cancel', 'Merge pull request'], 0]);
    assert.deepEqual(input, {
      id: 'run-1',
      folder: 'orders',
      number: 15,
      headSHA: pull.headSHA,
      base: 'main',
      method,
    });
  }
});

test('a new pull request shows its commits, its text and the earlier commits that go along', async () => {
  const change = { ...pull, baseSHA: 'b'.repeat(40), body: 'Retry once.\n- [ ] Check the logs' };
  for (const [more, message, note] of [
    [{}, 'Open a pull request as developer?', []],
    [
      { draft: true, earlier: 1 },
      'Open a draft pull request as developer?',
      ['It also has 1 earlier commit that "main" on GitHub does not have.'],
    ],
    [
      { earlier: 3 },
      'Open a pull request as developer?',
      ['It also has 3 earlier commits that "main" on GitHub does not have.'],
    ],
  ] as const) {
    const { dialogs, confirm } = setup();
    await confirmNewPull(confirm, { ...change, ...more });
    const [question] = dialogs;
    assert.equal(question!.message, message);
    assert.deepEqual(question!.detail!.split('\n'), [
      'example/orders',
      `update/run-1 (${pull.headSHA}) → main (${change.baseSHA})`,
      ...note,
      'Fix failing order sync',
      'Retry once.',
      '- [ ] Check the logs',
    ]);
    assert.deepEqual([question!.buttons, question!.defaultId], [['Cancel', 'Create pull request'], 0]);
  }
  await assert.rejects(confirmNewPull(setup(0).confirm, change), /CANCELLED/);
});

test('converting to a draft has its own question and sends no merge method', async () => {
  const { dialogs, confirm, core } = setup();
  const input = await confirmPull(confirm, 'pull.draft', { id: 'run-1', folder: 'orders' }, core);
  assert.equal(dialogs[0]!.message, 'Convert pull request #15 to a draft as developer?');
  assert.deepEqual(input, {
    id: 'run-1',
    folder: 'orders',
    number: 15,
    headSHA: pull.headSHA,
    base: 'main',
  });
});

test('a pull request that is no longer open, or a cancelled question, changes nothing', async () => {
  for (const [change, code] of [
    [{ state: 'merged' }, /STALE/],
    [{ state: 'closed' }, /STALE/],
    [{ draft: true }, /STALE/],
    [{ method: undefined }, /REFUSED/],
    [{ method: 'force' }, /REFUSED/],
  ] as const) {
    const { dialogs, confirm, core } = setup(1, change);
    await assert.rejects(confirmPull(confirm, 'pull.merge', { id: 'run-1', folder: 'orders' }, core), code);
    assert.equal(dialogs.length, 0);
  }
  const { confirm, core } = setup(0);
  await assert.rejects(
    confirmPull(confirm, 'pull.merge', { id: 'run-1', folder: 'orders' }, core),
    /CANCELLED/,
  );
});

test('the page cannot choose the number, the commit, the base or the method', async () => {
  for (const extra of [
    { number: 16 },
    { headSHA: 'b'.repeat(40) },
    { base: 'release' },
    { method: 'rebase' },
  ]) {
    const { dialogs, calls, confirm, core } = setup();
    await assert.rejects(
      confirmPull(confirm, 'pull.merge', { id: 'run-1', folder: 'orders', ...extra }, core),
      /INVALID_INPUT/,
    );
    assert.deepEqual([dialogs.length, calls.length], [0, 0]);
  }
});
