import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HelperRefusal, type HelperReply } from '../src/main/computer-helper.ts';
import { ComputerDesk, type AppCommand, type AppGrant, type AppNews, type Copy } from '../src/workspace/computer.ts';

type Input = Record<string, unknown>;
const grant: AppGrant = { key: 'a'.repeat(64), name: 'TextEdit', bundleId: 'com.apple.TextEdit', path: '/System/Applications/TextEdit.app', level: 'full' };
const other: AppGrant = { ...grant, key: 'b'.repeat(64), name: 'Preview', bundleId: 'com.apple.Preview' };
const picture = Buffer.from('jpeg');

/** The core with one open request of the desktop, and a helper without any app. */
function setup(t: TestContext, copy?: Copy, iconOf?: (path: string) => Promise<string>) {
  const state = {
    version: 0,
    commands: [] as AppCommand[],
    running: [] as string[],
    using: [] as string[],
    lost: false,
    own: [] as number[],
    /** Requests of the desktop that get no slot in the core. */
    busy: 0,
    finished: [] as Input[],
    core: [] as [string, Input][],
    calls: [] as [string, Input][],
    news: [] as AppNews[],
    /** What the helper does. By default every action works in the given window, or in window 7. */
    perform: async (_op: string, fields: Input, _signal?: AbortSignal): Promise<HelperReply> => ({ window: fields['window'] ?? 7, title: 'Notes', text: 'Done.', picture }),
    stopped: 0,
  };
  let wake = Promise.withResolvers<void>();
  let count = 0;
  const change = () => {
    state.version++;
    wake.resolve();
    wake = Promise.withResolvers();
  };
  const core = {
    async call(method: string, payload: unknown) {
      const input = payload as Input;
      const name = method.replace('private.computer.', '');
      if (state.lost) throw new Error('UNAVAILABLE');
      if (name === 'revoke' && state.busy-- > 0) throw new Error('BUSY');
      if (name !== 'next') state.core.push([name, input]);
      if (name === 'page') return { own: state.own.includes(input['port'] as number) };
      if (name === 'finish') {
        state.finished.push(input);
        state.running = state.running.filter((id) => id !== input['command']);
        return true;
      }
      if (name !== 'next') return true;
      while (input['version'] === state.version && !state.lost) await wake.promise;
      if (state.lost) throw new Error('UNAVAILABLE');
      return { version: state.version, commands: state.commands.splice(0), running: [...state.running], using: [...state.using] };
    },
  };
  const helper = {
    running: true,
    call(op: string, fields: object = {}, signal?: AbortSignal) {
      state.calls.push([op, fields as Input]);
      return state.perform(op, fields as Input, signal);
    },
    stop: () => void state.stopped++,
  };
  const desk = new ComputerDesk({ core, helper, nameOf: (agent) => agent.toUpperCase(), tell: (news) => state.news.push(news), iconOf, copy });
  void desk.listen();
  t.after(() => {
    desk.close();
    state.lost = true;
    change();
  });
  /** Hands an action to the desktop like the core does, and returns what the agent gets. */
  const send = async (fields: Partial<AppCommand>, run = 'run') => {
    const id = 'c' + ++count;
    state.commands.push({ id, run, agent: 'codex', deadline: Date.now() + 90_000, grant, action: 'click', ...fields });
    state.running.push(id);
    if (!state.using.includes(run)) state.using.push(run);
    change();
    return id;
  };
  const answer = async (id: string) => {
    for (let n = 0; n < 200; n++) {
      const found = state.finished.find((entry) => entry['command'] === id);
      if (found) {
        const { id: run, command: _command, ...rest } = found;
        return { run, ...rest } as Input;
      }
      await delay(5);
    }
    throw new Error('The agent got no answer.');
  };
  const act = async (fields: Partial<AppCommand>, run?: string) => answer(await send(fields, run));
  const ops = () => state.calls.map(([op]) => op);
  return { state, desk, change, send, answer, act, ops };
}

test('an action carries the app that the core allowed, and nothing works without one', async (t) => {
  const { state, act } = setup(t);
  assert.deepEqual(await act({ x: 4, y: 5, button: 'right', count: 1 }), { run: 'run', text: 'Done.' });
  const app = { key: grant.key, bundleId: grant.bundleId, path: grant.path, level: 'full' };
  assert.deepEqual(JSON.parse(JSON.stringify(state.calls)), [['click', { app, taken: [], by: 'CODEX', ports: [], x: 4, y: 5, right: true, count: 1 }]]);
  const refused = await act({ grant: undefined });
  assert.equal(refused['error'], 'Nothing was done.');
  assert.equal(state.calls.length, 1);
});

