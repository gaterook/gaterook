// Team features (docs/teams.md §3, §6): signing in to GateRook Teams in the person's own browser, and the team actions
// a person confirms to the operating system. The renderer names a sign-in by its id only; main asks its core for that
// sign-in's page and opens it after checking it goes to Google or Microsoft.
//
// What gives someone access to this computer, or widens it (approving a teammate's request, opening access for a use,
// resuming a paused share, loosening a share, sharing more tools, accepting a proxy role), happens only from here: the
// renderer names the action by ids, main asks the core what it will do, shows the core's words in a prompt the page
// can't answer (Touch ID where the Mac has it, otherwise a dialog of main's own), and runs it only after the person
// confirmed. The core runs it only if what the words stood for still holds. The renderer can't do any of it:
// /internal/** needs the launch secret only main holds. Nothing here needs Electron.
import { CoreCallError, callCoreOk } from './core-client.ts';
import type { CoreEndpoint } from './proxy.ts';

/** A team sign-in id as the core makes them (`Ids.next("tsi_")`), or null. */
export function teamSignInId(id: unknown): string | null {
  return typeof id === 'string' && /^tsi_[a-z0-9]{12}$/.test(id) ? id : null;
}

/** The identity providers whose sign-in pages main opens. */
const PROVIDER_HOSTS = new Set(['accounts.google.com', 'login.microsoftonline.com']);

/**
 * The page to open, normalized, or null: `https` at Google's or Microsoft's sign-in host, without credentials or a
 * fragment, at most 8 KB. With `allowLoopback` (a development build only), also plain `http` to this computer: the
 * test provider.
 */
export function teamSignInPage(raw: unknown, allowLoopback = false): string | null {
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
  if (allowLoopback && url.protocol === 'http:' && loopback) return url.toString();
  return null;
}

/**
 * The sign-in page of team sign-in `id`, as the core names it and as this module allows it to be opened.
 * `allowLoopback`: a development build, whose test provider runs on this computer.
 */
export async function teamSignInUrl(core: CoreEndpoint | null, id: unknown, allowLoopback = false): Promise<string> {
  const signIn = teamSignInId(id);
  if (!signIn) throw new Error('Unknown sign-in');
  if (!core) throw new Error('The core isn’t running. Wait for it to start, then try again.');
  let answer: { url?: unknown } | null;
  try {
    answer = await callCoreOk<{ url?: unknown } | null>(core, 'GET', `/internal/team-sign-ins/${signIn}/authorization`);
  } catch (e) {
    throw new Error(coreProblem(e, 'GateRook’s core didn’t answer. Try again.'));
  }
  const page = teamSignInPage(answer?.url, allowLoopback);
  if (!page) throw new Error('GateRook opens only Google’s or Microsoft’s sign-in page.');
  return page;
}

/** What the page shows for a failed call to the core: the core's own words, never an error class or a socket's. */
export function coreProblem(e: unknown, unanswered: string): string {
  if (e instanceof CoreCallError) return e.status === 0 ? unanswered : e.message;
  return e instanceof Error ? e.message : String(e);
}

/** A share id (`sh_` and 22 base64url characters) or a request id (`req_` and 12 characters), or null. */
export function shareId(id: unknown): string | null {
  return typeof id === 'string' && /^sh_[A-Za-z0-9_-]{22}$/.test(id) ? id : null;
}

export function requestId(id: unknown): string | null {
  return typeof id === 'string' && /^req_[a-z0-9]{12}$/.test(id) ? id : null;
}

/** An organization id as its genesis gives it (`og` and 23 lowercase base32 characters), or null. */
export function orgId(id: unknown): string | null {
  return typeof id === 'string' && /^og[a-z2-7]{23}$/.test(id) ? id : null;
}

/** A team id (`tm_` and 22 base64url characters), or null. */
export function teamId(id: unknown): string | null {
  return typeof id === 'string' && /^tm_[A-Za-z0-9_-]{22}$/.test(id) ? id : null;
}

