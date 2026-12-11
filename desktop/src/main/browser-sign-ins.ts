// Sign-ins from the person's browsers for the browsers of task runs (docs/coding-agents.md §6.8, "Sign-ins from your
// browser"). The person imports a profile's cookies site by site; every run's browser then starts with them.
//
// - Only the person imports, removes or excludes, from the app's window; no command of the core or an agent can.
// - Cookie values stay in main: encrypted at rest with Electron's safeStorage (`browser-sign-ins.bin`), set into a
//   run's session when it starts, never sent to the renderer, the core or a log. The page sees sites and counts only.
// - The list of sites and the domains never imported are not secret (`browser-sign-ins.json`).
// - Excluded domains are enforced here: an import skips them, excluding one removes what was imported of it, and a
//   run's changes under it are never kept.
// - While a run's browser is open, the changes its sites make to cookies under an imported site are kept (a sign-in
//   that renews itself, or a sign-out), so the sign-in lasts from run to run.
// - run-browser.ts sends a run's cookies of an imported site only to the sites the run may use (`covers`).
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic-file.ts';
import {
  bareHost, CookieReadError, findSources, listSites, needsKey, normalizeDomain, readCookies, siteOfHost, underDomain,
  type BrowserCookie, type ChromiumKeys, type CookieSource, type Environment, type SameSite,
} from './browser-cookies.ts';
import type { SafeStorageLike } from './file-key.ts';
import type { BrowserSignIns as State, CookieImportResult, ImportedSite, ProfileSite } from '../shared/contract.ts';

const META = 'browser-sign-ins.json';
const STORE = 'browser-sign-ins.bin';
const MAX_COOKIES = 20_000;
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

/** The part of an Electron session this uses: its cookies (a fake in tests). */
export interface CookieJar {
  readonly cookies: {
    get(filter: Record<string, never>): Promise<JarCookie[]>;
    set(details: JarCookieDetails): Promise<void>;
    remove(url: string, name: string): Promise<void>;
    on(event: 'changed', listener: (event: unknown, cookie: JarCookie, cause: string, removed: boolean) => void): unknown;
  };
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
}

