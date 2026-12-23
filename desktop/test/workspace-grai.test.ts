import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  graiBounds,
  graiPage,
  graiPlace,
  graiRequest,
  graiRoute,
  graiSession,
} from '../src/workspace/grai-policy.ts';

const origin = 'http://127.0.0.1:54321';
const ticket = 'ab'.repeat(32);
const url = origin + '/t/' + ticket;

test('only the private single-use GRAI link and a verified process ID qualify', () => {
  assert.deepEqual(graiSession({ url, pid: 42 }), { origin, ticket, pid: 42 });
  for (const pid of [undefined, null, '42', 0, 1, -1, 3.5, 0x80000000])
    assert.equal(graiSession({ url, pid }), undefined);
  for (const address of [
    origin,
    url + '?next=x',
    url + '#',
    url + '/',
    url.slice(0, -1),
    url.toUpperCase(),
    url.replace('127.0.0.1', 'localhost'),
    url.replace('127.0.0.1', '127.1'),
    url.replace('127.0.0.1', 'a@127.0.0.1'),
    url.replace('54321', '1000'),
    url.replace('54321', '65536'),
    url.replace('/t/', '/console/../t/'),
  ])
    assert.equal(graiSession({ url: address, pid: 42 }), undefined);
});

test('only the pages of GRAI and of one request keep the view', () => {
  const page = 'app://gw/index.html#grai';
  assert(graiRoute(page, page));
  assert(graiRoute(page, page + '/request/ABCDEF234567'));
  for (const address of [
    'app://gw/index.html',
    'app://gw/index.html#home',
    'app://gw/index.html#grailed',
    'app://other/index.html#grai',
    page + '/',
    page + '/request',
    page + '/request/',
    page + '/request/a/b',
    page + '/request/a?id=ap_1',
    page + '/request/%41',
    page + '/request/' + 'a'.repeat(65),
    page + '/request/a\n',
  ])
    assert(!graiRoute(page, address), address);
});

test('only the core names the request that opens in GRAI', async () => {
  const asked: unknown[] = [];
  const core = (answer: () => unknown) => async (method: string, params: unknown) => {
    asked.push([method, params]);
    return answer();
  };
  const known = core(() => 'ap_0123456789abcdef');
  const place = await graiPlace('RUN/ABC', known);
  assert.equal(place, '/approvals?id=ap_0123456789abcdef');
  assert(graiPage(origin, origin + place));
  assert.deepEqual(asked, [['private.run.request', { id: 'RUN', request: 'ABC' }]]);
  asked.length = 0;
  // All of GRAI needs no request, and a page cannot make one up.
  assert.equal(await graiPlace('', known), '/console');
  for (const target of ['/', '/ABC', 'RUN/', 'RUN', 'RUN/ABC/', 'RUN/AB C', 'RUN/ABC?x', 'RUN/' + 'a'.repeat(65), 'ap_1'])
    assert.equal(await graiPlace(target, known), '/approvals', target);
  assert.deepEqual(asked, []);
  // A request that no longer waits, or that belongs to another run, has no handle.
  const refused = async () => {
    throw new Error('DENIED');
  };
  assert.equal(await graiPlace('RUN/ABC', refused), '/approvals');
  for (const handle of [undefined, null, '', 'ap_', 'cr_1', 'ap_1&next=/console', 'ap_../api', 'ap_1#x', ['ap_1'], 'ap_' + 'a'.repeat(126)])
    assert.equal(await graiPlace('RUN/ABC', core(() => handle)), '/approvals');
});

test('console is confined to the same daemon and the sign-in header is only for the first document', () => {
  const signin = origin + '/desktop-signin';
  assert(graiRequest(origin, signin, 'mainFrame', 'GET', true));
  assert(!graiRequest(origin, signin, 'mainFrame', 'GET', false));
  assert(!graiRequest(origin, signin, 'xhr', 'GET', true));
  assert(!graiRequest(origin, signin, 'mainFrame', 'POST', true));
  assert(!graiRequest(origin, url, 'mainFrame', 'GET', true));
  for (const path of ['/console#activity', '/connect?type=mysql', '/connections/c_1#tools', '/approvals', '/sharing']) {
    assert(graiPage(origin, origin + path));
    assert(!graiRequest(origin, origin + path, 'subFrame', 'GET', false));
  }
  for (const address of [
    origin + '/api/status',
    origin + '/desktop-signin',
    'file:///console',
    'app://gw/console',
    'http://127.0.0.1:12345/console',
    'http://evil@127.0.0.1:54321/console',
    'https://example.org/console',
  ])
    assert(!graiPage(origin, address));
  assert(graiRequest(origin, origin + '/api/connections', 'xhr', 'POST', false));
  assert(graiRequest(origin, origin + '/assets/fonts/example.woff2', 'font', 'GET', false));
  assert(!graiRequest(origin, 'http://127.0.0.1:54322/api/connections', 'xhr', 'POST', false));
  assert(!graiRequest(origin, origin + '/api/clients', 'mainFrame', 'GET', false));
  assert(!graiRequest(origin, origin + '/assets/icon.svg', 'subFrame', 'GET', false));
});

test('view bounds preserve the workspace chrome and scale with zoom', () => {
  const bounds = { x: 56, y: 40, width: 724, height: 520 };
  assert.deepEqual(graiBounds(bounds, 780, 560, 1), bounds);
  assert.deepEqual(graiBounds(bounds, 975, 700, 1.25), { x: 70, y: 50, width: 905, height: 650 });
  assert.deepEqual(graiBounds(bounds, 936, 672, 1.2), { x: 67, y: 48, width: 869, height: 624 });
  assert.equal(graiBounds(bounds, 624, 448, 0.8), undefined);
  assert.deepEqual(graiBounds({ ...bounds, y: 50, height: 510 }, 624, 448, 0.8), {
    x: 45,
    y: 40,
    width: 579,
    height: 408,
  });
  for (const patch of [
    { x: 0 },
    { y: 39 },
    { x: -1 },
    { height: 522 },
    { width: 800 },
    { width: null },
    { y: 1.2 },
    { height: Infinity },
    { x: NaN },
    { url: 'https://example.org/' },
  ])
    assert.equal(graiBounds({ ...bounds, ...patch }, 780, 560, 1), undefined);
});
