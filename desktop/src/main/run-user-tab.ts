// One short-lived pairing between a task run and the popup the person opened on a browser tab.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { WebContents } from 'electron';
import { ToolError } from './run-browser-cdp.ts';

const CHROME = 'chrome-extension://bhblcelhnmmaniaclipnjjhgoegfpmik';
const FIREFOX = /^moz-extension:\/\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ACTIONS = new Map(Object.entries({
  scroll_up: 'up', scroll_down: 'down', scroll_top: 'top', scroll_bottom: 'bottom', links: 'links', open_link: 'open_link',
}));
const LINK_REF = /^l[1-9][0-9]{0,4}$/;
const LIFETIME = 120_000;
const HEARTBEAT = 8_000;
const MAX_BODY = 32_768;

type Fields = Record<string, unknown>;
export type Preferences = Partial<Record<'theme' | 'language', string>>;
export type ImportPreferences = (origin: string, values: Preferences, signal: AbortSignal, authorized: () => boolean) => Promise<void>;
type PairingPrompt = (link: string, signal: AbortSignal) => Promise<void>;

/** The browsers that say who they are. Each of them says Chromium as well. */
const BRANDS = new Map([['Google Chrome', 'Chrome'], ['Microsoft Edge', 'Edge'], ['Brave', 'Brave'], ['Opera', 'Opera'], ['Vivaldi', 'Vivaldi']]);

/** The name of the browser that shares a tab, as far as it tells it. It is only shown, and nothing is decided by it. */
export function browserName(brands: unknown, extension: string): string {
  if (FIREFOX.test(extension)) return 'Firefox';
  const said = typeof brands === 'string' ? [...brands.matchAll(/"([^"]{1,40})";v=/g)] : [];
  return said.map(([, brand]) => BRANDS.get(brand!)).find((name) => name) ?? '';
}

function object(x: unknown): x is Fields { return typeof x === 'object' && x !== null && !Array.isArray(x); }

export function preferences(x: unknown): Preferences | null {
  if (!object(x)) return null;
  const values: Preferences = {};
  for (const [name, value] of Object.entries(x)) {
    const allowed = name === 'theme' ? ['light', 'dark', 'system']
      : name === 'language' ? ['en', 'es', 'fr', 'de', 'ru', 'it', 'pt'] : [];
    if (typeof value !== 'string' || !allowed.includes(value)) return null;
    values[name as keyof Preferences] = value;
  }
  return values;
}

function httpsOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.origin === value;
  } catch { return false; }
}

/** Copy missing preferences while the same-origin tab is available. Only a write calls for a refresh. */
export async function copyTabPreferences(tab: Pick<WebContents, 'executeJavaScriptInIsolatedWorld'>, origin: string,
  values: Preferences, permitted: () => boolean): Promise<boolean> {
  const valid = preferences(values);
  if (!httpsOrigin(origin) || !valid || !permitted()) throw new Error('Open the same HTTPS site in the task browser first.');
  const evaluate = (code: string) => tab.executeJavaScriptInIsolatedWorld(1002, [{ code }]);
  const sameOrigin = 'location.origin === ' + JSON.stringify(origin);
  let copied = false;
  for (const [name, value] of Object.entries(valid)) {
    // The isolated world returns only presence. The browser enforces the document's cookie scope and HttpOnly rules
    // even if the site sets a protected cookie between this check and the write.
    const exists: unknown = await evaluate(`(${sameOrigin}) ? cookieStore.get(${JSON.stringify(name)}).then(Boolean) : null`);
    if (typeof exists !== 'boolean' || !permitted()) throw new Error('The task tab is no longer available.');
    if (exists) continue;
    const cookie = JSON.stringify({ name, value, path: '/', sameSite: 'strict' });
    if (await evaluate(`(${sameOrigin}) && cookieStore.set(${cookie}).then(() => true)`) !== true) {
      throw new Error('The task tab is no longer available.');
    }
    copied = true;
  }
  return copied;
}

function accepts(expected: string, actual: string | undefined): boolean {
  const given = Buffer.from(actual ?? '');
  const required = Buffer.from('Bearer ' + expected);
  return given.length === required.length && timingSafeEqual(given, required);
}

async function body(req: IncomingMessage): Promise<Fields | null> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > MAX_BODY) return null;
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return object(value) ? value : null;
}

function reply(res: ServerResponse, status: number, data?: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(data === undefined ? undefined : JSON.stringify(data));
}

const ended = (): ToolError => new ToolError('not_granted', 'Tab sharing ended. Ask the person to connect the tab again.');

interface Pending {
  readonly command: { id: string; action: string; ref?: string };
  delivered: boolean;
  resolve(text: string): void;
  reject(error: Error): void;
}

export class UserTabShare {
  readonly stopped = new AbortController();
  origin: string | null = null;
  /** Empty when the browser does not tell its name. */
  browser = '';
  private extension: string | null = null;
  private attaching = false;
  private readonly pairKey = randomBytes(32).toString('base64url');
  private readonly sessionKey = randomBytes(32).toString('base64url');
  private readonly server = createServer({ headersTimeout: 4_000, requestTimeout: 5_000, maxHeaderSize: 4096 },
    (req, res) => { void this.receive(req, res).catch(() => { if (!res.headersSent) reply(res, 400); else res.destroy(); }); });
  private address = '';
  private readonly deadline: number;
  private expires: number;
  private lastSeen = 0;
  private timer: NodeJS.Timeout | null = null;
  private pending: Pending | null = null;
  private attached: (() => void) | null = null;
  private readonly allowed: (origin: string) => boolean;
  private readonly importPreferences: ImportPreferences;

