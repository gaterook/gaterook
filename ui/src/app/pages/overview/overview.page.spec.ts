import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { DevelopmentApi, Issue, Run, TrackerConnection, TrackerScope } from '../../core/api/development.api';
import { ApprovalsStore } from '../../core/stores/approvals.store';
import { ConnectionsStore } from '../../core/stores/connections.store';
import { DevelopmentStore } from '../../core/stores/development.store';
import { EndpointsStore } from '../../core/stores/endpoints.store';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { AGENTS, JIRA, run } from '../task/task.fixtures';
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
  run({ id: 'r3', key: 'ORD-470', title: 'Paginate the orders API', state: 'handed-off', endedAt: '2026-10-21T15:12:00Z' }),
  run({ id: 'r4', key: 'WEB-90', title: 'Stopped halfway', state: 'stopped', endedAt: '2026-10-20T10:00:00Z' }),
  run({ id: 'r5', key: 'OLD-5', title: 'Thrown away', state: 'discarded', endedAt: '2026-10-19T10:00:00Z' }),
];

describe('taskLists', () => {
  const keys = (rows: readonly { key: string }[]) => rows.map((r) => r.key);

  it('puts every task in one list by whose turn it is', () => {
    const lists = taskLists(
      RUNS,
      [issue('NEW-6', 'Not started'), issue('PAY-318', 'Refund rounding'), issue('DONE-7', 'Closed', { statusCategory: 'done' })],
      AGENTS,
    );
    expect(keys(lists.you)).toEqual(['SUP-1182']);
    expect(keys(lists.work)).toEqual(['PAY-318']);
    expect(keys(lists.done)).toEqual(['ORD-470']);
    // A run that ended without a hand-off leaves its task to do; a discarded one leaves nothing.
    expect(keys(lists.todo)).toEqual(['WEB-90', 'NEW-6']);
  });

  it('lets an issue’s latest run decide', () => {
    const lists = taskLists(
      [
        run({ id: 'old', key: 'PAY-1', state: 'handed-off', createdAt: '2026-10-20T09:00:00Z', endedAt: '2026-10-20T10:00:00Z' }),
        run({ id: 'new', key: 'PAY-1', state: 'working', createdAt: '2026-10-22T09:00:00Z' }),
      ],
      [],
      null,
    );
    expect(keys(lists.work)).toEqual(['PAY-1']);
    expect(lists.done).toEqual([]);
  });
});

