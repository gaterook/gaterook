import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { excludedDomains, excludingDomain, normalizeDomain, setDomainExcluded } from '../browser-extension/import-exclusions.js';

const extension = new URL('../browser-extension/', import.meta.url);
const html = await readFile(new URL('popup.html', extension), 'utf8');
const popup = await build({ entryPoints: [fileURLToPath(new URL('popup.js', extension))],
  bundle: true, format: 'esm', write: false });
const origin = 'https://docs.example.com:8443';

test('domain rules normalize DNS and IDNs, while malformed hostnames cannot become wider rules', () => {
  assert.equal(normalizeDomain('ExAmPlE.CoM.'), 'example.com');
  assert.equal(normalizeDomain('b\u00fccher.example'), 'xn--bcher-kva.example');
  for (const invalid of ['', 'https://example.com', '*.example.com', '.example.com', 'other@host.test',
    'example.com:8443', 'example.com/path', 'example.com?x', 'one..test']) {
    assert.throws(() => normalizeDomain(invalid));
  }
});

test('exclusions apply across ports to complete domain labels or the selected IP address', () => {
  const domains = ['example.com', 'localhost', '127.0.0.1', '[::1]'];
  for (const [site, expected] of [[origin, 'example.com'], ['https://example.com:9443', 'example.com'],
    ['https://notexample.com', null], ['https://example.com.other.test', null], ['https://localhost:9000', 'localhost'],
    ['https://127.0.0.1:8443', '127.0.0.1'], ['https://127.0.0.11', null], ['https://[::1]:8443', '[::1]']]) {
    assert.equal(excludingDomain(site, domains), expected, site);
  }
});

