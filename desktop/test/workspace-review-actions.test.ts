import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessageBoxOptions } from 'electron';
import { rendererMethods } from '../src/workspace/renderer-methods.ts';
import {
  confirmDeletion,
  confirmEdits,
  confirmMerge,
  MergePermit,
  confirmNewPull,
  confirmPull,
  confirmRepositories,
  confirmSettings,
  latest,
  type KnownRun,
} from '../src/workspace/review-actions.ts';

const run: KnownRun = {
  id: 'run-1',
  title: 'ORD-482 · Fix failing order sync',
  mode: 'manual',
  revision: 4,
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

test('a question describes a run as the core had it last', async () => {
  const other = { ...run, id: 'run-2', revision: 1 };
  const changed = { ...run, revision: 5, checkouts: [{ ...run.checkouts![0]!, direct: true }] };
  // A snapshot from before the change can arrive after it.
  let runs = latest(new Map([[run.id, changed]]), [run, other]);
  assert.deepEqual(
    [...runs],
    [
      [run.id, changed],
      [other.id, other],
    ],
  );
  const { dialogs, confirm } = setup();
  await confirmSettings(confirm, { id: run.id, revision: 4, mode: 'auto' }, runs);
  assert.match(dialogs[0]!.detail!, /\nOriginal folder: "orders-service"/);
  runs = latest(runs, [{ ...run, revision: 6 }]);
  assert.deepEqual([...runs.keys()], [run.id]);
  await confirmSettings(confirm, { id: run.id, revision: 6, mode: 'auto' }, runs);
  assert.doesNotMatch(dialogs[1]!.detail!, /Original folder/);
});

test('a revision that the question would not describe is refused without a question', async () => {
  const checkouts = [{ id: 'docs', base: 'main', head: 'a', direct: true }];
  for (const [revision, code] of [
    [5, /STALE/],
    [Infinity, /STALE/],
    [undefined, /INVALID_INPUT/],
    ['4', /INVALID_INPUT/],
  ] as const) {
    const { dialogs, confirm } = setup();
    await assert.rejects(confirmSettings(confirm, { id: run.id, revision, mode: 'auto' }, known), code);
    await assert.rejects(
      confirmRepositories(confirm, { id: run.id, revision, checkouts }, known, async () => '/docs'),
      code,
    );
    assert.equal(dialogs.length, 0);
  }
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
    { id: 'run-1', revision: 3, agent: 'cursor', model: '', effort: '', fast: true, ultra: false },
    runs,
  );
  await confirmSettings(confirm, { id: 'run-1', revision: 3, mode: 'manual' }, runs);
  assert.equal(dialogs.length, 0);
  await confirmSettings(confirm, { id: 'run-1', revision: 3, mode: 'auto' }, runs);
  await confirmSettings(confirm, { id: 'run-2', revision: 3, mode: 'auto' }, runs);
  assert.equal(dialogs[0]!.message, 'Allow automatic text edits?');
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
  assert.equal(dialogs[2]!.message, 'Allow commands without approval?');
  assert.match(
    dialogs[2]!.detail!,
    /\nOriginal folder: "orders-service" · "main"\nThe agent can edit text and run shell/,
  );
  assert.match(dialogs[2]!.detail!, /with your user rights, also outside the working folder/);
  assert.deepEqual(
    [dialogs[2]!.buttons, dialogs[2]!.defaultId, dialogs[2]!.cancelId],
    [['Cancel', 'Allow commands'], 0, 0],
  );
  for (const mode of ['auto', 'bypass']) {
    await assert.rejects(confirmSettings(setup(0).confirm, { id: 'run-1', revision: 3, mode }, runs), /CANCELLED/);
  }
  for (const input of [
    { id: 'run-3', mode: 'auto' },
    { id: 'run-1', Mode: 'auto' },
    { id: 'run-1', mode: 'manual', MODE: 'auto' },
    { id: 'run-1', mode: 'manual', Revision: 9 },
    { id: 'run-1', mode: 'Auto' },
    { id: 'run-1', mode: 'Bypass' },
    { id: 'run-1', mode: ['bypass'] },
    { id: 'run-1', mode: ['auto'] },
  ]) {
    const asked = setup();
    await assert.rejects(confirmSettings(asked.confirm, { revision: 3, ...input }, runs), /INVALID_INPUT/);
    assert.equal(asked.dialogs.length, 0);
  }
});