/** A digest of 32 bytes in base64url: how the app names a member, a device and an operation's signer; or null. */
export function digestId(id: unknown): string | null {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{43}$/.test(id) ? id : null;
}

/** A proposal of a root operation (`pr_` and 22 base64url characters), or null. */
export function proposalId(id: unknown): string | null {
  return typeof id === 'string' && /^pr_[A-Za-z0-9_-]{22}$/.test(id) ? id : null;
}

/** How main asks the person to verify themself; `reason` completes "GateRook is trying to …". True when they did. */
export type UserVerification = (reason: string) => Promise<boolean>;

/**
 * One prompt at a time, and a short pause after a refusal. A second request while a prompt is open is refused, so
 * prompts can't be stacked for the person to answer blindly; right after they said no, the next one is refused too,
 * so a page can't answer every Cancel with the same prompt again until they give in.
 */
export class VerificationGate {
  private readonly prompt: UserVerification;
  private readonly now: () => number;
  private readonly pauseMs: number;
  private open = false;
  private refusedUntil = 0;

  constructor(prompt: UserVerification, now: () => number = Date.now, pauseMs = 3000) {
    this.prompt = prompt;
    this.now = now;
    this.pauseMs = pauseMs;
  }

  async verify(reason: string): Promise<boolean> {
    if (this.open) throw new Error('Another confirmation is open. Answer it first.');
    if (this.now() < this.refusedUntil) throw new Error('Wait a few seconds, then try again.');
    this.open = true;
    try {
      const confirmed = await this.prompt(reason);
      if (!confirmed) this.refusedUntil = this.now() + this.pauseMs;
      return confirmed;
    } finally {
      this.open = false;
    }
  }
}

/** Fields the desktop may return for the specific confirmed action. A new recovery code is displayed once. */
export interface TeamActionAnswer {
  readonly share?: string;
  readonly state?: string;
  readonly org?: { readonly id: string };
  readonly recoveryCode?: string;
}

/**
 * What became of a team action: it ran, or the person said no in the prompt (nothing ran). An organization's action
 * that ran says what the page needs of the core's answer.
 */
export type TeamActionOutcome = 'done' | 'cancelled' | { readonly outcome: 'done'; readonly answer: TeamActionAnswer };

/** The actions whose answer the person needs: an organization made, a recovery code, a change that waits. */
const ANSWERED: ReadonlySet<TeamAction['kind']> = new Set(['org-create', 'org-root', 'org-recovery']);

/**
 * A recovery code as the core writes it (`OrgRecovery.format` of teams-protocol): the five groups of eight base32
 * characters of a code made now, or the 26 characters of an earlier code in groups of five. Anything else stays in
 * main.
 */
const RECOVERY_CODE = /^(?:[A-Z2-7]{8}(?: [A-Z2-7]{8}){4}|[A-Z2-7]{5}(?: [A-Z2-7]{5}){4} [A-Z2-7])$/;

/** The members of the core's answer that {@link TeamActionAnswer} names, each of its own form; null for none. */
export function actionAnswer(kind: TeamAction['kind'], raw: unknown): TeamActionAnswer | null {
  const r = record(raw);
  if (kind === 'share-create-hosts') {
    const share = shareId(r?.['id']);
    return share ? { share } : null;
  }
  if (kind === 'org-share-participant') {
    return r && (r['state'] === 'approved' || r['state'] === 'pending') ? { state: r['state'] } : null;
  }
  if (!ANSWERED.has(kind) || !r) return null;
  const state = typeof r['state'] === 'string' && /^[a-z]{1,20}$/.test(r['state']) ? r['state'] : undefined;
  const code = typeof r['recoveryCode'] === 'string' && RECOVERY_CODE.test(r['recoveryCode']) ? r['recoveryCode']
    : undefined;
  const org = orgId(record(r['org'])?.['id']);
  if (state === undefined && code === undefined && org === null) return null;
  return { ...(state !== undefined ? { state } : {}), ...(org ? { org: { id: org } } : {}),
    ...(code !== undefined ? { recoveryCode: code } : {}) };
}

