import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  judge, localAddress, localName, needsAddress, NO_SITES, policyOf, seedOrigin, siteOf, storageAllowed, typedAddress, usable,
  type BrowserPolicy,
} from '../src/main/run-browser-policy.ts';

const POLICY: BrowserPolicy = { sites: ['https://example.com', 'http://localhost:5173'], any: false, blocked: [4391, 4392] };

test('a site is the origin without its default port, ws counted as http', () => {
  assert.equal(siteOf('http://localhost:5173/app?x=1'), 'http://localhost:5173');
  assert.equal(siteOf('https://example.com:443/'), 'https://example.com');
  assert.equal(siteOf('HTTPS://EXAMPLE.COM./a'), 'https://example.com');
  assert.equal(siteOf('ws://a.test:80/socket'), 'http://a.test');
  assert.equal(siteOf('wss://a.test/socket'), 'https://a.test');
  assert.equal(siteOf('http://[::1]:3000/'), 'http://[::1]:3000');
  for (const url of ['file:///etc/hosts', 'chrome://settings', 'javascript:alert(1)', 'https://user:pw@example.com/', 'nonsense']) {
    assert.equal(siteOf(url), null, url);
  }
});

test('this computer and private networks are local, by address and by name', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '[::1]', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1']) {
    assert.equal(localAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '2001:4860:4860::8888', 'example.com', '']) {
    assert.equal(localAddress(ip), false, ip);
  }
  for (const host of ['localhost', 'LOCALHOST.', 'app.localhost', '127.0.0.1', '[::1]']) assert.equal(localName(host), true, host);
  for (const host of ['example.com', 'localhost.example.com', 'mylocalhost']) assert.equal(localName(host), false, host);
});

test('a tab opens only an allowed site, and never one of GateRook\'s ports', () => {
  assert.deepEqual(judge(POLICY, 'https://example.com/a', true), { allow: true });
  assert.deepEqual(judge(POLICY, 'http://localhost:5173/', true), { allow: true });
  assert.deepEqual(judge(POLICY, 'https://other.example/', true), { allow: false, host: 'other.example' });
  assert.deepEqual(judge(POLICY, 'http://localhost:3000/', true), { allow: false, host: 'localhost' });
  assert.deepEqual(judge(POLICY, 'https://example.com:4391/', true), { allow: false, host: 'example.com' });
  assert.equal(judge(POLICY, 'data:text/html,hi', true).allow, false);
  assert.equal(judge(POLICY, 'file:///etc/hosts', true).allow, false);
  assert.deepEqual(judge(POLICY, 'not a url', true), { allow: false, host: '' });
});

test('a page loads from the public internet, but from this computer only an allowed site', () => {
  assert.equal(judge(POLICY, 'https://cdn.other.example/app.js', false).allow, true);
  assert.equal(judge(POLICY, 'data:image/png;base64,AAAA', false).allow, true);
  assert.equal(judge(POLICY, 'blob:https://example.com/5f0c', false).allow, true);
  assert.equal(judge(POLICY, 'http://localhost:5173/api', false).allow, true);
  assert.deepEqual(judge(POLICY, 'http://localhost:9000/', false), { allow: false, host: 'localhost' });
  assert.equal(judge(POLICY, 'http://192.168.0.5/', false).allow, false);
  assert.equal(judge(POLICY, 'http://[fd00::5]/', false).allow, false);
  assert.equal(judge(POLICY, 'https://rebind.other.example/', false, '127.0.0.1').allow, false);
  assert.equal(judge(POLICY, 'https://cdn.other.example/', false, '93.184.215.14').allow, true);
  assert.equal(judge(POLICY, 'https://cdn.other.example:4392/', false).allow, false);
  assert.equal(judge(POLICY, 'ftp://files.example/', false).allow, false);
});

