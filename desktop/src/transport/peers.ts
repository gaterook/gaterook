// The WebRTC connections of team sessions, as the hidden transport renderer runs them (docs/teams.md §10). One
// peer connection with one data channel per rendezvous: the initiator offers, the responder answers, candidates
// trickle through the Team Service. What crosses a channel is sealed by the core (GSP/1) before it gets here, and the
// channel's DTLS fingerprints go back to the core, which binds them into the handshake: a channel that ends at
// somebody in the middle fails there, whatever the signaling said.
//
// No DOM is touched here: the WebRTC stack comes in as `RtcRuntime`, so the unit tests run this file with a fake one.
import { FINGERPRINT, iceServers, MAX_FRAME, MAX_INLINE_CANDIDATES, MAX_SDP, MAX_SESSIONS, SESSION_ID, signalPayload,
  usableCandidate, type CloseCode, type IceServer, type PeerPath, type SignalPayload, type TransportReport } from './protocol.ts';

/** Candidates of the other side taken per session: a path is found with a handful. */
export const MAX_REMOTE_CANDIDATES = 64;
/** Frames wait here instead of in the channel above this many buffered bytes. */
export const SEND_HIGH_WATER = 4 * 1024 * 1024;
export const SEND_LOW_WATER = 1024 * 1024;
/** A channel whose waiting frames pass this is given up as stuck. */
export const MAX_QUEUED = 32 * 1024 * 1024;
/** Frames kept while the channel's fingerprints are being read. */
const MAX_EARLY = 64;
/** How long a probe keeps its sockets open, so the operating system has the time to ask about them. */
export const PROBE_HOLD_MS = 1500;

export interface RtcCertificateLike {
  getFingerprints?(): { algorithm?: string; value?: string }[];
}

export interface RtcChannelLike {
  binaryType: string;
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onbufferedamountlow: (() => void) | null;
  send(data: Uint8Array): void;
  close(): void;
}

export interface RtcCandidateLike {
  readonly candidate: string;
  readonly sdpMid: string | null;
  readonly sdpMLineIndex: number | null;
}

