// Main's pump between the core and the hidden transport renderer (docs/teams.md §10). The core runs every team
// session and holds every key; the renderer owns the WebRTC connections. Main reads the core's commands for the
// renderer from one stream (`GET /internal/peer/transport`), hands them on, and posts back what the renderer reports
// (`POST /internal/peer/transport`), in order. Only signaling and sealed frames pass here.
//
// One run of the stream is one `instance`: when the stream ends, when a report is refused or when the renderer dies,
// every connection of that run is dropped on both sides and a new run starts. A session with a frame missing would
// end anyway, and the core takes a new run as the end of the channels of the one before.
//
// The renderer exists only while a session needs it: it is made for the first `open` and goes a minute after the
// last session closed.
import { request as httpRequest, type ClientRequest } from 'node:http';
import { randomBytes } from 'node:crypto';
import { signRequest } from '@gaterook/broker';
import { callCore } from './core-client.ts';
import type { CoreEndpoint } from './proxy.ts';
import { SseParser } from './sse.ts';
import { FINGERPRINT, iceServers, MAX_FRAME, MAX_SESSIONS, SESSION_ID, signalPayload, type TransportCommand }
  from '../transport/protocol.ts';

/** The renderer as the pump uses it. */
export interface TransportPage {
  send(command: TransportCommand): void;
  destroy(): void;
}

export interface TransportPageEvents {
  /** The page's script listens: commands may be sent. */
  ready(): void;
  /** Something the page reports. It comes from a sandboxed renderer: nothing about it is taken on trust. */
  report(report: unknown): void;
  /** The page is gone (it crashed, or was closed). */
  gone(reason: string): void;
}

export type OpenTransportPage = (events: TransportPageEvents) => TransportPage;

export interface PeerTransportOptions {
  readonly openPage: OpenTransportPage;
  readonly log?: (line: string) => void;
  /** First pause before the stream is opened again; doubles up to `maxRetryMs`. */
  readonly retryMs?: number;
  readonly maxRetryMs?: number;
  /** No byte from the core for this long (it sends a heartbeat every 15 s) means a dead stream. */
  readonly silenceMs?: number;
  /** How long the renderer stays after its last session closed. */
  readonly idleMs?: number;
  readonly instance?: () => string;
}

/** Messages of one report, and their size: the core takes at most 512 messages. */
const BATCH_MESSAGES = 64;
const BATCH_BYTES = 1024 * 1024;
/** Reports that wait for the core: more than this and the run is given up. */
const MAX_WAITING_BYTES = 64 * 1024 * 1024;
/** Commands that wait for a renderer that is still loading. */
const MAX_PENDING = 2048;

type Report = Record<string, unknown>;

export class PeerTransportPump {
  private readonly options: PeerTransportOptions;
  private core: CoreEndpoint | null = null;
  private request: ClientRequest | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  /** Counts the runs: what belongs to an earlier one is ignored. */
  private run = 0;
  /** The run whose stream is open, as the core knows it. */
  private instance: string | null = null;
  private failures = 0;
  private readonly sessions = new Set<string>();
  private page: TransportPage | null = null;
  private pageNumber = 0;
  private pageReady = false;
  private pending: TransportCommand[] = [];
  private reports: { message: Report; size: number }[] = [];
  private waitingBytes = 0;
  private posting = false;

  constructor(options: PeerTransportOptions) {
    this.options = options;
  }

  /** Follows the transport stream of this core launch. The same launch again changes nothing. */
  start(core: CoreEndpoint): void {
    if (this.core && this.core.instanceNonce === core.instanceNonce && this.core.port === core.port) {
      // Asked again (the core was unlocked, say): a stream that waits for its next try is tried now.
      if (this.instance === null && this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.failures = 0;
        this.connect(++this.run);
      }
      return;
    }
    this.stop();
    this.core = core;
    this.failures = 0;
    this.connect(++this.run);
  }

  stop(): void {
    this.run++;
    this.core = null;
    this.instance = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.request?.destroy();
    this.request = null;
    this.sessions.clear();
    this.pending = [];
    this.reports = [];
    this.waitingBytes = 0;
    this.closePage();
  }

  /** Sessions that have a connection in the renderer now. */
  sessionCount(): number {
    return this.sessions.size;
  }

  /** Whether the hidden renderer exists now. */
  hasPage(): boolean {
    return this.page !== null;
  }

  /** Whether the core's stream is open. */
  attached(): boolean {
    return this.instance !== null;
  }

  // ── The stream ──────────────────────────────────────────────────────────────────────────────────────────────