  constructor(allowed: (origin: string) => boolean, importPreferences: ImportPreferences, deadline: number) {
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) throw ended();
    this.deadline = deadline;
    this.expires = Math.min(deadline, Date.now() + LIFETIME);
    this.allowed = allowed;
    this.importPreferences = importPreferences;
  }

  private live(): boolean {
    return !this.stopped.signal.aborted && Date.now() < this.expires
      && (!this.origin || (Date.now() - this.lastSeen < HEARTBEAT && this.allowed(this.origin)));
  }

  async pair(prompt: PairingPrompt): Promise<void> {
    const signal = this.stopped.signal;
    if (!this.live()) throw ended();
    this.timer = setInterval(() => { if (!this.live()) this.close(); }, 500);
    this.timer.unref();
    this.server.maxConnections = 12;
    this.server.setTimeout(5_000, socket => socket.destroy());
    try {
      const listening = once(this.server, 'listening', { signal });
      this.server.listen({ port: 0, host: '127.0.0.1', signal });
      await listening;
      const bound = this.server.address();
      if (!bound || typeof bound === 'string') throw ended();
      this.address = '127.0.0.1:' + bound.port;
      await prompt('http://' + this.address + '/#' + this.pairKey, signal);
      if (!this.live()) throw ended();
      if (!this.origin) await new Promise<void>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(ended()), { once: true });
        this.attached = resolve;
      });
    } catch (error) {
      this.close();
      throw error instanceof ToolError ? error : ended();
    }
  }

  close(): void {
    if (this.stopped.signal.aborted) return;
    this.stopped.abort();
    if (this.timer) clearInterval(this.timer);
    this.pending?.reject(ended());
    this.pending = null;
    this.attached = null;
    this.server.close();
    this.server.closeAllConnections();
  }

  async act(name: unknown, ref?: unknown): Promise<string> {
    const action = typeof name === 'string' && ACTIONS.get(name);
    if (!action || (action === 'open_link' ? typeof ref !== 'string' || !LINK_REF.test(ref) : ref !== undefined)) {
      throw new ToolError('invalid_action', 'Choose a supported tab action and a current link reference when opening a link.');
    }
    if (!this.live() || !this.origin) throw ended();
    if (this.pending) throw new ToolError('busy', 'Finish the previous tab action first.');
    const timer = setTimeout(() => this.close(), action === 'open_link' ? 45_000 : 8_000);
    try {
      return await new Promise<string>((resolve, reject) => {
        this.pending = { command: { id: randomUUID(), action, ...(typeof ref === 'string' && { ref }) },
          delivered: false, resolve, reject };
      });
    } finally { clearTimeout(timer); }
  }

  private async receive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const extension = req.headers.origin;
    if (req.headers.host !== this.address || req.method !== 'POST' || req.headers['content-type'] !== 'application/json'
        || typeof extension !== 'string' || !(extension === CHROME || FIREFOX.test(extension))) return reply(res, 403);
    const attach = req.url === '/attach';
    const authorized = (): boolean => attach
      ? !this.origin && !this.attaching && accepts(this.pairKey, req.headers.authorization)
      : this.origin !== null && extension === this.extension && accepts(this.sessionKey, req.headers.authorization);
    if (!authorized()) return reply(res, 403);
    const data = await body(req);
    if (!data) return reply(res, 400);
    if (!this.live()) return reply(res, 410);
    if (!authorized()) return reply(res, 403);

    if (attach) {
      const origin = data['origin'];
      if (!httpsOrigin(origin) || !this.allowed(origin)) return reply(res, 403, { error: 'site_not_allowed' });
      const prefs = data['preferences'] === undefined ? undefined : preferences(data['preferences']);
      if (prefs === null || Object.keys(data).some(k => k !== 'origin' && k !== 'preferences')) return reply(res, 400);
      this.attaching = true;
      try {
        if (prefs) await this.importPreferences(origin, prefs, this.stopped.signal, () => this.live() && this.allowed(origin));
        if (!this.live() || !this.allowed(origin)) return reply(res, 410);
        this.origin = origin;
        this.extension = extension;
        this.browser = browserName(req.headers['sec-ch-ua'], extension);
        this.lastSeen = Date.now();
        this.expires = Math.min(this.deadline, this.lastSeen + LIFETIME);
        this.attached?.();
        this.attached = null;
        return reply(res, 200, { ok: true, token: this.sessionKey });
      } catch {
        return reply(res, 409, { error: 'preferences_unavailable' });
      } finally { this.attaching = false; }
    }

    this.lastSeen = Date.now();
    const pending = this.pending;
    if (req.url === '/stop') {
      res.once('finish', () => this.close());
      return reply(res, 200, { ok: true });
    }
    if (req.url === '/next') {
      if (!pending || pending.delivered) return reply(res, 204);
      pending.delivered = true;
      return reply(res, 200, pending.command);
    }
    if (req.url !== '/result' || !pending?.delivered || pending.command.id !== data['id']) return reply(res, 409);
    if (typeof data['ok'] !== 'boolean') return reply(res, 400);
    let result = 'Done.';
    if (data['ok'] && pending.command.action === 'links') {
      const links = data['links'];
      if (!Array.isArray(links) || links.length > 30 || !links.every(link => object(link)
          && typeof link['ref'] === 'string' && LINK_REF.test(link['ref'])
          && typeof link['label'] === 'string' && link['label'].length > 0 && link['label'].length <= 160
          && !/[\p{Cc}\p{Cf}]/u.test(link['label']))) return reply(res, 400);
      result = JSON.stringify(links.map(({ ref, label }) => ({ ref, label })));
    }
    this.pending = null;
    if (data['ok']) pending.resolve(result);
    else pending.reject(new ToolError('action_failed', 'The person declined or the tab or link changed. Check the tab again.'));
    return reply(res, 200, { ok: true });
  }
}