/**
 * How long main waits for the core to describe or run an action. The core asks the Team Service up to three times
 * for one action, each with its own deadline of half a minute: a shorter wait here would report a failure while the
 * core goes on and gives the access.
 */
export const TEAM_ACTION_TIMEOUT_MS = 120_000;

/** A grant id as the source makes them (`gr_` and 22 base64url characters), or null. */
export function grantId(id: unknown): string | null {
  return typeof id === 'string' && /^gr_[A-Za-z0-9_-]{22}$/.test(id) ? id : null;
}

/**
 * What an organization's action changes (`TeamActions.OrgChange`). The only words here are the ones the person typed
 * for this very action: a new organization's name, the addresses to invite, a recovery code. The prompt's text is
 * the core's, made from them. A policy is settings: names and values of the forms a policy has ({@link policyOf}).
 */
export interface OrgChange {
  readonly what?: string;
  readonly name?: string;
  readonly orgKind?: string;
  readonly recovery?: boolean;
  readonly addresses?: readonly string[];
  readonly team?: string;
  readonly teams?: readonly string[];
  readonly invitation?: string;
  readonly version?: string;
  readonly member?: string;
  readonly roles?: readonly string[];
  readonly device?: string;
  readonly until?: string;
  readonly threshold?: number;
  readonly proposal?: string;
  readonly code?: string;
  readonly role?: string;
  readonly policy?: PolicySettings;
  /** A domain an admin trusts (`what` `domain`); the core checks it against the history before the prompt. */
  readonly domain?: string;
}

/** A policy's settings: further settings by name, or a value (a switch, a whole number, one of a setting's words). */
export interface PolicySettings {
  readonly [name: string]: PolicySettings | boolean | number | string;
}

/** A team action as the core takes it (`TeamActions.Action`): ids and settings, never words of the page's own. */
export interface TeamAction {
  readonly kind: 'approve-request' | 'open-window' | 'resume-share' | 'share-settings' | 'share-new-tools' | 'share-tools' | 'share-invite' | 'share-participant' | 'share-audience'
    | 'org-share-participant' | 'share-role-approve' | 'share-create-hosts' | 'copy-host' | 'org-create' | 'org-admit' | 'org-host' | 'accept-host'
    | 'org-root' | 'org-recovery' | 'org-widen';
  readonly share?: string;
  readonly audience?: { kind: 'organization' | 'teams' | 'people'; teams: string[]; addresses: string[] };
  readonly address?: string;
  readonly role?: 'host' | 'client';
  readonly revision?: number;
  readonly request?: string;
  readonly org?: string;
  readonly approvals?: string;
  readonly access?: string;
  readonly updates?: string;
  readonly grant?: string;
  readonly duration?: string;
  readonly change?: OrgChange;
  readonly create?: Record<string, unknown>;
  /** For `share-tools`: each tool to change, by its connection's name and its own, with the ceiling to set. */
  readonly tools?: readonly ShareToolChange[];
  /** For `share-invite`: the people added to a share without roles, each with the share's word on being external. */
  readonly invitees?: readonly { readonly address: string; readonly external: boolean }[];
  /** For `copy-host`: the package the person looked at, and the endpoint name they chose (absent: the suggested one). */
  readonly copy?: { readonly endpoint?: string; readonly version: number; readonly hash: string };
}

/** One tool of a share to change: `OFF` stops sharing it; the others are the modes a shared tool runs in. */
export interface ShareToolChange {
  readonly connection: string;
  readonly tool: string;
  readonly ceiling: 'OFF' | 'READ_ONLY' | 'APPROVAL' | 'BYPASS';
}

const CEILINGS: ReadonlySet<string> = new Set(['OFF', 'READ_ONLY', 'APPROVAL', 'BYPASS']);

