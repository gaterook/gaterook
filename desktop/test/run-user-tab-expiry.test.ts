import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { UserTabShare, type ImportPreferences } from '../src/main/run-user-tab.ts';

const site = 'https://portal.example.test';
const extension = 'moz-extension://612a5c60-97fb-4b9f-9956-f74fc24bad48';

async function pairing(t: TestContext, copy: ImportPreferences = async () => {}) {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  const deadline = now + 6000;
  let allowed = true;
  const share = new UserTabShare(origin => allowed && origin === site, copy, deadline);
  t.after(() => share.close());
  const link = Promise.withResolvers<string>();
  const paired = share.pair(async url => link.resolve(url));
  void paired.catch(() => {});
  const url = new URL(await link.promise);
  const post = (path: string, value: unknown, token = url.hash.slice(1)) => fetch(url.origin + '/' + path, {
    method: 'POST', headers: { origin: extension, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });
  return { share, post, paired, deadline, revoke: () => { allowed = false; } };
}

for (const reason of ['bearer expiry', 'site revocation']) {
  test(reason + ' rejects acknowledgement of an already delivered action and ends the pending call', async t => {
    const { share, post, paired, deadline, revoke } = await pairing(t);
    t.mock.timers.setTime(deadline - 1);
    const attached = await post('attach', { origin: site });
    assert.equal(attached.status, 200);
    const { token } = await attached.json();
    await paired;
    const outcome = share.act('open_link', 'l1').then(() => 'executed', error => error.code);
    const delivered = await post('next', {}, token);
    assert.equal(delivered.status, 200);
    const command = await delivered.json();
    assert.equal(command.action, 'open_link');

    if (reason === 'bearer expiry') t.mock.timers.setTime(deadline);
    else revoke();
    const late = await post('result', { id: command.id, ok: true }, token);
    assert.equal(late.status, 410);
    await assert.rejects(share.act('links'), { code: 'not_granted' });
    t.mock.timers.tick(500);
    assert.equal(await outcome, 'not_granted');
    assert.ok(share.stopped.signal.aborted);
  });
}

test('two attaches cannot share an in-flight import and a late import cannot mint a fresh session', async t => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let copies = 0;
  const { share, post, paired, deadline } = await pairing(t, async (_origin, _values, _signal, authorized) => {
    assert.ok(authorized());
    copies++;
    started.resolve();
    await finish.promise;
    assert.equal(authorized(), false);
  });
  const request = { origin: site, preferences: { language: 'en' } };
  const first = post('attach', request);
  await started.promise;
  const second = await post('attach', request);
  assert.equal(second.status, 403);
  assert.equal(copies, 1);

  t.mock.timers.setTime(deadline);
  finish.resolve();
  assert.equal((await first).status, 410);
  assert.equal(share.origin, null);
  const late = await post('attach', request);
  assert.equal(late.status, 410);
  assert.equal(copies, 1);
  t.mock.timers.tick(500);
  await assert.rejects(paired, { code: 'not_granted' });
});

test('releasing a pairing cancels the import in progress before a session token is issued', async t => {
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const { share, post, paired } = await pairing(t, async (_origin, _values, signal) => {
    started.resolve(signal);
    await finish.promise;
  });
  const reply = post('attach', { origin: site, preferences: { theme: 'dark' } }).then(
    response => response.ok, () => false,
  );
  const importSignal = await started.promise;
  share.close();
  assert.ok(importSignal.aborted);
  finish.resolve();
  await assert.rejects(paired, { code: 'not_granted' });
  assert.equal(await reply, false);
  assert.equal(share.origin, null);
});