test('a mode needs consent once, and an original folder each time', async () => {
  const path = async (id: string) => '/example/' + id;
  const folder = { id: 'docs', base: 'main', head: 'a'.repeat(40), direct: true };
  const start = async (mode: string, earlier: string[] = [], direct = false, answer = 1) => {
    const asked = setup(answer);
    const runs = new Map(earlier.map((had, i) => ['run-' + i, { ...run, id: 'run-' + i, mode: had }]));
    await confirmEdits(asked.confirm, direct ? [folder] : [], mode, path, runs);
    return asked.dialogs;
  };
  for (const [mode, earlier, question] of [
    ['manual', [], undefined],
    ['auto', [], 'Allow automatic text edits?'],
    ['auto', ['manual'], 'Allow automatic text edits?'],
    ['auto', ['manual', 'auto'], undefined],
    // Commands include edits, but edits do not include commands.
    ['auto', ['bypass'], undefined],
    ['bypass', [], 'Allow commands without approval?'],
    ['bypass', ['manual', 'auto'], 'Allow commands without approval?'],
    ['bypass', ['bypass', 'manual'], undefined],
  ] as const) {
    const dialogs = await start(mode, [...earlier]);
    assert.deepEqual(dialogs.map((d) => d.message), question ? [question] : [], mode + ' after ' + earlier);
    if (question) assert.match(dialogs[0]!.detail!, /\nGateRook asks this once\. Later runs in this mode start/);
  }
  await assert.rejects(start('bypass', [], false, 0), /CANCELLED/);

  const [first] = await start('bypass', [], true);
  assert.equal(first!.message, 'Allow commands without approval?');
  assert.match(first!.detail!, /^Original folder: "\/example\/docs" · "main"\nThe agent can edit text and run shell/);
  const [later] = await start('bypass', ['bypass'], true);
  assert.equal(later!.message, 'Allow direct edits in the original folders?');
  assert.doesNotMatch(later!.detail!, /asks this once/);
  await assert.rejects(start('bypass', ['bypass'], true, 0), /CANCELLED/);

  // The same holds for a run that goes on in another mode.
  const change = async (mode: string, checkouts: KnownRun['checkouts'], earlier: string) => {
    const { dialogs, confirm } = setup();
    const runs = new Map([
      [run.id, { ...run, checkouts }],
      ['other', { ...run, id: 'other', mode: earlier }],
    ]);
    await confirmSettings(confirm, { id: run.id, revision: 4, mode }, runs);
    return dialogs.length;
  };
  const original = [{ ...run.checkouts![0]!, direct: true }];
  assert.equal(await change('bypass', run.checkouts, 'auto'), 1);
  assert.equal(await change('bypass', run.checkouts, 'bypass'), 0);
  assert.equal(await change('auto', run.checkouts, 'bypass'), 0);
  assert.equal(await change('auto', original, 'bypass'), 1);
});

