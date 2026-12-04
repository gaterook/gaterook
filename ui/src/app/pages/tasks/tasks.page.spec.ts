import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import {
  DevelopmentAgent,
  DevelopmentApi,
  Issue,
  IssuePage,
  Run,
  TrackerConnection,
  TrackerKind,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { TasksPage } from './tasks.page';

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

const JIRA: TrackerConnection = {
  id: 'tc_1',
  kind: 'jira',
  label: 'Jira',
  name: 'acme-atlassian-net',
  baseUrl: 'https://acme.atlassian.net',
  deployment: 'cloud',
  login: 'alex@acme.example',
  accountName: 'Alex Morgan',
  allowPrivate: false,
  settings: {},
  connectedAt: '2026-10-14T08:20:00Z',
  version: 4,
  auth: 'token',
  state: 'connected',
};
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
  status: 'In Progress',
  priority: 'High',
  assignee: 'Alex Morgan',
  url: `https://acme.atlassian.net/browse/${key}`,
  updatedAt: '2026-10-22T12:00:00Z',
  ...more,
});
const ORD = issue('ORD-482', 'Fix failing order sync', {
  projectKey: 'ORD',
  projectName: 'Orders',
  type: 'Bug',
  statusCategory: 'indeterminate',
});
const PAY = issue('PAY-311', 'Retry failed refund webhooks', {
  status: 'To Do',
  statusCategory: 'new',
  priority: null,
});
const WEB = issue('acme/web#412', 'Order history shows times in UTC', {
  connectionId: 'tc_2',
  status: 'Open',
  priority: null,
  assignee: 'alex-acme',
  url: 'https://github.com/acme/web/issues/412',
});
const DONE = issue('PAY-302', 'Duplicate refund emails', {
  status: 'Done',
  statusCategory: 'done',
  priority: 'Low',
});
const run = (key: string, more: Partial<Run> = {}): Run => ({
  id: `run_${key}`,
  connectionId: 'tc_1',
  trackerKind: 'jira',
  key,
  title: `Title of ${key}`,
  url: null,
  scope: key.split('-')[0],
  folder: null,
  folderDisplay: null,
  agent: 'claude-code',
  accountId: 'ac_1',
  state: 'working',
  waiting: null,
  mode: 'edit',
  model: null,
  effort: null,
  branch: `gaterook/${key.toLowerCase()}`,
  baseBranch: 'main',
  baseSha: null,
  worktree: null,
  worktreeDisplay: null,
  endpoints: [],
  approvals: 0,
  prUrl: null,
  handoff: null,
  error: null,
  seq: 1,
  createdAt: '2026-10-22T12:10:00Z',
  updatedAt: '2026-10-22T12:20:00Z',
  endedAt: null,
  version: 1,
  ...more,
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
const page = (items: Issue[], next: string | null = null, failed: string[] = []): IssuePage => ({
  items,
  next,
  failed,
});

const signedIn = {
  id: 'ac_1',
  name: 'Work',
  isDefault: true,
  signIn: 'signedIn',
  signedInAs: 'alex@acme.example',
  signedInAsVerified: true,
};
const AGENTS = [
  { id: 'claude-code', name: 'Claude Code', state: 'ready', methods: [], accounts: [signedIn] },
  { id: 'cursor', name: 'Cursor', state: 'ready', methods: [], accounts: [] },
  {
    id: 'copilot',
    name: 'GitHub Copilot',
    state: 'tooOld',
    version: '1.0.71',
    minimum: '1.0.88',
    methods: ['update'],
    accounts: [],
  },
  { id: 'antigravity', name: 'Antigravity', state: 'missing', methods: ['install'], accounts: [] },
] as unknown as DevelopmentAgent[];

let api: Record<string, ReturnType<typeof vi.fn>>;
let openTrackerLink: ReturnType<typeof vi.fn>;
let navigate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  api = {
    trackers: vi.fn().mockResolvedValue(KINDS),
    connections: vi.fn().mockResolvedValue([JIRA]),
    agents: vi.fn().mockResolvedValue(AGENTS),
    cachedIssues: vi.fn().mockResolvedValue({ items: [], syncedAt: null }),
    issues: vi.fn().mockResolvedValue(page([ORD, PAY])),
    scopes: vi.fn().mockResolvedValue([ORDERS]),
    runs: vi.fn().mockResolvedValue([]),
    summary: vi.fn().mockResolvedValue({ attention: 0 }),
    createMeta: vi.fn().mockResolvedValue({ scope: 'ORD', types: [{ id: '10004', name: 'Bug', fields: [] }], assignees: [], sprints: [] }),
    createIssue: vi.fn().mockResolvedValue({ ref: { connectionId: 'tc_1', key: 'ORD-490' }, url: '', masked: 0, warnings: [] }),
  };
  openTrackerLink = vi.fn().mockResolvedValue(undefined);
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: TimeService, useValue: fakeTime },
      { provide: DesktopBridge, useValue: { openTrackerLink } },
      { provide: EventStream, useValue: { on: () => () => undefined } },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
  navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true) as never;
});
afterEach(() => (document.body.innerHTML = ''));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

async function settle(fixture: ComponentFixture<TasksPage>): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r));
  }
  await fixture.whenStable();
}

async function render(inputs: Record<string, string> = {}) {
  const fixture = TestBed.createComponent(TasksPage);
  for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
  document.body.appendChild(fixture.nativeElement);
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  const text = (sel: string, within: ParentNode = el) =>
    within.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  const click = async (sel: string | HTMLElement) => {
    (typeof sel === 'string' ? el.querySelector<HTMLElement>(sel)! : sel).click();
    await settle(fixture);
  };
  const type = async (sel: string, value: string) => {
    const input = el.querySelector<HTMLInputElement>(sel)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle(fixture);
  };
  const button = (label: string) =>
    Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent!.replace(/\s+/g, ' ').trim() === label,
    )!;
  const rows = () => Array.from(el.querySelectorAll<HTMLTableRowElement>('#tk-table tbody tr'));
  const scope = async (value: 'mine' | 'all' | 'unassigned' | 'released') => {
    const radio = el.querySelector<HTMLInputElement>(`input[name="tk-scope"][value="${value}"]`)!;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));
    await settle(fixture);
  };
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  const href = (sel: string, within: ParentNode = el) =>
    within.querySelector(sel)?.getAttribute('href') ?? null;
  return { fixture, el, text, click, type, button, rows, scope, lastToast, href };
}

