import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client';
import { Iso } from './types';

/** The signed-in account (docs/teams.md §3, §5). */
export interface TeamAccount {
  /** The account's id at the Team Service (`ac_…`). */
  readonly id: string;
  readonly provider: string;
  readonly email: string | null;
  readonly name: string | null;
  readonly organization: string | null;
  /** `signed-in`, `session-ended` (sign in again) or `revalidation-failed` (sign in before the deadline). */
  readonly state: string;
  readonly signedInAt: Iso | null;
  readonly revalidateBy: Iso | null;
}

/** `GET /api/teams/status`. */
export interface TeamsStatus {
  /** The identity providers this build signs in with: `google`, `entra`, and `test` in development. */
  readonly providers: readonly string[];
  readonly account: TeamAccount | null;
  /** This home's device key: its id and the address of the account it serves. */
  readonly device: { readonly id: string; readonly accountLabel: string | null; readonly provider: string | null } | null;
  /**
   * By when the person has to confirm who they are again so that what teammates share with this computer keeps
   * working; null or absent while nothing is due.
   */
  readonly confirmBy?: Iso | null;
}

export interface TeamSignIn {
  readonly id: string;
  /** `waiting`, `signed-in`, `confirmed` (a confirmation went through), `failed`, `cancelled` or `expired`. */
  readonly state: string;
  readonly provider: string;
  readonly message: string | null;
  readonly email: string | null;
  /** `sign-in`, or `confirm`: the signed-in person confirms who they are for one action (accepting a share). */
  readonly kind?: string;
}

export interface TeamDevice {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly appVersion: string;
  readonly state: string;
  readonly createdAt: Iso | null;
  readonly lastSeenAt: Iso | null;
  readonly current: boolean;
}

export interface OrgPerson {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly organization: string;
  readonly provider: string;
}

/**
 * What someone is to an organization or team (docs/teams.md §6): an admin, a host (an accepted designation to serve),
 * or a client, who uses shared endpoints through a host.
 */
export type TeamAccess = 'admin' | 'host' | 'client';

export interface OrgMember {
  readonly person: OrgPerson;
  /** `admin` or `member`. */
  readonly role: string;
  readonly external: boolean;
  readonly state: string;
  /** Absent from a Team Service that names no roles. */
  readonly access?: TeamAccess | null;
  /** The team a team's host serves; null for anybody else. */
  readonly hostTeam?: string | null;
}

export interface OrgTeam {
  readonly id: string;
  readonly org: string;
  readonly name: string;
  readonly role: string | null;
  /** What the person is to this team. */
  readonly access?: TeamAccess | null;
  readonly members: readonly { readonly person: OrgPerson; readonly role: string; readonly access?: TeamAccess | null }[];
}

/** A company or a group (docs/teams.md §6). */
export interface Org {
  readonly id: string;
  /** `company` or `group`. */
  readonly kind: string;
  readonly name: string;
  /** The person's role; null for a company of their domain they may ask to join. */
  readonly role: string | null;
  /** What the person is to it. */
  readonly access?: TeamAccess | null;
  readonly allowExternal: boolean;
  readonly version: string;
  readonly sources: readonly { readonly id: string; readonly provider: string; readonly domain: string | null; readonly tenant: string | null }[];
  readonly members: readonly OrgMember[];
  readonly teams: readonly OrgTeam[];
  /** Members it may have (5 unless support raised it), and members plus pending invitations now. */
  readonly memberLimit: number;
  readonly memberCount: number;
}

export interface OrgInvitation {
  readonly id: string;
  readonly org: string;
  readonly orgName: string;
  readonly kind: string;
  readonly role: string;
  readonly invitedBy: string;
  readonly expiresAt: Iso | null;
}

export interface JoinRequest {
  readonly id: string;
  readonly person: OrgPerson;
  readonly createdAt: Iso | null;
}

export interface ShareGrant {
  readonly id: string;
  readonly share: string;
  readonly person: string | null;
  readonly email: string | null;
  readonly external: boolean;
  readonly state: string;
  readonly expiresAt: Iso;
  readonly windowOpen: boolean;
  readonly windowUntil: Iso | null;
  readonly sessions: number;
  /** For a copy: until when the lease this computer issued lets it run. Absent on older cores. */
  readonly leaseUntil?: Iso | null;
  /** For a copy: whether the recipient's GateRook confirmed the share's current package. */
  readonly delivered?: boolean;
}

