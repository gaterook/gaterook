import { Component, input, output } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { taskWorkspaceMatcher } from '../../app.routes';
import { DevelopmentApi, Issue, IssuePage, IssueQuery, Run } from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { AGENTS, ISSUE, JIRA, run } from '../task/task.fixtures';
import { TaskPage } from '../task/task.page';
import { TaskWorkspacePage } from './task-workspace.page';
import { LIST_FRESH_MS } from './issue-refresh';
import { WorkspaceIssues } from './workspace-issues';

@Component({ selector: 'gw-task-page', template: `
  <h2 id="work-title" tabindex="-1">{{connection()}} / {{key()}}</h2>
  <textarea id="tk-reply-text"></textarea>
  <aside id="work-inspector">
    <h2 id="work-details-title" tabindex="-1">Run details</h2>
    <div id="tk-staging" tabindex="-1">Staging</div>
  </aside>
` })
class SelectedTask {
  readonly connection = input<string>();
  readonly key = input<string>();
  readonly run = input<string>();
  readonly agent = input<string>();
  readonly account = input<string>();
  readonly workspace = input(false);
  readonly listedIssue = input<Issue | null>(null);
  readonly pane = input<string>();
  readonly paneChange = output<'chat' | 'list' | 'details'>();
  readonly issueLoaded = output<Issue>();
}

@Component({ selector: 'gw-elsewhere', template: '<p>Elsewhere</p>' })
class Elsewhere {}

const other = { ...JIRA, id: 'tc_2', name: 'other', baseUrl: 'https://other.atlassian.net' };
const github = { ...JIRA, id: 'tc_3', name: 'github', baseUrl: 'https://github.com', kind: 'github', label: 'GitHub' };
const second = { ...ISSUE, connectionId: other.id, title: 'The other refund task', status: 'Open', statusCategory: 'new' as const };
const stock = { ...ISSUE, key: 'ORD-485', title: 'Release the stock', status: 'To do', statusCategory: 'new' as const, type: 'Task' };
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
      provideRouter([{ matcher: taskWorkspaceMatcher, component: TaskWorkspacePage }, { path: 'elsewhere', component: Elsewhere }],
        withComponentInputBinding()),
      provideKitIcons(),
      { provide: EventStream, useValue: { on: () => () => undefined } },
      { provide: DevelopmentApi, useValue: { ...api,
        trackers: vi.fn().mockResolvedValue([]), agents: vi.fn().mockResolvedValue(AGENTS),
        summary: vi.fn().mockResolvedValue({ attention: 1, activeTasks: [] }),
        cachedIssues: vi.fn().mockResolvedValue({ items: [], syncedAt: null }),
        scopes: vi.fn(async (id: string) => id === github.id
          ? [{ key: 'acme/web', name: 'acme/web', folders: [] }]
          : [{ key: 'PAY', name: 'Payments', folders: [] }]),
      } },
    ],
  }).overrideComponent(TaskWorkspacePage, { remove: { imports: [TaskPage] }, add: { imports: [SelectedTask] } });
});

/** Only tasks that need you, in the filter dialog. */
async function needsYouOnly(root: HTMLElement, harness: RouterTestingHarness, on: boolean) {
  const form = root.querySelector('#work-filters form')!;
  form.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked = on;
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await harness.fixture.whenStable();
}

/** The toggles; All and Done are items of the More views menu. */
const views = (root: HTMLElement) => [...root.querySelectorAll<HTMLButtonElement>('.work-views > [data-view]')];
const view = (root: HTMLElement, id: string) => root.querySelector<HTMLButtonElement>(`.work-views [data-view="${id}"]`)!;
const moreViews = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('#work-more-views')!;
const viewsMenu = (root: HTMLElement) => root.querySelector<HTMLElement>('#work-views-menu')!;
const text = (element: Element) => element.textContent!.replace(/\s+/g, ' ').trim();
const loadMore = (root: HTMLElement) => [...root.querySelectorAll<HTMLButtonElement>('.work-queue button')]
  .find(button => text(button) === 'Load more tasks');

/** Shows a view as a person does: a toggle, or an item of More views after opening it. */
function showView(root: HTMLElement, id: string) {
  if (viewsMenu(root).contains(view(root, id))) moreViews(root).click();
  view(root, id).click();
}

