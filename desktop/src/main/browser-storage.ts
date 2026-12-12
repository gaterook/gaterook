// Reading the Local Storage of the person's own browsers, for the browsers of task runs (docs/coding-agents.md §6.8,
// "Sign-ins from your browser"). Like their cookies, only main reads it, and only when the person imports.
//
// - Chromium browsers keep it in LevelDB (`<profile>/Local Storage/leveldb`), read in place by leveldb.ts. A data key
//   is `_`, the origin, a NUL and the key; the key and the value each start with a byte that says how the rest is
//   encoded: 0 UTF-16LE, 1 Latin-1. Keys of partitioned storage (`^` after the origin) and of other schemes stay out.
// - Firefox keeps it per origin, in `<profile>/storage/default/<origin>/ls/data.sqlite`, its folder named after the
//   origin (`https+++example.com+8443`). Folders of containers, private windows and partitions (`^…`) stay out. A
//   value is UTF-8 or UTF-16LE by its conversion type, and Snappy-compressed by its compression type.
// - Only http and https origins. An origin with a key or value that doesn't decode stays out as a whole: a part of a
//   site's storage could leave it in a state it never wrote.
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { columns, CookieReadError, isFile, siteOfHost, type CookieSource } from './browser-cookies.ts';
import { LevelDbError, readLevelDb, snappyUncompress } from './leveldb.ts';

/** A change a page of a run's browser made to its origin's Local Storage (run-browser-cdp.ts reports them). */
export type StorageChange =
  | { readonly kind: 'set'; readonly key: string; readonly value: string }
  | { readonly kind: 'remove'; readonly key: string }
  | { readonly kind: 'clear' }
  /** All the origin has now: a tab that starts listening to a page already open reads it. */
  | { readonly kind: 'replace'; readonly entries: readonly (readonly [string, string])[] };

/** The Local Storage of one origin. */
export interface StorageOrigin {
  /** `https://app.example.com`, as `location.origin` gives it. */
  readonly origin: string;
  /** Its host, as a cookie names it: an IPv6 address in brackets. */
  readonly host: string;
  readonly entries: [string, string][];
}

/** The most one origin may keep, in UTF-16 code units of keys and values: what Chromium allows a page (10 MiB). */
export const ORIGIN_UNITS = 5 * 1024 * 1024;
const MAX_ORIGINS = 5000;
const MAX_ROWS = 100_000;
/** A Firefox database larger than this isn't one origin's storage (Firefox allows 5 MiB per site). */
const MAX_DATABASE = 64 * 1024 * 1024;

const originCache = new Map<string, string | null>();

/** `text` when it is an http or https origin exactly as a browser writes one, else null. */
export function webOrigin(text: string): string | null {
  const known = originCache.get(text);
  if (known !== undefined) return known;
  let out: string | null = null;
  try {
    const u = new URL(text);
    out = (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === text ? text : null;
  } catch {
    out = null;
  }
  if (originCache.size > 10_000) originCache.clear();
  originCache.set(text, out);
  return out;
}

export function hostOfOrigin(origin: string): string {
  return new URL(origin).hostname;
}

/** The size of one origin's entries in UTF-16 code units, as a browser counts it against its quota. */
export function storageUnits(entries: Iterable<[string, string]>): number {
  let n = 0;
  for (const [k, v] of entries) n += k.length + v.length;
  return n;
}

interface Read {
  /** Per origin: its entries, or how many keys it has when only counting. */
  readonly origins: Map<string, Map<string, string> | number>;
  /** Origins left out: a key or value that doesn't decode, or more than a browser keeps for one origin. */
  readonly unreadable: number;
}

// ── Chromium ───────────────────────────────────────────────────────────────────────────────────────────────────

/** A key or value of Chromium's Local Storage: its first byte says the encoding. */
export function chromiumString(b: Buffer): string | null {
  if (b.length === 0) return '';
  if (b[0] === 0) return (b.length - 1) % 2 === 0 ? b.subarray(1).toString('utf16le') : null;
  if (b[0] === 1) return b.subarray(1).toString('latin1');
  return null;
}

/** The origin of a data key and the rest of the key, or null for a key of anything else. */
function dataKey(key: Buffer): { origin: string; name: Buffer } | null {
  if (key.length < 3 || key[0] !== 0x5f) return null;
  const sep = key.indexOf(0, 1);
  if (sep < 0) return null;
  const origin = webOrigin(key.subarray(1, sep).toString('latin1'));
  return origin ? { origin, name: key.subarray(sep + 1) } : null;
}

function chromiumFailure(source: CookieSource, e: unknown): CookieReadError {
  if (e instanceof CookieReadError) return e;
  const code = (e as NodeJS.ErrnoException).code;
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
    return new CookieReadError(`${source.browser} keeps its Local Storage locked. Quit ${source.browser}, then try again.`);
  }
  if (e instanceof LevelDbError && /kept changing/.test(e.message)) {
    return new CookieReadError(`${source.browser} kept changing its Local Storage while GateRook read it. Try again.`);
  }
  return new CookieReadError(`The Local Storage of ${source.browser} has a form GateRook doesn't know.`);
}

