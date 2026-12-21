import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessageBoxOptions } from 'electron';
import { rendererMethods } from '../src/workspace/renderer-methods.ts';
import { runnerAction, selectedApp } from '../src/workspace/runner.ts';

const providers = [
  ['claude-desktop', 'Claude Desktop', 'Claude Code'],
  ['cursor', 'Cursor', 'Cursor Agent CLI'],
  ['antigravity', 'Antigravity', 'Antigravity CLI'],
  ['copilot', 'GitHub Copilot', 'GitHub Copilot CLI'],
] as const;

function setup(id = 'claude-desktop', state: object = {}) {
  const calls: [string, object][] = [];
  const dialogs: MessageBoxOptions[] = [];
  const current = { valid: true, response: 1, launch: true };
  const app = {
    ...selectedApp({ id }),
    installed: true,
    desktop: id !== 'codex',
    account: 'dev@example.org',
    ready: true,
    ...state,
  };
  const call = async (method: string, data: object) => {
    calls.push([method, data]);
    if (method === 'agent.list') return [app];
    if (method === 'private.agent.launch') return current.launch;
    return true;
  };
  const action = (
    name: Parameters<typeof runnerAction>[0] = 'agent.connect',
    input: Record<string, unknown> = { id },
  ) =>
    runnerAction(
      name,
      input,
      { call },
      () => current.valid,
      async (options) => {
        dialogs.push(options);
        return { response: current.response };
      },
    );
  return { calls, dialogs, action, current };
}

test('preload and main exclude private methods, including GUI launch and installation', () => {
  assert(!rendererMethods.some((key) => key.startsWith('private.')));
  assert(rendererMethods.includes('agent.open'));
  assert(rendererMethods.includes('agent.install'));
});
for (const [id, name, runner] of providers) {
  test(id + ' opens a verified app and binds only the approved runner account', async () => {
    const { calls, dialogs, action } = setup(id);
    await action();
    assert.deepEqual(calls, [
      ['agent.list', {}],
      ['private.agent.launch', { id }],
      ['agent.connect', { id, account: 'dev@example.org' }],
    ]);
    assert.equal(dialogs.length, 1);
    assert(dialogs[0]!.message.includes(name));
    assert(dialogs[0]!.message.includes(runner));
    assert(dialogs[0]!.detail?.includes('dev@example.org'));
    assert.equal(dialogs[0]!.buttons?.[1], 'Use ' + runner);
    assert.equal(dialogs[0]!.defaultId, 0);
  });
}
test('Codex keeps its managed channel without launching an unrelated application', async () => {
  const { calls, action } = setup('codex', { ready: false, canSignIn: true });
  await action();
  assert.deepEqual(calls, [
    ['agent.list', {}],
    ['agent.connect', { id: 'codex', account: '' }],
  ]);
  await assert.rejects(action('agent.open'), /DENIED/);
});
test('opening a desktop app works independently from sign-in and passing a prompt', async () => {
  const { calls, action } = setup('cursor', { ready: false });
  await action('agent.open');
  assert.deepEqual(calls, [
    ['agent.list', {}],
    ['private.agent.launch', { id: 'cursor' }],
  ]);
  await assert.rejects(action(), /DENIED/);
});
test('only the eligible Copilot package can be installed with native consent', async () => {
  const { calls, dialogs, action } = setup('copilot', {
    ready: false,
    canInstall: true,
  });
  await action('agent.install');
  assert.deepEqual(calls, [
    ['agent.list', {}],
    ['private.agent.install', { id: 'copilot' }],
  ]);
  assert(dialogs[0]!.message.includes('1.0.129'));
  assert(dialogs[0]!.detail?.includes('@github/copilot-darwin-arm64'));
  await assert.rejects(setup('copilot').action('agent.install'), /DENIED/);
  await assert.rejects(setup('cursor', { ready: false, canInstall: true }).action('agent.install'), /DENIED/);
});
test('untrusted renderer fields, unverified applications and substituted runners never obtain approval', async () => {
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
  ]) {
    const state = setup('claude-desktop', data);
    await assert.rejects(state.action(), /DENIED/);
    assert.deepEqual(state.dialogs, []);
    assert.deepEqual(state.calls, [['agent.list', {}]]);
  }
});
test('revocation, cancellation and failed launch stop connection', async () => {
  const blocked = setup();
  blocked.current.response = 0;
  await assert.rejects(blocked.action(), /CANCELLED/);
  assert.deepEqual(blocked.calls, [['agent.list', {}]]);
  const stale = setup();
  const pending = stale.action();
  stale.current.valid = false;
  await assert.rejects(pending, /DENIED/);
  assert.deepEqual(stale.calls, [['agent.list', {}]]);
  const failed = setup();
  failed.current.launch = false;
  await assert.rejects(failed.action(), /DENIED/);
  assert.deepEqual(failed.calls, [
    ['agent.list', {}],
    ['private.agent.launch', { id: 'claude-desktop' }],
  ]);
});