interface SiteRecord {
  site: string;
  from: string;
  importedAt: string;
  cookies: number;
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
  private loading: Promise<Map<string, BrowserCookie>> | null = null;
  /** The sessions of the runs whose browsers are open: an import or a removal reaches them at once. */
  private readonly live = new Set<CookieJar>();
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
  async action(action: unknown, arg?: unknown): Promise<State | ProfileSite[] | CookieImportResult> {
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
      default: throw new Error('Unknown sign-in action.');
    }
  }

  async state(): Promise<State> {
    this.sources = this.findSources();
    return { unavailable: await this.unavailable(), excluded: [...this.meta.excluded],
      profiles: this.sources.map((s) => ({ id: s.id, browser: s.browser, profile: s.profile })),
      sites: this.meta.sites.map((s): ImportedSite => ({ site: s.site, cookies: s.cookies, from: s.from, importedAt: s.importedAt })) };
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
    const sites = listSites(source, this.now() / 1000);
    return sites.map((s) => ({ site: s.site, cookies: s.cookies, excluded: this.excluded(s.site),
      imported: this.meta.sites.some((r) => r.site === s.site) }));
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
      const keys = needsKey(source, keep, now) ? await this.o.keys(source) : {};
      const { cookies, unreadable } = readCookies(source, keep, keys, now);
      for (const spec of Object.values(keys)) spec?.key.fill(0);
      const store = await this.load();
      // The chosen sites' cookies replace what was imported of them before.
      for (const [key, c] of store) if (chosen.has(siteOfHost(c.host))) store.delete(key);
      const got = new Set<string>();
      for (const c of cookies) {
        if (store.size >= MAX_COOKIES) break;
        store.set(keyOf(c), c);
        got.add(siteOfHost(c.host));
      }
      const from = `${source.browser} · ${source.profile}`;
      const at = new Date(this.now()).toISOString();
      this.meta.sites = [...this.meta.sites.filter((r) => !chosen.has(r.site)),
        ...[...got].map((site) => ({ site, from, importedAt: at, cookies: 0 }))].sort((a, z) => a.site.localeCompare(z.site));
      await this.save();
      await this.everyLive(async (jar) => {
        await this.removeFrom(jar, (host) => chosen.has(siteOfHost(host)));
        await this.seed(jar, cookies);
      });
      const imported = cookies.filter((c) => store.get(keyOf(c)) === c).length;
      this.o.log(`browser sign-ins: imported ${imported} cookies of ${got.size} sites from ${source.browser}`
        + (unreadable ? `; ${unreadable} unreadable` : ''));
      return { sites: got.size, cookies: imported, unreadable, state: await this.state() };
    });
  }

  private remove(raw: unknown): Promise<State> {
    return this.serial(async () => {
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > 5000) throw new CookieReadError('Choose the sites to remove.');
      const sites = new Set(raw.map((s) => normalizeDomain(s)));
      this.meta.sites = this.meta.sites.filter((r) => !sites.has(r.site));
      const store = await this.load();
      for (const [key, c] of store) if (sites.has(siteOfHost(c.host))) store.delete(key);
      await this.save();
      await this.everyLive((jar) => this.removeFrom(jar, (host) => sites.has(siteOfHost(host))));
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
      const store = await this.load();
      for (const [key, c] of store) if (underDomain(c.host, domain)) store.delete(key);
      await this.save();
      await this.everyLive((jar) => this.removeFrom(jar, (host) => underDomain(host, domain)));
      return this.state();
    });
  }

  private excluded(host: string): boolean {
    return this.meta.excluded.some((d) => underDomain(host, d));
  }

  /** Whether a request to `host` would carry the cookies of an imported site. */
  covers(host: string): boolean {
    return this.meta.sites.some((r) => underDomain(host, r.site)) && !this.excluded(host);
  }

  // ── Runs' sessions ─────────────────────────────────────────────────────────────────────────────────────────────

  /** A run's browser starts: its session gets the imported cookies, and keeps what its sites change of them. */
  async attach(jar: CookieJar): Promise<void> {
    // Live at once: an import made while the run's browser is open reaches it, and a detach before the store opened wins.
    this.watch(jar);
    this.live.add(jar);
    if (this.meta.sites.length === 0 && !existsSync(join(this.o.dir, STORE))) return;
    const store = await this.load();
    if (!this.live.has(jar)) return;
    const now = this.now() / 1000;
    let expired = false;
    for (const [key, c] of store) {
      if (c.expires !== null && c.expires <= now) {
        store.delete(key);
        expired = true;
      }
    }
    if (expired) this.later();
    await this.seed(jar, [...store.values()]);
  }

  /** A run's browser closes: its session leaves before it is cleared, so the clearing removes nothing kept. */
  detach(jar: CookieJar): void {
    this.live.delete(jar);
  }

  private watch(jar: CookieJar): void {
    if (this.watched.has(jar)) return;
    this.watched.add(jar);
    jar.cookies.on('changed', (_event, cookie, cause, removed) => this.changed(jar, cookie, cause, removed));
  }

  private changed(jar: CookieJar, cookie: JarCookie, cause: string, removed: boolean): void {
    const store = this.store;
    if (!store || !this.live.has(jar)) return;
    const c = fromJar(cookie);
    if (!c || !this.covers(c.host)) return;
    const key = keyOf(c);
    const kept = store.get(key);
    if (removed) {
      // The site removed it, or it ran out. An overwrite comes back as an insert; a removal of an older value (an
      // import replacing it) leaves the newer one.
      if ((cause === 'explicit' || cause === 'expired' || cause === 'expired-overwrite') && kept && kept.value === c.value) {
        store.delete(key);
        this.later();
      }
      return;
    }
    if (kept && same(kept, c)) return;
    if (!kept && store.size >= MAX_COOKIES) return;
    store.set(key, c);
    this.later();
  }

  private async seed(jar: CookieJar, cookies: readonly BrowserCookie[]): Promise<void> {
    let failed = 0;
    for (const c of cookies) {
      if (this.excluded(c.host)) continue;
      try {
        await jar.cookies.set(details(c));
      } catch {
        failed++;
      }
    }
    if (failed) this.o.log(`browser sign-ins: ${failed} imported cookies didn't fit a run's browser`);
  }

  private async removeFrom(jar: CookieJar, which: (host: string) => boolean): Promise<void> {
    for (const cookie of await jar.cookies.get({}).catch(() => [] as JarCookie[])) {
      const c = fromJar(cookie);
      if (c && which(c.host)) await jar.cookies.remove(cookieUrl(c), c.name).catch(() => undefined);
    }
  }

  private async everyLive(work: (jar: CookieJar) => Promise<void>): Promise<void> {
    for (const jar of [...this.live]) {
      try {
        await work(jar);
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
          return [{ site: normalizeDomain(r['site']), from: r['from'].slice(0, 200), importedAt: r['importedAt'].slice(0, 40),
            cookies: typeof r['cookies'] === 'number' && Number.isSafeInteger(r['cookies']) ? r['cookies'] : 0 }];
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

  private load(): Promise<Map<string, BrowserCookie>> {
    if (this.store) return Promise.resolve(this.store);
    this.loading ??= (async () => {
      const store = new Map<string, BrowserCookie>();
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
        }
      }
      this.store = store;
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
    if (store) {
      const counts = new Map<string, number>();
      for (const c of store.values()) counts.set(siteOfHost(c.host), (counts.get(siteOfHost(c.host)) ?? 0) + 1);
      // A site whose last cookie went (a sign-out) stays listed with none, until the person removes it.
      for (const r of this.meta.sites) r.cookies = counts.get(r.site) ?? 0;
      const file = join(this.o.dir, STORE);
      if (store.size === 0) {
        rmSync(file, { force: true });
      } else {
        const plain = JSON.stringify({ version: 1, cookies: [...store.values()] });
        writeFileAtomic(file, await this.o.safe.encryptStringAsync(plain));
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
