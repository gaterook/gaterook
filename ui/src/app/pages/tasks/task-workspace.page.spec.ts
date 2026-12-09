import { Component, input, output } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { taskWorkspaceMatcher } from '../../app.routes';
import { DevelopmentApi, Issue, IssuePage, IssueQuery, Run } from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { DevelopmentStore } from '../../core/stores/development.store';
import { provideKitIcons } from '../../kit/icons';
import { AGENTS, ISSUE, JIRA, run } from '../task/task.fixtures';
import { TaskPage } from '../task/task.page';
import { GwNewIssue } from './new-issue';
import { TaskWorkspacePage } from './task-workspace.page';

@Component({ selector: 'gw-task-page', template: '<h2 id="work-title" tabindex="-1">{{connection()}} / {{key()}}</h2>' })
class SelectedTask {
  readonly connection = input<string>();
  readonly key = input<string>();
  readonly run = input<string>();
  readonly agent = input<string>();
  readonly account = input<string>();
  readonly workspace = input(false);
  readonly pane = input<string>();
  readonly paneChange = output<'chat' | 'list' | 'details'>();
  readonly issueLoaded = output<Issue>();
}

const other = { ...JIRA, id: 'tc_2', name: 'other', baseUrl: 'https://other.atlassian.net' };
const github = { ...JIRA, id: 'tc_3', name: 'github', baseUrl: 'https://github.com', kind: 'github', label: 'GitHub' };
const second = { ...ISSUE, connectionId: other.id, title: 'The other refund task', status: 'Open' };
const stock = { ...ISSUE, key: 'ORD-485', title: 'Release the stock', status: 'To do', type: 'Task' };
const page = (items: Issue[], next: string | null = null): IssuePage => ({ items, next, failed: [] });
let api: {
  connections: ReturnType<typeof vi.fn>;
  runs: ReturnType<typeof vi.fn>;
  issues: ReturnType<typeof vi.fn<(q: IssueQuery) => Promise<IssuePage>>>;
  issue: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  api = {
    connections: vi.fn().mockResolvedValue([JIRA, other, github]),
    runs: vi.fn().mockResolvedValue([run({ waiting: 'question', plan: { done: 2, total: 4, current: 'Choose a retry limit' } })]),
    issues: vi.fn(async q => q.connection === other.id ? page([second]) : page([ISSUE, stock])),
    issue: vi.fn().mockResolvedValue(ISSUE),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ matcher: taskWorkspaceMatcher, component: TaskWorkspacePage }], withComponentInputBinding()),
      provideKitIcons(),
      { provide: EventStream, useValue: { on: () => () => undefined } },
      { provide: DevelopmentApi, useValue: { ...api,
        trackers: vi.fn().mockResolvedValue([]), agents: vi.fn().mockResolvedValue(AGENTS),
        summary: vi.fn().mockResolvedValue({ attention: 1, activeTasks: [] }),
        cachedIssues: vi.fn().mockResolvedValue({ items: [], syncedAt: null }),
        scopes: vi.fn().mockResolvedValue([]),
      } },
    ],
  }).overrideComponent(TaskWorkspacePage, { remove: { imports: [TaskPage] }, add: { imports: [SelectedTask] } });
});

async function open(url: string) {
  const harness = await RouterTestingHarness.create();
  await harness.navigateByUrl(url, TaskWorkspacePage);
  const root = harness.routeNativeElement!;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const rows = () => [...root.querySelectorAll<HTMLButtonElement>('.work-issue')];
  const pane = () => harness.routeDebugElement!.query(node => node.componentInstance instanceof SelectedTask)?.componentInstance as SelectedTask | undefined;
  return { harness, root, get, rows, pane };
}

