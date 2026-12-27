// Sign-ins from the person's browsers for the browsers of task runs. The person imports a profile's cookies and Local
// Storage site by site; every run's browser then starts with them.
//
// - Only the person imports, removes or excludes, from the app's window; no command of the core or an agent can.
// - Values stay in main: encrypted at rest with Electron's safeStorage (cookies in `browser-sign-ins.bin`, Local
//   Storage in `browser-sign-ins-storage.bin`), never sent to the renderer, the core or a log. The page sees sites and
//   counts only. Cookies go into a run's session when it starts; an origin's Local Storage goes to the run's first
//   page of that origin (`storageFor`, through preload/run-storage.ts), and to no other origin.
// - The list of sites and the domains never imported are not secret (`browser-sign-ins.json`).
// - Excluded domains are enforced here: an import skips them, excluding one removes what was imported of it, and a
//   run's changes under it are never kept.
// - While a run's browser is open, the changes its sites make to cookies and to Local Storage under an imported site
//   are kept (a sign-in that renews itself, or a sign-out), so the sign-in lasts from run to run. An origin's Local
//   Storage changes are kept only after the run had its stored entries, so a change never lands on an import it
//   didn't start from.
// - workspace/browser.ts sends a run's cookies and Local Storage of an imported site only to the sites the run may use
//   (`covers`).
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic-file.ts';
import {
  bareHost, CookieReadError, findSources, listSites, needsKey, normalizeDomain, readCookies, siteOfHost, underDomain,
  type BrowserCookie, type ChromiumKeys, type CookieSource, type Environment, type SameSite,
} from './browser-cookies.ts';
import {
  hostOfOrigin, listStorageSites, ORIGIN_UNITS, readLocalStorage, storageUnits, webOrigin, type StorageChange, type StorageOrigin,
} from './browser-storage.ts';
import type { SafeStorageLike } from './safe-storage.ts';
import type { BrowserReadRefused, BrowserSignIns as State, CookieImportResult, ImportedSite, ProfileSite } from '../shared/contract.ts';

const META = 'browser-sign-ins.json';
const STORE = 'browser-sign-ins.bin';
const STORAGE = 'browser-sign-ins-storage.bin';
const MAX_COOKIES = 20_000;
/** All the Local Storage kept, in UTF-16 code units of keys and values (16 MiB as a browser counts it). */
const TOTAL_UNITS = 8 * 1024 * 1024;
const MAX_EXCLUDED = 500;
const SAVE_MS = 1500;

/** A cookie of Electron's cookie store, as far as this needs it. */
export interface JarCookie {
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly hostOnly?: boolean;
  readonly path?: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly session?: boolean;
  readonly expirationDate?: number;
  readonly sameSite?: SameSite;
}

export interface JarCookieDetails {
  readonly url: string;
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: SameSite;
  readonly expirationDate?: number;
}

/** The part of an Electron session this uses: its cookies and its Local Storage (a fake in tests). */
export interface CookieJar {
  readonly cookies: {
    get(filter: Record<string, never>): Promise<JarCookie[]>;
    set(details: JarCookieDetails): Promise<void>;
    remove(url: string, name: string): Promise<void>;
    on(event: 'changed', listener: (event: unknown, cookie: JarCookie, cause: string, removed: boolean) => void): unknown;
  };
  clearStorageData(options: { origin: string; storages: 'localstorage'[] }): Promise<void>;
}

/** Lets a run refresh pages of sites that received cookies, without passing it cookie values. */
export type RefreshImportedSites = (matches: (host: string) => boolean) => void;

/** A fresh registration each time a run opens, even if Electron reuses the same session. */
interface LiveSession {
  readonly jar: CookieJar;
  readonly refresh?: RefreshImportedSites;
  ready: boolean;
  /** A removal made by GateRook while replacing cookies, which is not a sign-out by the site. */
  removing?: string;
  /** Origins given their Local Storage. A dropped origin grew past what GateRook keeps for this session. */
  readonly delivered: Map<string, 'kept' | 'dropped'>;
}

export interface SignInsOptions {
  /** Where its two files live: the app's user data folder. */
  readonly dir: string;
  readonly safe: SafeStorageLike;
  readonly log: (line: string) => void;
  readonly environment: Environment;
  /** The browser's key for a Chromium profile (browser-keys.ts). */
  readonly keys: (source: CookieSource) => Promise<ChromiumKeys>;
  readonly now?: () => number;
  /** The profiles: findSources of the environment unless a test gives its own. */
  readonly sources?: () => CookieSource[];
  /** Opens MAC_FILES_AND_FOLDERS in System Settings (macOS). */
  readonly openSettings?: () => Promise<void>;
}

