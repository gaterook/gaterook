import assert from 'node:assert/strict';
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  cbcKey, CookieReadError, decryptValue, findSources, firefoxProfiles, listSites, needsKey, normalizeDomain, readCookies,
  readFailure, siteOfHost, underDomain, type CookieSource,
} from '../src/main/browser-cookies.ts';
import { browserKeys } from '../src/main/browser-keys.ts';
import { SnapshotError } from '../src/main/sqlite-snapshot.ts';

const NOW = 1_800_000_000; // seconds
const chromeTime = (unix: number): number => (unix + 11_644_473_600) * 1e6;
const PASSWORD = 'synthetic-safe-storage-password';
const MAC_KEY = pbkdf2Sync(PASSWORD, 'saltysalt', 1003, 16, 'sha1');

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'gw-cookies-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cbc(value: string, host: string, key = MAC_KEY, hashed = true): Buffer {
  const c = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  const plain = Buffer.concat([hashed ? createHash('sha256').update(host).digest() : Buffer.alloc(0), Buffer.from(value)]);
  return Buffer.concat([Buffer.from('v10'), c.update(plain), c.final()]);
}

function gcm(value: string, host: string, key: Buffer): Buffer {
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from(value)])), c.final()]);
  return Buffer.concat([Buffer.from('v10'), nonce, body, c.getAuthTag()]);
}

interface ChromeRow { host: string; name: string; value?: string; enc?: Buffer; expires?: number | null; partition?: string; secure?: number; samesite?: number }

