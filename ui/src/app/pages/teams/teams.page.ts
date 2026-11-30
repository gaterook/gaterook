import { ChangeDetectionStrategy, Component, DestroyRef, Injector, afterNextRender, computed, effect, inject, input, linkedSignal, signal, untracked, viewChild, viewChildren } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { NgTemplateOutlet } from '@angular/common';
import { CompanySharing, companyEndpoints } from './company-sharing';
import { toSignal } from '@angular/core/rxjs-interop';
import { EnterpriseOverview } from './enterprise-overview';
import { CompanyActivity } from './company-activity';
import { CompanyTeamMembers } from './company-team-members';
import { InvitationTeamPicker } from './invitation-team-picker';
import { AddressTags, addresses, domainOf } from './address-tags';
import { CompanyShareAccess } from './company-share-access';
import { ActivityApi } from '../../core/api/activity.api';
import { EventStream } from '../../core/events/event-stream';
import { isApiError } from '../../core/api/api-error';
import { EndpointSummary, EndpointsApi, ToolGroup } from '../../core/api/endpoints.api';
import {
  AddedShare,
  CopyPreview,
  DirectoryShare,
  FirstContact,
  FirstContactAdmin,
  InboxAccepted,
  InboxProposal,
  InboxProxyAsk,
  ManagedShare,
  NewShare,
  Org,
  OrgComputer,
  OrgHistoryEntry,
  OrgInvitation,
  OrgMember,
  OrgPerson,
  OrgPolicy,
  OrgProposal,
  OrgProxy,
  OrgSource,
  OrgTrustedDomains,
  OrgTeam,
  OrgWaiting,
  intendedTeamIds,
  ProxyRole,
  ReceivedShare,
  RelayedSession,
  Share,
  ShareGrant,
  ShareAudience,
  ShareParticipant,
  ShareRoleRequest,
  ShareInvitation,
  ShareToolChange,
  ShareOffer,
  ShareRequest,
  RemovedTeamDevice,
  TeamAccess,
  TeamDevice,
  TeamDeviceAdmin,
  TeamsApi,
  TransferPlan,
  WindowRequest,
} from '../../core/api/teams.api';
import { DesktopBridge, IncomingConnections, TeamAction, TeamActionResult } from '../../core/desktop/desktop-bridge';
import { TeamsStore, emailCode, initials, providerName } from '../../core/stores/teams.store';
import { TimeService } from '../../core/time/time.service';
import { GwCopy } from '../../kit/copy';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { GwReveal } from '../../kit/reveal';
import { safeStorage } from '../../kit/storage';
import { GwTabs } from '../../kit/tabs';
import { ToastOptions, ToastService } from '../../kit/toast.service';
import {
  ENV_NAMES,
  ENV_SETTINGS,
  ORG_SETTINGS,
  POLICY_ENVS,
  POLICY_SETTINGS,
  PolicyEnv,
  PolicyObject,
  PolicyRow,
  SESSION_SETTINGS,
  allowedIn,
  changed,
  daysIn,
  loosened,
  numberErrors,
  rowLabel,
  settingOf,
  settingWords,
  valueAt,
  withValue,
} from './org-policy';
import { audienceRoster, shareParticipants } from './share-audience';
import { MODES } from '../../kit/elements/shared/dictionaries';
import { ShareAudienceSelect } from './share-audience-select';
import { SharePeoplePicker } from './share-people-picker';
import { adminOf, shareTeamsOf, sharesIn } from './share-rules';
import { HistoryLine, adminsCounted, historyLines, listed, memberNames, proposalWords } from './org-words';

/** Where people ask for more members until organizations can subscribe (docs/teams.md §6). */
export const SUPPORT = 'support@gaterook.com';

/**
 * How long an organization's history may go without a check before a share in it holds (docs/teams.md §7): a
 * production share, and any other.
 */
export const HISTORY_FRESH = { prodMs: 24 * 3_600_000, otherMs: 7 * 86_400_000 };

/** How many changes the History card shows at first, and how many "Load older changes" adds. */
export const HISTORY_PAGE = 15;

/** What a change to an organization's admins asks for (the `change` of an `org-root` team action). */
type RootChange = Extract<TeamAction, { kind: 'org-root' }>['change'];

/**
 * An invitation the person accepted that waits for an admin's computer. The core lists no such thing, so the page
 * remembers the ones it made, per account, and asks about each when it opens.
 */
export interface PendingJoin {
  readonly org: string;
  readonly name: string;
  /** The admins' addresses as the person was shown them: whose GateRook completes the join. */
  readonly admins: readonly string[];
}

const JOINING_KEY = 'gw.teams.joining';

function storedJoins(): Record<string, PendingJoin[]> {
  try {
    const all: unknown = JSON.parse(safeStorage.get(JOINING_KEY) ?? '{}');
    if (typeof all !== 'object' || all === null || Array.isArray(all)) return {};
    const out: Record<string, PendingJoin[]> = {};
    for (const [account, list] of Object.entries(all)) {
      if (!Array.isArray(list)) continue;
      // What storage holds is read like any other outside data: only the members this page wrote, in their shapes.
      out[account] = list.flatMap((j: unknown): PendingJoin[] => {
        const r = (typeof j === 'object' && j !== null ? j : {}) as Record<string, unknown>;
        const org = r['org'];
        const name = r['name'];
        if (typeof org !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(org) || typeof name !== 'string') return [];
        const admins = Array.isArray(r['admins']) ? r['admins'].filter((a): a is string => typeof a === 'string' && a.length <= 320).slice(0, 8) : [];
        return [{ org, name: name.slice(0, 200), admins }];
      }).slice(0, 20);
    }
    return out;
  } catch {
    return {};
  }
}

/** The accepted invitations this page remembers for `account`. */
export function rememberedJoins(account: string): PendingJoin[] {
  return storedJoins()[account] ?? [];
}

function rememberJoins(account: string, joins: readonly PendingJoin[]): void {
  const all = storedJoins();
  if (joins.length > 0) all[account] = [...joins];
  else delete all[account];
  safeStorage.set(JOINING_KEY, JSON.stringify(all));
}

/**
 * The recovery code in what the core answered to an action, when the desktop passed the answer on: base32 characters in five groups, or a legacy code; or null.
 */
export function recoveryCodeIn(answer: unknown): string | null {
  const code = typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>)['recoveryCode'] : null;
  return typeof code === 'string' && looksLikeRecoveryCode(code) ? code.trim() : null;
}

/** Whether `typed` has the form of a recovery code: 40 or 26 characters of its alphabet, spaces and dashes anywhere. */
export function looksLikeRecoveryCode(typed: string): boolean {
  return /^(?:[A-Za-z2-7]{40}|[A-Za-z2-7]{26})$/.test(typed.replace(/[\s-]/g, ''));
}

/** The format of the code that was issued, including earlier 26-character codes. */
export function writtenRecoveryCode(typed: string): string {
  const chars = typed.replace(/[\s-]/g, '').toUpperCase();
  return (chars.match(chars.length === 40 ? /.{1,8}/g : /.{1,5}/g) ?? []).join(' ');
}

/**
 * The groups of a recovery code the person types back to show they wrote it down: three of its full groups, picked
 * anew each time, in the code's order.
 */
export function groupsToCheck(code: string, random: () => number = Math.random): { readonly n: number; readonly group: string }[] {
  const all = writtenRecoveryCode(code).split(' ').map((group, i) => ({ n: i + 1, group }));
  const full = all.filter((g) => g.group.length > 1);
  const pool = full.length >= 3 ? full : all;
  const left = [...pool];
  const picked: typeof pool = [];
  while (picked.length < 3 && left.length > 0) {
    picked.push(...left.splice(Math.min(left.length - 1, Math.floor(random() * left.length)), 1));
  }
  return picked.sort((a, b) => a.n - b.n);
}

/** What teammates may do with a shared endpoint: its reads, its reads and changes, or tools chosen one by one. */
export type SharePreset = 'read' | 'all' | 'custom';

/** A tool a share can offer: a connection's tool, how it runs on this computer, and how it would for teammates. */
export interface Offerable {
  readonly connection: string;
  readonly tool: string;
  /** The tool's own mode on the endpoint: `READ_ONLY`, `APPROVAL` or `BYPASS`. */
  readonly mode: string;
  /** Whether the tool may run in Read only at all (a tool that only changes data can't). */
  readonly readOnly: boolean;
  /**
   * Whether the tool can change data at all: everything but a tool that declares it only reads, where that
   * declaration is GateRook's own or was confirmed. In Read only such a tool's changes wait for approval; when a
   * share leaves approvals to the recipient they run.
   */
  readonly changes: boolean;
  /**
   * How it runs for teammates: `OFF` (not shared), or the most a teammate's call may run in: `READ_ONLY` (reads run,
   * changes wait for approval), `APPROVAL` (every call waits) or `BYPASS` (nothing waits; never in production).
   */
  readonly ceiling: string;
}

/** How much a mode lets run without a person: Off nothing, Approval nothing unasked, Read only reads, Bypass all. */
const LOOSENESS: Readonly<Record<string, number>> = { OFF: 0, APPROVAL: 1, READ_ONLY: 2, BYPASS: 3 };

/** Whether a share may give `ceiling` to a tool: never looser than the tool is on this computer. */
export function ceilingAllowed(row: Offerable, ceiling: string, prod: boolean): boolean {
  if (ceiling === 'BYPASS' && prod) return false;
  if (ceiling === 'READ_ONLY' && !row.readOnly) return false;
  return (LOOSENESS[ceiling] ?? 9) <= (LOOSENESS[row.mode] ?? 0);
}

/** A question the page asks before something that can't be taken back, or that widens what others can do. */
interface Confirmation {
  readonly tone: 'danger' | 'warning';
  readonly icon: string;
  readonly title: string;
  readonly description: string;
  readonly action: string;
  /** Resolving false leaves the question open: the person said no in the desktop's prompt. */
  readonly run: () => Promise<boolean | void>;
}

const ACCESS_ENDS: readonly { readonly value: string; readonly label: string; readonly days: number }[] = [
  { value: '7', label: 'In 1 week', days: 7 },
  { value: '30', label: 'In 1 month', days: 30 },
  { value: '90', label: 'In 3 months', days: 90 },
  { value: '365', label: 'In 1 year', days: 365 },
];

/** How long the page keeps looking for the person's answer to their system's question about incoming connections. */
export const INCOMING_WATCH = { everyMs: 3000, times: 40 };
const INCOMING_ASKED = 'gw.teams.incomingRequested';
const RECENT_CALL_MS = 5 * 60_000;

/** A tool prefix as the core takes it: a lower-case letter, up to 14 more letters or digits, an underscore. */
export function validPrefix(prefix: string): boolean {
  return /^[a-z][a-z0-9]{0,14}_$/.test(prefix);
}

/** Why a share that was received has ended, in the person's words. */
export function endedBecause(r: Pick<ReceivedShare, 'state' | 'reason' | 'host'>): string {
  const who = r.host ?? 'The person who shared it';
  if (r.state === 'expired' || r.reason === 'expired') return 'Its time ran out';
  switch (r.reason) {
    case 'source-revoked': return `${who} stopped sharing it`;
    case 'removed-here': return 'You removed it';
    case 'device-removed': return `${who} removed the computer it was shared from`;
    case 'this-device-removed': return 'You removed this computer from GateRook Teams';
    case 'another-account': return 'Another account signed in on this computer';
    case 'lease-lapsed': return `${who}’s GateRook didn’t renew its lease in time`;
    case 'org-deleted': return 'The organization it was shared in was deleted';
    case 'org-abandoned': return 'The organization it was shared in has no admin left who could run it';
    case 'member-removed': case 'member-left': return 'You are no longer a member of the organization it was shared in';
    case 'team-deleted': return 'The team it was shared with was deleted';
    case 'team-removed': case 'team-left': return 'You are no longer in the team it was shared with';
    case 'host-ended': return 'This computer is no longer a host of the team it was given for';
    case 'account-deleted': return `${who} deleted their GateRook Teams account`;
    case 'device-revoked': return 'A computer it needs was removed from GateRook Teams';
    case 'computer-removed': return 'This computer was removed from your account';
    default: return 'It ended';
  }
}

/** Whether `address` looks like an email address: one `@`, something on both sides, a dot in the domain. */
export function looksLikeAddress(address: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address);
}

/** Connection types whose database is a file on this computer: a copy run on another computer finds nothing there. */

/**
 * What adding a received share to an endpoint brought, counted as the host's prompt counts it: the share's tools, and
 * the shared endpoint's own beside them (`3 tools of “bob-shop” and its endpoint’s own are in carol-shop`).
 */
export function addedTitle(added: Pick<AddedShare, 'tools' | 'endpointTools' | 'endpoint'>, title: string): string {
  const own = Math.min(added.endpointTools ?? 0, added.tools);
  const shared = added.tools - own;
  const count = shared === 1 ? '1 tool' : `${shared} tools`;
  return `${count} of “${title}”${own > 0 ? ' and its endpoint’s own' : ''} ${shared === 1 && own === 0 ? 'is' : 'are'} in ${added.endpoint}`;
}

/**
 * The tools a preset offers, each with the ceiling teammates' calls run under: `read` the endpoint's Read only
 * tools; `all` every tool that is on, where anything that isn't Read only waits for approval; `custom` the rows as
 * the person set them.
 */
export function offer(rows: readonly Offerable[], preset: SharePreset): Offerable[] {
  if (preset === 'custom') return [...rows];
  return rows.map((r) => {
    const reads = r.mode === 'READ_ONLY';
    return { ...r, ceiling: reads ? 'READ_ONLY' : preset === 'all' ? 'APPROVAL' : 'OFF' };
  });
}

export { addresses, domainOf } from './address-tags';

/** Addresses in a sentence: `a`, `a and b`, `a, b and c`, then `a, b and 3 more`. */
/**
 * What the page says once another computer was removed: where it stopped signing for the person, or where it stops
 * once an admin's computer takes it out of the history.
 */
export function removedBody(r: Pick<RemovedTeamDevice, 'takenOut' | 'waiting'>): string {
  if (r.waiting.length > 0) {
    return `Its sessions ended. It stops signing for you in ${listOf(r.waiting)} once an admin’s computer there takes it out of the history.`;
  }
  return r.takenOut.length > 0 ? `Its sessions ended, and it no longer signs for you in ${listOf(r.takenOut)}.`
    : 'Its sessions ended, and its key never signs in again.';
}

export function listOf(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length <= 3) return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
  return `${items.slice(0, 2).join(', ')} and ${items.length - 2} more`;
}

/**
 * Whether a company would invite `address` as external, as the core decides it: not at one of its domains, nor at the
 * domain of a member who belongs to one of its sources by their certificate (the team service learnt that domain
 * from their sign-in), when it has domains. One bound only to Entra tenants can't tell from an address, and invites
 * the rest as external while it admits external members; the person's certificate says it when they join.
 */
function outsideCompany(o: Org, address: string): boolean {
  if (o.kind !== 'company') return false;
  const domain = domainOf(address);
  const domains = o.sources.map((s) => s.domain?.toLowerCase()).filter((d): d is string => !!d);
  if (domains.includes(domain)) return false;
  const own = (p: OrgPerson) => !!p.organization && o.sources.some((s) => s.provider === p.provider && (s.domain ?? s.tenant) === p.organization);
  if (o.members.some((m) => own(m.person) && domainOf(m.person.email) === domain)) return false;
  return domains.length > 0 || o.allowExternal;
}

/**
 * Whether a failed team action was the team service refusing someone as outside the company: the core words both of
 * its refusals for that (codes `not-admitted` and `external`, TeamServiceWords) under this title, and the desktop
 * puts the title before the detail, as an API error's message does.
 */
function refusedAsOutside(error: string): boolean {
  return error.startsWith('Not allowed in this organization:');
}

/** The title of the alert in Share an endpoint when the endpoint wasn't shared. */
const SHARE_FAILED = "The endpoint wasn't shared.";

/**
 * Teams (docs/teams.md): signing in to GateRook Teams, what waits for the person's decision, the endpoints shared
 * from this computer, the companies and groups the person belongs to and administers, and the account's devices.
 *
 * What gives someone access or widens it (approving a request, loosening a share, sharing more tools; in an
 * organization: creating it, inviting and admitting people, making someone a host and accepting that, every change
 * to the admins, recovering admin access, turning external members on, binding a domain, putting someone in a team)
 * is confirmed in the desktop app: main shows the core's description in the operating system's verification prompt.
 * The page only names the action. What narrows (deny, pause, revoke, make a share stricter, remove a member, withdraw
 * an invitation, leave, turn external members off, take someone out of a team) happens here directly.
 *
 * An organization is its signed history (docs/teams.md §6): the page shows it as this computer verified it, says
 * when that stopped being possible, and offers what an admin signs only where this computer signs for one.
 */
@Component({
  selector: 'gw-teams-page',
  imports: [AddressTags, CompanyActivity, CompanyTeamMembers, InvitationTeamPicker, NgTemplateOutlet, EnterpriseOverview, CompanySharing, CompanyShareAccess, RouterLink, GwIcon, GwTabs, GwDialog, GwDialogClose, GwMenu, GwMenuTrigger, GwCopy, GwReveal, SharePeoplePicker, ShareAudienceSelect],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page', '[class.gw-page--full]': "companyView() === 'detail'" },
  templateUrl: './teams.page.html',
})
export class TeamsPage {
  /** Query parameter `org`: the company or group open on the People tab. */
  readonly org = input<string | null>(null);
  readonly company = input<string | null>(null);
  readonly view = input<string | null>(null);
  protected readonly logTab = linkedSignal({ source: () => [this.company(), this.view()], computation: ([, view]) => view === 'history' ? 'history' : 'activity' });
  protected selectLogTab(tab: string): void {
    const view = tab === 'tm-log-history' ? 'history' : 'activity';
    this.logTab.set(view);
    void this.router.navigate([], { relativeTo: this.route, queryParams: { view: view === 'history' ? view : null }, queryParamsHandling: 'merge' });
  }
  readonly teamId = input<string | null>(null);
  readonly companyView = input<'people' | 'members' | 'shares' | 'detail' | 'settings' | 'logs' | null>(null);
  protected readonly companyTitle = computed(() => {
    switch (this.companyView()) {
      case 'people': return 'Team';
      case 'members': return this.companyRecord()?.teams.find(t => t.id === this.teamId())?.name ?? 'Team members';
      case 'settings': return 'Company settings';
      case 'logs': return 'Logs';
      case 'shares': return 'Endpoint sharing';
      case 'detail': return 'Share details';
      default: return 'Overview';
    }
  });
  /** The line under a company page's title, in the kit's words. */
  protected readonly companyDescription = computed(() => {
    switch (this.companyView()) {
      case 'people': return 'Manage the people and teams you share endpoints with.';
      case 'members': {
        const c = this.companyRecord();
        const t = c?.teams.find(team => team.id === this.teamId());
        if (!c || !t) return null;
        const invited = c.invitations.filter(w => intendedTeamIds(w).includes(t.id)).length;
        return `${t.members.length} ${t.members.length === 1 ? 'member' : 'members'}${invited ? ` · ${invited} invited` : ''}`;
      }
      case 'shares': return 'See who can use each endpoint and where their requests run.';
      case 'settings': return 'Manage your company’s identity, admin access and sharing rules.';
      case 'logs': return 'Changes to your company’s team, shared endpoints and settings.';
      default: return null;
    }
  });
  readonly shareId = input<string | null>(null);
  readonly selected = input<string | null>(null);
  readonly direction = input<string | null>(null);
  protected readonly participantPending = signal<string | null>(null);
  private readonly rolesReload = signal(0);
  private readonly roleData = signal<{ org: string; account: string; managed: ManagedShare[]; requests: ShareRoleRequest[] } | null>(null);
  private readonly selectedRoleData = computed(() => {
    const data = this.roleData();
    return data && data.org === this.directoryFor() && data.account === this.shownAccount() && this.companyView() === 'detail' ? data : null;
  });
  protected readonly managedRoot = computed(() => this.selectedRoleData()?.managed.find(s => s.id === this.shareId()) ?? null);
  protected readonly pendingShareRoles = computed(() => {
    const listed = this.selectedRoleData()?.requests ?? [];
    const owned = this.inbox()?.roleRequests ?? [];
    const scoped = [...listed, ...owned].filter(r => r.org === this.company() && r.root === this.shareId() && r.state === 'pending');
    return [...new Map(scoped.map(r => [r.id, r])).values()];
  });
  private readonly roleEditor = computed(() => {
    const s = this.selectedShare();
    const c = this.companyRecord();
    if (!c?.key || c.key.problem || !['admin', 'owner'].includes(c.role ?? '') || !this.canConfirm()) return null;
    const delegated = c.hostApproval === 'admins';
    const mine = s && s.root === this.shareId() && s.id === s.root ? s : null;
    if (mine && (!delegated || mine.revision === 0)) {
      return c.key.signsHere && mine.audience && Array.isArray(mine.participants) && mine.revision != null && mine.state !== 'revoked'
        ? { id: mine.id, revision: mine.revision, local: true } : null;
    }
    const managed = this.managedRoot();
    if (!managed || (managed.ownedHere && !delegated) || (mine?.state ?? this.directoryRoot()?.state) !== 'active'
      || !(Date.parse(managed.expiresAt) > this.time.now())) return null;
    const authorized = c.key.signsHere || (!delegated && c.key.namedHere);
    return authorized ? { id: managed.id, revision: managed.revision, local: false } : null;
  });
  protected readonly editParticipants = computed(() => this.roleEditor() !== null);

  protected readonly editShareAudience = computed(() => {
    const source = this.selectedShare();
    return this.desktop.shareAudienceChanges && this.teams.status()?.shareAudienceChanges === true && this.editParticipants() && this.companyRecord()?.key?.signsHere
      && !!source && source.id === source.root && source.id === this.shareId() && (source.revision ?? 0) > 0;
  });

  protected async setShareAudience(audience: ShareAudience): Promise<void> {
    const share = this.selectedShare();
    if (!this.editShareAudience() || !share?.revision || this.participantPending() || this.prompting()) return;
    this.participantPending.set('audience');
    try {
      await this.confirmed({ kind: 'share-audience', share: share.id, revision: share.revision, audience }, async () => {
        this.rolesReload.update(n => n + 1);
        await Promise.all([this.reloadShares(), this.teams.refreshInbox(true)]);
        this.toasts.show({ tone: 'success', title: 'Share audience updated', body: share.title });
      });
    } finally {
      this.participantPending.set(null);
    }
  }

  protected async setParticipant(change: ShareParticipant): Promise<void> {
    const editor = this.roleEditor();
    if (!editor || this.prompting() || this.participantPending()) return;
    const waiting = this.pendingShareRoles().find(r => r.address === change.address);
    if (waiting && (this.companyRecord()?.hostApproval !== 'admins' || !this.managedRoot()?.hostExchange || waiting.role !== 'host' || change.role !== 'host')) return;
    const org = this.company();
    if (!org) return;
    const fields = { share: editor.id, address: change.address, role: change.role, revision: editor.revision };
    const firstOwnerCopy = change.role === 'host' && this.managedRoot()?.ownedHere && !this.managedRoot()?.hostExchange;
    const action: TeamAction = editor.local || firstOwnerCopy ? { kind: 'share-participant', ...fields } : { kind: 'org-share-participant', org, ...fields };
    this.participantPending.set(change.address);
    try {
      await this.confirmed(action, async answer => {
        this.rolesReload.update(n => n + 1);
        await this.reloadShares();
        if (action.kind === 'org-share-participant' && change.role === 'host') {
          if (answerState(answer) === 'approved') {
            this.toasts.show({ tone: 'success', title: 'Host access authorized', body: change.address + ' can receive the share from an available assigned host.' });
          } else {
            this.toasts.show({ tone: 'success', title: 'Host access requested', body: 'The endpoint owner can review host access for ' + change.address + '.' });
          }
        } else {
          this.toasts.show({ tone: 'success', title: 'Share role updated', body: change.address + ' is now a ' + change.role + '.' });
        }
      });
    } finally {
      this.participantPending.set(null);
    }
  }

  protected decideShareRole(r: ShareRoleRequest, approve: boolean): Promise<void> {
    const refresh = async () => {
      this.rolesReload.update(n => n + 1);
      await Promise.all([this.teams.refreshInbox(true), this.reloadShares()]);
    };
    if (approve) return this.confirmed({ kind: 'share-role-approve', org: r.org, request: r.id }, refresh);
    return this.act('decline-role', async () => {
      await this.api.declineShareRole(r.org, r.id);
      await refresh();
    });
  }

  protected roleRequestTitle(r: ShareRoleRequest): string {
    return r.title || this.shares().find(s => s.id === r.root)?.title || 'this share';
  }
  /** Query parameter `share`: an endpoint to share right away (from an endpoint's menu). */
  readonly share = input<string | null>(null);

  protected readonly teams = inject(TeamsStore);
  private readonly api = inject(TeamsApi);
  private readonly endpointsApi = inject(EndpointsApi);
  private readonly desktop = inject(DesktopBridge);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  readonly overviewRoute = input(false);
  private readonly fragment = toSignal(this.route.fragment, { initialValue: null });
  protected readonly workspaceOverview = computed(() => this.overviewRoute() && !this.org()
    && (!this.fragment() || this.fragment() === 'enterprise-inbox'));
  protected readonly companyOnly = signal(false);
  protected reviewOverview(): void {
    document.getElementById('tm-waiting-title')?.focus();
  }
  private readonly toasts = inject(ToastService);
  private readonly injector = inject(Injector);
  protected readonly time = inject(TimeService);
  private readonly verificationStartedAt = signal<number | null>(null);
  protected readonly verificationDelayed = computed(() => {
    const started = this.verificationStartedAt();
    return started !== null && this.time.now() - started >= 60_000;
  });

  protected readonly support = SUPPORT;
  protected readonly accessEnds = ACCESS_ENDS;
  protected readonly providerName = providerName;
  /** Whether only a code GateRook emailed vouches for a person's address: "Email code" beside their name. */
  protected readonly emailCode = emailCode;

  private readonly dialogs = viewChildren(GwDialog);
  private readonly emailDialog = viewChild<GwDialog>('emailDialog');
  /** The sign-in by emailed code: the address typed, and the code typed, which is cleared once it was sent. */
  protected readonly emailAddress = signal('');
  protected readonly emailCodeTyped = signal('');
  protected readonly emailBusy = signal<'send' | 'code' | 'resend' | null>(null);
  protected readonly emailError = signal<string | null>(null);
  private emailAccount: 'same' | 'new' = 'new';
  /** Seconds until another code may be asked for, on the core's clock. */
  protected readonly resendIn = computed(() => {
    const at = this.teams.emailSignIn()?.resendAfter;
    return at ? Math.max(0, Math.ceil((Date.parse(at) - this.time.now()) / 1000)) : 0;
  });
  protected readonly codeComplete = computed(() => /^[0-9]{8}$/.test(this.emailCodeTyped().replace(/[\s-]/g, '')));
  /** A wrong code: the sign-in still waits, and its message says how many tries are left. */
  protected readonly codeWrong = computed(() => {
    const s = this.teams.emailSignIn();
    return !!s && s.state === 'code-sent' && !!s.message;
  });
  private readonly shareDialog = viewChild<GwDialog>('shareDialog');
  private readonly inviteDialog = viewChild<GwDialog>('inviteDialog');
  private readonly invitationTeamsDialog = viewChild<GwDialog>('invitationTeamsDialog');
  private readonly orgDialog = viewChild<GwDialog>('orgDialog');
  private readonly teamDialog = viewChild<GwDialog>('teamDialog');
  private readonly confirmDialog = viewChild<GwDialog>('confirmDialog');
  private readonly useDialog = viewChild<GwDialog>('useDialog');
  private readonly copyDialog = viewChild<GwDialog>('copyDialog');
  private readonly contactDialog = viewChild<GwDialog>('contactDialog');
  private readonly hostDialog = viewChild<GwDialog>('hostDialog');
  private readonly computerDialog = viewChild<GwDialog>('computerDialog');
  private readonly recoveryDialog = viewChild<GwDialog>('recoveryDialog');
  private readonly recoveryCheckDialog = viewChild<GwDialog>('recoveryCheckDialog');
  private readonly recoverDialog = viewChild<GwDialog>('recoverDialog');
  private readonly deviceRemoveDialog = viewChild<GwDialog>('deviceRemoveDialog');
  private readonly policyDialog = viewChild<GwDialog>('policyDialog');