/** Where macOS lets an app read another app's data: System Settings › Privacy & Security › Files & Folders. */
export const MAC_FILES_AND_FOLDERS = 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders';

/**
 * A read macOS refused, as the answer to the page: an Error reaches the page as its message alone, and the dialog
 * needs the browser and the app to say what to turn on, with a button that opens Files & Folders.
 */
export function refusalAnswer(e: unknown): BrowserReadRefused | null {
  if (!(e instanceof CookieReadError) || !e.refusal) return null;
  return { refused: { message: e.message, browser: e.refusal.browser, app: e.refusal.app } };
}

interface SiteRecord {
  site: string;
  from: string;
  importedAt: string;
  cookies: number;
  /** Its Local Storage keys, in all its origins. */
  storage: number;
}

/** One origin's Local Storage as the store keeps it, with its size in UTF-16 code units. */
interface KeptOrigin {
  readonly entries: Map<string, string>;
  units: number;
}

interface Meta {
  excluded: string[];
  sites: SiteRecord[];
}

const keyOf = (c: { host: string; path: string; name: string }): string => `${c.host}\t${c.path}\t${c.name}`;

/** Where Electron sets a cookie: its scheme, its host (without the leading dot) and its path. */
export function cookieUrl(c: { host: string; path: string; secure: boolean }): string {
  const host = bareHost(c.host);
  const shown = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${c.secure ? 'https' : 'http'}://${shown}${c.path.startsWith('/') ? c.path : '/'}`;
}

export function details(c: BrowserCookie): JarCookieDetails {
  return { url: cookieUrl(c), name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
    sameSite: c.sameSite, ...(c.host.startsWith('.') ? { domain: c.host } : {}), ...(c.expires === null ? {} : { expirationDate: c.expires }) };
}

/** A cookie of a run's session as the store keeps it. */
export function fromJar(c: JarCookie): BrowserCookie | null {
  const domain = (c.domain ?? '').toLowerCase();
  if (!domain || !c.name) return null;
  const host = c.hostOnly ? domain.replace(/^\./, '') : domain.startsWith('.') ? domain : `.${domain}`;
  return { host, name: c.name, value: c.value, path: c.path || '/', secure: c.secure === true, httpOnly: c.httpOnly === true,
    sameSite: c.sameSite ?? 'unspecified', expires: c.session || c.expirationDate === undefined ? null : Math.floor(c.expirationDate) };
}

function same(a: BrowserCookie, b: BrowserCookie): boolean {
  return a.value === b.value && a.secure === b.secure && a.httpOnly === b.httpOnly && a.sameSite === b.sameSite
    && (a.expires === null) === (b.expires === null) && Math.abs((a.expires ?? 0) - (b.expires ?? 0)) < 2;
}

/** An origin of the Local Storage file, or null: a damaged or foreign entry is left out. */
function keptOrigin(raw: unknown): [string, KeptOrigin] | null {
  if (!Array.isArray(raw) || raw.length !== 2 || typeof raw[0] !== 'string' || webOrigin(raw[0]) === null || !Array.isArray(raw[1])) return null;
  const entries = new Map<string, string>();
  for (const pair of raw[1] as unknown[]) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') return null;
    entries.set(pair[0], pair[1]);
  }
  const units = storageUnits(entries);
  return entries.size > 0 && units <= ORIGIN_UNITS ? [raw[0], { entries, units }] : null;
}

function validCookie(raw: unknown): raw is BrowserCookie {
  if (typeof raw !== 'object' || raw === null) return false;
  const c = raw as Record<string, unknown>;
  return typeof c['host'] === 'string' && typeof c['name'] === 'string' && typeof c['value'] === 'string'
    && typeof c['path'] === 'string' && typeof c['secure'] === 'boolean' && typeof c['httpOnly'] === 'boolean'
    && ['unspecified', 'no_restriction', 'lax', 'strict'].includes(String(c['sameSite']))
    && (c['expires'] === null || (typeof c['expires'] === 'number' && Number.isFinite(c['expires'])));
}

