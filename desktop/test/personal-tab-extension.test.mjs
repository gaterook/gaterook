import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {activeToken, parsePairingLink, post, validCommand} from '../browser-extension/pairing.js';
import {actOnDocument, readPreferences} from '../browser-extension/tab.js';

const token = 'a'.repeat(43);
const pairing = 'http://127.0.0.1:49152/#' + token;
const origin = 'https://docs.example.com';
const id = 'aebb8498-0975-416f-8029-86f5092ffa54';

test('a pairing code names only the exact IPv4 loopback endpoint and a single-use token', () => {
  assert.deepEqual(parsePairingLink(pairing), {endpoint: 'http://127.0.0.1:49152', token});
  for (const bad of [pairing.replace('127.0.0.1', 'localhost'), pairing.replace('49152', '99999'),
    pairing.replace('49152', '00443'), pairing.replace('127.0.0.1', '127.0.0.1@outside.example'),
    pairing.replace('/#', '/task#'), pairing.replace('/#', '/?token='), pairing + '=', pairing.slice(0, -1)]) {
    assert.throws(() => parsePairingLink(bad));
  }
  assert.throws(() => activeToken({ok: true, token}, token));
  assert.equal(activeToken({ok: true, token: 'b'.repeat(43)}, token), 'b'.repeat(43));
});

test('extension permissions and accepted commands exclude page input, browser cookies, and script dispatch', async () => {
  const manifest = JSON.parse(await readFile(new URL('../browser-extension/manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting']);
  assert.deepEqual(manifest.host_permissions, ['http://127.0.0.1/*']);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.background, undefined);
  assert.ok(validCommand({id, action: 'open_link', ref: 'l121'}));
  for (const command of [{id, action: 'open_link', ref: origin}, {id, action: 'scroll'},
    {id, action: 'links', args: {}}, {id: 'bad', action: 'top'}, {id, action: 'eval', source: '1'}]) {
    assert.equal(validCommand(command), false);
  }
});

test('only the two fixed names are read, and only enumerated site preferences leave the tab', async () => {
  const seen = [];
  const ctx = {location: {origin, hostname: 'docs.example.com'}, document: {visibilityState: 'visible'},
    cookieStore: {get: async (name) => {
      seen.push(name);
      return {name, value: name === 'theme' ? 'dark' : 'private-data', domain: null, path: '/'};
    }}};
  const prefs = runInNewContext('(' + readPreferences + ')', ctx);
  assert.equal(await prefs('https://other.example.com'), null);
  assert.deepEqual(JSON.parse(JSON.stringify(await prefs(origin))), {theme: 'dark'});
  assert.deepEqual(seen, ['theme', 'language']);
  for (const properties of [{domain: '.example.com'}, {partitioned: true}, {secure: false}, {path: '/private'}]) {
    ctx.cookieStore.get = async name => ({name, value: 'dark', ...properties});
    assert.deepEqual(Object.keys(await prefs(origin)), []);
  }
  ctx.cookieStore = undefined;
  assert.equal(await prefs(origin), null);
});

test('only visible labeled links on the approved origin get opaque refs; navigation checks the same destination again', () => {
  const location = {origin, assign(value) { this.opened = value; }};
  const box = {left: 0, right: 100, top: 0, bottom: 20, width: 100, height: 20};
  const anchor = (label, href = origin + '/guide?private=123') => ({isConnected: true, localName: 'a', innerText: label,
    href, checkVisibility() { return this.shown !== false; }, hasAttribute: () => false});
  const first = anchor('Guide');
  first.children = [
    {data: 'Hidden by ancestor', parentElement: {checkVisibility: () => false}},
    {data: 'Transparent text', parentElement: {checkVisibility: () => true, color: 'rgba(0, 0, 0, 0)'}},
    {data: 'Offscreen', parentElement: first, rect: {...box, top: -25}},
    {data: 'Covered', parentElement: first, covered: true},
  ];
  const second = anchor('Help');
  let measured;
  const document = {links: [first, anchor('External', 'https://elsewhere.example'), anchor(origin),
    anchor('https://docs.example.com'), anchor('a'.repeat(32)), Object.assign(anchor('Hidden'), {shown: false}), second],
    visibilityState: 'visible',
    createTreeWalker(element) {
      const nodes = [{data: element.innerText, parentElement: element}, ...(element.children ?? [])];
      return {nextNode: () => nodes.shift()};
    },
    createRange: () => ({selectNodeContents(node) { measured = node; }, getClientRects: () => [measured.rect ?? box]}),
    elementFromPoint: () => measured.covered ? null : measured.parentElement};
  const ctx = {location, document, URL, NodeFilter: {SHOW_TEXT: 4}, innerHeight: 1000, innerWidth: 1000, window: {},
    getComputedStyle: (owner) => ({color: owner.color ?? 'rgb(0, 0, 0)'})};
  ctx.window.top = ctx.window;
  const act = runInNewContext('(' + actOnDocument + ')', ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(act(origin, 'grant', 'links'))),
    [{ref: 'l1', label: 'Guide'}, {ref: 'l2', label: 'Help'}]);
  assert.equal(act(origin, 'other-grant', 'review', 'l1'), null);
  assert.equal(act(origin, 'grant', 'review', 'l1'), first.href);
  first.href = origin + '/replacement';
  assert.equal(act(origin, 'grant', 'open_link', 'l1', origin + '/guide?private=123'), null);
  assert.equal(act(origin, 'grant', 'links')[0].ref, 'l3');
  second.isConnected = false;
  assert.equal(act(origin, 'grant', 'review', 'l2'), null);
  document.visibilityState = 'hidden';
  assert.equal(act(origin, 'grant', 'open_link', 'l3', first.href), null);
  document.visibilityState = 'visible';
  assert.equal(act(origin, 'grant', 'open_link', 'l3', first.href), true);
  assert.equal(location.opened, first.href);
  assert.equal(act(origin, 'grant', 'review', 'l3'), null);
});

test('the extension authenticates requests and refuses redirects, credentials and oversized replies', async t => {
  const received = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    received.push({url, opts});
    return new Response('x'.repeat(2048));
  });
  await assert.rejects(post(parsePairingLink(pairing), 'next', {}), /invalid response/);
  const [{url, opts}] = received;
  assert.equal(url, 'http://127.0.0.1:49152/next');
  assert.equal(opts.headers.Authorization, 'Bearer ' + token);
  assert.equal(opts.redirect, 'error');
  assert.equal(opts.credentials, 'omit');
  assert.equal(opts.cache, 'no-store');
});
