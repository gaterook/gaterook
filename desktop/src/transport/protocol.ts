// What Electron main and the hidden transport renderer say to each other (docs/teams.md §10). The renderer owns the
// WebRTC connections of team sessions and nothing else: it gets signaling and sealed frames, and gives back signaling,
// sealed frames and the DTLS fingerprints of each channel. Every key stays in the core.

/** Main → renderer. */
export const TRANSPORT_COMMAND = 'gw-transport:command';
/** Renderer → main. */
export const TRANSPORT_REPORT = 'gw-transport:report';

/** Sessions one renderer carries at once (the core's DesktopTransport.MAX_CHANNELS). */
export const MAX_SESSIONS = 32;
/** The largest message of a channel: one sealed GSP/1 frame (13 bytes of header, 64 KiB, a 16-byte tag). */
export const MAX_FRAME = 13 + 64 * 1024 + 16;
/** The largest SDP either side sends: the Team Service relays signals of at most 16 KiB. */
export const MAX_SDP = 12_000;
export const MAX_CANDIDATE = 1_000;

export const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A DTLS fingerprint as SDP writes it, the form GSP/1 binds. */
export const FINGERPRINT = /^sha-256 [0-9A-F]{2}(:[0-9A-F]{2}){31}$/;

export interface IceServer {
  readonly urls: readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

/** What the two devices of a rendezvous send each other through the Team Service: text and whole numbers only. */
export type SignalPayload =
  | { readonly kind: 'offer' | 'answer'; readonly sdp: string }
  | { readonly kind: 'candidate'; readonly candidate: string; readonly mid?: string; readonly index?: number };

export type TransportCommand =
  | { readonly t: 'open'; readonly session: string; readonly role: 'initiator' | 'responder'; readonly relayOnly: boolean;
      readonly iceServers: readonly IceServer[] }
  | { readonly t: 'signal'; readonly session: string; readonly payload: SignalPayload }
  | { readonly t: 'frame'; readonly session: string; readonly data: Uint8Array }
  | { readonly t: 'close'; readonly session: string; readonly reason: string }
  /** Every connection goes: the core no longer knows them. */
  | { readonly t: 'reset' }
  /**
   * Gathers this computer's own addresses once, as the start of a session does, and connects to nobody: an operating
   * system that asks before a program accepts incoming connections asks now.
   */
  | { readonly t: 'probe' };

export type TransportReport =
  /** The renderer listens: commands may come. */
  | { readonly t: 'ready' }
  | { readonly t: 'signal'; readonly session: string; readonly payload: SignalPayload }
  /**
   * The channel is open. `relayed`: its path goes through a TURN relay at one end or the other, whose credentials
   * run out; true as well when the stack doesn't say which path it took.
   */
  | { readonly t: 'open'; readonly session: string; readonly localDtls: string; readonly remoteDtls: string;
      readonly relayed: boolean }
  | { readonly t: 'frame'; readonly session: string; readonly data: Uint8Array }
  | { readonly t: 'closed'; readonly session: string; readonly reason: string }
  /** A probe ended; `candidates` is how many addresses of this computer it found. */
  | { readonly t: 'probed'; readonly candidates: number };

/** A signal as either side may send it, or null: the shape is checked wherever one crosses a boundary. */
export function signalPayload(value: unknown): SignalPayload | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v['kind'] === 'offer' || v['kind'] === 'answer') {
    const sdp = v['sdp'];
    return typeof sdp === 'string' && sdp.length > 0 && sdp.length <= MAX_SDP ? { kind: v['kind'], sdp } : null;
  }
  if (v['kind'] === 'candidate') {
    const candidate = v['candidate'];
    const mid = v['mid'];
    const index = v['index'];
    if (typeof candidate !== 'string' || candidate.length > MAX_CANDIDATE) return null;
    if (mid !== undefined && (typeof mid !== 'string' || mid.length > 16)) return null;
    if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 16)) return null;
    return { kind: 'candidate', candidate, ...(mid === undefined ? {} : { mid }), ...(index === undefined ? {} : { index }) };
  }
  return null;
}

/** The STUN and TURN servers of a rendezvous in the shape WebRTC takes: a few, each with a few addresses. */
export function iceServers(value: unknown): IceServer[] {
  if (!Array.isArray(value)) return [];
  const out: IceServer[] = [];
  for (const entry of value.slice(0, 8)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const urls = (Array.isArray(e['urls']) ? e['urls'] : [e['urls']])
      .filter((u): u is string => typeof u === 'string' && /^(stun|turn|turns):/.test(u) && u.length <= 300).slice(0, 4);
    if (urls.length === 0) continue;
    const username = e['username'];
    const credential = e['credential'];
    out.push(typeof username === 'string' && typeof credential === 'string' ? { urls, username, credential } : { urls });
  }
  return out;
}
