import assert from 'node:assert/strict';
import test from 'node:test';
import { Core } from '../src/workspace/core.ts';
import { rendererMethods } from '../src/workspace/renderer-methods.ts';
import { RunnerActions, selectedApp } from '../src/workspace/runner.ts';
import { isRunnerButton, RunnerClick } from '../src/workspace/runner-click.ts';

function app(id: string, state: object = {}) {
  return {
    ...selectedApp({ id }),
    installed: true,
    desktop: id !== 'codex',
    ready: true,
    account: 'ready' in state && !state.ready ? '' : 'dev@example.org',
    ...state,
  };
}
function setup(id = 'claude-desktop', state: object = {}) {
  const calls: [string, object][] = [];
  /** What the core answers before a download is done. */
  const downloads: boolean[] = [];
  const current = { valid: true, app: app(id, state), result: app(id) as unknown };
  const client = {
    call: async (method: string, input: object) => {
      calls.push([method, input]);
      if (method === 'private.agent.inspect') return current.app;
      if (method === 'agent.connect') return current.result;
      if (method === 'private.agent.install') return { done: downloads.shift() ?? true };
      return true;
    },
  };
  const runners = new RunnerActions();
  runners.presented([current.app]);
  const action = (
    method: Parameters<RunnerActions['run']>[0] = 'agent.connect',
    input: Record<string, unknown> = { id },
  ) => runners.run(method, input, client, () => current.valid);
  return { calls, current, action, runners, downloads };
}

test('only explicit runner actions require a trusted click; discovery stays automatic and private calls stay hidden', () => {
  assert(!rendererMethods.some((key) => key.startsWith('private.')));
  const clicks = new RunnerClick();
  for (const name of [
    'agent.open',
    'agent.install',
    'agent.locate',
    'agent.connect',
    'agent.switch',
    'agent.cancel',
    'agent.disconnect',
  ]) {
    assert((rendererMethods as readonly string[]).includes(name));
    assert(isRunnerButton(name));
    assert(!clicks.take(name, { id: 'codex' }));
    clicks.capture({ isTrusted: false } as MouseEvent);
    assert(!clicks.take(name, { id: 'codex' }));
  }
  for (const name of ['agent.list', 'private.agent.inspect', 'migration.transfer'])
    assert(!isRunnerButton(name));
});

for (const id of ['codex', 'claude-desktop', 'cursor', 'antigravity', 'copilot']) {
  test(
    id + ' binds only the displayed and freshly verified runner without forcing a desktop launch',
    async () => {
      const { calls, action } = setup(id);
      assert.deepEqual(await action(), app(id));
      assert.deepEqual(calls, [['agent.connect', { id, account: 'dev@example.org' }]]);
    },
  );
  test(id + ' starts sign-in in one core request and remembers the verified account', async () => {
    const { calls, action, current } = setup(id, { ready: false, canSignIn: true, account: '' });
    assert.deepEqual(await action(), app(id));
    assert.deepEqual(calls, [['agent.connect', { id, account: '' }]]);
    current.app = app(id);
    await action();
    assert.deepEqual(calls.slice(1), [['agent.connect', { id, account: 'dev@example.org' }]]);
  });
}

test('the native action chooses the displayed profile, then switches back without a new scan', async () => {
  const id = 'cursor';
  const local = app(id, { local: true, account: 'cli@example.org' });
  const managed = app(id);
  const signIn = app(id, { ready: false, canSignIn: true });
  const { action, current, calls } = setup(id, { ...local, alternate: signIn });
  current.result = local;
  assert.deepEqual(await action(), { ...local, alternate: signIn });
  current.result = managed;
  assert.deepEqual(await action('agent.switch'), { ...managed, alternate: local });
  current.result = local;
  assert.deepEqual(await action('agent.switch'), { ...local, alternate: managed });
  current.result = managed;
  assert.deepEqual(await action('agent.switch'), { ...managed, alternate: local });
  assert.deepEqual(calls, [
    ['agent.connect', { id, account: local.account, local: true }],
    ['agent.connect', { id, account: '' }],
    ['agent.connect', { id, account: local.account, local: true }],
    ['agent.connect', { id, account: managed.account }],
  ]);
});

