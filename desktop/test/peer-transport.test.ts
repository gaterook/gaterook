import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { PeerTransportPump, type TransportPage, type TransportPageEvents } from '../src/main/peer-transport.ts';
import type { CoreEndpoint } from '../src/main/proxy.ts';
import { MAX_FRAME, MAX_SESSIONS, type TransportCommand } from '../src/transport/protocol.ts';
import { sleep, waitFor } from './helpers.ts';

const SECRET = Buffer.alloc(32, 5).toString('base64url');
const NONCE = 'transport-core-0123456789';
const PRINT_A = `sha-256 ${Array.from({ length: 32 }, () => 'AB').join(':')}`;
const PRINT_B = `sha-256 ${Array.from({ length: 32 }, () => 'CD').join(':')}`;

/** A core as the pump sees it: the command stream and the reports, both signed. */
class FakeCore {
  server!: Server;
  port = 0;
  /** What the core answers the stream with as its launch's id. */
  instanceHeader = NONCE;
  reportStatus = 204;
  /** The runs that opened the stream, in order. */
  readonly runs: string[] = [];
  readonly unsigned: string[] = [];
  readonly reports: { instance: string; messages: Record<string, unknown>[] }[] = [];
  private stream: ServerResponse | null = null;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as { port: number }).port;
  }

  stop(): Promise<void> {
    this.stream?.destroy();
    this.server.closeAllConnections();
    return new Promise((r) => this.server.close(() => r()));
  }

  endpoint(): CoreEndpoint {
    return { port: this.port, launchSecret: SECRET, instanceNonce: NONCE };
  }

  /** Whether the pump reads the stream now. */
  attached(): boolean {
    return this.stream !== null;
  }

  command(c: Record<string, unknown>): void {
    this.stream?.write(`data: ${JSON.stringify(c)}\n\n`);
  }

  dropStream(): void {
    this.stream?.destroy();
  }

  /** Every message reported so far, in the order the core got them. */
  messages(): Record<string, unknown>[] {
    return this.reports.flatMap((r) => r.messages);
  }

  private signed(req: IncomingMessage): boolean {
    const [ts = '', nonce = '', mac = ''] = String(req.headers['x-gateway-auth'] ?? '').split('.');
    const expected = createHmac('sha256', Buffer.from(SECRET, 'base64url')).update(`${req.method}|${req.url}|${ts}|${nonce}`)
      .digest('base64url');
    return mac === expected && Math.abs(Date.now() - Number(ts)) < 30_000;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.signed(req)) {
      this.unsigned.push(`${req.method} ${req.url}`);
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://core');
    if (url.pathname !== '/internal/peer/transport') {
      res.writeHead(404, { 'X-Gateway-Instance': NONCE }).end();
      return;
    }
    if (req.method === 'GET') {
      this.runs.push(url.searchParams.get('instance') ?? '');
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Gateway-Instance': this.instanceHeader });
      res.write(': stream open\n\n');
      this.stream?.destroy();
      this.stream = res;
      req.on('close', () => {
        if (this.stream === res) this.stream = null;
      });
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { instance: string; messages: Record<string, unknown>[] };
    if (this.reportStatus === 204) this.reports.push(body);
    res.writeHead(this.reportStatus, { 'X-Gateway-Instance': NONCE }).end();
  }
}

/** The hidden renderer as the pump sees it. */
class FakePages {
  readonly pages: { events: TransportPageEvents; sent: TransportCommand[]; destroyed: boolean }[] = [];

  readonly open = (events: TransportPageEvents): TransportPage => {
    const page = { events, sent: [] as TransportCommand[], destroyed: false };
    this.pages.push(page);
    return {
      send: (command) => page.sent.push(command),
      destroy: () => {
        page.destroyed = true;
      },
    };
  };

  last(): { events: TransportPageEvents; sent: TransportCommand[]; destroyed: boolean } {
    return this.pages.at(-1)!;
  }
}

let core: FakeCore;
let pages: FakePages;
let pump: PeerTransportPump;
const logs: string[] = [];
const makePump = (idleMs: number): PeerTransportPump => new PeerTransportPump({ openPage: pages.open, log: (l) => logs.push(l),
  retryMs: 40, maxRetryMs: 200, idleMs });

