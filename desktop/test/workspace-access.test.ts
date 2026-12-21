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
const windowToken = '3'.repeat(64);
const commandId = 'k'.repeat(26);

function setup(t: TestContext) {
  const state = {
    generation: 'a'.repeat(26),
    request: undefined as string | undefined,
    selected: '',
    result: undefined as Record<string, unknown> | undefined,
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
    data: {} as Record<string, unknown>,
    authorized: true,
    count: 0,
    issued: false,
  };
  const host: AccessHost = {
    core: {
      async call(method, payload) {
        state.calls.push(method);
        const args = payload as Record<string, unknown>;
        if (method === 'private.access.inspect')
          return { generation: state.generation, agent: 'Codex', request: state.request };
        if (args['generation'] !== state.generation) throw new Error('STALE');
        if (method === 'private.access.decline') {
          assert.deepEqual(args, { id: 'run', generation: state.generation, request: state.request });
          state.request = undefined;
          return true;
        }
        if (method === 'private.access.arm') {
          assert.equal(args['input'], args['kind'] === 'app' ? true : undefined);
          assert.equal(args['request'], state.request);
          state.issued = true;
          state.request = undefined;
          return { grant: state.grant };
        }
        assert.equal(args['grant'], state.grant);
        if (method === 'private.access.poll' && args['command']) {
          assert.deepEqual(args, { id: 'run', generation: state.generation, grant: state.grant, command: commandId });
          return { authorized: state.authorized };
        }
        if (method === 'private.access.poll' && state.next) {
          const action = state.next;
          state.next = '';
          return {
            command: {
              action,
              id: commandId,
              ...(action === 'press_button' ? { button: 'Publish' } : {}),
              deadline: Date.now() + 10000,
              ...state.data,
            },
          };
        }
        if (method === 'private.access.finish') {
          state.result = args;
          state.count++;
        }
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
    async select(instance, id) {
      assert.equal(instance, app.instance);
      assert.match(id, /^dr_[0-9a-f]{12}$/);
      state.selected = id;
      return windowToken;
    },
    async capture(target) {
      assert.deepEqual(target, { app, nativeId: state.selected, windowToken });
      state.commands.push('screenshot');
      return 'private-jpeg';
    },
    async input(target, command, signal, deadline, authorize) {
      assert.deepEqual(target, { app, nativeId: state.selected, windowToken });
      assert(!signal.aborted && Date.now() < deadline);
      assert.deepEqual(command, { action: command.action, ...state.data });
      await authorize();
      state.commands.push(command.action);
    },
    async perform(target, action) {
      assert.deepEqual(target, { app, nativeId: state.selected, windowToken });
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
  return { state, send, choose, access, host };
}

test('a request can be rejected in chat without inspecting apps or taking a grant', async (t) => {
  const { state, send, host } = setup(t);
  host.list = async () => assert.fail('must not enumerate apps');
  await assert.rejects(send('access', { requested: true }), /STALE/);
  state.request = 'r'.repeat(26);
  await send('decline', { request: 'renderer value' });
  assert.equal(state.request, undefined);
  assert.equal(state.issued, false);
  assert.deepEqual(state.confirmations, []);
  await assert.rejects(send('decline'), /STALE/);
});

test('a pending app request cannot be converted to a tab or approved after substitution', async (t) => {
  const { state, send, choose } = setup(t);
  state.request = 'r'.repeat(26);
  await send('access', { requested: true });
  await assert.rejects(send('pair', { origin }, true), /STALE/);
  const choice = await choose();
  state.request = 's'.repeat(26);
  await assert.rejects(send('allow', { choice }, true), /STALE/);
  assert.equal(state.selected, '');
  assert.equal(state.issued, false);
});

test('a native window choice cannot be forged or outlive its review', async (t) => {
  const { state, send, choose, host, access } = setup(t);
  host.select = async () => 'bad-token';
  await assert.rejects(send('allow', { choice: await choose(), windowToken }, true), /STALE/);
  host.select = async (_instance, _id, signal) => {
    access.revoke();
    assert(signal.aborted);
    return windowToken;
  };
  await assert.rejects(send('allow', { choice: await choose() }, true), /STALE/);
  assert.equal(state.issued, false);
});

test('a requested window works without a browser and sends a reviewed JPEG only to the private channel', async (t) => {
  const { state, send, host } = setup(t);
  host.allowed = (id, tab) => id === 'run' && !tab;
  state.request = 'r'.repeat(26);
  const review = await send('access', { requested: true });
  assert(!JSON.stringify(review).includes(state.request));
  const apps = await send('apps', {}, true);
  assert(Array.isArray(apps));
  state.next = 'screenshot';
  const view = await send('allow', { choice: apps[0]!.id, windowToken: 'f'.repeat(64) }, true);
  await delay(20);
  assert.deepEqual(state.commands, ['screenshot']);
  assert.deepEqual(state.result, {
    id: 'run', generation: state.generation, grant: state.grant, command: commandId, jpeg: 'private-jpeg',
  });
  const publicData = JSON.stringify([view, await send('shareState'), state.confirmations]);
  for (const secret of ['private-jpeg', windowToken, state.selected, app.instance, state.grant])
    assert(!publicData.includes(secret));
});

test('cancellation, revocation and app changes discard screenshots while the native review is open', async (t) => {
  for (const reason of ['cancel', 'revoke', 'permission', 'relaunch']) {
    const { state, send, choose, host, access } = setup(t);
    host.capture = async (_target, signal) => {
      if (reason === 'cancel') throw new Error('DECLINED');
      if (reason === 'revoke') {
        access.revoke();
        assert(signal.aborted);
      }
      if (reason === 'permission') state.permission = false;
      if (reason === 'relaunch') state.instance = '9'.repeat(64);
      return 'private-jpeg';
    };
    state.next = 'screenshot';
    await send('allow', { choice: await choose() }, true);
    await delay(20);
    assert.equal(await send('shareState'), null);
    assert(state.calls.includes('private.access.stop'));
    assert.equal(state.result, undefined);
  }
});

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

test('only a pinned window and a fresh decision on this command can receive input', async (t) => {
  for (const [action, data] of [
    ['type_text', { text: 'Résumé 123' }], ['click', { x: 0, y: 0 }], ['double_click', { x: 60, y: 999 }],
    ['mouse_move', { x: 500, y: 300 }], ['scroll', { x: 121, y: 40, delta: -2 }],
    ['drag', { x: 42, y: 7, endX: 33, endY: 88 }],
  ] as const) {
    const { state, send, choose } = setup(t);
    state.next = action;
    state.data = data;
    const view = await send('allow', { choice: await choose() }, true);
    await delay(10);
    assert.deepEqual(state.commands, [action]);
    assert.equal(state.calls.filter(call => call === 'private.access.poll').length, 2);
    assert.deepEqual(state.result, {
      id: 'run', generation: state.generation, grant: state.grant, command: commandId, text: 'Done.',
    });
    assert.doesNotMatch(JSON.stringify([view, state.confirmations, await send('shareState')]), /Résumé/);
    await send('revoke');
  }
});

test('input is dropped if review is cancelled, the destination changes or the turn loses authority', async (t) => {
  for (const reason of ['refused', 'stopped', 'permissions', 'restarted', 'expired', 'forged', 'lost', 'no-review']) {
    const { state, host, send, choose, access } = setup(t);
    state.next = 'type_text';
    state.data = { text: 'Do not echo' };
    if (reason === 'forged') state.data['windowToken'] = windowToken;
    if (reason === 'expired') state.data['deadline'] = Date.now() - 1;
    const released = host.input;
    host.input = async (...args) => {
      if (reason === 'refused') throw new Error('CANCELLED');
      if (reason === 'stopped') access.revoke();
      if (reason === 'permissions') state.permission = false;
      if (reason === 'restarted') state.instance = 'c'.repeat(64);
      if (reason === 'lost') state.authorized = false;
      if (reason === 'no-review') return;
      await released(...args);
    };
    await send('allow', { choice: await choose() }, true);
    await delay(10);
    assert.deepEqual(state.commands, [], reason);
    assert.equal(state.result, undefined, reason);
    assert.equal(await send('shareState'), null, reason);
    assert(state.calls.includes('private.access.stop'));
  }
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
