import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { isApiError } from '../../core/api/api-error';
import { EndpointSummary, EndpointsApi, ToolGroup } from '../../core/api/endpoints.api';
import {
  AddedShare,
  CopyPreview,
  InboxJoin,
  InboxProxyAsk,
  Org,
  OrgInvitation,
  OrgMember,
  OrgProxy,
  OrgTeam,
  ProxyRole,
  ReceivedShare,
  RelayedSession,
  Share,
  ShareGrant,
  ShareOffer,
  ShareRequest,
  TeamAccess,
  TeamDevice,
  TeamsApi,
  WindowRequest,
} from '../../core/api/teams.api';
import { DesktopBridge, IncomingConnections, TeamAction } from '../../core/desktop/desktop-bridge';
import { TeamsStore, initials, providerName } from '../../core/stores/teams.store';
import { TimeService } from '../../core/time/time.service';
import { GwCopy } from '../../kit/copy';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { GwTabs } from '../../kit/tabs';
import { ToastService } from '../../kit/toast.service';

/** Where people ask for more members until organizations can subscribe (docs/teams.md §6). */
export const SUPPORT = 'support@gaterook.com';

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
  readonly run: () => Promise<void>;
}

const ACCESS_ENDS: readonly { readonly value: string; readonly label: string; readonly days: number }[] = [
  { value: '7', label: 'In 1 week', days: 7 },
  { value: '30', label: 'In 1 month', days: 30 },
  { value: '90', label: 'In 3 months', days: 90 },
  { value: '365', label: 'In 1 year', days: 365 },
];

/** How long the page keeps looking for the person's answer to their system's question about incoming connections. */
export const INCOMING_WATCH = { everyMs: 3000, times: 40 };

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
    default: return 'It ended';
  }
}

/** Whether `address` looks like an email address: one `@`, something on both sides, a dot in the domain. */
export function looksLikeAddress(address: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address);
}

/** Connection types whose database is a file on this computer: a copy run on another computer finds nothing there. */
const FILE_TYPES: ReadonlySet<string> = new Set(['sqlite', 'duckdb', 'access']);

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

/** The addresses in what a person typed or pasted: separated by spaces, commas or semicolons, once each. */
export function addresses(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const a = raw.trim().replace(/^<|>$/g, '');
    const key = a.toLowerCase();
    if (a.length > 0 && !seen.has(key)) {
      seen.add(key);
      out.push(a);
    }
  }
  return out;
}

/** The part of an address after `@`, lowercased, or `''`. */
export function domainOf(address: string | null | undefined): string {
  const at = address ? address.lastIndexOf('@') : -1;
  return at >= 0 ? address!.slice(at + 1).toLowerCase() : '';
}

/**
 * Teams (docs/teams.md): signing in to GateRook Teams, what waits for the person's decision, the endpoints shared
 * from this computer, the companies and groups the person belongs to and administers, and the account's devices.
 *
 * What gives someone access or widens it (approving a request, accepting a proxy role, loosening a share, sharing
 * more tools) is confirmed in the desktop app: main shows the core's description in the operating system's
 * verification prompt. The page only names the action. What narrows (deny, pause, revoke, make a share stricter)
 * happens here directly.
 */
@Component({
  selector: 'gw-teams-page',
  imports: [RouterLink, GwIcon, GwTabs, GwDialog, GwDialogClose, GwMenu, GwMenuTrigger, GwCopy],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page' },
  templateUrl: './teams.page.html',
})
export class TeamsPage {
  /** Query parameter `org`: the company or group open on the People tab. */
  readonly org = input<string | null>(null);
  /** Query parameter `share`: an endpoint to share right away (from an endpoint's menu). */
  readonly share = input<string | null>(null);

  protected readonly teams = inject(TeamsStore);
  private readonly api = inject(TeamsApi);
  private readonly endpointsApi = inject(EndpointsApi);
  private readonly desktop = inject(DesktopBridge);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly toasts = inject(ToastService);
  protected readonly time = inject(TimeService);

  protected readonly support = SUPPORT;
  protected readonly accessEnds = ACCESS_ENDS;
  protected readonly providerName = providerName;

  private readonly shareDialog = viewChild<GwDialog>('shareDialog');
  private readonly inviteDialog = viewChild<GwDialog>('inviteDialog');
  private readonly orgDialog = viewChild<GwDialog>('orgDialog');
  private readonly teamDialog = viewChild<GwDialog>('teamDialog');
  private readonly confirmDialog = viewChild<GwDialog>('confirmDialog');
  private readonly useDialog = viewChild<GwDialog>('useDialog');
  private readonly copyDialog = viewChild<GwDialog>('copyDialog');

  // What the page shows.
  protected readonly orgs = signal<Org[]>([]);
  protected readonly open = signal<Org | null>(null);
  protected readonly proxies = signal<OrgProxy[]>([]);
  protected readonly shares = signal<Share[]>([]);
  /** What this computer asked for and received from teammates. */
  protected readonly received = signal<ReceivedShare[]>([]);
  protected readonly endpoints = signal<EndpointSummary[]>([]);
  protected readonly devices = signal<TeamDevice[]>([]);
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
  private incomingWatch: ReturnType<typeof setInterval> | null = null;
  /** Counts the accounts this page has shown: what a request of an earlier one answers is dropped. */
  private generation = 0;
  private orgRequest = 0;
  private toolsRequest = 0;
  private shareOrgRequest = 0;