function chromeDb(file: string, cookies: ChromeRow[], version = 24): void {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE cookies(creation_utc INTEGER, host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
      path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, last_access_utc INTEGER, has_expires INTEGER,
      is_persistent INTEGER, priority INTEGER, samesite INTEGER, source_scheme INTEGER)`);
  db.prepare('INSERT INTO meta VALUES (?, ?)').run('version', String(version));
  const insert = db.prepare(`INSERT INTO cookies VALUES (0, ?, ?, ?, ?, ?, '/', ?, ?, 1, 0, ?, ?, 1, ?, 2)`);
  for (const c of cookies) {
    const expires = c.expires === undefined ? NOW + 3600 : c.expires;
    insert.run(c.host, c.partition ?? '', c.name, c.value ?? '', c.enc ?? Buffer.alloc(0), expires === null ? 0 : chromeTime(expires),
      c.secure ?? 1, expires === null ? 0 : 1, expires === null ? 0 : 1, c.samesite ?? 1);
  }
  db.close();
}

function chromeSource(file: string): CookieSource {
  return { id: 'chrome:Default', kind: 'chrome', browser: 'Google Chrome', profile: 'Person 1', root: join(file, '..'), dir: join(file, '..'), cookies: file };
}

test('domains are whole labels; a typo never becomes a wider rule', () => {
  assert.equal(normalizeDomain(' Example.COM. '), 'example.com');
  assert.equal(normalizeDomain('bücher.example'), 'xn--bcher-kva.example');
  for (const bad of ['', 'https://example.com', '*.example.com', '.example.com', 'example.com/x', 'example.com:443', 'a..b', 'user@example.com']) {
    assert.throws(() => normalizeDomain(bad), CookieReadError, bad);
  }
  assert.equal(underDomain('.mail.google.com', 'google.com'), true);
  assert.equal(underDomain('google.com', 'google.com'), true);
  assert.equal(underDomain('notgoogle.com', 'google.com'), false);
  assert.equal(underDomain('google.com.evil.example', 'google.com'), false);
  assert.equal(underDomain('127.0.0.1', '127.0.0.1'), true);
  assert.equal(underDomain('127.0.0.11', '127.0.0.1'), false);
  assert.equal(siteOfHost('.mail.google.com'), 'google.com');
  assert.equal(siteOfHost('www.bbc.co.uk'), 'bbc.co.uk');
  // A private suffix: one person's GitHub Pages site is not another's.
  assert.equal(siteOfHost('someone.github.io'), 'someone.github.io');
  assert.equal(siteOfHost('localhost'), 'localhost');
});

test('profiles come from the browsers\' own folders; a name that is a path is never followed', (t) => {
  const home = tempDir(t);
  const chrome = join(home, 'Library', 'Application Support', 'Google', 'Chrome');
  mkdirSync(join(chrome, 'Default', 'Network'), { recursive: true });
  mkdirSync(join(chrome, 'Profile 2'), { recursive: true });
  mkdirSync(join(chrome, 'Profile 3'), { recursive: true });
  chromeDb(join(chrome, 'Default', 'Network', 'Cookies'), []);
  chromeDb(join(chrome, 'Profile 2', 'Cookies'), []);
  writeFileSync(join(chrome, 'Local State'), JSON.stringify({ profile: { info_cache: {
    Default: { name: 'Person 1', user_name: 'person@example.com' }, 'Profile 2': { name: 'Work\u0007' },
    'Profile 3': { name: 'No cookies' }, '../../outside': { name: 'Escape' } } } }));
  const firefox = join(home, 'Library', 'Application Support', 'Firefox');
  mkdirSync(join(firefox, 'Profiles', 'abc.default-release'), { recursive: true });
  writeFileSync(join(firefox, 'Profiles', 'abc.default-release', 'cookies.sqlite'), '');
  writeFileSync(join(firefox, 'profiles.ini'), '[General]\nStartWithLastProfile=1\n\n[Profile0]\nName=default-release\n'
    + 'IsRelative=1\nPath=Profiles/abc.default-release\n\n[Profile1]\nName=Elsewhere\nIsRelative=0\nPath=/etc\n\n'
    + '[Profile2]\nName=Climb\nIsRelative=1\nPath=../../x\n');
  const sources = findSources({ platform: 'darwin', home, env: {} });
  assert.deepEqual(sources.map((s) => [s.id, s.browser, s.profile]), [
    ['chrome:Default', 'Google Chrome', 'Person 1 (person@example.com)'],
    ['chrome:Profile 2', 'Google Chrome', 'Work'],
    ['firefox:Profiles/abc.default-release', 'Firefox', 'default-release'],
  ]);
  assert.deepEqual(firefoxProfiles('[Profile0]\r\nName=A\r\nPath=p\r\n').map((p) => p.path), ['p']);
});

test('a Chromium profile: values decrypt with the host hash; expired, partitioned and app-bound cookies stay', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'Cookies');
  chromeDb(file, [
    { host: '.example.com', name: 'sid', enc: cbc('synthetic-session', '.example.com') },
    { host: 'app.example.com', name: 'pref', value: 'plain' },
    { host: '.example.com', name: 'old', enc: cbc('x', '.example.com'), expires: NOW - 10 },
    { host: '.example.com', name: 'chips', enc: cbc('x', '.example.com'), partition: 'https://other.example' },
    { host: '.example.com', name: 'bound', enc: Buffer.concat([Buffer.from('v20'), randomBytes(40)]) },
    { host: '.example.com', name: 'session', enc: cbc('until-quit', '.example.com'), expires: null, samesite: 0, secure: 0 },
    { host: '.other.example', name: 'tok', enc: cbc('elsewhere', '.other.example') },
  ]);
  const source = chromeSource(file);
  assert.deepEqual(await listSites(source, NOW), [{ site: 'example.com', cookies: 4 }, { site: 'other.example', cookies: 1 }]);
  const keep = (host: string): boolean => siteOfHost(host) === 'example.com';
  assert.equal(await needsKey(source, keep, NOW), true);
  assert.equal(await needsKey(source, (h) => h === 'app.example.com', NOW), false);
  const { cookies, unreadable } = await readCookies(source, keep, { v10: cbcKey(PASSWORD, 1003) }, NOW);
  assert.equal(unreadable, 1);
  assert.deepEqual(cookies.map((c) => [c.host, c.name, c.value, c.sameSite, c.expires]), [
    ['.example.com', 'sid', 'synthetic-session', 'lax', NOW + 3600],
    ['app.example.com', 'pref', 'plain', 'lax', NOW + 3600],
    // SameSite=None without Secure is no valid cookie: it goes in unspecified.
    ['.example.com', 'session', 'until-quit', 'unspecified', null],
  ]);
  // Another key opens nothing.
  assert.equal((await readCookies(source, keep, { v10: cbcKey('wrong', 1003) }, NOW)).unreadable, 3);
});

test('a profile its browser has open is read as it stands: the browser\'s lock stops nothing, and nothing is written', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'Cookies');
  chromeDb(file, [{ host: '.example.com', name: 'sid', enc: cbc('synthetic-session', '.example.com') }]);
  // As Chromium keeps it: one connection that holds the database for itself.
  const browser = new DatabaseSync(file);
  const other = new DatabaseSync(file);
  try {
    browser.exec('PRAGMA locking_mode = EXCLUSIVE');
    browser.prepare(`INSERT INTO cookies VALUES (0, '.other.example', '', 'tok', 'plain', x'', '/', ?, 1, 0, 0, 1, 1, 1, 1, 2)`)
      .run(chromeTime(NOW + 3600));
    assert.throws(() => other.prepare('SELECT 1 FROM cookies').all(), /locked/, 'SQLite itself is locked out');
    assert.deepEqual(await listSites(chromeSource(file), NOW), [{ site: 'example.com', cookies: 1 }, { site: 'other.example', cookies: 1 }]);
    const { cookies } = await readCookies(chromeSource(file), () => true, { v10: cbcKey(PASSWORD, 1003) }, NOW);
    assert.deepEqual(cookies.map((c) => [c.name, c.value]), [['sid', 'synthetic-session'], ['tok', 'plain']]);
  } finally {
    other.close();
    browser.close();
  }
});

test('a value whose host hash belongs to another host is refused; old databases carry no hash', () => {
  const keys = { v10: cbcKey(PASSWORD, 1003) };
  assert.equal(decryptValue(cbc('moved', '.evil.example'), '.example.com', 24, keys), null);
  assert.equal(decryptValue(cbc('legacy', '.example.com', MAC_KEY, false), '.example.com', 23, keys), 'legacy');
  const winKey = randomBytes(32);
  assert.equal(decryptValue(gcm('windows', '.example.com', winKey), '.example.com', 24, { v10: { alg: 'gcm', key: winKey } }), 'windows');
  const tampered = gcm('windows', '.example.com', winKey);
  tampered[20] = (tampered[20] ?? 0) ^ 1;
  assert.equal(decryptValue(tampered, '.example.com', 24, { v10: { alg: 'gcm', key: winKey } }), null);
});

test('a Firefox profile: containers and partitions stay; expiry in seconds or milliseconds', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'cookies.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE moz_cookies(id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', name TEXT, value TEXT,
    host TEXT, path TEXT, expiry INTEGER, lastAccessed INTEGER, creationTime INTEGER, isSecure INTEGER, isHttpOnly INTEGER,
    inBrowserElement INTEGER DEFAULT 0, sameSite INTEGER DEFAULT 0)`);
  const insert = db.prepare('INSERT INTO moz_cookies(originAttributes, name, value, host, path, expiry, isSecure, isHttpOnly, sameSite) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)');
  insert.run('', 'a', 'one', '.example.com', '/', NOW + 60, 1);
  insert.run('', 'b', 'two', 'example.com', '/', (NOW + 120) * 1000, 2);
  insert.run('^userContextId=2', 'c', 'container', '.example.com', '/', NOW + 60, 1);
  insert.run('^partitionKey=%28https%2Cother.example%29', 'd', 'partitioned', '.example.com', '/', NOW + 60, 1);
  insert.run('', 'e', 'gone', '.example.com', '/', NOW - 60, 1);
  db.close();
  const source: CookieSource = { id: 'firefox:p', kind: 'firefox', browser: 'Firefox', profile: 'p', root: dir, dir, cookies: file };
  assert.equal(await needsKey(source, () => true, NOW), false);
  const { cookies } = await readCookies(source, () => true, {}, NOW);
  assert.deepEqual(cookies.map((c) => [c.name, c.value, c.sameSite, c.expires]), [['a', 'one', 'lax', NOW + 60], ['b', 'two', 'strict', NOW + 120]]);
});

