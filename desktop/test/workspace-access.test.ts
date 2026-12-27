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
const commandId = 'k'.repeat(26);

function setup(t: TestContext) {
  const state = {
    generation: 'a'.repeat(26),
    grant: 'b'.repeat(26),
    allowed: true,
    calls: [] as string[],
    clipboard: '',
    confirmations: [] as string[],
    next: undefined as Record<string, unknown> | undefined,
    results: [] as Record<string, unknown>[],
    issued: false,
    changed: [] as string[],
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
          const command = { id: commandId, deadline: Date.now() + 10000, ...state.next };
          state.next = undefined;
          return { command };
        }
        if (method === 'private.access.finish') state.results.push(args);
        return {};
      },
    },
    allowed: (id) => state.allowed && id === 'run',
    tabPairing: true,
    changed: (id) => void state.changed.push(id),
    async copy(link) {
      state.clipboard = link;
      return () => {
        state.clipboard = '';
      };
    },
  };
  const access = new PersonalAccess(host);
  t.after(() => access.revoke());
  const send = (name: string, data: Record<string, unknown> = {}, approve = false) =>
    access.handle('run', name, data, async (msg) => {
      state.confirmations.push(msg);
      if (!approve) throw new Error('DECLINED');
    });
  const attach = (site: string, values = {}, link = state.clipboard) => {
    const url = new URL(link);
    return fetch(url.origin + '/attach', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + url.hash.slice(1),
        origin: extension,
        'content-type': 'application/json',
        'sec-ch-ua': '"Chromium";v="143", "Google Chrome";v="143"',
      },
      body: JSON.stringify({ origin: site, ...values }),
    });
  };
  return { state, send, access, host, attach };
}

test('the pairing secret never reaches the renderer and only the approved origin can attach once', async (t) => {
  const { state, send, attach } = setup(t);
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
  const link = state.clipboard;
  assert(!JSON.stringify(waiting).includes(new URL(link).hash.slice(1)));
  assert(!state.issued);
  assert.equal((await attach('https://other.example.test')).status, 403);
  assert.equal((await attach(origin, { preferences: { theme: 'dark' } })).status, 409);
  assert.equal((await attach(origin)).status, 200);
  assert.equal((await attach(origin, {}, link)).status, 403);
  assert.equal(state.clipboard, '');
  assert(state.issued);
  await send('revoke');
  assert.equal(await send('shareState'), null);
  assert(state.calls.includes('private.access.stop'));
});

test('the conversation can name the shared tab for as long as its run has it', async (t) => {
  const { state, send, attach, access } = setup(t);
  await send('access');
  await send('pair', { origin }, true);
  assert.equal(access.tab('run'), undefined, 'nobody shares it yet');
  assert.deepEqual(state.changed, []);
  assert.equal((await attach(origin)).status, 200);
  for (let n = 0; n < 100 && !access.tab('run'); n++) await delay(5);
  assert.deepEqual(access.tab('run'), { origin, browser: 'Chrome' });
  assert.deepEqual(state.changed, ['run']);
  assert.equal(access.tab('other'), undefined);
  await send('revoke');
  assert.equal(access.tab('run'), undefined);
  assert.deepEqual(state.changed, ['run', 'run']);
});

test('a tab is shared only after a fresh review of the current turn', async (t) => {
  const { state, send } = setup(t);
  await assert.rejects(send('pair', { origin }, true), /STALE/);
  await send('access');
  state.generation = 'c'.repeat(26);
  await assert.rejects(send('pair', { origin }, true), /STALE/);
  await send('access');
  state.allowed = false;
  await assert.rejects(send('pair', { origin }, true), /STALE/);
  assert.equal(state.clipboard, '');
  assert.equal(state.issued, false);
});

test('sharing ends with the turn, and a command with foreign fields never runs', async (t) => {
  for (const reason of ['turn', 'page', 'forged']) {
    const { state, send, attach } = setup(t);
    await send('access');
    await send('pair', { origin }, true);
    assert.equal((await attach(origin)).status, 200);
    if (reason === 'turn') state.generation = 'c'.repeat(26);
    if (reason === 'page') state.allowed = false;
    if (reason === 'forged') state.next = { action: 'links', origin: 'https://other.example.test' };
    await delay(900);
    assert.equal(await send('shareState'), null, reason);
    assert.deepEqual(state.results, [], reason);
  }
});

test('no renderer method can inject a desktop tool command or recover authority', async (t) => {
  const { state, send } = setup(t);
  await send('access');
  for (const method of ['private.access.finish', 'private.access.arm', 'allow', 'apps'])
    await assert.rejects(send(method, { action: 'links' }, true));
  assert.deepEqual(state.results, []);
  assert.equal(state.issued, false);
});
