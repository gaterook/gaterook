import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import { EndpointsApi } from '../../core/api/endpoints.api';
import { CopyPreview, NewShare, Org, OrgProxy, ReceivedShare, Share, ShareOffer, TeamInbox, TeamSignIn, TeamsApi, TeamsStatus } from '../../core/api/teams.api';
import { DesktopBridge, IncomingAnswer, IncomingConnections, TeamAction } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { CoreStore } from '../../core/stores/core.store';
import { absoluteTime, isoLocal, relativeTime, shortDate } from '../../core/time/time-format';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { INCOMING_WATCH, Offerable, TeamsPage, addedTitle, addresses, ceilingAllowed, domainOf, endedBecause, offer, validPrefix } from './teams.page';

/**
 * The Teams page against a fake core and desktop: what it shows signed out and signed in, that giving access is
 * always the desktop's confirmed action named by ids only, and that making a share stricter never needs it.
 */

const NOW = Date.parse('2026-10-22T12:30:00Z');
const SHARE = 'sh_AAAAAAAAAAAAAAAAAAAAAA';

const me = { id: 'ac_alex', name: 'Alex Morgan', email: 'alex@acme.example', organization: 'acme.example', provider: 'google' };

function status(signedIn = true): TeamsStatus {
  return {
    providers: ['google', 'entra'],
    account: signedIn ? { id: me.id, provider: 'google', email: me.email, name: me.name, organization: 'acme.example', state: 'signed-in', signedInAt: '2026-10-13T08:00:00Z', revalidateBy: null } : null,
    device: signedIn ? { id: 'dev_alex', accountLabel: me.email, provider: 'google' } : null,
  };
}

const priya = { id: 'ac_priya', name: 'Priya Nair', email: 'priya@acme.example', organization: 'acme.example', provider: 'google' };
const jonas = { id: 'ac_jonas', name: 'Jonas Weber', email: 'jonas@acme.example', organization: 'acme.example', provider: 'google' };

/** Acme with a team, Platform, whose host Priya accepted; Jonas is a client there; the person is an admin. */
function rolesWorld(): void {
  const o = org();
  world.orgs = [{
    ...o, access: 'admin', memberCount: 3,
    members: [...o.members,
      { person: priya, role: 'member', external: false, state: 'active', access: 'host', hostTeam: 'tm_platform' },
      { person: jonas, role: 'member', external: false, state: 'active', access: 'client', hostTeam: null }],
    teams: [{ id: 'tm_platform', org: o.id, name: 'Platform', role: 'member', access: 'admin',
      members: [{ person: me, role: 'member' }, { person: priya, role: 'member', access: 'host' }, { person: jonas, role: 'member', access: 'client' }] }],
  }];
  world.proxies = [{ account: 'ac_priya', name: 'Priya Nair', email: 'priya@acme.example', device: 'dev_priya', roles: ['relay', 'serve'], team: 'tm_platform', state: 'active', online: true, until: null }];
}

function choose(root: HTMLElement, selector: string, value: string): void {
  const select = root.querySelector<HTMLSelectElement>(selector)!;
  select.value = value;
  select.dispatchEvent(new Event('change'));
}

function org(): Org {
  return {
    id: 'og_acme0000000000000000001', kind: 'company', name: 'Acme', role: 'owner', allowExternal: true, version: '1',
    sources: [{ id: 's1', provider: 'google', domain: 'acme.example', tenant: null }],
    members: [{ person: me, role: 'owner', external: false, state: 'active' }], teams: [], memberLimit: 5, memberCount: 1,
  };
}

function share(over: Partial<Share> = {}): Share {
  return {
    id: SHARE, org: 'og_acme0000000000000000001', team: null, endpointId: 'ep_1', endpoint: 'dev', mode: 'remote', env: 'dev', title: 'Dev databases',
    access: 'anytime', updates: 'confirm', approvals: 'host', state: 'active', expiresAt: '2027-01-10T00:00:00Z', version: 1, grants: [], newTools: [],
    tools: 1, bypass: 0, ...over,
  };
}

