import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { MAX_REMOTE_CANDIDATES, SEND_HIGH_WATER, TransportPeers, type RtcCandidateLike, type RtcCertificateLike,
  type RtcChannelLike, type RtcConfigurationLike, type RtcConnectionLike, type RtcRuntime } from '../src/transport/peers.ts';
import { FINGERPRINT, MAX_FRAME, MAX_SESSIONS, type TransportCommand, type TransportReport } from '../src/transport/protocol.ts';
import { sleep, waitFor } from './helpers.ts';

// ── A fake WebRTC stack: two connections find each other by the id in their descriptions ─────────────────────────

const sha256 = (data: Uint8Array): Buffer => createHash('sha256').update(data).digest();
const colons = (digest: Buffer): string => [...digest].map((b) => b.toString(16).padStart(2, '0')).join(':');

class FakeCertificate implements RtcCertificateLike {
  readonly der = new Uint8Array(randomBytes(96));
  /** Lower case, as the browser gives it. */
  readonly print = colons(sha256(this.der));
  getFingerprints(): { algorithm: string; value: string }[] {
    return [{ algorithm: 'sha-256', value: this.print }];
  }
}

class FakeChannel implements RtcChannelLike {
  binaryType = 'blob';
  readyState = 'connecting';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onbufferedamountlow: (() => void) | null = null;
  other: FakeChannel | null = null;
  readonly sent: Uint8Array[] = [];

  send(data: Uint8Array): void {
    if (this.readyState !== 'open') throw new Error('InvalidStateError');
    const copy = new Uint8Array(data);
    this.sent.push(copy);
    const other = this.other;
    setImmediate(() => other?.onmessage?.({ data: copy.buffer }));
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    const other = this.other;
    setImmediate(() => {
      if (other && other.readyState !== 'closed') {
        other.readyState = 'closed';
        other.onclose?.();
      }
    });
  }
}