test('the person\'s own tab goes to any site, but its page loads nothing local it isn\'t allowed, and no GateRook port', () => {
  assert.equal(judge(POLICY, 'https://accounts.example.org/signin', true, undefined, true).allow, true);
  assert.equal(judge(POLICY, 'http://localhost:3000/', true, undefined, true).allow, true);
  assert.deepEqual(judge(POLICY, 'https://example.com:4391/', true, undefined, true), { allow: false, host: 'example.com' });
  assert.equal(judge(POLICY, 'file:///etc/hosts', true, undefined, true).allow, false);
  assert.equal(judge(POLICY, 'http://localhost:9000/api', false, undefined, true).allow, false);
  assert.equal(judge(POLICY, 'https://accounts.example.org/signin', true).allow, false);
});

test('bypass reaches any site but GateRook\'s own ports', () => {
  const any = { ...POLICY, any: true };
  assert.equal(judge(any, 'http://localhost:3000/', true).allow, true);
  assert.equal(judge(any, 'http://10.0.0.8:8080/', false).allow, true);
  assert.equal(judge(any, 'http://127.0.0.1:4391/', true).allow, false);
  assert.equal(judge(any, 'http://localhost:4392/api', false).allow, false);
});

test('only a public name that isn\'t allowed is resolved before judging', () => {
  assert.equal(needsAddress(POLICY, 'https://cdn.other.example/x', false), true);
  assert.equal(needsAddress(POLICY, 'https://cdn.other.example/x', true), false);
  assert.equal(needsAddress({ ...POLICY, any: true }, 'https://cdn.other.example/x', false), false);
  assert.equal(needsAddress(POLICY, 'https://example.com/x', false), false);
  assert.equal(needsAddress(POLICY, 'http://10.0.0.1/', false), false);
  assert.equal(needsAddress(POLICY, 'http://[::1]/', false), false);
  assert.equal(needsAddress(POLICY, 'http://app.localhost/', false), false);
  assert.equal(needsAddress(POLICY, 'data:text/plain,x', false), false);
});

test('a policy from the core keeps only sites in their canonical form, and bypass unless it says', () => {
  assert.equal(policyOf(null, NO_SITES), null);
  assert.equal(policyOf('sites', NO_SITES), null);
  assert.equal(policyOf({ blocked: [] }, NO_SITES), null);
  assert.equal(policyOf({ sites: [] }, NO_SITES), null);
  const p = policyOf({ sites: ['https://example.com', 'https://Example.org', 'https://example.net/', 'https://example.com:443',
    'http://localhost:5173', 7], blocked: [4391, 0, 70000, 1.5, '4392'] }, { ...NO_SITES, any: true });
  assert.deepEqual(p, { sites: ['https://example.com', 'http://localhost:5173'], any: true, blocked: [4391] });
  assert.equal(policyOf({ sites: [], blocked: [], any: false }, { ...NO_SITES, any: true })?.any, false);
  const many = Array.from({ length: 80 }, (_, i) => `https://s${i}.example`);
  assert.equal(policyOf({ sites: many, blocked: [] }, NO_SITES)?.sites.length, 64);
});

test('the agent acts only on content of a site it may open, or content the page made itself', () => {
  for (const url of ['https://example.com/frame', 'http://localhost:5173/x', 'about:blank', 'about:srcdoc', 'data:text/html,hi',
    'blob:https://example.com/5f0c']) {
    assert.equal(usable(POLICY, url), true, url);
  }
  for (const url of ['https://ads.other.example/frame', 'blob:https://other.example/5f0c', 'blob:null/5f0c', '', 'nonsense',
    'https://example.com:4391/', 'chrome-extension://abc/x']) {
    assert.equal(usable(POLICY, url), false, url);
  }
  assert.equal(usable({ ...POLICY, any: true }, 'https://ads.other.example/frame'), true);
  assert.equal(usable({ ...POLICY, any: true }, 'http://127.0.0.1:4391/'), false);
});

