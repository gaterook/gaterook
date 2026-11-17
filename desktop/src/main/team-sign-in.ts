// Team features (docs/teams.md §3, §6): signing in to GateRook Teams in the person's own browser, and the team actions
// a person confirms to the operating system. The renderer names a sign-in by its id only; main asks its core for that
// sign-in's page and opens it after checking it goes to Google or Microsoft.
//
// What gives someone access to this computer, or widens it (approving a teammate's request, accepting a proxy role,
// loosening a share, sharing more tools), happens only from here: the renderer names the action by ids, main asks the
// core what it will do, shows the core's words in the system's verification prompt (Touch ID where the Mac has it,
// otherwise a dialog of main's own), and runs it only after the person verified themself. The core runs it only if what
// the words stood for still holds. The renderer can't do any of it: /internal/** needs the launch secret only main
// holds. Nothing here needs Electron.
import { CoreCallError, callCoreOk } from './core-client.ts';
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

/** An organization id as the Team Service makes them (`og_` and its random part), or null. */
export function orgId(id: unknown): string | null {
  return typeof id === 'string' && /^og_[A-Za-z0-9_-]{8,40}$/.test(id) ? id : null;
}

/** How main asks the person to verify themself; `reason` completes "GateRook is trying to …". True when they did. */
export type UserVerification = (reason: string) => Promise<boolean>;

/** A team action as the core takes it (`TeamActions.Action`): ids and settings, never words. */
export interface TeamAction {
  readonly kind: 'approve-request' | 'accept-proxy' | 'share-settings' | 'share-new-tools';
  readonly share?: string;
  readonly request?: string;
  readonly org?: string;
  readonly approvals?: string;
  readonly access?: string;
  readonly updates?: string;
}

const SETTINGS: ReadonlyArray<readonly ['approvals' | 'access' | 'updates', ReadonlySet<string>]> = [
  ['approvals', new Set(['host', 'recipient'])],
  ['access', new Set(['anytime', 'ask'])],
  ['updates', new Set(['auto', 'confirm'])],
];

/** The action the page asked for, rebuilt with only the members its kind has and the shapes the core gives them. */
export function teamAction(raw: unknown): TeamAction | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  switch (r['kind']) {
    case 'approve-request': {
      const share = shareId(r['share']);
      const request = requestId(r['request']);
      return share && request ? { kind: 'approve-request', share, request } : null;
    }
    case 'accept-proxy': {
      const org = orgId(r['org']);
      return org ? { kind: 'accept-proxy', org } : null;
    }
    case 'share-settings': {
      const share = shareId(r['share']);
      if (!share) return null;
      const settings: { approvals?: string; access?: string; updates?: string } = {};
      for (const [name, allowed] of SETTINGS) {
        const value = r[name];
        if (value === undefined || value === null) continue;
        if (typeof value !== 'string' || !allowed.has(value)) return null;
        settings[name] = value;
      }
      return Object.keys(settings).length > 0 ? { kind: 'share-settings', share, ...settings } : null;
    }
    case 'share-new-tools': {
      const share = shareId(r['share']);
      return share ? { kind: 'share-new-tools', share } : null;
    }
    default:
      return null;
  }
}

/**
 * The words of a verification prompt as the core made them, or null: one line of at most 600 characters, without
 * control or formatting characters (which could reorder or hide the prompt's words).
 */
export function promptText(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  const text = raw.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s{2,}/g, ' ').trim();
  return text.length > 0 && text.length <= 600 ? text : null;
}

/**
 * Runs team action `raw` after `verify` succeeded on the core's own description of it. The description comes with a
 * digest of what it stands for; the core runs the action only while that still holds, so what the person confirmed is
 * what happens.
 */
export async function runTeamAction(core: CoreEndpoint | null, verify: UserVerification, raw: unknown): Promise<unknown> {
  const action = teamAction(raw);
  if (!action) throw new Error('Unknown action');
  if (!core) throw new Error('The core isn’t running. Wait for it to start, then try again.');
  try {
    const described = await callCoreOk<{ text?: unknown; confirmed?: unknown }>(core, 'POST',
      '/internal/teams/actions/description', action);
    const text = promptText(described?.text);
    const confirmed = described?.confirmed;
    if (!text || typeof confirmed !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(confirmed)) {
      throw new Error('GateRook couldn’t describe this action.');
    }
    if (!(await verify(text))) throw new Error('Not confirmed: verification was cancelled.');
    return await callCoreOk(core, 'POST', '/internal/teams/actions', { action, confirmed });
  } catch (e) {
    // The page shows the core's own words, without the error's class name.
    if (e instanceof CoreCallError) throw new Error(e.message);
    throw e;
  }
}
