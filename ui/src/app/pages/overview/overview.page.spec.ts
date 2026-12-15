import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { ConnectionList, ConnectionRow } from '../../core/api/connections.api';
import { DevelopmentApi, Issue, IssuePage, TrackerConnection, TrackerKind } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { ApprovalsStore } from '../../core/stores/approvals.store';
import { ConnectionsStore } from '../../core/stores/connections.store';
import { EndpointsStore } from '../../core/stores/endpoints.store';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { kitRows, row } from '../connections/connections.fixtures';
import { endpoint, kitEndpoints } from '../endpoints/endpoints.fixtures';
import { AGENTS, JIRA, run } from '../task/task.fixtures';
import { OverviewPage } from './overview.page';

const NOW = Date.parse('2026-10-22T12:30:00Z');
const now = signal(NOW);
const fakeTime: Partial<TimeService> = {
  now,
  minute: now,
  relative: () => '2 min ago',
  absolute: (t) => (t ? `abs ${t}` : ''),
  iso: (t) => t ?? '',
  date: (t) => (t ? 'Oct 14, 2026' : ''),
  clock: (t) => (t ? '14:28' : ''),
};

const KINDS = [
  { kind: 'jira', label: 'Jira', connectForm: { fields: [] } },
  { kind: 'github', label: 'GitHub', connectForm: { fields: [] } },
] as unknown as TrackerKind[];

const GITHUB: TrackerConnection = {
  ...JIRA,
  id: 'tc_2',
  kind: 'github',
  label: 'GitHub',
  name: 'github-com',
  baseUrl: 'https://api.github.com',
  login: 'alex-acme',
  accountName: 'alex-acme',
};

const issue = (key: string, title: string, more: Partial<Issue> = {}): Issue => ({
  connectionId: 'tc_1',
  key,
  title,
  status: 'To Do',
  statusCategory: 'new',
  priority: 'High',
  assignee: 'Alex Morgan',
  url: `https://acme.atlassian.net/browse/${key}`,
  updatedAt: '2026-10-22T12:00:00Z',
  projectKey: key.split('-')[0],
  ...more,
});
const SPRINT = { id: '8', name: 'December delivery', state: 'active', startDate: null, endDate: null } as const;
const ORD = issue('ORD-482', 'Fix failing order sync', {
  status: 'In Progress', statusCategory: 'indeterminate', projectName: 'Orders', type: 'Bug', sprints: [SPRINT],
});
const PAY = issue('PAY-311', 'Retry failed refund webhooks', { priority: null });
const WEB = issue('acme/web#412', 'Order history shows times in UTC', {
  connectionId: 'tc_2', status: 'Open', priority: null, assignee: 'alex-acme', projectKey: 'acme/web',
  url: 'https://github.com/acme/web/issues/412',
});
const ORDERS = {
  key: 'ORD',
  name: 'Orders',
  folder: '/Users/alex/code/orders',
  folderDisplay: '~/code/orders',
  baseBranch: null,
  defaultAgent: null,
  defaultAccountId: null,
  version: 1,
};
const page = (items: Issue[], next: string | null = null): IssuePage => ({ items, next, failed: [] });

/** One agent asked a question, one works through its plan; ORD-470's finished work waits for its review in Jira. */
const RUNS = [
  run({ id: 'r1', key: 'SUP-1182', title: 'Cancel duplicate order', waiting: 'question' }),
  run({ id: 'r2', key: 'PAY-318', title: 'Refund rounding', plan: { done: 1, total: 3, current: 'Fix the rounding' } }),
  run({ id: 'r3', key: 'ORD-470', title: 'Paginate the orders API', state: 'idle', plan: { done: 2, total: 2, current: null } }),
];

let api: Record<string, ReturnType<typeof vi.fn>>;
let navigate: ReturnType<typeof vi.fn>;

// Load the deferred editor bundle of New ticket before timing the page's interactions.
beforeAll(() => import('../tasks/issue-description'), 60_000);