test('a database GateRook does not know, or one it can\'t read, ends in a message the person can act on', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'Cookies');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE cookies(x TEXT)');
  db.close();
  await assert.rejects(listSites(chromeSource(file)), /form GateRook doesn't know/);
  await assert.rejects(listSites(chromeSource(join(dir, 'missing'))),
    (e: Error) => e instanceof CookieReadError && e.message === 'GateRook couldn\'t read the cookies of Google Chrome.');
  const view = join(dir, 'View');
  const other = new DatabaseSync(view);
  other.exec('CREATE TABLE cookies(host_key TEXT, encrypted_value BLOB); CREATE VIEW v AS SELECT 1');
  other.close();
  await assert.rejects(listSites(chromeSource(view)), /form GateRook doesn't know/);
  writeFileSync(join(dir, 'Text'), 'not a database at all, but long enough to have a header of one hundred bytes or so..........');
  await assert.rejects(listSites(chromeSource(join(dir, 'Text'))), /form GateRook doesn't know/);
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(file, 0o000);
    await assert.rejects(listSites(chromeSource(file), NOW, { platform: process.platform }),
      (e: Error) => e instanceof CookieReadError && e.message === 'The system doesn\'t let GateRook read the cookies of Google Chrome.');
  }
});

test('what stopped a read says what the person does: macOS names the app to allow, Windows asks to quit the browser', () => {
  const source = chromeSource('/profile/Cookies');
  const os = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: open '/profile/Cookies'`), { code });
  const said = (e: unknown, reader: Parameters<typeof readFailure>[3], what: 'cookies' | 'Local Storage' = 'cookies'): string =>
    readFailure(e, source, what, reader).message;
  assert.equal(said(os('EPERM'), { platform: 'darwin', app: 'GateRook' }), 'macOS doesn\'t let GateRook read the data of Google Chrome. '
    + 'In System Settings, open Privacy & Security, then Files & Folders, and turn on Google Chrome under GateRook. Then try again.');
  assert.match(said(os('EPERM'), { platform: 'darwin' }), /turn on Google Chrome under the app you started GateRook from, such as your terminal/);
  assert.equal(said(os('EBUSY'), { platform: 'win32' }), 'Google Chrome keeps its cookies locked while it runs. Quit Google Chrome, then try again.');
  assert.equal(said(os('EPERM'), { platform: 'win32' }, 'Local Storage'),
    'Google Chrome keeps its Local Storage locked while it runs. Quit Google Chrome, then try again.');
  assert.equal(said(os('EPERM'), { platform: 'linux' }), 'The system doesn\'t let GateRook read the cookies of Google Chrome.');
  assert.equal(said(os('EACCES'), { platform: 'darwin' }), 'The system doesn\'t let GateRook read the cookies of Google Chrome.');
  assert.equal(said(os('EIO'), { platform: 'darwin' }), 'GateRook couldn\'t read the cookies of Google Chrome.');
  assert.equal(said(new SnapshotError('changing', 'x'), { platform: 'darwin' }),
    'Google Chrome kept changing its cookies while GateRook read them. Try again.');
  assert.equal(said(new SnapshotError('too-large', 'x'), { platform: 'darwin' }), 'The cookie database of Google Chrome is larger than GateRook reads.');
  assert.equal(said(new SnapshotError('layout', 'x'), { platform: 'darwin' }), 'The cookies of Google Chrome have a form GateRook doesn\'t know.');
  assert.equal(said(Object.assign(new Error('no such table: cookies'), { code: 'ERR_SQLITE_ERROR', errcode: 1 }), { platform: 'darwin' }),
    'The cookies of Google Chrome have a form GateRook doesn\'t know.');
  // No path or system text reaches the message; the cause stays for main's log.
  const failure = readFailure(os('EPERM'), source, 'cookies', { platform: 'darwin', app: 'GateRook' });
  assert.ok(!failure.message.includes('/profile'));
  assert.equal((failure.cause as NodeJS.ErrnoException).code, 'EPERM');
  const own = new CookieReadError('Choose the sites to import.');
  assert.equal(readFailure(own, source, 'cookies', { platform: 'darwin' }), own);
});

test('a read macOS refused says what to turn on, and under which app, for the page to show; no other failure does', () => {
  const os = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: open '/profile/Cookies'`), { code });
  const chrome = chromeSource('/profile/Cookies');
  assert.deepEqual(readFailure(os('EPERM'), chrome, 'cookies', { platform: 'darwin', app: 'GateRook' }).refusal, { browser: 'Google Chrome', app: 'GateRook' });
  // A development run: macOS counts it as the app that started it, which only the person sees in the list.
  assert.deepEqual(readFailure(os('EPERM'), chrome, 'Local Storage', { platform: 'darwin' }).refusal, { browser: 'Google Chrome', app: null });
  // System Settings names a browser by its app: Brave's switch is "Brave Browser".
  const brave: CookieSource = { id: 'brave:Default', kind: 'brave', browser: 'Brave', profile: 'P', root: '/x', dir: '/x', cookies: '/x/Cookies' };
  const refused = readFailure(os('EPERM'), brave, 'cookies', { platform: 'darwin', app: 'GateRook' });
  assert.deepEqual(refused.refusal, { browser: 'Brave Browser', app: 'GateRook' });
  assert.match(refused.message, /^macOS doesn't let GateRook read the data of Brave\. .* turn on Brave Browser under GateRook\./);
  for (const [code, platform] of [['EPERM', 'win32'], ['EBUSY', 'win32'], ['EPERM', 'linux'], ['EACCES', 'darwin'], ['EIO', 'darwin']] as const) {
    assert.equal(readFailure(os(code), chrome, 'cookies', { platform }).refusal, null, `${code} on ${platform}`);
  }
  assert.equal(readFailure(new SnapshotError('changing', 'x'), chrome, 'cookies', { platform: 'darwin' }).refusal, null);
  assert.equal(new CookieReadError('Choose the sites to import.').refusal, null);
});