test('an extra managed profile can sign in and switch back to either primary profile', async () => {
  const id = 'cursor';
  for (const local of [true, false]) {
    const flags = local ? { local: true } : {};
    const first = app(id, flags);
    const signIn = app(id, { extra: true, ready: false, canSignIn: true });
    const second = app(id, { extra: true, account: 'other@example.org' });
    const { action, calls, current } = setup(id, { ...first, connected: true, alternate: signIn });
    current.result = second;
    assert.deepEqual(await action('agent.switch'), { ...second, alternate: first });
    current.result = first;
    assert.deepEqual(await action('agent.switch'), { ...first, alternate: second });
    await assert.rejects(action('agent.switch'), /STALE/);
    assert.deepEqual(calls, [
      ['agent.connect', { id, account: '', extra: true }],
      ['agent.connect', { id, account: first.account, ...flags }],
      ['agent.connect', { id, account: second.account, extra: true }],
    ]);
  }
});

test('an unconfirmed CLI account cannot be connected, only left for a sign-in of its own', async () => {
  const id = 'antigravity';
  const signIn = app(id, { ready: false, canSignIn: true });
  const unconfirmed = { local: true, ready: false, canSignIn: false, connected: true, alternate: signIn };
  const { action, calls } = setup(id, unconfirmed);
  await assert.rejects(action(), /STALE/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await action('agent.switch'), app(id));
  await assert.rejects(action('agent.switch'), /STALE/);
  assert.deepEqual(calls, [['agent.connect', { id, account: '' }]]);
  for (const change of [{ local: false }, { canSignIn: true }, { alternate: undefined }, { runnerIssue: 'protocol' }]) {
    const other = setup(id, { ...unconfirmed, ...change });
    await assert.rejects(other.action('agent.switch'), /STALE/);
    assert.deepEqual(other.calls, []);
  }
});

test('a profile switch never carries over stale reconnect metadata or an old nested alternative', async () => {
  const id = 'cursor';
  const local = app(id, { local: true, account: 'cli@example.org' });
  const { action, current, runners } = setup(id, {
    reconnect: true,
    reason: 'Account changed',
    alternate: local,
  });
  current.result = local;
  assert.deepEqual(await action('agent.switch'), { ...local, alternate: app(id) });
  runners.presented([local], id);
  await assert.rejects(action('agent.switch'), /STALE/);
  current.result = app(id, { ...local, alternate: app(id) });
  await assert.rejects(action(), /DENIED/);
});

test('profile selection rejects unknown, injected, mismatched or signed-out local choices', async () => {
  const id = 'cursor';
  const local = app(id, { local: true });
  for (const alternate of [
    undefined,
    app(id),
    app('copilot', { local: true }),
    app(id, { local: true, ready: false, canSignIn: true }),
    app(id, { local: 'true' }),
    app(id, { extra: 1 }),
    app(id, { local: true, extra: true }),
    app(id, { local: true, alternate: app(id) }),
  ]) {
    const { action, calls } = setup(id, { alternate });
    await assert.rejects(action('agent.switch'), /STALE/);
    assert.deepEqual(calls, []);
  }
  const signedOut = setup(id, { local: true, ready: false, canSignIn: true });
  await assert.rejects(signedOut.action(), /STALE/);
  assert.deepEqual(signedOut.calls, []);
  const { action, current, calls } = setup(id, { alternate: local });
  for (const data of [
    { id, local: true },
    { id, extra: true },
    { id, account: 'a' },
    { id, path: 'b' },
  ]) {
    await assert.rejects(action('agent.connect', data), /INVALID_INPUT/);
    await assert.rejects(action('agent.switch', data), /INVALID_INPUT/);
  }
  assert.deepEqual(calls, []);
  await assert.rejects(action('agent.switch'), /STALE/);
  current.result = local;
  await assert.rejects(action(), /STALE/);
});