/** A share this computer offers. */
export interface Share {
  readonly id: string;
  readonly org: string;
  readonly team: string | null;
  readonly endpointId: string | null;
  /** The endpoint's slug; null when the endpoint is gone. */
  readonly endpoint: string | null;
  /** `remote`: teammates call the tools through this computer; `copy`: a sealed copy runs on their computer. */
  readonly mode: string;
  readonly env: string;
  readonly title: string;
  /** `anytime` (approved people connect at any time) or `ask` (they ask before each use). */
  readonly access: 'anytime' | 'ask';
  /** `auto` (tools added to the endpoint are shared) or `confirm` (they wait for the person). */
  readonly updates: 'auto' | 'confirm';
  /**
   * Who approves teammates' calls: `host` (this computer's modes hold them for approval here) or `recipient` (this
   * computer runs what arrives; only the teammate's own GateRook asks its person).
   */
  readonly approvals: 'host' | 'recipient';
  /** `active`, `paused` or `revoked`. */
  readonly state: string;
  readonly expiresAt: Iso;
  readonly version: number;
  readonly grants: readonly ShareGrant[];
  /** Tools on the endpoint that the share doesn't offer yet, as `tool on connection`. */
  readonly newTools: readonly string[];
  /** How many tools the share offers, and how many of them run without anyone's approval (ceiling Bypass). */
  readonly tools: number;
  readonly bypass: number;
}

/** A request to a share, as this computer verified it. */
export interface ShareRequest {
  readonly id: string;
  readonly share: string;
  /** The share's title. */
  readonly title: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly organization: string | null;
  readonly provider: string | null;
  readonly external: boolean;
  readonly newDevice: boolean;
  readonly device: string | null;
  readonly securityCode: string | null;
  readonly state: string;
  /** Why it can't be approved, or null. */
  readonly problem: string | null;
}

export interface NewShare {
  readonly endpoint: string;
  readonly org: string;
  readonly team: string | null;
  readonly title: string;
  /** `remote` (the default), or `copy`: outside production, a sealed copy runs on each recipient's computer. */
  readonly mode: 'remote' | 'copy';
  readonly invitees: readonly { readonly address: string; readonly external: boolean }[];
  /** `ceiling`: the most a teammate's call of the tool may run in: `READ_ONLY`, `APPROVAL` or `BYPASS`. */
  readonly tools: readonly { readonly connection: string; readonly tool: string; readonly ceiling: string }[];
  readonly access: 'anytime' | 'ask';
  readonly updates: 'auto' | 'confirm';
  readonly approvals: 'host' | 'recipient';
  readonly expiresAt: Iso | null;
}

/** Someone asking to join an organization the person administers. */
export interface InboxJoin {
  readonly id: string;
  readonly org: string;
  readonly orgName: string;
  readonly name: string;
  readonly email: string;
  readonly at: Iso | null;
}

/** An admin asking this computer to be a proxy of an organization. */
export interface InboxProxyAsk {
  readonly org: string;
  readonly orgName: string;
  readonly roles: readonly string[];
  /** The admin's address, as their identity provider vouches for it. */
  readonly admin: string | null;
  readonly until: Iso | null;
  /** The team the host serves; null for the whole organization. */
  readonly team?: string | null;
  readonly teamName?: string | null;
}

/** A share a teammate offers to the signed-in person, as this computer verified it (docs/teams.md §6). */
export interface ShareOffer {
  readonly invitation: string;
  readonly share: string;
  readonly title: string;
  /** `remote` or `copy` (a sealed copy that runs on this computer). */
  readonly mode?: string | null;
  readonly env: string;
  /** The address the host's identity provider vouches for, and the name they chose. */
  readonly host: string | null;
  readonly hostName: string | null;
  /** The host isn't of the person's own work domain or tenant. */
  readonly external: boolean;
  /**
   * The host's device, the offer's hash and the host's certificate: accepting names all three, so what was shown is
   * what is accepted.
   */
  readonly device: string | null;
  readonly offer: string | null;
  readonly certificate: string | null;
  readonly securityCode: string | null;
  /** `ask`: the host is asked before each use. */
  readonly access: string | null;
  /** `host`: the host approves what needs approval; `recipient`: this computer asks its own person. */
  readonly approvals: string | null;
  readonly expiresAt: Iso | null;
  /** Why it can't be accepted, or null. */
  readonly problem: string | null;
}

