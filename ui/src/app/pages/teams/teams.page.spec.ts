import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { EndpointsApi } from '../../core/api/endpoints.api';
import { NewShare, Org, Share, TeamInbox, TeamsApi, TeamsStatus } from '../../core/api/teams.api';
import { DesktopBridge, TeamAction } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { CoreStore } from '../../core/stores/core.store';
import { absoluteTime, isoLocal, relativeTime, shortDate } from '../../core/time/time-format';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { Offerable, TeamsPage, addresses, ceilingAllowed, domainOf, offer } from './teams.page';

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

class FakeEvents {
  on(): () => void {
    return () => undefined;
  }
}

let calls: string[];
let actions: TeamAction[];
let created: NewShare[];
let world: { status: TeamsStatus; shares: Share[]; inbox: TeamInbox; orgs: Org[] };
let desktop: { teamAction?: (a: TeamAction) => Promise<boolean>; confirmsTeamActions: boolean; openTeamSignIn: (id: string) => Promise<void> };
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
  world = { status: status(), shares: [share()], inbox: inbox(), orgs: [org()] };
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
  };
  const api: Partial<TeamsApi> = {
    status: () => Promise.resolve(world.status),
    inbox: () => Promise.resolve(world.inbox),
    orgs: () => Promise.resolve(world.orgs),
    org: (id) => Promise.resolve(world.orgs.find((o) => o.id === id)!),
    proxies: () => Promise.resolve([]),
    shares: () => Promise.resolve(world.shares),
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
    list: () => Promise.resolve([{ slug: 'dev', env: 'dev' }, { slug: 'incident-prod', env: 'prod' }] as never),
    tools: () => Promise.resolve(tools as never),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: '**', children: [] }]),
      provideKitIcons(),
      { provide: TeamsApi, useValue: api },
      { provide: EndpointsApi, useValue: endpoints },
      { provide: EventStream, useValue: new FakeEvents() },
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
    expect(Array.from(el.querySelectorAll('[role="tab"]')).map((t) => t.textContent?.trim().split(/\s+/)[0])).toEqual(['Shared', 'People', 'Account']);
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
    desktop = { confirmsTeamActions: false, openTeamSignIn: () => Promise.resolve() };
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
    expect(row.textContent).toContain('Jonas Weber wants to use “Dev databases” now');
    expect(row.textContent).toContain('jonas@partner.example');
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
    expect(role.value).toBe('member');
    role.value = 'admin';
    role.dispatchEvent(new Event('change'));
    await settle();
    expect(calls).toEqual(['role ac_sam admin']);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('Only an owner changes an admin.');
    expect(el.querySelector<HTMLSelectElement>('select[aria-label="Role of Sam Lee"]')!.value).toBe('member');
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