  // What the page shows.
  protected readonly orgs = signal<Org[]>([]);
  protected readonly open = signal<Org | null>(null);
  /** The hosts and relays of the organizations the page read them for, by organization. */
  private readonly hostsOf = signal<Readonly<Record<string, readonly OrgProxy[]>>>({});
  protected readonly proxies = computed<readonly OrgProxy[]>(() => this.hostsOf()[this.open()?.id ?? ''] ?? []);
  /** The open organization's history, newest first, and how much of it shows. */
  protected readonly history = signal<OrgHistoryEntry[]>([]);
  /** Whether the core answered for the open organization's history yet. */
  protected readonly historyRead = signal(false);
  protected readonly historyFailed = signal<string | null>(null);
  protected readonly historyShown = signal(HISTORY_PAGE);
  /** The changes to the open organization's admins that wait for signatures. */
  protected readonly proposals = signal<OrgProposal[]>([]);
  /** For an admin, the open organization's policy as this computer verified it, and why it couldn't be read. */
  private readonly orgPolicy = signal<{ readonly org: string; readonly policy: OrgPolicy } | null>(null);
  /** The open company's trusted-domain field, for its admin: the account's own domain, and who must update first. */
  private readonly orgDomains = signal<{ readonly org: string; readonly domains: OrgTrustedDomains } | null>(null);
  /** What is typed in the domain field, and why the last domain typed wasn't taken. */
  protected readonly domainDraft = signal('');
  protected readonly domainError = signal<string | null>(null);
  protected readonly policyFailed = signal<string | null>(null);
  protected readonly policyShown = computed(() => {
    const read = this.orgPolicy();
    return read && read.org === this.open()?.id ? read.policy : null;
  });
  /**
   * The editor: the policy it was opened with (what a change is compared with, and the version it is made from), the
   * values chosen, what each number field holds, and whether Save was pressed.
   */
  protected readonly policyBase = signal<OrgPolicy | null>(null);
  protected readonly policyDraft = signal<PolicyObject | null>(null);
  protected readonly policyTyped = signal<Readonly<Record<string, string>>>({});
  protected readonly policyTried = signal(false);
  protected readonly policyErrors = computed(() => numberErrors(this.policyTyped()));
  /** The policy as Save would set it: the values chosen, with every number field that holds a valid number. */
  private readonly policyNext = computed<PolicyObject | null>(() => {
    const draft = this.policyDraft();
    if (!draft) return null;
    const errors = this.policyErrors();
    let next = draft;
    for (const [path, typed] of Object.entries(this.policyTyped())) {
      if (!errors[path]) next = withValue(next, path, Number(typed.trim()));
    }
    return next;
  });
  /** The settings the edited policy loosens against the one it was opened with, by name. */
  protected readonly policyLooser = computed(() => {
    const base = this.policyBase();
    const next = this.policyNext();
    const org = this.open()?.name;
    return base && next ? loosened(base, next).map((s) => settingWords(s, org)) : [];
  });
  /** What the open organization's policy lets shares do, for its card. */
  protected readonly policySummary = computed(() => {
    const p = this.policyShown();
    const o = this.open();
    if (!p || !o) return [];
    const row = (id: string): PolicyRow => ENV_SETTINGS.find((r) => r.id === id)!;
    return [
      { key: 'Sharing', value: valueAt(p, 'sharing.enabled') === false ? 'Off: nobody makes a new share' : 'On' },
      { key: 'Remote access', value: allowedIn(p, row('remote')) },
      { key: 'Copies', value: allowedIn(p, row('copy')) },
      ...(o.hostApproval != null ? [{ key: 'New share hosts approved by', value: valueAt(p, 'hosting.approval') === 'admins' ? 'Any organization administrator' : 'Endpoint owner' }] : []),
      { key: `People outside ${o.name}`, value: allowedIn(p, row('external')) },
      { key: 'Longest share', value: daysIn(p, row('share-days')) },
    ];
  });
  protected readonly settingsSharing = computed(() => {
    const policy = this.policyShown();
    // Admins share anything and hosts share with their own teams; only admins add people (the owner's decision of
    // 2026-11-20). The switch turns sharing off for everybody.
    const sharing = valueAt(policy, 'sharing.enabled');
    const approval = valueAt(policy, 'hosting.approval');
    return [
      { key: 'Create shares', value: sharing === true ? 'Admins, and hosts in their teams' : sharing === false ? 'Nobody: sharing is off' : 'Unavailable' },
      { key: 'Invite with a share', value: sharing === false ? 'Nobody: sharing is off' : 'Admins' },
      ...(this.open()?.hostApproval != null ? [{ key: 'Approve new hosts', value: approval === 'admins' ? 'Any organization admin' : approval === 'owner' ? 'Endpoint owner' : 'Unavailable' }] : []),
    ];
  });
  protected readonly settingsSessions = computed(() => {
    const policy = this.policyShown();
    const option = (path: string, labels: Readonly<Record<string, string>>) => {
      const value = valueAt(policy, path);
      return typeof value === 'string' ? labels[value] ?? 'Unavailable' : 'Unavailable';
    };
    const calls = valueAt(policy, 'remote.limits.callsPerMinute');
    const concurrent = valueAt(policy, 'remote.limits.concurrent');
    const bytes = valueAt(policy, 'remote.limits.bytesPerHour');
    // A host admits at most 3 of a teammate's calls at once, whatever the policy allows (PeerIngress.CONCURRENT_CALLS).
    const limits = typeof calls === 'number' && typeof concurrent === 'number' && typeof bytes === 'number'
      ? `${calls} calls per minute, ${Math.min(concurrent, 3)} concurrent calls, ${bytes % 1_048_576 === 0 ? (bytes / 1_048_576) + ' MiB' : bytes + ' bytes'} per hour`
      : 'Unavailable';
    return [
      { key: 'Connection method', value: option('transport.relay', { auto: 'Direct or relay', 'relay-only': 'Relay only', 'direct-only': 'Direct only' }) },
      { key: 'Member relays', value: option('proxies.relay', { allowed: 'Allowed', 'not-allowed': 'Blocked' }) },
      { key: 'Session limits', value: limits },
      { key: 'Production access', value: option('remote.access.prod', { anytime: 'Any time', ask: 'Ask before each use' }) },
      { key: 'Production security code', value: option('verification.code.prod', { never: 'No comparison required', 'new-devices': 'Verify on a new device', always: 'Verify on every device' }) },
    ];
  });
  protected readonly environmentRules = computed(() => {
    const policy = this.policyShown();
    const permission = (path: string) => {
      const value = valueAt(policy, path);
      return value === 'allowed' ? 'Allowed' : value === 'not-allowed' ? 'Blocked' : 'Unavailable';
    };
    return POLICY_ENVS.map(env => {
      const days = valueAt(policy, 'share.maxDays.' + env);
      return { env, name: ENV_NAMES[env], remote: permission('modes.remote.' + env), copy: permission('modes.copy.' + env),
        external: permission('sharing.external.' + env), longest: typeof days === 'number' ? days + (days === 1 ? ' day' : ' days') : 'Unavailable' };
    });
  });

  /** The last change of the open organization's own policy, as far as its history says; null: none yet. */
  protected readonly policySetBy = computed(() => {
    const o = this.open();
    const version = this.policyShown()?.version;
    const e = this.history().find((x) => x.op === 'policy.set' && !x.fields['team'] && x.fields['version'] === version);
    return o && e ? { at: e.at, by: e.signedBy.map((a) => this.nameIn(o.id, a) ?? a).join(' and ') } : null;
  });
  /** Names of other people's computers, by id, as the core listed them for an admin. */
  private readonly computerNames = signal<Readonly<Record<string, string>>>({});
  /** Invitations the person accepted that wait for an admin's computer. */
  protected readonly joining = signal<PendingJoin[]>([]);
  protected readonly shares = signal<Share[]>([]);
  /** The invitations of those shares that wait for their people: who was invited and hasn't asked yet. */
  protected readonly shareInvitations = signal<ShareInvitation[]>([]);
  /** What this computer asked for and received from teammates. */
  protected readonly received = signal<ReceivedShare[]>([]);
  protected readonly endpoints = signal<EndpointSummary[]>([]);
  protected readonly devices = signal<TeamDevice[]>([]);
  /**
   * The other computer of the account the Remove dialog is about, by id: what the dialog shows is read from
   * `devices`, so it follows a change to the admins made from the dialog.
   */
  protected readonly removingDevice = signal<string | null>(null);
  protected readonly deviceToRemove = computed(() => this.devices().find((d) => d.id === this.removingDevice()) ?? null);
  protected readonly proxyRoles = signal<ProxyRole[]>([]);
  protected readonly relayed = signal<RelayedSession[]>([]);
  protected readonly loaded = signal(false);
  protected readonly busy = signal<string | null>(null);
  /** A confirmation is open in the desktop's prompt: nothing else that gives access starts meanwhile. */
  protected readonly prompting = signal(false);
  protected readonly problem = signal<string | null>(null);
  /** The offer being accepted, as the store keeps it: its confirmation is open in the browser, page or no page. */
  protected readonly accepting = computed(() => {
    const flow = this.teams.confirmation();
    const about = this.teams.confirmationFor();
    return flow && about ? { id: flow.id, title: about.title, host: about.host } : null;
  });
  /** What the system says about incoming connections; null in a browser tab or when it doesn't say. */
  protected readonly incoming = signal<IncomingConnections | null>(null);
  /** What choosing "Allow incoming connections" led to, in a line under the notice. */
  protected readonly incomingNote = signal<string | null>(null);
  private readonly incomingRequested = signal(safeStorage.get(INCOMING_ASKED) === 'true');
  private readonly incomingState = computed(() => this.incoming()?.state);
  private readonly lastIncomingCall = signal<number | null>(null);
  private incomingWatch: ReturnType<typeof setInterval> | null = null;
  /** Counts the accounts this page has shown: what a request of an earlier one answers is dropped. */
  private generation = 0;
  private loadRequest = 0;
  /** What waits as the page's own load read it: no news for a page that just read everything else as well. */
  private inboxAtLoad: unknown = null;
  /** The computers whose names the page already asked the core for, so that a nameless one is asked about once. */
  private readonly computersAsked = new Set<string>();
  private orgRequest = 0;
  private toolsRequest = 0;
  private shareOrgRequest = 0;

  // The dialogs' fields.
  protected readonly newOrgName = signal('');
  protected readonly newOrgKind = signal<'company' | 'group'>('group');
  /** The addresses entered in Invite people, as tags, and what is typed after them. */
  protected readonly inviteAddresses = signal<readonly string[]>([]);
  protected readonly inviteDraft = signal('');
  protected readonly inviteTeams = signal<readonly string[]>([]);
  protected readonly editingInvitation = signal<{ org: string; invitation: OrgWaiting; version: string } | null>(null);
  protected readonly editedTeams = signal<readonly string[]>([]);
  /** The role the people invited take once they join; a host's is for the invitation's team, or everything. */
  protected readonly inviteRole = signal<InviteRole>('client');
  protected readonly inviteTried = signal(false);
  /**
   * The company whose Invite people offers Allow external members: one that admitted nobody from outside its domains
   * as the dialog opened. It stays until the dialog opens again.
   */
  protected readonly inviteExternal = signal<string | null>(null);
  /** The admin's own choice in that box; null follows the addresses typed (checked for a personal one). */
  protected readonly inviteExternalChoice = signal<boolean | null>(null);
  /** Whether the alert in Invite people says that turning external members on failed, so nothing was sent. */
  protected readonly inviteExternalFailed = signal(false);
  /** GateRook's public mail domains as the core lists them, and those a sign-in vouches for; null until read. */
  private readonly mailDomains = signal<{ readonly public: ReadonlySet<string>; readonly vouched: readonly string[] } | null>(null);
  private mailDomainsAsked = false;
  protected readonly newTeamName = signal('');

  // First contact: who runs an organization, before this computer follows it.
  protected readonly contact = signal<{ readonly mode: 'join' | 'follow'; readonly org: string; readonly name: string; readonly invitation: string | null } | null>(null);
  protected readonly contactData = signal<FirstContact | null>(null);
  protected readonly contactFailed = signal<string | null>(null);
  private contactRequest = 0;

  // Making someone a host: which of their computers takes the role.
  protected readonly hosting = signal<{ readonly org: string; readonly member: string; readonly who: string; readonly team: OrgTeam | null } | null>(null);
  protected readonly hostComputers = signal<OrgComputer[] | null>(null);
  protected readonly hostFailed = signal<string | null>(null);
  protected readonly hostDevice = signal('');
  /** The role select that opened the host dialog: it shows what the member is again once the dialog closed. */
  private hostFrom: { readonly opener: HTMLElement; readonly member: string } | null = null;
  private computersRequest = 0;

  // Putting another computer of a member in the place of the one the history names for them. `removed`: that one was
  // removed from their account.
  protected readonly replacing = signal<{ readonly org: string; readonly member: string; readonly who: string; readonly removed: boolean } | null>(null);
  protected readonly replaceComputers = signal<OrgComputer[] | null>(null);
  protected readonly replaceFailed = signal<string | null>(null);
  protected readonly replaceDevice = signal('');

  // The recovery code, shown once, and the check that it was written down.
  /**
   * `replaces`: a code was in use before; `proposed`: how many admins the change takes ("2 of 3 admins") when it is
   * a proposal the others still sign, else null.
   */
  protected readonly recovery = signal<{ readonly org: string; readonly name: string; readonly kind: string; readonly code: string; readonly replaces: boolean;
    readonly proposed: string | null } | null>(null);
  protected readonly recoveryAsked = signal<{ readonly n: number; readonly group: string }[]>([]);
  protected readonly recoveryTyped = signal<string[]>([]);
  /** The asked groups that didn't match after Done, by their number in the code. */
  protected readonly recoveryWrong = signal<number[]>([]);
  // Recover admin access: the form exists while the dialog is open, so the code and its reveal toggle start anew.
  protected readonly recovering = signal(false);
  protected readonly recoverCode = signal('');
  protected readonly recoverTried = signal(false);
  protected readonly dialogError = signal<string | null>(null);
  protected readonly confirming = signal<Confirmation | null>(null);

