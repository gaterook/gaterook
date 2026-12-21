import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PersonalAccess, approvedOrigin, type AccessHost } from '../src/workspace/access.ts';

const origin = 'https://preview.example.test';
const manifest = JSON.parse(readFileSync(new URL('../browser-extension/manifest.json', import.meta.url), 'utf8'));
const extension =
  'chrome-extension://' +
  createHash('sha256')
    .update(Buffer.from(manifest.key, 'base64'))
    .digest('hex')
    .slice(0, 32)
    .replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
const app = { name: 'Reader', bundleId: 'org.example.reader', identity: '1'.repeat(64), instance: '2'.repeat(64) };

function setup(t: TestContext) {
  const state = {
    generation: 'a'.repeat(26),
    grant: 'b'.repeat(26),
    accepted: false,
    allowed: true,
    permission: true,
    instance: app.instance,
    calls: [] as string[],
    commands: [] as string[],
    clipboard: '',
    confirmations: [] as string[],
    next: '',
    count: 0,
    issued: false,
  };
  const host: AccessHost = {
    core: {
      async call(method, payload) {
        state.calls.push(method);
        const args = payload as Record<string, unknown>;
        if (method === 'private.access.inspect') return { generation: state.generation, agent: 'Codex' };
        if (args['generation'] !== state.generation) throw new Error('STALE');
        if (method === 'private.access.arm') {
          state.issued = true;
          return { grant: state.grant };
        }
        assert.equal(args['grant'], state.grant);
        if (method === 'private.access.poll' && state.next) {
          const action = state.next;
          state.next = '';
          return {
            command: {
              action,
              id: 'one',
              button: action === 'press_button' ? 'Publish' : undefined,
              deadline: Date.now() + 10000,
            },
          };
        }
        if (method === 'private.access.finish') state.count++;
        return {};
      },
    },
    allowed: (id) => state.allowed && id === 'run',
    tabPairing: true,
    mac: true,
    permissions: () => state.permission,
    async copy(link) {
      state.clipboard = link;
      return () => {
        state.clipboard = '';
      };
    },
    async list() {
      return [
        { ...app, instance: state.instance },
        { ...app, name: 'Unsigned', identity: null },
      ];
    },
    async perform(instance, id, action) {
      assert.equal(instance, app.instance);
      assert.match(id, /^dr_[0-9a-f]{12}$/);
      state.commands.push(action);
      return 'Done.';
    },
  };
  const access = new PersonalAccess(host);
  t.after(() => access.revoke());
  const send = (name: string, data: Record<string, unknown> = {}, approve = state.accepted) =>
    access.handle('run', name, data, async (msg) => {
      state.confirmations.push(msg);
      if (!approve) throw new Error('DECLINED');
    });
  const choose = async () => {
    await send('access');
    const apps = await send('apps', {}, true);
    assert(Array.isArray(apps));
    assert.equal(apps.length, 1);
    const choice = apps[0]!;
    assert.deepEqual(Object.keys(choice), ['id', 'name', 'bundleId']);
    return choice.id;
  };
  return { state, send, choose, access };
}

test('selection needs fresh native confirmation, both OS permissions and a verified process instance', async (t) => {
  const { state, send, choose } = setup(t);
  await send('access');
  await assert.rejects(send('apps'), /DECLINED/);
  const choice = await choose();
  await assert.rejects(send('allow', { choice }), /DECLINED/);
  const another = await choose();
  state.instance = '3'.repeat(64);
  await assert.rejects(send('allow', { choice: another }, true), /STALE/);
  state.permission = false;
  await send('access');
  await assert.rejects(send('apps', {}, true), /STALE/);
  assert.equal(state.issued, false);
  assert.deepEqual(state.commands, []);
});

test('revocation, changed account and a stale selection never release a new app grant', async (t) => {
  const { state, send, choose, access } = setup(t);
  const first = await choose();
  state.generation = 'c'.repeat(26);
  await assert.rejects(send('allow', { choice: first }, true), /STALE/);
  const second = await choose();
  access.revoke();
  await assert.rejects(send('allow', { choice: second }, true), /STALE/);
  const third = await choose();
  await assert.rejects(send('allow', { choice: first }, true), /STALE/);
  assert.notEqual(second, third);
  assert.equal(state.issued, false);
});

test('button presses require a separate decision and a denial cancels pending access', async (t) => {
  const { state, choose, access, send } = setup(t);
  const choice = await choose();
  state.next = 'press_button';
  const view = await access.handle('run', 'allow', { choice }, async (message) => {
    state.confirmations.push(message);
    if (message.includes('button press')) throw new Error('DECLINED');
  });
  assert(!JSON.stringify(view).includes(state.grant));
  assert(!JSON.stringify(view).includes(app.instance));
  await delay(20);
  assert.equal(state.commands.length, 0);
  assert.equal(state.count, 0);
  assert(state.calls.includes('private.access.stop'));
  assert.equal(await send('shareState'), null);
});

test('authorized window operation uses a verified ephemeral handle, revocation interrupts polling', async (t) => {
  const { state, choose, send } = setup(t);
  const choice = await choose();
  state.next = 'focus';
  await send('allow', { choice }, true);
  await delay(20);
  assert.deepEqual(state.commands, ['focus']);
  assert.equal(state.count, 1);
  state.permission = false;
  assert.equal(await send('shareState'), null);
  assert(state.calls.includes('private.access.stop'));
});

test('the pairing secret never reaches the renderer and only the approved origin can attach once', async (t) => {
  const { state, send } = setup(t);
  for (const invalid of [
    'http://preview.example.test',
    origin + '/private',
    origin + '?key=invalid',
    origin + '#f',
    'https://me@preview.example.test',
  ])
    assert.equal(approvedOrigin(invalid), undefined);
  await send('access');
  await assert.rejects(send('pair', { origin }), /DECLINED/);
  assert.equal(state.clipboard, '');
  await send('access');
  const waiting = await send('pair', { origin }, true);
  const url = new URL(state.clipboard);
  assert(!JSON.stringify(waiting).includes(url.hash.slice(1)));
  assert(!state.issued);
  const attach = async (site: string, values = {}) =>
    fetch(url.origin + '/attach', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + url.hash.slice(1), origin: extension, 'content-type': 'application/json' },
      body: JSON.stringify({ origin: site, ...values }),
    });
  assert.equal((await attach('https://other.example.test')).status, 403);
  assert.equal((await attach(origin, { preferences: { theme: 'dark' } })).status, 409);
  assert.equal((await attach(origin)).status, 200);
  assert.equal((await attach(origin)).status, 403);
  assert.equal(state.clipboard, '');
  assert(state.issued);
  await send('revoke');
  assert.equal(await send('shareState'), null);
  assert(state.calls.includes('private.access.stop'));
});

test('no renderer method can inject a desktop tool command or recover authority', async (t) => {
  const { state, send } = setup(t);
  await send('access');
  await assert.rejects(send('private.access.finish', { action: 'focus' }, true));
  assert.equal(state.count, 0);
  assert.equal(state.issued, false);
});
