import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { WebContents } from 'electron';
import { browserName, copyTabPreferences, UserTabShare, type ImportPreferences } from '../src/main/run-user-tab.ts';

const site = 'https://portal.example.test';
const key = JSON.parse(readFileSync(new URL('../browser-extension/manifest.json', import.meta.url), 'utf8')).key;
const extension = 'chrome-extension://' + createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex')
  .slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));

async function fixture(t: TestContext, copy: ImportPreferences = async () => {}) {
  let allowed = true;
  const share = new UserTabShare(origin => allowed && origin === site, copy, Date.now() + 300_000);
  t.after(() => share.close());
  const link = Promise.withResolvers<string>();
  const paired = share.pair(async value => link.resolve(value));
  void paired.catch(() => {});
  const url = new URL(await link.promise);
  const code = url.hash.substring(1);
  const post = (path: string, value: unknown, token = code, origin = extension) => fetch(url.origin + '/' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', origin },
    body: JSON.stringify(value),
  });
  const attach = async () => {
    const response = await post('attach', { origin: site });
    assert.equal(response.status, 200);
    await paired;
    const token = (await response.json()).token as string;
    assert.notEqual(token, code);
    return token;
  };
  return { share, post, paired, attach, revoke: () => { allowed = false; } };
}

test('sharing requires the bundled extension, the one-time pairing secret and an allowed HTTPS site', async t => {
  const { post, attach } = await fixture(t);
  assert.equal((await post('attach', { origin: site }, 'incorrect')).status, 403);
  assert.equal((await post('attach', { origin: site }, undefined, site)).status, 403);
  assert.equal((await post('attach', { origin: site }, undefined, 'chrome-extension://' + 'a'.repeat(32))).status, 403);
  for (const origin of ['http://portal.example.test', site + '/path', 'https://other.example.test']) {
    assert.equal((await post('attach', { origin })).status, 403);
  }
  const token = await attach();
  assert.equal((await post('attach', { origin: site })).status, 403);
  assert.equal((await post('next', {})).status, 403);
  assert.equal((await post('next', {}, token, 'moz-extension://ef741a93-b960-4625-800b-28d0ab480868')).status, 403);
  assert.equal((await post('next', {}, token)).status, 204);
});

test('a browser is shown under a known name or under none', () => {
  const says = (...brands: string[]) => browserName(brands.map((brand) => `"${brand}";v="143"`).join(', '), extension);
  assert.equal(says('Not)A;Brand', 'Chromium', 'Google Chrome'), 'Chrome');
  assert.equal(says('Microsoft Edge', 'Chromium', 'Not)A;Brand'), 'Edge');
  assert.equal(says('Chromium', 'Brave'), 'Brave');
  // Nothing that a browser makes up gets into the window.
  for (const brand of ['Chromium', 'Your bank', '<b>Chrome</b>', 'toString']) assert.equal(says(brand), '');
  for (const header of [undefined, '', ['"Google Chrome";v="143"'], 7]) assert.equal(browserName(header, extension), '');
  assert.equal(browserName('"Google Chrome";v="143"', 'moz-extension://01234567-89ab-cdef-0123-456789abcdef'), 'Firefox');
});

test('each tab command is delivered once, with bounded link results and an exact response id', async t => {
  const { share, post, attach } = await fixture(t);
  const token = await attach();
  await assert.rejects(share.act('open_link', 'https://other.example.test'), { code: 'invalid_action' });
  const read = share.act('links');
  await assert.rejects(share.act('scroll_up'), { code: 'busy' });
  const command = await (await post('next', {}, token)).json();
  assert.equal(command.action, 'links');
  assert.equal((await post('next', {}, token)).status, 204);
  assert.equal((await post('result', { id: 'old', ok: true }, token)).status, 409);
  assert.equal((await post('result', { id: command.id, ok: true, links: [{ ref: 'l1', label: 'a\nb' }] }, token)).status, 400);
  const links = [{ ref: 'l3', label: 'Help' }];
  const ack = await post('result', { id: command.id, ok: true, links: [{ ...links[0], href: 'private' }] }, token);
  assert.equal(ack.status, 200);
  assert.deepEqual(JSON.parse(await read), links);
});

test('site revocation and release stop delivery and invalidate an outstanding decision', async t => {
  const { share, post, attach, revoke } = await fixture(t);
  const token = await attach();
  const rejected = assert.rejects(share.act('open_link', 'l3'), { code: 'not_granted' });
  revoke();
  const next = await post('next', {}, token);
  assert.equal(next.status, 410);
  share.close();
  await rejected;
  await assert.rejects(share.act('scroll_top'), { code: 'not_granted' });
});

test('closing a pending pairing prevents a late connection', async t => {
  const { paired, share, post } = await fixture(t);
  share.close();
  await assert.rejects(paired, { code: 'not_granted' });
  await assert.rejects(post('attach', { origin: site }));
});

test('preference import accepts fixed values only and binds them to the shared site', async t => {
  const imported: unknown[] = [];
  const { post, paired } = await fixture(t, async (origin, values) => { imported.push({ origin, values }); });
  const values = { theme: 'dark', language: 'es' };
  for (const invalid of [{ session: 'value' }, { language: 'secret' }, { theme: ['dark'] }]) {
    assert.equal((await post('attach', { origin: site, preferences: invalid })).status, 400);
  }
  assert.equal((await post('attach', { origin: 'https://other.example.test', preferences: values })).status, 403);
  assert.deepEqual(imported, []);
  assert.equal((await post('attach', { origin: site, preferences: values })).status, 200);
  await paired;
  assert.deepEqual(imported, [{ origin: site, values }]);
});

test('a task preference is host-only and temporary, and an existing cookie is preserved', async () => {
  const written: unknown[] = [];
  let activeOrigin = site;
  let stillAllowed = true;
  const tab: Pick<WebContents, 'executeJavaScriptInIsolatedWorld'> = {
    executeJavaScriptInIsolatedWorld: async (world, scripts) => {
      assert.equal(world, 1002);
      return runInNewContext(scripts[0]!.code, { location: { origin: activeOrigin }, cookieStore: {
        get: async (name: string) => name === 'language' ? { value: 'en' } : null,
        set: async (cookie: unknown) => { written.push(JSON.parse(JSON.stringify(cookie))); },
      } });
    },
  };
  const values = { theme: 'dark', language: 'es' };
  await assert.rejects(copyTabPreferences(tab, site, values, () => false));
  activeOrigin = 'https://other.example.test';
  await assert.rejects(copyTabPreferences(tab, site, values, () => true));
  activeOrigin = site;
  await assert.rejects(copyTabPreferences(tab, site, values, () => {
    const allowed = stillAllowed;
    stillAllowed = false;
    return allowed;
  }));
  assert.deepEqual(written, []);
  assert.equal(await copyTabPreferences(tab, site, values, () => true), true);
  assert.equal(await copyTabPreferences(tab, site, { language: 'es' }, () => true), false, 'no refresh for an existing cookie');
  assert.equal(await copyTabPreferences(tab, site, {}, () => true), false, 'no refresh for an empty import');
  assert.deepEqual(written, [{ path: '/', name: 'theme', value: 'dark', sameSite: 'strict' }]);
});