beforeEach(async () => {
  core = new FakeCore();
  await core.start();
  pages = new FakePages();
  logs.length = 0;
  pump = makePump(60);
});
afterEach(async () => {
  pump.stop();
  await core.stop();
});

const open = (session: string, role = 'initiator'): Record<string, unknown> => ({ t: 'open', session, role, relayOnly: false,
  iceServers: [{ urls: ['turn:turn.gaterook.example:3478'], username: 'u', credential: 'c' }] });

describe('main\'s peer transport pump', () => {
  it('reports OS resume on the authenticated stream without opening or discarding any channel', async () => {
    pump.start(core.endpoint());
    await waitFor('the stream', () => core.attached() && pump.attached());
    pump.resumed();
    await waitFor('the resume report', () => core.messages().length === 1);
    assert.equal(pump.hasPage(), false);
    core.command(open('ps_awake'));
    await waitFor('the page', () => pages.pages.length === 1);
    pages.last().events.ready();
    pages.last().events.report({ t: 'resumed', session: 'ps_awake' });
    pump.resumed();
    await waitFor('another resume', () => core.messages().length >= 2);
    assert.deepEqual(core.messages(), [{ t: 'resumed' }, { t: 'resumed' }]);
    assert.ok(core.reports.every(r => r.instance === core.runs[0]));
    assert.deepEqual(core.unsigned, []);
    assert.equal(pump.sessionCount(), 1);
    assert.equal(core.runs.length, 1);
  });

  it('reconnects on resume while waiting to retry a lost stream', async () => {
    pump = new PeerTransportPump({ openPage: pages.open, retryMs: 60_000 });
    pump.start(core.endpoint());
    await waitFor('the stream', () => pump.attached());
    core.dropStream();
    await waitFor('the stream to end', () => !pump.attached());
    pump.resumed();
    await waitFor('the new stream', () => pump.attached() && core.runs.length === 2);
    assert.deepEqual(core.unsigned, []);
  });

  it('reads the core\'s signed stream, makes the page for the first session, and pumps both ways in order', async () => {
    pump.start(core.endpoint());
    await waitFor('the stream', () => core.attached() && pump.attached());
    assert.match(core.runs[0]!, /^[A-Za-z0-9_-]{8,64}$/);
    assert.deepEqual(core.unsigned, []);
    assert.equal(pump.hasPage(), false, 'no renderer until a session needs one');

    core.command(open('ps_one'));
    core.command({ t: 'signal', session: 'ps_one', payload: { kind: 'answer', sdp: 'v=0\r\n' } });
    await waitFor('the page', () => pages.pages.length === 1);
    await sleep(30);
    assert.deepEqual(pages.last().sent, [], 'nothing before the page listens');
    pages.last().events.ready();
    assert.deepEqual(pages.last().sent.map((c) => c.t), ['open', 'signal']);
    assert.deepEqual(pages.last().sent[0], { t: 'open', session: 'ps_one', role: 'initiator', relayOnly: false,
      iceServers: [{ urls: ['turn:turn.gaterook.example:3478'], username: 'u', credential: 'c' }] });

    core.command({ t: 'frame', session: 'ps_one', data: Buffer.from('sealed').toString('base64') });
    await waitFor('the frame', () => pages.last().sent.length === 3);
    const sent = pages.last().sent[2] as Extract<TransportCommand, { t: 'frame' }>;
    assert.equal(Buffer.from(sent.data).toString(), 'sealed');
    assert.equal(sent.data.buffer.byteLength, sent.data.byteLength, 'exactly the frame\'s bytes go to the renderer');

    // What the page reports reaches the core in the order it was made, under this run's id.
    const page = pages.last().events;
    page.report({ t: 'signal', session: 'ps_one', payload: { kind: 'offer', sdp: 'v=0\r\n' } });
    page.report({ t: 'signal', session: 'ps_one', payload: { kind: 'candidate', candidate: 'candidate:1 1 udp 1 192.168.7.2 9 typ host', mid: '0', index: 0 } });
    page.report({ t: 'open', session: 'ps_one', localDtls: PRINT_A, remoteDtls: PRINT_B, relayed: false, path: 'direct' });
    for (let i = 0; i < 100; i++) page.report({ t: 'frame', session: 'ps_one', data: new Uint8Array(Buffer.from(`frame ${i}`)) });
    await waitFor('the reports', () => core.messages().length === 103);
    assert.ok(core.reports.every((r) => r.instance === core.runs[0]));
    assert.ok(core.reports.length < 103, 'what waited went together');
    const got = core.messages();
    assert.deepEqual(got.slice(0, 3).map((m) => m['t']), ['signal', 'signal', 'open']);
    assert.deepEqual(got[2], { t: 'open', session: 'ps_one', localDtls: PRINT_A, remoteDtls: PRINT_B, relayed: false, path: 'direct' });
    assert.deepEqual(got.slice(3).map((m) => Buffer.from(String(m['data']), 'base64').toString()),
      Array.from({ length: 100 }, (_, i) => `frame ${i}`));

    assert.equal(pump.hasDirectIncoming(), false, 'an outgoing channel does not count');
    core.command({ ...open('ps_incoming'), role: 'responder' });
    await waitFor('incoming command', () => pump.sessionCount() === 2);
    page.report({ t: 'open', session: 'ps_incoming', localDtls: PRINT_A, remoteDtls: PRINT_B, relayed: true });
    assert.equal(pump.hasDirectIncoming(), false);
    page.report({ t: 'open', session: 'ps_incoming', localDtls: PRINT_A, remoteDtls: PRINT_B, relayed: false });
    assert.equal(pump.hasDirectIncoming(), true);
    page.report({ t: 'closed', session: 'ps_incoming', reason: 'closed' });
    assert.equal(pump.hasDirectIncoming(), false);

    // The core closes the session: the page is told, and goes once nothing needs it.
    core.command({ t: 'close', session: 'ps_one', reason: 'done' });
    await waitFor('the close', () => pages.last().sent.at(-1)?.t === 'close');
    assert.deepEqual(pages.last().sent.at(-1), { t: 'close', session: 'ps_one' }, 'why the core closed it stays with the core');
    assert.equal(pump.sessionCount(), 0);
    await waitFor('the idle page to go', () => pages.last().destroyed && !pump.hasPage());
    assert.equal(core.runs.length, 1, 'the stream stayed');
  });

  it('takes nothing the page says on trust', async () => {
    pump.start(core.endpoint());
    await waitFor('the stream', () => core.attached() && pump.attached());
    core.command(open('ps_one'));
    await waitFor('the page', () => pages.pages.length === 1);
    const page = pages.last().events;
    page.ready();
    page.report(null);
    page.report('open');
    page.report({ t: 'open', session: 'ps_other', localDtls: PRINT_A, remoteDtls: PRINT_B });
    page.report({ t: 'open', session: 'ps_one', localDtls: 'sha-256 AB', remoteDtls: PRINT_B });
    page.report({ t: 'open', session: 'ps_one', localDtls: PRINT_A.toLowerCase(), remoteDtls: PRINT_B });
    page.report({ t: 'frame', session: 'ps_one', data: 'text' });
    page.report({ t: 'frame', session: 'ps_one', data: new Uint8Array(MAX_FRAME + 1) });
    page.report({ t: 'frame', session: 'ps_one', data: new Uint8Array(0) });
    page.report({ t: 'signal', session: 'ps_one', payload: { kind: 'offer', sdp: 'x'.repeat(20_000) } });
    page.report({ t: 'signal', session: 'ps_one', payload: { kind: 'candidate', candidate: 7 } });
    page.report({ t: 'instance', session: 'ps_one' });
    await sleep(60);
    assert.deepEqual(core.reports, []);
    // A candidate this computer may not try is no signal, nor one of TCP or a host name to look up.
    for (const candidate of ['candidate:1 1 udp 2122260223 127.0.0.1 9 typ host', 'candidate:1 1 tcp 2122260223 10.0.0.2 9 typ host tcptype passive',
      'candidate:1 1 udp 2122260223 db.internal.example 9 typ host', 'candidate:1 1 udp 2122260223 0.0.0.0 9 typ host',
      'candidate:1 1 udp 2122260223 ::1 9 typ host', 'candidate:1 1 udp 2122260223 224.0.0.1 9 typ host']) {
      page.report({ t: 'signal', session: 'ps_one', payload: { kind: 'candidate', candidate } });
    }
    await sleep(60);
    assert.deepEqual(core.reports, []);
    // A message that is one passes, without the members it didn't need.
    page.report({ t: 'signal', session: 'ps_one', payload: { kind: 'offer', sdp: 'v=0\r\n', extra: 'x' }, instance: 'forged' });
    await waitFor('the report', () => core.messages().length === 1);
    assert.deepEqual(core.messages()[0], { t: 'signal', session: 'ps_one', payload: { kind: 'offer', sdp: 'v=0\r\n' } });
    // Whether the path is relayed: only a plain "no" counts as direct.
    page.report({ t: 'open', session: 'ps_one', localDtls: PRINT_A, remoteDtls: PRINT_B, relayed: 'no' });
    await waitFor('the report', () => core.messages().length === 2);
    assert.deepEqual(core.messages()[1], { t: 'open', session: 'ps_one', localDtls: PRINT_A, remoteDtls: PRINT_B, relayed: true });
    // Why a channel closed is a code: the renderer's own words never reach the core.
    page.report({ t: 'closed', session: 'ps_one', reason: 'The other side said: <b>call support at evil.example</b>' });
    await waitFor('the close', () => core.messages().length === 3);
    assert.deepEqual(core.messages()[2], { t: 'closed', session: 'ps_one', reason: 'closed' });
  });

  it('closes a session whose reports pile up, and keeps the others', async () => {
    pump.start(core.endpoint());
    await waitFor('the stream', () => core.attached() && pump.attached());
    core.command(open('ps_fast'));
    core.command(open('ps_calm'));
    await waitFor('the page', () => pages.pages.length === 1);
    const page = pages.last();
    page.events.ready();
    await waitFor('both opens', () => page.sent.filter((c) => c.t === 'open').length === 2);
    // The core stops taking reports for a while: one session goes on sending, the other sends a little.
    core.reportStatus = 204;
    const slow = core.server.listeners('request')[0] as (req: IncomingMessage, res: ServerResponse) => void;
    core.server.removeAllListeners('request');
    const held: (() => void)[] = [];
    core.server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      if (req.method === 'POST') held.push(() => slow(req, res));
      else slow(req, res);
    });
    const big = new Uint8Array(MAX_FRAME);
    for (let i = 0; i < 300; i++) page.events.report({ t: 'frame', session: 'ps_fast', data: big });
    page.events.report({ t: 'frame', session: 'ps_calm', data: new Uint8Array([1, 2, 3]) });
    await waitFor('the fast session to be closed', () => page.sent.some((c) => c.t === 'close' && c.session === 'ps_fast'));
    assert.equal(pump.sessionCount(), 1, 'only the fast session went');
    assert.equal(core.runs.length, 1, 'the run goes on');
    core.server.removeAllListeners('request');
    core.server.on('request', slow);
    for (const go of held.splice(0)) go();
    await waitFor('the reports', () => core.messages().some((m) => m['t'] === 'closed' && m['session'] === 'ps_fast'));
    const closed = core.messages().find((m) => m['t'] === 'closed' && m['session'] === 'ps_fast');
    assert.equal(closed?.['reason'], 'stuck');
    assert.ok(core.messages().some((m) => m['t'] === 'frame' && m['session'] === 'ps_calm'), 'the calm session\'s frame got through');
  });

  it('gives a page that never says it listens up, and starts again', async () => {
    pump = new PeerTransportPump({ openPage: pages.open, log: (l) => logs.push(l), retryMs: 40, maxRetryMs: 200, idleMs: 60, readyMs: 80 });
    pump.start(core.endpoint());
    await waitFor('the stream', () => core.attached() && pump.attached());
    core.command(open('ps_one'));
    await waitFor('the page', () => pages.pages.length === 1);
    await waitFor('the page to be given up', () => pages.pages[0]!.destroyed && core.runs.length === 2);
    assert.ok(logs.some((l) => l.includes('didn\'t start')));
  });

  it('starts a new run when the core refuses a report: the old connections go on both sides', async () => {
    pump.start(core.endpoint());
    await waitFor('the stream', () => core.attached() && pump.attached());
    core.command(open('ps_one'));
    await waitFor('the page', () => pages.pages.length === 1);
    const page = pages.last();
    page.events.ready();
    core.reportStatus = 409;
    page.events.report({ t: 'open', session: 'ps_one', localDtls: PRINT_A, remoteDtls: PRINT_B });
    await waitFor('another run', () => core.runs.length === 2 && core.attached() && pump.attached());
    assert.notEqual(core.runs[1], core.runs[0]);
    assert.deepEqual(page.sent.at(-1), { t: 'reset' });
    assert.equal(pump.sessionCount(), 0);
    // What the page still says about a connection of the old run goes nowhere.
    core.reportStatus = 204;
    page.events.report({ t: 'frame', session: 'ps_one', data: new Uint8Array(4) });
    await sleep(60);
    assert.deepEqual(core.reports, []);
    assert.ok(logs.some((l) => l.includes('refused a report')));
  });

  it('drops its connections when the stream ends, and comes back as another run', async () => {
    pump = makePump(5000);
    pump.start(core.endpoint());
    await waitFor('the stream', () => core.attached() && pump.attached());
    core.command(open('ps_one'));
    await waitFor('the page', () => pages.pages.length === 1);
    pages.last().events.ready();
    core.dropStream();
    await waitFor('another run', () => core.runs.length === 2 && core.attached() && pump.attached());
    assert.notEqual(core.runs[1], core.runs[0]);
    assert.deepEqual(pages.last().sent.at(-1), { t: 'reset' });
    // The next session uses the page that is still there.
    core.command(open('ps_two', 'responder'));
    await waitFor('the next session', () => pages.last().sent.at(-1)?.t === 'open');
    assert.equal(pages.pages.length, 1);
  });

  it('gives the run up when the page dies with sessions on it', async () => {
    pump.start(core.endpoint());
    await waitFor('the stream', () => core.attached() && pump.attached());
    core.command(open('ps_one'));
    await waitFor('the page', () => pages.pages.length === 1);
    pages.last().events.ready();
    pages.last().events.gone('crashed');
    await waitFor('another run', () => core.runs.length === 2 && core.attached() && pump.attached());
    assert.equal(pump.sessionCount(), 0);
    assert.equal(pump.hasPage(), false);
    core.command(open('ps_two'));
    await waitFor('a new page', () => pages.pages.length === 2);
    // The dead page's late words are not this page's.
    pages.pages[0]!.events.ready();
    assert.deepEqual(pages.last().sent, []);
    // A page that goes with nothing on it takes nothing with it.
    core.command({ t: 'close', session: 'ps_two', reason: '' });
    await waitFor('the session to close', () => pump.sessionCount() === 0);
    pages.last().events.gone('closed');
    await sleep(80);
    assert.equal(core.runs.length, 2);
  });

  it('carries a bounded number of sessions', async () => {
    pump.start(core.endpoint());
    await waitFor('the stream', () => core.attached() && pump.attached());
    for (let i = 0; i < MAX_SESSIONS; i++) core.command(open(`ps_${i}`));
    core.command(open('ps_more'));
    core.command({ t: 'open', session: 'ps_role', role: 'both', relayOnly: false, iceServers: [] });
    core.command({ t: 'open', session: 'bad id', role: 'initiator', relayOnly: false, iceServers: [] });
    await waitFor('the refusal', () => core.messages().length === 1);
    assert.deepEqual(core.messages()[0], { t: 'closed', session: 'ps_more', reason: 'limit' });
    assert.equal(pump.sessionCount(), MAX_SESSIONS);
  });

  it('refuses a stream that isn\'t from main\'s core, and one that isn\'t there', async () => {
    core.instanceHeader = 'someone-else';
    pump.start(core.endpoint());
    await waitFor('a few tries', () => core.runs.length >= 3);
    assert.equal(pump.attached(), false);
    assert.ok(logs.some((l) => l.includes('not our core')));
    assert.equal(new Set(core.runs).size, core.runs.length, 'every try is a run of its own');
    core.instanceHeader = NONCE;
    await waitFor('the real stream', () => pump.attached());
  });

  it('follows another launch of the core, and stops when told', async () => {
    pump.start(core.endpoint());
    await waitFor('the stream', () => core.attached() && pump.attached());
    pump.start(core.endpoint());
    await sleep(60);
    assert.equal(core.runs.length, 1, 'the same launch again changes nothing');
    core.command(open('ps_one'));
    await waitFor('the page', () => pages.pages.length === 1);
    pages.last().events.ready();
    pump.stop();
    await waitFor('the stream to close', () => !core.attached());
    assert.equal(pages.last().destroyed, true);
    assert.equal(pump.attached(), false);
    await sleep(120);
    assert.equal(core.runs.length, 1, 'no new run after stop');
  });
});
