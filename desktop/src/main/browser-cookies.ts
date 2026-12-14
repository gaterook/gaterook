// Reading the sign-in cookies of the person's own browsers, for the browsers of task runs (docs/coding-agents.md §6.8,
// "Sign-ins from your browser"). Only main reads them, and only when the person imports: the profiles and sites come
// from the browsers' files, the values are decrypted with the browser's key, and nothing of a value leaves main.
//
// - Chromium browsers (Chrome, Edge, Brave, Chromium) keep cookies in SQLite (`<profile>/Network/Cookies`, older
//   `<profile>/Cookies`). Values are encrypted: `v10` on macOS with AES-128-CBC under PBKDF2 of the browser's Safe
//   Storage password (macOS keychain), `v10`/`v11` on Linux the same way (`peanuts`, or the Secret Service password),
//   `v10` on Windows with AES-256-GCM under the DPAPI-protected key of `Local State`. A database of version 24 or later
//   puts SHA-256 of the cookie's host before the value. `v20` (Chrome's app-bound encryption on Windows) can't be
//   read by any other program: such cookies are counted, never imported.
// - Firefox keeps them in `cookies.sqlite` (`moz_cookies`), not encrypted.
// - The database is read as it stands while the browser runs, never copied: sqlite-snapshot.ts reads its bytes and
//   opens them in memory. What stops a read is the system: on macOS the person allows the app that reads another app's
//   data (Privacy & Security, Files & Folders), and on Windows a running Chromium browser keeps the file locked.
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getDomain } from 'tldts';
import { SnapshotError, withSnapshot } from './sqlite-snapshot.ts';

export type BrowserKind = 'chrome' | 'edge' | 'brave' | 'chromium' | 'firefox';
export type SameSite = 'unspecified' | 'no_restriction' | 'lax' | 'strict';

/** A profile of a browser on this computer that has a cookie database. */
export interface CookieSource {
  /** `<kind>:<profile folder>`: what the person picks; main finds the source again by it, never by a path. */
  readonly id: string;
  readonly kind: BrowserKind;
  readonly browser: string;
  /** The profile's name, and its account when the browser knows one. */
  readonly profile: string;
  /** The browser's user data folder (Chromium's `Local State` lies there). */
  readonly root: string;
  /** The profile's own folder (its Local Storage lies there). */
  readonly dir: string;
  readonly cookies: string;
}

/** A cookie as the browser keeps it: `host` with a leading dot is a domain cookie. */
export interface BrowserCookie {
  readonly host: string;
  readonly name: string;
  readonly value: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: SameSite;
  /** Seconds since 1970, or null for a cookie that ends with the browser session. */
  readonly expires: number | null;
}

/** What the browser's key is, by the prefix of an encrypted value. */
export interface KeySpec {
  readonly alg: 'cbc' | 'gcm';
  readonly key: Buffer;
}
export type ChromiumKeys = Partial<Record<'v10' | 'v11', KeySpec>>;

export interface Environment {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * The app macOS asks the person about when GateRook reads a browser's files, as Files & Folders lists it: GateRook
   * itself when installed. Unknown in a development run, which reads with the permissions of the app that started it.
   */
  readonly app?: string;
}

/** Who reads: what stops a read, and what the person does about it, depends on the system and the app. */
export type Reader = Pick<Environment, 'platform' | 'app'>;

const INSTALLED: Reader = { platform: process.platform, app: 'GateRook' };

interface ChromiumBrowser {
  readonly kind: Exclude<BrowserKind, 'firefox'>;
  readonly name: string;
  readonly mac: string;
  readonly windows: string;
  readonly linux: string;
  /** The macOS keychain item that holds the browser's Safe Storage password. */
  readonly keychain: string;
  /** The Secret Service's `application` attribute on Linux. */
  readonly secret: string;
  /** Its app's name on macOS where it isn't `name`: System Settings names the browser's switches by it. */
  readonly macApp?: string;
}