  private connect(run: number): void {
    const core = this.core;
    if (!core || run !== this.run) return;
    const instance = this.options.instance?.() ?? randomBytes(18).toString('base64url');
    const target = `/internal/peer/transport?instance=${instance}`;
    const silenceMs = this.options.silenceMs ?? 45_000;
    let ended = false;
    const end = (why: string): void => {
      if (ended) return;
      ended = true;
      this.lost(run, why);
    };
    const req = httpRequest({ host: '127.0.0.1', port: core.port, path: target, method: 'GET', agent: false, timeout: silenceMs,
      headers: {
        host: `127.0.0.1:${core.port}`,
        accept: 'text/event-stream',
        'x-gateway-auth': signRequest(core.launchSecret, 'GET', target, Date.now(), randomBytes(16).toString('base64url')),
      } }, (res) => {
      if (run !== this.run) {
        res.destroy();
        return;
      }
      if (res.statusCode !== 200 || res.headers['x-gateway-instance'] !== core.instanceNonce) {
        res.destroy();
        end(`HTTP ${res.statusCode ?? 0}${res.headers['x-gateway-instance'] === core.instanceNonce ? '' : ', not our core'}`);
        return;
      }
      this.failures = 0;
      this.instance = instance;
      const parser = new SseParser((m) => {
        if (run === this.run) this.command(m.data);
      });
      res.setEncoding('utf8');
      res.socket.setTimeout(silenceMs, () => res.destroy(new Error('no heartbeat')));
      res.on('data', (chunk: string) => parser.push(chunk));
      res.on('close', () => end('the stream ended'));
      res.on('error', () => undefined);
    });
    req.on('timeout', () => req.destroy(new Error('no answer')));
    req.on('error', (e) => end(e.message));
    req.end();
    this.request = req;
  }