describe('Overview', () => {
  let api: Record<'scopes' | 'cachedIssues' | 'issues' | 'createMeta' | 'createIssue', ReturnType<typeof vi.fn>>;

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
      runs?: readonly Run[];
      issues?: readonly Issue[];
      pending?: number;
      connections?: number;
    } = {},
  ) {
    api = {
      scopes: vi.fn(async () => [PAY, ORD]),
      cachedIssues: vi.fn(async () => ({ items: [], syncedAt: null })),
      issues: vi.fn(async () => ({ items: world.issues ?? [issue('ORD-485', 'Cancelled orders still reserve stock')], next: null, failed: [] })),
      createMeta: vi.fn(async () => ({ scope: 'PAY', types: [{ id: '10001', name: 'Task', fields: [] }], assignees: [], sprints: [] })),
      createIssue: vi.fn(async () => ({ ref: { connectionId: 'tc_1', key: 'PAY-319' }, url: '', masked: 0, warnings: [] })),
    };
    const total = world.connections ?? 12;
    TestBed.configureTestingModule({
      providers: [
        provideKitIcons(),
        provideRouter([]),
        { provide: DevelopmentApi, useValue: api },
        {
          provide: DevelopmentStore,
          useValue: {
            connections: signal(world.trackers ?? [JIRA]),
            trackersError: signal(null),
            runs: signal(world.runs ?? RUNS),
            agents: signal(AGENTS),
            load: async () => undefined,
            loadRuns: async () => undefined,
          },
        },
        { provide: ApprovalsStore, useValue: { pendingCount: signal(world.pending ?? 3) } },
        {
          provide: ConnectionsStore,
          useValue: {
            list: signal({ items: [], facets: { health: total ? { unreachable: 1 } : {}, env: {}, type: {} }, total }),
            load: async () => undefined,
          },
        },
        { provide: EndpointsStore, useValue: { list: signal([{}, {}, {}]), load: async () => undefined } },
        {
          provide: TimeService,
          useValue: { iso: (s: string) => s, absolute: (s: string) => s, relative: () => '6 min ago', clock: () => '16:00', minute: () => 0 },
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
    return { fixture, el, text, counts, click, type, rows };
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
    expect(text('#ov-connections p')).toBe('12 connections through 3 endpoints. The map shows what each AI app can reach.');
    expect(text('#ov-connections .gw-status')).toBe('1 unreachable');
    expect(el.querySelector('#ov-connections h2 a')!.getAttribute('href')).toBe('/connections/map');
    // The search field waits for "/": nothing takes focus when the page opens.
    expect(document.activeElement).toBe(document.body);
    expect(el.querySelector('#ov-find')!.getAttribute('aria-keyshortcuts')).toBe('/');
  });

  it('drops the approvals line when nothing waits and says when no task needs you', async () => {
    const { el, text } = await render({ pending: 0, runs: [RUNS[1]] });
    expect(el.querySelector('#ov-approvals')).toBeNull();
    expect(text('#ov-you .gw-empty__title')).toBe('No task needs you');
    expect(text('#ov-you .gw-empty__text')).toContain('1 agent is working.');
  });

  it('says how many runs a task has and still opens its task page without naming a run', async () => {
    const { el, text } = await render({
      runs: [
        run({ id: 'r1', key: 'ORD-482', state: 'idle', createdAt: '2026-10-22T09:00:00Z' }),
        run({ id: 'r2', key: 'ORD-482', state: 'stopped', createdAt: '2026-10-22T10:00:00Z', endedAt: '2026-10-22T10:30:00Z' }),
        run({ id: 'r3', key: 'PAY-318' }),
      ],
    });
    // The row shows the run its page opens with, the one that waits for a review, and how many runs there are.
    expect(text('#ov-you .gw-client-card__main p')).toMatch(/ · finished 6 min ago · 1 of 2 runs$/);
    expect(el.querySelector('#ov-you h3 a')!.getAttribute('href')).toBe('/tasks/task?connection=tc_1&key=ORD-482');
    expect(el.querySelector('#ov-you .gw-client-card__actions a')!.getAttribute('href')).toBe('/tasks/task?connection=tc_1&key=ORD-482#tk-review');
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

  it('files the issue from the box and opens its page with the project’s default agent', async () => {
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
    expect(api.createIssue).toHaveBeenCalledWith({
      connection: 'tc_1',
      scope: 'PAY',
      type: '10001',
      summary: 'Round refunds to cents',
      description: 'The webhook sends fractions.',
      images: [],
      fields: {},
    });
    expect(navigate).toHaveBeenCalledWith(['/tasks/task'], {
      queryParams: { connection: 'tc_1', key: 'PAY-319', agent: 'claude-code', account: 'ac_cc_2' },
    });
  });

  it('remembers the project chosen last and sends one with required fields to More fields', async () => {
    localStorage.setItem(DESTINATION_STORAGE_KEY, JSON.stringify(['tc_1', 'ORD']));
    const { el, text, type, fixture } = await render();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    expect(text('#ov-new .gw-composer__options')).toContain('ORD · Orders');
    // Orders has no default agent: the task's page offers the choice.
    expect(text('#ov-new .gw-composer__options')).toContain('Choose on the task’s page');
    expect(el.querySelector('[aria-controls="ov-new-agent"] svg[lucideIcon="bot"]')).not.toBeNull();
    api.createMeta.mockResolvedValueOnce({
      scope: 'ORD',
      types: [{ id: '1', name: 'Bug', fields: [{ id: 'team', name: 'Team', required: true, kind: 'option', options: [] }] }],
      assignees: [],
      sprints: [],
    });
    await type('#ov-new-text', 'Orders stay reserved');
    el.querySelector<HTMLFormElement>('#ov-new')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle(fixture);
    expect(text('#ov-new-error')).toBe('ORD · Orders needs more than a description Use More fields to set Team.');
    expect(api.createIssue).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(el.querySelector('#ov-new .gw-composer__options a')!.getAttribute('href')).toBe('/tasks?dialog=new-issue&where=tc_1');
  });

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

  it('shows the agents found and the kinds of service on a first run, each with one action', async () => {
    const { el, text } = await render({ trackers: [], connections: 0, pending: 0 });
    expect(el.querySelector('#ov-connections')).toBeNull();
    const cards = [...el.querySelectorAll('ul[aria-label="What else a first task needs"] > li')];
    expect(cards.map((c) => c.querySelector('h2')!.textContent!.trim())).toEqual(['AI agents', 'Connections for your agents']);
    expect(text('ul[aria-label="What else a first task needs"] .gw-badge')).toBe('2 found');
    expect(cards[0].textContent).toContain('Claude Code and Codex are on this computer.');
    expect(cards.map((c) => c.querySelector('.gw-card__footer a')!.getAttribute('href'))).toEqual(['/clients', '/connections/new']);
    expect([...cards[1].querySelectorAll('img')].map((i) => i.getAttribute('src'))).toContain('assets/integrations/postgresql.svg');
  });
});