/** A share this computer asked for or received (`GET /api/teams/received`). */
export interface ReceivedShare {
  /** The grant's id once approved, the request's before. */
  readonly id: string;
  readonly grant: string | null;
  readonly title: string;
  readonly env: string;
  readonly host: string | null;
  readonly hostName: string | null;
  readonly external: boolean;
  /**
   * `waiting` (the host hasn't answered), `denied`, `unanswered`, `failed` (the request never left), `ready`
   * (approved, in no endpoint yet), `added` (its tools are in an endpoint), `revoked` or `expired`.
   */
  readonly state: string;
  /** Why it ended: `source-revoked`, `removed-here`, `device-removed`, `expired`, or null. */
  readonly reason: string | null;
  readonly securityCode: string | null;
  readonly approvals: string | null;
  readonly access: string | null;
  readonly expiresAt: Iso | null;
  readonly at: Iso | null;
  readonly endedAt: Iso | null;
  /** The connection that brings its tools, and the endpoints of this computer they are in. */
  readonly connection: string | null;
  readonly endpoints: readonly string[];
  /** A session to the host's computer is open right now. */
  readonly connected: boolean;
  /** `remote` or `copy`. Absent on older cores. */
  readonly mode?: string;
  /**
   * For a copy: what became of it. A copy's `state` is `delivering` until its package arrives, then `ready`, then
   * `added`.
   */
  readonly copy?: CopyState | null;
}

/** What became of a copy this computer received. */
export interface CopyState {
  /** The share version of the package held here (0 while none arrived), and its hash: Update names both. */
  readonly version: number;
  readonly hash: string | null;
  /** The version its endpoint was made from, or null until it is added. */
  readonly applied: number | null;
  readonly endpoint: string | null;
  /** Its lease ran out: it serves nothing until the person who shared it renews it. */
  readonly suspended: boolean;
  readonly leaseUntil: Iso | null;
  /** A later version waits for the person's review. */
  readonly update: boolean;
  /**
   * This computer holds it as a host of the team or organization it was given for, and serves it to their clients by
   * remote access. Absent on older cores.
   */
  readonly hosted?: boolean;
}

/** What adding a received copy brings: its endpoint, connections (with how far they reach) and warnings. */
export interface CopyPreview {
  /** The package shown: adding names it, so what is added is what was shown. */
  readonly version: number;
  readonly hash: string;
  readonly endpoint: { readonly slug: string; readonly description: string | null; readonly access: string };
  readonly suggestedSlug: string;
  readonly connections: readonly {
    readonly id: string;
    readonly name: string;
    readonly type: string;
    readonly env: string;
    readonly secretCount: number;
    readonly templateCount: number;
    readonly supported: boolean;
    /** `this-computer`, `private-network`, `ssh-tunnel` or `internet`. */
    readonly reach: string;
    /** It needs setup only this computer can do, which a copy can't take: it stays off. */
    readonly needsSetup: boolean;
    readonly tools: readonly { readonly toolKey: string; readonly mode: string }[];
    readonly warnings: readonly string[];
  }[];
  readonly warnings: readonly string[];
}

/** What adding or updating a copy made. */
export interface AddedCopy {
  readonly endpoint: string;
  readonly connections: readonly string[];
  readonly warnings: readonly string[];
}

/** What adding a received share to an endpoint did. */
export interface AddedShare {
  readonly connection: string;
  readonly endpoint: string;
  readonly tools: number;
  /** How many of `tools` are the shared endpoint's own (listing its connections, asking about an approval). */
  readonly endpointTools?: number;
  /** Tools of the share that couldn't be offered here, each with why. */
  readonly skipped: readonly string[];
  /** What adding them warns of (production, external tools). Absent on older cores. */
  readonly warnings?: readonly string[];
}