test('only an original folder that a run does not have yet needs consent', async () => {
  const direct = { ...run, id: 'run-2', mode: 'auto', checkouts: [{ ...run.checkouts![0]!, direct: true }] };
  const runs = new Map([
    [run.id, run],
    [direct.id, direct],
  ]);
  const row = (id: string, direct = false) => ({ id, base: 'main', head: 'a'.repeat(40), direct });
  const path = async (id: string) => '/example/' + id;
  const change = (id: string, checkouts: unknown, more: object = {}, answer = 1) => {
    const asked = setup(answer);
    const input = { id, revision: 4, checkouts, ...more };
    return { ...asked, sent: confirmRepositories(asked.confirm, input, runs, path) };
  };

  const worktrees = change('run-1', [row('orders'), { ...row('docs'), Direct: true, path: '/' }]);
  assert.deepEqual(await worktrees.sent, {
    id: 'run-1',
    revision: 4,
    checkouts: [row('orders'), row('docs')],
    confirmed: [],
  });
  assert.deepEqual((await change('run-2', [row('orders', true), row('docs')]).sent).confirmed, []);
  assert.equal(worktrees.dialogs.length, 0);

  const { sent, dialogs } = change('run-1', [row('orders'), row('docs', true), row('site', true)]);
  assert.deepEqual((await sent).confirmed, ['docs', 'site']);
  assert.equal(dialogs[0]!.message, 'Allow direct edits in the original folders?');
  assert.equal(
    dialogs[0]!.detail,
    '"/example/docs" · "main"\n"/example/site" · "main"\nEach edit requires your approval.',
  );
  assert.deepEqual(
    [dialogs[0]!.buttons, dialogs[0]!.defaultId, dialogs[0]!.cancelId],
    [['Cancel', 'Allow edits'], 0, 0],
  );
  const automatic = change('run-2', [row('orders', true), row('docs', true)]);
  assert.deepEqual((await automatic.sent).confirmed, ['docs']);
  assert.equal(
    automatic.dialogs[0]!.detail,
    '"/example/docs" · "main"\nThe agent can edit text without asking again during this run.',
  );
  await assert.rejects(change('run-1', [row('orders'), row('docs', true)], {}, 0).sent, /CANCELLED/);

  // A folder without Git has no earlier version, and the question says so.
  const plain = change('run-1', [row('orders'), { id: 'notes', base: '', head: '', direct: true }]);
  assert.deepEqual((await plain.sent).confirmed, ['notes']);
  assert.equal(
    plain.dialogs[0]!.detail,
    '"/example/notes" · no Git, so changes cannot be undone\nEach edit requires your approval.',
  );

  // A run with commands asks about a new original folder, and only about that.
  runs.set('run-4', { ...run, id: 'run-4', mode: 'bypass' });
  const isolated = change('run-4', [row('orders'), row('docs')]);
  assert.deepEqual([(await isolated.sent).confirmed, isolated.dialogs.length], [[], 0]);
  const commands = change('run-4', [row('orders'), row('docs', true)]);
  assert.deepEqual((await commands.sent).confirmed, ['docs']);
  assert.equal(commands.dialogs[0]!.message, 'Allow direct edits in the original folders?');
  assert.equal(
    commands.dialogs[0]!.detail,
    '"/example/docs" · "main"\nThe agent can edit text and run commands there without asking again.',
  );

  for (const [id, checkouts, more] of [
    ['run-3', [row('orders')]],
    ['run-1', [row('orders'), row('docs', true)], { confirmed: ['docs'] }],
    ['run-1', [row('orders')], { Checkouts: [row('orders'), row('docs', true)] }],
    ['run-1', undefined],
    ['run-1', { length: 1 }],
    ['run-1', [null]],
    ['run-1', [{ ...row('docs'), direct: 'true' }]],
    ['run-1', [{ id: 'docs', base: 'main', head: 'a', Direct: true }]],
    ['run-1', Array.from({ length: 17 }, (_, i) => row('folder-' + i))],
  ] as const) {
    const refused = change(id, checkouts, more);
    await assert.rejects(refused.sent, /INVALID_INPUT/);
    assert.equal(refused.dialogs.length, 0);
  }
});

test('a local merge that nobody confirmed in the window names the branch, the repository and the run', async () => {
  const { dialogs, confirm } = setup();
  const input = { id: 'run-1', folder: 'orders', digest: 'd', target: 'release "2"' };
  // The core would read another spelling of a name as well.
  const forged = { ...input, Target: 'main', extra: true };
  assert.deepEqual(await confirmMerge(confirm, forged, known, new MergePermit()), input);
  const [question] = dialogs;
  assert.equal(question!.message, 'Merge the reviewed commits into "release \\"2\\""?');
  assert.match(question!.detail!, /^ORD-482 · Fix failing order sync\n"orders-service" · "update\/run-1"\n/);
  assert.match(question!.detail!, /Nothing is pushed\.$/);
  assert.deepEqual([question!.buttons, question!.defaultId, question!.cancelId], [['Cancel', 'Merge'], 0, 0]);
  await assert.rejects(
    confirmMerge(setup(0).confirm, { id: 'run-1', folder: 'orders', target: 'main' }, known, new MergePermit()),
    /CANCELLED/,
  );
});

