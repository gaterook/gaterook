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
/** Candidates a description may carry inline: this app's own descriptions carry none, they trickle. */
export const MAX_INLINE_CANDIDATES = 16;

/**
 * Why a channel closed, as a code. The words a person or an agent reads are the core's own: nothing the renderer, the
 * other computer or the signaling writes ends up in them.
 */
export const CLOSE_CODES = ['closed', 'lost', 'failed', 'protocol', 'stuck', 'limit'] as const;
export type CloseCode = (typeof CLOSE_CODES)[number];

/** A closing code as either side may send it; anything else is plain `closed`. */
export function closeCode(value: unknown): CloseCode {
  return (CLOSE_CODES as readonly unknown[]).includes(value) ? (value as CloseCode) : 'closed';
}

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
  | { readonly t: 'close'; readonly session: string }
  /** Every connection goes: the core no longer knows them. */
  | { readonly t: 'reset' }
  /**
   * Gathers this computer's own addresses once, as the start of a session does, and connects to nobody: an operating
   * system that asks before a program accepts incoming connections asks now.
   */
  | { readonly t: 'probe' };

export type PeerPath = 'direct' | 'relay' | 'unknown';

export type TransportReport =
  /** The renderer listens: commands may come. */
  | { readonly t: 'ready' }
  | { readonly t: 'signal'; readonly session: string; readonly payload: SignalPayload }
  /**
   * The channel is open. `relayed`: its path goes through a TURN relay at one end or the other, whose credentials
   * run out; true as well when the stack doesn't say which path it took.
   */
  | { readonly t: 'open'; readonly session: string; readonly localDtls: string; readonly remoteDtls: string;
      readonly relayed: boolean; readonly path: PeerPath }
  | { readonly t: 'frame'; readonly session: string; readonly data: Uint8Array }
  | { readonly t: 'closed'; readonly session: string; readonly reason: CloseCode }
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
    // An empty candidate says "no more"; any other must be one this computer may try.
    if (typeof candidate !== 'string' || candidate.length > MAX_CANDIDATE) return null;
    if (candidate !== '' && !usableCandidate(candidate)) return null;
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

/**
 * Whether a candidate is one this computer may try. The other computer's candidates come through the signaling, so
 * whoever relays it could name anything: only UDP is taken, and only an address written out that is somewhere (not
 * this computer itself, not "any", not a group address) or a `.local` name of the kind a browser makes for its own
 * address. Any other name would be looked up, and a TCP candidate would have this computer connect to a port of the
 * sender's choosing.
 */
export function usableCandidate(line: string): boolean {
  // candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> …
  const m = /^candidate:\S{1,64} \d{1,5} (\S{1,8}) \d{1,10} (\S{1,128}) (\d{1,5}) typ (host|srflx|prflx|relay)(?: |$)/.exec(line);
  if (!m) return false;
  const port = Number(m[3]);
  return (m[1] as string).toLowerCase() === 'udp' && port >= 1 && port <= 65535 && usableAddress(m[2] as string);
}

function usableAddress(address: string): boolean {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.local$/i.test(address)) return true;
  const v4 = ipv4(address);
  if (v4) return usableV4(v4);
  const v6 = ipv6(address);
  if (!v6) return false;
  const [g0 = 0, , , , , g5 = 0, g6 = 0, g7 = 0] = v6;
  // An IPv4 address written as IPv6 is judged as the IPv4 address it is.
  if (v6.slice(0, 5).every((g) => g === 0) && (g5 === 0xffff || g5 === 0)) {
    if (g5 === 0 && g6 === 0 && g7 <= 1) return false; // "any" and this computer itself
    return usableV4([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  return (g0 & 0xff00) !== 0xff00; // not a group address
}

function usableV4(o: readonly number[]): boolean {
  const first = o[0] ?? 0;
  return first !== 0 && first !== 127 && first < 224;
}

function ipv4(text: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : null;
}

/** The eight groups of an IPv6 address as written, or null. */
function ipv6(text: string): number[] | null {
  if (!/^[0-9a-fA-F:.]{2,45}$/.test(text) || !text.includes(':')) return null;
  let head = text;
  let tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.')) {
    const v4 = ipv4(text.slice(lastColon + 1));
    if (!v4) return null;
    const [a = 0, b = 0, c = 0, d = 0] = v4;
    tail = [(a << 8) | b, (c << 8) | d];
    head = text.slice(0, lastColon + 1);
    if (!head.endsWith('::')) head = head.slice(0, -1);
  }
  const halves = head.split('::');
  if (halves.length > 2) return null;
  const groups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const left = groups(halves[0] as string);
  const right = halves.length === 2 ? groups(halves[1] as string) : [];
  if (!left || !right) return null;
  const known = left.length + right.length + tail.length;
  if (halves.length === 2 ? known > 7 : known !== 8) return null;
  return [...left, ...new Array<number>(8 - known).fill(0), ...right, ...tail];
}