export class BrowserSignIns {
  private readonly o: SignInsOptions;
  private meta: Meta;
  /** The imported cookies, once decrypted; null until something needs them. */
  private store: Map<string, BrowserCookie> | null = null;
  /** The imported Local Storage by origin, decrypted with the cookies. */
  private storage: Map<string, KeptOrigin> | null = null;
  private storageTotal = 0;
  private cookiesChanged = false;
  private storageChanged = false;
  private loading: Promise<Map<string, BrowserCookie>> | null = null;
  /** The sessions of the runs whose browsers are open: an import or a removal reaches them at once. */
  private readonly live = new Map<CookieJar, LiveSession>();
  private readonly watched = new WeakSet<CookieJar>();
  private queue: Promise<unknown> = Promise.resolve();
  private saveTimer: NodeJS.Timeout | null = null;
  private sources: CookieSource[] = [];
  /** GateRook resets: nothing is written any more. */
  private closed = false;

  constructor(o: SignInsOptions) {
    this.o = o;
    this.meta = this.readMeta();
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  // ── What the page asks ─────────────────────────────────────────────────────────────────────────────────────────

  /** The person's action from the app's window, checked here: the page is not trusted with its arguments. */
  async action(action: unknown, arg?: unknown): Promise<State | ProfileSite[] | CookieImportResult | null> {
    switch (action) {
      case 'state': return this.state();
      case 'sites': return this.profileSites(arg);
      case 'import': {
        const a = (typeof arg === 'object' && arg !== null ? arg : {}) as Record<string, unknown>;
        return this.import(a['profile'], a['sites']);
      }
      case 'remove': return this.remove(arg);
      case 'exclude': return this.exclude(arg, true);
      case 'include': return this.exclude(arg, false);
      case 'settings': return this.openSettings();
      default: throw new Error('Unknown sign-in action.');
    }
  }

  /** Opens Files & Folders, where the person lets GateRook read a browser's data: only macOS keeps it from GateRook. */
  private async openSettings(): Promise<null> {
    if (this.o.environment.platform !== 'darwin' || !this.o.openSettings) throw new Error('Only macOS keeps a browser\'s data from GateRook.');
    await this.o.openSettings();
    return null;
  }

  async state(): Promise<State> {
    this.sources = this.findSources();
    return { unavailable: await this.unavailable(), excluded: [...this.meta.excluded],
      profiles: this.sources.map((s) => ({ id: s.id, browser: s.browser, profile: s.profile })),
      sites: this.meta.sites.map((s): ImportedSite => ({ site: s.site, cookies: s.cookies, storage: s.storage, from: s.from,
        importedAt: s.importedAt })) };
  }

  private findSources(): CookieSource[] {
    try {
      return this.o.sources?.() ?? findSources(this.o.environment);
    } catch (e) {
      this.o.log(`browser sign-ins: looking for browsers failed: ${(e as Error).message}`);
      return [];
    }
  }

  /** The source the page names: one GateRook found itself, never a path. */
  private source(id: unknown): CookieSource {
    const found = typeof id === 'string' ? (this.sources.find((s) => s.id === id) ?? this.findSources().find((s) => s.id === id)) : undefined;
    if (!found) throw new CookieReadError('That browser profile is no longer on this computer.');
    return found;
  }

  private async profileSites(id: unknown): Promise<ProfileSite[]> {
    const source = this.source(id);
    const sites = new Map<string, { cookies: number; storage: number }>();
    const reader = this.o.environment;
    for (const s of await listSites(source, this.now() / 1000, reader)) sites.set(s.site, { cookies: s.cookies, storage: 0 });
    // A site may keep its sign-in in Local Storage only; one that can't be read lists its cookies alone.
    try {
      for (const [site, storage] of await listStorageSites(source, reader)) {
        sites.set(site, { cookies: sites.get(site)?.cookies ?? 0, storage });
      }
    } catch (e) {
      this.o.log(`browser sign-ins: the Local Storage of ${source.browser} couldn't be listed: ${(e as Error).message}`);
    }
    return [...sites].sort(([a], [z]) => a.localeCompare(z)).map(([site, n]) => ({ site, cookies: n.cookies, storage: n.storage,
      excluded: this.excluded(site), imported: this.meta.sites.some((r) => r.site === site) }));
  }

  private async unavailable(): Promise<string | null> {
    if (this.o.environment.platform === 'linux' && this.o.safe.getSelectedStorageBackend?.() === 'basic_text') {
      return 'This computer has no password store that keeps imported sign-ins protected.';
    }
    try {
      if (await this.o.safe.isAsyncEncryptionAvailable()) return null;
    } catch {
      // Below.
    }
    return 'GateRook can\'t protect imported sign-ins on this computer.';
  }

  // ── Changes ────────────────────────────────────────────────────────────────────────────────────────────────────

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private import(profile: unknown, raw: unknown): Promise<CookieImportResult> {
    return this.serial(async () => {
      const reason = await this.unavailable();
      if (reason) throw new CookieReadError(reason);
      const source = this.source(profile);
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > 5000) throw new CookieReadError('Choose the sites to import.');
      const chosen = new Set<string>();
      for (const s of raw) {
        const site = normalizeDomain(s);
        if (!this.excluded(site)) chosen.add(site);
      }
      if (chosen.size === 0) throw new CookieReadError('Every site you chose is on the list of domains never imported.');
      const keep = (host: string): boolean => chosen.has(siteOfHost(host)) && !this.excluded(host);
      const now = this.now() / 1000;
      const reader = this.o.environment;
      const keys = await needsKey(source, keep, now, reader) ? await this.o.keys(source) : {};
      const { cookies, unreadable } = await readCookies(source, keep, keys, now, reader).finally(() => {
        for (const spec of Object.values(keys)) spec?.key.fill(0);
      });
      // Local Storage that can't be read doesn't stop the cookies: the result says why it didn't come.
      let origins: StorageOrigin[] = [];
      let storageError: string | null = null;
      try {
        const stored = await readLocalStorage(source, keep, reader);
        origins = stored.origins;
        if (stored.unreadable) this.o.log(`browser sign-ins: the Local Storage of ${stored.unreadable} origins was left out`);
      } catch (e) {
        storageError = e instanceof CookieReadError ? e.message : `GateRook couldn't read the Local Storage of ${source.browser}.`;
        if (!(e instanceof CookieReadError)) this.o.log(`browser sign-ins: reading Local Storage failed: ${(e as Error).message}`);
      }
      const store = await this.load();
      const storage = this.storage!;
      const chosenHost = (host: string): boolean => chosen.has(siteOfHost(host));
      // The chosen sites' cookies and Local Storage replace what was imported of them before. No open run keeps a
      // change to their Local Storage until its next page of the origin has the new entries.
      for (const [key, c] of store) if (chosenHost(c.host)) store.delete(key);
      for (const origin of [...storage.keys()]) if (chosenHost(hostOfOrigin(origin))) this.dropOrigin(origin);
      for (const session of this.live.values()) this.undeliver(session, chosenHost);
      const units = origins.reduce((n, o) => n + storageUnits(o.entries), 0);
      if (origins.length > 0 && this.storageTotal + units > TOTAL_UNITS) {
        storageError = 'The Local Storage of these sites is more than GateRook keeps. Import fewer sites at a time.';
        origins = [];
      }
      const got = new Set<string>();
      for (const c of cookies) {
        if (store.size >= MAX_COOKIES) break;
        store.set(keyOf(c), c);
        got.add(siteOfHost(c.host));
      }
      let items = 0;
      for (const o of origins) {
        const kept: KeptOrigin = { entries: new Map(o.entries), units: storageUnits(o.entries) };
        storage.set(o.origin, kept);
        this.storageTotal += kept.units;
        items += kept.entries.size;
        got.add(siteOfHost(o.host));
      }
      this.cookiesChanged = true;
      this.storageChanged = true;
      const from = `${source.browser} · ${source.profile}`;
      const at = new Date(this.now()).toISOString();
      this.meta.sites = [...this.meta.sites.filter((r) => !chosen.has(r.site)),
        ...[...got].map((site) => ({ site, from, importedAt: at, cookies: 0, storage: 0 }))].sort((a, z) => a.site.localeCompare(z.site));
      // Only the cookies accepted into the store belong in a run, even when the import hit the limit.
      const imported = cookies.filter((c) => store.get(keyOf(c)) === c);
      await this.save();
      const received = new Map<LiveSession, Set<string>>();
      await this.everyLive(async session => {
        await this.removeFrom(session, chosenHost);
        const sites = new Set<string>();
        await this.seed(session, imported, sites);
        if (sites.size) received.set(session, sites);
      });
      // Reloaded pages can renew a sign-in. Finish seeding all runs before any page can do that.
      await this.everyLive(session => {
        const sites = received.get(session);
        if (sites) session.refresh?.(host => sites.has(siteOfHost(host)) && this.covers(host));
      });
      this.o.log(`browser sign-ins: imported ${imported.length} cookies and ${items} Local Storage items of ${got.size} sites from `
        + `${source.browser}${unreadable ? `; ${unreadable} cookies unreadable` : ''}${storageError ? '; no Local Storage' : ''}`);
      return { sites: got.size, cookies: imported.length, storage: items, storageError, unreadable, state: await this.state() };
    });
  }