function inbox(over: Partial<TeamInbox> = {}): TeamInbox {
  return { requests: [], windows: [], invitations: [], joins: [], proxies: [], count: 0, complete: true, ...over };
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

let calls: string[];
let actions: TeamAction[];
let created: NewShare[];
let events: FakeEvents;
let world: { status: TeamsStatus; shares: Share[]; inbox: TeamInbox; orgs: Org[]; received: ReceivedShare[]; flows: Record<string, TeamSignIn>;
  incoming: IncomingConnections | null; allow: () => Promise<IncomingAnswer>; proxies: OrgProxy[];
  endpoints: { slug: string; env: string }[]; connections: Record<string, { name: string; type: string }[]> };
let desktop: { teamAction?: (a: TeamAction) => Promise<boolean>; confirmsTeamActions: boolean; openTeamSignIn: (id: string) => Promise<void>;
  incomingConnections: () => Promise<IncomingConnections | null>; allowIncomingConnections: () => Promise<IncomingAnswer> };
/** What the desktop's prompt answers: true when the action ran, false when the person said no there. */
let confirm: (a: TeamAction) => Promise<boolean>;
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
  calls = [];
  actions = [];
  created = [];
  world = {
    status: status(), shares: [share()], inbox: inbox(), orgs: [org()], received: [], flows: {}, incoming: null,
    allow: () => Promise.resolve({ state: 'not-asked', system: 'macos', asked: true, settings: false }), proxies: [],
    endpoints: [{ slug: 'dev', env: 'dev' }, { slug: 'incident-prod', env: 'prod' }], connections: {},
  };
  events = new FakeEvents();
  confirm = () => Promise.resolve(true);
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
    teamAction: (a) => (actions.push(a), confirm(a)),
    openTeamSignIn: (id) => (calls.push(`open ${id}`), Promise.resolve()),
    incomingConnections: () => Promise.resolve(world.incoming),
    allowIncomingConnections: () => (calls.push('allow incoming'), world.allow()),
  };
  const api: Partial<TeamsApi> = {
    status: () => Promise.resolve(world.status),
    inbox: () => Promise.resolve(world.inbox),
    orgs: () => Promise.resolve(world.orgs),
    org: (id) => Promise.resolve(world.orgs.find((o) => o.id === id)!),
    proxies: () => Promise.resolve(world.proxies),
    designate: (o, account, roles, team) => (calls.push(`designate ${account} ${roles.join(',')} ${team}`), Promise.resolve()),
    withdrawProxy: (o, account) => (calls.push(`withdraw ${account}`), Promise.resolve()),
    shares: () => Promise.resolve(world.shares),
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
    devices: () => Promise.resolve([]),
    proxyRoles: () => Promise.resolve([]),
    relays: () => Promise.resolve([]),
    startSignIn: (provider, account) => (calls.push(`sign-in ${provider} ${account}`), Promise.resolve({ id: 'tsi_abc123def456', state: 'waiting', provider, message: null, email: null })),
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
    setRole: (o, account, role) => (calls.push(`role ${account} ${role}`), Promise.reject(new Error('Only an owner changes an admin.'))),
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
      { provide: EventStream, useValue: events },
      { provide: DesktopBridge, useFactory: () => desktop },
      { provide: CoreStore, useValue: { running: signal(true) } },
      { provide: TimeService, useValue: fakeTime },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
}

let fixture: ComponentFixture<TeamsPage>;

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
  }
  fixture.detectChanges();
}