/** The browsers GateRook imports from, and nothing else: also the only keychain items main ever asks for. */
export const CHROMIUM: readonly ChromiumBrowser[] = [
  { kind: 'chrome', name: 'Google Chrome', mac: 'Google/Chrome', windows: 'Google\\Chrome\\User Data', linux: 'google-chrome',
    keychain: 'Chrome Safe Storage', secret: 'chrome' },
  { kind: 'edge', name: 'Microsoft Edge', mac: 'Microsoft Edge', windows: 'Microsoft\\Edge\\User Data', linux: 'microsoft-edge',
    keychain: 'Microsoft Edge Safe Storage', secret: 'chromium' },
  { kind: 'brave', name: 'Brave', mac: 'BraveSoftware/Brave-Browser', windows: 'BraveSoftware\\Brave-Browser\\User Data',
    linux: 'BraveSoftware/Brave-Browser', keychain: 'Brave Safe Storage', secret: 'brave', macApp: 'Brave Browser' },
  { kind: 'chromium', name: 'Chromium', mac: 'Chromium', windows: 'Chromium\\User Data', linux: 'chromium',
    keychain: 'Chromium Safe Storage', secret: 'chromium' },
];

/** Chromium counts time in microseconds since 1601; Unix time starts this many seconds later. */
const WINDOWS_EPOCH_SECONDS = 11_644_473_600;
const MAX_ROWS = 200_000;
const MAX_VALUE = 8192;
/** The largest database read, and the largest WAL beside it: a cookie database is a few megabytes. */
export const MAX_DATABASE = 64 * 1024 * 1024;

/**
 * What the person can change so that a read works: macOS keeps a browser's data from the app GateRook counts as, until
 * they turn the browser on under that app in Privacy & Security › Files & Folders.
 */
export interface ReadRefusal {
  /** The browser's app, as Files & Folders names its switch. */
  readonly browser: string;
  /** The app Files & Folders lists that switch under: GateRook, or null in a development run (the app that started it). */
  readonly app: string | null;
}

/** A failure the person can act on: its message is shown as it is. */
export class CookieReadError extends Error {
  /** Set when macOS refused the read: what to turn on in Files & Folders. */
  readonly refusal: ReadRefusal | null;

  constructor(message: string, options?: ErrorOptions & { refusal?: ReadRefusal }) {
    super(message, options);
    this.refusal = options?.refusal ?? null;
  }
}

// ── Domains ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A domain as the person enters it to exclude it: lowercase DNS labels (IDNs as punycode), an IPv4 address, or an IPv6
 * address in brackets; never a scheme, port, path or wildcard, so a typo can't become a wider rule.
 */
