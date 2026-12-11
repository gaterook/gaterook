import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { CookieSource } from '../src/main/browser-cookies.ts';
import { BrowserSignIns, type CookieJar, type JarCookie, type JarCookieDetails } from '../src/main/browser-sign-ins.ts';
import type { BrowserSignIns as State, CookieImportResult, ProfileSite } from '../src/shared/contract.ts';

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
  return { id: 'chrome:Default', kind: 'chrome', browser: 'Google Chrome', profile: 'Person 1', root: dir, cookies: file };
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
  // A subdomain only: the rest of the site stays.
  let st = (await s.action('exclude', 'mail.example.com')) as State;
  assert.equal(jar.value('m'), undefined);
  assert.equal(jar.value('sid'), 'synthetic-a');
  assert.equal(s.covers('mail.example.com'), false);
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