function chromiumRead(source: CookieSource, keep: ((host: string) => boolean) | null): Read {
  const dir = join(source.dir, 'Local Storage', 'leveldb');
  if (!existsSync(join(dir, 'CURRENT'))) return { origins: new Map(), unreadable: 0 };
  const wanted = new Map<string, boolean>();
  const take = (origin: string): boolean => {
    let yes = wanted.get(origin);
    if (yes === undefined) {
      yes = keep === null || keep(hostOfOrigin(origin));
      wanted.set(origin, yes);
    }
    return yes;
  };
  let raw: Map<string, Buffer | null>;
  try {
    raw = readLevelDb(dir, { want: (key) => {
      const d = dataKey(key);
      return d && take(d.origin) ? (keep === null ? 'presence' : 'value') : false;
    } });
  } catch (e) {
    throw chromiumFailure(source, e);
  }
  // A key or value that doesn't decode spoils its whole origin.
  const out = new Map<string, Map<string, string> | number>();
  const spoiled = new Set<string>();
  for (const [id, value] of raw) {
    const d = dataKey(Buffer.from(id, 'latin1'));
    if (!d || spoiled.has(d.origin)) continue;
    const name = chromiumString(d.name);
    if (keep === null) {
      if (name === null) {
        spoiled.add(d.origin);
        out.delete(d.origin);
        continue;
      }
      out.set(d.origin, ((out.get(d.origin) as number | undefined) ?? 0) + 1);
      continue;
    }
    const text = value === null ? null : chromiumString(value);
    if (name === null || text === null) {
      spoiled.add(d.origin);
      out.delete(d.origin);
      continue;
    }
    let entries = out.get(d.origin) as Map<string, string> | undefined;
    if (!entries) {
      if (out.size >= MAX_ORIGINS) continue;
      entries = new Map();
      out.set(d.origin, entries);
    }
    entries.set(name, text);
  }
  return { origins: out, unreadable: spoiled.size };
}

// ── Firefox ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The origin a folder of Firefox's storage is named after (`https+++example.com+8443`), or null. */
export function firefoxOrigin(name: string): string | null {
  // Firefox writes `scheme+++host[+port]`, `:` of an IPv6 address as `+`; `^…` adds a container or a partition.
  const m = /^(https?)\+\+\+(?:([a-z0-9._-]+)|\[([0-9a-f+.]+)\])(?:\+(\d{1,5}))?$/.exec(name);
  if (!m) return null;
  const host = m[2] ?? `[${m[3]!.replace(/\+/g, ':')}]`;
  return webOrigin(`${m[1]}://${host}${m[4] ? `:${m[4]}` : ''}`);
}