test('a merge that the person has confirmed in the window asks nothing more, once and only for a while', async () => {
  const run = { ...known.get('run-1')! };
  run.checkouts = [...run.checkouts!, { ...run.checkouts![0]!, id: 'docs', name: 'docs' }];
  const runs = new Map([['run-1', run]]);
  const permit = new MergePermit();
  /** Tells whether the system had to ask. */
  const merges = async (folder: string, target: string) => {
    const { dialogs, confirm } = setup();
    const input = { id: 'run-1', folder, digest: 'd', target };
    assert.deepEqual(await confirmMerge(confirm, input, runs, permit), input);
    return dialogs.length > 0;
  };
  assert.equal(await merges('orders', 'main'), true);
  permit.grant({ id: 'run-1', targets: { orders: 'main', docs: 'develop' } });
  assert.equal(await merges('orders', 'develop'), true, 'another branch');
  assert.equal(await merges('orders', 'main'), false);
  assert.equal(await merges('orders', 'main'), true, 'twice');
  assert.equal(await merges('docs', 'develop'), false);

  // The next press takes the place of the last one, also for another run.
  permit.grant({ id: 'run-1', targets: { orders: 'main' } });
  permit.grant({ id: 'run-9', targets: { orders: 'main' } });
  assert.equal(await merges('orders', 'main'), true, 'another run');
  const now = Date.now();
  permit.grant({ id: 'run-1', targets: { orders: 'main', docs: 'main' } }, now);
  assert.equal(permit.spend('run-1', 'orders', 'main', now + 5 * 60_000), true);
  assert.equal(permit.spend('run-1', 'docs', 'main', now + 5 * 60_000 + 1), false, 'too late');
  for (const bad of [{}, { id: 'run-1' }, { id: 7, targets: {} }, { id: 'run-1', targets: 'main' }])
    assert.throws(() => permit.grant(bad), /INVALID_INPUT/);

  // A folder that the run does not have stays out, whatever the page says.
  permit.grant({ id: 'run-1', targets: { other: 'main' } });
  await assert.rejects(merges('other', 'main'), /INVALID_INPUT/);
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
    await assert.rejects(confirmMerge(confirm, input, known, new MergePermit()), /INVALID_INPUT/);
    assert.equal(dialogs.length, 0);
  }
});