test('only a development build tells the helper how a second copy of it starts', async (t) => {
  const copy = { arguments: ['/build/main.cjs'], environment: { GW_DEV_HOME: '/homes/dev-2' } };
  const look = async (own?: Copy) => {
    const { state, act } = setup(t, own);
    state.perform = async (op) => ({ resolve: { found: [] }, apps: { names: ['Notes'], ...(own && { copy: grant.path }) } })[op] ?? { text: 'Done.' };
    const names = await act({ action: 'apps', grant: undefined });
    await act({ action: 'request', grant: undefined, apps: ['GateRook'] });
    await act({ action: 'open' });
    return { names, told: state.calls.filter(([op]) => op !== 'release').map(([op, fields]) => [op, fields['copy']]) };
  };
  assert.deepEqual(await look(copy), {
    names: { run: 'run', names: ['Notes'], copy: grant.path },
    told: [['apps', copy], ['resolve', copy], ['launch', copy]],
  });
  const released = await look();
  assert.deepEqual(released.names['copy'], undefined);
  assert.deepEqual(released.told, [['apps', undefined], ['resolve', undefined], ['launch', undefined]]);
});

test('what ends in the core ends here at once: the action, the window and its picture', async (t) => {
  const { state, desk, send, answer, change, ops, act } = setup(t);
  await act({});
  assert.deepEqual(desk.inUse('run'), { name: 'TextEdit', title: 'Notes', window: 7 });
  desk.watch('run');
  let ended: unknown;
  state.perform = (op, _fields, signal) =>
    op !== 'type'
      ? Promise.resolve({ window: 7, text: 'Done.' })
      : new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => {
            ended = signal!.reason;
            reject(new HelperRefusal('cancelled', String(ended)));
          });
        });
  const id = await send({ action: 'type', text: 'private words' });
  await delay(20);
  assert.equal(ended, undefined);
  // The developer took the access back.
  state.running = [];
  state.using = [];
  change();
  assert.equal((await answer(id))['error'], 'The action was cancelled.');
  assert.equal(desk.inUse('run'), null);
  assert.deepEqual(state.news.at(-1), { run: 'run', app: null });
  assert.deepEqual(ops().slice(-3), ['type', 'unwatch', 'release']);
  assert.equal(JSON.stringify(state.news).includes('private words'), false);
});

test('an action goes to the window that the agent names, also after another one', async (t) => {
  const { state, act } = setup(t);
  const windows = () => state.calls.map(([op, fields]) => [op, fields['window']]);
  await act({ action: 'screenshot', window: 101 });
  await act({ action: 'screenshot', window: 102 });
  state.calls.length = 0;
  await act({ window: 101, element: 4, look: true });
  await act({ element: 5 });
  await act({ action: 'batch', window: 102, steps: [{ action: 'click', element: 1 }, { action: 'click', element: 2 }], look: true });
  assert.deepEqual(windows(), [['click', 101], ['capture', 101], ['click', 101], ['click', 102], ['click', 102], ['capture', 102]]);
});

test('a run lets go of every window that it has used, and of none of another run', async (t) => {
  const { state, desk, act, change } = setup(t);
  const released = () => state.calls.filter(([op]) => op === 'release').map(([, { app: _app, ...rest }]) => rest);
  await act({ action: 'screenshot', window: 101 });
  await act({ action: 'screenshot', window: 102 });
  await act({ action: 'screenshot', window: 103 }, 'second');
  desk.watch('second');
  state.using = ['second'];
  change();
  await delay(20);
  assert.deepEqual(released(), [{ windows: [101, 102], last: false }]);
  assert.equal((await act({ action: 'screenshot', window: 101 }, 'second'))['text'], 'Done.');
  // Letting go of one window keeps the other one, and letting go of the app frees both.
  await act({ action: 'release', window: 101 }, 'second');
  assert.deepEqual(desk.inUse('second'), null);
  await act({ action: 'screenshot', window: 103 }, 'second');
  await act({ action: 'release' }, 'second');
  assert.deepEqual(released().slice(1), [{ windows: [101], last: false }, { windows: [103], last: true }]);
});

test('the end of the access holds until the core knows it', async (t) => {
  const { state, desk, act } = setup(t);
  await act({});
  state.busy = 1;
  const stopping = desk.stop('run');
  // The core still allows the app and hands out an action.
  assert.match(String((await act({}))['error']), /ended the access/);
  assert.equal(state.calls.filter(([op]) => op === 'click').length, 1);
  await stopping;
  assert.deepEqual(state.core.filter(([name]) => name === 'revoke'), [['revoke', { id: 'run' }]]);
  // The developer has allowed it once more.
  assert.equal((await act({}))['text'], 'Done.');
});

