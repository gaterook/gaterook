import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessageBoxOptions } from 'electron';
import { allowsTasks, confirmAssist, confirmRelease, consentTo, decided, type AssistSettings, type KnownRelease } from '../src/workspace/assist.ts';

const all = ['main', 'payments', 'access', 'migrations', 'deleting', 'delivery', 'large'];
const settings = (change: object = {}) =>
  ({ ready: true, on: true, level: 'review', source: 'mine', guards: all, projects: {}, kinds: ['broken'], times: 'work', ...change }) as unknown as AssistSettings;
function setup(answer = 1) {
  const dialogs: MessageBoxOptions[] = [];
  const confirm = async (options: MessageBoxOptions) => {
    dialogs.push(options);
    return { response: answer };
  };
  return { dialogs, confirm };
}
const input = (change: object = {}) => ({ ...settings(change) }) as unknown as Record<string, unknown>;

test('whatever lets Assist do more by itself needs a yes to a question of the system', async () => {
  const first = settings({ ready: false, on: false });
  for (const [before, next, question] of [
    [first, { level: 'ideas' }, 'Let Assist look around by itself?'],
    [first, { level: 'review' }, 'Let Assist test by itself?'],
    [settings(), { level: 'merge' }, 'Let Assist merge by itself?'],
    [settings({ level: 'merge' }), { level: 'autopilot' }, 'Let Assist take new tasks by itself?'],
    [settings({ level: 'autopilot' }), { level: 'autopilot', source: 'sprint' }, 'Let Assist take new tasks by itself?'],
    [settings({ level: 'autopilot', own: false }), { level: 'autopilot', own: true }, 'Let Assist take new tasks by itself?'],
    [settings({ level: 'merge', projects: { shop: { level: 'review' } } }), { level: 'merge' }, 'Let Assist merge by itself?'],
    // The question is about what the project gets, however far Assist goes elsewhere.
    [settings({ level: 'autopilot', projects: { shop: { level: 'ideas' } } }), { level: 'autopilot', projects: { shop: { level: 'review' } } }, 'Let Assist test by itself?'],
    [settings({ kinds: [] }), {}, 'Let Assist look around by itself?'],
    [settings({ times: 'asked' }), { times: 'daily' }, 'Let Assist look around by itself?'],
    [settings({ level: 'merge' }), { level: 'merge', guards: all.slice(1) }, 'Let Assist merge these changes as well?'],
    // Turning the level up while Assist is off is no way around the question.
    [settings({ on: false }), { on: false, level: 'autopilot' }, 'Let Assist take new tasks by itself?'],
  ] as const) {
    const asked = setup();
    assert.deepEqual(await confirmAssist(asked.confirm, () => true, before, input(next)), input(next));
    assert.deepEqual(asked.dialogs.map((d) => d.message), [question]);
    assert.deepEqual([asked.dialogs[0]!.defaultId, asked.dialogs[0]!.cancelId], [0, 0]);
    await assert.rejects(confirmAssist(setup(0).confirm, () => true, before, input(next)), /CANCELLED/);
    // Nobody has clicked in the window.
    const away = setup();
    await assert.rejects(confirmAssist(away.confirm, () => false, before, input(next)), /DENIED/);
    assert.equal(away.dialogs.length, 0);
  }
});

test('the question says what Assist takes, what it merges and what waits', async () => {
  const { dialogs, confirm } = setup();
  await confirmAssist(confirm, () => true, settings(), input({ level: 'autopilot', source: 'label', guards: ['main', 'payments', 'migrations'] }));
  const { detail = '', buttons } = dialogs[0]!;
  assert.match(detail, /^From now on it also merges changes to sign-in and permissions, what deletes data, build and deployment, and more than 800 lines\.\nIt takes tickets in To do with the label autopilot/);
  assert.match(detail, /\nOnly you merge into main, master or production\.\nChanges to these wait for you as well: payments and refunds and the database schema\.\nIt prepares releases\. If merged work fails its checks, it creates a ticket and repairs it\. Only you release\.\nAfter new work, it looks around/);
  assert.match(detail, /reads from your services in GRAI, also on Production\. It changes nothing there\.\nThe agent can edit text and run shell commands/);
  assert.deepEqual(buttons, ['Cancel', 'Turn on']);
  await confirmAssist(confirm, () => true, settings({ level: 'merge' }), input({ level: 'merge', guards: [], kinds: [] }));
  assert.match(dialogs[1]!.detail!, /^From now on it also merges changes to payments and refunds, .*\nFrom now on it also merges into main, master or production\.\n/);
  assert.match(dialogs[1]!.detail!, /\nIt also merges into main, master or production\.$/);
  // Its own ideas are named only where it takes them.
  assert.doesNotMatch(detail, /its own ideas/);
  await confirmAssist(confirm, () => true, settings(), input({ level: 'autopilot', own: true }));
  assert.match(dialogs[2]!.detail!, /Once To do is empty, it creates tickets for its own ideas and works on them\./);
  await confirmAssist(confirm, () => true, settings({ ready: false }), input({ level: 'ideas', times: 'daily' }));
  assert.match(dialogs[3]!.detail!, /^Once a day, it looks around in your projects: it starts their applications, runs their checks and reads/);
});

