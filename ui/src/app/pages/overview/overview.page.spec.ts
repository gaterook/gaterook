import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, Issue, Run, TrackerConnection, TrackerScope } from '../../core/api/development.api';
import { DesktopBridge, PastedAgentFile } from '../../core/desktop/desktop-bridge';
import { ApprovalsStore } from '../../core/stores/approvals.store';
import { ConnectionsStore } from '../../core/stores/connections.store';
import { DevelopmentStore } from '../../core/stores/development.store';
import { EndpointsStore } from '../../core/stores/endpoints.store';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { AGENTS, HANDED_OFF, JIRA, LEFT_OUT, MERGED, closing, handedOff, run } from '../task/task.fixtures';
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
  run({ id: 'r3', key: 'ORD-470', title: 'Paginate the orders API', state: 'handed-off', endedAt: '2026-10-21T15:12:00Z' }),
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
      pending?: number;
      connections?: number | null;
    } = {},
  ) {
    api = {
      scopes: vi.fn(world.scopes ?? (async () => [PAY, ORD])),
      cachedIssues: vi.fn(async () => ({ items: [], syncedAt: null })),
      issues: vi.fn(async () => ({ items: world.issues ?? [issue('ORD-485', 'Cancelled orders still reserve stock')], next: null, failed: [] })),
      createMeta: vi.fn(async () => ({ scope: 'PAY', types: [{ id: '10001', name: 'Task', fields: [] }], assignees: [], sprints: [] })),
      createIssue: vi.fn(async () => ({ ref: { connectionId: 'tc_1', key: 'PAY-319' }, url: '', masked: 0, warnings: [] })),
    };
    const desktop = {
      agentFilesPickerAvailable: true,
      agentFilePasteAvailable: true,
      chooseAgentFiles: vi.fn<DesktopBridge['chooseAgentFiles']>().mockResolvedValue(null),
      pasteAgentFiles: vi.fn<DesktopBridge['pasteAgentFiles']>().mockResolvedValue([]),
    };
    const total = world.connections ?? 12;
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
            list: signal(world.connections === null ? null : { items: [], facets: { health: total ? { unreachable: 1 } : {}, env: {}, type: {} }, total }),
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
    return { fixture, el, text, counts, click, type, rows, desktop };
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

  it('says what a handed-off task with stages waits for', async () => {
    const handed = (id: string, key: string, done: typeof HANDED_OFF) =>
      run({ id, key, title: key, state: 'handed-off', handoff: done, pipeline: handedOff(done), endedAt: done.at });
    const { el } = await render({ runs: [handed('r1', 'PAY-311', HANDED_OFF), handed('r2', 'PAY-322', LEFT_OUT), RUNS[2]] });
    const captions = [...el.querySelectorAll('#ov-done li .gw-text-caption')].map((p) => p.textContent!.replace(/\s+/g, ' ').trim());
    expect(captions).toEqual([
      'Waits for the merge · Claude Code · Personal · handed off 6 min ago',
      'No pull request yet · Claude Code · Personal · handed off 6 min ago',
      'Claude Code · Personal · handed off 6 min ago',
    ]);
  });

  it('times a handed-off task by its hand-off, not a later turn on Close, and a closed one by its close', async () => {
    // GateRook's own turn on Close ended at 14:00, after the hand-off at 12:40.
    const waiting = run({ id: 'r1', key: 'PAY-311', title: 'PAY-311', state: 'handed-off', handoff: HANDED_OFF,
      pipeline: closing([]), endedAt: '2026-10-22T14:00:00Z' });
    const closed = run({ id: 'r2', key: 'PAY-322', title: 'PAY-322', state: 'handed-off', handoff: HANDED_OFF,
      pipeline: closing([MERGED], {}, { state: 'done', outcome: 'done', summary: 'Closed', endedAt: '2026-10-22T15:00:00Z' }),
      endedAt: '2026-10-22T15:00:00Z' });
    const { el } = await render({ runs: [waiting, closed] });
    const shown = Object.fromEntries([...el.querySelectorAll('#ov-done li')].map((li) => [
      li.querySelector('h3 a')!.textContent!.trim(),
      [li.querySelector('.gw-text-caption')!.textContent!.replace(/\s+/g, ' ').trim(), li.querySelector('.gw-text-caption time')!.getAttribute('datetime')],
    ]));
    expect(shown).toEqual({
      'PAY-311': ['Waits for the merge · Claude Code · Personal · handed off 6 min ago', HANDED_OFF.at],
      'PAY-322': ['Pull request #214 · Claude Code · Personal · closed 6 min ago', '2026-10-22T15:00:00Z'],
    });
  });

  it('puts a handed-off task whose Close waits for a decision under Needs you, with the choice and where to make it', async () => {
    const onClose = (id: string, key: string, waiting: 'rule' | 'failed') =>
      run({ id, key, title: key, state: 'handed-off', handoff: HANDED_OFF, pipeline: closing([], { waiting }), endedAt: HANDED_OFF.at });
    const { el, rows } = await render({ runs: [onClose('r1', 'PAY-311', 'rule'), onClose('r2', 'PAY-322', 'failed')] });
    expect(rows('you')).toEqual(['PAY-311', 'PAY-322']);
    const squash = (n: Element) => n.textContent!.replace(/\s+/g, ' ').trim();
    expect([...el.querySelectorAll('#ov-you .gw-badge')].map(squash)).toEqual(['1 rule suggested', 'Close failed']);
    // Its run is handed off, not ended: Close goes on after the hand-off.
    expect([...el.querySelectorAll('#ov-you li .gw-text-caption')].map(squash)).toEqual([
      'Add it to the project’s rules, or skip it · Claude Code · Personal · handed off 6 min ago',
      'Send it back to Implementation, or close it as it is · Claude Code · Personal · handed off 6 min ago',
    ]);
    const actions = [...el.querySelectorAll<HTMLAnchorElement>('#ov-you .gw-client-card__actions a')];
    expect(actions.map(squash)).toEqual(['Review rule from PAY-311', 'Review failure of PAY-322']);
    expect(actions[0].getAttribute('href')).toBe('/tasks/task?connection=tc_1&key=PAY-311#tk-asked');
  });

  it('drops the approvals line when nothing waits and says when no task needs you', async () => {
    const { el, text } = await render({ pending: 0, runs: [RUNS[1]] });
    expect(el.querySelector('#ov-approvals')).toBeNull();
    expect(text('#ov-you .gw-empty__title')).toBe('No task needs you');
    expect(text('#ov-you .gw-empty__text')).toContain('1 agent is working.');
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

  it('offers service and ticket connections together on first run, then shows local agents', async () => {
    const { el, text } = await render({ trackers: [], connections: 0, pending: 0 });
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