/** Up to 50 people to invite, each one line with an `@` and whether they are external; or null. */
function inviteeList(raw: unknown): { address: string; external: boolean }[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) return null;
  const out: { address: string; external: boolean }[] = [];
  for (const item of raw) {
    const i = record(item);
    const address = typed(i?.['address'], 320);
    if (!address || !address.includes('@') || typeof i?.['external'] !== 'boolean') return null;
    out.push({ address, external: i['external'] as boolean });
  }
  return out;
}

/** Up to 500 tool changes, each a connection's name, a tool's name and a ceiling; or null. */
function toolChanges(raw: unknown): ShareToolChange[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 500) return null;
  const out: ShareToolChange[] = [];
  for (const item of raw) {
    const t = record(item);
    const connection = typed(t?.['connection'], 200);
    const tool = typed(t?.['tool'], 200);
    const ceiling = t?.['ceiling'];
    if (!connection || !tool || typeof ceiling !== 'string' || !CEILINGS.has(ceiling)) return null;
    out.push({ connection, tool, ceiling: ceiling as ShareToolChange['ceiling'] });
  }
  return out;
}

const HOST_ROLES: ReadonlySet<string> = new Set(['relay', 'serve']);

function record(raw: unknown): Record<string, unknown> | null {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
}

/** One line a person typed: no control or formatting characters, within `max` characters; or null. */
function typed(raw: unknown, max: number): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  return t.length > 0 && t.length <= max && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(t) ? t : null;
}

/** Up to 50 addresses, each one line with an `@`; or null. */
function addressList(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) return null;
  const out: string[] = [];
  for (const a of raw) {
    const t = typed(a, 320);
    if (!t || !/^[^\s@]+@[^\s@]+$/.test(t)) return null;
    out.push(t);
  }
  return out;
}

function teamList(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > 64) return null;
  const teams = new Set<string>();
  for (const value of raw) {
    const id = teamId(value);
    if (!id || teams.has(id)) return null;
    teams.add(id);
  }
  return [...teams];
}

/** An optional member: absent stays absent, a wrong one refuses the action. */
function optional<T>(raw: unknown, read: (value: unknown) => T | null): T | undefined | null {
  return raw === undefined || raw === null ? undefined : read(raw);
}

/** How deep a policy's settings go, the policy itself counted, and how many values and how much text it holds. */
const POLICY_DEPTH = 8;
const POLICY_VALUES = 256;
const POLICY_CHARS = 8192;

/**
 * A policy as the core takes one in `org-widen`, rebuilt, or null: an object of settings named like the Team
 * Service's (letters and digits), whose values are further settings, switches, whole numbers or a setting's words
 * (`allowed`, `relay-only`), at most eight levels deep and 8 KB in all.
 */
export function policyOf(raw: unknown): PolicySettings | null {
  let values = 0;
  const copy = (node: unknown, depth: number): PolicySettings | null => {
    const r = record(node);
    if (!r || depth > POLICY_DEPTH) return null;
    const out: Record<string, PolicySettings | boolean | number | string> = {};
    for (const [name, value] of Object.entries(r)) {
      if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name) || ++values > POLICY_VALUES) return null;
      if (typeof value === 'boolean' || (typeof value === 'string' && /^[a-z][a-z-]{0,31}$/.test(value))) {
        out[name] = value;
      } else if (typeof value === 'number') {
        if (!Number.isSafeInteger(value)) return null;
        out[name] = value;
      } else {
        const nested = copy(value, depth + 1);
        if (!nested) return null;
        out[name] = nested;
      }
    }
    return out;
  };
  const policy = copy(raw, 1);
  return policy && JSON.stringify(policy).length <= POLICY_CHARS ? policy : null;
}

const WINDOWS: ReadonlySet<string> = new Set(['1h', '8h', 'forever']);

/** An endpoint name as the core takes one (`EndpointService.SLUG`). */
const ENDPOINT = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const SETTINGS: ReadonlyArray<readonly ['approvals' | 'access' | 'updates', ReadonlySet<string>]> = [
  ['approvals', new Set(['host', 'recipient'])],
  ['access', new Set(['anytime', 'ask'])],
  ['updates', new Set(['auto', 'confirm'])],
];

