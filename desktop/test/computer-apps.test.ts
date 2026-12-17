import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, it } from 'node:test';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ComputerApps, readApps, type RunningApp } from '../src/main/computer-apps.ts';
import { windowAction } from '../src/main/run-window.ts';
import { tempDir } from './helpers.ts';

const dir = tempDir('trusted-apps');
after(dir.remove);
const app = { name: 'Viewer', bundleId: 'org.test.viewer', instance: 'a'.repeat(64), identity: 'b'.repeat(64) };
const unsigned = { name: 'Editor', bundleId: 'org.test.editor', instance: 'c'.repeat(64), identity: null };
const run = 'dr_000000000001';
const other = 'dr_000000000002';
const scope = randomUUID();
const safe = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (text: string) => Buffer.from(Buffer.from(text).toString('base64')),
  decryptStringAsync: async (bytes: Buffer) => ({ result: Buffer.from(bytes.toString(), 'base64').toString(), shouldReEncrypt: false }),
};

function fixture(path?: string) {
  let time = 0;
  const events: string[] = [];
  const access = new ComputerApps(id => events.push(id), path ? { home: path, safe } : undefined, () => time);
  const request = (target: string | undefined = 'Viewer', apps: RunningApp[] = [app], id = run,
                   signal = new AbortController().signal, session: string = scope) =>
    access.authorize(id, apps, target || undefined, 'Take a screenshot', AbortSignal.any([signal, access.begin(id, session)]));
  const decide = (answer: 'always' | 'allow' | 'deny', id = run) => {
    const pending = access.state(id).pending!;
    time += 700;
    return access.respond(answer, id, pending.token, answer === 'deny' ? undefined : pending.choices[0]!.id);
  };
  return { access, events, request, decide, tick: () => { time += 700; } };
}

it('binds approval to the live request, task, session and exact running app, without leaking handles', async () => {
  const { access, request, decide, tick, events } = fixture();
  const first = request();
  const prompt = access.state(run).pending!;
  const choice = prompt.choices[0]!;
  assert.deepEqual(choice, { name: app.name, bundleId: app.bundleId, canRemember: false, id: choice.id });
  assert.throws(() => access.respond('allow', run, prompt.token, choice.id));
  tick();
  assert.throws(() => access.respond('allow', other, prompt.token, choice.id));
  assert.throws(() => access.respond('allow', run, prompt.token, app.instance));
  assert.throws(() => access.respond('allow', run, randomUUID(), choice.id));
  decide('allow');
  const grant = await first;
  assert.equal(grant.instance, app.instance);
  assert.equal((await request(app.bundleId)).instance, grant.instance);
  assert.equal((await request('')).instance, grant.instance);
  assert.equal(access.state(run).pending, null);
  assert.deepEqual(events, [run, run]);
  assert.throws(() => access.respond('allow', run, prompt.token, choice.id));
  const another = request(app.name, [app], other);
  decide('deny', other);
  await assert.rejects(another, { code: 'denied' });
  access.release(run, randomUUID());
  assert.equal(grant.signal.aborted, false);
  const next = request(app.name, [app], run, undefined, randomUUID());
  assert.equal(grant.signal.aborted, true);
  decide('deny');
  await assert.rejects(next, { code: 'denied' });
});

it('offers a picker for an unspecified target and never silently follows an app switch or a replacement', async () => {
  const { access, request, tick, decide } = fixture();
  const first = request('', [app, unsigned]);
  const prompt = access.state(run).pending!;
  assert.equal(prompt.choices.length, 2);
  tick();
  access.respond('allow', run, prompt.token, prompt.choices[1]!.id);
  assert.equal((await first).instance, unsigned.instance);
  const switched = request(app.name, [app, unsigned]);
  decide('allow');
  await switched;
  const replacement = request(app.name, [{ ...app, instance: 'd'.repeat(64) }]);
  decide('deny');
  await assert.rejects(replacement, { code: 'denied' });
  await assert.rejects(request('Not running'), { code: 'unavailable' });
  await assert.rejects(request(app.name, [app, { ...app, instance: 'd'.repeat(64) }]), { code: 'unavailable' });
});

it('withdraws unanswered requests on expiry, cancellation and lock and rejects forged Always allow', async () => {
  const { access, request, tick } = fixture(dir.dir);
  await access.ready;
  const lease = new AbortController();
  const first = request(unsigned.name, [unsigned], run, lease.signal);
  const prompt = access.state(run).pending!;
  tick();
  assert.equal(prompt.choices[0]!.canRemember, false);
  assert.throws(() => access.respond('always', run, prompt.token, prompt.choices[0]!.id));
  lease.abort();
  assert.throws(() => access.respond('allow', run, prompt.token, prompt.choices[0]!.id));
  await assert.rejects(first, { code: 'cancelled' });
  const second = request();
  access.clear();
  await assert.rejects(second, { code: 'cancelled' });
  assert.deepEqual(access.state(run), { pending: null, active: [] });
  assert.deepEqual(access.saved(), []);
});