describe('Tasks: before any ticket system', () => {
  beforeEach(() => api['connections'].mockResolvedValue([]));

  it('shows loading status while retrying a connection error', async () => {
    api['connections'].mockRejectedValueOnce(new Error('Ticket systems unavailable'));
    const { el, text, click, button, fixture } = await render();
    expect(text('[role="alert"] .gw-alert__title')).toBe('The ticket systems didn’t load');
    expect(text('#tk-loading')).toBeNull();

    const connections = deferred<TrackerConnection[]>();
    api['connections'].mockReturnValueOnce(connections.promise);
    await click(button('Try again'));
    expect(text('#tk-loading[role="status"]')).toBe('Loading tickets');
    expect(el.querySelector('[role="alert"]')).toBeNull();
    connections.resolve([]);
    await settle(fixture);
    expect(text('#tk-loading')).toBeNull();
    expect(text('#tk-first-t')).toBe('Connect a ticket system to see your tickets');
  });

  it('offers the four kinds of ticket system and lists the agents on this computer', async () => {
    const { el, text } = await render();
    expect(text('.gw-page-header__description')).toBe(
      'Start an AI agent on a ticket from your ticket system, follow its work and answer it here, then hand the result back to the ticket system. It starts with your tickets.',
    );
    expect(text('#tk-first-t')).toBe('Connect a ticket system to see your tickets');
    const kinds = Array.from(
      el.querySelectorAll<HTMLAnchorElement>('[aria-label="Ticket systems you can connect"] a'),
    );
    expect(kinds.map((a) => [a.textContent!.trim(), a.getAttribute('href')])).toEqual([
      ['Jira Cloud', '/tasks/trackers?connect=jira-cloud'],
      ['Jira Data Center or Server', '/tasks/trackers?connect=jira-dc'],
      ['GitHub', '/tasks/trackers?connect=github'],
      ['GitHub Enterprise Server', '/tasks/trackers?connect=ghes'],
    ]);

    const tiles = Array.from(el.querySelectorAll('[aria-label="Agents on this computer"] li'));
    const tile = (i: number) => ({
      title: text('.gw-status-tile__title', tiles[i]),
      caption: text('.gw-text-caption', tiles[i]),
      status: text('.gw-status__label', tiles[i]),
      link: tiles[i].querySelector('a')?.getAttribute('href') ?? null,
    });
    expect(tile(0)).toEqual({
      title: 'Claude Code',
      caption: 'Signed in as alex@acme.example',
      status: 'Ready',
      link: '/agents#ag-claude-code-t',
    });
    expect(tile(1)).toMatchObject({
      caption: 'Found on this computer, not signed in yet',
      status: 'Sign-in needed',
    });
    expect(tile(2)).toEqual({
      title: 'GitHub Copilot CLI',
      caption: 'Version 1.0.71 found, 1.0.88 or later needed',
      status: 'Update needed',
      link: '/agents?dialog=install&agent=copilot',
    });
    expect(text('.gw-btn', tiles[3])).toBe('Install Antigravity');
    expect(tiles[3].querySelector('a')!.getAttribute('href')).toBe(
      '/agents?dialog=install&agent=antigravity',
    );

    expect(el.querySelector('#tk-issues-t')).toBeNull();
    expect(
      Array.from(el.querySelectorAll('button')).some((b) => b.textContent!.includes('New ticket')),
    ).toBe(false);
    expect(api['issues']).not.toHaveBeenCalled();
  });
});

