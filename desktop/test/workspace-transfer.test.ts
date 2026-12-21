import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessageBoxOptions } from 'electron';
import { requestTransfer, verifyImportedTracker } from '../src/workspace/transfer.ts';
import { rendererMethods } from '../src/workspace/renderer-methods.ts';

const inventory = { services: 3, trackers: 2, accounts: 4, runs: 5 };
function setup(change: object = {}) {
  const calls: [string, object][] = [];
  const dialogs: MessageBoxOptions[] = [];
  const current = { valid: true, approve: true, revoke: false };
  const call = async (method: string, args: object) => {
    calls.push([method, args]);
    if (method === 'migration.inspect')
      return { ...inventory, code: 'EXPORTER_REQUIRED', schema: 132, ...change };
    return { imported: { history: { inventory: 5 } } };
  };
  const request = (input: object) =>
    requestTransfer(
      async (options) => {
        dialogs.push(options);
        if (current.revoke) current.valid = false;
        return { response: current.approve ? 1 : 0 };
      },
      input,
      () => current.valid,
      { call },
    );
  return { calls, dialogs, request, current };
}

test('only reviewed transfer is public, and archive endpoints are available', () => {
  assert(!rendererMethods.some((method) => method.startsWith('private.')));
  assert(rendererMethods.includes('migration.transfer'));
  assert(rendererMethods.includes('migration.archive'));
  assert(rendererMethods.includes('migration.trackers'));
  assert(rendererMethods.includes('migration.verify'));
  assert(rendererMethods.includes('migration.items'));
});
test('the reviewed scope and trusted counts reach the private transfer only after consent', async () => {
  for (const scope of ['all', 'trackers', 'history', 'services']) {
    const { request, dialogs, calls } = setup();
    await request({ scope });
    assert.equal(dialogs.length, 1);
    const choice = dialogs[0]!;
    assert.equal(choice.defaultId, 0);
    assert.equal(choice.cancelId, 0);
    assert.equal(choice.detail?.includes('3 services'), scope === 'all' || scope === 'services');
    assert.equal(choice.detail?.includes('2 ticket systems'), scope === 'all' || scope === 'trackers');
    assert.equal(choice.detail?.includes('5 runs'), scope === 'all' || scope === 'history');
    assert.deepEqual(calls, [
      ['migration.inspect', {}],
      ['private.migration.transfer', { scope, ...inventory }],
    ]);
  }
});
test('overrides, duplicate fields, stale frames and cancellations cannot transfer data', async () => {
  const { request, calls, dialogs, current } = setup();
  for (const input of [
    { scope: 'all', path: 'untrusted' },
    { scope: 'all', Scope: 'history' },
    { scope: 'unknown' },
    { scope: 'all', services: 30 },
    { approval: true },
  ]) {
    await assert.rejects(request(input), /INVALID_INPUT/);
  }
  current.valid = false;
  await assert.rejects(request({ scope: 'all' }), /DENIED/);
  assert.equal(calls.length, 0);
  assert.equal(dialogs.length, 0);
  current.valid = true;
  current.approve = false;
  await assert.rejects(request({ scope: 'services' }), /CANCELLED/);
  current.approve = true;
  current.revoke = true;
  await assert.rejects(request({ scope: 'history' }), /DENIED/);
  assert.deepEqual(calls, [
    ['migration.inspect', {}],
    ['migration.inspect', {}],
  ]);
});
test('changed source, busy lock and simultaneous requests stop before approval', async () => {
  for (const change of [
    { code: 'SOURCE_BUSY' },
    { schema: 131 },
    { services: -1 },
    { runs: '5' },
    { code: 'TRUST_FAILED' },
  ]) {
    const { request, dialogs } = setup(change);
    await assert.rejects(request({ scope: 'all' }), /SOURCE_BUSY|UNAVAILABLE/);
    assert.equal(dialogs.length, 0);
  }
  const { request, calls } = setup();
  const first = request({ scope: 'services' });
  await assert.rejects(request({ scope: 'all' }), /DENIED/);
  await first;
  assert.equal(calls.length, 2);
});

const tracker = {
  id: 'A'.repeat(26),
  provider: 'github',
  host: 'github.com',
  account: '…1234',
  reason: 'verify',
};
function activation(change: object = {}) {
  const calls: [string, object][] = [];
  const dialogs: MessageBoxOptions[] = [];
  const current = { valid: true, revoke: false, approve: true };
  const call = async (method: string, input: object) => {
    calls.push([method, input]);
    if (method === 'migration.trackers') return [{ ...tracker, ...change }];
    return true;
  };
  const request = (scope: string, extra: object = {}) =>
    verifyImportedTracker(
      async (options) => {
        dialogs.push(options);
        if (current.revoke) current.valid = false;
        return { response: current.approve ? 1 : 0 };
      },
      { id: tracker.id, scope, ...extra },
      () => current.valid,
      { call },
    );
  return { calls, dialogs, current, request };
}
test('verification confirms a fresh masked account, provider host and exact normalized scopes', async () => {
  const github = activation();
  await github.request('Example/API, Example/Web');
  assert.deepEqual(github.calls, [
    ['migration.trackers', {}],
    ['private.migration.verify', { id: tracker.id, scope: 'example/api,example/web' }],
  ]);
  assert(github.dialogs[0]!.detail?.includes('api.github.com'));
  assert(github.dialogs[0]!.detail?.includes('…1234'));
  assert(github.dialogs[0]!.detail?.includes('example/api, example/web'));
  assert.equal(github.dialogs[0]!.defaultId, 0);
  const jira = activation({ provider: 'jira', host: 'example.atlassian.net', account: '…2' });
  await jira.request('APP, OPS');
  assert.deepEqual(jira.calls[1], ['private.migration.verify', { id: tracker.id, scope: 'APP,OPS' }]);
  assert(jira.dialogs[0]!.detail?.includes('example.atlassian.net'));
});
test('inactive, linked, missing or mismatched imported records cannot be activated', async () => {
  for (const row of [
    { id: 'B'.repeat(26) },
    { reason: 'sign_in' },
    { reason: 'review' },
    { reason: 'linked' },
    { host: 'github.com.invalid' },
    { provider: 'jira', host: 'example.atlassian.net.invalid' },
    { account: 'raw account' },
    { account: '…12\n3' },
  ]) {
    const { request, calls, dialogs } = activation(row);
    await assert.rejects(request('owner/api'), /STALE|DENIED/);
    assert.deepEqual(calls, [['migration.trackers', {}]]);
    assert.equal(dialogs.length, 0);
  }
});
test('invalid scopes, forged fields, refusal and revocation never send a stored credential', async () => {
  const { request, current, calls, dialogs } = activation();
  for (const extra of [
    { Scope: 'danger/repo' },
    { host: 'other' },
    { token: 'untrusted' },
    { id: '../row' },
    { account: 'other' },
  ]) {
    await assert.rejects(request('owner/api', extra), /INVALID_INPUT/);
  }
  for (const scope of [
    'test/..',
    'x/a,X/A',
    'x/a,',
    'x/a\nallowed',
    'x/a/other',
    '*',
    'APP',
    Array.from({ length: 21 }, (_, i) => 'x/' + i).join(','),
  ]) {
    await assert.rejects(request(scope), /INVALID_INPUT/);
  }
  assert.equal(dialogs.length, 0);
  current.approve = false;
  await assert.rejects(request('owner/api'), /CANCELLED/);
  current.approve = true;
  current.revoke = true;
  await assert.rejects(request('owner/api'), /DENIED/);
  assert(calls.every(([name]) => name === 'migration.trackers'));
});