async function open(url: string) {
  const harness = await RouterTestingHarness.create();
  await harness.navigateByUrl(url, TaskWorkspacePage);
  const root = harness.routeNativeElement!;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const rows = () => [...root.querySelectorAll<HTMLButtonElement>('.work-issue')];
  const pane = () => harness.routeDebugElement!.query(node => node.componentInstance instanceof SelectedTask)?.componentInstance as SelectedTask | undefined;
  return { harness, root, get, rows, pane };
}

it('keeps focus on a requested chat draft or delivery row and otherwise focuses the pane heading', async () => {
  const { get, pane, harness } = await open('/tasks?connection=tc_1&key=PAY-311');
  pane()!.paneChange.emit('details');
  await harness.fixture.whenStable();
  expect(document.activeElement).toBe(get('#work-details-title'));
  pane()!.paneChange.emit('chat');
  await harness.fixture.whenStable();
  expect(document.activeElement).toBe(get('#work-title'));
  pane()!.paneChange.emit('chat');
  get('#tk-reply-text').focus();
  await harness.fixture.whenStable();
  expect(document.activeElement).toBe(get('#tk-reply-text'));
  pane()!.paneChange.emit('details');
  get('#tk-staging').focus();
  await harness.fixture.whenStable();
  expect(document.activeElement).toBe(get('#tk-staging'));
});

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
  // The task page's header shows the list's copy of the issue until it reads its own.
  expect(pane()?.listedIssue()).toEqual(second);
});