export interface RtcConnectionLike {
  readonly connectionState: string;
  /** The SCTP transport of the data channel, once there is one: its DTLS transport shows the other end's certificate. */
  readonly sctp: { readonly transport: { getRemoteCertificates(): ArrayBuffer[];
    readonly iceTransport?: { addEventListener(type: 'selectedcandidatepairchange', listener: () => void): void } } } | null;
  onicecandidate: ((event: { candidate: RtcCandidateLike | null }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  /** The other side opened a channel of its own: this app's sessions have exactly the one both sides make. */
  ondatachannel: ((event: unknown) => void) | null;
  createDataChannel(label: string, init: { negotiated: boolean; id: number; ordered: boolean }): RtcChannelLike;
  createOffer(): Promise<{ sdp?: string }>;
  createAnswer(): Promise<{ sdp?: string }>;
  setLocalDescription(description: { type: 'offer' | 'answer'; sdp: string }): Promise<void>;
  setRemoteDescription(description: { type: 'offer' | 'answer'; sdp: string }): Promise<void>;
  addIceCandidate(candidate: { candidate: string; sdpMid?: string; sdpMLineIndex?: number }): Promise<void>;
  /** The stack's statistics: the candidate pair in use says whether the path goes through a relay. */
  getStats?(): Promise<{ forEach(callback: (stat: Record<string, unknown>) => void): void }>;
  close(): void;
}

export interface RtcConfigurationLike {
  readonly iceServers: IceServer[];
  readonly iceTransportPolicy: 'all' | 'relay';
  readonly certificates: RtcCertificateLike[];
  readonly bundlePolicy: 'max-bundle';
}

/** The browser's WebRTC stack, or a fake one. */
export interface RtcRuntime {
  /** A fresh DTLS certificate: each session gets its own, so two sessions can't be told to be one computer by it. */
  certificate(): Promise<RtcCertificateLike>;
  connection(configuration: RtcConfigurationLike): RtcConnectionLike;
  sha256(data: ArrayBuffer): Promise<ArrayBuffer>;
}

interface Peer {
  readonly session: string;
  readonly initiator: boolean;
  /** One step of this session at a time, in the order they came. */
  chain: Promise<void>;
  pc: RtcConnectionLike | null;
  dc: RtcChannelLike | null;
  certificate: RtcCertificateLike | null;
  localSdp: string | null;
  remoteSdp: string | null;
  /** Candidates of the other side that came before its description. */
  waiting: Extract<SignalPayload, { kind: 'candidate' }>[];
  candidates: number;
  /** Frames for the other side that the channel can't take yet. */
  outbox: Uint8Array[];
  queued: number;
  /** Frames of the other side that came before `open` was reported. */
  early: Uint8Array[];
  opened: boolean;
  done: boolean;
}

export class TransportPeers {
  private readonly runtime: RtcRuntime;
  private readonly post: (report: TransportReport) => void;
  private readonly peers = new Map<string, Peer>();
  private readonly probeHoldMs: number;
  private probing = false;

  constructor(runtime: RtcRuntime, post: (report: TransportReport) => void, probeHoldMs = PROBE_HOLD_MS) {
    this.runtime = runtime;
    this.post = post;
    this.probeHoldMs = probeHoldMs;
  }

  /** How many sessions have a connection here now. */
  size(): number {
    return this.peers.size;
  }

  /** One command of main. Anything that isn't one is dropped. */
  command(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const c = raw as Record<string, unknown>;
    if (c['t'] === 'reset') {
      for (const peer of [...this.peers.values()]) this.end(peer, 'closed', false);
      return;
    }
    if (c['t'] === 'probe') {
      void this.probe();
      return;
    }
    const session = c['session'];
    if (typeof session !== 'string' || !SESSION_ID.test(session)) return;
    if (c['t'] === 'open') {
      if (c['role'] === 'initiator' || c['role'] === 'responder') {
        this.open(session, c['role'] === 'initiator', c['relayOnly'] === true, iceServers(c['iceServers']));
      }
      return;
    }
    const peer = this.peers.get(session);
    if (!peer) return;
    switch (c['t']) {
      case 'signal': {
        const payload = signalPayload(c['payload']);
        if (payload) this.run(peer, () => this.signal(peer, payload));
        break;
      }
      case 'frame':
        this.send(peer, c['data']);
        break;
      case 'close':
        this.end(peer, 'closed', false);
        break;
      default:
        break;
    }
  }

  /**
   * Opens the sockets a session would open at its start, with no servers and nobody to connect to, holds them for a
   * moment and closes them. Nothing leaves the computer; the operating system gets its occasion to ask whether this
   * program may accept incoming connections.
   */
  private async probe(): Promise<void> {
    if (this.probing) return;
    this.probing = true;
    let pc: RtcConnectionLike | null = null;
    let candidates = 0;
    try {
      const certificate = await this.runtime.certificate();
      pc = this.runtime.connection({ iceServers: [], iceTransportPolicy: 'all', certificates: [certificate],
        bundlePolicy: 'max-bundle' });
      pc.onicecandidate = (event) => {
        if (event.candidate) candidates++;
      };
      pc.createDataChannel('gsp', { negotiated: true, id: 0, ordered: true });
      await pc.setLocalDescription({ type: 'offer', sdp: dataOnly((await pc.createOffer()).sdp, false) });
      await new Promise<void>((resolve) => setTimeout(resolve, this.probeHoldMs));
    } catch {
      // No stack to gather with: the answer below says that nothing was found.
    } finally {
      if (pc) {
        pc.onicecandidate = null;
        try {
          pc.close();
        } catch {
          // Closed already.
        }
      }
      this.probing = false;
      this.post({ t: 'probed', candidates });
    }
  }

  // ── Setting a connection up ─────────────────────────────────────────────────────────────────────────────────

  private open(session: string, initiator: boolean, relayOnly: boolean, servers: IceServer[]): void {
    if (this.peers.has(session)) return;
    if (this.peers.size >= MAX_SESSIONS) {
      this.post({ t: 'closed', session, reason: 'limit' });
      return;
    }
    const peer: Peer = {
      session, initiator, chain: Promise.resolve(), pc: null, dc: null, certificate: null, localSdp: null, remoteSdp: null,
      waiting: [], candidates: 0, outbox: [], queued: 0, early: [], opened: false, done: false,
    };
    this.peers.set(session, peer);
    this.run(peer, async () => {
      const certificate = await this.runtime.certificate();
      if (peer.done) return;
      const pc = this.runtime.connection({ iceServers: servers, iceTransportPolicy: relayOnly ? 'relay' : 'all',
        certificates: [certificate], bundlePolicy: 'max-bundle' });
      peer.certificate = certificate;
      peer.pc = pc;
      // Both sides make the channel themselves: nothing the other side says adds a channel.
      const dc = pc.createDataChannel('gsp', { negotiated: true, id: 0, ordered: true });
      dc.binaryType = 'arraybuffer';
      dc.bufferedAmountLowThreshold = SEND_LOW_WATER;
      peer.dc = dc;
      pc.onicecandidate = (event) => {
        const c = event.candidate;
        if (!c || !c.candidate || c.candidate.length > 1000) return;
        this.say(peer, { t: 'signal', session, payload: { kind: 'candidate', candidate: c.candidate,
          ...(c.sdpMid === null ? {} : { mid: c.sdpMid }), ...(c.sdpMLineIndex === null ? {} : { index: c.sdpMLineIndex }) } });
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.end(peer, 'lost', true);
      };
      // Nothing the other side says adds a channel: one that tries is no peer of this app.
      pc.ondatachannel = () => this.end(peer, 'protocol', true);
      dc.onopen = () => this.run(peer, () => this.opened(peer));
      dc.onmessage = (event) => this.received(peer, event.data);
      dc.onclose = () => this.end(peer, 'closed', true);
      dc.onerror = () => this.end(peer, 'lost', true);
      dc.onbufferedamountlow = () => this.drain(peer);
      if (initiator) {
        const sdp = dataOnly((await pc.createOffer()).sdp, false);
        await pc.setLocalDescription({ type: 'offer', sdp });
        peer.localSdp = sdp;
        this.say(peer, { t: 'signal', session, payload: { kind: 'offer', sdp } });
      }
    });
  }

  private async signal(peer: Peer, payload: SignalPayload): Promise<void> {
    const pc = peer.pc;
    if (!pc) return;
    if (payload.kind === 'candidate') {
      if (++peer.candidates > MAX_REMOTE_CANDIDATES) return;
      if (peer.remoteSdp === null) peer.waiting.push(payload);
      else await addCandidate(pc, payload);
      return;
    }
    // The initiator takes one answer, the responder one offer; anything else is somebody's mistake.
    if ((payload.kind === 'offer') === peer.initiator || peer.remoteSdp !== null) return;
    const sdp = dataOnly(payload.sdp, true);
    await pc.setRemoteDescription({ type: payload.kind, sdp });
    peer.remoteSdp = sdp;
    if (!peer.initiator) {
      const mine = dataOnly((await pc.createAnswer()).sdp, false);
      await pc.setLocalDescription({ type: 'answer', sdp: mine });
      peer.localSdp = mine;
      this.say(peer, { t: 'signal', session: peer.session, payload: { kind: 'answer', sdp: mine } });
    }
    for (const candidate of peer.waiting.splice(0)) await addCandidate(pc, candidate);
  }

  /** The channel is open: both ends' DTLS fingerprints go to the core, then whatever arrived meanwhile. */
  private async opened(peer: Peer): Promise<void> {
    if (peer.opened || !peer.pc) return;
    const local = certificateFingerprint(peer.certificate) ?? sdpFingerprint(peer.localSdp);
    const remote = await this.remoteFingerprint(peer.pc) ?? sdpFingerprint(peer.remoteSdp);
    if (!local || !remote) throw new Error('the channel\'s certificates can\'t be read');
    const pc = peer.pc;
    let lastPath: PeerPath | null = null;
    const reportPath = async () => {
      const path = await selectedPath(pc);
      if (peer.done || path === lastPath) return;
      lastPath = path;
      this.say(peer, { t: 'open', session: peer.session, localDtls: local, remoteDtls: remote, relayed: path !== 'direct', path });
    };
    pc.sctp?.transport.iceTransport?.addEventListener('selectedcandidatepairchange', () => this.run(peer, reportPath));
    await reportPath();
    if (peer.done) return;
    peer.opened = true;
    for (const data of peer.early.splice(0)) this.say(peer, { t: 'frame', session: peer.session, data });
  }

  /** The certificate the other end showed in the DTLS handshake, as the stack reports it. */
  private async remoteFingerprint(pc: RtcConnectionLike): Promise<string | null> {
    let der: ArrayBuffer | undefined;
    try {
      der = pc.sctp?.transport.getRemoteCertificates()[0];
    } catch {
      return null;
    }
    if (!der || der.byteLength === 0) return null;
    const text = `sha-256 ${hex(new Uint8Array(await this.runtime.sha256(der)))}`;
    return FINGERPRINT.test(text) ? text : null;
  }

  // ── Frames ──────────────────────────────────────────────────────────────────────────────────────────────────

  private received(peer: Peer, data: unknown): void {
    if (peer.done) return;
    const frame = bytes(data);
    if (!frame || frame.byteLength === 0 || frame.byteLength > MAX_FRAME) {
      this.end(peer, 'protocol', true);
      return;
    }
    if (peer.opened) this.say(peer, { t: 'frame', session: peer.session, data: frame });
    else if (peer.early.length < MAX_EARLY) peer.early.push(frame);
    else this.end(peer, 'protocol', true);
  }

  private send(peer: Peer, data: unknown): void {
    const frame = bytes(data);
    if (!frame || frame.byteLength === 0 || frame.byteLength > MAX_FRAME || !peer.opened) return;
    peer.outbox.push(frame);
    peer.queued += frame.byteLength;
    if (peer.queued > MAX_QUEUED) {
      this.end(peer, 'stuck', true);
      return;
    }
    this.drain(peer);
  }

  private drain(peer: Peer): void {
    const dc = peer.dc;
    if (!dc || peer.done || dc.readyState !== 'open') return;
    while (peer.outbox.length > 0 && dc.bufferedAmount <= SEND_HIGH_WATER) {
      const next = peer.outbox.shift() as Uint8Array;
      peer.queued -= next.byteLength;
      try {
        dc.send(next);
      } catch {
        this.end(peer, 'lost', true);
        return;
      }
    }
  }

  // ── Ending ──────────────────────────────────────────────────────────────────────────────────────────────────

  private end(peer: Peer, reason: CloseCode, report: boolean): void {
    if (peer.done) return;
    peer.done = true;
    this.peers.delete(peer.session);
    peer.outbox = [];
    peer.early = [];
    peer.waiting = [];
    const { pc, dc } = peer;
    if (dc) {
      dc.onopen = dc.onclose = dc.onbufferedamountlow = null;
      dc.onerror = null;
      dc.onmessage = null;
      try {
        dc.close();
      } catch {
        // Closed already.
      }
    }
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.ondatachannel = null;
      try {
        pc.close();
      } catch {
        // Closed already.
      }
    }
    if (report) this.post({ t: 'closed', session: peer.session, reason });
  }

  private say(peer: Peer, report: TransportReport): void {
    if (!peer.done) this.post(report);
  }

  private run(peer: Peer, step: () => void | Promise<void>): void {
    peer.chain = peer.chain.then(async () => {
      if (peer.done) return;
      try {
        await step();
      } catch {
        // Whatever the stack said about a description or a candidate stays here: it may quote the other side's text.
        this.end(peer, 'failed', true);
      }
    });
  }
}

async function addCandidate(pc: RtcConnectionLike, c: Extract<SignalPayload, { kind: 'candidate' }>): Promise<void> {
  try {
    await pc.addIceCandidate({ candidate: c.candidate, ...(c.mid === undefined ? {} : { sdpMid: c.mid }),
      ...(c.index === undefined ? {} : { sdpMLineIndex: c.index }) });
  } catch {
    // A candidate this stack can't use: another one may do.
  }
}

/**
 * Whether the path in use goes through a TURN relay at either end. A relayed path stops when the relay's short-lived
 * credentials run out, so the core replaces such a session in time; a stack that doesn't say counts as relayed.
 */
async function selectedPath(pc: RtcConnectionLike): Promise<PeerPath> {
  if (!pc.getStats) return 'unknown';
  try {
    const stats: Record<string, unknown>[] = [];
    (await pc.getStats()).forEach((stat) => stats.push(stat));
    const byId = new Map(stats.map((s) => [String(s['id']), s]));
    const transport = stats.find((s) => s['type'] === 'transport' && typeof s['selectedCandidatePairId'] === 'string');
    const nominated = stats.filter((s) => s['type'] === 'candidate-pair' && s['state'] === 'succeeded' && s['nominated'] === true);
    const pair = transport ? byId.get(String(transport['selectedCandidatePairId']))
      : nominated.length === 1 ? nominated[0] : undefined;
    if (!pair) return 'unknown';
    const local = byId.get(String(pair['localCandidateId']));
    const remote = byId.get(String(pair['remoteCandidateId']));
    const types = [local?.['candidateType'], remote?.['candidateType']];
    if (types.includes('relay')) return 'relay';
    return types.every(t => t === 'host' || t === 'srflx' || t === 'prflx') ? 'direct' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * A session description that carries a data channel and nothing else: no audio, no video. The other side's may bring
 * a few candidates inline, each one this computer may try; this app's own bring none, they trickle.
 */
function dataOnly(sdp: unknown, remote: boolean): string {
  if (typeof sdp !== 'string' || sdp.length === 0 || sdp.length > MAX_SDP) throw new Error('an unusable session description');
  let candidates = 0;
  for (const line of sdp.split(/\r\n|\r|\n/)) {
    if (line.startsWith('m=') && !line.startsWith('m=application ')) throw new Error('a session description with media');
    if (remote && /^a=candidate:/i.test(line)) {
      if (++candidates > MAX_INLINE_CANDIDATES || !usableCandidate(line.slice(2).trimEnd())) {
        throw new Error('a session description with candidates this computer won\'t try');
      }
    }
  }
  return sdp;
}

function certificateFingerprint(certificate: RtcCertificateLike | null): string | null {
  let prints: { algorithm?: string; value?: string }[];
  try {
    prints = certificate?.getFingerprints?.() ?? [];
  } catch {
    return null;
  }
  for (const print of prints) {
    if (typeof print.algorithm === 'string' && print.algorithm.toLowerCase() === 'sha-256' && typeof print.value === 'string') {
      const text = `sha-256 ${print.value.toUpperCase()}`;
      if (FINGERPRINT.test(text)) return text;
    }
  }
  return null;
}

/**
 * The one SHA-256 fingerprint a description names. DTLS only completes with the certificate the description named, so
 * for a channel that opened this is the certificate that was used. A description that names two gives none.
 */
function sdpFingerprint(sdp: string | null): string | null {
  if (sdp === null) return null;
  const found = new Set<string>();
  for (const line of sdp.split(/\r\n|\r|\n/)) {
    const m = /^a=fingerprint:(\S+)\s+(\S+)\s*$/i.exec(line);
    if (!m) continue;
    if ((m[1] as string).toLowerCase() !== 'sha-256') return null;
    found.add(`sha-256 ${(m[2] as string).toUpperCase()}`);
  }
  if (found.size !== 1) return null;
  const [text] = [...found];
  return text !== undefined && FINGERPRINT.test(text) ? text : null;
}

/** The bytes of a message, whichever realm made the buffer. */
function bytes(value: unknown): Uint8Array | null {
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') return new Uint8Array(value as ArrayBuffer);
  return null;
}

function hex(data: Uint8Array): string {
  const parts: string[] = [];
  for (const b of data) parts.push(b.toString(16).padStart(2, '0').toUpperCase());
  return parts.join(':');
}