// Run the actual popup on its own DOM. Replace only browser tab selection, injected script results, and loopback I/O.
async function openPopup(t, { storage, beforeRead, readStarted } = {}) {
  const dom = new JSDOM(html, { url: 'https://extension.example.test/popup.html',
    runScripts: 'outside-only', pretendToBeVisual: true });
  const win = dom.window;
  t.after(() => { win.dispatchEvent(new win.Event('pagehide')); win.close(); });
  if (storage) Object.defineProperty(win, 'localStorage', { value: storage });
  const el = id => win.document.getElementById(id);
  const transfers = [];
  let reads = 0;
  win.chrome = {
    tabs: { query: async () => [{ id: 21, windowId: 7 }], onUpdated: { addListener() {} } },
    windows: { get: async () => ({ focused: true }) },
    scripting: { executeScript: async ({ func }) => {
      let result = origin;
      if (func.name === 'readPreferences') {
        reads++;
        readStarted?.(win.localStorage);
        result = { theme: 'dark', language: 'en' };
      } else {
        assert.equal(func.name, 'identifyDocument');
        beforeRead?.(win.localStorage, el('pair').hidden);
      }
      return [{ documentId: 'selected-document', frameId: 0, result }];
    } },
  };
  win.TextDecoder = TextDecoder;
  win.fetch = async (url, options) => {
    if (new URL(url).pathname === '/attach') {
      transfers.push(JSON.parse(options.body));
      return Response.json({ ok: true, token: 'b'.repeat(43) });
    }
    return new Response(null, { status: 410 });
  };
  await win.eval('(async () => {\n' + popup.outputFiles[0].text + '\n})()');
  async function share() {
    el('code').value = 'http://127.0.0.1:49152/#' + 'a'.repeat(43);
    el('preferences').checked = true; // Exercise enforcement at submission even when the input is disabled.
    el('pair').dispatchEvent(new win.Event('submit', { cancelable: true }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(transfers.length, 1, el('status').textContent);
    return transfers[0];
  }
  return { win, el, share, reads: () => reads };
}

test('adding a parent domain persists when reopening the popup and removal restores opt-in import', async t => {
  const first = await openPopup(t);
  first.el('excluded-domain').value = 'Example.COM';
  first.el('exclude-domain').click();
  assert.deepEqual(excludedDomains(first.win.localStorage), ['example.com']);
  const reopened = await openPopup(t, { storage: first.win.localStorage });
  assert.equal(reopened.el('preferences').disabled, true);
  assert.deepEqual(await reopened.share(), { origin });
  assert.equal(reopened.reads(), 0);

  const remove = first.el('exclusion-list').querySelector('[aria-label="Remove example.com"]');
  assert.ok(remove);
  remove.click();
  const allowed = await openPopup(t, { storage: first.win.localStorage });
  assert.equal(allowed.el('preferences').disabled, false);
  assert.deepEqual(await allowed.share(), { origin, preferences: { theme: 'dark', language: 'en' } });
});

test('excluding the selected site clears opt-in in open popups and preserves sibling domains', async t => {
  const first = await openPopup(t);
  const second = await openPopup(t, { storage: first.win.localStorage });
  second.el('preferences').checked = true;
  first.el('exclude-current').click();
  const domains = excludedDomains(first.win.localStorage);
  assert.deepEqual(domains, ['docs.example.com']);
  assert.equal(excludingDomain('https://wiki.example.com', domains), null);
  second.win.dispatchEvent(new second.win.Event('storage'));
  assert.equal(second.el('preferences').checked, false);
  assert.equal(second.el('preferences').disabled, true);
  assert.deepEqual(await second.share(), { origin });
  assert.equal(second.reads(), 0);
});

test('an exclusion added during tab verification prevents the cookie read', async t => {
  const ui = await openPopup(t, { beforeRead(storage, sharing) {
    if (sharing) setDomainExcluded(storage, 'example.com', true);
  } });
  assert.deepEqual(await ui.share(), { origin });
  assert.equal(ui.reads(), 0);
});

test('an exclusion added while the cookie read is in flight discards the result before pairing', async t => {
  const ui = await openPopup(t, { readStarted(storage) { setDomainExcluded(storage, 'example.com', true); } });
  assert.deepEqual(await ui.share(), { origin });
  assert.equal(ui.reads(), 1);
});

test('a failed exclusion write revokes the current import opt-in and still allows tab sharing', async t => {
  const ui = await openPopup(t, { storage: { length: 0, setItem() { throw new Error('Storage quota reached'); } } });
  assert.equal(ui.el('preferences').disabled, false);
  ui.el('preferences').checked = true;
  ui.el('exclude-current').click();
  assert.equal(ui.el('preferences').checked, false);
  assert.equal(ui.el('preferences').disabled, true);
  assert.equal(ui.el('share').disabled, false);
  assert.deepEqual(await ui.share(), { origin });
  assert.equal(ui.reads(), 0);
});

test('unreadable or corrupt exclusion storage still permits sharing without cookie reads', async t => {
  const first = await openPopup(t);
  const corrupt = first.win.localStorage;
  setDomainExcluded(corrupt, 'example.com', true);
  corrupt.setItem(corrupt.key(0), 'damaged');
  for (const storage of [corrupt, { get length() { throw new Error('Storage unavailable'); } }]) {
    const ui = await openPopup(t, { storage });
    assert.equal(ui.el('preferences').disabled, true);
    assert.deepEqual(await ui.share(), { origin });
    assert.equal(ui.reads(), 0);
  }
});

test('repair clears only the damaged rules and preserves existing domain exclusions', async t => {
  const first = await openPopup(t);
  const storage = first.win.localStorage;
  setDomainExcluded(storage, 'damaged.test', true);
  const damagedKey = storage.key(0);
  storage.setItem(damagedKey, 'damaged');
  setDomainExcluded(storage, 'example.com', true);
  storage.setItem('another-setting', 'unchanged');
  const ui = await openPopup(t, { storage });
  assert.equal(ui.el('repair-exclusions').hidden, false);
  ui.el('repair-exclusions').click();
  assert.equal(ui.el('repair-exclusions').hidden, true);
  assert.equal(storage.getItem(damagedKey), null);
  assert.equal(storage.getItem('another-setting'), 'unchanged');
  assert.deepEqual(excludedDomains(storage), ['example.com']);
  assert.equal(ui.el('preferences').disabled, true);
  assert.deepEqual(await ui.share(), { origin });
  assert.equal(ui.reads(), 0);
});
