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
    account: 'dev@example.org',
    ...state,
  };
}
function setup(id = 'claude-desktop', state: object = {}) {
  const calls: [string, object][] = [];
  const current = { valid: true, app: app(id, state) };
  const client = {
    call: async (method: string, input: object) => {
      calls.push([method, input]);
      if (method === 'private.agent.inspect') return current.app;
      return true;
    },
  };
  const runners = new RunnerActions();
  runners.presented([current.app]);
  const action = (
    method: Parameters<RunnerActions['run']>[0] = 'agent.connect',
    input: Record<string, unknown> = { id },
  ) => runners.run(method, input, client, () => current.valid);
  return { calls, current, action, runners };
}

test('only explicit runner actions require a trusted click; discovery stays automatic and private calls stay hidden', () => {
  assert(!rendererMethods.some((key) => key.startsWith('private.')));
  const clicks = new RunnerClick();
  for (const name of [
    'agent.open',
    'agent.install',
    'agent.locate',
    'agent.connect',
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
      assert.equal(await action(), true);
      assert.deepEqual(calls, [
        ['private.agent.inspect', { id }],
        ['agent.connect', { id, account: 'dev@example.org' }],
      ]);
    },
  );
  test(id + ' starts a dedicated browser sign-in when no managed account is ready', async () => {
    const { calls, action } = setup(id, { ready: false, canSignIn: true });
    await action();
    assert.deepEqual(calls, [
      ['private.agent.inspect', { id }],
      ['agent.connect', { id, account: '' }],
    ]);
  });
}

test('opening a verified application and explicitly installing the eligible Copilot package are distinct actions', async () => {
  const open = setup('cursor', { ready: false });
  await open.action('agent.open');
  assert.deepEqual(open.calls, [
    ['private.agent.inspect', { id: 'cursor' }],
    ['private.agent.launch', { id: 'cursor' }],
  ]);
  await assert.rejects(setup('codex').action('agent.open'), /DENIED/);
  const install = setup('copilot', { ready: false, canInstall: true });
  await install.action('agent.install');
  assert.deepEqual(install.calls, [
    ['private.agent.inspect', { id: 'copilot' }],
    ['private.agent.install', { id: 'copilot' }],
  ]);
  for (const invalid of [
    setup('copilot'),
    setup('copilot', { ready: false, version: '1', canInstall: true }),
    setup('cursor', { ready: false, canInstall: true }),
  ]) {
    await assert.rejects(invalid.action('agent.install'), /DENIED/);
  }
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
    Object.assign(state.current.app, data);
    await assert.rejects(state.action(), /DENIED|STALE/);
    assert.deepEqual(state.calls, [['private.agent.inspect', { id: 'claude-desktop' }]]);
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

function logins(waitFor: string) {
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
      if (method === waitFor) {
        assert(signal);
        return new Promise<unknown>((finish, fail) => pending.set(id, { signal, finish, fail }));
      }
      return apps.find((a) => a.id === id);
    },
  };
  const run = (id: string, action: 'agent.connect' | 'agent.cancel' = 'agent.connect') =>
    runners.run(action, { id }, client, () => true);
  return { runners, run, calls, pending, apps };
}

test('cancel interrupts verification even if a subsequent discovery loses that provider', async () => {
  const { run, calls, pending, runners, apps } = logins('private.agent.inspect');
  const first = run('cursor');
  runners.presented([]);
  const stop = run('cursor', 'agent.cancel');
  assert(pending.get('cursor')?.signal.aborted);
  pending.get('cursor')!.finish(apps[0]);
  await assert.rejects(first, /CANCELLED/);
  assert.equal(await stop, true);
  assert.equal(await run('cursor', 'agent.cancel'), false);
  assert.deepEqual(calls, ['private.agent.inspect/cursor']);
});

test('cancel affects only the corresponding provider and waits for its core job to exit', async () => {
  const { run, pending } = logins('agent.connect');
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
  pending.get('copilot')!.finish(true);
  assert.equal(await second, true);
  const retry = run('cursor');
  await Promise.resolve();
  assert(!pending.get('cursor')?.signal.aborted);
  pending.get('cursor')!.finish(true);
  assert.equal(await retry, true);
});

test('late cancellation respects committed success and closing the window cancels remaining providers', async () => {
  const { runners, run, pending } = logins('agent.connect');
  const first = run('cursor');
  const second = run('copilot');
  await Promise.resolve();
  const cancel = run('cursor', 'agent.cancel');
  pending.get('cursor')!.finish(true);
  assert.equal(await first, true);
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