test('the question names the projects that Assist goes further in', async () => {
  const { dialogs, confirm } = setup();
  const names = async () => new Map([['shop', 'Shop'], ['pay', 'Pay "2"']]);
  const held = { shop: { level: 'review' }, pay: { level: 'ideas' } };
  // Autopilot for all of them also counts for those that the person had held back.
  await confirmAssist(confirm, () => true, settings({ level: 'merge', projects: held }), input({ level: 'autopilot', projects: {} }), names);
  assert.match(dialogs[0]!.detail!, /^It goes further in "Shop" and "Pay \\"2\\"" as well, where you had held it back\.\nIt takes tickets/);
  await confirmAssist(confirm, () => true, settings({ level: 'merge', projects: held }), input({ level: 'merge', projects: { ...held, pay: {} } }), names);
  assert.match(dialogs[1]!.detail!, /^This is about "Pay \\"2\\""\.\nIt tests every task/);
  // One that is still held back is no news.
  await confirmAssist(confirm, () => true, settings({ projects: { pay: { level: 'ideas' } } }), input({ level: 'merge', projects: { pay: { level: 'ideas' } } }), names);
  assert.doesNotMatch(dialogs[2]!.detail!, /Pay/);
});

test('the core gets exactly what the question was about', async () => {
  // Over the bridge of the page, an object can come along that turns into a word on its way to the core.
  const before = settings({ level: 'autopilot', projects: { pay: { level: 'ideas' } } });
  const boxed = structuredClone(input({ level: 'autopilot', projects: { pay: { level: new String('autopilot') } } }));
  const asked = setup(0);
  await assert.rejects(confirmAssist(asked.confirm, () => false, before, boxed), /DENIED/);
  await assert.rejects(confirmAssist(asked.confirm, () => true, before, boxed), /CANCELLED/);
  assert.equal(asked.dialogs.length, 1);
  for (const change of [{ level: 'Autopilot' }, { level: ['autopilot'] }, { level: { a: 1 } }])
    await assert.rejects(confirmAssist(asked.confirm, () => true, before, input({ projects: { pay: change } })), /INVALID_INPUT/);
});

test('the mode Assist does with a task what its settings say', () => {
  const said = (change: object, project = 'shop') => consentTo(settings(change), project);
  const merges = /tested work is merged into the branch that the task started from\.\nOnly you merge into main, master or production\.\nChanges to these wait for you as well: payments and refunds, sign-in/;
  assert.match(said({ level: 'merge' }).detail.join('\n'), merges);
  // Nobody has chosen a level yet, so the mode speaks for itself.
  assert.match(said({ ready: false, on: false }).detail.join('\n'), merges);
  for (const less of [{}, { on: false }, { level: 'merge', projects: { shop: { level: 'review' } } }])
    assert.match(said(less).detail.join('\n'), /fixes what it finds\. You merge\.\nIt opens the apps that a task has built, and uses their windows without asking\.\nNothing is pushed or released\.\nThe agent can edit/);
  assert.match(said({ level: 'autopilot', guards: [] }).detail.join('\n'), /It also merges into main, master or production\./);
  assert.deepEqual([said({}).agreed, said({ on: false }).agreed], [true, false]);
});

test('turning Assist off sends back only what the person has decided', () => {
  const view = { ...settings(), revision: 4, times: 'daily', hour: 7, held: 'plan', queue: [], releases: [], moved: [], ideas: [], quiet: [], rounds: [], since: '', raised: false };
  assert.deepEqual(decided(view), { ...settings(), revision: 4, times: 'daily', hour: 7 });
});

test('the consent to Assist counts for its mode only as long as it is on and tests tasks', () => {
  assert.deepEqual(
    [settings(), settings({ level: 'autopilot' }), settings({ on: false }), settings({ ready: false }), settings({ level: 'ideas' })].map(allowsTasks),
    [true, true, false, false, false],
  );
});

test('less for Assist counts at once, also without a click', async () => {
  const before = settings({ level: 'autopilot', guards: ['payments'] });
  for (const next of [
    { level: 'autopilot', guards: ['payments'], on: false },
    { level: 'merge', guards: ['payments'] },
    { level: 'autopilot', guards: all },
    { level: 'autopilot', guards: ['payments'], projects: { shop: { level: 'ideas', tests: 'npm test' } } },
    { level: 'autopilot', guards: ['payments'], slots: 1, keep: 40, kinds: [], times: 'daily', hour: 7, hooks: [{ name: 'deployed', project: 'shop', look: '' }] },
  ]) {
    const asked = setup(0);
    await confirmAssist(asked.confirm, () => false, before, input(next));
    assert.equal(asked.dialogs.length, 0);
  }
  // It was on at this level before. Only the person turns it on again.
  const again = setup(0);
  await confirmAssist(again.confirm, () => true, settings({ on: false }), input());
  await assert.rejects(confirmAssist(again.confirm, () => false, settings({ on: false }), input()), /DENIED/);
  assert.equal(again.dialogs.length, 0);
});