it('groups by tracker and issue, shows tracker status beside the opening run’s plan and preserves the list when switching', async () => {
  const { get, rows, pane, harness } = await open('/tasks?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  const mine = rows().find(row => row.title === ISSUE.title)!;
  expect(mine.children).toHaveLength(2);
  expect(mine.querySelector('.work-issue-title')?.getAttribute('title')).toBe(ISSUE.title);
  expect(mine.querySelector('.work-issue-meta .gw-badge')?.textContent?.trim()).toBe(ISSUE.status);
  expect(mine.querySelector('.work-plan-readout')?.textContent).toContain('2/4');
  expect(mine.querySelector('.work-issue-type')?.textContent).toContain('Bug');
  const badge = mine.querySelector<HTMLElement>('.work-issue-top [data-attention-icon].gw-badge--warning');
  expect(badge?.textContent).toContain('Needs you');
  expect(badge?.title).toContain('Asked a question');
  expect(badge?.querySelector('.gw-sr-only')?.textContent).toContain('Asked a question');
  const anotherSite = rows().find(row => row.title === second.title)!;
  expect(anotherSite.querySelector('.work-plan-readout')?.textContent).toContain('No run');
  expect(api.issues.mock.calls.map(([q]) => q.connection).sort()).toEqual([JIRA.id, other.id]);
  const search = get<HTMLInputElement>('#work-search');
  search.value = 'refund';
  search.dispatchEvent(new Event('input'));
  await harness.fixture.whenStable();
  const queue = get('.work-queue');
  queue.scrollTop = 42;
  anotherSite.click();
  await vi.waitFor(() => expect(pane()?.connection()).toBe(other.id));
  expect(pane()?.key()).toBe(second.key);
  expect(search).toBe(get('#work-search'));
  expect(search.value).toBe('refund');
  expect(queue.scrollTop).toBe(42);
  expect(rows()).toHaveLength(2);
  expect(api.issues).toHaveBeenCalledTimes(2);
  expect(api.issue).not.toHaveBeenCalled();
});

it('shows activity from any run, gives human decisions priority and keeps the selected run’s plan', async () => {
  const selected = run({ id: 'run_selected', state: 'stopped', plan: { done: 2, total: 5, current: null } });
  const live = run({ id: 'run_live', agent: 'codex', state: 'starting', plan: null });
  const review = run({ id: 'run_review', state: 'ready', plan: null });
  api.runs.mockResolvedValue([selected, live]);
  const { rows, root, harness } = await open('/tasks/task?connection=tc_1&key=PAY-311&run=run_selected');
  const store = TestBed.inject(DevelopmentStore);
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  const row = () => rows().find(button => button.title === ISSUE.title)!;
  const activity = () => row().querySelector<HTMLElement>('[data-working-icon]');
  const attention = () => row().querySelector<HTMLElement>('[data-attention-icon]');
  const refresh = async (...runs: Run[]) => {
    api.runs.mockResolvedValue([selected, ...runs]);
    await store.refreshRuns();
    await harness.fixture.whenStable();
  };
  expect(activity()?.title).toBe('Codex · Starting');
  expect(activity()?.querySelector('.gw-spinner.gw-spinner--sm')?.getAttribute('aria-hidden')).toBe('true');
  expect(activity()?.querySelector('.gw-sr-only')?.textContent).toBe('AI working');
  expect(attention()).toBeNull();
  await refresh({ ...live, state: 'working' });
  expect(activity()?.title).toBe('Codex · Working');
  await refresh(review, { ...live, state: 'working', approvals: 1 });
  expect(activity()).toBeNull();
  expect(attention()?.title).toBe('Codex · Waiting for approval');
  expect(row().children).toHaveLength(2);
  expect(row().querySelector('.work-plan-readout')?.textContent).toContain('2/5');
  const scopes = root.querySelectorAll<HTMLInputElement>('input[name="work-scope"]');
  scopes[1].click();
  await harness.fixture.whenStable();
  expect(rows()).toEqual([row()]);
  await refresh(review, { ...live, state: 'working', waiting: 'question' });
  expect(attention()?.title).toBe('Codex · Asked a question');
  await refresh(review, { ...live, state: 'working' });
  expect(attention()?.title).toBe('Claude Code · Ready for review');
  expect(activity()).toBeNull();
  await refresh({ ...live, state: 'working' });
  expect(rows()).toHaveLength(0);
  scopes[0].click();
  await harness.fixture.whenStable();
  await refresh({ ...live, state: 'changed' }, { ...review, state: 'discarded' });
  expect(rows().every(button => !button.querySelector('[data-working-icon], [data-attention-icon]'))).toBe(true);
});

it('searches later pages until a match and leaves further pages for Load more', async () => {
  api.issues.mockImplementation(async q => {
    if (q.connection === other.id) return page([second]);
    if (q.cursor === 'next-page') return page([stock]);
    return q.cursor ? page([ISSUE, stock], 'next-page') : page([ISSUE], 'sealed-jira-cursor');
  });
  const { get, root, rows, harness } = await open('/tasks/task?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(2));
  const search = get<HTMLInputElement>('#work-search');
  search.value = 'stock';
  search.dispatchEvent(new Event('input'));
  await vi.waitFor(() => expect(rows().map(button => button.title)).toEqual([stock.title]));
  expect(api.issues).toHaveBeenCalledWith({ connection: JIRA.id, scope: 'mine', cursor: 'sealed-jira-cursor' });
  expect(api.issues.mock.calls.filter(([q]) => q.cursor).map(([q]) => q.cursor)).toEqual(['sealed-jira-cursor']);
  [...root.querySelectorAll('button')].find(button => button.textContent.trim() === 'Load more tasks')!.click();
  await vi.waitFor(() => expect(api.issues).toHaveBeenCalledWith({ connection: JIRA.id, scope: 'mine', cursor: 'next-page' }));
  search.value = '';
  search.dispatchEvent(new Event('input'));
  await harness.fixture.whenStable();
  expect(rows()).toHaveLength(3);
});

it('ends an empty filtered search when the tracker returns a cursor already read', async () => {
  api.runs.mockResolvedValue([]);
  api.issues.mockImplementation(async q => q.connection === other.id ? page([]) :
    q.cursor ? page([], 'unchanged') : page([ISSUE], 'unchanged'));
  const { root, rows, harness } = await open('/tasks?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(1));
  root.querySelectorAll<HTMLInputElement>('input[name="work-scope"]')[1].click();
  await vi.waitFor(() => expect(root.querySelector('.work-queue')?.textContent).toContain('No matching tasks'));
  await harness.fixture.whenStable();
  expect(api.issues.mock.calls.filter(([q]) => q.cursor).map(([q]) => q.cursor)).toEqual(['unchanged']);
  expect(root.querySelector('.work-queue')?.textContent).not.toContain('Load more tasks');
});

it('stops automatic paging when the search is cleared during a pending page', async () => {
  let release!: (value: IssuePage) => void;
  const delayed = new Promise<IssuePage>(resolve => { release = resolve; });
  api.issues.mockImplementation(async q => q.connection === other.id ? page([]) :
    q.cursor ? delayed : page([ISSUE], 'first'));
  const { get, root, rows, harness } = await open('/tasks?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(1));
  const search = get<HTMLInputElement>('#work-search');
  search.value = 'missing task';
  search.dispatchEvent(new Event('input'));
  await vi.waitFor(() => expect(api.issues).toHaveBeenCalledWith({ connection: JIRA.id, scope: 'mine', cursor: 'first' }));
  get<HTMLButtonElement>('.gw-search__clear').click();
  release(page([], 'still-more'));
  await harness.fixture.whenStable();
  expect(rows()).toHaveLength(1);
  expect(root.querySelector('.work-queue')?.textContent).toContain('Load more tasks');
  expect(api.issues.mock.calls.filter(([q]) => q.cursor).map(([q]) => q.cursor)).toEqual(['first']);
});

it('filters by attention, status and type while the selected conversation stays open', async () => {
  const { root, rows, pane, harness } = await open('/tasks/task?connection=tc_1&key=ORD-485');
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  const scopes = root.querySelectorAll<HTMLInputElement>('input[name="work-scope"]');
  scopes[1].click();
  await harness.fixture.whenStable();
  expect(rows().map(row => row.title)).toEqual([ISSUE.title]);
  expect(pane()?.key()).toBe(stock.key);
  scopes[0].click();
  const filters = root.querySelector('#work-filters form')!;
  const [, status, type] = filters.querySelectorAll('select');
  status.value = 'Open';
  type.value = 'Bug';
  filters.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await harness.fixture.whenStable();
  expect(rows().map(row => row.title)).toEqual([second.title]);
  expect(pane()?.key()).toBe(stock.key);
  [...root.querySelectorAll('button')].find(button => button.textContent.includes('Clear ·'))!.click();
  await harness.fixture.whenStable();
  expect(rows()).toHaveLength(3);
});

it('looks up each active off-list issue once and keeps one row for its multiple runs', async () => {
  const active = { ...stock, key: 'OPS-12', title: 'Rebuild jobs', status: 'Under review' };
  const taskRuns = ['ops1', 'ops2'].map(id => run({ id, key: active.key, title: active.title }));
  api.runs.mockResolvedValue([run(), ...taskRuns]);
  api.issue.mockResolvedValue(active);
  const { rows } = await open('/tasks/task?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows().find(row => row.title === active.title)?.textContent).toContain(active.status));
  expect(rows()).toHaveLength(4);
  expect(api.issue.mock.calls).toEqual([[active.connectionId, active.key]]);
});

it('keeps an off-list deep link, its selected run and its fragment until a different task is picked', async () => {
  const key = 'acme/web#412';
  const { get, rows, pane, harness } = await open('/tasks/task?connection=tc_3&key=acme%2Fweb%23412&run=run_42&agent=codex&account=work&tab=issue#tk-review');
  expect(pane()?.key()).toBe(key);
  expect(pane()?.connection()).toBe(github.id);
  expect([pane()?.run(), pane()?.agent(), pane()?.account()]).toEqual(['run_42', 'codex', 'work']);
  const router = TestBed.inject(Router);
  expect(router.parseUrl(router.url).fragment).toBe('tk-review');
  pane()!.issueLoaded.emit({ ...ISSUE, connectionId: github.id, key, title: 'Time zones on GitHub' });
  await vi.waitFor(() => expect(rows().some(row => row.title === 'Time zones on GitHub')).toBe(true));
  expect(get('.work-issue[aria-current="true"]').title).toBe('Time zones on GitHub');
  const samePane = pane();
  rows().find(row => row.title === stock.title)!.click();
  await vi.waitFor(() => expect(pane()?.key()).toBe(stock.key));
  expect(pane()).toBe(samePane);
  expect([pane()?.run(), pane()?.agent(), pane()?.account()]).toEqual([undefined, undefined, undefined]);
  expect(router.parseUrl(router.url).fragment).toBeNull();
  expect(router.parseUrl(router.url).queryParams['tab']).toBe('issue');
  expect(harness.routeNativeElement!.querySelector('.gw-split__list')).not.toBeNull();
});

it('waits for the initial lists and binds a stable selection to the URL', async () => {
  let release!: (value: IssuePage) => void;
  const delayed = new Promise<IssuePage>(resolve => { release = resolve; });
  api.issues.mockImplementation(async q => q.connection === JIRA.id ? delayed : page([second]));
  const { pane } = await open('/tasks');
  expect(pane()).toBeUndefined();
  release(page([ISSUE]));
  await vi.waitFor(() => expect(pane()?.connection()).toBe(JIRA.id));
  await vi.waitFor(() => expect(TestBed.inject(Router).parseUrl(TestBed.inject(Router).url).queryParams['key']).toBe(ISSUE.key));
});

it('opens the existing ticket form from the command palette with its requested tracker', async () => {
  const dialog = vi.spyOn(GwNewIssue.prototype, 'open').mockReturnValue(true);
  await open('/tasks?dialog=new-issue&where=github');
  await vi.waitFor(() => expect(dialog).toHaveBeenCalledWith(null, 'github'));
  const router = TestBed.inject(Router);
  await vi.waitFor(() => expect(router.parseUrl(router.url).queryParams['dialog']).toBeUndefined());
});