test('macOS: the helper is asked for the fixed item of the browser only, and its refusals become actions', async () => {
  const source: CookieSource = { id: 'brave:Default', kind: 'brave', browser: 'Brave', profile: 'P', root: '/x', dir: '/x', cookies: '/x/Cookies' };
  const calls: { file: string; args: readonly string[]; input: string }[] = [];
  let answer = JSON.stringify({ ok: true, password: PASSWORD });
  const run = async (file: string, args: readonly string[], input: string) => {
    calls.push({ file, args, input });
    return { code: 0, out: Buffer.from(answer) };
  };
  const keys = await browserKeys(source, { platform: 'darwin', helper: '/app/native/gaterook-browser-key', run });
  assert.deepEqual(keys.v10?.key, MAC_KEY);
  assert.deepEqual(calls, [{ file: '/app/native/gaterook-browser-key', args: [], input: '{"service":"Brave Safe Storage"}' }]);
  answer = JSON.stringify({ ok: false, error: 'missing' });
  await assert.rejects(browserKeys(source, { platform: 'darwin', helper: '/h', run }), /Open Brave once/);
  answer = JSON.stringify({ ok: false, error: 'cancelled' });
  await assert.rejects(browserKeys(source, { platform: 'darwin', helper: '/h', run }), /choose Allow/);
  answer = 'not json';
  await assert.rejects(browserKeys(source, { platform: 'darwin', helper: '/h', run }), CookieReadError);
  // Firefox needs no key: no program runs.
  calls.length = 0;
  assert.deepEqual(await browserKeys({ ...source, kind: 'firefox' }, { platform: 'darwin', helper: '/h', run }), {});
  assert.equal(calls.length, 0);
});

test('Windows: the protected key goes on standard input, never the command line, and a short answer is refused', async (t) => {
  const root = tempDir(t);
  const blob = randomBytes(64);
  writeFileSync(join(root, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: Buffer.concat([Buffer.from('DPAPI'), blob]).toString('base64') } }));
  const source: CookieSource = { id: 'edge:Default', kind: 'edge', browser: 'Microsoft Edge', profile: 'P', root, dir: root, cookies: join(root, 'Cookies') };
  const key = randomBytes(32);
  const seen: { args: readonly string[]; input: string }[] = [];
  let out = key.toString('base64');
  const run = async (_file: string, args: readonly string[], input: string) => {
    seen.push({ args, input });
    return { code: 0, out: Buffer.from(out) };
  };
  const keys = await browserKeys(source, { platform: 'win32', helper: null, run });
  assert.deepEqual(keys.v10, { alg: 'gcm', key });
  assert.equal(seen[0]?.input, `${blob.toString('base64')}\n`);
  assert.ok(!seen[0]?.args.join(' ').includes(blob.toString('base64')));
  out = randomBytes(16).toString('base64');
  await assert.rejects(browserKeys(source, { platform: 'win32', helper: null, run }), /Windows didn't open/);
});