async function render(): Promise<HTMLElement> {
  fixture = TestBed.createComponent(TeamsPage);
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
    confirm = () => Promise.resolve(false);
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
    desktop = { ...desktop, teamAction: undefined, confirmsTeamActions: false, openTeamSignIn: () => Promise.resolve() };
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
    const endpoint = dialog.querySelector<HTMLSelectElement>('#tm-share-endpoint')!;
    endpoint.value = 'incident-prod';
    endpoint.dispatchEvent(new Event('change'));
    await settle();
    const they = dialog.querySelector<HTMLInputElement>('input[name="tm-share-approvals"][value="recipient"]')!;
    expect(they.disabled).toBe(true);
    expect(dialog.textContent).toContain('Not in production');
    expect(dialog.querySelector<HTMLInputElement>('#tm-share-auto')!.disabled).toBe(true);
  });

  it('shares an endpoint: Read by default, the host approves, outside addresses marked external', async () => {
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    const endpoint = dialog.querySelector<HTMLSelectElement>('#tm-share-endpoint')!;
    endpoint.value = 'dev';
    endpoint.dispatchEvent(new Event('change'));
    await settle();
    expect(dialog.textContent).toContain('1 of 2 tools');
    const people = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    people.value = 'sam@acme.example, jonas@partner.example';
    people.dispatchEvent(new Event('input'));
    await settle();
    // Someone on another domain: the share says that people outside the organization may accept, for everyone
    // named. Who is inside is decided when they ask, by their identity provider's word, not by an address.
    const outside = dialog.querySelector<HTMLInputElement>('#tm-share-outside')!;
    expect(outside.checked).toBe(true);
    expect(dialog.querySelector('#tm-share-outside-hint')?.textContent).toContain('jonas@partner.example looks outside your work domain');
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      endpoint: 'dev', org: 'og_acme0000000000000000001', team: null, title: 'dev', mode: 'remote', access: 'anytime', updates: 'auto', approvals: 'host',
      invitees: [{ address: 'sam@acme.example', external: true }, { address: 'jonas@partner.example', external: true }],
      tools: [{ connection: 'dev-db', tool: 'sql_query', ceiling: 'READ_ONLY' }],
    });
  });

  /** Opens Share an endpoint, chooses `slug` and names `people`. */
  async function sharing(el: HTMLElement, slug: string, people: string): Promise<HTMLDialogElement> {
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    const endpoint = dialog.querySelector<HTMLSelectElement>('#tm-share-endpoint')!;
    endpoint.value = slug;
    endpoint.dispatchEvent(new Event('change'));
    const field = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    field.value = people;
    field.dispatchEvent(new Event('input'));
    await settle();
    return dialog;
  }

  it('colleagues on the same domain: only people inside may accept, unless the person says otherwise', async () => {
    const el = await render();
    const dialog = await sharing(el, 'dev', 'sam@acme.example, priya@acme.example');
    const outside = dialog.querySelector<HTMLInputElement>('#tm-share-outside')!;
    expect(outside.checked).toBe(false);
    expect(dialog.querySelector('#tm-share-outside-hint')?.textContent).toContain('only people your identity provider places in your own work domain');
    // A colleague who signs in with another provider counts as outside: the person can let them in.
    outside.click();
    await settle();
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(created[0].invitees).toEqual([{ address: 'sam@acme.example', external: true }, { address: 'priya@acme.example', external: true }]);
  });

  it('a company that lets no external people in: says so before sharing, and shares with people inside', async () => {
    world.orgs = [{ ...org(), allowExternal: false }];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'sam@acme.example, jonas@partner.example');
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(created).toEqual([]);
    expect(dialog.querySelector('#tm-share-people-err')?.textContent).toContain('Acme doesn’t allow people outside its domains');
    dialog.querySelector<HTMLInputElement>('#tm-share-outside')!.click();
    await settle();
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(created[0].invitees).toEqual([{ address: 'sam@acme.example', external: false }, { address: 'jonas@partner.example', external: false }]);
  });

  it('a personal account: everyone it shares with is outside its organization, and production isn’t shared at all', async () => {
    world.status = { ...status(), account: { ...status().account!, organization: null, email: 'pat@gmail.com' } };
    world.orgs = [{ ...org(), kind: 'group', sources: [] }];
    const el = await render();
    const dialog = await sharing(el, 'dev', 'sam@gmail.com');
    const outside = dialog.querySelector<HTMLInputElement>('#tm-share-outside')!;
    expect(outside.checked).toBe(true);
    expect(outside.disabled).toBe(true);
    expect(dialog.querySelector('#tm-share-outside-hint')?.textContent).toContain('personal account');
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(created[0].invitees).toEqual([{ address: 'sam@gmail.com', external: true }]);

    created.length = 0;
    const endpoint = dialog.querySelector<HTMLSelectElement>('#tm-share-endpoint')!;
    button(el, 'Share an endpoint').click();
    await settle();
    endpoint.value = 'incident-prod';
    endpoint.dispatchEvent(new Event('change'));
    const field = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    field.value = 'sam@gmail.com';
    field.dispatchEvent(new Event('input'));
    await settle();
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(created).toEqual([]);
    expect(dialog.querySelector('#tm-share-endpoint-err')?.textContent).toContain('personal account');
    expect(dialog.querySelector('#tm-share-outside')).toBeNull();
  });

  it('production: nobody outside is let in, and an address on another domain is only pointed out', async () => {
    const el = await render();
    const dialog = await sharing(el, 'incident-prod', 'sam@acme.example, priya@acme-labs.example');
    expect(dialog.querySelector('#tm-share-outside')).toBeNull();
    expect(dialog.textContent).toContain('Production stays inside your organization.');
    expect(dialog.textContent).toContain('priya@acme-labs.example may not be.');
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(created[0].invitees).toEqual([{ address: 'sam@acme.example', external: false }, { address: 'priya@acme-labs.example', external: false }]);
  });

  it('says what leaving approvals to the recipient means before sharing that way', async () => {
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    const endpoint = dialog.querySelector<HTMLSelectElement>('#tm-share-endpoint')!;
    endpoint.value = 'dev';
    endpoint.dispatchEvent(new Event('change'));
    await settle();
    dialog.querySelector<HTMLInputElement>('input[name="tm-share-preset"][value="all"]')!.click();
    dialog.querySelector<HTMLInputElement>('input[name="tm-share-approvals"][value="recipient"]')!.click();
    await settle();
    expect(dialog.textContent).toContain('You won\'t be asked.');
    expect(dialog.textContent).toContain('including 1 that can change data');
    expect(dialog.querySelector('#tm-preset-all-d')?.textContent).toContain('Every tool that is on. Nothing waits.');
    const people = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    people.value = 'sam@acme.example';
    people.dispatchEvent(new Event('input'));
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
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
    const endpoint = dialog.querySelector<HTMLSelectElement>('#tm-share-endpoint')!;
    endpoint.value = 'dev';
    endpoint.dispatchEvent(new Event('change'));
    await settle();
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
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
    expect(dialog.querySelector('#tm-share-tools-note')?.textContent).toContain('3 of 3 tools, 2 of them can change data');
    expect(dialog.querySelector('#tm-preset-read-d')?.textContent).toContain('Its Read only tools. Changes wait for you.');
    dialog.querySelector<HTMLInputElement>('input[name="tm-share-approvals"][value="recipient"]')!.click();
    await settle();
    expect(dialog.querySelector('#tm-preset-read-d')?.textContent).toContain('Its Read only tools. Every call runs.');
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

  it('a control shows what is, also after a change that was refused', async () => {
    const sam = { id: 'ac_sam', name: 'Sam Lee', email: 'sam@acme.example', organization: 'acme.example', provider: 'google' };
    world.orgs = [{ ...org(), members: [...org().members, { person: sam, role: 'member', external: false, state: 'active' }], memberCount: 2 }];
    const el = await render();
    const role = el.querySelector<HTMLSelectElement>('select[aria-label="Role of Sam Lee"]')!;
    expect(role.value).toBe('client');
    role.value = 'admin';
    role.dispatchEvent(new Event('change'));
    await settle();
    expect(calls).toEqual(['role ac_sam admin']);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('Only an owner changes an admin.');
    expect(el.querySelector<HTMLSelectElement>('select[aria-label="Role of Sam Lee"]')!.value).toBe('client');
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
    expect(Array.from(waiting.querySelectorAll('.gw-btn--primary')).map((b) => b.textContent?.trim().split(/\s+/)[0])).toEqual(['Accept']);
  });

  it('accepting names what was shown, confirms in the browser, then waits for the host under Shared with me', async () => {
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

    const endpoint = dialog.querySelector<HTMLSelectElement>('#tm-use-endpoint')!;
    endpoint.value = 'dev';
    endpoint.dispatchEvent(new Event('change'));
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
    expect(added.querySelector('a[href="/endpoints/dev"]')).not.toBeNull();
    expect(added.textContent).toContain('Calls that need approval wait for priya@acme.example.');
    expect(button(added, 'Add to another endpoint')).toBeTruthy();
  });

  it('a share already in an endpoint keeps its prefix, and says when the person approves', async () => {
    world.received = [receivedShare({ state: 'added', connection: 'priya-stage-analytics', endpoints: ['dev'], connected: true, approvals: 'recipient' })];
    const el = await render();
    const card = el.querySelector('#received article') as HTMLElement;
    expect(card.textContent).toContain('Connected now');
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
    expect(toasts.at(-1)?.body).toBe('A sealed copy goes to their GateRook and runs there. Revoking their access under Shared deletes it there.');
  });

  it('invitations name the roles a person joins as', async () => {
    const el = await render();
    const options = Array.from(el.querySelectorAll<HTMLOptionElement>('#tm-invite-role option')).map((o) => [o.value, o.textContent?.trim()]);
    expect(options).toEqual([['member', 'Client: uses shared endpoints through a host'], ['admin', 'Admin: manages people, teams and policy']]);
  });

  it('a member’s role and their host status stand stacked in one cell', async () => {
    rolesWorld();
    const el = await render();
    const select = el.querySelector<HTMLSelectElement>('select[aria-label="Role of Priya Nair"]');
    expect(select).not.toBeNull();
    const stack = select!.parentElement!;
    expect(stack.classList.contains('gw-stack')).toBe(true);
    expect(stack.classList.contains('gw-stack--sm')).toBe(true);
    expect(stack.querySelector('.gw-status')).not.toBeNull();
  });

  it('the Share dialog says teammates see what its tools return, not how its connections are set up', async () => {
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    expect(el.querySelector('#tm-share-desc')?.textContent).toBe('Teammates call its tools through this computer. Its credentials never leave it. They see what its tools return, not how its connections are set up.');
  });

  it('the Share dialog offers an endpoint made after the page loaded', async () => {
    const el = await render();
    world.endpoints = [...world.endpoints, { slug: 'alice-inventory', env: 'dev' }];
    button(el, 'Share an endpoint').click();
    await settle();
    const options = Array.from(el.querySelectorAll<HTMLOptionElement>('#tm-share-endpoint option')).map((o) => o.value);
    expect(options).toContain('alice-inventory');
  });

  it('a host sharing a copy’s endpoint with its team leaves out the person the copy came from', async () => {
    rolesWorld();
    const o = world.orgs[0];
    world.orgs = [{ ...o, role: 'member', access: 'host',
      members: [...o.members.map((m) => (m.person.id === me.id ? { ...m, role: 'member', access: 'host' as const, hostTeam: 'tm_platform' } : m)),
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
    choose(dialog, '#tm-share-team', 'tm_platform');
    await settle();
    const people = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value;
    expect(people).toContain('jonas@acme.example');
    expect(people).not.toContain('alice@acme.example');
  });

  it('a copy of an endpoint whose connections are database files warns that it would find nothing', async () => {
    rolesWorld();
    world.connections = { dev: [{ name: 'shop-db', type: 'sqlite' }] };
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    choose(dialog, '#tm-share-team', 'tm_platform');
    await settle();
    expect(dialog.querySelector('#tm-share-desc')?.textContent).toBe('A sealed copy runs on each teammate\'s computer. They can\'t open its credentials or its connections\' settings; they see what its tools return.');
    expect(dialog.querySelector('#tm-share-files')?.textContent).toContain('shop-db is a file on this computer. The copy runs on Priya Nair\'s computer, where it would find nothing to open');
    world.connections = { dev: [{ name: 'shop-db', type: 'sqlite' }, { name: 'api', type: 'http' }] };
    choose(dialog, '#tm-share-endpoint', 'incident-prod');
    choose(dialog, '#tm-share-endpoint', 'dev');
    await settle();
    expect(dialog.querySelector('#tm-share-files')).toBeNull();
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
    choose(dialog, '#tm-share-team', 'tm_platform');
    await settle();
    expect(dialog.querySelector('#tm-share-route')?.textContent).toContain("Priya Nair hosts Platform: their GateRook gets a sealed copy of dev and serves it to the team's clients.");
    expect(dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value).toBe('priya@acme.example');
    expect(dialog.textContent).toContain('The credentials go with the copy.');
    expect(dialog.querySelector('input[name="tm-share-mode"]')).toBeNull();
    expect(dialog.querySelector('#tm-share-ask')).toBeNull();
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(created[0]).toMatchObject({ endpoint: 'dev', team: 'tm_platform', mode: 'copy', access: 'anytime', invitees: [{ address: 'priya@acme.example' }] });

    // Production: through this computer, whoever hosts the team.
    button(el, 'Share an endpoint').click();
    await settle();
    choose(dialog, '#tm-share-endpoint', 'incident-prod');
    await settle();
    choose(dialog, '#tm-share-team', 'tm_platform');
    await settle();
    expect(dialog.querySelector('#tm-share-route')?.textContent).toContain('Production is shared through this computer only');
    expect(dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value).toBe('priya@acme.example, jonas@acme.example');
    expect(dialog.textContent).toContain('Who approves their calls');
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
    choose(dialog, '#tm-share-team', 'tm_platform');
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
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(created).toEqual([]);
    expect(dialog.textContent).toContain('The copy goes to Priya Nair only');
    choose(dialog, '#tm-share-team', '');
    await settle();
    expect(people.value).toBe('priya@acme.example, jonas@acme.example');
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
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
    choose(dialog, '#tm-share-team', 'tm_platform');
    await settle();
    expect(dialog.querySelector('#tm-share-route')?.textContent).toContain('Its clients use it through this computer while Platform has no host.');
    expect(dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!.value).toBe('priya@acme.example, jonas@acme.example');
    expect(dialog.textContent).not.toContain('The credentials go with the copy.');
  });

  it("a team's host shares with that team, and is told so when they choose the whole organization", async () => {
    rolesWorld();
    const o = world.orgs[0];
    world.orgs = [{ ...o, role: 'member', access: 'host',
      members: o.members.map((m) => (m.person.id === me.id ? { ...m, role: 'member', access: 'host', hostTeam: 'tm_platform' } : m)),
      teams: o.teams.map((t) => ({ ...t, access: 'host' })) }];
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    choose(dialog, '#tm-share-endpoint', 'dev');
    choose(dialog, '#tm-share-team', '');
    await settle();
    const route = dialog.querySelector('#tm-share-route')?.textContent ?? '';
    expect(route).toContain("A team's host shares with its team: choose Platform.");
    expect(route).toContain('Sharing with the whole organization takes an admin or a host of the organization.');
    expect(route).not.toContain('Clients use');
    choose(dialog, '#tm-share-team', 'tm_platform');
    await settle();
    expect(dialog.querySelector('#tm-share-route')?.textContent).not.toContain("A team's host shares with its team");
  });

  it('a client shares nothing, and is told who can', async () => {
    world.orgs = [{ ...org(), role: 'member', access: 'client' }];
    const el = await render();
    button(el, 'Share an endpoint').click();
    await settle();
    const dialog = el.querySelector<HTMLDialogElement>('#tm-share')!;
    expect(dialog.querySelector('#tm-share-route')?.textContent).toContain('Clients use what hosts and admins share. An admin can make you a host under People.');
    choose(dialog, '#tm-share-endpoint', 'dev');
    const people = dialog.querySelector<HTMLTextAreaElement>('#tm-share-people')!;
    people.value = 'sam@acme.example';
    people.dispatchEvent(new Event('input'));
    await settle();
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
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

  it('offers to let the system ask again, says what happened, and goes once the person allowed it', async () => {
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
      expect(notice.querySelector('[role="status"]')?.textContent).toContain('it is asking now');

      // The person chose Allow in the system's window: the page notices by looking again.
      world.incoming = { state: 'allowed', system: 'macos' };
      vi.advanceTimersByTime(INCOMING_WATCH.everyMs);
      await settle();
      expect(el.querySelector('#tm-incoming')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a refusal the system recorded leads to its settings, since it won’t ask again', async () => {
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
    expect(card.querySelector('[role="status"]')?.textContent).toContain('it is asking now');
  });

  it('says so when the system couldn’t be asked', async () => {
    world.incoming = { state: 'not-asked', system: 'macos' };
    world.allow = () => Promise.reject(new Error('GateRook could not ask your system. Try again.'));
    const el = await render();
    button(el.querySelector('#tm-incoming') as HTMLElement, 'Allow incoming connections').click();
    await settle();
    expect(el.querySelector('#tm-incoming [role="status"]')?.textContent).toContain('could not ask your system');
  });
});

describe('confirming who the person is again', () => {
  const DAY = 86_400_000;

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


describe('roles', () => {
  it('members are admins, hosts or clients, and a host’s status stands under its select', async () => {
    rolesWorld();
    world.proxies = [{ account: 'ac_priya', name: 'Priya Nair', email: 'priya@acme.example', device: 'dev_priya', roles: ['relay', 'serve'], team: 'tm_platform', state: 'designated', online: false, until: null }];
    const el = await render();
    const priya = el.querySelector<HTMLSelectElement>('select[aria-label="Role of Priya Nair"]')!;
    expect(priya.value).toBe('host');
    expect(el.querySelector(`#${priya.getAttribute('aria-describedby')}`)?.textContent).toContain('Host for Platform · not accepted yet');
    const jonas = el.querySelector<HTMLSelectElement>('select[aria-label="Role of Jonas Weber"]')!;
    expect(jonas.value).toBe('client');
    jonas.value = 'host';
    jonas.dispatchEvent(new Event('change'));
    await settle();
    expect(calls).toContain('designate ac_jonas relay,serve null');
    expect(el.querySelector('[aria-label="Roles"]')?.textContent).toContain('Uses shared endpoints through a host. Never holds credentials.');
  });

  it('a team without a host offers its members as hosts', async () => {
    rolesWorld();
    world.proxies = [];
    const el = await render();
    const row = Array.from(el.querySelectorAll('#tm-teams-cap ~ tbody tr, table tr')).find((r) => r.querySelector('th')?.textContent?.trim() === 'Platform') as HTMLElement;
    button(row, 'Choose a host').click();
    await settle();
    (Array.from(row.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((b) => b.textContent?.includes('Jonas Weber'))!).click();
    await settle();
    expect(calls).toContain('designate ac_jonas relay,serve tm_platform');
  });
});