it('shows the last lists at once when Tasks opens again and swaps in the synced ones when they are complete', async () => {
  const { harness, rows } = await open('/tasks/task?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  await harness.navigateByUrl('/elsewhere');
  let release!: (value: IssuePage) => void;
  api.issues.mockImplementation(q => q.connection === other.id ? Promise.resolve(page([second])) :
    q.cursor ? Promise.resolve(page([])) : new Promise(resolve => { release = resolve; }));
  const time = TestBed.inject(TimeService);
  const later = time.now() + LIST_FRESH_MS + 1000;
  vi.spyOn(time, 'now').mockReturnValue(later);
  await harness.navigateByUrl('/tasks/task?connection=tc_1&key=PAY-311', TaskWorkspacePage);
  const root = harness.routeNativeElement!;
  const titles = () => [...root.querySelectorAll<HTMLButtonElement>('.work-issue')].map(row => row.title).sort();
  const footer = () => text(root.querySelector('.work-list-footer')!);
  expect(titles()).toEqual([ISSUE.title, second.title, stock.title].sort());
  expect(root.querySelector('.work-queue')?.textContent).not.toContain('Loading tasks');
  expect(views(root).map(text)).toEqual(['To do 2', 'In progress 1', 'In review 0']);
  await vi.waitFor(() => expect(release).toBeDefined());
  expect(footer()).toContain('Syncing…');
  release(page([ISSUE]));
  await vi.waitFor(() => expect(titles()).toEqual([ISSUE.title, second.title].sort()));
  expect(footer()).toContain('Synced at');
  expect(views(root).map(text)).toEqual(['To do 1', 'In progress 1', 'In review 0']);
});

it('syncs the Jira list and counts on return without losing the search or repeating pending reads', async () => {
  api.connections.mockResolvedValue([JIRA, github]);
  const { rows, root, get, harness } = await open('/tasks/task?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(2));
  const search = get<HTMLInputElement>('#work-search');
  search.value = 'stock';
  search.dispatchEvent(new Event('input'));
  await harness.fixture.whenStable();
  let release!: (value: IssuePage) => void;
  api.issues.mockClear().mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('focus'));
  expect(api.issues).toHaveBeenCalledExactlyOnceWith({ connection: JIRA.id, scope: 'mine' });
  release(page([ISSUE, { ...stock, status: 'In Review', statusCategory: 'indeterminate' }]));
  await vi.waitFor(() => expect(views(root).map(text)).toEqual(['To do 0', 'In progress 1', 'In review 1']));
  expect(rows()).toHaveLength(1);
  expect(text(rows()[0])).toContain('In Review');
  expect(search.value).toBe('stock');
  await harness.navigateByUrl('/elsewhere');
  window.dispatchEvent(new Event('focus'));
  expect(api.issues).toHaveBeenCalledOnce();
});

it('polls visible Jira lists including Done and skips hidden windows', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  try {
    api.connections.mockResolvedValue([JIRA]);
    api.issues.mockImplementation(async q => page(q.scope === 'done' ? [] : [ISSUE]));
    const { harness } = await open('/tasks/task?connection=tc_1&key=PAY-311&status=done');
    await harness.fixture.whenStable();
    api.issues.mockClear();
    hidden.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(LIST_FRESH_MS);
    expect(api.issues).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await harness.fixture.whenStable();
    expect(api.issues.mock.calls.map(([q]) => q.scope).sort()).toEqual(['done', 'mine']);
    await vi.advanceTimersByTimeAsync(LIST_FRESH_MS);
    expect(api.issues).toHaveBeenCalledTimes(4);
    await harness.navigateByUrl('/elsewhere');
    await vi.advanceTimersByTimeAsync(LIST_FRESH_MS);
    expect(api.issues).toHaveBeenCalledTimes(4);
  } finally {
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it('leaves active work out of the counts until its issue is read, then counts it under its status', async () => {
  const offList = { ...stock, key: 'OPS-12', title: 'Rebuild jobs', status: 'Done', statusCategory: 'done' as const };
  api.runs.mockResolvedValue([run(), run({ id: 'ops', key: offList.key, title: offList.title, state: 'ready', plan: null })]);
  let answer!: (issue: Issue) => void;
  api.issue.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  const { root, rows } = await open('/tasks/task?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(api.issue).toHaveBeenCalledWith(JIRA.id, offList.key));
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  // Not a guess: no In progress row with an unknown status, only a sign that more may come.
  expect(rows().map(row => row.title)).not.toContain(offList.title);
  expect(views(root).map(text)).toEqual(['To do 2+', 'In progress 1+', 'In review 0+']);
  answer(offList);
  await vi.waitFor(() => expect(views(root).map(text)).toEqual(['To do 2', 'In progress 1', 'In review 0']));
  expect(rows().map(row => row.title)).not.toContain(offList.title);
});

it('keeps a running task reachable when its issue cannot be read', async () => {
  api.runs.mockResolvedValue([run(), run({ id: 'ops', key: 'OPS-12', title: 'Rebuild jobs', state: 'working', plan: null })]);
  api.issue.mockRejectedValue(new Error('Jira is offline'));
  const { root, rows } = await open('/tasks/task?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows().map(row => row.title)).toContain('Rebuild jobs'));
  expect(views(root).map(text)).toEqual(['To do 2', 'In progress 2', 'In review 0']);
  expect(api.issue).toHaveBeenCalledTimes(1);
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
  await needsYouOnly(root, harness, true);
  expect(rows()).toEqual([row()]);
  await refresh(review, { ...live, state: 'working', waiting: 'question' });
  expect(attention()?.title).toBe('Codex · Asked a question');
  await refresh(review, { ...live, state: 'working' });
  expect(attention()?.title).toBe('Claude Code · Ready for review');
  expect(activity()).toBeNull();
  await refresh({ ...live, state: 'working' });
  expect(rows()).toHaveLength(0);
  await needsYouOnly(root, harness, false);
  await refresh({ ...live, state: 'changed' }, { ...review, state: 'discarded' });
  expect(rows().every(button => !button.querySelector('[data-working-icon], [data-attention-icon]'))).toBe(true);
});

it('hides Load more when the remaining tasks belong to other status views', async () => {
  api.issues.mockImplementation(async q => q.connection === other.id ? page([second]) :
    q.cursor ? page([stock]) : page([ISSUE], 'backlog'));
  const { root, rows, harness } = await open('/tasks/task?connection=tc_1&key=PAY-311&status=progress');
  await vi.waitFor(() => expect(rows().map(row => row.title)).toEqual([ISSUE.title]));
  await harness.fixture.whenStable();
  expect(loadMore(root)).toBeUndefined();
  expect(api.issues).toHaveBeenCalledWith({ connection: JIRA.id, scope: 'mine', cursor: 'backlog' });
  expect(text(view(root, 'progress'))).toBe('In progress 1');

  showView(root, 'todo');
  await vi.waitFor(() => expect(loadMore(root)).toBeDefined());
  expect(rows().map(button => button.title)).toEqual([second.title]);
  loadMore(root)!.click();
  await vi.waitFor(() => expect(rows().map(button => button.title).sort()).toEqual([second.title, stock.title].sort()));
  expect(loadMore(root)).toBeUndefined();
});

it('finds the first search match and offers Load more for another distinct match', async () => {
  const laterStock = { ...stock, key: 'ORD-486', title: 'Check stock levels' };
  api.issues.mockImplementation(async q => {
    if (q.connection === other.id) return page([second]);
    if (q.cursor === 'sealed-jira-cursor') return page([ISSUE, stock], 'duplicate-page');
    if (q.cursor === 'duplicate-page') return page([stock], 'next-page');
    return q.cursor === 'next-page' ? page([laterStock]) : page([ISSUE], 'sealed-jira-cursor');
  });
  const { get, root, rows, harness } = await open('/tasks/task?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(2));
  const search = get<HTMLInputElement>('#work-search');
  search.value = 'stock';
  search.dispatchEvent(new Event('input'));
  await vi.waitFor(() => expect(rows().map(button => button.title)).toEqual([stock.title]));
  await vi.waitFor(() => expect(loadMore(root)).toBeDefined());
  const cursors = ['sealed-jira-cursor', 'duplicate-page', 'next-page'];
  expect(api.issues.mock.calls.filter(([q]) => q.cursor).map(([q]) => q.cursor)).toEqual(cursors);
  loadMore(root)!.click();
  await vi.waitFor(() => expect(rows().map(button => button.title)).toEqual([stock.title, laterStock.title]));
  expect(loadMore(root)).toBeUndefined();
  expect(api.issues.mock.calls.filter(([q]) => q.cursor).map(([q]) => q.cursor)).toEqual(cursors);
  search.value = '';
  search.dispatchEvent(new Event('input'));
  await harness.fixture.whenStable();
  expect(rows()).toHaveLength(4);
});

it('ends an empty filtered search when the tracker returns a cursor already read', async () => {
  api.runs.mockResolvedValue([]);
  api.issues.mockImplementation(async q => q.connection === other.id ? page([]) :
    q.cursor ? page([], 'unchanged') : page([ISSUE], 'unchanged'));
  const { root, rows, harness } = await open('/tasks?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(1));
  await needsYouOnly(root, harness, true);
  await vi.waitFor(() => expect(root.querySelector('.work-queue')?.textContent).toContain('No matching tasks'));
  await harness.fixture.whenStable();
  expect(api.issues.mock.calls.filter(([q]) => q.cursor).map(([q]) => q.cursor)).toEqual(['unchanged']);
  expect(loadMore(root)).toBeUndefined();
});

it('keeps a pending page buffered when the search is cleared and the page now matches', async () => {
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
  expect(loadMore(root)).toBeUndefined();
  release(page([stock], 'still-more'));
  await vi.waitFor(() => expect(loadMore(root)).toBeDefined());
  expect(rows().map(button => button.title)).toEqual([ISSUE.title]);
  expect(api.issues.mock.calls.filter(([q]) => q.cursor).map(([q]) => q.cursor)).toEqual(['first']);
});

it('reveals additional Done tasks without paging the open list', async () => {
  const done = { ...ISSUE, key: 'PAY-305', title: 'A done task', status: 'Done', statusCategory: 'done' as const };
  const laterDone = { ...done, key: 'PAY-306', title: 'Another done task' };
  api.issues.mockImplementation(async q => {
    if (q.connection === other.id) return page([]);
    if (q.scope === 'done') return q.cursor ? page([laterDone]) : page([done], 'next-done');
    return page([ISSUE]);
  });
  const { root, rows } = await open('/tasks/task?connection=tc_1&key=PAY-311&status=done');
  await vi.waitFor(() => expect(loadMore(root)).toBeDefined());
  expect(rows().map(button => button.title)).toEqual([done.title]);
  expect(api.issues).toHaveBeenCalledWith({ connection: JIRA.id, scope: 'done', cursor: 'next-done' });
  loadMore(root)!.click();
  await vi.waitFor(() => expect(rows().map(button => button.title)).toEqual([done.title, laterDone.title]));
  expect(loadMore(root)).toBeUndefined();
  expect(api.issues.mock.calls.filter(([q]) => q.cursor).map(([q]) => q.scope)).toEqual(['done']);
});

it('shows applied filters under search and removes each without changing the query, view or conversation', async () => {
  const { root, get, rows, pane, harness } = await open('/tasks/task?connection=tc_1&key=ORD-485&status=todo');
  await vi.waitFor(() => expect(rows()).toHaveLength(2));
  const search = get<HTMLInputElement>('#work-search');
  search.value = 'refund';
  search.dispatchEvent(new Event('input'));
  const trigger = get<HTMLButtonElement>('[aria-controls="work-filters"]');
  const [site, type] = root.querySelectorAll<HTMLSelectElement>('#work-filters select');
  const labels = () => [...root.querySelectorAll('.work-search + .gw-tag-list .gw-tag__label')].map(text);
  const remove = () => [...root.querySelectorAll<HTMLButtonElement>('.work-list-head .gw-tag__remove')];
  site.value = other.id;
  type.value = 'Bug';
  expect(root.querySelector('.work-list-head .gw-tag-list')).toBeNull();
  await needsYouOnly(root, harness, true);
  expect(labels()).toEqual(['Needs you', other.name, 'Bug']);
  expect(remove().map(button => button.getAttribute('aria-label'))).toEqual([
    'Remove Needs you filter', 'Remove ticket system filter: other', 'Remove issue type filter: Bug',
  ]);
  expect(rows()).toHaveLength(0);

  remove()[0].click();
  await harness.fixture.whenStable();
  expect(labels()).toEqual([other.name, 'Bug']);
  expect(document.activeElement).toBe(remove()[0]);
  expect(rows().map(row => row.title)).toEqual([second.title]);
  remove()[0].click();
  await harness.fixture.whenStable();
  expect(labels()).toEqual(['Bug']);
  expect(trigger.getAttribute('aria-label')).toBe('Filter tasks, Bug');
  remove()[0].click();
  await harness.fixture.whenStable();
  expect(root.querySelector('.work-list-head .gw-tag-list')).toBeNull();
  expect(trigger.getAttribute('aria-label')).toBe('Filter tasks');
  expect(document.activeElement).toBe(search);
  expect(search.value).toBe('refund');
  expect(view(root, 'todo').getAttribute('aria-pressed')).toBe('true');
  expect(rows().map(row => row.title)).toEqual([second.title]);
  expect(pane()?.key()).toBe(stock.key);
  trigger.click();
  expect(site.value).toBe('');
  expect(type.value).toBe('');
  expect(get<HTMLInputElement>('#work-filters input[type="checkbox"]').checked).toBe(false);
});

it('keeps a long filter label from wrapping under the pointer before the remove click', async () => {
  const name = 'international-customer-success-and-platform-engineering-atlassian-net';
  api.connections.mockResolvedValue([JIRA, { ...other, name }]);
  const { rows, get, harness } = await open('/tasks?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  get<HTMLSelectElement>('#work-filters select').value = other.id;
  get('#work-filters form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await harness.fixture.whenStable();
  expect(get('.work-list-head .gw-tag__label').title).toBe(name);
  const remove = get<HTMLButtonElement>('.work-list-head .gw-tag__remove');
  expect(remove.getAttribute('aria-label')).toContain(name);
  // The kit expands a focused tag. Letting mousedown focus it can move the button before mouseup.
  const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
  remove.dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
  remove.click();
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  expect(document.activeElement).toBe(get('#work-search'));
});

it('removes a solved reply from Needs you until a new turn needs attention', async () => {
  const reply = run({ state: 'ready', plan: { done: 2, total: 4, current: 'Choose a retry limit' } });
  api.runs.mockResolvedValue([reply]);
  const { root, rows, harness, pane } = await open('/tasks/task?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  await needsYouOnly(root, harness, true);
  expect(rows().map(row => row.title)).toEqual([ISSUE.title]);
  const store = TestBed.inject(DevelopmentStore);
  store.setReplySolved(reply, true);
  await harness.fixture.whenStable();
  expect(rows()).toHaveLength(0);
  expect(pane()?.key()).toBe(ISSUE.key);
  api.runs.mockResolvedValue([{ ...reply, seq: reply.seq + 1 }]);
  await store.refreshRuns();
  await harness.fixture.whenStable();
  expect(rows().map(row => row.title)).toEqual([ISSUE.title]);
});

it('filters by attention, status view and type while the selected conversation stays open', async () => {
  const { root, get, rows, pane, harness } = await open('/tasks/task?connection=tc_1&key=ORD-485');
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  await needsYouOnly(root, harness, true);
  expect(rows().map(row => row.title)).toEqual([ISSUE.title]);
  expect(text(get('.work-list-head .gw-tag-list'))).toBe('Needs you');
  expect(pane()?.key()).toBe(stock.key);
  await needsYouOnly(root, harness, false);
  view(root, 'todo').click();
  await vi.waitFor(() => expect(rows().map(row => row.title).sort()).toEqual([second.title, stock.title].sort()));
  const filters = root.querySelector('#work-filters form')!;
  const [, type] = filters.querySelectorAll('select');
  type.value = 'Bug';
  filters.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await harness.fixture.whenStable();
  expect(rows().map(row => row.title)).toEqual([second.title]);
  expect(pane()?.key()).toBe(stock.key);
  const search = get<HTMLInputElement>('#work-search');
  search.value = 'refund';
  search.dispatchEvent(new Event('input'));
  await harness.fixture.whenStable();
  const clear = get<HTMLButtonElement>('.work-list-head .gw-btn--link');
  expect(text(clear)).toBe('Clear all');
  clear.click();
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  expect(root.querySelector('.work-list-head .gw-tag-list')).toBeNull();
  expect(search.value).toBe('');
  expect(document.activeElement).toBe(search);
  expect(view(root, 'open').getAttribute('aria-checked')).toBe('true');
  expect(moreViews(root).getAttribute('aria-pressed')).toBe('true');
});

it('opens on the tasks that are not done and shows each status group under its own view', async () => {
  const review = { ...ISSUE, key: 'PAY-320', title: 'Ready for QA task', status: 'Ready for QA' };
  const done = { ...ISSUE, key: 'PAY-305', title: 'A done task', status: 'Done', statusCategory: 'done' as const };
  api.issues.mockImplementation(async q => q.connection === other.id ? page([second]) :
    q.scope === 'done' ? page([done]) : page([ISSUE, stock, review]));
  const { root, rows, harness } = await open('/tasks/task?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(4));
  const router = TestBed.inject(Router);
  expect(views(root).map(button => [button.dataset['view'], button.getAttribute('aria-pressed')])).toEqual([
    ['todo', 'false'], ['progress', 'false'], ['review', 'false']]);
  expect(views(root).map(text)).toEqual(['To do 2', 'In progress 1', 'In review 1']);
  expect([...viewsMenu(root).querySelectorAll('[role="menuitemradio"]')].map(item => [text(item.querySelector('.gw-menu__label')!),
    text(item.querySelector('.gw-menu__hint')!), item.getAttribute('aria-checked')])).toEqual([['All', '4', 'true'], ['Done', '', 'false']]);
  // The done list is read only once Done is shown.
  expect(api.issues.mock.calls.some(([q]) => q.scope === 'done')).toBe(false);
  showView(root, 'review');
  await vi.waitFor(() => expect(rows().map(row => row.title)).toEqual([review.title]));
  expect(router.parseUrl(router.url).queryParams['status']).toBe('review');
  showView(root, 'progress');
  await vi.waitFor(() => expect(rows().map(row => row.title)).toEqual([ISSUE.title]));
  showView(root, 'done');
  await vi.waitFor(() => expect(rows().map(row => row.title)).toEqual([done.title]));
  expect(api.issues).toHaveBeenCalledWith({ connection: JIRA.id, scope: 'done' });
  expect(view(root, 'done').textContent).toContain('1');
  showView(root, 'open');
  await vi.waitFor(() => expect(rows()).toHaveLength(4));
  expect(router.parseUrl(router.url).queryParams['status']).toBeUndefined();
  await harness.fixture.whenStable();
});

it('keeps To do, In progress and In review one click away and puts All and Done under More views', async () => {
  const done = { ...ISSUE, key: 'PAY-305', title: 'A done task', status: 'Done', statusCategory: 'done' as const };
  api.issues.mockImplementation(async q => q.connection === other.id ? page([second]) :
    q.scope === 'done' ? page([done]) : page([ISSUE, stock]));
  const { root, rows, harness } = await open('/tasks/task?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  const router = TestBed.inject(Router);
  const titles = () => rows().map(row => row.title).sort();
  const unfinished = titles();
  const trigger = moreViews(root);
  const menu = viewsMenu(root);
  expect(views(root).map(button => button.dataset['view'])).toEqual(['todo', 'progress', 'review']);
  expect(views(root).every(button => !button.closest('[hidden]'))).toBe(true);
  expect(menu.hidden).toBe(true);
  expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(trigger.getAttribute('aria-pressed')).toBe('true');
  expect(trigger.getAttribute('aria-label')).toBe('More views, All');

  trigger.click();
  await harness.fixture.whenStable();
  expect(menu.hidden).toBe(false);
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
  expect(items.map(item => item.querySelector('.gw-menu__label')!.textContent)).toEqual(['All', 'Done']);
  expect(document.activeElement).toBe(items[0]);

  // Done is the former Done view: the done list, read when it is shown.
  items[1].click();
  await vi.waitFor(() => expect(titles()).toEqual([done.title]));
  expect(menu.hidden).toBe(true);
  expect(document.activeElement).toBe(trigger);
  expect(api.issues).toHaveBeenCalledWith({ connection: JIRA.id, scope: 'done' });
  expect(router.parseUrl(router.url).queryParams['status']).toBe('done');
  expect(trigger.getAttribute('aria-pressed')).toBe('true');
  expect(trigger.getAttribute('aria-label')).toBe('More views, Done');

  // A toggle needs no menu, and More views is no longer the shown view.
  view(root, 'todo').click();
  await vi.waitFor(() => expect(titles()).toEqual([second.title, stock.title].sort()));
  expect(trigger.getAttribute('aria-pressed')).toBe('false');
  expect(trigger.getAttribute('aria-label')).toBe('More views');

  // All is the former Open view: every task that isn't done, not every status.
  trigger.click();
  await harness.fixture.whenStable();
  items[0].click();
  await vi.waitFor(() => expect(titles()).toEqual(unfinished));
  expect(titles()).not.toContain(done.title);
  expect(router.parseUrl(router.url).queryParams['status']).toBeUndefined();
  expect(items.map(item => item.getAttribute('aria-checked'))).toEqual(['true', 'false']);
  await harness.fixture.whenStable();
});

it('keeps the status views on one line with More views, moving a toggle that does not fit into its menu and back', async () => {
  let rowWidth = 320;
  let fit: () => void = () => undefined;
  const widths: Record<string, number> = { todo: 67, progress: 102, review: 88 };
  vi.stubGlobal('ResizeObserver', class {
    readonly callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) { this.callback = callback; }
    observe(element: Element) {
      if (element.classList.contains('work-views')) fit = () => this.callback([], this as unknown as ResizeObserver);
    }
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const width = this.classList.contains('work-views') ? rowWidth : this.classList.contains('gw-menu-host') ? 28 :
      this.parentElement?.classList.contains('work-views') ? widths[this.dataset['view'] ?? ''] ?? 0 : 0;
    return { x: 0, y: 0, top: 0, left: 0, bottom: 0, right: width, width, height: 0, toJSON: () => ({}) };
  });
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const { root, rows, harness } = await open('/tasks/task?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  const router = TestBed.inject(Router);
  const trigger = moreViews(root);
  root.querySelector<HTMLElement>('.work-views')!.style.columnGap = '6px';
  const inRow = () => views(root).filter(button => !button.hasAttribute('data-overflow')).map(button => button.dataset['view']);
  const menuItems = () => [...viewsMenu(root).children].map(item => item.getAttribute('data-view') ?? item.getAttribute('role'));
  const resize = async (width: number) => {
    rowWidth = width;
    fit();
    await harness.fixture.whenStable();
  };

  await resize(320);
  expect(inRow()).toEqual(['todo', 'progress', 'review']);
  expect(menuItems()).toEqual(['open', 'done']);
  // The toggles and More views take 285 of 300, but with the gaps between them 303.
  await resize(300);
  expect(inRow()).toEqual(['todo', 'progress']);
  expect(menuItems()).toEqual(['review', 'separator', 'open', 'done']);
  expect(trigger.getAttribute('aria-label')).toBe('More views, All');

  trigger.click();
  await harness.fixture.whenStable();
  const review = viewsMenu(root).querySelector<HTMLButtonElement>('[data-view="review"]')!;
  expect(review.getAttribute('role')).toBe('menuitemradio');
  expect(review.querySelector('.gw-menu__label')!.textContent).toBe('In review');
  expect(review.querySelector('.gw-menu__hint')!.textContent).toBe('0');
  review.click();
  await vi.waitFor(() => expect(router.parseUrl(router.url).queryParams['status']).toBe('review'));
  await harness.fixture.whenStable();
  expect(viewsMenu(root).hidden).toBe(true);
  expect(document.activeElement).toBe(trigger);
  expect(review.getAttribute('aria-checked')).toBe('true');
  expect(trigger.getAttribute('aria-pressed')).toBe('true');
  expect(trigger.getAttribute('aria-label')).toBe('More views, In review');

  await resize(180);
  expect(inRow()).toEqual(['todo']);
  expect(menuItems()).toEqual(['progress', 'review', 'separator', 'open', 'done']);

  // Widening the list brings the toggles back in order, the shown one pressed in the row.
  await resize(320);
  expect(inRow()).toEqual(['todo', 'progress', 'review']);
  expect(menuItems()).toEqual(['open', 'done']);
  expect(view(root, 'review').getAttribute('aria-pressed')).toBe('true');
  expect(trigger.getAttribute('aria-pressed')).toBe('false');
  expect(trigger.getAttribute('aria-label')).toBe('More views');
});

it('a done issue leaves All, stays under Done, and its finished work no longer needs you', async () => {
  const review = run({ id: 'run_review', state: 'ready', plan: null });
  api.runs.mockResolvedValue([review]);
  const doneIssue = { ...ISSUE, status: 'Done', statusCategory: 'done' as const };
  api.issues.mockImplementation(async q => q.connection === other.id ? page([second]) :
    q.scope === 'done' ? page([]) : page([ISSUE, stock]));
  api.issue.mockResolvedValue(doneIssue);
  const { root, rows, pane, harness } = await open('/tasks/task?connection=tc_1&key=ORD-485');
  const row = () => rows().find(button => button.title === ISSUE.title);
  await vi.waitFor(() => expect(row()?.querySelector('[data-attention-icon]')?.getAttribute('title')).toBe('Claude Code · Ready for review'));
  // The issue moves to Done: the open list no longer has it, and its run keeps it known.
  api.issues.mockImplementation(async q => q.connection === other.id ? page([second]) : page(q.scope === 'done' ? [] : [stock]));
  pane()!.issueLoaded.emit(doneIssue);
  harness.routeDebugElement!.injector.get(WorkspaceIssues).refresh();
  await vi.waitFor(() => expect(row()).toBeUndefined());
  showView(root, 'done');
  await vi.waitFor(() => expect(row()).toBeDefined());
  expect(row()!.querySelector('.work-issue-meta .gw-badge')?.textContent?.trim()).toBe('Done');
  expect(row()!.querySelector('[data-attention-icon]')).toBeNull();
  // A question still stops the run until it is answered.
  api.runs.mockResolvedValue([{ ...review, state: 'working', waiting: 'question' }]);
  await TestBed.inject(DevelopmentStore).refreshRuns();
  await harness.fixture.whenStable();
  expect(row()!.querySelector('[data-attention-icon]')?.getAttribute('title')).toBe('Claude Code · Asked a question');
});

it('an empty status view says so and leads back to the open tasks', async () => {
  const { root, rows, harness } = await open('/tasks/task?connection=tc_1&key=PAY-311&status=review');
  await vi.waitFor(() => expect(root.querySelector('.work-queue')?.textContent).toContain('No tasks in review'));
  expect(view(root, 'review').getAttribute('aria-pressed')).toBe('true');
  [...root.querySelectorAll('button')].find(button => button.textContent.trim() === 'Show open tasks')!.click();
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  await harness.fixture.whenStable();
  expect(view(root, 'open').getAttribute('aria-checked')).toBe('true');
  expect(document.activeElement).toBe(moreViews(root));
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

it('opens AI ticket creation from the command palette with its requested tracker', async () => {
  const { get } = await open('/tasks?dialog=new-issue&where=github');
  await vi.waitFor(() => expect(get<HTMLSelectElement>('#tk-new-destination')?.value).toBe(JSON.stringify([github.id, 'acme/web'])));
  expect(text(get('#tk-new[open] [role=tab][aria-selected=true]'))).toBe('Create with AI');
  const router = TestBed.inject(Router);
  await vi.waitFor(() => expect(router.parseUrl(router.url).queryParams['dialog']).toBeUndefined());
});

it('opens AI ticket creation from the workspace toolbar using the selected task’s tracker', async () => {
  const { get, pane } = await open('/tasks?connection=tc_1&key=PAY-311');
  await vi.waitFor(() => expect(pane()?.connection()).toBe(JIRA.id));
  get<HTMLButtonElement>('[aria-label="New ticket"]').click();
  await vi.waitFor(() => expect(get<HTMLSelectElement>('#tk-new-destination')?.value).toBe(JSON.stringify([JIRA.id, 'PAY'])));
  expect(text(get('#tk-new[open] [role=tab][aria-selected=true]'))).toBe('Create with AI');
});