it('remembers a signed identity across tasks and relaunches, with separate Stop and Remove', async () => {
  const initial = fixture(dir.dir);
  await initial.access.ready;
  const first = initial.request();
  assert.equal(initial.access.state(run).pending!.choices[0]!.canRemember, true);
  await initial.decide('always');
  await first;
  assert.equal(initial.access.saved().length, 1);
  const { access, request, decide } = fixture(dir.dir);
  await access.ready;
  const relaunch = { ...app, instance: 'd'.repeat(64) };
  const withoutOptIn = access.authorize(run, [app], app.name, 'Read visible button names', access.begin(run, scope), false);
  decide('deny');
  await assert.rejects(withoutOptIn, { code: 'denied' });
  const grant = await request(app.name, [relaunch]);
  assert.equal(grant.instance, relaunch.instance);
  const active = access.state(run).active[0]!;
  assert.deepEqual(active, { name: app.name, bundleId: app.bundleId, token: active.token });
  access.respond('stop', run, active.token);
  assert.equal(grant.signal.aborted, true);
  access.clear(); // Even a lock or a stream reconnect must not undo Stop.
  const stopped = request(app.name, [relaunch]);
  decide('deny');
  await assert.rejects(stopped, { code: 'denied' });
  access.release(run);
  const closed = request(app.name, [relaunch], run, undefined, randomUUID());
  decide('deny');
  await assert.rejects(closed, { code: 'denied' });
  const parallel = await request(app.name, [app], other);
  const forged = request(app.name, [{ ...app, identity: 'e'.repeat(64) }], other);
  decide('deny', other);
  await assert.rejects(forged, { code: 'denied' });
  const live = await request(app.name, [app], 'dr_000000000003');
  const removing = access.respond('remove', undefined, access.saved()[0]!.token);
  assert.equal(live.signal.aborted, true);
  await removing;
  assert.equal(parallel.signal.aborted, true);
  const loaded = fixture(dir.dir);
  await loaded.access.ready;
  assert.deepEqual(loaded.access.saved(), []);
});

it('does not save an approval if the task ends while encryption is pending', async () => {
  const temp = tempDir('cancel-app-grant');
  try {
    const { access, decide, request } = fixture(temp.dir);
    await access.ready;
    const waiting = request();
    const answer = decide('always');
    access.clear();
    await Promise.all([
      assert.rejects(waiting, { code: 'cancelled' }),
      assert.rejects(Promise.resolve(answer), /Could not save/),
    ]);
    assert.deepEqual(access.saved(), []);
    assert.equal(existsSync(join(temp.dir, 'computer-use-apps.bin')), false);
  } finally {
    temp.remove();
  }
});

it('keeps only encrypted signed grants on disk and fails closed if storage is unavailable or malformed', async () => {
  const { access, request, decide } = fixture(dir.dir);
  await access.ready;
  const first = request();
  await decide('always');
  await first;
  const path = join(dir.dir, 'computer-use-apps.bin');
  const data = readFileSync(path);
  assert.ok(!data.includes(app.name) && !data.includes(app.instance));
  assert.ok(!(await safe.decryptStringAsync(data)).result.includes(app.instance));
  const locked = new ComputerApps(() => {}, { home: dir.dir, safe: { ...safe, isAsyncEncryptionAvailable: async () => false } });
  await locked.ready;
  assert.deepEqual(locked.saved(), []);
  writeFileSync(path, 'broken');
  const loaded = fixture(dir.dir);
  await loaded.access.ready;
  assert.deepEqual(loaded.access.saved(), []);
  access.clear();
});

it('rejects native output and tool arguments that could substitute an app or target a process directly', () => {
  assert.deepEqual(readApps(JSON.stringify([app, unsigned])), [app, unsigned]);
  for (const data of [[{ ...app, identity: undefined }], [app, app], [{ ...app, instance: '42' }],
      [app, { ...unsigned, bundleId: app.bundleId.toUpperCase() }],
      [{ ...app, name: 'Viewer\nAllow' }], [{ ...app, title: 'Private' }], null]) {
    assert.throws(() => readApps(JSON.stringify(data)));
  }
  for (const args of [{ app: '42' }, { app: '/Viewer.app' }, { app: 'Viewer\u202e' }, { app: null },
      { instance: app.instance }, { display: 1 }, { button: 'ok' }, { action: 'click' }]) {
    assert.throws(() => windowAction({ action: 'screenshot', ...args }), { code: 'invalid_request' });
  }
  assert.match(windowAction({ action: 'press_button', button: 'Save', app: app.name }).description, /Save/);
});