  // The dialogs' fields.
  protected readonly newOrgName = signal('');
  protected readonly newOrgKind = signal<'company' | 'group'>('group');
  protected readonly inviteText = signal('');
  protected readonly inviteRole = signal<'member' | 'admin'>('member');
  protected readonly newTeamName = signal('');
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
   * host of everyone). Null while the Team Service names no roles: the core and the service decide then.
   */
  protected readonly shareAccess = computed<TeamAccess | null>(() => {
    const o = this.shareIn();
    if (!o) return null;
    if (o.role === 'admin' || o.role === 'owner') return 'admin';
    const team = this.shareTeam();
    if (team) return o.teams.find((t) => t.id === team)?.access ?? o.access ?? null;
    const me = this.teams.account()?.id;
    const mine = o.members?.find((m) => m.person.id === me);
    return o.access === 'host' && mine?.hostTeam ? 'client' : (o.access ?? null);
  });
  /**
   * The team the person hosts when they share with the whole organization, which takes an admin or a host of the
   * organization: a team's host shares with its team (docs/teams.md §6). Null otherwise.
   */
  protected readonly shareHostedTeam = computed<string | null>(() => {
    const o = this.shareIn();
    if (!o || o.role === 'admin' || o.role === 'owner' || this.shareTeam() || o.access !== 'host') return null;
    const me = this.teams.account()?.id;
    const hosted = o.members?.find((m) => m.person.id === me)?.hostTeam;
    if (!hosted) return null;
    return o.teams.find((t) => t.id === hosted)?.name ?? 'your team';
  });
  /** The accepted host who serves the chosen team: its own, or one of the whole organization; never the person. */
  protected readonly shareHost = computed<OrgProxy | null>(() => {
    const team = this.shareTeam();
    if (!team) return null;
    const me = this.teams.account()?.id;
    const serving = this.shareProxies().filter((p) => p.state === 'active' && p.roles.includes('serve') && p.account !== me);
    return serving.find((p) => p.team === team) ?? serving.find((p) => p.team === null) ?? null;
  });
  /**
   * A sealed copy for the host when an admin shares with a team that has one, outside production; remote access
   * through this computer otherwise. The person doesn't choose: the roles do (docs/teams.md §6).
   */
  protected readonly shareCopy = computed(() => this.shareAccess() === 'admin' && this.shareHost() !== null && !this.shareProd());
  /** Who runs the calls, in a sentence; `refused` when the person can't share here. */
  protected readonly shareRoute = computed<{ readonly text: string; readonly refused: boolean }>(() => {
    const access = this.shareAccess();
    const team = this.shareTeams().find((t) => t.id === this.shareTeam());
    const host = this.shareHost();
    const endpoint = this.shareEndpoint() || 'the endpoint';
    const hosted = this.shareHostedTeam();
    if (hosted) {
      return { refused: true, text: `A team's host shares with its team: choose ${hosted}. Sharing with the whole organization takes an admin or a host of the organization.` };
    }
    if (access === 'client') {
      return { refused: true, text: 'Clients use what hosts and admins share. An admin can make you a host under People.' };
    }
    if (this.shareCopy() && host && team) {
      return { refused: false, text: `${host.name || host.email} hosts ${team.name}: their GateRook gets a sealed copy of ${endpoint} and serves it to the team's clients.` };
    }
    if (access === 'admin' && team && host && this.shareProd()) {
      return { refused: false, text: `Production is shared through this computer only: ${team.name}'s clients use it here, not through ${host.name || host.email}.` };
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
  /** The chosen endpoint's connections when every one is a database file on this computer, which a copy can't take. */
  protected readonly shareFiles = signal<readonly string[] | null>(null);
  protected readonly toolsError = signal<string | null>(null);
  /** The chosen company or group as the Team Service describes it now: its teams, domains and external rule. */
  protected readonly shareOrgInfo = signal<Org | null>(null);
  /** The person's own answer to "may people outside my organization accept"; null: as the addresses suggest. */
  protected readonly shareOutsideChoice = signal<boolean | null>(null);

  protected readonly myOrgs = computed(() => this.orgs().filter((o) => o.role !== null));
  protected readonly joinable = computed(() => this.orgs().filter((o) => o.role === null));
  protected readonly admin = computed(() => {
    const role = this.open()?.role;
    return role === 'owner' || role === 'admin';
  });
  protected readonly atLimit = computed(() => {
    const o = this.open();
    return !!o && o.memberCount >= o.memberLimit;
  });
  protected readonly canConfirm = computed(() => this.desktop.confirmsTeamActions);
  /** The account whose things the page shows: its id, or null when nobody is signed in. A value, not an object. */
  private readonly shownAccount = computed(() => (this.teams.signedIn() ? (this.teams.account()?.id ?? '') : null));
  protected readonly inbox = computed(() => this.teams.inbox());
  /** Requests the person can approve. */
  protected readonly approvable = computed(() => (this.inbox()?.requests ?? []).filter((r) => !r.problem));
  /** Requests that don't verify or weren't invited: they can only be declined, and come last. */
  protected readonly unapprovable = computed(() => (this.inbox()?.requests ?? []).filter((r) => !!r.problem));
  protected readonly waitingCount = computed(() => this.teams.waiting());
  protected readonly liveShares = computed(() => this.shares().filter((s) => s.state !== 'revoked'));
  protected readonly endedShares = computed(() => this.shares().filter((s) => s.state === 'revoked'));
  /** Shares offered to the person that they can accept. */
  protected readonly offers = computed(() => (this.inbox()?.offers ?? []).filter((o) => !o.problem));
  /** Offers that don't verify, or that this computer can't take: they can only be declined, and come last. */
  protected readonly brokenOffers = computed(() => (this.inbox()?.offers ?? []).filter((o) => !!o.problem));
  protected readonly liveReceived = computed(() => this.received().filter((r) => r.state !== 'revoked' && r.state !== 'expired'));
  protected readonly endedReceived = computed(() => this.received().filter((r) => r.state === 'revoked' || r.state === 'expired'));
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
  /** The system's question about incoming connections is open or answered with no: the page says how to change it. */
  protected readonly incomingNeeded = computed(() => {
    const state = this.incoming()?.state;
    return state === 'not-asked' || state === 'blocked';
  });

  protected readonly shareEnv = computed(() => this.endpoints().find((e) => e.slug === this.shareEndpoint())?.env ?? null);
  protected readonly shareProd = computed(() => this.shareEnv() === 'prod');
  /** The chosen organization: as it was read for this dialog, or as the list has it meanwhile. */
  protected readonly shareIn = computed(() => {
    const info = this.shareOrgInfo();
    return info && info.id === this.shareOrg() ? info : (this.orgs().find((o) => o.id === this.shareOrg()) ?? null);
  });
  protected readonly shareTeams = computed(() => this.shareIn()?.teams ?? []);
  protected readonly offered = computed(() => offer(this.shareRows(), this.sharePreset()));
  protected readonly offeredCount = computed(() => this.offered().filter((r) => r.ceiling !== 'OFF').length);
  /** Shared tools that can change data at all, whatever mode they are in. */
  protected readonly changingCount = computed(() => this.offered().filter((r) => r.ceiling !== 'OFF' && r.changes).length);
  protected readonly shareAddresses = computed(() => addresses(this.sharePeople()));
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
   * Whether people outside the person's own organization may accept this share. Never in production; always for a
   * personal account (nobody else could accept); otherwise the person's choice, pre-set by the addresses.
   */
  protected readonly shareOutside = computed(() => {
    if (this.shareProd()) return false;
    if (this.personal()) return true;
    return this.shareOutsideChoice() ?? this.outside().length > 0;
  });
  protected readonly shareErrors = computed(() => {
    const errors: { endpoint?: string; org?: string; people?: string; tools?: string } = {};
    if (!this.shareEndpoint()) errors.endpoint = 'Choose the endpoint to share.';
    else if (this.shareProd() && this.personal()) errors.endpoint = 'Production endpoints are shared only with people of your own work domain or tenant, and you are signed in with a personal account.';
    if (!this.shareOrg()) errors.org = 'Choose the company or group to share in.';
    else if (this.shareRoute().refused) errors.org = this.shareRoute().text;
    const host = this.shareHost();
    if (this.shareCopy() && host && this.shareAddresses().some((a) => a.toLowerCase() !== host.email.toLowerCase())) {
      errors.people = `The copy goes to ${host.name || host.email} only: the team’s clients use it through their host.`;
    }
    const list = this.shareAddresses();
    const bad = list.find((a) => !looksLikeAddress(a));
    const org = this.shareIn();
    if (list.length === 0) errors.people = 'Enter at least one email address.';
    else if (bad) errors.people = `“${bad}” isn’t an email address.`;
    else if (this.shareOutside() && org?.kind === 'company' && !org.allowExternal) {
      errors.people = `${org.name} doesn’t allow people outside its domains. An admin turns on Allow external members under People, or share with people inside only.`;
    }
    if (this.shareEndpoint()) {
      if (this.toolsLoading()) errors.tools = 'Wait until the endpoint’s tools are loaded.';
      else if (this.toolsError()) errors.tools = 'The endpoint’s tools didn’t load. Choose the endpoint again.';
      else if (this.offeredCount() === 0) errors.tools = this.shareRows().length === 0 ? 'This endpoint has no tools that are on.' : 'Choose at least one tool.';
    }
    return errors;
  });
  protected readonly shareValid = computed(() => Object.keys(this.shareErrors()).length === 0);

  constructor() {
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
        this.orgs.set([]);
        this.open.set(null);
        this.proxies.set([]);
        this.shares.set([]);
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
      // Whenever what waits was read again (every two minutes, and after each decision), who is connected and whose
      // access is open is read with it: the share cards show the present, not the moment the page was opened.
      const inbox = this.teams.inbox();
      untracked(() => {
        if (inbox && this.loaded()) void this.reloadShares().catch(() => undefined);
      });
    });
    effect(() => {
      // What this computer received changed (an approval was taken, a share ended, a session opened or closed).
      const changes = this.teams.receivedChanges();
      untracked(() => {
        if (changes > 0 && this.loaded()) void this.reloadReceived().catch(() => undefined);
      });
    });
    effect(() => {
      const ended = this.teams.confirmationEnded();
      untracked(() => {
        if (ended) void this.afterConfirmation(ended);
      });
    });
    inject(DestroyRef).onDestroy(() => this.stopIncomingWatch());
    effect(() => {
      const id = this.org();
      const list = this.myOrgs();
      untracked(() => {
        const wanted = list.find((o) => o.id === id) ?? list.find((o) => o.id === this.open()?.id) ?? list[0] ?? null;
        if (wanted && wanted.id !== this.open()?.id) void this.openOrg(wanted.id);
        else if (!wanted) this.open.set(null);
      });
    });
    effect(() => {
      const slug = this.share();
      const ready = this.loaded();
      untracked(() => {
        if (slug && ready && this.teams.signedIn()) void this.startShare(slug);
      });
    });
  }

  // ── Loading ──────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Everything the page shows; each part fails by itself. `status`: also who is signed in, so that Reload finds a
   * session that ended meanwhile (the page then shows the sign-in instead of an error it can't act on).
   */
  protected async load(status = true): Promise<void> {
    const generation = this.generation;
    this.problem.set(null);
    if (status) {
      await this.teams.refresh();
      if (generation !== this.generation || !this.teams.signedIn()) return;
    }
    const failed: string[] = [];
    const part = async <T>(read: () => Promise<T>, show: (value: T) => void): Promise<void> => {
      try {
        const value = await read();
        if (generation === this.generation) show(value);
      } catch (e) {
        failed.push(text(e));
      }
    };
    await Promise.all([
      part(() => this.api.orgs(), (v) => this.orgs.set(v)),
      part(() => this.api.shares(), (v) => this.shares.set(v)),
      part(() => this.api.received(), (v) => this.received.set(v)),
      part(() => this.endpointsApi.list(), (v) => this.endpoints.set(v)),
      part(() => this.api.devices(), (v) => this.devices.set(v)),
      part(() => this.api.proxyRoles(), (v) => this.proxyRoles.set(v)),
      part(() => this.api.relays(), (v) => this.relayed.set(v)),
      this.teams.refreshInbox(true),
      this.readIncoming(),
    ]);
    if (generation !== this.generation) return;
    if (failed.length > 0) this.problem.set(failed[0]);
    this.loaded.set(true);
  }

  private async openOrg(id: string): Promise<void> {
    // The organization asked for last is the one shown, whichever answer arrives last.
    const request = ++this.orgRequest;
    const generation = this.generation;
    const current = (): boolean => request === this.orgRequest && generation === this.generation;
    try {
      const org = await this.api.org(id);
      if (!current()) return;
      this.open.set(org);
      let proxies: OrgProxy[] = [];
      try {
        proxies = await this.api.proxies(id);
      } catch {
        // Hosts show as clients until it can be read; the rest of the organization is shown.
      }
      if (current()) this.proxies.set(proxies);
    } catch (e) {
      if (current()) this.problem.set(text(e));
    }
  }

  private async reloadOrgs(): Promise<void> {
    this.orgs.set(await this.api.orgs());
    const id = this.open()?.id;
    if (id && this.myOrgs().some((o) => o.id === id)) await this.openOrg(id);
  }

  private async reloadShares(): Promise<void> {
    const generation = this.generation;
    const shares = await this.api.shares();
    if (generation === this.generation) this.shares.set(shares);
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
      case 'added': return r.connected ? { tone: 'success', text: 'Connected now' } : { tone: 'neutral', text: 'Not connected' };
      case 'expired': return { tone: 'neutral', text: 'Ended' };
      default: return { tone: 'neutral', text: 'Ended' };
    }
  }

  protected readonly endedBecause = endedBecause;

  protected initialsOf(name: string | null, email: string | null): string {
    return initials(name || email || '');
  }

  protected orgName(id: string): string {
    return this.orgs().find((o) => o.id === id)?.name ?? 'an organization';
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
    if (m.role === 'admin' || m.role === 'owner') return 'admin';
    const p = this.proxyOf(m.person.id);
    if (p && p.roles.includes('serve')) return 'host';
    return m.access === 'host' ? 'host' : 'client';
  }

  protected accessLabel(a: TeamAccess | null | undefined): string {
    return a === 'admin' ? 'Admin' : a === 'host' ? 'Host' : 'Client';
  }

  /** What the person is to `o`, as a phrase: "an admin", "a host", "a client". */
  protected accessPhrase(o: Org): string {
    const a: TeamAccess = o.role === 'admin' || o.role === 'owner' ? 'admin' : (o.access ?? 'client');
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
    const serving = this.proxies().filter((p) => p.state !== 'withdrawn' && p.roles.includes('serve'));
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
    if (s.state === 'revoked') return { tone: 'neutral', text: 'Revoked' };
    if (Date.parse(s.expiresAt) <= this.time.minute()) return { tone: 'neutral', text: 'Ended' };
    if (s.state === 'paused') return { tone: 'warning', text: 'Paused' };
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

  protected outsiders(t: OrgTeam, o: Org): OrgMember[] {
    return o.members.filter((m) => !t.members.some((x) => x.person.id === m.person.id));
  }

  protected readonly notWithdrawn = (p: OrgProxy): boolean => p.state !== 'withdrawn';

  protected proxyOf(account: string): OrgProxy | null {
    return this.proxies().find((p) => p.account === account && p.state !== 'withdrawn') ?? null;
  }

  // ── Tabs ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Mirrors the selected tab in the URL's fragment, so a link opens it (`/teams#people`). */
  protected onTab(tab: string): void {
    void this.router.navigate([], { relativeTo: this.route, fragment: tab.replace(/^teams-tab-/, ''), queryParamsHandling: 'preserve', replaceUrl: true });
  }

  protected pickOrg(id: string): void {
    void this.router.navigate([], { relativeTo: this.route, queryParams: { org: id }, queryParamsHandling: 'merge', fragment: 'people', replaceUrl: true });
  }

  // ── What waits ───────────────────────────────────────────────────────────────────────────────────────────────

  protected approve(r: ShareRequest): Promise<void> {
    const copy = this.shares().find((s) => s.id === r.share)?.mode === 'copy';
    return this.confirmed({ kind: 'approve-request', share: r.share, request: r.id }, async () => {
      this.toasts.show({ tone: 'success', title: `${r.email ?? 'They'} can use “${r.title}”`, body: copy
        ? 'A sealed copy goes to their GateRook and runs there. Revoking their access under Shared deletes it there.'
        : 'Their calls run through this computer. Revoke their access at any time under Shared.' });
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

  protected join(i: OrgInvitation): Promise<void> {
    return this.act('invitation', async () => {
      const org = await this.api.acceptInvitation(i.id);
      await Promise.all([this.reloadOrgs(), this.teams.refreshInbox(true)]);
      this.toasts.show({ tone: 'success', title: `You joined ${org.name}` });
      this.pickOrg(org.id);
    });
  }

  protected decline(i: OrgInvitation): Promise<void> {
    return this.act('invitation', async () => {
      await this.api.declineInvitation(i.id);
      await this.teams.refreshInbox(true);
    });
  }

  protected decideJoin(j: InboxJoin, approve: boolean): Promise<void> {
    return this.act('join', async () => {
      await this.api.decide(j.id, approve);
      await Promise.all([this.reloadOrgs(), this.teams.refreshInbox(true)]);
    });
  }

  protected acceptProxy(p: InboxProxyAsk): Promise<void> {
    return this.confirmed({ kind: 'accept-proxy', org: p.org }, async () => {
      this.toasts.show({ tone: 'success', title: `This computer is a proxy of ${p.orgName}`, body: 'Stop at any time under Account.' });
      // People says "accepted" at once: the organization's hosts are read again with the roles.
      const [roles] = await Promise.all([this.api.proxyRoles(), this.reloadOrgs()]);
      this.proxyRoles.set(roles);
    });
  }

  protected declineProxy(p: InboxProxyAsk): Promise<void> {
    const me = this.teams.account()?.id;
    if (!me) return Promise.resolve();
    return this.act('proxy', async () => {
      await this.api.withdrawProxy(p.org, me);
      await this.teams.refreshInbox(true);
    });
  }

  // ── Shared with me ───────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Accepts an offer: the person confirms who they are in the browser, then this computer asks the host. Nothing is
   * given by it: the host still approves.
   */
  protected async accept(o: ShareOffer): Promise<void> {
    if (this.busy() || this.teams.confirmation()) return;
    this.busy.set('offer');
    this.problem.set(null);
    try {
      const flow = await this.api.acceptOffer(o);
      await this.teams.confirmInBrowser(flow, { title: o.title, host: this.hostOf(o) });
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
      this.toasts.show({ tone: 'success', title: `You asked to use “${about.title}”`, body: `${about.host} approves it on their computer. Until then it waits under Shared with me.` });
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
    const where = r.mode === 'copy'
      ? (r.copy?.endpoint ? ` Endpoint ${r.copy.endpoint}, its connections and their credentials are deleted from this computer.` : ' The copy is deleted from this computer.')
      : r.endpoints.length === 0 ? '' : ` Its tools leave ${r.endpoints.length === 1 ? 'endpoint ' + r.endpoints[0] : 'your endpoints ' + r.endpoints.join(', ')}.`;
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
    this.busy.set('reconfirm');
    try {
      const flow = await this.api.reconfirm();
      this.reconfirming = flow.id;
      await this.teams.confirmInBrowser(flow, null);
    } catch (e) {
      this.toasts.show({ tone: 'danger', title: 'Not confirmed', body: text(e) });
    } finally {
      this.busy.set(null);
    }
  }

  // ── Incoming connections ─────────────────────────────────────────────────────────────────────────────────────

  private async readIncoming(): Promise<void> {
    try {
      this.incoming.set(await this.desktop.incomingConnections());
    } catch {
      // A desktop that doesn't say: the page shows nothing about it.
      this.incoming.set(null);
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
      if (answer.state !== 'allowed') {
        this.incomingNote.set(answer.settings
          ? `Your firewall settings are open. Allow incoming connections for ${answer.program ?? 'GateRook Helper'} there.`
          : answer.asked
            ? 'If your system has a question about GateRook, it is asking now. Choose Allow in its window.'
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
      void this.desktop.incomingConnections().then((now) => {
        if (now) this.incoming.set(now);
        if (now?.state === 'allowed') this.incomingNote.set(null);
        if (--left <= 0 || now?.state === 'allowed') this.stopIncomingWatch();
      }, () => this.stopIncomingWatch());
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
  protected async startShare(slug: string | null = null, opener?: HTMLElement | null): Promise<void> {
    try {
      this.endpoints.set(await this.endpointsApi.list());
    } catch {
      // The list the page has stands.
    }
    const orgs = this.myOrgs();
    this.dialogError.set(null);
    this.shareTried.set(false);
    this.sharePeople.set('');
    this.sharePeopleTyped.set(false);
    this.sharePreset.set('read');
    this.shareApprovals.set('host');
    this.shareTitle.set('');
    void this.pickShareOrg(orgs.find((o) => o.id === this.open()?.id)?.id ?? orgs[0]?.id ?? '');
    const endpoints = this.endpoints();
    const chosen = endpoints.find((e) => e.slug === slug)?.slug ?? (endpoints.length === 1 ? endpoints[0].slug : '');
    this.shareRows.set([]);
    this.shareEndpoint.set('');
    void this.pickEndpoint(chosen);
    this.shareDialog()?.open(opener);
    if (slug) void this.router.navigate([], { relativeTo: this.route, queryParams: { share: null }, queryParamsHandling: 'merge', replaceUrl: true });
  }

  /**
   * The company or group to share in: its teams, its domains and whether it lets external people in are read now,
   * since the list of organizations doesn't carry all of them.
   */
  protected async pickShareOrg(id: string): Promise<void> {
    const request = ++this.shareOrgRequest;
    this.shareOrg.set(id);
    this.shareTeam.set('');
    if (!this.sharePeopleTyped()) this.sharePeople.set('');
    this.shareOutsideChoice.set(null);
    this.shareOrgInfo.set(null);
    this.shareProxies.set([]);
    if (!id) return;
    try {
      const org = await this.api.org(id);
      if (request === this.shareOrgRequest) this.shareOrgInfo.set(org);
    } catch {
      // What the list says about it stands; the core checks the share anyway.
    }
    try {
      const proxies = await this.api.proxies(id);
      if (request === this.shareOrgRequest) this.shareProxies.set(proxies);
    } catch {
      // Without its hosts the team is served by this computer; the core checks the share anyway.
    }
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
    const me = this.teams.account()?.id;
    // A host shares a copy's endpoint with its team's clients, not back to the person the copy came from.
    const source = this.received().find((r) => r.mode === 'copy' && r.copy?.endpoint === this.shareEndpoint())?.host ?? null;
    const people = this.shareCopy() && host ? [host.email]
      : team.members.filter((m) => m.person.id !== me && (!source || m.person.email !== source)).map((m) => m.person.email);
    return people.filter((a) => !!a).join(', ');
  });

  protected async pickEndpoint(slug: string): Promise<void> {
    // The endpoint chosen last is the one whose tools show, whichever answer arrives last.
    const request = ++this.toolsRequest;
    this.shareEndpoint.set(slug);
    this.shareRows.set([]);
    this.shareFiles.set(null);
    this.toolsError.set(null);
    if (slug) void this.readFiles(slug, request);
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

  /** Whether every connection of `slug` is a database file on this computer; a failed read warns of nothing. */
  private async readFiles(slug: string, request: number): Promise<void> {
    try {
      const d = await this.endpointsApi.get(slug);
      const files = d.connections.filter((c) => FILE_TYPES.has(c.type));
      if (request === this.toolsRequest) this.shareFiles.set(files.length > 0 && files.length === d.connections.length ? files.map((c) => c.name) : null);
    } catch {
      // Nothing to warn of: the share works the same.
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
    this.shareRows.update((rows) => rows.map((r) => (r.connection === row.connection && r.tool === row.tool ? { ...r, ceiling } : r)));
  }

  protected async createShare(event: Event): Promise<void> {
    event.preventDefault();
    this.shareTried.set(true);
    if (!this.shareValid() || this.busy()) return;
    // One answer for everyone named: whether people outside the person's own organization may accept. The core
    // sorts each person by what their identity provider says when they ask, and the prompt says who is external.
    const external = this.shareOutside();
    const invitees = this.shareAddresses().map((address) => ({ address, external }));
    const tools = this.offered().filter((r) => r.ceiling !== 'OFF').map((r) => ({ connection: r.connection, tool: r.tool, ceiling: r.ceiling }));
    const days = ACCESS_ENDS.find((e) => e.value === this.shareEnds())?.days ?? 90;
    const title = this.shareTitle().trim() || this.shareEndpoint();
    this.dialogError.set(null);
    this.busy.set('share');
    try {
      await this.api.createShare({
        endpoint: this.shareEndpoint(), org: this.shareOrg(), team: this.shareTeam() || null, title,
        mode: this.shareCopy() ? 'copy' : 'remote', invitees, tools,
        access: this.shareAsk() && !this.shareCopy() ? 'ask' : 'anytime', updates: this.shareAuto() && !this.shareProd() ? 'auto' : 'confirm',
        approvals: this.shareCopy() ? 'host' : this.shareApprovals(), expiresAt: new Date(this.time.now() + days * 86_400_000).toISOString(),
      });
      this.shareDialog()?.element.close();
      this.toasts.show({ tone: 'success', title: `“${title}” is shared`, body: `${invitees.length === 1 ? invitees[0].address + ' gets' : 'The people you invited get'} an email. When they ask from their GateRook, you approve them here.` });
      await this.reloadShares();
    } catch (e) {
      this.dialogError.set(text(e));
    } finally {
      this.busy.set(null);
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

  protected startOrg(opener?: HTMLElement | null): void {
    this.dialogError.set(null);
    this.newOrgName.set('');
    this.newOrgKind.set(this.teams.account()?.organization ? 'company' : 'group');
    this.orgDialog()?.open(opener);
  }

  protected async createOrg(event: Event): Promise<void> {
    event.preventDefault();
    const name = this.newOrgName().trim();
    if (!name || this.busy()) return;
    await this.inDialog(this.orgDialog(), 'org', async () => {
      const org = await this.api.createOrg(name, this.newOrgKind());
      await this.reloadOrgs();
      this.toasts.show({ tone: 'success', title: `${org.name} is ready`, body: 'Invite people, then share an endpoint with them.' });
      this.pickOrg(org.id);
    });
  }

  protected askToJoin(o: Org): Promise<void> {
    return this.act('join', async () => {
      await this.api.askToJoin(o.id);
      this.toasts.show({ tone: 'success', title: `You asked to join ${o.name}`, body: 'Its admins decide.' });
    });
  }

  protected startInvite(opener?: HTMLElement | null): void {
    this.dialogError.set(null);
    this.inviteText.set('');
    this.inviteRole.set('member');
    this.inviteDialog()?.open(opener);
  }

  protected async invite(event: Event): Promise<void> {
    event.preventDefault();
    const o = this.open();
    const list = addresses(this.inviteText());
    if (!o || list.length === 0 || this.busy()) return;
    await this.inDialog(this.inviteDialog(), 'invite', async () => {
      await this.api.invite(o.id, list, this.inviteRole());
      await this.reloadOrgs();
      this.toasts.show({ tone: 'success', title: list.length === 1 ? `Invited ${list[0]}` : `Invited ${list.length} people`, body: 'They join from their GateRook after signing in.' });
    });
  }

  /**
   * Makes a member an admin, a host or a client. A host is asked by a designation they accept on the computer that
   * should hold the credentials (roles `relay` and `serve`); a client holds no role.
   */
  protected async setAccess(m: OrgMember, to: string, select: HTMLSelectElement): Promise<void> {
    const o = this.open();
    if (!o) return;
    const from = this.accessOf(m);
    try {
      if (to === from) return;
      await this.act('member', async () => {
        const p = this.proxyOf(m.person.id);
        if (to === 'admin') {
          await this.api.setRole(o.id, m.person.id, 'admin');
        } else {
          if (from === 'admin') await this.api.setRole(o.id, m.person.id, 'member');
          // A host of the whole organization; a team's host is chosen in that team's row.
          if (to === 'host' && !(p && p.roles.includes('serve'))) await this.api.designate(o.id, m.person.id, ['relay', 'serve'], null);
          if (to === 'client' && p) await this.api.withdrawProxy(o.id, m.person.id);
        }
        await this.reloadOrgs();
        if (to === 'host') {
          this.toasts.show({ tone: 'success', title: `Asked ${m.person.name || m.person.email} to host`, body: 'They accept on the computer that should hold the credentials. Until then they are a client.' });
        }
      });
    } finally {
      // The select shows what the member is, whatever became of the change.
      const now = this.open()?.members.find((x) => x.person.id === m.person.id) ?? m;
      select.value = this.accessOf(now);
    }
  }

  protected askRemoveMember(m: OrgMember, opener: Event): void {
    const o = this.open();
    if (!o) return;
    const who = m.person.name || m.person.email;
    this.ask(opener, {
      tone: 'danger', icon: 'user-x', title: `Remove ${who} from ${o.name}?`,
      description: `${who} leaves ${o.name} and its teams. Access you gave them to shared endpoints ends when their GateRook next connects; revoke it under Shared to end it now.`,
      action: `Remove ${who}`,
      run: async () => {
        await this.api.removeMember(o.id, m.person.id);
        await this.reloadOrgs();
      },
    });
  }

  protected async setExternal(o: Org, allow: boolean, input: HTMLInputElement): Promise<void> {
    try {
      await this.act('org', async () => this.open.set(await this.api.setExternal(o, allow)));
    } finally {
      // The switch shows what the organization allows, also when the change was refused or never started.
      input.checked = this.open()?.allowExternal ?? o.allowExternal;
    }
  }

  protected bindSource(o: Org): Promise<void> {
    return this.act('org', async () => {
      await this.api.bindSource(o.id);
      await this.reloadOrgs();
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

  protected addToTeam(t: OrgTeam, account: string): Promise<void> {
    const o = this.open();
    if (!o || !account) return Promise.resolve();
    return this.act('team', async () => {
      await this.api.setTeamMember(o.id, t.id, account, 'member');
      await this.reloadOrgs();
    });
  }

  protected removeFromTeam(t: OrgTeam, account: string): Promise<void> {
    const o = this.open();
    if (!o) return Promise.resolve();
    return this.act('team', async () => {
      await this.api.removeTeamMember(o.id, t.id, account);
      await this.reloadOrgs();
    });
  }

  protected askDeleteTeam(t: OrgTeam, opener: Event): void {
    const o = this.open();
    if (!o) return;
    this.ask(opener, {
      tone: 'danger', icon: 'trash-2', title: `Delete team ${t.name}?`,
      description: `Its ${this.people(t.members.length)} stay in ${o.name}. Shares made for this team stop reaching new people.`,
      action: `Delete team ${t.name}`,
      run: async () => {
        await this.api.deleteTeam(o.id, t.id);
        await this.reloadOrgs();
      },
    });
  }

  /** Asks a member of team `t` to host it: they accept on the computer that should hold the credentials. */
  protected chooseHost(t: OrgTeam, account: string): Promise<void> {
    const o = this.open();
    if (!o) return Promise.resolve();
    return this.act('proxy', async () => {
      await this.api.designate(o.id, account, ['relay', 'serve'], t.id);
      this.proxies.set(await this.api.proxies(o.id));
      const m = t.members.find((x) => x.person.id === account);
      this.toasts.show({ tone: 'success', title: `Asked ${m?.person.name || m?.person.email || 'them'} to host ${t.name}`, body: 'They accept on the computer that should hold the credentials. Until then the team works through this computer.' });
    });
  }

  protected withdrawProxy(p: OrgProxy): Promise<void> {
    const o = this.open();
    if (!o) return Promise.resolve();
    return this.act('proxy', async () => {
      await this.api.withdrawProxy(o.id, p.account);
      this.proxies.set(await this.api.proxies(o.id));
    });
  }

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

  protected askDeleteOrg(o: Org, opener: Event): void {
    this.ask(opener, {
      tone: 'danger', icon: 'trash-2', title: `Delete ${o.name}?`,
      description: `${o.name}, its teams and its ${this.people(o.memberCount)} are removed for everyone, and everything shared in it ends. This can’t be undone.`,
      action: `Delete ${o.name}`,
      run: async () => {
        await this.api.deleteOrg(o.id);
        await Promise.all([this.reloadOrgs(), this.reloadShares()]);
      },
    });
  }

  // ── Account ──────────────────────────────────────────────────────────────────────────────────────────────────

  protected stopProxy(r: ProxyRole): Promise<void> {
    return this.act('proxy', async () => {
      await this.api.stopProxy(r.org);
      this.proxyRoles.set(await this.api.proxyRoles());
      this.relayed.set(await this.api.relays());
    });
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

  /** Runs a dialog's action: its problem shows in the dialog, and the dialog closes when it worked. */
  private async inDialog(dialog: GwDialog | undefined, what: string, action: () => Promise<void>): Promise<void> {
    this.busy.set(what);
    this.dialogError.set(null);
    try {
      await action();
      dialog?.element.close();
    } catch (e) {
      // A dialog the person closed meanwhile can't show why it failed: the page does.
      if (dialog && !dialog.element.open) this.problem.set(text(e));
      else this.dialogError.set(text(e));
    } finally {
      this.busy.set(null);
    }
  }

  /**
   * A team action the person confirms in the desktop's prompt; `then` runs when it happened. Saying no in the prompt
   * is their answer, not a problem. When it fails, what is shared is read again: an action the core didn't answer
   * for in time may have happened all the same.
   */
  private async confirmed(action: TeamAction, then: () => Promise<void>): Promise<void> {
    if (this.prompting()) return;
    this.prompting.set(true);
    this.problem.set(null);
    try {
      if (await this.desktop.teamAction(action)) await then();
    } catch (e) {
      this.problem.set(text(e));
      try {
        await this.reloadShares();
      } catch {
        // The problem above stands; Reload reads everything again.
      }
    } finally {
      this.prompting.set(false);
      void this.teams.refreshInbox(true);
    }
  }

  private ask(opener: Event, confirmation: Confirmation): void {
    this.dialogError.set(null);
    this.confirming.set(confirmation);
    const from = opener.currentTarget instanceof HTMLElement ? opener.currentTarget : null;
    this.confirmDialog()?.open(from);
  }

  protected async runConfirmation(): Promise<void> {
    const c = this.confirming();
    if (!c || this.busy()) return;
    await this.inDialog(this.confirmDialog(), 'dialog', c.run);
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

function text(e: unknown): string {
  return isApiError(e) ? (e.detail || e.title) : e instanceof Error ? e.message : String(e);
}
