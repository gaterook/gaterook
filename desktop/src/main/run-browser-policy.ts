// What a task run's pages may reach (docs/coding-agents.md §6.8): the rules main applies to every request of a run's
// browser, as pure functions. The core sends the run's sites with every command and checks the addresses it passes on
// itself; these rules hold for what the pages ask for on their own.
//
// - A tab's own address (a navigation, a redirect, a new tab) only on an allowed site, unless the person uses the tab
//   (Take over): they may go anywhere, as in their own browser, and the agent can't use such a page until it is allowed.
// - What a page loads from the public internet goes ahead: a site without its CDN doesn't work.
// - What it loads from this computer or a private network only when that address is an allowed site itself.
// - GateRook's own ports never, on any host name, whatever the mode.
// - Only http, https, ws and wss; data: and blob: inside a page.
import { BlockList, isIP } from 'node:net';

export interface BrowserPolicy {
  /** The sites the person allowed, as origins without their default port: `http://localhost:5173`. */
  readonly sites: readonly string[];
  /** Bypass permissions: any site but GateRook's own. */
  readonly any: boolean;
  /** GateRook's own ports, refused on every host. */
  readonly blocked: readonly number[];
}

export const NO_SITES: BrowserPolicy = { sites: [], any: false, blocked: [] };

export type Judgement = { readonly allow: true } | { readonly allow: false; readonly host: string };

const ALLOW: Judgement = { allow: true };

/** This computer and the private networks. An IPv4-mapped IPv6 address is judged by its IPv4 rules. */
const LOCAL = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) {
  LOCAL.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) LOCAL.addSubnet(net, bits, 'ipv6');

/** The site of an http, https, ws or wss address: its origin, ws counted as http; null for anything else. */
export function siteOf(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const scheme = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
  if ((scheme !== 'http:' && scheme !== 'https:') || u.username !== '' || u.password !== '') return null;
  const host = u.hostname.replace(/\.+$/, '');
  return host === '' ? null : `${scheme}//${host}${u.port === '' ? '' : `:${u.port}`}`;
}

/** The port a request goes to: its own, or its scheme's. */
export function portOf(u: URL): number {
  if (u.port !== '') return Number(u.port);
  return u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80;
}

/** Whether an IP address is this computer or a private network. */
export function localAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '');
  const family = isIP(ip);
  return family !== 0 && LOCAL.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/** Whether a host name says by itself that it is this computer or a private network: localhost, or such an address. */
export function localName(hostname: string): boolean {
  const host = hostname.replace(/\.+$/, '').toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || localAddress(host);
}

/**
 * Judges one request of a run's page. `tab` for a tab's own address; `address`, when known, is what the host resolved
 * to; `person` when the person uses the tab. A refusal names the host, which is what the agent asks for.
 */
export function judge(policy: BrowserPolicy, url: string, tab: boolean, address?: string, person = false): Judgement {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { allow: false, host: '' };
  }
  if (!tab && (u.protocol === 'data:' || u.protocol === 'blob:')) return ALLOW;
  const site = siteOf(url);
  const host = u.hostname || u.protocol;
  if (site === null || policy.blocked.includes(portOf(u))) return { allow: false, host };
  if (policy.any || policy.sites.includes(site) || (tab && person)) return ALLOW;
  if (tab) return { allow: false, host };
  const local = localName(u.hostname) || (address !== undefined && localAddress(address));
  return local ? { allow: false, host } : ALLOW;
}

/**
 * Whether the agent may act on content shown at `url`, a frame's or a document's: one of a site the run may open, or
 * one the page made itself (about:, data:, a blob: of such a site).
 */
export function usable(policy: BrowserPolicy, url: string): boolean {
  if (/^(?:about|data):/i.test(url)) return true;
  if (/^blob:/i.test(url)) return usable(policy, url.slice(5));
  return judge(policy, url, true).allow;
}

/**
 * The address the person typed in the pane's address bar, or null for none: as written with a scheme, else http for a
 * name of this computer (a dev server) and https for any other. Only http and https, without a user name.
 */
export function typedAddress(input: string): string | null {
  const s = input.trim();
  if (s === '' || s.length > 4096 || /\s/.test(s)) return null;
  const scheme = /^[a-z][a-z\d+.-]*:\/\//i.test(s);
  let url: URL;
  try {
    url = new URL(scheme ? s : `http://${s}`);
    if (!scheme && !localName(url.hostname)) url = new URL(`https://${s}`);
  } catch {
    return null;
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && siteOf(url.href) !== null ? url.href : null;
}

/** Whether a request needs its host resolved before `judge` can decide: a name that isn't allowed and isn't local. */
export function needsAddress(policy: BrowserPolicy, url: string, tab: boolean): boolean {
  if (tab || policy.any) return false;
  const site = siteOf(url);
  if (site === null || policy.sites.includes(site)) return false;
  const host = new URL(url).hostname;
  return isIP(host.replace(/^\[|\]$/g, '')) === 0 && !localName(host);
}

/**
 * The policy in a command from the core, or null when it isn't one. A site in another spelling than `siteOf`'s never
 * matches a request, so it is left out. Without `any` (a revoked site), `current` keeps its own.
 */
export function policyOf(raw: unknown, current: BrowserPolicy): BrowserPolicy | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const p = raw as Record<string, unknown>;
  const sites = Array.isArray(p['sites']) ? p['sites'].filter((s): s is string => typeof s === 'string' && siteOf(s) === s) : null;
  const blocked = Array.isArray(p['blocked'])
    ? p['blocked'].filter((n): n is number => Number.isInteger(n) && (n as number) > 0 && (n as number) < 65536) : null;
  if (!sites || !blocked) return null;
  return { sites: sites.slice(0, 64), any: typeof p['any'] === 'boolean' ? p['any'] : current.any, blocked };
}

/**
 * Whether the Local Storage imported for `origin` may be in a page of a run, and its changes kept: an http or https
 * origin of an imported site (`covers`, by host without brackets) that the run may use, or any in the person's own
 * tab; as a request carries the site's cookies.
 */
export function storageAllowed(policy: BrowserPolicy, origin: string, person: boolean, covers: (host: string) => boolean): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin !== origin || !covers(u.hostname.replace(/^\[|\]$/g, ''))) {
    return false;
  }
  const site = siteOf(origin);
  return policy.any || person || (site !== null && policy.sites.includes(site));
}

/**
 * The origin whose imported Local Storage a frame may start with: a tab's main frame whose document runs as the origin
 * of its address, on a site storageAllowed takes; null for a frame, an inherited origin (about:blank) and an opaque one
 * (a sandboxed page, a data: address).
 */
export function seedOrigin(frame: { readonly url: string; readonly origin: string; readonly main: boolean },
  policy: BrowserPolicy, person: boolean, covers: (host: string) => boolean): string | null {
  if (!frame.main) return null;
  let address: URL;
  try {
    address = new URL(frame.url);
  } catch {
    return null;
  }
  return address.origin === frame.origin && storageAllowed(policy, frame.origin, person, covers) ? frame.origin : null;
}