test('a name that the core would read in another way gets nowhere', async () => {
  for (const change of [
    { Level: 'autopilot' },
    { GUARDS: [] },
    { level: 'release' },
    { guards: 'none' },
    { projects: [] },
    { projects: { shop: { Level: 'autopilot' } } },
    { projects: { shop: null } },
    { release: true },
    { kinds: 'all' },
    { times: 'always' },
    { times: 'constructor' },
  ]) {
    const asked = setup();
    await assert.rejects(confirmAssist(asked.confirm, () => true, settings(), input(change)), /INVALID_INPUT/);
    assert.equal(asked.dialogs.length, 0);
  }
});

const release: KnownRelease = {
  project: 'shop',
  id: 'r7',
  name: 'Shop',
  version: '1.1.0',
  before: '1.0.0',
  state: 'ready',
  steps: [
    { title: 'Tag it', root: 0, command: 'git tag v1.1.0 && git push origin v1.1.0' },
    { title: 'Deploy it', root: 0, command: 'gh workflow run deploy.yml --ref v1.1.0' },
  ],
  back: [{ title: 'Deploy 1.0.0', root: 0, command: 'gh workflow run deploy.yml --ref v1.0.0' }],
};
const about = (action: string, more: object = {}) => ({ project: 'shop', id: 'r7', action, ...more });

test('a release leaves only after the exact commands were confirmed', async () => {
  const { dialogs, confirm } = setup();
  const send = (input: Record<string, unknown>, known: KnownRelease = release, ask = confirm, here = true) =>
    confirmRelease(ask, () => here, async () => [known], input);
  assert.deepEqual(await send(about('start')), about('start'));
  assert.equal(dialogs[0]!.message, 'Release Shop 1.1.0 to Production?');
  assert.match(dialogs[0]!.detail!, /:\n1\. git tag v1\.1\.0 && git push origin v1\.1\.0\n2\. gh workflow run deploy\.yml --ref v1\.1\.0\nAfterwards/);
  assert.deepEqual([dialogs[0]!.buttons, dialogs[0]!.defaultId, dialogs[0]!.cancelId], [['Cancel', 'Release'], 0, 0]);
  await send(about('back'), { ...release, state: 'failing' });
  assert.equal(dialogs[1]!.message, 'Roll back Shop to 1.0.0?');
  assert.match(dialogs[1]!.detail!, /1\. gh workflow run deploy\.yml --ref v1\.0\.0\nWhat the release has changed in databases stays\./);
  // Two repositories can have the same command.
  const both = { ...release, roots: ['shop-api', 'shop-web'], steps: [{ title: 'Publish', root: 0, command: 'npm publish' }, { title: 'Publish', root: 1, command: 'npm publish' }] };
  const two = setup();
  await send(about('start'), both, two.confirm);
  assert.match(two.dialogs[0]!.detail!, /:\n1\. In "shop-api": npm publish\n2\. In "shop-web": npm publish\n/);
  // After a step that did not go through, only the rest is left.
  await send(about('start'), { ...release, state: 'stopped', step: 2 });
  assert.match(dialogs[2]!.detail!, /checked:\n2\. gh workflow run/);
  assert.doesNotMatch(dialogs[2]!.detail!, /git tag/);

  await assert.rejects(send(about('start'), release, setup(0).confirm), /CANCELLED/);
  const asked = setup();
  await assert.rejects(send(about('start'), release, asked.confirm, false), /DENIED/);
  await assert.rejects(send(about('start', { id: 'old' }), release, asked.confirm), /STALE/);
  await assert.rejects(send(about('start', { id: '' }), { ...release, id: '' }, asked.confirm), /STALE/);
  await assert.rejects(send(about('start'), { ...release, steps: [] }, asked.confirm), /STALE/);
  await assert.rejects(send({ ...about('tick'), Action: 'start' }, release, asked.confirm), /INVALID_INPUT/);
  await assert.rejects(send(about('Start'), release, asked.confirm), /INVALID_INPUT/);
  assert.equal(asked.dialogs.length, 0);
});

test('the rest of the page of a release needs no question', async () => {
  for (const [action, more] of [['prepare', {}], ['tick', { row: 0, done: true }], ['answer', { text: 'A tag.' }]] as const) {
    const asked = setup(0);
    await confirmRelease(asked.confirm, () => false, async () => [], about(action, more));
    assert.equal(asked.dialogs.length, 0);
  }
});