describe('Tasks: tickets', () => {
  it('shows loading status while discovering ticket systems and until their tickets arrive', async () => {
    const connections = deferred<TrackerConnection[]>();
    const issues = deferred<IssuePage>();
    api['connections'].mockReturnValueOnce(connections.promise);
    api['issues'].mockReturnValueOnce(issues.promise);
    const { el, fixture, text, rows } = await render();
    const status = '#tk-loading[role="status"]';
    expect(text(status)).toBe('Loading tickets');
    expect(el.querySelector(status + ' .gw-spinner[aria-hidden="true"]')).not.toBeNull();
    expect(el.querySelector('#tk-first-t')).toBeNull();

    connections.resolve([JIRA]);
    await settle(fixture);
    expect(text(status)).toBe('Loading tickets');
    expect(text('#tk-none')).toBeNull();

    issues.resolve(page([ORD]));
    await settle(fixture);
    expect(text('#tk-loading')).toBeNull();
    expect(rows().map((r) => text('th .gw-mono', r))).toEqual(['ORD-482']);
  });

  it('shows and filters the saved list while the tracker is still refreshing', async () => {
    const saved = '2026-10-22T10:00:00Z';
    const live = deferred<IssuePage>();
    api['cachedIssues'].mockResolvedValue({ items: [ORD, PAY], syncedAt: saved });
    api['issues'].mockReturnValueOnce(live.promise);
    const { el, text, type, rows, fixture } = await render();
    expect(el.querySelector('time')?.dateTime).toBe(saved);
    expect(text('#tk-loading')).toBe('Refreshing tickets');
    expect(rows()).toHaveLength(2);
    await type('#tk-q', 'refund');
    expect(rows().map(r => text('th .gw-mono', r))).toEqual([PAY.key]);
    expect(text('#tk-count')).toBe('1 of 2 tickets');
    live.resolve(page([ORD, { ...PAY, title: 'New refund title' }]));
    await settle(fixture);
    expect(text('#tk-loading')).toBeNull();
    expect(rows()).toHaveLength(1);
    expect(text('th', rows()[0])).toContain('New refund title');
  });

  it('switches to cached scopes and previews searches without accepting an older refresh', async () => {
    const saved = '2026-10-22T10:00:00Z';
    const mine = deferred<IssuePage>();
    const all = deferred<IssuePage>();
    const search = deferred<IssuePage>();
    api['cachedIssues'].mockImplementation(async ({ scope, q }) => ({
      items: scope === 'mine' ? [ORD] : q ? [PAY] : [ORD, PAY],
      syncedAt: saved,
    }));
    api['issues'].mockReturnValueOnce(mine.promise).mockReturnValueOnce(all.promise)
      .mockReturnValueOnce(search.promise);
    const { scope, text, type, rows, fixture } = await render();
    await scope('all');
    expect(rows()).toHaveLength(2);
    await type('#tk-q', 'refund');
    expect(rows().map(r => text('th .gw-mono', r))).toEqual([PAY.key]);
    await vi.waitFor(() => expect(api['issues']).toHaveBeenCalledWith({ connection: JIRA.id, scope: 'all', q: 'refund' }));
    mine.resolve(page([DONE]));
    all.resolve(page([ORD]));
    await settle(fixture);
    expect(rows().map(r => text('th .gw-mono', r))).toEqual([PAY.key]);
    expect(text('#tk-loading')).toBe('Refreshing tickets');
    // The remote tracker can also match the description, which isn't part of a list row.
    const bodyMatch = issue('SUP-1179', 'Receipt is missing');
    search.resolve(page([bodyMatch]));
    await settle(fixture);
    expect(rows().map(r => text('th .gw-mono', r))).toEqual([bodyMatch.key]);
    expect(text('#tk-loading')).toBeNull();
  });

  it('keeps saved tickets usable offline and drops them if the core invalidates the snapshot', async () => {
    const saved = { items: [ORD, PAY], syncedAt: '2026-10-22T10:00:00Z' };
    api['cachedIssues'].mockResolvedValueOnce(saved).mockResolvedValueOnce(saved);
    api['issues'].mockRejectedValueOnce(new ApiError('conflict', 409, { detail: 'Jira is offline.' }))
      .mockRejectedValueOnce(new ApiError('unprocessable', 422, { detail: 'Sign in again.' }));
    const { text, type, rows, button, fixture } = await render();
    expect(text('[role="alert"]')).toContain('Jira is offline.');
    expect(text('#tk-loading')).toBeNull();
    await type('#tk-q', 'refund');
    expect(rows().map(r => text('th .gw-mono', r))).toEqual([PAY.key]);
    button('Try again').click();
    await settle(fixture);
    expect(text('[role="alert"]')).toContain('Sign in again.');
    expect(rows()).toHaveLength(0);
  });

  it('lists your tickets with their status and priority, and opens one in the browser', async () => {
    api['issues'].mockResolvedValue(page([ORD, PAY, DONE]));
    const { el, text, rows, click, href } = await render();
    expect(api['issues']).toHaveBeenCalledWith({ connection: 'tc_1', scope: 'mine' });
    expect(text('.gw-page-header__meta')).toBe(
      '1 ticket system connected Synced 2 min ago Ticket systems Agents and accounts',
    );
    expect(el.querySelector('#tk-runs-t')).toBeNull();
    expect(text('#tk-issues-t')).toBe('Tickets , 3 tickets');
    expect(text('#tk-issues-d')).toBe(
      'Yours: open and assigned to you on acme.atlassian.net.',
    );
    expect(text('#tk-count')).toBe('3 tickets');
    // One tracker: no chip and no Tracker filter.
    expect(el.querySelector('#tk-conn')).toBeNull();
    expect(el.querySelector('#tk-table tbody .gw-badge--outline')).toBeNull();

    const [ord, pay, done] = rows();
    expect(text('th > div', ord)).toBe('ORD-482 Fix failing order sync');
    expect(text('th .gw-mono', ord)).toBe('ORD-482');
    expect(href('th a', ord)).toBe('/tasks/task?connection=tc_1&key=ORD-482');
    expect(text('th .gw-text-caption', ord)).toBe('Orders · Bug');
    expect(ord.querySelector('td .gw-badge')!.className).toContain('gw-badge--info');
    expect(text('td .gw-badge', ord)).toBe('In Progress');
    const priority = ord.querySelector('.gw-table__cell--optional [role="img"]')!;
    expect(priority.textContent!.trim()).toBe('');
    expect(priority.getAttribute('tabindex')).toBe('0');
    expect(text('#' + priority.getAttribute('aria-labelledby'), ord)).toBe('High');
    expect(
      ord.querySelector('.gw-table__cell--optional .gw-icon')!.getAttribute('class'),
    ).toContain('gw-fg-danger');
    expect(pay.querySelector('td .gw-badge')!.className).toContain('gw-badge--neutral');
    expect(text('.gw-table__cell--optional [role="tooltip"]', pay)).toBe('No priority');
    // Not started: no default agent for ORD, and no account to choose from, so Start agent opens the start review.
    expect(text('td:nth-child(4)', ord)).toBe('Not started');
    expect(text('.gw-table__cell--actions', ord)).toBe('Start agent on ORD-482');
    expect(href('.gw-table__cell--actions a', ord)).toBe('/tasks/task?connection=tc_1&key=ORD-482');

    // Done in Jira: no run to start, and its key opens nothing here.
    expect(done.querySelector('td .gw-badge')!.className).toContain('gw-badge--success');
    expect(done.querySelector('th a')).toBeNull();
    expect(text('td:nth-child(4)', done)).toBe('No run in GateRook');
    const open = done.querySelector<HTMLElement>('.gw-table__cell--actions .gw-btn')!;
    expect(open.getAttribute('aria-label')).toBe('Open PAY-302 in Jira (opens in your browser)');
    await click(open);
    expect(openTrackerLink).toHaveBeenCalledWith('tc_1', 'https://acme.atlassian.net/browse/PAY-302');
  });

  it('names each assignee avatar and falls back to initials or an unassigned icon', async () => {
    const path = '/api/development/connections/' + JIRA.id + '/avatars/' + 'a'.repeat(64);
    api['issues'].mockResolvedValue(page([
      { ...ORD, assignee: 'Priya Nair', assigneeAvatar: path },
      { ...PAY, assignee: 'Chris Lee', assigneeAvatar: 'https://other.example.test/portrait.png' },
      { ...DONE, assignee: null, assigneeAvatar: path },
    ]));
    const { el, fixture } = await render();
    const avatars = Array.from(el.querySelectorAll('gw-issue-assignee'));
    expect(avatars.map(avatar => {
      const graphic = avatar.querySelector('[role="img"][tabindex="0"]')!;
      const tip = avatar.querySelector('[role="tooltip"]')!;
      expect(graphic.getAttribute('aria-labelledby')).toBe(tip.id);
      return tip.textContent?.trim();
    })).toEqual(['Priya Nair', 'Chris Lee', 'Unassigned']);
    const photo = avatars[0].querySelector('img')!;
    expect(photo.getAttribute('src')).toBe(path);
    photo.dispatchEvent(new Event('error'));
    await settle(fixture);
    expect(avatars[0].querySelector('.gw-avatar')?.textContent?.trim()).toBe('PN');
    expect(avatars[1].querySelector('.gw-avatar')?.textContent?.trim()).toBe('CL');
    expect(avatars[2].querySelector('.gw-avatar svg')).not.toBeNull();
    expect(el.querySelector('gw-issue-assignee img')).toBeNull();
  });

  it('groups tickets by sprint, keeps active work first and shows the creation date', async () => {
    const current = { id: '8', name: 'October delivery', state: 'active', startDate: null, endDate: null } as const;
    const past = { ...current, id: '7', name: 'September delivery', state: 'closed' } as const;
    const future = { ...current, id: '9', name: 'Next delivery', state: 'future' } as const;
    const ordinary = { ...PAY, sprints: [past] };
    api['connections'].mockResolvedValue([JIRA, GITHUB]);
    api['issues'].mockResolvedValue(page([
      ordinary, { ...DONE, sprints: [past] }, WEB, issue('ORD-500', 'Next', { sprints: [future] }),
      { ...ORD, createdAt: '2026-10-01T17:15:00Z', sprints: [past, current] },
    ]));
    const { el, text, click } = await render();
    const groups = Array.from(el.querySelectorAll('#tk-table section'));
    expect(groups.map((group) => text('h3 button', group))).toEqual([
      expect.stringContaining('October delivery'),
      expect.stringContaining('Next delivery'),
      expect.stringContaining('Backlog'),
    ]);
    expect(groups.map((group) => Array.from(group.querySelectorAll('table tbody tr'),
      (row) => text('th[scope="row"] .gw-mono', row))))
      .toEqual([['ORD-482'], ['ORD-500'], ['PAY-311', 'acme/web#412']]);
    for (const group of groups) {
      expect(group.querySelector('table thead th[scope="col"]')?.textContent?.trim()).toBe('Ticket');
    }
    expect(groups[0].querySelector('td time')?.getAttribute('datetime')).toBe('2026-10-01T17:15:00Z');
    const toggle = groups[0].querySelector<HTMLButtonElement>('h3 button')!;
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(groups[0].querySelector('th[scope="row"]')).toBeNull();
    await click(toggle);
    expect(text('th[scope="row"] .gw-mono', groups[0])).toBe('ORD-482');
  });

  it('keeps Released out of working lists and searches released tickets across sprints in one table', async () => {
    const closed = { id: '8', name: 'Past sprint', state: 'closed', startDate: null, endDate: null } as const;
    const released = { ...ORD, status: 'Released', statusCategory: 'done', sprints: [closed] } as const;
    const other = { ...PAY, status: 'RELEASED' };
    api['issues'].mockImplementation(async (q: { scope: string; q?: string }) => q.scope === 'released'
      ? page(q.q ? [released] : [released, other])
      : page([released, other, DONE]));
    const { el, fixture, text, rows, scope, type } = await render();
    for (const working of ['mine', 'all', 'unassigned'] as const) {
      await scope(working);
      expect(rows().map(row => text('th .gw-mono', row))).toEqual([DONE.key]);
      expect(text('#tk-count')).toBe('1 ticket');
    }
    await scope('released');
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: JIRA.id, scope: 'released' });
    expect(text('#tk-issues-t')).toBe('Released tickets , 2 tickets');
    expect(el.querySelector('#tk-table h3')).toBeNull();
    expect(rows().map(row => text('th .gw-mono', row))).toEqual([ORD.key, PAY.key]);
    await type('#tk-q', 'order');
    await new Promise(r => setTimeout(r, 350));
    await settle(fixture);
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: JIRA.id, scope: 'released', q: 'order' });
    expect(text('#tk-count')).toBe('1 found');
  });

  it('can continue past a page containing only hidden tickets', async () => {
    const closed = { id: '8', name: 'Past sprint', state: 'closed', startDate: null, endDate: null } as const;
    api['issues'].mockResolvedValueOnce(page([{ ...DONE, statusCategory: null, sprints: [closed] }, { ...ORD, status: 'Released' }], 'next'))
      .mockResolvedValueOnce(page([PAY]));
    const { click, button, rows, text } = await render();
    expect(rows()).toHaveLength(0);
    expect(text('#tk-count')).toBe('0 tickets');
    expect(text('#tk-none')).toBeNull();
    await click(button('Load more tickets'));
    expect(rows().map(row => text('th .gw-mono', row))).toEqual([PAY.key]);
    expect(text('#tk-count')).toBe('1 ticket');
    expect(text('#tk-issues-t')).toBe('Tickets , 1 tickets');
  });

  it('retries paging through a temporary failure and removes rows when access is revoked', async () => {
    api['cachedIssues'].mockResolvedValueOnce({ items: [], syncedAt: null })
      .mockResolvedValueOnce({ items: [ORD], syncedAt: '2026-10-22T10:00:00Z' });
    api['issues'].mockResolvedValueOnce(page([ORD], 'next'))
      .mockRejectedValueOnce(new ApiError('conflict', 409, { detail: 'Try again later.' }))
      .mockRejectedValueOnce(new ApiError('unprocessable', 422, { detail: 'Sign in again.' }));
    const { click, button, text, rows, lastToast } = await render();
    await click(button('Load more tickets'));
    expect(rows()).toHaveLength(1);
    expect(lastToast()?.body).toBe('Try again later.');
    await click(button('Load more tickets'));
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: JIRA.id, scope: 'mine', cursor: 'next' });
    expect(rows()).toHaveLength(0);
    expect(button('Load more tickets')).toBeUndefined();
    expect(text('[role="alert"]')).toContain('Sign in again.');
  });

  it('drops the old cursor when a paging failure restores a different saved list', async () => {
    api['cachedIssues'].mockResolvedValueOnce({ items: [], syncedAt: null })
      .mockResolvedValueOnce({ items: [PAY], syncedAt: '2026-10-22T10:00:00Z' });
    api['issues'].mockResolvedValueOnce(page([ORD], 'next')).mockRejectedValueOnce(new Error());
    const { click, button, text, rows } = await render();
    await click(button('Load more tickets'));
    expect(rows().map(row => text('th .gw-mono', row))).toEqual([PAY.key]);
    expect(button('Load more tickets')).toBeUndefined();
  });

  it('keeps a confirmed status edit when the refresh that showed the saved row finishes late', async () => {
    const refresh = deferred<IssuePage>();
    const release = { id: '21', label: 'Release', status: 'Released', statusCategory: 'done' } as const;
    api['cachedIssues'].mockResolvedValue({ items: [ORD], syncedAt: '2026-10-22T10:00:00Z' });
    api['issues'].mockReturnValueOnce(refresh.promise).mockResolvedValueOnce(page([PAY]));
    api['issueTransitions'] = vi.fn().mockResolvedValue([release]);
    api['transitionIssue'] = vi.fn().mockResolvedValue(release);
    const { click, text, rows, fixture } = await render();
    await click('gw-issue-status [aria-haspopup="menu"]');
    await click('gw-issue-status [data-value="21"]');
    refresh.resolve(page([ORD]));
    await settle(fixture);
    expect(rows().map(row => text('th .gw-mono', row))).toEqual([PAY.key]);
  });

  it('moves a ticket out of the current view after a confirmed transition, including while paging', async () => {
    const released = { ...ORD, status: 'Released', statusCategory: 'done' } as const;
    const next = deferred<IssuePage>();
    api['issues'].mockResolvedValueOnce(page([ORD], 'next')).mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce(page([released]));
    const release = { id: '21', label: 'Release', status: released.status, statusCategory: 'done' };
    const reopen = { id: '22', label: 'Reopen', status: ORD.status, statusCategory: 'indeterminate' };
    api['issueTransitions'] = vi.fn().mockResolvedValueOnce([release]).mockResolvedValueOnce([reopen]);
    api['transitionIssue'] = vi.fn().mockResolvedValueOnce(release).mockResolvedValueOnce(reopen);
    const { el, fixture, click, button, rows, scope, text } = await render();
    await click(button('Load more tickets'));
    const changeStatus = async (id: string) => {
      await click('gw-issue-status [aria-haspopup="menu"]');
      await click(`gw-issue-status [role="menuitem"][data-value="${id}"]`);
    };
    await changeStatus(release.id);
    next.resolve(page([PAY]));
    await settle(fixture);
    expect(rows().map(row => text('th .gw-mono', row))).toEqual([PAY.key]);
    expect(document.activeElement).toBe(el.querySelector('input[value="mine"]'));
    await scope('released');
    expect(rows().map(row => text('th .gw-mono', row))).toEqual([ORD.key]);
    await changeStatus(reopen.id);
    expect(text('#tk-none .gw-empty__title')).toBe('No released tickets');
    expect(document.activeElement).toBe(el.querySelector('input[value="released"]'));
  });

  it('refreshes Released when a transition started in another view finishes', async () => {
    const release = { id: '21', label: 'Release', status: 'Released', statusCategory: 'done' } as const;
    const accepted = deferred<typeof release>();
    api['issueTransitions'] = vi.fn().mockResolvedValue([release]);
    api['transitionIssue'] = vi.fn().mockReturnValue(accepted.promise);
    api['issues'].mockResolvedValueOnce(page([ORD])).mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page([{ ...ORD, status: release.status, statusCategory: release.statusCategory }]));
    const { fixture, click, rows, scope, text } = await render();
    await click('gw-issue-status [aria-haspopup="menu"]');
    await click('gw-issue-status [data-value="21"]');
    await scope('released');
    expect(text('#tk-none .gw-empty__title')).toBe('No released tickets');
    accepted.resolve(release);
    await settle(fixture);
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: JIRA.id, scope: 'released' });
    expect(rows().map(row => text('th .gw-mono', row))).toEqual([ORD.key]);
  });

  it('keeps sprints with the same ID on two Jira sites independently collapsible', async () => {
    const other = { ...JIRA, id: 'tc_3', name: 'second-site', baseUrl: 'https://second.example.com' };
    const sprint = { id: '12', name: 'October delivery', state: 'active', startDate: null, endDate: null } as const;
    api['connections'].mockResolvedValue([JIRA, other]);
    api['issues'].mockResolvedValue(page([
      { ...ORD, sprints: [sprint] }, { ...PAY, connectionId: other.id, sprints: [sprint] },
    ]));
    const { el, click, text } = await render();
    const groups = el.querySelectorAll('#tk-table section');
    expect(groups).toHaveLength(2);
    await click(groups[0].querySelector<HTMLButtonElement>('h3 button')!);
    expect(groups[0].querySelector('tbody tr')).toBeNull();
    expect(text('tbody th .gw-mono', groups[1])).toBe('PAY-311');
  });

  it('uses the saved Jira order only in the custom-filter list', async () => {
    api['connections'].mockResolvedValue([{ ...JIRA, settings: { issueJql: 'project = ORD ORDER BY priority DESC' } }]);
    const { el, scope, text } = await render();
    expect(text('label:has(input[value="mine"])')).toBe('Custom filter');
    expect(el.querySelector<HTMLSelectElement>('#tk-sort')?.value).toBe('filter');
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: JIRA.id, scope: 'mine', sort: 'filter' });
    await scope('all');
    expect(el.querySelector<HTMLSelectElement>('#tk-sort')?.value).toBe('updated');
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: JIRA.id, scope: 'all' });
  });

  it('starts a fresh sorted search and uses its order on subsequent pages', async () => {
    api['issues'].mockResolvedValue(page([ORD], 'next'));
    const { el, fixture, button } = await render();
    const sort = el.querySelector<HTMLSelectElement>('#tk-sort')!;
    sort.value = 'oldest';
    sort.dispatchEvent(new Event('change'));
    await settle(fixture);
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: 'tc_1', scope: 'mine', sort: 'oldest' });
    button('Load more tickets').click();
    await settle(fixture);
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: 'tc_1', scope: 'mine', sort: 'oldest', cursor: 'next' });
  });

  it('applies the saved sort while refreshing and ignores the previous order arriving late', async () => {
    const initial = deferred<IssuePage>();
    const sorted = deferred<IssuePage>();
    api['cachedIssues'].mockImplementation(async ({ sort }) => ({
      items: sort === 'oldest' ? [PAY, ORD] : [ORD, PAY], syncedAt: '2026-10-22T10:00:00Z',
    }));
    api['issues'].mockReturnValueOnce(initial.promise).mockReturnValueOnce(sorted.promise);
    const { el, fixture, rows, text } = await render();
    const sort = el.querySelector<HTMLSelectElement>('#tk-sort')!;
    sort.value = 'oldest';
    sort.dispatchEvent(new Event('change'));
    await settle(fixture);
    initial.resolve(page([ORD, PAY]));
    await settle(fixture);
    expect(text('#tk-loading')).toBe('Refreshing tickets');
    expect(rows().map(row => text('th .gw-mono', row))).toEqual([PAY.key, ORD.key]);
    sorted.resolve(page([PAY]));
    await settle(fixture);
    expect(rows().map(row => text('th .gw-mono', row))).toEqual([PAY.key]);
  });

  it('lists the agents at work, those that need you first, each with its plan step and the step that moves it on', async () => {
    api['runs'].mockResolvedValue([
      run('ORD-477', { createdAt: '2026-10-22T12:25:00Z', plan: { done: 0, total: 2, current: 'Find the bug' } }),
      run('SUP-1182', { waiting: 'permission', plan: { done: 1, total: 3, current: 'Cancel the order' } }),
      run('PAY-311', { waiting: 'question' }),
      run('ORD-482', { state: 'idle', plan: { done: 5, total: 5, current: null } }),
      run('WEB-90', { state: 'stopped' }),
    ]);
    const { el, text, rows, href } = await render();
    expect(text('.gw-page-header__meta')).toBe(
      '1 ticket system connected Synced 2 min ago Ticket systems 4 runs, 3 need you Agents and accounts',
    );
    expect(text('#tk-runs-t')).toBe('Agents at work , 3 need you');
    const section = el.querySelector('[aria-labelledby="tk-runs-t"]')!;
    expect(text('.gw-section__description', section)).toBe(
      "An agent that asks something stops until you answer. Those come first; the others keep working while you're away.",
    );
    expect(href('.gw-section__actions a', section)).toBe('/activity?q=client:claude-code');
    expect(section.querySelector('ul')!.getAttribute('aria-label')).toBe(
      'Runs, 4, the 3 that need you first',
    );
    // One compact row per run: the key and title, its status, where it is in its plan, who runs it, one action.
    const cards = Array.from(section.querySelectorAll('li')).map((c) => ({
      key: text('h3 a', c),
      link: href('h3 a', c),
      status: text('.gw-toolbar .gw-badge, .gw-toolbar .gw-status', c),
      plan: text('.gw-client-card__main .gw-text-small', c),
      description: text('.gw-client-card__main .gw-text-caption', c),
      action: text('.gw-client-card__actions .gw-btn', c),
      to: href('.gw-client-card__actions .gw-btn', c),
    }));
    expect(cards).toEqual([
      {
        key: 'SUP-1182',
        link: '/tasks/task?connection=tc_1&key=SUP-1182',
        status: 'Waiting for approval',
        plan: 'Step 2 of 3: Cancel the order',
        description: 'Claude Code · Work · here in GateRook · started 2 min ago',
        action: 'Review requests of SUP-1182',
        to: '/tasks/task?connection=tc_1&key=SUP-1182#tk-waiting',
      },
      {
        key: 'PAY-311',
        link: '/tasks/task?connection=tc_1&key=PAY-311',
        status: 'Asked a question',
        plan: 'Making a plan',
        description: 'Claude Code · Work · here in GateRook · started 2 min ago',
        action: 'Answer Claude Code on PAY-311',
        to: '/tasks/task?connection=tc_1&key=PAY-311#tk-reply',
      },
      {
        key: 'ORD-482',
        link: '/tasks/task?connection=tc_1&key=ORD-482',
        status: 'Ready for review',
        plan: 'All 5 steps done',
        description: 'Claude Code · Work · here in GateRook · finished 2 min ago',
        action: 'Review changes of ORD-482',
        to: '/tasks/task?connection=tc_1&key=ORD-482#tk-review',
      },
      {
        key: 'ORD-477',
        link: '/tasks/task?connection=tc_1&key=ORD-477',
        status: 'Working',
        plan: 'Step 1 of 2: Find the bug',
        description: 'Claude Code · Work · here in GateRook · started 2 min ago',
        action: 'Open task ORD-477',
        to: '/tasks/task?connection=tc_1&key=ORD-477',
      },
    ]);

    // The issues with a run say whose it is and what it waits for, and open its task.
    const [ord, pay] = rows();
    expect(text('td:nth-child(4)', ord)).toBe('CC Claude Code · Work Ready for review');
    expect(ord.querySelector('td:nth-child(4) .gw-text-caption > span')!.className).toContain('gw-fg-success');
    expect(text('.gw-table__cell--actions', ord)).toBe('Open ORD-482');
    expect(href('.gw-table__cell--actions a', ord)).toBe('/tasks/task?connection=tc_1&key=ORD-482');
    expect(text('td:nth-child(4)', pay)).toBe('CC Claude Code · Work Asked a question');
    expect(pay.querySelector('td:nth-child(4) .gw-text-caption > span')!.className).toContain('gw-fg-warning');
  });

  it('says which of a task’s runs each row of Agents at work is and opens it, and the issue on the run that needs you', async () => {
    api['runs'].mockResolvedValue([
      run('ORD-482', { id: 'run_a', state: 'idle', createdAt: '2026-10-22T12:00:00Z' }),
      run('ORD-482', { id: 'run_b', createdAt: '2026-10-22T12:10:00Z' }),
      run('ORD-482', { id: 'run_c', state: 'stopped', createdAt: '2026-10-22T12:20:00Z' }),
    ]);
    const { el, text, rows, href } = await render();
    // A stopped run has no row; it still counts among the task's runs.
    const section = el.querySelector('[aria-labelledby="tk-runs-t"]')!;
    expect(Array.from(section.querySelectorAll('li')).map((c) => [text('.gw-client-card__main .gw-text-caption', c), href('h3 a', c)])).toEqual([
      ['Claude Code · Work · here in GateRook · finished 2 min ago · 1 of 3 runs', '/tasks/task?connection=tc_1&key=ORD-482&run=run_a'],
      ['Claude Code · Work · here in GateRook · started 2 min ago · 2 of 3 runs', '/tasks/task?connection=tc_1&key=ORD-482&run=run_b'],
    ]);
    expect(href('.gw-client-card__actions .gw-btn', section)).toBe('/tasks/task?connection=tc_1&key=ORD-482&run=run_a#tk-review');
    // The issue shows the run its page opens with and how many there are, and opens the page as it is.
    const ord = rows().find((r) => text('th .gw-mono', r) === 'ORD-482')!;
    expect(text('td:nth-child(4)', ord)).toBe('CC Claude Code · Work Ready for review · 1 of 3 runs');
    expect(href('.gw-table__cell--actions a', ord)).toBe('/tasks/task?connection=tc_1&key=ORD-482');
  });

  it('starts the project’s default agent from Start agent, and another account from its menu', async () => {
    api['agents'].mockResolvedValue([
      {
        id: 'claude-code',
        name: 'Claude Code',
        state: 'ready',
        methods: [],
        accounts: [
          { ...signedIn, verified: true },
          {
            id: 'ac_2',
            name: 'Personal',
            signIn: 'signedIn',
            signedInAs: 'alex@mail.example',
            verified: true,
            limitedUntil: '2026-10-22T14:00:00Z',
          },
        ],
      },
      {
        id: 'codex',
        name: 'Codex',
        state: 'ready',
        methods: [],
        accounts: [
          { id: 'ac_3', name: 'Work', signIn: 'notSignedIn', verified: true },
          { id: 'ac_4', name: 'Personal', signIn: 'unknown', verified: true },
        ],
      },
    ]);
    api['scopes'].mockResolvedValue([
      { ...ORDERS, defaultAgent: 'claude-code', defaultAccountId: 'ac_1' },
    ]);
    const { el, text, rows, click, scope, href } = await render();
    let [ord] = rows();
    expect(text('td:nth-child(4)', ord)).toBe('Not started Default: Claude Code · Work');
    const group = ord.querySelector('.gw-btn-group')!;
    expect(group.getAttribute('aria-label')).toBe('Start an agent on ORD-482');
    expect(text('a', group)).toBe('Start agent on ORD-482 with Claude Code, account Work');
    expect(href('a', group)).toBe('/tasks/task?connection=tc_1&key=ORD-482');

    await click(ord.querySelector<HTMLElement>('[aria-label="Start ORD-482 with another agent or account"]')!);
    const menu = ord.querySelector<HTMLElement>('.gw-table__cell--actions .gw-menu')!;
    expect(menu.hidden).toBe(false);
    expect(text('.gw-menu__note', menu)).toBe('Start ORD-482 with');
    const items = Array.from(menu.querySelectorAll<HTMLElement>('.gw-menu__item')).map((i) => [
      i.querySelector('.gw-menu__label')!.firstChild!.textContent!.trim(),
      text('.gw-menu__hint', i),
      i.getAttribute('href'),
      i.getAttribute('aria-disabled'),
    ]);
    expect(items).toEqual([
      ['Claude Code · Work', 'Default for Orders', '/tasks/task?connection=tc_1&key=ORD-482', null],
      ['Claude Code · Personal', 'Usage limit, back at 14:28', null, 'true'],
      ['Codex · Work', 'Sign-in needed', null, 'true'],
      [
        'Codex · Personal',
        'Free now',
        '/tasks/task?connection=tc_1&key=ORD-482&agent=codex&account=ac_4',
        null,
      ],
      ['Agents and accounts', null, '/agents', null],
    ]);
    expect(el.querySelectorAll('.gw-menu:not([hidden])')).toHaveLength(1);

    // All issues: Start agent opens the start review with the default; no menu.
    await scope('all');
    [ord] = rows();
    expect(ord.querySelector('.gw-btn-group')).toBeNull();
    expect(text('.gw-table__cell--actions', ord)).toBe('Start agent on ORD-482');
  });

  it('says a Jira project without a folder can’t start yet, and where to choose one', async () => {
    api['scopes'].mockResolvedValue([{ ...ORDERS, folder: null, folderDisplay: null }]);
    const { rows, text, href } = await render();
    const [ord] = rows();
    expect(text('td:nth-child(4)', ord)).toBe("Can't start yet ORD has no folder: choose one");
    expect(href('td:nth-child(4) a', ord)).toBe('/tasks/trackers#tr-settings');
    const start = ord.querySelector<HTMLButtonElement>('.gw-table__cell--actions button')!;
    expect(start.getAttribute('aria-disabled')).toBe('true');
    expect(text('.gw-table__cell--actions', ord)).toBe('Start agent on ORD-482');
    expect(document.getElementById(start.getAttribute('aria-describedby')!)!.textContent).toContain(
      'ORD has no folder',
    );
  });

  it('finds your tickets by key or title on this computer, and Clear filters brings them back', async () => {
    const { el, text, type, rows, button } = await render();
    await type('#tk-q', 'order');
    expect(rows().map((r) => text('th .gw-mono', r))).toEqual(['ORD-482']);
    expect(text('#tk-count')).toBe('1 of 2 tickets');
    await type('#tk-q', 'pay-3');
    expect(rows().map((r) => text('th .gw-mono', r))).toEqual(['PAY-311']);
    expect(api['issues']).toHaveBeenCalledTimes(1);

    await type('#tk-q', 'nothing like it');
    expect(el.querySelector('#tk-table')).toBeNull();
    expect(text('#tk-loading')).toBeNull();
    expect(text('#tk-none .gw-empty__title')).toBe('No tickets match these filters');
    expect(text('#tk-none .gw-empty__text')).toBe(
      'Clear the filters to see more tickets.',
    );
    button('Clear filters').click();
    await new Promise((r) => setTimeout(r));
    expect(el.querySelector<HTMLInputElement>('#tk-q')!.value).toBe('');
    expect(document.activeElement?.id).toBe('tk-q');
  });

  it('searches All tickets in the ticket system and pages on with its cursor', async () => {
    api['issues'].mockImplementation((q: { scope: string; q?: string }) =>
      Promise.resolve(
        q.scope === 'mine'
          ? page([ORD, PAY])
          : q.q
            ? page([PAY])
            : page(
                [
                  ORD,
                  issue('ORD-477', 'Order export times out for big shops', {
                    assignee: 'Priya Nair',
                  }),
                ],
                'c1',
              ),
      ),
    );
    const { el, text, rows, scope, type, button, fixture } = await render();
    await scope('all');
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: 'tc_1', scope: 'all' });
    const q = el.querySelector<HTMLInputElement>('#tk-q')!;
    expect(q.placeholder).toBe('Search all tickets');
    expect(q.getAttribute('aria-label')).toBe('Search all tickets by key, title or text');
    expect(text('#tk-issues-d')).toBe(
      'Tickets for all assignees on acme.atlassian.net. Search finds them by key, title or text.',
    );
    expect(text('#tk-count')).toBe('2 tickets');
    // More to come: the total isn't known.
    expect(text('#tk-issues-t')).toBe('Tickets');
    expect(rows().map((r) => text('gw-issue-assignee [role="tooltip"]', r))).toEqual([ORD.assignee, 'Priya Nair']);

    const next = deferred<IssuePage>();
    api['issues'].mockReturnValueOnce(next.promise);
    button('Load more tickets').click();
    await settle(fixture);
    expect(api['issues']).toHaveBeenCalledWith({ connection: 'tc_1', scope: 'all', cursor: 'c1' });
    expect(button('Load more tickets').getAttribute('aria-busy')).toBe('true');
    expect(text('#tk-loading')).toBeNull();
    next.resolve(page([issue('SUP-1179', 'Customer can’t download the invoice PDF', { assignee: null })]));
    await settle(fixture);
    expect(rows().map((r) => text('th .gw-mono', r))).toEqual(['ORD-482', 'ORD-477', 'SUP-1179']);
    expect(text('gw-issue-assignee [role="tooltip"]', rows()[2])).toBe('Unassigned');
    expect(button('Load more tickets')).toBeUndefined();
    expect(text('#tk-issues-t')).toBe('Tickets , 3 tickets');

    await type('#tk-q', 'refund');
    await new Promise((r) => setTimeout(r, 350));
    await settle(fixture);
    expect(api['issues']).toHaveBeenLastCalledWith({
      connection: 'tc_1',
      scope: 'all',
      q: 'refund',
    });
    expect(rows().map((r) => text('th .gw-mono', r))).toEqual(['PAY-311']);
    expect(text('#tk-count')).toBe('1 found');
  });

  it('lists the unassigned tickets with their own cursor, and searches them in the ticket system', async () => {
    api['issues'].mockImplementation((q: { scope: string; cursor?: string }) =>
      Promise.resolve(
        q.scope === 'all'
          ? page([ORD], 'all-1')
          : q.scope === 'unassigned'
            ? page([issue('SUP-1179', 'Customer can’t download the invoice PDF', { assignee: null, projectName: 'Support', type: 'Task' })], q.cursor ? null : 'un-1')
            : page([ORD, PAY]),
      ),
    );
    const { el, text, rows, scope, type, button, fixture } = await render();
    await scope('all');
    await scope('unassigned');
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: 'tc_1', scope: 'unassigned' });
    expect(text('#tk-issues-d')).toBe(
      'Tickets assigned to nobody on acme.atlassian.net. Search finds them by key, title or text.',
    );
    expect(el.querySelector<HTMLInputElement>('#tk-q')!.placeholder).toBe('Search unassigned tickets');
    expect(rows().map((r) => text('th .gw-text-caption', r))).toEqual(['Support · Task']);

    button('Load more tickets').click();
    await settle(fixture);
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: 'tc_1', scope: 'unassigned', cursor: 'un-1' });

    await type('#tk-q', 'invoice');
    await new Promise((r) => setTimeout(r, 350));
    await settle(fixture);
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: 'tc_1', scope: 'unassigned', q: 'invoice' });
  });

  it('with more than one ticket system, marks each ticket with its ticket system and offers a Ticket system filter', async () => {
    api['connections'].mockResolvedValue([JIRA, GITHUB]);
    api['issues'].mockImplementation((q: { connection?: string }) =>
      Promise.resolve(
        q.connection === 'tc_2'
          ? page([WEB])
          : page([ORD, { ...WEB, status: 'Closed', statusCategory: 'done' }], null, ['github-com']),
      ),
    );
    const { el, text, rows, fixture } = await render();
    const sections = el.querySelectorAll('#tk-table section');
    expect(sections).toHaveLength(1);
    expect(text('h3 button', sections[0])).toContain('Backlog');
    expect(rows().map((r) => text('th .gw-mono', r))).toEqual(['ORD-482', 'acme/web#412']);
    expect(api['issues']).toHaveBeenCalledWith({ scope: 'mine' });
    expect(text('.gw-page-header__meta')).toContain('2 ticket systems connected');
    expect(text('#tk-issues-d')).toBe(
      'Yours: open and assigned to you on acme.atlassian.net and github.com.',
    );
    const chips = rows().map((r) => r.querySelector('th .gw-badge--outline')!);
    expect(chips.map((c) => [c.textContent!.trim(), c.getAttribute('title')])).toEqual([
      ['Jira', 'acme.atlassian.net'],
      ['GitHub', 'github.com'],
    ]);
    expect(
      rows()[1].querySelector('.gw-table__cell--actions .gw-btn')!.getAttribute('aria-label'),
    ).toBe('Open acme/web#412 on GitHub (opens in your browser)');
    expect(text('#tk-failed')).toContain('github.com didn’t answer');

    const select = el.querySelector<HTMLSelectElement>('#tk-conn')!;
    expect(Array.from(select.options).map((o) => o.textContent!.trim())).toEqual([
      'All ticket systems',
      'Jira · acme.atlassian.net',
      'GitHub · github.com',
    ]);
    select.value = 'tc_2';
    select.dispatchEvent(new Event('change'));
    await settle(fixture);
    expect(api['issues']).toHaveBeenLastCalledWith({ connection: 'tc_2', scope: 'mine' });
    expect(rows().map((r) => text('th .gw-mono', r))).toEqual(['acme/web#412']);
    expect(text('#tk-issues-d')).toBe(
      'Yours: open and assigned to you on github.com.',
    );
    expect(el.querySelector('#tk-failed')).toBeNull();
  });

  it('says why the tickets didn’t load, and tries again', async () => {
    api['issues'].mockRejectedValueOnce(
      new ApiError('server', 502, {
        title: 'Jira didn’t answer',
        detail: 'acme.atlassian.net timed out.',
      }),
    );
    const { el, text, button, rows, fixture } = await render();
    expect(text('[role="alert"] .gw-alert__title')).toBe('The tickets didn’t load');
    expect(text('[role="alert"] .gw-alert__body')).toBe('acme.atlassian.net timed out.');
    expect(text('#tk-loading')).toBeNull();
    const recovered = deferred<IssuePage>();
    api['issues'].mockReturnValueOnce(recovered.promise);
    button('Try again').click();
    await settle(fixture);
    expect(text('#tk-loading[role="status"]')).toBe('Loading tickets');
    expect(el.querySelector('[role="alert"]')).toBeNull();
    recovered.resolve(page([ORD, PAY]));
    await settle(fixture);
    expect(api['issues']).toHaveBeenCalledTimes(2);
    expect(text('#tk-loading')).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it('Sync now reads the ticket systems again and says what came', async () => {
    const { button, lastToast, fixture, text, rows } = await render();
    const connections = deferred<TrackerConnection[]>();
    const issues = deferred<IssuePage>();
    api['connections'].mockReturnValueOnce(connections.promise);
    api['issues'].mockReturnValueOnce(issues.promise);
    button('Sync now').click();
    await settle(fixture);
    expect(text('#tk-loading[role="status"]')).toBe('Refreshing tickets');
    connections.resolve([JIRA]);
    await settle(fixture);
    expect(text('#tk-loading[role="status"]')).toBe('Refreshing tickets');
    expect(rows().map((r) => text('th .gw-mono', r))).toEqual(['ORD-482', 'PAY-311']);
    issues.resolve(page([ORD, PAY]));
    await settle(fixture);
    expect(text('#tk-loading')).toBeNull();
    expect(api['connections']).toHaveBeenCalledTimes(2);
    expect(api['issues']).toHaveBeenCalledTimes(2);
    expect(lastToast()).toMatchObject({
      tone: 'success',
      title: 'Ticket systems synced',
      body: '2 tickets from acme.atlassian.net, nothing new since 14:28.',
    });
  });

  it('says when you have no open tickets, and points to All tickets', async () => {
    api['issues'].mockResolvedValue(page([]));
    const { text } = await render();
    expect(text('#tk-none .gw-empty__title')).toBe('No open tickets assigned to you');
    expect(text('#tk-loading')).toBeNull();
    expect(text('#tk-count')).toBe('0 tickets');
  });
});