test('two runs never work in one window at the same time', async (t) => {
  const { state, act, change } = setup(t);
  await act({});
  assert.match(String((await act({ window: 7 }, 'second'))['error']), /Another run of GateRook uses this window/);
  assert.equal(state.calls.filter(([op]) => op === 'click').length, 1);
  // Without a window the helper chooses one, and it has to know which are taken.
  await act({ grant: other, window: 9 }, 'second');
  await act({ grant: { ...grant, name: 'Another' } }, 'third');
  assert.deepEqual(state.calls.at(-1)![1]['taken'], [7, 9]);
  state.using = ['second'];
  change();
  await delay(20);
  assert.equal((await act({ window: 7 }, 'second'))['text'], 'Done.');
});

test('the page where the developer approves requests stays closed, and other local pages are checked once a minute', async (t) => {
  const { state, act } = setup(t);
  state.own = [4785];
  let page = 4785;
  state.perform = async (_op, fields) => {
    if (!(fields['ports'] as number[]).includes(page)) throw new HelperRefusal('port', String(page));
    return { window: 7, title: 'Page', text: 'Pressed.' };
  };
  assert.match(String((await act({}))['error']), /the developer decides about the requests of agents/);
  assert.equal(state.calls.length, 1);
  page = 5173;
  assert.equal((await act({}))['text'], 'Pressed.');
  assert.equal((await act({}))['text'], 'Pressed.');
  assert.deepEqual(state.core.filter(([name]) => name === 'page').map(([, input]) => input['port']), [4785, 5173]);
});

test('a batch stops at the first step that fails and says what was done', async (t) => {
  const { state, act } = setup(t);
  state.perform = async (op) => {
    if (op === 'key') throw new HelperRefusal('denied', 'This shortcut stays with the developer.');
    return { window: 7, title: 'Notes', text: op === 'click' ? 'Pressed "Name".' : 'Typed the text.', picture };
  };
  const steps = [{ action: 'click', element: 3 }, { action: 'type', text: 'Anna' }, { action: 'key', key: 'cmd+q' }, { action: 'click', element: 4 }];
  const failed = await act({ action: 'batch', steps, look: true });
  assert.equal(failed['error'], '1. Pressed "Name".\n2. Typed the text.\nStep 3 failed, and nothing after it was done. This shortcut stays with the developer.');
  assert.deepEqual(state.calls.map(([op]) => op), ['click', 'type', 'key']);
  const done = await act({ action: 'batch', steps: steps.slice(0, 2), look: true });
  assert.equal(done['text'], '1. Pressed "Name".\n2. Typed the text.\nTyped the text.');
  assert.equal(done['jpeg'], picture.toString('base64'));
  assert.equal(state.calls.at(-1)![1]['settle'], true);
});

test('an action that closed its window still tells that it was done', async (t) => {
  const { state, act } = setup(t);
  state.perform = async (op) => {
    if (op === 'capture') throw new HelperRefusal('gone', 'This window is closed.');
    return { window: 7, title: 'Notes', text: 'Pressed "Close window".' };
  };
  assert.deepEqual(await act({ look: true }), { run: 'run', text: 'Pressed "Close window".\nThere is no screenshot after it. This window is closed.' });
});

test('a missing permission of macOS names its place in the settings and asks again through a new helper', async (t) => {
  const { state, act } = setup(t);
  state.perform = async () => {
    throw new HelperRefusal('permission', 'macOS does not allow GateRook to record the screen.');
  };
  assert.match(String((await act({ action: 'screenshot' }))['error']), /record the screen\. The developer can change that under Settings, Browser, Computer access/);
  assert.equal(state.stopped, 1);
  state.perform = async () => {
    throw new Error('/Users/example/private');
  };
  assert.equal((await act({}))['error'], 'GateRook could not do this. Take a new screenshot before you try again.');
});

test('an answer that comes too late is none', async (t) => {
  const { state, act } = setup(t);
  state.perform = (_op, _fields, signal) =>
    new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new HelperRefusal('cancelled', String(signal!.reason)))));
  assert.match(String((await act({ deadline: Date.now() + 2030 }))['error']), /did not answer in time/);
});