export function normalizeDomain(input: unknown): string {
  const invalid = (): Error => new CookieReadError('Enter a domain such as example.com, without a scheme, port or path.');
  if (typeof input !== 'string') throw invalid();
  const raw = input.trim();
  if (!raw || /[\s\p{Cc}\p{Cf}/\\@?#%*]/u.test(raw) || (raw.includes(':') && !/^\[[a-f0-9:.]+\]$/i.test(raw))) throw invalid();
  let host: string;
  try {
    host = new URL(`https://${raw}`).hostname.replace(/\.$/, '');
  } catch {
    throw invalid();
  }
  if (host.startsWith('[') && host.endsWith(']')) return host;
  if (host.length > 253 || host.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) throw invalid();
  if (/^[0-9.]+$/.test(host) && raw.replace(/\.$/, '') !== host) throw invalid();
  return host;
}

/** A cookie's host without its leading dot, lowercase. */
export function bareHost(host: string): string {
  return host.replace(/^\./, '').toLowerCase();
}

/** An IP address: matched only as itself, never as a parent of anything. */
function literal(host: string): boolean {
  return host.startsWith('[') || host.includes(':') || /^[0-9.]+$/.test(host);
}

/** Whether `host` is `domain` or lies under it, by whole labels; an address only matches itself. */
export function underDomain(host: string, domain: string): boolean {
  const h = bareHost(host);
  if (literal(h) || literal(domain)) return h.replace(/^\[|\]$/g, '') === domain.replace(/^\[|\]$/g, '');
  return h === domain || h.endsWith(`.${domain}`);
}

/** The site a host belongs to: its registrable domain (`mail.google.com` → `google.com`), or the host itself. */
export function siteOfHost(host: string): string {
  const h = bareHost(host);
  if (literal(h)) return h;
  return getDomain(h, { allowPrivateDomains: true }) ?? h;
}

// ── Profiles ─────────────────────────────────────────────────────────────────────────────────────────────────────

function chromiumRoot(b: ChromiumBrowser, e: Environment): string | null {
  if (e.platform === 'darwin') return join(e.home, 'Library', 'Application Support', ...b.mac.split('/'));
  if (e.platform === 'win32') {
    const local = e.env['LOCALAPPDATA'];
    return local ? join(local, ...b.windows.split('\\')) : null;
  }
  return join(e.env['XDG_CONFIG_HOME'] || join(e.home, '.config'), ...b.linux.split('/'));
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/** A profile folder name of Chromium: a plain name, never a path. */
const PROFILE_DIR = /^[A-Za-z0-9 ._-]{1,64}$/;

function chromiumSources(b: ChromiumBrowser, e: Environment): CookieSource[] {
  const root = chromiumRoot(b, e);
  if (!root || !existsSync(root)) return [];
  const state = readJson(join(root, 'Local State')) as { profile?: { info_cache?: Record<string, unknown> } } | null;
  const cache = state?.profile?.info_cache && typeof state.profile.info_cache === 'object' ? state.profile.info_cache : {};
  const dirs = new Set(Object.keys(cache));
  dirs.add('Default');
  const out: CookieSource[] = [];
  const order = (a: string, z: string): number => (a === 'Default' ? -1 : z === 'Default' ? 1 : a.localeCompare(z, 'en', { numeric: true }));
  for (const dir of [...dirs].sort(order)) {
    if (!PROFILE_DIR.test(dir) || /^\.+$/.test(dir) || dir === 'System Profile' || dir === 'Guest Profile') continue;
    const cookies = [join(root, dir, 'Network', 'Cookies'), join(root, dir, 'Cookies')].find((f) => isFile(f));
    if (!cookies) continue;
    const info = (cache[dir] ?? {}) as { name?: unknown; user_name?: unknown };
    const name = typeof info.name === 'string' && clean(info.name) ? clean(info.name) : dir;
    const account = typeof info.user_name === 'string' ? clean(info.user_name) : '';
    out.push({ id: `${b.kind}:${dir}`, kind: b.kind, browser: b.name,
      profile: account && account !== name ? `${name} (${account})` : name, root, dir: join(root, dir), cookies });
  }
  return out;
}

function firefoxRoots(e: Environment): string[] {
  if (e.platform === 'darwin') return [join(e.home, 'Library', 'Application Support', 'Firefox')];
  if (e.platform === 'win32') return e.env['APPDATA'] ? [join(e.env['APPDATA'], 'Mozilla', 'Firefox')] : [];
  return [join(e.home, '.mozilla', 'firefox'), join(e.home, 'snap', 'firefox', 'common', '.mozilla', 'firefox')];
}

/** The `[Profile…]` sections of profiles.ini: name and folder. */
export function firefoxProfiles(ini: string): { name: string; path: string; relative: boolean }[] {
  const out: { name: string; path: string; relative: boolean }[] = [];
  let section: Record<string, string> | null = null;
  const flush = (): void => {
    if (section?.['Path']) out.push({ name: section['Name'] || section['Path'], path: section['Path'], relative: section['IsRelative'] !== '0' });
  };
  for (const raw of ini.split(/\r?\n/)) {
    const line = raw.trim();
    const head = /^\[(.+)\]$/.exec(line);
    if (head) {
      flush();
      section = /^Profile\d+$/.test(head[1] ?? '') ? {} : null;
    } else if (section && line.includes('=')) {
      const at = line.indexOf('=');
      section[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
  }
  flush();
  return out;
}

function firefoxSources(e: Environment): CookieSource[] {
  const out: CookieSource[] = [];
  for (const root of firefoxRoots(e)) {
    let ini: string;
    try {
      ini = readFileSync(join(root, 'profiles.ini'), 'utf8');
    } catch {
      continue;
    }
    for (const p of firefoxProfiles(ini)) {
      // A relative folder only: an absolute Path in profiles.ini, or one that climbs out, is never followed.
      if (!p.relative || !/^[\w .-]+(?:[\\/][\w .-]+)*$/.test(p.path) || p.path.split(/[\\/]/).some((s) => /^\.+$/.test(s))) continue;
      const dir = join(root, ...p.path.split(/[\\/]/));
      const cookies = join(dir, 'cookies.sqlite');
      if (!isFile(cookies)) continue;
      const id = `firefox:${p.path.replace(/\\/g, '/')}`;
      if (out.some((s) => s.id === id)) continue;
      out.push({ id, kind: 'firefox', browser: 'Firefox', profile: clean(p.name) || p.path, root, dir, cookies });
    }
  }
  return out;
}

/** Every profile with cookies of the browsers GateRook imports from. */
export function findSources(e: Environment): CookieSource[] {
  return [...CHROMIUM.flatMap((b) => chromiumSources(b, e)), ...firefoxSources(e)];
}

export function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function clean(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 120);
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────────────────────────────

interface Row {
  readonly host: string;
  readonly name: string;
  readonly value: string;
  readonly encrypted: Uint8Array | null;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: SameSite;
  readonly expires: number | null;
}

/**
 * What the person reads when a browser's cookies or Local Storage couldn't be read: what stopped it, and what to do.
 * A CookieReadError passes as it is.
 */
export function readFailure(e: unknown, source: CookieSource, what: 'cookies' | 'Local Storage', reader: Reader = INSTALLED): CookieReadError {
  if (e instanceof CookieReadError) return e;
  const b = source.browser;
  const form = what === 'cookies' ? `The cookies of ${b} have a form GateRook doesn't know.` : `The Local Storage of ${b} has a form GateRook doesn't know.`;
  if (e instanceof SnapshotError) {
    switch (e.reason) {
      case 'changing': return new CookieReadError(`${b} kept changing its ${what} while GateRook read ${what === 'cookies' ? 'them' : 'it'}. `
        + 'Try again.', { cause: e });
      case 'too-large': return new CookieReadError(what === 'cookies' ? `The cookie database of ${b} is larger than GateRook reads.`
        : `The Local Storage of ${b} is larger than GateRook reads.`, { cause: e });
      case 'not-a-file': return new CookieReadError(`GateRook couldn't read the ${what} of ${b}.`, { cause: e });
      default: return new CookieReadError(form, { cause: e });
    }
  }
  const code = (e as NodeJS.ErrnoException | null)?.code;
  // Not the system's: SQLite, or a database it doesn't take.
  if (typeof code !== 'string' || code.startsWith('ERR_')) return new CookieReadError(form, { cause: e });
  if (code === 'EPERM' && reader.platform === 'darwin') {
    // macOS keeps the data of one app from another until the person allows it, by the app it counts as the reader.
    const refusal: ReadRefusal = { browser: CHROMIUM.find((x) => x.kind === source.kind)?.macApp ?? b, app: reader.app ?? null };
    const under = refusal.app ?? 'the app you started GateRook from, such as your terminal or code editor';
    return new CookieReadError(`macOS doesn't let GateRook read the data of ${b}. In System Settings, open Privacy & Security, `
      + `then Files & Folders, and turn on ${refusal.browser} under ${under}. Then try again.`, { cause: e, refusal });
  }
  // Windows: a running Chromium browser opens its files for itself alone.
  if (code === 'EBUSY' || (code === 'EPERM' && reader.platform === 'win32')) {
    return new CookieReadError(`${b} keeps its ${what} locked while it runs. Quit ${b}, then try again.`, { cause: e });
  }
  if (code === 'EPERM' || code === 'EACCES') {
    return new CookieReadError(`The system doesn't let GateRook read the ${what} of ${b}.`, { cause: e });
  }
  return new CookieReadError(`GateRook couldn't read the ${what} of ${b}.`, { cause: e });
}

/** Runs `use` on the browser's cookie database as it stands, read while the browser runs. */
async function withCookies<T>(source: CookieSource, reader: Reader, use: (db: DatabaseSync) => T): Promise<T> {
  try {
    return await withSnapshot(source.cookies, { maxBytes: MAX_DATABASE }, use);
  } catch (e) {
    throw readFailure(e, source, 'cookies', reader);
  }
}

export function columns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
}

/** Firefox: 0 None, 1 Lax, 2 Strict. Chromium: -1 unspecified, 0 None, 1 Lax, 2 Strict. None needs Secure. */
function sameSiteOf(n: number, secure: boolean): SameSite {
  const s: SameSite = n === 1 ? 'lax' : n === 2 ? 'strict' : n === 0 ? 'no_restriction' : 'unspecified';
  return s === 'no_restriction' && !secure ? 'unspecified' : s;
}

function text(v: unknown): string {
  return typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : v == null ? '' : String(v);
}

function rows(source: CookieSource, db: DatabaseSync, now: number): { rows: Row[]; version: number } {
  if (source.kind === 'firefox') {
    const has = columns(db, 'moz_cookies');
    if (!has.has('host') || !has.has('value')) throw new CookieReadError(`The cookies of ${source.browser} have a form GateRook doesn't know.`);
    const sql = `SELECT host, name, value, path, expiry, isSecure, isHttpOnly, ${has.has('sameSite') ? 'sameSite' : '1 AS sameSite'},
      ${has.has('originAttributes') ? 'originAttributes' : "'' AS originAttributes"} FROM moz_cookies LIMIT ${MAX_ROWS}`;
    const out: Row[] = [];
    for (const r of db.prepare(sql).all() as Record<string, unknown>[]) {
      // Containers, private windows and partitioned (third-party) cookies stay where they are.
      if (text(r['originAttributes']) !== '') continue;
      const raw = Number(r['expiry']);
      // Newer Firefox counts expiry in milliseconds.
      const expires = Number.isFinite(raw) && raw > 0 ? (raw > 1e11 ? raw / 1000 : raw) : null;
      if (expires !== null && expires <= now) continue;
      const secure = Number(r['isSecure']) === 1;
      out.push({ host: text(r['host']), name: text(r['name']), value: text(r['value']), encrypted: null, path: text(r['path']) || '/',
        secure, httpOnly: Number(r['isHttpOnly']) === 1, sameSite: sameSiteOf(Number(r['sameSite']), secure), expires });
    }
    return { rows: out, version: 0 };
  }
  const has = columns(db, 'cookies');
  if (!has.has('host_key') || !has.has('encrypted_value')) throw new CookieReadError(`The cookies of ${source.browser} have a form GateRook doesn't know.`);
  let version = 0;
  try {
    version = Number((db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value?: unknown } | undefined)?.value ?? 0);
  } catch {
    // No meta table: an old database, without host hashes.
  }
  const persistent = has.has('has_expires') ? 'has_expires' : has.has('is_persistent') ? 'is_persistent' : '1';
  // expires_utc is beyond JavaScript's safe integers: SQLite turns it into seconds first.
  const sql = `SELECT host_key, name, value, encrypted_value, path, expires_utc / 1000000 AS expires_s, is_secure, is_httponly,
    ${has.has('samesite') ? 'samesite' : '-1'} AS samesite, ${persistent} AS has_expires,
    ${has.has('top_frame_site_key') ? 'top_frame_site_key' : "''"} AS top_frame_site_key FROM cookies LIMIT ${MAX_ROWS}`;
  const out: Row[] = [];
  for (const r of db.prepare(sql).all() as Record<string, unknown>[]) {
    // A partitioned cookie (CHIPS) belongs to one top-level site only: not a sign-in to import.
    if (text(r['top_frame_site_key']) !== '') continue;
    const since1601 = Number(r['expires_s']);
    const expires = Number(r['has_expires']) === 0 || !Number.isFinite(since1601) || since1601 <= 0 ? null : since1601 - WINDOWS_EPOCH_SECONDS;
    if (expires !== null && expires <= now) continue;
    const enc = r['encrypted_value'];
    const secure = Number(r['is_secure']) === 1;
    out.push({ host: text(r['host_key']), name: text(r['name']), value: text(r['value']),
      encrypted: enc instanceof Uint8Array && enc.length > 0 ? enc : null, path: text(r['path']) || '/', secure,
      httpOnly: Number(r['is_httponly']) === 1, sameSite: sameSiteOf(Number(r['samesite']), secure), expires });
  }
  return { rows: out, version };
}

/** The sites of a profile's cookies that are still valid, and how many each has. */
export function listSites(source: CookieSource, now = Date.now() / 1000, reader: Reader = INSTALLED): Promise<{ site: string; cookies: number }[]> {
  return withCookies(source, reader, (db) => {
    const count = new Map<string, number>();
    for (const r of rows(source, db, now).rows) {
      if (!bareHost(r.host)) continue;
      const site = siteOfHost(r.host);
      count.set(site, (count.get(site) ?? 0) + 1);
    }
    return [...count].map(([site, cookies]) => ({ site, cookies })).sort((a, z) => a.site.localeCompare(z.site));
  });
}

/** Whether reading `source`'s cookies of the hosts `keep` takes needs the browser's key. */
export async function needsKey(source: CookieSource, keep: (host: string) => boolean, now = Date.now() / 1000,
  reader: Reader = INSTALLED): Promise<boolean> {
  if (source.kind === 'firefox') return false;
  return withCookies(source, reader, (db) => rows(source, db, now).rows.some((r) => r.encrypted !== null && keep(r.host)));
}

/**
 * The cookies of `source` whose host `keep` takes, decrypted with `keys`. `unreadable` counts those no key opens:
 * app-bound (`v20`) values, or values of another key.
 */
export function readCookies(source: CookieSource, keep: (host: string) => boolean, keys: ChromiumKeys,
  now = Date.now() / 1000, reader: Reader = INSTALLED): Promise<{ cookies: BrowserCookie[]; unreadable: number }> {
  return withCookies(source, reader, (db) => {
    const { rows: all, version } = rows(source, db, now);
    const cookies: BrowserCookie[] = [];
    let unreadable = 0;
    for (const r of all) {
      if (!bareHost(r.host) || !keep(r.host)) continue;
      const value = r.encrypted === null ? r.value : decryptValue(r.encrypted, r.host, version, keys);
      if (value === null || value.length > MAX_VALUE || !validName(r.name)) {
        unreadable++;
        continue;
      }
      cookies.push({ host: r.host.toLowerCase(), name: r.name, value, path: r.path.startsWith('/') ? r.path : '/', secure: r.secure,
        httpOnly: r.httpOnly, sameSite: r.sameSite, expires: r.expires === null ? null : Math.floor(r.expires) });
    }
    return { cookies, unreadable };
  });
}

function validName(name: string): boolean {
  return name.length <= 256 && !/[\x00-\x1f\x7f;=]/.test(name);
}

/** A Chromium value: its plain text, or null when no key opens it. */
export function decryptValue(enc: Uint8Array, host: string, version: number, keys: ChromiumKeys): string | null {
  const bytes = Buffer.from(enc);
  const prefix = bytes.subarray(0, 3).toString('latin1');
  const spec = prefix === 'v10' || prefix === 'v11' ? keys[prefix] : undefined;
  if (!spec) return null;
  let out: Buffer;
  try {
    if (spec.alg === 'cbc') {
      const d = createDecipheriv('aes-128-cbc', spec.key, Buffer.alloc(16, 0x20));
      out = Buffer.concat([d.update(bytes.subarray(3)), d.final()]);
    } else {
      if (bytes.length < 3 + 12 + 16) return null;
      const d = createDecipheriv('aes-256-gcm', spec.key, bytes.subarray(3, 15));
      d.setAuthTag(bytes.subarray(bytes.length - 16));
      out = Buffer.concat([d.update(bytes.subarray(15, bytes.length - 16)), d.final()]);
    }
  } catch {
    return null;
  }
  if (version >= 24) {
    const hash = createHash('sha256').update(host).digest();
    if (out.length < 32 || !out.subarray(0, 32).equals(hash)) return null;
    out = out.subarray(32);
  }
  const value = out.toString('utf8');
  out.fill(0);
  return /[\x00-\x1f\x7f]/.test(value) ? null : value;
}

/** The AES-128 key of a Safe Storage password (1003 iterations on macOS, 1 on Linux). */
export function cbcKey(password: string, iterations: number): KeySpec {
  return { alg: 'cbc', key: pbkdf2Sync(password, 'saltysalt', iterations, 16, 'sha1') };
}

/** Linux's `v10` key: Chromium's fixed password when no Secret Service keeps one. */
export function linuxV10(): KeySpec {
  return cbcKey('peanuts', 1);
}

/** The DPAPI-protected key of a Chromium browser's `Local State` on Windows, without its `DPAPI` prefix. */
export function windowsProtectedKey(source: CookieSource): Buffer | null {
  const state = readJson(join(source.root, 'Local State')) as { os_crypt?: { encrypted_key?: unknown } } | null;
  const raw = state?.os_crypt?.encrypted_key;
  if (typeof raw !== 'string') return null;
  const bytes = Buffer.from(raw, 'base64');
  return bytes.subarray(0, 5).toString('latin1') === 'DPAPI' ? bytes.subarray(5) : null;
}

export function chromiumBrowser(kind: BrowserKind): ChromiumBrowser | undefined {
  return CHROMIUM.find((b) => b.kind === kind);
}