class FakeConnection implements RtcConnectionLike {
  connectionState = 'new';
  sctp: RtcConnectionLike['sctp'] = null;
  readonly ice = new EventTarget();
  onicecandidate: ((event: { candidate: RtcCandidateLike | null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((event: unknown) => void) | null = null;
  readonly id: string;
  readonly certificate: FakeCertificate;
  channel: FakeChannel | null = null;
  remote: FakeConnection | null = null;
  candidates = 0;
  remoteDescriptions = 0;
  connected = false;
  private readonly net: FakeNet;
  readonly configuration: RtcConfigurationLike;

  constructor(net: FakeNet, configuration: RtcConfigurationLike) {
    this.net = net;
    this.configuration = configuration;
    this.id = `c${net.connections.size + 1}`;
    this.certificate = configuration.certificates[0] as FakeCertificate;
    net.connections.set(this.id, this);
  }

  createDataChannel(label: string, init: { negotiated: boolean; id: number; ordered: boolean }): RtcChannelLike {
    assert.deepEqual({ label, ...init }, { label: 'gsp', negotiated: true, id: 0, ordered: true });
    this.channel = new FakeChannel();
    return this.channel;
  }

  sdp(): string {
    return `v=0\r\no=- ${this.id} 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n`
      + `m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\n`
      + `a=fingerprint:sha-256 ${this.certificate.print.toUpperCase()}\r\na=setup:actpass\r\na=mid:0\r\n`;
  }

  createOffer(): Promise<{ sdp?: string }> {
    return Promise.resolve({ sdp: this.sdp() });
  }

  createAnswer(): Promise<{ sdp?: string }> {
    return Promise.resolve({ sdp: this.sdp() });
  }

  setLocalDescription(): Promise<void> {
    const n = Number(this.id.slice(1)) % 250 + 1;
    setImmediate(() => this.onicecandidate?.({ candidate: { candidate: `candidate:1 1 udp 2122260223 192.168.7.${n} 9 typ host`,
      sdpMid: '0', sdpMLineIndex: 0 } }));
    setImmediate(() => this.onicecandidate?.({ candidate: null }));
    return Promise.resolve();
  }

  setRemoteDescription(description: { type: 'offer' | 'answer'; sdp: string }): Promise<void> {
    this.remoteDescriptions++;
    const id = /^o=- (\S+)/m.exec(description.sdp)?.[1] ?? '';
    this.remote = this.net.connections.get(id) ?? null;
    this.net.maybeConnect(this);
    return Promise.resolve();
  }

  addIceCandidate(): Promise<void> {
    this.candidates++;
    this.net.maybeConnect(this);
    return Promise.resolve();
  }

  /** Statistics as the browser gives them: the transport names the pair in use, the pair its two candidates. */
  getStats(): Promise<{ forEach(callback: (stat: Record<string, unknown>) => void): void }> {
    if (this.net.silentStats) return Promise.reject(new Error('no statistics'));
    const stats: Record<string, unknown>[] = [
      { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' },
      { id: 'P0', type: 'candidate-pair', state: 'failed', nominated: false, localCandidateId: 'L0', remoteCandidateId: 'R1' },
      { id: 'P1', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'L1', remoteCandidateId: 'R1' },
      { id: 'L0', type: 'local-candidate', candidateType: 'relay' },
      { id: 'L1', type: 'local-candidate', candidateType: this.net.localType },
      { id: 'R1', type: 'remote-candidate', candidateType: this.net.remoteType },
    ];
    if (this.net.ambiguousStats) {
      stats.shift();
      stats.push({ id: 'P2', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'L0', remoteCandidateId: 'R1' });
    }
    return Promise.resolve({ forEach: (callback) => stats.forEach(callback) });
  }

  close(): void {
    this.connectionState = 'closed';
    this.channel?.close();
  }
}

class FakeNet {
  /** The candidates of the pair in use, as the stack's statistics name them. */
  localType = 'host';
  remoteType = 'srflx';
  silentStats = false;
  ambiguousStats = false;
  readonly connections = new Map<string, FakeConnection>();
  /** Stacks that can't show the other end's certificate, nor their own certificate's fingerprints. */
  bare = false;
  /** When set, the digest of a certificate waits for `release`. */
  hold: Promise<void> | null = null;

  runtime(): RtcRuntime {
    return {
      certificate: () => {
        const certificate = new FakeCertificate();
        if (this.bare) (certificate as { getFingerprints?: unknown }).getFingerprints = undefined;
        return Promise.resolve(certificate);
      },
      connection: (configuration) => new FakeConnection(this, configuration),
      sha256: async (data) => {
        if (this.hold) await this.hold;
        const digest = sha256(new Uint8Array(data));
        return digest.buffer.slice(digest.byteOffset, digest.byteOffset + digest.byteLength) as ArrayBuffer;
      },
    };
  }

  maybeConnect(a: FakeConnection): void {
    const b = a.remote;
    if (!b || b.remote !== a || a.connected || a.candidates === 0 || b.candidates === 0 || !a.channel || !b.channel) return;
    a.connected = b.connected = true;
    for (const [one, two] of [[a, b], [b, a]] as const) {
      one.connectionState = 'connected';
      if (!this.bare) {
        const der = two.certificate.der;
        one.sctp = { transport: { getRemoteCertificates: () => [der.buffer.slice(der.byteOffset, der.byteOffset + der.byteLength) as ArrayBuffer], iceTransport: one.ice } };
      }
      const channel = one.channel as FakeChannel;
      channel.other = two.channel;
      channel.readyState = 'open';
      setImmediate(() => channel.onopen?.());
    }
  }
}

/** Two transports and what relays their signals, as the two cores and the Team Service do. */
class Pair {
  readonly net = new FakeNet();
  readonly reportsA: TransportReport[] = [];
  readonly reportsB: TransportReport[] = [];
  readonly a: TransportPeers;
  readonly b: TransportPeers;
  /** Signals are relayed while this is set. */
  relay = true;

  constructor() {
    this.a = new TransportPeers(this.net.runtime(), (r) => this.reported(this.reportsA, r, () => this.b));
    this.b = new TransportPeers(this.net.runtime(), (r) => this.reported(this.reportsB, r, () => this.a));
  }

  private reported(into: TransportReport[], report: TransportReport, other: () => TransportPeers): void {
    into.push(report);
    if (report.t === 'signal' && this.relay) {
      setImmediate(() => other().command({ t: 'signal', session: report.session, payload: report.payload }));
    }
  }

  open(session: string, relayOnly = false): void {
    const iceServers = [{ urls: ['turn:turn.gaterook.example:3478?transport=udp'], username: 'u', credential: 'c' }];
    this.a.command({ t: 'open', session, role: 'initiator', relayOnly, iceServers });
    this.b.command({ t: 'open', session, role: 'responder', relayOnly, iceServers });
  }

  async opened(session: string): Promise<{ a: Extract<TransportReport, { t: 'open' }>; b: Extract<TransportReport, { t: 'open' }> }> {
    const find = (reports: TransportReport[]) => reports.find((r) => r.t === 'open' && r.session === session) as
      Extract<TransportReport, { t: 'open' }> | undefined;
    await waitFor('both channels', () => find(this.reportsA) && find(this.reportsB));
    return { a: find(this.reportsA)!, b: find(this.reportsB)! };
  }
}

const frames = (reports: TransportReport[], session: string): string[] => reports
  .filter((r): r is Extract<TransportReport, { t: 'frame' }> => r.t === 'frame' && r.session === session)
  .map((r) => Buffer.from(r.data).toString('utf8'));
const frame = (session: string, text: string): TransportCommand => ({ t: 'frame', session, data: new Uint8Array(Buffer.from(text)) });

describe('the transport renderer\'s connections', () => {
  it('opens a channel, says both ends\' DTLS fingerprints, and carries frames in order', async () => {
    const p = new Pair();
    p.open('ps_one');
    const { a, b } = await p.opened('ps_one');
    // What one side calls its own certificate is what the other saw at the far end: GSP/1 binds exactly that.
    assert.match(a.localDtls, FINGERPRINT);
    assert.match(b.localDtls, FINGERPRINT);
    assert.equal(a.localDtls, b.remoteDtls);
    assert.equal(b.localDtls, a.remoteDtls);
    assert.notEqual(a.localDtls, b.localDtls, 'each side has a certificate of its own');
    const [first, second] = [...p.net.connections.values()];
    assert.equal(first!.configuration.iceTransportPolicy, 'all');
    assert.deepEqual(first!.configuration.iceServers, [{ urls: ['turn:turn.gaterook.example:3478?transport=udp'],
      username: 'u', credential: 'c' }]);
    assert.equal(first!.configuration.certificates.length, 1);
    assert.equal(second!.channel!.binaryType, 'arraybuffer');

    for (const text of ['one', 'two', 'three']) p.a.command(frame('ps_one', text));
    p.b.command(frame('ps_one', 'back'));
    await waitFor('the frames', () => frames(p.reportsB, 'ps_one').length === 3 && frames(p.reportsA, 'ps_one').length === 1);
    assert.deepEqual(frames(p.reportsB, 'ps_one'), ['one', 'two', 'three']);
    assert.deepEqual(frames(p.reportsA, 'ps_one'), ['back']);
    // The signals are an offer, an answer and candidates: text and whole numbers, nothing else.
    const signals = [...p.reportsA, ...p.reportsB].filter((r) => r.t === 'signal').map((r) => (r as { payload: { kind: string } }).payload.kind);
    assert.deepEqual([...new Set(signals)].sort(), ['answer', 'candidate', 'offer']);

    // The core closes its side: the other end hears it, this one says nothing more.
    const before = p.reportsA.length;
    p.a.command({ t: 'close', session: 'ps_one' });
    await waitFor('the other side to hear it', () => p.reportsB.some((r) => r.t === 'closed' && r.session === 'ps_one'));
    assert.equal(p.reportsA.length, before);
    assert.equal(p.a.size(), 0);
    assert.equal(p.b.size(), 0);
  });

  it('says whether the path in use goes through a relay, and assumes so when the stack doesn\'t say', async () => {
    const direct = new Pair();
    direct.open('ps_direct');
    assert.equal((await direct.opened('ps_direct')).a.relayed, false);
    assert.equal((await direct.opened('ps_direct')).a.path, 'direct');
    direct.net.remoteType = 'relay';
    for (const pc of direct.net.connections.values()) pc.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
    await waitFor('the new selected pair', () => direct.reportsA.some(r => r.t === 'open' && r.path === 'relay'));

    const far = new Pair();
    far.net.remoteType = 'relay';
    far.open('ps_far');
    assert.equal((await far.opened('ps_far')).a.relayed, true, 'the other end\'s relay runs out just the same');

    const near = new Pair();
    near.net.localType = 'relay';
    near.open('ps_near');
    assert.equal((await near.opened('ps_near')).b.relayed, true);

    const ambiguous = new Pair();
    ambiguous.net.ambiguousStats = true;
    ambiguous.open('ps_ambiguous');
    assert.equal((await ambiguous.opened('ps_ambiguous')).a.path, 'unknown');

    const silent = new Pair();
    silent.net.silentStats = true;
    silent.open('ps_silent');
    assert.equal((await silent.opened('ps_silent')).a.relayed, true);
    assert.equal((await silent.opened('ps_silent')).a.path, 'unknown');
  });

  it('uses only relayed paths when told to', async () => {
    const p = new Pair();
    p.open('ps_relay', true);
    await p.opened('ps_relay');
    for (const c of p.net.connections.values()) assert.equal(c.configuration.iceTransportPolicy, 'relay');
  });

  it('reads the fingerprints from the descriptions when the stack shows no certificates', async () => {
    const p = new Pair();
    p.net.bare = true;
    p.open('ps_bare');
    const { a, b } = await p.opened('ps_bare');
    assert.match(a.localDtls, FINGERPRINT);
    assert.equal(a.localDtls, b.remoteDtls);
    assert.equal(b.localDtls, a.remoteDtls);
  });

  it('reports what arrived early after the channel itself', async () => {
    const p = new Pair();
    let release: () => void = () => undefined;
    p.net.hold = new Promise<void>((r) => (release = r));
    p.open('ps_early');
    await waitFor('the channels of the stack', () => [...p.net.connections.values()].filter((c) => c.channel?.readyState === 'open').length === 2);
    await sleep(20);
    assert.equal(p.reportsA.some((r) => r.t === 'open'), false, 'not before the certificate was read');
    // The other end's stack delivers a message while this side still reads the certificate.
    const [, responder] = [...p.net.connections.values()];
    responder!.channel!.send(new Uint8Array(Buffer.from('early')));
    await sleep(20);
    assert.deepEqual(frames(p.reportsA, 'ps_early'), []);
    release();
    p.net.hold = null;
    await waitFor('the early frame', () => frames(p.reportsA, 'ps_early').length === 1);
    const kinds = p.reportsA.filter((r) => r.t === 'open' || r.t === 'frame').map((r) => r.t);
    assert.deepEqual(kinds, ['open', 'frame']);
  });

  it('holds frames back while the channel is full, then sends them in order', async () => {
    const p = new Pair();
    p.open('ps_full');
    await p.opened('ps_full');
    const [initiator] = [...p.net.connections.values()];
    const channel = initiator!.channel!;
    channel.bufferedAmount = SEND_HIGH_WATER + 1;
    for (const text of ['1', '2', '3']) p.a.command(frame('ps_full', text));
    await sleep(20);
    assert.equal(channel.sent.length, 0);
    channel.bufferedAmount = 0;
    channel.onbufferedamountlow?.();
    assert.deepEqual(channel.sent.map((d) => Buffer.from(d).toString()), ['1', '2', '3']);
    // A frame larger than a session message never leaves, nor one before the channel is open.
    p.a.command({ t: 'frame', session: 'ps_full', data: new Uint8Array(MAX_FRAME + 1) });
    assert.equal(channel.sent.length, 3);
  });

  it('ends a channel whose other end sends something that is no session message', async () => {
    const p = new Pair();
    p.open('ps_text');
    await p.opened('ps_text');
    const [initiator] = [...p.net.connections.values()];
    initiator!.channel!.onmessage?.({ data: 'some text' });
    const closed = await waitFor('the end', () => p.reportsA.find((r) => r.t === 'closed'));
    assert.equal((closed as { reason: string }).reason, 'protocol');
    assert.equal(p.a.size(), 0);

    const q = new Pair();
    q.open('ps_big');
    await q.opened('ps_big');
    const [first] = [...q.net.connections.values()];
    first!.channel!.onmessage?.({ data: new ArrayBuffer(MAX_FRAME + 1) });
    await waitFor('the end', () => q.reportsA.find((r) => r.t === 'closed'));
  });

  it('refuses a description that brings media, and one that is too long', async () => {
    const p = new Pair();
    p.relay = false;
    p.b.command({ t: 'open', session: 'ps_media', role: 'responder', relayOnly: false, iceServers: [] });
    p.b.command({ t: 'signal', session: 'ps_media', payload: { kind: 'offer',
      sdp: 'v=0\r\no=- c9 2 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' } });
    const closed = await waitFor('the refusal', () => p.reportsB.find((r) => r.t === 'closed'));
    assert.equal((closed as { reason: string }).reason, 'failed', 'a code: what the stack said stays here');
    assert.equal([...p.net.connections.values()][0]!.remoteDescriptions, 0);

    p.b.command({ t: 'open', session: 'ps_long', role: 'responder', relayOnly: false, iceServers: [] });
    p.b.command({ t: 'signal', session: 'ps_long', payload: { kind: 'offer', sdp: `v=0\r\n${'a=x\r\n'.repeat(4000)}` } });
    await sleep(30);
    assert.equal(p.reportsB.filter((r) => r.t === 'signal').length, 0, 'a description over the limit is no signal at all');
  });

  it('takes one answer as the initiator and one offer as the responder, and a bounded number of candidates', async () => {
    const p = new Pair();
    p.open('ps_roles');
    await p.opened('ps_roles');
    const [initiator, responder] = [...p.net.connections.values()];
    const sdp = initiator!.sdp();
    p.a.command({ t: 'signal', session: 'ps_roles', payload: { kind: 'offer', sdp } });
    p.a.command({ t: 'signal', session: 'ps_roles', payload: { kind: 'answer', sdp } });
    p.b.command({ t: 'signal', session: 'ps_roles', payload: { kind: 'answer', sdp } });
    p.b.command({ t: 'signal', session: 'ps_roles', payload: { kind: 'offer', sdp } });
    for (let i = 0; i < MAX_REMOTE_CANDIDATES + 20; i++) {
      p.a.command({ t: 'signal', session: 'ps_roles', payload: { kind: 'candidate', candidate: `candidate:${i} 1 udp 1 10.0.0.${i % 250} 9 typ host`,
        mid: '0', index: 0 } });
    }
    await sleep(50);
    assert.equal(initiator!.remoteDescriptions, 1);
    assert.equal(responder!.remoteDescriptions, 1);
    assert.equal(initiator!.candidates, MAX_REMOTE_CANDIDATES);
    assert.equal(p.reportsA.some((r) => r.t === 'closed'), false);
  });

  it('carries a bounded number of sessions, and drops them all on reset', async () => {
    const p = new Pair();
    p.relay = false;
    for (let i = 0; i < MAX_SESSIONS; i++) {
      p.a.command({ t: 'open', session: `ps_${i}`, role: 'responder', relayOnly: false, iceServers: [] });
    }
    p.a.command({ t: 'open', session: 'ps_more', role: 'responder', relayOnly: false, iceServers: [] });
    assert.equal(p.a.size(), MAX_SESSIONS);
    assert.deepEqual(p.reportsA.filter((r) => r.t === 'closed').map((r) => (r as { session: string }).session), ['ps_more']);
    await sleep(20);
    const before = p.reportsA.length;
    p.a.command({ t: 'reset' });
    assert.equal(p.a.size(), 0);
    await sleep(20);
    assert.equal(p.reportsA.length, before, 'a reset is the core\'s doing: nothing is reported back');
    for (const c of p.net.connections.values()) assert.equal(c.connectionState, 'closed');
  });

  it('probes: opens the sockets of a session\'s start for a moment, connects to nobody, and says what it found', async () => {
    const net = new FakeNet();
    const reports: TransportReport[] = [];
    const peers = new TransportPeers(net.runtime(), (r) => reports.push(r), 30);
    peers.command({ t: 'probe' });
    peers.command({ t: 'probe' });
    await waitFor('the probe', () => reports.length > 0);
    await sleep(60);
    assert.deepEqual(reports, [{ t: 'probed', candidates: 1 }], 'one probe at a time');
    const [connection] = [...net.connections.values()];
    assert.equal(net.connections.size, 1);
    assert.deepEqual(connection!.configuration.iceServers, [], 'no server is asked, nothing leaves the computer');
    assert.equal(connection!.connectionState, 'closed');
    assert.equal(connection!.remoteDescriptions, 0);
    assert.equal(peers.size(), 0, 'a probe is no session');
  });

  it('takes no candidate this computer may not try, inline or trickled, and no channel the other side opens', async () => {
    const p = new Pair();
    p.relay = false;
    p.b.command({ t: 'open', session: 'ps_inline', role: 'responder', relayOnly: false, iceServers: [] });
    const offer = (candidate: string) => 'v=0\r\no=- c9 2 IN IP4 127.0.0.1\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'
      + `a=${candidate}\r\n`;
    p.b.command({ t: 'signal', session: 'ps_inline', payload: { kind: 'offer', sdp: offer('candidate:1 1 tcp 2122260223 10.0.0.9 22 typ host tcptype passive') } });
    const refused = await waitFor('the refusal', () => p.reportsB.find((r) => r.t === 'closed'));
    assert.equal((refused as { reason: string }).reason, 'failed');
    assert.equal([...p.net.connections.values()][0]!.remoteDescriptions, 0, 'never handed to the stack');

    const q = new Pair();
    q.open('ps_extra');
    await q.opened('ps_extra');
    const [initiator] = [...q.net.connections.values()];
    initiator!.ondatachannel?.({ channel: {} });
    const ended = await waitFor('the end', () => q.reportsA.find((r) => r.t === 'closed'));
    assert.equal((ended as { reason: string }).reason, 'protocol');
  });

  it('drops whatever is no command', () => {
    const p = new Pair();
    for (const junk of [null, 1, 'open', {}, { t: 'open' }, { t: 'open', session: 'bad id!' }, { t: 'open', session: 'ps_x', role: 'both' },
      { t: 'frame', session: 'ps_unknown', data: new Uint8Array(1) }, { t: 'signal', session: 'ps_unknown', payload: {} }]) {
      p.a.command(junk);
    }
    assert.equal(p.a.size(), 0);
    assert.deepEqual(p.reportsA, []);
  });
});
