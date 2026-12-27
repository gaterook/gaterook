import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { CookieReadError, type CookieSource } from '../src/main/browser-cookies.ts';
import {
  BrowserSignIns, MAC_FILES_AND_FOLDERS, refusalAnswer, type CookieJar, type JarCookie, type JarCookieDetails,
} from '../src/main/browser-sign-ins.ts';
import { ORIGIN_UNITS } from '../src/main/browser-storage.ts';
import type { BrowserSignIns as State, CookieImportResult, ProfileSite } from '../src/shared/contract.ts';
import { chromiumBytes, chromiumKey, writeDatabase } from './leveldb-fixture.ts';

const NOW = 1_800_000_000_000; // milliseconds

/** safeStorage stand-in: reversible, but never the plain text on disk. */
const safe = (available = true) => ({
  isAsyncEncryptionAvailable: async () => available,
  encryptStringAsync: async (plain: string) => Buffer.from(`enc:${Buffer.from(plain).toString('base64')}`),
  decryptStringAsync: async (b: Buffer) => {
    const s = b.toString('utf8');
    if (!s.startsWith('enc:')) throw new Error('not ours');
    return { result: Buffer.from(s.slice(4), 'base64').toString('utf8'), shouldReEncrypt: false };
  },
});

/** An Electron session's cookie store, as far as the service uses it. */
class Jar implements CookieJar {
  readonly events = new EventEmitter();
  readonly store = new Map<string, JarCookie>();
  readonly cookies = {
    get: async () => [...this.store.values()],
    set: async (d: JarCookieDetails) => {
      const host = new URL(d.url).hostname;
      const c: JarCookie = { name: d.name, value: d.value, domain: d.domain ?? host, hostOnly: !d.domain, path: d.path,
        secure: d.secure, httpOnly: d.httpOnly, sameSite: d.sameSite, session: d.expirationDate === undefined,
        ...(d.expirationDate === undefined ? {} : { expirationDate: d.expirationDate }) };
      this.store.set(`${c.domain}|${c.path}|${c.name}`, c);
    },
    remove: async (url: string, name: string) => {
      const host = new URL(url).hostname;
      for (const [k, c] of this.store) {
        if (c.name === name && (c.domain === host || c.domain === `.${host}`)) {
          this.store.delete(k);
          this.events.emit('changed', {}, c, 'explicit', true);
        }
      }
    },
    on: (event: 'changed', listener: (...a: never[]) => void) => this.events.on(event, listener as (...a: unknown[]) => void),
  };
  /** The origins whose Local Storage the service cleared in this session. */
  readonly cleared: string[] = [];
  clearStorageData = async (o: { origin: string; storages: string[] }): Promise<void> => {
    assert.deepEqual(o.storages, ['localstorage']);
    this.cleared.push(o.origin);
  };
  value(name: string): string | undefined {
    return [...this.store.values()].find((c) => c.name === name)?.value;
  }
}