beforeEach(() => {
  api = {
    trackers: vi.fn().mockResolvedValue(KINDS),
    connections: vi.fn().mockResolvedValue([JIRA]),
    agents: vi.fn().mockResolvedValue(AGENTS),
    cachedIssues: vi.fn().mockResolvedValue({ items: [], syncedAt: null }),
    issues: vi.fn().mockResolvedValue(page([ORD, PAY])),
    scopes: vi.fn().mockResolvedValue([ORDERS]),
    runs: vi.fn().mockResolvedValue(RUNS),
    summary: vi.fn().mockResolvedValue({ attention: 1 }),
    createMeta: vi.fn().mockResolvedValue({ scope: 'ORD', types: [{ id: '10004', name: 'Bug', fields: [] }], assignees: [], sprints: [] }),
    createIssue: vi.fn().mockResolvedValue({ ref: { connectionId: 'tc_1', key: 'ORD-490' }, url: '', masked: 0, warnings: [] }),
  };
});
afterEach(() => (document.body.innerHTML = ''));

async function settle(fixture: ComponentFixture<OverviewPage>): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r));
  }
  await fixture.whenStable();
}

async function render(world: {
  /** The route's query parameters, as `withComponentInputBinding` hands them to the page. */
  inputs?: Record<string, string>;
  /** Requests waiting in Approvals. */
  pending?: number;
  /** The connections and their statuses; `null` while they are read. */
  connections?: ConnectionRow[] | null;
} = {}) {
  const items = world.connections ?? kitRows();
  const connections = signal<ConnectionList | null>(world.connections === null ? null : {
    items, total: items.length, facets: { health: {}, env: {}, type: {} },
  });
  const connectionError = signal<Error | null>(null);
  const endpoints = signal(kitEndpoints());
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: TimeService, useValue: fakeTime },
      { provide: DesktopBridge, useValue: { openTrackerLink: vi.fn().mockResolvedValue(undefined) } },
      { provide: EventStream, useValue: { on: () => () => undefined } },
      { provide: ApprovalsStore, useValue: { pendingCount: signal(world.pending ?? 3) } },
      {
        provide: ConnectionsStore,
        useValue: { list: connections, error: connectionError, loading: signal(false), load: vi.fn(async () => undefined) },
      },
      { provide: EndpointsStore, useValue: { list: endpoints, load: async () => undefined } },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
  navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true) as never;
  const fixture = TestBed.createComponent(OverviewPage);
  for (const [k, v] of Object.entries(world.inputs ?? {})) fixture.componentRef.setInput(k, v);
  document.body.appendChild(fixture.nativeElement);
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  const text = (sel: string, within: ParentNode = el) =>
    within.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  const href = (sel: string, within: ParentNode = el) => within.querySelector(sel)?.getAttribute('href') ?? null;
  const click = async (target: string | Element | null) => {
    (typeof target === 'string' ? el.querySelector<HTMLElement>(target)! : target as HTMLElement).click();
    await settle(fixture);
  };
  const type = async (sel: string, value: string) => {
    const input = el.querySelector<HTMLInputElement>(sel)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle(fixture);
  };
  const choose = async (sel: string, value: string) => {
    const select = el.querySelector<HTMLSelectElement>(sel)!;
    select.value = value;
    select.dispatchEvent(new Event('change'));
    await settle(fixture);
  };
  const button = (label: string) => Array.from(el.querySelectorAll<HTMLButtonElement>('button'))
    .find((b) => b.textContent!.replace(/\s+/g, ' ').trim() === label)!;
  const rows = () => Array.from(el.querySelectorAll<HTMLTableRowElement>('#tk-table tbody tr'));
  const keys = () => rows().map((r) => text('th .gw-mono', r));
  const scope = async (value: 'mine' | 'all' | 'unassigned' | 'released') => {
    const radio = el.querySelector<HTMLInputElement>(`input[name="tk-scope"][value="${value}"]`)!;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));
    await settle(fixture);
  };
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  return { fixture, el, text, href, click, type, choose, button, rows, keys, scope, lastToast, connections, connectionError, endpoints };
}

