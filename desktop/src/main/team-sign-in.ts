// Team features (docs/teams.md §3, §6): signing in to GateRook Teams in the person's own browser, and approving a
// teammate's request. The renderer names a sign-in by its id only; main asks its core for that sign-in's page and
// opens it after checking it goes to Google or Microsoft. A request is approved only from here, after the person
// verified themself to the operating system (Touch ID where the Mac has it, otherwise a dialog of main's own): the
// renderer can't approve, since /internal/** needs the launch secret only main holds. Nothing here needs Electron.
import { callCoreOk } from './core-client.ts';
import type { CoreEndpoint } from './proxy.ts';

/** A team sign-in id as the core makes them (`Ids.next("tsi_")`), or null. */
export function teamSignInId(id: unknown): string | null {
  return typeof id === 'string' && /^tsi_[a-z0-9]{12}$/.test(id) ? id : null;
}

/** The identity providers whose sign-in pages main opens. */
const PROVIDER_HOSTS = new Set(['accounts.google.com', 'login.microsoftonline.com']);

/**
 * The page to open, normalized, or null: `https` at Google's or Microsoft's sign-in host, or plain `http` to this
 * computer (a test provider of a development build), without credentials or a fragment, at most 8 KB.
 */
export function teamSignInPage(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') return null;
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (url.protocol === 'https:' && PROVIDER_HOSTS.has(url.hostname) && url.port === '') return url.toString();
  if (url.protocol === 'http:' && loopback) return url.toString();
  return null;
}

/** The sign-in page of team sign-in `id`, as the core names it and as this module allows it to be opened. */
export async function teamSignInUrl(core: CoreEndpoint | null, id: unknown): Promise<string> {
  const signIn = teamSignInId(id);
  if (!signIn) throw new Error('Unknown sign-in');
  if (!core) throw new Error('The core isn’t running. Wait for it to start, then try again.');
  const { url } = await callCoreOk<{ url?: unknown }>(core, 'GET', `/internal/team-sign-ins/${signIn}/authorization`);
  const page = teamSignInPage(url);
  if (!page) throw new Error('GateRook opens only Google’s or Microsoft’s sign-in page.');
  return page;
}

/** A share id (`sh_` and 22 base64url characters) or a request id (`req_` and 12 characters), or null. */
export function shareId(id: unknown): string | null {
  return typeof id === 'string' && /^sh_[A-Za-z0-9_-]{22}$/.test(id) ? id : null;
}

export function requestId(id: unknown): string | null {
  return typeof id === 'string' && /^req_[a-z0-9]{12}$/.test(id) ? id : null;
}

/** How main asks the person to verify themself; true when they did. */
export type UserVerification = (reason: string) => Promise<boolean>;

/**
 * Approves request `request` of share `share` after `verify` succeeded. `who` and `title` only word the prompt; the
 * core verifies the request again and decides what it approves.
 */
export async function approveTeamRequest(core: CoreEndpoint | null, verify: UserVerification, share: unknown,
    request: unknown, who: unknown, title: unknown): Promise<unknown> {
  const s = shareId(share);
  const r = requestId(request);
  if (!s || !r) throw new Error('Unknown request');
  if (!core) throw new Error('The core isn’t running. Wait for it to start, then try again.');
  const person = typeof who === 'string' && who.length <= 320 ? who : 'this person';
  const name = typeof title === 'string' && title.length <= 80 ? title : 'this share';
  if (!(await verify(`share “${name}” with ${person}`))) throw new Error('Not approved: verification was cancelled.');
  return callCoreOk(core, 'POST', `/internal/teams/shares/${s}/requests/${r}/approval`);
}

/** An organization id as the Team Service makes them (`og_` and its random part), or null. */
export function orgId(id: unknown): string | null {
  return typeof id === 'string' && /^og_[A-Za-z0-9_-]{8,40}$/.test(id) ? id : null;
}

/**
 * Accepts the proxy role an admin of organization `org` asked this computer for, after `verify` succeeded: it lets
 * the organization relay sessions through, or serve shares from, this computer and its network.
 */
export async function acceptProxyRole(core: CoreEndpoint | null, verify: UserVerification, org: unknown,
    name: unknown): Promise<unknown> {
  const o = orgId(org);
  if (!o) throw new Error('Unknown organization');
  if (!core) throw new Error('The core isn’t running. Wait for it to start, then try again.');
  const title = typeof name === 'string' && name.length <= 80 ? name : 'your organization';
  if (!(await verify(`let ${title} use this computer as a proxy`))) {
    throw new Error('Not accepted: verification was cancelled.');
  }
  return callCoreOk(core, 'POST', `/internal/teams/orgs/${o}/proxy-acceptance`);
}