/** A private copy of a database, deleted after `use`. */
function withCopy<T>(file: string, source: CookieSource, use: (db: DatabaseSync) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'gaterook-storage-'));
  try {
    const copy = join(dir, 'data.sqlite');
    try {
      copyFileSync(file, copy);
      for (const suffix of ['-wal', '-journal']) {
        if (existsSync(file + suffix)) copyFileSync(file + suffix, copy + suffix);
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        throw new CookieReadError(`${source.browser} keeps its Local Storage locked. Quit ${source.browser}, then try again.`);
      }
      throw e;
    }
    const db = new DatabaseSync(copy);
    try {
      return use(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function firefoxValue(value: unknown, conversion: number, compression: number): string | null {
  // A value kept as text is UTF-8 that SQLite already decoded.
  if (typeof value === 'string') return compression === 0 ? value : null;
  if (!(value instanceof Uint8Array)) return null;
  let bytes: Buffer = Buffer.from(value);
  if (compression === 1) bytes = snappyUncompress(bytes);
  else if (compression !== 0) return null;
  if (conversion === 1) return bytes.toString('utf8');
  if (conversion === 0) return bytes.length % 2 === 0 ? bytes.toString('utf16le') : null;
  return null;
}

/** One origin's entries, or null when one of them doesn't decode. */
function firefoxEntries(db: DatabaseSync): Map<string, string> | null {
  const has = columns(db, 'data');
  if (!has.has('key') || !has.has('value')) return null;
  // Older databases had neither column: their values were UTF-8, compressed by `compressed`.
  const conversion = has.has('conversion_type') ? 'conversion_type' : '1';
  const compression = has.has('compression_type') ? 'compression_type' : has.has('compressed') ? 'compressed' : '0';
  const out = new Map<string, string>();
  for (const r of db.prepare(`SELECT key, value, ${conversion} AS conversion, ${compression} AS compression FROM data LIMIT ${MAX_ROWS}`)
    .all() as Record<string, unknown>[]) {
    const key = r['key'];
    const value = firefoxValue(r['value'], Number(r['conversion']), Number(r['compression']));
    if (typeof key !== 'string' || value === null) return null;
    out.set(key, value);
  }
  return out;
}

function firefoxRead(source: CookieSource, keep: ((host: string) => boolean) | null): Read {
  const base = join(source.dir, 'storage', 'default');
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return { origins: new Map(), unreadable: 0 };
  }
  const origins = new Map<string, Map<string, string> | number>();
  let unreadable = 0;
  for (const name of names.slice(0, MAX_ORIGINS)) {
    const origin = firefoxOrigin(name);
    if (!origin || (keep !== null && !keep(hostOfOrigin(origin)))) continue;
    const file = join(base, name, 'ls', 'data.sqlite');
    if (!isFile(file)) continue;
    try {
      if (statSync(file).size > MAX_DATABASE) {
        unreadable++;
        continue;
      }
      const entries = withCopy(file, source, (db) => (keep === null ? countRows(db) : firefoxEntries(db)));
      if (entries === null) unreadable++;
      else if (typeof entries === 'number' ? entries > 0 : entries.size > 0) origins.set(origin, entries);
    } catch (e) {
      if (e instanceof CookieReadError) throw e;
      unreadable++;
    }
  }
  return { origins, unreadable };
}

function countRows(db: DatabaseSync): number | null {
  if (!columns(db, 'data').has('key')) return null;
  return Number((db.prepare('SELECT count(*) AS n FROM data').get() as { n?: unknown } | undefined)?.n ?? 0);
}

// ── What sign-ins ask ──────────────────────────────────────────────────────────────────────────────────────────

/** The sites of a profile's Local Storage, and how many keys each has. */
export function listStorageSites(source: CookieSource): Map<string, number> {
  const { origins } = source.kind === 'firefox' ? firefoxRead(source, null) : chromiumRead(source, null);
  const out = new Map<string, number>();
  for (const [origin, n] of origins) {
    const site = siteOfHost(hostOfOrigin(origin));
    out.set(site, (out.get(site) ?? 0) + (typeof n === 'number' ? n : n.size));
  }
  return out;
}

/**
 * The Local Storage of the origins of `source` whose host `keep` takes. `unreadable` counts the origins left out: a
 * key or value that didn't decode, or more than a browser keeps for one origin.
 */
export function readLocalStorage(source: CookieSource, keep: (host: string) => boolean): { origins: StorageOrigin[]; unreadable: number } {
  const read = source.kind === 'firefox' ? firefoxRead(source, keep) : chromiumRead(source, keep);
  const origins: StorageOrigin[] = [];
  let unreadable = read.unreadable;
  for (const [origin, entries] of read.origins) {
    if (typeof entries === 'number' || entries.size === 0) continue;
    if (storageUnits(entries) > ORIGIN_UNITS) {
      unreadable++;
      continue;
    }
    origins.push({ origin, host: hostOfOrigin(origin), entries: [...entries] });
  }
  return { origins: origins.sort((a, z) => (a.origin < z.origin ? -1 : a.origin > z.origin ? 1 : 0)), unreadable };
}