  // Add a received share to an endpoint.
  protected readonly using = signal<ReceivedShare | null>(null);
  protected readonly useEndpoint = signal('');
  protected readonly usePrefix = signal('');
  protected readonly useTried = signal(false);
  /** The copy being added (Add to GateRook): what its package brings, and the endpoint name it gets. */
  protected readonly copying = signal<ReceivedShare | null>(null);
  protected readonly copyPreview = signal<CopyPreview | null>(null);
  protected readonly copyLoadError = signal<string | null>(null);
  protected readonly copySlug = signal('');
  protected readonly copyTried = signal(false);
  protected readonly copyErrors = computed(() => {
    const errors: { slug?: string } = {};
    const slug = this.copySlug().trim();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug)) errors.slug = 'Lower-case letters, digits and hyphens, up to 63: alice-stage';
    else if (this.endpoints().some((e) => e.slug === slug)) errors.slug = 'An endpoint of this computer has that name already.';
    return errors;
  });

  // Share an endpoint.
  protected readonly shareEndpoint = signal('');
  protected readonly shareOrg = signal('');
  protected readonly shareTeam = signal('');
  protected readonly shareStep = signal<1 | 2>(1);
  protected readonly allowFutureHosts = signal(false);
  protected readonly audienceKind = signal<ShareAudience['kind']>('organization');
  protected readonly audienceTeams = signal<readonly string[]>([]);
  protected readonly audiencePeople = signal<readonly string[]>([]);
  protected readonly audienceKinds = [
    { value: 'organization', label: 'Whole company', icon: 'building-2' },
    { value: 'teams', label: 'Teams', icon: 'users' },
    { value: 'people', label: 'People', icon: 'user-check' },
  ];
  protected readonly toolPresets = [
    { value: 'read', label: 'Read-only tools' }, { value: 'all', label: 'All enabled' }, { value: 'custom', label: 'Custom' },
  ] as const;
  protected readonly shareModes = ['OFF', 'READ_ONLY', 'APPROVAL', 'BYPASS'];
  protected readonly modeLooks = MODES;
  protected readonly unresolvedEndpoint = signal(false);
  protected readonly unresolvedCompany = signal(false);
  private readonly sharePolicy = signal<OrgPolicy | null>(null);
  private readonly sharePolicyLoading = signal(false);
  protected readonly shareEndpointOptions = computed(() => this.endpoints().map(e => ({ value: e.slug, label: e.slug, detail: e.env })));
  /** The roles a member's role menu offers, in the words of the role cards under Members. */
  protected readonly memberRoles = [
    { value: 'admin', label: 'Admin', icon: 'shield-check', hint: 'Manages people, teams and policy, and shares endpoints' },
    { value: 'host', label: 'Host', icon: 'server', hint: 'Serves shared endpoints and approves its clients’ calls' },
    { value: 'client', label: 'Client', icon: 'laptop', hint: 'Uses shared endpoints through a host' },
  ] as const;
  /** Where the person shares endpoints: as an admin, or as a host with the teams they are in (share-rules). */
  protected readonly shareableOrgs = computed(() => this.myOrgs().filter(o => sharesIn(o)));
  /** Whether the company page shown is one the person shares in, so its Endpoint sharing offers Share an endpoint. */
  protected readonly sharesInCompany = computed(() => sharesIn(this.companyRecord()));
  protected readonly canShare = computed(() => this.shareableOrgs().length > 0);
  protected readonly shareCompanyOptions = computed(() => this.shareableOrgs().map(o => ({ value: o.id, label: o.name })));

  protected readonly roleChoices = signal<Readonly<Record<string, ShareParticipant['role']>>>({});
  protected readonly sharePeople = signal('');
  /** Whether the person typed the people themself: then the team and the mode no longer fill them in. */
  protected readonly sharePeopleTyped = signal(false);
  protected readonly sharePreset = signal<SharePreset>('read');
  protected readonly shareRows = signal<Offerable[]>([]);
  protected readonly shareApprovals = signal<'host' | 'recipient'>('host');
  /** `remote`: teammates call through this computer; `copy`: a sealed copy runs on their computer (not production). */
  /** The hosts of the organization chosen to share in, read with it. */
  protected readonly shareProxies = signal<OrgProxy[]>([]);
  /**
   * What the person is where they share: to the team chosen, or to the whole organization (a team's host isn't a
   * host of everyone). A host shares with any team they are in, whichever team they host (the owner's decision of
   * 2026-11-20). Null while the Team Service names no roles: the core and the service decide then.
   */
  protected readonly shareAccess = computed<TeamAccess | null>(() => {
    const o = this.shareIn();
    if (!o) return null;
    if (o.role === 'admin' || o.role === 'owner') return 'admin';
    const team = this.shareTeam();
    if (team) {
      const chosen = o.teams.find((t) => t.id === team);
      if (o.access === 'host' && chosen?.role != null) return 'host';
      return chosen?.access ?? o.access ?? null;
    }
    const me = this.meIn(o);
    const mine = o.members.find((m) => m.person.id === me);
    return o.access === 'host' && mine?.hostTeam ? 'client' : (o.access ?? null);
  });
  /**
   * The team a host should choose when they would share with the whole organization, which takes an admin: a host
   * shares with the teams they are in (docs/teams.md §6, the owner's decision of 2026-11-20). Null otherwise.
   */
  protected readonly shareHostedTeam = computed<string | null>(() => {
    const o = this.shareIn();
    if (!o || adminOf(o) || this.shareTeam() || o.access !== 'host') return null;
    return shareTeamsOf(o)[0]?.name ?? 'one of your teams';
  });
  /** The accepted host who serves the chosen team: its own, or one of the whole organization; never the person. */
  protected readonly shareHost = computed<OrgProxy | null>(() => {
    const team = this.shareTeam();
    if (!team) return null;
    const me = this.meIn(this.shareIn());
    const serving = this.shareProxies().filter((p) => p.state === 'active' && p.roles.includes('serve') && p.account !== me);
    return serving.find((p) => p.team === team) ?? serving.find((p) => p.team === null) ?? null;
  });
  /** The host's name as the organization's member list has it, else the address its history holds. */
  protected readonly shareHostName = computed(() => {
    const host = this.shareHost();
    const o = this.shareIn();
    return host && o ? this.personName(o, host.account, host.email) : host?.email ?? '';
  });
  /**
   * A sealed copy for the host when an admin shares with a team that has one, outside production; remote access
   * through this computer otherwise. The person doesn't choose: the roles do (docs/teams.md §6).
   */
  protected readonly shareCopy = computed(() => !this.managedShare() && this.shareAccess() === 'admin' && this.shareHost() !== null && !this.shareProd());
  /** Who runs the calls, in a sentence; `refused` when the person can't share here. */
  protected readonly shareRoute = computed<{ readonly text: string; readonly refused: boolean }>(() => {
    const access = this.shareAccess();
    const team = this.shareTeams().find((t) => t.id === this.shareTeam());
    const host = this.shareHost();
    const endpoint = this.shareEndpoint() || 'the endpoint';
    const o = this.shareIn();
    // Nothing is shared in an organization whose history this computer didn't check, or no longer trusts.
    if (o && !o.followed) {
      return { refused: true, text: `This computer hasn’t checked ${o.name} yet. Open Team and compare its ${o.kind === 'company' ? 'company' : 'group'} code first.` };
    }
    if (o?.key?.problem) {
      return { refused: true, text: `${o.name}’s history can’t be trusted on this computer, so nothing is shared in it until that is resolved.` };
    }
    const hosted = this.shareHostedTeam();
    if (hosted) {
      return { refused: true, text: `Sharing with the whole of ${o?.name ?? 'the organization'} takes an admin. A host shares with a team they're in: choose ${hosted}.` };
    }
    if (access === 'client') {
      return { refused: true, text: 'Clients use what hosts and admins share. An admin can assign you the Host role in Team › Members.' };
    }
    const hostName = host && o ? this.personName(o, host.account, host.email) : '';
    if (this.shareCopy() && host && team) {
      return { refused: false, text: `${hostName} hosts ${team.name}. Their GateRook gets a sealed copy of ${endpoint} and runs its tools for the team. Their computer must be able to reach its services.` };
    }
    if (access === 'admin' && team && host && this.shareProd()) {
      return { refused: false, text: `Production is shared through this computer only: ${team.name}'s clients use it here, not through ${hostName}.` };
    }
    if (access === 'admin' && team) {
      return { refused: false, text: `Its clients use it through this computer while ${team.name} has no host.` };
    }
    return { refused: false, text: 'They use it through this computer.' };
  });
  protected readonly shareAsk = signal(false);
  protected readonly shareAuto = signal(true);
  protected readonly shareTitle = signal('');
  protected readonly shareEnds = signal('90');
  protected readonly shareTried = signal(false);
  protected readonly toolsLoading = signal(false);
  /**
   * What the share's copy takes from this computer for the selected tools, and what stays (docs/teams.md §8), as the
   * core reads it now; null while the share gives no copy or before the answer.
   */
  protected readonly transferPlan = signal<TransferPlan | null>(null);
  protected readonly transferLoading = signal(false);
  protected readonly transferError = signal<string | null>(null);
  private transferRequest = 0;
  protected readonly toolsError = signal<string | null>(null);
  /** The chosen company or group as the Team Service describes it now: its teams, domains and external rule. */
  protected readonly shareOrgInfo = signal<Org | null>(null);
  private readonly shareOrgAtOpen = signal<Org | null>(null);
  private reviewedShareAuthority: string | null = null;
  /** The person's own answer to "may people outside my organization accept"; null: as the addresses suggest. */
  protected readonly shareOutsideChoice = signal<boolean | null>(null);
  /**
   * The company whose Allow external members Share an endpoint offers because its switch was used there: it stays
   * until the dialog opens again or another company is chosen.
   */
  protected readonly shareExternal = signal<string | null>(null);
  /** When the alert in Share an endpoint is about that switch rather than the share: which way it failed. */
  protected readonly shareExternalFailed = signal<'on' | 'off' | null>(null);
  /**
   * Whether the Team Service refused the share, or the invitations it makes first, as outside the company: with the
   * sentence that says whom sharing invited all the same, when it did.
   */
  private readonly shareRefusedOutside = signal<{ readonly invited: string | null } | null>(null);
  /** The role the people a share invites to its organization take once they join. */
  protected readonly shareRole = signal<InviteRole>('client');

  protected readonly myOrgs = computed(() => this.orgs().filter((o) => o.role !== null));
  protected readonly admin = computed(() => this.open()?.role === 'admin');
  /**
   * For an admin, the other members whose computer the history names was removed from their account: until another
   * computer of theirs takes its place, nothing they sign themselves counts but from an admin computer or their host
   * role's.
   */
  protected readonly withoutComputer = computed(() => {
    const o = this.open();
    const me = this.me();
    return o?.key && this.admin() ? o.members.filter((m) => m.computerRemoved && m.person.id !== me) : [];
  });
  protected readonly atLimit = computed(() => {
    const o = this.open();
    return !!o && o.memberLimit > 0 && o.memberCount >= o.memberLimit;
  });
  protected readonly canConfirm = computed(() => this.desktop.confirmsTeamActions);
  protected readonly invitationTeamsSupported = computed(() => !!this.open()?.multiTeamInvitations && this.desktop.multiTeamInvitations);

  // ── This person and this computer in an organization ─────────────────────────────────────────────────────────

  /** This computer's id, as the organizations' histories name it. */
  protected readonly thisDevice = computed(() => this.teams.status()?.device?.id ?? null);
  /** The addresses the account is known by: what an organization's history holds for the person is one of them. */
  private readonly myAddresses = computed(() => {
    const status = this.teams.status();
    return [status?.account?.email, status?.device?.accountLabel].filter((a): a is string => !!a).map((a) => a.toLowerCase());
  });
  /** The person's own member id in the open organization. */
  protected readonly me = computed(() => this.meIn(this.open()));
  /** This computer's name among the account's devices. */
  protected readonly thisComputerName = computed(() => this.devices().find((d) => d.current)?.name || 'this computer');

  /**
   * Why nothing an admin signs can be done in the open organization from here, as the id of the visible text that
   * says so: its history is no longer trusted, or this computer signs for no admin. Null when it can.
   */
  protected readonly adminOff = computed<string | null>(() => {
    const o = this.open();
    if (!o?.key) return null;
    if (o.key.problem) return 'tm-people-problem';
    return o.role === 'admin' && !o.key.signsHere ? 'tm-other-computer-reason' : null;
  });
  /** The same for what the person also confirms in the desktop's prompt: not in a browser tab either. */
  protected readonly confirmOff = computed<string | null>(() => this.adminOff() ?? (this.canConfirm() ? null : 'tm-desktop-only'));
  /**
   * Why the person's own acts (leaving, ending a host role) can't be signed here: the history names another
   * computer of theirs.
   */
  protected readonly ownOff = computed<string | null>(() => {
    const key = this.open()?.key;
    if (!key) return null;
    if (key.problem) return 'tm-people-problem';
    return key.namedHere ? null : 'tm-leave-elsewhere';
  });

  // ── The open organization's key and history ──────────────────────────────────────────────────────────────────

  /** The admins with the computers that sign for them. */
  protected readonly adminRows = computed(() => {
    const o = this.open();
    const rows = new Map<string, { readonly member: string; readonly name: string; readonly address: string; readonly me: boolean;
      readonly computers: { readonly id: string; readonly name: string; readonly here: boolean; readonly removed: boolean }[] }>();
    for (const a of o?.key?.admins ?? []) {
      const row = rows.get(a.member) ?? { member: a.member, name: this.personName(o!, a.member, a.address), address: a.address, me: a.member === this.me(), computers: [] };
      row.computers.push({ id: a.device, name: this.computerName(a.device), here: a.thisComputer, removed: !!a.removed });
      rows.set(a.member, row);
    }
    return [...rows.values()];
  });
  /**
   * The computers that sign for an admin although they were removed from the admin's account: the history names them
   * until an admin takes them out, and the card asks for that.
   */
  protected readonly removedComputers = computed(() => this.adminRows().flatMap((a) => a.computers.filter((c) => c.removed)
    .map((c) => ({ ...c, admin: a.name, me: a.me, others: a.computers.filter((x) => !x.removed).map((x) => x.name) }))));
  /** "3 admins", or "4 admin computers" once an admin signs from more than one. */
  protected readonly adminsCount = computed(() => adminsCounted((this.open()?.key?.admins ?? []).map((a) => a.address)));
  /** The numbers "Changes to admins need" offers: one to the number of computers that sign. */
  protected readonly thresholds = computed(() => Array.from({ length: this.open()?.key?.admins.length ?? 0 }, (_, i) => i + 1));
  /** Three admins or more and one signature enough: the card suggests two, quietly. */
  protected readonly suggestTwo = computed(() => {
    const key = this.open()?.key;
    return !!key && key.threshold === 1 && !key.problem && this.adminRows().length >= 3;
  });
  /** When the recovery code in use was made, as far as the history shown says. */
  protected readonly recoveryAt = computed(() => {
    for (const e of this.history()) {
      const added = e.op === 'org.create' ? e.fields['roots'] : e.op === 'root.change' ? e.fields['add'] : null;
      if (Array.isArray(added) && added.some((a) => typeof a === 'object' && a !== null && !('address' in a))) return e.at;
    }
    return null;
  });
  protected readonly historyLines = computed<HistoryLine[]>(() => {
    const o = this.open();
    return o ? historyLines(this.history(), o) : [];
  });
  /** The first change: who created the organization and when, for the line under the history. */
  protected readonly historyStart = computed(() => this.historyLines().at(-1) ?? null);
  protected readonly proposalRows = computed(() => {
    const o = this.open();
    if (!o?.key) return [];
    const key = o.key;
    const nameOf = memberNames(o);
    return this.proposals().filter((p) => p.state === 'open').map((p) => {
      const signers = p.signers.map((device) => key.admins.find((a) => a.device === device) ?? null);
      const mine = signers.some((a) => a !== null && a.member === this.me());
      const first = signers[0];
      const by = first ? (first.member === this.me() ? 'You' : nameOf(first.address)) : 'An admin';
      const words = proposalWords(p, o);
      return {
        p, words, mine, deletion: this.deletionProposal(o, p),
        title: `${by} ${by === 'You' ? 'propose' : 'proposes'} to ${words}`,
        signed: `${p.signers.length} of ${p.needed} · ${listed(signers.map((a) => (a === null ? 'an admin' : a.member === this.me() ? 'you' : nameOf(a.address))))}`,
      };
    });
  });

  // ── Histories that can't be trusted, or weren't checked for a while ──────────────────────────────────────────

  /** The person's organizations whose history is no longer trusted on this computer. */
  protected readonly troubled = computed(() => this.myOrgs().filter((o) => !!o.key?.problem));
  /**
   * The organizations whose history went without a check for so long that a share holds, or would: 24 hours with
   * a production share from this computer, 7 days otherwise. Each with what is on hold and what still runs.
   */
  protected readonly stale = computed(() => {
    const now = this.time.minute();
    const out: { readonly org: Org; readonly at: string | null; readonly held: string; readonly runs: string }[] = [];
    for (const o of this.myOrgs()) {
      if (!o.followed || !o.key || o.key.problem) continue;
      const at = o.key.verifiedAt;
      const age = at ? now - Date.parse(at) : Number.POSITIVE_INFINITY;
      const shares = this.liveShares().filter((s) => s.org === o.id && s.state === 'active' && Date.parse(s.expiresAt) > now);
      const prod = shares.filter((s) => s.env === 'prod');
      const other = shares.filter((s) => s.env !== 'prod');
      if (!(age > HISTORY_FRESH.otherMs || (prod.length > 0 && age > HISTORY_FRESH.prodMs))) continue;
      const quoted = (list: readonly Share[]): string => listed(list.map((s) => `“${s.title}”`));
      const parts: string[] = [];
      if (prod.length > 0) parts.push(`${quoted(prod)} ${prod.length === 1 ? 'is' : 'are'} on hold: a production share needs a check within 24 hours.`);
      if (other.length > 0 && age > HISTORY_FRESH.otherMs) parts.push(`${quoted(other)} ${other.length === 1 ? 'is' : 'are'} on hold: a share needs a check within 7 days.`);
      const runs = other.length > 0 && at && age <= HISTORY_FRESH.otherMs
        ? `${quoted(other)} ${other.length === 1 ? 'keeps' : 'keep'} running until ${this.time.date(new Date(Date.parse(at) + HISTORY_FRESH.otherMs).toISOString())}.` : '';
      out.push({ org: o, at, held: parts.join(' '), runs });
    }
    return out;
  });

  // ── Host roles on other computers of the person ──────────────────────────────────────────────────────────────

  /**
   * The person's host roles that name another computer of theirs: asked there and not accepted yet, or held there.
   * Only the computer a role names accepts it, and only a computer the history names for the person ends it.
   */
  protected readonly rolesElsewhere = computed(() => {
    const here = this.thisDevice();
    const out: { readonly org: Org; readonly role: OrgProxy; readonly team: string | null; readonly computer: string | null; readonly named: boolean }[] = [];
    if (!here) return out;
    for (const o of this.myOrgs()) {
      if (!o.followed || !o.key || o.key.problem) continue;
      const me = this.meIn(o);
      for (const role of this.hostsOf()[o.id] ?? []) {
        if (!me || role.account !== me || role.state === 'ended' || !role.device || role.device === here) continue;
        const device = role.device;
        out.push({
          org: o, role, team: role.team ? (o.teams.find((t) => t.id === role.team)?.name ?? null) : null,
          computer: this.devices().find((d) => d.id === device)?.name || null, named: o.key.namedHere,
        });
      }
    }
    return out;
  });
  protected readonly hostAsksElsewhere = computed(() => this.rolesElsewhere().filter((r) => r.role.state === 'designated'));
  protected readonly hostingElsewhere = computed(() => this.rolesElsewhere().filter((r) => r.role.state === 'active'));
  /** The account whose things the page shows: its id, or null when nobody is signed in. A value, not an object. */
  private readonly shownAccount = computed(() => (this.teams.signedIn() ? (this.teams.account()?.id ?? '') : null));
  protected readonly inbox = computed(() => {
    const inbox = this.teams.inbox();
    const view = this.companyView();
    if (!inbox || !view) return inbox;
    const company = this.companyRecord();
    if (!company || view === 'members' || view === 'settings' || view === 'logs') return null;
    const people = view === 'people';
    const sources = view === 'detail' ? this.selectedHosted() : this.companyShares();
    const ids = new Set(people ? [] : sources.map(s => s.id));
    const received = view === 'detail' ? this.selectedReceived() : this.companyReceived();
    if (!people) for (const r of received) if (r.share) ids.add(r.share);
    const requests = inbox.requests.filter(r => ids.has(r.share));
    const windows = inbox.windows.filter(w => ids.has(w.share));
    const offers = (inbox.offers ?? []).filter(o => ids.has(o.share));
    const invitations = inbox.invitations.filter(i => people && i.org === company.id);
    const proxies = inbox.proxies.filter(p => people && p.org === company.id);
    const proposals = (inbox.proposals ?? []).filter(p => people && p.org === company.id);
    const listed = view === 'detail' && this.managedRoot()?.ownedHere ? this.selectedRoleData()?.requests ?? [] : [];
    const ownerRequests = [...(inbox.roleRequests ?? []), ...listed];
    const roleRequests = [...new Map(ownerRequests.filter(r => !people && r.org === company.id && r.role === 'host'
      && r.state === 'pending' && (view !== 'detail' || r.root === this.shareId())).map(r => [r.id, r])).values()];
    const count = requests.filter(r => !r.problem).length + windows.length + offers.filter(o => !o.problem).length
      + invitations.length + proxies.length + proposals.length + roleRequests.length;
    return { ...inbox, requests, windows, offers, invitations, proxies, proposals, roleRequests, count };
  });
  /** Requests the person can approve. */
  protected readonly approvable = computed(() => (this.inbox()?.requests ?? []).filter((r) => !r.problem));
  /** Requests that don't verify or weren't invited: they can only be declined, and come last. */
  protected readonly unapprovable = computed(() => (this.inbox()?.requests ?? []).filter((r) => !!r.problem));
  protected readonly waitingCount = computed(() => this.inbox()?.count ?? 0);
  /**
   * Invitations accepted by emailed codes' people that wait for this admin: one that can be let in counts in
   * {@link waitingCount}; one with a problem doesn't, but is still shown, since it can be withdrawn.
   */
  protected readonly acceptedWaiting = computed(() => this.inbox()?.accepted ?? []);
  protected readonly pageJoining = computed(() => this.companyView() ? [] : this.joining());
  protected readonly pageHostAsks = computed(() => this.companyView() ?
    this.hostAsksElsewhere().filter(r => this.companyView() === 'people' && r.org.id === this.company()) : this.hostAsksElsewhere());
  protected readonly companyRecord = computed(() => this.myOrgs().find(o => o.id === this.company()) ?? null);
  private readonly directoryFor = computed(() => {
    const org = this.companyRecord();
    const view = this.companyView();
    return (view === 'detail' || view === 'shares') && org?.followed && org.key && !org.key.problem
      && (org.role === 'admin' || org.role === 'owner') ? org.id : null;
  });
  private readonly directoryResult = signal<{ org: string; account: string; shares: DirectoryShare[] | null } | null>(null);
  private readonly currentDirectory = computed(() => {
    const result = this.directoryResult();
    return result?.org === this.directoryFor() && result.account === this.shownAccount() ? result : null;
  });
  protected readonly directoryLoading = computed(() => !!this.directoryFor() && !this.currentDirectory());
  protected readonly directoryFailed = computed(() => this.currentDirectory()?.shares === null);
  private readonly remoteShares = computed(() => this.currentDirectory()?.shares ?? []);
  protected readonly companyShares = computed(() => this.shares().filter(s => s.org === this.company()));
  protected readonly companyReceived = computed(() => this.received().filter(r => r.org === this.company()));
  protected readonly shareDirectory = computed(() => {
    const company = this.companyRecord();
    return company ? companyEndpoints(company, this.companyShares(), this.companyReceived(), this.remoteShares(), this.myAddresses()) : [];
  });
  protected readonly detail = computed(() => this.companyView() === 'detail'
    ? this.shareDirectory().find(s => s.id === this.shareId()) : undefined);
  protected readonly selectedHosted = computed(() => this.detail()?.sources ?? []);
  protected readonly selectedShare = computed(() => this.detail()?.hosted ?? null);
  protected readonly selectedReceived = computed(() => this.detail()?.received ?? []);
  protected readonly directoryRoot = computed(() => {
    const directory = this.detail()?.directory;
    return directory?.find(s => s.id === s.root) ?? directory?.at(0);
  });
  protected readonly companyProxies = computed(() => this.hostsOf()[this.company() ?? ''] ?? []);
  private readonly shownShares = computed(() => this.companyView() === 'detail' ? this.selectedHosted() : this.shares());
  private readonly shownReceived = computed(() => this.companyView() === 'detail' ? this.selectedReceived() : this.received());
  protected readonly liveShares = computed(() => this.shownShares().filter((s) => s.state !== 'revoked'));
  protected readonly endedShares = computed(() => this.shownShares().filter((s) => s.state === 'revoked'));
  /** Shares offered to the person that they can accept. */
  protected readonly offers = computed(() => (this.inbox()?.offers ?? []).filter((o) => !o.problem));
  /** Offers that don't verify, or that this computer can't take: they can only be declined, and come last. */
  protected readonly brokenOffers = computed(() => (this.inbox()?.offers ?? []).filter((o) => !!o.problem));
  protected readonly liveReceived = computed(() => this.shownReceived().filter((r) => r.state !== 'revoked' && r.state !== 'expired'));
  protected readonly endedReceived = computed(() => this.shownReceived().filter((r) => r.state === 'revoked' || r.state === 'expired'));
  /** The endpoints a received share's tools aren't in yet. */
  protected readonly useEndpoints = computed(() => {
    const u = this.using();
    return this.endpoints().filter((e) => !u?.endpoints.includes(e.slug));
  });
  protected readonly useErrors = computed(() => {
    const errors: { endpoint?: string; prefix?: string } = {};
    if (!this.useEndpoint()) errors.endpoint = this.useEndpoints().length === 0 ? 'Its tools are in every endpoint of this computer already.' : 'Choose the endpoint to add its tools to.';
    const prefix = this.usePrefix().trim();
    if (prefix && !this.using()?.connection && !validPrefix(prefix)) errors.prefix = 'A lower-case letter, up to 14 more letters or digits, then an underscore: stage_';
    return errors;
  });
  /**
   * When the person has to confirm who they are again, once that is three days away or past: what teammates share
   * with this computer stops working then (docs/teams.md §4).
   */
  protected readonly confirmDue = computed(() => {
    const by = this.teams.status()?.confirmBy;
    return by && Date.parse(by) - this.time.now() < 3 * 86_400_000 ? by : null;
  });
  /** The confirmation in the browser that confirms who the person is again, while it runs. */
  private reconfirming: string | null = null;
  protected readonly confirmOverdue = computed(() => {
    const by = this.confirmDue();
    return by !== null && Date.parse(by) <= this.time.now();
  });
  /** Offer setup only while the person has no working connection and the firewall has an actionable state. */
  protected readonly incomingNeeded = computed(() => {
    const state = this.incomingState();
    if (!this.loaded() || (state !== 'blocked' && (state !== 'not-asked' || this.incomingRequested()))) return false;
    // Working connections make the setup prompt unnecessary. Only the desktop can report firewall permission.
    if (this.received().some(share => share.connected)
      || this.shares().some(share => share.grants.some(grant => grant.sessions > 0))) return false;
    const latest = this.lastIncomingCall();
    return latest !== null && latest <= this.time.now() - RECENT_CALL_MS;
  });

  protected readonly shareEnv = computed(() => this.endpoints().find((e) => e.slug === this.shareEndpoint())?.env ?? null);
  protected readonly shareProd = computed(() => this.shareEnv() === 'prod');
  /** The chosen organization: as it was read for this dialog, or as the list has it meanwhile. */
  protected readonly shareIn = computed(() => {
    const info = this.shareOrgInfo();
    const listed = this.orgs().find(o => o.id === this.shareOrg()) ?? null;
    const initial = this.shareOrgAtOpen();
    if (!listed || !initial || !info || info.id !== listed.id) return listed;
    if (listed.version !== initial.version || listed.role !== initial.role || listed.access !== initial.access
      || listed.followed !== initial.followed || listed.key?.problem !== initial.key?.problem
      || listed.key?.signsHere !== initial.key?.signsHere) return listed;
    return info;
  });
  /** The teams to share with: every team for an admin, the teams they are in for a host (share-rules). */
  protected readonly shareTeams = computed(() => shareTeamsOf(this.shareIn()));
  /** Whether the person shares as an admin, who may also share with the whole organization. */
  protected readonly shareAsAdmin = computed(() => adminOf(this.shareIn()));
  protected readonly managedShare = computed(() => this.teams.status()?.participantRoles === true && ['admin', 'owner'].includes(this.shareIn()?.role ?? ''));
  protected readonly roster = computed(() => {
    const org = this.shareIn();
    return audienceRoster(org, this.meIn(org), this.shareProxies(), this.time.now());
  });
  protected readonly audienceTeamOptions = computed(() => this.shareTeams().map((t) => ({ value: t.id, label: t.name })));
  protected readonly audiencePersonOptions = computed(() => this.roster().map((p) => ({
    value: p.address, label: p.name, detail: [p.name !== p.address ? p.address : '', p.pending ? 'Invited' : '', p.external ? 'External' : '', p.self ? 'You' : ''].filter(Boolean).join(' · '),
  })));
  protected readonly audience = computed<ShareAudience>(() => {
    const kind = this.audienceKind();
    return { kind,
      teams: kind === 'teams' ? this.audienceTeams().filter((id) => this.shareTeams().some((t) => t.id === id)) : [],
      addresses: kind === 'people' ? this.audiencePeople().filter((address) => this.roster().some((p) => p.address === address)) : [],
    };
  });
  protected readonly originalHostOnly = computed(() => {
    const env = this.shareEnv();
    const policy = this.sharePolicy();
    return !env || env === 'prod' || valueAt(policy, 'modes.copy.' + env) !== 'allowed'
      || valueAt(policy, 'proxies.serve.' + env) !== 'allowed';
  });
  protected readonly participants = computed(() => shareParticipants(this.roster(), this.audience(), this.roleChoices(), this.originalHostOnly()));
  protected readonly credentialRecipients = computed(() => this.participants().filter(p => !p.self && p.role === 'host').map(p => p.address));
  protected readonly hostCount = computed(() => this.participants().filter((p) => p.role === 'host').length);
  protected readonly sendsCopy = computed(() => this.credentialRecipients().length > 0);
  protected readonly adminHostPolicy = computed(() => this.managedShare() && !this.originalHostOnly() && this.shareIn()?.hostApproval === 'admins');
  protected readonly futureHosts = computed(() => this.adminHostPolicy() && !this.sendsCopy() && this.allowFutureHosts());
  /** Whether the share being made moves connections to another computer: a copy for a host, now or later. */
  protected readonly sharesCopy = computed(() => this.shareCopy() || this.sendsCopy() || this.futureHosts());
  /** The connections whose copy sends something read on this computer, sealed. */
  protected readonly transferSends = computed(() => this.transferPlan()?.connections.filter((c) => !c.skip && c.sends.length) ?? []);
  /** The connections a copy can't take, which sharing leaves out. */
  protected readonly transferLeft = computed(() => this.transferPlan()?.connections.filter((c) => !!c.skip) ?? []);
  protected readonly hostApprovalsRequired = computed(() => this.shareProd() || (this.managedShare() && this.sendsCopy()) || this.futureHosts());
  protected readonly effectiveShareApprovals = computed(() => this.hostApprovalsRequired() ? 'host' : this.shareApprovals());
  protected readonly shareMembers = computed(() => {
    const org = this.shareIn();
    if (!org?.followed) return [];
    const team = this.shareTeam() ? new Set(addresses(this.teamPeople()).map((email) => email.toLowerCase())) : null;
    const me = this.meIn(org);
    return org.members.map((m) => m.person).filter((p) => p.email && p.id !== me && (!team || team.has(p.email.toLowerCase())));
  });
  protected readonly offered = computed(() => offer(this.shareRows(), this.sharePreset()));
  protected readonly offeredCount = computed(() => this.offered().filter((r) => r.ceiling !== 'OFF').length);
  protected readonly approvalToolCount = computed(() => this.offered().filter(r => r.ceiling === 'APPROVAL').length);
  /** Shared tools that can change data at all, whatever mode they are in. */
  protected readonly changingCount = computed(() => this.offered().filter((r) => r.ceiling !== 'OFF' && r.changes).length);
  protected readonly shareAddresses = computed(() => this.managedShare()
    ? this.participants().filter((p) => !p.self).map((p) => p.address) : addresses(this.sharePeople()));
  /**
   * Whether the person's account has a work domain or tenant of its own. A personal account has none: for it
   * nobody is inside, so everyone it shares with counts as outside its organization.
   */
  protected readonly personal = computed(() => !this.teams.account()?.organization);
  /**
   * The invited addresses that look like they are outside the person's own organization: every address for a
   * personal account, otherwise those on another domain than the person's own. The core decides for real when
   * someone asks, by what their identity provider says; this only pre-sets the choice below and names who it is
   * about.
   */
  protected readonly outside = computed(() => {
    const list = this.shareAddresses().filter(looksLikeAddress);
    if (this.personal()) return list;
    const mine = domainOf(this.teams.account()?.email);
    return list.filter((a) => !mine || domainOf(a) !== mine);
  });
  /**
   * Whether people outside the person's own organization may accept this share: always for a personal account
   * (nobody else could accept); otherwise the person's choice, pre-set by the addresses. Production is no exception
   * (the owner's decision of 2026-11-21): the organization's policy says per environment whether people outside it
   * may accept (`sharing.external`, allowed everywhere by default), and an admin locks it there.
   */
  protected readonly shareOutside = computed(() => {
    if (this.personal()) return true;
    return this.shareOutsideChoice() ?? this.outside().length > 0;
  });
  /**
   * The people of an admin's share whom the organization's history marks External, by name. Such a share invites each
   * person as the history marks them, whatever the dialog holds (Distribution.resolve), so they decide what the
   * company and the endpoint take; nothing in the dialog asks who may accept.
   */
  protected readonly shareExternalPeople = computed(() => this.managedShare()
    ? this.participants().filter((p) => !p.self && p.external).map((p) => p.name) : []);
  /**
   * Whether the endpoint chosen is shared with nobody outside the organization: its environment's policy keeps outside
   * people out (`sharing.external`). Production is no exception of its own (the owner's decision of 2026-11-21): by
   * default people outside may use every environment, and an admin locks one in the policy.
   */
  private readonly shareInternalOnly = computed(() =>
    valueAt(this.sharePolicy(), 'sharing.external.' + this.shareEnv()) === 'not-allowed');
  /**
   * Whether the company chosen admits nobody from outside while this share would let someone outside in: in an admin's
   * share, anyone the history marks External (where the endpoint isn't for internal members only, which nothing here
   * changes); in anyone else's, letting people outside accept. The Team Service takes such a share only from a company
   * that admits external members.
   */
  protected readonly shareNeedsExternal = computed(() => {
    const o = this.shareIn();
    if (o?.kind !== 'company' || o.allowExternal) return false;
    if (this.managedShare()) return this.shareExternalPeople().length > 0 && !this.shareInternalOnly();
    return this.shareOutside();
  });
  /**
   * Whether Share an endpoint offers the company's Allow external members, as Invite people does: to an admin of a
   * company whose history this computer trusts, once the share needs it, or once it was used for that company in this
   * dialog. In an admin's share
   * it comes with the error that names who needs it, on Continue or after a refusal. A host never: only an admin
   * changes it (the owner's decision of 2026-11-21).
   */
  protected readonly shareOffersExternal = computed(() => {
    const o = this.shareIn();
    if (o?.kind !== 'company' || !adminOf(o) || !o.followed || o.key?.problem) return false;
    if (this.shareExternal() === o.id) return true;
    if (!this.shareNeedsExternal()) return false;
    return !this.managedShare() || this.shareTried() || !!this.shareRefusedOutside();
  });
  /**
   * The members named in a share that lets nobody outside accept (People outside my organization may accept off) whom
   * the company's history marks External: the Team Service takes none of them marked inside. Not in an admin's share,
   * which invites each person as the history marks them.
   */
  protected readonly shareMembersOutside = computed(() => {
    const o = this.shareIn();
    if (o?.kind !== 'company' || this.managedShare() || this.shareOutside()) return [];
    const external = new Set(o.members.filter((m) => m.external).map((m) => m.person.email.toLowerCase()));
    return this.shareAddresses().filter((a) => external.has(a.toLowerCase()));
  });
  /**
   * Whether this computer signs for no admin of the company chosen: Allow external members is unavailable here then,
   * and its hint says where it is turned on.
   */
  protected readonly shareExternalElsewhere = computed(() => {
    const key = this.shareIn()?.key;
    return !!key && !key.signsHere;
  });
  /**
   * The addresses named to share with whom the chosen organization's history doesn't name: neither members nor
   * invited. Only members use a share, so they join the organization first.
   */
  protected readonly shareJoining = computed(() => {
    const o = this.shareIn();
    if (!o?.followed) return [];
    const now = this.time.now();
    const known = new Set([
      ...o.members.map((m) => m.person.email.toLowerCase()),
      ...o.invitations.filter((w) => Date.parse(w.until) > now).map((w) => w.address.toLowerCase()),
    ]);
    return this.shareAddresses().filter(looksLikeAddress).filter((a) => !known.has(a.toLowerCase()));
  });
  /**
   * How they join (docs/teams.md §6): an admin's computer invites them first, in the same confirmed action as Invite
   * people (`invite`); a host's computer admits a colleague of the company's own domains when it approves their
   * request, while the organization lets hosts admit (`admit`). Nobody else brings people in (`refused`), and an
   * admin whose admin computer is another one invites from there (`elsewhere`).
   */
  protected readonly shareJoins = computed(() => {
    const o = this.shareIn();
    const joining = this.shareJoining();
    const none: readonly string[] = [];
    if (!o || joining.length === 0) return { invite: none, admit: none, refused: none, elsewhere: false };
    if (o.role === 'admin') {
      return o.key?.signsHere && !o.key.problem
        ? { invite: joining, admit: none, refused: none, elsewhere: false }
        : { invite: none, admit: none, refused: joining, elsewhere: true };
    }
    // Only an admin adds people (the owner's decision of 2026-11-20): nobody else's share admits anyone.
    return { invite: none, admit: none, refused: joining, elsewhere: false };
  });
  /** The hint below the audience field for people who need to join the organization. */
  protected readonly shareJoinLine = computed<string | null>(() => {
    if (this.shareErrors().people) return null;
    const joins = this.shareJoins();
    const o = this.shareIn();
    if (!o) return null;
    const team = this.shareTeams().find((t) => t.id === this.shareTeam())?.name;
    if (joins.invite.length > 0) {
      const one = joins.invite.length === 1;
      const as = roleWords(this.shareRole(), one, team ?? null, o.name);
      return `${listOf(joins.invite)} ${one ? 'isn’t' : 'aren’t'} in ${o.name} yet: sharing invites them to ${o.name} as ${as}${team && this.shareRole() !== 'host' ? `, in its team ${team}` : ''}.`;
    }
    if (joins.admit.length > 0) {
      const one = joins.admit.length === 1;
      return `${listOf(joins.admit)} ${one ? 'isn’t' : 'aren’t'} in ${o.name} yet: approving ${one ? 'their request makes them a member' : 'their requests makes them members'} of ${o.name}.`;
    }
    return null;
  });
  protected readonly shareErrors = computed(() => {
    const errors: { endpoint?: string; org?: string; people?: string; tools?: string } = {};
    if (!this.shareEndpoint() || this.unresolvedEndpoint()) errors.endpoint = 'Choose the endpoint to share.';
    if (!this.shareOrg() || this.unresolvedCompany()) errors.org = 'Choose the company or group to share in.';
    else if (this.shareRoute().refused) errors.org = this.shareRoute().text;
    else if (this.sharePolicyLoading()) errors.org = 'Wait for the sharing settings to load.';
    else if (this.managedShare() && !this.sharePolicy()) errors.org = 'The company sharing policy could not be verified. Choose the company again to retry.';
    else if (valueAt(this.sharePolicy(), 'sharing.enabled') === false) errors.org = 'New shares are paused in Company settings.';
    else if (valueAt(this.sharePolicy(), 'modes.remote.' + this.shareEnv()) === 'not-allowed') errors.endpoint = 'Company settings block remote access for this environment.';
    const host = this.shareHost();
    if (this.shareCopy() && host && this.shareAddresses().some((a) => a.toLowerCase() !== host.email.toLowerCase())) {
      const o = this.shareIn();
      errors.people = `The copy goes to ${o ? this.personName(o, host.account, host.email) : host.email} only: the team’s clients use it through their host.`;
    }
    const list = this.shareAddresses();
    const bad = list.find((a) => !looksLikeAddress(a));
    const org = this.shareIn();
    if (this.managedShare() && !this.roster().some((p) => p.self)) errors.people = 'The organization’s member list is unavailable. Reopen this share after it loads.';
    else if (this.managedShare() && this.audienceKind() === 'teams' && !this.audience().teams.length) errors.people = 'Choose at least one team.';
    else if (this.managedShare() && this.audienceKind() === 'people' && !this.audience().addresses.length) errors.people = 'Choose at least one person.';
    else if (!this.managedShare() && list.length === 0) errors.people = 'Enter at least one email address.';
    else if (bad) errors.people = `“${bad}” isn’t an email address.`;
    else if (org && this.shareExternalPeople().length > 0 && this.shareInternalOnly()) {
      errors.people = `This endpoint is restricted to internal members. Choose an audience without ${listOf(this.shareExternalPeople())}.`;
    } else if (org && this.shareNeedsExternal()) {
      // An admin turns Allow external members on right here (shareOffersExternal); a host can't, so asks an admin.
      const admits = `${org.name} admits only internal members.`;
      errors.people = this.managedShare() ? `${admits} Turn on Allow external members, or choose an audience without ${listOf(this.shareExternalPeople())}.`
        : adminOf(org) ? `${admits} To let people from outside accept, turn on Allow external members, or share with people inside only.`
        : `${admits} Ask an admin of ${org.name} to turn on Allow external members, or share with people inside only.`;
    } else if (org && this.shareMembersOutside().length > 0) {
      const members = this.shareMembersOutside();
      errors.people = `${listOf(members)} ${members.length === 1 ? 'is an external member' : 'are external members'} of ${org.name}. To share with them, turn on People outside my organization may accept.`;
    }
    const joins = this.shareJoins();
    if (!errors.people && org && joins.refused.length > 0) {
      const who = `${listOf(joins.refused)} ${joins.refused.length === 1 ? 'isn’t' : 'aren’t'} in ${org.name}.`;
      errors.people = joins.elsewhere ? `${who} Use Invite people in Team on the computer you administer ${org.name} from.` : `${who} An admin can invite them from Team.`;
    } else if (!errors.people && org && joins.invite.length > 0) {
      // As Invite people does: a company invites people outside its domains only with external members on, and
      // every invitation holds a place of the member limit. Reaching here with them off, this share lets nobody
      // outside accept: letting people outside accept comes first, and Allow external members is offered then.
      const outsiders = org.allowExternal ? [] : joins.invite.filter((a) => outsideCompany(org, a));
      const room = org.memberLimit - org.memberCount;
      if (outsiders.length > 0) {
        errors.people = `${listOf(outsiders)} ${outsiders.length === 1 ? 'is' : 'are'} outside ${org.name}’s domains. To share with them, turn on People outside my organization may accept.`;
      } else if (org.memberLimit > 0 && joins.invite.length > room) {
        errors.people = `${org.name} has room for ${Math.max(room, 0)} more ${room === 1 ? 'member' : 'members'}, counting the invitations that wait: sharing would invite ${joins.invite.length}.`;
      }
    }
    // A host shares with people already in the team (the owner's decision of 2026-11-20): an admin adds the others.
    if (!errors.people && org && !this.managedShare() && !this.shareAsAdmin()) {
      const team = this.shareTeams().find((t) => t.id === this.shareTeam());
      const inTeam = new Set((team?.members ?? []).map((m) => m.person.email.toLowerCase()));
      const outside = list.filter(looksLikeAddress).filter((a) => !inTeam.has(a.toLowerCase()));
      if (team && outside.length > 0) {
        errors.people = `${listOf(outside)} ${outside.length === 1 ? 'isn’t' : 'aren’t'} in ${team.name}. A host shares with people already in the team: an admin adds people to it.`;
      }
    }
    if (this.shareEndpoint()) {
      if (this.toolsLoading()) errors.tools = 'Wait until the endpoint’s tools are loaded.';
      else if (this.toolsError()) errors.tools = 'The endpoint’s tools didn’t load. Choose the endpoint again.';
      else if (this.offeredCount() === 0) errors.tools = this.shareRows().length === 0 ? 'This endpoint has no tools that are on.' : 'Choose at least one tool.';
    }
    return errors;
  });
  protected readonly shareValid = computed(() => Object.keys(this.shareErrors()).length === 0);
  /**
   * What the person has to do before the last step's Share button works, which its tooltip says: choose a host, choose
   * a tool, or confirm the invitations it makes in the desktop app. Null on the first step and when none of these holds.
   * The button is also unavailable, with no tooltip, while sharing or a confirmation is under way and while what a copy
   * takes is read or couldn't be read, which the dialog shows on its own.
   */
  protected readonly shareBlocked = computed(() => {
    if (this.shareStep() !== 2) return null;
    const managed = this.managedShare();
    if (managed && !this.hostCount()) {
      return this.originalHostOnly()
        ? `Choose Host for yourself in Share roles. ${this.shareProd() ? 'Only this computer can host a production endpoint.' : 'Company settings keep credentials on this computer.'}`
        : 'Choose Host for at least one participant in Share roles.';
    }
    if (!this.offeredCount()) return this.shareErrors().tools ?? 'Choose at least one tool.';
    const joining = this.shareJoins().invite;
    if (!managed && joining.length > 0 && !this.canConfirm()) {
      return `Inviting ${listOf(joining)} to ${this.shareIn()?.name ?? 'the organization'} is confirmed in the GateRook desktop app.`;
    }
    return null;
  });

  constructor() {
    // What the copy takes follows the endpoint, the selected tools and whether the share gives a copy at all: read
    // again on the review step whenever one of them changes.
    effect(() => {
      const endpoint = this.shareStep() === 2 && this.sharesCopy() ? this.shareEndpoint() : '';
      const tools = this.offered().filter((r) => r.ceiling !== 'OFF').map((r) => ({ connection: r.connection, tool: r.tool }));
      untracked(() => void this.readTransfers(endpoint, tools));
    });
    effect(() => {
      const account = this.teams.verifyingSignIn() && this.shownAccount();
      this.verificationStartedAt.set(account ? untracked(this.time.now) : null);
    });
    effect(onCleanup => {
      const org = this.directoryFor();
      const account = this.shownAccount();
      const view = this.companyView();
      this.teams.inbox();
      this.rolesReload();
      let current = true;
      onCleanup(() => { current = false; });
      if (!org || !account || view !== 'detail') {
        this.roleData.set(null);
        return;
      }
      void Promise.all([this.api.managedShares(org), this.api.shareRoleRequests(org)]).then(([managed, requests]) => {
        if (current) this.roleData.set({ org, account, managed, requests: requests.filter(r => r.org === org) });
      }).catch(() => { if (current) this.roleData.set(null); });
    });
    effect(onCleanup => {
      const org = this.directoryFor();
      const account = this.shownAccount();
      this.received();
      this.shares();
      let current = true;
      onCleanup(() => { current = false; });
      if (!org || !account) {
        this.directoryResult.set(null);
        return;
      }
      void this.api.shareDirectory(org).then(rows => {
        if (current) this.directoryResult.set({ org, account, shares: rows.filter(r => r.org === org) });
      }).catch(() => {
        if (current) this.directoryResult.set({ org, account, shares: null });
      });
    });
    // The people of a team's share follow the team and the mode (a copy for the host, or the clients through this
    // computer) until the person types their own.
    effect(() => {
      const people = this.teamPeople();
      untracked(() => {
        if (!this.sharePeopleTyped()) this.sharePeople.set(people);
      });
    });
    effect(() => {
      // Another account, or none: nothing of the one before stays on the page, and its late answers are dropped.
      const account = this.shownAccount();
      untracked(() => {
        this.generation++;
        this.toolsRequest++;
        this.shareOrgRequest++;
        this.shareOrgInfo.set(null);
        this.confirming.set(null);
        this.reconfirming = null;
        for (const dialog of this.dialogs()) dialog.close();
        this.orgs.set([]);
        this.open.set(null);
        this.hostsOf.set({});
        this.history.set([]);
        this.historyRead.set(false);
        this.proposals.set([]);
        this.orgPolicy.set(null);
        this.orgDomains.set(null);
        this.domainDraft.set('');
        this.domainError.set(null);
        this.policyFailed.set(null);
        this.computerNames.set({});
        this.computersAsked.clear();
        this.joining.set(account ? rememberedJoins(account) : []);
        this.shares.set([]);
        this.shareInvitations.set([]);
        this.received.set([]);
        this.devices.set([]);
        this.proxyRoles.set([]);
        this.relayed.set([]);
        this.loaded.set(false);
        this.problem.set(null);
        if (account !== null) void this.load(false);
      });
    });
    effect(() => {
      // Whenever what waits was read again (every two minutes, after each decision, and when the core says that an
      // organization's history moved), who is connected, whose access is open and what the organizations are now is
      // read with it: the page shows the present, not the moment it was opened.
      const inbox = this.teams.inbox();
      untracked(() => {
        if (!inbox || !this.loaded() || inbox === this.inboxAtLoad) return;
        void this.readIncoming();
        void this.reloadShares().catch(() => undefined);
        void this.reloadOrgs().catch(() => undefined);
      });
    });
    effect(() => {
      // What this computer received changed (an approval was taken, a share ended, a session opened or closed).
      const changes = this.teams.receivedChanges();
      untracked(() => {
        if (changes > 0 && this.loaded()) void this.reloadReceived().catch(() => undefined);
      });
    });
    let lastSignIn = this.teams.signInRevision();
    effect(() => {
      const revision = this.teams.signInRevision();
      if (revision === lastSignIn) return;
      lastSignIn = revision;
      untracked(() => { if (this.teams.signedIn()) void this.load(false); });
    });
    effect(() => {
      const ended = this.teams.confirmationEnded();
      untracked(() => {
        if (!ended) return;
        // Said once: the store outlives the page, and the next opening of Teams mustn't say it again.
        this.teams.confirmationEnded.set(null);
        void this.afterConfirmation(ended);
      });
    });
    const destroy = inject(DestroyRef);
    const activity = inject(ActivityApi);
    destroy.onDestroy(inject(EventStream).on('audit.call', call => {
      if (call.client !== 'playground' && (call.decision === 'allowed' || call.decision === 'approved')) {
        this.observeIncoming(call.at);
      }
    }));
    effect(() => {
      const state = this.incomingState();
      if (state !== 'not-asked' && state !== 'blocked') return;
      const from = new Date(untracked(this.time.now) - RECENT_CALL_MS).toISOString();
      void activity.events({ q: 'decision:allowed decision:approved -client:playground', from, limit: 1 })
        .then(page => { if (page.events[0]) this.observeIncoming(page.events[0].at); })
        .catch(() => {}).finally(() => this.lastIncomingCall.update(previous => previous ?? 0));
    });
    destroy.onDestroy(this.desktop.onIncomingChanged(() => void this.readIncoming()));
    destroy.onDestroy(() => this.stopIncomingWatch());
    effect(() => {
      const company = this.company();
      const id = company ?? this.org();
      const list = this.myOrgs();
      untracked(() => {
        const wanted = list.find((o) => o.id === id) ?? (company ? null : list.find((o) => o.id === this.open()?.id) ?? list[0]) ?? null;
        if (!wanted) this.open.set(null);
        else if (wanted.id !== this.open()?.id) void this.openOrg(wanted);
        else this.open.set(wanted);
      });
    });
    effect(onCleanup => {
      const slug = this.share();
      if (!slug || !this.teams.signedIn() || !this.loaded() || !this.myOrgs().length || this.busy() || this.recovery()) return;
      let current = true;
      onCleanup(() => current = false);
      untracked(() => void this.startShare(slug, null, () => current));
    });
  }

  // ── Loading ──────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Everything the page shows; each part fails by itself. `status`: also who is signed in, so that Reload finds a
   * session that ended meanwhile (the page then shows the sign-in instead of an error it can't act on).
   */
  protected async load(status = true): Promise<void> {
    const generation = this.generation;
    const request = ++this.loadRequest;
    const revision = this.teams.signInRevision();
    const current = () => generation === this.generation && request === this.loadRequest && revision === this.teams.signInRevision();
    this.problem.set(null);
    if (status) {
      await this.teams.refresh();
      if (!current() || !this.teams.signedIn()) return;
    }
    const failed: string[] = [];
    let orgsRead = false;
    const part = async <T>(read: () => Promise<T>, show: (value: T) => void): Promise<void> => {
      try {
        const value = await read();
        if (current()) show(value);
      } catch (e) {
        if (current() && !this.teams.handleRevalidation(e)) failed.push(text(e));
      }
    };
    await Promise.all([
      part(() => this.api.orgs(), (v) => {
        orgsRead = true;
        this.orgs.set(v);
      }),
      part(() => this.api.shares(), (v) => this.shares.set(v)),
      // Who waits is read from GateRook Teams: when that fails, the shares show without it.
      part(() => this.api.shareInvitations().catch(e => {
        if (current()) this.teams.handleRevalidation(e);
        return null;
      }), (v) => {
        if (v) this.shareInvitations.set(v);
      }),
      part(() => this.api.received(), (v) => this.received.set(v)),
      part(() => this.endpointsApi.list(), (v) => this.endpoints.set(v)),
      part(() => this.api.devices(), (v) => this.devices.set(v)),
      part(() => this.api.proxyRoles(), (v) => this.proxyRoles.set(v)),
      part(() => this.api.relays(), (v) => this.relayed.set(v)),
      this.teams.refreshInbox(true),
      this.readIncoming(),
    ]);
    if (!current()) return;
    if (failed.length > 0) this.problem.set(failed[0]);
    this.inboxAtLoad = this.teams.inbox();
    this.loaded.set(true);
    // Reload reads what belongs to the open organization again; the first load opens one through the list.
    const shown = this.orgs().find((o) => o.id === this.open()?.id && o.role !== null);
    if (shown) void this.openOrg(shown);
    if (orgsRead) void this.afterOrgs(this.orgs());
  }

  /**
   * Shows organization `o` as the list has it, then reads what belongs to it: its hosts, its history, and for an
   * admin the changes to the admins that wait. Each part fails by itself; one this computer doesn't follow yet has
   * nothing verified to show.
   */
  private async openOrg(o: Org): Promise<void> {
    // The organization asked for last is the one shown, whichever answer arrives last.
    const request = ++this.orgRequest;
    const generation = this.generation;
    const current = (): boolean => request === this.orgRequest && generation === this.generation;
    if (this.open()?.id !== o.id) {
      this.history.set([]);
      this.historyRead.set(false);
      this.historyFailed.set(null);
      this.historyShown.set(HISTORY_PAGE);
      this.proposals.set([]);
      this.orgPolicy.set(null);
      this.policyFailed.set(null);
      this.orgDomains.set(null);
      this.domainDraft.set('');
      this.domainError.set(null);
    }
    this.open.set(o);
    if (!o.followed || !o.key) return;
    const readProposals = o.role === 'admin' && (o.kind === 'company' || o.key.threshold > 1) && !o.key.problem;
    await Promise.all([
      // An admin's Policy card: the policy as the history this computer verified holds it.
      (['admin', 'owner'].includes(o.role ?? '') && !o.key.problem ? this.api.orgPolicy(o.id) : Promise.resolve(null)).then((policy) => {
        if (!current()) return;
        this.orgPolicy.set(policy && { org: o.id, policy });
        this.policyFailed.set(null);
      }, (e: unknown) => {
        if (current()) this.policyFailed.set(text(e));
      }),
      // Hosts show as clients until it can be read; the rest of the organization is shown.
      o.key.problem ? Promise.resolve() : this.readHosts(o),
      // An admin's domain field: their own domain while the company doesn't trust it, and who must update first.
      o.kind === 'company' && o.role === 'admin' && !o.key.problem ? this.api.domains(o.id).then((domains) => {
        if (current()) this.orgDomains.set({ org: o.id, domains });
      }, () => undefined) : Promise.resolve(),
      this.api.history(o.id).then((entries) => {
        if (!current()) return;
        this.history.set(entries);
        this.historyRead.set(true);
        this.historyFailed.set(null);
      }, (e: unknown) => {
        if (current()) this.historyFailed.set(text(e));
      }),
      (readProposals ? this.api.proposals(o.id) : Promise.resolve([])).then((list) => {
        if (current()) this.proposals.set(list);
      }, () => undefined),
    ]);
    if (current()) void this.readAdminComputers(o);
  }

  private async readHosts(o: Org): Promise<void> {
    const generation = this.generation;
    try {
      const hosts = await this.api.proxies(o.id);
      if (generation === this.generation) this.hostsOf.update((all) => ({ ...all, [o.id]: hosts }));
    } catch {
      // What was read before stands.
    }
  }

  /**
   * The names of the computers that sign for the other admins: the history holds ids, and the core lists a member's
   * computers with their names to an admin. Asked once for each admin whose computers have no name here yet.
   */
  private async readAdminComputers(o: Org): Promise<void> {
    if (o.role !== 'admin' || !o.key || o.key.problem) return;
    const generation = this.generation;
    const own = new Set(this.devices().map((d) => d.id));
    const nameless = o.key.admins.filter((a) => !own.has(a.device) && !this.computerNames()[a.device] && !this.computersAsked.has(a.device));
    nameless.forEach((a) => this.computersAsked.add(a.device));
    for (const member of new Set(nameless.map((a) => a.member))) {
      try {
        const computers = await this.api.computers(o.id, member);
        if (generation !== this.generation) return;
        this.computerNames.update((names) => ({ ...names, ...Object.fromEntries(computers.filter((c) => c.name).map((c) => [c.id, c.name])) }));
      } catch {
        // The table tells such a computer apart by the start of its id.
      }
    }
  }

  private async reloadOrgs(): Promise<void> {
    const generation = this.generation;
    const list = await this.api.orgs();
    if (generation !== this.generation) return;
    this.orgs.set(list);
    const shown = list.find((o) => o.id === this.open()?.id && o.role !== null);
    if (shown) await this.openOrg(shown);
    void this.afterOrgs(list);
  }

  /**
   * What follows a reading of the organizations: the hosts of those that aren't open (a role of the person on
   * another computer shows wherever it is), and whether the invitations the person accepted were completed.
   */
  private async afterOrgs(list: readonly Org[]): Promise<void> {
    const generation = this.generation;
    const account = this.shownAccount();
    if (account) this.teams.rememberCompanies(account, list);
    await Promise.all(list.filter((o) => o.role !== null && o.followed && !o.key?.problem && o.id !== this.open()?.id).slice(0, 20)
      .map((o) => this.readHosts(o)));
    if (!account || generation !== this.generation || this.joining().length === 0) return;
    const waiting: PendingJoin[] = [];
    let unlisted = false;
    for (const j of this.joining()) {
      const listed = list.find((o) => o.id === j.org) ?? null;
      let org = listed;
      try {
        // An organization the person was only invited to isn't in the list: the core answers for it by its id.
        org = listed?.role ? listed : await this.api.org(j.org);
      } catch (e) {
        // Gone: the invitation was withdrawn or ran out, or the organization was deleted.
        if (isApiError(e) && (e.status === 404 || e.status === 410)) continue;
      }
      if (org?.role) {
        unlisted ||= !listed?.role;
        this.toasts.show({ tone: 'success', title: `You are in ${org.name}`, body: 'An admin’s computer completed your membership. Open Team to see the directory.' });
        continue;
      }
      waiting.push(j);
    }
    if (generation !== this.generation || waiting.length === this.joining().length) return;
    this.joining.set(waiting);
    rememberJoins(account, waiting);
    // A join that was completed after the list was read: read the list again, so the organization shows.
    if (unlisted) void this.reloadOrgs().catch(() => undefined);
  }

  private async reloadShares(): Promise<void> {
    const generation = this.generation;
    const [shares, invitations] = await Promise.all([this.api.shares(), this.api.shareInvitations().catch(() => null)]);
    if (generation !== this.generation) return;
    this.shares.set(shares);
    if (invitations) this.shareInvitations.set(invitations);
  }

  private async reloadReceived(): Promise<void> {
    const generation = this.generation;
    const received = await this.api.received();
    if (generation === this.generation) this.received.set(received);
  }

  // ── Words ────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Who shares: the name they chose with the address their identity provider vouches for, or the address alone. */
  protected hostOf(x: { readonly host: string | null; readonly hostName: string | null }): string {
    return x.host ?? x.hostName ?? 'a teammate';
  }

  protected receivedStatus(r: ReceivedShare): { tone: string; text: string } {
    if (r.mode === 'copy') {
      switch (r.state) {
        case 'delivering': return { tone: 'warning', text: 'Arriving' };
        case 'ready': return { tone: 'info', text: 'Ready to add' };
        case 'added':
          return r.copy?.suspended ? { tone: 'warning', text: 'Lease ran out' }
            : r.copy?.update ? { tone: 'info', text: 'Update waits' } : { tone: 'success', text: 'On this computer' };
        default: break;
      }
    }
    switch (r.state) {
      case 'waiting': return { tone: 'warning', text: `Waiting for ${this.hostOf(r)}` };
      case 'denied': return { tone: 'neutral', text: 'Declined' };
      case 'unanswered': return { tone: 'neutral', text: 'No answer' };
      case 'failed': return { tone: 'danger', text: 'Not sent' };
      case 'ready': return { tone: 'info', text: 'Approved' };
      case 'standby': return { tone: 'neutral', text: 'Standby host' };
      case 'added': return r.connected ? { tone: 'success', text: 'Connected now' } : { tone: 'neutral', text: 'Not connected' };
      case 'expired': return { tone: 'neutral', text: 'Ended' };
      default: return { tone: 'neutral', text: 'Ended' };
    }
  }

  protected readonly endedBecause = endedBecause;

  protected initialsOf(name: string | null, email: string | null): string {
    return initials(name || email || '');
  }

  /**
   * The organization a share of this computer is in: by the list the page has, else by the name the history this
   * computer verified has for it (the Team Service lists no deleted organization), saying so when it was deleted.
   */
  protected orgOfShare(s: Share): string {
    const listed = this.orgs().find((o) => o.id === s.org);
    if (listed) return listed.name;
    if (s.orgName) return s.orgDeleted ? `${s.orgName}, deleted` : s.orgName;
    return 'an organization';
  }

  protected orgName(id: string): string {
    return this.orgs().find((o) => o.id === id)?.name ?? 'an organization';
  }

  /** The organization `id` as the page read it, or null. */
  protected orgOf(id: string): Org | null {
    return this.orgs().find((o) => o.id === id) ?? null;
  }

  /** Whether the first-contact view holds an admin whose address their identity provider didn't confirm just now. */
  protected unconfirmedAdmins(d: FirstContact): boolean {
    return d.admins.some((a) => !a.verified);
  }

  protected roleWords(roles: readonly string[]): string {
    const relay = roles.includes('relay');
    const serve = roles.includes('serve');
    return relay && serve ? 'relay and serve shared endpoints' : serve ? 'serve shared endpoints' : 'relay encrypted sessions';
  }

  /**
   * What a member is to the organization (docs/teams.md §6): an admin, a host (designated to serve, accepted or
   * not yet), or a client, who uses shared endpoints through a host.
   */
  protected accessOf(m: OrgMember): TeamAccess {
    if (m.role === 'admin') return 'admin';
    const p = this.proxyOf(m.person.id);
    if (p && p.roles.includes('serve')) return 'host';
    return m.access === 'host' ? 'host' : 'client';
  }

  /**
   * In a browser tab, where nothing can be confirmed, a role select keeps only what narrows: a host can be made a
   * client there. Every other choice is confirmed in the desktop app.
   */
  protected roleChoiceOff(m: OrgMember, to: TeamAccess): boolean {
    // An admin signs from the computer the history names for them, which was removed: another one goes there first.
    if (to === 'admin' && m.computerRemoved && this.accessOf(m) !== 'admin') return true;
    if (this.roleChoiceWhy(m, to)) return true;
    if (this.canConfirm()) return false;
    const from = this.accessOf(m);
    return to !== from && !(from === 'host' && to === 'client');
  }

  /**
   * Why a role can't be chosen for `m`, or null: somebody only GateRook's emailed code vouches for is never a host, nor
   * a company's admin (the owner's decision of 2026-11-21); the core refuses it too.
   */
  protected roleChoiceWhy(m: OrgMember, to: TeamAccess): string | null {
    if (!emailCode(m.person.provider) || this.accessOf(m) === to) return null;
    if (to === 'host') return 'Signs in with an emailed code: can’t be a host.';
    if (to === 'admin' && this.open()?.kind === 'company') return 'Signs in with an emailed code: can’t administer a company.';
    return null;
  }

  /**
   * The person's own member id in `o`: the admin this computer signs for, else the member whose address is the
   * account's. The account itself carries another id, the Team Service's.
   */
  protected meIn(o: Org | null | undefined): string | null {
    if (!o) return null;
    const here = o.key?.admins.find((a) => a.thisComputer);
    if (here) return here.member;
    const mine = this.myAddresses();
    return o.members.find((m) => mine.includes(m.person.email.toLowerCase()))?.person.id ?? null;
  }

  /** The name of member `member` of `o` as its member row shows it, else `otherwise` (the address a record holds). */
  protected personName(o: Org, member: string, otherwise: string): string {
    const person = o.members.find((m) => m.person.id === member)?.person;
    return person?.name || person?.email || otherwise;
  }

  /** A name by the address an organization's history holds: the member's name where the page has that organization. */
  protected nameIn(org: string, address: string | null | undefined): string | null {
    if (!address) return null;
    const o = this.orgs().find((x) => x.id === org);
    return o ? memberNames(o)(address) : address;
  }

  /** A computer's name where the page knows it; else what tells it apart, the start of its id. */
  protected computerName(id: string): string {
    return this.devices().find((d) => d.id === id)?.name || this.computerNames()[id] || `Computer ${id.slice(0, 8)}…`;
  }

  /** One of the person's own computers, as a sentence names it. */
  protected myComputer(id: string): string {
    const name = this.devices().find((d) => d.id === id)?.name;
    return name ? `your computer ${name}` : 'another computer of yours';
  }

  /**
   * A computer of the person that the open organization's history names for them, when the page can tell: one that
   * signs for them as an admin, another computer of the account that the core lists as signing for them there (the
   * one they joined from, the one an admin put in its place, or the one of their host role), or the one that holds
   * their host role. The account's computers name organizations by name, so only one of that name counts.
   */
  protected readonly namedElsewhere = computed(() => {
    const o = this.open();
    const me = this.me();
    const here = this.thisDevice();
    if (!o?.key || !me || o.key.namedNowhere) return null;
    const one = this.myOrgs().filter((x) => x.name === o.name).length === 1;
    const id = o.key.admins.find((a) => a.member === me && a.device !== here)?.device
      ?? (one ? this.devices().find((d) => !d.current && d.state === 'active' && d.signsIn.includes(o.name))?.id : undefined)
      ?? this.proxies().find((p) => p.account === me && p.state !== 'ended' && !!p.device && p.device !== here)?.device ?? null;
    return id ? this.myComputer(id) : null;
  });

  /** When an organization's history was last checked: "2 h ago", or "yesterday at 13:05" once that was another day. */
  protected checkedWhen(at: string): string {
    const relative = this.time.relative(at);
    return /^(yesterday|\d+ days? ago)$/.test(relative) ? `${relative} at ${this.time.clock(at)}` : relative;
  }

  /** What the open organization's key and code are called: a group has a group key. */
  protected kindWord(o: { readonly kind: string }): string {
    return o.kind === 'company' ? 'Company' : 'Group';
  }

  /** How the open organization's history stands on this computer, for the status beside History. */
  protected historyStatus(o: Org): { readonly tone: string; readonly text: string; readonly at: string | null } {
    const key = o.key;
    if (key?.problem === 'invalid') return { tone: 'danger', text: 'A change isn’t valid', at: null };
    if (key?.problem) return { tone: 'danger', text: 'Differs between computers', at: null };
    const at = key?.verifiedAt ?? null;
    if (!at) return { tone: 'warning', text: 'Not checked yet', at: null };
    const old = this.stale().some((x) => x.org.id === o.id) || this.time.minute() - Date.parse(at) > HISTORY_FRESH.prodMs;
    return old ? { tone: 'warning', text: 'Last checked', at } : { tone: 'success', text: 'Checked', at };
  }

  /** What a problem with an organization's history is called where it is told. */
  protected problemTitle(o: Org): string {
    switch (o.key?.problem) {
      case 'invalid': return `${o.name}’s history has a change that isn’t valid`;
      // An entry this computer saw long after the change it holds had expired: it was put in under an earlier time.
      case 'late': return `${o.name}’s history has a change that came in long after it was made`;
      default: return `${o.name}’s history differs between computers`;
    }
  }

  /**
   * Why a share from this computer serves nobody right now: its organization's history is no longer trusted, or
   * went without a check for too long (24 hours for a production share, 7 days for any other).
   */
  protected shareHold(s: Share): { readonly kind: 'problem' | 'stale'; readonly org: Org; readonly at: string | null } | null {
    const org = this.orgs().find((o) => o.id === s.org);
    if (!org?.key) return null;
    if (org.key.problem) return { kind: 'problem', org, at: null };
    if (s.state !== 'active') return null;
    const at = org.key.verifiedAt;
    const age = at ? this.time.minute() - Date.parse(at) : Number.POSITIVE_INFINITY;
    return age > (s.env === 'prod' ? HISTORY_FRESH.prodMs : HISTORY_FRESH.otherMs) ? { kind: 'stale', org, at } : null;
  }

  protected accessLabel(a: TeamAccess | null | undefined): string {
    return a === 'admin' ? 'Admin' : a === 'host' ? 'Host' : 'Client';
  }

  /** What the person is to `o`, as a phrase: "an admin", "a host", "a client". */
  protected accessPhrase(o: Org): string {
    const a: TeamAccess = o.role === 'admin' ? 'admin' : (o.access ?? 'client');
    return a === 'admin' ? 'an admin' : a === 'host' ? 'a host' : 'a client';
  }

  /** "Host for Platform · online", or that it waits for them to accept on their computer. */
  protected hostStatus(o: Org, m: OrgMember): { readonly tone: string; readonly label: string } | null {
    const p = this.proxyOf(m.person.id);
    if (!p || !p.roles.includes('serve')) return null;
    const scope = p.team ? (o.teams.find((t) => t.id === p.team)?.name ?? 'a team') : 'everyone';
    if (p.state === 'designated') return { tone: 'warning', label: `Host for ${scope} · not accepted yet` };
    return { tone: p.online ? 'success' : 'neutral', label: `Host for ${scope} · ${p.online ? 'online' : 'offline'}` };
  }

  /**
   * Who could host team `t`: its members who serve nowhere yet. One member holds one designation, so choosing
   * someone who hosts elsewhere would move them; that happens through their role instead.
   */
  protected hostCandidates(t: OrgTeam): OrgTeam['members'] {
    return t.members.filter((m) => !(this.proxyOf(m.person.id)?.roles.includes('serve')));
  }

  /** A member's role of relaying only, which the role select doesn't show. */
  protected relayOnly(m: OrgMember): OrgProxy | null {
    const p = this.proxyOf(m.person.id);
    return p && !p.roles.includes('serve') ? p : null;
  }

  /** Who hosts team `t`: its own host, or one for the whole organization. */
  protected teamHost(t: OrgTeam): OrgProxy | null {
    const serving = this.proxies().filter((p) => p.state !== 'ended' && p.roles.includes('serve'));
    return serving.find((p) => p.team === t.id) ?? serving.find((p) => p.team === null && p.state === 'active') ?? null;
  }

  /** A host's status in the Teams table: waiting to accept, hosting everyone, or online. */
  protected hostState(p: OrgProxy, t: OrgTeam): { readonly tone: string; readonly label: string } {
    if (p.state === 'designated') return { tone: 'warning', label: 'Waiting to accept' };
    if (p.team !== t.id) return { tone: p.online ? 'success' : 'neutral', label: 'Hosting for everyone' };
    return { tone: p.online ? 'success' : 'neutral', label: p.online ? 'Online' : 'Offline' };
  }

  /** The name of team `team` of organization `org`, from what the page knows; null for the whole organization. */
  protected teamName(org: string, team: string | null): string | null {
    if (!team) return null;
    const o = this.open()?.id === org ? this.open() : this.orgs().find((x) => x.id === org);
    return o?.teams.find((t) => t.id === team)?.name ?? null;
  }

  protected kindLabel(kind: string): string {
    return kind === 'company' ? 'Company' : 'Group';
  }

  protected people(n: number): string {
    return n === 1 ? '1 person' : `${n} people`;
  }

  protected shareStatus(s: Share): { tone: string; text: string } {
    if (s.deliveryRejected) return { tone: 'danger', text: 'Last update rejected' };
    if (s.state === 'revoked') return { tone: 'neutral', text: 'Revoked' };
    if (Date.parse(s.expiresAt) <= this.time.minute()) return { tone: 'neutral', text: 'Ended' };
    const hold = this.shareHold(s);
    if (hold?.kind === 'problem') return { tone: 'danger', text: 'Stopped' };
    if (s.state === 'paused') return { tone: 'warning', text: 'Paused' };
    if (hold) return { tone: 'warning', text: 'On hold' };
    return { tone: 'success', text: 'Sharing' };
  }

  protected grantStatus(s: Share, g: ShareGrant): { tone: string; text: string } {
    if (g.state !== 'live') return { tone: 'neutral', text: 'Revoked' };
    if (s.mode === 'copy') {
      if (!g.delivered) return { tone: 'warning', text: 'Copy on its way' };
      return g.leaseUntil ? { tone: 'success', text: `Has the copy · lease until ${this.time.date(g.leaseUntil, true)}` } : { tone: 'warning', text: 'Has the copy · no lease yet' };
    }
    if (g.sessions > 0) return { tone: 'success', text: 'Connected now' };
    if (s.access === 'ask') return g.windowOpen ? { tone: 'info', text: g.windowUntil ? `Open until ${this.time.clock(g.windowUntil)}` : 'Open until you close it' } : { tone: 'neutral', text: 'Asks before each use' };
    return { tone: 'neutral', text: 'Has access' };
  }

  /** When sharing stops unless the person signs in again: "in 5 h", "tomorrow", or "soon" once it is due. */
  protected stopsWhen(deadline: string): string {
    return Date.parse(deadline) > this.time.now() ? this.time.relative(deadline) : 'soon';
  }

  protected liveGrants(s: Share): ShareGrant[] {
    return s.grants.filter((g) => g.state === 'live');
  }

  protected modeLabel(mode: string): string {
    return mode === 'READ_ONLY' ? 'Read only' : mode === 'APPROVAL' ? 'Approval' : mode === 'BYPASS' ? 'Bypass' : 'Off';
  }

  protected modeClass(mode: string): string {
    return mode === 'READ_ONLY' ? 'gw-mode--read' : mode === 'APPROVAL' ? 'gw-mode--approval' : mode === 'BYPASS' ? 'gw-mode--bypass' : 'gw-mode--off';
  }

  protected memberTeams(o: Org, m: OrgMember): OrgTeam[] {
    return o.teams.filter((t) => t.members.some((x) => x.person.id === m.person.id));
  }

  /** The member's teams as the kit's Team page lists them: "Platform, Data", or null for none. */
  protected memberTeamNames(o: Org, m: OrgMember): string | null {
    return this.memberTeams(o, m).map((t) => t.name).join(', ') || null;
  }

  /** The people invited into team `t` who haven't joined yet: "dana@acme.example", or null for none. */
  protected teamInvitees(o: Org, t: OrgTeam): string | null {
    return o.invitations.filter((w) => intendedTeamIds(w).includes(t.id)).map((w) => w.address).join(', ') || null;
  }

  protected outsiders(t: OrgTeam, o: Org): OrgMember[] {
    return o.members.filter((m) => !t.members.some((x) => x.person.id === m.person.id));
  }

  /** The role of member `member` in the open organization that hasn't ended, or null. */
  protected proxyOf(member: string): OrgProxy | null {
    return this.proxies().find((p) => p.account === member && p.state !== 'ended') ?? null;
  }

  /** A host as the open organization's members name them. */
  protected hostName(p: OrgProxy): string {
    const o = this.open();
    return o ? this.personName(o, p.account, p.name || p.email) : p.name || p.email;
  }

  /** Intended team memberships recorded on the signed invitation. */
  protected invitationTeam(o: Org, w: OrgWaiting): string | null {
    return intendedTeamIds(w).map(id => o.teams.find(t => t.id === id)?.name ?? 'A team').join(', ') || null;
  }

  /** Who invited: "you", or the member's name by the address the invitation records. */
  protected invitedBy(o: Org, w: OrgWaiting): string {
    if (!w.invitedBy) return 'an admin';
    return this.myAddresses().includes(w.invitedBy.toLowerCase()) ? 'you' : memberNames(o)(w.invitedBy);
  }

  /** Whether an admin of an organization the person looks at for the first time is outside their own organization. */
  protected externalAdmin(a: FirstContactAdmin): boolean {
    const mine = this.teams.account()?.organization;
    return !mine || !a.organization || mine.toLowerCase() !== a.organization.toLowerCase();
  }

  // ── Tabs ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Mirrors the selected tab in the URL's fragment, so a link opens it (`/teams#people`). */
  protected onTab(tab: string): void {
    void this.router.navigate([], { relativeTo: this.route, fragment: tab.replace(/^teams-tab-/, ''), queryParamsHandling: 'preserve', replaceUrl: true });
  }

  protected pickOrg(id: string): void {
    if (this.companyView()) {
      void this.router.navigate(['/companies', id, 'people']);
      return;
    }
    void this.router.navigate([], { relativeTo: this.route, queryParams: { org: id }, queryParamsHandling: 'merge', fragment: 'people', replaceUrl: true });
  }

  // ── What waits ───────────────────────────────────────────────────────────────────────────────────────────────

  protected approve(r: ShareRequest): Promise<void> {
    const copy = this.shares().find((s) => s.id === r.share)?.mode === 'copy';
    return this.confirmed({ kind: 'approve-request', share: r.share, request: r.id }, async () => {
      this.toasts.show({ tone: 'success', title: `${r.email ?? 'They'} can use “${r.title}”`, body: copy
        ? 'A sealed copy goes to their GateRook and runs there. Revoking their access in Endpoint sharing removes the copy from their computer.'
        : 'Their calls run through this computer. You can revoke their access in Endpoint sharing.' });
      await this.reloadShares();
    });
  }

  /** The person behind a request to use a share now, as the share's own record of them says. */
  protected windowGrant(w: WindowRequest): ShareGrant | null {
    return this.shares().find((s) => s.id === w.share)?.grants.find((g) => g.id === w.grant) ?? null;
  }

  protected deny(r: ShareRequest): Promise<void> {
    return this.act('deny', async () => {
      await this.api.deny(r.id);
      await this.teams.refreshInbox(true);
    });
  }

  /** Opens access for one use of an "ask me each time" share: it gives access, so the desktop confirms it. */
  protected allow(w: WindowRequest, duration: '1h' | '8h' | 'forever'): Promise<void> {
    return this.confirmed({ kind: 'open-window', grant: w.grant, duration }, () => this.reloadShares());
  }

  protected refuse(w: WindowRequest): Promise<void> {
    return this.act('window', async () => {
      await this.api.closeWindow(w.grant);
      await Promise.all([this.reloadShares(), this.teams.refreshInbox(true)]);
    });
  }

  protected decline(i: OrgInvitation): Promise<void> {
    return this.act('invitation', async () => {
      await this.api.declineInvitation(i.id);
      await this.teams.refreshInbox(true);
    });
  }

  /**
   * Lets in somebody whose address only a code GateRook emailed vouches for and who accepted their invitation: it
   * makes them a member, so the desktop confirms it, and the prompt says who vouched.
   */
  protected letIn(j: InboxAccepted): Promise<void> {
    return this.confirmed({ kind: 'org-admit', org: j.org, request: j.id, change: { what: 'accepted' } }, async () => {
      this.toasts.show({ tone: 'success', title: `${j.email} is a member of ${j.orgName}`, body: 'They are an external client.' });
      await this.reloadOrgs();
    });
  }

  /**
   * Withdraws the invitation that somebody whose address only an emailed code vouches for accepted: nobody is let in,
   * so the page does it (it narrows).
   */
  protected withdrawAccepted(j: InboxAccepted): Promise<void> {
    return this.act('join', async () => {
      await this.api.uninvite(j.org, j.id);
      this.toasts.show({ tone: 'success', title: 'Invitation withdrawn', body: `${j.email} won't join ${j.orgName}.` });
      await this.teams.refreshInbox(true);
    });
  }

  // ── Sign-in by emailed code ─────────────────────────────────────────────────────────────────────────────────────

  /** A provider's button: Google and Microsoft open in the browser, an emailed code in this page's dialog. */
  protected chooseProvider(provider: string): void {
    if (emailCode(provider)) this.openEmail();
    else void this.teams.start(provider);
  }

  /** Signs in again as the account this computer serves: with its provider, or a new emailed code to its address. */
  protected signInAgain(provider: string): void {
    if (emailCode(provider)) this.openEmail('same', this.teams.previous() ?? this.teams.account()?.email ?? '');
    else void this.teams.start(provider, 'same');
  }

  /** Opens the sign-in by emailed code; `same` keeps this computer's key for the account it serves. */
  protected openEmail(account: 'same' | 'new' = 'new', address = ''): void {
    this.emailAccount = account;
    this.emailAddress.set(address);
    this.emailCodeTyped.set('');
    this.emailError.set(null);
    this.emailDialog()?.open();
  }

  protected async sendEmailCode(event: Event): Promise<void> {
    event.preventDefault();
    const address = this.emailAddress().trim();
    if (!address || this.emailBusy()) return;
    this.emailBusy.set('send');
    this.emailError.set(null);
    try {
      await this.teams.startEmail(address, this.emailAccount);
      this.emailCodeTyped.set('');
    } catch (e) {
      this.emailError.set(text(e));
    } finally {
      this.emailBusy.set(null);
    }
  }

  protected async submitEmailCode(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.codeComplete() || this.emailBusy() || this.teams.emailSignIn()?.state !== 'code-sent') return;
    const code = this.emailCodeTyped();
    // What was typed is sent once and not kept: a wrong code is typed again.
    this.emailCodeTyped.set('');
    this.emailBusy.set('code');
    this.emailError.set(null);
    try {
      const answer = await this.teams.submitCode(code);
      if (answer?.state === 'signed-in') {
        this.emailDialog()?.close();
      } else if (answer && answer.state !== 'code-sent' && answer.state !== 'expired') {
        this.emailError.set(answer.message ?? 'The sign-in failed. Start it again.');
      }
    } catch (e) {
      this.emailError.set(text(e));
    } finally {
      this.emailBusy.set(null);
    }
  }

  protected async resendEmailCode(): Promise<void> {
    if (this.resendIn() > 0 || this.emailBusy()) return;
    this.emailBusy.set('resend');
    this.emailError.set(null);
    this.emailCodeTyped.set('');
    try {
      await this.teams.resendCode();
    } catch (e) {
      this.emailError.set(text(e));
    } finally {
      this.emailBusy.set(null);
    }
  }

  /** Back to the address: the code asked for stops being awaited here. */
  protected useAnotherAddress(): void {
    this.emailCodeTyped.set('');
    this.emailError.set(null);
    void this.teams.cancel();
  }

  /** The dialog closed: nothing of a code stays, and a sign-in still waiting for its code ends. */
  protected emailClosed(): void {
    this.emailCodeTyped.set('');
    this.emailError.set(null);
    if (this.teams.emailSignIn()) void this.teams.cancel();
  }

  /** Signs a change to the admins another admin proposed: the desktop's prompt says the change in the core's words. */
  protected signProposal(p: OrgProposal | InboxProposal): Promise<void> {
    const org = p.org;
    const proposal = p.id;
    const company = this.orgOf(org);
    const deletion = this.deletionProposal(company, p);
    if (deletion && !deletion.canSign) return Promise.resolve();
    const name = company?.name ?? ('orgName' in p ? p.orgName : this.orgName(org));
    return this.confirmed({ kind: 'org-root', org, change: { what: 'sign', proposal } }, async (answer) => {
      await this.reloadOrgs();
      // The proposal as the core answered it, or as the open organization lists it now: open while more must sign.
      const state = answerState(answer) ?? (this.open()?.id === org && this.proposals().some((p) => p.id === proposal && p.state === 'open') ? 'open' : null);
      if (deletion) {
        const latest = this.proposals().find(row => row.org === org && row.id === proposal);
        const status = latest ? this.deletionProposal(company, latest)?.status : null;
        this.toasts.show({ tone: 'success', title: 'You signed the deletion request',
          body: state === 'done' ? `${name} is deleted.` : state === 'open'
            ? status ?? 'You can review the remaining signatures in Company settings › Proposals.'
            : 'Check Company settings › Proposals or Logs › Company history for its status.' });
        return;
      }
      this.toasts.show(state === 'open'
        ? { tone: 'success', title: 'You signed the proposal', body: `Other admins of ${name} can sign it in Company settings › Proposals.` }
        : { tone: 'success', title: 'You signed the proposal', body: `Enough admins signed: the change is in ${name}’s history now.` });
    });
  }

  /** This computer becomes a host, or a relay, as the admin named in the organization's history asked. */
  protected acceptHost(p: InboxProxyAsk): Promise<void> {
    return this.confirmed({ kind: 'accept-host', org: p.org }, async () => {
      const serves = p.roles.includes('serve');
      this.toasts.show({
        tone: 'success', title: serves ? `This computer hosts for ${p.teamName || p.orgName}` : `This computer passes sessions along for ${p.orgName}`,
        body: 'You can end this role in Account and devices.',
      });
      // People says "accepted" at once: the organization's hosts are read again with the roles.
      const [roles] = await Promise.all([this.api.proxyRoles(), this.reloadOrgs()]);
      this.proxyRoles.set(roles);
    });
  }

  /** Declines a request to host: the person ends the role that waits for them. */
  protected declineHost(org: string): Promise<void> {
    const me = this.meIn(this.orgs().find((o) => o.id === org));
    return this.act('proxy', async () => {
      if (!me) throw new Error('GateRook couldn’t tell who you are in this organization. Reload, then decline again.');
      await this.api.withdrawProxy(org, me);
      await Promise.all([this.reloadOrgs(), this.teams.refreshInbox(true)]);
    });
  }

  // ── First contact ────────────────────────────────────────────────────────────────────────────────────────────

  /** Joining shows who runs the organization first: nothing about it is kept here before the person says so. */
  protected startJoin(i: OrgInvitation, opener?: HTMLElement | null): void {
    this.openContact({ mode: 'join', org: i.org, name: i.orgName, invitation: i.id }, opener);
  }

  /** An organization the person belongs to that this computer doesn't follow yet: the same look, then it follows. */
  protected startFollow(o: Org, opener?: HTMLElement | null): void {
    this.openContact({ mode: 'follow', org: o.id, name: o.name, invitation: null }, opener);
  }

  private openContact(contact: { readonly mode: 'join' | 'follow'; readonly org: string; readonly name: string; readonly invitation: string | null }, opener?: HTMLElement | null): void {
    const request = ++this.contactRequest;
    this.dialogError.set(null);
    this.contact.set(contact);
    this.contactData.set(null);
    this.contactFailed.set(null);
    this.contactDialog()?.openAfterRender(opener);
    this.api.firstContact(contact.org).then((data) => {
      if (request === this.contactRequest) this.contactData.set(data);
    }, (e: unknown) => {
      if (request === this.contactRequest) this.contactFailed.set(text(e));
    });
  }

  /**
   * Joins or follows the organization the person just looked at: the first entry they were shown is the one this
   * computer pins. Neither gives anything away, so neither is confirmed in the desktop's prompt.
   */
  protected async confirmContact(): Promise<void> {
    const c = this.contact();
    const shown = this.contactData();
    if (!c || !shown || this.busy()) return;
    await this.inDialog(this.contactDialog(), 'contact', async () => {
      if (c.mode === 'follow') {
        const org = await this.api.follow(c.org, shown.genesis);
        await this.reloadOrgs();
        this.toasts.show({ tone: 'success', title: `This computer follows ${org.name}`, body: 'From now on it takes only changes that continue the history you checked.' });
        return;
      }
      const org = await this.api.acceptInvitation(c.invitation ?? '', c.org, shown.genesis);
      const account = this.shownAccount();
      if (org.role) {
        this.toasts.show({ tone: 'success', title: `You joined ${org.name}` });
      } else {
        // An admin's computer completes the join. The core lists nothing about it meanwhile, so the page remembers.
        const waiting = [...this.joining().filter((j) => j.org !== c.org), { org: c.org, name: shown.name || c.name, admins: shown.admins.map((a) => a.address).slice(0, 8) }];
        this.joining.set(waiting);
        if (account) rememberJoins(account, waiting);
        this.toasts.show({ tone: 'success', title: `You accepted the invitation to ${shown.name || c.name}`, body: 'You are in as soon as the GateRook of one of its admins is online. Nobody has to decide again.' });
      }
      await Promise.all([this.reloadOrgs(), this.teams.refreshInbox(true)]);
      if (org.role) this.pickOrg(org.id);
    });
  }

  // ── Shared with me ───────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Sends the invitation signed by this device and shows the request while the host decides.
   */
  protected async accept(o: ShareOffer): Promise<void> {
    if (!this.canConfirm() || this.busy() || this.teams.confirmation()) return;
    const account = this.shownAccount();
    this.busy.set('offer');
    this.problem.set(null);
    try {
      const flow = await this.api.acceptOffer(o);
      if (this.shownAccount() !== account) return;
      const about = { title: o.title, host: this.hostOf(o) };
      if (flow.state === 'confirmed') {
        await this.afterConfirmation({ ...flow, message: null, about });
      } else {
        await this.teams.confirmInBrowser(flow, about);
      }
    } catch (e) {
      this.problem.set(text(e));
    } finally {
      this.busy.set(null);
    }
  }

  protected async cancelAccept(): Promise<void> {
    await this.teams.cancelConfirmation();
  }

  protected async reopenAccept(): Promise<void> {
    try {
      await this.teams.reopenConfirmation();
    } catch (e) {
      this.problem.set(text(e));
    }
  }

  private async afterConfirmation(ended: { readonly id: string; readonly state: string; readonly message: string | null;
    readonly about: { readonly title: string; readonly host: string } | null }): Promise<void> {
    if (ended.id === this.reconfirming) {
      this.reconfirming = null;
      if (ended.state === 'confirmed') {
        this.toasts.show({ tone: 'success', title: 'You confirmed who you are', body: 'What teammates share with you keeps working.' });
      } else if (ended.state === 'failed') {
        this.problem.set(ended.message ?? 'You weren’t confirmed. Try again.');
      } else if (ended.state === 'expired') {
        this.problem.set('Confirming took too long. Try again.');
      }
      try {
        await this.teams.refresh();
      } catch {
        // Reload reads everything again.
      }
      return;
    }
    const about = ended.about;
    if (!about) return;
    if (ended.state === 'confirmed') {
      this.toasts.show({ tone: 'success', title: `You asked to use “${about.title}”`, body: `${about.host} approves it on their computer. You can track it in Endpoint sharing › Shared with you.` });
    } else if (ended.state === 'failed') {
      this.problem.set(ended.message ?? 'The request wasn’t sent. Accept the share again.');
    } else if (ended.state === 'expired') {
      this.problem.set('Confirming took too long. Accept the share again.');
    }
    try {
      await Promise.all([this.reloadReceived(), this.teams.refreshInbox(true)]);
    } catch {
      // Reload reads everything again.
    }
  }

  protected declineOffer(o: ShareOffer): Promise<void> {
    return this.act('offer', async () => {
      await this.api.declineOffer(o.invitation);
      await this.teams.refreshInbox(true);
    });
  }

  /** Opens "Add to an endpoint" for a share that was approved. */
  protected startUse(r: ReceivedShare, opener?: HTMLElement | null): void {
    this.dialogError.set(null);
    this.useTried.set(false);
    this.using.set(r);
    const free = this.endpoints().filter((e) => !r.endpoints.includes(e.slug));
    this.useEndpoint.set(free.length === 1 ? free[0].slug : '');
    this.usePrefix.set('');
    this.useDialog()?.open(opener);
  }

  protected async addToEndpoint(event: Event): Promise<void> {
    event.preventDefault();
    this.useTried.set(true);
    const r = this.using();
    if (!r || this.busy() || Object.keys(this.useErrors()).length > 0) return;
    const endpoint = this.useEndpoint();
    const prefix = r.connection ? null : this.usePrefix().trim() || null;
    await this.inDialog(this.useDialog(), 'use', async () => {
      const added = await this.api.useReceived(r.id, endpoint, prefix);
      this.toasts.show({
        tone: added.warnings?.[0] ? 'warning' : 'success', title: addedTitle(added, r.title),
        body: added.warnings?.[0] ? added.warnings[0] : added.skipped.length > 0 ? `${added.skipped.length === 1 ? '1 tool' : added.skipped.length + ' tools'} couldn’t be offered here: ${added.skipped[0]}` : `Calls run on ${this.hostOf(r)}’s computer, under their rules.`,
      });
      await this.reloadReceived();
    });
  }

  /** Opens "Add to GateRook" for a copy whose package arrived: what it brings is read first, none of its settings. */
  protected async startCopy(r: ReceivedShare, opener?: HTMLElement | null): Promise<void> {
    this.dialogError.set(null);
    this.copyTried.set(false);
    this.copying.set(r);
    this.copyPreview.set(null);
    this.copyLoadError.set(null);
    this.copySlug.set('');
    this.copyDialog()?.open(opener);
    try {
      const preview = await this.api.copyPreview(r.id);
      if (this.copying()?.id !== r.id) return;
      this.copyPreview.set(preview);
      this.copySlug.set(preview.suggestedSlug);
    } catch (e) {
      this.copyLoadError.set(text(e));
    }
  }

  protected async addCopy(event: Event): Promise<void> {
    event.preventDefault();
    this.copyTried.set(true);
    const r = this.copying();
    const shown = this.copyPreview();
    if (!r || !shown || this.busy() || Object.keys(this.copyErrors()).length > 0) return;
    const slug = this.copySlug().trim();
    if (r.assignment) {
      // An admin's share gives this computer the copy as a host: added, it serves the share's people from here, which
      // the desktop confirms.
      await this.confirmInDialog(this.copyDialog(), 'copy', { kind: 'copy-host', grant: r.id,
        copy: { endpoint: slug, version: shown.version, hash: shown.hash } }, async () => {
        this.toasts.show({
          tone: 'success', title: `“${r.title}” is on this computer as ${slug}`,
          body: `It serves the share’s people from here, with ${this.hostOf(r)}’s credentials, which you can’t see.`,
        });
        await this.reloadReceived();
      });
      return;
    }
    await this.inDialog(this.copyDialog(), 'copy', async () => {
      const added = await this.api.addCopy(r.id, slug, shown.version, shown.hash);
      this.toasts.show({
        tone: 'success', title: `“${r.title}” is on this computer as ${added.endpoint}`,
        body: `Connect your AI apps to ${added.endpoint}. Its calls run here, with ${this.hostOf(r)}’s credentials, which you can’t see.`,
      });
      await this.reloadReceived();
    });
  }

  /** Applies the later version of a copy that waits for review: its connections are made again in its endpoint. */
  protected applyCopyUpdate(r: ReceivedShare, opener: Event): void {
    this.ask(opener, {
      tone: 'warning', icon: 'refresh-cw', title: `Update “${r.title}”?`,
      description: `${this.hostOf(r)} changed what the copy holds: its connections, settings or tools. Its connections are made again in ${r.copy?.endpoint ?? 'its endpoint'}; trust decisions you made for them are asked again.`,
      action: 'Update',
      run: async () => {
        await this.api.updateCopy(r.id, r.copy?.version ?? 0, r.copy?.hash ?? '');
        await this.reloadReceived();
        this.toasts.show({ tone: 'success', title: `“${r.title}” is up to date` });
      },
    });
  }

  /** How many of a copy's tools run, in words. */
  protected countOn(tools: readonly { readonly mode: string }[]): string {
    const on = tools.filter((t) => t.mode !== 'OFF').length;
    return on === 1 ? '1 tool' : `${on} tools`;
  }

  /** Whether a connection of the copy reaches this computer or a private network from here. */
  protected copyReachesHere(p: CopyPreview): boolean {
    return p.connections.some((k) => k.reach === 'this-computer' || k.reach === 'private-network');
  }

  /** What the import says about a copy, once: each connection's own notes, then the general ones. */
  protected copyNotes(p: CopyPreview): string[] {
    return [...new Set([...p.connections.flatMap((k) => k.warnings), ...p.warnings])].slice(0, 6);
  }

  /** What a connection of a copy reaches, in words. */
  protected reachWords(reach: string): string {
    switch (reach) {
      case 'this-computer': return 'this computer';
      case 'private-network': return 'a private network';
      case 'ssh-tunnel': return 'through an SSH host';
      default: return 'the internet';
    }
  }

  /** Takes back a request that waits, or clears one that ended without a share. */
  protected dismissReceived(r: ReceivedShare): Promise<void> {
    return this.act('received', async () => {
      await this.api.removeReceived(r.id);
      await Promise.all([this.reloadReceived(), this.teams.refreshInbox(true)]);
    });
  }

  protected askRemoveReceived(r: ReceivedShare, opener: Event): void {
    const who = this.hostOf(r);
    const hasStandby = r.assignment && this.received().some(other => other.state === 'standby' && other.org === r.org
      && other.assignment?.root === r.assignment?.root && other.endpoints.some(slug => r.endpoints.includes(slug)));
    const where = r.mode === 'copy'
      ? (r.copy?.endpoint ? ` Endpoint ${r.copy.endpoint}, its connections and their credentials are deleted from this computer.` : ' The copy is deleted from this computer.')
      : r.state === 'standby' || r.endpoints.length === 0 ? ''
      : hasStandby ? ' Its endpoints use a remaining approved host.'
      : ` Its tools leave ${r.endpoints.length === 1 ? 'endpoint ' + r.endpoints[0] : 'your endpoints ' + r.endpoints.join(', ')}.`;
    this.ask(opener, {
      tone: 'danger', icon: 'trash-2', title: `Remove “${r.title}”?`,
      description: `You give up what ${who} shared with you, and ${who} is told.${where} To use it again, ${who} has to share it with you again.`,
      action: `Remove “${r.title}”`,
      run: async () => {
        await this.api.removeReceived(r.id);
        await this.reloadReceived();
        this.toasts.show({ tone: 'success', title: `“${r.title}” is removed` });
      },
    });
  }

  /** Confirms who the person is again, in the browser like a sign-in. */
  protected async reconfirm(): Promise<void> {
    if (this.busy()) return;
    if (this.teams.confirmation()) {
      this.toasts.show({ tone: 'warning', title: 'A confirmation is open', body: 'Finish or cancel the confirmation that waits in your browser first.' });
      return;
    }
    const account = this.shownAccount();
    this.busy.set('reconfirm');
    try {
      const flow = await this.api.reconfirm();
      if (this.shownAccount() !== account) return;
      this.reconfirming = flow.id;
      await this.teams.confirmInBrowser(flow, null);
    } catch (e) {
      this.toasts.show({ tone: 'danger', title: 'Not confirmed', body: text(e) });
    } finally {
      this.busy.set(null);
    }
  }

  // ── Incoming connections ─────────────────────────────────────────────────────────────────────────────────────

  private observeIncoming(at: string): void {
    const ms = Date.parse(at);
    if (Number.isFinite(ms)) this.lastIncomingCall.update(previous => Math.max(previous ?? 0, ms));
  }

  private incomingRead = 0;

  private async readIncoming(): Promise<void> {
    const read = ++this.incomingRead;
    try {
      const now = await this.desktop.incomingConnections();
      if (read === this.incomingRead) {
        this.incoming.set(now);
        if (now?.state === 'allowed') this.incomingNote.set(null);
      }
    } catch {
      // A desktop that doesn't say: the page shows nothing about it.
      if (read === this.incomingRead) this.incoming.set(null);
    }
  }

  /**
   * The system asks whether GateRook may accept incoming connections when it still can; when it recorded a refusal,
   * its firewall settings open. The person answers there in their own time, so the page keeps looking for a while.
   */
  protected async allowIncoming(): Promise<void> {
    if (this.busy()) return;
    this.busy.set('incoming');
    this.incomingNote.set(null);
    try {
      const answer = await this.desktop.allowIncomingConnections();
      this.incoming.set(answer);
      if (answer.asked) {
        this.incomingRequested.set(true);
        safeStorage.set(INCOMING_ASKED, 'true');
      }
      if (answer.state !== 'allowed') {
        this.incomingNote.set(answer.settings
          ? `Your firewall settings are open. Allow incoming connections for ${answer.program ?? 'GateRook Helper'} there.`
          : answer.asked
            ? 'GateRook requested a direct connection. If your system shows a permission prompt, choose Allow.'
            : 'GateRook couldn’t open a connection to ask with. Try again.');
        this.watchIncoming();
      }
    } catch (e) {
      this.incomingNote.set(text(e));
    } finally {
      this.busy.set(null);
    }
  }

  private watchIncoming(): void {
    this.stopIncomingWatch();
    let left = INCOMING_WATCH.times;
    this.incomingWatch = setInterval(() => {
      void this.readIncoming().then(() => {
        if (--left <= 0 || this.incomingState() === 'allowed') this.stopIncomingWatch();
      });
    }, INCOMING_WATCH.everyMs);
  }

  private stopIncomingWatch(): void {
    if (this.incomingWatch !== null) clearInterval(this.incomingWatch);
    this.incomingWatch = null;
  }

  // ── Shares ───────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Opens Share an endpoint, with `slug` chosen when the page was opened for it. The endpoints are read again first:
   * one made since the page loaded (a copy just added) is offered too.
   */
  protected async startShare(slug: string | null = null, opener?: HTMLElement | null, current = () => true): Promise<void> {
    const account = this.shownAccount();
    let endpoints = this.endpoints();
    try {
      endpoints = await this.endpointsApi.list();
    } catch {
      // Keep the last list read from this core.
    }
    if (!current() || !account || account !== this.shownAccount()) return;
    this.endpoints.set(endpoints);
    // A company card uses share=1 to open a blank wizard. Endpoint links in Overview name an exact slug, including "1".
    const requested = slug === '1' && this.company() ? null : slug;
    const chosen = requested ?? (endpoints.length === 1 ? endpoints[0].slug : '');
    if (slug) void this.router.navigate([], { relativeTo: this.route, queryParams: { share: null }, queryParamsHandling: 'merge', replaceUrl: true });
    if (!this.canShare()) {
      this.problem.set(this.myOrgs().some((o) => o.access === 'host')
        ? 'A host shares with the teams they’re in, and you aren’t in one yet. Ask a company admin to add you to a team, or to share it with you.'
        : 'Clients use what hosts and admins share. Ask a host of your team or a company admin to share it with you.');
      return;
    }
    if (requested && !endpoints.some(e => e.slug === requested)) {
      this.problem.set('This endpoint is unavailable. Open Endpoints to choose an endpoint to share.');
      return;
    }
    const orgs = this.shareableOrgs();
    this.clearShareAlert();
    this.shareTried.set(false);
    this.sharePeople.set('');
    this.sharePeopleTyped.set(false);
    this.sharePreset.set('read');
    this.shareApprovals.set('host');
    this.shareRole.set('client');
    this.shareStep.set(1);
    this.shareTitle.set('');
    this.unresolvedCompany.set(false);
    this.unresolvedEndpoint.set(false);
    const currentCompany = this.company() || this.open()?.id;
    void this.pickShareOrg(orgs.find(o => o.id === currentCompany)?.id ?? orgs[0]?.id ?? '');
    this.shareRows.set([]);
    this.shareEndpoint.set('');
    void this.pickEndpoint(chosen);
    this.shareDialog()?.open(opener);
    afterNextRender(() => this.shareDialog()?.element.querySelector<HTMLElement>('#tm-share-endpoint')?.focus(), { injector: this.injector });
  }

  /**
   * The company or group to share in: its teams, its domains and whether it lets external people in are read now,
   * since the list of organizations doesn't carry all of them.
   */
  protected async pickShareOrg(id: string): Promise<void> {
    const request = ++this.shareOrgRequest;
    this.shareOrgAtOpen.set(this.orgs().find(o => o.id === id) ?? null);
    this.reviewedShareAuthority = null;
    this.shareOrg.set(id);
    this.sharePolicy.set(null);
    this.sharePolicyLoading.set(true);
    this.allowFutureHosts.set(false);
    this.shareStep.set(1);
    this.audienceKind.set('organization');
    this.audienceTeams.set([]);
    this.audiencePeople.set([]);
    this.roleChoices.set({});
    this.shareTeam.set('');
    // A host shares with a team they are in, never with everyone: the first of their teams is chosen to start with.
    if (!this.shareAsAdmin()) this.shareTeam.set(this.shareTeams()[0]?.id ?? '');
    if (!this.sharePeopleTyped()) this.sharePeople.set('');
    this.shareOutsideChoice.set(null);
    // Allow external members and the alert are about the company chosen before.
    this.shareExternal.set(null);
    this.clearShareAlert();
    this.shareOrgInfo.set(null);
    this.shareProxies.set([]);
    if (!id) { this.sharePolicyLoading.set(false); return; }
    try {
      const org = await this.api.org(id);
      if (request === this.shareOrgRequest) {
        this.shareOrgInfo.set(org);
        if (!this.shareAsAdmin() && !this.shareTeams().some((t) => t.id === this.shareTeam())) {
          this.shareTeam.set(this.shareTeams()[0]?.id ?? '');
        }
      }
    } catch {
      // What the list says about it stands; the core checks the share anyway.
    }
    if (request !== this.shareOrgRequest) return;
    const [proxies, policy] = await Promise.allSettled([
      this.api.proxies(id),
      this.managedShare() && this.shareIn()?.followed && !this.shareIn()?.key?.problem ? this.api.orgPolicy(id) : Promise.resolve(null),
    ]);
    if (request !== this.shareOrgRequest) return;
    this.shareProxies.set(proxies.status === 'fulfilled' ? proxies.value : []);
    this.sharePolicy.set(policy.status === 'fulfilled' ? policy.value : null);
    this.sharePolicyLoading.set(false);
  }

  /** The team to share with; its people follow it until the person types their own. */
  protected pickShareTeam(id: string): void {
    this.shareTeam.set(id);
  }

  protected typePeople(text: string): void {
    this.sharePeopleTyped.set(true);
    this.sharePeople.set(text);
  }

  /**
   * Who the chosen team's share goes to: the host alone when it gets a copy, the team's other members when this
   * computer serves them, nobody filled in for everyone.
   */
  protected readonly teamPeople = computed(() => {
    const team = this.shareTeams().find((t) => t.id === this.shareTeam());
    if (!team) return '';
    const host = this.shareHost();
    const me = this.meIn(this.shareIn());
    // A host shares a copy's endpoint with its team's clients, not back to the person the copy came from.
    const source = this.received().find((r) => r.mode === 'copy' && r.copy?.endpoint === this.shareEndpoint())?.host ?? null;
    const people = this.shareCopy() && host ? [host.email]
      : team.members.filter((m) => m.person.id !== me && (!source || m.person.email !== source)).map((m) => m.person.email);
    return people.filter((a) => !!a).join(', ');
  });

  protected async pickEndpoint(slug: string): Promise<void> {
    // The endpoint chosen last is the one whose tools show, whichever answer arrives last.
    const request = ++this.toolsRequest;
    this.allowFutureHosts.set(false);
    if (this.managedShare() && slug !== this.shareEndpoint()) {
      this.roleChoices.set({});
      this.sharePreset.set('read');
    }
    this.shareEndpoint.set(slug);
    this.shareRows.set([]);
    this.toolsError.set(null);
    if (!slug) {
      this.toolsLoading.set(false);
      return;
    }
    const prod = this.endpoints().find((e) => e.slug === slug)?.env === 'prod';
    // In production the host always approves, and nothing is copied.
    if (prod) this.shareApprovals.set('host');
    this.shareAsk.set(prod);
    this.shareAuto.set(!prod);
    this.shareEnds.set(prod ? '30' : '90');
    this.toolsLoading.set(true);
    try {
      const groups: ToolGroup[] = await this.endpointsApi.tools(slug);
      if (request !== this.toolsRequest) return;
      const rows: Offerable[] = [];
      for (const g of groups) {
        if (!g.connection) continue;
        for (const t of g.tools) {
          if (t.mode === 'OFF') continue;
          // Only reading is taken on trust from GateRook's own tools, or once the person confirmed a declared one.
          const onlyReads = t.annotations?.readOnlyHint === true && (t.declaredBy === null || t.readOnlyConfirmed);
          rows.push({ connection: g.connection, tool: t.name, mode: t.mode, readOnly: t.readOnlyAllowed || t.mode === 'READ_ONLY', changes: !onlyReads, ceiling: t.mode === 'READ_ONLY' ? 'READ_ONLY' : 'OFF' });
        }
      }
      this.shareRows.set(rows);
    } catch (e) {
      if (request === this.toolsRequest) this.toolsError.set(text(e));
    } finally {
      if (request === this.toolsRequest) this.toolsLoading.set(false);
    }
  }

  /**
   * What sharing `tools` of `endpoint` as a copy takes from this computer; `endpoint` empty: the share gives no copy.
   * The answer read last for the latest question is the one shown.
   */
  private async readTransfers(endpoint: string, tools: readonly { readonly connection: string; readonly tool: string }[]): Promise<void> {
    const request = ++this.transferRequest;
    this.transferError.set(null);
    if (!endpoint || !tools.length) {
      this.transferPlan.set(null);
      this.transferLoading.set(false);
      return;
    }
    this.transferLoading.set(true);
    try {
      const plan = await this.api.transferPlan(endpoint, tools);
      if (request === this.transferRequest) this.transferPlan.set(plan);
    } catch (e) {
      if (request === this.transferRequest) {
        this.transferPlan.set(null);
        this.transferError.set(text(e));
      }
    } finally {
      if (request === this.transferRequest) this.transferLoading.set(false);
    }
  }

  protected setPreset(preset: SharePreset): void {
    // Choosing tools one by one starts from what the last preset offered.
    if (preset === 'custom') this.shareRows.set(this.offered());
    this.sharePreset.set(preset);
  }

  /** Whether the share may give `ceiling` to the tool: the picker disables what would be looser than its own mode. */
  protected allows(row: Offerable, ceiling: string): boolean {
    return ceilingAllowed(row, ceiling, this.shareProd());
  }

  protected setCeiling(row: Offerable, ceiling: string): void {
    if (!this.allows(row, ceiling)) return;
    this.shareRows.update((rows) => rows.map((r) => (r.connection === row.connection && r.tool === row.tool ? { ...r, ceiling } : r)));
  }

  protected chooseAudience(value: readonly string[]): void {
    const kind = value[0];
    if (kind === 'teams' || kind === 'people' || kind === 'organization') this.audienceKind.set(kind);
  }

  protected chooseShareRole(address: string, role: ShareParticipant['role']): void {
    this.roleChoices.update((choices) => ({ ...choices, [address]: role }));
  }

  private shareAuthority(): string {
    const org = this.shareIn();
    return JSON.stringify([this.shownAccount(), org?.id, org?.version, org?.role, org?.access,
      org?.followed, org?.key?.problem, org?.key?.signsHere, this.managedShare(), this.shareCopy(), this.shareHost()?.device]);
  }

  protected goToShareStep(step: 1 | 2): void {
    this.reviewedShareAuthority = step === 2 ? this.shareAuthority() : null;
    this.shareTried.set(false);
    this.clearShareAlert();
    this.shareStep.set(step);
    afterNextRender(() => this.shareDialog()?.element.querySelector<HTMLElement>(step === 1 ? '#tm-share-endpoint' : 'input[name="tm-share-preset"]:checked')?.focus(), { injector: this.injector });
  }

  protected async createShare(event: Event): Promise<void> {
    event.preventDefault();
    this.shareTried.set(true);
    if (this.busy() || this.prompting()) return;
    const managed = this.managedShare();
    const errors = this.shareErrors();
    if (this.shareStep() === 1) {
      if (!errors.endpoint && !errors.org && !errors.people) {
        this.goToShareStep(2);
      } else {
        const target = errors.endpoint ? 'tm-share-endpoint' : errors.org ? 'tm-share-org'
          : this.audienceKind() === 'teams' ? 'tm-share-teams' : 'tm-share-people';
        afterNextRender(() => this.shareDialog()?.element.querySelector<HTMLElement>('#' + target)?.focus(), { injector: this.injector });
      }
      return;
    }
    if (this.reviewedShareAuthority !== this.shareAuthority()) {
      this.sharePeopleTyped.set(false);
      await this.pickShareOrg(this.shareOrg());
      this.goToShareStep(1);
      this.dialogError.set('The company or your sharing permissions changed. Review the audience again.');
      return;
    }
    if (errors.endpoint || errors.org || errors.people) {
      this.goToShareStep(1);
      this.shareTried.set(true);
      return;
    }
    if (!this.shareValid() || (managed && this.hostCount() === 0)) return;
    // A copy is shared with what the person was shown it takes from this computer, and nothing else.
    const copying = this.sharesCopy();
    if (copying && (this.transferLoading() || this.transferError())) return;
    const transfers = copying ? this.transferPlan()?.digest ?? null : null;
    // One answer for everyone named: whether people outside the person's own organization may accept. The core
    // sorts each person by what their identity provider says when they ask, and the prompt says who is external.
    const external = this.shareOutside();
    const invitees = this.shareAddresses().map((address) => ({ address, external }));
    const tools = this.offered().filter((r) => r.ceiling !== 'OFF').map((r) => ({ connection: r.connection, tool: r.tool, ceiling: r.ceiling }));
    const days = ACCESS_ENDS.find((e) => e.value === this.shareEnds())?.days ?? 90;
    const title = this.shareTitle().trim() || this.shareEndpoint();
    const org = this.shareIn();
    const audience = this.audience();
    const team = managed ? (audience.teams.length === 1 ? audience.teams[0] : null) : this.shareTeam() || null;
    // Only members use a share: whom the organization doesn't name yet is invited to it first, by the same confirmed
    // action as Invite people, and joins the share's team with it.
    const joining = this.shareJoins().invite;
    this.clearShareAlert();
    if (joining.length > 0 && !this.canConfirm()) {
      this.dialogError.set(`Inviting ${listOf(joining)} to ${org?.name ?? 'the organization'} is confirmed in the GateRook desktop app.`);
      return;
    }
    const account = this.shownAccount();
    this.busy.set('share');
    let invited = false;
    try {
      if (joining.length > 0) {
        const role = this.shareRole();
        const result = await this.prompt({ kind: 'org-admit', org: this.shareOrg(), change: { what: 'invite', addresses: [...joining], ...(team ? { team } : {}), ...(role !== 'client' ? { role } : {}) } });
        // Saying no to the invitation shares nothing: the dialog stays as it was.
        if (!result.done || account !== this.shownAccount()) return;
        invited = true;
      }
      const share: NewShare = {
        endpoint: this.shareEndpoint(), org: this.shareOrg(), team, title,
        ...(managed ? { audience, participants: this.participants().map(({ address, role }) => ({ address, role })) } : {}),
        ...(this.futureHosts() ? { hostExchange: true } : {}),
        mode: this.shareCopy() ? 'copy' : 'remote', invitees, tools,
        access: this.shareAsk() && !this.shareCopy() ? 'ask' : 'anytime', updates: this.shareAuto() && !this.shareProd() ? 'auto' : 'confirm',
        approvals: this.shareCopy() ? 'host' : this.effectiveShareApprovals(), expiresAt: new Date(this.time.now() + days * 86_400_000).toISOString(),
        ...(transfers ? { transfers } : {}),
      };
      let selected: string | null = null;
      // A share the admin manages lets its people in by itself, and gives its other hosts a copy: always confirmed.
      if (managed) {
        if (!this.canConfirm()) {
          this.dialogError.set('Confirm who this share lets in, and its hosts, in the GateRook desktop app.');
          return;
        }
        const result = await this.prompt({ kind: 'share-create-hosts', org: share.org, change: share });
        if (!result.done) return;
        const answer = result.answer;
        if (answer && typeof answer === 'object' && 'share' in answer && typeof answer.share === 'string') selected = answer.share;
      } else {
        const created = await this.api.createShare(share);
        selected = created.root || created.id;
      }
      if (account !== this.shownAccount()) return;
      this.shareDialog()?.close();
      const name = org?.name ?? 'the organization';
      const emailed = `${invitees.length === 1 ? invitees[0].address + ' gets' : 'The people you invited get'} an email. When they ask from their GateRook, you approve them here.`;
      const body = managed && !invitees.length ? 'You are the only participant.' : !invited ? emailed
        : invitees.length === 1 ? `${invitees[0].address} is invited to ${name} as well, and gets an email. When they ask from their GateRook, you approve them here.`
        : `${joining.length === 1 ? joining[0] + ' is' : `${joining.length} of them are`} invited to ${name} as well. ${emailed}`;
      this.toasts.show({ tone: 'success', title: `“${title}” is shared`, body });
      if (this.company()) {
        await this.router.navigate(['/companies', share.org, 'shares'], { queryParams: { selected } });
      }
      await Promise.all([this.reloadShares(), invited ? this.reloadOrgs().catch(() => undefined) : Promise.resolve()]);
    } catch (e) {
      const error = text(e);
      if (copying && isApiError(e) && e.status === 409 && e.title === 'What goes changed') {
        // What the copy takes changed on this computer meanwhile: read it again and let the person look at it.
        const tools = this.offered().filter((r) => r.ceiling !== 'OFF').map((r) => ({ connection: r.connection, tool: r.tool }));
        void this.readTransfers(this.shareEndpoint(), tools);
        this.dialogError.set('What the copy takes from this computer changed. Look at it again, then share.');
        return;
      }
      // The core words both of the Team Service's refusals of someone as outside the company under one title, which
      // an API error and the desktop's prompt both carry in their message.
      const outside = org?.kind === 'company' && e instanceof Error && refusedAsOutside(e.message);
      if (org && outside) {
        // What the company admits is read again, and the audience shows again: that is where the way in is.
        await this.rereadShareOrg(org.id);
        if (account === this.shownAccount() && this.shareDialog()?.element.open) this.goToShareStep(1);
      }
      // The invitation stands even when the share then failed: sharing again shares only.
      const invitedToo = invited ? `${listOf(joining)} ${joining.length === 1 ? 'is' : 'are'} invited to ${org?.name ?? 'the organization'} all the same.` : null;
      this.dialogError.set(invitedToo ? `${invitedToo} ${error}` : error);
      this.shareRefusedOutside.set(outside ? { invited: invitedToo } : null);
      if (invited) void this.reloadOrgs().catch(() => undefined);
    } finally {
      this.busy.set(null);
    }
  }

  /**
   * The alert in Share an endpoint: why Allow external members didn't change, or why the endpoint wasn't shared. A
   * refusal of someone as outside the company says what lets them in here, not in Company settings: People outside
   * my organization may accept where the share lets nobody outside accept, else Allow external members, the
   * switch for an admin, an admin for a host.
   */
  protected readonly shareAlert = computed<{ title: string; body: string } | null>(() => {
    const error = this.dialogError();
    const failed = this.shareExternalFailed();
    const refused = this.shareRefusedOutside();
    const o = this.shareIn();
    if (!error) return null;
    if (failed) return { title: `External members weren’t turned ${failed}.`, body: error };
    const words = refused && o ? this.wayIn(o) : null;
    if (!words) return { title: SHARE_FAILED, body: error };
    return { title: SHARE_FAILED, body: refused?.invited ? `${refused.invited} ${words}` : words };
  });

  /**
   * What lets in, here, whom the Team Service refused as outside the company `o`; null where nothing in this dialog
   * would, and the core's own words stand.
   */
  private wayIn(o: Org): string | null {
    if (!this.managedShare() && !this.shareOutside()) {
      return `Someone you named is outside ${o.name}. To share with them, turn on People outside my organization may accept.`;
    }
    if (o.allowExternal) return null;
    const admits = `${o.name} admits only internal members.`;
    const people = this.shareExternalPeople();
    if (this.shareOffersExternal()) {
      if (!this.managedShare()) return `${admits} To let people from outside accept, turn on Allow external members, then share again.`;
      return people.length ? `${admits} Turn on Allow external members, or choose an audience without ${listOf(people)}, then share again.` : null;
    }
    return adminOf(o) ? null : `${admits} Ask an admin of ${o.name} to turn on Allow external members, or share with people inside only.`;
  }

  /** Clears the alert in Share an endpoint, whatever it was about. */
  private clearShareAlert(): void {
    this.dialogError.set(null);
    this.shareExternalFailed.set(null);
    this.shareRefusedOutside.set(null);
  }

  /**
   * Allow external members from Share an endpoint, as from Invite people: the company's own setting, not a choice for
   * this share alone, and only an admin's to change. Turning it on lets people in, so the desktop confirms it while
   * the dialog stays open with what was entered, and sharing remains a prompt of its own; turning it off narrows and
   * applies at once. A failure shows in the dialog's alert; the switch stays until the dialog opens again.
   */
  protected async setShareExternal(o: Org, allow: boolean, input: HTMLInputElement): Promise<void> {
    if (this.busy() || this.prompting()) {
      input.checked = !allow;
      return;
    }
    this.shareExternal.set(o.id);
    this.clearShareAlert();
    this.busy.set('external');
    try {
      if (allow) {
        // Saying no in the prompt is the person's answer: nothing changed.
        if (!(await this.prompt({ kind: 'org-widen', org: o.id, change: { what: 'external' } })).done) return;
        await this.reloadOrgs().catch(() => undefined);
      } else {
        this.showOrg(await this.api.externalOff(o.id));
      }
      await this.rereadShareOrg(o.id);
    } catch (e) {
      this.shareExternalFailed.set(allow ? 'on' : 'off');
      if (this.shareDialog()?.element.open) this.dialogError.set(text(e));
      else this.problem.set(text(e));
    } finally {
      this.busy.set(null);
      // The switch shows what the company admits, also when the change was refused or never started.
      input.checked = this.shareIn()?.allowExternal ?? o.allowExternal;
    }
  }

  /**
   * Reads the company chosen to share in again, as choosing it does, but keeps what the person entered: after its
   * Allow external members changed here, or after the Team Service refused someone as outside it. A failure keeps
   * what was read before; the core checks the share anyway.
   */
  private async rereadShareOrg(id: string): Promise<void> {
    const request = this.shareOrgRequest;
    const account = this.shownAccount();
    try {
      const org = await this.api.org(id);
      if (request !== this.shareOrgRequest || this.shareOrg() !== id || account !== this.shownAccount()) return;
      this.showOrg(org);
      this.shareOrgAtOpen.set(this.orgs().find((o) => o.id === id) ?? null);
      this.shareOrgInfo.set(org);
    } catch {
      // What was read before stands.
    }
  }

  /** A switch of a share: towards stricter it changes here; towards looser the person confirms it in the desktop. */
  protected async setShare(s: Share, setting: 'approvals' | 'access' | 'updates', on: boolean, input: HTMLInputElement): Promise<void> {
    const value = setting === 'approvals' ? (on ? 'host' : 'recipient') : setting === 'access' ? (on ? 'ask' : 'anytime') : on ? 'auto' : 'confirm';
    const stricter = value === 'host' || value === 'ask' || value === 'confirm';
    try {
      if (stricter) {
        // The share as the core answers it is what shows, even when reading the list again fails.
        await this.act('share', async () => this.showShare(await this.api.stricter(s.id, { [setting]: value })));
      } else {
        await this.confirmed({ kind: 'share-settings', share: s.id, [setting]: value } as TeamAction, async () => {
          // It happened: the page says so at once, then reads the share as it is.
          this.showShare({ ...(this.shares().find((x) => x.id === s.id) ?? s), [setting]: value } as Share);
          await this.reloadShares();
        });
      }
    } finally {
      // The switch shows what the share is, whatever became of the change.
      const now = this.shares().find((x) => x.id === s.id) ?? s;
      input.checked = setting === 'approvals' ? now.approvals === 'host' : setting === 'access' ? now.access === 'ask' : now.updates === 'auto';
    }
  }

  /** Puts one share, as the core just described it, into the list. */
  private showShare(share: Share): void {
    this.shares.update((list) => list.map((x) => (x.id === share.id ? share : x)));
  }

  /**
   * A change of a share's tools from its access page: what only narrows is the page's and applies at once; sharing a
   * tool, or letting one run more freely, is confirmed in the desktop app (`share-tools`).
   */
  protected async setTools(change: { share: Share; changes: ShareToolChange[]; widens: boolean }): Promise<void> {
    const s = change.share;
    if (!change.widens) {
      await this.act('share', async () => {
        await this.api.narrowShareTools(s.id, change.changes);
        this.toasts.show({ tone: 'success', title: `Tools of “${s.title}” changed`, body: 'It applies to the next call.' });
        await this.reloadShares();
      });
      return;
    }
    await this.confirmed({ kind: 'share-tools', share: s.id, tools: change.changes }, async () => {
      this.toasts.show({ tone: 'success', title: `Tools of “${s.title}” changed`, body: 'People get the new tools with their next session.' });
      await this.reloadShares();
    });
  }

  /** People added to a share without roles, from its access page: the desktop confirms it (`share-invite`). */
  protected addSharePeople(change: { share: Share; invitees: { address: string; external: boolean }[] }): Promise<void> {
    const s = change.share;
    return this.confirmed({ kind: 'share-invite', share: s.id, invitees: change.invitees }, async () => {
      const one = change.invitees.length === 1;
      this.toasts.show({ tone: 'success', title: one ? `${change.invitees[0].address} is invited to “${s.title}”` : `${change.invitees.length} people are invited to “${s.title}”`,
        body: 'Each asks from their own GateRook; you approve them before they get any access.' });
      await this.reloadShares();
    });
  }

  protected shareNewTools(s: Share): Promise<void> {
    return this.confirmed({ kind: 'share-new-tools', share: s.id }, async () => {
      this.toasts.show({ tone: 'success', title: `New tools of “${s.title}” are shared`, body: s.approvals === 'recipient' ? 'They run here as teammates call them, like the rest of this share.' : 'Reads run; anything that changes data waits for approval.' });
      await this.reloadShares();
    });
  }

  protected pause(s: Share): Promise<void> {
    return this.act('share', async () => {
      await this.api.pause(s.id);
      await this.reloadShares();
    });
  }

  /** Resuming gives everyone approved before their access back, so the desktop confirms it. */
  protected resume(s: Share): Promise<void> {
    return this.confirmed({ kind: 'resume-share', share: s.id }, () => this.reloadShares());
  }

  /** The invitations of share `s` that wait for their people. */
  protected invitedTo(s: Share): ShareInvitation[] {
    return this.shareInvitations().filter((i) => i.share === s.id);
  }

  /** Withdraws an invitation to a share that waits: it narrows who may ask, so it applies at once. */
  protected withdrawShareInvitation(s: Share, i: ShareInvitation): Promise<void> {
    return this.act('share-invitation', async () => {
      await this.api.withdrawShareInvitation(s.id, i.id);
      this.shareInvitations.update((list) => list.filter((x) => x.id !== i.id));
      // The invitation to the organization that sharing made is another one: it appears in Team › Pending invitations.
      const org = this.orgs().find((o) => o.id === s.org);
      const now = this.time.now();
      const stillInvited = !!org?.invitations.some((w) => w.address.toLowerCase() === i.address.toLowerCase() && Date.parse(w.until) > now);
      this.toasts.show({
        tone: 'success', title: `Invitation of ${i.address} withdrawn`,
        body: stillInvited && org ? `${i.address} still has an invitation to ${org.name}. You can withdraw it in Team › Pending invitations.` : `${i.address} can no longer ask for “${s.title}”.`,
      });
      await this.reloadShares();
    });
  }

  protected closeAccess(g: ShareGrant): Promise<void> {
    return this.act('share', async () => {
      await this.api.closeWindow(g.id);
      await this.reloadShares();
    });
  }

  protected askRevokeShare(s: Share, opener: Event): void {
    const n = this.liveGrants(s).length;
    const copy = s.mode === 'copy' && n > 0;
    this.ask(opener, {
      tone: 'danger', icon: 'ban', title: `Stop sharing “${s.title}”?`,
      description: copy
        ? `${this.people(n)} lose the copy: their GateRook deletes it with its credentials when it hears of this, and at the latest when its lease ends. A copy someone extracted can’t be recalled: change the credentials of its connections if they matter. This can’t be undone.`
        : `${n === 0 ? 'Nobody has access yet, and the people you invited can no longer ask.' : this.people(n) + ' lose access at once: open sessions close and calls waiting for approval are declined.'} This can’t be undone; share the endpoint again to give access back.`,
      action: `Stop sharing “${s.title}”`,
      run: async () => {
        await this.api.revoke(s.id);
        await Promise.all([this.reloadShares(), this.teams.refreshInbox(true)]);
        this.toasts.show({ tone: 'success', title: `“${s.title}” is no longer shared` });
      },
    });
  }

  protected askRevokeGrant(s: Share, g: ShareGrant, opener: Event): void {
    const who = g.person || g.email || 'this person';
    this.ask(opener, {
      tone: 'danger', icon: 'user-x', title: `Revoke ${who}’s access?`,
      description: s.mode === 'copy'
        ? `${who}’s GateRook deletes its copy of “${s.title}” with its credentials when it hears of this, and at the latest when its lease ends. A copy someone extracted can’t be recalled: change the credentials of its connections if they matter.`
        : `${who} loses access to “${s.title}” at once: an open session closes and calls waiting for approval are declined. They need a new approval to come back.`,
      action: `Revoke ${who}’s access`,
      run: async () => {
        await this.api.revokeGrant(g.id);
        await this.reloadShares();
        this.toasts.show({ tone: 'success', title: `${who} no longer has access to “${s.title}”` });
      },
    });
  }

  // ── People ───────────────────────────────────────────────────────────────────────────────────────────────────

  protected startOrg(opener?: HTMLElement | null, companyOnly = false): void {
    this.companyOnly.set(companyOnly && !!this.teams.account()?.organization);
    this.dialogError.set(null);
    this.newOrgName.set('');
    this.newOrgKind.set(this.teams.account()?.organization ? 'company' : 'group');
    this.orgDialog()?.open(opener);
  }

  /**
   * Creates a company or group: this computer signs its first entry and becomes its admin's, so the desktop confirms
   * it. Its recovery code is made with it and shown next, once.
   */
  protected async createOrg(event: Event): Promise<void> {
    event.preventDefault();
    const name = this.newOrgName().trim();
    if (!name) return;
    const kind = this.newOrgKind();
    const known = new Set(this.orgs().map((o) => o.id));
    const opener = this.orgDialog()?.returnTo ?? null;
    await this.confirmInDialog(this.orgDialog(), 'org', { kind: 'org-create', change: { name, orgKind: kind, recovery: true } }, async (answer) => {
      await this.reloadOrgs();
      const made = this.orgs().find((o) => o.id === createdOrgIn(answer)) ?? this.orgs().find((o) => !known.has(o.id) && o.name === name) ?? null;
      if (made && !this.workspaceOverview()) this.pickOrg(made.id);
      const code = recoveryCodeIn(answer);
      if (code) {
        this.showRecovery({ org: made?.id ?? '', name, kind, code, replaces: false, proposed: null }, opener);
      } else {
        // The code is made with the organization and answered once: without it here, nobody has it.
        this.toasts.show({
          tone: 'warning', title: `${name} is ready, but its recovery code wasn’t shown`,
          body: `Open Company settings for ${name} and select Replace under Recovery code.`,
        });
      }
    });
  }

  protected startInvite(opener?: HTMLElement | null): void {
    const o = this.open();
    this.dialogError.set(null);
    this.inviteAddresses.set([]);
    this.inviteDraft.set('');
    this.inviteTeams.set([]);
    this.inviteRole.set('client');
    this.inviteTried.set(false);
    this.inviteExternal.set(o?.kind === 'company' && !o.allowExternal ? o.id : null);
    this.inviteExternalChoice.set(null);
    this.inviteExternalFailed.set(false);
    void this.readMailDomains();
    this.inviteDialog()?.open(opener);
  }

  /**
   * Reads GateRook's public mail domains once, for Invite people. A core without the list leaves every address as it
   * was before: none counts as a personal one, and the next opening asks again.
   */
  private async readMailDomains(): Promise<void> {
    if (this.mailDomainsAsked) return;
    this.mailDomainsAsked = true;
    try {
      const domains = await this.api.mailDomains();
      this.mailDomains.set({
        public: new Set(domains.publicDomains.map((d) => d.toLowerCase())),
        vouched: domains.signInVouches.map((d) => d.toLowerCase()),
      });
    } catch {
      this.mailDomainsAsked = false;
    }
  }

  /**
   * The personal addresses typed into Invite people (at a public mail domain): those a sign-in vouches for, who join
   * a company only as external members, and those none vouches for yet, who could never accept.
   */
  protected readonly invitePersonal = computed(() => {
    const domains = this.mailDomains();
    const personal = domains ? this.inviteList().filter((a) => looksLikeAddress(a) && domains.public.has(domainOf(a))) : [];
    return {
      joining: personal.filter((a) => domains!.vouched.includes(domainOf(a))),
      never: personal.filter((a) => !domains!.vouched.includes(domainOf(a))),
    };
  });

  /** Why the box in Invite people can't be checked here, as the id of the visible text that says so; or null. */
  protected readonly inviteExternalLocked = computed(() => (this.open()?.allowExternal ? null : this.confirmOff()));

  /**
   * Whether Invite people turns external members on as it sends: they are on already, the admin checked the box, or
   * a personal address was typed and the admin didn't uncheck it.
   */
  protected readonly inviteExternalChecked = computed(() => {
    if (this.open()?.allowExternal) return true;
    if (this.inviteExternalLocked()) return false;
    return this.inviteExternalChoice() ?? this.invitePersonal().joining.length > 0;
  });

  /** Whom a host invited in Invite people would serve: the invitation's team, or the whole organization. */
  protected inviteTeamLabel(): string {
    const o = this.open();
    return o?.teams.find(t => t.id === this.inviteTeams()[0])?.name ?? o?.name ?? 'the organization';
  }

  /** Whom a host the Share dialog invites would serve: the share's team, or the whole organization. */
  protected shareTeamLabel(): string {
    return this.shareTeams().find((t) => t.id === this.shareTeam())?.name ?? this.shareIn()?.name ?? 'the organization';
  }

  /** What a role chosen for the people invited means, and when it is given: once they join, by this computer. */
  protected roleHint(role: InviteRole, scope: string, o: Org | null | undefined): string {
    const org = o?.name ?? 'the organization';
    if (role === 'host') return `Once they join, the computer they join from is asked to host ${scope}, and they accept on it. It then holds what admins give and serves it to clients.`;
    if (role === 'admin') {
      const more = (o?.key?.threshold ?? 1) > 1 ? ', once the other admins sign too' : '';
      return `Once they join, the computer they join from signs for ${org} as an admin's${more}.`;
    }
    return 'Clients use shared endpoints through a host and never hold credentials.';
  }

  /** The addresses Invite people sends: the tags, then whatever is typed after them, once each. */
  protected readonly inviteList = computed(() => addresses([...this.inviteAddresses(), this.inviteDraft()].join(' ')));

  /** What is wrong with the addresses typed into Invite people, and the ones it names, which show as wrong; or null. */
  protected readonly inviteIssue = computed<{ readonly text: string; readonly addresses: readonly string[] } | null>(() => {
    const o = this.open();
    const list = this.inviteList();
    const issue = (text: string, named: readonly string[] = []) => ({ text, addresses: named });
    const bad = list.filter((a) => !looksLikeAddress(a));
    if (list.length === 0) return issue('Enter at least one email address.');
    if (bad.length > 0) return issue(bad.length === 1 ? `“${bad[0]}” isn’t an email address.` : `${listOf(bad.map((a) => `“${a}”`))} aren’t email addresses.`, bad);
    if (list.length > 50) return issue('Invite up to 50 people at a time.');
    if (!o) return null;
    const existing = new Set([...o.members.map(m => m.person.email), ...o.invitations.map(i => i.address)].map(a => a.toLowerCase()));
    const duplicate = list.find(a => existing.has(a.toLowerCase()));
    if (duplicate) return issue(`${duplicate} is already a member or has a pending invitation.`, [duplicate]);
    const personal = this.invitePersonal();
    if (personal.never.length > 0) {
      const vouched = this.mailDomains()?.vouched ?? [];
      return issue(`${listOf(personal.never)} can’t accept yet: ${vouched.length > 0 ? `of personal addresses, only ${listOf(vouched)} ones can sign in to GateRook for now` : 'personal addresses can’t sign in to GateRook yet'}.`, personal.never);
    }
    if (o.memberLimit > 0 && o.memberCount + list.length > o.memberLimit) return issue(`${o.name} has ${Math.max(0, o.memberLimit - o.memberCount)} places available.`);
    if (o.kind === 'company' && !o.allowExternal && !this.inviteExternalChecked()) {
      if (personal.joining.length === 1) return issue(`${personal.joining[0]} is a personal address, so it can join only as an external member. Turn on Allow external members, or remove it.`, personal.joining);
      if (personal.joining.length > 1) return issue(`${listOf(personal.joining)} are personal addresses, so they can join only as external members. Turn on Allow external members, or remove them.`, personal.joining);
      const outside = list.filter(a => outsideCompany(o, a));
      if (outside.length > 0) return issue(`${o.name} admits only people of its own domains. To invite someone from outside, turn on Allow external members.`, outside);
    }
    return null;
  });

  /** What is wrong with the addresses typed into Invite people, or null. */
  protected readonly inviteError = computed(() => this.inviteIssue()?.text ?? null);

  /** Invites people: an invitation is the admin's whole say about that person, so the desktop confirms it. */
  protected async invite(event: Event): Promise<void> {
    event.preventDefault();
    this.inviteTried.set(true);
    this.inviteAddresses.set(this.inviteList());
    this.inviteDraft.set('');
    const o = this.open();
    if (!o || this.inviteError()) return;
    const list = this.inviteList();
    const teams = this.inviteTeams();
    const role = this.inviteRole();
    if (teams.length > 64 || (teams.length > 1 && (role === 'host' || !this.invitationTeamsSupported()))) return;
    const scope = teams.length > 1 ? { teams } : teams.length ? { team: teams[0] } : {};
    if (this.busy() || this.prompting()) return;
    this.inviteExternalFailed.set(false);
    // The box asks for external members first: their own prompt, and saying no there sends nothing.
    if (o.kind === 'company' && !o.allowExternal && this.inviteOffersExternal() && this.inviteExternalChecked()
        && !(await this.allowExternalFirst(o))) return;
    await this.confirmInDialog(this.inviteDialog(), 'invite', {
      kind: 'org-admit', org: o.id, change: { what: 'invite', addresses: list, ...scope, ...(role !== 'client' ? { role } : {}) },
    }, async () => {
      this.toasts.show({
        tone: 'success', title: list.length === 1 ? `Invitation sent to ${list[0]}` : 'Invitations sent',
        body: 'They accept in their GateRook after signing in. An admin’s computer then lets them in by itself.',
      });
      await this.reloadOrgs();
    });
  }

  /**
   * Whether the team service refused the invitations as outside the company while it admits nobody from outside:
   * the core words both of its refusals for that under one title, which the desktop puts before their detail.
   */
  private readonly inviteRefusedOutside = computed(() => {
    const o = this.open();
    const error = this.dialogError();
    return !!error && !this.inviteExternalFailed() && o?.kind === 'company' && !o.allowExternal && refusedAsOutside(error);
  });

  /** Whether Invite people offers Allow external members: see `inviteExternal`, and after such a refusal. */
  protected readonly inviteOffersExternal = computed(() => {
    const o = this.open();
    return o?.kind === 'company' && (this.inviteExternal() === o.id || this.inviteRefusedOutside());
  });

  /**
   * The alert in Invite people: why external members weren't turned on, so nothing was sent, or why nobody was
   * invited. A refusal of an address as outside the company points to the box in the dialog, not to Company settings.
   */
  protected readonly inviteAlert = computed<{ title: string; body: string } | null>(() => {
    const error = this.dialogError();
    const o = this.open();
    if (!error) return null;
    if (this.inviteExternalFailed()) return { title: 'External members weren’t turned on.', body: error };
    if (o && this.inviteRefusedOutside()) {
      return {
        title: 'Nobody was invited.',
        body: `${o.name} admits only people of its own domains and tenants. To invite someone from outside, turn on Allow external members, then send the invitations again.`,
      };
    }
    return { title: 'Nobody was invited.', body: error };
  });

  /**
   * Turns external members on before Invite people sends, as its box asks: the company's own setting, the one under
   * Company settings › Membership, which the desktop confirms in a prompt of its own because it lets people in.
   * Whether they are on now; saying no sends nothing, and a failure shows in the dialog's alert.
   */
  private async allowExternalFirst(o: Org): Promise<boolean> {
    // The box stays, checked once they are on, until the dialog opens again.
    this.inviteExternal.set(o.id);
    this.busy.set('external');
    this.dialogError.set(null);
    this.problem.set(null);
    try {
      if (!(await this.prompt({ kind: 'org-widen', org: o.id, change: { what: 'external' } })).done) return false;
    } catch (e) {
      this.inviteExternalFailed.set(true);
      if (this.inviteDialog()?.element.open) this.dialogError.set(text(e));
      else this.problem.set(text(e));
      return false;
    } finally {
      this.busy.set(null);
    }
    // They are on: the invitations go next even when the company can't be read again just now.
    await this.reloadOrgs().catch(() => undefined);
    return true;
  }

  protected startInvitationTeams(invitation: OrgWaiting, opener: HTMLElement | null): void {
    const o = this.open();
    if (!o || !invitation.teams || !this.desktop.multiTeamInvitations || this.confirmOff() || this.busy()) return;
    this.editingInvitation.set({ org: o.id, invitation, version: o.version });
    this.editedTeams.set(invitation.teams);
    this.dialogError.set(null);
    this.invitationTeamsDialog()?.open(opener);
  }

  protected saveInvitationTeams(event: Event): void {
    event.preventDefault();
    const edit = this.editingInvitation();
    if (edit && edit.org === this.open()?.id) void this.updateInvitationTeams(edit.invitation, this.editedTeams(), edit.version, this.invitationTeamsDialog());
  }

  protected async updateInvitationTeams(invitation: OrgWaiting, teams: readonly string[], version: string, dialog?: GwDialog): Promise<void> {
    const o = this.open();
    if (!o || o.role !== 'admin' || !o.key?.signsHere || !this.desktop.multiTeamInvitations || this.confirmOff() || this.busy() || this.prompting()) return;
    const current = o.invitations.find(w => w.id === invitation.id);
    if (!current?.teams || Date.parse(current.until) <= this.time.now() || o.version !== version) {
      const message = 'The company directory changed. Reopen the invitation to review its current teams.';
      if (dialog) this.dialogError.set(message);
      else this.problem.set(message);
      return;
    }
    const action = { kind: 'org-widen', org: o.id, change: { what: 'invite-teams', invitation: current.id, teams, version } } as const;
    if (dialog) await this.confirmInDialog(dialog, 'invite-teams', action, () => this.reloadOrgs());
    else await this.confirmed(action, () => this.reloadOrgs());
  }

  /** Withdraws an invitation that waits: it narrows, so it applies at once. */
  protected withdrawInvitation(w: OrgWaiting): Promise<void> {
    const o = this.open();
    if (!o) return Promise.resolve();
    return this.act('invitation', async () => {
      await this.api.uninvite(o.id, w.id);
      await this.reloadOrgs();
      const now = this.open();
      this.toasts.show({
        tone: 'success', title: `Invitation of ${w.address} withdrawn`,
        body: now && now.memberLimit > 0 ? `The place is free again: ${now.memberCount} of ${now.memberLimit}.` : null,
      });
    });
  }

  /**
   * Makes a member an admin, a host or a client. Admin, and ending that, is a change to the admins. A host is one of
   * the member's computers, chosen in a dialog. A host becomes a client when the role ends, which applies at once.
   */
  protected async setAccess(m: OrgMember, to: string, opener: HTMLElement): Promise<void> {
    const o = this.open();
    if (!o) return;
    const from = this.accessOf(m);
    const who = m.person.name || m.person.email;
    let asking = false;
    try {
      if (to === from) return;
      if (to === 'admin') {
        await this.rootChange(o, { what: 'admin', member: m.person.id }, `Making ${who} an admin`, {
          tone: 'success', title: `${who} is an admin of ${o.name}`,
          body: `What they change as an admin is signed on the computer ${o.name}’s history names for them.`,
        });
      } else if (from === 'admin') {
        const became = await this.rootChange(o, { what: 'member', member: m.person.id }, `Ending ${who}’s admin role`, {
          tone: 'success', title: `${who} is no longer an admin of ${o.name}`,
        });
        if (became !== 'done') return;
        if (to === 'host') asking = this.startHost(m.person, null, opener, { opener, member: m.person.id });
        else if (this.proxyOf(m.person.id)?.roles.includes('serve')) await this.endRole(o, m.person.id);
      } else if (to === 'host') {
        asking = this.startHost(m.person, null, opener, { opener, member: m.person.id });
      } else {
        await this.endRole(o, m.person.id);
      }
    } finally {
      // The control shows what the member is, whatever became of the change; the host dialog does so when it closes.
      if (!asking) this.showAccess(m.person.id, opener);
    }
  }

  /** A role menu draws the member's role from the organization; a native select needs its value put back. */
  private showAccess(member: string, control: HTMLElement): void {
    const now = this.open()?.members.find((x) => x.person.id === member);
    if (now && control instanceof HTMLSelectElement) control.value = this.accessOf(now);
  }

  /** Ends a member's host or relay role: it narrows, so it applies at once. */
  private endRole(o: Org, member: string): Promise<void> {
    return this.act('proxy', async () => {
      await this.api.withdrawProxy(o.id, member);
      await this.reloadOrgs();
    });
  }

  protected withdrawRole(p: OrgProxy): Promise<void> {
    const o = this.open();
    return o ? this.endRole(o, p.account) : Promise.resolve();
  }

  protected isSigningAdmin(o: Org, m: OrgMember): boolean {
    return o.key?.admins.some(a => a.member === m.person.id) ?? false;
  }

  protected askRemoveMember(m: OrgMember, opener: Event | HTMLElement): void {
    const o = this.open();
    if (!o || this.adminOff() || this.meIn(o) === m.person.id || this.isSigningAdmin(o, m)) return;
    const who = m.person.name || m.person.email;
    this.ask(opener, {
      tone: 'danger', icon: 'user-x', title: `Remove ${who} from ${o.name}?`,
      description: `${who} leaves ${o.name} and its teams. Every host ends what it gave them as soon as it reads the change; revoke it in Endpoint sharing to end yours now.`,
      action: `Remove ${who}`,
      run: async () => {
        await this.api.removeMember(o.id, m.person.id);
        await this.reloadOrgs();
      },
    });
  }

  /**
   * Turns external members on, which lets people from outside the company's domains in: the desktop confirms it.
   * Turning them off narrows, so it applies at once.
   */
  protected async setExternal(o: Org, allow: boolean, input: HTMLInputElement): Promise<void> {
    try {
      if (allow) {
        await this.confirmed({ kind: 'org-widen', org: o.id, change: { what: 'external' } }, () => this.reloadOrgs());
      } else {
        await this.act('org', async () => this.showOrg(await this.api.externalOff(o.id)));
      }
    } finally {
      // The switch shows what the organization allows, also when the change was refused or never started.
      input.checked = this.open()?.allowExternal ?? o.allowExternal;
    }
  }

  // ── The organization's policy ──────────────────────────────────────────────────────────────────────────────

  protected readonly policyEnvs = POLICY_ENVS;
  protected readonly envNames = ENV_NAMES;
  protected readonly orgSettings = ORG_SETTINGS;
  protected readonly envSettings = ENV_SETTINGS;
  protected readonly sessionSettings = computed(() => SESSION_SETTINGS.filter(row => row.id !== 'host-approval' || this.open()?.hostApproval != null));

  /** Opens the editor on the policy as it was read last. */
  protected startPolicy(opener?: HTMLElement | null, env?: PolicyEnv): void {
    const policy = this.policyShown();
    if (!policy || this.adminOff()) return;
    this.dialogError.set(null);
    this.editPolicy(policy);
    this.policyDialog()?.openAfterRender(opener);
    if (env) {
      const remote = ENV_SETTINGS.find(row => row.id === 'remote')!;
      afterNextRender(() => this.policyDialog()?.element.querySelector<HTMLElement>('#' + this.policyId(remote, env))?.focus(), { injector: this.injector });
    }
  }

  /** When the policy was changed, in the middle of a sentence: "today", or the date. */
  protected policyWhen(at: string): string {
    const date = this.time.date(at);
    return date === 'Today' ? 'today' : date;
  }

  /** A row's name in the editor: "People outside Acme" for the open organization. */
  protected policyRowLabel(row: PolicyRow): string {
    return rowLabel(row, this.open()?.name);
  }

  /** A choice setting's values, from the loosest to the strictest; none for a switch or a number. */
  protected policyOptions(row: PolicyRow): readonly { readonly value: string; readonly label: string }[] {
    return row.kind === 'choice' || row.kind === 'relay' ? row.options : [];
  }

  /** The settings the edited policy loosens, in one phrase. */
  protected readonly policyLooserWords = computed(() => listed(this.policyLooser()));

  /** Starts the editor's values over from `policy`. */
  private editPolicy(policy: OrgPolicy): void {
    this.policyBase.set(policy);
    this.policyDraft.set(policy);
    this.policyTried.set(false);
    this.policyTyped.set(Object.fromEntries(POLICY_SETTINGS.filter((s) => s.row.kind === 'number')
      .map((s) => [s.path, String(valueAt(policy, s.path) ?? '')])));
  }

  /** What the editor holds for a setting now: a choice's value, a switch's state or a number field's text. */
  protected policyValue(row: PolicyRow, env: PolicyEnv | null): string {
    const path = settingOf(row, env).path;
    if (row.kind === 'number') return this.policyTyped()[path] ?? '';
    return String(valueAt(this.policyDraft(), path) ?? (row.id === 'host-approval' ? 'owner' : ''));
  }

  /** The ids of a field of the editor, by setting: `tm-policy-<row>-<env>`. */
  protected policyId(row: PolicyRow, env: PolicyEnv | null): string {
    return env ? `tm-policy-${row.id}-${env}` : `tm-policy-${row.id}`;
  }

  /** Why a number field of the editor isn't valid, once Save was pressed. */
  protected policyError(row: PolicyRow, env: PolicyEnv | null): string | null {
    return this.policyTried() ? this.policyErrors()[settingOf(row, env).path] ?? null : null;
  }

  protected choosePolicy(row: PolicyRow, env: PolicyEnv | null, value: string | boolean): void {
    const path = settingOf(row, env).path;
    this.policyDraft.update((draft) => draft && withValue(draft, path, value));
  }

  protected typePolicy(row: PolicyRow, env: PolicyEnv | null, typed: string): void {
    const path = settingOf(row, env).path;
    this.policyTyped.update((all) => ({ ...all, [path]: typed }));
  }

  /**
   * Saves the edited policy as a whole, with the version it was opened with. One as strict as the one in force, or
   * stricter, is the page's; one that loosens a setting is the confirmed `org-widen`, whose prompt names what it lets
   * in. The core compares again with the history it verified and refuses a policy made from an older version.
   */
  protected async savePolicy(event: Event): Promise<void> {
    event.preventDefault();
    const o = this.open();
    const base = this.policyBase();
    const next = this.policyNext();
    if (!o || !base || !next || this.busy() || this.prompting()) return;
    this.policyTried.set(true);
    const invalid = POLICY_SETTINGS.find((s) => this.policyErrors()[s.path]);
    if (invalid) {
      this.policyDialog()?.element.querySelector<HTMLInputElement>(`#${this.policyId(invalid.row, invalid.env)}`)?.focus();
      return;
    }
    const dialog = this.policyDialog();
    if (!changed(base, next)) {
      dialog?.element.close();
      return;
    }
    const looser = this.policyLooser().length > 0;
    if (looser && !this.canConfirm()) return;
    const policy: OrgPolicy = { ...next, version: base.version };
    this.busy.set('policy');
    this.dialogError.set(null);
    this.problem.set(null);
    try {
      if (looser) {
        const result = await this.prompt({ kind: 'org-widen', org: o.id, change: { what: 'policy', policy } });
        if (!result.done) return;
        await this.readPolicy(o);
      } else {
        const set = await this.api.setOrgPolicy(o.id, policy);
        if (this.open()?.id === o.id) this.orgPolicy.set({ org: o.id, policy: set });
      }
      dialog?.element.close();
      void this.reloadOrgs().catch(() => undefined);
    } catch (e) {
      // The policy is read again: one that another admin changed meanwhile is what the editor shows from now on.
      await this.readPolicy(o);
      const now = this.policyShown();
      if (now && now.version !== base.version && dialog?.element.open) this.editPolicy(now);
      if (dialog && !dialog.element.open) this.problem.set(text(e));
      else this.dialogError.set(text(e));
    } finally {
      this.busy.set(null);
    }
  }

  private async readPolicy(o: Org): Promise<void> {
    const generation = this.generation;
    try {
      const policy = await this.api.orgPolicy(o.id);
      if (generation !== this.generation) return;
      this.orgPolicy.set({ org: o.id, policy });
      this.policyFailed.set(null);
    } catch (e) {
      if (generation === this.generation) this.policyFailed.set(text(e));
    }
  }

  /** Puts one organization, as the core just answered it, into the list and, when it is the open one, on the page. */
  private showOrg(org: Org): void {
    this.orgs.update((list) => list.map((o) => (o.id === org.id ? org : o)));
    if (this.open()?.id === org.id) this.open.set(org);
  }

  /**
   * Trusts the person's own domain or tenant: the people the company invites there count as its own, so it is
   * confirmed.
   */
  protected bindSource(o: Org): Promise<void> {
    if (this.busy()) return Promise.resolve();
    return this.confirmed({ kind: 'org-widen', org: o.id, change: { what: 'source' } }, async () => {
      await this.reloadOrgs();
      await this.readDomains(o);
    });
  }

  // ── Who counts as internal: trusted domains ─────────────────────────────────────────────────────────────────

  /** The open company's domain field as it was read last, for its admin; null before it is read. */
  protected readonly domainsShown = computed<OrgTrustedDomains | null>(() => {
    const d = this.orgDomains();
    return d && d.org === this.open()?.id ? d.domains : null;
  });

  private async readDomains(o: Org): Promise<void> {
    if (o.kind !== 'company' || o.role !== 'admin') return;
    const generation = this.generation;
    try {
      const domains = await this.api.domains(o.id);
      if (generation === this.generation && this.open()?.id === o.id) this.orgDomains.set({ org: o.id, domains });
    } catch {
      // The field shows the trusted domains all the same; the rest comes back with the next read.
    }
  }

  /** The source as the field names it: a domain as people read it, or a tenant. */
  protected sourceName(src: OrgSource): string {
    return src.unicode ?? src.domain ?? src.tenant ?? src.id;
  }

  /** How the history says a domain or tenant was added, in words: whose account, or which admin trusted it, and when. */
  protected sourceHow(o: Org, src: OrgSource): string {
    const by = this.personByAddress(o, src.by);
    const when = src.at ? this.time.date(src.at) : null;
    switch (src.how) {
      case 'create':
        return `${by ? by + "'s account" : "The creator's account"}, when ${o.name} was created`;
      case 'trusted':
        return `Trusted by ${by ?? 'an admin'}${when ? ', ' + when : ''}`;
      case 'account':
        return `${by ? by + "'s account" : "An admin's account"}${when ? ', ' + when : ''}`;
      default:
        return src.tenant ? 'Microsoft tenant' : 'Work domain';
    }
  }

  private personByAddress(o: Org, address: string | null | undefined): string | null {
    if (!address) return null;
    return o.members.find((m) => m.person.email === address)?.person.name || address;
  }

  /** The members who count as the company's own by the source: their Workspace or tenant, or their address's domain. */
  private membersOf(o: Org, src: OrgSource): OrgMember[] {
    const value = src.domain ?? src.tenant;
    return o.members.filter((m) => !!value && ((m.person.provider === src.provider && m.person.organization === value)
      || (!!src.domain && m.person.email.toLowerCase().endsWith('@' + src.domain))));
  }

  /** Who must update GateRook before a domain that isn't the admin's own is trusted, by name where the company knows them. */
  protected behindNames(o: Org, d: OrgTrustedDomains): string {
    return listOf(d.behind.map((b) => this.personByAddress(o, b.address) ?? b.address));
  }

  /** Their computers, as the team service last heard of them: "Jonas's ThinkPad runs GateRook 2.0.0". */
  protected behindDevices(d: OrgTrustedDomains): string {
    const devices = d.behind.flatMap((b) => b.devices);
    if (devices.length === 0) return 'Their computers run an older GateRook';
    return listOf(devices.map((x) => `${x.name || 'A computer'}${x.appVersion ? ' runs GateRook ' + x.appVersion : ''}`));
  }

  /**
   * Enter in the domain field: the account's own domain is trusted as theirs, any other domain as one the admin
   * trusts. Either is confirmed in the desktop's prompt, which names the members it makes the company's own.
   */
  protected async trustDomain(o: Org, event: Event): Promise<void> {
    event.preventDefault();
    const typed = this.domainDraft().trim();
    if (!typed || this.busy() || this.prompting()) return;
    const own = this.domainsShown()?.own;
    const plain = typed.toLowerCase().replace(/\.$/, '');
    if (own?.domain && plain === own.domain) {
      this.domainDraft.set('');
      this.domainError.set(null);
      await this.bindSource(o);
      return;
    }
    if (!this.canConfirm()) {
      this.domainError.set('Trusting a domain is confirmed in the GateRook desktop app.');
      return;
    }
    let refused: string | null = null;
    await this.confirmed({ kind: 'org-widen', org: o.id, change: { what: 'domain', domain: typed } }, async () => {
      this.domainDraft.set('');
      this.domainError.set(null);
      await this.reloadOrgs();
      await this.readDomains(o);
      this.toasts.show({ tone: 'success', title: `${o.name} trusts ${plain}`, body: 'People it invites there count as its own.' });
    }, (message) => { refused = message; });
    if (refused) this.domainError.set(refused);
  }

  /**
   * Removing a trusted domain or tenant narrows, so it applies at once, after a confirmation that names who counts as
   * the company's own by it: they stay members and stay its own.
   */
  protected askRemoveSource(o: Org, src: OrgSource, opener: Event): void {
    const name = this.sourceName(src);
    const members = this.membersOf(o, src).map((m) => m.person.name || m.person.email);
    const later = `People invited ${src.tenant ? 'from' : 'at'} ${name} from now on are External.`;
    const who = members.length === 0 ? `No member of ${o.name} counts as its own by ${name} yet.`
      : `${listOf(members)} ${members.length === 1 ? 'stays a member' : 'stay members'} of ${o.name} and ${members.length === 1 ? 'stays' : 'stay'} its own.`;
    this.ask(opener, {
      tone: 'danger', icon: 'globe', title: `Remove ${name} from ${o.name}?`,
      description: `${who} ${later}`,
      action: src.tenant ? 'Remove tenant' : 'Remove domain',
      run: async () => {
        await this.api.removeSource(o.id, src.id);
        await this.reloadOrgs();
        await this.readDomains(o);
        this.toasts.show({ tone: 'success', title: `${name} removed from ${o.name}`, body: 'Its members stay as they are.' });
      },
    });
  }

  protected startTeam(opener?: HTMLElement | null): void {
    this.dialogError.set(null);
    this.newTeamName.set('');
    this.teamDialog()?.open(opener);
  }

  protected async createTeam(event: Event): Promise<void> {
    event.preventDefault();
    const o = this.open();
    const name = this.newTeamName().trim();
    if (!o || !name || this.busy()) return;
    await this.inDialog(this.teamDialog(), 'team', async () => {
      await this.api.createTeam(o.id, name);
      await this.reloadOrgs();
    });
  }

  /** Puts a member in a team, which gives them what the team is given: the desktop confirms it. */
  protected addToTeam(t: OrgTeam, member: string): Promise<void> {
    const o = this.open();
    if (!o || o.id !== t.org || !member || this.busy() || this.confirmOff()) return Promise.resolve();
    return this.confirmed({ kind: 'org-widen', org: o.id, change: { what: 'team', team: t.id, member } }, () => this.reloadOrgs());
  }

  protected removeFromTeam(t: OrgTeam, member: string): Promise<void> {
    const o = this.open();
    if (!o || o.id !== t.org || this.adminOff()) return Promise.resolve();
    return this.act('team', async () => {
      await this.api.removeTeamMember(o.id, t.id, member);
      await this.reloadOrgs();
    });
  }

  protected askDeleteTeam(t: OrgTeam, opener: Event): void {
    const o = this.open();
    if (!o) return;
    this.ask(opener, {
      tone: 'danger', icon: 'trash-2', title: `Delete team ${t.name}?`,
      description: `Its ${this.people(t.members.length)} stay in ${o.name}. What was shared with this team ends.`,
      action: `Delete team ${t.name}`,
      run: async () => {
        await this.api.deleteTeam(o.id, t.id);
        await this.reloadOrgs();
      },
    });
  }

  // ── Hosts ────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Asks which of a member's computers takes the host role, for the whole organization or for team `team`. The core
   * lists the member's computers, the one they joined from first: that one is chosen until the admin picks another.
   * `from` is the role select that asked: it shows what the member is again once the dialog closed. Returns whether
   * the dialog opened.
   */
  protected startHost(person: OrgPerson, team: OrgTeam | null, opener?: HTMLElement | null, from?: { readonly opener: HTMLElement; readonly member: string }): boolean {
    const o = this.open();
    if (!o) return false;
    const request = ++this.computersRequest;
    this.dialogError.set(null);
    this.hosting.set({ org: o.id, member: person.id, who: person.name || person.email, team });
    this.hostComputers.set(null);
    this.hostFailed.set(null);
    this.hostDevice.set('');
    this.hostFrom = from ?? null;
    this.hostDialog()?.open(opener);
    this.api.computers(o.id, person.id).then((list) => {
      if (request !== this.computersRequest) return;
      this.hostComputers.set(list);
      this.hostDevice.set((list.find((c) => c.admittedFrom) ?? list[0])?.id ?? '');
      // The chosen computer gets the focus once it is on screen, unless the person moved on meanwhile.
      afterNextRender(() => {
        const dialog = this.hostDialog()?.element;
        const active = dialog?.ownerDocument.activeElement;
        if (dialog?.open && (active === dialog || active === dialog.ownerDocument.body)) {
          dialog.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.focus();
        }
      }, { injector: this.injector });
    }, (e: unknown) => {
      if (request === this.computersRequest) this.hostFailed.set(text(e));
    });
    return true;
  }

  /** Makes the chosen computer a host: it will hold what admins give, so the desktop confirms it. */
  protected async makeHost(event: Event): Promise<void> {
    event.preventDefault();
    const h = this.hosting();
    const device = this.hostDevice();
    if (!h || !device) return;
    const computer = this.hostComputers()?.find((c) => c.id === device)?.name || 'the computer you chose';
    await this.confirmInDialog(this.hostDialog(), 'host', {
      kind: 'org-host', org: h.org, change: { member: h.member, roles: ['relay', 'serve'], device, ...(h.team ? { team: h.team.id } : {}) },
    }, async () => {
      this.toasts.show({
        tone: 'success', title: device === this.thisDevice()
          ? `This computer now hosts ${h.team?.name ?? this.orgName(h.org)}`
          : `${h.who} is asked to host for ${h.team?.name ?? this.orgName(h.org)}`,
        body: device === this.thisDevice() ? undefined : `The request waits on ${computer}. ${h.who} stays a client until it is accepted there.`,
      });
      await this.reloadOrgs();
    });
  }

  /** The host dialog closed, however: the role select that opened it shows what the member is. */
  protected hostClosed(): void {
    const from = this.hostFrom;
    this.hostFrom = null;
    this.hosting.set(null);
    if (from) this.showAccess(from.member, from.opener);
  }

  /**
   * Asks which of a member's computers takes the place of the one the history names for them: a new or a lost
   * computer, or one removed from their account (`m.computerRemoved`). The core lists the member's computers; the one
   * the history names isn't offered, and the first of the others is chosen until the admin picks another.
   */
  protected startReplace(m: OrgMember, opener?: HTMLElement | null): void {
    const o = this.open();
    if (!o) return;
    const request = ++this.computersRequest;
    this.dialogError.set(null);
    this.replacing.set({ org: o.id, member: m.person.id, who: m.person.name || m.person.email, removed: !!m.computerRemoved });
    this.replaceComputers.set(null);
    this.replaceFailed.set(null);
    this.replaceDevice.set('');
    this.computerDialog()?.open(opener);
    this.api.computers(o.id, m.person.id).then((list) => {
      if (request !== this.computersRequest) return;
      const others = list.filter((c) => !c.admittedFrom);
      this.replaceComputers.set(others);
      this.replaceDevice.set(others[0]?.id ?? '');
      afterNextRender(() => {
        const dialog = this.computerDialog()?.element;
        const active = dialog?.ownerDocument.activeElement;
        if (dialog?.open && (active === dialog || active === dialog.ownerDocument.body)) {
          dialog.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.focus();
        }
      }, { injector: this.injector });
    }, (e: unknown) => {
      if (request === this.computersRequest) this.replaceFailed.set(text(e));
    });
  }

  /** Puts the chosen computer in place: the member acts from it from then on, so the desktop confirms it. */
  protected async putComputer(event: Event): Promise<void> {
    event.preventDefault();
    const r = this.replacing();
    const device = this.replaceDevice();
    if (!r || !device) return;
    const computer = this.replaceComputers()?.find((c) => c.id === device)?.name || 'The computer you chose';
    const org = this.orgName(r.org);
    await this.confirmInDialog(this.computerDialog(), 'computer', {
      kind: 'org-admit', org: r.org, change: { what: 'device', member: r.member, device },
    }, async () => {
      this.toasts.show({
        tone: 'success', title: `${computer} signs for ${r.who} in ${org}`,
        body: `What they do in ${org} themselves, like leaving it, is signed there now.`,
      });
      await this.reloadOrgs();
    });
  }

  protected computerClosed(): void {
    this.replacing.set(null);
  }

  /**
   * What tells a computer of a member apart: where it stands in the history (the one it names for them, which is the
   * one they joined from until an admin put another in its place), its platform, when it was seen.
   */
  protected computerHint(c: OrgComputer, who: string, org: string): string {
    const parts = [c.admittedFrom ? `The computer ${org}’s history names for ${who}` : null, c.platform || null,
      c.lastSeenAt ? `last seen ${this.time.relative(c.lastSeenAt)}` : null];
    return parts.filter((x) => !!x).join(' · ');
  }

  // ── The key: admins, the number of them a change needs, the recovery code, proposals ─────────────────────────

  /** "3 admins", or "4 admin computers", of organization `o`. */
  protected adminsCountOf(o: Org): string {
    return adminsCounted((o.key?.admins ?? []).map((a) => a.address));
  }

  /**
   * A change to the admins, confirmed in the desktop's prompt: made at once while one admin's signature is enough,
   * otherwise a proposal that waits for the others in the key's card. `doing` names it for that case ("Making Sam
   * Lee an admin"); `made` is what the page says when it is done. Resolves what became of it, or null when the
   * person said no or it failed, which the page says.
   */
  private async rootChange(o: Org, change: RootChange, doing: string, made: ToastOptions | null): Promise<'done' | 'proposed' | null> {
    if (this.prompting()) return null;
    this.problem.set(null);
    try {
      const became = await this.changeAdmins(o, change);
      if (became === null) return null;
      await this.reloadOrgs();
      if (became === 'proposed') this.sayProposed(o, doing);
      else if (made) this.toasts.show(made);
      return became;
    } catch (e) {
      this.problem.set(text(e));
      return null;
    }
  }

  /** Asks the desktop for a change to the admins. Null: the person said no. Throws what went wrong. */
  private async changeAdmins(o: Org, change: RootChange): Promise<'done' | 'proposed' | null> {
    const result = await this.prompt({ kind: 'org-root', org: o.id, change });
    if (!result.done) return null;
    // The core answers the proposal that waits. Where the desktop passes no answer on, the rule says it: with more
    // than one admin needed, a change is a proposal.
    const state = answerState(result.answer);
    return state === 'open' || (state === null && (o.key?.threshold ?? 1) > 1) ? 'proposed' : 'done';
  }

  private sayProposed(o: Org, doing: string): void {
    this.toasts.show({
      tone: 'info', title: 'Your proposal waits for the other admins',
      body: `${doing} takes ${o.key?.threshold ?? 2} of ${this.adminsCountOf(o)}. Other admins can sign it in Company settings › Proposals for up to 7 days.`,
    });
  }

  /**
   * Takes one computer out of the ones that sign for an admin: one the Team Service says was removed from the admin's
   * account. A change to the admins like any other, so it may wait for more admins.
   */
  protected async removeComputer(o: Org, c: { readonly id: string; readonly name: string; readonly admin: string; readonly others: readonly string[] }): Promise<void> {
    await this.rootChange(o, { what: 'computer', device: c.id }, `Taking ${c.name} out`, {
      tone: 'success', title: `${c.name} no longer signs for ${o.name}`,
      body: c.others.length ? `Only ${c.others.join(' and ')} ${c.others.length === 1 ? 'signs' : 'sign'} for ${c.admin} now.`
        : `${c.admin} is no longer an admin of ${o.name}.`,
    });
  }

  /** Changes how many admins a change to the admins needs. `select` shows the rule as it is afterwards. */
  protected async setThreshold(o: Org, value: string, select: HTMLSelectElement, focus = false): Promise<void> {
    const k = Number(value);
    try {
      if (!o.key || !Number.isInteger(k) || k === o.key.threshold) return;
      const became = await this.rootChange(o, { what: 'threshold', threshold: k }, `Requiring ${k} of ${this.adminsCountOf(o)}`, {
        tone: 'success', title: `Changes to admins now need ${k} of ${this.adminsCountOf(o)}`,
      });
      // "Require 2" goes away with what it suggested: the focus goes to the rule it changed.
      if (became && focus) select.focus();
    } finally {
      select.value = String(this.open()?.key?.threshold ?? o.key?.threshold ?? 1);
    }
  }

  /**
   * Makes a recovery code, in the place of the one in use: a change to the admins. The core makes the code as it
   * signs the change and answers it this once, so the page shows it right after the prompt.
   */
  protected async makeRecoveryCode(o: Org, opener?: HTMLElement | null): Promise<void> {
    if (this.prompting() || !o.key) return;
    const replaces = o.key.recovery;
    const proposed = o.key.threshold > 1 ? `${o.key.threshold} of ${this.adminsCountOf(o)}` : null;
    this.problem.set(null);
    try {
      const result = await this.prompt({ kind: 'org-root', org: o.id, change: { what: 'recovery' } });
      if (!result.done) return;
      const code = recoveryCodeIn(result.answer);
      await this.reloadOrgs();
      if (code) {
        this.showRecovery({ org: o.id, name: o.name, kind: o.kind, code, replaces, proposed }, opener);
      } else {
        // The code is answered once: without it here, nobody has it.
        this.toasts.show({
          tone: 'warning', title: 'A recovery code was made, but it wasn’t shown',
          body: proposed ? 'Withdraw the proposal in Company settings › Proposals if it is still open, then request a new code under Recovery code.'
            : 'Select Replace in Company settings › Recovery code.',
        });
      }
    } catch (e) {
      this.problem.set(text(e));
    }
  }

  private showRecovery(r: { readonly org: string; readonly name: string; readonly kind: string; readonly code: string; readonly replaces: boolean; readonly proposed: string | null },
    opener?: HTMLElement | null): void {
    this.recovery.set(r);
    afterNextRender(() => {
      const returnTo = opener?.isConnected ? opener : document.getElementById('enterprise-company-' + r.org);
      this.recoveryDialog()?.open(returnTo);
    }, { injector: this.injector });
  }

  /** "I wrote it down": the code leaves the screen, and three of its groups are asked back, picked anew each time. */
  protected toRecoveryCheck(): void {
    const r = this.recovery();
    const shown = this.recoveryDialog();
    if (!r || !shown) return;
    const asked = groupsToCheck(r.code);
    this.recoveryAsked.set(asked);
    this.recoveryTyped.set(asked.map(() => ''));
    this.recoveryWrong.set([]);
    // The steps hand the first opener on, so the last one returns the focus there.
    const opener = shown.returnTo;
    shown.returnTo = null;
    shown.close('next');
    this.recoveryCheckDialog()?.openAfterRender(opener);
  }

  /** "Show the code again": back to the one-time view. */
  protected showRecoveryAgain(): void {
    const check = this.recoveryCheckDialog();
    if (!check) return;
    const opener = check.returnTo;
    check.returnTo = null;
    check.close('next');
    this.recoveryDialog()?.open(opener);
  }

  protected typeRecoveryGroup(i: number, value: string): void {
    this.recoveryTyped.update((typed) => typed.map((v, n) => (n === i ? value : v)));
  }

  /** Done: every asked group has to match what was shown. One that doesn't is marked and named, and gets the focus. */
  protected checkRecovery(event: Event): void {
    event.preventDefault();
    const typed = this.recoveryTyped();
    const wrong = this.recoveryAsked().filter((g, i) => (typed[i] ?? '').trim().toUpperCase() !== g.group).map((g) => g.n);
    this.recoveryWrong.set(wrong);
    if (wrong.length === 0) {
      this.recoveryCheckDialog()?.close('checked');
      return;
    }
    this.recoveryCheckDialog()?.element.querySelector<HTMLInputElement>(`#tm-recovery-g${wrong[0]}`)?.focus();
  }

  /** "Group 2 doesn't match the code.", "Group 2 and group 4 don't match the code." */
  protected readonly recoveryMismatch = computed(() => {
    const wrong = this.recoveryWrong();
    if (wrong.length === 0) return null;
    const names = wrong.map((n, i) => `${i === 0 ? 'Group' : 'group'} ${n}`);
    return `${listed(names)} ${wrong.length === 1 ? 'doesn’t' : 'don’t'} match the code. Look at your note again, or show the code again.`;
  });

  /**
   * A step of the recovery code's dialogs closed. Handing over to the other step keeps the code; anything else is
   * its end: checked, or left unchecked (Skip the check, Esc), which the page says, since it can't be shown again.
   */
  protected recoveryClosed(value: string): void {
    if (value === 'next') return;
    const r = this.recovery();
    this.recovery.set(null);
    this.recoveryAsked.set([]);
    this.recoveryTyped.set([]);
    this.recoveryWrong.set([]);
    if (!r) return;
    if (value === 'checked') {
      this.toasts.show({ tone: 'success', title: 'Recovery code checked', body: 'Keep your note where only the admins can get it.' });
    } else {
      this.toasts.show({
        tone: 'warning', title: 'Recovery code not checked',
        body: r.proposed ? 'If you didn’t save the code, withdraw any open proposal for it in Company settings › Proposals. You can request a new code under Recovery code.'
          : 'If you didn’t write it down, select Replace in Company settings › Recovery code. It can’t be shown again.',
      });
    }
  }

  protected startRecover(opener?: HTMLElement | null): void {
    this.dialogError.set(null);
    this.recoverCode.set('');
    this.recoverTried.set(false);
    this.recovering.set(true);
    this.recoverDialog()?.openAfterRender(opener);
  }

  protected recoverClosed(): void {
    this.recovering.set(false);
    this.recoverCode.set('');
  }

  /** What is wrong with the code typed into Recover admin access, before anything is asked of the core. */
  protected readonly recoverError = computed(() => (looksLikeRecoveryCode(this.recoverCode()) ? null
    : 'Enter all five groups, or the complete 26-character code from an earlier version.'));

  /** Recovers admin access with the recovery code: this computer becomes one that signs for the person. */
  protected async recover(event: Event): Promise<void> {
    event.preventDefault();
    this.recoverTried.set(true);
    const o = this.open();
    if (!o || this.recoverError()) return;
    const several = (o.key?.threshold ?? 1) > 1;
    await this.confirmInDialog(this.recoverDialog(), 'recover', { kind: 'org-recovery', org: o.id, change: { code: writtenRecoveryCode(this.recoverCode()) } }, async (answer) => {
      this.recoverCode.set('');
      await this.reloadOrgs();
      const state = answerState(answer);
      if (state === 'open' || (state === null && several)) {
        this.sayProposed(o, 'Recovering admin access');
      } else {
        const computer = this.thisComputerName();
        this.toasts.show({
          tone: 'success', title: `${computer[0].toUpperCase()}${computer.slice(1)} signs for you in ${o.name}`,
          body: 'If someone else may have seen the recovery code, replace it in Company settings › Recovery code.',
        });
      }
    });
  }

  protected withdrawProposal(o: Org, p: OrgProposal): Promise<void> {
    return this.act('proposal', async () => {
      await this.api.withdrawProposal(o.id, p.id);
      await Promise.all([this.reloadOrgs(), this.teams.refreshInbox(true)]);
      this.toasts.show({ tone: 'success', title: 'Proposal withdrawn' });
    });
  }

  /** Who proposed a change that waits for this person, and what, as the top of the page titles it. */
  protected proposalTitle(p: InboxProposal): string {
    return `${this.nameIn(p.org, p.by) ?? 'An admin'} proposes to ${p.words}`;
  }

  private creator(o: Org | null) {
    const key = o?.key;
    const member = key?.creatorMember;
    const computers = member ? key?.admins.filter(a => a.member === member && !a.removed) ?? [] : [];
    const who = member && o ? this.personName(o, member, computers[0]?.address ?? 'the company creator') : 'the company creator';
    const problem = !member ? 'Update GateRook and refresh the verified company history to identify the creator.'
      : !computers.length ? 'The company creator needs an active admin computer to approve deletion.' : null;
    return { who, here: computers.some(a => a.thisComputer), problem };
  }

  protected deletionAction(o: Org): string {
    if (o.kind === 'company' && (!o.key?.creatorMember || o.key.creatorMember !== this.meIn(o))) return `Request deletion of ${o.name}`;
    return (o.key?.threshold ?? 1) > 1 ? `Propose to delete ${o.name}` : `Delete ${o.name}`;
  }

  protected deletionProblem(o: Org): string | null {
    return o.kind === 'company' ? this.creator(o).problem : null;
  }

  protected deletionProposal(o: Org | null, p: OrgProposal | InboxProposal) {
    const oldDelete = p.op === 'org.delete' || (!p.op && 'words' in p && p.words === `delete ${p.orgName}`);
    if (p.op !== 'company.delete' && (!oldDelete || o?.kind === 'group')) return null;
    const creator = this.creator(o);
    if (oldDelete || o?.kind !== 'company' || creator.problem || typeof p.creatorSigned !== 'boolean') {
      return { canSign: false, status: oldDelete ? 'Withdraw this request and start a new company deletion request with creator approval.'
        : creator.problem ?? 'Refresh the verified company history to check the creator’s signature.' };
    }
    const enough = 'signers' in p && p.signers.length >= p.needed;
    const canSign = !!o.key?.signsHere && !o.key.problem && (!enough || (!p.creatorSigned && creator.here));
    const status = p.creatorSigned ? 'The creator signed. Waiting for the remaining admin signatures.'
      : creator.here ? 'Your signature as company creator is required.'
      : `Waiting for the company creator (${creator.who}) to sign.`;
    return { canSign, status };
  }

  // ── History ──────────────────────────────────────────────────────────────────────────────────────────────────

  protected exportHistory(o: Org, format: 'csv' | 'jsonl'): Promise<void> {
    return this.act('export-history', async () => {
      const token = this.desktop.available ? await this.desktop.saveFile('company-history-' + format) : null;
      if (this.desktop.available && !token) return;
      const exported = await this.api.exportHistory(o.id, format, token);
      if (!this.desktop.available && exported.content !== null) {
        const blob = new Blob([exported.content], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/x-ndjson' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `gaterook-${o.id}-history.${format}`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      this.toasts.show({ tone: 'success', title: 'Company history exported', body: `${exported.rows} changes from ${o.name}.` });
    });
  }

  protected loadOlder(): void {
    this.historyShown.update((n) => n + HISTORY_PAGE);
  }

  /** Reads an organization's history from the Team Service now, and says so when that still can't be done. */
  protected checkNow(o: Org): Promise<void> {
    return this.act('check', async () => {
      const before = o.key?.verifiedAt ?? null;
      const now = await this.api.org(o.id);
      this.showOrg(now);
      if (!now.key?.problem && (now.key?.verifiedAt ?? null) === before) {
        this.toasts.show({
          tone: 'warning', title: `${o.name}’s history couldn’t be checked`,
          body: 'This computer still can’t reach GateRook’s team service. It tries again by itself.',
        });
      }
    });
  }

  // ── Leaving and deleting ─────────────────────────────────────────────────────────────────────────────────────

  protected askLeave(o: Org, opener: Event): void {
    this.ask(opener, {
      tone: 'danger', icon: 'log-out', title: `Leave ${o.name}?`,
      description: `You lose what its members shared with you, and what you shared in ${o.name} stops reaching its people. An admin has to invite you again.`,
      action: `Leave ${o.name}`,
      run: async () => {
        await this.api.leave(o.id);
        await Promise.all([this.reloadOrgs(), this.reloadShares()]);
      },
    });
  }

  /** Deleting is a change to the admins: confirmed in the desktop's prompt, and a proposal when several sign. */
  protected askDeleteOrg(o: Org, opener: Event): void {
    if (this.confirmOff() || this.prompting() || this.deletionProblem(o)) return;
    const several = (o.key?.threshold ?? 1) > 1;
    const creator = o.kind === 'company' ? this.creator(o) : null;
    const label = this.deletionAction(o);
    const rule = creator ? ` Deletion requires ${o.key!.threshold} of ${this.adminsCountOf(o)}, including ${creator.here ? 'your signature as the company creator' : `the signature of the company creator (${creator.who})`}.`
      : several ? ` ${o.name} needs ${o.key?.threshold} of ${this.adminsCountOf(o)} for this: it becomes a proposal the other admins sign.` : '';
    this.ask(opener, {
      tone: 'danger', icon: 'trash-2', title: `${label}?`,
      description: `${o.name}, its teams and its ${this.people(o.members.length)} are removed for everyone, and everything shared in it ends. This can’t be undone.` + rule,
      action: label,
      run: async () => {
        const result = await this.prompt({ kind: 'org-root', org: o.id, change: { what: 'delete' } });
        if (!result.done) return false;
        await Promise.all([this.reloadOrgs(), this.reloadShares()]);
        const state = answerState(result.answer);
        if (state === 'open' || (state === null && (several || (creator && !creator.here)))) {
          if (creator) this.toasts.show({ tone: 'info', title: 'Deletion requested',
            body: `${creator.here ? 'Waiting for the remaining admin signatures.' : `Waiting for the company creator (${creator.who}) to sign.`} Review the request in Company settings › Proposals.` });
          else this.sayProposed(o, `Deleting ${o.name}`);
        } else if (creator && state !== 'done') this.toasts.show({ tone: 'info', title: 'Deletion request sent',
          body: 'Check Company settings › Proposals or Logs › Company history for its status.' });
        else this.toasts.show({ tone: 'success', title: `${o.name} is deleted` });
        return true;
      },
    });
  }

  // ── Account ──────────────────────────────────────────────────────────────────────────────────────────────────

  protected stopProxy(r: ProxyRole): Promise<void> {
    return this.act('proxy', async () => {
      await this.api.stopProxy(r.org);
      this.proxyRoles.set(await this.api.proxyRoles());
      this.relayed.set(await this.api.relays());
      await this.reloadOrgs();
    });
  }

  protected readonly listOf = listOf;
  protected readonly domainOf = domainOf;

  /** Whether this computer can sign the change an organization's removal of `d` waits for. */
  protected hasFromHere(d: Pick<TeamDevice, 'admin'>): boolean {
    return d.admin.some((a) => a.fromHere);
  }

  /** One of the account's computers in a sentence: its name in quotes, or that it has none. */
  protected deviceLabel(d: Pick<TeamDevice, 'name'>): string {
    return d.name ? `“${d.name}”` : 'The unnamed computer';
  }

  /**
   * Opens the dialog that removes another computer of the account (docs/teams.md §3), or that says what has to
   * change first when an organization keeps it as an admin computer. This computer is removed with sign-out.
   */
  protected askRemoveDevice(d: TeamDevice, opener: Event): void {
    if (d.current || d.state !== 'active') return;
    this.dialogError.set(null);
    this.removingDevice.set(d.id);
    this.deviceRemoveDialog()?.open(this.target(opener));
  }

  /** Removes the computer the dialog is about: a narrowing, confirmed in the dialog, not in the desktop's prompt. */
  protected async removeDevice(): Promise<void> {
    const d = this.deviceToRemove();
    if (!d || d.admin.length > 0 || this.busy()) return;
    await this.inDialog(this.deviceRemoveDialog(), 'device-remove', async () => {
      const removed = await this.api.removeDevice(d.id);
      this.devices.set(await this.api.devices());
      this.toasts.show({ tone: 'success', title: `${removed.name} removed from your account`, body: removedBody(removed) });
    });
  }

  /**
   * Takes the computer the dialog is about out of an organization's admins, the change its removal waits for: a
   * change to the admins like any other, confirmed in the desktop's prompt, which may wait for more admins.
   */
  protected async takeOutOfAdmins(a: TeamDeviceAdmin, d: TeamDevice): Promise<void> {
    const o = this.orgs().find((x) => x.id === a.org);
    if (!o || !a.fromHere || !this.canConfirm() || this.prompting() || this.busy()) return;
    this.dialogError.set(null);
    const label = this.deviceLabel(d);
    const became = await this.rootChange(o, { what: 'computer', device: d.id }, `Taking ${label} out of ${a.name}’s admins`, {
      tone: 'success', title: `${label} no longer signs for ${a.name}`, body: `You can remove ${label} now.`,
    });
    // The dialog stays open: what went wrong shows in it, and what changed is read again.
    const problem = this.problem();
    if (became === null && problem) {
      this.dialogError.set(problem);
      this.problem.set(null);
    }
    this.devices.set(await this.api.devices());
  }

  protected askSignOutEverywhere(opener: Event): void {
    this.ask(opener, {
      tone: 'danger', icon: 'monitor-smartphone', title: 'Sign out and remove this computer?',
      description: 'This computer’s key for GateRook Teams is deleted. Everything shared from here ends, and what others approved for this computer stops working. Signing in again starts fresh.',
      action: 'Sign out and remove this computer',
      run: async () => {
        if (!(await this.teams.signOut(true))) throw new Error(this.teams.error() ?? 'Signing out didn’t work. Try again.');
      },
    });
  }

  // ── Plumbing ─────────────────────────────────────────────────────────────────────────────────────────────────

  /** Runs an action of the page, showing the core's problem when it fails. One at a time. */
  private async act(what: string, action: () => Promise<void>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(what);
    this.problem.set(null);
    try {
      await action();
    } catch (e) {
      this.problem.set(text(e));
    } finally {
      this.busy.set(null);
    }
  }

  /**
   * Runs a dialog's action: its problem shows in the dialog, and the dialog closes when it worked. An action that
   * resolves false leaves the dialog as it is: the person said no in the desktop's prompt.
   */
  private async inDialog(dialog: GwDialog | undefined, what: string, action: () => Promise<boolean | void>): Promise<void> {
    this.busy.set(what);
    this.dialogError.set(null);
    try {
      if ((await action()) !== false) dialog?.element.close();
    } catch (e) {
      // A dialog the person closed meanwhile can't show why it failed: the page does.
      if (dialog && !dialog.element.open) this.problem.set(text(e));
      else this.dialogError.set(text(e));
    } finally {
      this.busy.set(null);
    }
  }

  /**
   * A dialog whose action the person confirms in the desktop's prompt. When the action ran, the dialog closes and
   * `then` gets the core's answer; when they said no in the prompt, the dialog stays as it is.
   */
  private async confirmInDialog(dialog: GwDialog | undefined, what: string, action: TeamAction, then: (answer: unknown) => Promise<void>): Promise<void> {
    if (this.busy() || this.prompting()) return;
    this.busy.set(what);
    this.dialogError.set(null);
    this.problem.set(null);
    try {
      const result = await this.prompt(action);
      if (!result.done) return;
      dialog?.element.close();
      await then(result.answer);
    } catch (e) {
      if (dialog && !dialog.element.open) this.problem.set(text(e));
      else this.dialogError.set(text(e));
    } finally {
      this.busy.set(null);
    }
  }

  /**
   * Asks the desktop to run a team action once the person confirmed it in its prompt. When it fails, what is shared
   * and the organizations are read again before the failure is told: an action the core didn't answer for in time
   * may have happened all the same.
   */
  private async prompt(action: TeamAction): Promise<TeamActionResult> {
    if (this.prompting()) throw new Error('Another confirmation is open. Answer it first.');
    this.prompting.set(true);
    try {
      return await this.desktop.teamActionResult(action);
    } catch (e) {
      await Promise.allSettled([this.reloadShares(), this.reloadOrgs()]);
      throw e;
    } finally {
      this.prompting.set(false);
      void this.teams.refreshInbox(true);
    }
  }

  /**
   * A team action the person confirms in the desktop's prompt; `then` runs when it happened, with the core's answer
   * where the desktop passed one on. Saying no in the prompt is their answer, not a problem.
   */
  /**
   * Runs a team action the desktop confirms, then `then` with its answer. What refuses it is shown at the top of the
   * page, or handed to `refused` for a field that shows it in place.
   */
  private async confirmed(action: TeamAction, then: (answer: unknown) => Promise<void>,
    refused?: (message: string) => void): Promise<void> {
    if (this.prompting()) return;
    this.problem.set(null);
    try {
      const result = await this.prompt(action);
      if (result.done) await then(result.answer);
    } catch (e) {
      if (refused) refused(text(e));
      else this.problem.set(text(e));
    }
  }

  private ask(opener: Event | HTMLElement, confirmation: Confirmation): void {
    this.dialogError.set(null);
    this.confirming.set(confirmation);
    const from = opener instanceof HTMLElement ? opener : opener.currentTarget instanceof HTMLElement ? opener.currentTarget : null;
    this.confirmDialog()?.open(from);
  }

  protected async runConfirmation(): Promise<void> {
    const c = this.confirming();
    if (!c || this.busy()) return;
    await this.inDialog(this.confirmDialog(), 'dialog', c.run);
  }

  /** The ids of the visible texts that describe a control, for `aria-describedby`; null when there is none. */
  protected ids(...parts: (string | null | undefined | false)[]): string | null {
    const present = parts.filter((part): part is string => !!part);
    return present.length > 0 ? present.join(' ') : null;
  }

  protected value(event: Event): string {
    return (event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value;
  }

  protected checked(event: Event): boolean {
    return (event.target as HTMLInputElement).checked;
  }

  protected target(event: Event): HTMLElement | null {
    return event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  }
}

/** The role somebody invited takes once they join: a client, a host (of the invitation's team, or everything), or an admin. */
export type InviteRole = 'client' | 'host' | 'admin';

/** A role as the people invited take it: "a client", "hosts of Platform", "an admin of Acme". */
export function roleWords(role: InviteRole, one: boolean, team: string | null, org: string): string {
  if (role === 'host') return `${one ? 'a host' : 'hosts'} of ${team ?? org}`;
  if (role === 'admin') return `${one ? 'an admin' : 'admins'} of ${org}`;
  return one ? 'a client' : 'clients';
}

function text(e: unknown): string {
  return isApiError(e) ? (e.detail || e.title) : e instanceof Error ? e.message : String(e);
}

/**
 * The `state` of what the core answered to an action, where the desktop passed the answer on: `open` for a change to
 * the admins that became a proposal, `done` for one that was made.
 */
function answerState(answer: unknown): string | null {
  const state = typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>)['state'] : null;
  return state === 'appended' ? 'done' : typeof state === 'string' ? state : null;
}

/** The id of the organization the core answered `org-create` with, where the desktop passed the answer on. */
function createdOrgIn(answer: unknown): string | null {
  const org = typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>)['org'] : null;
  const id = typeof org === 'object' && org !== null ? (org as Record<string, unknown>)['id'] : null;
  return typeof id === 'string' ? id : null;
}
