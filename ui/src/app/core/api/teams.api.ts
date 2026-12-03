import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client';
import { isApiError } from './api-error';
import { Iso } from './types';

/** The local core's problem category for a Teams session that needs the same identity again. */
export function teamRevalidationRequired(error: unknown): boolean {
  if (!isApiError(error) || error.status !== 409) return false;
  const type = error.problem?.['type'];
  return type === 'urn:gaterook:teams:revalidation-required'
    || ((!type || type === 'about:blank') && error.title === 'Confirm the sign-in');
}

/** The service is waiting for a fresh proof; the signed-in device retries without user interaction. */
export function teamRevalidationPending(error: unknown): boolean {
  return isApiError(error) && error.status === 409 && error.problem?.['type'] === 'urn:gaterook:teams:revalidation-pending';
}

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
  /** Whether the core is waiting for silent identity verification. Older cores omit this field. */
  readonly verificationPending?: boolean;
}

/** `GET /api/teams/status`. */
export interface TeamsStatus {
  /** The core accepts audience-based shares and enforces each participant’s host or client role. */
  readonly participantRoles?: boolean;
  readonly shareAudienceChanges?: boolean;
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
  /**
   * `waiting` (in the browser), `code-sent` (an emailed code is awaited), `signed-in`, `confirmed` (a confirmation went
   * through), `failed`, `cancelled` or `expired`.
   */
  readonly state: string;
  /** `google`, `entra`, `email` (a code GateRook emails) or a development build's `test`. */
  readonly provider: string;
  readonly message: string | null;
  readonly email: string | null;
  /** `sign-in`, or `confirm`: the signed-in person confirms who they are for one action (accepting a share). */
  readonly kind?: string;
  /** A sign-in by emailed code: until when its code can be typed. The code itself never comes back. */
  readonly codeExpiresAt?: Iso | null;
  /** A sign-in by emailed code: from when another code may be asked for. */
  readonly resendAfter?: Iso | null;
}

/**
 * `GET /api/teams/mail-domains`: the domains where anyone can get an address, so an address there names a person and
 * never a company, and those of them whose addresses a sign-in GateRook accepts vouches for.
 */
export interface MailDomains {
  readonly publicDomains: readonly string[];
  readonly signInVouches: readonly string[];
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
  /** The organizations whose verified history has this computer sign for the person, outside their admins. */
  readonly signsIn: readonly string[];
  /** The organizations whose verified history keeps it as one of the person's admin computers: it can't be removed. */
  readonly admin: readonly TeamDeviceAdmin[];
}

/**
 * An organization that keeps another computer of the person as an admin computer (docs/teams.md §3): what to do
 * before it can be removed, in the core's words, and whether this computer can sign that change.
 */
export interface TeamDeviceAdmin {
  readonly org: string;
  readonly name: string;
  readonly words: string;
  readonly fromHere: boolean;
  /** How many admins' signatures that change takes, when this computer can sign it. */
  readonly need: string | null;
}

/** Another computer removed from the account: where this computer took it out of the history, where an admin's will. */
export interface RemovedTeamDevice {
  readonly device: string;
  readonly name: string;
  readonly takenOut: readonly string[];
  readonly waiting: readonly string[];
}

/**
 * A person as an organization's history knows them (docs/teams.md §6). `id` names them in this app's routes: a
 * digest of the identity provider's account key, 43 characters. `email` is the address the history holds for them.
 */
export interface OrgPerson {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly organization: string | null;
  readonly provider: string;
}

/**
 * What someone is to an organization or team (docs/teams.md §6): an admin, a host (an accepted designation to serve),
 * or a client, who uses shared endpoints through a host.
 */
export type TeamAccess = 'admin' | 'host' | 'client';

/** A tool's ceiling as a share decides it: `OFF` is not shared, the others are the modes it runs in. */
export type ShareCeiling = 'OFF' | 'READ_ONLY' | 'APPROVAL' | 'BYPASS';

/**
 * One tool of a share's endpoint as the share's owner may set it after sharing: the endpoint's own mode of it, the
 * share's ceiling, whether it may run Read only, whether it changes data, and whether it came to the endpoint after the
 * share decided (`added`).
 */