test('an address the person types: http for this computer, https for others, nothing but http and https', () => {
  assert.equal(typedAddress('localhost:5173'), 'http://localhost:5173/');
  assert.equal(typedAddress('  127.0.0.1:8080/app?x=1 '), 'http://127.0.0.1:8080/app?x=1');
  assert.equal(typedAddress('[::1]:3000'), 'http://[::1]:3000/');
  assert.equal(typedAddress('app.localhost'), 'http://app.localhost/');
  assert.equal(typedAddress('example.com/docs'), 'https://example.com/docs');
  assert.equal(typedAddress('http://example.com'), 'http://example.com/');
  assert.equal(typedAddress('HTTPS://Example.com/A'), 'https://example.com/A');
  for (const input of ['', '   ', 'two words', 'javascript:alert(1)', 'file:///etc/hosts', 'ftp://files.example/',
    'user:pw@example.com', 'https://user@example.com/', 'chrome://settings', 'data:text/html,hi', 'x'.repeat(5000)]) {
    assert.equal(typedAddress(input), null, input.slice(0, 40));
  }
});

test('imported Local Storage goes only to an imported site the run may use, or to the person\'s tab', () => {
  const imported = new Set(['example.com', 'localhost', '::1']);
  const covers = (host: string): boolean => imported.has(host);
  const policy: BrowserPolicy = { ...POLICY, sites: [...POLICY.sites, 'http://[::1]:8080'] };
  assert.equal(storageAllowed(policy, 'https://example.com', false, covers), true);
  assert.equal(storageAllowed(policy, 'http://localhost:5173', false, covers), true);
  assert.equal(storageAllowed(policy, 'http://[::1]:8080', false, covers), true);
  // A site the run may not use: only in the person's own tab, or when the run may use any site.
  assert.equal(storageAllowed(policy, 'https://example.com:8443', false, covers), false);
  assert.equal(storageAllowed(policy, 'https://example.com:8443', true, covers), true);
  assert.equal(storageAllowed({ ...policy, any: true }, 'https://example.com:8443', false, covers), true);
  // Never a site that wasn't imported, whoever uses the tab.
  assert.equal(storageAllowed({ ...policy, any: true, sites: [...policy.sites, 'https://other.example'] }, 'https://other.example', true, covers), false);
  // Only an http or https origin, as Chromium writes it.
  for (const origin of ['null', 'file://', 'chrome-extension://abcdefghijklmnop', 'https://example.com/', 'https://example.com/a', 'HTTPS://example.com', 'example.com', '']) {
    assert.equal(storageAllowed({ ...policy, any: true }, origin, true, () => true), false, origin);
  }
});

test('a page starts with the imported Local Storage only in a main frame that runs as the origin of its address', () => {
  const covers = (host: string): boolean => host === 'example.com';
  const at = (url: string, origin: string, main = true) => seedOrigin({ url, origin, main }, POLICY, false, covers);
  assert.equal(at('https://example.com/app?x=1', 'https://example.com'), 'https://example.com');
  // A document from a blob of the origin runs as the origin.
  assert.equal(at('blob:https://example.com/0f3c', 'https://example.com'), 'https://example.com');
  assert.equal(at('https://example.com/', 'https://example.com', false), null);
  // An inherited origin, an opaque one (a sandboxed page, data:), and an address that isn't one.
  assert.equal(at('about:blank', 'https://example.com'), null);
  assert.equal(at('about:blank', 'null'), null);
  assert.equal(at('https://example.com/sandboxed', 'null'), null);
  assert.equal(at('data:text/html,hi', 'null'), null);
  assert.equal(at('not an address', 'https://example.com'), null);
  // A document whose address and origin differ gets none of either.
  assert.equal(at('https://example.com/', 'https://other.example'), null);
  assert.equal(at('https://other.example/', 'https://example.com'), null);
  // A site the run may not use, unless it is the person's tab.
  assert.equal(at('https://example.com:8443/', 'https://example.com:8443'), null);
  assert.equal(seedOrigin({ url: 'https://example.com:8443/', origin: 'https://example.com:8443', main: true }, POLICY, true, covers),
    'https://example.com:8443');
});
