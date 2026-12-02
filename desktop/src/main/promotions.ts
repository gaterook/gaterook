import type { Promotion } from '../shared/contract.ts';
import { readBody } from './bounded-body.ts';
import { DAY_MS, MAX_INSTALL_DAYS } from './promotion-age.ts';

const ENDPOINT = 'https://gaterook.com/api/v1/promotions';
const MAX_BODY = 1_600_000;
const CACHE_MS = 60_000;
const PNG_PREFIX = 'data:image/png;base64,';
const PNG_MAX = 48 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const AUTHORITY = /^https:\/\/(?:www\.)?(?:gaterook\.com|github\.com|reddit\.com)(?:[/?#]|$)/i;

interface RecordEntry {
  view: Promotion;
  url: string;
  start: number;
  end: number;
  minDays: number;
}

function cleanText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max
    && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value);
}

/** UTC instants may carry finer precision than the desktop clock. Round up at both half-open window edges. */
function instant(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(value)) return NaN;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) return NaN;
  return ms + (/[1-9]/.test(value.slice(23, -1)) ? 1 : 0);
}

/** Accept only a bounded, self-contained static PNG. Optional artwork failing validation falls back to the icon. */
function illustration(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith(PNG_PREFIX) || value.length > PNG_PREFIX.length + PNG_MAX * 4 / 3) return;
  const encoded = value.slice(PNG_PREFIX.length);
  const data = Buffer.from(encoded, 'base64');
  if (data.length < 45 || data.toString('base64') !== encoded || !PNG.equals(data.subarray(0, 8))
      || data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR') return;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (!width || width > 96 || !height || height > 96) return;
  let hasPixels = false;
  for (let offset = 33; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset);
    const type = data.toString('latin1', offset + 4, offset + 8);
    offset += size + 12;
    if (offset > data.length || ['IHDR', 'acTL', 'fcTL', 'fdAT'].includes(type)) return;
    if (type === 'IDAT' && size) hasPixels = true;
    if (type === 'IEND') return !size && hasPixels && offset === data.length ? value : undefined;
  }
  return undefined;
}

function promotionRecord(input: unknown): RecordEntry | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { id, title, description, actionLabel, icon, url, startsAt, endsAt, minDaysInstalled, illustration: art } = input as Record<string, unknown>;
  const start = instant(startsAt), end = instant(endsAt);
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)
      || !cleanText(title, 100) || !cleanText(description, 240) || !cleanText(actionLabel, 50)
      || (icon !== 'star' && icon !== 'messages-square' && icon !== 'book-open')
      || typeof startsAt !== 'string' || typeof endsAt !== 'string' || !(start < end)
      || typeof minDaysInstalled !== 'number' || !Number.isInteger(minDaysInstalled) || minDaysInstalled < 0 || minDaysInstalled > MAX_INSTALL_DAYS
      || typeof url !== 'string' || url.length > 2048 || !AUTHORITY.test(url) || /[\x00-\x20\x7f\\]/.test(url)) return null;
  if (!URL.canParse(url)) return null;
  const artUrl = illustration(art);
  return { view: { id, title, description, actionLabel, icon, startsAt, endsAt, ...(artUrl ? { illustration: artUrl } : {}) },
    url: new URL(url).href, start, end, minDays: minDaysInstalled };
}

type FetchFeed = (url: string, init: RequestInit) => Promise<Response>;
export interface PromotionsOptions {
  platform: NodeJS.Platform;
  installedAt: number | null;
  request?: FetchFeed;
  now?: () => number;
}

export class Promotions {
  private readonly options: PromotionsOptions;
  private cached: { time: number; age: number; records: RecordEntry[] } | null = null;
  private pending: { age: number; result: Promise<RecordEntry[]> } | null = null;
  private shown = new Map<string, RecordEntry>();
  private generation = 0;

  constructor(options: PromotionsOptions) { this.options = options; }

  private now(): number { return this.options.now?.() ?? Date.now(); }
  private age(): number {
    return Math.max(0, Math.min(MAX_INSTALL_DAYS, Math.floor((this.now() - this.options.installedAt!) / DAY_MS)));
  }
  private eligible(record: RecordEntry): boolean {
    const now = this.now();
    return now >= record.start && now < record.end && this.age() >= record.minDays;
  }

  private async download(os: 'windows' | 'macos', age: number): Promise<RecordEntry[]> {
    const url = new URL(ENDPOINT);
    url.searchParams.set('os', os);
    url.searchParams.set('daysInstalled', String(age));
    const res = await (this.options.request ?? fetch)(url.href, { method: 'GET', redirect: 'error', credentials: 'omit',
      cache: 'no-store', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
    if (res.status !== 200 || res.url !== url.href || res.redirected || !/^application\/json(?:;|$)/i.test(res.headers.get('content-type') ?? '')
        || Number(res.headers.get('content-length')) > MAX_BODY) {
      await res.body?.cancel();
      return [];
    }
    const body = await readBody(res, MAX_BODY);
    if (!Buffer.isBuffer(body)) return [];
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    const rows = (parsed as { promotions?: unknown } | null)?.promotions;
    if (!Array.isArray(rows) || rows.length > 20) return [];
    const records: RecordEntry[] = [];
    const ids = new Set<string>();
    for (const row of rows) {
      const item = promotionRecord(row);
      if (!item) continue;
      if (ids.has(item.view.id)) return [];
      ids.add(item.view.id);
      records.push(item);
    }
    return records;
  }

  private async records(fresh: boolean): Promise<RecordEntry[]> {
    const { platform, installedAt } = this.options;
    if (installedAt === null || (platform !== 'darwin' && platform !== 'win32')) return [];
    const age = this.age(), now = this.now();
    if (this.pending?.age === age) return this.pending.result;
    if (!fresh && this.cached?.age === age && now >= this.cached.time && now - this.cached.time < CACHE_MS) return this.cached.records;
    const result = this.download(platform === 'darwin' ? 'macos' : 'windows', age).catch(() => []);
    this.pending = { age, result };
    const records = await result;
    if (this.pending?.result === result) {
      this.cached = { time: now, age, records };
      this.pending = null;
    }
    return records;
  }

  forgetWindow(): void {
    this.generation++;
    this.shown.clear();
  }

  async list(): Promise<readonly Promotion[]> {
    const generation = this.generation;
    const records = (await this.records(false)).filter(row => this.eligible(row));
    if (generation !== this.generation) return [];
    this.shown = new Map(records.map(row => [row.view.id, row]));
    return records.map(row => row.view);
  }

  /** The renderer supplies only an advertised ID. A fresh response must still authorize the same link and copy. */
  async open(id: unknown, launch: (url: string) => Promise<void>): Promise<void> {
    const previous = typeof id === 'string' ? this.shown.get(id) : undefined;
    const unavailable = () => new Error('This promotion is no longer available. Refresh Overview and try again.');
    if (!previous || !this.eligible(previous)) throw unavailable();
    const generation = this.generation;
    const current = (await this.records(true)).find(row => row.view.id === id);
    if (generation !== this.generation || !this.shown.has(previous.view.id) || !current || !this.eligible(current)
        || current.url !== previous.url || JSON.stringify(current.view) !== JSON.stringify(previous.view)) throw unavailable();
    await launch(current.url);
  }
}