/** `GET /api/teams/inbox`: everything that waits for the person's decision. */
export interface TeamInbox {
  /** Requests to shares; one with a `problem` can only be declined. */
  readonly requests: readonly ShareRequest[];
  readonly windows: readonly WindowRequest[];
  /** Shares offered to the person. Absent on a core without the recipient's side. */
  readonly offers?: readonly ShareOffer[];
  readonly invitations: readonly OrgInvitation[];
  readonly joins: readonly InboxJoin[];
  readonly proxies: readonly InboxProxyAsk[];
  /** How many of them the person can decide on. */
  readonly count: number;
  /** False when a part couldn't be read (the Team Service didn't answer): more may wait. */
  readonly complete: boolean;
}

/** A proxy of an organization (docs/teams.md §6): a relay, a serving proxy, or both. */
export interface OrgProxy {
  readonly account: string;
  readonly name: string;
  readonly email: string;
  readonly device: string | null;
  /** `relay`, `serve`. */
  readonly roles: readonly string[];
  readonly team: string | null;
  /** `designated` (waiting for the member), `active` or `withdrawn`. */
  readonly state: string;
  readonly online: boolean;
  readonly until: Iso | null;
}

/** A proxy role this computer accepted. */
export interface ProxyRole {
  readonly org: string;
  readonly roles: readonly string[];
  readonly team: string | null;
  readonly state: string;
  readonly until: Iso | null;
}

export interface RelayedSession {
  readonly session: string;
  readonly org: string;
  readonly bytes: number;
  readonly since: Iso;
}

export interface WindowRequest {
  readonly grant: string;
  readonly share: string;
  readonly title: string;
  /** The address the teammate's identity provider vouched for when they were approved. */
  readonly person: string | null;
  /** The name they chose: shown beside the address, never instead of it. */
  readonly name?: string | null;
  readonly at: Iso;
}

/** GateRook Teams: the account, companies and groups, and shares (`/api/teams/*`, `/api/orgs/*`). */
@Injectable({ providedIn: 'root' })
export class TeamsApi {
  private readonly api = inject(ApiClient);

  status(): Promise<TeamsStatus> {
    return this.api.get<TeamsStatus>('/api/teams/status');
  }

  /** `account`: `same` keeps this computer's key for the account it serves, `new` signs in another account. */
  startSignIn(provider: string, account: 'same' | 'new'): Promise<TeamSignIn> {
    return this.api.post<TeamSignIn>('/api/teams/sign-ins', { provider, account });
  }

  signIn(id: string): Promise<TeamSignIn> {
    return this.api.get<TeamSignIn>(`/api/teams/sign-ins/${encodeURIComponent(id)}`);
  }

  cancelSignIn(id: string): Promise<void> {
    return this.api.delete<void>(`/api/teams/sign-ins/${encodeURIComponent(id)}`);
  }

  signOut(removeDevice: boolean): Promise<void> {
    return this.api.post<void>('/api/teams/sign-out', { removeDevice });
  }

  devices(): Promise<TeamDevice[]> {
    return this.api.get<TeamDevice[]>('/api/teams/devices');
  }

  /** What waits for the person; `fresh` reads the Team Service again instead of the last few seconds' answer. */
  inbox(fresh = false): Promise<TeamInbox> {
    return this.api.get<TeamInbox>('/api/teams/inbox', fresh ? { fresh: 'true' } : undefined);
  }

  orgs(): Promise<Org[]> {
    return this.api.get<Org[]>('/api/orgs');
  }

  org(id: string): Promise<Org> {
    return this.api.get<Org>(`/api/orgs/${encodeURIComponent(id)}`);
  }

  createOrg(name: string, kind: 'company' | 'group'): Promise<Org> {
    return this.api.post<Org>('/api/orgs', { name, kind });
  }

  setExternal(org: Org, allowExternal: boolean): Promise<Org> {
    return this.api.patch<Org>(`/api/orgs/${encodeURIComponent(org.id)}`, { allowExternal, version: org.version });
  }

