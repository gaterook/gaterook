import { TeamsStore } from '../../core/stores/teams.store';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { vi } from 'vitest';
import { ActivityApi } from '../../core/api/activity.api';
import { ApiError } from '../../core/api/api-error';
import { EndpointsApi } from '../../core/api/endpoints.api';
import {
  CopyPreview, DirectoryShare, FirstContact, MailDomains, ManagedShare, NewShare, Org, OrgComputer, OrgHistoryEntry, OrgKey, OrgMember, OrgPerson, OrgPolicy, OrgProposal, OrgProxy, OrgSource, OrgTrustedDomains, PeerPath, ProxyRole, ReceivedShare, Share, ShareInvitation, ShareOffer, ShareRoleRequest,
  TeamDevice, TeamInbox, TeamSignIn, TeamsApi, TeamsStatus, ShareToolChange, ShareToolChoice, TransferPlan,
} from '../../core/api/teams.api';
import { DesktopBridge, IncomingAnswer, IncomingConnections, TeamAction, TeamActionResult } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { CoreStore } from '../../core/stores/core.store';
import { absoluteTime, isoLocal, relativeTime, shortDate } from '../../core/time/time-format';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import {
  INCOMING_WATCH, Offerable, TeamsPage, addedTitle, addresses, ceilingAllowed, domainOf, endedBecause, groupsToCheck, listOf, looksLikeRecoveryCode, offer, recoveryCodeIn, removedBody,
  rememberedJoins, validPrefix, writtenRecoveryCode,
} from './teams.page';

/**
 * The Teams page against a fake core and desktop: what it shows signed out and signed in, that giving access is
 * always the desktop's confirmed action named by ids only, that making a share stricter never needs it, and that an
 * organization is shown as its signed history: its key, its admins and their computers, what waits for signatures,
 * and what this computer may sign.
 */

const NOW = Date.parse('2026-10-22T12:30:00Z');
const DAY = 86_400_000;
const SHARE = 'sh_AAAAAAAAAAAAAAAAAAAAAA';
/** Ids in the shapes the core gives them: an organization, a team, a member's digest and a computer. */
const ACME = `og${'acme'.padEnd(23, 'a')}`;
const PARTNER = `og${'partner'.padEnd(23, 'b')}`;
const PLATFORM = `tm_${'Platform'.padEnd(22, 'A')}`;
const member = (name: string): string => name.padEnd(43, '0');
const computer = (name: string): string => `c-${name}`.padEnd(43, '0');
const MBP = computer('alex-mbp');
const MAC_MINI = computer('alex-mini');
const PRIYA_AIR = computer('priya-air');
const SAM_PAD = computer('sam-pad');
const CODE = 'AAAQE AYEAU DAOCA JBIFQ YDIOB 4';

const me: OrgPerson = { id: member('alex'), name: 'Alex Morgan', email: 'alex@acme.example', organization: 'acme.example', provider: 'google' };
const priya: OrgPerson = { id: member('priya'), name: 'Priya Nair', email: 'priya@acme.example', organization: 'acme.example', provider: 'google' };
const jonas: OrgPerson = { id: member('jonas'), name: 'Jonas Weber', email: 'jonas@acme.example', organization: 'acme.example', provider: 'google' };
const sam: OrgPerson = { id: member('sam'), name: 'Sam Lee', email: 'sam@acme.example', organization: 'acme.example', provider: 'google' };

function status(signedIn = true): TeamsStatus {
  return {
    providers: ['google', 'entra'],
    account: signedIn ? { id: 'ac_alex', provider: 'google', email: me.email, name: me.name, organization: 'acme.example', state: 'signed-in', signedInAt: '2026-10-13T08:00:00Z', revalidateBy: null } : null,
    device: signedIn ? { id: MBP, accountLabel: me.email, provider: 'google' } : null,
  };
}

/** Acme's key as this computer verified it two minutes ago: one admin, who signs from this computer. */
function key(over: Partial<OrgKey> = {}): OrgKey {
  return {
    companyCode: '50750 14280 89027 83828 25284', threshold: 1, recovery: true, creatorMember: me.id,
    admins: [{ device: MBP, member: me.id, address: me.email, thisComputer: true }],
    verifiedAt: '2026-10-22T12:28:00Z', problem: null, signsHere: true, namedHere: true, ...over,
  };
}

function person(p: OrgPerson, role: 'admin' | 'member' = 'member', over: Partial<OrgMember> = {}): OrgMember {
  return { person: p, role, external: false, state: 'active', access: role === 'admin' ? 'admin' : 'client', hostTeam: null, ...over };
}

function org(over: Partial<Org> = {}): Org {
  return {
    id: ACME, kind: 'company', name: 'Acme', role: 'admin', access: 'admin', allowExternal: true, version: '7',
    sources: [{ id: 'google:acme.example', provider: 'google', domain: 'acme.example', tenant: null }],
    members: [person(me, 'admin')], teams: [], memberLimit: 5, memberCount: 1, followed: true, key: key(), invitations: [], admissionHosts: 'none', hostApproval: 'owner', ...over,
  };
}

/** Acme's policy as the core answers it: GateRook's defaults, at the history's first version. */
function policy(): OrgPolicy {
  const env = <T,>(dev: T, stage: T, prod: T) => ({ dev, stage, prod });
  return {
    sharing: { enabled: true, external: env('allowed', 'allowed', 'allowed') },
    hosting: { approval: 'owner' },
    modes: { remote: env('allowed', 'allowed', 'allowed'), copy: env('allowed', 'allowed', 'not-allowed') },
    remote: { access: env('anytime', 'anytime', 'ask'), limits: { callsPerMinute: 60, concurrent: 4, bytesPerHour: 67_108_864 } },
    lease: { days: { dev: { default: 7, max: 30 }, stage: { default: 7, max: 30 }, prod: { default: 1, max: 3 } } },
    verification: { code: env('never', 'never', 'new-devices') },
    reconfirm: { days: env(30, 30, 7) },
    copy: { requireProtection: true }, recipient: { showSettings: false }, transport: { relay: 'auto' },
    invite: { members: true }, join: { auto: false },
    share: { maxDays: env(365, 365, 90) },
    updates: { widen: env('auto', 'auto', 'confirm') },
    proxies: { relay: 'allowed', serve: env('allowed', 'allowed', 'not-allowed') },
    version: 1,
  };
}

/** Acme with a team, Platform, whose host Priya accepted; Jonas is a client there; the person is an admin. */
function rolesWorld(): void {
  world.orgs = [org({
    memberCount: 3,
    members: [person(me, 'admin'), person(priya, 'member', { access: 'host', hostTeam: PLATFORM }), person(jonas)],
    teams: [{ id: PLATFORM, org: ACME, name: 'Platform', role: 'member', access: 'admin',
      members: [{ person: me, role: 'member' }, { person: priya, role: 'member', access: 'host' }, { person: jonas, role: 'member', access: 'client' }] }],
  })];
  world.proxies = [{ account: priya.id, name: priya.email, email: priya.email, device: PRIYA_AIR, roles: ['relay', 'serve'], team: PLATFORM, state: 'active', online: true, until: null }];
}

/** A member's role menu: its trigger names the role, "Role of Sam Lee: Client". */
function roleTrigger(root: HTMLElement, who: string): HTMLButtonElement | null {
  return root.querySelector<HTMLButtonElement>(`button[aria-haspopup="menu"][aria-label^="Role of ${who}: "]`);
}

/** The role a member's role menu shows: `admin`, `host` or `client`. */
function roleShown(root: HTMLElement, who: string): string | undefined {
  return roleTrigger(root, who)?.getAttribute('aria-label')?.split(': ').at(-1)?.toLowerCase();
}

/** One role of a member's role menu. */
function roleItem(root: HTMLElement, who: string, role: string): HTMLButtonElement {
  const menu = root.querySelector<HTMLElement>(`[role="menu"][aria-label="Role of ${who}"]`);
  const item = Array.from(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])
    .find((i) => (i.textContent ?? '').trim().toLowerCase().startsWith(role));
  if (!item) throw new Error(`No role ${role} for ${who}`);
  return item;
}

/** Chooses a role in a member's role menu, as a person does: the trigger, then the role. */
function chooseRole(root: HTMLElement, who: string, role: 'admin' | 'host' | 'client'): void {
  const trigger = roleTrigger(root, who);
  if (!trigger) throw new Error(`No role menu for ${who}`);
  trigger.click();
  roleItem(root, who, role).click();
}

/** Whether any button of `root` offers to share an endpoint. */
function offersSharing(root: HTMLElement): boolean {
  return Array.from(root.querySelectorAll('button')).some((b) => (b.textContent ?? '').replace(/\s+/g, ' ').trim().startsWith('Share an endpoint'));
}

function choose(root: HTMLElement, selector: string, value: string): void {
  const select = root.querySelector<HTMLSelectElement>(selector)!;
  const picker = select.closest('gw-share-audience-select');
  if (picker) {
    select.click();
    const option = Array.from(picker.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(o => o.dataset['value'] === value);
    if (!option) throw new Error('No picker option ' + value);
    option.click();
    return;
  }
  select.value = value;
  select.dispatchEvent(new Event('change'));
}

function type(root: HTMLElement, selector: string, value: string): void {
  const field = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  field.value = value;
  field.dispatchEvent(new Event('input'));
}

function submit(dialog: HTMLElement): void {
  dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
}

async function reviewShare(dialog: HTMLElement): Promise<void> {
  button(dialog, 'Continue').click();
  await settle();
}

async function finishShare(dialog: HTMLElement): Promise<void> {
  if (dialog.querySelector('#tm-share-desc')?.textContent?.includes('Step 1 of 2')) await reviewShare(dialog);
  if (dialog.querySelector('#tm-share-desc')?.textContent?.includes('Step 2 of 2')) {
    submit(dialog);
    await settle();
  }
}

function share(over: Partial<Share> = {}): Share {
  return {
    id: SHARE, org: ACME, team: null, endpointId: 'ep_1', endpoint: 'dev', mode: 'remote', env: 'dev', title: 'Dev databases',
    access: 'anytime', updates: 'confirm', approvals: 'host', state: 'active', expiresAt: '2027-01-10T00:00:00Z', version: 1, grants: [], newTools: [],
    tools: 1, bypass: 0, ...over,
  };
}

function inbox(over: Partial<TeamInbox> = {}): TeamInbox {
  return { requests: [], windows: [], invitations: [], proxies: [], proposals: [], count: 0, complete: true, ...over };
}

const request = {
  id: 'req_abc123def456', share: SHARE, title: 'Dev databases', name: 'Sam Lee', email: 'sam@acme.example', organization: 'acme.example', provider: 'google',
  external: false, newDevice: true, device: 'dev_sam', securityCode: '48213 90577 12064 33918 70452 61130 08845 97261 35508 12974', state: 'pending', problem: null,
};

/** The core's events as the page's stores hear them; a test emits what the core would. */
class FakeEvents {
  private readonly handlers = new Map<string, ((data: unknown) => void)[]>();

  on(type: string, handler: (data: unknown) => void): () => void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
    return () => undefined;
  }

  emit(type: string, data: unknown = {}): void {
    for (const h of this.handlers.get(type) ?? []) h(data);
  }
}

const OFFER: ShareOffer = {
  invitation: 'inv_stage00000000000000001', share: 'sh_BBBBBBBBBBBBBBBBBBBBBB', title: 'Stage analytics', env: 'stage', host: 'priya@acme.example',
  hostName: 'Priya Nair', external: false, device: 'dev_priya', offer: 'offer-hash', certificate: 'cert-hash', securityCode: '11111 22222 33333', access: 'anytime',
  approvals: 'host', expiresAt: '2027-01-10T00:00:00Z', problem: null,
};

function receivedShare(over: Partial<ReceivedShare> = {}): ReceivedShare {
  return {
    id: 'gr_stage00000000000000001', grant: 'gr_stage00000000000000001', title: 'Stage analytics', env: 'stage', host: 'priya@acme.example',
    hostName: 'Priya Nair', external: false, state: 'ready', reason: null, securityCode: '11111 22222 33333', approvals: 'host', access: 'anytime',
    expiresAt: '2027-01-10T00:00:00Z', at: '2026-10-22T12:00:00Z', endedAt: null, connection: null, endpoints: [], connected: false, ...over,
  };
}

const COPY_PREVIEW: CopyPreview = {
  version: 1, hash: 'pkg-hash-1',
  endpoint: { slug: 'stage-share', description: null, access: 'standard' }, suggestedSlug: 'stage-share',
  connections: [{ id: 'stage-db', name: 'stage-db', type: 'postgres', env: 'stage', secretCount: 1, templateCount: 0, supported: true,
    reach: 'private-network', needsSetup: false, tools: [{ toolKey: 'sql_query', mode: 'READ_ONLY' }, { toolKey: 'sql_execute', mode: 'APPROVAL' }, { toolKey: 'sql_drop', mode: 'OFF' }],
    warnings: [] }],
  warnings: ['Import enables the new endpoint and complete connections.'],
};

/** Who runs Partner Co, as somebody invited to it is shown before they join. */
const CONTACT: FirstContact = {
  org: PARTNER, kind: 'company', name: 'Partner Co', companyCode: '31904 77215 06638 59120 44873', genesis: 'G'.repeat(43), threshold: 1, recovery: true,
  admins: [
    { address: 'jonas@partner.example', organization: 'partner.example', computers: 1, verified: true },
    { address: 'lena@partner.example', organization: 'partner.example', computers: 2, verified: false },
  ],
};

let calls: string[];
let actions: TeamAction[];
let created: NewShare[];
let events: FakeEvents;
let lastIncomingAt: string | null;
let paths: PeerPath[];
let world: {
  status: TeamsStatus; shares: Share[]; inbox: TeamInbox; orgs: Org[]; received: ReceivedShare[]; flows: Record<string, TeamSignIn>;
  incoming: IncomingConnections | null; allow: () => Promise<IncomingAnswer>; proxies: OrgProxy[];
  /** What `GET /api/orgs/{org}` answers for an organization that isn't in the list: one the person was invited to. */
  invitedTo: Org[];
  history: OrgHistoryEntry[]; proposals: OrgProposal[]; computers: Record<string, OrgComputer[]>; contact: FirstContact; devices: TeamDevice[]; roles: ProxyRole[];
  endpoints: { slug: string; env: string }[]; connections: Record<string, { name: string; type: string }[]>;
  /** What the core answers for a copy's transfer plan; none: everything goes as it is. */
  transfers?: TransferPlan;
  /** The invitations of the shares offered from here that wait for their people. */
  shareInvitations: ShareInvitation[];
  directory?: (org: string) => Promise<DirectoryShare[]>;
  managed?: ManagedShare[];
  /** What `GET /api/teams/mail-domains` answers; null for a core that has no such list. */
  mailDomains: MailDomains | null;
  shareRoles?: ShareRoleRequest[];
  /** The open organization's policy, and every policy the page set from its own route. */
  policy: OrgPolicy; policiesSet: OrgPolicy[];
  /** The company's trusted-domain field as the core answers it. */
  domains: OrgTrustedDomains;
};
let desktop: { teamActionResult?: (a: TeamAction) => Promise<TeamActionResult>; confirmsTeamActions: boolean; shareAudienceChanges?: boolean; multiTeamInvitations?: boolean; openTeamSignIn: (id: string) => Promise<void>;
  onIncomingChanged: (cb: () => void) => () => void; incomingConnections: () => Promise<IncomingConnections | null>; allowIncomingConnections: () => Promise<IncomingAnswer> };
/** What the desktop answers once the person saw its prompt: the action ran (with the core's answer), or they said no. */
let confirm: (a: TeamAction) => Promise<TeamActionResult>;
const DONE: TeamActionResult = { done: true, answer: null };
let tools: unknown[];
const now = signal(NOW);

const fakeTime: Partial<TimeService> = {
  now,
  minute: now,
  relative: (at) => (at ? relativeTime(at, now()) : ''),
  absolute: (at, withSeconds = true) => (at ? absoluteTime(at, withSeconds) : ''),
  iso: (at) => (at ? isoLocal(at) : ''),
  date: (at, year = false) => (at ? shortDate(at, now(), year) : ''),
  clock: () => '14:30',
};

function configure(): void {
  lastIncomingAt = null;
  paths = [];
  calls = [];
  actions = [];
  created = [];
  world = {
    status: status(), shares: [share()], inbox: inbox(), orgs: [org()], received: [], flows: {}, incoming: null,
    allow: () => Promise.resolve({ state: 'not-asked', system: 'macos', asked: true, settings: false }), proxies: [],
    invitedTo: [], history: [], proposals: [], computers: {}, contact: CONTACT, roles: [],
    devices: [{ id: MBP, name: 'Alex’s MacBook Pro', platform: 'macOS 26', appVersion: '2.1.0', state: 'active', createdAt: null, lastSeenAt: '2026-10-22T12:29:00Z', current: true, signsIn: [], admin: [] }],
    endpoints: [{ slug: 'dev', env: 'dev' }, { slug: 'incident-prod', env: 'prod' }], connections: {}, shareInvitations: [],
    policy: policy(), policiesSet: [],
    mailDomains: { publicDomains: ['gmail.com', 'googlemail.com', 'icloud.com', 'outlook.com', 'yahoo.com'], signInVouches: ['gmail.com'] },
    domains: { own: null, provider: 'google', behind: [], serviceReady: true },
  };
  events = new FakeEvents();
  confirm = () => Promise.resolve(DONE);
  tools = [
    { group: 'dev-db', connection: 'dev-db', env: 'dev', tools: [
      { name: 'sql_query', mode: 'READ_ONLY', readOnlyAllowed: true, annotations: { readOnlyHint: true }, declaredBy: null, readOnlyConfirmed: false },
      { name: 'sql_execute', mode: 'APPROVAL', readOnlyAllowed: false, annotations: { readOnlyHint: false }, declaredBy: null, readOnlyConfirmed: false },
      { name: 'sql_drop', mode: 'OFF', readOnlyAllowed: false, annotations: { readOnlyHint: false }, declaredBy: null, readOnlyConfirmed: false },
    ] },
    { group: 'core', connection: null, env: null, tools: [{ name: 'list_connections', mode: 'READ_ONLY', readOnlyAllowed: true }] },
  ];
  desktop = {
    confirmsTeamActions: true,
    multiTeamInvitations: true,
    shareAudienceChanges: true,
    teamActionResult: (a) => (actions.push(a), confirm(a)),
    openTeamSignIn: (id) => (calls.push(`open ${id}`), Promise.resolve()),
    onIncomingChanged: () => () => {},
    incomingConnections: () => Promise.resolve(world.incoming),
    allowIncomingConnections: () => (calls.push('allow incoming'), world.allow()),
  };
  const api: Partial<TeamsApi> = {
    shareDirectory: id => world.directory?.(id) ?? Promise.resolve([]),
    managedShares: async () => world.managed ?? [],
    shareRoleRequests: async org => world.shareRoles?.filter(r => r.org === org) ?? [],
    declineShareRole: async (org, id) => {
      calls.push('decline role ' + id);
      world.shareRoles = world.shareRoles?.filter(r => r.org !== org || r.id !== id);
      world.inbox = { ...world.inbox, roleRequests: world.inbox.roleRequests?.filter(r => r.org !== org || r.id !== id) };
    },
    peerPaths: async () => [...paths],
    status: () => Promise.resolve(world.status),
    // Each reading is a new object, as over HTTP: whoever follows what waits hears of every reading.
    inbox: () => Promise.resolve({ ...world.inbox }),
    orgs: () => Promise.resolve(world.orgs),
    org: (id) => {
      const found = world.orgs.find((o) => o.id === id) ?? world.invitedTo.find((o) => o.id === id);
      return found ? Promise.resolve(found) : Promise.reject(new ApiError('not-found', 404, { title: 'Not found', detail: 'No such organization.' }));
    },
    proxies: () => Promise.resolve(world.proxies),
    withdrawProxy: (o, who) => {
      calls.push(`withdraw ${who}`);
      world.proxies = world.proxies.filter((p) => p.account !== who);
      world.orgs = world.orgs.map((x) => ({ ...x, members: x.members.map((m) => (m.person.id === who && m.access === 'host' ? { ...m, access: 'client' as const, hostTeam: null } : m)) }));
      return Promise.resolve();
    },
    history: () => Promise.resolve(world.history),
    audit: () => Promise.resolve({ items: [], next: null }),
    removeTeamMember: async () => {},
    exportHistory: async () => ({ rows: 0, content: null }),
    proposals: () => Promise.resolve(world.proposals),
    withdrawProposal: (o, id) => {
      calls.push(`withdraw-proposal ${id}`);
      world.proposals = world.proposals.filter((x) => x.id !== id);
      return Promise.resolve();
    },
    computers: (o, who) => Promise.resolve(world.computers[who] ?? []),
    firstContact: (id) => (calls.push(`first-contact ${id}`), Promise.resolve(world.contact)),
    follow: (id, genesis) => {
      calls.push(`follow ${id} ${genesis}`);
      world.orgs = world.orgs.map((o) => (o.id === id ? org({ role: o.role, access: o.role === 'admin' ? 'admin' : 'client' }) : o));
      return Promise.resolve(world.orgs.find((o) => o.id === id)!);
    },
    acceptInvitation: (id, o, genesis) => {
      calls.push(`accept-invitation ${id} ${o} ${genesis}`);
      world.inbox = inbox({ ...world.inbox, invitations: world.inbox.invitations.filter((i) => i.id !== id), count: Math.max(0, world.inbox.count - 1) });
      const waiting = org({ id: o, name: world.contact.name, role: null, access: null, followed: false, key: null, members: [], memberCount: 2 });
      world.invitedTo = [waiting];
      return Promise.resolve(waiting);
    },
    declineInvitation: (id) => (calls.push(`decline-invitation ${id}`), Promise.resolve()),
    uninvite: (o, id) => {
      calls.push(`uninvite ${id}`);
      world.orgs = world.orgs.map((x) => ({ ...x, invitations: x.invitations.filter((w) => w.id !== id), memberCount: x.memberCount - 1 }));
      return Promise.resolve();
    },
    removeMember: (o, who) => (calls.push(`remove ${who}`), Promise.resolve()),
    mailDomains: () => (world.mailDomains ? Promise.resolve(world.mailDomains) : Promise.reject(new ApiError('not-found', 404, { title: 'Not found', detail: 'No such route.' }))),
    externalOff: (o) => {
      calls.push(`external-off ${o}`);
      world.orgs = world.orgs.map((x) => (x.id === o ? { ...x, allowExternal: false } : x));
      return Promise.resolve(world.orgs.find((x) => x.id === o)!);
    },
    orgPolicy: () => Promise.resolve(world.policy),
    domains: () => Promise.resolve(world.domains),
    removeSource: (o, source) => {
      calls.push(`remove-source ${o} ${source}`);
      world.orgs = world.orgs.map((x) => (x.id === o ? { ...x, sources: x.sources.filter((src) => src.id !== source) } : x));
      return Promise.resolve();
    },
    setOrgPolicy: (o, p) => {
      calls.push(`set-policy ${o}`);
      world.policiesSet.push(p);
      world.policy = { ...p, version: p.version + 1 };
      return Promise.resolve(world.policy);
    },
    leave: (o) => (calls.push(`leave ${o}`), Promise.resolve()),
    shares: () => Promise.resolve(world.shares),
    shareInvitations: () => Promise.resolve(world.shareInvitations),
    withdrawShareInvitation: (s, id) => {
      calls.push(`withdraw-share-invitation ${s} ${id}`);
      world.shareInvitations = world.shareInvitations.filter((i) => i.id !== id);
      return Promise.resolve();
    },
    received: () => Promise.resolve(world.received),
    acceptOffer: (o) => {
      calls.push(`accept ${o.invitation} ${o.device} ${o.offer} ${o.certificate}`);
      const flow: TeamSignIn = { id: 'tsi_confirm00001', state: 'waiting', provider: 'google', message: null, email: null, kind: 'confirm' };
      world.flows[flow.id] = flow;
      return Promise.resolve(flow);
    },
    declineOffer: (id) => (calls.push(`decline-offer ${id}`), Promise.resolve()),
    useReceived: (grant, endpoint, prefix) => {
      calls.push(`use ${grant} ${endpoint} ${prefix}`);
      world.received = world.received.map((r) => (r.id === grant ? { ...r, state: 'added', connection: 'priya-stage-analytics', endpoints: [...r.endpoints, endpoint] } : r));
      return Promise.resolve({ connection: 'priya-stage-analytics', endpoint, tools: 4, skipped: [] });
    },
    copyPreview: (grant) => (calls.push(`copy-preview ${grant}`), Promise.resolve(COPY_PREVIEW)),
    addCopy: (grant, endpoint, version, hash) => {
      calls.push(`add-copy ${grant} ${endpoint} ${version} ${hash}`);
      world.received = world.received.map((r) => (r.id === grant ? { ...r, state: 'added', endpoints: [endpoint ?? ''], copy: { ...r.copy!, applied: r.copy!.version, endpoint } } : r));
      return Promise.resolve({ endpoint: endpoint ?? '', connections: ['stage-db'], warnings: [] });
    },
    updateCopy: (grant, version, hash) => (calls.push(`update-copy ${grant} ${version} ${hash}`), Promise.resolve({ endpoint: 'priya-stage', connections: ['stage-db'], warnings: [] })),
    removeReceived: (id) => {
      calls.push(`remove-received ${id}`);
      world.received = world.received.filter((r) => r.id !== id);
      return Promise.resolve();
    },
    reconfirm: () => {
      calls.push('reconfirm');
      const flow: TeamSignIn = { id: 'tsi_reconfirm001', state: 'waiting', provider: 'google', message: null, email: null, kind: 'confirm' };
      world.flows[flow.id] = flow;
      return Promise.resolve(flow);
    },
    signIn: (id) => Promise.resolve(world.flows[id]),
    cancelSignIn: (id) => (calls.push(`cancel ${id}`), Promise.resolve()),
    devices: () => Promise.resolve(world.devices),
    removeDevice: (id) => {
      calls.push(`remove-device ${id}`);
      const d = world.devices.find((x) => x.id === id)!;
      world.devices = world.devices.map((x) => (x.id === id ? { ...x, state: 'revoked', signsIn: [], admin: [] } : x));
      return Promise.resolve({ device: id, name: `“${d.name}”`, takenOut: [], waiting: [...d.signsIn] });
    },
    proxyRoles: () => Promise.resolve(world.roles),
    relays: () => Promise.resolve([]),
    startSignIn: (provider, account, address) => provider === 'email'
      ? (calls.push(`sign-in email ${account} ${address}`), Promise.resolve({ id: 'tsi_email0000001', state: 'code-sent', provider, message: null, email: (address ?? '').trim().toLowerCase(), codeExpiresAt: '2026-10-22T12:40:00Z', resendAfter: '2026-10-22T12:31:00Z' }))
      : (calls.push(`sign-in ${provider} ${account}`), Promise.resolve({ id: 'tsi_abc123def456', state: 'waiting', provider, message: null, email: null })),
    submitCode: (id, code) => {
      calls.push(`code ${id} ${code.length}`);
      const flow = world.flows[id] ?? { id, state: 'code-sent', provider: 'email', message: null, email: 'pat@outlook.com' };
      const answer = code.replace(/\s/g, '') === '48170392' ? { ...flow, state: 'signed-in', message: null }
        : { ...flow, state: 'code-sent', message: 'That isn’t the code GateRook sent to pat@outlook.com. 4 tries left.' };
      world.flows[id] = answer;
      if (answer.state === 'signed-in') world.status = { ...status(true), account: { ...status(true).account!, provider: 'email', email: 'pat@outlook.com', name: null, organization: null } };
      return Promise.resolve(answer);
    },
    resendCode: (id) => (calls.push(`resend ${id}`), Promise.resolve({ id, state: 'code-sent', provider: 'email', message: null, email: 'pat@outlook.com', codeExpiresAt: '2026-10-22T12:41:00Z', resendAfter: '2026-10-22T12:32:00Z' })),
    deny: (id) => (calls.push(`deny ${id}`), Promise.resolve()),
    stricter: (id, settings) => {
      calls.push(`stricter ${id} ${JSON.stringify(settings)}`);
      world.shares = world.shares.map((s) => (s.id === id ? { ...s, ...settings } : s));
      return Promise.resolve(world.shares.find((s) => s.id === id)!);
    },
    pause: (id) => {
      calls.push(`pause ${id}`);
      world.shares = world.shares.map((s) => (s.id === id ? { ...s, state: 'paused' } : s));
      return Promise.resolve(world.shares[0]);
    },
    createShare: (s) => (created.push(s), Promise.resolve(share({ title: s.title }))),
    transferPlan: (endpoint, tools) => (calls.push(`transfers ${endpoint} ${tools.map((t) => t.connection + '/' + t.tool).join(',')}`),
      Promise.resolve(world.transfers ?? { connections: [], digest: null })),
    signOut: (remove) => (calls.push(`sign-out ${remove}`), Promise.reject(new Error('The core is locked.'))),
  };
  const endpoints: Partial<EndpointsApi> = {
    list: () => Promise.resolve(world.endpoints as never),
    tools: () => Promise.resolve(tools as never),
    get: (slug: string) => Promise.resolve({ slug, connections: world.connections[slug] ?? [{ name: 'dev-db', type: 'postgres' }] } as never),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: '**', children: [] }]),
      provideKitIcons(),
      { provide: TeamsApi, useValue: api },
      { provide: EndpointsApi, useValue: endpoints },
      { provide: ActivityApi, useValue: { events: async () => ({ events: lastIncomingAt ? [{ at: lastIncomingAt }] : [] }) } },
      { provide: EventStream, useValue: events },
      { provide: DesktopBridge, useFactory: () => desktop },
      { provide: CoreStore, useValue: { running: signal(true) } },
      { provide: TimeService, useValue: fakeTime },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
}

/** The toasts on screen, as "title | body". */
function toasts(): string[] {
  return TestBed.inject(ToastService).toasts().map((t) => `${t.title ?? ''} | ${t.body ?? ''}`);
}

let fixture: ComponentFixture<TeamsPage>;

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
  }
  fixture.detectChanges();
}

async function render(scope?: { company: string; companyView: 'people' | 'members' | 'shares' | 'detail' | 'settings' | 'logs'; teamId?: string; view?: string; shareId?: string; selected?: string; direction?: string }): Promise<HTMLElement> {
  fixture = TestBed.createComponent(TeamsPage);
  if (scope) for (const [key, value] of Object.entries(scope)) fixture.componentRef.setInput(key, value);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  await settle();
  return fixture.nativeElement as HTMLElement;
}

function button(el: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((b) => (b.textContent ?? '').replace(/\s+/g, ' ').trim().startsWith(text));
  if (!found) throw new Error(`No button “${text}”`);
  return found;
}

beforeEach(() => {
  now.set(NOW);
  // What the page remembers between openings (the invitations the person accepted) starts empty for each test.
  localStorage.clear();
  configure();
});
afterEach(() => (document.body.innerHTML = ''));

describe('what a share offers', () => {
  const rows: Offerable[] = [
    { connection: 'dev-db', tool: 'sql_query', mode: 'READ_ONLY', readOnly: true, changes: false, ceiling: 'READ_ONLY' },
    { connection: 'dev-db', tool: 'sql_execute', mode: 'APPROVAL', readOnly: false, changes: true, ceiling: 'OFF' },
    { connection: 'dev-vm', tool: 'ssh_run', mode: 'BYPASS', readOnly: true, changes: true, ceiling: 'OFF' },
  ];

  it('offers only the Read only tools for Read', () => {
    expect(offer(rows, 'read').map((r) => r.ceiling)).toEqual(['READ_ONLY', 'OFF', 'OFF']);
  });

  it('makes everything that isn’t Read only wait for approval for Read and change', () => {
    expect(offer(rows, 'all').map((r) => r.ceiling)).toEqual(['READ_ONLY', 'APPROVAL', 'APPROVAL']);
  });

  it('keeps the person’s own choices for Choose tools', () => {
    const custom = rows.map((r) => ({ ...r, ceiling: 'APPROVAL' }));
    expect(offer(custom, 'custom')).toEqual(custom);
  });

  it('never lets a share loosen a tool: looser than its own mode is not allowed', () => {
    const [read, approval, bypass] = rows;
    expect(['OFF', 'READ_ONLY', 'APPROVAL', 'BYPASS'].filter((c) => ceilingAllowed(read, c, false))).toEqual(['OFF', 'READ_ONLY', 'APPROVAL']);
    expect(['OFF', 'READ_ONLY', 'APPROVAL', 'BYPASS'].filter((c) => ceilingAllowed(approval, c, false))).toEqual(['OFF', 'APPROVAL']);
    expect(['OFF', 'READ_ONLY', 'APPROVAL', 'BYPASS'].filter((c) => ceilingAllowed(bypass, c, false))).toEqual(['OFF', 'READ_ONLY', 'APPROVAL', 'BYPASS']);
    expect(ceilingAllowed(bypass, 'BYPASS', true)).toBe(false);
  });
});

describe('addresses a person typed', () => {
  it('splits on spaces, commas and semicolons, once each', () => {
    expect(addresses(' sam@acme.example, <priya@acme.example>;\nSAM@acme.example  jonas@partner.example ')).toEqual([
      'sam@acme.example', 'priya@acme.example', 'jonas@partner.example',
    ]);
    expect(addresses('  ')).toEqual([]);
  });

  it('reads an address’s domain', () => {
    expect(domainOf('Sam@Acme.Example')).toBe('acme.example');
    expect(domainOf('sam')).toBe('');
    expect(domainOf(null)).toBe('');
  });

  it('names addresses in a sentence, and counts the rest beyond three', () => {
    expect(listOf(['a@x.example'])).toBe('a@x.example');
    expect(listOf(['a@x.example', 'b@x.example'])).toBe('a@x.example and b@x.example');
    expect(listOf(['a@x.example', 'b@x.example', 'c@x.example'])).toBe('a@x.example, b@x.example and c@x.example');
    expect(listOf(['a@x.example', 'b@x.example', 'c@x.example', 'd@x.example', 'e@x.example'])).toBe('a@x.example, b@x.example and 3 more');
    expect(listOf([])).toBe('');
  });
});

describe('TeamsPage', () => {
  it('signed out, offers to sign in with each provider and opens the sign-in through the desktop', async () => {
    world.status = status(false);
    const el = await render();
    expect(el.querySelector('#tm-signin-title')?.textContent).toContain('Sign in to share with your team');
    expect(el.querySelector('[role="tablist"]')).toBeNull();
    button(el, 'Continue with Microsoft').click();
    await settle();
    expect(calls).toEqual(['sign-in entra new', 'open tsi_abc123def456']);
    expect(el.querySelector('#tm-signin-title')?.textContent).toContain('Finish signing in in your browser');
  });

  it('signed in, shows what is shared and nothing waiting', async () => {
    const el = await render();
    expect(el.querySelector('#tm-waiting-title')).toBeNull();
    expect(el.querySelector('#tm-share-0-title')?.textContent).toContain('Dev databases');
    expect(el.textContent).toContain('Nobody has access yet');
    expect(Array.from(el.querySelectorAll('[role="tab"]')).map((t) => t.id)).toEqual(['teams-tab-shared', 'teams-tab-received', 'teams-tab-people', 'teams-tab-account']);
  });

  it('approving a request is the desktop’s confirmed action, named by ids only', async () => {
    world.inbox = inbox({ requests: [request], count: 1 });
    const el = await render();
    expect(el.querySelector('#tm-waiting-title')?.textContent).toContain('Waiting for you');
    expect(el.textContent).toContain('Sam Lee asks to use “Dev databases”');
    expect(el.textContent).toContain('48213 90577');
    button(el, 'Approve').click();
    await settle();
    expect(actions).toEqual([{ kind: 'approve-request', share: SHARE, request: 'req_abc123def456' }]);
    expect(calls).toEqual([]);
  });

  it('saying no in the desktop’s prompt is an answer: no problem, no toast, nothing read as shared', async () => {
    world.inbox = inbox({ requests: [request], count: 1 });
    confirm = () => Promise.resolve({ done: false, answer: null });
    const el = await render();
    button(el, 'Approve').click();
    await settle();
    expect(actions).toHaveLength(1);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(el.textContent).toContain('Sam Lee asks to use “Dev databases”');
  });

  it('when a confirmed action fails, says why and reads what is shared again: it may have happened', async () => {
    world.inbox = inbox({ requests: [request], count: 1 });
    confirm = () => {
      // The core finished after main stopped waiting: the person is in.
      world.shares = [share({ grants: [{ id: 'gr_CCCCCCCCCCCCCCCCCCCCCC', share: SHARE, person: 'Sam Lee', email: 'sam@acme.example', external: false, state: 'live', expiresAt: '2027-01-10T00:00:00Z', windowOpen: false, windowUntil: null, sessions: 0 }] })];
      return Promise.reject(new Error('GateRook can’t tell whether this was done: its core didn’t answer in time. Look at what is shared before you try again.'));
    };
    const el = await render();
    expect(el.textContent).toContain('Nobody has access yet');
    button(el, 'Approve').click();
    await settle();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('can’t tell whether this was done');
    expect(el.textContent).not.toContain('Nobody has access yet');
    expect(el.querySelector('#tm-share-0-cap')?.closest('table')?.textContent).toContain('sam@acme.example');
  });

  it('a request that can’t be approved can only be declined', async () => {
    world.inbox = inbox({ requests: [{ ...request, id: 'req_zzz999yyy888', problem: 'mallory@elsewhere.example wasn’t invited to this share.' }] });
    const el = await render();
    expect(el.textContent).toContain('can\'t be approved');
    expect(Array.from(el.querySelectorAll('button')).some((b) => b.textContent?.trim().startsWith('Approve'))).toBe(false);
    button(el, 'Decline').click();
    await settle();
    expect(calls).toEqual(['deny req_zzz999yyy888']);
  });

  it('in a browser, where nothing can be confirmed, Approve is unavailable with its reason', async () => {
    world.inbox = inbox({ requests: [request], count: 1 });
    desktop = { ...desktop, teamActionResult: undefined, confirmsTeamActions: false, openTeamSignIn: () => Promise.resolve() };
    const el = await render();
    const approve = button(el, 'Approve');
    expect(approve.getAttribute('aria-disabled')).toBe('true');
    expect(approve.getAttribute('aria-describedby')).toBe('tm-desktop-only');
    expect(el.querySelector('#tm-desktop-only')?.textContent).toContain('confirmed in the GateRook desktop app');
    approve.click();
    await settle();
    expect(actions).toEqual([]);
    // What narrows needs no confirmation, so it works here too.
    button(el, 'Deny').click();
    await settle();
    expect(calls).toEqual(['deny req_abc123def456']);
  });

  it('makes a share stricter directly and looser only through the desktop', async () => {
    const el = await render();
    const ask = el.querySelector<HTMLInputElement>('#tm-share-0-ask')!;
    expect(ask.checked).toBe(false);
    ask.click();
    await settle();
    expect(calls).toEqual([`stricter ${SHARE} {"access":"ask"}`]);
    expect(actions).toEqual([]);
    expect(el.querySelector<HTMLInputElement>('#tm-share-0-ask')!.checked).toBe(true);

    const approve = el.querySelector<HTMLInputElement>('#tm-share-0-approve')!;
    expect(approve.checked).toBe(true);
    approve.click();
    await settle();
    expect(actions).toEqual([{ kind: 'share-settings', share: SHARE, approvals: 'recipient' }]);
    expect(el.querySelector<HTMLInputElement>('#tm-share-0-approve')!.checked).toBe(true);
  });

  it('pauses a share directly; resuming and opening access give access back, so the desktop confirms them', async () => {
    world.inbox = inbox({ windows: [{ grant: 'gr_CCCCCCCCCCCCCCCCCCCCCC', share: SHARE, title: 'Dev databases', person: 'Sam Lee', at: '2026-10-22T12:28:00Z' }], count: 1 });
    const el = await render();
    button(el, 'Allow 1 hour').click();
    await settle();
    expect(actions).toEqual([{ kind: 'open-window', grant: 'gr_CCCCCCCCCCCCCCCCCCCCCC', duration: '1h' }]);
    button(el, 'Pause').click();
    await settle();
    expect(calls).toEqual([`pause ${SHARE}`]);
    button(el, 'Resume').click();
    await settle();
    expect(actions[1]).toEqual({ kind: 'resume-share', share: SHARE });
  });

  it('never leaves approvals to the recipient on a production endpoint', async () => {
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'incident-prod');
    await settle();
    type(dialog, '#tm-share-people', sam.email);
    await reviewShare(dialog);
    const they = dialog.querySelector<HTMLInputElement>('input[name="tm-share-approvals"][value="recipient"]')!;
    expect(they.disabled).toBe(true);
    expect(dialog.querySelector('#tm-appr-rec-d')?.textContent).toContain('Production endpoints always require the host');
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-auto')!.disabled).toBe(true);
  });

  it('shares an endpoint: Read by default, the host approves, outside addresses marked external', async () => {
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    await settle();
    const people = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    people.value = 'sam@acme.example, jonas@partner.example';
    people.dispatchEvent(new Event('input'));
    await settle();
    // Someone on another domain: the share says that people outside the organization may accept, for everyone
    // named. Who is inside is decided when they ask, by their identity provider's word, not by an address.
    const outside = dialog.querySelector<HTMLInputElement>('#tm-share-outside')!;
    expect(outside.checked).toBe(true);
    expect(dialog.querySelector('#tm-share-outside-hint')?.textContent).toContain('jonas@partner.example looks outside your work domain');
    await finishShare(dialog);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      endpoint: 'dev', org: ACME, team: null, title: 'dev', mode: 'remote', access: 'anytime', updates: 'auto', approvals: 'host',
      invitees: [{ address: 'sam@acme.example', external: true }, { address: 'jonas@partner.example', external: true }],
      tools: [{ connection: 'dev-db', tool: 'sql_query', ceiling: 'READ_ONLY' }],
    });
  });

  it('closes the previous account’s open share draft when another member signs in', async () => {
    const el = await render();
    const dialog = await sharing(el, 'dev', priya.email);
    expect(dialog.open).toBe(true);
    world.status = { ...world.status, account: { ...world.status.account!, id: 'ac_other' } };
    await TestBed.inject(TeamsStore).refresh();
    await settle();
    expect(dialog.open).toBe(false);
    expect(created).toHaveLength(0);
  });

  /** Opens Share an endpoint, chooses `slug` and names `people`. */
  async function sharing(el: HTMLElement, slug: string, people: string): Promise<HTMLDialogElement> {
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', slug);
    const field = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    field.value = people;
    field.dispatchEvent(new Event('input'));
    await settle();
    return dialog;
  }

  it('chooses members by name or email at the caret and keeps the other addresses intact', async () => {
    rolesWorld();
    const el = await render();
    const dialog = await sharing(el, 'dev', '');
    const field = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    const menu = dialog.querySelector<HTMLElement>('#tm-share-members')!;
    const options = () => [...menu.querySelectorAll<HTMLElement>('[role="option"]')];
    field.focus();
    await settle();
    expect(menu.hidden).toBe(false);
    expect(options().map(flatText)).toEqual(['Priya Nair priya@acme.example', 'Jonas Weber jonas@acme.example']);

    const before = 'guest@other.example  ';
    const after = ', JONAS@acme.example';
    field.value = before + 'priya NA' + after;
    field.setSelectionRange(before.length + 8, before.length + 8);
    field.dispatchEvent(new Event('input'));
    await settle();
    expect(options().map(flatText)).toEqual(['Priya Nair priya@acme.example']);
    const key = (name: string) => field.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
    expect(key('ArrowDown')).toBe(false);
    await settle();
    expect(field.getAttribute('aria-activedescendant')).toBe(options()[0].id);
    expect(key('Enter')).toBe(false);
    await settle();
    expect(field.value).toBe(before + priya.email + after);
    expect(field.selectionStart).toBe(before.length + priya.email.length);
    expect(field.selectionEnd).toBe(field.selectionStart);
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(field);

    field.value += ', ';
    field.dispatchEvent(new Event('input'));
    await settle();
    expect(options()).toHaveLength(0);
    expect(field.getAttribute('aria-activedescendant')).toBeNull();
  });

  it('offers only the selected organization and leaves the share dialog open when suggestions are dismissed', async () => {
    rolesWorld();
    world.orgs.push(org({ id: PARTNER, name: 'Partner Co', members: [person(me, 'admin'), person(sam)] }));
    const el = await render();
    const dialog = await sharing(el, 'dev', '');
    const field = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    const menu = dialog.querySelector<HTMLElement>('#tm-share-members')!;
    field.focus();
    await settle();
    expect(menu.textContent).toContain(priya.email);
    choose(dialog, '#tm-share-org', PARTNER);
    await settle();
    field.click();
    await settle();
    expect(menu.textContent).toContain(sam.email);
    expect(menu.textContent).not.toContain(priya.email);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle();
    expect(menu.hidden).toBe(true);
    expect(dialog.open).toBe(true);
    type(dialog, '#tm-share-people', 'sAm@ac');
    await settle();
    menu.querySelector<HTMLElement>('[role="option"]')!.click();
    await settle();
    expect(field.value).toBe(sam.email + ', ');
    expect(document.activeElement).toBe(field);
  });

  it('suggests the team host for a copy and team members for a remote share', async () => {
    rolesWorld();
    world.orgs[0] = { ...world.orgs[0], members: [...world.orgs[0].members, person(sam)] };
    const el = await render();
    const dialog = await sharing(el, 'dev', '');
    choose(dialog, '#tm-share-team', PLATFORM);
    await settle();
    const field = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    field.focus();
    type(dialog, '#tm-share-people', '');
    await settle();
    const rows = () => [...dialog.querySelectorAll('#tm-share-members [role="option"]')].map(flatText);
    expect(rows()).toEqual(['Priya Nair priya@acme.example']);
    choose(dialog, '#tm-share-endpoint', 'incident-prod');
    await settle();
    expect(rows()).toEqual(['Priya Nair priya@acme.example', 'Jonas Weber jonas@acme.example']);
  });

  it('colleagues on the same domain: only people inside may accept, unless the person says otherwise', async () => {
    const el = await render();
    const dialog = await sharing(el, 'dev', 'sam@acme.example, priya@acme.example');
    const outside = dialog.querySelector<HTMLInputElement>('#tm-share-outside')!;
    expect(outside.checked).toBe(false);
    expect(dialog.querySelector('#tm-share-outside-hint')?.textContent).toContain('only people your identity provider places in your own work domain');
    // A colleague who signs in with another provider counts as outside: the person can let them in.
    outside.click();
    await settle();
    await finishShare(dialog);
    expect(created[0].invitees).toEqual([{ address: 'sam@acme.example', external: true }, { address: 'priya@acme.example', external: true }]);
  });

  it('a company that lets no external people in: says so before sharing, and shares with people inside', async () => {
    // Both are members already (Jonas from before external members were turned off): whom Acme doesn't name yet
    // would be invited first, which a company without external members can't do for him.
    const partner: OrgPerson = { ...jonas, id: member('jonas-partner'), email: 'jonas@partner.example', organization: 'partner.example' };
    world.orgs = [org({ allowExternal: false, members: [person(me, 'admin'), person(sam), person(partner, 'member', { external: true })], memberCount: 3 })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'sam@acme.example, jonas@partner.example');
    await finishShare(dialog);
    expect(created).toEqual([]);
    expect(dialog.querySelector('#tm-share-people-err')?.textContent).toContain('Acme admits only internal members. To let people from outside accept, turn on Allow external members, or share with people inside only.');
    expect(dialog.querySelector('#tm-share-external')).not.toBeNull();
    dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.click();
    await settle();
    // Letting nobody outside accept needs nothing of Acme: its switch goes, never used. Jonas, whom Acme's history
    // marks External, can't be marked inside either: the Team Service would refuse the share.
    expect(dialog.querySelector('#tm-share-external')).toBeNull();
    expect(dialog.querySelector('#tm-share-people-err')?.textContent).toContain('jonas@partner.example is an external member of Acme. To share with them, turn on People outside my organization may accept.');
    type(dialog, '#tm-share-people', 'sam@acme.example');
    await settle();
    await finishShare(dialog);
    expect(created[0].invitees).toEqual([{ address: 'sam@acme.example', external: false }]);
  });

  // ── Sharing with people the organization doesn't name yet ──────────────────────────────────────────────────
  // Only members use a share (docs/teams.md §6): an admin's GateRook invites them first, by Invite people's
  // confirmed action, so that they appear in Team under Pending invitations; a member who isn't an admin can't.

  const flatText = (node: Element | null | undefined): string => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const pbtest = (over: Partial<Org> = {}): Org => org({ kind: 'group', name: 'pbtest', sources: [], ...over });

  it('says who isn’t in the group yet, and invites them in one prompt before it shares', async () => {
    world.orgs = [pbtest()];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jules@outside.example');
    const line = dialog.querySelector('#tm-share-joining');
    expect(flatText(line)).toBe('jules@outside.example isn’t in pbtest yet: sharing invites them to pbtest as a client.');
    expect(dialog.querySelector('#tm-share-people')!.getAttribute('aria-describedby')).toContain('tm-share-joining');
    // The invitation comes first: when the person confirms it, nothing is shared yet.
    confirm = () => {
      expect(created).toEqual([]);
      return Promise.resolve(DONE);
    };
    await finishShare(dialog);
    expect(actions).toEqual([{ kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['jules@outside.example'] } }]);
    expect(created).toHaveLength(1);
    expect(created[0].invitees).toEqual([{ address: 'jules@outside.example', external: true }]);
    expect(dialog.open).toBe(false);
    expect(toasts()).toEqual(['“dev” is shared | jules@outside.example is invited to pbtest as well, and gets an email. When they ask from their GateRook, you approve them here.']);
  });

  it('the people a share invites take the role chosen for them: the line says it, and the invitation carries it', async () => {
    world.orgs = [org({
      members: [person(me, 'admin')], memberCount: 1,
      teams: [{ id: PLATFORM, org: ACME, name: 'Platform', role: 'member', access: 'admin', members: [{ person: me, role: 'member' }] }],
    })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'dana@acme.example');
    choose(dialog, '#tm-share-team', PLATFORM);
    await settle();
    const role = dialog.querySelector<HTMLSelectElement>('#tm-share-role')!;
    expect(role.value).toBe('client');
    expect(dialog.querySelector('label[for="tm-share-role"]')?.textContent).toBe('Their role in Acme');
    choose(dialog, '#tm-share-role', 'host');
    await settle();
    expect(flatText(dialog.querySelector('#tm-share-joining'))).toBe('dana@acme.example isn’t in Acme yet: sharing invites them to Acme as a host of Platform.');
    expect(dialog.querySelector('#tm-share-role-hint')?.textContent).toContain('asked to host Platform');
    await finishShare(dialog);
    expect(actions).toEqual([{ kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['dana@acme.example'], team: PLATFORM, role: 'host' } }]);
    expect(created).toHaveLength(1);
  });

  it('nobody new to invite, no role to choose: members keep the roles they have', async () => {
    world.orgs = [org({ members: [person(me, 'admin'), person(sam)], memberCount: 2 })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'sam@acme.example');
    expect(dialog.querySelector('#tm-share-role')).toBeNull();
    expect(dialog.querySelector('#tm-share-joining')).toBeNull();
  });

  it('several people at once, for a team: one line naming them, one prompt, and they join the team with it', async () => {
    world.orgs = [org({
      members: [person(me, 'admin'), person(sam)], memberCount: 2,
      teams: [{ id: PLATFORM, org: ACME, name: 'Platform', role: 'member', access: 'admin', members: [{ person: me, role: 'member' }, { person: sam, role: 'member' }] }],
    })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'dana@acme.example, sam@acme.example, eve@acme.example');
    choose(dialog, '#tm-share-team', PLATFORM);
    await settle();
    // Sam is a member: only who Acme doesn't name yet is invited.
    expect(flatText(dialog.querySelector('#tm-share-joining'))).toBe('dana@acme.example and eve@acme.example aren’t in Acme yet: sharing invites them to Acme as clients, in its team Platform.');
    await finishShare(dialog);
    expect(actions).toEqual([{ kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['dana@acme.example', 'eve@acme.example'], team: PLATFORM } }]);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ team: PLATFORM, invitees: [{ address: 'dana@acme.example' }, { address: 'sam@acme.example' }, { address: 'eve@acme.example' }] });
    expect(toasts()).toEqual(['“dev” is shared | 2 of them are invited to Acme as well. The people you invited get an email. When they ask from their GateRook, you approve them here.']);
  });

  it('somebody already invited to the group gets no line and no second invitation', async () => {
    world.orgs = [pbtest({ memberCount: 2, invitations: [{ id: 'invite-op-1', address: 'jules@outside.example', external: false, team: null, until: '2026-11-04T12:00:00Z', invitedBy: me.email }] })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jules@outside.example');
    expect(dialog.querySelector('#tm-share-joining')).toBeNull();
    await finishShare(dialog);
    expect(actions).toEqual([]);
    expect(created).toHaveLength(1);
  });

  it('saying no to the invitation shares nothing, and the dialog stays as it was', async () => {
    world.orgs = [pbtest()];
    confirm = () => Promise.resolve({ done: false, answer: null });
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jules@outside.example');
    await finishShare(dialog);
    expect(actions).toHaveLength(1);
    expect(created).toEqual([]);
    expect(dialog.open).toBe(true);
    button(dialog, 'Back').click();
    await settle();
    expect(dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value).toBe('jules@outside.example');
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(toasts()).toEqual([]);
  });

  it('when sharing fails after the invitation, says that they are invited all the same', async () => {
    world.orgs = [pbtest()];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jules@outside.example');
    const api = TestBed.inject(TeamsApi);
    api.createShare = () => Promise.reject(new ApiError('conflict', 409, { title: 'Refused', detail: 'GateRook Teams refused the share.' }));
    await finishShare(dialog);
    expect(actions).toHaveLength(1);
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('jules@outside.example is invited to pbtest all the same. GateRook Teams refused the share.');
  });

  it('in a browser, where the invitation can’t be confirmed, Share is unavailable with its reason', async () => {
    world.orgs = [pbtest()];
    desktop = { ...desktop, teamActionResult: undefined, confirmsTeamActions: false };
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jules@outside.example');
    await reviewShare(dialog);
    const share = button(dialog, 'Share endpoint');
    expect(share.getAttribute('aria-disabled')).toBe('true');
    expect(share.getAttribute('aria-describedby')).toBe('tm-share-blocked');
    expect(dialog.querySelector('#tm-share-blocked')?.textContent).toBe('Inviting jules@outside.example to pbtest is confirmed in the GateRook desktop app.');
    share.click();
    await settle();
    expect(created).toEqual([]);
    await finishShare(dialog);
    expect(actions).toEqual([]);
    expect(created).toEqual([]);
  });

  it('a host in no team gets no Share an endpoint, and a link to share says who does', async () => {
    world.orgs = [org({ role: 'member', access: 'host', members: [person(me, 'member', { access: 'host' }), person(priya, 'admin')], memberCount: 2, key: key({ signsHere: false }) })];
    const el = await render();
    expect(offersSharing(el)).toBe(false);
    fixture.componentRef.setInput('share', 'dev');
    await settle();
    expect(el.textContent).toContain('A host shares with the teams they’re in, and you aren’t in one yet. Ask a company admin to add you to a team, or to share it with you.');
    expect(el.querySelector<HTMLDialogElement>('#tm-share')!.open).toBe(false);
    expect(actions).toEqual([]);
    expect(created).toEqual([]);
  });

  it('a host shares with a team they are in, with people already there: nobody new, nobody outside the team', async () => {
    world.orgs = [org({ role: 'member', access: 'host', memberCount: 3, key: key({ signsHere: false }),
      members: [person(me, 'member', { access: 'host', hostTeam: PLATFORM }), person(priya, 'admin'), person(jonas)],
      teams: [{ id: PLATFORM, org: ACME, name: 'Platform', role: 'member', access: 'host',
        members: [{ person: me, role: 'member', access: 'host' }, { person: jonas, role: 'member', access: 'client' }] }] })];
    const el = await render();
    expect(offersSharing(el)).toBe(true);
    const dialog = await sharing(el, 'dev', 'jules@outside.example');
    const team = dialog.querySelector<HTMLSelectElement>('#tm-share-team')!;
    expect(Array.from(team.options).map((o) => o.value)).toEqual([PLATFORM]);
    expect(team.value).toBe(PLATFORM);
    expect(dialog.querySelector('#tm-share-people-hint')?.textContent).toContain('Choose people of the team: a host shares with people already in it.');
    expect(dialog.querySelector('#tm-share-joining')).toBeNull();
    await finishShare(dialog);
    expect(dialog.querySelector('#tm-share-people-err')?.textContent).toContain('jules@outside.example isn’t in Acme. An admin can invite them from Team.');
    type(dialog, '#tm-share-people', 'priya@acme.example');
    await settle();
    expect(dialog.querySelector('#tm-share-people-err')?.textContent).toContain('priya@acme.example isn’t in Platform. A host shares with people already in the team: an admin adds people to it.');
    expect(actions).toEqual([]);
    expect(created).toEqual([]);
    type(dialog, '#tm-share-people', 'jonas@acme.example');
    await settle();
    expect(dialog.querySelector('#tm-share-people-err')).toBeNull();
    await finishShare(dialog);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ org: ACME, team: PLATFORM, invitees: [{ address: 'jonas@acme.example' }] });
  });

  it('an admin whose admin computer is another one invites from there', async () => {
    world.orgs = [org({ key: key({ signsHere: false }) })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'dana@acme.example');
    await finishShare(dialog);
    expect(dialog.querySelector('#tm-share-people-err')?.textContent).toContain('dana@acme.example isn’t in Acme. Use Invite people in Team on the computer you administer Acme from.');
    expect(actions).toEqual([]);
  });

  it('as Invite people does: a company invites people outside its domains only as external members, within its member limit', async () => {
    world.orgs = [org({ allowExternal: false })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jonas@partner.example');
    // Outsiders may accept by default here; with that off, a share can't go to somebody it would invite from outside.
    dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.click();
    await settle();
    await finishShare(dialog);
    expect(dialog.querySelector('#tm-share-people-err')?.textContent).toContain('jonas@partner.example is outside Acme’s domains. To share with them, turn on People outside my organization may accept.');
    expect(dialog.querySelector('#tm-share-external')).toBeNull();
    expect(actions).toEqual([]);
    expect(created).toEqual([]);

    world.orgs = [org({ memberCount: 4 })];
    const el2 = await render();
    const crowded = await sharing(el2, 'dev', 'dana@acme.example, eve@acme.example');
    await finishShare(crowded);
    expect(crowded.querySelector('#tm-share-people-err')?.textContent).toContain('Acme has room for 1 more member, counting the invitations that wait: sharing would invite 2.');
    expect(actions).toEqual([]);
  });

  it('production lets people outside accept as other environments do', async () => {
    world.orgs = [org({ allowExternal: false })];
    const el = await render();
    const dialog = await sharing(el, 'incident-prod', 'jonas@partner.example');
    // People outside may use production by default (the owner's decision of 2026-11-21): the address pre-sets the
    // switch, and an admin is offered Allow external members, as in any other environment. An admin who wants
    // production kept inside locks it in the policy, which the core and the Team Service apply.
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.checked).toBe(true);
    expect(dialog.querySelector('#tm-share-external')).not.toBeNull();
    expect(dialog.textContent).not.toContain('Production stays inside your organization.');
  });

  // ── Allow external members from Share an endpoint ──────────────────────────────────────────────────────────
  // A company that admits nobody from outside its domains takes no share that lets people outside accept. As Invite
  // people does, the dialog offers an admin the company's own switch (the owner's decision of 2026-11-21); a host,
  // who can't change it, is told to ask an admin.

  /** Jonas of Partner Co, an external member of Acme from before its external members were turned off. */
  const outsider: OrgPerson = { ...jonas, id: member('jonas-partner'), email: 'jonas@partner.example', organization: 'partner.example' };

  function flipSwitch(input: HTMLInputElement, on: boolean): void {
    input.checked = on;
    input.dispatchEvent(new Event('change'));
  }

  /** The desktop's prompt for turning external members on: once the person confirms, Acme's history admits them. */
  const allowingExternal = (a: TeamAction): Promise<TeamActionResult> => {
    if (a.kind === 'org-widen' && a.change.what === 'external') {
      world.orgs = world.orgs.map((x) => ({ ...x, allowExternal: true, version: String(Number(x.version) + 1) }));
    }
    return Promise.resolve(DONE);
  };

  it('Share an endpoint offers an admin Allow external members where the company admits nobody from outside, and turns it on in the prompt while it stays open', async () => {
    world.orgs = [org({ allowExternal: false })];
    confirm = allowingExternal;
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jonas@partner.example');
    // Somebody of another domain: people outside may accept, which Acme doesn't take as it is.
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.checked).toBe(true);
    const offered = dialog.querySelector<HTMLInputElement>('#tm-share-external')!;
    expect(offered.checked).toBe(false);
    expect(offered.disabled).toBe(false);
    expect(offered.getAttribute('aria-describedby')).toBe('tm-share-external-hint');
    expect(flatText(dialog.querySelector('label[for="tm-share-external"]'))).toBe('Allow external members');
    expect(flatText(dialog.querySelector('#tm-share-external-hint'))).toBe('Applies to all of Acme, not only this share: admins may invite addresses outside its domains. Which environments they can use is set in the policy (People outside Acme).');
    await reviewShare(dialog);
    expect(flatText(dialog.querySelector('#tm-share-people-err'))).toBe('Acme admits only internal members. To let people from outside accept, turn on Allow external members, or share with people inside only.');
    expect(dialog.textContent).not.toContain('Company settings');
    expect(actions).toEqual([]);

    // Turned on in the prompt: the dialog stays open with what was entered, the switch stays on, the error goes.
    flipSwitch(offered, true);
    await settle();
    expect(actions).toEqual([{ kind: 'org-widen', org: ACME, change: { what: 'external' } }]);
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-external')!.checked).toBe(true);
    expect(dialog.querySelector('#tm-share-people-err')).toBeNull();
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    expect(dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value).toBe('jonas@partner.example');
    expect(flatText(dialog.querySelector('#tm-share-joining'))).toBe('jonas@partner.example isn’t in Acme yet: sharing invites them to Acme as a client.');
    // Once used, it stays while the dialog is open, also where nobody outside may accept any more.
    dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.click();
    await settle();
    expect(dialog.querySelector('#tm-share-external')).not.toBeNull();
    dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.click();
    await settle();

    // Sharing stays its own prompt: Jonas is invited to Acme first, then the share is made.
    await finishShare(dialog);
    expect(actions).toHaveLength(2);
    expect(actions[1]).toEqual({ kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['jonas@partner.example'] } });
    expect(created).toHaveLength(1);
    expect(created[0].invitees).toEqual([{ address: 'jonas@partner.example', external: true }]);
    expect(dialog.open).toBe(false);

    // The next opening finds external members on: nothing to offer.
    const again = await sharing(el, 'dev', 'lena@partner.example');
    expect(again.querySelector<HTMLInputElement>('#tm-share-outside')!.checked).toBe(true);
    expect(again.querySelector('#tm-share-external')).toBeNull();
  });

  it('turning Allow external members off again in Share applies at once, without a prompt', async () => {
    world.orgs = [org({ allowExternal: false })];
    confirm = allowingExternal;
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jonas@partner.example');
    flipSwitch(dialog.querySelector<HTMLInputElement>('#tm-share-external')!, true);
    await settle();
    flipSwitch(dialog.querySelector<HTMLInputElement>('#tm-share-external')!, false);
    await settle();
    expect(calls).toContain(`external-off ${ACME}`);
    expect(actions).toHaveLength(1);
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-external')!.checked).toBe(false);
    await reviewShare(dialog);
    expect(flatText(dialog.querySelector('#tm-share-people-err'))).toBe('Acme admits only internal members. To let people from outside accept, turn on Allow external members, or share with people inside only.');
    expect(created).toEqual([]);
  });

  it('saying no to allowing external members, or its failure, leaves Share open with the switch off', async () => {
    world.orgs = [org({ allowExternal: false })];
    const answers: (() => Promise<TeamActionResult>)[] = [
      () => Promise.resolve({ done: false, answer: null }),
      () => Promise.reject(new Error('This changed meanwhile. Reload the page and try again.')),
    ];
    confirm = () => answers.shift()!();
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jonas@partner.example');
    const offered = (): HTMLInputElement => dialog.querySelector<HTMLInputElement>('#tm-share-external')!;
    flipSwitch(offered(), true);
    await settle();
    expect(actions).toEqual([{ kind: 'org-widen', org: ACME, change: { what: 'external' } }]);
    expect(dialog.open).toBe(true);
    expect(offered().checked).toBe(false);
    expect(dialog.querySelector('[role="alert"]')).toBeNull();

    flipSwitch(offered(), true);
    await settle();
    expect(actions).toHaveLength(2);
    expect(dialog.open).toBe(true);
    expect(offered().checked).toBe(false);
    expect(flatText(dialog.querySelector('[role="alert"] .gw-alert__title'))).toBe('External members weren’t turned on.');
    expect(flatText(dialog.querySelector('[role="alert"] .gw-alert__body'))).toBe('This changed meanwhile. Reload the page and try again.');
    expect(dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value).toBe('jonas@partner.example');
    expect(toasts()).toEqual([]);
  });

  it('in a browser, Allow external members in Share is off and unavailable, described by the note that says why', async () => {
    desktop = { ...desktop, teamActionResult: undefined, confirmsTeamActions: false };
    world.orgs = [org({ allowExternal: false })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jonas@partner.example');
    const offered = dialog.querySelector<HTMLInputElement>('#tm-share-external')!;
    expect(offered.checked).toBe(false);
    expect(offered.disabled).toBe(true);
    expect(offered.getAttribute('aria-describedby')).toBe('tm-share-external-hint tm-desktop-only');
    expect(flatText(el.querySelector('#tm-desktop-only'))).toContain('confirmed in the GateRook desktop app');
  });

  it('on a computer that signs for no admin of the company, Allow external members in Share is unavailable and says where it is turned on', async () => {
    world.orgs = [org({ allowExternal: false, key: key({ signsHere: false }), members: [person(me, 'admin'), person(outsider, 'member', { external: true })], memberCount: 2 })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jonas@partner.example');
    const offered = dialog.querySelector<HTMLInputElement>('#tm-share-external')!;
    expect(offered.checked).toBe(false);
    expect(offered.disabled).toBe(true);
    expect(offered.getAttribute('aria-describedby')).toBe('tm-share-external-hint');
    expect(flatText(dialog.querySelector('#tm-share-external-hint'))).toBe('Applies to all of Acme, not only this share: admins may invite addresses outside its domains. Which environments they can use is set in the policy (People outside Acme). Turn it on from the computer you administer Acme from.');
  });

  it('a host whose share lets people outside accept, where the company admits nobody from outside, gets no switch and is told to ask an admin', async () => {
    world.orgs = [org({ role: 'member', access: 'host', allowExternal: false, memberCount: 3, key: key({ signsHere: false }),
      members: [person(me, 'member', { access: 'host', hostTeam: PLATFORM }), person(priya, 'admin'), person(outsider, 'member', { external: true })],
      teams: [{ id: PLATFORM, org: ACME, name: 'Platform', role: 'member', access: 'host',
        members: [{ person: me, role: 'member', access: 'host' }, { person: outsider, role: 'member', access: 'client' }] }] })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jonas@partner.example');
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.checked).toBe(true);
    expect(dialog.querySelector('#tm-share-external')).toBeNull();
    await finishShare(dialog);
    expect(flatText(dialog.querySelector('#tm-share-people-err'))).toBe('Acme admits only internal members. Ask an admin of Acme to turn on Allow external members, or share with people inside only.');
    expect(dialog.textContent).not.toContain('Company settings');
    expect(actions).toEqual([]);
    expect(created).toEqual([]);
  });

  /** Acme where the person hosts Platform, whose client Jonas is an external member. */
  const hostOfPlatform = (over: Partial<Org> = {}): Org => org({ role: 'member', access: 'host', memberCount: 3, key: key({ signsHere: false }),
    members: [person(me, 'member', { access: 'host', hostTeam: PLATFORM }), person(priya, 'admin'), person(outsider, 'member', { external: true })],
    teams: [{ id: PLATFORM, org: ACME, name: 'Platform', role: 'member', access: 'host',
      members: [{ person: me, role: 'member', access: 'host' }, { person: outsider, role: 'member', access: 'client' }] }], ...over });

  it('a host’s share that lets nobody outside accept says before sending that it can’t mark an external member inside', async () => {
    world.orgs = [hostOfPlatform()];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jonas@partner.example');
    dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.click();
    await settle();
    await finishShare(dialog);
    expect(flatText(dialog.querySelector('#tm-share-people-err'))).toBe('jonas@partner.example is an external member of Acme. To share with them, turn on People outside my organization may accept.');
    expect(created).toEqual([]);
    // Letting people outside accept is what the share needed: Acme admits external members.
    dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.click();
    await settle();
    expect(dialog.querySelector('#tm-share-people-err')).toBeNull();
    await finishShare(dialog);
    expect(created[0].invitees).toEqual([{ address: 'jonas@partner.example', external: true }]);
  });

  it('a host’s production share goes to an external member as it would in any other environment', async () => {
    // Production is no exception (the owner's decision of 2026-11-21): the address pre-sets People outside my
    // organization may accept, and the share marks Jonas external.
    world.orgs = [hostOfPlatform()];
    const el = await render();
    const dialog = await sharing(el, 'incident-prod', 'jonas@partner.example');
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.checked).toBe(true);
    await finishShare(dialog);
    expect(dialog.querySelector('#tm-share-people-err')).toBeNull();
    expect(created[0].invitees).toEqual([{ address: 'jonas@partner.example', external: true }]);
  });

  it('a refusal of somebody as outside the company takes Share back to its audience, with the switch that lets them in', async () => {
    world.orgs = [org({ members: [person(me, 'admin'), person(outsider, 'member', { external: true })], memberCount: 2 })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jonas@partner.example');
    expect(dialog.querySelector('#tm-share-external')).toBeNull();
    // Another admin turned external members off meanwhile: the Team Service refuses the share, in the core's words.
    TestBed.inject(TeamsApi).createShare = () => {
      world.orgs = world.orgs.map((x) => ({ ...x, allowExternal: false, version: '8' }));
      return Promise.reject(new ApiError('conflict', 409, { title: 'Not allowed in this organization',
        detail: 'This company doesn\'t allow people outside its domains. An admin can turn on Allow external members under Company settings › Membership › Edit.' }));
    };
    await finishShare(dialog);
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('#tm-share-desc')?.textContent).toContain('Step 1 of 2');
    const alert = dialog.querySelector('[role="alert"]')!;
    expect(flatText(alert.querySelector('.gw-alert__title'))).toBe('The endpoint wasn\'t shared.');
    expect(flatText(alert.querySelector('.gw-alert__body'))).toBe('Acme admits only internal members. To let people from outside accept, turn on Allow external members, then share again.');
    expect(dialog.textContent).not.toContain('Company settings');
    const offered = dialog.querySelector<HTMLInputElement>('#tm-share-external')!;
    expect(offered.checked).toBe(false);

    // Turning it on clears the alert; sharing again works.
    confirm = allowingExternal;
    TestBed.inject(TeamsApi).createShare = (s) => (created.push(s), Promise.resolve(share({ title: s.title })));
    flipSwitch(offered, true);
    await settle();
    expect(actions).toEqual([{ kind: 'org-widen', org: ACME, change: { what: 'external' } }]);
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    await finishShare(dialog);
    expect(created).toHaveLength(1);
    expect(created[0].invitees).toEqual([{ address: 'jonas@partner.example', external: true }]);
  });

  it('a refusal of somebody as outside the company, where nobody outside may accept, names the share’s own switch', async () => {
    // What this computer read of Acme holds Jonas as one of its own; the Team Service knows better.
    world.orgs = [org({ members: [person(me, 'admin'), person(outsider)], memberCount: 2 })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'jonas@partner.example');
    dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.click();
    await settle();
    TestBed.inject(TeamsApi).createShare = () => Promise.reject(new ApiError('conflict', 409, { title: 'Not allowed in this organization',
      detail: 'This address isn\'t of the company\'s domains or tenants. Invite it as someone outside the company, which an admin allows under Company settings › Membership › Edit (Allow external members).' }));
    await finishShare(dialog);
    expect(dialog.querySelector('#tm-share-desc')?.textContent).toContain('Step 1 of 2');
    expect(flatText(dialog.querySelector('[role="alert"] .gw-alert__body'))).toBe('Someone you named is outside Acme. To share with them, turn on People outside my organization may accept.');
    expect(dialog.querySelector('#tm-share-external')).toBeNull();
    // Any other refusal says what the core said.
    TestBed.inject(TeamsApi).createShare = () => Promise.reject(new ApiError('conflict', 409, { title: 'Refused', detail: 'GateRook Teams refused the share.' }));
    await finishShare(dialog);
    expect(flatText(dialog.querySelector('[role="alert"] .gw-alert__body'))).toBe('GateRook Teams refused the share.');
  });

  it('the share’s card lists who was invited and hasn’t asked yet, until when, and Withdraw applies at once', async () => {
    world.shareInvitations = [
      { id: 'inv_000000000001', share: SHARE, address: 'dana@acme.example', external: false, expiresAt: '2026-11-05T12:00:00Z' },
      { id: 'inv_000000000002', share: SHARE, address: 'eve@elsewhere.example', external: true, expiresAt: '2026-11-05T12:00:00Z' },
      { id: 'inv_000000000003', share: 'sh_ZZZZZZZZZZZZZZZZZZZZZZ', address: 'zed@acme.example', external: false, expiresAt: '2026-11-05T12:00:00Z' },
    ];
    const el = await render();
    const table = el.querySelector('#tm-share-0-cap')!.closest('table')!;
    expect(flatText(el.querySelector('#tm-share-0-cap'))).toBe('People invited to Dev databases, and who can use it');
    const rows = Array.from(table.querySelectorAll<HTMLElement>('tbody tr')).map((r) => flatText(r));
    expect(rows).toEqual([
      `DA dana@acme.example Invited · until ${shortDate('2026-11-05T12:00:00Z', NOW, true)} Withdraw the invitation of dana@acme.example`,
      `EV eve@elsewhere.example External Invited · until ${shortDate('2026-11-05T12:00:00Z', NOW, true)} Withdraw the invitation of eve@elsewhere.example`,
    ]);
    // Nobody asked yet: their requests would wait at the top of the page.
    expect(el.textContent).toContain('Nobody has access yet');

    button(table.querySelector('tbody tr') as HTMLElement, 'Withdraw').click();
    await settle();
    expect(calls).toEqual([`withdraw-share-invitation ${SHARE} inv_000000000001`]);
    expect(actions).toEqual([]);
    expect(table.textContent).not.toContain('dana@acme.example');
    expect(toasts()).toEqual(['Invitation of dana@acme.example withdrawn | dana@acme.example can no longer ask for “Dev databases”.']);
  });

  it('withdrawing an invitation to a share says when the one to the organization still waits', async () => {
    world.orgs = [org({ memberCount: 2, invitations: [{ id: 'invite-op-1', address: 'dana@acme.example', external: false, team: null, until: '2026-11-04T12:00:00Z', invitedBy: me.email }] })];
    world.shareInvitations = [{ id: 'inv_000000000001', share: SHARE, address: 'dana@acme.example', external: false, expiresAt: '2026-11-05T12:00:00Z' }];
    world.shares = [share({ grants: [{ id: 'gr_CCCCCCCCCCCCCCCCCCCCCC', share: SHARE, person: 'Sam Lee', email: 'sam@acme.example', external: false, state: 'live', expiresAt: '2027-01-10T00:00:00Z', windowOpen: false, windowUntil: null, sessions: 0 }] })];
    const el = await render();
    const table = el.querySelector('#tm-share-0-cap')!.closest('table')!;
    // Who was invited comes first, then who can use it.
    expect(Array.from(table.querySelectorAll<HTMLElement>('tbody tr')).map((r) => flatText(r.querySelector('th')))).toEqual(['DA dana@acme.example', 'SL Sam Lee sam@acme.example']);
    expect(el.textContent).not.toContain('Nobody has access yet');
    button(table.querySelector('tbody tr') as HTMLElement, 'Withdraw').click();
    await settle();
    expect(toasts()).toEqual(['Invitation of dana@acme.example withdrawn | dana@acme.example still has an invitation to Acme. You can withdraw it in Team › Pending invitations.']);
  });

  it('a personal account: everyone it shares with is outside its organization, in production too', async () => {
    world.status = { ...status(), account: { ...status().account!, organization: null, email: 'pat@gmail.com' } };
    world.orgs = [org({ kind: 'group', sources: [] })];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'sam@gmail.com');
    const outside = dialog.querySelector<HTMLInputElement>('#tm-share-outside')!;
    expect(outside.checked).toBe(true);
    expect(outside.disabled).toBe(true);
    expect(dialog.querySelector('#tm-share-outside-hint')?.textContent).toContain('personal account');
    await finishShare(dialog);
    expect(created[0].invitees).toEqual([{ address: 'sam@gmail.com', external: true }]);

    created.length = 0;
    button(el, 'Share an endpoint').click();
    await settle();
    choose(dialog, '#tm-share-endpoint', 'incident-prod');
    const field = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    field.value = 'sam@gmail.com';
    field.dispatchEvent(new Event('input'));
    await settle();
    // Production is no exception any more: the switch stays on and fixed, and the share goes out.
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.checked).toBe(true);
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.disabled).toBe(true);
    await finishShare(dialog);
    expect(dialog.querySelector('#tm-share-endpoint-err')).toBeNull();
    expect(created[0].invitees).toEqual([{ address: 'sam@gmail.com', external: true }]);
  });

  it('production: an address on another domain pre-sets People outside my organization may accept, as elsewhere', async () => {
    const el = await render();
    const dialog = await sharing(el, 'incident-prod', 'sam@acme.example, priya@acme-labs.example');
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.checked).toBe(true);
    expect(dialog.textContent).not.toContain('Production stays inside your organization.');
    await finishShare(dialog);
    expect(created[0].invitees).toEqual([{ address: 'sam@acme.example', external: true }, { address: 'priya@acme-labs.example', external: true }]);
  });

  it('says what leaving approvals to the recipient means before sharing that way', async () => {
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    await settle();
    type(dialog, '#tm-share-people', sam.email);
    await reviewShare(dialog);
    dialog.querySelector<HTMLInputElement>('input[name="tm-share-preset"][value="all"]')!.click();
    dialog.querySelector<HTMLInputElement>('input[name="tm-share-approvals"][value="recipient"]')!.click();
    await settle();
    expect(dialog.textContent).toContain('You won\'t be asked.');
    expect(dialog.textContent).toContain('including 1 that can change data');
    expect(dialog.querySelector('#tm-share-tools-note')?.textContent).toContain('2 of 2 tools');
    await finishShare(dialog);
    expect(created[0]).toMatchObject({
      approvals: 'recipient',
      tools: [{ connection: 'dev-db', tool: 'sql_query', ceiling: 'READ_ONLY' }, { connection: 'dev-db', tool: 'sql_execute', ceiling: 'APPROVAL' }],
    });
  });

  it('shares nothing without an address, and says so', async () => {
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    await settle();
    await finishShare(dialog);
    expect(created).toEqual([]);
    expect(dialog.querySelector('#tm-share-people-err')?.textContent).toContain('Enter at least one email address.');
  });

  it('leaving approvals to the recipient: a Read only tool that can change data is counted, and Read says every call runs', async () => {
    // ssh_run runs read-only runbooks in Read only; its other runbooks wait for approval. Without approval they run.
    tools = [{ group: 'dev-vm', connection: 'dev-vm', env: 'dev', tools: [
      { name: 'ssh_logs_read', mode: 'READ_ONLY', readOnlyAllowed: true, annotations: { readOnlyHint: true }, declaredBy: null, readOnlyConfirmed: false },
      { name: 'ssh_run', mode: 'READ_ONLY', readOnlyAllowed: true, annotations: { readOnlyHint: false }, declaredBy: null, readOnlyConfirmed: false },
      { name: 'search', mode: 'READ_ONLY', readOnlyAllowed: true, annotations: { readOnlyHint: true }, declaredBy: 'some-mcp', readOnlyConfirmed: false },
    ] }];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'sam@acme.example');
    await reviewShare(dialog);
    expect(dialog.querySelector('#tm-share-tools-note')?.textContent).toContain('3 of 3 tools, 2 of them can change data');
    expect(dialog.querySelector<HTMLInputElement>('input[name="tm-share-approvals"][value="host"]')!.checked).toBe(true);
    dialog.querySelector<HTMLInputElement>('input[name="tm-share-approvals"][value="recipient"]')!.click();
    await settle();
    expect(dialog.querySelector<HTMLInputElement>('input[name="tm-share-preset"][value="read"]')!.checked).toBe(true);
    expect(dialog.textContent).toContain('including 2 that can change data');
    expect(dialog.querySelector('#tm-share-auto-hint')?.textContent).toContain('run as they are called');
  });

  it('a request to use a share now names the person by the share’s own record of them', async () => {
    world.shares = [share({ access: 'ask', grants: [{ id: 'gr_CCCCCCCCCCCCCCCCCCCCCC', share: SHARE, person: 'Jonas Weber', email: 'jonas@partner.example', external: true, state: 'live', expiresAt: '2027-01-10T00:00:00Z', windowOpen: false, windowUntil: null, sessions: 0 }] })];
    // The name in the request is the one the person chose for themself.
    world.inbox = inbox({ windows: [{ grant: 'gr_CCCCCCCCCCCCCCCCCCCCCC', share: SHARE, title: 'Dev databases', person: 'Priya Nair', at: '2026-10-22T12:28:00Z' }], count: 1 });
    const el = await render();
    const row = Array.from(el.querySelectorAll('li.gw-alert')).find((li) => li.textContent?.includes('wants to use'))!;
    // The address the identity provider vouched for names them; the name they chose stands beside it.
    expect(row.textContent).toContain('jonas@partner.example wants to use “Dev databases” now');
    expect(row.textContent).toContain('Jonas Weber');
    expect(row.textContent).toContain('External');
    expect(row.textContent).not.toContain('Priya Nair');
    expect(button(row as HTMLElement, '8 hours').textContent).toContain('for jonas@partner.example on Dev databases');
  });

  it('an account its identity provider no longer confirms keeps its shares in reach, with the deadline and a way back', async () => {
    world.status = { ...status(), account: { ...status().account!, state: 'revalidation-failed', revalidateBy: '2026-10-22T17:30:00Z' } };
    const el = await render();
    expect(el.textContent).toContain('Sign in again to keep sharing');
    expect(el.textContent).toContain('Everything you share stops in 5 h unless you sign in again.');
    expect(el.querySelector('#tm-share-0-title')?.textContent).toContain('Dev databases');
    button(el, 'Pause').click();
    await settle();
    expect(calls).toEqual([`pause ${SHARE}`]);
    button(el, 'Sign in again').click();
    await settle();
    expect(calls).toEqual([`pause ${SHARE}`, 'sign-in google same', 'open tsi_abc123def456']);
    expect(el.textContent).toContain('Finish signing in in your browser');
  });

  it('Reload finds a session that ended meanwhile and offers to sign in again', async () => {
    const el = await render();
    expect(el.querySelector('#tm-share-0-title')).not.toBeNull();
    world.status = { ...status(), account: { ...status().account!, state: 'session-ended' } };
    await (fixture.componentInstance as unknown as { load(): Promise<void> }).load();
    await settle();
    expect(el.querySelector('#tm-share-0-title')).toBeNull();
    expect(el.querySelector('#tm-signin-title')?.textContent).toContain('Sign in again to keep sharing');
    expect(button(el, 'Sign in again as alex@acme.example')).toBeTruthy();
  });

  it('recovers refused company reads with the same account and keeps independently available data', async () => {
    const api = TestBed.inject(TeamsApi);
    const problem = { type: 'urn:gaterook:teams:revalidation-required', title: 'Sign-in required', detail: 'Verify the current account.' };
    const refusal = new ApiError('conflict', 409, problem, problem);
    const organizations = vi.spyOn(api, 'orgs').mockRejectedValue(refusal);
    const devices = vi.spyOn(api, 'devices').mockRejectedValue(refusal);
    world.inbox = inbox({ complete: false });
    const el = await render();
    expect(el.textContent).not.toContain("That didn't work");
    expect(el.textContent).toContain('More may be waiting.');
    expect(el.querySelector('#tm-share-0-title')?.textContent).toContain('Dev databases');
    const signIn = button(el, 'Sign in again');
    expect(signIn.closest('[role="status"]')?.textContent).toContain(me.email);
    signIn.click();
    await settle();
    expect(calls).toContain('sign-in google same');
    const flow = 'tsi_abc123def456';
    organizations.mockResolvedValue(world.orgs);
    devices.mockResolvedValue(world.devices);
    world.inbox = inbox();
    world.flows[flow] = { id: flow, provider: 'google', state: 'signed-in', message: null, email: me.email };
    events.emit('team.sign-in', { id: flow, state: 'signed-in' });
    await settle();
    expect(el.textContent).not.toContain('Sign in again to keep sharing');
    expect(el.textContent).not.toContain('More may be waiting.');
    expect(TestBed.inject(TeamsStore).companies()).toEqual([{ id: ACME, name: 'Acme' }]);
    expect(el.querySelector('#tm-members-cap')).not.toBeNull();
  });

  it('refreshes the company page after silent identity verification without opening sign-in', async () => {
    const api = TestBed.inject(TeamsApi);
    const problem = { type: 'urn:gaterook:teams:revalidation-pending', title: 'Verifying sign-in' };
    const orgs = vi.spyOn(api, 'orgs').mockRejectedValue(new ApiError('conflict', 409, problem, problem));
    world.inbox = inbox({ complete: false });
    const el = await render();
    const banner = el.querySelector<HTMLElement>('#tm-signin-verification')!;
    expect(banner.querySelector('[role="status"]')?.textContent).toContain('Verifying your sign-in with Google.');
    expect(banner.textContent).toContain('Please wait.');
    expect(banner.querySelector('.gw-spinner')?.getAttribute('aria-hidden')).toBe('true');
    expect(el.textContent).not.toContain('More may be waiting.');
    expect(banner.querySelector('button')).toBeNull();
    expect(el.textContent).not.toContain("That didn't work");
    expect(el.textContent).not.toContain('Sign in again to keep sharing');
    orgs.mockResolvedValue(world.orgs);
    const account = world.status.account!;
    world.status = { ...world.status, account: { ...account, revalidateBy: new Date(Date.now() + 86400000).toISOString() } };
    await TestBed.inject(TeamsStore).refresh();
    await settle();
    expect(el.querySelector('#tm-signin-verification')).toBeNull();
    expect(el.textContent).toContain('More may be waiting.');
    expect(el.querySelector('#tm-members-cap')).not.toBeNull();
    expect(calls.some(call => call.startsWith('sign-in '))).toBe(false);
  });

  it('offers to continue a delayed Microsoft verification in the browser with the same account', async () => {
    const account = world.status.account!;
    world.status = { ...world.status, account: { ...account, provider: 'entra' }, device: { ...world.status.device!, provider: 'entra' } };
    const problem = { type: 'urn:gaterook:teams:revalidation-pending', title: 'Verifying sign-in' };
    vi.spyOn(TestBed.inject(TeamsApi), 'orgs').mockRejectedValue(new ApiError('conflict', 409, problem, problem));
    const el = await render();
    const banner = el.querySelector<HTMLElement>('#tm-signin-verification')!;
    expect(banner.textContent).toContain('Verifying your sign-in with Microsoft.');
    now.update(t => t + 60_000);
    await settle();
    expect(banner.textContent).toContain('GateRook will keep trying automatically.');
    expect(calls.some(call => call.startsWith('sign-in '))).toBe(false);
    button(banner, 'Continue in browser').click();
    await settle();
    expect(calls).toContain('sign-in entra same');
    expect(el.textContent).toContain('Finish signing in in your browser');
    expect(el.querySelector('#tm-signin-verification')).toBeNull();
    button(el, 'Cancel').click();
    await settle();
    expect(el.querySelector('#tm-signin-verification .gw-spinner')).not.toBeNull();
  });

  it('shows an independent read failure alongside the older core’s sign-in refusal', async () => {
    const api = TestBed.inject(TeamsApi);
    vi.spyOn(api, 'orgs').mockRejectedValue(new ApiError('conflict', 409, { title: 'Confirm the sign-in' }));
    vi.spyOn(api, 'devices').mockRejectedValue(new Error('The device directory is unavailable.'));
    const el = await render();
    expect(el.textContent).toContain('The device directory is unavailable.');
    expect(el.textContent).toContain('Sign in again to keep sharing');
    expect(el.textContent).not.toContain('More may be waiting.');
  });

  it('a control shows what is, also after a change that was refused', async () => {
    world.orgs = [org({ members: [person(me, 'admin'), person(sam)], memberCount: 2 })];
    confirm = () => Promise.reject(new Error('Changed meanwhile: The organization changed while this was being prepared. Look at it again.'));
    const el = await render();
    expect(roleShown(el, 'Sam Lee')).toBe('client');
    expect(roleItem(el, 'Sam Lee', 'client').getAttribute('aria-checked')).toBe('true');
    chooseRole(el, 'Sam Lee', 'admin');
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'admin', member: sam.id } }]);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('The organization changed while this was being prepared.');
    expect(roleShown(el, 'Sam Lee')).toBe('client');
  });

  it('the support address is text to copy, not a mail link the desktop app wouldn’t open', async () => {
    const el = await render();
    expect(el.querySelector('#tm-members-limit')?.textContent).toContain('support@gaterook.com');
    expect(el.querySelector('#tm-members-limit a')).toBeNull();
    expect(el.querySelector('#tm-members-limit button[aria-label="Copy the support address"]')).not.toBeNull();
  });

  it('signing out that fails is said in the dialog that asked, which stays open', async () => {
    const el = await render();
    (fixture.componentInstance as unknown as { askSignOutEverywhere(e: Event): void }).askSignOutEverywhere(new Event('click'));
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-confirm')!;
    expect(dialog.open).toBe(true);
    button(dialog, 'Sign out and remove this computer').click();
    await settle();
    expect(calls).toEqual(['sign-out true']);
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('The core is locked.');
  });
});



describe('what a teammate shares with the person', () => {
  it('a tool prefix is a short lower-case word and an underscore', () => {
    expect(['stage_', 's_', 'a1b2_'].every(validPrefix)).toBe(true);
    expect(['stage', 'Stage_', '1st_', '_', 'stage__', 'averyveryverylongprefix_', 'a b_'].some(validPrefix)).toBe(false);
  });

  it('says in the person’s words why a share ended', () => {
    const host = 'priya@acme.example';
    expect(endedBecause({ state: 'revoked', reason: 'source-revoked', host })).toBe('priya@acme.example stopped sharing it');
    expect(endedBecause({ state: 'revoked', reason: 'removed-here', host })).toBe('You removed it');
    expect(endedBecause({ state: 'revoked', reason: 'device-removed', host })).toBe('priya@acme.example removed the computer it was shared from');
    expect(endedBecause({ state: 'revoked', reason: 'this-device-removed', host })).toBe('You removed this computer from GateRook Teams');
    expect(endedBecause({ state: 'revoked', reason: 'another-account', host })).toBe('Another account signed in on this computer');
    expect(endedBecause({ state: 'revoked', reason: 'lease-lapsed', host })).toBe('priya@acme.example’s GateRook didn’t renew its lease in time');
    expect(endedBecause({ state: 'expired', reason: null, host })).toBe('Its time ran out');
    expect(endedBecause({ state: 'revoked', reason: 'something-new', host: null })).toBe('It ended');
    expect(endedBecause({ state: 'revoked', reason: 'org-deleted', host })).toBe('The organization it was shared in was deleted');
    expect(endedBecause({ state: 'revoked', reason: 'org-abandoned', host })).toBe('The organization it was shared in has no admin left who could run it');
    expect(endedBecause({ state: 'revoked', reason: 'member-removed', host })).toBe('You are no longer a member of the organization it was shared in');
    expect(endedBecause({ state: 'revoked', reason: 'team-left', host })).toBe('You are no longer in the team it was shared with');
    expect(endedBecause({ state: 'revoked', reason: 'host-ended', host })).toBe('This computer is no longer a host of the team it was given for');
    expect(endedBecause({ state: 'revoked', reason: 'account-deleted', host })).toBe('priya@acme.example deleted their GateRook Teams account');
  });

  it('an offer waits for the person with who shares, the security code and what it means', async () => {
    world.inbox = inbox({ offers: [{ ...OFFER, external: true, approvals: 'recipient', access: 'ask' }], count: 1 });
    const el = await render();
    const waiting = el.querySelector('[aria-label="Waiting for you"]')!;
    expect(waiting.textContent).toContain('Priya Nair shares “Stage analytics” with you');
    expect(waiting.textContent).toContain('priya@acme.example');
    expect(waiting.textContent).toContain('External');
    expect(waiting.textContent).toContain('11111 22222 33333');
    expect(waiting.textContent).toContain('this computer gets no credentials');
    expect(waiting.textContent).toContain('Calls that change data wait for your own approval here.');
    expect(waiting.textContent).toContain('They are asked before each use.');
    const hint = button(el, 'Accept').getAttribute('aria-describedby')!;
    expect(el.querySelector('#' + hint)?.textContent)
      .toContain('Accept sends a request from your signed-in account to the person who shared this endpoint.');
    expect(Array.from(waiting.querySelectorAll('.gw-btn--primary')).map((b) => b.textContent?.trim().split(/\s+/)[0])).toEqual(['Accept']);
  });

  it('accepts with the signed-in device and shows the pending request immediately', async () => {
    world.inbox = inbox({ offers: [OFFER], count: 1 });
    const el = await render();
    const accept = vi.spyOn(TestBed.inject(TeamsApi), 'acceptOffer').mockImplementation(async () => {
      world.inbox = inbox();
      world.received = [receivedShare({ id: 'req_abc123def456', grant: null, state: 'waiting', expiresAt: null })];
      return { id: 'req_abc123def456', state: 'confirmed', provider: 'google', message: null, email: null, kind: 'confirm' };
    });
    button(el, 'Accept').click();
    await settle();
    expect(accept).toHaveBeenCalledOnce();
    expect(calls.some((c) => c.startsWith('open '))).toBe(false);
    expect(el.querySelector('#received article')?.textContent).toContain('Waiting for priya@acme.example');
  });

  it('accepting names what was shown, confirms in the browser, then waits for the host in Endpoint sharing', async () => {
    world.inbox = inbox({ offers: [OFFER], count: 1 });
    const el = await render();
    button(el, 'Accept').click();
    await settle();
    expect(calls).toEqual(['accept inv_stage00000000000000001 dev_priya offer-hash cert-hash', 'open tsi_confirm00001']);
    expect(el.textContent).toContain('Confirm in your browser that it\'s you');
    expect(button(el, 'Accept').getAttribute('aria-disabled')).toBe('true');

    // The browser came back: the core sent the request, and the page shows it waiting.
    world.flows['tsi_confirm00001'] = { ...world.flows['tsi_confirm00001'], state: 'confirmed' };
    world.inbox = inbox();
    world.received = [receivedShare({ id: 'req_abc123def456', grant: null, state: 'waiting', expiresAt: null })];
    events.emit('team.sign-in', { id: 'tsi_confirm00001', state: 'confirmed' });
    await settle();
    expect(el.textContent).not.toContain('Confirm in your browser');
    expect(el.querySelector('#tm-waiting-title')).toBeNull();
    const card = el.querySelector('#received article')!;
    expect(card.textContent).toContain('Stage analytics');
    expect(card.textContent).toContain('Waiting for priya@acme.example');
    expect(card.textContent).toContain('11111 22222 33333');
    expect(el.querySelector('#teams-tab-received')?.textContent).toContain('1');
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it('says once that the share was asked for, not again each time Teams opens', async () => {
    world.inbox = inbox({ offers: [OFFER], count: 1 });
    const el = await render();
    button(el, 'Accept').click();
    await settle();
    world.flows['tsi_confirm00001'] = { ...world.flows['tsi_confirm00001'], state: 'confirmed' };
    world.inbox = inbox();
    world.received = [receivedShare({ id: 'req_abc123def456', grant: null, state: 'waiting', expiresAt: null })];
    events.emit('team.sign-in', { id: 'tsi_confirm00001', state: 'confirmed' });
    await settle();
    const asked = (): string[] => toasts().filter((t) => t.startsWith('You asked to use'));
    expect(asked()).toEqual(['You asked to use “Stage analytics” | priya@acme.example approves it on their computer. You can track it in Endpoint sharing › Shared with you.']);

    // Teams is opened again, later: the store still lives, and nothing is said twice.
    fixture.destroy();
    await render();
    expect(asked()).toHaveLength(1);
  });

  it('a confirmation that fails is said, and one the person cancels is taken back', async () => {
    world.inbox = inbox({ offers: [OFFER], count: 1 });
    const el = await render();
    button(el, 'Accept').click();
    await settle();
    world.flows['tsi_confirm00001'] = { ...world.flows['tsi_confirm00001'], state: 'failed', message: 'This invitation is for sam@acme.example.' };
    events.emit('team.sign-in', { id: 'tsi_confirm00001', state: 'failed' });
    await settle();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('This invitation is for sam@acme.example.');
    expect(el.textContent).not.toContain('Confirm in your browser');

    calls.length = 0;
    button(el, 'Accept').click();
    await settle();
    button(el, 'Cancel').click();
    await settle();
    expect(calls).toContain('cancel tsi_confirm00001');
    expect(el.textContent).not.toContain('Confirm in your browser');
  });

  it('in a browser, accepting is unavailable with its reason; declining works', async () => {
    world.inbox = inbox({ offers: [OFFER], count: 1 });
    desktop.confirmsTeamActions = false;
    const el = await render();
    const accept = button(el, 'Accept');
    expect(accept.getAttribute('aria-disabled')).toBe('true');
    expect(accept.getAttribute('aria-describedby')).toBe('tm-desktop-only');
    accept.click();
    await settle();
    expect(calls).toEqual([]);
    button(el.querySelector('[aria-label="Waiting for you"]') as HTMLElement, 'Decline').click();
    await settle();
    expect(calls).toEqual(['decline-offer inv_stage00000000000000001']);
  });

  it('an offer that doesn’t verify can only be declined', async () => {
    world.inbox = inbox({ offers: [{ ...OFFER, securityCode: null, device: null, offer: null, certificate: null, problem: 'This share doesn’t verify: the signature is not the host’s.' }], count: 0 });
    const el = await render();
    const waiting = el.querySelector('[aria-label="Waiting for you"]') as HTMLElement;
    expect(waiting.textContent).toContain('A share offered to you can\'t be accepted');
    expect(waiting.textContent).toContain('the signature is not the host’s');
    expect(Array.from(waiting.querySelectorAll('button')).map((b) => b.textContent?.trim().split(/\s+/)[0])).toEqual(['Decline']);
  });

  it('an approved share is added to an endpoint in a dialog, with a prefix the first time', async () => {
    world.received = [receivedShare()];
    const el = await render();
    const card = el.querySelector('#received article') as HTMLElement;
    expect(card.textContent).toContain('Approved');
    expect(card.textContent).toContain('priya@acme.example approved you');
    button(card, 'Add to an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-use')!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('Add “Stage analytics” to an endpoint');
    expect(dialog.textContent).toContain('can\'t be shared onwards, exported or published through the tunnel');
    expect(dialog.textContent).toContain('Forwarded calls go to priya@acme.example');

    // Nothing chosen: the dialog says what is missing and sends nothing.
    button(dialog, 'Add its tools').click();
    await settle();
    expect(dialog.textContent).toContain('Choose the endpoint to add its tools to.');
    expect(calls).toEqual([]);

    choose(dialog, '#tm-use-endpoint', 'dev');
    const prefix = dialog.querySelector<HTMLInputElement>('#tm-use-prefix')!;
    prefix.value = 'Stage';
    prefix.dispatchEvent(new Event('input'));
    await settle();
    button(dialog, 'Add its tools').click();
    await settle();
    expect(dialog.textContent).toContain('then an underscore');
    expect(calls).toEqual([]);
    prefix.value = 'stage_';
    prefix.dispatchEvent(new Event('input'));
    await settle();
    button(dialog, 'Add its tools').click();
    await settle();
    expect(calls).toEqual(['use gr_stage00000000000000001 dev stage_']);
    expect(dialog.open).toBe(false);

    // Added: where its tools are, who decides, and how to give it up.
    const added = el.querySelector('#received article') as HTMLElement;
    expect(added.textContent).toContain('Not connected');
    expect(added.textContent).toContain('GateRook retries the connection automatically while this share is active.');
    expect(added.querySelector('a[href="/endpoints/dev"]')).not.toBeNull();
    expect(added.textContent).toContain('Calls that need approval wait for priya@acme.example.');
    expect(button(added, 'Add to another endpoint')).toBeTruthy();
  });

  it('a share already in an endpoint keeps its prefix, and says when the person approves', async () => {
    world.received = [receivedShare({ state: 'added', connection: 'priya-stage-analytics', endpoints: ['dev'], connected: true, approvals: 'recipient' })];
    const el = await render();
    const card = el.querySelector('#received article') as HTMLElement;
    expect(card.textContent).toContain('Connected now. GateRook checks this connection regularly.');
    expect(card.textContent).toContain('Calls that change data wait for your approval here');
    button(card, 'Add to another endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-use')!;
    expect(dialog.querySelector('#tm-use-prefix')).toBeNull();
    expect(Array.from(dialog.querySelectorAll('#tm-use-endpoint option')).map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'incident-prod']);
    expect(dialog.textContent).toContain('left approving to you');
  });

  it('removing a share asks first; a request is taken back and an ended one cleared directly', async () => {
    world.received = [
      receivedShare({ state: 'added', connection: 'priya-stage-analytics', endpoints: ['dev'] }),
      receivedShare({ id: 'req_abc123def456', grant: null, title: 'Dev logs', state: 'waiting', expiresAt: null }),
      receivedShare({ id: 'gr_old0000000000000000001', title: 'Old share', state: 'revoked', reason: 'source-revoked', endedAt: '2026-10-20T09:00:00Z' }),
    ];
    const el = await render();
    expect(el.querySelector('#teams-tab-received')?.textContent).toContain('2');
    const [added, waiting] = Array.from(el.querySelectorAll<HTMLElement>('#received article'));
    button(added, 'Remove').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-confirm')!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('Remove “Stage analytics”?');
    expect(dialog.textContent).toContain('Its tools leave endpoint dev.');
    expect(calls).toEqual([]);
    button(dialog, 'Remove “Stage analytics”').click();
    await settle();
    expect(calls).toEqual(['remove-received gr_stage00000000000000001']);

    calls.length = 0;
    button(waiting.isConnected ? waiting : (el.querySelector('#received article') as HTMLElement), 'Take the request back').click();
    await settle();
    expect(calls).toEqual(['remove-received req_abc123def456']);

    calls.length = 0;
    const ended = el.querySelector('[aria-labelledby="tm-recv-ended-title"]') as HTMLElement;
    expect(ended.textContent).toContain('priya@acme.example stopped sharing it');
    button(ended, 'Clear').click();
    await settle();
    expect(calls).toEqual(['remove-received gr_old0000000000000000001']);
    expect(el.querySelector('#tm-received-none-title')).not.toBeNull();
  });

  it('a confirmation under way outlives the page: back on Teams, it still shows and can be cancelled', async () => {
    world.inbox = inbox({ offers: [OFFER], count: 1 });
    let el = await render();
    button(el, 'Accept').click();
    await settle();
    fixture.destroy();
    document.body.innerHTML = '';
    el = await render();
    expect(el.textContent).toContain('Then this computer asks priya@acme.example for “Stage analytics”');
    expect(button(el, 'Accept').getAttribute('aria-disabled')).toBe('true');
    button(el, 'Cancel').click();
    await settle();
    expect(calls).toContain('cancel tsi_confirm00001');
    expect(button(el, 'Accept').getAttribute('aria-disabled')).toBeNull();
  });

  it('reads what was received again when the core says it changed', async () => {
    const el = await render();
    expect(el.querySelector('#tm-received-none-title')).not.toBeNull();
    world.received = [receivedShare()];
    events.emit('team.received');
    await settle();
    expect(el.querySelector('#received article')?.textContent).toContain('Stage analytics');
  });
});

describe('share audience wizard', () => {
  const invitation = (address: string, team: string | null, until = '2026-12-01T00:00:00Z'): Org['invitations'][number] => ({
    id: 'inv-' + address, address, team, external: false, until, invitedBy: me.email,
  });
  async function openWizard(endpoint = 'dev'): Promise<HTMLDialogElement> {
    world.status = { ...world.status, participantRoles: true };
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dlg = el.querySelector<HTMLDialogElement>('#tm-share')!;
    await pick(dlg, 'tm-share-endpoint', endpoint);
    await settle();
    return dlg;
  }
  async function pick(dlg: HTMLElement, control: string, value: string): Promise<void> {
    const picker = dlg.querySelector<HTMLElement>('#' + control)!;
    if (control === 'tm-share-audience') picker.querySelector<HTMLInputElement>(`input[value="${value}"]`)!.click();
    else {
      picker.click();
      await settle();
      dlg.querySelector<HTMLButtonElement>(`#${control}-options [data-value="${value}"]`)!.click();
    }
    await settle();
  }
  const rows = (dlg: HTMLElement) => [...dlg.querySelectorAll<HTMLTableRowElement>('[aria-labelledby="tm-share-participants-title"] tbody tr')];
  const row = (dlg: HTMLElement, address: string) => rows(dlg).find((r) => r.textContent?.includes(address))!;
  const role = (dlg: HTMLElement, address: string, value: string) => row(dlg, address).querySelector<HTMLInputElement>('input[value="' + value + '"]')!;
  /** The shares the wizard made: each one an admin manages is the desktop's confirmed `share-create-hosts`. */
  const made = (): NewShare[] => actions.flatMap((a) => (a.kind === 'share-create-hosts' ? [a.change] : []));

  it('uses the two-step audience wizard for an administrator of a group', async () => {
    world.orgs = [org({ kind: 'group', name: 'Working group' })];
    const dlg = await openWizard();
    expect(dlg.querySelector('#tm-share-scope')?.textContent ?? dlg.querySelector('#tm-share-audience')?.textContent).toContain('Whole group');
    await reviewShare(dlg);
    expect(dlg.querySelector('#tm-share-desc')?.textContent).toContain('Step 2 of 2');
    expect(dlg.querySelector('input[name="tm-share-preset"]')).not.toBeNull();
  });

  it('requires a new audience review if the administrator loses their role on the second step', async () => {
    rolesWorld();
    const dlg = await openWizard();
    await reviewShare(dlg);
    world.orgs = [{ ...world.orgs[0], version: '8', role: 'member', access: 'host', key: key({ signsHere: false }) }];
    await (fixture.componentInstance as unknown as { load(): Promise<void> }).load();
    await settle();
    submit(dlg);
    await settle();
    expect(dlg.querySelector('#tm-share-desc')?.textContent).toContain('Step 1 of 2');
    expect(dlg.querySelector('#tm-share-endpoint')?.getAttribute('role')).toBe('combobox');
    expect(dlg.querySelector('#tm-share-audience')).toBeNull();
    expect(dlg.textContent).toContain('Review the audience again');
    expect(created).toEqual([]);
    expect(actions).toEqual([]);
  });

  it.each([false, true])('a sole source host explicitly chooses whether additional hosts may receive credentials (opted in: %s)', async allow => {
    rolesWorld();
    world.orgs = [{ ...world.orgs[0], hostApproval: 'admins' }];
    const dlg = await openWizard();
    button(dlg, 'Continue').click();
    await settle();
    role(dlg, priya.email, 'client').click();
    role(dlg, me.email, 'host').click();
    await settle();
    const toggle = dlg.querySelector<HTMLInputElement>('#tm-share-exchange')!;
    expect(toggle.checked).toBe(false);
    expect(dlg.querySelector('#tm-share-exchange-hint')?.textContent).toContain('The first copy comes from this computer.');
    if (allow) {
      toggle.click();
      await settle();
      confirm = async () => ({ done: false, answer: null });
      button(dlg, 'Share and authorize hosts').click();
      await settle();
      expect(created).toHaveLength(0);
      expect(dlg.open).toBe(true);
      confirm = async () => DONE;
    }
    button(dlg, allow ? 'Share and authorize hosts' : 'Share endpoint').click();
    await settle();
    // Either way the desktop confirms the share; only the opt-in lets hosts appointed later receive credentials.
    expect(actions.at(-1)).toMatchObject({ kind: 'share-create-hosts', org: ACME,
      change: { org: ACME, endpoint: 'dev', approvals: 'host' } });
    expect(made().at(-1)?.hostExchange).toBe(allow ? true : undefined);
    expect(created).toHaveLength(0);
    expect(dlg.open).toBe(false);
  });

  it('confirms credential delivery once when creating a share with another assigned host under administrator approval', async () => {
    rolesWorld();
    world.orgs = [{ ...world.orgs[0], hostApproval: 'admins' }];
    const dlg = await openWizard();
    button(dlg, 'Continue').click();
    await settle();
    expect(dlg.querySelector('#tm-share-exchange')).toBeNull();
    expect(dlg.textContent).toContain('deliver the same credentials to them while you’re offline');
    button(dlg, 'Share and authorize hosts').click();
    await settle();
    expect(actions).toContainEqual(expect.objectContaining({ kind: 'share-create-hosts', org: ACME,
      change: expect.objectContaining({ participants: expect.arrayContaining([{ address: priya.email, role: 'host' }]) }) }));
    expect(created).toHaveLength(0);
  });

  it.each([true, false])('makes a share it manages only through the desktop’s confirmation, whoever approves hosts (desktop: %s)', async withDesktop => {
    rolesWorld();
    if (!withDesktop) desktop = { ...desktop, teamActionResult: undefined, confirmsTeamActions: false };
    const dlg = await openWizard();
    button(dlg, 'Continue').click();
    await settle();
    // Only this computer hosts, so nothing leaves it; the people it lets in by themselves are what the person confirms.
    role(dlg, priya.email, 'client').click();
    await settle();
    confirm = async () => ({ done: true, answer: { share: SHARE } });
    button(dlg, 'Share endpoint').click();
    await settle();
    expect(created).toEqual([]);
    if (withDesktop) {
      expect(actions).toEqual([expect.objectContaining({ kind: 'share-create-hosts', org: ACME, change: expect.objectContaining({
        audience: { kind: 'organization', teams: [], addresses: [] }, participants: expect.arrayContaining([{ address: me.email, role: 'host' }]) }) })]);
      expect(dlg.open).toBe(false);
    } else {
      expect(actions).toEqual([]);
      expect(dlg.open).toBe(true);
      expect(dlg.querySelector('[role="alert"]')?.textContent).toContain('in the GateRook desktop app');
    }
  });

  it('reviews the full organization before creating, includes current invites and keeps the source out of invitees', async () => {
    rolesWorld();
    world.orgs = [{ ...world.orgs[0], invitations: [invitation('waiting@acme.example', null), invitation('expired@acme.example', null, '2025-12-01T00:00:00Z')] }];
    const dlg = await openWizard();
    expect(dlg.textContent).toContain('join this company later receive the share as clients');
    button(dlg, 'Continue').click();
    await settle();
    expect(made()).toEqual([]);
    expect(rows(dlg)).toHaveLength(4);
    // The admin sharing hosts from this computer unless they choose otherwise; the company's hosts host too.
    expect(role(dlg, me.email, 'host').checked).toBe(true);
    expect(role(dlg, priya.email, 'host').checked).toBe(true);
    expect(row(dlg, 'waiting@acme.example').textContent).toContain('Invited');
    expect(row(dlg, 'expired@acme.example')).toBeUndefined();
    role(dlg, priya.email, 'client').click();
    role(dlg, me.email, 'client').click();
    await settle();
    // Without a host, Share stays focusable and its tooltip says what makes it work.
    const share = button(dlg, 'Share endpoint');
    expect(share.disabled).toBe(false);
    expect(share.getAttribute('aria-disabled')).toBe('true');
    expect(share.getAttribute('aria-describedby')).toBe('tm-share-blocked');
    const tip = dlg.querySelector<HTMLElement>('#tm-share-blocked')!;
    expect(tip.getAttribute('role')).toBe('tooltip');
    expect(tip.classList).toContain('gw-tooltip__bubble');
    expect(tip.parentElement).toBe(share.parentElement);
    expect(share.parentElement!.classList).toContain('gw-tooltip');
    expect(tip.textContent).toBe('Choose Host for at least one participant in Share roles.');
    share.click();
    await settle();
    submit(dlg);
    await settle();
    expect(made()).toEqual([]);
    role(dlg, me.email, 'host').click();
    await settle();
    expect(share.getAttribute('aria-disabled')).toBeNull();
    expect(share.getAttribute('aria-describedby')).toBeNull();
    expect(dlg.querySelector('#tm-share-blocked')).toBeNull();
    button(dlg, 'Share endpoint').click();
    await settle();
    expect(made()).toHaveLength(1);
    expect(made()[0]).toMatchObject({
      mode: 'remote', team: null, audience: { kind: 'organization', teams: [], addresses: [] },
      participants: [
        { address: me.email, role: 'host' }, { address: priya.email, role: 'client' }, { address: jonas.email, role: 'client' },
        { address: 'waiting@acme.example', role: 'client' },
      ],
    });
    expect(made()[0].invitees.map((i) => i.address)).toEqual([priya.email, jonas.email, 'waiting@acme.example']);
  });

  it('combines selected teams, scoped invitations and the creator once each and retains role changes when going back', async () => {
    rolesWorld();
    const other = 'tm_support';
    const base = world.orgs[0];
    world.orgs = [{ ...base, members: [...base.members, person(sam)], teams: [
      { ...base.teams[0], members: base.teams[0].members.filter((m) => m.person.id !== me.id) },
      { ...base.teams[0], id: other, name: 'Support', members: [{ person: jonas, role: 'member' }, { person: sam, role: 'member' }] },
    ], invitations: [invitation('waiting@acme.example', other), invitation('outside@acme.example', null)] }];
    const dlg = await openWizard();
    await pick(dlg, 'tm-share-audience', 'teams');
    button(dlg, 'Continue').click();
    await settle();
    expect(dlg.querySelector('#tm-share-people-err')?.textContent).toContain('Choose at least one team');
    await pick(dlg, 'tm-share-teams', PLATFORM);
    await pick(dlg, 'tm-share-teams', other);
    button(dlg, 'Continue').click();
    await settle();
    expect(rows(dlg)).toHaveLength(5);
    expect(row(dlg, 'outside@acme.example')).toBeUndefined();
    role(dlg, sam.email, 'host').click();
    await settle();
    expect(dlg.querySelector('.gw-alert--warning')?.textContent).toContain(sam.email);
    expect(dlg.textContent).toContain('Authorize credential transfer');
    button(dlg, 'Back').click();
    await settle();
    expect(dlg.querySelector('[aria-label="Selected Teams"]')?.textContent).toContain('Support');
    button(dlg, 'Continue').click();
    await settle();
    expect(role(dlg, sam.email, 'host').checked).toBe(true);
    button(dlg, 'Share and authorize hosts').click();
    await settle();
    expect(made()[0].audience).toEqual({ kind: 'teams', teams: [PLATFORM, other], addresses: [] });
    expect(made()[0].team).toBeNull();
    expect(made()[0].participants?.filter((p) => p.role === 'host').map((p) => p.address)).toEqual([me.email, priya.email, sam.email]);
  });

  it('selects from the organization roster by search and allows only this computer to host production', async () => {
    rolesWorld();
    world.orgs = [{ ...world.orgs[0], invitations: [invitation('waiting@acme.example', null)] }];
    const dlg = await openWizard('incident-prod');
    await pick(dlg, 'tm-share-audience', 'people');
    const search = dlg.querySelector<HTMLInputElement>('#tm-share-people')!;
    const options = dlg.querySelector<HTMLElement>('#tm-share-people-options')!;
    type(dlg, '#tm-share-people', 'no-such@unknown.example');
    await settle();
    expect(options.querySelector('[role="option"]')).toBeNull();
    type(dlg, '#tm-share-people', 'WAITING');
    await settle();
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    type(dlg, '#tm-share-people', 'NAIR');
    await settle();
    expect(options.querySelectorAll('[role="option"]')).toHaveLength(1);
    await pick(dlg, 'tm-share-people', priya.email);
    button(dlg, 'Continue').click();
    await settle();
    expect(rows(dlg)).toHaveLength(3);
    expect(role(dlg, priya.email, 'host').disabled).toBe(true);
    expect(role(dlg, priya.email, 'client').checked).toBe(true);
    expect(role(dlg, me.email, 'host').checked).toBe(true);
    role(dlg, me.email, 'client').click();
    await settle();
    expect(button(dlg, 'Share endpoint').getAttribute('aria-disabled')).toBe('true');
    expect(dlg.querySelector('#tm-share-blocked')?.textContent).toBe('Choose Host for yourself in Share roles. Only this computer can host a production endpoint.');
    role(dlg, me.email, 'host').click();
    await settle();
    button(dlg, 'Share endpoint').click();
    await settle();
    expect(made()[0].audience).toEqual({ kind: 'people', teams: [], addresses: ['waiting@acme.example', priya.email] });
    expect(made()[0].participants?.map((p) => p.address)).toEqual([me.email, priya.email, 'waiting@acme.example']);
  });

  it('switches review to the serving host when a selected client becomes a host on the second step', async () => {
    rolesWorld();
    const dlg = await openWizard();
    await pick(dlg, 'tm-share-audience', 'people');
    await pick(dlg, 'tm-share-people', jonas.email);
    button(dlg, 'Continue').click();
    await settle();
    const advanced = dlg.querySelector<HTMLElement>('summary')!;
    advanced.click();
    await settle();
    const approvals = (value: string) => dlg.querySelector<HTMLInputElement>(`input[name="tm-share-approvals"][value="${value}"]`)!;
    approvals('recipient').click();
    await settle();
    expect(approvals('recipient').checked).toBe(true);
    role(dlg, jonas.email, 'host').click();
    await settle();
    expect(dlg.textContent).toContain('stored Vault KV values');
    expect(dlg.textContent).toContain('Clients receive tool results');
    expect(approvals('host').checked).toBe(true);
    expect(approvals('recipient').disabled).toBe(true);
    button(dlg, 'Share and authorize hosts').click();
    await settle();
    expect(made()[0]).toMatchObject({ mode: 'remote', approvals: 'host', participants: [
      { address: me.email, role: 'host' }, { address: jonas.email, role: 'host' },
    ] });
  });

  it('lets an endpoint with only approval tools reach permissions and blocks sharing until a tool is included', async () => {
    rolesWorld();
    tools = [{ group: 'dev-db', connection: 'dev-db', env: 'dev', tools: [
      { name: 'sql_execute', mode: 'APPROVAL', readOnlyAllowed: false, annotations: { readOnlyHint: false } },
    ] }];
    const dlg = await openWizard();
    button(dlg, 'Continue').click();
    await settle();
    expect(button(dlg, 'Share and authorize hosts').getAttribute('aria-disabled')).toBe('true');
    expect(dlg.querySelector('#tm-share-blocked')?.textContent).toBe('Choose at least one tool.');
    dlg.querySelector<HTMLInputElement>('input[name="tm-share-preset"][value="custom"]')!.click();
    await settle();
    const menuButton = dlg.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    menuButton.click();
    await settle();
    const menu = dlg.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu.querySelector<HTMLButtonElement>('[data-value="READ_ONLY"]')!.disabled).toBe(true);
    expect(menu.querySelector<HTMLButtonElement>('[data-value="BYPASS"]')!.disabled).toBe(true);
    menu.querySelector<HTMLButtonElement>('[data-value="APPROVAL"]')!.click();
    await settle();
    button(dlg, 'Share and authorize hosts').click();
    await settle();
    expect(made()[0].tools).toEqual([{ connection: 'dev-db', tool: 'sql_execute', ceiling: 'APPROVAL' }]);
  });

  it('applies a restrictive company copy policy to default hosts and future host authorization', async () => {
    rolesWorld();
    world.orgs = [{ ...world.orgs[0], hostApproval: 'admins' }];
    world.policy = { ...world.policy, modes: { remote: { dev: 'allowed' }, copy: { dev: 'not-allowed' } } };
    const dlg = await openWizard();
    button(dlg, 'Continue').click();
    await settle();
    expect(role(dlg, priya.email, 'host').disabled).toBe(true);
    expect(role(dlg, priya.email, 'client').checked).toBe(true);
    expect(role(dlg, me.email, 'host').checked).toBe(true);
    expect(dlg.querySelector('#tm-share-exchange')).toBeNull();
    expect(dlg.textContent).toContain('Company settings keep credentials on this computer.');
    role(dlg, me.email, 'client').click();
    await settle();
    expect(dlg.querySelector('#tm-share-blocked')?.textContent).toBe('Choose Host for yourself in Share roles. Company settings keep credentials on this computer.');
  });

  it('opens in the route company and selects the created share in the chosen destination', async () => {
    world.status = { ...world.status, participantRoles: true };
    world.orgs = [org(), org({ id: PARTNER, name: 'Partner' })];
    const el = await render({ company: PARTNER, companyView: 'shares' });
    button(el, 'Share an endpoint').click();
    await settle();
    const dlg = el.querySelector<HTMLDialogElement>('#tm-share')!;
    expect(dlg.querySelector<HTMLInputElement>('#tm-share-org')?.value).toBe('Partner');
    await pick(dlg, 'tm-share-org', ACME);
    await pick(dlg, 'tm-share-endpoint', 'dev');
    button(dlg, 'Continue').click();
    await settle();
    role(dlg, me.email, 'host').click();
    await settle();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    confirm = async () => ({ done: true, answer: { share: SHARE } });
    button(dlg, 'Share endpoint').click();
    await settle();
    expect(made()[0].org).toBe(ACME);
    expect(navigate).toHaveBeenCalledWith(['/companies', ACME, 'shares'], { queryParams: { selected: SHARE } });
  });

  it('keeps an unselected endpoint search from submitting the previous endpoint', async () => {
    const dlg = await openWizard();
    type(dlg, '#tm-share-endpoint', 'unknown-endpoint');
    await settle();
    button(dlg, 'Continue').click();
    await settle();
    expect(dlg.querySelector('#tm-share-endpoint-err')?.textContent).toContain('Choose the endpoint');
    expect(made()).toEqual([]);
  });

  it('starts the sharing admin as the host, so a share with just the source host needs no choice and no self-invitation', async () => {
    const dlg = await openWizard();
    button(dlg, 'Continue').click();
    await settle();
    expect(rows(dlg)).toHaveLength(1);
    expect(role(dlg, me.email, 'host').checked).toBe(true);
    expect(dlg.textContent).not.toContain('Choose a host to share this endpoint.');
    expect(button(dlg, 'Share endpoint').getAttribute('aria-disabled')).toBeNull();
    expect(dlg.querySelector('#tm-share-blocked')).toBeNull();
    button(dlg, 'Share endpoint').click();
    await settle();
    expect(made()[0].invitees).toEqual([]);
    expect(made()[0].participants).toEqual([{ address: me.email, role: 'host' }]);
  });

  // An admin's share invites each person as Acme's history marks them (Distribution.resolve), so the audience decides
  // what the company and the endpoint take: nothing in the dialog asks who may accept (the owner's decision of
  // 2026-11-21).
  const flat = (node: Element | null | undefined): string => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
  /** Jonas of Partner Co, an external member of Acme from before its external members were turned off. */
  const outsider: OrgPerson = { ...jonas, id: member('jonas-partner'), email: 'jonas@partner.example', organization: 'partner.example' };

  it('an admin’s share asks nothing about people outside the organization', async () => {
    world.orgs = [org({ members: [person(me, 'admin'), person(sam), person(outsider, 'member', { external: true })], memberCount: 3 })];
    const dlg = await openWizard();
    expect(dlg.querySelector('#tm-share-outside')).toBeNull();
    expect(dlg.querySelector('#tm-share-external')).toBeNull();
    button(dlg, 'Continue').click();
    await settle();
    expect(dlg.querySelector('#tm-share-desc')?.textContent).toContain('Step 2 of 2');
  });

  it('an admin sharing with someone marked External is offered Allow external members on Continue where the company admits none', async () => {
    world.orgs = [org({ allowExternal: false, members: [person(me, 'admin'), person(sam), person(outsider, 'member', { external: true })], memberCount: 3 })];
    confirm = (a) => {
      if (a.kind === 'org-widen' && a.change.what === 'external') world.orgs = world.orgs.map((x) => ({ ...x, allowExternal: true, version: '8' }));
      return Promise.resolve(DONE);
    };
    const dlg = await openWizard();
    // Nothing is said before Continue.
    expect(dlg.querySelector('#tm-share-external')).toBeNull();
    button(dlg, 'Continue').click();
    await settle();
    expect(dlg.querySelector('#tm-share-desc')?.textContent).toContain('Step 1 of 2');
    expect(flat(dlg.querySelector('#tm-share-people-err'))).toBe('Acme admits only internal members. Turn on Allow external members, or choose an audience without Jonas Weber.');
    const offered = dlg.querySelector<HTMLInputElement>('#tm-share-external')!;
    expect(offered.checked).toBe(false);
    expect(offered.disabled).toBe(false);
    expect(offered.getAttribute('aria-describedby')).toBe('tm-share-external-hint');

    offered.checked = true;
    offered.dispatchEvent(new Event('change'));
    await settle();
    expect(actions).toEqual([{ kind: 'org-widen', org: ACME, change: { what: 'external' } }]);
    expect(dlg.open).toBe(true);
    expect(dlg.querySelector<HTMLInputElement>('#tm-share-external')!.checked).toBe(true);
    expect(dlg.querySelector('#tm-share-people-err')).toBeNull();
    button(dlg, 'Continue').click();
    await settle();
    expect(dlg.querySelector('#tm-share-desc')?.textContent).toContain('Step 2 of 2');
  });

  it('an audience without anyone marked External needs nothing of a company that admits none, whatever their domains', async () => {
    // Priya signs in at another domain of Acme's and is one of its own: no External mark, so nothing to turn on.
    const labs: OrgPerson = { ...priya, id: member('priya-labs'), email: 'priya@acme-labs.example', organization: 'acme-labs.example' };
    world.orgs = [org({ allowExternal: false, members: [person(me, 'admin'), person(labs), person(outsider, 'member', { external: true })], memberCount: 3,
      teams: [{ id: PLATFORM, org: ACME, name: 'Platform', role: 'member', access: 'admin',
        members: [{ person: me, role: 'member' }, { person: labs, role: 'member', access: 'client' }] }] })];
    const dlg = await openWizard();
    await pick(dlg, 'tm-share-audience', 'teams');
    await pick(dlg, 'tm-share-teams', PLATFORM);
    button(dlg, 'Continue').click();
    await settle();
    expect(dlg.querySelector('#tm-share-people-err')).toBeNull();
    expect(dlg.querySelector('#tm-share-external')).toBeNull();
    expect(dlg.querySelector('#tm-share-desc')?.textContent).toContain('Step 2 of 2');
  });

  it('the people an admin chooses from show who is marked External', async () => {
    world.orgs = [org({ members: [person(me, 'admin'), person(sam), person(outsider, 'member', { external: true })], memberCount: 3 })];
    const dlg = await openWizard();
    await pick(dlg, 'tm-share-audience', 'people');
    dlg.querySelector<HTMLElement>('#tm-share-people')!.click();
    await settle();
    expect(flat(dlg.querySelector('#tm-share-people-options [data-value="jonas@partner.example"]'))).toContain('External');
    expect(flat(dlg.querySelector('#tm-share-people-options [data-value="sam@acme.example"]'))).not.toContain('External');
  });

  it('a policy that keeps outside people out restricts an environment to internal members; production alone doesn’t', async () => {
    world.orgs = [org({ members: [person(me, 'admin'), person(sam), person(outsider, 'member', { external: true })], memberCount: 3 })];
    // By default people outside may use production too (the owner's decision of 2026-11-21): nothing stops the share.
    let dlg = await openWizard('incident-prod');
    button(dlg, 'Continue').click();
    await settle();
    expect(dlg.querySelector('#tm-share-people-err')).toBeNull();

    // Acme's policy keeps people outside it out of production shares: the audience with Jonas is stopped.
    fixture.destroy();
    document.body.innerHTML = '';
    world.policy = { ...policy(), sharing: { enabled: true, external: { dev: 'allowed', stage: 'allowed', prod: 'not-allowed' } } };
    dlg = await openWizard('incident-prod');
    button(dlg, 'Continue').click();
    await settle();
    expect(flat(dlg.querySelector('#tm-share-people-err'))).toBe('This endpoint is restricted to internal members. Choose an audience without Jonas Weber.');
    expect(dlg.querySelector('#tm-share-external')).toBeNull();
    expect(made()).toEqual([]);

    // Acme's policy keeps people outside it out of dev shares: the same, and turning external members on wouldn't help.
    fixture.destroy();
    document.body.innerHTML = '';
    world.orgs = [org({ allowExternal: false, members: [person(me, 'admin'), person(sam), person(outsider, 'member', { external: true })], memberCount: 3 })];
    world.policy = { ...policy(), sharing: { enabled: true, external: { dev: 'not-allowed', stage: 'allowed', prod: 'not-allowed' } } };
    dlg = await openWizard();
    button(dlg, 'Continue').click();
    await settle();
    expect(flat(dlg.querySelector('#tm-share-people-err'))).toBe('This endpoint is restricted to internal members. Choose an audience without Jonas Weber.');
    expect(dlg.querySelector('#tm-share-external')).toBeNull();
  });
});

describe('copies', () => {
  it('a copy is offered as a copy: its credentials come sealed and it runs on this computer', async () => {
    world.inbox = inbox({ offers: [{ ...OFFER, mode: 'copy', approvals: 'recipient' }], count: 1 });
    const el = await render();
    const waiting = el.querySelector('[aria-label="Waiting for you"]') as HTMLElement;
    expect(waiting.textContent).toContain('shares a copy of “Stage analytics” with you');
    expect(waiting.textContent).toContain('credentials sealed here');
    expect(waiting.textContent).toContain('renews its lease');
  });

  it('a copy that arrived is reviewed without its settings and added under a name', async () => {
    world.received = [receivedShare({ mode: 'copy', approvals: 'recipient', copy: { version: 1, hash: 'pkg-hash-1', applied: null, endpoint: null, suspended: false, leaseUntil: '2026-10-29T12:00:00Z', update: false } })];
    const el = await render();
    const card = el.querySelector('#received article') as HTMLElement;
    expect(card.textContent).toContain('Ready to add');
    button(card, 'Add to GateRook').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-copy')!;
    expect(dialog.open).toBe(true);
    expect(calls).toEqual(['copy-preview gr_stage00000000000000001']);
    expect(dialog.textContent).toContain('a private network');
    expect(dialog.textContent).toContain('2 tools');
    expect(dialog.textContent).toContain('It reaches more than the internet from here.');
    const slug = dialog.querySelector<HTMLInputElement>('#tm-copy-slug')!;
    expect(slug.value).toBe('stage-share');
    slug.value = 'dev';
    slug.dispatchEvent(new Event('input'));
    await settle();
    button(dialog, 'Add to GateRook').click();
    await settle();
    expect(dialog.textContent).toContain('has that name already');
    slug.value = 'priya-stage';
    slug.dispatchEvent(new Event('input'));
    await settle();
    button(dialog, 'Add to GateRook').click();
    await settle();
    expect(calls).toEqual(['copy-preview gr_stage00000000000000001', 'add-copy gr_stage00000000000000001 priya-stage 1 pkg-hash-1']);
    expect(dialog.open).toBe(false);
    const added = el.querySelector('#received article') as HTMLElement;
    expect(added.textContent).toContain('On this computer');
    expect(added.querySelector('a[href="/endpoints/priya-stage"]')).not.toBeNull();
    expect(added.textContent).toContain('You can\'t see, change or pass them on');
  });

  it('a copy held as a host says it serves the clients by remote access; a copy of no host says it goes nowhere', async () => {
    const copy = { version: 1, hash: 'pkg-hash-1', applied: 1, endpoint: 'priya-stage', suspended: false, leaseUntil: '2026-10-29T12:00:00Z', update: false };
    world.received = [receivedShare({ mode: 'copy', state: 'added', approvals: 'recipient', copy: { ...copy, hosted: true } })];
    let el = await render();
    let card = el.querySelector('#received article') as HTMLElement;
    expect(card.textContent).toContain('As a host you serve its endpoint to your clients by remote access; it can\'t be exported, backed up or published through the tunnel.');
    expect(card.textContent).not.toContain('can\'t be shared onwards');
    fixture.destroy();
    document.body.innerHTML = '';
    world.received = [receivedShare({ mode: 'copy', state: 'added', approvals: 'recipient', copy: { ...copy, hosted: false } })];
    el = await render();
    card = el.querySelector('#received article') as HTMLElement;
    expect(card.textContent).toContain('A copy\'s endpoint can\'t be shared onwards, exported, backed up or published through the tunnel.');
  });

  it('adding a copy held as a host says its endpoint serves the clients', async () => {
    world.received = [receivedShare({ mode: 'copy', approvals: 'recipient', copy: { version: 1, hash: 'pkg-hash-1', applied: null, endpoint: null, suspended: false, leaseUntil: '2026-10-29T12:00:00Z', update: false, hosted: true } })];
    const el = await render();
    button(el.querySelector('#received article') as HTMLElement, 'Add to GateRook').click();
    await settle();
    expect(el.querySelector('#tm-copy-slug-hint')?.textContent).toContain('as a host you serve it to your clients by remote access. It can\'t be exported, backed up or published through the tunnel.');
  });

  it('adding a copy an admin’s share gives this computer to host is the desktop’s confirmed action, named by ids', async () => {
    const assignment = { root: 'sh_' + 'R'.repeat(22), revision: 1, audience: { kind: 'organization' as const, teams: [], addresses: [] },
      participants: [{ address: 'me@acme.example', role: 'host' as const }] };
    world.received = [receivedShare({ mode: 'copy', approvals: 'recipient', assignment, copy: { version: 1, hash: 'pkg-hash-1', applied: null, endpoint: null, suspended: false, leaseUntil: '2026-10-29T12:00:00Z', update: false, hosted: true } })];
    const el = await render();
    button(el.querySelector('#received article') as HTMLElement, 'Add to GateRook').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-copy')!;
    button(dialog, 'Add to GateRook').click();
    await settle();
    expect(actions).toEqual([{ kind: 'copy-host', grant: 'gr_stage00000000000000001', copy: { endpoint: 'stage-share', version: 1, hash: 'pkg-hash-1' } }]);
    expect(calls).toEqual(['copy-preview gr_stage00000000000000001']);
    expect(dialog.open).toBe(false);
  });

  it('a share added to an endpoint is counted as its host counted it: its tools and its endpoint’s own', () => {
    expect(addedTitle({ tools: 6, endpointTools: 3, endpoint: 'carol-shop' }, 'bob-shop')).toBe('3 tools of “bob-shop” and its endpoint’s own are in carol-shop');
    expect(addedTitle({ tools: 4, endpointTools: 3, endpoint: 'stock' }, 'inventory')).toBe('1 tool of “inventory” and its endpoint’s own are in stock');
    expect(addedTitle({ tools: 1, endpoint: 'dev' }, 'Stage')).toBe('1 tool of “Stage” is in dev');
    expect(addedTitle({ tools: 2, endpointTools: 0, endpoint: 'dev' }, 'Stage')).toBe('2 tools of “Stage” are in dev');
  });

  it('approving a request for a copy says a sealed copy goes to them, and that revoking deletes it', async () => {
    world.shares = [share({ mode: 'copy', approvals: 'recipient' })];
    world.inbox = inbox({ requests: [request], count: 1 });
    const el = await render();
    button(el, 'Approve').click();
    await settle();
    const toasts = TestBed.inject(ToastService).toasts();
    expect(toasts.at(-1)?.body).toBe('A sealed copy goes to their GateRook and runs there. Revoking their access in Endpoint sharing removes the copy from their computer.');
  });

  it('Invite people asks for the role they take once they join, a client unless the admin says otherwise', async () => {
    const el = await render();
    const role = el.querySelector<HTMLSelectElement>('#tm-invite-role')!;
    expect(role.value).toBe('client');
    expect(Array.from(role.options).map((o) => o.value)).toEqual(['client', 'host', 'admin']);
    expect(el.querySelector('#tm-invite-role-hint')?.textContent).toBe('Clients use shared endpoints through a host and never hold credentials.');
    expect(el.querySelector('#tm-invite-hint')?.textContent).not.toContain('They join as clients.');
  });

  it('a member’s role and their host status stand stacked in one cell', async () => {
    rolesWorld();
    const el = await render();
    const trigger = roleTrigger(el, 'Priya Nair');
    expect(trigger).not.toBeNull();
    const stack = trigger!.closest('.gw-stack')!;
    expect(stack.classList.contains('gw-stack')).toBe(true);
    expect(stack.classList.contains('gw-stack--sm')).toBe(true);
    expect(stack.querySelector('.gw-status')).not.toBeNull();
  });

  it('the Share dialog says teammates see what its tools return, not how its connections are set up', async () => {
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    expect(el.querySelector('#tm-share-desc')?.textContent).toContain('Step 1 of 2');
    expect(el.querySelector('#tm-share-privacy')?.textContent).toContain('credentials and connection settings stay on this computer');
  });

  it('the Share dialog offers an endpoint made after the page loaded', async () => {
    const el = await render();
    world.endpoints = [...world.endpoints, { slug: 'alice-inventory', env: 'dev' }];
    button(el, 'Share an endpoint').click();
    await settle();
    const options = Array.from(el.querySelectorAll<HTMLElement>('#tm-share-endpoint-options [role="option"]')).map(o => o.dataset['value']);
    expect(options).toContain('alice-inventory');
  });

  it('a host sharing a copy’s endpoint with its team leaves out the person the copy came from', async () => {
    rolesWorld();
    const o = world.orgs[0];
    world.orgs = [{ ...o, role: 'member', access: 'host',
      members: [...o.members.map((m) => (m.person.id === me.id ? { ...m, role: 'member', access: 'host' as const, hostTeam: PLATFORM } : m)),
        { person: { id: 'ac_alice', name: 'Alice Adams', email: 'alice@acme.example', organization: 'acme.example', provider: 'google' }, role: 'owner', external: false, state: 'active', access: 'admin' as const, hostTeam: null }],
      teams: o.teams.map((t) => ({ ...t, access: 'host' as const, members: [...t.members, { person: { id: 'ac_alice', name: 'Alice Adams', email: 'alice@acme.example', organization: 'acme.example', provider: 'google' }, role: 'member' }] })) }];
    world.proxies = [];
    world.endpoints = [...world.endpoints, { slug: 'alice-inventory', env: 'dev' }];
    world.received = [receivedShare({ host: 'alice@acme.example', hostName: 'Alice Adams', mode: 'copy', state: 'added', approvals: 'recipient',
      copy: { version: 1, hash: 'h', applied: 1, endpoint: 'alice-inventory', suspended: false, leaseUntil: '2026-10-29T12:00:00Z', update: false, hosted: true } })];
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'alice-inventory');
    choose(dialog, '#tm-share-team', PLATFORM);
    await settle();
    const people = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value;
    expect(people).toContain('jonas@acme.example');
    expect(people).not.toContain('alice@acme.example');
  });

  const flat = (node: Element | null | undefined): string => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

  it('a copy names what goes sealed from this computer and what stays, and shares with the plan shown', async () => {
    rolesWorld();
    world.transfers = { digest: 'plan-digest-1', connections: [
      { connection: 'dev-db', type: 'postgres', sends: ['the SSH key of its tunnel from ~/.ssh/id_ed25519'], skip: null },
      { connection: 'gke-dev', type: 'kubernetes', sends: [], skip: 'its kubeconfig signs in with gke-gcloud-auth-plugin, a program on this computer' },
    ] };
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    choose(dialog, '#tm-share-team', PLATFORM);
    await settle();
    expect(dialog.querySelector('#tm-share-privacy')?.textContent).toContain('A sealed copy runs on the host’s computer.');
    // Step 1 asks nothing of this: the plan follows the tools chosen on the review step.
    expect(dialog.querySelector('#tm-share-left-out')).toBeNull();
    await reviewShare(dialog);
    expect(calls).toContain('transfers dev dev-db/sql_query');
    expect(flat(dialog.querySelector('#tm-share-transfers'))).toContain('dev-db: the SSH key of its tunnel from ~/.ssh/id_ed25519.');
    const left = dialog.querySelector('#tm-share-left-out')!;
    expect(flat(left.querySelector('.gw-alert__title'))).toBe('1 service stays on this computer');
    expect(flat(left)).toContain('gke-dev: its kubeconfig signs in with gke-gcloud-auth-plugin, a program on this computer.');
    expect(flat(left)).toContain('Sharing leaves it out');
    submit(dialog);
    await settle();
    expect(created).toHaveLength(1);
    expect(created[0].transfers).toBe('plan-digest-1');
  });

  it('a copy that takes nothing from this computer shows nothing more, and a remote share asks nothing', async () => {
    rolesWorld();
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    choose(dialog, '#tm-share-team', PLATFORM);
    await settle();
    await reviewShare(dialog);
    expect(dialog.querySelector('#tm-share-transfers')).toBeNull();
    expect(dialog.querySelector('#tm-share-left-out')).toBeNull();
    submit(dialog);
    await settle();
    expect(created[0].transfers).toBeUndefined();

    // Through this computer nothing moves: no plan is asked for.
    calls.length = 0;
    button(el, 'Share an endpoint').click();
    await settle();
    choose(dialog, '#tm-share-endpoint', 'dev');
    await settle();
    await reviewShare(dialog);
    expect(calls.filter((c) => c.startsWith('transfers'))).toEqual([]);
  });

  it('a plan that changed while sharing is read again, and nothing is shared', async () => {
    rolesWorld();
    world.transfers = { digest: 'plan-digest-1', connections: [
      { connection: 'dev-db', type: 'postgres', sends: ['the SSH key from ~/.ssh/id_ed25519'], skip: null }] };
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    choose(dialog, '#tm-share-team', PLATFORM);
    await settle();
    await reviewShare(dialog);
    TestBed.inject(TeamsApi).createShare = () => Promise.reject(new ApiError('conflict', 409, { title: 'What goes changed',
      detail: 'What goes with the copy changed while you were sharing. Look at it again, then share.' }));
    world.transfers = { digest: 'plan-digest-2', connections: [
      { connection: 'dev-db', type: 'postgres', sends: ['the SSH key from ~/.ssh/id_other'], skip: null }] };
    submit(dialog);
    await settle();
    expect(dialog.open).toBe(true);
    expect(flat(dialog.querySelector('#tm-share-transfers'))).toContain('the SSH key from ~/.ssh/id_other');
    expect(dialog.textContent).toContain('What the copy takes from this computer changed. Look at it again, then share.');
  });

  it('a copy whose lease ran out says so, and a later version waits for an update', async () => {
    world.received = [receivedShare({ id: 'gr_lapsed0000000000000001', mode: 'copy', state: 'added', endpoints: ['priya-stage'], copy: { version: 2, hash: 'pkg-hash-2', applied: 1, endpoint: 'priya-stage', suspended: true, leaseUntil: '2026-10-21T12:00:00Z', update: true } })];
    const el = await render();
    const card = el.querySelector('#received article') as HTMLElement;
    expect(card.textContent).toContain('Lease ran out');
    expect(card.textContent).toContain('serves nothing until priya@acme.example\'s GateRook renews it');
    button(card, 'Update').click();
    await settle();
    const confirmDialog = el.querySelector<HTMLDialogElement>('#tm-confirm')!;
    expect(confirmDialog.textContent).toContain('Update “Stage analytics”?');
    button(confirmDialog, 'Update').click();
    await settle();
    expect(calls).toContain('update-copy gr_lapsed0000000000000001 2 pkg-hash-2');
  });

  it('an admin sharing with a team that has a host gives the host a sealed copy, never in production', async () => {
    rolesWorld();
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    await settle();
    choose(dialog, '#tm-share-team', PLATFORM);
    await settle();
    expect(dialog.querySelector('#tm-share-route')?.textContent).toContain('Priya Nair hosts Platform. Their GateRook gets a sealed copy of dev and runs its tools for the team. Their computer must be able to reach its services.');
    expect(dialog.querySelector('#tm-appr-location')).toBeNull();
    expect(dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value).toBe('priya@acme.example');
    expect(dialog.textContent).toContain('The credentials go with the copy.');
    expect(dialog.querySelector('input[name="tm-share-mode"]')).toBeNull();
    expect(dialog.querySelector('#tm-share-ask')).toBeNull();
    await finishShare(dialog);
    expect(created[0]).toMatchObject({ endpoint: 'dev', team: PLATFORM, mode: 'copy', access: 'anytime', invitees: [{ address: 'priya@acme.example' }] });

    // Production: through this computer, whoever hosts the team.
    button(el, 'Share an endpoint').click();
    await settle();
    choose(dialog, '#tm-share-endpoint', 'incident-prod');
    await settle();
    choose(dialog, '#tm-share-team', PLATFORM);
    await settle();
    expect(dialog.querySelector('#tm-share-route')?.textContent).toContain('Production is shared through this computer only');
    expect(dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value).toBe('priya@acme.example, jonas@acme.example');
    await reviewShare(dialog);
    expect(dialog.textContent).toContain('Who approves their calls');
    expect(dialog.querySelector('#tm-appr-location')?.textContent).toContain('this computer hosts the endpoint and runs its tools');
  });

  it('the people follow the team and the mode until the person types their own', async () => {
    rolesWorld();
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    const people = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    await settle();
    choose(dialog, '#tm-share-team', PLATFORM);
    await settle();
    expect(people.value).toBe('priya@acme.example');
    choose(dialog, '#tm-share-endpoint', 'incident-prod');
    await settle();
    expect(people.value).toBe('priya@acme.example, jonas@acme.example');
    choose(dialog, '#tm-share-endpoint', 'dev');
    await settle();
    expect(people.value).toBe('priya@acme.example');

    // Typed: a copy still goes to the host only, and the people stay as typed.
    people.value = 'priya@acme.example, jonas@acme.example';
    people.dispatchEvent(new Event('input'));
    await settle();
    await finishShare(dialog);
    expect(created).toEqual([]);
    expect(dialog.textContent).toContain('The copy goes to Priya Nair only');
    choose(dialog, '#tm-share-team', '');
    await settle();
    expect(people.value).toBe('priya@acme.example, jonas@acme.example');
    await finishShare(dialog);
    expect(created[0]).toMatchObject({ mode: 'remote', team: null });
  });

  it('a team without a host is served by this computer, and its members are filled in', async () => {
    rolesWorld();
    world.proxies = [];
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    await settle();
    choose(dialog, '#tm-share-team', PLATFORM);
    await settle();
    expect(dialog.querySelector('#tm-share-route')?.textContent).toContain('Its clients use it through this computer while Platform has no host.');
    expect(dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value).toBe('priya@acme.example, jonas@acme.example');
    expect(dialog.textContent).not.toContain('The credentials go with the copy.');
  });

  it('a host chooses among the teams they are in, whichever they host, and never everyone', async () => {
    rolesWorld();
    const o = world.orgs[0];
    const design = `tm_${'Design'.padEnd(22, 'A')}`;
    const sales = `tm_${'Sales'.padEnd(22, 'A')}`;
    world.orgs = [{ ...o, role: 'member', access: 'host',
      members: o.members.map((m) => (m.person.id === me.id ? { ...m, role: 'member', access: 'host' as const, hostTeam: PLATFORM } : m)),
      teams: [...o.teams.map((t) => ({ ...t, access: 'host' as const })),
        { id: design, org: ACME, name: 'Design', role: 'member', access: 'client' as const, members: [{ person: me, role: 'member' }, { person: jonas, role: 'member', access: 'client' as const }] },
        { id: sales, org: ACME, name: 'Sales', role: null, access: 'client' as const, members: [{ person: priya, role: 'member' }] }] }];
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    await settle();
    const team = dialog.querySelector<HTMLSelectElement>('#tm-share-team')!;
    expect(Array.from(team.options).map((x) => x.textContent?.trim())).toEqual(['Platform', 'Design']);
    choose(dialog, '#tm-share-team', design);
    await settle();
    const route = dialog.querySelector('#tm-share-route')?.textContent ?? '';
    expect(route).toContain('They use it through this computer.');
    expect(route).not.toContain('Clients use');
    expect(route).not.toContain('takes an admin');
    expect(dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value).toBe('jonas@acme.example');
  });

  it('a client shares nothing, and is told who can', async () => {
    world.orgs = [org({ role: 'member', access: 'client', members: [person(me), person(priya, 'admin')], key: key({ signsHere: false, admins: [{ device: PRIYA_AIR, member: priya.id, address: priya.email, thisComputer: false }] }) })];
    world.shares = [];
    const el = await render();
    expect(offersSharing(el)).toBe(false);
    expect(el.textContent).toContain('Company admins and hosts share endpoints.');
    expect(created).toEqual([]);
  });

  it('a copy share shows who holds the copy and until when its lease runs', async () => {
    world.shares = [share({ mode: 'copy', approvals: 'recipient', grants: [
      { id: 'gr_1', share: SHARE, person: 'Sam Lee', email: 'sam@acme.example', external: false, state: 'live', expiresAt: '2027-01-10T00:00:00Z', windowOpen: false, windowUntil: null, sessions: 0, leaseUntil: '2026-10-29T12:00:00Z', delivered: true },
      { id: 'gr_2', share: SHARE, person: 'Jo Park', email: 'jo@acme.example', external: false, state: 'live', expiresAt: '2027-01-10T00:00:00Z', windowOpen: false, windowUntil: null, sessions: 0, leaseUntil: '2026-10-29T12:00:00Z', delivered: false },
    ] })];
    const el = await render();
    const card = el.querySelector('#shared article') as HTMLElement;
    expect(card.textContent).toContain('Copy');
    expect(card.textContent).toContain('Has the copy · lease until');
    expect(card.textContent).toContain('Copy on its way');
    expect(card.textContent).not.toContain('I approve their calls');
    expect(card.textContent).not.toContain('Ask me before each use');
  });
});

describe('company workspace', () => {
  const remote: DirectoryShare = {
    id: 'sh_root', root: 'sh_root', org: ACME, title: 'Remote reports', env: 'stage', mode: 'copy', state: 'active',
    source: { name: 'Administrator', email: 'admin@acme.example' },
    participants: [{ address: priya.email, role: 'host' }, { address: jonas.email, role: 'client' }],
    recipients: [{ address: priya.email, state: 'granted' }],
  };

  it('lists a remote share once, maps a delegated host’s clients, and separates third-party routes from local observations', async () => {
    world.shares = [];
    world.directory = async () => [
      { ...remote, id: 'sh_delegate', mode: 'remote', source: { name: priya.name!, email: priya.email },
        recipients: [{ address: jonas.email, state: 'granted' }] },
      remote,
      { ...remote, id: 'other-root', root: 'other-root', org: PARTNER, title: 'Other company report' },
    ];
    const el = await render({ company: ACME, companyView: 'shares' });
    button(el, 'Other company shares').click();
    await settle();
    const list = el.querySelector('#sharing-panel-directory')!;
    expect(list.querySelectorAll('input[type="radio"]')).toHaveLength(1);
    expect(list.textContent).toContain('Remote reports');
    expect(list.textContent).toContain('Administrator');
    const map = el.querySelector('gw-company-share-map')!;
    expect(map.querySelector('[data-map-client]')?.textContent).toContain(jonas.email);
    expect(map.querySelectorAll('[data-map-host]')).toHaveLength(1);
    expect(map.textContent).toContain(priya.name!);
    expect(map.textContent).toContain('no session reported');
    expect(map.textContent).toContain('Service list unavailable');
    expect(map.textContent).not.toContain('Offline');
    expect(map.querySelector('a')?.getAttribute('href')).toBe('/companies/' + ACME + '/shares/' + remote.root);
    fixture.componentRef.setInput('shareId', remote.root);
    fixture.componentRef.setInput('companyView', 'detail');
    await settle();
    expect(el.querySelector('h1')?.textContent).toContain('Remote reports');
    expect(el.querySelector('gw-company-share-map')).toBeNull();
    expect(el.querySelector('#shared, #received')).toBeNull();
  });

  it('drops late directory replies when switching to an organization without administrator access', async () => {
    let resolve!: (rows: DirectoryShare[]) => void;
    const requested: string[] = [];
    world.directory = id => { requested.push(id); return new Promise(done => { resolve = done; }); };
    world.shares = [];
    world.orgs = [org(), org({ id: PARTNER, name: 'Partner', role: 'member' })];
    const el = await render({ company: ACME, companyView: 'shares' });
    expect(el.textContent).toContain('Loading the organization’s shares');
    fixture.componentRef.setInput('company', PARTNER);
    await settle();
    resolve([remote]);
    await settle();
    expect(requested).toContain(ACME);
    expect(requested).not.toContain(PARTNER);
    expect(el.textContent).not.toContain('Remote reports');
    // A client shares nothing: they see what is shared with them, not an empty Shared by you.
    expect(el.querySelector('#sharing-panel-outgoing')).toBeNull();
    expect(el.querySelector('#sharing-panel-incoming')?.textContent).toContain('Nothing shared with you yet');
  });

  it('lets an admin on a named computer propose a remote promotion and shows the immediate suspension of a second host', async () => {
    world.orgs = [org({ key: key({ signsHere: false, namedHere: true }) })];
    world.shares = [];
    world.directory = async () => [remote];
    world.managed = [{ id: remote.root, title: remote.title, env: 'stage', revision: 4,
      audience: { kind: 'organization', teams: [], addresses: [] }, owner: 'admin@acme.example', ownedHere: false,
      expiresAt: '2027-05-01T00:00:00Z', participants: [...remote.participants, { address: sam.email, role: 'host' }] }];
    confirm = async action => {
      if (action.kind === 'org-share-participant') {
        (world.shareRoles ??= []).push({ id: 'request-' + action.address, org: action.org, root: action.share,
          address: action.address, role: action.role, revision: action.revision, state: 'pending', requester: me.email });
      }
      return DONE;
    };
    const el = await render({ company: ACME, companyView: 'detail', shareId: remote.root });
    const toggle = (address: string) => el.querySelector<HTMLInputElement>(`[aria-label="Host access for ${address}"]`)!;
    toggle(jonas.email).click();
    await settle();
    expect(actions).toEqual([]);
    expect(el.querySelector('gw-company-share-access .gw-alert')?.textContent).toContain(jonas.email);
    button(el, 'Save changes').click();
    await settle();
    expect(actions).toContainEqual({ kind: 'org-share-participant', org: ACME, share: remote.root, address: jonas.email, role: 'host', revision: 4 });
    expect(toggle(jonas.email).checked).toBe(false);
    expect(toggle(jonas.email).disabled).toBe(true);
    expect(toggle(jonas.email).closest('td')?.textContent).toContain('Awaiting owner approval');
    el.querySelector<HTMLInputElement>(`[aria-label="Client access for ${sam.email}"]`)!.click();
    await settle();
    button(el, 'Save changes').click();
    await settle();
    expect(actions).toContainEqual({ kind: 'org-share-participant', org: ACME, share: remote.root, address: sam.email, role: 'client', revision: 4 });
    expect(toggle(sam.email).disabled).toBe(true);
    expect(toggle(sam.email).checked).toBe(false);
    expect(toggle(sam.email).closest('td')?.textContent).toContain('Hosting suspended');
    expect(el.querySelector<HTMLInputElement>(`[aria-label="Client access for ${priya.email}"]`)?.disabled).toBe(true);
  });

  it('shows only the source owner’s pending promotions for this share and supports approval and decline', async () => {
    const pending: ShareRoleRequest = { id: 'request1', org: ACME, root: SHARE, address: priya.email, role: 'host',
      revision: 1, state: 'pending', requester: jonas.email };
    world.managed = [{ id: SHARE, title: 'Dev databases', env: 'dev', revision: 1, audience: { kind: 'organization', teams: [], addresses: [] },
      participants: [{ address: me.email, role: 'host' }], owner: me.email, ownedHere: true, expiresAt: '2027-05-01T00:00:00Z' }];
    world.shareRoles = [pending, { ...pending, id: 'request2', address: sam.email }];
    world.inbox = inbox({ count: 2, roleRequests: [pending,
      { ...pending, id: 'elsewhere', root: 'elsewhere', address: 'another@acme.example' }] });
    confirm = async action => {
      if (action.kind === 'share-role-approve') {
        world.shareRoles = world.shareRoles?.filter(r => r.id !== action.request);
        world.inbox = { ...world.inbox, roleRequests: world.inbox.roleRequests?.filter(r => r.id !== action.request) };
      }
      return DONE;
    };
    const el = await render({ company: ACME, companyView: 'detail', shareId: SHARE });
    const box = el.querySelector('[aria-label="Waiting for you"]') as HTMLElement;
    expect(box.textContent).toContain(priya.email);
    expect(box.textContent).not.toContain('another@acme.example');
    button(box, 'Approve host access for ' + priya.email).click();
    await settle();
    expect(actions).toContainEqual({ kind: 'share-role-approve', org: ACME, request: pending.id });
    button(box, 'Decline host access for ' + sam.email).click();
    await settle();
    expect(calls).toContain('decline role request2');
    expect(el.querySelector('[aria-label="Waiting for you"]')).toBeNull();
  });

  it.each([false, true])('authorizes a host through the signed organization policy (source-owned: %s)', async ownedHere => {
    world.orgs = [org({ hostApproval: 'admins' })];
    const audience = { kind: 'organization' as const, teams: [], addresses: [] };
    world.shares = ownedHere ? [share({ id: remote.id, root: remote.id, revision: 5, audience, participants: remote.participants })] : [];
    world.directory = async () => [remote];
    world.managed = [{ id: remote.id, title: remote.title, env: remote.env, revision: 5,
      audience, owner: ownedHere ? me.email : remote.source.email, ownedHere, hostExchange: true,
      expiresAt: '2027-05-01T00:00:00Z', participants: remote.participants }];
    world.shareRoles = [{ id: 'earlier-request', org: ACME, root: remote.root, address: jonas.email, role: 'host',
      revision: 5, state: 'pending', requester: sam.email }];
    confirm = async a => {
      if (a.kind === 'org-share-participant') {
        world.managed = world.managed!.map(s => ({ ...s, participants: s.participants.map(p => p.address === a.address ? { ...p, role: a.role } : p) }));
        world.shareRoles = [];
      }
      return { done: true, answer: { state: 'approved' } };
    };
    const el = await render({ company: ACME, companyView: 'detail', shareId: remote.id });
    const toggle = () => el.querySelector<HTMLInputElement>(`[aria-label="Host access for ${jonas.email}"]`)!;
    expect(el.textContent).toContain('Choosing Host authorizes that participant');
    expect(toggle().disabled).toBe(false);
    toggle().click();
    await settle();
    button(el, 'Save changes').click();
    await settle();
    expect(actions.at(-1)).toMatchObject({ kind: 'org-share-participant', share: remote.root, revision: 5 });
    expect(toggle().checked).toBe(true);
    expect(toasts().at(-1)).toContain('Host access authorized');
    expect(el.textContent).not.toContain('Awaiting owner approval');
  });

  it('explains where an administrator can sign a delegated host assignment when using their other computer', async () => {
    world.orgs = [org({ hostApproval: 'admins', key: key({ signsHere: false, namedHere: true }) })];
    world.shares = [];
    world.directory = async () => [remote];
    world.managed = [{ id: remote.id, title: remote.title, env: remote.env, revision: 5,
      audience: { kind: 'organization', teams: [], addresses: [] }, owner: remote.source.email, ownedHere: false,
      expiresAt: '2027-05-01T00:00:00Z', participants: remote.participants }];
    const el = await render({ company: ACME, companyView: 'detail', shareId: remote.id });
    expect(el.querySelector('gw-company-share-access input[name^="access-role"]')).toBeNull();
    expect(el.textContent).toContain('use a computer that signs for Acme');
  });

  it.each([false, true])('keeps first credential delivery under owner confirmation for a remote-only existing share (owned here: %s)', async ownedHere => {
    world.orgs = [org({ hostApproval: 'admins' })];
    const audience = { kind: 'organization' as const, teams: [], addresses: [] };
    world.shares = ownedHere ? [share({ id: remote.id, root: remote.id, revision: 5, audience, participants: remote.participants })] : [];
    world.directory = async () => [remote];
    world.managed = [{ id: remote.id, title: remote.title, env: remote.env, revision: 5,
      audience, owner: ownedHere ? me.email : remote.source.email, ownedHere, hostExchange: false,
      expiresAt: '2027-05-01T00:00:00Z', participants: remote.participants }];
    const el = await render({ company: ACME, companyView: 'detail', shareId: remote.id });
    expect(el.textContent).toContain(ownedHere ? 'Choosing the first additional host' : 'Choosing Host sends a request to the endpoint owner');
    el.querySelector<HTMLInputElement>(`[aria-label="Host access for ${jonas.email}"]`)!.click();
    await settle();
    button(el, 'Save changes').click();
    await settle();
    expect(actions.at(-1)).toMatchObject({ kind: ownedHere ? 'share-participant' : 'org-share-participant', share: remote.root, revision: 5 });
    if (!ownedHere) expect(toasts().at(-1)).toContain('Host access requested');
  });

  it('scopes people and share links to the chosen company and rejects a missing membership', async () => {
    world.orgs = [org(), org({ id: PARTNER, name: 'Partner', members: [person(sam)] })];
    world.shares = [share(), share({ id: 'partner-share', title: 'Partner service', org: PARTNER })];
    world.received = [receivedShare({ org: ACME, share: 'incoming' })];
    const el = await render({ company: ACME, companyView: 'shares' });
    const section = el.querySelector('section[aria-label="Shared endpoints"]')!;
    expect(section.textContent).not.toContain('Partner service');
    expect(el.querySelector('#sharing-panel-incoming')?.hasAttribute('hidden')).toBe(true);
    expect(el.querySelector('#share-map-endpoint')?.textContent).toContain('Dev databases');
    expect(el.querySelector('gw-company-share-map a')?.getAttribute('href')).toBe('/companies/' + ACME + '/shares/' + SHARE);
    const outgoing = el.querySelector<HTMLElement>('#sharing-tab-outgoing')!;
    outgoing.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await settle();
    expect(el.querySelector('#sharing-tab-incoming')?.getAttribute('aria-selected')).toBe('true');
    expect(el.querySelector('#share-map-endpoint')?.textContent).toContain('Stage analytics');
    const access = el.querySelector('gw-company-share-map a')!;
    expect(access.textContent).toContain('View access');
    expect(access.getAttribute('href')).toBe('/companies/' + ACME + '/shares/incoming');
    fixture.componentRef.setInput('companyView', 'people');
    fixture.componentRef.setInput('company', PARTNER);
    await settle();
    expect(el.querySelector('#people')?.hasAttribute('hidden')).toBe(false);
    expect(el.querySelector('#people')?.textContent).toContain(sam.email);
    expect(el.querySelector('#tm-org')).toBeNull();
    expect(el.querySelector('[role="tablist"]')).toBeNull();
    fixture.componentRef.setInput('company', 'missing-company');
    await settle();
    expect(el.textContent).toContain('This company or group is unavailable');
    expect(el.querySelector('#people')).toBeNull();
  });

  it('shows signing requirements on demand and reads each environment from the signed policy', async () => {
    rolesWorld();
    world.policy = { ...policy(), version: 3 };
    const changedAt = '2026-10-22T12:00:00.000Z';
    world.history = [{ seq: 4, at: changedAt, op: 'policy.set', signedBy: [priya.email], fields: { version: 3 } }];
    const el = await render({ company: ACME, companyView: 'settings' });
    const signers = el.querySelector<HTMLDetailsElement>('#tm-signatures')!;
    expect(signers.open).toBe(false);
    expect(signers.querySelector('summary')?.textContent).toContain('1 signature required');
    signers.querySelector('summary')!.click();
    expect(signers.open).toBe(true);
    expect(signers.querySelector('#tm-key-need')).not.toBeNull();
    const membership = el.querySelector<HTMLElement>('[aria-labelledby="tm-membership-title"]')!;
    expect(membership.querySelector('dl')?.textContent).toContain('acme.example');
    membership.querySelector<HTMLButtonElement>('[aria-label="Edit membership"]')!.click();
    await settle();
    expect(membership.querySelector('dialog[open] #tm-external')).not.toBeNull();
    membership.querySelector<HTMLButtonElement>('dialog button[gwDialogClose]')!.click();
    await settle();
    const sessions = el.querySelector<HTMLDetailsElement>('#tm-session-rules')!;
    expect(sessions.open).toBe(false);
    sessions.querySelector('summary')!.click();
    // The policy allows 4 at once; a host admits 3 of a teammate's calls at once.
    expect(sessions.textContent).toContain('60 calls per minute, 3 concurrent calls, 64 MiB per hour');
    expect(sessions.textContent).toContain('Verify on a new device');
    const table = el.querySelector<HTMLElement>('[aria-labelledby="tm-environments-title"] table')!;
    const rows = Array.from(table.querySelectorAll('tbody tr')).map(r => Array.from(r.children).slice(0, 5).map(c => c.textContent?.trim()));
    expect(rows).toEqual([
      ['Development', 'Allowed', 'Allowed', 'Allowed', '365 days'],
      ['Staging', 'Allowed', 'Allowed', 'Allowed', '365 days'],
      ['Production', 'Allowed', 'Blocked', 'Allowed', '90 days'],
    ]);
    expect(el.querySelector('#tm-policy-origin')?.textContent).toContain('Last changed by Priya Nair');
    expect(Date.parse(el.querySelector('#tm-policy-origin time')!.getAttribute('datetime')!)).toBe(Date.parse(changedAt));
    table.querySelector<HTMLButtonElement>('[aria-label="Edit Staging rules"]')!.click();
    await settle();
    expect(document.activeElement?.id).toBe('tm-policy-remote-stage');
  });

  it('keeps settings and history scoped to the company selected in the sidebar', async () => {
    rolesWorld();
    const el = await render({ company: ACME, companyView: 'settings' });
    expect(el.querySelector('h1')?.textContent).toBe('Company settings');
    expect(el.querySelector('#policy')).not.toBeNull();
    expect(el.querySelector('#history, #tm-members-title')).toBeNull();
    fixture.componentRef.setInput('companyView', 'logs');
    await settle();
    expect(el.querySelector('#history')).not.toBeNull();
    expect(el.querySelector('#policy, #tm-members-title')).toBeNull();
    fixture.componentRef.setInput('company', 'unrelated-company');
    await settle();
    expect(el.textContent).toContain('This company or group is unavailable');
    expect(el.querySelector('#history')).toBeNull();
  });

  it('opens a team by ID, searches joined and invited people, and sends changes only to that team', async () => {
    rolesWorld();
    const existing = world.orgs[0], t = existing.teams[0], other = 'tm_other';
    world.orgs = [{ ...existing, teams: [t, { ...t, id: other, name: 'Data' }], invitations: [
      { id: 'iv1', address: 'dana@acme.example', external: false, team: t.id, invitedBy: me.email, until: '2027-01-01T00:00:00Z' }
    ] }];
    const api = TestBed.inject(TeamsApi);
    const remove = vi.spyOn(api, 'removeTeamMember').mockImplementation(async (org, team, member) => {
      world.orgs = world.orgs.map(o => ({ ...o, teams: o.teams.map(x => x.id === team && o.id === org
        ? { ...x, members: x.members.filter(m => m.person.id !== member) } : x) }));
    });
    const el = await render({ company: ACME, companyView: 'members', teamId: t.id });
    expect(el.querySelector('h1')?.textContent).toBe(t.name);
    const detail = el.querySelector<HTMLElement>('gw-company-team-members')!;
    type(detail, 'input[type="search"]', 'Priya');
    await settle();
    expect(detail.querySelectorAll('tbody tr')).toHaveLength(1);
    button(detail, 'Remove').click();
    await settle();
    expect(remove).toHaveBeenCalledWith(ACME, t.id, priya.id);
    expect(detail.textContent).toContain('Data');
    button(detail, 'Add').click();
    await settle();
    expect(actions.at(-1)).toMatchObject({ kind: 'org-widen', org: ACME, change: { what: 'team', team: t.id, member: priya.id } });
    type(detail, 'input[type="search"]', 'dana@');
    await settle();
    expect(detail.textContent).toContain('Invited to this team');
    type(detail, 'input[type="search"]', 'unmatched');
    await settle();
    expect(button(detail, 'Clear search')).toBeTruthy();
    fixture.componentRef.setInput('teamId', 'missing');
    await settle();
    expect(detail.querySelector('a')?.getAttribute('href')).toContain('/companies/' + ACME + '/people');
  });

  it('invites to multiple teams and leaves a scoped host invitation available for a single team', async () => {
    rolesWorld();
    const o = world.orgs[0], t = o.teams[0], data = 'tm_data';
    world.orgs = [{ ...o, multiTeamInvitations: true, teams: [t, { ...t, id: data, name: 'Data' }] }];
    const el = await render({ company: ACME, companyView: 'people' });
    el.querySelector<HTMLButtonElement>('#tm-invite-open')!.click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-invite')!;
    type(dialog, '#tm-invite-people', 'dana@acme.example');
    for (const input of dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) input.click();
    await settle();
    expect(dialog.querySelector<HTMLOptionElement>('option[value="host"]')!.disabled).toBe(true);
    submit(dialog);
    await settle();
    expect(actions.at(-1)).toEqual({ kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['dana@acme.example'], teams: [t.id, data] } });
  });

  it('uses a single team on an older desktop that would omit a list from the native confirmation', async () => {
    rolesWorld();
    world.orgs = [{ ...world.orgs[0], multiTeamInvitations: true }];
    desktop.multiTeamInvitations = false;
    const el = await render({ company: ACME, companyView: 'people' });
    el.querySelector<HTMLButtonElement>('#tm-invite-open')!.click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-invite')!;
    type(dialog, '#tm-invite-people', 'dana@acme.example');
    choose(dialog, '#tm-invite-team', PLATFORM);
    await settle();
    submit(dialog);
    await settle();
    expect(actions.at(-1)).toMatchObject({ change: { what: 'invite', team: PLATFORM } });
  });

  it('updates pending team assignments on both pages and keeps the company invitation if the last team is cleared', async () => {
    rolesWorld();
    const o = world.orgs[0], t = o.teams[0], data = 'tm_data';
    const invitation = { id: 'invite-123', external: false, address: 'dana@acme.example', team: data, teams: [data], invitedBy: me.email, until: '2027-01-01T00:00:00Z' };
    world.orgs = [{ ...o, multiTeamInvitations: true, invitations: [invitation], teams: [t, { ...t, id: data, name: 'Data' }] }];
    confirm = async a => {
      if (a.kind === 'org-widen' && a.change.what === 'invite-teams') {
        const { teams, version } = a.change;
        world.orgs = world.orgs.map(org => ({ ...org, version: String(Number(version) + 1), invitations: [{ ...invitation, teams }] }));
      }
      return DONE;
    };
    const el = await render({ company: ACME, companyView: 'members', teamId: t.id });
    const detail = el.querySelector<HTMLElement>('gw-company-team-members')!;
    type(detail, 'input[type="search"]', 'dana@');
    await settle();
    button(detail, 'Add').click();
    await settle();
    expect(actions.at(-1)).toEqual({ kind: 'org-widen', org: ACME, change: { what: 'invite-teams', invitation: invitation.id, teams: [data, t.id], version: '7' } });
    expect(detail.textContent).toContain('Platform, Data');
    expect(detail.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe('dana@');
    button(detail, 'Remove').click();
    await settle();
    expect(actions.at(-1)).toMatchObject({ change: { teams: [data], version: '8' } });
    fixture.componentRef.setInput('companyView', 'people');
    await settle();
    const pending = el.querySelector<HTMLElement>('[aria-labelledby="tm-invitations-title"]')!;
    button(pending, 'Edit teams').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-invitation-teams')!;
    dialog.querySelector<HTMLInputElement>('input:checked')!.click();
    await settle();
    submit(dialog);
    await settle();
    expect(actions.at(-1)).toMatchObject({ change: { teams: [], version: '9' } });
    expect(pending.textContent).toContain(invitation.address);
    expect(pending.textContent).toContain('None');
    expect(world.orgs[0].memberCount).toBe(o.memberCount);
    expect(calls).toEqual([]);
  });

  it('requires a fresh review when a pending invitation changes while its team editor is open', async () => {
    rolesWorld();
    const o = world.orgs[0], t = o.teams[0];
    const invitation = { id: 'invite-w', external: false, address: 'dana@acme.example', team: null, teams: [], invitedBy: me.email, until: '2027-01-01T00:00:00Z' };
    world.orgs = [{ ...o, multiTeamInvitations: true, invitations: [invitation] }];
    const el = await render({ company: ACME, companyView: 'people' });
    button(el, 'Edit teams').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-invitation-teams')!;
    dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    world.orgs = [{ ...world.orgs[0], version: '8', invitations: [{ ...invitation, teams: [t.id] }] }];
    await (fixture.componentInstance as unknown as { load(): Promise<void> }).load();
    await settle();
    submit(dialog);
    await settle();
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('directory changed');
    expect(actions).toEqual([]);
  });

  it('filters real paged company activity and exports the whole company history using the native chooser', async () => {
    const api = TestBed.inject(TeamsApi);
    const audit = vi.spyOn(api, 'audit').mockImplementation(async (org, after) => org === ACME ? {
      items: [{ id: after || '1', type: after ? 'share.paused' : 'team.create', at: '2026-10-21T12:00:00.125Z',
        actor: 'service-account', device: MBP, target: after ? SHARE : PLATFORM, team: null, data: after ? null : { seq: 1, op: 'signed-operation' } }],
      next: after ? null : '2'
    } : { items: [], next: null });
    world.history = [{ seq: 1, at: '2026-10-21T12:00:00Z', op: 'team.create', operationId: 'signed-operation', signedBy: [me.email], fields: { name: 'Platform', team: PLATFORM } }];
    const save = vi.fn().mockResolvedValue('picked-here');
    Object.assign(desktop, { available: true, saveFile: save });
    const exportHistory = vi.spyOn(api, 'exportHistory').mockResolvedValue({ rows: 1, content: null });
    const el = await render({ company: ACME, companyView: 'logs' });
    expect(audit).toHaveBeenCalledWith(ACME, '2');
    const panel = el.querySelector<HTMLElement>('#activity-panel')!;
    // The history's sentence without its actor, whom the Actor column names.
    const words = (node: Element | null): string => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
    expect(words(panel.querySelector('tbody th'))).toBe('Created the team Platform Team · Platform');
    expect(words(panel.querySelector('tbody td'))).toBe(me.name + ' You');
    choose(panel, 'select', 'Endpoint sharing');
    await settle();
    expect(panel.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(panel.textContent).toContain('Paused sharing an endpoint');
    expect(panel.textContent).toContain('Dev databases');
    type(panel, 'input[type="search"]', 'unmatched');
    await settle();
    expect(button(panel, 'Clear filters')).toBeTruthy();
    fixture.componentRef.setInput('view', 'history');
    await settle();
    expect(el.querySelector<HTMLElement>('#history')?.hidden).toBe(false);
    button(el, 'Export').click();
    await settle();
    button(el, 'Download CSV').click();
    await settle();
    expect(save).toHaveBeenCalledWith('company-history-csv');
    expect(exportHistory).toHaveBeenCalledWith(ACME, 'csv', 'picked-here');
  });

  it('keeps People revocation local to the endpoint and stages audience edits at its reviewed revision', async () => {
    rolesWorld();
    world.status = { ...world.status, participantRoles: true, shareAudienceChanges: true };
    const audience = { kind: 'people' as const, addresses: [priya.email!, jonas.email!], teams: [] };
    world.shares = [share({ id: SHARE, root: SHARE, team: null, audience, revision: 7,
      participants: [{ address: me.email!, role: 'host' }, { address: priya.email!, role: 'client' }, { address: jonas.email!, role: 'client' }] })];
    confirm = () => Promise.resolve({ done: false, answer: null });
    const el = await render({ company: ACME, companyView: 'detail', shareId: SHARE });
    const page = el.querySelector<HTMLElement>('gw-company-share-access')!;
    const forJonas = () => Array.from(page.querySelectorAll<HTMLElement>('tbody tr')).find(row => row.textContent.includes(jonas.name!))!;
    button(forJonas(), 'Revoke access').click();
    await settle();
    expect(actions.at(-1)).toEqual({ kind: 'share-audience', share: SHARE, revision: 7,
      audience: { kind: 'people', teams: [], addresses: [priya.email] } });
    expect(world.orgs[0].members.some(m => m.person.id === jonas.id)).toBe(true);
    expect(forJonas().textContent).toContain('Revoke access');
    const picker = page.querySelector<HTMLInputElement>('#access-audience-picker')!;
    choose(page, '#access-audience-picker', jonas.email!);
    await settle();
    picker.value = 'unknown.person@acme.example';
    picker.dispatchEvent(new Event('input'));
    picker.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: page }));
    await settle();
    expect(button(page, 'Save changes').disabled).toBe(true);
    expect(page.querySelector('#access-audience-search-hint')?.textContent).toContain('Choose a search result');
    expect(picker.value).toBe('unknown.person@acme.example');
    picker.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(picker.value).toBe('');
    expect(button(page, 'Save changes').disabled).toBe(false);
    picker.value = 'another search';
    picker.dispatchEvent(new Event('input'));
    await settle();
    button(page, 'Cancel').click();
    await settle();
    expect(page.querySelector<HTMLInputElement>('#access-audience-picker')?.value).toBe('');
    page.querySelector<HTMLInputElement>('[name="access-audience"][value="organization"]')!.click();
    await settle();
    expect(actions).toHaveLength(1);
    button(page, 'Cancel').click();
    await settle();
    expect(page.querySelector<HTMLInputElement>('[name="access-audience"][value="people"]')?.checked).toBe(true);
    page.querySelector<HTMLInputElement>('[name="access-audience"][value="organization"]')!.click();
    await settle();
    button(page, 'Save changes').click();
    await settle();
    expect(actions.at(-1)).toEqual({ kind: 'share-audience', share: SHARE, revision: 7,
      audience: { kind: 'organization', teams: [], addresses: [] } });
  });

  it('opens the requested endpoint after signing in from an endpoint sharing link', async () => {
    world.status = status(false);
    const el = await render();
    fixture.componentRef.setInput('overviewRoute', true);
    fixture.componentRef.setInput('share', '1');
    await settle();
    expect(el.querySelector<HTMLDialogElement>('#tm-share')?.open).not.toBe(true);
    world.endpoints = [{ slug: 'unrelated', env: 'dev' }, { slug: '1', env: 'stage' }];
    world.status = status();
    await TestBed.inject(TeamsStore).refresh();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-endpoint')?.value).toBe('1');
    expect(actions).toEqual([]);
  });

  it('keeps a share link pending while the user creates or joins a company', async () => {
    world.orgs = [];
    const el = await render();
    fixture.componentRef.setInput('overviewRoute', true);
    fixture.componentRef.setInput('share', 'dev');
    await settle();
    expect(el.querySelector<HTMLDialogElement>('#tm-share')?.open).not.toBe(true);
    expect(el.textContent).toContain('Create or join a company or group to continue sharing this endpoint.');
    world.orgs = [org()];
    world.endpoints = [{ slug: 'dev', env: 'dev' }];
    events.emit('team.inbox');
    await settle();
    expect(el.querySelector<HTMLDialogElement>('#tm-share')?.open).toBe(true);
    expect(el.querySelector<HTMLInputElement>('#tm-share-endpoint')?.value).toBe('dev');
  });

  it('explains a missing linked endpoint before opening the share wizard', async () => {
    world.endpoints = [{ slug: 'another', env: 'dev' }];
    const el = await render();
    fixture.componentRef.setInput('share', 'removed');
    await settle();
    expect(el.textContent).toContain('This endpoint is unavailable.');
    expect(el.querySelector<HTMLDialogElement>('#tm-share')?.open).not.toBe(true);
  });

  it('restores the mapped endpoint from a deep link and remembers it when switching directions', async () => {
    world.shares = [share(), share({ id: 'prod', title: 'Order service', endpoint: 'incident-prod' })];
    world.received = [receivedShare({ org: ACME, share: 'incoming' })];
    const el = await render({ company: ACME, companyView: 'shares', selected: 'prod' });
    const choice = () => el.querySelector<HTMLInputElement>('[role="tabpanel"]:not([hidden]) input:checked');
    expect(choice()?.value).toBe('prod');
    expect(el.querySelector('#share-map-endpoint')?.textContent).toContain('Order service');
    button(el, 'Shared with you').click();
    await settle();
    expect(choice()?.value).toBe('incoming');
    button(el, 'Shared by you').click();
    await settle();
    expect(choice()?.value).toBe('prod');
    el.querySelector<HTMLInputElement>('input[value="' + SHARE + '"]')!.click();
    await settle();
    expect(el.querySelector('#share-map-endpoint')?.textContent).toContain('Dev databases');
  });

  it('maps only this share’s grant routes and restricted services, including direct, relay and idle grants', async () => {
    const grant = { id: 'ga', share: SHARE, person: 'First client', email: 'first@example.org', external: false,
      state: 'live', expiresAt: '2027-01-10T00:00:00Z', windowOpen: false, windowUntil: null, sessions: 1 };
    world.shares = [share({ services: ['mysql-demo'], grants: [grant,
      { ...grant, id: 'gb', email: 'second@example.org', person: 'Second client' }, { ...grant, id: 'gc', email: 'third@example.org', sessions: 0, person: 'Third client' }] })];
    paths = [{ grant: 'ga', role: 'host', path: 'direct', since: new Date(NOW).toISOString() },
      { grant: 'gb', role: 'host', path: 'relay', since: new Date(NOW).toISOString() },
      { grant: 'other', role: 'host', path: 'unknown', since: new Date(NOW).toISOString() }];
    const el = await render({ company: ACME, companyView: 'shares', selected: SHARE });
    const map = el.querySelector('gw-company-share-map') as HTMLElement;
    const clients = () => Array.from(map.querySelectorAll('[data-map-client]')).map(row => row.textContent);
    expect(clients()).toHaveLength(3);
    expect(clients()[0]).toContain('Direct P2P');
    expect(clients()[1]).toContain('TURN relay');
    expect(clients()[2]).toContain('no open session');
    expect(map.querySelectorAll('[data-map-service]')).toHaveLength(1);
    expect(map.querySelector('[data-map-service]')?.textContent).toContain('mysql-demo');
    paths[0] = { ...paths[0], path: 'unknown' };
    button(map, 'Check connection').click();
    await settle();
    expect(clients()[0]).toContain('Connected · path unknown');
    expect(clients()[1]).toContain('TURN relay');
    expect(el.querySelector('#account')).toBeNull();
  });

  it('lets the owner change a share’s tools and how it runs on its access page, with nothing hidden', async () => {
    const choices: ShareToolChoice[] = [
      { connection: 'dev-db', type: 'postgres', tool: 'sql_query', endpointMode: 'READ_ONLY', ceiling: 'READ_ONLY', readOnlyAllowed: true, mutating: false, added: false },
      { connection: 'dev-db', type: 'postgres', tool: 'sql_execute', endpointMode: 'APPROVAL', ceiling: 'OFF', readOnlyAllowed: false, mutating: true, added: false },
    ];
    world.orgs = [org({ members: [person(me, 'admin'), person(sam)] })];
    world.shares = [share({ root: SHARE, revision: 1, audience: { kind: 'people', teams: [], addresses: [sam.email] },
      participants: [{ address: me.email, role: 'host' }, { address: sam.email, role: 'client' }], toolChoices: choices })];
    const narrow = vi.fn(async (_id: string, tools: readonly ShareToolChange[]) => {
      world.shares = world.shares.map(s => ({ ...s, version: s.version + 1,
        toolChoices: s.toolChoices?.map(c => ({ ...c, ceiling: tools.find(t => t.tool === c.tool)?.ceiling ?? c.ceiling })) }));
      return world.shares[0];
    });
    TestBed.inject(TeamsApi).narrowShareTools = narrow;
    const el = await render({ company: ACME, companyView: 'detail', shareId: SHARE });
    const detail = el.querySelector<HTMLElement>('gw-company-share-access')!;
    expect(el.textContent).not.toContain('Additional share options');
    expect(detail.querySelector('#access-tools-title')?.textContent).toContain('1 of 2');
    expect(detail.querySelector('#access-runs-title')?.closest('section')?.textContent).toContain('I approve their calls');
    const toolSwitch = (tool: string) => detail.querySelector<HTMLInputElement>(`input[aria-label="Share ${tool} on dev-db"]`)!;
    const row = (tool: string) => toolSwitch(tool).closest('tr')!;
    const radios = (tool: string) => Array.from(row(tool).querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    const bar = () => detail.querySelector('.gw-form__actions .gw-form__note')?.textContent ?? '';
    expect(toolSwitch('sql_query').checked).toBe(true);
    expect(toolSwitch('sql_execute').checked).toBe(false);
    // A tool that changes data runs with Approval only here: Read only can't hold, and the endpoint runs it with Approval.
    expect(radios('sql_execute').map(r => `${r.value}:${r.disabled}`)).toEqual(['READ_ONLY:true', 'APPROVAL:false', 'BYPASS:true']);
    expect(row('sql_execute').textContent).toContain('Changes data: approval only');

    // Approval is stricter than Read only, as the gate ranks the modes: every call waits.
    radios('sql_query').find(r => r.value === 'APPROVAL')!.click();
    await settle();
    expect(row('sql_query').textContent).toContain('Narrows access');
    expect(bar()).toContain('1 unsaved change');
    expect(bar()).not.toContain('widens access');
    button(detail, 'Discard').click();
    await settle();
    expect(bar()).toBe('');

    // Turning sql_query off is stricter: the page saves it at once, nothing to confirm.
    toolSwitch('sql_query').click();
    await settle();
    expect(row('sql_query').textContent).toContain('Narrows access');
    button(detail, 'Save tool changes').click();
    await settle();
    expect(narrow.mock.calls).toEqual([[SHARE, [{ connection: 'dev-db', tool: 'sql_query', ceiling: 'OFF' }]]]);
    expect(actions).toEqual([]);
    expect(bar()).toBe('');

    // Sharing sql_execute shares more: the desktop confirms it, with exactly that change.
    toolSwitch('sql_execute').click();
    await settle();
    expect(row('sql_execute').textContent).toContain('Widens access');
    expect(bar()).toContain('1 unsaved change · 1 widens access');
    button(detail, 'Save tool changes').click();
    await settle();
    expect(actions).toEqual([{ kind: 'share-tools', share: SHARE, tools: [{ connection: 'dev-db', tool: 'sql_execute', ceiling: 'APPROVAL' }] }]);
    expect(narrow).toHaveBeenCalledTimes(1);
  });

  it('lets the owner of a share without roles add people of its team, as the desktop confirms', async () => {
    world.orgs = [org({ members: [person(me, 'admin'), person(sam), person(priya)], teams: [{ id: PLATFORM, org: ACME, name: 'Platform', role: 'member', access: 'admin',
      members: [{ person: me, role: 'member' }, { person: sam, role: 'member' }, { person: priya, role: 'member' }] }] })];
    world.shares = [share({ team: PLATFORM, toolChoices: [{ connection: 'dev-db', type: 'postgres', tool: 'sql_query', endpointMode: 'READ_ONLY', ceiling: 'READ_ONLY', readOnlyAllowed: true, mutating: false, added: false }],
      grants: [{ id: 'g1', share: SHARE, person: sam.name, email: sam.email, external: false, state: 'live', expiresAt: '2027-01-10T00:00:00Z', windowOpen: false, windowUntil: null, sessions: 0 }] })];
    const el = await render({ company: ACME, companyView: 'detail', shareId: SHARE });
    const detail = el.querySelector<HTMLElement>('gw-company-share-access')!;
    const picker = detail.querySelector<HTMLElement>('gw-share-audience-select');
    expect(picker).not.toBeNull();
    // Only people of the team who aren't in the share yet are offered.
    choose(detail, '#access-add-people', priya.email);
    await settle();
    button(detail, 'Add person').click();
    await settle();
    expect(actions).toEqual([{ kind: 'share-invite', share: SHARE, invitees: [{ address: priya.email, external: false }] }]);
  });

  it('confirms revocation for one device grant while preserving the company membership', async () => {
    const grant = { id: 'device-grant', share: SHARE, person: sam.name, email: sam.email, external: false,
      state: 'live', expiresAt: '2027-01-10T00:00:00Z', windowOpen: false, windowUntil: null, sessions: 1 };
    world.orgs = [org({ members: [person(me, 'admin'), person(sam)] })];
    world.shares = [share({ root: SHARE, revision: 1, audience: { kind: 'people', teams: [], addresses: [sam.email] },
      participants: [{ address: me.email, role: 'host' }, { address: sam.email, role: 'client' }], grants: [grant],
      toolAccess: [{ connection: 'dev-db', tool: 'sql_query', mode: 'APPROVAL' }] })];
    const el = await render({ company: ACME, companyView: 'detail', shareId: SHARE });
    const revoke = vi.fn(async (id: string) => {
      world.shares = world.shares.map(s => ({ ...s, grants: s.grants.map(g => g.id === id ? { ...g, state: 'revoked' } : g) }));
    });
    TestBed.inject(TeamsApi).revokeGrant = revoke;
    const detail = el.querySelector<HTMLElement>('gw-company-share-access')!;
    expect(detail.querySelector('h1')?.textContent).toBe('Dev databases');
    expect(detail.querySelector('code')?.textContent).toBe('/mcp/dev');
    // A share without tool choices from this core lists its tools in the open, not under a disclosure.
    expect(detail.querySelector('details')).toBeNull();
    expect(detail.querySelector('#access-tools-title')?.closest('section')?.textContent).toContain('sql_query');
    expect(detail.querySelector('#access-tools-title')?.closest('section')?.textContent).toContain('dev-db · Approval');
    const confirmDialog = el.querySelector<HTMLDialogElement>('#tm-confirm')!;
    button(detail, 'Revoke access').click();
    await settle();
    expect(confirmDialog.textContent).toContain('Revoke Sam Lee’s access?');
    button(confirmDialog, 'Cancel').click();
    await settle();
    expect(revoke).not.toHaveBeenCalled();
    button(detail, 'Revoke access').click();
    await settle();
    button(confirmDialog, 'Revoke Sam Lee’s access').click();
    await settle();
    expect(revoke.mock.calls).toEqual([['device-grant']]);
    expect(detail.textContent).not.toContain('Revoke access');
    expect(world.orgs[0].members.some(m => m.person.id === sam.id)).toBe(true);
  });

  it.each(['admin', 'member'])('keeps personal receipt separate from trusted company host authority for a %s', async role => {
    const audience = { kind: 'teams' as const, teams: [PLATFORM], addresses: [] };
    rolesWorld();
    world.orgs = world.orgs.map(o => ({ ...o, role, hostApproval: 'admins', key: key({ signsHere: role === 'admin' }) }));
    world.shares = [];
    world.directory = async () => [remote];
    world.managed = [{ id: remote.id, title: remote.title, env: remote.env, revision: 5, audience,
      owner: remote.source.email, ownedHere: false, hostExchange: true, expiresAt: '2027-05-01T00:00:00Z', participants: remote.participants }];
    world.received = [receivedShare({ org: ACME, share: remote.id,
      assignment: { root: remote.id, revision: 5, audience, participants: remote.participants } })];
    const el = await render({ company: ACME, companyView: 'detail', shareId: remote.id });
    const detail = el.querySelector<HTMLElement>('gw-company-share-access')!;
    expect(detail.querySelector('a')?.getAttribute('href')).toContain('direction=incoming');
    expect(detail.textContent).toContain('Platform');
    expect(detail.querySelector('[aria-label="More sharing actions"]')).toBeNull();
    if (role === 'member') {
      expect(detail.textContent).toContain('View access');
      expect(detail.querySelector('input, button')).toBeNull();
    } else {
      expect(detail.textContent).toContain('Manage access');
      detail.querySelector<HTMLInputElement>(`[aria-label="Host access for ${jonas.email}"]`)!.click();
      await settle();
      button(detail, 'Save changes').click();
      await settle();
      expect(actions).toContainEqual({ kind: 'org-share-participant', org: ACME, share: remote.root, address: jonas.email, role: 'host', revision: 5 });
    }
  });

  it('identifies both ends of an older incoming grant without an assignment roster', async () => {
    rolesWorld();
    world.shares = [];
    world.received = [receivedShare({ org: ACME, share: 'incoming-old', assignment: null })];
    const el = await render({ company: ACME, companyView: 'detail', shareId: 'incoming-old' });
    const detail = el.querySelector<HTMLElement>('gw-company-share-access')!;
    expect(detail.textContent).toContain('Approved');
    const rows = [...detail.querySelectorAll('#participants tbody tr')].map(row => row.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(me.name);
    expect(rows[0]).toContain('Client');
    expect(rows[1]).toContain(priya.name);
    expect(rows[1]).toContain('Host');
    expect(detail.querySelector('button')).toBeNull();
  });

  it('lets only a signing administrator change a role and keeps the last host', async () => {
    const root = share({ root: SHARE, revision: 0, audience: { kind: 'organization', addresses: [], teams: [] },
      participants: [{ address: me.email, role: 'host' }, { address: sam.email, role: 'client' }] });
    world.shares = [root];
    const el = await render({ company: ACME, companyView: 'detail', shareId: SHARE });
    const role = (address: string) => el.querySelector<HTMLInputElement>('[aria-label="Host access for ' + address + '"]');
    const demote = () => el.querySelector<HTMLInputElement>(`[aria-label="Client access for ${me.email}"]`)!;
    expect(demote().disabled).toBe(true);
    expect(role(sam.email)?.checked).toBe(false);
    confirm = async () => {
      world.shares = [{ ...root, revision: 1, participants: [{ address: me.email, role: 'host' }, { address: sam.email, role: 'host' }] }];
      return DONE;
    };
    role(sam.email)!.click();
    await settle();
    expect(actions).toEqual([]);
    button(el.querySelector('gw-company-share-access')!, 'Cancel').click();
    await settle();
    expect(role(sam.email)?.checked).toBe(false);
    role(sam.email)!.click();
    await settle();
    button(el, 'Save changes').click();
    await settle();
    expect(actions).toContainEqual({ kind: 'share-participant', share: SHARE, address: sam.email, role: 'host', revision: 0 });
    expect(role(sam.email)?.checked).toBe(true);
    expect(demote().disabled).toBe(false);
    fixture.destroy();
    world.orgs = [org({ role: 'member', key: key({ signsHere: false }) })];
    const memberPage = await render({ company: ACME, companyView: 'detail', shareId: SHARE });
    expect(memberPage.querySelector('gw-company-share-access input[name^="access-role"]')).toBeNull();
  });
});

describe('incoming connections', () => {
  it('says nothing in a browser, on a system that asks nobody, or once they are allowed', async () => {
    let el = await render();
    expect(el.querySelector('#tm-incoming')).toBeNull();
    expect(el.querySelector('#tm-direct-title')).toBeNull();
    document.body.innerHTML = '';
    world.incoming = { state: 'allowed', system: 'macos' };
    el = await render();
    expect(el.querySelector('#tm-incoming')).toBeNull();
    expect(el.querySelector('[aria-labelledby="tm-direct-title"]')?.textContent).toContain('accepts incoming connections');
    expect(el.querySelector('[aria-labelledby="tm-direct-title"] button')).toBeNull();
    document.body.innerHTML = '';
    world.incoming = { state: 'allowed', system: 'other' };
    el = await render();
    expect(el.querySelector('#tm-direct-title')).toBeNull();
  });

  it('hides the banner as soon as a direct incoming session opens on the Mac', async () => {
    world.incoming = { state: 'not-asked', system: 'macos' };
    let changed = () => {};
    desktop.onIncomingChanged = (cb) => { changed = cb; return () => {}; };
    const el = await render();
    expect(el.querySelector('#tm-incoming')).not.toBeNull();
    world.incoming = { state: 'allowed', system: 'macos' };
    changed();
    await settle();
    expect(el.querySelector('#tm-incoming')).toBeNull();
  });

  it('dismisses a successful request for this profile while Account follows the actual firewall decision', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      world.incoming = { state: 'not-asked', system: 'macos' };
      const el = await render();
      const notice = el.querySelector('#tm-incoming') as HTMLElement;
      expect(notice.textContent).toContain('Allow incoming connections for direct sessions');
      expect(notice.textContent).toContain('through GateRook\'s relay');
      button(notice, 'Allow incoming connections').click();
      await settle();
      expect(calls).toEqual(['allow incoming']);
      expect(el.querySelector('#tm-incoming')).toBeNull();
      const card = el.querySelector('[aria-labelledby="tm-direct-title"]') as HTMLElement;
      expect(card.querySelector('[role="status"]')?.textContent).toContain('If your system shows a permission prompt');
      expect(localStorage.getItem('gw.teams.incomingRequested')).toBe('true');

      // The person chose Allow in the system's window: the page notices by looking again.
      world.incoming = { state: 'allowed', system: 'macos' };
      vi.advanceTimersByTime(INCOMING_WATCH.everyMs);
      await settle();
      expect(el.querySelector('#tm-incoming')).toBeNull();
      expect(card.textContent).toContain('accepts incoming connections');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a refusal the system recorded leads to its settings, since it won’t ask again', async () => {
    localStorage.setItem('gw.teams.incomingRequested', 'true');
    world.incoming = { state: 'blocked', system: 'macos', program: 'GateRook Dev Helper' };
    world.allow = () => Promise.resolve({ state: 'blocked', system: 'macos', program: 'GateRook Dev Helper', asked: false, settings: true });
    const el = await render();
    const notice = el.querySelector('#tm-incoming') as HTMLElement;
    expect(notice.textContent).toContain('Your Mac blocks incoming connections to GateRook');
    expect(notice.textContent).toContain('for GateRook Dev Helper under System Settings › Network › Firewall › Options');
    button(notice, 'Open Firewall settings').click();
    await settle();
    expect(calls).toEqual(['allow incoming']);
    expect(notice.querySelector('[role="status"]')?.textContent).toContain('Your firewall settings are open. Allow incoming connections for GateRook Dev Helper there.');
  });

  it('on Windows, which tells no program what it decided, the way back is under Account', async () => {
    world.incoming = { state: 'unknown', system: 'windows' };
    world.allow = () => Promise.resolve({ state: 'unknown', system: 'windows', asked: true, settings: false });
    const el = await render();
    expect(el.querySelector('#tm-incoming')).toBeNull();
    const card = el.querySelector('[aria-labelledby="tm-direct-title"]') as HTMLElement;
    expect(card.textContent).toContain('Windows asks the first time GateRook accepts a connection');
    expect(card.textContent).toContain('Allow an app through firewall');
    button(card, 'Allow incoming connections').click();
    await settle();
    expect(calls).toEqual(['allow incoming']);
    expect(card.querySelector('[role="status"]')?.textContent).toContain('If your system shows a permission prompt');
  });

  it('says so when the system couldn’t be asked', async () => {
    world.incoming = { state: 'not-asked', system: 'macos' };
    world.allow = () => Promise.reject(new Error('GateRook could not ask your system. Try again.'));
    const el = await render();
    button(el.querySelector('#tm-incoming') as HTMLElement, 'Allow incoming connections').click();
    await settle();
    expect(el.querySelector('#tm-incoming [role="status"]')?.textContent).toContain('could not ask your system');
    expect(localStorage.getItem('gw.teams.incomingRequested')).toBeNull();
  });

  it('keeps an unconfirmed Mac decision under Account and remembers a previous successful request', async () => {
    world.incoming = { state: 'unknown', system: 'macos' };
    let el = await render();
    expect(el.querySelector('#tm-incoming')).toBeNull();
    expect(el.querySelector('[aria-labelledby="tm-direct-title"]')?.textContent).toContain('macOS has not reported');
    fixture.destroy();
    localStorage.setItem('gw.teams.incomingRequested', 'true');
    world.incoming = { state: 'not-asked', system: 'macos' };
    el = await render();
    expect(el.querySelector('#tm-incoming')).toBeNull();
    expect(el.querySelector('[aria-labelledby="tm-direct-title"] button')).not.toBeNull();
  });

  it('shows the prompt only when neither a hosted nor a received share is connected', async () => {
    world.incoming = { state: 'not-asked', system: 'macos' };
    const grant = { id: 'gr_1', share: SHARE, person: 'Sam', email: 'sam@acme.example', external: false,
      state: 'live', expiresAt: '2027-01-10T00:00:00Z', windowOpen: false, windowUntil: null, sessions: 1 };
    world.shares = [share({ grants: [grant] })];
    let el = await render();
    expect(el.querySelector('#tm-incoming')).toBeNull();
    fixture.destroy();
    world.shares = [share({ grants: [{ ...grant, sessions: 0 }] })];
    world.received = [receivedShare({ connected: true })];
    el = await render();
    expect(el.querySelector('#tm-incoming')).toBeNull();
    fixture.destroy();
    world.received = [receivedShare()];
    el = await render();
    expect(el.querySelector('#tm-incoming')).not.toBeNull();
  });

  it('suppresses a prompt for recent real MCP traffic while preserving the firewall status under Account', async () => {
    world.incoming = { state: 'blocked', system: 'macos' };
    lastIncomingAt = new Date(NOW - 1_000).toISOString();
    const el = await render();
    expect(el.querySelector('#tm-incoming')).toBeNull();
    expect(el.querySelector('[aria-labelledby="tm-direct-title"] button')?.textContent).toContain('Open Firewall settings');
    now.set(NOW + 6 * 60_000);
    const at = new Date(now()).toISOString();
    events.emit('audit.call', { at, decision: 'allowed', client: 'playground' });
    fixture.detectChanges();
    expect(el.querySelector('#tm-incoming')).not.toBeNull();
    events.emit('audit.call', { at, decision: 'approved', client: 'vscode' });
    fixture.detectChanges();
    expect(el.querySelector('#tm-incoming')).toBeNull();
  });
});

describe('confirming who the person is again', () => {
  it('says nothing while the date is more than three days away', async () => {
    world.status = { ...status(), confirmBy: new Date(NOW + 20 * DAY).toISOString() };
    const el = await render();
    expect(el.querySelector('#tm-reconfirm')).toBeNull();
  });

  it('says nothing while nothing is due', async () => {
    world.status = { ...status(), confirmBy: null };
    const el = await render();
    expect(el.querySelector('#tm-reconfirm')).toBeNull();
  });

  it('asks a few days before the date', async () => {
    world.status = { ...status(), confirmBy: new Date(NOW + 2 * DAY).toISOString() };
    const el = await render();
    const notice = el.querySelector('#tm-reconfirm') as HTMLElement;
    expect(notice.classList).toContain('gw-alert--info');
    expect(notice.textContent).toContain('Confirm who you are by');
    expect(notice.textContent).toContain('ask your Google account to confirm it is you every so often');
  });

  it('once the date passed, says that shares wait', async () => {
    world.status = { ...status(), confirmBy: new Date(NOW - 3_600_000).toISOString() };
    const el = await render();
    const notice = el.querySelector('#tm-reconfirm') as HTMLElement;
    expect(notice.classList).toContain('gw-alert--warning');
    expect(notice.textContent).toContain('What teammates share with you waits until your Google account confirms it is you again.');
  });

  it('confirms in the browser like a sign-in, and the notice goes once it is done', async () => {
    world.status = { ...status(), confirmBy: new Date(NOW - 3_600_000).toISOString() };
    const el = await render();
    button(el.querySelector('#tm-reconfirm') as HTMLElement, 'Confirm who I am').click();
    await settle();
    expect(calls).toEqual(['reconfirm', 'open tsi_reconfirm001']);

    world.flows['tsi_reconfirm001'] = { ...world.flows['tsi_reconfirm001'], state: 'confirmed' };
    world.status = { ...status(), confirmBy: new Date(NOW + 20 * DAY).toISOString() };
    events.emit('team.sign-in', { id: 'tsi_reconfirm001', state: 'confirmed' });
    await settle();
    expect(el.querySelector('#tm-reconfirm')).toBeNull();
  });

  it('says so when the confirmation failed', async () => {
    world.status = { ...status(), confirmBy: new Date(NOW - 3_600_000).toISOString() };
    const el = await render();
    button(el.querySelector('#tm-reconfirm') as HTMLElement, 'Confirm who I am').click();
    await settle();
    world.flows['tsi_reconfirm001'] = { ...world.flows['tsi_reconfirm001'], state: 'failed', message: 'This is another account than the one signed in.' };
    events.emit('team.sign-in', { id: 'tsi_reconfirm001', state: 'failed' });
    await settle();
    expect(el.textContent).toContain('This is another account than the one signed in.');
    expect(el.querySelector('#tm-reconfirm')).not.toBeNull();
  });
});

describe('the recovery code', () => {
  it('is read from what the core answered, and only when it has a code’s form', () => {
    expect(recoveryCodeIn({ org: { id: ACME }, recoveryCode: CODE })).toBe(CODE);
    for (const junk of [null, 'done', {}, { recoveryCode: 42 }, { recoveryCode: 'AAAQE' }, { recoveryCode: `<b>${CODE}</b>` }]) {
      expect(recoveryCodeIn(junk)).toBeNull();
    }
  });

  it('is written in capitals and groups of five, whatever was typed', () => {
    expect(writtenRecoveryCode('aaaqe-ayeau daoca jbifq ydiob4')).toBe(CODE);
    expect(looksLikeRecoveryCode('aaaqe-ayeau daoca jbifq ydiob4')).toBe(true);
    // Too short, too long, and a digit its alphabet doesn't have.
    expect(['', 'AAAQE AYEAU', `${CODE}A`, 'AAAQE AYEAU DAOCA JBIFQ YDIO1 4'].some(looksLikeRecoveryCode)).toBe(false);
  });

  it('asks three of its full groups back, in the code’s order', () => {
    expect(groupsToCheck(CODE, () => 0)).toEqual([{ n: 1, group: 'AAAQE' }, { n: 2, group: 'AYEAU' }, { n: 3, group: 'DAOCA' }]);
    expect(groupsToCheck(CODE, () => 0.99).map((g) => g.n)).toEqual([3, 4, 5]);
    // The last group is one character: it is never asked.
    for (let i = 0; i < 20; i++) expect(groupsToCheck(CODE).every((g) => g.group.length === 5)).toBe(true);
  });
});

describe('organizations as signed histories', () => {
  const JONAS_PAD = computer('jonas-pad');
  const JONAS_MINI = computer('jonas-mini');
  const PROPOSAL_1 = `pr_${'One'.padEnd(22, 'A')}`;
  const PROPOSAL_2 = `pr_${'Two'.padEnd(22, 'A')}`;
  const DATA = `tm_${'Data'.padEnd(22, 'A')}`;
  const alexKey = { provider: 'google', key: 'google:alex' };
  const samKey = { provider: 'google', key: 'google:sam' };
  const signer = (p: OrgPerson, device: string, thisComputer = false) => ({ device, member: p.id, address: p.email, thisComputer });
  const miniOfAlex: TeamDevice = { id: MAC_MINI, name: 'Alex’s Mac mini', platform: 'macOS 26', appVersion: '2.1.0', state: 'active', createdAt: null, lastSeenAt: '2026-10-22T10:31:00Z', current: false, signsIn: [], admin: [] };
  /** Acme's history, newest first as the core answers it: created with a recovery code, Sam invited and let in, a team, its host. */
  const HISTORY: OrgHistoryEntry[] = [
    { seq: 5, at: '2026-10-22T09:05:00Z', op: 'host.designate', signedBy: [me.email], fields: { account: samKey, team: DATA, device: { id: SAM_PAD, jwk: {} }, certificate: 'c', roles: ['relay', 'serve'], until: 1_800_000_000 } },
    { seq: 4, at: '2026-10-20T08:31:00Z', op: 'team.add', signedBy: [me.email], fields: { team: DATA, account: samKey, role: 'member' } },
    { seq: 3, at: '2026-10-20T08:30:00Z', op: 'team.create', signedBy: [me.email], fields: { team: DATA, name: 'Data' } },
    { seq: 2, at: '2026-10-16T14:12:00Z', op: 'member.add', signedBy: [me.email], fields: { account: samKey, address: sam.email, external: false, device: { id: SAM_PAD, jwk: {} }, certificate: 'c', invite: 'op-1' } },
    { seq: 1, at: '2026-10-16T11:02:00Z', op: 'member.invite', signedBy: [me.email], fields: { address: sam.email, external: false, until: 1_800_000_000 } },
    { seq: 0, at: '2026-10-13T12:00:00Z', op: 'org.create', signedBy: [me.email], fields: {
      kind: 'company', name: 'Acme', k: 1, sources: [{ provider: 'google', domain: 'acme.example' }], policy: {},
      roots: [{ id: MBP, jwk: {}, account: alexKey, address: me.email, organization: 'acme.example', certificate: 'c' }, { id: 'recovery:first', jwk: {} }],
    } },
  ];
  const withSam = (): Org => org({ members: [person(me, 'admin'), person(sam)], memberCount: 2 });
  /** Acme whose admins are the person, on this computer, and Priya: changes to them need both. */
  const twoNeeded = (): Org => org({
    members: [person(me, 'admin'), person(priya, 'admin'), person(sam)], memberCount: 3,
    key: key({ threshold: 2, admins: [signer(me, MBP, true), signer(priya, PRIYA_AIR)] }),
  });
  /** Acme as somebody who is no admin sees it on a computer its history names for them, or doesn't. */
  const asMember = (namedHere = true): Org => org({
    role: 'member', access: 'client', members: [person(me), person(priya, 'admin')], memberCount: 2,
    key: key({ signsHere: false, namedHere, admins: [signer(priya, PRIYA_AIR)] }),
  });
  const people = (el: HTMLElement): HTMLElement => el.querySelector('#people') as HTMLElement;
  const waiting = (el: HTMLElement): HTMLElement => el.querySelector('[aria-label="Waiting for you"]') as HTMLElement;
  const flat = (node: Element | null | undefined): string => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
  /** The Policy card's lines, as "key: value". */
  const policyLines = (el: HTMLElement): string[] => Array.from(people(el).querySelectorAll('[aria-labelledby="tm-policy-title"] .gw-kv__row'))
    .map((r) => `${flat(r.querySelector('dt'))}: ${flat(r.querySelector('dd'))}`);

  // ── People ───────────────────────────────────────────────────────────────────────────────────────────────────

  it('shows the selected organization’s member count in People, including pending invitations', async () => {
    world.orgs = [org(), org({
      id: PARTNER, name: 'Partner Co', members: [person(me, 'admin'), person(sam)], memberCount: 3,
      invitations: [{ id: 'invite-op-1', address: 'dana@partner.example', external: false, team: null,
        until: '2026-11-04T12:00:00Z', invitedBy: me.email }],
    })];
    const el = await render();
    const count = () => flat(el.querySelector('#teams-tab-people .gw-tabs__count'));
    expect(count()).toBe('1 in Acme, invitations included');
    fixture.componentRef.setInput('org', PARTNER);
    await settle();
    expect(el.querySelector('#tm-members-limit')?.textContent).toContain('3 of 5 places used, including pending invitations');
    expect(count()).toBe('3 in Partner Co, invitations included');
  });

  it('explains the three roles in a card each, right under Members', async () => {
    rolesWorld();
    const el = await render({ company: ACME, companyView: 'people' });
    const members = people(el).querySelector('section[aria-labelledby="tm-members-title"]')!;
    const roles = people(el).querySelector<HTMLElement>('section[aria-labelledby="tm-member-roles-title"]')!;
    expect(members.nextElementSibling).toBe(roles);
    expect(members.querySelector('.gw-card__footer, dl')).toBeNull();
    expect(flat(roles.querySelector('#tm-member-roles-title'))).toBe('Roles');
    expect(flat(roles.querySelector('.gw-section__description'))).toBe('Every member of Acme has one of these roles.');
    const cards = Array.from(roles.querySelectorAll(':scope > ul[role="list"] > li.gw-card'));
    expect(cards.map((c) => `${flat(c.querySelector('h3.gw-card__title'))}: ${flat(c.querySelector('.gw-card__description'))}`)).toEqual([
      'Admin: Manages Acme: people, teams and policy. Shares endpoints, chooses who uses them and gives hosts the credentials they serve.',
      'Host: Shares their own endpoints with the teams they’re in, choosing people already there. Serves the endpoints admins share, without changing them: routes clients’ requests with the credentials admins provide and approves their tool calls when a tool asks for approval. The host’s computer must be able to reach the shared services.',
      'Client: Uses shared endpoints through a host. Never holds credentials.',
    ]);
    // The tone of each role's chip: only Host is the brand one.
    expect(cards.map((c) => c.querySelector('.gw-icon-tile')?.classList.contains('gw-icon-tile--brand'))).toEqual([false, true, false]);
  });

  it('making someone an admin is a confirmed change to the admins, named by the member’s id', async () => {
    world.orgs = [withSam()];
    confirm = () => {
      world.orgs = [org({ members: [person(me, 'admin'), person(sam, 'admin')], memberCount: 2, key: key({ admins: [signer(me, MBP, true), signer(sam, SAM_PAD)] }) })];
      return Promise.resolve({ done: true, answer: { state: 'done' } });
    };
    const el = await render();
    chooseRole(el, 'Sam Lee', 'admin');
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'admin', member: sam.id } }]);
    expect(calls).toEqual([]);
    expect(roleShown(el, 'Sam Lee')).toBe('admin');
    expect(toasts()).toEqual(['Sam Lee is an admin of Acme | What they change as an admin is signed on the computer Acme’s history names for them.']);
  });

  it('with more than one admin needed, a change to the admins is a proposal, and the role stays as it is', async () => {
    world.orgs = [twoNeeded()];
    const el = await render();
    chooseRole(el, 'Sam Lee', 'admin');
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'admin', member: sam.id } }]);
    expect(roleShown(el, 'Sam Lee')).toBe('client');
    expect(toasts()).toEqual(['Your proposal waits for the other admins | Making Sam Lee an admin takes 2 of 2 admins. Other admins can sign it in Company settings › Proposals for up to 7 days.']);
  });

  it('a host becomes a client at once, by ending the role: nothing is confirmed', async () => {
    rolesWorld();
    const el = await render();
    expect(roleShown(el, 'Priya Nair')).toBe('host');
    chooseRole(el, 'Priya Nair', 'client');
    await settle();
    expect(calls).toEqual([`withdraw ${priya.id}`]);
    expect(actions).toEqual([]);
    expect(roleShown(el, 'Priya Nair')).toBe('client');
  });

  it('removes a member by the id the history knows them by, after asking', async () => {
    world.orgs = [withSam()];
    const el = await render();
    button(el.querySelector('[aria-labelledby="tm-members-title"]') as HTMLElement, 'Remove').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-confirm')!;
    expect(dialog.textContent).toContain('Remove Sam Lee from Acme?');
    expect(calls).toEqual([]);
    button(dialog, 'Remove Sam Lee').click();
    await settle();
    expect(calls).toEqual([`remove ${sam.id}`]);
    expect(actions).toEqual([]);
  });

  it('shows pending invitations separately from joined people and frees a seat on withdrawal', async () => {
    rolesWorld();
    world.orgs = [{ ...world.orgs[0], memberCount: 5, invitations: [
      { id: 'invite-op-1', address: 'dana@acme.example', external: false, team: PLATFORM, until: '2026-11-04T12:00:00Z', invitedBy: me.email },
      { id: 'invite-op-2', address: 'eve@elsewhere.example', external: true, team: null, until: '2026-11-05T12:00:00Z', invitedBy: priya.email },
    ] }];
    const el = await render();
    const members = el.querySelector('[aria-labelledby="tm-members-title"]') as HTMLElement;
    const invitations = el.querySelector<HTMLElement>('[aria-labelledby="tm-invitations-title"]')!;
    expect(members.textContent).not.toContain('dana@acme.example');
    const row = (address: string): HTMLElement => Array.from(invitations.querySelectorAll<HTMLElement>('tbody tr')).find((r) => r.textContent?.includes(address))!;
    expect(flat(row('dana@acme.example'))).toContain(`dana@acme.example By you · until ${shortDate('2026-11-04T12:00:00Z', NOW)} Platform Client Withdraw`);
    expect(flat(row('eve@elsewhere.example'))).toContain('eve@elsewhere.example External By Priya Nair · until');
    expect(members.querySelector('#tm-members-limit')?.textContent).toContain('5 of 5 places used, including pending invitations.');
    // An invitation holds a place: at the limit nobody else is invited, and the card says why.
    const invite = button(members, 'Invite people');
    expect(invite.getAttribute('aria-disabled')).toBe('true');
    expect(invite.getAttribute('aria-describedby')).toBe('tm-members-limit');

    button(row('dana@acme.example'), 'Withdraw').click();
    await settle();
    expect(calls).toEqual(['uninvite invite-op-1']);
    expect(actions).toEqual([]);
    expect(members.textContent).not.toContain('dana@acme.example');
    expect(flat(el.querySelector('#teams-tab-people .gw-tabs__count'))).toBe('4 in Acme, invitations included');
    expect(toasts()).toEqual(['Invitation of dana@acme.example withdrawn | The place is free again: 4 of 5.']);
    expect(button(members, 'Invite people').getAttribute('aria-disabled')).toBeNull();
  });

  it('inviting is the desktop’s confirmed action, with the addresses and the team', async () => {
    rolesWorld();
    const el = await render();
    button(el.querySelector('[aria-labelledby="tm-members-title"]') as HTMLElement, 'Invite people').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-invite')!;
    expect(dialog.open).toBe(true);
    submit(dialog);
    await settle();
    expect(dialog.querySelector('#tm-invite-err')?.textContent).toContain('Enter at least one email address.');
    type(dialog, '#tm-invite-people', 'dana@acme.example, not-an-address');
    await settle();
    submit(dialog);
    await settle();
    expect(dialog.querySelector('#tm-invite-err')?.textContent).toContain('“not-an-address” isn’t an email address.');
    expect(tags(dialog)).toEqual(['dana@acme.example', 'not-an-address (wrong)']);
    expect(dialog.querySelector('button[aria-label="Remove not-an-address"]')!.getAttribute('aria-describedby')).toBe('tm-invite-err');
    expect(dialog.querySelector('button[aria-label="Remove dana@acme.example"]')!.hasAttribute('aria-describedby')).toBe(false);
    expect(actions).toEqual([]);

    dialog.querySelector<HTMLButtonElement>('button[aria-label="Remove not-an-address"]')!.click();
    type(dialog, '#tm-invite-people', 'eve@acme.example');
    choose(dialog, '#tm-invite-team', PLATFORM);
    await settle();
    submit(dialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['dana@acme.example', 'eve@acme.example'], team: PLATFORM } }]);
    expect(calls).toEqual([]);
    expect(dialog.open).toBe(false);
    expect(toasts()).toEqual(['Invitations sent | They accept in their GateRook after signing in. An admin’s computer then lets them in by itself.']);
  });

  it('a role named with an invitation goes with the confirmed action, and its hint says when it is given', async () => {
    rolesWorld();
    const el = await render();
    button(el.querySelector('[aria-labelledby="tm-members-title"]') as HTMLElement, 'Invite people').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-invite')!;
    type(dialog, '#tm-invite-people', 'dana@acme.example');
    choose(dialog, '#tm-invite-team', PLATFORM);
    choose(dialog, '#tm-invite-role', 'host');
    await settle();
    expect(dialog.querySelector('#tm-invite-role option[value="host"]')?.textContent).toBe('Host: holds what admins give and serves Platform\'s clients');
    expect(dialog.querySelector('#tm-invite-role-hint')?.textContent).toBe('Once they join, the computer they join from is asked to host Platform, and they accept on it. It then holds what admins give and serves it to clients.');
    submit(dialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['dana@acme.example'], team: PLATFORM, role: 'host' } }]);

    // An admin, for the whole organization; the next opening starts from a client again.
    button(el.querySelector('[aria-labelledby="tm-members-title"]') as HTMLElement, 'Invite people').click();
    await settle();
    expect(dialog.querySelector<HTMLSelectElement>('#tm-invite-role')!.value).toBe('client');
    type(dialog, '#tm-invite-people', 'eve@acme.example');
    choose(dialog, '#tm-invite-role', 'admin');
    await settle();
    expect(dialog.querySelector('#tm-invite-role-hint')?.textContent).toBe('Once they join, the computer they join from signs for Acme as an admin\'s.');
    submit(dialog);
    await settle();
    expect(actions[1]).toEqual({ kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['eve@acme.example'], role: 'admin' } });
  });

  it('shows the share role on a pending company invitation', async () => {
    world.orgs = [org({ memberCount: 2, invitations: [
      { id: 'invite-op-1', address: 'dana@acme.example', external: false, team: null, until: '2026-11-05T12:30:00Z', invitedBy: me.email, role: 'host' },
    ] })];
    const el = await render();
    const row = Array.from(el.querySelectorAll('[aria-labelledby="tm-invitations-title"] tbody tr')).find((r) => r.textContent?.includes('dana@acme.example'))!;
    expect(row.querySelectorAll('td')[1].textContent?.trim()).toBe('Host');
    expect(row.querySelector('th')?.textContent).toContain('By you · until Nov 5');
  });

  it('saying no to the prompt leaves the invitation as it was typed', async () => {
    confirm = () => Promise.resolve({ done: false, answer: null });
    const el = await render();
    button(el.querySelector('[aria-labelledby="tm-members-title"]') as HTMLElement, 'Invite people').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-invite')!;
    type(dialog, '#tm-invite-people', 'dana@acme.example');
    await settle();
    submit(dialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['dana@acme.example'] } }]);
    expect(dialog.open).toBe(true);
    expect(tags(dialog)).toEqual(['dana@acme.example']);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(toasts()).toEqual([]);
  });

  /** The tags of Invite people's addresses, each marked when it shows as wrong. */
  function tags(dialog: HTMLElement): string[] {
    return Array.from(dialog.querySelectorAll('[aria-label="Addresses to invite"] .gw-tag'))
      .map((t) => flat(t.querySelector('.gw-tag__label')) + (t.classList.contains('gw-tag--danger') ? ' (wrong)' : ''));
  }

  /** Removes every tag of Invite people's addresses, then types `text`: the field as if typed from nothing. */
  function retype(dialog: HTMLElement, text: string): void {
    for (const remove of Array.from(dialog.querySelectorAll<HTMLButtonElement>('[aria-label="Addresses to invite"] .gw-tag__remove'))) remove.click();
    type(dialog, '#tm-invite-people', text);
  }

  /** Opens Invite people from the Members card. */
  async function openInvite(el: HTMLElement): Promise<HTMLDialogElement> {
    button(el.querySelector('[aria-labelledby="tm-members-title"]') as HTMLElement, 'Invite people').click();
    await settle();
    return el.querySelector<HTMLDialogElement>('#tm-invite')!;
  }

  function flip(input: HTMLInputElement, on: boolean): void {
    input.checked = on;
    input.dispatchEvent(new Event('change'));
  }

  const box = (dialog: HTMLElement): HTMLInputElement => dialog.querySelector<HTMLInputElement>('#tm-invite-external')!;
  /** The desktop's answer to turning external members on, which also makes them on in the world. */
  const allowsExternal = (a: TeamAction): void => {
    if (a.kind === 'org-widen' && a.change.what === 'external') world.orgs = world.orgs.map((x) => ({ ...x, allowExternal: true }));
  };

  it('Invite people offers Allow external members as a box applied on Send: external members first, in their own prompt, then the invitations', async () => {
    world.orgs = [org({ allowExternal: false })];
    confirm = (a) => (allowsExternal(a), Promise.resolve(DONE));
    const el = await render();
    const dialog = await openInvite(el);
    expect(box(dialog).type).toBe('checkbox');
    expect(box(dialog).getAttribute('role')).toBeNull();
    expect(box(dialog).checked).toBe(false);
    expect(box(dialog).disabled).toBe(false);
    expect(box(dialog).getAttribute('aria-describedby')).toBe('tm-invite-external-hint');
    expect(flat(dialog.querySelector('label[for="tm-invite-external"]'))).toBe('Allow external members');
    expect(flat(dialog.querySelector('#tm-invite-external-hint'))).toBe('Applies to all of Acme, not only these invitations: admins may invite addresses outside its domains. Which environments they can use is set in the policy (People outside Acme).');
    expect(flat(dialog.querySelector('#tm-invite-hint'))).toBe('Press Enter, a comma or a space after each address. Only addresses of your company\'s domains: external members are off.');

    // An address of another domain points to the box before anything is sent.
    type(dialog, '#tm-invite-people', 'dana@partner.example');
    await settle();
    submit(dialog);
    await settle();
    expect(flat(dialog.querySelector('#tm-invite-err'))).toBe('Acme admits only people of its own domains. To invite someone from outside, turn on Allow external members.');
    expect(actions).toEqual([]);

    // Checked, nothing happens until Send; then two prompts, in this order, and the dialog closes.
    flip(box(dialog), true);
    await settle();
    expect(actions).toEqual([]);
    expect(dialog.querySelector('#tm-invite-err')).toBeNull();
    submit(dialog);
    await settle();
    expect(actions).toEqual([
      { kind: 'org-widen', org: ACME, change: { what: 'external' } },
      { kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['dana@partner.example'] } },
    ]);
    expect(calls).toEqual([]);
    expect(dialog.open).toBe(false);
    expect(toasts()).toEqual(['Invitation sent to dana@partner.example | They accept in their GateRook after signing in. An admin’s computer then lets them in by itself.']);

    // The next opening finds external members on: nothing to offer.
    await openInvite(el);
    expect(box(dialog)).toBeNull();
  });

  it('a personal address checks Allow external members by itself, and unchecked it is refused, saying why', async () => {
    world.orgs = [org({ allowExternal: false })];
    confirm = (a) => (allowsExternal(a), Promise.resolve(DONE));
    const el = await render();
    const dialog = await openInvite(el);
    type(dialog, '#tm-invite-people', 'dana@acme.example, Sam@Gmail.com');
    await settle();
    expect(box(dialog).checked).toBe(true);
    expect(flat(dialog.querySelector('#tm-invite-hint'))).toBe('Press Enter, a comma or a space after each address. Personal addresses, such as gmail.com ones, always join as external members.');

    // The admin's choice holds while they type.
    flip(box(dialog), false);
    type(dialog, '#tm-invite-people', 'dana@acme.example, Sam@Gmail.com, lee@gmail.com');
    await settle();
    expect(box(dialog).checked).toBe(false);
    submit(dialog);
    await settle();
    expect(flat(dialog.querySelector('#tm-invite-err'))).toBe('Sam@Gmail.com and lee@gmail.com are personal addresses, so they can join only as external members. Turn on Allow external members, or remove them.');
    expect(dialog.querySelector('#tm-invite-people')!.getAttribute('aria-describedby')).toBe('tm-invite-err tm-invite-hint');
    expect(actions).toEqual([]);

    expect(tags(dialog)).toEqual(['dana@acme.example', 'Sam@Gmail.com (wrong)', 'lee@gmail.com (wrong)']);

    retype(dialog, 'Sam@Gmail.com');
    await settle();
    submit(dialog);
    await settle();
    expect(flat(dialog.querySelector('#tm-invite-err'))).toBe('Sam@Gmail.com is a personal address, so it can join only as an external member. Turn on Allow external members, or remove it.');

    flip(box(dialog), true);
    await settle();
    submit(dialog);
    await settle();
    expect(actions).toEqual([
      { kind: 'org-widen', org: ACME, change: { what: 'external' } },
      { kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['Sam@Gmail.com'] } },
    ]);
    expect(dialog.open).toBe(false);
  });

  it('an address no sign-in vouches for yet is refused in Invite people, since it could never accept', async () => {
    const el = await render();
    const dialog = await openInvite(el);
    expect(box(dialog)).toBeNull();
    type(dialog, '#tm-invite-people', 'sam@gmail.com, kim@outlook.com, lee@yahoo.com');
    await settle();
    submit(dialog);
    await settle();
    expect(flat(dialog.querySelector('#tm-invite-err'))).toBe('kim@outlook.com and lee@yahoo.com can’t accept yet: of personal addresses, only gmail.com ones can sign in to GateRook for now.');
    expect(actions).toEqual([]);

    // In a group too: nobody there is external, but nobody at outlook.com can sign in either.
    fixture.destroy();
    document.body.innerHTML = '';
    world.orgs = [org({ kind: 'group', sources: [], allowExternal: false })];
    const group = await render();
    const groupDialog = await openInvite(group);
    expect(box(groupDialog)).toBeNull();
    type(groupDialog, '#tm-invite-people', 'kim@outlook.com');
    await settle();
    submit(groupDialog);
    await settle();
    expect(flat(groupDialog.querySelector('#tm-invite-err'))).toBe('kim@outlook.com can’t accept yet: of personal addresses, only gmail.com ones can sign in to GateRook for now.');
    retype(groupDialog, 'sam@gmail.com');
    await settle();
    submit(groupDialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['sam@gmail.com'] } }]);
  });

  it('an address at the domain a member of the company’s tenant signs in with is the company’s own in Invite people', async () => {
    // As the core invites: the team service learnt that domain from the member's sign-in, and admits it as internal.
    const tenant = '0d9f2c1e-5a7b-4c3d-9e8f-1a2b3c4d5e6f';
    const lee: OrgPerson = { id: member('lee'), name: 'Lee Park', email: 'lee@acme.onmicrosoft.com', organization: tenant, provider: 'entra' };
    world.orgs = [org({ allowExternal: false, members: [person(me, 'admin'), person(lee)], memberCount: 2,
      sources: [...org().sources, { id: `entra:${tenant}`, provider: 'entra', domain: null, tenant }] })];
    confirm = () => Promise.resolve(DONE);
    const el = await render();
    const dialog = await openInvite(el);
    type(dialog, '#tm-invite-people', 'dana@partner.example, ');
    await settle();
    submit(dialog);
    await settle();
    expect(flat(dialog.querySelector('#tm-invite-err'))).toBe('Acme admits only people of its own domains. To invite someone from outside, turn on Allow external members.');
    expect(tags(dialog)).toEqual(['dana@partner.example (wrong)']);
    expect(actions).toEqual([]);

    retype(dialog, 'dana@acme.onmicrosoft.com');
    await settle();
    expect(dialog.querySelector('#tm-invite-err')).toBeNull();
    submit(dialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['dana@acme.onmicrosoft.com'] } }]);
  });

  it('a core without the list of public mail domains leaves Invite people as it was', async () => {
    world.mailDomains = null;
    world.orgs = [org({ allowExternal: false })];
    const el = await render();
    const dialog = await openInvite(el);
    type(dialog, '#tm-invite-people', 'kim@outlook.com');
    await settle();
    expect(box(dialog).checked).toBe(false);
    submit(dialog);
    await settle();
    expect(flat(dialog.querySelector('#tm-invite-err'))).toBe('Acme admits only people of its own domains. To invite someone from outside, turn on Allow external members.');
  });

  it('Invite people offers no external members box where they are on, nor in a group', async () => {
    let el = await render();
    let dialog = await openInvite(el);
    expect(dialog.open).toBe(true);
    expect(box(dialog)).toBeNull();
    expect(flat(dialog.querySelector('#tm-invite-hint'))).toBe('Press Enter, a comma or a space after each address.');

    fixture.destroy();
    document.body.innerHTML = '';
    world.orgs = [org({ kind: 'group', sources: [], allowExternal: false })];
    el = await render();
    dialog = await openInvite(el);
    expect(dialog.open).toBe(true);
    expect(box(dialog)).toBeNull();
  });

  it('a refusal of an address as outside the company points to the box in Invite people, not to Company settings', async () => {
    // Bound to an Entra tenant only: GateRook can't tell from an address, so the Team Service decides.
    const tenant = '0d9f2c1e-5a7b-4c3d-9e8f-1a2b3c4d5e6f';
    world.orgs = [org({ allowExternal: true, sources: [{ id: `entra:${tenant}`, provider: 'entra', domain: null, tenant }] })];
    const refusals = [
      'Not allowed in this organization: This address isn\'t of the company\'s domains or tenants. Invite it as someone outside the company, which an admin allows under Company settings › Membership › Edit (Allow external members).',
      'Too many requests: Too many requests in a short time. Try again in a few minutes.',
    ];
    confirm = (a) => {
      if (a.kind === 'org-widen' && a.change.what === 'external') return (allowsExternal(a), Promise.resolve(DONE));
      return Promise.reject(new Error(refusals.shift() ?? 'unexpected'));
    };
    const el = await render();
    const dialog = await openInvite(el);
    expect(box(dialog)).toBeNull();
    // Another admin turned external members off meanwhile: the refusal names the way out here, and the box shows.
    world.orgs = world.orgs.map((x) => ({ ...x, allowExternal: false }));
    type(dialog, '#tm-invite-people', 'vd@partner.example');
    await settle();
    submit(dialog);
    await settle();
    expect(dialog.open).toBe(true);
    const alert = dialog.querySelector('[role="alert"]')!;
    expect(flat(alert.querySelector('.gw-alert__title'))).toBe('Nobody was invited.');
    expect(flat(alert.querySelector('.gw-alert__body'))).toBe('Acme admits only people of its own domains and tenants. To invite someone from outside, turn on Allow external members, then send the invitations again.');
    expect(box(dialog).checked).toBe(false);

    // Checked and sent again: external members first, then the invitations, whose refusal says what the core said.
    flip(box(dialog), true);
    await settle();
    submit(dialog);
    await settle();
    expect(actions.slice(-2)).toEqual([
      { kind: 'org-widen', org: ACME, change: { what: 'external' } },
      { kind: 'org-admit', org: ACME, change: { what: 'invite', addresses: ['vd@partner.example'] } },
    ]);
    expect(flat(dialog.querySelector('[role="alert"] .gw-alert__title'))).toBe('Nobody was invited.');
    expect(flat(dialog.querySelector('[role="alert"] .gw-alert__body'))).toBe('Too many requests: Too many requests in a short time. Try again in a few minutes.');
    // External members are on now: the box says so, checked and disabled, until the dialog opens again.
    expect(box(dialog).checked).toBe(true);
    expect(box(dialog).disabled).toBe(true);
    expect(flat(dialog.querySelector('#tm-invite-external-hint'))).toBe('Applies to all of Acme, not only these invitations: admins may invite addresses outside its domains. Which environments they can use is set in the policy (People outside Acme).');
  });

  it('saying no to external members, or their failure, sends nothing and leaves Invite people as it was', async () => {
    world.orgs = [org({ allowExternal: false })];
    const answers: (() => Promise<TeamActionResult>)[] = [
      () => Promise.resolve({ done: false, answer: null }),
      () => Promise.reject(new Error('This changed meanwhile. Reload the page and try again.')),
    ];
    confirm = () => answers.shift()!();
    const el = await render();
    const dialog = await openInvite(el);
    type(dialog, '#tm-invite-people', 'sam@gmail.com');
    await settle();
    expect(box(dialog).checked).toBe(true);
    submit(dialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-widen', org: ACME, change: { what: 'external' } }]);
    expect(dialog.open).toBe(true);
    expect(box(dialog).checked).toBe(true);
    expect(dialog.querySelector('[role="alert"]')).toBeNull();

    submit(dialog);
    await settle();
    expect(actions).toEqual([
      { kind: 'org-widen', org: ACME, change: { what: 'external' } },
      { kind: 'org-widen', org: ACME, change: { what: 'external' } },
    ]);
    expect(dialog.open).toBe(true);
    expect(flat(dialog.querySelector('[role="alert"] .gw-alert__title'))).toBe('External members weren’t turned on.');
    expect(flat(dialog.querySelector('[role="alert"] .gw-alert__body'))).toBe('This changed meanwhile. Reload the page and try again.');
    expect(tags(dialog)).toEqual(['sam@gmail.com']);
    expect(toasts()).toEqual([]);
  });

  it('in a browser the external members box in Invite people is unavailable with its reason', async () => {
    desktop = { ...desktop, teamActionResult: undefined, confirmsTeamActions: false };
    world.orgs = [org({ allowExternal: false })];
    const el = await render();
    const dialog = await openInvite(el);
    type(dialog, '#tm-invite-people', 'sam@gmail.com');
    await settle();
    expect(box(dialog).checked).toBe(false);
    expect(box(dialog).disabled).toBe(true);
    expect(box(dialog).getAttribute('aria-describedby')).toBe('tm-invite-external-hint tm-desktop-only');
    expect(button(dialog, 'Send invitations').getAttribute('aria-describedby')).toBe('tm-desktop-only');
  });

  // ── The key ──────────────────────────────────────────────────────────────────────────────────────────────────

  it('an admin sees the key: the code to copy, the recovery code’s state, and the admins with the computers that sign for them', async () => {
    world.devices = [...world.devices, miniOfAlex];
    world.computers = { [priya.id]: [{ id: PRIYA_AIR, name: 'Priya’s MacBook Air', platform: 'macOS 26', lastSeenAt: null, named: true, admittedFrom: true }] };
    world.history = HISTORY;
    world.orgs = [org({
      members: [person(me, 'admin'), person(priya, 'admin')], memberCount: 2,
      key: key({ admins: [signer(me, MBP, true), signer(me, MAC_MINI), signer(priya, PRIYA_AIR)] }),
    })];
    const el = await render();
    const card = el.querySelector('#company-key') as HTMLElement;
    expect(card.querySelector('#tm-key-title')?.textContent).toBe('Company key');
    expect(card.querySelector('#tm-key-code')?.textContent).toBe('50750 14280 89027 83828 25284');
    expect(card.querySelector('button[aria-label="Copy the company code"]')).not.toBeNull();
    // Only that a recovery code exists, and since when: the history says when it was made.
    expect(flat(card.querySelector('.gw-secret'))).toBe(`Created ${shortDate('2026-10-13T12:00:00Z', NOW)} Replace`);
    expect(button(card, 'Replace').getAttribute('aria-label')).toBe('Replace the recovery code of Acme');
    const admins = Array.from(card.querySelectorAll('[aria-labelledby="tm-key-admins-cap"] tbody tr')).map(flat);
    expect(admins).toEqual([
      'AM Alex Morgan alex@acme.example You Alex’s MacBook Pro This computer, Alex’s Mac mini',
      'PN Priya Nair priya@acme.example Priya’s MacBook Air',
    ]);
    // Three computers sign for two admins, and each signs by itself: the rule counts computers.
    expect(card.querySelector('#tm-key-need-of')?.textContent).toBe('of 3 admin computers');
    expect(Array.from(card.querySelectorAll('#tm-key-need option')).map((o) => o.textContent)).toEqual(['1', '2', '3']);
    expect(card.querySelector('#tm-key-need-hint')?.textContent).toContain('two computers of one admin are two signatures');
    expect(card.querySelector('#tm-key-proposals-title')).toBeNull();
  });

  it('a computer removed from its admin’s account is marked, and one change takes it out of the ones that sign', async () => {
    world.devices = [...world.devices, { ...miniOfAlex, state: 'revoked' }];
    world.orgs = [org({
      members: [person(me, 'admin'), person(priya, 'admin')], memberCount: 2,
      key: key({ admins: [signer(me, MBP, true), { ...signer(me, MAC_MINI), removed: true }, signer(priya, PRIYA_AIR)] }),
    })];
    confirm = (a) => {
      if (a.kind === 'org-root' && a.change.what === 'computer') {
        world.orgs = [org({ members: [person(me, 'admin'), person(priya, 'admin')], memberCount: 2,
          key: key({ admins: [signer(me, MBP, true), signer(priya, PRIYA_AIR)] }) })];
      }
      return Promise.resolve({ done: true, answer: { state: 'done' } });
    };
    const el = await render();
    const card = el.querySelector('#company-key') as HTMLElement;
    const admins = Array.from(card.querySelectorAll('[aria-labelledby="tm-key-admins-cap"] tbody tr')).map(flat);
    expect(admins[0]).toBe('AM Alex Morgan alex@acme.example You Alex’s MacBook Pro This computer, Alex’s Mac mini Removed from the account');
    const alert = card.querySelector('.gw-alert--warning') as HTMLElement;
    expect(flat(alert)).toContain('Take Alex’s Mac mini out. It was removed from your account, but Acme\'s history still names it as a computer that signs for Alex Morgan.');
    expect(button(alert, 'Remove').querySelector('.gw-sr-only')?.textContent).toBe(' Alex’s Mac mini from the computers that sign for Alex Morgan');
    button(alert, 'Remove').click();
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'computer', device: MAC_MINI } }]);
    expect(toasts()).toEqual(['Alex’s Mac mini no longer signs for Acme | Only Alex’s MacBook Pro signs for Alex Morgan now.']);
    expect(card.querySelector('.gw-alert--warning')).toBeNull();
  });

  it('an organization the Team Service no longer serves the person in, without an entry that removed them, is unconfirmed', async () => {
    world.orgs = [org({ unconfirmed: true })];
    const el = await render();
    expect(el.querySelector('#tm-people-unconfirmed')?.textContent).toBe('Acme\'s history on this computer doesn\'t show that you were removed, so nothing changes here until it does. Ask an admin of Acme, or write to support@gaterook.com.');
    expect(el.textContent).toContain('GateRook Teams no longer serves you as a member of Acme.');
    world.orgs = [org()];
    fixture.destroy();
    document.body.innerHTML = '';
    const again = await render();
    expect(again.querySelector('#tm-people-unconfirmed')).toBeNull();
  });

  it('a share that ended in an organization that was deleted names it by the name its history had', async () => {
    world.orgs = [];
    world.shares = [share({ state: 'revoked', org: 'og' + 'gone'.padEnd(23, 'a'), orgName: 'Acme', orgDeleted: true })];
    const el = await render();
    const ended = el.querySelector('[aria-labelledby="tm-ended-title"]') as HTMLElement;
    expect(ended).not.toBeNull();
    expect(ended.textContent).toContain('Acme, deleted');
    expect(ended.textContent).not.toContain('an organization');
  });

  it('a group has a group key and a group code', async () => {
    world.orgs = [org({ kind: 'group', sources: [] })];
    const el = await render({ company: ACME, companyView: 'settings' });
    expect(el.querySelector('h1')?.textContent).toBe('Company settings');
    const card = el.querySelector('#company-key') as HTMLElement;
    expect(card.querySelector('#tm-key-title')?.textContent).toBe('Group key');
    expect(card.querySelector('#tm-key-code-label')?.textContent).toBe('Group code');
    expect(card.querySelector('button[aria-label="Copy the group code"]')).not.toBeNull();
  });

  it('one admin has nothing to choose: the number is fixed, and the card says why', async () => {
    const el = await render();
    const need = el.querySelector<HTMLSelectElement>('#tm-key-need')!;
    expect(need.disabled).toBe(true);
    expect(need.value).toBe('1');
    expect(el.querySelector('#tm-key-need-of')?.textContent).toBe('of 1 admin');
    expect(el.querySelector('#tm-key-need-hint')?.textContent).toContain('Acme has one admin.');
    expect(el.querySelector('#tm-key-suggest')).toBeNull();
  });

  it('how many admins a change needs is a select; three admins with one needed get a quiet suggestion', async () => {
    const three = (threshold: number): Org => org({
      members: [person(me, 'admin'), person(priya, 'admin'), person(sam, 'admin')], memberCount: 3,
      key: key({ threshold, admins: [signer(me, MBP, true), signer(priya, PRIYA_AIR), signer(sam, SAM_PAD)] }),
    });
    world.orgs = [three(1)];
    // The core's rule: while one admin is enough the change is made, afterwards it is a proposal that waits.
    confirm = (a) => {
      if (world.orgs[0].key!.threshold > 1) return Promise.resolve({ done: true, answer: { id: PROPOSAL_1, state: 'open' } });
      if (a.kind === 'org-root' && a.change.what === 'threshold') world.orgs = [three(a.change.threshold)];
      return Promise.resolve({ done: true, answer: { state: 'done' } });
    };
    const el = await render();
    const card = el.querySelector('#company-key') as HTMLElement;
    expect(card.querySelector('#tm-key-need-of')?.textContent).toBe('of 3 admins');
    expect(flat(card.querySelector('#tm-key-suggest'))).toContain('Consider requiring 2. Acme has 3 admins now. With 1 needed, a single lost or stolen admin computer could change who the admins are.');
    button(card, 'Require 2').click();
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'threshold', threshold: 2 } }]);
    expect(card.querySelector<HTMLSelectElement>('#tm-key-need')!.value).toBe('2');
    expect(card.querySelector('#tm-key-suggest')).toBeNull();
    expect(toasts()).toEqual(['Changes to admins now need 2 of 3 admins | ']);
    // With more than one needed, changes wait as proposals: the card has their place, empty for now.
    expect(card.textContent).toContain('No change to the admins waits.');

    choose(card, '#tm-key-need', '3');
    await settle();
    expect(actions[1]).toEqual({ kind: 'org-root', org: ACME, change: { what: 'threshold', threshold: 3 } });
    // It became a proposal, since two are needed now: the select shows the rule as it still is.
    expect(card.querySelector<HTMLSelectElement>('#tm-key-need')!.value).toBe('2');
    expect(toasts().at(-1)).toBe('Your proposal waits for the other admins | Requiring 3 of 3 admins takes 2 of 3 admins. Other admins can sign it in Company settings › Proposals for up to 7 days.');
  });

  it('creating a recovery code shows it once after the prompt, then asks three of its groups back', async () => {
    const newCode = 'ABCDEFGH IJKLMNOP QRSTUVWX YZ234567 BCDEFGHI';
    world.orgs = [org({ key: key({ recovery: false }) })];
    confirm = () => {
      world.orgs = [org()];
      return Promise.resolve({ done: true, answer: { org: { id: ACME }, recoveryCode: newCode } });
    };
    const el = await render();
    const card = el.querySelector('#company-key') as HTMLElement;
    expect(flat(card)).toContain('None. If every admin computer is lost, nobody can administer Acme again: its shares stop and Acme is removed.');
    button(card, 'Create').click();
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'recovery' } }]);
    const shown = el.querySelector<HTMLDialogElement>('#tm-recovery')!;
    expect(shown.open).toBe(true);
    expect(shown.querySelector('#tm-recovery-title')?.textContent).toBe('Write down the recovery code');
    expect(Array.from(shown.querySelectorAll('#tm-recovery-value code'), (e) => e.textContent).join(' ')).toBe(newCode);
    const groupList = shown.querySelector('ol#tm-recovery-value')!;
    expect(groupList.getAttribute('aria-label')).toBe('Recovery code groups');
    expect(Array.from(groupList.querySelectorAll(':scope > li.gw-copy-field__group > span'), (e) => e.textContent)).toEqual(
      ['Group 1', 'Group 2', 'Group 3', 'Group 4', 'Group 5']);
    // The code can't be shown again: the view has no close button.
    expect(shown.querySelector('.gw-dialog__close')).toBeNull();

    button(shown, 'I wrote it down').click();
    await settle();
    const check = el.querySelector<HTMLDialogElement>('#tm-recovery-check')!;
    expect(shown.open).toBe(false);
    expect(check.open).toBe(true);
    const groups = newCode.split(' ');
    const fields = Array.from(check.querySelectorAll<HTMLInputElement>('input'));
    const asked = fields.map((f) => Number(f.id.replace('tm-recovery-g', '')));
    expect(asked).toHaveLength(3);
    expect(fields.map((f) => f.maxLength)).toEqual([8, 8, 8]);
    expect(Array.from(check.querySelectorAll('label')).map((l) => l.textContent)).toEqual(asked.map((n) => `Group ${n}`));
    // One group is wrong; capitals don't matter for the others.
    fields.forEach((f, i) => type(check, `#${f.id}`, i === 0 ? 'XXXXX' : groups[asked[i] - 1].toLowerCase()));
    await settle();
    submit(check);
    await settle();
    expect(check.open).toBe(true);
    expect(check.querySelector('#tm-recovery-check-error')?.textContent).toBe(`Group ${asked[0]} doesn’t match the code. Look at your note again, or show the code again.`);
    expect(fields.map((f) => f.getAttribute('aria-invalid'))).toEqual(['true', null, null]);

    type(check, `#tm-recovery-g${asked[0]}`, groups[asked[0] - 1]);
    await settle();
    submit(check);
    await settle();
    expect(check.open).toBe(false);
    expect(toasts()).toEqual(['Recovery code checked | Keep your note where only the admins can get it.']);
    // The page keeps no copy.
    expect(el.querySelector('#tm-recovery-value')).toBeNull();
    expect(flat(el.querySelector('#company-key .gw-secret'))).toContain('Created');
  });

  it('skipping the check says that the code can’t be shown again; before that, the code can be shown again', async () => {
    confirm = () => Promise.resolve({ done: true, answer: { org: { id: ACME }, recoveryCode: CODE } });
    const el = await render();
    button(el.querySelector('#company-key') as HTMLElement, 'Replace').click();
    await settle();
    const shown = el.querySelector<HTMLDialogElement>('#tm-recovery')!;
    const check = el.querySelector<HTMLDialogElement>('#tm-recovery-check')!;
    expect(shown.querySelector('#tm-recovery-title')?.textContent).toBe('Write down the new recovery code');
    expect(shown.textContent).toContain('The code that was in use before no longer works.');
    button(shown, 'I wrote it down').click();
    await settle();
    button(check, 'Show the code again').click();
    await settle();
    expect([shown.open, check.open]).toEqual([true, false]);
    expect(Array.from(shown.querySelectorAll('#tm-recovery-value code'), (e) => e.textContent).join(' ')).toBe(CODE);
    expect(toasts()).toEqual([]);
    button(shown, 'Skip the check').click();
    await settle();
    expect([shown.open, check.open]).toEqual([false, false]);
    expect(toasts()).toEqual(['Recovery code not checked | If you didn’t write it down, select Replace in Company settings › Recovery code. It can’t be shown again.']);
    expect(el.querySelector('#tm-recovery-value')).toBeNull();
  });

  it('with more than one admin needed, a new recovery code works once the others signed, and the view says so', async () => {
    world.orgs = [twoNeeded()];
    confirm = () => Promise.resolve({ done: true, answer: { org: { id: ACME }, recoveryCode: CODE } });
    const el = await render();
    button(el.querySelector('#company-key') as HTMLElement, 'Replace').click();
    await settle();
    const shown = el.querySelector<HTMLDialogElement>('#tm-recovery')!;
    expect(flat(shown)).toContain('It works once the other admins signed. Acme needs 2 of 2 admins for this, so other admins must sign your proposal in Company settings › Proposals. Until then the code in use works, and this one doesn\'t.');
    button(shown, 'Skip the check').click();
    await settle();
    expect(toasts().at(-1)).toContain('withdraw any open proposal for it in Company settings › Proposals');
  });

  it('says so when no code came back with the answer: nobody saw it', async () => {
    const el = await render();
    button(el.querySelector('#company-key') as HTMLElement, 'Replace').click();
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'recovery' } }]);
    expect(el.querySelector<HTMLDialogElement>('#tm-recovery')!.open).toBe(false);
    expect(toasts()).toEqual(['A recovery code was made, but it wasn’t shown | Select Replace in Company settings › Recovery code.']);
  });

  it('proposals wait in the key’s card: Sign for one the person hasn’t signed, Withdraw for their own', async () => {
    world.orgs = [twoNeeded()];
    world.proposals = [
      { id: PROPOSAL_1, org: ACME, op: 'root.change', payload: { add: [{ id: SAM_PAD, jwk: {}, account: samKey, address: sam.email, certificate: 'c' }], remove: [], k: 2 },
        signers: [PRIYA_AIR], needed: 2, state: 'open', expiresAt: '2026-10-29T12:00:00Z', signedHere: false },
      { id: PROPOSAL_2, org: ACME, op: 'root.change', payload: { add: [{ id: 'recovery:new', jwk: {} }], remove: ['recovery:first'], k: 2 },
        signers: [MBP], needed: 2, state: 'open', expiresAt: '2026-10-29T12:00:00Z', signedHere: true },
    ];
    const el = await render();
    const rows = (): HTMLElement[] => Array.from(el.querySelectorAll<HTMLElement>('[aria-labelledby="tm-key-proposals-cap"] tbody tr'));
    const ends = shortDate('2026-10-29T12:00:00Z', NOW);
    expect(rows().map(flat)).toEqual([
      `Priya Nair proposes to make Sam Lee an admin 1 of 2 · Priya Nair ${ends} Sign the proposal to make Sam Lee an admin`,
      `You propose to replace the recovery code 1 of 2 · you ${ends} Withdraw your proposal to replace the recovery code`,
    ]);
    button(rows()[0], 'Sign').click();
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'sign', proposal: PROPOSAL_1 } }]);
    expect(toasts()).toEqual(['You signed the proposal | Other admins of Acme can sign it in Company settings › Proposals.']);
    button(rows()[1], 'Withdraw').click();
    await settle();
    expect(calls).toEqual([`withdraw-proposal ${PROPOSAL_2}`]);
    expect(rows()).toHaveLength(1);
  });

  it('somebody who is no admin sees the history, and no key', async () => {
    world.orgs = [asMember()];
    world.history = HISTORY;
    const el = await render();
    expect(el.querySelector('#company-key')).toBeNull();
    expect(el.querySelectorAll('#history tbody tr')).toHaveLength(HISTORY.length);
    expect(people(el).querySelector('button[aria-label^="Role of"]')).toBeNull();
    expect(Array.from(people(el).querySelectorAll('button')).some((b) => /^(Invite people|Remove|New team|Delete Acme)/.test(flat(b)))).toBe(false);
  });

  // ── History ──────────────────────────────────────────────────────────────────────────────────────────────────

  it('shows the history in words, newest first, with who signed each change', async () => {
    world.orgs = [withSam()];
    world.history = HISTORY;
    const el = await render();
    expect(Array.from(el.querySelectorAll('#history tbody th')).map(flat)).toEqual([
      'Alex Morgan made Sam Lee a host for Data Verified',
      'Alex Morgan added Sam Lee to the team Data Verified',
      'Alex Morgan created the team Data Verified',
      'Sam Lee joined Acme, invited by Alex Morgan Verified',
      'Alex Morgan invited sam@acme.example Verified',
      'Alex Morgan created Acme, with a recovery code Verified',
    ]);
    // Signed by: the column after each change.
    expect(Array.from(el.querySelectorAll('#history tbody tr')).map((r) => flat(r.querySelector('td')))).toEqual(Array(6).fill('Alex Morgan'));
    expect(flat(el.querySelector('#tm-history-status'))).toBe('Checked 2 min ago');
    expect(el.querySelector('#history .gw-card__footer')).toBeNull();
  });

  it('shows the newest changes and loads older ones on request, back to the organization’s creation', async () => {
    world.history = [
      ...Array.from({ length: 20 }, (_, i): OrgHistoryEntry => ({ seq: 20 - i, at: '2026-10-20T08:30:00Z', op: 'team.create', signedBy: [me.email], fields: { team: `tm_${i}`, name: `Team ${20 - i}` } })),
      HISTORY.at(-1)!,
    ];
    const el = await render();
    const card = el.querySelector('#history') as HTMLElement;
    expect(card.querySelectorAll('tbody tr')).toHaveLength(15);
    expect(flat(card.querySelector('tbody th'))).toContain('Alex Morgan created the team Team 20');
    expect(flat(card.querySelector('.gw-card__footer p'))).toBe(`Older changes go back to ${shortDate('2026-10-13T12:00:00Z', NOW)}, when Alex Morgan created Acme, with a recovery code.`);
    button(card, 'Load older changes').click();
    await settle();
    expect(card.querySelectorAll('tbody tr')).toHaveLength(21);
    expect(card.querySelector('.gw-card__footer')).toBeNull();
  });

  it('says so when the history didn’t load, and shows the rest of the organization', async () => {
    (TestBed.inject(TeamsApi) as { history: TeamsApi['history'] }).history = () => Promise.reject(new Error('The history is being read. Try again.'));
    const el = await render();
    expect(el.querySelector('#history [role="alert"] .gw-alert__title')?.textContent).toBe('The history didn\'t load.');
    expect(el.querySelector('#history [role="alert"] .gw-alert__body')?.textContent).toBe('The history is being read. Try again.');
    expect(el.querySelector('#company-key')).not.toBeNull();
  });

  // ── What waits ───────────────────────────────────────────────────────────────────────────────────────────────

  it('a change to the admins that waits for the person’s signature has Sign as its primary button, and nothing to decline', async () => {
    world.orgs = [twoNeeded()];
    world.inbox = inbox({ proposals: [{ id: PROPOSAL_1, org: ACME, orgName: 'Acme', by: priya.email, words: 'make sam@acme.example an admin', expiresAt: '2026-10-29T12:00:00Z' }], count: 1 });
    const el = await render();
    expect(el.querySelector('#tm-waiting-title .gw-counter')?.textContent).toBe('1');
    expect(flat(waiting(el))).toContain('Priya Nair proposes to make sam@acme.example an admin priya@acme.example · Acme · Changes to admins need 2 of 2 admins.');
    expect(flat(waiting(el))).toContain(`Ends ${shortDate('2026-10-29T12:00:00Z', NOW)} unless enough admins sign.`);
    const buttons = Array.from(waiting(el).querySelectorAll('button'));
    expect(buttons.map((b) => flat(b).split(' ')[0])).toEqual(['Sign']);
    expect(buttons[0].classList).toContain('gw-btn--primary');
    buttons[0].click();
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'sign', proposal: PROPOSAL_1 } }]);
  });

  it('accepting a request to host is the desktop’s confirmed action; declining ends the role that waits', async () => {
    world.orgs = [asMember()];
    world.inbox = inbox({ proxies: [{ org: ACME, orgName: 'Acme', roles: ['relay', 'serve'], admin: priya.email, until: null, team: PLATFORM, teamName: 'Platform' }], count: 1 });
    const el = await render();
    expect(flat(waiting(el))).toContain('Priya Nair asks you to host for Platform priya@acme.example · A host\'s computer holds the credentials admins give and serves them to Platform\'s clients');
    expect(flat(waiting(el))).toContain('They chose this computer for it.');
    button(waiting(el), 'Accept').click();
    await settle();
    expect(actions).toEqual([{ kind: 'accept-host', org: ACME }]);
    expect(toasts()).toEqual(['This computer hosts for Platform | You can end this role in Account and devices.']);
    button(waiting(el), 'Decline').click();
    await settle();
    expect(calls).toEqual([`withdraw ${me.id}`]);
  });

  it('turning external members on, trusting a domain and putting somebody in a team are confirmed; turning external members off is not', async () => {
    const team = { id: PLATFORM, org: ACME, name: 'Platform', role: 'member' as const, access: 'admin' as const, members: [{ person: me, role: 'member' as const }] };
    world.orgs = [org({ allowExternal: false, members: [person(me, 'admin'), person(sam)], memberCount: 2, teams: [team] })];
    // The person's own domain isn't trusted yet: the field offers it.
    world.domains = { ...world.domains, own: { id: 'google:acme.io', provider: 'google', domain: 'acme.io', tenant: null } };
    confirm = (a) => {
      if (a.kind === 'org-widen' && a.change.what === 'external') world.orgs = world.orgs.map((x) => ({ ...x, allowExternal: true }));
      return Promise.resolve(DONE);
    };
    const el = await render();
    const external = people(el).querySelector<HTMLInputElement>('#tm-external')!;
    expect(external.disabled).toBe(false);
    external.checked = true;
    external.dispatchEvent(new Event('change'));
    await settle();
    expect(actions).toEqual([{ kind: 'org-widen', org: ACME, change: { what: 'external' } }]);
    expect(calls).toEqual([]);
    expect(people(el).querySelector<HTMLInputElement>('#tm-external')!.checked).toBe(true);

    // Off again narrows: at once, with no prompt.
    external.checked = false;
    external.dispatchEvent(new Event('change'));
    await settle();
    expect(calls).toEqual([`external-off ${ACME}`]);
    expect(actions).toHaveLength(1);
    expect(people(el).querySelector<HTMLInputElement>('#tm-external')!.checked).toBe(false);

    button(people(el), 'Add acme.io').click();
    await settle();
    expect(actions[1]).toEqual({ kind: 'org-widen', org: ACME, change: { what: 'source' } });
    people(el).querySelector<HTMLButtonElement>(`#tm-team-${PLATFORM}-add .gw-menu__item`)!.click();
    await settle();
    expect(actions[2]).toEqual({ kind: 'org-widen', org: ACME, change: { what: 'team', team: PLATFORM, member: sam.id } });
    expect(calls).toEqual([`external-off ${ACME}`]);
  });

  it('in a browser, letting more people in is unavailable with its reason, and turning external members off stays', async () => {
    desktop = { ...desktop, teamActionResult: undefined, confirmsTeamActions: false };
    const team = { id: PLATFORM, org: ACME, name: 'Platform', role: 'member' as const, access: 'admin' as const, members: [{ person: me, role: 'member' as const }] };
    world.orgs = [org({ allowExternal: false, members: [person(me, 'admin'), person(sam)], memberCount: 2, teams: [team] })];
    world.domains = { ...world.domains, own: { id: 'google:acme.io', provider: 'google', domain: 'acme.io', tenant: null } };
    let el = await render();
    const off = people(el).querySelector<HTMLInputElement>('#tm-external')!;
    expect(off.disabled).toBe(true);
    expect(off.getAttribute('aria-describedby')).toBe('tm-external-hint tm-desktop-only');
    expect(button(people(el), 'Add member').getAttribute('aria-disabled')).toBe('true');
    expect(button(people(el), 'Add member').getAttribute('aria-describedby')).toBe('tm-desktop-only');
    expect(button(people(el), 'Add acme.io').getAttribute('aria-disabled')).toBe('true');
    expect(button(people(el), 'Add acme.io').getAttribute('aria-describedby')).toBe('tm-own-source tm-desktop-only');
    button(people(el), 'Add acme.io').click();
    await settle();
    expect(calls).toEqual([]);
    // A typed domain says in place that trusting it is the desktop app's.
    const typed = people(el).querySelector<HTMLInputElement>('#tm-domain')!;
    typed.value = 'partner.example';
    typed.dispatchEvent(new Event('input'));
    typed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settle();
    expect(people(el).querySelector('#tm-domain-error')!.textContent).toContain('Trusting a domain is confirmed in the GateRook desktop app.');
    expect(actions).toEqual([]);

    fixture.destroy();
    document.body.innerHTML = '';
    world.orgs = [org({ allowExternal: true, members: [person(me, 'admin'), person(sam)], memberCount: 2, teams: [team] })];
    el = await render();
    const on = people(el).querySelector<HTMLInputElement>('#tm-external')!;
    expect(on.disabled).toBe(false);
    expect(on.getAttribute('aria-describedby')).toBe('tm-external-hint');
    on.checked = false;
    on.dispatchEvent(new Event('change'));
    await settle();
    expect(calls).toEqual([`external-off ${ACME}`]);
  });

  it('an admin types any domain: trusting it is confirmed, and what is never a company\'s domain is refused in place', async () => {
    world.orgs = [org({ members: [person(me, 'admin'), person({ ...sam, email: 'sam@partner.example', organization: 'partner.example' }, 'member', { external: true })], memberCount: 2 })];
    confirm = (a) => {
      if (a.kind === 'org-widen' && a.change.what === 'domain' && a.change.domain === 'gmail.com') {
        return Promise.reject(Object.assign(new Error('gmail.com is a public email domain: anyone can get an address there, so it is never a company\'s own. Its people join only as external members (Allow external members).'), { status: 422 }));
      }
      if (a.kind === 'org-widen' && a.change.what === 'domain') {
        world.orgs = world.orgs.map((x) => ({ ...x, sources: [...x.sources, { id: 'google:partner.example', provider: 'google', domain: 'partner.example', tenant: null, how: 'trusted' as const, by: me.email, at: '2026-11-21T10:00:00Z' }] }));
      }
      return Promise.resolve(DONE);
    };
    const el = await render();
    const field = people(el).querySelector<HTMLInputElement>('#tm-domain')!;
    expect(field.getAttribute('aria-describedby')).toBe('tm-domain-hint');
    expect(people(el).querySelector('#tm-domain-hint')!.textContent).toBe('Press Enter to add it. A trusted domain lets nobody in: people join only by invitation.');
    expect(people(el).querySelector('label[for="tm-domain"]')!.textContent).toBe('Trusted domains and tenants');
    // The company's one domain stays: no remove button.
    const tags = () => Array.from(people(el).querySelectorAll('ul[aria-label="Trusted domains and tenants of Acme"] > li')).map((li) => li.querySelector('.gw-tag__label')!.textContent!.trim());
    expect(tags()).toEqual(['acme.example']);
    expect(people(el).querySelector('ul[aria-label="Trusted domains and tenants of Acme"] .gw-tag__remove')).toBeNull();

    // A public email domain is refused in place, in the core's words, and nothing is trusted.
    field.value = 'gmail.com';
    field.dispatchEvent(new Event('input'));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settle();
    expect(actions).toEqual([{ kind: 'org-widen', org: ACME, change: { what: 'domain', domain: 'gmail.com' } }]);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(people(el).querySelector('#tm-domain-error')!.textContent).toContain('gmail.com is a public email domain');
    expect(field.getAttribute('aria-describedby')).toBe('tm-domain-error tm-domain-hint');
    expect(tags()).toEqual(['acme.example']);

    // Any other domain is trusted as typed, confirmed in the desktop's prompt.
    field.value = 'Partner.Example';
    field.dispatchEvent(new Event('input'));
    await settle();
    expect(field.getAttribute('aria-invalid')).toBeNull();
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settle();
    expect(actions[1]).toEqual({ kind: 'org-widen', org: ACME, change: { what: 'domain', domain: 'Partner.Example' } });
    expect(calls).toEqual([]);
    expect(tags()).toEqual(['acme.example', 'partner.example']);
    expect(toasts()).toContain('Acme trusts partner.example | People it invites there count as its own.');
    const how = Array.from(people(el).querySelectorAll('dl[aria-label="How Acme\'s domains were added"] .gw-kv__row'))
      .map((r) => `${r.querySelector('dt')!.textContent!.trim()}: ${r.querySelector('dd')!.textContent!.trim()}`);
    expect(how).toEqual(['acme.example: Work domain', 'partner.example: Trusted by Alex Morgan, Nov 21']);
  });

  it('trusting another domain waits while a member\'s computer is behind; the account\'s own domain can be added', async () => {
    world.orgs = [org({ members: [person(me, 'admin'), person(priya)], memberCount: 2 })];
    world.domains = { ...world.domains, own: { id: 'google:acme.io', provider: 'google', domain: 'acme.io', tenant: null },
      behind: [{ address: priya.email, devices: [{ name: 'Priya’s MacBook Air', appVersion: '2.0.0' }] }] };
    const el = await render();
    const warning = people(el).querySelector<HTMLElement>('.gw-alert--warning[role="status"]')!;
    expect(warning.querySelector('.gw-alert__title')!.textContent).toBe('Trusting another domain waits for Priya Nair to update GateRook');
    expect(warning.querySelector('.gw-alert__body')!.textContent).toBe('Priya’s MacBook Air runs GateRook 2.0.0, which can\'t read such a domain: Acme\'s history would stop verifying there. Your account\'s own domain can be added now.');
    expect(people(el).querySelector('#tm-own-source')!.textContent).toBe('Your account\'s domain.');
    // Typed, the account's own domain is trusted as theirs.
    const field = people(el).querySelector<HTMLInputElement>('#tm-domain')!;
    field.value = 'acme.io.';
    field.dispatchEvent(new Event('input'));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settle();
    expect(actions).toEqual([{ kind: 'org-widen', org: ACME, change: { what: 'source' } }]);
  });

  it('removing a trusted domain asks first, naming who counts as the company\'s own by it; the list says how each was added', async () => {
    world.orgs = [org({
      sources: [
        { id: 'google:acme.example', provider: 'google', domain: 'acme.example', tenant: null, how: 'create', by: me.email, at: '2026-10-01T09:00:00Z' },
        { id: 'google:partner.example', provider: 'google', domain: 'partner.example', tenant: null, how: 'trusted', by: me.email, at: '2026-10-20T09:40:00Z' },
      ],
      members: [person(me, 'admin'), person(priya), person({ ...sam, email: 'sam@partner.example', organization: 'partner-corp.example' })], memberCount: 3,
    })];
    const el = await render();
    const how = Array.from(people(el).querySelectorAll('dl[aria-label="How Acme\'s domains were added"] .gw-kv__row'))
      .map((r) => `${r.querySelector('dt')!.textContent!.trim()}: ${r.querySelector('dd')!.textContent!.trim()}`);
    expect(how).toEqual(['acme.example: Alex Morgan\'s account, when Acme was created', 'partner.example: Trusted by Alex Morgan, Oct 20']);
    people(el).querySelector<HTMLButtonElement>('[aria-label="Remove partner.example"]')!.click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-confirm')!;
    expect(dialog.querySelector('#tm-confirm-title')!.textContent).toBe('Remove partner.example from Acme?');
    expect(dialog.querySelector('#tm-confirm-desc')!.textContent).toBe('Sam Lee stays a member of Acme and stays its own. People invited at partner.example from now on are External.');
    expect(calls).toEqual([]);
    button(dialog, 'Remove domain').click();
    await settle();
    expect(calls).toEqual([`remove-source ${ACME} google:partner.example`]);
    expect(actions).toEqual([]);
    expect(toasts()).toContain('partner.example removed from Acme | Its members stay as they are.');
  });

  it('a member who isn\'t an admin sees the trusted domains and nothing to change, and nobody is offered a company to ask to join', async () => {
    world.orgs = [org({ role: 'member', access: 'client', members: [person(me), person(priya, 'admin')], memberCount: 2 }),
      org({ id: `og${'other'.padEnd(23, 'o')}`, name: 'Other Co', role: null, access: null, followed: false, key: null, members: [] })];
    const el = await render();
    expect(el.querySelector('#tm-domain')).toBeNull();
    expect(Array.from(el.querySelectorAll('ul[aria-label="Trusted domains and tenants"] .gw-tag__label')).map((l) => l.textContent)).toEqual(['acme.example']);
    expect(el.textContent).not.toContain('Ask to join');
    expect(el.textContent).not.toContain('work domain');
    expect(calls).toEqual([]);
  });

  // ── Whom hosts admit, and the policy ─────────────────────────────────────────────────────────────────────────

  it('hosts admit nobody, and no switch says otherwise, even where a company’s history still lets them', async () => {
    // Only an admin adds people (the owner's decision of 2026-11-20) and the Team Service refuses an admission no
    // admin signed: the setting changes nothing anybody can do, so the page doesn't show it.
    world.orgs = [org({ admissionHosts: 'internal' })];
    let el = await render();
    expect(people(el).querySelector('#tm-admission')).toBeNull();
    expect(people(el).querySelector('#tm-external')).not.toBeNull();
    expect(flat(people(el))).not.toContain('Hosts admit colleagues');

    fixture.destroy();
    document.body.innerHTML = '';
    world.orgs = [org({ kind: 'group', sources: [], admissionHosts: 'internal' })];
    el = await render();
    expect(people(el).querySelector('#tm-admission')).toBeNull();
    expect(people(el).querySelector('#tm-policy-title')).not.toBeNull();
  });

  it('an admin sees the policy as the history holds it, and who changed it last', async () => {
    let el = await render();
    const card = people(el).querySelector('[aria-labelledby="tm-policy-title"]')!;
    expect(policyLines(el)).toEqual([
      'Sharing: On', 'Remote access: Every environment', 'Copies: Development and staging', 'New share hosts approved by: Endpoint owner', 'People outside Acme: Every environment',
      'Longest share: 365 days; production 90',
    ]);
    expect(flat(card.querySelector('.gw-text-caption'))).toBe('GateRook\'s defaults: nobody changed them yet.');

    fixture.destroy();
    document.body.innerHTML = '';
    world.policy = { ...policy(), sharing: { enabled: false, external: { dev: 'not-allowed', stage: 'not-allowed', prod: 'not-allowed' } }, version: 3 };
    world.history = [{ seq: 4, at: '2026-10-20T08:31:00Z', op: 'policy.set', signedBy: [me.email], fields: { version: 3, policy: {} } }];
    el = await render();
    const changed = people(el).querySelector('[aria-labelledby="tm-policy-title"]')!;
    expect(policyLines(el)).toContain('Sharing: Off: nobody makes a new share');
    expect(policyLines(el)).toContain('People outside Acme: Not allowed');
    expect(flat(changed.querySelector('.gw-text-caption'))).toBe('Changed Oct 20 by Alex Morgan.');

    // A change of today says so in the sentence's own case.
    fixture.destroy();
    document.body.innerHTML = '';
    world.policy = { ...world.policy, version: 4 };
    world.history = [{ seq: 5, at: '2026-10-22T11:58:00Z', op: 'policy.set', signedBy: [me.email], fields: { version: 4, policy: {} } }];
    el = await render();
    expect(flat(people(el).querySelector('[aria-labelledby="tm-policy-title"] .gw-text-caption'))).toBe('Changed today by Alex Morgan.');
  });

  it('nobody but an admin sees the policy, and an admin on a computer that signs nothing can’t open the editor', async () => {
    world.orgs = [asMember()];
    let el = await render();
    expect(people(el).querySelector('#tm-policy-title')).toBeNull();
    expect(calls.filter((c) => c.startsWith('set-policy'))).toEqual([]);

    fixture.destroy();
    document.body.innerHTML = '';
    world.orgs = [org({ key: key({ signsHere: false, admins: [signer(me, MAC_MINI)] }) })];
    el = await render();
    const edit = button(people(el), 'Edit policy');
    expect(edit.getAttribute('aria-disabled')).toBe('true');
    expect(edit.getAttribute('aria-describedby')).toBe('tm-other-computer-reason');
    edit.click();
    await settle();
    expect(el.querySelector<HTMLDialogElement>('#tm-policy')!.open).toBe(false);
  });

  it('a stricter policy is set from the page as a whole, with the version it was made from', async () => {
    const el = await render();
    button(people(el), 'Edit policy').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-policy')!;
    expect(dialog.open).toBe(true);
    expect(document.activeElement?.id).toBe('tm-policy-sharing');
    expect(dialog.querySelector<HTMLInputElement>('#tm-policy-share-days-prod')!.value).toBe('90');
    expect(dialog.querySelector<HTMLSelectElement>('#tm-policy-copy-prod')!.value).toBe('not-allowed');
    expect(dialog.querySelector<HTMLInputElement>('#tm-policy-share-days-prod')!.getAttribute('aria-labelledby')).toBe('tm-policy-row-share-days tm-policy-col-prod');
    type(dialog, '#tm-policy-share-days-prod', '30');
    choose(dialog, '#tm-policy-transport', 'relay-only');
    await settle();
    expect(dialog.querySelector('[role="status"]')).toBeNull();
    submit(dialog);
    await settle();
    expect(calls).toEqual([`set-policy ${ACME}`]);
    expect(actions).toEqual([]);
    const sent = world.policiesSet[0];
    expect(sent).toEqual({ ...policy(), share: { maxDays: { dev: 365, stage: 365, prod: 30 } }, transport: { relay: 'relay-only' }, version: 1 });
    expect(dialog.open).toBe(false);
    expect(policyLines(el)).toContain('Longest share: 365 days; production 30');
  });

  it('a looser policy is the desktop’s confirmed change, and the editor says first what it lets in', async () => {
    confirm = (a) => {
      if (a.kind === 'org-widen' && a.change.what === 'policy') world.policy = { ...(a.change.policy as OrgPolicy), version: 2 };
      return Promise.resolve(DONE);
    };
    const el = await render();
    button(people(el), 'Edit policy').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-policy')!;
    choose(dialog, '#tm-policy-copy-prod', 'allowed');
    type(dialog, '#tm-policy-share-days-prod', '120');
    // Stricter at the same time: it doesn't count as letting anything in.
    type(dialog, '#tm-policy-reconfirm-dev', '14');
    await settle();
    expect(flat(dialog.querySelector('[role="status"] .gw-alert__title'))).toBe('This lets more in: Copies (production) and Longest share (production).');
    expect(flat(dialog.querySelector('#tm-policy-looser'))).toBe('Saving asks you to confirm in a prompt that says what it lets in.');
    submit(dialog);
    await settle();
    expect(calls).toEqual([]);
    expect(actions).toHaveLength(1);
    const a = actions[0] as Extract<TeamAction, { kind: 'org-widen' }>;
    expect(a.org).toBe(ACME);
    expect(a.change).toEqual({ what: 'policy', policy: { ...policy(),
      modes: { remote: { dev: 'allowed', stage: 'allowed', prod: 'allowed' }, copy: { dev: 'allowed', stage: 'allowed', prod: 'allowed' } },
      share: { maxDays: { dev: 365, stage: 365, prod: 120 } }, reconfirm: { days: { dev: 14, stage: 30, prod: 7 } }, version: 1 } });
    expect(dialog.open).toBe(false);
    expect(policyLines(el)).toContain('Copies: Every environment');

    // Saying no in the prompt keeps the editor as it was.
    confirm = () => Promise.resolve({ done: false, answer: null });
    button(people(el), 'Edit policy').click();
    await settle();
    choose(dialog, '#tm-policy-serve-prod', 'allowed');
    submit(dialog);
    await settle();
    expect(actions).toHaveLength(2);
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector<HTMLSelectElement>('#tm-policy-serve-prod')!.value).toBe('allowed');
  });

  it('in a browser, a looser policy can’t be saved and says why, and a stricter one can', async () => {
    desktop = { ...desktop, teamActionResult: undefined, confirmsTeamActions: false };
    // An admin locked production for people outside Acme: letting them in again is looser.
    world.policy = { ...policy(), sharing: { enabled: true, external: { dev: 'allowed', stage: 'allowed', prod: 'not-allowed' } } };
    const el = await render();
    button(people(el), 'Edit policy').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-policy')!;
    const save = button(dialog, 'Save policy');
    choose(dialog, '#tm-policy-external-prod', 'allowed');
    await settle();
    expect(flat(dialog.querySelector('#tm-policy-looser'))).toBe('Saving it is confirmed in the GateRook desktop app. Here you can make the policy stricter.');
    expect(save.getAttribute('aria-disabled')).toBe('true');
    expect(save.getAttribute('aria-describedby')).toBe('tm-policy-looser');
    submit(dialog);
    await settle();
    expect(calls).toEqual([]);
    choose(dialog, '#tm-policy-external-prod', 'not-allowed');
    choose(dialog, '#tm-policy-updates-dev', 'confirm');
    await settle();
    expect(save.getAttribute('aria-disabled')).toBeNull();
    submit(dialog);
    await settle();
    expect(calls).toEqual([`set-policy ${ACME}`]);
    expect(world.policiesSet[0]['updates']).toEqual({ widen: { dev: 'confirm', stage: 'auto', prod: 'confirm' } });
  });

  it('requires native confirmation to delegate host approvals, and switching back uses the narrowing route', async () => {
    confirm = async a => {
      if (a.kind === 'org-widen' && a.change.what === 'policy') world.policy = { ...(a.change.policy as OrgPolicy), version: 2 };
      return DONE;
    };
    const el = await render();
    button(people(el), 'Edit policy').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-policy')!;
    const control = '#tm-policy-host-approval';
    expect(dialog.querySelector<HTMLSelectElement>(control)?.value).toBe('owner');
    choose(dialog, control, 'admins');
    await settle();
    expect(dialog.querySelector(control + '-hint')?.textContent).toContain('owner is offline');
    expect(dialog.querySelector('#tm-policy-looser')).not.toBeNull();
    submit(dialog);
    await settle();
    expect(actions).toContainEqual(expect.objectContaining({ kind: 'org-widen', org: ACME,
      change: expect.objectContaining({ what: 'policy', policy: expect.objectContaining({ hosting: { approval: 'admins' } }) }) }));
    button(people(el), 'Edit policy').click();
    await settle();
    choose(dialog, control, 'owner');
    await settle();
    expect(dialog.querySelector('#tm-policy-looser')).toBeNull();
    submit(dialog);
    await settle();
    expect(world.policiesSet.at(-1)?.['hosting']).toEqual({ approval: 'owner' });
    expect(actions).toHaveLength(1);
  });

  it('numbers are checked before anything is sent, a lease no longer than the longest one', async () => {
    const el = await render();
    button(people(el), 'Edit policy').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-policy')!;
    type(dialog, '#tm-policy-share-days-prod', '0');
    type(dialog, '#tm-policy-lease-prod', '5');
    type(dialog, '#tm-policy-reconfirm-stage', 'soon');
    await settle();
    // Nothing is marked before Save.
    expect(dialog.querySelector('.gw-field__error')).toBeNull();
    submit(dialog);
    await settle();
    expect(calls).toEqual([]);
    expect(actions).toEqual([]);
    expect(Array.from(dialog.querySelectorAll('.gw-field__error')).map(flat)).toEqual([
      'A whole number of days from 1 to 365.', 'A whole number of days from 1 to 90.', 'No longer than the longest lease, 3 days.',
    ]);
    expect(dialog.querySelector('#tm-policy-share-days-prod')!.getAttribute('aria-invalid')).toBe('true');
    expect(dialog.querySelector('#tm-policy-share-days-prod')!.getAttribute('aria-describedby')).toBe('tm-policy-share-days-prod-error');
    expect(document.activeElement?.id).toBe('tm-policy-share-days-prod');
    expect(dialog.open).toBe(true);
  });

  it('a policy another admin changed meanwhile is read again, and the editor starts over from it', async () => {
    const el = await render();
    button(people(el), 'Edit policy').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-policy')!;
    type(dialog, '#tm-policy-share-days-prod', '30');
    world.policy = { ...policy(), share: { maxDays: { dev: 365, stage: 365, prod: 60 } }, version: 2 };
    const api = TestBed.inject(TeamsApi);
    api.setOrgPolicy = () => Promise.reject(new ApiError('conflict', 409, { title: 'Changed meanwhile', detail: 'The policy of Acme changed since you opened it. Look at it again, then make your change.' }));
    submit(dialog);
    await settle();
    expect(dialog.open).toBe(true);
    expect(flat(dialog.querySelector('[role="alert"] .gw-alert__title'))).toBe('The policy wasn\'t changed.');
    expect(flat(dialog.querySelector('[role="alert"] .gw-alert__body'))).toBe('The policy of Acme changed since you opened it. Look at it again, then make your change.');
    expect(dialog.querySelector<HTMLInputElement>('#tm-policy-share-days-prod')!.value).toBe('60');
  });

  it('a request says when approving also makes the person a member, or adds them to the share’s team', async () => {
    world.inbox = inbox({ requests: [
      { ...request, joinsOrg: 'Acme', joinsTeam: 'Platform' },
      { ...request, id: 'req_team00000001', name: 'Jo Park', email: 'jo@acme.example', joinsOrg: null, joinsTeam: 'Platform' },
      { ...request, id: 'req_org000000001', name: 'Di Wu', email: 'di@acme.example', joinsOrg: 'Acme', joinsTeam: null },
      { ...request, id: 'req_none00000001', name: 'Al Roe', email: 'al@acme.example' },
    ], count: 4 });
    const el = await render();
    const rows = Array.from(waiting(el).querySelectorAll('li')).map(flat);
    expect(rows[0]).toContain('Approving also makes them a member of Acme and adds them to the team Platform.');
    expect(rows[1]).toContain('Approving also adds them to the team Platform.');
    expect(rows[2]).toContain('Approving also makes them a member of Acme.');
    expect(rows[3]).not.toContain('Approving also');
  });

  // ── First contact ────────────────────────────────────────────────────────────────────────────────────────────

  it('joining shows who runs the organization and its code first, accepts what was shown, then waits for an admin’s computer', async () => {
    world.inbox = inbox({ invitations: [{ id: 'inv_partner01', org: PARTNER, orgName: 'Partner Co', kind: 'company', role: 'member', invitedBy: 'Jonas Weber', expiresAt: '2026-11-04T12:00:00Z' }], count: 1 });
    let el = await render();
    expect(flat(waiting(el))).toContain('Jonas Weber invites you to Partner Co Company · you join as a client.');
    button(waiting(el), 'Join').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-join')!;
    expect(dialog.open).toBe(true);
    // Nothing is accepted, and nothing kept, before the person saw who runs it.
    expect(calls).toEqual([`first-contact ${PARTNER}`]);
    expect(dialog.querySelector('#tm-join-title')?.textContent).toBe('Join Partner Co?');
    expect(Array.from(dialog.querySelectorAll('tbody tr')).map(flat)).toEqual([
      'JO jonas@partner.example External partner.example By their identity provider',
      'LE lena@partner.example External partner.example Not confirmed now',
    ]);
    expect(dialog.textContent).toContain('it is what Partner Co\'s own history says');
    expect(dialog.querySelector('#tm-join-code-label')?.textContent).toBe('Company code');
    expect(dialog.querySelector('#tm-join-code-hint')?.textContent).toContain('Company settings under Company key');
    expect(dialog.querySelector('#tm-join-code')?.textContent).toBe('31904 77215 06638 59120 44873');
    button(dialog, 'Join Partner Co').click();
    await settle();
    expect(calls).toEqual([`first-contact ${PARTNER}`, `accept-invitation inv_partner01 ${PARTNER} ${'G'.repeat(43)}`]);
    // Joining gives nothing away: no prompt.
    expect(actions).toEqual([]);
    expect(dialog.open).toBe(false);
    expect(flat(waiting(el))).toContain('Waiting for an admin\'s computer You accepted the invitation to Partner Co. You are in as soon as the GateRook of one of its admins is online: jonas@partner.example or lena@partner.example. Nobody has to decide again.');
    // Nothing to decide: no counter counts it, and the row has no button.
    expect(el.querySelector('#tm-waiting-title .gw-counter')).toBeNull();
    expect(waiting(el).querySelector('button')).toBeNull();
    expect(rememberedJoins('ac_alex')).toEqual([{ org: PARTNER, name: 'Partner Co', admins: ['jonas@partner.example', 'lena@partner.example'] }]);

    // Opened again, the page still says so: it remembers what the person accepted.
    fixture.destroy();
    document.body.innerHTML = '';
    el = await render();
    expect(flat(waiting(el))).toContain('You accepted the invitation to Partner Co.');

    // An admin's computer completed the join: the organization is the person's, and nothing waits.
    world.invitedTo = [];
    world.orgs = [org(), org({ id: PARTNER, name: 'Partner Co', role: 'member', access: 'client', members: [person(me)], key: key({ signsHere: false, admins: [] }) })];
    events.emit('team.inbox');
    await settle();
    expect(el.querySelector('[aria-label="Waiting for you"]')).toBeNull();
    expect(rememberedJoins('ac_alex')).toEqual([]);
    expect(toasts().some((t) => t.startsWith('You are in Partner Co |'))).toBe(true);
    expect(Array.from(el.querySelectorAll('#tm-org option')).map((o) => o.textContent)).toEqual(['Acme', 'Partner Co']);
  });

  it('an invitation that was withdrawn after the person accepted it stops waiting', async () => {
    localStorage.setItem('gw.teams.joining', JSON.stringify({ ac_alex: [{ org: PARTNER, name: 'Partner Co', admins: [] }], ac_other: [{ org: PARTNER, name: 'Partner Co', admins: [] }] }));
    const el = await render();
    expect(el.querySelector('[aria-label="Waiting for you"]')).toBeNull();
    expect(rememberedJoins('ac_alex')).toEqual([]);
    // Another account's stays for when that account is back.
    expect(rememberedJoins('ac_other')).toHaveLength(1);
  });

  it('an organization this computer doesn’t follow yet is checked before it is shown', async () => {
    world.orgs = [org({ role: 'member', access: null, followed: false, key: null, members: [], memberCount: 2 })];
    world.contact = { ...CONTACT, org: ACME, name: 'Acme', admins: [{ address: priya.email, organization: 'acme.example', computers: 1, verified: true }] };
    const el = await render();
    expect(flat(people(el))).toContain('This computer hasn\'t checked Acme yet Look at who runs it and compare its company code.');
    expect(people(el).querySelector('[aria-labelledby="tm-members-title"]')).toBeNull();
    expect(el.querySelector('#teams-tab-people .gw-tabs__count')).toBeNull();
    expect(people(el).querySelector('#history')).toBeNull();
    button(people(el), 'Check Acme').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-join')!;
    expect(dialog.querySelector('#tm-join-title')?.textContent).toBe('Use Acme on this computer?');
    // An admin of the person's own work domain isn't marked External.
    expect(flat(dialog.querySelector('tbody tr'))).toBe('PR priya@acme.example acme.example By their identity provider');
    button(dialog, 'Use Acme here').click();
    await settle();
    expect(calls).toEqual([`first-contact ${ACME}`, `follow ${ACME} ${'G'.repeat(43)}`]);
    expect(actions).toEqual([]);
    expect(people(el).querySelector('[aria-labelledby="tm-members-title"]')).not.toBeNull();
    expect(toasts()).toEqual(['This computer follows Acme | From now on it takes only changes that continue the history you checked.']);
  });

  it('nothing is shared in an organization this computer hasn’t checked', async () => {
    world.orgs = [org({ role: 'member', access: null, followed: false, key: null, members: [], memberCount: 2 })];
    world.shares = [];
    const el = await render();
    // A member shares nothing: no share is offered there, checked or not.
    expect(offersSharing(el)).toBe(false);
    expect(created).toEqual([]);
  });

  // ── Problems with a history ──────────────────────────────────────────────────────────────────────────────────

  it('a history that differs between computers is an alert, stops its shares, and lets nothing be changed from here', async () => {
    rolesWorld();
    world.orgs = [{ ...world.orgs[0], key: key({ problem: 'fork' }) }];
    const el = await render();
    const alert = el.querySelector('[role="alert"]') as HTMLElement;
    expect(flat(alert)).toContain('Acme’s history differs between computers Sharing with Acme stopped until this is resolved. This computer keeps the proof: the signed records that disagree. Write to support@gaterook.com.');
    expect(alert.querySelector('button[aria-label="Copy the support address"]')).not.toBeNull();
    const card = el.querySelector('#shared article') as HTMLElement;
    expect(flat(card.querySelector('.gw-status'))).toBe('Stopped');
    expect(flat(card)).toContain('Acme’s history differs between computers. Nobody can use this share until that is resolved.');
    // Stopping the share for good still works.
    expect(button(card, 'Stop sharing').getAttribute('aria-disabled')).toBeNull();
    // Under People, what changes the organization is unavailable, described by the line that says why.
    expect(el.querySelector('#tm-people-problem')?.textContent).toBe('Nothing in Acme can be changed from this computer until that is resolved.');
    for (const name of ['Invite people', 'New team', 'Replace', 'Delete Acme']) {
      expect(button(people(el), name).getAttribute('aria-disabled')).toBe('true');
      expect(button(people(el), name).getAttribute('aria-describedby')).toBe('tm-people-problem');
    }
    expect(roleTrigger(people(el), 'Jonas Weber')!.getAttribute('aria-disabled')).toBe('true');
    expect(flat(el.querySelector('#tm-history-status'))).toBe('Differs between computers');
  });

  it('a change that isn’t valid is told as that, and so is one that came in long after it was made', async () => {
    world.orgs = [org({ key: key({ problem: 'invalid' }) })];
    let el = await render();
    expect(flat(el.querySelector('[role="alert"]'))).toContain('Acme’s history has a change that isn’t valid Sharing with Acme stopped until this is resolved. This computer keeps the proof: that change and the signed record of it.');
    expect(flat(el.querySelector('#shared article'))).toContain('Acme’s history has a change that isn’t valid. Nobody can use this share until that is resolved.');
    expect(flat(el.querySelector('#tm-history-status'))).toBe('A change isn’t valid');
    fixture.destroy();
    document.body.innerHTML = '';
    world.orgs = [org({ key: key({ problem: 'late' }) })];
    el = await render();
    expect(flat(el.querySelector('[role="alert"]'))).toContain('Acme’s history has a change that came in long after it was made Sharing with Acme stopped until this is resolved. This computer keeps the proof: that change and the signed record of it.');
  });

  it('a production share holds after 24 hours without a check of its organization’s history; Check now reads it again', async () => {
    const last = new Date(NOW - 25 * 3_600_000).toISOString();
    world.orgs = [org({ key: key({ verifiedAt: last }) })];
    world.shares = [share(), share({ id: 'sh_PPPPPPPPPPPPPPPPPPPPPP', title: 'Incident logs', env: 'prod', endpoint: 'incident-prod' })];
    const el = await render();
    const warning = (): HTMLElement | undefined => Array.from(el.querySelectorAll<HTMLElement>('.gw-alert--warning[role="status"]')).find((a) => a.textContent?.includes('history was last checked'));
    const cards = (): HTMLElement[] => Array.from(el.querySelectorAll<HTMLElement>('#shared article'));
    expect(flat(warning())).toMatch(/^Acme's history was last checked (yesterday|2 days ago) at 14:30 This computer hasn't reached GateRook's team service since then, so it can't tell who was removed meanwhile\./);
    expect(flat(warning())).toContain('“Incident logs” is on hold: a production share needs a check within 24 hours.');
    expect(flat(warning())).toContain(`“Dev databases” keeps running until ${shortDate(Date.parse(last) + 7 * DAY, NOW)}.`);
    expect(cards().map((c) => flat(c.querySelector('.gw-status')))).toEqual(['Sharing', 'On hold']);
    expect(flat(cards()[1])).toMatch(/On hold\. Acme's history was last checked (yesterday|2 days ago) at 14:30, and a production share needs a check within 24 hours\./);
    expect(flat(el.querySelector('#tm-history-status'))).toMatch(/^Last checked (yesterday|2 days ago) at 14:30$/);
    expect(el.querySelector('[role="alert"]')).toBeNull();

    // Still out of reach: the page says so, and nothing changes.
    button(warning()!, 'Check now').click();
    await settle();
    expect(toasts()).toEqual(['Acme’s history couldn’t be checked | This computer still can’t reach GateRook’s team service. It tries again by itself.']);
    expect(warning()).toBeDefined();

    // Reached again: the warning goes, and the share goes on by itself.
    world.orgs = [org()];
    button(warning()!, 'Check now').click();
    await settle();
    expect(warning()).toBeUndefined();
    expect(cards().map((c) => flat(c.querySelector('.gw-status')))).toEqual(['Sharing', 'Sharing']);
  });

  it('any other share holds after 7 days without a check', async () => {
    world.orgs = [org({ key: key({ verifiedAt: new Date(NOW - 8 * DAY).toISOString() }) })];
    const el = await render();
    const warning = Array.from(el.querySelectorAll<HTMLElement>('.gw-alert--warning[role="status"]')).find((a) => a.textContent?.includes('history was last checked'));
    expect(flat(warning)).toContain('“Dev databases” is on hold: a share needs a check within 7 days.');
    const card = el.querySelector('#shared article') as HTMLElement;
    expect(flat(card.querySelector('.gw-status'))).toBe('On hold');
    expect(flat(card)).toContain('and a share needs a check within 7 days.');
  });

  it('a day without a check holds nothing that isn’t production, and is no warning', async () => {
    world.orgs = [org({ key: key({ verifiedAt: new Date(NOW - 30 * 3_600_000).toISOString() }) })];
    const el = await render();
    expect(Array.from(el.querySelectorAll('.gw-alert--warning[role="status"]')).some((a) => a.textContent?.includes('history was last checked'))).toBe(false);
    expect(flat(el.querySelector('#shared article .gw-status'))).toBe('Sharing');
  });

  // ── Hosts, and the computer the history names ────────────────────────────────────────────────────────────────

  it('making someone a host asks which of their computers takes the role: the one the history names for them first and chosen', async () => {
    rolesWorld();
    world.computers = { [jonas.id]: [
      { id: JONAS_PAD, name: 'Jonas’s ThinkPad', platform: 'Windows 11', lastSeenAt: '2026-10-22T10:18:00Z', named: true, admittedFrom: true },
      { id: JONAS_MINI, name: 'Jonas’s Mac mini', platform: 'macOS 26', lastSeenAt: '2026-10-22T08:10:00Z', named: false, admittedFrom: false },
    ] };
    confirm = (a) => {
      if (a.kind === 'org-host') {
        world.proxies = [...world.proxies, { account: a.change.member, name: jonas.email, email: jonas.email, device: a.change.device ?? null, roles: a.change.roles, team: a.change.team ?? null, state: 'designated', online: false, until: null }];
      }
      return Promise.resolve(DONE);
    };
    const el = await render();
    chooseRole(el, 'Jonas Weber', 'host');
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-host')!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('#tm-host-title')?.textContent).toBe('Make Jonas Weber a host');
    const radios = (): HTMLInputElement[] => Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    expect(Array.from(dialog.querySelectorAll('.gw-radio__label')).map((l) => l.textContent)).toEqual(['Jonas’s ThinkPad', 'Jonas’s Mac mini']);
    expect(radios().map((r) => r.checked)).toEqual([true, false]);
    expect(dialog.querySelector('#tm-host-c0-hint')?.textContent).toBe('The computer Acme’s history names for Jonas Weber · Windows 11 · last seen 2 h ago');
    expect(dialog.querySelector('#tm-host-c1-hint')?.textContent).toBe('macOS 26 · last seen 4 h ago');
    // Leaving the dialog any other way puts the role back.
    button(dialog, 'Cancel').click();
    await settle();
    expect(dialog.open).toBe(false);
    expect(roleShown(el, 'Jonas Weber')).toBe('client');
    expect(actions).toEqual([]);

    chooseRole(el, 'Jonas Weber', 'host');
    await settle();
    radios()[1].click();
    await settle();
    submit(dialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-host', org: ACME, change: { member: jonas.id, roles: ['relay', 'serve'], device: JONAS_MINI } }]);
    expect(dialog.open).toBe(false);
    const role = roleTrigger(el, 'Jonas Weber')!;
    expect(roleShown(el, 'Jonas Weber')).toBe('host');
    expect(flat(el.querySelector(`#${role.getAttribute('aria-describedby')}`))).toBe('Host for everyone · not accepted yet');
    expect(toasts()).toEqual(['Jonas Weber is asked to host for Acme | The request waits on Jonas’s Mac mini. Jonas Weber stays a client until it is accepted there.']);
  });

  it('a team without a host offers its members; choosing one asks for their computer, for that team', async () => {
    rolesWorld();
    world.proxies = [];
    world.computers = { [jonas.id]: [{ id: JONAS_PAD, name: 'Jonas’s ThinkPad', platform: 'Windows 11', lastSeenAt: null, named: true, admittedFrom: true }] };
    const el = await render();
    const row = Array.from(el.querySelectorAll('[aria-labelledby="tm-teams-cap"] tbody tr')).find((r) => r.querySelector('th')?.textContent?.trim() === 'Platform') as HTMLElement;
    button(row, 'Choose a host').click();
    await settle();
    Array.from(row.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((b) => b.textContent?.includes('Jonas Weber'))!.click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-host')!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('#tm-host-title')?.textContent).toBe('Make Jonas Weber the host of Platform');
    submit(dialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-host', org: ACME, change: { member: jonas.id, roles: ['relay', 'serve'], device: JONAS_PAD, team: PLATFORM } }]);
    expect(toasts()).toEqual(['Jonas Weber is asked to host for Platform | The request waits on Jonas’s ThinkPad. Jonas Weber stays a client until it is accepted there.']);
  });

  it('says so when a member’s computers can’t be listed, and makes nobody a host', async () => {
    rolesWorld();
    (TestBed.inject(TeamsApi) as { computers: TeamsApi['computers'] }).computers = () => Promise.reject(new Error('GateRook’s team service didn’t answer.'));
    const el = await render();
    chooseRole(el, 'Jonas Weber', 'host');
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-host')!;
    expect(dialog.querySelector('[role="alert"] .gw-alert__title')?.textContent).toBe('Their computers can\'t be listed.');
    expect(dialog.querySelector('[role="alert"] .gw-alert__body')?.textContent).toBe('GateRook’s team service didn’t answer.');
    expect(button(dialog, 'Make Jonas Weber a host').getAttribute('aria-disabled')).toBe('true');
    submit(dialog);
    await settle();
    expect(actions).toEqual([]);
  });

  it('leaving asks first; from a computer the history doesn’t name for the person it is unavailable, with the reason', async () => {
    world.orgs = [asMember()];
    let el = await render();
    expect(el.querySelector('#tm-leave-elsewhere')).toBeNull();
    button(people(el), 'Leave Acme').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-confirm')!;
    expect(dialog.textContent).toContain('Leave Acme?');
    button(dialog, 'Leave Acme').click();
    await settle();
    expect(calls).toEqual([`leave ${ACME}`]);

    fixture.destroy();
    document.body.innerHTML = '';
    calls.length = 0;
    world.orgs = [asMember(false)];
    el = await render();
    const leave = button(people(el), 'Leave Acme');
    expect(leave.getAttribute('aria-disabled')).toBe('true');
    expect(leave.getAttribute('aria-describedby')).toBe('tm-leave-elsewhere');
    expect(el.querySelector('#tm-leave-elsewhere')?.textContent).toBe('Leave from the computer Acme\'s history names for you, the one you joined it from, or ask an admin to remove you.');
    leave.click();
    await settle();
    expect(el.querySelector<HTMLDialogElement>('#tm-confirm')!.open).toBe(false);
    expect(calls).toEqual([]);
  });

  it('a person whose history names none of their computers is told that an admin puts this one in its place', async () => {
    world.orgs = [org({
      role: 'member', access: 'client', members: [person(me, 'member', { computerRemoved: true }), person(priya, 'admin')], memberCount: 2,
      key: key({ signsHere: false, namedHere: false, namedNowhere: true, admins: [signer(priya, PRIYA_AIR)] }),
    })];
    const el = await render();
    const leave = button(people(el), 'Leave Acme');
    expect(leave.getAttribute('aria-disabled')).toBe('true');
    expect(leave.getAttribute('aria-describedby')).toBe('tm-leave-elsewhere');
    expect(el.querySelector('#tm-leave-elsewhere')?.textContent).toBe('Acme\'s history names none of your computers now: the computer you joined from was removed from your account. Ask an admin to put this computer in its place, or to remove you.');
    // What an admin sees of it isn't the person's: no warning, no mark, no menu.
    expect(flat(people(el))).not.toContain('Put another computer');
    expect(people(el).querySelector('[id$="-computer"]')).toBeNull();
    expect(people(el).querySelector('button[aria-label^="More actions for"]')).toBeNull();
  });

  it('leaving names another computer of the account that the history names for the person', async () => {
    world.devices = [...world.devices, { ...miniOfAlex, signsIn: ['Acme'] }];
    world.orgs = [asMember(false)];
    const el = await render();
    expect(el.querySelector('#tm-leave-elsewhere')?.textContent).toBe('Leave from your computer Alex’s Mac mini, which Acme\'s history names for you, or ask an admin to remove you.');
  });

  it('an admin sees a member whose computer was removed, and puts another computer of theirs in its place as a confirmed action', async () => {
    const SAM_NEW = computer('sam-new');
    world.orgs = [org({ members: [person(me, 'admin'), person(sam, 'member', { computerRemoved: true })], memberCount: 2 })];
    // The core lists Sam's active computers: the removed one isn't among them.
    world.computers = { [sam.id]: [{ id: SAM_NEW, name: 'Sam’s new laptop', platform: 'Windows 11', lastSeenAt: '2026-10-22T11:30:00Z', named: false, admittedFrom: false }] };
    confirm = (a) => {
      if (a.kind === 'org-admit') world.orgs = [withSam()];
      return Promise.resolve(DONE);
    };
    const el = await render();
    const row = Array.from(people(el).querySelectorAll('[aria-labelledby="tm-members-cap"] tbody tr')).find((r) => r.textContent?.includes('Sam Lee')) as HTMLElement;
    const status = row.querySelector('#tm-member-1-computer');
    expect(flat(status)).toBe('Their computer was removed');
    expect(roleTrigger(row, 'Sam Lee')!.getAttribute('aria-describedby')).toBe('tm-member-1-computer');
    // An admin signs from the computer the history names for them: Admin waits for another one there.
    expect(roleItem(row, 'Sam Lee', 'admin').getAttribute('aria-disabled')).toBe('true');
    expect(roleItem(row, 'Sam Lee', 'host').getAttribute('aria-disabled')).toBeNull();

    const alert = Array.from(people(el).querySelectorAll<HTMLElement>('.gw-alert--warning')).find((a) => a.textContent?.includes('Put another computer of Sam Lee')) as HTMLElement;
    expect(flat(alert.querySelector('.gw-alert__title'))).toBe('Put another computer of Sam Lee in its place.');
    expect(flat(alert.querySelector('.gw-alert__body'))).toBe('The computer Acme\'s history named for them was removed from their account. Until another one of theirs takes its place, nothing they do in Acme themselves counts, like leaving it.');
    const put = button(alert, 'Put another computer in its place');
    expect(put.querySelector('.gw-sr-only')?.textContent).toBe(' for Sam Lee');
    put.click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-computer')!;
    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute('aria-labelledby')).toBe('tm-computer-title');
    expect(flat(dialog.querySelector('#tm-computer-title'))).toBe('Put another computer of Sam Lee in its place');
    expect(flat(dialog.querySelector('#tm-computer-desc'))).toBe('The computer Acme\'s history named for Sam Lee was removed from their account. What they do in Acme themselves, like leaving it, is signed on the computer you choose.');
    expect(Array.from(dialog.querySelectorAll('.gw-radio__label')).map((l) => l.textContent)).toEqual(['Sam’s new laptop']);
    expect(Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]')).map((r) => r.checked)).toEqual([true]);
    expect(dialog.querySelector('#tm-computer-c0-hint')?.textContent).toBe('Windows 11 · last seen 1 h ago');
    expect(dialog.querySelector('.gw-field__hint')).toBeNull();
    submit(dialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-admit', org: ACME, change: { what: 'device', member: sam.id, device: SAM_NEW } }]);
    expect(dialog.open).toBe(false);
    expect(toasts()).toEqual(['Sam’s new laptop signs for Sam Lee in Acme | What they do in Acme themselves, like leaving it, is signed there now.']);
    expect(flat(people(el))).not.toContain('Put another computer of Sam Lee');
    expect(people(el).querySelector('#tm-member-1-computer')).toBeNull();
  });

  it('any member’s computer can be put in place from their row, for a new or a lost one; the one the history names isn’t offered', async () => {
    const SAM_NEW = computer('sam-new');
    world.orgs = [withSam()];
    world.computers = { [sam.id]: [
      { id: SAM_PAD, name: 'Sam’s ThinkPad', platform: 'Windows 11', lastSeenAt: '2026-10-22T10:30:00Z', named: true, admittedFrom: true },
      { id: SAM_NEW, name: 'Sam’s new laptop', platform: 'macOS 26', lastSeenAt: null, named: false, admittedFrom: false },
    ] };
    const el = await render();
    expect(Array.from(people(el).querySelectorAll('.gw-alert--warning')).some((a) => a.textContent?.includes('Put another computer'))).toBe(false);
    const row = Array.from(people(el).querySelectorAll('[aria-labelledby="tm-members-cap"] tbody tr')).find((r) => r.textContent?.includes('Sam Lee')) as HTMLElement;
    expect(people(el).querySelector('button[aria-label="More actions for Alex Morgan"]')).toBeNull();
    row.querySelector<HTMLButtonElement>('button[aria-label="More actions for Sam Lee"]')!.click();
    await settle();
    const item = row.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    expect(flat(item)).toBe('Put another computer in its placeFor a new or a lost computer');
    expect(item.getAttribute('aria-disabled')).toBeNull();
    item.click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-computer')!;
    expect(dialog.open).toBe(true);
    expect(flat(dialog.querySelector('#tm-computer-desc'))).toBe('For a new computer of theirs, or when the one Acme\'s history names for them was lost. What they do in Acme themselves, like leaving it, is signed on the computer you choose.');
    expect(Array.from(dialog.querySelectorAll('.gw-radio__label')).map((l) => l.textContent)).toEqual(['Sam’s new laptop']);
    expect(dialog.querySelector('#tm-computer-c0-hint')?.textContent).toBe('macOS 26');
    expect(flat(dialog.querySelector('.gw-field__hint'))).toBe('The one before stops signing for Sam Lee in Acme, unless it is one of their admin computers or holds their host role.');
    button(dialog, 'Cancel').click();
    await settle();
    expect(dialog.open).toBe(false);
    expect(actions).toEqual([]);

    // Nobody else's computer is listed: nothing to choose, and nothing is asked.
    world.computers = { [sam.id]: [world.computers[sam.id][0]] };
    row.querySelector<HTMLButtonElement>('button[aria-label="More actions for Sam Lee"]')!.click();
    await settle();
    row.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click();
    await settle();
    expect(flat(dialog.querySelector('.gw-dialog__body'))).toBe('GateRook Teams lists no other computer of Sam Lee. They sign in to GateRook Teams on the computer they want to use, then you choose it here.');
    expect(button(dialog, 'Put it in its place').getAttribute('aria-disabled')).toBe('true');
    submit(dialog);
    await settle();
    expect(actions).toEqual([]);
  });

  it('a refusal of putting another computer in place stays in its dialog', async () => {
    const SAM_NEW = computer('sam-new');
    world.orgs = [org({ members: [person(me, 'admin'), person(sam, 'member', { computerRemoved: true })], memberCount: 2 })];
    world.computers = { [sam.id]: [{ id: SAM_NEW, name: 'Sam’s new laptop', platform: 'macOS 26', lastSeenAt: null, named: false, admittedFrom: false }] };
    confirm = () => Promise.reject(new ApiError('conflict', 409, { title: 'Can\'t verify', detail: 'That computer\'s proof of who uses it is too old to check, or doesn\'t verify.' }));
    const el = await render();
    button(people(el), 'Put another computer in its place').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-computer')!;
    submit(dialog);
    await settle();
    expect(dialog.open).toBe(true);
    expect(flat(dialog.querySelector('[role="alert"] .gw-alert__title'))).toBe('No computer was put in its place.');
    expect(flat(dialog.querySelector('[role="alert"] .gw-alert__body'))).toContain('too old to check');
  });

  it('in a browser, putting another computer of a member in place is unavailable with its reason', async () => {
    desktop = { ...desktop, teamActionResult: undefined, confirmsTeamActions: false };
    world.orgs = [org({ members: [person(me, 'admin'), person(sam, 'member', { computerRemoved: true })], memberCount: 2 })];
    const el = await render();
    const put = button(people(el), 'Put another computer in its place');
    expect(put.getAttribute('aria-disabled')).toBe('true');
    expect(put.getAttribute('aria-describedby')).toBe('tm-desktop-only');
    const item = people(el).querySelector<HTMLButtonElement>('[id$="-menu"] [role="menuitem"]')!;
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.getAttribute('aria-describedby')).toBe('tm-desktop-only');
    put.click();
    await settle();
    expect(el.querySelector<HTMLDialogElement>('#tm-computer')!.open).toBe(false);
  });

  it('an admin on a computer that signs for nobody can’t change the organization there, and can recover admin access', async () => {
    world.devices = [...world.devices, miniOfAlex];
    world.orgs = [org({ members: [person(me, 'admin'), person(sam)], memberCount: 2, key: key({ signsHere: false, namedHere: false, admins: [signer(me, MAC_MINI)] }) })];
    const el = await render();
    expect(el.querySelector('#tm-other-computer-reason')?.textContent).toBe('Acme\'s history names your computer Alex’s Mac mini: what you change as an admin is signed there. Make changes on that computer, or bring this one in with Acme\'s recovery code.');
    for (const name of ['Invite people', 'New team', 'Replace', 'Delete Acme', 'Remove']) {
      expect(button(people(el), name).getAttribute('aria-disabled')).toBe('true');
      expect(button(people(el), name).getAttribute('aria-describedby')).toBe('tm-other-computer-reason');
    }
    expect(roleTrigger(people(el), 'Sam Lee')!.getAttribute('aria-disabled')).toBe('true');
    expect(people(el).querySelector<HTMLInputElement>('#tm-external')!.disabled).toBe(true);
    expect(people(el).querySelector<HTMLSelectElement>('#tm-key-need')!.disabled).toBe(true);
    // What works on any computer stays: reading, copying, creating another company or group.
    expect(button(people(el), 'New company or group').getAttribute('aria-disabled')).toBeNull();
    expect(people(el).querySelector('button[aria-label="Copy the company code"]')?.getAttribute('aria-disabled')).toBeNull();
    button(people(el), 'Invite people').click();
    await settle();
    expect(el.querySelector<HTMLDialogElement>('#tm-invite')!.open).toBe(false);

    button(people(el), 'Recover admin access').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-recover')!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('#tm-recover-desc')?.textContent).toBe('Type Acme\'s recovery code. This computer, Alex’s MacBook Pro, then signs what you change as an admin of Acme.');
    // Typed like a new secret: hidden until the person reveals it.
    const field = dialog.querySelector<HTMLInputElement>('#tm-recover-code')!;
    expect(field.type).toBe('password');
    dialog.querySelector<HTMLButtonElement>('button[aria-label="Show recovery code"]')!.click();
    expect(field.type).toBe('text');
    type(dialog, '#tm-recover-code', 'AAAQE AYEAU');
    await settle();
    submit(dialog);
    await settle();
    expect(dialog.querySelector('#tm-recover-err')?.textContent).toContain('Enter all five groups, or the complete 26-character code from an earlier version.');
    expect(actions).toEqual([]);
    // Capitals, spaces and dashes don't matter.
    type(dialog, '#tm-recover-code', 'aaaqe-ayeau daoca jbifq ydiob4');
    await settle();
    submit(dialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-recovery', org: ACME, change: { code: CODE } }]);
    expect(dialog.open).toBe(false);
    expect(toasts()).toEqual(['Alex’s MacBook Pro signs for you in Acme | If someone else may have seen the recovery code, replace it in Company settings › Recovery code.']);
    // The code isn't kept for the next opening.
    button(people(el), 'Recover admin access').click();
    await settle();
    expect(dialog.querySelector<HTMLInputElement>('#tm-recover-code')!.value).toBe('');
    expect(dialog.querySelector<HTMLInputElement>('#tm-recover-code')!.type).toBe('password');
  });

  it('a wrong recovery code is said in the dialog, in the core’s words', async () => {
    world.orgs = [org({ key: key({ signsHere: false, admins: [signer(me, MAC_MINI)] }) })];
    confirm = () => Promise.reject(new Error('Another code: This isn’t the recovery code of Acme.'));
    const el = await render();
    button(people(el), 'Recover admin access').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-recover')!;
    type(dialog, '#tm-recover-code', CODE);
    await settle();
    submit(dialog);
    await settle();
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('[role="alert"] .gw-alert__title')?.textContent).toBe('Admin access wasn\'t recovered.');
    expect(dialog.querySelector('[role="alert"] .gw-alert__body')?.textContent).toBe('Another code: This isn’t the recovery code of Acme.');
  });

  it('without a recovery code, a computer that signs for nobody only says where changes are made', async () => {
    world.orgs = [org({ key: key({ recovery: false, signsHere: false, admins: [signer(me, MAC_MINI)] }) })];
    const el = await render();
    expect(el.querySelector('#tm-other-computer-reason')?.textContent).toBe('Acme\'s history names another computer of yours: what you change as an admin is signed there. Make changes on that computer.');
    expect(Array.from(people(el).querySelectorAll('button')).some((b) => flat(b).startsWith('Recover admin access'))).toBe(false);
  });

  it('a host role that names another computer of the person: accepting, declining and stopping are unavailable here, and say where', async () => {
    world.devices = [...world.devices, miniOfAlex];
    world.orgs = [asMember(false)];
    world.proxies = [{ account: me.id, name: me.email, email: me.email, device: MAC_MINI, roles: ['relay', 'serve'], team: null, state: 'designated', online: false, until: null }];
    const el = await render();
    expect(flat(waiting(el))).toContain('An admin asks you to host for Acme A host\'s computer holds the credentials admins give and serves them to Acme\'s clients.');
    const accept = button(waiting(el), 'Accept');
    expect(accept.getAttribute('aria-disabled')).toBe('true');
    expect(waiting(el).querySelector(`#${accept.getAttribute('aria-describedby')}`)?.textContent).toBe('They chose your computer Alex’s Mac mini. Accept there: this computer can\'t take the role. Decline there too, or ask an admin of Acme to take the request back.');
    expect(button(waiting(el), 'Decline').getAttribute('aria-disabled')).toBe('true');
    // Nothing the person can decide here: no counter counts it.
    expect(el.querySelector('#tm-waiting-title .gw-counter')).toBeNull();
    accept.click();
    button(waiting(el), 'Decline').click();
    await settle();
    expect(actions).toEqual([]);
    expect(calls).toEqual([]);

    // Accepted there: the role shows under Account, with the computer that holds it.
    world.proxies = [{ ...world.proxies[0], state: 'active' }];
    events.emit('team.inbox');
    await settle();
    expect(el.querySelector('[aria-label="Waiting for you"]')).toBeNull();
    const roles = el.querySelector('[aria-labelledby="tm-roles-title"]') as HTMLElement;
    expect(flat(roles.querySelector('#tm-roles-elsewhere'))).toBe('This computer holds no host role. Yours in Acme is on Alex’s Mac mini: stop hosting there, or ask an admin of Acme to end the role.');
    expect(flat(roles.querySelector('tbody tr'))).toBe('Acme On Alex’s Mac mini Stop hosting for Acme');
    const stop = button(roles, 'Stop hosting');
    expect(stop.getAttribute('aria-disabled')).toBe('true');
    expect(stop.getAttribute('aria-describedby')).toBe('tm-roles-elsewhere');
  });

  it('from a computer the history names for the person, a role on another computer of theirs is declined or stopped here', async () => {
    world.devices = [...world.devices, miniOfAlex];
    world.orgs = [asMember(true)];
    world.proxies = [{ account: me.id, name: me.email, email: me.email, device: MAC_MINI, roles: ['relay', 'serve'], team: null, state: 'designated', online: false, until: null }];
    const el = await render();
    expect(button(waiting(el), 'Accept').getAttribute('aria-disabled')).toBe('true');
    const decline = button(waiting(el), 'Decline');
    expect(decline.getAttribute('aria-disabled')).toBeNull();
    decline.click();
    await settle();
    expect(calls).toEqual([`withdraw ${me.id}`]);
    expect(el.querySelector('[aria-label="Waiting for you"]')).toBeNull();
  });

  it('a role this computer holds is stopped under Account', async () => {
    world.orgs = [asMember()];
    world.roles = [{ org: ACME, roles: ['relay', 'serve'], team: null, state: 'active', until: null }];
    (TestBed.inject(TeamsApi) as { stopProxy: TeamsApi['stopProxy'] }).stopProxy = (o) => (calls.push(`stop ${o}`), Promise.resolve());
    const el = await render();
    const roles = el.querySelector('[aria-labelledby="tm-roles-title"]') as HTMLElement;
    expect(flat(roles.querySelector('tbody tr'))).toBe('Acme Hosting for everyone Stop hosting for Acme');
    expect(roles.querySelector('#tm-roles-elsewhere')).toBeNull();
    button(roles, 'Stop hosting').click();
    await settle();
    expect(calls).toEqual([`stop ${ACME}`]);
  });

  // ── Creating and deleting ────────────────────────────────────────────────────────────────────────────────────

  it('creating a company is confirmed in the desktop, and its recovery code is shown next, once', async () => {
    world.orgs = [];
    world.shares = [];
    confirm = () => {
      world.orgs = [org()];
      return Promise.resolve({ done: true, answer: { org: { id: ACME }, recoveryCode: CODE } });
    };
    const el = await render();
    button(el, 'Create a company or group').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-org-new')!;
    expect(dialog.textContent).toContain('Next, GateRook shows its recovery code, once. Have something to write it down with.');
    type(dialog, '#tm-org-name', ' Acme ');
    await settle();
    submit(dialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-create', change: { name: 'Acme', orgKind: 'company', recovery: true } }]);
    expect(calls).toEqual([]);
    expect(dialog.open).toBe(false);
    const shown = el.querySelector<HTMLDialogElement>('#tm-recovery')!;
    expect(shown.open).toBe(true);
    expect(shown.querySelector('#tm-recovery-label')?.textContent).toBe('Recovery code of Acme');
    expect(Array.from(shown.querySelectorAll('#tm-recovery-value code'), (e) => e.textContent).join(' ')).toBe(CODE);
    expect(el.querySelector('#tm-members-cap')?.textContent).toBe('Members of Acme');
    button(shown, 'Skip the check').click();
    await settle();
    expect(toasts().at(-1)).toContain('select Replace in Company settings › Recovery code');
  });

  it.each(['company', 'group'] as const)('points to the available recovery action when a new %s returns no code', async kind => {
    world.orgs = [];
    world.shares = [];
    confirm = async () => {
      world.orgs = [org({ kind, name: 'Acme Lab' })];
      return { done: true, answer: { org: { id: ACME } } };
    };
    const el = await render();
    button(el, 'Create a company or group').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-org-new')!;
    dialog.querySelector<HTMLInputElement>(`input[name="tm-org-kind"][value="${kind}"]`)!.click();
    type(dialog, '#tm-org-name', 'Acme Lab');
    await settle();
    submit(dialog);
    await settle();
    expect(toasts().at(-1)).toContain('Open Company settings for Acme Lab and select Replace under Recovery code.');
    fixture.componentRef.setInput('company', ACME);
    fixture.componentRef.setInput('companyView', 'settings');
    await settle();
    expect(el.querySelector('h1')?.textContent).toBe('Company settings');
    expect(el.querySelector('#company-key [aria-label="Replace the recovery code of Acme Lab"]')).not.toBeNull();
  });

  it('saying no to the prompt creates nothing and keeps the dialog', async () => {
    world.orgs = [];
    world.shares = [];
    confirm = () => Promise.resolve({ done: false, answer: null });
    const el = await render();
    button(el, 'Create a company or group').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-org-new')!;
    dialog.querySelector<HTMLInputElement>('input[name="tm-org-kind"][value="group"]')!.click();
    type(dialog, '#tm-org-name', 'Checkout migration');
    await settle();
    submit(dialog);
    await settle();
    expect(actions).toEqual([{ kind: 'org-create', change: { name: 'Checkout migration', orgKind: 'group', recovery: true } }]);
    expect(dialog.open).toBe(true);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(el.querySelector<HTMLDialogElement>('#tm-recovery')!.open).toBe(false);
  });

  it('opens the company-only creation flow from Enterprise overview and shows the recovery code once', async () => {
    world.orgs = [];
    const el = await render();
    fixture.componentRef.setInput('overviewRoute', true);
    await settle();
    const create = button(el, 'Create company');
    create.click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-org-new')!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('h2')?.textContent).toBe('Create company');
    expect(dialog.querySelector('input[name="tm-org-kind"]')).toBeNull();
    expect(dialog.querySelector<HTMLInputElement>('#tm-org-name')?.placeholder).toBe('Company name');
    expect(el.querySelector('[aria-label="How the example request travels"]')).not.toBeNull();
    type(dialog, '#tm-org-name', 'Build team');
    confirm = () => {
      world.orgs = [org({ name: 'Build team' })];
      return Promise.resolve({ done: true, answer: { org: { id: ACME }, recoveryCode: 'AAAAAAAA BBBBBBBB CCCCCCCC DDDDDDDD EEEEEEEE' } });
    };
    submit(dialog);
    await settle();
    expect(actions.at(-1)).toEqual({ kind: 'org-create', change: { name: 'Build team', orgKind: 'company', recovery: true } });
    expect(el.querySelector<HTMLDialogElement>('#tm-recovery')!.open).toBe(true);
    expect(el.querySelector('[aria-label="Your companies"]')?.textContent).toContain('Build team');
    expect(el.querySelector('[aria-label="Your companies"]')?.textContent).not.toContain('AAAAAAAA');
    el.querySelector<HTMLDialogElement>('#tm-recovery')!.close();
    await settle();
    expect(document.activeElement?.id).toBe('enterprise-company-' + ACME);
  });

  it('names a Microsoft tenant on its company card by the domain its people sign in with, not by its id', async () => {
    const tenant = '7b430506-1207-46b9-914e-d8f263e7460e';
    const other = '0d9f2c1e-5a7b-4c3d-9e8f-1a2b3c4d5e6f';
    const unknown = '5c3b7a9d-0e1f-4a2b-8c6d-7e9f0a1b2c3d';
    const lee: OrgPerson = { id: member('lee'), name: 'Lee Park', email: 'lee@partner.example', organization: other, provider: 'entra' };
    const entra = (id: string, over: Partial<OrgSource> = {}): OrgSource => ({ id: `entra:${id}`, provider: 'entra', domain: null, tenant: id, ...over });
    world.orgs = [
      org(),
      // The admin whose own tenant it is: the address the history says added it.
      org({ id: `og${'contoso'.padEnd(23, 'c')}`, name: 'Contoso', sources: [entra(tenant, { how: 'create', by: 'vd@contoso.onmicrosoft.com', at: '2026-11-20T10:00:00Z' })] }),
      // Else a member who belongs to it by their certificate.
      org({ id: PARTNER, name: 'Partner Co', role: 'member', access: 'client', sources: [entra(other)], members: [person(me), person(lee, 'admin')], memberCount: 2 }),
      org({ id: `og${'fabrikam'.padEnd(23, 'f')}`, name: 'Fabrikam', sources: [entra(unknown)] }),
    ];
    const el = await render();
    fixture.componentRef.setInput('overviewRoute', true);
    await settle();
    const lines = Array.from(el.querySelectorAll('[aria-label="Your companies"] .gw-card__description'));
    expect(lines.map(flat)).toEqual([
      'acme.example · You’re an admin',
      'contoso.onmicrosoft.com · You’re an admin',
      'partner.example · You’re a member',
      `${unknown} · You’re an admin`,
    ]);
    expect(lines.map((l) => l.getAttribute('title'))).toEqual([null, `Microsoft tenant ${tenant}`, `Microsoft tenant ${other}`, null]);
  });

  it('deleting is a change to the admins: asked first, then confirmed in the desktop', async () => {
    confirm = () => {
      world.orgs = [];
      world.shares = [];
      return Promise.resolve({ done: true, answer: { state: 'done' } });
    };
    const el = await render();
    button(people(el), 'Delete Acme').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-confirm')!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('Acme, its teams and its 1 person are removed for everyone, and everything shared in it ends. This can’t be undone.');
    expect(actions).toEqual([]);
    button(dialog, 'Delete Acme').click();
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'delete' } }]);
    expect(dialog.open).toBe(false);
    expect(el.querySelector('#tm-noorg-title')).not.toBeNull();
    expect(toasts()).toEqual(['Acme is deleted | ']);
  });

  it('saying no to the prompt leaves the question about deleting open; with more admins needed it is a proposal', async () => {
    world.orgs = [twoNeeded()];
    confirm = () => Promise.resolve({ done: false, answer: null });
    const el = await render();
    button(people(el), 'Propose to delete Acme').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-confirm')!;
    expect(dialog.textContent).toContain('2 of 2 admins, including your signature as the company creator');
    button(dialog, 'Propose to delete Acme').click();
    await settle();
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('[role="alert"]')).toBeNull();

    confirm = () => Promise.resolve({ done: true, answer: { id: PROPOSAL_1, state: 'open' } });
    button(dialog, 'Propose to delete Acme').click();
    await settle();
    expect(dialog.open).toBe(false);
    expect(toasts()).toEqual(['Deletion requested | Waiting for the remaining admin signatures. Review the request in Company settings › Proposals.']);
    expect(el.querySelector('#tm-members-cap')).not.toBeNull();
  });

  it('requires the creator even when the requesting admin independently meets the threshold', async () => {
    const authority = { ...twoNeeded().key!, creatorMember: priya.id, threshold: 1 };
    world.orgs = [org({ ...twoNeeded(), key: authority })];
    world.proposals = [{ id: PROPOSAL_1, org: ACME, op: 'company.delete', payload: {}, signers: [MBP],
      needed: 1, creatorSigned: false, state: 'open', expiresAt: null, signedHere: true }];
    const el = await render();
    const row = el.querySelector<HTMLElement>('[aria-labelledby="tm-key-proposals-cap"] tbody tr')!;
    expect(flat(row)).toContain('Waiting for the company creator (Priya Nair) to sign.');
    expect(button(row, 'Withdraw')).toBeTruthy();
    button(people(el), 'Request deletion of Acme').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-confirm')!;
    expect(dialog.textContent).toContain('the signature of the company creator (Priya Nair)');
    button(dialog, 'Request deletion of Acme').click();
    await settle();
    expect(toasts()).toEqual(['Deletion requested | Waiting for the company creator (Priya Nair) to sign. Review the request in Company settings › Proposals.']);
  });

  it('shows the creator the outstanding signature in the inbox and Company key at threshold one', async () => {
    world.orgs = [org({ ...twoNeeded(), key: { ...twoNeeded().key!, threshold: 1 } })];
    world.proposals = [{ id: PROPOSAL_1, org: ACME, op: 'company.delete', payload: {}, signers: [PRIYA_AIR],
      needed: 1, creatorSigned: false, state: 'open', expiresAt: null, signedHere: false }];
    world.inbox = inbox({ proposals: [{ id: PROPOSAL_1, org: ACME, op: 'company.delete', creatorSigned: false,
      orgName: 'Acme', by: priya.email, words: 'delete Acme', expiresAt: null }], count: 1 });
    confirm = () => { world.orgs = []; return Promise.resolve({ done: true, answer: { state: 'appended' } }); };
    const el = await render();
    const row = el.querySelector<HTMLElement>('[aria-labelledby="tm-key-proposals-cap"] tbody tr')!;
    expect(flat(row)).toContain('Your signature as company creator is required.');
    expect(flat(waiting(el))).toContain('Your signature as company creator is required.');
    button(waiting(el), 'Sign').click();
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'sign', proposal: PROPOSAL_1 } }]);
    expect(toasts()).toEqual(['You signed the deletion request | Acme is deleted.']);
  });

  it('prevents deleting or co-signing on a core without verified company creator information', async () => {
    world.orgs = [org({ key: key({ creatorMember: undefined }) })];
    world.proposals = [{ id: PROPOSAL_1, org: ACME, op: 'org.delete', payload: {}, signers: [PRIYA_AIR],
      needed: 1, state: 'open', expiresAt: null, signedHere: false }];
    world.inbox = inbox({ proposals: [{ id: PROPOSAL_1, org: ACME, orgName: 'Acme', by: priya.email, words: 'delete Acme', expiresAt: null }], count: 1 });
    const el = await render();
    const deletion = button(people(el), 'Request deletion of Acme');
    expect(deletion.getAttribute('aria-disabled')).toEqual('true');
    expect(el.querySelector('#' + deletion.getAttribute('aria-describedby'))?.textContent).toContain('identify the creator');
    expect(waiting(el).querySelector('button')).toBeNull();
    expect(el.querySelector('[aria-labelledby="tm-key-proposals-cap"] button')).toBeNull();
    deletion.click();
    await settle();
    expect(el.querySelector<HTMLDialogElement>('#tm-confirm')?.open).toBe(false);
  });

  it('explains when the creator has no available admin computer', async () => {
    world.orgs = [org({ ...twoNeeded(), key: key({ creatorMember: priya.id,
      admins: [signer(me, MBP, true), { ...signer(priya, PRIYA_AIR), removed: true }] }) })];
    const el = await render();
    const request = button(people(el), 'Request deletion of Acme');
    expect(request.getAttribute('aria-disabled')).toBe('true');
    expect(el.querySelector('#tm-deletion-reason')?.textContent).toContain('creator needs an active admin computer');
  });

  it('keeps group deletion on its own admin threshold without a creator requirement', async () => {
    world.orgs = [org({ kind: 'group', name: 'Group A', key: key({ creatorMember: null }) })];
    const el = await render();
    button(people(el), 'Delete Group A').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-confirm')!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).not.toContain('creator');
    button(dialog, 'Delete Group A').click();
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'delete' } }]);
  });

  it('in a browser, what the desktop confirms is unavailable where it would be asked, with the reason; what narrows stays', async () => {
    rolesWorld();
    desktop = { ...desktop, teamActionResult: undefined, confirmsTeamActions: false };
    const el = await render();
    // A role menu keeps what narrows: a host can be made a client.
    const disabled = (who: string) => ['admin', 'host', 'client'].map((r) => roleItem(people(el), who, r).getAttribute('aria-disabled') === 'true');
    expect(disabled('Priya Nair')).toEqual([true, false, false]);
    expect(roleTrigger(people(el), 'Priya Nair')!.getAttribute('aria-describedby')).toBe('tm-member-1-host tm-desktop-only');
    expect(disabled('Jonas Weber')).toEqual([true, true, false]);
    expect(roleTrigger(people(el), 'Jonas Weber')!.getAttribute('aria-describedby')).toBe('tm-desktop-only');
    for (const name of ['Replace', 'Delete Acme']) {
      expect(button(people(el), name).getAttribute('aria-disabled')).toBe('true');
      expect(button(people(el), name).getAttribute('aria-describedby')).toBe('tm-desktop-only');
    }
    chooseRole(el, 'Priya Nair', 'client');
    await settle();
    expect(calls).toEqual([`withdraw ${priya.id}`]);

    button(people(el), 'Invite people').click();
    await settle();
    const send = button(el.querySelector('#tm-invite') as HTMLElement, 'Send invitations');
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(send.getAttribute('aria-describedby')).toBe('tm-desktop-only');
  });
});


describe('removing another computer of the account', () => {
  const THINKPAD = computer('alex-thinkpad');
  const thinkpad: TeamDevice = { id: THINKPAD, name: 'Alex’s ThinkPad', platform: 'Windows 11', appVersion: '2.1.0', state: 'active', createdAt: null, lastSeenAt: '2026-10-17T07:40:00Z', current: false, signsIn: ['Acme'], admin: [] };
  const flat = (node: Element | null | undefined): string => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const rows = (el: HTMLElement): string[][] => Array.from(el.querySelectorAll('[aria-labelledby="tm-devices-cap"] tbody tr'))
    .map((r) => [flat(r.querySelector('th')), Array.from(r.querySelectorAll('button')).map(flat).join(' ')]);
  const dialog = (el: HTMLElement): HTMLDialogElement => el.querySelector<HTMLDialogElement>('#tm-device-remove')!;

  it('another active computer has Remove; this one and a removed one have none', async () => {
    world.devices = [...world.devices, thinkpad, { ...thinkpad, id: computer('old-imac'), name: 'Office iMac', state: 'revoked', signsIn: [] }];
    const el = await render();
    expect(rows(el)).toEqual([
      ['Alex’s MacBook Pro This computer', ''],
      ['Alex’s ThinkPad', 'Remove Alex’s ThinkPad'],
      ['Office iMac', ''],
    ]);
    const remove = button(el, 'Remove Alex’s ThinkPad');
    expect(remove.classList).toContain('gw-btn--danger-ghost');
    expect(remove.getAttribute('aria-haspopup')).toBe('dialog');
  });

  it('removing says what stops working, then removes it at once, without the desktop’s prompt', async () => {
    world.devices = [...world.devices, thinkpad];
    const el = await render();
    button(el, 'Remove Alex’s ThinkPad').click();
    await settle();
    const d = dialog(el);
    expect(d.open).toBe(true);
    expect(d.classList).toContain('gw-dialog--danger');
    expect(flat(d.querySelector('#tm-device-remove-title'))).toBe('Remove “Alex’s ThinkPad”?');
    expect(d.getAttribute('aria-describedby')).toBe('tm-device-remove-desc');
    expect(Array.from(d.querySelectorAll('li')).map(flat)).toEqual([
      'Its sessions end at once.',
      'Everything teammates share with it ends, and so does everything it shared.',
      'It no longer signs for you in Acme.',
    ]);
    expect(flat(d)).toContain('change your Google password and tell your team admin');
    const footer = Array.from(d.querySelectorAll('.gw-dialog__footer button')).map(flat);
    expect(footer).toEqual(['Cancel', 'Remove computer']);

    button(d, 'Remove computer').click();
    await settle();
    expect(calls).toEqual([`remove-device ${THINKPAD}`]);
    expect(actions).toEqual([]);
    expect(d.open).toBe(false);
    expect(toasts()).toEqual(['“Alex’s ThinkPad” removed from your account | Its sessions ended. It stops signing for you in Acme once an admin’s computer there takes it out of the history.']);
    expect(rows(el)[1]).toEqual(['Alex’s ThinkPad', '']);
  });

  it('a removal the core refuses is said in the dialog, which stays open', async () => {
    world.devices = [...world.devices, thinkpad];
    (TestBed.inject(TeamsApi) as { removeDevice: TeamsApi['removeDevice'] }).removeDevice = () =>
      Promise.reject(new ApiError('conflict', 409, { title: 'An admin computer', detail: 'That computer signs as an admin of Beta. Open the organization’s Team page to check its code, then choose Remove again in Account and devices to see which signing computer can make the change.' }));
    const el = await render();
    button(el, 'Remove Alex’s ThinkPad').click();
    await settle();
    button(dialog(el), 'Remove computer').click();
    await settle();
    expect(dialog(el).open).toBe(true);
    expect(flat(dialog(el).querySelector('[role="alert"]'))).toContain('signs as an admin of Beta');
  });

  it('an admin computer isn’t removed: the dialog says what to change first, and makes that change from here', async () => {
    const admin = { org: ACME, name: 'Acme', fromHere: true, need: 'Acme needs one admin’s signature for that change: this computer’s.',
      words: '“Alex’s ThinkPad” is one of the computers that sign for you as an admin of Acme. GateRook doesn’t remove an admin computer: Acme would still let it sign. Take it out of Acme’s admins, then remove it here.' };
    world.devices = [...world.devices, { ...thinkpad, signsIn: [], admin: [admin] }];
    world.orgs = [org({ key: key({ admins: [{ device: MBP, member: me.id, address: me.email, thisComputer: true }, { device: THINKPAD, member: me.id, address: me.email, thisComputer: false }] }) })];
    confirm = (a) => {
      if (a.kind === 'org-root' && a.change.what === 'computer') {
        world.devices = world.devices.map((x) => (x.id === THINKPAD ? { ...x, admin: [], signsIn: ['Acme'] } : x));
      }
      return Promise.resolve(DONE);
    };
    const el = await render();
    button(el, 'Remove Alex’s ThinkPad').click();
    await settle();
    const d = dialog(el);
    expect(d.classList).not.toContain('gw-dialog--danger');
    expect(flat(d.querySelector('#tm-device-remove-title'))).toBe('“Alex’s ThinkPad” signs as an admin');
    expect(d.getAttribute('aria-describedby')).toBe('tm-device-admin-title tm-device-admin-body');
    expect(flat(d.querySelector('#tm-device-admin-title'))).toBe("Take it out of Acme's admins first.");
    expect(flat(d.querySelector('#tm-device-admin-body'))).toBe(admin.words);
    expect(flat(d)).toContain(admin.need);
    expect(d.querySelectorAll('li').length).toBe(0);
    expect(Array.from(d.querySelectorAll('.gw-dialog__footer button')).map(flat)).toEqual(['Close']);

    button(d, 'Take it out of Acme').click();
    await settle();
    expect(actions).toEqual([{ kind: 'org-root', org: ACME, change: { what: 'computer', device: THINKPAD } }]);
    expect(calls).toEqual([]);
    // What changed is read again: now the same dialog removes it.
    expect(d.open).toBe(true);
    expect(flat(d.querySelector('#tm-device-remove-title'))).toBe('Remove “Alex’s ThinkPad”?');
    expect(toasts()).toEqual(['“Alex’s ThinkPad” no longer signs for Acme | You can remove “Alex’s ThinkPad” now.']);
  });

  it('in a browser the change to the admins is unavailable, with the reason in the dialog', async () => {
    const admin = { org: ACME, name: 'Acme', fromHere: true, need: 'Acme needs one admin’s signature for that change: this computer’s.', words: 'Take it out of Acme’s admins, then remove it here.' };
    world.devices = [...world.devices, { ...thinkpad, admin: [admin] }];
    desktop = { ...desktop, teamActionResult: undefined, confirmsTeamActions: false };
    const el = await render();
    button(el, 'Remove Alex’s ThinkPad').click();
    await settle();
    const take = button(dialog(el), 'Take it out of Acme');
    expect(take.getAttribute('aria-disabled')).toBe('true');
    expect(take.getAttribute('aria-describedby')).toBe('tm-device-remove-desktop');
    expect(flat(dialog(el).querySelector('#tm-device-remove-desktop'))).toBe('Changes to admins are confirmed in the GateRook desktop app.');
  });

  it('says where a removed computer stops signing', () => {
    expect(removedBody({ takenOut: ['Acme'], waiting: [] })).toBe('Its sessions ended, and it no longer signs for you in Acme.');
    expect(removedBody({ takenOut: [], waiting: ['Acme', 'Beta'] })).toBe('Its sessions ended. It stops signing for you in Acme and Beta once an admin’s computer there takes it out of the history.');
    expect(removedBody({ takenOut: [], waiting: [] })).toBe('Its sessions ended, and its key never signs in again.');
    expect(endedBecause({ state: 'revoked', reason: 'computer-removed', host: 'priya@acme.example' })).toBe('This computer was removed from your account');
  });
});

describe('signing in with an emailed code', () => {
  it('a personal address signs in with the code GateRook emails, in this page and never through the browser', async () => {
    world.status = { ...status(false), providers: ['google', 'entra', 'email'] };
    const el = await render();
    expect(el.textContent).toContain('A personal address such as Outlook, Yahoo or iCloud signs in with a code GateRook emails');
    button(el, 'Continue with email').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-email')!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('#tm-email-title')?.textContent).toContain('Sign in with an emailed code');
    const address = dialog.querySelector<HTMLInputElement>('#tm-email-address')!;
    address.value = 'Pat@Outlook.com';
    address.dispatchEvent(new Event('input'));
    await settle();
    button(dialog as unknown as HTMLElement, 'Send code').click();
    await settle();
    expect(calls).toEqual(['sign-in email new Pat@Outlook.com']);
    expect(dialog.querySelector('#tm-email-title')?.textContent).toContain('Check your email');
    expect(dialog.querySelector('#tm-email-desc')?.textContent).toContain('pat@outlook.com');
    const code = dialog.querySelector<HTMLInputElement>('#tm-email-code')!;
    expect(code.getAttribute('autocomplete')).toBe('one-time-code');
    // A wrong code: the sign-in still waits, with the tries left, and nothing typed is kept.
    code.value = '1111 2222';
    code.dispatchEvent(new Event('input'));
    await settle();
    button(dialog as unknown as HTMLElement, 'Sign in').click();
    await settle();
    expect(calls.at(-1)).toBe('code tsi_email0000001 9');
    expect(dialog.querySelector('#tm-email-code-wrong')?.textContent).toContain('4 tries left');
    expect(dialog.querySelector('#tm-email-code')?.getAttribute('aria-invalid')).toBe('true');
    expect(dialog.querySelector<HTMLInputElement>('#tm-email-code')?.value).toBe('');
    const again = dialog.querySelector<HTMLInputElement>('#tm-email-code')!;
    again.value = '4817 0392';
    again.dispatchEvent(new Event('input'));
    await settle();
    button(dialog as unknown as HTMLElement, 'Sign in').click();
    await settle();
    expect(dialog.open).toBe(false);
    expect(calls.filter((c) => c.startsWith('open '))).toEqual([]);
    expect(el.textContent).not.toContain('Finish signing in in your browser');
  });

  it('closing the dialog or choosing another address ends the sign-in that waits for its code', async () => {
    world.status = { ...status(false), providers: ['google', 'entra', 'email'] };
    const el = await render();
    button(el, 'Continue with email').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-email')!;
    const address = dialog.querySelector<HTMLInputElement>('#tm-email-address')!;
    address.value = 'pat@outlook.com';
    address.dispatchEvent(new Event('input'));
    await settle();
    button(dialog as unknown as HTMLElement, 'Send code').click();
    await settle();
    button(dialog as unknown as HTMLElement, 'Use another address').click();
    await settle();
    expect(calls).toContain('cancel tsi_email0000001');
    expect(dialog.querySelector('#tm-email-title')?.textContent).toContain('Sign in with an emailed code');
  });

  it('an invitation an emailed code\'s person accepted waits for an admin, who lets them in or withdraws it', async () => {
    const digest = 'I'.repeat(43);
    world.inbox = inbox({ accepted: [{ id: digest, org: ACME, orgName: 'Acme', email: 'pat@outlook.com', at: '2026-10-22T12:20:00Z', problem: null }], count: 1 });
    const el = await render();
    expect(el.textContent).toContain('pat@outlook.com accepted the invitation to Acme');
    expect(el.textContent).toContain('not Google or Microsoft');
    const row = Array.from(el.querySelectorAll('li')).find((li) => li.textContent?.includes('accepted the invitation'))!;
    expect(Array.from(row.querySelectorAll('.gw-badge')).map((b) => b.textContent?.trim())).toEqual(['External', 'Email code']);
    button(row, 'Let them in').click();
    await settle();
    expect(actions).toEqual([{ kind: 'org-admit', org: ACME, request: digest, change: { what: 'accepted' } }]);
    button(row, 'Withdraw invitation').click();
    await settle();
    expect(calls).toContain(`uninvite ${digest}`);
  });

  it('an acceptance that doesn\'t verify can only be withdrawn', async () => {
    const digest = 'J'.repeat(43);
    world.inbox = inbox({ accepted: [{ id: digest, org: ACME, orgName: 'Acme', email: 'pat@outlook.com', at: '2026-10-22T12:20:00Z', problem: 'The certificate of the computer they accepted on doesn\'t verify.' }], count: 0 });
    const el = await render();
    const row = Array.from(el.querySelectorAll('li')).find((li) => li.textContent?.includes('accepted the invitation'))!;
    expect(row.textContent).toContain('doesn\'t verify');
    expect(Array.from(row.querySelectorAll('button')).map((b) => b.textContent?.trim().split(' of ')[0])).toEqual(['Withdraw invitation']);
  });
});
