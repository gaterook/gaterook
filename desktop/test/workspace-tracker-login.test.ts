import assert from 'node:assert/strict';
import test from 'node:test';
import { rendererMethods } from '../src/workspace/renderer-methods.ts';
import { TrackerLogins } from '../src/workspace/tracker-login.ts';

const begin = { provider: 'github', method: 'signin' };
test('only a named provider is forwarded to native browser sign-in', async () => {
  const logins = new TrackerLogins();
  const calls: unknown[] = [];
  const core = {
    call: async (method: string, input: object) => {
      calls.push([method, input]);
      return [];
    },
  };
  assert(!rendererMethods.some((m) => m.startsWith('private.integration.')));
  for (const input of [
    {},
    { ...begin, provider: 'example' },
    { ...begin, url: 'https://example.invalid' },
    { ...begin, token: 'untrusted' },
    { ...begin, scope: 'new' },
    { ...begin, method: 'SIGNIN' },
    { provider: 'github' },
    { ...begin, id: '' },
    { ...begin, id: ['account'] },
  ]) {
    await assert.rejects(
      logins.begin(
        input,
        core,
        () => true,
        () => {},
      ),
      /INVALID_INPUT/,
    );
  }
  await assert.rejects(
    logins.begin(
      begin,
      core,
      () => false,
      () => {},
    ),
    /CANCELLED/,
  );
  assert.deepEqual(calls, []);
  await logins.begin(
    begin,
    core,
    () => true,
    () => {},
  );
  await logins.begin(
    { ...begin, id: 'account' },
    core,
    () => true,
    () => {},
  );
  assert.deepEqual(calls, [
    ['private.integration.signin', { provider: 'github' }],
    ['private.integration.signin', { provider: 'github', id: 'account' }],
  ]);
});

test('cancelling during setup never starts the browser or clears other credentials', async () => {
  const logins = new TrackerLogins();
  const gate = Promise.withResolvers<void>();
  const calls: unknown[] = [];
  const core = {
    call: async (method: string, input: object) => {
      calls.push([method, input]);
      return [];
    },
  };
  const wait = logins.begin(
    begin,
    core,
    () => true,
    () => gate.promise,
  );
  await assert.rejects(
    logins.begin(
      begin,
      core,
      () => true,
      () => {},
    ),
    /BUSY/,
  );
  const cancelled = logins.cancel({ provider: 'github' }, core);
  gate.resolve();
  await assert.rejects(wait, /CANCELLED/);
  await cancelled;
  assert.deepEqual(calls, [['integration.cancel', { provider: 'github' }]]);
});

test('navigation interrupts both pending callbacks and drops late results', async () => {
  const logins = new TrackerLogins();
  const gate = Promise.withResolvers<unknown>();
  const signals: AbortSignal[] = [];
  const core = {
    call: async (_method: string, _input: object, signal?: AbortSignal) => {
      signals.push(signal!);
      return gate.promise;
    },
  };
  const pending = ['github', 'jira'].map((provider) =>
    logins.begin(
      { ...begin, provider },
      core,
      () => true,
      () => {},
    ),
  );
  await Promise.resolve();
  assert.equal(signals.length, 2);
  logins.cancelAll();
  assert(signals.every((signal) => signal.aborted));
  gate.resolve([{ pending: true }]);
  await Promise.all(pending.map((item) => assert.rejects(item, /CANCELLED/)));
});