describe('Overview: the connections block above Tasks', () => {
  it('puts the connections and the waiting approvals above the Tasks page, in one page', async () => {
    const { el, text, href, button, keys } = await render();
    // One page, Tasks', whose first blocks are the home page's own.
    const pages = el.querySelectorAll('.gw-page');
    expect(pages).toHaveLength(1);
    expect(pages[0].matches('gw-tasks-page')).toBe(true);
    const [connections, approvals, header] = Array.from(pages[0].children);
    expect(connections.id).toBe('ov-connections');
    expect(approvals.id).toBe('ov-approvals');
    expect(header.matches('header.gw-page-header')).toBe(true);
    // Tasks' heading is the page's one h1 and its first heading.
    expect(el.querySelectorAll('h1')).toHaveLength(1);
    expect(el.querySelector('h1, h2, h3')!.tagName).toBe('H1');
    expect(text('h1')).toBe('Tasks');

    expect(text('#ov-connections-t')).toBe('12 connections');
    expect(href('#ov-connections-t a')).toBe('/connections/map');
    expect(text('#ov-connections header')).toContain('3 endpoints');
    expect(text('#ov-connections header')).toContain('1 unreachable');
    expect(href('#ov-connections header a.gw-btn')).toBe('/connections/new');
    expect(text('#ov-approvals .gw-alert__title')).toBe('3 requests need your approval');
    expect(href('#ov-approvals a')).toBe('/approvals');

    // Then Tasks as it is: its header, Agents at work and Tickets.
    expect(href('.gw-page-header__heading > a')).toBe('/tasks');
    expect(text('.gw-page-header__meta')).toBe(
      '1 ticket system connected Synced 2 min ago Ticket systems 2 runs, 1 needs you AI apps and accounts',
    );
    expect(button('Sync now')).toBeTruthy();
    expect(button('New ticket')).toBeTruthy();
    expect(text('#tk-runs-t')).toBe('Agents at work , 1 need you');
    expect(text('#tk-issues-t')).toBe('Tickets , 2 tickets');
    expect(keys()).toEqual(['ORD-482', 'PAY-311']);
    // The box of the earlier home page is gone; New ticket drafts with AI instead.
    expect(el.querySelector('#ov-new')).toBeNull();
  });

  it('pairs each connection name with its mark and current status, including types without a logo', async () => {
    const { el, fixture, connections, text, click } = await render({ connections: [
      row('orders-db'), row('replica-db', { enabled: false }),
      row('audit-log', { type: 'logs', variant: 'loki', typeName: 'Loki' }),
      row('custom', { type: 'custom-plugin', typeName: 'Custom plugin', setupRequired: true }),
    ] });
    const list = el.querySelector('#ov-connections ul[aria-label="Connection statuses"]');
    expect(list).not.toBeNull();
    const entry = (name: string) => Array.from(list!.querySelectorAll('li')).find(li => li.textContent?.includes(name));
    const toggle = el.querySelector<HTMLButtonElement>('#ov-connections button[aria-expanded]')!;
    expect(list!.children.length).toBe(3);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(list!.children.length).toBe(4);
    expect(entry('orders-db')?.textContent).toContain('Healthy');
    expect(entry('orders-db')?.querySelector('img')?.getAttribute('src')).toBe('assets/integrations/postgresql.svg');
    expect(entry('replica-db')?.textContent).toContain('Connection off');
    expect(entry('audit-log')?.querySelector('img')?.getAttribute('src')).toBe('assets/integrations/loki.svg');
    expect(entry('custom')?.querySelector('svg')).toBeTruthy();
    expect(entry('custom')?.textContent).toContain('Setup required');

    const current = connections()!;
    connections.set({ ...current, items: current.items.map(r => r.name === 'orders-db'
      ? { ...r, health: { ...r.health, state: 'unreachable' } } : r) });
    await settle(fixture);
    await click(toggle);
    expect(list!.children.length).toBe(3);
    expect(entry('orders-db')?.textContent).toContain('Unreachable');
    expect(entry('orders-db')?.textContent).not.toContain('Healthy');
    expect(text('#ov-connections header')).toContain('1 unreachable');
  });

  it('distinguishes an empty connection list from one still loading', async () => {
    const { el, text, fixture, connections } = await render({ connections: null });
    expect(text('#ov-connections-t')).toBe('Connections');
    expect(text('#ov-connections [role="status"]')).toBe('Loading connections…');
    connections.set({ items: [], total: 0, facets: { health: {}, env: {}, type: {} } });
    await settle(fixture);
    expect(text('#ov-connections-t')).toBe('No connections yet');
    expect(el.querySelector('#ov-connections [role="status"]')).toBeNull();
    expect(el.querySelector('#ov-connections button[aria-expanded]')).toBeNull();
  });

  it('distinguishes service health from the availability of its assigned endpoints', async () => {
    const { el, fixture, endpoints } = await render({ connections: [
      row('standalone', { usedBy: [] }), row('limited', { usedBy: ['off', 'blocked'] }),
      row('shared', { usedBy: ['off', 'dev'] }),
    ] });
    endpoints.set([endpoint('dev'), endpoint('off', { status: 'disabled' }), endpoint('blocked', { blockedReason: 'Review required' })]);
    await settle(fixture);
    const badges = Array.from(el.querySelectorAll('#ov-connection-list li'));
    const status = (name: string) => badges.find(li => li.textContent?.includes(name))?.querySelector('.gw-status__label')?.textContent;
    expect(status('standalone')).toBe('Healthy · No endpoint');
    expect(status('limited')).toBe('Healthy · No active endpoint');
    expect(status('shared')).toBe('Healthy');
  });

  it('keeps the last known statuses and offers a retry after a failed connection refresh', async () => {
    const { el, text, click, fixture, connectionError } = await render({ connections: [row('orders-db')] });
    connectionError.set(new Error('Offline'));
    await settle(fixture);
    expect(text('#ov-connections [role="status"]')).toContain('Showing the last known statuses.');
    expect(text('#ov-connection-list')).toContain('Healthy');
    const store = TestBed.inject(ConnectionsStore);
    vi.mocked(store.load).mockClear();
    await click(el.querySelector('#ov-connections [role="status"] button'));
    expect(store.load).toHaveBeenCalledOnce();
  });

  it('drops the approvals line when nothing waits', async () => {
    const { el } = await render({ pending: 0 });
    expect(el.querySelector('#ov-approvals')).toBeNull();
    expect(el.querySelector('.gw-page')!.children[1].matches('header.gw-page-header')).toBe(true);
  });

  it('keeps the connections on top of Tasks’ first run while no ticket system is connected', async () => {
    api['connections'].mockResolvedValue([]);
    const { el, text, href } = await render({ connections: [], pending: 0 });
    expect(text('#ov-connections-t')).toBe('No connections yet');
    expect(href('#ov-connections header a.gw-btn')).toBe('/connections/new');
    expect(text('h1')).toBe('Tasks');
    expect(text('#tk-first-t')).toBe('Connect a ticket system to see your tickets');
    expect(el.querySelector('[aria-label="Agents on this computer"]')).not.toBeNull();
    expect(el.querySelector('#tk-issues-t')).toBeNull();
    expect(api['issues']).not.toHaveBeenCalled();
  });

  it('keeps Add connection when the ticket systems fail to load', async () => {
    api['connections'].mockRejectedValue(new Error('Ticket systems unavailable'));
    const { text, href } = await render();
    expect(text('[role="alert"] .gw-alert__title')).toBe('The ticket systems didn’t load');
    expect(text('#ov-connections-t')).toBe('12 connections');
    expect(href('#ov-connections header a.gw-btn')).toBe('/connections/new');
  });
});