test('a connection accepts only a verified account for the requested app and live window', async () => {
  for (const invalid of [
    true,
    app('copilot'),
    app('cursor', { account: '' }),
    app('cursor', { ready: false, canSignIn: true }),
    app('cursor', { runner: 'Unknown' }),
    app('cursor', { desktop: false }),
    app('cursor', { reconnect: true }),
  ]) {
    const { action, current } = setup('cursor', { ready: false, canSignIn: true });
    current.result = invalid;
    await assert.rejects(action(), /DENIED/);
  }
  const changed = setup('cursor');
  changed.current.result = app('cursor', { account: 'other@example.org' });
  await assert.rejects(changed.action(), /STALE/);
  const closed = setup('cursor', { ready: false, canSignIn: true });
  const pending = closed.action();
  closed.current.valid = false;
  await assert.rejects(pending, /DENIED/);
});

test('single-app discovery validates exact inputs and never changes unrelated accounts', async () => {
  const { runners, action } = setup('copilot');
  const calls: object[] = [];
  let rows = [app('cursor')];
  const core = {
    call: async (method: string, input: object) => {
      assert.equal(method, calls.length === 0 ? 'private.agent.startup' : 'agent.list');
      calls.push(input);
      return rows;
    },
  };
  const scan = (input: Record<string, unknown>) => runners.list(input, core, () => true);
  for (const data of [{ ID: 'cursor' }, { id: 'other' }, { id: 'cursor', account: 'other' }])
    await assert.rejects(scan(data), /INVALID_INPUT/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await scan({ id: 'cursor' }), rows);
  assert.deepEqual(calls, [{ id: 'cursor' }]);
  assert.deepEqual(await action(), app('copilot'));
  for (const invalid of [[], [app('copilot')], [app('cursor'), app('cursor')]]) {
    runners.presented([app('cursor')], 'cursor');
    rows = invalid;
    await assert.rejects(scan({ id: 'cursor' }), /DENIED/);
    await assert.rejects(action('agent.connect', { id: 'cursor' }), /STALE/);
    assert.deepEqual(await action(), app('copilot'));
  }
  rows = [app('cursor')];
  await scan({});
  await assert.rejects(action(), /STALE/);
});

test('only the first scoped discovery per provider and window requests a startup binding', async () => {
  const runners = new RunnerActions();
  const calls: [string, object][] = [];
  const core = {
    call: async (method: string, input: object) => {
      calls.push([method, input]);
      return 'id' in input ? [app(String(input.id))] : [];
    },
  };
  const cursor = { id: 'cursor' };
  const codex = { id: 'codex' };
  await runners.list({}, core, () => true);
  await assert.rejects(
    runners.list(cursor, core, () => false),
    /DENIED/,
  );
  const first = runners.list(cursor, core, () => true);
  await runners.list(cursor, core, () => true);
  await assert.rejects(first, /STALE/);
  runners.cancelAll();
  await runners.list(cursor, core, () => true);
  await runners.list(codex, core, () => true);
  await new RunnerActions().list(cursor, core, () => true);
  assert.deepEqual(calls, [
    ['agent.list', {}],
    ['private.agent.startup', cursor],
    ['agent.list', cursor],
    ['agent.list', cursor],
    ['private.agent.startup', codex],
    ['private.agent.startup', cursor],
  ]);
});

test('delayed discovery cannot restore old sign-in state after a successful connection', async () => {
  const { runners, action, current, calls } = setup('cursor', { ready: false, canSignIn: true });
  const id = 'cursor';
  let finish!: (rows: unknown) => void;
  const core = {
    call: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  };
  const old = runners.list({ id }, core, () => true);
  await action();
  finish([current.app]);
  await assert.rejects(old, /STALE/);
  current.app = app(id);
  await action();
  assert.deepEqual(calls.at(-1), ['agent.connect', { id, account: 'dev@example.org' }]);
});