export interface ShareToolChoice {
  readonly connection: string;
  readonly type: string;
  readonly tool: string;
  readonly endpointMode: ShareCeiling;
  readonly ceiling: ShareCeiling;
  readonly readOnlyAllowed: boolean;
  readonly mutating: boolean;
  readonly added: boolean;
}

/** One tool of a share to change, by its connection's name and its own. */
export interface ShareToolChange {
  readonly connection: string;
  readonly tool: string;
  readonly ceiling: ShareCeiling;
}

export interface OrgMember {
  readonly person: OrgPerson;
  /** `admin` or `member`. */
  readonly role: string;
  readonly external: boolean;
  readonly state: string;
  readonly access?: TeamAccess | null;
  /** The team a team's host serves; null for anybody else. */
  readonly hostTeam?: string | null;
  /**
   * The computer the history names for them (the one they joined from, or the one an admin put in its place) was
   * removed from their account: what they sign themselves counts only from an admin computer or the computer of their
   * host role until an admin puts another computer of theirs in its place. Absent on older cores.
   */
  readonly computerRemoved?: boolean;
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

/**
 * A computer an admin signs the organization's changes from. `member`: the admin, as {@link OrgPerson.id}.
 * `removed`: the Team Service says it was removed from the admin's account; the history names it until an admin takes
 * it out. Absent on older cores.
 */
export interface OrgSigner {
  readonly device: string;
  readonly member: string;
  readonly address: string;
  readonly thisComputer: boolean;
  readonly removed?: boolean;
}

/** The organization's key (docs/teams.md §11), as this computer verified it. */
export interface OrgKey {
  /** Member ID of the creator in the verified company history. Absent on older cores and groups. */
  readonly creatorMember?: string | null;
  /** Five groups of five digits, the same on every computer: what two people compare. */
  readonly companyCode: string;
  /** How many admins' computers a change to the admins needs. */
  readonly threshold: number;
  /** Whether a recovery code exists. */
  readonly recovery: boolean;
  readonly admins: readonly OrgSigner[];
  /** The time of the newest checkpoint this computer verified; null before the first. */
  readonly verifiedAt: Iso | null;
  /** `fork`, `invalid` or `late` when the history is no longer trusted; null otherwise. */
  readonly problem: string | null;
  /** Whether this computer signs for an admin. */
  readonly signsHere: boolean;
  /** Whether the history names this computer as the person's own: they leave or end a host role from such a one. */
  readonly namedHere: boolean;
  /**
   * Whether the history names no computer of the person's at all, though they are a member: the one it named was
   * removed from their account. Only an admin who puts another computer of theirs in its place lets them act. Absent
   * on older cores.
   */
  readonly namedNowhere?: boolean;
}

/**
 * An invitation to an organization that waits for its person. `invitedBy`: the inviter's address, when known.
 * `role`: `host` or `admin` when an admin gave the invitation that role from this computer, which gives it once they
 * join; null otherwise (they join as clients).
 */
export interface OrgWaiting {
  readonly id: string;
  readonly address: string;
  readonly external: boolean;
  readonly team: string | null;
  readonly teams?: readonly string[];
  readonly until: Iso;
  readonly invitedBy: string | null;
  readonly role?: string | null;
}

export function intendedTeamIds(invitation: OrgWaiting): readonly string[] {
  return invitation.teams ?? (invitation.team ? [invitation.team] : []);
}

/**
 * A Workspace domain or Entra tenant a company trusts, and how its history says it was added: `how` `create` (the
 * creator's own, when the company was made), `account` (an admin's own domain or tenant) or `trusted` (any other
 * domain an admin added), `by` the address of that admin, `at` when; `unicode` an internationalized domain as people
 * read it. One the company doesn't trust (the person's own, offered) has none of them.
 */
export interface OrgSource {
  readonly id: string;
  readonly provider: string;
  readonly domain: string | null;
  readonly tenant: string | null;
  readonly how?: 'create' | 'account' | 'trusted' | null;
  readonly by?: string | null;
  readonly at?: string | null;
  readonly unicode?: string | null;
}

/**
 * What a company's trusted-domain field shows its admin: their own domain or tenant while the company doesn't trust
 * it, the provider a typed domain is trusted for, the members whose computers must run a newer GateRook before a
 * domain that isn't the admin's own is trusted, and whether the team service takes such a domain at all.
 */
export interface OrgTrustedDomains {
  readonly own: OrgSource | null;
  readonly provider: string;
  readonly behind: readonly { readonly address: string; readonly devices: readonly { readonly name: string; readonly appVersion: string }[] }[];
  readonly serviceReady: boolean;
}

/** A company or a group (docs/teams.md §6). */
export interface Org {
  readonly id: string;
  /** `company` or `group`. */
  readonly kind: string;
  readonly name: string;
  /** The person's role, `admin` or `member`; null while it isn't known (the history doesn't confirm it yet). */
  readonly role: string | null;
  /** What the person is to it. */
  readonly access?: TeamAccess | null;
  readonly allowExternal: boolean;
  readonly version: string;
  readonly sources: readonly OrgSource[];
  readonly members: readonly OrgMember[];
  readonly teams: readonly OrgTeam[];
  /** Members it may have (5 unless support raised it), and members plus the invitations that wait now. */
  readonly memberLimit: number;
  readonly memberCount: number;
  /**
   * Whether this computer pinned the organization and verified its history. Until then nothing here is verified:
   * `key` is null, and members, teams and invitations are empty.
   */
  readonly followed: boolean;
  readonly key: OrgKey | null;
  readonly invitations: readonly OrgWaiting[];
  readonly multiTeamInvitations?: boolean;
  /** Whom hosts admit: `none` or `internal`. */
  readonly admissionHosts?: string | null;
  /** From this computer's verified organization history. Older cores use endpoint-owner approval. */
  readonly hostApproval?: 'owner' | 'admins' | null;
  /**
   * The history this computer verified names the person as a member, but the Team Service no longer serves them as
   * one and no entry that removed them could be verified: nothing changes on the service's word. Absent on older cores.
   */
  readonly unconfirmed?: boolean;
}

/**
 * An organization's policy as the history this computer verified holds it (docs/teams.md §6): every setting, at the
 * default where the history states none, and the `version` the history gives it.
 */
export interface OrgPolicy extends PolicySettings {
  readonly version: number;
}

/** A policy's settings: further settings by name, or a value (a switch, a whole number, one of a setting's words). */
export interface PolicySettings {
  readonly [name: string]: PolicySettings | boolean | number | string;
}

/**
 * What a person sees of an organization before this computer follows it (docs/teams.md §6): who administers it and
 * its company code. `genesis` is what following pins: accepting and following name it, so what was shown is what is
 * followed.
 */
export interface FirstContact {
  readonly org: string;
  readonly kind: string;
  readonly name: string;
  readonly companyCode: string;
  readonly genesis: string;
  readonly admins: readonly FirstContactAdmin[];
  readonly threshold: number;
  readonly recovery: boolean;
}

/**
 * An admin as the organization's first entries name them. `verified`: their identity provider's keys confirmed the
 * address just now; otherwise it is what the organization's own signers wrote.
 */
export interface FirstContactAdmin {
  readonly address: string;
  readonly organization: string | null;
  readonly computers: number;
  readonly verified: boolean;
}

/** An invitation of the signed-in person to an organization. */
export interface OrgInvitation {
  readonly id: string;
  readonly org: string;
  readonly orgName: string;
  readonly kind: string;
  readonly role: string;
  readonly invitedBy: string;
  readonly expiresAt: Iso | null;
}

/**
 * A change to an organization's admins that waits for more signatures, as this computer verified it: `op` and
 * `payload` are what its signatures carry, `signers` the computers that signed.
 */
export interface OrgProposal {
  readonly id: string;
  readonly org: string;
  /** `root.change`, `company.delete` or the original `org.delete`. */
  readonly op: string;
  /** Whether the creator signed the protected company deletion. */
  readonly creatorSigned?: boolean | null;
  /** The operation the signers sign: for `root.change` its `add`, `remove` and `k`. */
  readonly payload: Readonly<Record<string, unknown>> | null;
  readonly signers: readonly string[];
  readonly needed: number;
  readonly state: string;
  readonly expiresAt: Iso | null;
  /** This computer signed it. */
  readonly signedHere: boolean;
}

/**
 * One entry of an organization's history as this computer verified it: when the Team Service appended it, its
 * operation (`member.add`, `root.change`, …, docs/teams.md §11), who signed it (the address the history holds for
 * each signer, or "the recovery code") and the operation's fields.
 */
export interface OrgHistoryEntry {
  readonly seq: number;
  readonly operationId?: string;
  readonly at: Iso;
  readonly op: string;
  readonly signedBy: readonly string[];
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface CompanyAuditEvent {
  readonly id: string;
  readonly type: string;
  readonly at: Iso;
  readonly actor: string | null;
  readonly device: string | null;
  readonly target: string | null;
  readonly team: string | null;
  readonly data?: Readonly<Record<string, unknown>> | null;
}

/**
 * A computer of a member, for the admin who chooses which one takes a host role, or which one takes the place of the
 * one the history names for them.
 */
export interface OrgComputer {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly lastSeenAt: Iso | null;
  /** The history names it for the member already: as theirs, as an admin computer or as their host role's. */
  readonly named: boolean;
  /** The one the history names for the member: the one they joined from, or the one an admin put in its place. */
  readonly admittedFrom: boolean;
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

/** Roster selection at creation. Team IDs and email addresses name the selected subset for that kind. */
export interface ShareAudience {
  readonly kind: 'organization' | 'teams' | 'people';
  readonly teams: readonly string[];
  readonly addresses: readonly string[];
}

export interface ShareParticipant {
  readonly address: string;
  readonly role: 'host' | 'client';
}

/** Organization-wide display data for administrators, including shares managed from another computer. */
export interface DirectoryShare {
  readonly id: string;
  readonly root: string;
  readonly org: string;
  readonly title: string;
  readonly env: string;
  readonly mode: string;
  readonly state: string;
  readonly source: { readonly name: string; readonly email: string };
  readonly participants: readonly ShareParticipant[];
  readonly recipients: readonly { readonly address: string; readonly state: string }[];
}

export interface ManagedShare {
  readonly id: string;
  readonly title: string;
  readonly env: string;
  readonly revision: number;
  readonly assignmentRevision?: number;
  readonly audience: ShareAudience;
  readonly participants: readonly ShareParticipant[];
  readonly owner: string;
  readonly ownedHere: boolean;
  /** Whether the endpoint owner authorized credential delivery to hosts assigned under company policy. */
  readonly hostExchange?: boolean;
  readonly expiresAt: Iso;
}

export interface ShareRoleRequest {
  readonly id: string;
  readonly org: string;
  readonly root: string;
  readonly address: string;
  readonly role: ShareParticipant['role'];
  readonly revision: number;
  readonly state: string;
  readonly requester: string;
  readonly title?: string;
}

/** A share this computer offers. */
export interface Share {
  readonly root?: string | null;
  readonly revision?: number;
  readonly audience?: ShareAudience;
  readonly participants?: readonly ShareParticipant[];
  readonly services?: readonly string[];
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
  /** Current effective permissions in the restricted endpoint. Older cores return only the counts. */
  readonly toolAccess?: readonly { readonly connection: string; readonly tool: string; readonly mode: string }[] | null;
  /** The endpoint's tools as the share's owner may set them after sharing; empty for a route an admin's share decides. */
  readonly toolChoices?: readonly ShareToolChoice[];
  /**
   * The organization's name as the history this computer verified has it, which names an organization the Team
   * Service no longer lists, and whether that history says it was deleted. Absent on older cores.
   */
  readonly orgName?: string | null;
  readonly orgDeleted?: boolean;
  readonly deliveryPending?: boolean;
  readonly deliveryRejected?: boolean;
  /**
   * The connections the share leaves out because a copy can't take them to another computer, with the reason; also
   * the ones its last copy left out because what they read here changed since sharing. Absent on older cores.
   */
  readonly leftOut?: readonly { readonly connection: string; readonly reason: string }[];
}

/**
 * What a share that gives a copy takes from this computer (docs/teams.md §8), for the person sharing to confirm:
 * per connection what goes sealed, in words, or why it stays here. Only connections with something to say are
 * listed; `digest` is null when nothing is listed, and otherwise is what the share is made with.
 */
export interface TransferPlan {
  readonly connections: readonly TransferItem[];
  readonly digest: string | null;
}

/** One connection of a {@link TransferPlan}: `sends` what goes sealed, or `skip` why it stays on this computer. */
export interface TransferItem {
  readonly connection: string;
  readonly type: string;
  readonly sends: readonly string[];
  readonly skip: string | null;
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
  /** The organization's name when approving also makes this person a member of it. */
  readonly joinsOrg?: string | null;
  /** The team's name when approving also adds this person to the share's team. */
  readonly joinsTeam?: string | null;
}

/**
 * An invitation to a share this computer offers that waits for its person: they haven't asked from their GateRook yet.
 * Read from GateRook Teams each time, for the addresses this computer's own signed offer names.
 */
export interface ShareInvitation {
  readonly id: string;
  readonly share: string;
  readonly address: string;
  /** The share's own word that the person may be outside the sharer's organization. */
  readonly external: boolean;
  readonly expiresAt: Iso;
}

export interface NewShare {
  readonly audience?: ShareAudience;
  readonly participants?: readonly ShareParticipant[];
  readonly hostExchange?: boolean;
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
  /** The digest of the {@link TransferPlan} the person was shown, for a share that gives a copy. */
  readonly transfers?: string;
}

/**
 * An invitation to an organization the person administers, accepted by somebody whose address only a code GateRook
 * emailed vouches for (not Google or Microsoft), which waits for an admin to let them in. `email` is the address the
 * certificate of the computer they accepted from vouches for. `problem`: why they can't be let in; the invitation can
 * then only be withdrawn.
 */
export interface InboxAccepted {
  /** The invitation's id. */
  readonly id: string;
  readonly org: string;
  readonly orgName: string;
  readonly email: string;
  readonly at: Iso | null;
  readonly problem?: string | null;
}

/** An admin asking this computer to be a host (or a relay) of an organization. It names this very computer. */
export interface InboxProxyAsk {
  readonly org: string;
  readonly orgName: string;
  readonly roles: readonly string[];
  /** The address the organization's history holds for the admin who asked. */
  readonly admin: string | null;
  readonly until: Iso | null;
  /** The team the host serves; null for the whole organization. */
  readonly team?: string | null;
  readonly teamName?: string | null;
}

/**
 * A change to an organization's admins that another admin proposed and this computer can sign: who proposed it (the
 * address the history holds for them) and what it does, in the core's words.
 */
export interface InboxProposal {
  readonly op?: string;
  readonly creatorSigned?: boolean | null;
  readonly id: string;
  readonly org: string;
  readonly orgName: string;
  readonly by: string | null;
  readonly words: string;
  readonly expiresAt: Iso | null;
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
  readonly assignment?: { readonly root: string; readonly revision: number; readonly audience: ShareAudience; readonly participants: readonly ShareParticipant[] } | null;
  readonly org?: string;
  readonly share?: string;
  readonly services?: readonly string[] | null;
  /** Each shared service's connector type, by service name, as the host's catalog names it. Absent on older cores. */
  readonly serviceTypes?: Readonly<Record<string, string>> | null;
  readonly hostDevice?: string | null;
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
   * (approved, in no endpoint yet), `added` (its tools are in an endpoint), `standby` (an alternate host), `revoked` or `expired`.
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

/** Classification of a live WebRTC channel. It never carries candidate addresses or credentials. */
export interface PeerPath {
  readonly grant: string;
  readonly role: 'host' | 'recipient';
  readonly path: 'direct' | 'relay' | 'unknown';
  readonly since: Iso;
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
  readonly roleRequests?: readonly ShareRoleRequest[];
  /** Requests to shares; one with a `problem` can only be declined. */
  readonly requests: readonly ShareRequest[];
  readonly windows: readonly WindowRequest[];
  /** Shares offered to the person. Absent on a core without the recipient's side. */
  readonly offers?: readonly ShareOffer[];
  readonly invitations: readonly OrgInvitation[];
  /** Invitations accepted by emailed codes' people, waiting for this admin to let them in. Absent on older cores. */
  readonly accepted?: readonly InboxAccepted[];
  /** Admins asking this computer to be a host. */
  readonly proxies: readonly InboxProxyAsk[];
  /** Changes to admins that wait for this computer's signature. Absent on older cores. */
  readonly proposals?: readonly InboxProposal[];
  /** How many of them the person can decide on. */
  readonly count: number;
  /** False when a part couldn't be read (the Team Service didn't answer): more may wait. */
  readonly complete: boolean;
}

/**
 * A host or relay of an organization (docs/teams.md §6), as its history says. `account`: the member, as
 * {@link OrgPerson.id}; `device`: the one computer the role is for.
 */
export interface OrgProxy {
  readonly account: string;
  readonly name: string;
  readonly email: string;
  readonly device: string | null;
  /** `relay`, `serve`. */
  readonly roles: readonly string[];
  readonly team: string | null;
  /** `designated` (it waits for that computer), `active` or `ended`. */
  readonly state: string;
  readonly online: boolean;
  readonly until: Iso | null;
}

/** A host or relay role this computer accepted. `state`: `active` or `stopped`. */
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

/**
 * GateRook Teams: the account, companies and groups, and shares (`/api/teams/*`, `/api/orgs/*`). What gives someone
 * access or widens it has no route here: the desktop's main process runs it after the person confirmed it
 * (`DesktopBridge.teamActionResult`). That includes putting somebody in a team, turning external members on and
 * binding a domain or tenant.
 */
@Injectable({ providedIn: 'root' })
export class TeamsApi {
  private readonly api = inject(ApiClient);