/**
 * Copies the wizard input of a share an administrator manages, validating only the fields its confirmation binds.
 * Who approves is the core's to judge: a copy and production need the hosts' approvals.
 */
function hostCreation(org: string, raw: unknown): Record<string, unknown> | null {
  const change = record(raw);
  const approvals = change?.['approvals'];
  if (!change || change['org'] !== org || change['mode'] !== 'remote' || (approvals !== 'host' && approvals !== 'recipient')) return null;
  const strings = <T>(value: unknown, limit: number, clean: (item: unknown) => T | null): T[] | null => {
    if (!Array.isArray(value) || value.length > limit) return null;
    const items: T[] = [];
    for (const item of value) {
      const checked = clean(item);
      if (checked === null) return null;
      items.push(checked);
    }
    return items;
  };
  const email = (value: unknown) => addressList([value])?.[0] ?? null;
  const endpoint = typed(change['endpoint'], 128);
  const title = typed(change['title'], 80);
  const team = change['team'] == null ? null : teamId(change['team']);
  const who = record(change['audience']);
  const kind = who?.['kind'];
  const teams = strings(who?.['teams'], 51, teamId);
  const addresses = strings(who?.['addresses'], 51, email);
  const invitees = strings(change['invitees'], 50, item => {
    const row = record(item);
    const address = email(row?.['address']);
    return address && typeof row?.['external'] === 'boolean' ? { address, external: row['external'] } : null;
  });
  const participants = strings(change['participants'], 51, item => {
    const row = record(item);
    const address = email(row?.['address']);
    const role = row?.['role'];
    return address && (role === 'client' || role === 'host') ? { address, role } : null;
  });
  const tools = strings(change['tools'], 16384, item => {
    const row = record(item);
    const connection = typed(row?.['connection'], 256);
    const tool = typed(row?.['tool'], 512);
    const ceiling = row?.['ceiling'];
    return connection && tool && (ceiling === 'READ_ONLY' || ceiling === 'APPROVAL' || ceiling === 'BYPASS')
      ? { connection, tool, ceiling } : null;
  });
  const access = change['access'], updates = change['updates'], expiresAt = change['expiresAt'];
  if (!endpoint || !title || (!team && change['team'] != null) || !invitees || !participants?.length || !tools?.length
      || !teams || !addresses || !['organization', 'teams', 'people'].includes(String(kind))
      || (access !== 'ask' && access !== 'anytime') || (updates !== 'auto' && updates !== 'confirm')
      || (expiresAt != null && (typeof expiresAt !== 'string' || expiresAt.length > 64 || !Number.isFinite(Date.parse(expiresAt))))
      || (change['hostExchange'] != null && typeof change['hostExchange'] !== 'boolean')) return null;
  return { endpoint, org, team, title, mode: 'remote', invitees, tools, access, updates, approvals,
    expiresAt: expiresAt ?? null, audience: { kind, teams, addresses }, participants, hostExchange: change['hostExchange'] === true };
}

