import assert from 'node:assert/strict';
import { test } from 'node:test';
import { graiBounds, graiPage, graiRequest, graiSession } from '../src/workspace/grai-policy.ts';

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
