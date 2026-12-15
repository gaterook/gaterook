import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import { ConnectionList, ConnectionRow } from '../../core/api/connections.api';
import { DevelopmentApi, Issue, IssuePage, Run, TrackerConnection, TrackerScope } from '../../core/api/development.api';
import { DesktopBridge, PastedAgentFile } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { ApprovalsStore } from '../../core/stores/approvals.store';
import { ConnectionsStore } from '../../core/stores/connections.store';
import { DevelopmentStore } from '../../core/stores/development.store';
import { EndpointsStore } from '../../core/stores/endpoints.store';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { kitRows, row } from '../connections/connections.fixtures';
import { endpoint, kitEndpoints } from '../endpoints/endpoints.fixtures';
import { AGENTS, JIRA, run } from '../task/task.fixtures';
import { TaskDraftStore } from '../task/task-draft.store';
import { DESTINATION_STORAGE_KEY, OverviewPage, taskLists } from './overview.page';

const issue = (key: string, title: string, more: Partial<Issue> = {}): Issue => ({
  connectionId: 'tc_1',
  key,
  title,
  status: 'To Do',
  priority: 'High',
  assignee: 'Alex Morgan',
  url: `https://acme.atlassian.net/browse/${key}`,
  updatedAt: '2026-10-22T12:00:00Z',
  projectKey: key.split('-')[0],
  type: 'Bug',
  ...more,
});

const PAY: TrackerScope = {
  key: 'PAY',
  name: 'Payments',
  folders: [],
  folder: '/code/payments-api',
  baseBranch: 'main',
  defaultAgent: 'claude-code',
  defaultAccountId: 'ac_cc_2',
  version: 1,
};
const ORD: TrackerScope = { ...PAY, key: 'ORD', name: 'Orders', defaultAgent: null, defaultAccountId: null };

const RUNS: readonly Run[] = [
  run({ id: 'r1', key: 'SUP-1182', title: 'Cancel duplicate order', waiting: 'permission' }),
  run({ id: 'r2', key: 'PAY-318', title: 'Refund rounding' }),
  run({ id: 'r3', key: 'ORD-470', title: 'Paginate the orders API', state: 'stopped', endedAt: '2026-10-21T15:12:00Z' }),
  run({ id: 'r4', key: 'WEB-90', title: 'Stopped halfway', state: 'stopped', endedAt: '2026-10-20T10:00:00Z' }),
  run({ id: 'r5', key: 'OLD-5', title: 'Thrown away', state: 'discarded', endedAt: '2026-10-19T10:00:00Z' }),
];

function paste(box: HTMLTextAreaElement, ...files: File[]): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files } });
  box.dispatchEvent(event);
  return event;
}

describe('taskLists', () => {
  const keys = (rows: readonly { key: string }[]) => rows.map((r) => r.key);

  it('puts every task in one list by whose turn it is', () => {
    const lists = taskLists(
      RUNS,
      [issue('NEW-6', 'Not started'), issue('PAY-318', 'Refund rounding'), issue('DONE-7', 'Closed', { status: 'Done', statusCategory: 'done' }),
        issue('ORD-470', 'Paginate the orders API', { status: 'Released', statusCategory: 'done' })],
      AGENTS,
    );
    expect(keys(lists.you)).toEqual(['SUP-1182']);
    expect(keys(lists.work)).toEqual(['PAY-318']);
    expect(keys(lists.done)).toEqual(['ORD-470', 'DONE-7']);
    // A run that ended without a hand-off leaves its task to do; a discarded one leaves nothing.
    expect(keys(lists.todo)).toEqual(['WEB-90', 'NEW-6']);
  });

  it('lets an issue’s latest run decide', () => {
    const lists = taskLists(
      [
        run({ id: 'old', key: 'PAY-1', state: 'stopped', createdAt: '2026-10-20T09:00:00Z', endedAt: '2026-10-20T10:00:00Z' }),
        run({ id: 'new', key: 'PAY-1', state: 'working', createdAt: '2026-10-22T09:00:00Z' }),
      ],
      [],
      null,
    );
    expect(keys(lists.work)).toEqual(['PAY-1']);
    expect(lists.done).toEqual([]);
  });

  it('leaves an open task’s finished work to its ticket and shows another of its runs that still works', () => {
    const lists = taskLists(
      [
        run({ id: 'review', key: 'GR-66', state: 'ready', plan: { done: 4, total: 4, current: null } }),
        run({ id: 'reply', key: 'GR-24', state: 'ready', plan: { done: 4, total: 5, current: 'Confirm the commit message' } }),
        run({ id: 'finished', key: 'GR-65', state: 'idle', createdAt: '2026-10-22T09:00:00Z' }),
        run({ id: 'second', key: 'GR-65', state: 'working', createdAt: '2026-10-22T10:00:00Z' }),
        run({ id: 'ended', key: 'GR-64', state: 'idle', createdAt: '2026-10-22T09:00:00Z' }),
        run({ id: 'stopped', key: 'GR-64', state: 'stopped', createdAt: '2026-10-22T10:00:00Z', endedAt: '2026-10-22T10:30:00Z' }),
      ],
      // GR-66 is yours and open: its finished work still keeps it off To do.
      [issue('GR-66', 'Make Jira title editable', { status: 'In Progress' })],
      AGENTS,
    );
    expect(keys(lists.you)).toEqual(['GR-24']);
    expect(lists.you[0].run!.status.label).toBe('Waiting for your reply');
    expect(keys(lists.work)).toEqual(['GR-65']);
    // Its page would open with the finished run, so the row opens the run it shows.
    expect(lists.work[0].link).toEqual({ connection: 'tc_1', key: 'GR-65', run: 'second' });
    // A stopped run beside finished work doesn't make the task one to do.
    expect(keys(lists.todo)).toEqual([]);
    expect(keys(lists.done)).toEqual([]);
  });

  it('shows a done task’s finished work under Done without asking for a review', () => {
    const lists = taskLists(
      [run({ key: 'GR-7', state: 'ready', plan: { done: 3, total: 3, current: null }, endedAt: '2026-10-22T13:00:00Z' })],
      [issue('GR-7', 'Startup copy', { status: 'Done', statusCategory: 'done' })],
      AGENTS,
    );
    expect(keys(lists.done)).toEqual(['GR-7']);
    expect(lists.done[0].showsState).toBe(false);
    expect(lists.done[0].run!.action).toBeNull();
    expect(lists.done[0].link).toEqual({ connection: 'tc_1', key: 'GR-7' });
  });

  it('keeps solved waits out of the queues without hiding another run or changing a ticket to Done', () => {
    const solved = run({ state: 'ready', replySolved: true, plan: { done: 1, total: 2, current: 'Confirm' } });
    const lists = taskLists([
      solved,
      { ...solved, key: 'OPEN-2', id: 'solved' },
      { ...solved, key: 'DONE-3', id: 'closed' },
      run({ key: 'OPEN-2', id: 'other', waiting: 'question' }),
    ], [issue(solved.key, 'Still open'), issue('DONE-3', 'Delivered', { statusCategory: 'done' })], AGENTS);
    expect(lists.you.map(row => row.run?.run.id)).toEqual(['other']);
    expect(lists.work).toEqual([]);
    expect(lists.todo).toEqual([]);
    expect(keys(lists.done)).toEqual(['DONE-3']);
    expect(lists.done[0].run?.action).toBeNull();
  });
});