  private remove(raw: unknown): Promise<State> {
    return this.serial(async () => {
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > 5000) throw new CookieReadError('Choose the sites to remove.');
      const sites = new Set(raw.map((s) => normalizeDomain(s)));
      this.meta.sites = this.meta.sites.filter((r) => !sites.has(r.site));
      await this.forget((host) => sites.has(siteOfHost(host)));
      return this.state();
    });
  }

  private exclude(raw: unknown, on: boolean): Promise<State> {
    return this.serial(async () => {
      const domain = normalizeDomain(raw);
      if (!on) {
        this.meta.excluded = this.meta.excluded.filter((d) => d !== domain);
        await this.save();
        return this.state();
      }
      if (!this.meta.excluded.includes(domain)) {
        if (this.meta.excluded.length >= MAX_EXCLUDED) throw new CookieReadError(`The list holds ${MAX_EXCLUDED} domains at most.`);
        this.meta.excluded = [...this.meta.excluded, domain].sort();
      }
      // What was imported of the domain goes: from the store, the open runs, and the list of sites.
      this.meta.sites = this.meta.sites.filter((r) => !underDomain(r.site, domain));
      await this.forget((host) => underDomain(host, domain));
      return this.state();
    });
  }

  /**
   * What was imported of the hosts `which` takes goes: its cookies and Local Storage, from the store, the disk and the
   * open runs' sessions, where its pages' changes aren't kept any more.
   */
  private async forget(which: (host: string) => boolean): Promise<void> {
    const store = await this.load();
    for (const [key, c] of store) if (which(c.host)) store.delete(key);
    const origins: string[] = [];
    for (const origin of [...this.storage!.keys()]) {
      if (!which(hostOfOrigin(origin))) continue;
      origins.push(origin);
      this.dropOrigin(origin);
    }
    const clear = new Map<LiveSession, Set<string>>();
    for (const session of this.live.values()) clear.set(session, new Set([...origins, ...this.undeliver(session, which)]));
    this.cookiesChanged = true;
    await this.save();
    await this.everyLive(async session => {
      await this.removeFrom(session, which);
      for (const origin of clear.get(session) ?? []) {
        if (!this.current(session)) return;
        await session.jar.clearStorageData({ origin, storages: ['localstorage'] });
      }
    });
  }

  private excluded(host: string): boolean {
    return this.meta.excluded.some((d) => underDomain(host, d));
  }

  /** Whether a request to `host` would carry the cookies of an imported site. */
  covers(host: string): boolean {
    return this.meta.sites.some((r) => underDomain(host, r.site)) && !this.excluded(host);
  }

  /** The browser and profile that the sign-in for `host` came from; empty without one. */
  importedFrom(host: string): string {
    return this.covers(host) ? this.meta.sites.find((r) => underDomain(host, r.site))!.from : '';
  }

  // ── Runs' sessions ─────────────────────────────────────────────────────────────────────────────────────────────

  /** A run's browser starts: its session gets the imported cookies, and keeps what its sites change of them. */
  async attach(jar: CookieJar, refresh?: RefreshImportedSites): Promise<void> {
    // Register now so detach wins, but order the initial writes with imports. Otherwise a slow first
    // seed can overwrite the new cookies after the pages have already refreshed.
    this.watch(jar);
    const session: LiveSession = { jar, refresh, ready: false, delivered: new Map() };
    this.live.set(jar, session);
    await this.serial(async () => {
      if (!this.current(session)) return;
      await this.seedSaved(session);
      session.ready = true;
    });
  }

  private async seedSaved(session: LiveSession): Promise<void> {
    if (this.meta.sites.length === 0 && !existsSync(join(this.o.dir, STORE))) return;
    const store = await this.load();
    if (!this.current(session)) return;
    const now = this.now() / 1000;
    let expired = false;
    for (const [key, c] of store) {
      if (c.expires !== null && c.expires <= now) {
        store.delete(key);
        expired = true;
      }
    }
    if (expired) {
      this.cookiesChanged = true;
      this.later();
    }
    await this.seed(session, [...store.values()]);
  }

  /** A run's browser closes: its session leaves before it is cleared, so the clearing removes nothing kept. */
  detach(jar: CookieJar): void {
    this.live.delete(jar);
  }

  private current(session: LiveSession): boolean {
    return this.live.get(session.jar) === session;
  }

  /**
   * The Local Storage a run's page of `origin` starts with: the entries imported or kept of it, once per session (an
   * empty list for an origin with none, whose changes are kept from then on). Null for an origin of no imported site,
   * one excluded, one the session already had, or before the store opened. workspace/browser.ts asks only for a tab's own
   * main frame on a site the run may use, and gives the entries to that frame alone.
   */
  storageFor(jar: CookieJar, origin: string): [string, string][] | null {
    const storage = this.storage;
    const delivered = this.live.get(jar)?.delivered;
    if (!storage || !delivered || webOrigin(origin) === null || delivered.has(origin)) return null;
    if (!this.covers(hostOfOrigin(origin))) return null;
    delivered.set(origin, 'kept');
    return [...(storage.get(origin)?.entries ?? [])];
  }

  /** A change a run's page made to an origin's Local Storage: kept once the session had the origin's entries. */
  storageChange(jar: CookieJar, origin: string, change: StorageChange): void {
    const storage = this.storage;
    if (!storage || this.live.get(jar)?.delivered.get(origin) !== 'kept' || !this.covers(hostOfOrigin(origin))) return;
    const kept = storage.get(origin);
    if (change.kind === 'clear') {
      if (!kept) return;
      this.dropOrigin(origin);
    } else if (change.kind === 'replace') {
      const entries = new Map(change.entries);
      if (kept && kept.entries.size === entries.size && [...entries].every(([k, v]) => kept.entries.get(k) === v)) return;
      const units = storageUnits(entries);
      this.dropOrigin(origin);
      if (this.storageTotal + units > TOTAL_UNITS || units > ORIGIN_UNITS) {
        this.overflow(origin);
        return;
      }
      if (entries.size > 0) {
        storage.set(origin, { entries, units });
        this.storageTotal += units;
      }
    } else if (change.kind === 'remove') {
      const old = kept?.entries.get(change.key);
      if (kept === undefined || old === undefined) return;
      kept.entries.delete(change.key);
      kept.units -= change.key.length + old.length;
      this.storageTotal -= change.key.length + old.length;
      if (kept.entries.size === 0) storage.delete(origin);
    } else {
      const old = kept?.entries.get(change.key);
      if (old === change.value) return;
      const grow = change.key.length + change.value.length - (old === undefined ? 0 : change.key.length + old.length);
      if (this.storageTotal + grow > TOTAL_UNITS || (kept?.units ?? 0) + grow > ORIGIN_UNITS) {
        this.overflow(origin);
        return;
      }
      const into = kept ?? { entries: new Map<string, string>(), units: 0 };
      if (!kept) storage.set(origin, into);
      into.entries.set(change.key, change.value);
      into.units += grow;
      this.storageTotal += grow;
    }
    this.storageChanged = true;
    this.later();
  }

  /** Past what GateRook keeps: none of the origin is kept, by any open run, so no run starts from a part of it. */
  private overflow(origin: string): void {
    this.dropOrigin(origin);
    for (const { delivered } of this.live.values()) {
      if (delivered.has(origin)) delivered.set(origin, 'dropped');
    }
    this.o.log('browser sign-ins: a site\'s Local Storage grew past what GateRook keeps; it isn\'t kept');
    this.later();
  }

  private dropOrigin(origin: string): void {
    const kept = this.storage?.get(origin);
    if (!kept) return;
    this.storage!.delete(origin);
    this.storageTotal -= kept.units;
    this.storageChanged = true;
  }

  /** The origins of the hosts `which` takes leave a session's delivered list; returns them. */
  private undeliver({ delivered }: LiveSession, which: (host: string) => boolean): string[] {
    const out: string[] = [];
    for (const origin of delivered.keys()) {
      if (!which(hostOfOrigin(origin))) continue;
      delivered.delete(origin);
      out.push(origin);
    }
    return out;
  }

  private watch(jar: CookieJar): void {
    if (this.watched.has(jar)) return;
    this.watched.add(jar);
    jar.cookies.on('changed', (_event, cookie, cause, removed) => this.changed(jar, cookie, cause, removed));
  }

  private changed(jar: CookieJar, cookie: JarCookie, cause: string, removed: boolean): void {
    const store = this.store;
    const session = this.live.get(jar);
    if (!store || !session) return;
    const c = fromJar(cookie);
    if (!c || !this.covers(c.host)) return;
    const key = keyOf(c);
    const kept = store.get(key);
    if (removed) {
      if (cause === 'explicit' && session.removing === key) return;
      // The site removed it, or it ran out. An overwrite comes back as an insert; a removal of an older value (an
      // import replacing it) leaves the newer one.
      if ((cause === 'explicit' || cause === 'expired' || cause === 'expired-overwrite') && kept && kept.value === c.value) {
        store.delete(key);
        this.cookiesChanged = true;
        this.later();
      }
      return;
    }
    if (kept && same(kept, c)) return;
    if (!kept && store.size >= MAX_COOKIES) return;
    store.set(key, c);
    this.cookiesChanged = true;
    this.later();
  }

  private async seed(session: LiveSession, cookies: readonly BrowserCookie[], sites?: Set<string>): Promise<void> {
    let failed = 0;
    for (const c of cookies) {
      if (!this.current(session)) return;
      if (this.excluded(c.host)) continue;
      try {
        await session.jar.cookies.set(details(c));
        sites?.add(siteOfHost(c.host));
      } catch {
        failed++;
      }
    }
    if (failed) this.o.log(`browser sign-ins: ${failed} imported cookies didn't fit a run's browser`);
  }

  private async removeFrom(session: LiveSession, which: (host: string) => boolean): Promise<void> {
    const { jar } = session;
    for (const cookie of await jar.cookies.get({}).catch(() => [] as JarCookie[])) {
      if (!this.current(session)) return;
      const c = fromJar(cookie);
      if (!c || !which(c.host)) continue;
      // Keep an identical cookie in place until set, but remove one with weaker attributes even if set fails.
      const key = keyOf(c);
      const kept = this.store?.get(key);
      if (kept && same(kept, c)) continue;
      session.removing = key;
      try {
        await jar.cookies.remove(cookieUrl(c), c.name).catch(() => undefined);
      } finally {
        session.removing = undefined;
      }
    }
  }

  private async everyLive(work: (session: LiveSession) => Promise<void> | void): Promise<void> {
    for (const session of [...this.live.values()]) {
      // A browser queued behind this import will start with the updated store.
      if (!session.ready || !this.current(session)) continue;
      try {
        await work(session);
      } catch (e) {
        this.o.log(`browser sign-ins: a run's browser didn't follow: ${(e as Error).message}`);
      }
    }
  }

  // ── Files ──────────────────────────────────────────────────────────────────────────────────────────────────────

  private readMeta(): Meta {
    try {
      const raw = JSON.parse(readFileSync(join(this.o.dir, META), 'utf8')) as Record<string, unknown>;
      const excluded = Array.isArray(raw['excluded']) ? raw['excluded'].flatMap((d) => {
        try {
          return [normalizeDomain(d)];
        } catch {
          return [];
        }
      }) : [];
      const sites = Array.isArray(raw['sites']) ? raw['sites'].flatMap((s): SiteRecord[] => {
        const r = (typeof s === 'object' && s !== null ? s : {}) as Record<string, unknown>;
        if (typeof r['site'] !== 'string' || typeof r['from'] !== 'string' || typeof r['importedAt'] !== 'string') return [];
        try {
          const count = (n: unknown): number => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0);
          return [{ site: normalizeDomain(r['site']), from: r['from'].slice(0, 200), importedAt: r['importedAt'].slice(0, 40),
            cookies: count(r['cookies']), storage: count(r['storage']) }];
        } catch {
          return [];
        }
      }) : [];
      return { excluded: [...new Set(excluded)].slice(0, MAX_EXCLUDED), sites };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.o.log('browser sign-ins: the list of sites was unreadable; it starts empty');
      return { excluded: [], sites: [] };
    }
  }

  /** Opens both stores: the cookies (returned) and the Local Storage (`this.storage`). */
  private load(): Promise<Map<string, BrowserCookie>> {
    if (this.store) return Promise.resolve(this.store);
    this.loading ??= (async () => {
      const store = new Map<string, BrowserCookie>();
      const storage = new Map<string, KeptOrigin>();
      let total = 0;
      let lost = false;
      const file = join(this.o.dir, STORE);
      if (existsSync(file)) {
        try {
          const { result } = await this.o.safe.decryptStringAsync(readFileSync(file));
          const raw = JSON.parse(result) as { cookies?: unknown };
          for (const c of Array.isArray(raw.cookies) ? raw.cookies : []) {
            if (validCookie(c) && store.size < MAX_COOKIES) store.set(keyOf(c), c);
          }
        } catch {
          // A store this computer can't open any more (another user, a reset keychain): its sites go too.
          this.o.log('browser sign-ins: the imported cookies couldn\'t be opened; import them again');
          this.meta.sites = [];
          lost = true;
        }
      }
      const storageFile = join(this.o.dir, STORAGE);
      if (!lost && existsSync(storageFile)) {
        try {
          const { result } = await this.o.safe.decryptStringAsync(readFileSync(storageFile));
          const raw = JSON.parse(result) as { origins?: unknown };
          for (const item of Array.isArray(raw.origins) ? raw.origins : []) {
            const kept = keptOrigin(item);
            if (!kept || total + kept[1].units > TOTAL_UNITS) continue;
            storage.set(kept[0], kept[1]);
            total += kept[1].units;
          }
        } catch {
          this.o.log('browser sign-ins: the imported Local Storage couldn\'t be opened; import it again');
          lost = true;
        }
      }
      this.store = store;
      this.storage = storage;
      this.storageTotal = total;
      // A file that can't be opened goes at the next save.
      if (lost) this.storageChanged = true;
      return store;
    })().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /** Saves soon: the changes of a run's sites come in bursts. */
  private later(): void {
    if (this.saveTimer || this.closed) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.serial(() => this.save()).catch((e: Error) => this.o.log(`browser sign-ins: saving failed: ${e.message}`));
    }, SAVE_MS);
    this.saveTimer.unref?.();
  }

  private async save(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.closed) throw new CookieReadError('GateRook is closing.');
    mkdirSync(this.o.dir, { recursive: true, mode: 0o700 });
    const store = this.store;
    const storage = this.storage;
    if (store && storage) {
      const counts = new Map<string, number>();
      for (const c of store.values()) counts.set(siteOfHost(c.host), (counts.get(siteOfHost(c.host)) ?? 0) + 1);
      const items = new Map<string, number>();
      for (const [origin, kept] of storage) {
        const site = siteOfHost(hostOfOrigin(origin));
        items.set(site, (items.get(site) ?? 0) + kept.entries.size);
      }
      // A site whose last cookie went (a sign-out) stays listed with none, until the person removes it.
      for (const r of this.meta.sites) {
        r.cookies = counts.get(r.site) ?? 0;
        r.storage = items.get(r.site) ?? 0;
      }
      // Each file is written when it changed; what changes while one is written is written next time.
      if (this.cookiesChanged) {
        this.cookiesChanged = false;
        try {
          const file = join(this.o.dir, STORE);
          if (store.size === 0) rmSync(file, { force: true });
          else writeFileAtomic(file, await this.o.safe.encryptStringAsync(JSON.stringify({ version: 1, cookies: [...store.values()] })));
        } catch (e) {
          this.cookiesChanged = true;
          throw e;
        }
      }
      if (this.storageChanged) {
        this.storageChanged = false;
        try {
          const file = join(this.o.dir, STORAGE);
          if (storage.size === 0) {
            rmSync(file, { force: true });
          } else {
            const plain = JSON.stringify({ version: 1, origins: [...storage].map(([origin, kept]) => [origin, [...kept.entries]]) });
            writeFileAtomic(file, await this.o.safe.encryptStringAsync(plain));
          }
        } catch (e) {
          this.storageChanged = true;
          throw e;
        }
      }
    }
    writeFileAtomic(join(this.o.dir, META), `${JSON.stringify({ version: 1, ...this.meta }, null, 2)}\n`);
  }

  /** GateRook resets: its files go with the profile, and nothing writes them again. */
  close(): void {
    this.closed = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.live.clear();
  }

  /** GateRook quits: what a run changed is saved. */
  async flush(): Promise<void> {
    if (!this.saveTimer) return;
    await this.serial(() => this.save()).catch((e: Error) => this.o.log(`browser sign-ins: saving failed: ${e.message}`));
  }
}