  deleteOrg(id: string): Promise<void> {
    return this.api.delete<void>(`/api/orgs/${encodeURIComponent(id)}`);
  }

  bindSource(org: string): Promise<unknown> {
    return this.api.post<unknown>(`/api/orgs/${encodeURIComponent(org)}/sources`);
  }

  invite(org: string, addresses: readonly string[], role: 'member' | 'admin'): Promise<void> {
    return this.api.post<void>(`/api/orgs/${encodeURIComponent(org)}/invitations`, { addresses, role });
  }

  setRole(org: string, account: string, role: string): Promise<OrgMember> {
    return this.api.patch<OrgMember>(`/api/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(account)}`,
      { role });
  }

  removeMember(org: string, account: string): Promise<void> {
    return this.api.delete<void>(`/api/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(account)}`);
  }

  leave(org: string): Promise<void> {
    return this.api.post<void>(`/api/orgs/${encodeURIComponent(org)}/leave`);
  }

  askToJoin(org: string): Promise<void> {
    return this.api.post<void>(`/api/orgs/${encodeURIComponent(org)}/join-requests`);
  }

  joinRequests(org: string): Promise<JoinRequest[]> {
    return this.api.get<JoinRequest[]>(`/api/orgs/${encodeURIComponent(org)}/join-requests`);
  }

  decide(request: string, approve: boolean): Promise<void> {
    return this.api.post<void>(`/api/org-join-requests/${encodeURIComponent(request)}/decision`, { approve });
  }

  invitations(): Promise<OrgInvitation[]> {
    return this.api.get<OrgInvitation[]>('/api/org-invitations');
  }

  acceptInvitation(id: string): Promise<Org> {
    return this.api.post<Org>(`/api/org-invitations/${encodeURIComponent(id)}/acceptance`);
  }

  declineInvitation(id: string): Promise<void> {
    return this.api.post<void>(`/api/org-invitations/${encodeURIComponent(id)}/decline`);
  }

  createTeam(org: string, name: string): Promise<OrgTeam> {
    return this.api.post<OrgTeam>(`/api/orgs/${encodeURIComponent(org)}/teams`, { name });
  }

  deleteTeam(org: string, team: string): Promise<void> {
    return this.api.delete<void>(`/api/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(team)}`);
  }

  setTeamMember(org: string, team: string, account: string, role: 'admin' | 'member'): Promise<void> {
    return this.api.put<void>(`/api/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(team)}/members/`
      + encodeURIComponent(account), { role });
  }

  removeTeamMember(org: string, team: string, account: string): Promise<void> {
    return this.api.delete<void>(`/api/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(team)}/members/`
      + encodeURIComponent(account));
  }

  shares(): Promise<Share[]> {
    return this.api.get<Share[]>('/api/teams/shares');
  }

  /** Starts confirming who the signed-in person is again, in the browser like a sign-in. */
  reconfirm(): Promise<TeamSignIn> {
    return this.api.post<TeamSignIn>('/api/teams/reconfirmations', {});
  }

  /** What this computer asked for and received from teammates. */
  received(): Promise<ReceivedShare[]> {
    return this.api.get<ReceivedShare[]>('/api/teams/received');
  }

  /**
   * Starts accepting an offer: the person confirms who they are in the browser (the returned flow, opened like a
   * sign-in), then this computer asks the host. `device` and `offer` are the ones the person was shown.
   */
  acceptOffer(o: ShareOffer): Promise<TeamSignIn> {
    return this.api.post<TeamSignIn>(`/api/teams/invitations/${encodeURIComponent(o.invitation)}/acceptance`,
      { device: o.device, offer: o.offer, certificate: o.certificate });
  }

  declineOffer(invitation: string): Promise<void> {
    return this.api.post<void>(`/api/teams/invitations/${encodeURIComponent(invitation)}/decline`);
  }

  /** Adds a received share's tools to an endpoint; `prefix` names its tools the first time (null: from its title). */
  useReceived(grant: string, endpoint: string, prefix: string | null): Promise<AddedShare> {
    return this.api.post<AddedShare>(`/api/teams/received/${encodeURIComponent(grant)}/endpoints`, { endpoint, prefix });
  }