test('opening a verified application and installing a CLI that the core offers are distinct actions', async () => {
  const open = setup('cursor', { ready: false });
  await open.action('agent.open');
  assert.deepEqual(open.calls, [
    ['private.agent.inspect', { id: 'cursor' }],
    ['private.agent.launch', { id: 'cursor' }],
  ]);
  await assert.rejects(setup('codex').action('agent.open'), /DENIED/);
  const build = { version: '1.2.3', source: 'example.org', size: 1 };
  // Codex needs no desktop app.
  for (const [id, state] of [
    ['copilot', { ready: false }],
    ['cursor', { version: '2' }],
    ['codex', { ready: false, installed: false }],
  ] as const) {
    const install = setup(id, { ...state, install: build });
    // The download goes on in the core until it says that it is done.
    install.downloads.push(false, false);
    assert.equal(await install.action('agent.install'), true);
    assert.deepEqual(install.calls, [
      ['private.agent.inspect', { id }],
      ...Array.from({ length: 3 }, () => ['private.agent.install', { id }]),
    ]);
  }
  await assert.rejects(setup('copilot').action('agent.install'), /DENIED/);
  await assert.rejects(setup('copilot', { id: 'cursor', install: build }).action('agent.install'), /DENIED/);
});

test('untrusted renderer input, substituted accounts, changed identities and stale windows fail closed', async () => {
  const { action, calls } = setup();
  for (const data of [
    { id: 'toString' },
    { id: 'private.agent.launch' },
    { id: 'copilot', path: 'unsigned' },
    { id: 'cursor', account: 'other' },
    { id: 'cursor', ID: 'codex' },
  ]) {
    await assert.rejects(action('agent.connect', data), /INVALID_INPUT/);
  }
  assert.deepEqual(calls, []);
  for (const data of [
    { runner: 'Other' },
    { account: 'alice\nSign in' },
    { account: '' },
    { desktop: false },
    { installed: false },
    { id: 'cursor' },
    { account: 'other@example.org' },
    { ready: false, canSignIn: true },
  ]) {
    const state = setup();
    state.current.result = app('claude-desktop', data);
    await assert.rejects(state.action(), /DENIED|STALE/);
    assert.deepEqual(state.calls, [['agent.connect', { id: 'claude-desktop', account: 'dev@example.org' }]]);
  }
  const duplicate = setup();
  duplicate.runners.presented([duplicate.current.app, duplicate.current.app]);
  await assert.rejects(duplicate.action(), /STALE/);
  const stale = setup();
  const pending = stale.action();
  stale.current.valid = false;
  await assert.rejects(pending, /DENIED/);
  assert.equal(stale.calls.length, 1);
});

function logins() {
  const runners = new RunnerActions();
  const apps = [app('cursor'), app('copilot')];
  runners.presented(apps);
  const calls: string[] = [];
  const pending = new Map<
    string,
    { signal: AbortSignal; finish: (value: unknown) => void; fail: (err: Error) => void }
  >();
  const client = {
    call: async (method: string, input: object, signal?: AbortSignal) => {
      const { id } = input as { id: string };
      calls.push(method + '/' + id);
      assert.equal(method, 'agent.connect');
      assert(signal);
      return new Promise<unknown>((finish, fail) => pending.set(id, { signal, finish, fail }));
    },
  };
  const run = (id: string, action: 'agent.connect' | 'agent.switch' | 'agent.cancel' = 'agent.connect') =>
    runners.run(action, { id }, client, () => true);
  return { runners, run, calls, pending };
}

test('cancel interrupts a switch even if a subsequent discovery loses that provider', async () => {
  const { run, calls, pending, runners } = logins();
  runners.presented([
    app('cursor', { local: true, alternate: app('cursor', { ready: false, canSignIn: true }) }),
  ]);
  const first = run('cursor', 'agent.switch');
  await assert.rejects(run('cursor'), /BUSY/);
  runners.presented([]);
  const stop = run('cursor', 'agent.cancel');
  assert(pending.get('cursor')?.signal.aborted);
  pending.get('cursor')!.fail(new Error('CANCELLED'));
  await assert.rejects(first, /CANCELLED/);
  assert.equal(await stop, true);
  assert.equal(await run('cursor', 'agent.cancel'), false);
  assert.deepEqual(calls, ['agent.connect/cursor']);
});