  /** The stream of run `run` is gone: its connections go, and a new run starts after a pause (or `soon`). */
  private lost(run: number, why: string, soon = false): void {
    if (run !== this.run) return;
    const had = this.sessions.size;
    if (this.instance !== null || this.failures === 0) {
      this.options.log?.(`peer transport: ${why}${had > 0 ? `; ${had} connection${had === 1 ? '' : 's'} dropped` : ''}`);
    }
    this.instance = null;
    this.request?.destroy();
    this.request = null;
    this.dropSessions();
    this.reports = [];
    this.waitingBytes = 0;
    this.failures++;
    const first = this.options.retryMs ?? 1000;
    const delay = soon ? Math.min(first, 100)
      : Math.min(this.options.maxRetryMs ?? 30_000, first * 2 ** Math.min(this.failures - 1, 5));
    const next = ++this.run;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect(next);
    }, delay);
    this.retryTimer.unref?.();
  }

  /**
   * Gives this run up and starts the next at once. The core closes the channels of a run when another takes the
   * stream; left to notice by itself that the reader went away, it would take until its next heartbeat.
   */
  private restart(why: string): void {
    this.failures = 0;
    this.lost(this.run, why, true);
  }

  private dropSessions(): void {
    this.pending = [];
    if (this.sessions.size > 0) {
      this.sessions.clear();
      if (this.page && this.pageReady) this.page.send({ t: 'reset' });
      else this.closePage();
    }
    this.idleSoon();
  }

  // ── Core → renderer ─────────────────────────────────────────────────────────────────────────────────────────

  private command(text: string): void {
    let c: Record<string, unknown>;
    try {
      c = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof c !== 'object' || c === null) return;
    const session = c['session'];
    if (typeof session !== 'string' || !SESSION_ID.test(session)) return;
    switch (c['t']) {
      case 'open': {
        const role = c['role'];
        if (this.sessions.has(session) || (role !== 'initiator' && role !== 'responder')) return;
        if (this.sessions.size >= MAX_SESSIONS) {
          this.enqueue({ t: 'closed', session, reason: 'This computer carries as many team connections as it will' }, 0);
          return;
        }
        this.sessions.add(session);
        this.toPage({ t: 'open', session, role, relayOnly: c['relayOnly'] === true, iceServers: iceServers(c['iceServers']) });
        break;
      }
      case 'signal': {
        const payload = signalPayload(c['payload']);
        if (payload && this.sessions.has(session)) this.toPage({ t: 'signal', session, payload });
        break;
      }
      case 'frame': {
        if (!this.sessions.has(session) || typeof c['data'] !== 'string') return;
        const data = Buffer.from(c['data'], 'base64');
        if (data.length === 0 || data.length > MAX_FRAME) return;
        // A copy of exactly these bytes: a view would take its whole buffer (Node's shared pool) along to the renderer.
        this.toPage({ t: 'frame', session, data: new Uint8Array(data) });
        break;
      }
      case 'close':
        if (this.sessions.delete(session)) {
          this.toPage({ t: 'close', session, reason: typeof c['reason'] === 'string' ? c['reason'].slice(0, 200) : '' });
          this.idleSoon();
        }
        break;
      default:
        break;
    }
  }

  private toPage(command: TransportCommand): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!this.page) {
      const number = ++this.pageNumber;
      this.pageReady = false;
      try {
        this.page = this.options.openPage({
          ready: () => {
            if (number === this.pageNumber && this.page) this.pageIsReady();
          },
          report: (report) => {
            if (number === this.pageNumber && this.page) this.report(report);
          },
          gone: (reason) => {
            if (number === this.pageNumber) this.pageGone(reason);
          },
        });
      } catch (e) {
        this.options.log?.(`peer transport: the transport page couldn't be made: ${(e as Error).message}`);
        this.restart('no transport page');
        return;
      }
    }
    if (this.pageReady) {
      this.page.send(command);
    } else if (this.pending.length < MAX_PENDING) {
      this.pending.push(command);
    } else {
      this.restart('the transport page didn\'t start');
    }
  }

  private pageIsReady(): void {
    this.pageReady = true;
    for (const command of this.pending.splice(0)) this.page?.send(command);
    this.idleSoon();
  }

  private pageGone(reason: string): void {
    this.page = null;
    this.pageReady = false;
    this.pending = [];
    this.pageNumber++;
    if (this.sessions.size > 0) this.restart(`the transport page stopped (${reason.slice(0, 60)})`);
  }

  private closePage(): void {
    const page = this.page;
    this.page = null;
    this.pageReady = false;
    this.pageNumber++;
    try {
      page?.destroy();
    } catch {
      // Gone already.
    }
  }

  /** With no session left, the renderer goes after a while: a share used again soon finds it there. */
  private idleSoon(): void {
    if (this.sessions.size > 0 || !this.page || this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.sessions.size === 0) this.closePage();
    }, this.options.idleMs ?? 60_000);
    this.idleTimer.unref?.();
  }

  // ── Renderer → core ─────────────────────────────────────────────────────────────────────────────────────────

  private report(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const r = raw as Record<string, unknown>;
    const session = r['session'];
    if (typeof session !== 'string' || !this.sessions.has(session)) return;
    switch (r['t']) {
      case 'signal': {
        const payload = signalPayload(r['payload']);
        if (payload) this.enqueue({ t: 'signal', session, payload }, JSON.stringify(payload).length);
        break;
      }
      case 'open': {
        const local = r['localDtls'];
        const remote = r['remoteDtls'];
        if (typeof local === 'string' && typeof remote === 'string' && FINGERPRINT.test(local) && FINGERPRINT.test(remote)) {
          // Anything but a plain "no" counts as relayed: the core then replaces the session before the relay stops.
          this.enqueue({ t: 'open', session, localDtls: local, remoteDtls: remote, relayed: r['relayed'] !== false }, 0);
        }
        break;
      }
      case 'frame': {
        const data = r['data'];
        if (!ArrayBuffer.isView(data) || data.byteLength === 0 || data.byteLength > MAX_FRAME) return;
        const text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
        this.enqueue({ t: 'frame', session, data: text }, text.length);
        break;
      }
      case 'closed':
        this.sessions.delete(session);
        this.enqueue({ t: 'closed', session, reason: typeof r['reason'] === 'string' ? r['reason'].slice(0, 200) : '' }, 0);
        this.idleSoon();
        break;
      default:
        break;
    }
  }

  private enqueue(message: Report, size: number): void {
    if (this.instance === null) return;
    const weight = size + 200;
    this.reports.push({ message, size: weight });
    this.waitingBytes += weight;
    if (this.waitingBytes > MAX_WAITING_BYTES) {
      this.restart('the core didn\'t keep up');
      return;
    }
    void this.flush();
  }

  /** One report at a time, each with the messages that waited, in the order the renderer made them. */
  private async flush(): Promise<void> {
    if (this.posting) return;
    this.posting = true;
    try {
      while (this.reports.length > 0 && this.instance !== null && this.core) {
        const run = this.run;
        const core = this.core;
        const batch: Report[] = [];
        let bytes = 0;
        while (this.reports.length > 0 && batch.length < BATCH_MESSAGES && (batch.length === 0 || bytes < BATCH_BYTES)) {
          const next = this.reports.shift() as { message: Report; size: number };
          batch.push(next.message);
          bytes += next.size;
          this.waitingBytes -= next.size;
        }
        let problem: string | null = null;
        try {
          const answer = await callCore(core, 'POST', '/internal/peer/transport', { instance: this.instance, messages: batch });
          if (answer.status < 200 || answer.status >= 300) problem = `the core refused a report (HTTP ${answer.status})`;
        } catch (e) {
          problem = `a report didn't reach the core (${(e as Error).message})`;
        }
        // A run that ended meanwhile took its reports with it; what waits now belongs to the next one.
        if (run === this.run && problem) this.restart(problem);
      }
    } finally {
      this.posting = false;
    }
  }
}