  /** What adding a received copy brings, for the person's review; none of its settings. */
  copyPreview(grant: string): Promise<CopyPreview> {
    return this.api.get<CopyPreview>(`/api/teams/received/${encodeURIComponent(grant)}/copy`);
  }

  /**
   * Adds a received copy as an endpoint of this computer, named `endpoint` (null: as its package suggests): the
   * package of `version` and `hash` its review showed.
   */
  addCopy(grant: string, endpoint: string | null, version: number, hash: string): Promise<AddedCopy> {
    return this.api.post<AddedCopy>(`/api/teams/received/${encodeURIComponent(grant)}/copy`, { endpoint, version, hash });
  }

  /** Applies the later version of a received copy that waits for review: the one of `version` and `hash`. */
  updateCopy(grant: string, version: number, hash: string): Promise<AddedCopy> {
    return this.api.post<AddedCopy>(`/api/teams/received/${encodeURIComponent(grant)}/copy/update`, { version, hash });
  }

  /** Takes back a request that waits, removes a share that is live (the host is told), or forgets one that ended. */
  removeReceived(id: string): Promise<void> {
    return this.api.delete<void>(`/api/teams/received/${encodeURIComponent(id)}`);
  }

  createShare(share: NewShare): Promise<Share> {
    return this.api.post<Share>('/api/teams/shares', share);
  }

  requests(share: string): Promise<ShareRequest[]> {
    return this.api.get<ShareRequest[]>(`/api/teams/shares/${encodeURIComponent(share)}/requests`);
  }

  deny(request: string): Promise<void> {
    return this.api.post<void>(`/api/teams/requests/${encodeURIComponent(request)}/denial`);
  }

  /**
   * Makes a share stricter: the host approves calls again, people ask before each use, new tools wait. Loosening is
   * a team action the person confirms in the desktop app.
   */
  stricter(share: string, settings: { approvals?: 'host'; access?: 'ask'; updates?: 'confirm' }): Promise<Share> {
    return this.api.patch<Share>(`/api/teams/shares/${encodeURIComponent(share)}`, settings);
  }

  /** Pauses a share. Resuming gives access back: that is a team action the person confirms in the desktop app. */
  pause(share: string): Promise<Share> {
    return this.api.post<Share>(`/api/teams/shares/${encodeURIComponent(share)}/pause`);
  }

  revoke(share: string): Promise<void> {
    return this.api.post<void>(`/api/teams/shares/${encodeURIComponent(share)}/revocation`);
  }

  revokeGrant(grant: string): Promise<void> {
    return this.api.post<void>(`/api/teams/grants/${encodeURIComponent(grant)}/revocation`);
  }

  closeWindow(grant: string): Promise<ShareGrant> {
    return this.api.delete<ShareGrant>(`/api/teams/grants/${encodeURIComponent(grant)}/window`);
  }

  windowRequests(): Promise<WindowRequest[]> {
    return this.api.get<WindowRequest[]>('/api/teams/window-requests');
  }

  proxies(org: string): Promise<OrgProxy[]> {
    return this.api.get<OrgProxy[]>(`/api/orgs/${encodeURIComponent(org)}/proxies`);
  }

  /** Asks a member to host (roles `relay` and `serve`) for the organization, or for `team`. */
  designate(org: string, account: string, roles: readonly string[], team: string | null = null): Promise<void> {
    return this.api.put<void>(`/api/orgs/${encodeURIComponent(org)}/proxies/${encodeURIComponent(account)}`,
      { roles, team, until: null });
  }

  withdrawProxy(org: string, account: string): Promise<void> {
    return this.api.delete<void>(`/api/orgs/${encodeURIComponent(org)}/proxies/${encodeURIComponent(account)}`);
  }

  proxyRoles(): Promise<ProxyRole[]> {
    return this.api.get<ProxyRole[]>('/api/teams/proxy-roles');
  }

  stopProxy(org: string): Promise<void> {
    return this.api.post<void>(`/api/teams/proxy-roles/${encodeURIComponent(org)}/stop`);
  }

  relays(): Promise<RelayedSession[]> {
    return this.api.get<RelayedSession[]>('/api/teams/relays');
  }
}