  status(): Promise<TeamsStatus> {
    return this.api.get<TeamsStatus>('/api/teams/status');
  }

  /** `account`: `same` keeps this computer's key for the account it serves, `new` signs in another account. */
  startSignIn(provider: string, account: 'same' | 'new', address?: string): Promise<TeamSignIn> {
    return this.api.post<TeamSignIn>('/api/teams/sign-ins', address === undefined ? { provider, account }
      : { provider, account, address });
  }

  /** The emailed code of sign-in `id`, as the person typed it: it goes to GateRook's team service once. */
  submitCode(id: string, code: string): Promise<TeamSignIn> {
    return this.api.post<TeamSignIn>(`/api/teams/sign-ins/${encodeURIComponent(id)}/code`, { code });
  }

  /** Another emailed code for sign-in `id`; the earlier one stops working. */
  resendCode(id: string): Promise<TeamSignIn> {
    return this.api.post<TeamSignIn>(`/api/teams/sign-ins/${encodeURIComponent(id)}/resend`, {});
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

  /** Removes another computer of the signed-in account; this one goes with `signOut(true)`. */
  removeDevice(device: string): Promise<RemovedTeamDevice> {
    return this.api.delete<RemovedTeamDevice>(`/api/teams/devices/${encodeURIComponent(device)}`);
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

  shareDirectory(org: string): Promise<DirectoryShare[]> {
    return this.api.get<DirectoryShare[]>(`/api/orgs/${encodeURIComponent(org)}/shares`);
  }

  managedShares(org: string): Promise<ManagedShare[]> {
    return this.api.get<ManagedShare[]>(`/api/teams/orgs/${encodeURIComponent(org)}/managed-shares`);
  }

  shareRoleRequests(org: string): Promise<ShareRoleRequest[]> {
    return this.api.get<ShareRoleRequest[]>(`/api/teams/orgs/${encodeURIComponent(org)}/share-role-requests`);
  }

  declineShareRole(org: string, id: string): Promise<void> {
    return this.api.post<void>(`/api/teams/orgs/${encodeURIComponent(org)}/share-role-requests/${encodeURIComponent(id)}/decline`, {});
  }

  /** Who administers an organization and its company code, before this computer follows it. Nothing is kept. */
  firstContact(org: string): Promise<FirstContact> {
    return this.api.get<FirstContact>(`/api/orgs/${encodeURIComponent(org)}/first-contact`);
  }

  /** This computer follows the organization from now on; `genesis` is what the first-contact view showed. */
  follow(org: string, genesis: string): Promise<Org> {
    return this.api.post<Org>(`/api/orgs/${encodeURIComponent(org)}/follow`, { genesis });
  }

  /**
   * Turns external members off: it narrows, so it applies at once. Turning them on, and binding a domain or tenant,
   * are team actions the person confirms in the desktop app.
   */
  externalOff(org: string): Promise<Org> {
    return this.api.patch<Org>(`/api/orgs/${encodeURIComponent(org)}`, { allowExternal: false });
  }

  /** GateRook's public mail domains, and those of them whose addresses a sign-in vouches for (docs/teams.md §3). */
  mailDomains(): Promise<MailDomains> {
    return this.api.get<MailDomains>('/api/teams/mail-domains');
  }

  /** The organization's policy as this computer verified it: every setting, and the version it has. */
  orgPolicy(org: string): Promise<OrgPolicy> {
    return this.api.get<OrgPolicy>(`/api/orgs/${encodeURIComponent(org)}/policy`);
  }

  /**
   * Sets a policy as strict as the one in force, or stricter: the whole policy, with the `version` it was made from,
   * so that one made from an older version is refused. A looser one is a team action the person confirms in the
   * desktop app.
   */
  setOrgPolicy(org: string, policy: OrgPolicy): Promise<OrgPolicy> {
    return this.api.put<OrgPolicy>(`/api/orgs/${encodeURIComponent(org)}/policy`, policy);
  }

  /** Withdraws an invitation that waits. Inviting is a team action the person confirms in the desktop app. */
  uninvite(org: string, invitation: string): Promise<void> {
    return this.api.delete<void>(`/api/orgs/${encodeURIComponent(org)}/invitations/${encodeURIComponent(invitation)}`);
  }

  /** Removes a member, named by {@link OrgPerson.id}. */
  removeMember(org: string, member: string): Promise<void> {
    return this.api.delete<void>(`/api/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(member)}`);
  }

  /**
   * A member's active computers, for the admin who chooses which one takes a host role or the place of the one the
   * history names for them: that one first.
   */
  computers(org: string, member: string): Promise<OrgComputer[]> {
    return this.api.get<OrgComputer[]>(`/api/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(member)}/computers`);
  }

  leave(org: string): Promise<void> {
    return this.api.post<void>(`/api/orgs/${encodeURIComponent(org)}/leave`);
  }

  /**
   * The company's trusted-domain field: the admin's own domain or tenant while it isn't trusted, and who must update
   * GateRook before a domain that isn't theirs is trusted. Trusting one is a team action the person confirms.
   */
  domains(org: string): Promise<OrgTrustedDomains> {
    return this.api.get<OrgTrustedDomains>(`/api/orgs/${encodeURIComponent(org)}/domains`);
  }

  /** Removes a trusted domain or tenant from a company: it narrows, so it applies at once. Its members stay as they are. */
  removeSource(org: string, source: string): Promise<void> {
    return this.api.delete<void>(`/api/orgs/${encodeURIComponent(org)}/sources/${encodeURIComponent(source)}`);
  }

  invitations(): Promise<OrgInvitation[]> {
    return this.api.get<OrgInvitation[]>('/api/org-invitations');
  }

  /**
   * Accepts an invitation to `org` after the person looked at who administers it: `genesis` is what the
   * first-contact view showed. An admin's computer then completes the join.
   */
  acceptInvitation(id: string, org: string, genesis: string): Promise<Org> {
    return this.api.post<Org>(`/api/org-invitations/${encodeURIComponent(id)}/acceptance`, { org, genesis });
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

  removeTeamMember(org: string, team: string, member: string): Promise<void> {
    return this.api.delete<void>(`/api/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(team)}/members/`
      + encodeURIComponent(member));
  }

  /** The organization's history as this computer verified it, newest first. */
  history(org: string): Promise<OrgHistoryEntry[]> {
    return this.api.get<OrgHistoryEntry[]>(`/api/orgs/${encodeURIComponent(org)}/history`);
  }

  audit(org: string, after?: string): Promise<{ items: CompanyAuditEvent[]; next: string | null }> {
    return this.api.get(`/api/orgs/${encodeURIComponent(org)}/audit`, after ? { after } : undefined);
  }

  exportHistory(org: string, format: 'csv' | 'jsonl', saveToken: string | null): Promise<{ rows: number; content: string | null }> {
    return this.api.post(`/api/orgs/${encodeURIComponent(org)}/history/export`, { format, saveToken });
  }

  /** The changes to the admins that wait for signatures. Signing one is a team action. */
  proposals(org: string): Promise<OrgProposal[]> {
    return this.api.get<OrgProposal[]>(`/api/orgs/${encodeURIComponent(org)}/proposals`);
  }

  withdrawProposal(org: string, proposal: string): Promise<void> {
    return this.api.delete<void>(`/api/orgs/${encodeURIComponent(org)}/proposals/${encodeURIComponent(proposal)}`);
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

  peerPaths(): Promise<PeerPath[]> {
    return this.api.get('/api/teams/peer-paths');
  }

  /**
   * Starts accepting an offer: the person confirms who they are in the browser (the returned flow, opened like a
   * sign-in), then this computer asks the host. `device` and `offer` are the ones the person was shown.
   */
  acceptOffer(o: ShareOffer): Promise<TeamSignIn> {
    return this.api.post<TeamSignIn>(`/api/teams/invitations/${encodeURIComponent(o.invitation)}/acceptance`,
      { device: o.device, offer: o.offer, certificate: o.certificate, useSession: true });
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

  /** What sharing `tools` of `endpoint` takes to another computer when the share gives a copy; nothing is shared. */
  transferPlan(endpoint: string, tools: readonly { readonly connection: string; readonly tool: string }[]): Promise<TransferPlan> {
    return this.api.post<TransferPlan>('/api/teams/shares/transfers', { endpoint, tools });
  }

  requests(share: string): Promise<ShareRequest[]> {
    return this.api.get<ShareRequest[]>(`/api/teams/shares/${encodeURIComponent(share)}/requests`);
  }

  /** The invitations of the shares offered from this computer that wait for their people. */
  shareInvitations(): Promise<ShareInvitation[]> {
    return this.api.get<ShareInvitation[]>('/api/teams/shares/invitations');
  }

  /** Withdraws an invitation to a share that waits: it narrows who may ask, so it applies at once. */
  withdrawShareInvitation(share: string, invitation: string): Promise<void> {
    return this.api.delete<void>(`/api/teams/shares/${encodeURIComponent(share)}/invitations/${encodeURIComponent(invitation)}`);
  }

  deny(request: string): Promise<void> {
    return this.api.post<void>(`/api/teams/requests/${encodeURIComponent(request)}/denial`);
  }

  /**
   * Makes a share's tools stricter: a tool no longer shared, or one that runs less freely. Sharing a tool, or letting
   * one run more freely, is a team action the person confirms in the desktop app (`share-tools`).
   */
  narrowShareTools(share: string, tools: readonly ShareToolChange[]): Promise<Share> {
    return this.api.patch<Share>(`/api/teams/shares/${encodeURIComponent(share)}/tools`, { tools });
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

  /**
   * Ends a member's host or relay role: an admin's, or the member's own from a computer the history names for them.
   * Making someone a host is a team action the person confirms in the desktop app.
   */
  withdrawProxy(org: string, member: string): Promise<void> {
    return this.api.delete<void>(`/api/orgs/${encodeURIComponent(org)}/proxies/${encodeURIComponent(member)}`);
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