test('a run that nobody deleted in the window goes only after a question that says what is lost', async () => {
  const input = { id: 'run-1', revision: 4 };
  const deletes = async (change: object, pressed: boolean, answer = 1, runs = known) => {
    const { dialogs, confirm } = setup(answer);
    return { data: await confirmDeletion(confirm, { ...input, ...change }, runs, pressed), dialogs };
  };
  const press = await deletes({ unsaved: true }, true);
  assert.deepEqual([press.data, press.dialogs], [{ ...input, unsaved: true }, []]);

  const { data, dialogs } = await deletes({ unsaved: true }, false);
  assert.deepEqual(data, { ...input, unsaved: true });
  assert.equal(dialogs[0]!.message, 'Delete this conversation?');
  assert.equal(
    dialogs[0]!.detail,
    'ORD-482 · Fix failing order sync\nIt is deleted for good.\nIts worktrees go with it. Commits stay on their branches.\nWork that is not committed is lost.',
  );
  assert.deepEqual([dialogs[0]!.buttons, dialogs[0]!.defaultId, dialogs[0]!.cancelId], [['Cancel', 'Delete'], 0, 0]);
  // Nothing is lost here, and an original folder stays.
  const direct = new Map([['run-1', { ...run, checkouts: [{ ...run.checkouts![0]!, direct: true }] }]]);
  const simple = await deletes({}, false, 1, direct);
  assert.deepEqual(simple.data, { ...input, unsaved: false });
  assert.equal(simple.dialogs[0]!.detail, 'ORD-482 · Fix failing order sync\nIt is deleted for good.');

  await assert.rejects(deletes({}, false, 0), /CANCELLED/);
  // No press lets through what the core could read in another way.
  for (const change of [{ id: 'run-2' }, { Unsaved: true }, { unsaved: 'no' }, { revision: '4' }])
    await assert.rejects(deletes(change, true), /INVALID_INPUT/);
  await assert.rejects(deletes({ revision: 5 }, true), /STALE/);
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

const prepared = {
  ...pull,
  number: 0,
  baseSHA: 'b'.repeat(40),
  body: 'Retry once.\n- [ ] Check the logs',
};
const request = { id: 'run-1', folder: 'orders', digest: 'd', preview: 'p' };

test('a new pull request shows its commits, its text and the earlier commits that go along', async () => {
  const pushed = 'GateRook pushes this commit to "update/run-1" on GitHub. Git hooks such as pre-push do not run.';
  for (const [more, message, action, notes] of [
    [{}, 'Open a pull request as developer?', 'Create pull request', []],
    [
      { draft: true, earlier: 1 },
      'Open a draft pull request as developer?',
      'Create pull request',
      ['The branch also has 1 earlier commit that "main" on GitHub does not have.'],
    ],
    [{ push: true }, 'Push the branch and open a pull request as developer?', 'Push and create', [pushed]],
    [
      { push: true, draft: true, earlier: 3 },
      'Push the branch and open a draft pull request as developer?',
      'Push and create',
      [pushed, 'The branch also has 3 earlier commits that "main" on GitHub does not have.'],
    ],
  ] as const) {
    const { dialogs, confirm } = setup();
    const sent = await confirmNewPull(confirm, request, { ...prepared, ...more });
    const [question] = dialogs;
    assert.equal(question!.message, message);
    assert.deepEqual(question!.detail!.split('\n'), [
      'example/orders',
      `update/run-1 (${pull.headSHA}) → main (${prepared.baseSHA})`,
      ...notes,
      'Fix failing order sync',
      'Retry once.',
      '- [ ] Check the logs',
    ]);
    assert.deepEqual([question!.buttons, question!.defaultId, question!.cancelId], [['Cancel', action], 0, 0]);
    assert.deepEqual(sent, { ...request, push: 'push' in more });
  }
});

test('an open pull request only gets the commits that GitHub does not have', async () => {
  const { dialogs, confirm } = setup();
  const sent = await confirmNewPull(confirm, request, { ...prepared, number: 15, push: true, earlier: 1 });
  assert.equal(dialogs[0]!.message, 'Update pull request #15 with the latest changes as developer?');
  // Its text comes from GitHub, and nobody changes it here.
  assert.deepEqual(dialogs[0]!.detail!.split('\n'), [
    'example/orders',
    `update/run-1 (${pull.headSHA}) → main (${prepared.baseSHA})`,
    'GateRook pushes this commit to "update/run-1" on GitHub. Git hooks such as pre-push do not run.',
    'The branch also has 1 earlier commit that "main" on GitHub does not have.',
    'Fix failing order sync',
  ]);
  assert.deepEqual([dialogs[0]!.buttons, dialogs[0]!.defaultId], [['Cancel', 'Update'], 0]);
  assert.deepEqual(sent, { ...request, push: true });
});

test('only the question decides about a push, and no spelling goes around it', async () => {
  for (const push of [false, true]) {
    await assert.rejects(confirmNewPull(setup(0).confirm, request, { ...prepared, push }), /CANCELLED/);
    await assert.rejects(confirmNewPull(setup(2).confirm, request, { ...prepared, push }), /CANCELLED/);
    for (const extra of [{ push: !push }, { Push: true }, { PUSH: !push, Preview: 'other', scope: 'other/app' }]) {
      const sent = await confirmNewPull(setup().confirm, { ...request, ...extra }, { ...prepared, push });
      assert.deepEqual(sent, { ...request, push });
    }
  }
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