function chromeProfile(dir: string): CookieSource {
  const file = join(dir, 'Cookies');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');
    CREATE TABLE cookies(host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT,
      expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, has_expires INTEGER, samesite INTEGER)`);
  const expires = (NOW / 1000 + 86_400 + 11_644_473_600) * 1e6;
  const insert = db.prepare(`INSERT INTO cookies VALUES (?, '', ?, ?, X'', '/', ?, 1, 1, 1, 1)`);
  for (const [host, name, value] of [['.example.com', 'sid', 'synthetic-a'], ['mail.example.com', 'm', 'synthetic-b'],
    ['.bank.example', 'bank', 'synthetic-c'], ['.other.example', 'o', 'synthetic-d']] as const) insert.run(host, name, value, expires);
  db.close();
  return { id: 'chrome:Default', kind: 'chrome', browser: 'Google Chrome', profile: 'Person 1', root: dir, dir, cookies: file };
}

function setup(t: { after(fn: () => void): void }, available = true) {
  const dir = mkdtempSync(join(tmpdir(), 'gw-sign-ins-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = chromeProfile(dir);
  const logs: string[] = [];
  let keyRequests = 0;
  const make = (): BrowserSignIns => new BrowserSignIns({ dir: join(dir, 'user-data'), safe: safe(available), log: (l) => logs.push(l),
    environment: { platform: 'darwin', home: dir, env: {} }, now: () => NOW, sources: () => [source],
    keys: async () => {
      keyRequests++;
      return {};
    } });
  return { dir, make, logs, keyRequests: () => keyRequests };
}

const state = async (s: BrowserSignIns): Promise<State> => (await s.action('state')) as State;

test('an import keeps the chosen sites only; the page sees counts, the disk no plain value, the log no value', async (t) => {
  const { dir, make, logs, keyRequests } = setup(t);
  const s = make();
  const st = await state(s);
  assert.deepEqual(st.profiles, [{ id: 'chrome:Default', browser: 'Google Chrome', profile: 'Person 1' }]);
  assert.equal(st.unavailable, null);
  const sites = (await s.action('sites', 'chrome:Default')) as ProfileSite[];
  assert.deepEqual(sites.map((x) => [x.site, x.cookies, x.imported, x.excluded]),
    [['bank.example', 1, false, false], ['example.com', 2, false, false], ['other.example', 1, false, false]]);
  const result = (await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] })) as CookieImportResult;
  assert.equal(result.sites, 1);
  assert.equal(result.cookies, 2);
  assert.equal(keyRequests(), 0, 'plain values need no key');
  assert.deepEqual(result.state.sites.map((x) => [x.site, x.cookies, x.from]), [['example.com', 2, 'Google Chrome · Person 1']]);
  assert.ok(!JSON.stringify(result).includes('synthetic'));
  const meta = readFileSync(join(dir, 'user-data', 'browser-sign-ins.json'), 'utf8');
  const bin = readFileSync(join(dir, 'user-data', 'browser-sign-ins.bin'), 'utf8');
  assert.ok(!meta.includes('synthetic') && !bin.includes('synthetic-a'));
  assert.ok(!logs.join('\n').includes('synthetic'));
});

test('an import refreshes each open browser once with the new cookies and only for the imported sites', async (t) => {
  const { make, dir } = setup(t);
  const s = make();
  await s.action('import', { profile: 'chrome:Default', sites: ['other.example'] });
  await s.action('exclude', 'mail.example.com');
  const a = new Jar(), b = new Jar();
  const seen: [string[], string | undefined, string | undefined][] = [];
  for (const jar of [a, b]) {
    await s.attach(jar, matches => {
      const sites = ['example.com', 'www.example.com', 'mail.example.com', 'other.example', 'missing.test', 'notexample.com'];
      seen.push([sites.filter(matches), a.value('sid'), b.value('sid')]);
    });
  }
  assert.deepEqual(seen, [], 'opening a browser is not an import');
  const selection = { profile: 'chrome:Default', sites: ['example.com', 'missing.test'] };
  await s.action('import', selection);
  const first = [['example.com', 'www.example.com'], 'synthetic-a', 'synthetic-a'];
  assert.deepEqual(seen, [first, first]);

  s.detach(b);
  const db = new DatabaseSync(join(dir, 'Cookies'));
  db.exec("UPDATE cookies SET value = 'synthetic-new' WHERE name = 'sid'");
  db.close();
  await s.action('import', selection);
  assert.deepEqual(seen, [first, first, [['example.com', 'www.example.com'], 'synthetic-new', 'synthetic-a']]);
});

test('a browser still opening cannot overwrite a fresh import after its tabs refresh', async (t) => {
  const { make, dir } = setup(t);
  const s = make();
  const selection = { profile: 'chrome:Default', sites: ['example.com'] };
  await s.action('import', selection);
  const db = new DatabaseSync(join(dir, 'Cookies'));
  db.exec("UPDATE cookies SET value = 'synthetic-new' WHERE name IN ('sid', 'm')");
  db.close();

  const jar = new Jar();
  const set = jar.cookies.set;
  const started = Promise.withResolvers<void>();
  jar.cookies.set = async details => {
    jar.cookies.set = set;
    await set(details);
    started.resolve();
    // The browser has applied the first cookie but has yet to acknowledge it.
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const values = () => [jar.value('sid'), jar.value('m')];
  const seen: (string | undefined)[][] = [];
  const opening = s.attach(jar, matches => {
    if (matches('mail.example.com')) seen.push(values());
  });
  await started.promise;
  await Promise.all([opening, s.action('import', selection)]);
  assert.deepEqual(seen, [['synthetic-new', 'synthetic-new']]);
  assert.deepEqual(values(), seen[0]);
});

test('a browser opened during import starts once with the new cookies unless it closed while waiting', async (t) => {
  const { make } = setup(t);
  const s = make();
  const active = new Jar(), closed = new Jar();
  const writes: string[] = [];
  const set = active.cookies.set;
  active.cookies.set = async details => {
    writes.push(details.name);
    await set(details);
  };
  let refreshes = 0;
  const importing = s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  const opening = s.attach(active, () => refreshes++);
  const cancelled = s.attach(closed, () => refreshes++);
  s.detach(closed);
  await Promise.all([importing, opening, cancelled]);
  assert.deepEqual(writes.sort(), ['m', 'sid']);
  assert.equal(active.value('sid'), 'synthetic-a');
  assert.equal(refreshes, 0);
  assert.equal(closed.store.size, 0);
});

test('closing a browser while an import is applying cookies stops later writes and the refresh', async (t) => {
  const { make } = setup(t);
  const s = make();
  const jar = new Jar();
  let refreshes = 0;
  await s.attach(jar, () => refreshes++);
  const set = jar.cookies.set;
  jar.cookies.set = async details => {
    await set(details);
    s.detach(jar);
    jar.store.clear();
    jar.cookies.set = set;
  };
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  assert.equal(jar.store.size, 0);
  assert.equal(refreshes, 0);
});

test('a rejected replacement leaves no weaker cookie in the browser or sign-out in the store', async (t) => {
  const { make } = setup(t);
  const s = make();
  const jar = new Jar();
  await jar.cookies.set({ name: 'sid', url: 'https://example.com/', domain: '.example.com', path: '/', value: 'synthetic-a',
    httpOnly: false, secure: false, sameSite: 'lax' });
  await s.attach(jar);
  jar.cookies.set = async () => { throw new Error('Cookie rejected'); };
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  assert.equal(jar.value('sid'), undefined);
  const later = new Jar();
  await s.attach(later);
  assert.equal(later.value('sid'), 'synthetic-a');
});

test('reimporting unchanged cookies keeps them in the result and in the next browser', async (t) => {
  const { make } = setup(t);
  const s = make();
  const selection = { profile: 'chrome:Default', sites: ['example.com'] };
  await s.action('import', selection);
  await s.attach(new Jar());
  const result = await s.action('import', selection) as CookieImportResult;
  assert.equal(result.cookies, 2);
  await s.flush();
  const later = new Jar();
  await make().attach(later);
  assert.equal(later.value('sid'), 'synthetic-a');
  assert.equal(later.value('m'), 'synthetic-b');
});

test('a sign-out still clears the saved cookie after another run extended its expiry', async (t) => {
  const { make } = setup(t);
  const s = make();
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  const a = new Jar(), b = new Jar();
  await s.attach(a);
  await s.attach(b);
  const sid = a.store.get('.example.com|/|sid')!;
  a.events.emit('changed', {}, { ...sid, expirationDate: NOW / 1000 + 172_800 }, 'inserted', false);
  await b.cookies.remove('https://example.com/', 'sid');
  await s.flush();
  const later = new Jar();
  await make().attach(later);
  assert.equal(later.value('sid'), undefined);
});

test('failed or empty imports and changes to exclusions do not refresh any page', async (t) => {
  const { make } = setup(t);
  const s = make();
  const jar = new Jar();
  let refreshes = 0;
  await s.attach(jar, () => refreshes++);
  await s.action('exclude', 'bank.example');
  await assert.rejects(s.action('import', { profile: 'chrome:Default', sites: ['bank.example'] }), /never imported/);
  await s.action('import', { profile: 'chrome:Default', sites: ['missing.test'] });
  await s.action('include', 'bank.example');
  jar.cookies.set = async () => { throw new Error('Cookie rejected'); };
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  await s.action('remove', ['example.com']);
  assert.equal(refreshes, 0);
});

test('a run\'s browser starts signed in; what its site renews or signs out of lasts to the next run', async (t) => {
  const { make } = setup(t);
  const s = make();
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  const jar = new Jar();
  await s.attach(jar);
  assert.equal(jar.value('sid'), 'synthetic-a');
  assert.equal(jar.value('m'), 'synthetic-b');
  assert.equal(jar.value('bank'), undefined);
  // The site renews its session cookie, and sets a cookie of another site, which isn't kept.
  const renewed: JarCookie = { name: 'sid', value: 'synthetic-renewed', domain: '.example.com', hostOnly: false, path: '/', secure: true,
    httpOnly: true, sameSite: 'lax', session: false, expirationDate: NOW / 1000 + 1000 };
  jar.events.emit('changed', {}, renewed, 'inserted', false);
  jar.events.emit('changed', {}, { ...renewed, name: 'track', domain: '.tracker.example' }, 'inserted', false);
  // The old value's removal (the overwrite) doesn't remove the new one.
  jar.events.emit('changed', {}, { ...renewed, value: 'synthetic-a' }, 'explicit', true);
  await s.flush();
  const next = make();
  const jar2 = new Jar();
  await next.attach(jar2);
  assert.equal(jar2.value('sid'), 'synthetic-renewed');
  assert.equal(jar2.value('track'), undefined);
  // A sign-out: the site removes the cookie it has.
  jar2.events.emit('changed', {}, { ...renewed }, 'explicit', true);
  await next.flush();
  const third = new Jar();
  await make().attach(third);
  assert.equal(third.value('sid'), undefined);
  assert.equal(third.value('m'), 'synthetic-b');
});

test('a closed run\'s clearing removes nothing kept', async (t) => {
  const { make } = setup(t);
  const s = make();
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  const jar = new Jar();
  await s.attach(jar);
  s.detach(jar);
  for (const c of [...jar.store.values()]) jar.events.emit('changed', {}, c, 'explicit', true);
  await s.flush();
  const again = new Jar();
  await make().attach(again);
  assert.equal(again.value('sid'), 'synthetic-a');
});

test('an excluded domain is never imported, and excluding one removes what was imported of it, in open runs too', async (t) => {
  const { make } = setup(t);
  const s = make();
  await s.action('exclude', 'bank.example');
  const sites = (await s.action('sites', 'chrome:Default')) as ProfileSite[];
  assert.equal(sites.find((x) => x.site === 'bank.example')?.excluded, true);
  await assert.rejects(s.action('import', { profile: 'chrome:Default', sites: ['bank.example'] }), /never imported/);
  await s.action('import', { profile: 'chrome:Default', sites: ['bank.example', 'example.com', 'other.example'] });
  const jar = new Jar();
  await s.attach(jar);
  assert.equal(jar.value('bank'), undefined);
  assert.equal(jar.value('o'), 'synthetic-d');
  assert.equal(s.covers('mail.example.com'), true);
  const from = ((await s.action('state')) as State).sites[0]?.from ?? '';
  assert.match(from, /^.+ · .+$/);
  assert.equal(s.importedFrom('mail.example.com'), from);
  assert.equal(s.importedFrom('bank.example'), '');
  // A subdomain only: the rest of the site stays.
  let st = (await s.action('exclude', 'mail.example.com')) as State;
  assert.equal(jar.value('m'), undefined);
  assert.equal(jar.value('sid'), 'synthetic-a');
  assert.equal(s.covers('mail.example.com'), false);
  assert.equal(s.importedFrom('mail.example.com'), '');
  assert.equal(s.covers('www.example.com'), true);
  assert.deepEqual(st.excluded, ['bank.example', 'mail.example.com']);
  // The whole site: its record goes too.
  st = (await s.action('exclude', 'example.com')) as State;
  assert.deepEqual(st.sites.map((x) => x.site), ['other.example']);
  assert.equal(jar.value('sid'), undefined);
  // A run's change under an excluded domain is never kept.
  jar.events.emit('changed', {}, { name: 'sid', value: 'synthetic-x', domain: '.example.com', path: '/', secure: true, sameSite: 'lax' }, 'inserted', false);
  await s.flush();
  const later = new Jar();
  await make().attach(later);
  assert.equal(later.value('sid'), undefined);
  st = (await s.action('include', 'example.com')) as State;
  assert.deepEqual(st.excluded, ['bank.example', 'mail.example.com']);
});

test('removing a site signs every open run out of it', async (t) => {
  const { make } = setup(t);
  const s = make();
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com', 'other.example'] });
  const jar = new Jar();
  await s.attach(jar);
  const st = (await s.action('remove', ['example.com'])) as State;
  assert.deepEqual(st.sites.map((x) => x.site), ['other.example']);
  assert.equal(jar.value('sid'), undefined);
  assert.equal(jar.value('o'), 'synthetic-d');
  assert.equal(s.covers('example.com'), false);
});

test('the page can\'t name a path, an unknown profile or a malformed site; nothing imports without protection', async (t) => {
  const { make } = setup(t);
  const s = make();
  await assert.rejects(s.action('sites', '/Users/someone/Library/Cookies'), /no longer on this computer/);
  await assert.rejects(s.action('import', { profile: 'chrome:Profile 9', sites: ['example.com'] }), /no longer on this computer/);
  await assert.rejects(s.action('import', { profile: 'chrome:Default', sites: ['https://example.com/'] }), /Enter a domain/);
  await assert.rejects(s.action('import', { profile: 'chrome:Default', sites: [] }), /Choose the sites/);
  await assert.rejects(s.action('drop-everything'), /Unknown/);
  const { make: unprotected } = setup(t, false);
  const u = unprotected();
  assert.match((await state(u)).unavailable ?? '', /can't protect/);
  await assert.rejects(u.action('import', { profile: 'chrome:Default', sites: ['example.com'] }), /can't protect/);
});

test('a read macOS refused reaches the page as what to turn on; every other failure stays an error', () => {
  const message = 'macOS doesn\'t let GateRook read the data of Google Chrome.';
  assert.deepEqual(refusalAnswer(new CookieReadError(message, { refusal: { browser: 'Google Chrome', app: 'GateRook' } })),
    { refused: { message, browser: 'Google Chrome', app: 'GateRook' } });
  assert.deepEqual(refusalAnswer(new CookieReadError(message, { refusal: { browser: 'Google Chrome', app: null } })),
    { refused: { message, browser: 'Google Chrome', app: null } });
  assert.equal(refusalAnswer(new CookieReadError('Google Chrome keeps its cookies locked while it runs.')), null);
  assert.equal(refusalAnswer(new Error('Unknown sign-in action.')), null);
  assert.equal(refusalAnswer(undefined), null);
});

test('the page has main open Files & Folders, on macOS only, and can\'t choose what opens', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-sign-ins-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let opened = 0;
  const open = async (): Promise<void> => {
    opened++;
  };
  const make = (platform: NodeJS.Platform, openSettings?: () => Promise<void>): BrowserSignIns => new BrowserSignIns({
    dir: join(dir, platform), safe: safe(true), log: () => {}, environment: { platform, home: dir, env: {} }, now: () => NOW,
    sources: () => [], keys: async () => ({}), ...(openSettings ? { openSettings } : {}) });
  assert.equal(MAC_FILES_AND_FOLDERS, 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders');
  assert.equal(await make('darwin', open).action('settings'), null);
  // An argument from the page changes nothing: the opener takes none.
  assert.equal(await make('darwin', open).action('settings', 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera'), null);
  assert.equal(opened, 2);
  await assert.rejects(make('win32', open).action('settings'), /Only macOS/);
  await assert.rejects(make('linux', open).action('settings'), /Only macOS/);
  await assert.rejects(make('darwin').action('settings'), /Only macOS/);
  assert.equal(opened, 2);
});

test('a store this computer can\'t open any more starts empty, and says so', async (t) => {
  const { dir, make, logs } = setup(t);
  const s = make();
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(dir, 'user-data', 'browser-sign-ins.bin'), 'damaged');
  const next = make();
  const jar = new Jar();
  await next.attach(jar);
  assert.equal(jar.store.size, 0);
  assert.ok(logs.some((l) => /couldn't be opened/.test(l)));
});

/** The profile's Local Storage: example.com's app origin, a site with Local Storage only, and one never asked for. */
function chromeStorage(dir: string): void {
  writeDatabase(join(dir, 'Local Storage', 'leveldb'), {
    tables: [{ file: 5, entries: [
      { key: chromiumKey('https://app.example.com', 'token'), sequence: 1, value: chromiumBytes('synthetic-ls-token') },
      { key: chromiumKey('https://app.example.com', 'theme'), sequence: 2, value: chromiumBytes('dark') },
      { key: chromiumKey('https://only-storage.example', 'jwt'), sequence: 3, value: chromiumBytes('synthetic-ls-jwt') },
      { key: chromiumKey('https://other.example', 'x'), sequence: 4, value: chromiumBytes('synthetic-ls-other') },
    ] }],
    logNumber: 6,
  });
}

const entries = (list: [string, string][] | null): Record<string, string> | null => (list ? Object.fromEntries(list) : null);

test('Local Storage comes with the cookies: counts for the page, nothing plain on disk or in the log', async (t) => {
  const { dir, make, logs } = setup(t);
  chromeStorage(dir);
  const s = make();
  await state(s);
  const sites = (await s.action('sites', 'chrome:Default')) as ProfileSite[];
  assert.deepEqual(sites.map((x) => [x.site, x.cookies, x.storage]),
    [['bank.example', 1, 0], ['example.com', 2, 2], ['only-storage.example', 0, 1], ['other.example', 1, 1]]);
  const result = (await s.action('import', { profile: 'chrome:Default', sites: ['example.com', 'only-storage.example'] })) as CookieImportResult;
  assert.deepEqual([result.sites, result.cookies, result.storage, result.storageError], [2, 2, 3, null]);
  assert.deepEqual(result.state.sites.map((x) => [x.site, x.cookies, x.storage]), [['example.com', 2, 2], ['only-storage.example', 0, 1]]);
  const bin = readFileSync(join(dir, 'user-data', 'browser-sign-ins-storage.bin'), 'utf8');
  assert.ok(!bin.includes('synthetic-ls'));
  assert.ok(!readFileSync(join(dir, 'user-data', 'browser-sign-ins.json'), 'utf8').includes('synthetic'));
  assert.ok(!JSON.stringify(result).includes('synthetic') && !logs.join('\n').includes('synthetic'));
});

test('a run\'s page gets its own origin\'s Local Storage, once per run; no other origin and no closed run gets any', async (t) => {
  const { dir, make } = setup(t);
  chromeStorage(dir);
  const s = make();
  await state(s);
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  const jar = new Jar();
  assert.equal(s.storageFor(jar, 'https://app.example.com'), null, 'a session that isn\'t a run\'s');
  await s.attach(jar);
  assert.deepEqual(entries(s.storageFor(jar, 'https://app.example.com')), { token: 'synthetic-ls-token', theme: 'dark' });
  assert.equal(s.storageFor(jar, 'https://app.example.com'), null, 'once per run: its pages share the storage');
  assert.deepEqual(s.storageFor(jar, 'https://www.example.com'), [], 'an origin of the site without any starts empty');
  assert.equal(s.storageFor(jar, 'https://other.example'), null, 'a site not imported');
  assert.equal(s.storageFor(jar, 'https://app.example.com/'), null);
  assert.equal(s.storageFor(jar, 'chrome-extension://abc'), null);
  const other = new Jar();
  await s.attach(other);
  assert.equal(s.storageFor(other, 'https://app.example.com')?.length, 2, 'each run has it');
  s.detach(other);
  assert.equal(s.storageFor(other, 'https://www.example.com'), null, 'a closed run');
  await s.action('exclude', 'app.example.com');
  const third = new Jar();
  await s.attach(third);
  assert.equal(s.storageFor(third, 'https://app.example.com'), null, 'an excluded host');
});

test('what a run\'s pages change in Local Storage lasts to the next run; changes before it had the entries don\'t', async (t) => {
  const { dir, make } = setup(t);
  chromeStorage(dir);
  const s = make();
  await state(s);
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  const jar = new Jar();
  await s.attach(jar);
  s.storageChange(jar, 'https://app.example.com', { kind: 'set', key: 'token', value: 'before-the-entries' });
  s.storageFor(jar, 'https://app.example.com');
  s.storageFor(jar, 'https://www.example.com');
  s.storageChange(jar, 'https://app.example.com', { kind: 'set', key: 'token', value: 'synthetic-renewed' });
  s.storageChange(jar, 'https://app.example.com', { kind: 'remove', key: 'theme' });
  s.storageChange(jar, 'https://www.example.com', { kind: 'set', key: 'seen', value: '1' });
  s.storageChange(jar, 'https://other.example', { kind: 'set', key: 'x', value: 'off the imported sites' });
  await s.flush();
  const next = make();
  const jar2 = new Jar();
  await next.attach(jar2);
  assert.deepEqual(entries(next.storageFor(jar2, 'https://app.example.com')), { token: 'synthetic-renewed' });
  assert.deepEqual(entries(next.storageFor(jar2, 'https://www.example.com')), { seen: '1' });
  assert.deepEqual((await state(next)).sites.map((x) => [x.site, x.storage]), [['example.com', 2]]);
  // A sign-out that clears the origin's storage: none of it is kept. A closed run's changes aren't either.
  next.storageChange(jar2, 'https://app.example.com', { kind: 'clear' });
  next.detach(jar2);
  next.storageChange(jar2, 'https://www.example.com', { kind: 'set', key: 'seen', value: 'after the run closed' });
  await next.flush();
  const third = make();
  const jar3 = new Jar();
  await third.attach(jar3);
  assert.deepEqual(third.storageFor(jar3, 'https://app.example.com'), []);
  assert.deepEqual(entries(third.storageFor(jar3, 'https://www.example.com')), { seen: '1' });
});

test('importing a site again replaces its Local Storage; a run keeps no change to it until a page has the new entries', async (t) => {
  const { dir, make } = setup(t);
  chromeStorage(dir);
  const s = make();
  await state(s);
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  const jar = new Jar();
  await s.attach(jar);
  s.storageFor(jar, 'https://app.example.com');
  writeDatabase(join(dir, 'Local Storage', 'leveldb'), {
    tables: [{ file: 5, entries: [{ key: chromiumKey('https://app.example.com', 'token'), sequence: 1, value: chromiumBytes('synthetic-second') }] }],
    logNumber: 6,
  });
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  s.storageChange(jar, 'https://app.example.com', { kind: 'set', key: 'theme', value: 'from a page with the old entries' });
  assert.deepEqual(entries(s.storageFor(jar, 'https://app.example.com')), { token: 'synthetic-second' });
  s.storageChange(jar, 'https://app.example.com', { kind: 'set', key: 'theme', value: 'light' });
  await s.flush();
  const next = make();
  const jar2 = new Jar();
  await next.attach(jar2);
  assert.deepEqual(entries(next.storageFor(jar2, 'https://app.example.com')), { token: 'synthetic-second', theme: 'light' });
});

test('removing or excluding a site clears its Local Storage from the store and from open runs', async (t) => {
  const { dir, make } = setup(t);
  chromeStorage(dir);
  const s = make();
  await state(s);
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com', 'other.example'] });
  const jar = new Jar();
  await s.attach(jar);
  for (const origin of ['https://app.example.com', 'https://www.example.com', 'https://other.example']) s.storageFor(jar, origin);
  await s.action('remove', ['example.com']);
  assert.deepEqual(jar.cleared.sort(), ['https://app.example.com', 'https://www.example.com']);
  s.storageChange(jar, 'https://app.example.com', { kind: 'set', key: 'token', value: 'after the removal' });
  assert.equal(s.storageFor(jar, 'https://app.example.com'), null);
  await s.action('exclude', 'other.example');
  assert.ok(jar.cleared.includes('https://other.example'));
  assert.equal(existsSync(join(dir, 'user-data', 'browser-sign-ins-storage.bin')), false, 'nothing left to keep');
  assert.deepEqual((await state(s)).sites, []);
});

test('an origin that grows past what GateRook keeps is kept no more, by any open run', async (t) => {
  const { dir, make, logs } = setup(t);
  chromeStorage(dir);
  const s = make();
  await state(s);
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  const a = new Jar();
  const b = new Jar();
  await s.attach(a);
  await s.attach(b);
  s.storageFor(a, 'https://app.example.com');
  s.storageFor(b, 'https://app.example.com');
  s.storageChange(a, 'https://app.example.com', { kind: 'set', key: 'cache', value: 'x'.repeat(ORIGIN_UNITS) });
  s.storageChange(b, 'https://app.example.com', { kind: 'set', key: 'token', value: 'a part of it' });
  await s.flush();
  const next = make();
  const c = new Jar();
  await next.attach(c);
  assert.deepEqual(next.storageFor(c, 'https://app.example.com'), []);
  assert.ok(logs.some((l) => /grew past what GateRook keeps/.test(l)));
});

test('Local Storage that can\'t be read doesn\'t stop the cookies, and the result says why', async (t) => {
  const { dir, make, logs } = setup(t);
  const ldb = join(dir, 'Local Storage', 'leveldb');
  mkdirSync(ldb, { recursive: true });
  writeFileSync(join(ldb, 'CURRENT'), 'MANIFEST-000001\n');
  writeFileSync(join(ldb, 'MANIFEST-000001'), 'not a manifest');
  const s = make();
  await state(s);
  const sites = (await s.action('sites', 'chrome:Default')) as ProfileSite[];
  assert.deepEqual(sites.map((x) => [x.site, x.storage]), [['bank.example', 0], ['example.com', 0], ['other.example', 0]]);
  assert.ok(logs.some((l) => /Local Storage of Google Chrome couldn't be listed/.test(l)));
  const result = (await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] })) as CookieImportResult;
  assert.deepEqual([result.cookies, result.storage], [2, 0]);
  assert.match(result.storageError ?? '', /Local Storage of Google Chrome has a form GateRook doesn't know/);
});

test('a Local Storage file that can\'t be opened or was tampered with keeps only what is sound', async (t) => {
  const { dir, make, logs } = setup(t);
  chromeStorage(dir);
  const s = make();
  await state(s);
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  const file = join(dir, 'user-data', 'browser-sign-ins-storage.bin');
  writeFileSync(file, 'damaged');
  const next = make();
  const jar = new Jar();
  await next.attach(jar);
  assert.equal(jar.value('sid'), 'synthetic-a', 'the cookies stay');
  assert.deepEqual(next.storageFor(jar, 'https://app.example.com'), []);
  assert.ok(logs.some((l) => /Local Storage couldn't be opened/.test(l)));
  next.storageChange(jar, 'https://app.example.com', { kind: 'set', key: 'k', value: 'v' });
  await next.flush();
  assert.notEqual(readFileSync(file, 'utf8'), 'damaged');

  const forged = JSON.stringify({ version: 1, origins: [
    ['https://app.example.com', [['token', 'sound']]],
    ['javascript:alert(1)', [['k', 'v']]],
    ['https://www.example.com/', [['k', 'v']]],
    ['https://mail.example.com', [['k', 1]]],
  ] });
  writeFileSync(file, Buffer.from(`enc:${Buffer.from(forged).toString('base64')}`));
  const third = make();
  const jar3 = new Jar();
  await third.attach(jar3);
  assert.deepEqual(entries(third.storageFor(jar3, 'https://app.example.com')), { token: 'sound' });
  assert.deepEqual(third.storageFor(jar3, 'https://mail.example.com'), []);
});

test('a tab that starts listening to an open page keeps what its origin has; an empty one keeps none', async (t) => {
  const { dir, make } = setup(t);
  chromeStorage(dir);
  const s = make();
  await state(s);
  await s.action('import', { profile: 'chrome:Default', sites: ['example.com'] });
  const jar = new Jar();
  await s.attach(jar);
  s.storageChange(jar, 'https://app.example.com', { kind: 'replace', entries: [['before', 'the entries']] });
  s.storageFor(jar, 'https://app.example.com');
  s.storageFor(jar, 'https://www.example.com');
  s.storageChange(jar, 'https://app.example.com', { kind: 'replace', entries: [['token', 'from a new window'], ['n', '1']] });
  s.storageChange(jar, 'https://www.example.com', { kind: 'replace', entries: [] });
  await s.flush();
  const next = make();
  const jar2 = new Jar();
  await next.attach(jar2);
  assert.deepEqual(entries(next.storageFor(jar2, 'https://app.example.com')), { token: 'from a new window', n: '1' });
  next.storageChange(jar2, 'https://app.example.com', { kind: 'replace', entries: [] });
  await next.flush();
  const third = make();
  const jar3 = new Jar();
  await third.attach(jar3);
  assert.deepEqual(third.storageFor(jar3, 'https://app.example.com'), []);
});