describe('Overview', () => {
  let api: Record<'scopes' | 'cachedIssues' | 'issues' | 'issue' | 'createMeta' | 'createIssue', ReturnType<typeof vi.fn>>;

  beforeAll(() => import('../tasks/issue-description'), 60_000);
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    document.body.replaceChildren();
    TestBed.resetTestingModule();
  });

  async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await fixture.whenStable();
      await new Promise((r) => setTimeout(r));
    }
    fixture.detectChanges();
    await fixture.whenStable();
  }

  async function render(
    world: {
      trackers?: readonly TrackerConnection[];
      scopes?: (id: string) => Promise<readonly TrackerScope[]>;
      runs?: readonly Run[] | null;
      runsError?: Error;
      issues?: readonly Issue[];
      readIssues?: DevelopmentApi['issues'];
      /** One issue read on its own. By default the read fails, and a run alone decides where its task goes. */
      readIssue?: DevelopmentApi['issue'];
      cachedIssues?: readonly Issue[];
      pending?: number;
      connections?: ConnectionRow[] | null;
    } = {},
  ) {
    api = {
      scopes: vi.fn(world.scopes ?? (async () => [PAY, ORD])),
      cachedIssues: vi.fn(async () => ({ items: world.cachedIssues ?? [], syncedAt: world.cachedIssues ? '2026-10-21T12:00:00Z' : null })),
      issues: vi.fn(world.readIssues ?? (async (query: { scope: string }) => ({
        items: query.scope === 'all' ? [...(world.issues ?? []), issue('ORD-470', 'Paginate the orders API', { status: 'Done', statusCategory: 'done' })]
          : world.issues ?? [issue('ORD-485', 'Cancelled orders still reserve stock')],
        next: null, failed: [],
      }))),
      issue: vi.fn(world.readIssue ?? (async () => { throw new ApiError('server', 503, { detail: 'Not read in this test.' }); })),
      createMeta: vi.fn(async () => ({ scope: 'PAY', types: [{ id: '10001', name: 'Task', fields: [] }], assignees: [], sprints: [] })),
      createIssue: vi.fn(async () => ({ ref: { connectionId: 'tc_1', key: 'PAY-319' }, url: '', masked: 0, warnings: [] })),
    };
    const desktop = {
      agentFilesPickerAvailable: true,
      agentFilePasteAvailable: true,
      chooseAgentFiles: vi.fn<DesktopBridge['chooseAgentFiles']>().mockResolvedValue(null),
      pasteAgentFiles: vi.fn<DesktopBridge['pasteAgentFiles']>().mockResolvedValue([]),
    };
    const items = world.connections ?? kitRows();
    const connections = signal<ConnectionList | null>(world.connections === null ? null : {
      items, total: items.length, facets: { health: {}, env: {}, type: {} },
    });
    const connectionError = signal<Error | null>(null);
    const endpoints = signal(kitEndpoints());
    TestBed.configureTestingModule({
      providers: [
        provideKitIcons(),
        provideRouter([]),
        { provide: DevelopmentApi, useValue: api },
        { provide: DesktopBridge, useValue: desktop },
        {
          provide: DevelopmentStore,
          useValue: {
            connections: signal(world.trackers ?? [JIRA]),
            kinds: signal([{ kind: 'jira', capabilities: { priority: true, attachments: true } }]),
            trackersError: signal(null),
            runs: signal(world.runs === undefined ? RUNS : world.runs),
            runsError: signal(world.runsError ?? null),
            agents: signal(AGENTS),
            load: async () => undefined,
            loadRuns: async () => undefined,
            refreshRuns: vi.fn(async () => undefined),
          },
        },
        { provide: ApprovalsStore, useValue: { pendingCount: signal(world.pending ?? 3) } },
        {
          provide: ConnectionsStore,
          useValue: {
            list: connections,
            error: connectionError,
            loading: signal(false),
            load: vi.fn(async () => undefined),
          },
        },
        { provide: EndpointsStore, useValue: { list: endpoints, load: async () => undefined } },
        {
          provide: TimeService,
          useValue: { iso: (s: string) => s, absolute: (s: string) => s, relative: () => '6 min ago', clock: () => '16:00', minute: () => 0,
            now: () => Date.now() },
        },
        { provide: ToastService, useValue: { show: vi.fn() } },
      ],
    });
    const fixture = TestBed.createComponent(OverviewPage);
    const el = fixture.nativeElement as HTMLElement;
    document.body.appendChild(el);
    await settle(fixture);
    const text = (sel: string) => el.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
    const counts = () => [...el.querySelectorAll('.gw-tabs__count')].map((c) => c.firstChild!.textContent!.trim());
    const click = async (target: Element | null) => {
      (target as HTMLElement).click();
      await settle(fixture);
    };
    const type = async (sel: string, value: string) => {
      const input = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel)!;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await settle(fixture);
    };
    const rows = (tab: string) => [...el.querySelectorAll(`#ov-${tab} li h3 a`)].map((a) => a.textContent!.trim());
    return { fixture, el, text, counts, click, type, rows, desktop, connections, connectionError, endpoints };
  }

  it('shows the box, the waiting approvals, the tasks by whose turn it is and the connections row', async () => {
    const { el, text, counts, rows } = await render();
    expect(text('h1')).toBe('What needs doing?');
    expect(el.querySelectorAll('h1').length).toBe(1);
    expect(text('#ov-approvals .gw-alert__title')).toBe('3 requests need your approval');
    expect(el.querySelector('#ov-approvals a')!.getAttribute('href')).toBe('/approvals');
    expect(counts()).toEqual(['1', '2', '1', '1']);
    expect(rows('you')).toEqual(['SUP-1182']);
    expect(text('#ov-you .gw-badge')).toBe('Waiting for approval');
    expect(el.querySelector('#ov-you .gw-client-card__actions a')!.getAttribute('href')).toBe('/tasks/task?connection=tc_1&key=SUP-1182#tk-waiting');
    expect(el.querySelector('#ov-todo li:last-child .gw-client-card__actions a')!.textContent).toContain('Start agent');
    expect(el.querySelector<HTMLElement>('#ov-todo')!.hidden).toBe(true);
    expect(text('.gw-stage #ov-connections h2')).toBe('12 connections');
    expect(text('#ov-connections')).toContain('3 endpoints');
    expect(text('#ov-connections header')).toContain('1 unreachable');
    expect(el.querySelector('#ov-connections h2 a')?.getAttribute('href')).toBe('/connections/map');
    expect(el.querySelector('#ov-connections a[href="/connections/new"]')).not.toBeNull();
    // The search field waits for "/": nothing takes focus when the page opens.
    expect(document.activeElement).toBe(document.body);
    expect(el.querySelector('#ov-find')!.getAttribute('aria-keyshortcuts')).toBe('/');
  });

  it('pairs each connection name with its mark and current status, including types without a logo', async () => {
    const { el, fixture, connections, text, click } = await render({ connections: [
      row('orders-db'), row('replica-db', { enabled: false }),
      row('audit-log', { type: 'logs', variant: 'loki', typeName: 'Loki' }),
      row('custom', { type: 'custom-plugin', typeName: 'Custom plugin', setupRequired: true }),
    ] });
    const list = el.querySelector('.gw-stage ul[aria-label="Connection statuses"]');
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

  it('distinguishes an empty connection list from one still loading while composing a task', async () => {
    const { el, text, fixture, connections } = await render({ connections: null });
    expect(text('.gw-stage #ov-connections')).toContain('Loading connections');
    connections.set({ items: [], total: 0, facets: { health: {}, env: {}, type: {} } });
    await settle(fixture);
    expect(text('#ov-connections')).toContain('No connections yet');
    expect(el.querySelector('#ov-connections button[aria-expanded]')).toBeNull();
    expect(el.querySelector('#ov-new-text')).not.toBeNull();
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

  it('reserves the submit button’s width when a long prompt fills the composer row', async () => {
    const { el, type } = await render();
    const submit = el.querySelector<HTMLButtonElement>('#ov-new button[type="submit"]')!;
    await type('#ov-new-text', 'a'.repeat(8000));
    expect(submit.getAttribute('aria-disabled')).toBeNull();
    expect(getComputedStyle(submit).flexShrink).toBe('0');
  });

  it('uses the tracker status to identify completed tasks independently of the conversation', async () => {
    const { rows, text } = await render({
      runs: [run({ key: 'PAY-311', state: 'working' })],
      issues: [issue('PAY-311', 'Refunds', { status: 'Deployed', statusCategory: 'done' })],
    });
    expect(rows('done')).toEqual(['PAY-311']);
    expect(text('#ov-done li .gw-text-caption')).toContain('Deployed');
    expect(rows('work')).toEqual([]);
  });

  it.each(['mine', 'all'] as const)('waits for both issue lists when %s arrives last', async (last) => {
    const closed = issue('PAY-311', 'Refunds', { status: 'Deployed', statusCategory: 'done' });
    const assigned = issue('PAY-312', 'Review the next refund');
    let finish!: () => void;
    const { el, fixture, counts, rows } = await render({
      runs: [run({ key: closed.key, state: 'idle' })],
      cachedIssues: [issue(closed.key, closed.title)],
      readIssues: async ({ scope }) => {
        if (scope === last) await new Promise<void>(resolve => { finish = resolve; });
        return { items: scope === 'all' ? [closed] : [assigned], next: null, failed: [] };
      },
    });
    expect(counts()).toEqual([]);
    expect(el.querySelector('#ov-you')).toBeNull();
    expect(el.querySelector('.gw-status--checking')).not.toBeNull();
    finish();
    await settle(fixture);
    expect(counts()).toEqual(['0', '1', '0', '1']);
    expect(rows('done')).toEqual([closed.key]);
    expect(rows('todo')).toEqual([assigned.key]);
  });

  it('reads the issue of work that neither list has before it shows the first lists', async () => {
    const finished = run({ key: 'GR-24', title: 'Fix the login', state: 'ready', endedAt: '2026-10-22T10:00:00Z' });
    let answer!: (value: Issue) => void;
    const { el, fixture, rows, counts, text } = await render({ runs: [finished], readIssue: () => new Promise(resolve => { answer = resolve; }) });
    expect(api.issue).toHaveBeenCalledExactlyOnceWith('tc_1', 'GR-24');
    expect(el.querySelector('.gw-status--checking')).not.toBeNull();
    expect(counts()).toEqual([]);
    answer(issue('GR-24', 'Fix the login', { status: 'Done', statusCategory: 'done' }));
    await settle(fixture);
    // A done issue's finished work waits for nobody, as Tasks says: its row names no review and only opens the task.
    expect(rows('you')).toEqual([]);
    expect(rows('done')).toEqual(['GR-24']);
    expect(counts()).toEqual(['0', '1', '0', '1']);
    expect(el.querySelector('#ov-done .gw-toolbar .gw-badge, #ov-done .gw-toolbar .gw-status')).toBeNull();
    expect(el.querySelector('#ov-done')!.textContent).not.toContain('Ready for review');
    expect(text('#ov-done .gw-client-card__main p')).toBe('Done · Claude Code · Personal · finished 6 min ago');
    expect(text('#ov-done .gw-client-card__actions a')).toBe('Open task GR-24');
    expect(el.querySelector('#ov-done .gw-client-card__actions a')!.getAttribute('href')).toBe('/tasks/task?connection=tc_1&key=GR-24');
  });

  it('shows the last task lists and projects at once when Overview opens again and refreshes them in the background', async () => {
    const { fixture } = await render();
    expect(api.issues).toHaveBeenCalledTimes(2);
    expect(api.scopes).toHaveBeenCalledTimes(1);
    fixture.destroy();
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    api.issues.mockImplementation(async ({ scope }: { scope: string }) => {
      await gate;
      return { items: scope === 'all' ? [] : [issue('ORD-485', 'Cancelled orders still reserve stock'), issue('ORD-486', 'Recount the stock')],
        next: null, failed: [] };
    });
    const later = Date.now() + 60_000;
    (TestBed.inject(TimeService) as unknown as { now: () => number }).now = () => later;
    const again = TestBed.createComponent(OverviewPage);
    const el = again.nativeElement as HTMLElement;
    document.body.appendChild(el);
    await settle(again);
    const counts = () => [...el.querySelectorAll('.gw-tabs__count')].map((c) => c.firstChild!.textContent!.trim());
    expect(el.querySelector('.gw-status--checking')).toBeNull();
    expect(counts()).toEqual(['1', '2', '1', '1']);
    expect(el.querySelector('#ov-project-label')?.textContent?.trim()).toBe('PAY · Payments');
    expect(api.scopes).toHaveBeenCalledTimes(1);
    expect(api.issues).toHaveBeenCalledTimes(4);
    open();
    await settle(again);
    // ORD-470 left the recent issues: its stopped run alone leaves it to do.
    expect(counts()).toEqual(['1', '4', '1', '0']);
  });

  it('guesses no drafting account while the projects that name the default are read', async () => {
    let finish!: (projects: readonly TrackerScope[]) => void;
    const { el, text, fixture } = await render({ scopes: () => new Promise(resolve => { finish = resolve; }) });
    expect(text('#ov-project-label')).toBe('Reading projects…');
    expect(el.querySelector('[aria-controls="ov-new-agent"]')).toBeNull();
    expect(text('#ov-new')).not.toContain('Connect a Codex or Claude Code account');
    finish([PAY, ORD]);
    await settle(fixture);
    expect(text('#ov-new .gw-composer__options')).toContain('Claude Code · Personal');
  });

  it('keeps tasks from reachable trackers and offers a retry for an incomplete first response', async () => {
    const closed = issue('PAY-311', 'Refunds', { status: 'Deployed', statusCategory: 'done' });
    const second = { ...JIRA, id: 'tc_2', name: 'other-tracker' };
    const assigned = issue('ORD-1', 'A task from the other tracker', { connectionId: second.id });
    const { el, click, counts, rows } = await render({
      trackers: [JIRA, second],
      runs: [run({ key: closed.key, state: 'idle' })],
      readIssues: async ({ scope }) => ({ items: [assigned], next: null, failed: scope === 'all' ? [JIRA.name] : [] }),
    });
    expect(counts()).toEqual([]);
    expect(rows('you')).toEqual([]);
    expect(rows('todo')).toEqual([assigned.key]);
    expect(el.querySelector('#ov-you .gw-empty__title')).toBeNull();
    const retry = el.querySelector('#ov-issues-error button');
    expect(retry).not.toBeNull();
    api.issues.mockImplementation(async ({ scope }) => ({ items: scope === 'all' ? [closed] : [assigned], next: null, failed: [] }));
    await click(retry);
    expect(el.querySelector('#ov-issues-error')).toBeNull();
    expect(rows('done')).toEqual([closed.key]);
  });

  it('keeps the previous task lists through a failed status refresh and applies the retry together', async () => {
    const reply = run({ key: 'ORD-470', state: 'idle', plan: { done: 1, total: 2, current: 'Page the orders API' } });
    const { el, fixture, rows, click } = await render({ runs: [reply] });
    expect(rows('done')).toEqual(['ORD-470']);
    const assigned = issue('PAY-312', 'Review the next refund');
    let fail!: (reason: Error) => void;
    api.issues.mockImplementation(({ scope }) => scope === 'all'
      ? new Promise<IssuePage>((_, reject) => { fail = reject; })
      : Promise.resolve({ items: [assigned], next: null, failed: [] }));
    TestBed.inject(EventStream).emit('development.issue-status', { connectionId: 'tc_1', key: 'ORD-470' });
    await settle(fixture);
    expect(rows('done')).toEqual(['ORD-470']);
    expect(rows('todo')).toEqual(['ORD-485']);

    fail(new Error('Tracker unavailable'));
    await settle(fixture);
    expect(rows('you')).toEqual([]);
    expect(rows('done')).toEqual(['ORD-470']);
    expect(rows('todo')).toEqual(['ORD-485']);
    const retry = el.querySelector('#ov-issues-error button');
    expect(retry).not.toBeNull();

    api.issues.mockImplementation(async ({ scope }) => ({
      items: scope === 'all' ? [issue('ORD-470', 'Reopened')] : [assigned], next: null, failed: [],
    }));
    await click(retry);
    expect(el.querySelector('#ov-issues-error')).toBeNull();
    expect(rows('done')).toEqual([]);
    expect(rows('you')).toEqual(['ORD-470']);
    expect(rows('todo')).toEqual([assigned.key]);
  });

  it.each(['tracker replacement', 'access denial'])('discards the previous list and any late response after %s', async reason => {
    const previous = issue('PAY-311', 'Previous task');
    const { el, fixture, rows } = await render({ runs: [], issues: [previous] });
    expect(rows('todo')).toEqual([previous.key]);
    const page = { items: [previous], next: null, failed: [] };
    let finish!: (value: IssuePage) => void;
    api.issues.mockImplementation(({ scope }) => scope === 'all'
      ? new Promise<IssuePage>(resolve => { finish = resolve; }) : Promise.resolve(page));
    const refresh = () => TestBed.inject(EventStream).emit('development.issue-status', { connectionId: JIRA.id, key: previous.key });
    refresh();
    await settle(fixture);
    if (reason === 'tracker replacement') {
      api.issues.mockRejectedValue(new Error('Tracker unavailable'));
      TestBed.inject(DevelopmentStore).connections.set([{ ...JIRA, id: 'tc_2' }]);
    } else {
      api.issues.mockRejectedValue(new ApiError('bad-request', 403, { title: 'Forbidden' }));
      refresh();
    }
    await settle(fixture);
    expect(el.querySelector('#ov-todo')).toBeNull();
    finish(page);
    await settle(fixture);
    expect(el.querySelector('#ov-todo')).toBeNull();
    expect(el.querySelector('#ov-issues-error button')).not.toBeNull();
  });

  it('drops the approvals line when nothing waits and says when no task needs you', async () => {
    const { el, text } = await render({ pending: 0, runs: [RUNS[1]] });
    expect(el.querySelector('#ov-approvals')).toBeNull();
    expect(text('#ov-you .gw-empty__title')).toBe('No task needs you');
    expect(text('#ov-you .gw-empty__text')).toBe(
      '1 agent is working. A task comes back here when its agent asks something or waits for an approval.',
    );
  });

  it('waits for run status before classifying issues or declaring that nothing needs attention', async () => {
    const { el, text, counts, click, fixture } = await render({ runs: null });
    expect(text('.gw-status--checking')).toBe('Checking task status…');
    expect(counts()).toEqual([]);
    expect(el.querySelector('#ov-you')).toBeNull();
    expect(el.querySelector('#ov-todo')).toBeNull();
    const store = TestBed.inject(DevelopmentStore);
    store.runsError.set(new Error('Disconnected'));
    await settle(fixture);
    expect(text('#ov-runs-error')).toContain('Task status couldn’t be checked');
    expect(el.querySelector('.gw-status--checking')).toBeNull();
    expect(counts()).toEqual([]);
    expect(el.querySelector('#ov-approvals')).not.toBeNull();
    expect(el.querySelector('#ov-connections')).not.toBeNull();
    vi.mocked(store.refreshRuns).mockImplementationOnce(async () => {
      store.runs.set(RUNS);
      store.runsError.set(null);
    });
    await click(el.querySelector('#ov-runs-error button'));
    expect(store.refreshRuns).toHaveBeenCalledOnce();
    expect(el.querySelector('#ov-runs-error')).toBeNull();
    expect(text('#ov-you')).toContain('SUP-1182');
  });

  it('keeps known rows on a failed refresh and distinguishes stale empty tabs from a verified all-clear', async () => {
    const { el, text, counts, type } = await render({ runs: [RUNS[1]], runsError: new Error('Disconnected') });
    expect(text('#ov-runs-error')).toContain('Showing the last known task statuses.');
    expect(text('#ov-work')).toContain('PAY-318');
    expect(text('#ov-you')).toBe('No tasks in this list at the last update.');
    expect(el.querySelector('#ov-you .gw-empty--compact')).toBeNull();
    expect(counts()).toEqual([]);
    await type('#ov-find', 'refund');
    expect(text('#ov-find-live')).toBe('');
  });

  it('says how many runs a task has and still opens its task page without naming a run', async () => {
    const { el, text } = await render({
      runs: [
        run({ id: 'r1', key: 'ORD-482', state: 'idle', waiting: 'question', createdAt: '2026-10-22T09:00:00Z' }),
        run({ id: 'r2', key: 'ORD-482', state: 'stopped', createdAt: '2026-10-22T10:00:00Z', endedAt: '2026-10-22T10:30:00Z' }),
        run({ id: 'r3', key: 'PAY-318' }),
      ],
    });
    // The row shows the run its page opens with, the one that asked a question, and how many runs there are.
    expect(text('#ov-you .gw-client-card__main p')).toMatch(/ · started 6 min ago · 1 of 2 runs$/);
    expect(el.querySelector('#ov-you h3 a')!.getAttribute('href')).toBe('/tasks/task?connection=tc_1&key=ORD-482');
    expect(el.querySelector('#ov-you .gw-client-card__actions a')!.getAttribute('href')).toBe('/tasks/task?connection=tc_1&key=ORD-482#tk-reply');
    // A task with one run says nothing of runs.
    expect(text('#ov-work .gw-client-card__main p')).toMatch(/ · started 6 min ago$/);
  });

  it('finds a task in every list at once and shows a long list five rows a page', async () => {
    const many = Array.from({ length: 12 }, (_, i) => issue(`ORD-${500 + i}`, i === 7 ? 'Refund the deposit' : `Order sync ${i}`));
    const { el, text, counts, click, type, rows } = await render({ issues: many });
    await click(el.querySelector('#ov-tab-todo'));
    expect(el.querySelector<HTMLElement>('#ov-todo')!.hidden).toBe(false);
    expect(counts()[1]).toBe('13');
    expect(rows('todo').length).toBe(5);
    expect(text('#ov-todo .gw-paginator__info')).toBe('1–5 of 13');
    const [previous, next] = [...el.querySelectorAll<HTMLButtonElement>('#ov-todo .gw-paginator button')];
    expect(previous.getAttribute('aria-disabled')).toBe('true');
    await click(next);
    await click(next);
    expect(text('#ov-todo .gw-paginator__info')).toBe('11–13 of 13');
    expect(next.getAttribute('aria-disabled')).toBe('true');
    expect(el.querySelector('#ov-you .gw-paginator')).toBeNull();

    await type('#ov-find', 'refund');
    expect(counts()).toEqual(['0', '1', '1', '0']);
    expect(rows('todo')).toEqual(['ORD-507']);
    expect(text('#ov-find-live')).toBe('2 tasks match');
    expect(text('#ov-you')).toBe('No task in this list matches. Search all issues');
    await type('#ov-find', '');
    // A search starts again from the first page.
    expect(text('#ov-todo .gw-paginator__info')).toBe('1–5 of 13');
  });

  it('takes the complete prompt to the drafting page with the project’s default account', async () => {
    const { el, text, type, fixture } = await render();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const send = el.querySelector('#ov-new button[type="submit"]')!;
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(text('#ov-new .gw-composer__options')).toContain('PAY · Payments');
    expect(text('#ov-new .gw-composer__options')).toContain('Claude Code · Personal');
    expect(el.querySelector('[aria-controls="ov-new-agent"] img[alt=""]')?.getAttribute('src')).toBe('agent-logos/claude-code.svg');
    expect(el.querySelector('#ov-new-agent [data-value="codex:ac_cx_1"] img[alt=""]')?.getAttribute('src')).toBe('agent-logos/codex.svg');
    await type('#ov-new-text', 'Round refunds to cents\nThe webhook sends fractions.');
    expect(send.getAttribute('aria-disabled')).toBeNull();
    el.querySelector<HTMLFormElement>('#ov-new')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle(fixture);
    expect(api.createIssue).not.toHaveBeenCalled();
    expect(api.createMeta).not.toHaveBeenCalled();
    expect(TestBed.inject(TaskDraftStore).current()).toMatchObject({
      prompt: 'Round refunds to cents\nThe webhook sends fractions.', connection: 'tc_1', scope: 'PAY',
      agent: 'claude-code', accountId: 'ac_cc_2', files: [],
    });
    expect(navigate).toHaveBeenCalledWith(['/tasks/draft']);
  });

  it('suggests the last drafting account without overriding a project preset or a manual choice', async () => {
    const { el, click, fixture, text } = await render();
    TestBed.inject(DevelopmentStore).agents.set([
      AGENTS[0],
      { ...AGENTS[1], accounts: [{ ...AGENTS[1].accounts[0], signIn: 'signedIn', lastUsed: true }] },
    ]);
    await settle(fixture);
    const selected = () => text('[aria-controls="ov-new-agent"]');
    expect(selected()).toContain('Claude Code · Personal');
    await click(el.querySelector('[aria-controls="ov-new-project"]'));
    await click(el.querySelector('#ov-new-project [data-value*=ORD]'));
    expect(selected()).toContain('Codex · Work');
    await click(el.querySelector('[aria-controls="ov-new-agent"]'));
    await click(el.querySelector('#ov-new-agent [data-value="claude-code:ac_cc_1"]'));
    expect(selected()).toContain('Claude Code · Work');
  });

  it('distinguishes pending projects from an empty project list and offers a setup path', async () => {
    let finish!: (projects: readonly TrackerScope[]) => void;
    const { el, text, fixture } = await render({ scopes: () => new Promise(resolve => { finish = resolve; }) });
    expect(text('#ov-project-label')).toBe('Reading projects…');
    expect(el.querySelector('#ov-project-status')).toBeNull();
    finish([]);
    await settle(fixture);
    expect(text('#ov-project-label')).toBe('No projects available');
    expect(text('#ov-project-status')).toContain('Create a project in Jira');
    expect(el.querySelector('#ov-project-status a')?.getAttribute('href')).toBe('/tasks/trackers#tr-settings');
  });

  it.each([
    new ApiError('bad-request', 403, { title: 'Forbidden' }),
    new ApiError('unprocessable', 422, { title: 'Sign-in refused' }),
  ])('offers connection settings when the tracker refuses project access', async error => {
    const { el, text } = await render({ scopes: async () => { throw error; } });
    expect(text('#ov-project-label')).toBe('Projects unavailable');
    expect(text('#ov-project-status')).toContain('Project access denied');
    expect(el.querySelector('#ov-project-status a')?.getAttribute('href')).toBe('/tasks/trackers');
    expect(el.querySelector('#ov-new button[type="submit"]')?.getAttribute('aria-disabled')).toBe('true');
  });

  it('keeps a selected project usable while retrying another tracker', async () => {
    const second = { ...JIRA, id: 'tc_2', name: 'second-account' };
    let reachable = false;
    const { el, text, click, type } = await render({ trackers: [second, JIRA], scopes: async id => {
      if (id === second.id && !reachable) throw new ApiError('server', 503, { detail: 'The ticket system is offline.' });
      return id === second.id ? [PAY] : [ORD];
    } });
    expect(text('#ov-project-status')).toContain('The ticket system is offline.');
    expect(text('#ov-project-status')).toContain('second-account');
    expect(text('#ov-project-label')).toBe('ORD · Orders');
    await type('#ov-new-text', 'Keep the current draft');
    expect(el.querySelector('#ov-new button[type="submit"]')?.getAttribute('aria-disabled')).toBeNull();
    reachable = true;
    await click(el.querySelector('#ov-project-status button'));
    expect(el.querySelector('#ov-project-status')).toBeNull();
    expect(text('#ov-project-label')).toBe('ORD · Orders');
    expect(el.querySelectorAll('#ov-new-project [role="option"]')).toHaveLength(2);
    expect(api.scopes.mock.calls).toEqual([[second.id], [JIRA.id], [second.id]]);
  });

  it.each([true, false])('restores a late saved project unless another one was selected (pick another: %s)', async pickAnother => {
    localStorage.setItem(DESTINATION_STORAGE_KEY, JSON.stringify([JIRA.id, ORD.key]));
    const second = { ...JIRA, id: 'tc_2', name: 'second-account' };
    let finish!: (projects: readonly TrackerScope[]) => void;
    const { el, text, type, click, fixture } = await render({ trackers: [JIRA, second], scopes: id =>
      id === JIRA.id ? new Promise(resolve => { finish = resolve; }) : Promise.resolve([PAY]) });
    const trigger = el.querySelector('[aria-controls="ov-new-project"]')!;
    expect(text('#ov-project-label')).toBe('Choose a project');
    expect(trigger.getAttribute('aria-disabled')).toBeNull();
    await type('#ov-new-text', 'Prepare a change');
    const submit = el.querySelector('#ov-new button[type="submit"]')!;
    expect(submit.getAttribute('aria-disabled')).toBe('true');
    if (pickAnother) {
      await click(trigger);
      await click(el.querySelector('#ov-new-project [role="option"]'));
      expect(text('#ov-project-label')).toBe('PAY · Payments');
    }
    finish([ORD]);
    await settle(fixture);
    expect(text('#ov-project-label')).toBe(pickAnother ? 'PAY · Payments' : 'ORD · Orders');
    expect(submit.getAttribute('aria-disabled')).toBeNull();
  });

  it('keeps a draft on its project when a connection refresh temporarily removes that option', async () => {
    const second = { ...JIRA, id: 'tc_2', name: 'second-account' };
    const { el, text, type, fixture } = await render({ trackers: [JIRA, second], scopes: async id => id === JIRA.id ? [ORD] : [PAY] });
    expect(text('#ov-project-label')).toBe('ORD · Orders');
    await type('#ov-new-text', 'Prepare a change for Orders');
    let finish!: (projects: readonly TrackerScope[]) => void;
    api.scopes.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    TestBed.inject(DevelopmentStore).connections.set([{ ...JIRA, version: JIRA.version + 1 }, second]);
    await settle(fixture);
    expect(text('#ov-project-label')).toBe('Choose a project');
    expect(el.querySelector('#ov-new button[type="submit"]')?.getAttribute('aria-disabled')).toBe('true');
    finish([ORD]);
    await settle(fixture);
    expect(text('#ov-project-label')).toBe('ORD · Orders');
    expect(el.querySelector('#ov-new button[type="submit"]')?.getAttribute('aria-disabled')).toBeNull();
  });

  it('previews a picked image and removes an individual file from the task draft', async () => {
    const { el, desktop, click } = await render();
    desktop.chooseAgentFiles.mockResolvedValueOnce([
      { token: 'gr_image', display: 'incident.png', preview: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
      { token: 'gr_notes', display: 'notes.txt' },
    ]);
    await click(el.querySelector('#ov-new [aria-label="Attach files for the agent"]'));
    expect(desktop.chooseAgentFiles).toHaveBeenCalledOnce();
    const open = el.querySelector<HTMLButtonElement>('#ov-new [aria-label="Preview incident.png"]')!;
    expect(open.querySelector('img')?.src).toBe('data:image/png;base64,iVBORw0KGgo=');
    open.focus();
    await click(open);
    const dialog = el.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(dialog.getAttribute('aria-label')).toBe('incident.png');
    expect(dialog.querySelector('img')?.src).toBe(open.querySelector('img')?.src);
    await click(dialog.querySelector('[aria-label="Close preview"]'));
    expect(document.activeElement).toBe(open);
    await click(el.querySelector('#ov-new [aria-label="Remove notes.txt"]'));
    expect(el.querySelector('#ov-new [aria-label="Remove notes.txt"]')).toBeNull();
    expect(el.querySelector('#ov-new [aria-label="Remove incident.png"]')).not.toBeNull();
  });

  it('leaves text paste to the textarea and waits for clipboard files before preparing the task', async () => {
    const { el, desktop, type, fixture } = await render();
    const box = el.querySelector<HTMLTextAreaElement>('#ov-new-text')!;
    expect(paste(box).defaultPrevented).toBe(false);
    expect(desktop.pasteAgentFiles).not.toHaveBeenCalled();

    await type('#ov-new-text', 'Diagnose the failed job');
    let resolveFiles!: (files: readonly PastedAgentFile[]) => void;
    desktop.pasteAgentFiles.mockReturnValueOnce(new Promise(done => resolveFiles = done));
    expect(paste(box, new File([], 'build.log'), new File([], 'image.png')).defaultPrevented).toBe(true);
    const enter = () => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    enter();
    await settle(fixture);
    expect(api.createIssue).not.toHaveBeenCalled();
    const png = { clipboardPng: 'iVBORw0KGgo=' };
    resolveFiles([{ token: 'gr_log', display: 'build.log' }, png]);
    await settle(fixture);
    expect(el.querySelector<HTMLImageElement>('[aria-label="Preview Screenshot.png"] img')?.src)
      .toBe('data:image/png;base64,' + png.clipboardPng);
    expect(el.querySelector('#ov-new')?.textContent).toContain('These images will be attached to the issue.');

    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    navigate.mockResolvedValueOnce(false);
    enter();
    await settle(fixture);
    expect(box.value).toBe('Diagnose the failed job');
    expect(el.querySelector('[aria-label="Remove build.log"]')).not.toBeNull();
    expect(el.querySelector('[aria-label="Preview Screenshot.png"]')).not.toBeNull();

    enter();
    await settle(fixture);
    expect(api.createIssue).not.toHaveBeenCalled();
    expect(TestBed.inject(TaskDraftStore).current()?.publishImages).toBe(true);
    expect(TestBed.inject(TaskDraftStore).current()?.files).toEqual([
      expect.objectContaining({ attachment: 'gr_log', display: 'build.log' }),
      expect.objectContaining({ attachment: png, display: 'Screenshot.png' }),
    ]);
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('opens More fields with the selected project, complete long prompt and files, without starting an AI draft', async () => {
    localStorage.setItem(DESTINATION_STORAGE_KEY, JSON.stringify(['tc_1', 'ORD']));
    const { el, text, type, click, desktop, fixture } = await render();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    expect(text('#ov-new .gw-composer__options')).toContain('ORD · Orders');
    const prompt = 'Investigate why orders stay reserved. '.repeat(20).trim();
    await type('#ov-new-text', prompt);
    desktop.chooseAgentFiles.mockResolvedValueOnce([{ token: 'gr_notes', display: 'notes.txt' }]);
    await click(el.querySelector('[aria-label="Attach files for the agent"]'));
    const more = el.querySelector('#ov-new button[aria-haspopup="dialog"]');
    await click(more);
    await vi.waitFor(async () => {
      await settle(fixture);
      expect(text('#tk-new-desc')).toBe(prompt);
    }, { timeout: 30_000 });
    expect(el.querySelector<HTMLSelectElement>('#tk-new-destination')!.value).toBe(JSON.stringify(['tc_1', 'ORD']));
    const title = el.querySelector<HTMLInputElement>('#tk-new-title')!;
    expect(title.value.endsWith('…')).toBe(true);
    expect(title.value.length).toBeLessThanOrEqual(title.maxLength);
    expect(prompt.startsWith(title.value.slice(0, -1))).toBe(true);
    expect(el.querySelector('#tk-new [aria-label="Remove notes.txt"]')).not.toBeNull();
    await click(el.querySelector('#tk-new [aria-label="Close"]'));
    expect(el.querySelector<HTMLTextAreaElement>('#ov-new-text')!.value).toBe(prompt);
    expect(el.querySelector('#ov-new [aria-label="Remove notes.txt"]')).not.toBeNull();
    expect(TestBed.inject(TaskDraftStore).current()).toBeNull();
    expect(api.createIssue).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  }, 60_000);

  it('prefills the manual title and description when no drafting account is available', async () => {
    const { el, type, click, fixture } = await render();
    TestBed.inject(DevelopmentStore).agents.set([]);
    await type('#ov-new-text', 'Investigate the slow query\nFirst observation.\nSecond observation.');
    expect(el.querySelector('#ov-new button[type="submit"]')!.getAttribute('aria-disabled')).toBe('true');
    await click(el.querySelector('#ov-new button[aria-haspopup="dialog"]'));
    await vi.waitFor(async () => {
      await settle(fixture);
      expect(el.querySelector('#tk-new-desc')).not.toBeNull();
    }, { timeout: 30_000 });
    expect(el.querySelector<HTMLInputElement>('#tk-new-title')!.value).toBe('Investigate the slow query');
    expect([...el.querySelectorAll('#tk-new-desc p')].map(p => p.textContent)).toEqual(['First observation.', 'Second observation.']);
    expect(TestBed.inject(TaskDraftStore).current()).toBeNull();
    expect(api.createIssue).not.toHaveBeenCalled();
  }, 60_000);

  it('keeps More fields usable without a selected destination and waits for an explicit choice', async () => {
    const { el, type, click, fixture } = await render({ scopes: async () => [] });
    api.scopes.mockResolvedValueOnce([ORD]);
    await type('#ov-new-text', 'Check the order queue\nPreserve the worker logs.');
    await click(el.querySelector('#ov-new button[aria-haspopup="dialog"]'));
    const destination = el.querySelector<HTMLSelectElement>('#tk-new-destination')!;
    expect(destination.value).toBe('');
    expect(destination.textContent).toContain('Orders');
    expect(el.querySelector('#tk-new')?.textContent).not.toContain('The selected project is unavailable.');
    expect(api.createMeta).not.toHaveBeenCalled();
    destination.value = JSON.stringify(['tc_1', 'ORD']);
    destination.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(async () => {
      await settle(fixture);
      expect(el.querySelector('#tk-new-desc')?.textContent).toBe('Preserve the worker logs.');
    }, { timeout: 30_000 });
    expect(el.querySelector<HTMLInputElement>('#tk-new-title')!.value).toBe('Check the order queue');
    expect(TestBed.inject(TaskDraftStore).current()).toBeNull();
    expect(api.createIssue).not.toHaveBeenCalled();
  }, 60_000);

  it('opens the empty manual form for the selected project and carries its chosen account into the created task', async () => {
    const { el, type, click, fixture } = await render();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    await click(el.querySelector('[aria-controls="ov-new-project"]'));
    await click(el.querySelector('#ov-new-project [data-value*=ORD]'));
    await click(el.querySelector('[aria-controls="ov-new-agent"]'));
    await click(el.querySelector('#ov-new-agent [data-value="claude-code:ac_cc_2"]'));
    await click([...el.querySelectorAll('#ov-new button')].find(b => b.textContent?.trim() === 'More fields')!);
    await vi.waitFor(async () => {
      await settle(fixture);
      expect(el.querySelector('#tk-new-desc')).toBeTruthy();
    }, { timeout: 30_000 });
    expect((el.querySelector('#tk-new-destination') as HTMLSelectElement).value).toBe(JSON.stringify(['tc_1', 'ORD']));
    await type('#tk-new-title', 'Review order totals');
    api.createIssue.mockResolvedValueOnce({ ref: { connectionId: 'tc_1', key: 'ORD-81' }, masked: 0, warnings: [] });
    await click(el.querySelector('#tk-new-create'));
    expect(api.createIssue.mock.lastCall?.[0]).toMatchObject({ connection: 'tc_1', scope: 'ORD', summary: 'Review order totals' });
    expect(navigate).toHaveBeenCalledExactlyOnceWith(['/tasks/task'], {
      queryParams: { connection: 'tc_1', key: 'ORD-81', agent: 'claude-code', account: 'ac_cc_2' },
    });
  }, 60_000);

  it('offers Jira and GitHub in the box’s place while no ticket system is connected', async () => {
    const { el, text } = await render({ trackers: [] });
    expect(text('h1')).toBe('Start with your tasks');
    expect(el.querySelector('#ov-new')).toBeNull();
    expect(el.querySelector('#ov-find')).toBeNull();
    expect([...el.querySelectorAll('.gw-stage .gw-card__link')].map((a) => a.getAttribute('href'))).toEqual([
      '/tasks/trackers?connect=jira-cloud',
      '/tasks/trackers?connect=github',
    ]);
    // Something else is already connected: the connections row stays.
    expect(el.querySelector('#ov-connections')).not.toBeNull();
    expect(api.issues).not.toHaveBeenCalled();
  });

  it('keeps the service setup link available while the connection count is unknown', async () => {
    const { el } = await render({ trackers: [], connections: null });
    expect(el.querySelector('.gw-stage a[href="/connections/new"]')).not.toBeNull();
    expect(el.querySelector('#ov-first-agents')).toBeNull();
  });

  it('still offers Add connection when the ticket systems fail to load', async () => {
    const { el, fixture } = await render({ connections: [] });
    const store = TestBed.inject(DevelopmentStore);
    store.connections.set(null);
    store.trackersError.set(new Error('Offline'));
    await settle(fixture);
    expect(el.querySelector('.gw-stage [role="alert"]')).not.toBeNull();
    expect(el.querySelector('.gw-stage a[href="/connections/new"]')).not.toBeNull();
  });

  it('offers service and ticket connections together on first run, then shows local agents', async () => {
    const { el, text } = await render({ trackers: [], connections: [], pending: 0 });
    expect(text('h1')).toBe('Connect a service or ticket system');
    expect([...el.querySelectorAll('.gw-stage a')].map(link => link.getAttribute('href'))).toEqual([
      '/connections/new', '/tasks/trackers?connect=jira-cloud', '/tasks/trackers?connect=github',
    ]);
    expect(el.querySelectorAll('a[href="/connections/new"]')).toHaveLength(1);
    expect(el.querySelector('#ov-first-connection img[alt="PostgreSQL"]')).not.toBeNull();
    expect(text('#ov-first-agents')).toContain('Claude Code and Codex are on this computer.');
    expect(el.querySelector('#ov-first-agents a')?.getAttribute('href')).toBe('/clients');
  });
});