test('the page gets the picture and the pointer of its own run only', async (t) => {
  const { state, desk, act } = setup(t);
  await act({});
  await act({ grant: other, window: 9 }, 'second');
  state.news = [];
  const frame = { event: 'frame', window: 7, picture, width: 80, height: 60, left: 0, top: 0, across: 1, down: 1 };
  desk.hear(frame);
  assert.deepEqual(state.news, []);
  desk.watch('run', 640);
  assert.deepEqual(state.calls.at(-1), [
    'watch',
    { app: { key: grant.key, bundleId: grant.bundleId, path: grant.path, level: 'full' }, window: 7, fps: 4, side: 640 },
  ]);
  desk.hear({ ...frame, window: 12 });
  assert.deepEqual(state.news, []);
  desk.hear(frame);
  desk.hear({ event: 'pointer', window: 7, x: 0.25, y: 0.5, words: 'Clicking' });
  assert.deepEqual(state.news, [
    { run: 'run', frame: picture.toString('base64'), place: { width: 80, height: 60, left: 0, top: 0, across: 1, down: 1 } },
    { run: 'run', pointer: { x: 0.25, y: 0.5, words: 'Clicking' } },
  ]);
  desk.watch(undefined);
  assert.equal(state.calls.at(-1)![0], 'unwatch');
  desk.hear(frame);
  assert.equal(state.news.length, 2);
  // A helper that ended has forgotten the picture. The next action asks the new one for it.
  desk.watch('run', 640);
  desk.hear({ event: 'ended', window: 0 });
  state.calls.length = 0;
  await act({});
  assert.deepEqual(state.calls.map(([op]) => op), ['click', 'watch']);
  desk.hear({ event: 'gone', window: 7 });
  assert.deepEqual(state.news.at(-1), { run: 'run', app: null, closed: true });
});

test('the page hears of the icon once it is there, of a closed window, and of the end of the turn', async (t) => {
  const icon = Promise.withResolvers<string>();
  const asked: string[] = [];
  const { state, desk, act, change } = setup(t, undefined, (path) => {
    asked.push(path);
    return icon.promise;
  });
  await act({});
  const app = { name: 'TextEdit', title: 'Notes', window: 7 };
  assert.deepEqual(state.news, [{ run: 'run', app }]);
  icon.resolve('data:image/png;base64,AAAA');
  await delay(1);
  assert.deepEqual(state.news.at(-1), { run: 'run', app: { ...app, icon: 'data:image/png;base64,AAAA' } });
  // Another window of the same app has it at once.
  await act({ window: 8 });
  assert.deepEqual(state.news.at(-1), { run: 'run', app: { ...app, window: 8, icon: 'data:image/png;base64,AAAA' } });
  assert.deepEqual(asked, [grant.path]);
  // The agent goes on after somebody has closed the window, so the card stays until the turn is over.
  desk.hear({ event: 'gone', window: 8 });
  assert.deepEqual(state.news.at(-1), { run: 'run', app: null, closed: true });
  const before = state.news.length;
  state.using = [];
  change();
  await delay(5);
  assert.deepEqual(state.news.slice(before), [{ run: 'run', app: null }]);
});

test('a small picture of a window comes less often than a large one', async (t) => {
  const { state, desk, act, ops } = setup(t);
  await act({});
  desk.watch('run', 480, 2);
  desk.watch('run', 480, 2);
  assert.deepEqual([state.calls.at(-1)![1]['side'], state.calls.at(-1)![1]['fps']], [480, 2]);
  assert.deepEqual(ops(), ['click', 'watch']);
  desk.watch('run', 1120, 4);
  assert.deepEqual(ops().slice(2), ['unwatch', 'watch']);
  assert.equal(state.calls.at(-1)![1]['fps'], 4);
});

test('a decision counts only once the question was on the screen, and ending the access starts here', async (t) => {
  const { state, desk, act } = setup(t);
  await assert.rejects(desk.answer('run', 'question', 'always'), /STALE/);
  desk.show('run', 'question');
  await assert.rejects(desk.answer('run', 'question', 'always'), /STALE/);
  await delay(720);
  await assert.rejects(desk.answer('second', 'question', 'always'), /STALE/);
  await desk.answer('run', 'question', 'always');
  assert.deepEqual(state.core, [['answer', { id: 'run', question: 'question', choice: 'always' }]]);
  await assert.rejects(desk.answer('run', 'question', 'always'), /STALE/);
  await act({});
  await desk.stop('run');
  assert.equal(desk.inUse('run'), null);
  assert.deepEqual(state.core.at(-1), ['revoke', { id: 'run' }]);
});

test('without its core the desktop ends every action', async (t) => {
  const { state, desk, act, send, change } = setup(t);
  await act({});
  let reason = '';
  state.perform = (op, _fields, signal) =>
    op !== 'click'
      ? Promise.resolve({})
      : new Promise((_resolve, reject) =>
          signal!.addEventListener('abort', () => {
            reason = String(signal!.reason);
            reject(new HelperRefusal('cancelled', reason));
          }),
        );
  await send({});
  await delay(20);
  state.lost = true;
  change();
  for (let n = 0; !reason && n < 300; n++) await delay(10);
  assert.match(reason, /lost the connection/);
  assert.equal(desk.inUse('run'), null);
});