describe('Tasks: New ticket', () => {
  // Load the deferred editor bundle before timing the form interactions.
  beforeAll(() => import('./issue-description'), 60_000);

  it('opens from its button, and a created ticket reads the list again', async () => {
    const { el, fixture, button } = await render();
    const open = button('New ticket');
    expect(open.getAttribute('aria-describedby')).toBe('tk-new-tip');
    expect(el.querySelector('#tk-new-tip')!.textContent).toBe('Also from anywhere: New ticket in the command palette.');
    open.click();
    await settle(fixture);
    const dialog = el.querySelector<HTMLDialogElement>('#tk-new')!;
    expect(dialog.open).toBe(true);
    const title = dialog.querySelector<HTMLInputElement>('#tk-new-title')!;
    title.value = 'Refund stays pending';
    title.dispatchEvent(new Event('input'));
    await settle(fixture);
    dialog.querySelector<HTMLButtonElement>('#tk-new-create')!.click();
    await settle(fixture);
    expect(api['createIssue']).toHaveBeenCalled();
    expect(dialog.open).toBe(false);
    expect(api['issues']).toHaveBeenCalledTimes(2);
  });

  it('enters the title in the dialog for the selected tracker and returns focus to New ticket', async () => {
    api['connections'].mockResolvedValue([JIRA, GITHUB]);
    api['scopes'].mockImplementation(async (id: string) =>
      id === GITHUB.id ? [{ ...ORDERS, key: 'acme/web', name: 'acme/web' }] : [ORDERS]);
    const { el, fixture, button, click, type } = await render();
    const tracker = el.querySelector<HTMLSelectElement>('#tk-conn')!;
    tracker.value = GITHUB.id;
    tracker.dispatchEvent(new Event('change'));
    await settle(fixture);

    const opener = button('New ticket');
    expect(opener.closest('header')!.querySelector('input')).toBeNull();
    await click(opener);
    const dialog = el.querySelector<HTMLDialogElement>('#tk-new')!;
    const title = dialog.querySelector<HTMLInputElement>('#tk-new-title')!;
    expect(title.value).toBe('');
    expect(document.activeElement).toBe(title);
    expect(dialog.querySelector<HTMLSelectElement>('#tk-new-destination')!.selectedOptions[0].textContent)
      .toContain('acme/web');
    await type('#tk-new-title', 'Improve invoice search');
    await click('#tk-new-create');
    expect(api['createIssue']).toHaveBeenCalledWith(expect.objectContaining({
      summary: 'Improve invoice search', connection: GITHUB.id, scope: 'acme/web',
    }));
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('?dialog=new-issue opens it, on GitHub with &where=github, and clears the address', async () => {
    api['connections'].mockResolvedValue([JIRA, GITHUB]);
    const { el } = await render({ dialog: 'new-issue', where: 'github' });
    expect(el.querySelector<HTMLDialogElement>('#tk-new')!.open).toBe(true);
    expect(api['scopes']).toHaveBeenCalledWith('tc_2');
    expect(navigate).toHaveBeenCalledWith([], {
      queryParams: { dialog: null, where: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });
});