test('sign-in cancellation reaches the first request and navigation invalidates a late success', async () => {
  const { runners, run, pending, calls } = logins();
  runners.presented([app('cursor', { ready: false, canSignIn: true })]);
  const first = run('cursor');
  assert.deepEqual(calls, ['agent.connect/cursor']);
  const cancel = run('cursor', 'agent.cancel');
  assert(pending.get('cursor')?.signal.aborted);
  pending.get('cursor')!.fail(new Error('CANCELLED'));
  await assert.rejects(first, /CANCELLED/);
  assert.equal(await cancel, true);
  const retry = run('cursor');
  runners.cancelAll();
  pending.get('cursor')!.finish(app('cursor'));
  await assert.rejects(retry, /DENIED/);
  await assert.rejects(run('cursor'), /STALE/);
});

test('cancel affects only the corresponding provider and waits for its core job to exit', async () => {
  const { run, pending } = logins();
  const first = run('cursor');
  const second = run('copilot');
  await assert.rejects(run('cursor'), /BUSY/);
  const cancel = run('cursor', 'agent.cancel');
  assert(pending.get('cursor')?.signal.aborted);
  assert(!pending.get('copilot')?.signal.aborted);
  await assert.rejects(run('cursor'), /BUSY/);
  pending.get('cursor')!.fail(new Error('DENIED'));
  await assert.rejects(first, /CANCELLED/);
  assert.equal(await cancel, true);
  pending.get('copilot')!.finish(app('copilot'));
  assert.deepEqual(await second, app('copilot'));
  const retry = run('cursor');
  await Promise.resolve();
  assert(!pending.get('cursor')?.signal.aborted);
  pending.get('cursor')!.finish(app('cursor'));
  assert.deepEqual(await retry, app('cursor'));
});

test('late cancellation respects committed success and closing the window cancels remaining providers', async () => {
  const { runners, run, pending } = logins();
  const first = run('cursor');
  const second = run('copilot');
  await Promise.resolve();
  const cancel = run('cursor', 'agent.cancel');
  pending.get('cursor')!.finish(app('cursor'));
  assert.deepEqual(await first, app('cursor'));
  assert.equal(await cancel, false);
  runners.cancelAll();
  assert(pending.get('copilot')?.signal.aborted);
  pending.get('copilot')!.fail(new Error('OUTCOME_UNKNOWN'));
  await assert.rejects(second, /OUTCOME_UNKNOWN/);
});

test('core cancellation sends exactly one native request ID and no provider-supplied identifier', async (t) => {
  const core = new Core();
  const messages: { id: string; method: string; input: object }[] = [];
  t.mock.method(
    core as unknown as { write: (data: (typeof messages)[number]) => void },
    'write',
    (data: (typeof messages)[number]) => messages.push(data),
  );
  const control = new AbortController();
  const first = core.call('agent.connect', { id: 'cursor' }, control.signal);
  const other = core.call('agent.connect', { id: 'copilot' });
  control.abort();
  control.abort();
  assert.throws(() => core.call('agent.connect', { id: 'cursor' }, control.signal), /CANCELLED/);
  assert.deepEqual(
    messages.map((m) => m.method),
    ['agent.connect', 'agent.connect', 'cancel'],
  );
  assert.deepEqual(messages[2]!.input, { id: messages[0]!.id });
  assert.notEqual(messages[0]!.id, messages[1]!.id);
  const result = Promise.all([
    assert.rejects(first, /OUTCOME_UNKNOWN/),
    assert.rejects(other, /OUTCOME_UNKNOWN/),
  ]);
  await core.stop();
  await result;
});