/** The action the page asked for, rebuilt with only the members its kind has and the shapes the core gives them. */
export function teamAction(raw: unknown): TeamAction | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  switch (r['kind']) {
    case 'share-create-hosts': {
      const org = orgId(r['org']);
      const create = org && hostCreation(org, r['change']);
      return org && create ? { kind: 'share-create-hosts', org, create } : null;
    }
    case 'approve-request': {
      const share = shareId(r['share']);
      const request = requestId(r['request']);
      return share && request ? { kind: 'approve-request', share, request } : null;
    }
    case 'copy-host': {
      // A copy an admin's distribution gives this computer as a host, by its grant: the package's version and hash as
      // the person looked at it, and the endpoint name they chose.
      const grant = grantId(r['grant']);
      const c = record(r['copy']);
      const version = c?.['version'];
      const hash = digestId(c?.['hash']);
      const endpoint = optional(c?.['endpoint'], (v) => typeof v === 'string' && ENDPOINT.test(v) ? v : null);
      if (!grant || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || !hash
        || endpoint === null) return null;
      return { kind: 'copy-host', grant, copy: { ...(endpoint ? { endpoint } : {}), version, hash } };
    }
    case 'open-window': {
      const grant = grantId(r['grant']);
      const duration = r['duration'];
      return grant && typeof duration === 'string' && WINDOWS.has(duration) ? { kind: 'open-window', grant, duration } : null;
    }
    case 'resume-share': {
      const share = shareId(r['share']);
      return share ? { kind: 'resume-share', share } : null;
    }
    case 'accept-host': {
      const org = orgId(r['org']);
      return org ? { kind: 'accept-host', org } : null;
    }
    case 'org-create': {
      const c = record(r['change']);
      const name = typed(c?.['name'], 80);
      const orgKind = c?.['orgKind'];
      if (!c || !name || (orgKind !== 'company' && orgKind !== 'group')) return null;
      return { kind: 'org-create', change: { name, orgKind, recovery: c['recovery'] === true } };
    }
    case 'org-admit': {
      const org = orgId(r['org']);
      const c = record(r['change']);
      if (!org || !c) return null;
      if (c['what'] === 'accepted') {
        // An invitation that somebody whose address only an emailed code vouches for accepted, named by its
        // operation's digest: an admin lets them in by hand. The core lets nobody else in by that id.
        const request = digestId(r['request']);
        return request ? { kind: 'org-admit', org, request, change: { what: 'accepted' } } : null;
      }
      if (c['what'] === 'device') {
        // Another computer of a member in the place of the one the organization's history names for them.
        const member = digestId(c['member']);
        const device = digestId(c['device']);
        return member && device ? { kind: 'org-admit', org, change: { what: 'device', member, device } } : null;
      }
      const addresses = addressList(c['addresses']);
      const team = optional(c['team'], teamId);
      const teams = optional(c['teams'], teamList);
      // The role the invited take once they join, which the inviting computer gives then: a host or an admin.
      const role = optional(c['role'], (v) => (v === 'host' || v === 'admin' ? v : null));
      if (c['what'] !== 'invite' || !addresses || team === null || teams === null || role === null || (team && teams)
        || (role === 'host' && teams && teams.length > 1)) return null;
      return { kind: 'org-admit', org, change: { what: 'invite', addresses, ...(team ? { team } : {}),
        ...(teams ? { teams } : {}), ...(role ? { role } : {}) } };
    }
    case 'org-host': {
      const org = orgId(r['org']);
      const c = record(r['change']);
      const member = digestId(c?.['member']);
      const roles = c?.['roles'];
      if (!org || !c || !member || !Array.isArray(roles) || roles.length === 0 || roles.length > 2
          || !roles.every((x) => typeof x === 'string' && HOST_ROLES.has(x)) || new Set(roles).size !== roles.length) {
        return null;
      }
      const team = optional(c['team'], teamId);
      const device = optional(c['device'], digestId);
      const until = optional(c['until'], (v) => typeof v === 'string'
        && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(v) ? v : null);
      if (team === null || device === null || until === null) return null;
      return { kind: 'org-host', org, change: { member, roles: [...roles] as string[], ...(team ? { team } : {}),
        ...(device ? { device } : {}), ...(until ? { until } : {}) } };
    }
    case 'org-root': {
      const org = orgId(r['org']);
      const c = record(r['change']);
      if (!org || !c) return null;
      switch (c['what']) {
        case 'admin':
        case 'member': {
          const member = digestId(c['member']);
          return member ? { kind: 'org-root', org, change: { what: c['what'], member } } : null;
        }
        case 'computer': {
          // One computer leaves the ones that sign for the organization.
          const device = digestId(c['device']);
          return device ? { kind: 'org-root', org, change: { what: 'computer', device } } : null;
        }
        case 'threshold': {
          const threshold = c['threshold'];
          return typeof threshold === 'number' && Number.isInteger(threshold) && threshold >= 1 && threshold <= 32
            ? { kind: 'org-root', org, change: { what: 'threshold', threshold } } : null;
        }
        case 'recovery':
        case 'delete':
          return { kind: 'org-root', org, change: { what: c['what'] } };
        case 'sign': {
          const proposal = proposalId(c['proposal']);
          return proposal ? { kind: 'org-root', org, change: { what: 'sign', proposal } } : null;
        }
        default:
          return null;
      }
    }
    case 'org-recovery': {
      const org = orgId(r['org']);
      const code = typed(record(r['change'])?.['code'], 64);
      return org && code && /^[A-Za-z2-7 -]+$/.test(code) ? { kind: 'org-recovery', org, change: { code } } : null;
    }
    case 'org-widen': {
      // What lets more people into an organization, or gives them more: the core says what, from its history.
      const org = orgId(r['org']);
      const c = record(r['change']);
      if (!org || !c) return null;
      switch (c['what']) {
        case 'external':
        case 'admission':
        case 'source':
          return { kind: 'org-widen', org, change: { what: c['what'] } };
        case 'domain': {
          // A domain an admin typed, which the core checks against the history before the prompt: one name, no address
          // or path.
          const domain = typed(c['domain'], 253);
          if (!domain || /[\s@/:]/u.test(domain)) return null;
          return { kind: 'org-widen', org, change: { what: 'domain', domain } };
        }
        case 'team': {
          const team = teamId(c['team']);
          const member = digestId(c['member']);
          const role = optional(c['role'], (v) => (v === 'member' || v === 'admin' ? v : null));
          if (!team || !member || role === null) return null;
          return { kind: 'org-widen', org, change: { what: 'team', team, member, ...(role ? { role } : {}) } };
        }
        case 'invite-teams': {
          const invitation = digestId(c['invitation']);
          const teams = teamList(c['teams']);
          const version = c['version'];
          if (!invitation || !teams || typeof version !== 'string' || !/^[1-9][0-9]{0,18}$/.test(version)) return null;
          return { kind: 'org-widen', org, change: { what: 'invite-teams', invitation, teams, version } };
        }
        case 'policy': {
          const team = optional(c['team'], teamId);
          const policy = policyOf(c['policy']);
          if (team === null || !policy) return null;
          return { kind: 'org-widen', org, change: { what: 'policy', ...(team ? { team } : {}), policy } };
        }
        default:
          return null;
      }
    }
    case 'share-role-approve': {
      const org = orgId(r['org']);
      const request = r['request'];
      return org && typeof request === 'string' && /^[A-Za-z0-9_-]{22}$/.test(request)
        ? { kind: 'share-role-approve', org, request } : null;
    }
    case 'share-audience': {
      const share = shareId(r['share']);
      const revision = r['revision'];
      const audience = record(r['audience']);
      const kind = audience?.['kind'];
      const teams = teamList(audience?.['teams']);
      const rawAddresses = audience?.['addresses'];
      if (!share || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1
        || !teams || teams.length > 51 || !Array.isArray(rawAddresses) || rawAddresses.length > 51) return null;
      const addresses: string[] = [];
      for (const raw of rawAddresses) {
        const address = addressList([raw])?.[0]?.toLowerCase();
        if (!address || addresses.includes(address)) return null;
        addresses.push(address);
      }
      if (!(kind === 'organization' && !teams.length && !addresses.length
        || kind === 'teams' && teams.length && !addresses.length || kind === 'people' && !teams.length && addresses.length)) return null;
      return { kind: 'share-audience', share, revision, audience: { kind, teams, addresses } };
    }
    case 'org-share-participant':
    case 'share-participant': {
      const share = shareId(r['share']);
      const address = addressList([r['address']])?.[0];
      const role = r['role'];
      const revision = r['revision'];
      if (!share || !address || (role !== 'host' && role !== 'client')
        || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
      if (r['kind'] === 'org-share-participant') {
        const org = orgId(r['org']);
        return org && revision > 0 ? { kind: 'org-share-participant', org, share, address, role, revision } : null;
      }
      return { kind: 'share-participant', share, address, role, revision };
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
    case 'share-tools': {
      const share = shareId(r['share']);
      const tools = toolChanges(r['tools']);
      return share && tools ? { kind: 'share-tools', share, tools } : null;
    }
    case 'share-invite': {
      const share = shareId(r['share']);
      const invitees = inviteeList(r['invitees']);
      return share && invitees ? { kind: 'share-invite', share, invitees } : null;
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
 * The actions whose description may carry a `detail`, which main shows in its own dialog before the prompt: what a
 * managed share lets in, and the whole list when the prompt names only the first few people, tools or settings.
 */
export type DetailedKind = 'share-audience' | 'share-create-hosts' | 'share-invite' | 'share-tools' | 'org-admit' | 'org-widen';
const DETAILED: ReadonlySet<TeamAction['kind']> = new Set<DetailedKind>(['share-audience', 'share-create-hosts',
  'share-invite', 'share-tools', 'org-admit', 'org-widen']);

/**
 * Runs team action `raw` after `verify` succeeded on the core's own description of it. The description comes with a
 * digest of what it stands for; the core runs the action only while that still holds, so what the person confirmed is
 * what happens. Resolves `'cancelled'` when the person said no in the prompt, and nothing ran.
 */
export async function runTeamAction(core: CoreEndpoint | null, verify: UserVerification, raw: unknown,
    timeoutMs = TEAM_ACTION_TIMEOUT_MS, reviewDetails?: (text: string, kind: DetailedKind) => Promise<boolean>): Promise<TeamActionOutcome> {
  const action = teamAction(raw);
  if (!action) throw new Error('Unknown action');
  if (!core) throw new Error('The core isn’t running. Wait for it to start, then try again.');
  let described: { text?: unknown; confirmed?: unknown; comparison?: unknown; detail?: unknown } | null;
  try {
    described = await callCoreOk<{ text?: unknown; confirmed?: unknown; comparison?: unknown; detail?: unknown } | null>(core, 'POST',
      '/internal/teams/actions/description', action, timeoutMs);
  } catch (e) {
    throw new Error(coreProblem(e, 'GateRook’s core didn’t answer. Nothing was changed; try again.'));
  }
  const text = promptText(described?.text);
  const confirmed = described?.confirmed;
  if (!text || typeof confirmed !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(confirmed)) {
    throw new Error('GateRook couldn’t describe this action.');
  }
  if (described?.detail != null || action.kind === 'share-audience') {
    const detail = described?.detail;
    if (!DETAILED.has(action.kind) || typeof detail !== 'string'
        || !detail.trim() || detail.length > 1024 * 1024
        || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(detail) || !reviewDetails) {
      throw new Error('GateRook could not display the access change for this share.');
    }
    if (!(await reviewDetails(detail, action.kind as DetailedKind))) return 'cancelled';
  }
  if (described?.comparison != null) {
    const comparison = promptText(described.comparison);
    if (!comparison || action.kind !== 'approve-request') throw new Error('GateRook couldn’t describe the device comparison.');
    if (!(await verify(comparison))) return 'cancelled';
  }
  if (!(await verify(text))) return 'cancelled';
  let answered: unknown;
  try {
    answered = await callCoreOk<unknown>(core, 'POST', '/internal/teams/actions', { action, confirmed }, timeoutMs);
  } catch (e) {
    // Without an answer nobody knows whether the core finished: the page says so instead of "it failed".
    throw new Error(coreProblem(e, 'GateRook can’t tell whether this was done: its core didn’t answer in time. '
      + 'Look at what is shared before you try again.'));
  }
  const answer = actionAnswer(action.kind, answered);
  return answer ? { outcome: 'done', answer } : 'done';
}