describe('Overview: Tasks under the connections', () => {
  it('lists the agents at work with their status and plan step, and Answer or Open task', async () => {
    const { el, text, href } = await render();
    const section = el.querySelector('[aria-labelledby="tk-runs-t"]')!;
    const cards = Array.from(section.querySelectorAll('li')).map((c) => ({
      key: text('h3 a', c),
      status: text('.gw-toolbar .gw-badge, .gw-toolbar .gw-status', c),
      plan: text('.gw-client-card__main .gw-text-small', c),
      action: text('.gw-client-card__actions .gw-btn', c),
      to: href('.gw-client-card__actions .gw-btn', c),
    }));
    // ORD-470's finished work waits for its review in Jira, so it has no row.
    expect(cards).toEqual([
      {
        key: 'SUP-1182',
        status: 'Asked a question',
        plan: null,
        action: 'Answer Claude Code on SUP-1182',
        to: '/tasks/task?connection=tc_1&key=SUP-1182#tk-reply',
      },
      {
        key: 'PAY-318',
        status: 'Working',
        plan: 'Step 2 of 3: Fix the rounding',
        action: 'Open task PAY-318',
        to: '/tasks/task?connection=tc_1&key=PAY-318',
      },
    ]);
  });

  it('keeps the Tickets tabs, search, ticket system filter, sorting and sprint groups', async () => {
    api['connections'].mockResolvedValue([JIRA, GITHUB]);
    api['issues'].mockImplementation(async (q: { connection?: string }) =>
      page(q.connection === GITHUB.id ? [WEB] : [ORD, PAY, WEB]));
    const { el, text, type, choose, scope, keys, click } = await render();
    expect(Array.from(el.querySelectorAll<HTMLInputElement>('input[name="tk-scope"]'), (i) => i.value))
      .toEqual(['mine', 'all', 'unassigned', 'released']);
    expect(text('#tk-issues-d')).toBe('Yours: open and assigned to you on acme.atlassian.net and github.com.');

    const groups = () => Array.from(el.querySelectorAll('#tk-table section'));
    expect(groups().map((group) => text('h3 button', group))).toEqual([
      expect.stringContaining('December delivery'),
      expect.stringContaining('Backlog'),
    ]);
    const toggle = groups()[0].querySelector<HTMLButtonElement>('h3 button')!;
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(keys()).toEqual(['PAY-311', 'acme/web#412']);
    await click(toggle);

    await type('#tk-q', 'refund');
    expect(keys()).toEqual(['PAY-311']);
    expect(text('#tk-count')).toBe('1 of 3 tickets');
    await type('#tk-q', '');

    await choose('#tk-conn', GITHUB.id);
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: GITHUB.id, scope: 'mine' });
    expect(keys()).toEqual(['acme/web#412']);
    await choose('#tk-sort', 'newest');
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: GITHUB.id, scope: 'mine', sort: 'newest' });
    await scope('all');
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: GITHUB.id, scope: 'all', sort: 'newest' });
    expect(text('#tk-issues-d')).toBe('Tickets for all assignees on github.com. Search finds them by key, title or text.');
  });

  it('starts the project’s default agent from Start agent, and offers the other accounts in its menu', async () => {
    api['scopes'].mockResolvedValue([{ ...ORDERS, defaultAgent: 'claude-code', defaultAccountId: 'ac_cc_1' }]);
    const { rows, text, href, click } = await render();
    const ord = rows().find((r) => text('th .gw-mono', r) === 'ORD-482')!;
    expect(text('td:nth-child(4)', ord)).toBe('Not started Default: Claude Code · Work');
    expect(text('.gw-btn-group a', ord)).toBe('Start agent on ORD-482 with Claude Code, account Work');
    expect(href('.gw-btn-group a', ord)).toBe('/tasks/task?connection=tc_1&key=ORD-482');
    await click(ord.querySelector('[aria-label="Start ORD-482 with another agent or account"]'));
    const menu = ord.querySelector<HTMLElement>('.gw-table__cell--actions .gw-menu')!;
    expect(menu.hidden).toBe(false);
    expect(Array.from(menu.querySelectorAll('a.gw-menu__item'), (a) => a.getAttribute('href'))).toEqual([
      '/tasks/task?connection=tc_1&key=ORD-482',
      '/tasks/task?connection=tc_1&key=ORD-482&agent=claude-code&account=ac_cc_2',
      '/clients',
    ]);
  });

  it('Sync now reads the ticket systems again and says what came', async () => {
    const { button, fixture, lastToast } = await render();
    button('Sync now').click();
    await settle(fixture);
    expect(api['connections']).toHaveBeenCalledTimes(2);
    expect(api['issues']).toHaveBeenCalledTimes(2);
    expect(lastToast()).toMatchObject({
      tone: 'success',
      title: 'Ticket systems synced',
      body: '2 tickets from acme.atlassian.net, nothing new since 14:28.',
    });
  });

  it('opens New ticket from its button, as on Tasks', async () => {
    const { el, fixture, button } = await render();
    button('New ticket').click();
    await settle(fixture);
    const dialog = el.querySelector<HTMLDialogElement>('#tk-new')!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('[role=tab][aria-selected=true]')?.textContent?.trim()).toBe('Create with AI');
    // The desktop app takes pasted files only into prompts it knows by id: the page has exactly one, New ticket's.
    expect(el.querySelectorAll('#tk-new-text')).toHaveLength(1);
    expect(dialog.querySelector('#tk-new-text')).not.toBeNull();
  });

  it('opens New ticket from ?dialog=new-issue and clears the address, as on Tasks', async () => {
    api['connections'].mockResolvedValue([JIRA, GITHUB]);
    const { el } = await render({ inputs: { dialog: 'new-issue', where: 'github' } });
    expect(el.querySelector<HTMLDialogElement>('#tk-new')!.open).toBe(true);
    expect(api['scopes']).toHaveBeenCalledWith(GITHUB.id);
    expect(navigate).toHaveBeenCalledWith([], {
      queryParams: { dialog: null, where: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });
});
