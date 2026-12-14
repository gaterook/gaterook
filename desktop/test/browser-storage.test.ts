import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { CookieReadError, underDomain, type CookieSource } from '../src/main/browser-cookies.ts';
import { firefoxOrigin, listStorageSites, ORIGIN_UNITS, readLocalStorage, webOrigin } from '../src/main/browser-storage.ts';
import { batch, chromiumBytes, chromiumKey, snappyCompress, writeDatabase } from './leveldb-fixture.ts';

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'gw-storage-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const chrome = (dir: string): CookieSource =>
  ({ id: 'chrome:Default', kind: 'chrome', browser: 'Google Chrome', profile: 'Person 1', root: dir, dir, cookies: join(dir, 'Cookies') });
const firefox = (dir: string): CookieSource =>
  ({ id: 'firefox:p', kind: 'firefox', browser: 'Firefox', profile: 'p', root: dir, dir, cookies: join(dir, 'cookies.sqlite') });
const under = (domain: string) => (host: string): boolean => underDomain(host, domain);
const asObject = (entries: [string, string][]): Record<string, string> => Object.fromEntries(entries);

test('origins: only http and https, exactly as a page has them; Firefox folder names', () => {
  assert.equal(webOrigin('https://app.example.com'), 'https://app.example.com');
  assert.equal(webOrigin('http://[::1]:8080'), 'http://[::1]:8080');
  for (const bad of ['https://app.example.com/', 'https://a.example/^0https://b.example', 'chrome-extension://abc', 'ftp://x.example',
    'https://APP.example.com', 'https://example.com:443', 'nonsense']) {
    assert.equal(webOrigin(bad), null, bad);
  }
  assert.equal(firefoxOrigin('https+++example.com'), 'https://example.com');
  assert.equal(firefoxOrigin('http+++localhost+3000'), 'http://localhost:3000');
  assert.equal(firefoxOrigin('http+++[++1]+8080'), 'http://[::1]:8080');
  assert.equal(firefoxOrigin('https+++[2001+db8++1]'), 'https://[2001:db8::1]');
  for (const bad of ['https+++example.com^userContextId=2', 'https+++example.com^partitionKey=%28https%2Cother.test%29',
    'moz-extension+++0123-abcd', 'file++++Users+someone', 'https+++user@evil.example', 'https+++example.com+port']) {
    assert.equal(firefoxOrigin(bad), null, bad);
  }
});

function chromeProfile(dir: string): void {
  writeDatabase(join(dir, 'Local Storage', 'leveldb'), {
    tables: [{ file: 5, entries: [
      { key: 'VERSION', sequence: 1, value: '1' },
      { key: 'META:https://app.example.com', sequence: 2, value: Buffer.from([8, 1]) },
      { key: chromiumKey('https://app.example.com', 'token'), sequence: 3, value: chromiumBytes('old') },
      { key: chromiumKey('https://app.example.com', 'café'), sequence: 4, value: chromiumBytes('crème') },
      { key: chromiumKey('https://app.example.com', 'gone'), sequence: 5, value: chromiumBytes('x') },
      { key: chromiumKey('https://www.example.com', 'theme'), sequence: 6, value: chromiumBytes('dark') },
      { key: chromiumKey('https://other.test', 'k'), sequence: 7, value: chromiumBytes('v') },
      { key: chromiumKey('http://localhost:3000', 'dev'), sequence: 8, value: chromiumBytes('1') },
      { key: chromiumKey('https://a.example.com/^0https://b.example', 'k'), sequence: 9, value: chromiumBytes('partitioned') },
      { key: chromiumKey('chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'k'), sequence: 10, value: chromiumBytes('extension') },
      { key: chromiumKey('https://broken.example.com', 'k'), sequence: 11, value: Buffer.from([2, 0x41]) },
      { key: chromiumKey('https://broken.example.com', 'fine'), sequence: 12, value: chromiumBytes('fine') },
    ] }],
    logs: [{ file: 6, batches: [batch(20, [
      [chromiumKey('https://app.example.com', 'token'), chromiumBytes('new')],
      [chromiumKey('https://app.example.com', 'gone'), null],
      [chromiumKey('https://app.example.com', '日本'), chromiumBytes('語')],
    ])] }],
    logNumber: 6,
  });
}

test('Chromium: the newest value of each key in both encodings; partitions, extensions and damaged origins stay out', async (t) => {
  const dir = tempDir(t);
  chromeProfile(dir);
  assert.deepEqual(Object.fromEntries(await listStorageSites(chrome(dir))), { 'example.com': 6, 'other.test': 1, localhost: 1 });

  const read = await readLocalStorage(chrome(dir), under('example.com'));
  assert.deepEqual(read.origins.map((o) => [o.origin, o.host, asObject(o.entries)]), [
    ['https://app.example.com', 'app.example.com', { token: 'new', café: 'crème', 日本: '語' }],
    ['https://www.example.com', 'www.example.com', { theme: 'dark' }],
  ]);
  assert.equal(read.unreadable, 1, 'broken.example.com has a value that doesn\'t decode, so none of it is taken');
  assert.deepEqual((await readLocalStorage(chrome(dir), under('localhost'))).origins.map((o) => o.origin), ['http://localhost:3000']);
  assert.deepEqual((await readLocalStorage(chrome(dir), under('b.example'))).origins, []);

  // A profile without Local Storage has none to read.
  const empty = tempDir(t);
  assert.deepEqual((await listStorageSites(chrome(empty))).size, 0);
  assert.deepEqual(await readLocalStorage(chrome(empty), () => true), { origins: [], unreadable: 0 });
});

test('Chromium: an origin over the browser\'s own quota is left out whole', async (t) => {
  const dir = tempDir(t);
  writeDatabase(join(dir, 'Local Storage', 'leveldb'), {
    tables: [{ file: 5, entries: [
      { key: chromiumKey('https://big.example.com', 'blob'), sequence: 1, value: chromiumBytes('x'.repeat(ORIGIN_UNITS)) },
      { key: chromiumKey('https://small.example.com', 'k'), sequence: 2, value: chromiumBytes('v') },
    ] }],
    logNumber: 6,
  });
  const read = await readLocalStorage(chrome(dir), under('example.com'));
  assert.deepEqual(read.origins.map((o) => o.origin), ['https://small.example.com']);
  assert.equal(read.unreadable, 1);
});

test('Chromium: a database being rewritten or damaged gives a plain message and never a value', async (t) => {
  const moving = tempDir(t);
  chromeProfile(moving);
  unlinkSync(join(moving, 'Local Storage', 'leveldb', '000005.ldb'));
  await assert.rejects(readLocalStorage(chrome(moving), () => true),
    (e: Error) => e instanceof CookieReadError && /Google Chrome kept changing its Local Storage/.test(e.message));

  const damaged = tempDir(t);
  writeDatabase(join(damaged, 'Local Storage', 'leveldb'), {
    tables: [{ file: 5, entries: [{ key: chromiumKey('https://app.example.com', 'token'), sequence: 1, value: chromiumBytes('s3cr3t-value') }],
      compress: false }],
    logNumber: 6,
  });
  const table = join(damaged, 'Local Storage', 'leveldb', '000005.ldb');
  const bytes = readFileSync(table);
  bytes[bytes.indexOf('s3cr3t-value')] = bytes[bytes.indexOf('s3cr3t-value')]! ^ 0x01;
  writeFileSync(table, bytes);
  await assert.rejects(listStorageSites(chrome(damaged)), (e: Error) =>
    e instanceof CookieReadError && /form GateRook doesn't know/.test(e.message) && !e.message.includes('s3cr3t'));
});

interface FirefoxRow { key: string; value: Buffer | string; conversion?: number; compression?: number }

function firefoxDb(dir: string, folder: string, rows: FirefoxRow[], schema: 'current' | 'old' = 'current'): void {
  const ls = join(dir, 'storage', 'default', folder, 'ls');
  mkdirSync(ls, { recursive: true });
  const db = new DatabaseSync(join(ls, 'data.sqlite'));
  if (schema === 'current') {
    db.exec(`CREATE TABLE database(origin TEXT NOT NULL, usage INTEGER NOT NULL DEFAULT 0, last_vacuum_time INTEGER NOT NULL DEFAULT 0,
        last_analyze_time INTEGER NOT NULL DEFAULT 0, last_vacuum_size INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE data(key TEXT PRIMARY KEY, utf16_length INTEGER NOT NULL, conversion_type INTEGER NOT NULL,
        compression_type INTEGER NOT NULL, last_access_time INTEGER NOT NULL DEFAULT 0, value BLOB NOT NULL)`);
    const insert = db.prepare('INSERT INTO data(key, utf16_length, conversion_type, compression_type, value) VALUES (?, 0, ?, ?, ?)');
    for (const r of rows) insert.run(r.key, r.conversion ?? 1, r.compression ?? 0, r.value);
  } else {
    db.exec(`CREATE TABLE data(key TEXT PRIMARY KEY, value TEXT NOT NULL, utf16Length INTEGER NOT NULL DEFAULT 0,
      compressed INTEGER NOT NULL DEFAULT 0, lastAccessTime INTEGER NOT NULL DEFAULT 0)`);
    const insert = db.prepare('INSERT INTO data(key, value, compressed) VALUES (?, ?, ?)');
    for (const r of rows) insert.run(r.key, r.value, r.compression ?? 0);
  }
  db.close();
}

test('Firefox: per-origin databases, UTF-8 and UTF-16, Snappy, the older schema; containers and partitions stay out', async (t) => {
  const dir = tempDir(t);
  firefoxDb(dir, 'https+++app.example.com', [
    { key: 'token', value: Buffer.from('ff-token', 'utf8') },
    { key: 'big', value: snappyCompress(Buffer.from('é'.repeat(500), 'utf8')), compression: 1 },
    { key: 'lone', value: Buffer.from('\ud800z', 'utf16le'), conversion: 0 },
    { key: 'packed', value: snappyCompress(Buffer.from('\udfff'.repeat(50), 'utf16le')), conversion: 0, compression: 1 },
  ]);
  firefoxDb(dir, 'https+++app.example.com^userContextId=1', [{ key: 'token', value: Buffer.from('container') }]);
  firefoxDb(dir, 'https+++app.example.com^partitionKey=%28https%2Cother.test%29', [{ key: 'token', value: Buffer.from('partition') }]);
  firefoxDb(dir, 'moz-extension+++0123-abcd', [{ key: 'k', value: Buffer.from('extension') }]);
  firefoxDb(dir, 'http+++localhost+3000', [{ key: 'dev', value: Buffer.from('1') }]);
  firefoxDb(dir, 'http+++[++1]+8080', [{ key: 'six', value: Buffer.from('6') }]);
  firefoxDb(dir, 'https+++broken.example.com', [{ key: 'k', value: Buffer.from([1, 2, 3]), conversion: 0 }]);
  firefoxDb(dir, 'https+++empty.example.com', []);
  firefoxDb(dir, 'https+++old.example.org', [
    { key: 'plain', value: 'text kept as text' },
    { key: 'packed', value: snappyCompress(Buffer.from('ü'.repeat(100), 'utf8')), compression: 1 },
  ], 'old');
  mkdirSync(join(dir, 'storage', 'default', 'https+++noLs.example.com'), { recursive: true });

  assert.deepEqual(Object.fromEntries(await listStorageSites(firefox(dir))), { 'example.com': 5, localhost: 1, '[::1]': 1, 'example.org': 2 });

  const read = await readLocalStorage(firefox(dir), under('example.com'));
  assert.deepEqual(read.origins.map((o) => [o.origin, asObject(o.entries)]), [
    ['https://app.example.com', { token: 'ff-token', big: 'é'.repeat(500), lone: '\ud800z', packed: '\udfff'.repeat(50) }],
  ]);
  assert.equal(read.unreadable, 1);
  assert.deepEqual((await readLocalStorage(firefox(dir), under('example.org'))).origins.map((o) => asObject(o.entries)),
    [{ plain: 'text kept as text', packed: 'ü'.repeat(100) }]);
  assert.deepEqual((await readLocalStorage(firefox(dir), under('[::1]'))).origins.map((o) => [o.origin, o.host]),
    [['http://[::1]:8080', '[::1]']]);
  assert.deepEqual((await readLocalStorage(firefox(dir), under('other.test'))).origins, []);

  const none = tempDir(t);
  assert.deepEqual(await readLocalStorage(firefox(none), () => true), { origins: [], unreadable: 0 });
});

test('Firefox: a database it has open in WAL mode is read with its committed changes', async (t) => {
  const dir = tempDir(t);
  firefoxDb(dir, 'https+++app.example.com', [{ key: 'token', value: Buffer.from('first') }]);
  const browser = new DatabaseSync(join(dir, 'storage', 'default', 'https+++app.example.com', 'ls', 'data.sqlite'));
  try {
    browser.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
    browser.prepare('UPDATE data SET value = ? WHERE key = ?').run(Buffer.from('renewed'), 'token');
    browser.prepare('INSERT INTO data(key, utf16_length, conversion_type, compression_type, value) VALUES (?, 0, 1, 0, ?)')
      .run('added', Buffer.from('later'));
    const read = await readLocalStorage(firefox(dir), () => true);
    assert.deepEqual(read.origins.map((o) => asObject(o.entries)), [{ token: 'renewed', added: 'later' }]);
  } finally {
    browser.close();
  }
});

test('Firefox: what the system refuses for one origin stops the read with a message; a damaged origin is only left out', async (t) => {
  const dir = tempDir(t);
  firefoxDb(dir, 'https+++app.example.com', [{ key: 'token', value: Buffer.from('ff-token') }]);
  firefoxDb(dir, 'https+++www.example.com', [{ key: 'theme', value: Buffer.from('dark') }]);
  const damaged = join(dir, 'storage', 'default', 'https+++www.example.com', 'ls', 'data.sqlite');
  writeFileSync(damaged, 'SQLite format 3\0'.padEnd(4096, '\u0001'));
  const read = await readLocalStorage(firefox(dir), () => true);
  assert.deepEqual([read.origins.map((o) => o.origin), read.unreadable], [['https://app.example.com'], 1]);
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const locked = join(dir, 'storage', 'default', 'https+++app.example.com', 'ls', 'data.sqlite');
    chmodSync(locked, 0o000);
    await assert.rejects(readLocalStorage(firefox(dir), () => true, { platform: process.platform }),
      (e: Error) => e instanceof CookieReadError && e.message === 'The system doesn\'t let GateRook read the Local Storage of Firefox.');
  }
});
