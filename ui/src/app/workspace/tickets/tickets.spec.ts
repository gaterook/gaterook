import { formatted } from './ticket-editor';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import { TaskView, empty, groupTasks, taskPage, taskUsage, toggle, type TaskRun } from './task-view';
import { NewTicket, type TicketOrigin } from './new-ticket';
import { Binding, Issue, Tasks, Ticket, TicketSettings, TicketsStore } from './tickets';
import { accountName } from './tickets-store';

const binding: Binding = {
  id: 'b',
  provider: 'github',
  host: 'github.com',
  account: 'demo',
  scopes: ['example/api'],
  checked: '2026-01-01T00:00:00Z',
  pending: false,
};
const issue: Issue = {
  id: 'b.2.3.4',
  source: 'github',
  key: 'api#4',
  scope: 'example/api',
  title: 'Auth checks',
  status: 'Open',
  type: 'Issue',
  phase: 'todo',
  revision: binding.checked,
  labels: ['backend'],
};
const news: Issue = {
  ...issue,
  id: 'j.1.1.1',
  scope: 'WEB',
  key: 'WEB-1',
  source: 'jira',
  title: 'News',
  sprints: [
    { id: 6, name: 'Next', state: 'future', startDate: '2026-02-01', endDate: '2026-03-01' },
    { id: 5, name: 'Current', state: 'active', startDate: '2026-01-01', endDate: '2026-02-01' },
  ],
};

/** A ticket that the person writes without an AI app. */
const byHand: TicketOrigin = {
  purpose: 'list',
  text: '',
  files: [],
  apps: [],
  preferred: '',
  sources: [],
};
function newTicket() {
  const f = TestBed.createComponent(NewTicket);
  f.componentRef.setInput('origin', byHand);
  return f;
}

describe('Workspace task filters', () => {
  it('says how much context is left only when it is little', () => {
    const run = { id: 'one', ticket: issue.id, agent: 'agent', status: 'Running', tokens: 83500 };
    const left = (contextLeft: number, contextSize = 200_000) => taskUsage({ ...run, usage: { contextLeft, contextSize } });
    expect(left(20_000)).toEqual({
      ...{ percent: 10, tone: 'danger', text: '20K left' },
      label: '20,000 of 200,000 tokens left',
    });
    expect(left(40_000)?.percent).toBe(20);
    expect(left(60_000)).toBeNull();
    // Only a reported value counts.
    expect(left(60, 50)).toBeNull();
    expect(taskUsage(run)).toBeNull();
    expect(taskUsage()).toBeNull();
  });
  it('groups a ticket only once and separates unplanned projects from the backlog', () => {
    const page = groupTasks([issue, news, { ...news, id: 'j.1.2.2', sprints: [] }], [], empty());
    expect(page.total).toBe(3);
    expect(page.groups.map((g) => g.title)).toEqual([
      'To do · Current',
      'To do · Backlog',
      'To do · Without sprints',
    ]);
    // Under its own tab a sprint needs no name of the stage.
    const alone = groupTasks([issue, news], [], { ...empty(), tab: 'To do' });
    expect(alone.groups.map((g) => g.title)).toEqual(['Current', 'Without sprints']);
  });
  it('pages after grouping and keeps full sprint totals across page boundaries', () => {
    const issues = Array.from({ length: 52 }, (_, index) => ({ ...news, id: String(index) }));
    const result = groupTasks([issue, ...issues], [], empty());
    const first = taskPage(result, 1, 50);
    const last = taskPage(result, 99, 50);
    expect(first.groups[0]).toMatchObject({ stage: 'To do', total: 52 });
    expect(first.groups[0].rows).toHaveLength(50);
    expect(last).toMatchObject({ page: 2, pages: 2, from: 51, to: 53 });
    expect(last.groups.map((g) => [g.title, g.rows.length, g.total])).toEqual([
      ['To do · Current', 2, 52],
      ['To do · Without sprints', 1, 1],
    ]);
    expect(last.groups[0].rows[0].issue.id).toBe('50');
    expect(taskPage(groupTasks([], [], empty()), 2, 50)).toMatchObject({
      groups: [],
      from: 0,
      to: 0,
    });
  });
  it('matches any value within a field and all fields together', () => {
    const choices = toggle(
      toggle(toggle({}, 'labels', 'frontend'), 'labels', 'backend'),
      'status',
      'Open',
    );
    expect(groupTasks([news, issue], [], { ...empty(), choices, query: 'API#4' }).total).toBe(1);
    expect(
      groupTasks([news, issue], [], { ...empty(), choices: { ...choices, status: ['Closed'] } })
        .total,
    ).toBe(0);
  });
  const work = (id: string, status: string, over: Partial<TaskRun> = {}): TaskRun => ({
    ...{ id, status, ticket: issue.id, agent: 'demo' },
    ...over,
  });
  /** The group of the only ticket, and the run that its row shows. */
  const placed = (ticket: Issue, runs: TaskRun[], opened?: string) => {
    const page = groupTasks([ticket], runs, empty(), new Map(opened ? [[ticket.id, opened]] : []));
    expect(page.counts).toEqual({ All: 1, [page.groups[0].stage]: 1 });
    return [page.groups[0].stage, page.groups[0].rows[0].run?.id];
  };
  it('puts each ticket into one group, by the run that says how it stands', () => {
    const [done, asks, busy] = [work('one', 'In review'), work('two', 'Needs you'), work('three', 'Running')];
    expect(placed(issue, [done, asks, busy])).toEqual(['In progress', 'two']);
    expect(placed(issue, [done, busy])).toEqual(['In progress', 'three']);
    expect(placed(issue, [done, busy], 'one')).toEqual(['In progress', 'three']);
    const again = work('four', 'In review');
    expect(placed(issue, [done, again])).toEqual(['In progress', 'four']);
    expect(placed(issue, [done, again], 'one')).toEqual(['In progress', 'one']);
    expect(placed(issue, [done, again], 'deleted')).toEqual(['In progress', 'four']);
    const reviewed: Issue = { ...issue, phase: 'active', status: 'In Review' };
    expect(placed(reviewed, [done, again])).toEqual(['In review', 'four']);
    // An attempt that failed says nothing about a task that another run has finished.
    expect(placed(issue, [done, work('late', 'Failed')])).toEqual(['In progress', 'one']);
    // A linked chat stands in while the ticket has no run of its own.
    const chat = work('chat', 'Stopped', { ticket: '', linked: issue.id });
    expect(placed(issue, [done, chat])).toEqual(['In progress', 'one']);
    expect(placed(issue, [chat])).toEqual(['In progress', 'chat']);
  });
  it('keeps merged work apart until its ticket is closed', () => {
    const closed: Issue = { ...issue, phase: 'done' };
    expect(placed(issue, [])).toEqual(['To do', undefined]);
    expect(placed(closed, [])).toEqual(['Done', undefined]);
    expect(placed(issue, [work('one', 'Merged')])).toEqual(['Merged', 'one']);
    expect(placed(closed, [work('one', 'Merged')])).toEqual(['Done', 'one']);
    expect(placed(closed, [work('one', 'Stopped')])).toEqual(['Done', 'one']);
    expect(placed(issue, [work('one', 'Stopped')])).toEqual(['In progress', 'one']);
    // An agent at work, or its question, brings a closed ticket back.
    for (const status of ['Needs you', 'Running'])
      expect(placed(closed, [work('one', 'Merged'), work('two', status)])).toEqual(['In progress', 'two']);
  });
  it('puts the tasks that need the person first in their stage', () => {
    const issues = ['g.1', 'g.2', 'g.3'].map((id) => ({ ...issue, id }));
    const runs = ['Running', 'Stopped', 'Needs you'].map((status, n) => work(status, status, { ticket: issues[n].id }));
    const page = groupTasks(issues, runs, empty());
    expect(page.groups.map(({ stage, rows }) => [stage, rows.map((row) => row.run?.id)])).toEqual([
      ['In progress', ['Needs you', 'Running', 'Stopped']],
    ]);
  });
  it('counts every group while one of them is on screen', () => {
    const issues = [issue, { ...issue, id: 'g.2' }, { ...issue, id: 'g.3', phase: 'done' as const }];
    const page = groupTasks(issues, [work('one', 'In review')], { ...empty(), tab: 'In progress' });
    expect(page.counts).toEqual({ All: 3, 'In progress': 1, 'To do': 1, Done: 1 });
    expect([page.total, page.groups.length]).toEqual([1, 1]);
    // The tab has the name of the only group already.
    expect(page.groups[0].title).toBe('');
  });
  it('honors a late startup preference without replacing a search or an explicit assignee', async () => {
    let finish!: (result: { value: boolean }) => void;
    const pending = new Promise<{ value: boolean }>((resolve) => (finish = resolve));
    window.workspace = {
      'preferences.get': async (p) =>
        (p as { id: string }).id === 'tasksMine' ? pending : { value: [] },
    };
    try {
      const search = new TaskView();
      const selected = new TaskView();
      const loading = Promise.all([search.load(), selected.load()]);
      search.update({ query: 'api', tab: 'Done' });
      selected.update({ choices: { assignees: ['You', 'Alex'] } });
      finish({ value: false });
      await loading;
      expect(search.current()).toEqual({ ...empty(), query: 'api', tab: 'Done' });
      expect(selected.current().choices.assignees).toEqual(['You', 'Alex']);
    } finally {
      delete window.workspace;
    }
  });
  it('stores a copy of the criteria and leaves the current view intact on delete', async () => {
    let stored: unknown = null;
    window.workspace = {
      'preferences.get': async (p) => ({
        value: (p as { id: string }).id === 'filters' ? stored : null,
      }),
      'preferences.save': async (input) => {
        stored = (input as { value: unknown }).value;
        return { value: stored };
      },
    };
    const view = new TaskView();
    await view.load();
    view.update({ source: 'jira' });
    expect(await view.save('  My view  ')).toBe(true);
    expect(view.matching()?.name).toBe('My view');
    expect(view.nameProblem(' ')).toBe('Enter a filter name.');
    expect(view.nameProblem('my VIEW ')).toContain('already in use');
    expect(await view.save('my VIEW')).toBe(false);
    view.update({ source: 'github' });
    expect(view.matching()).toBeUndefined();
    expect(view.saved()[0].view.source).toBe('jira');
    const next = new TaskView();
    await next.load();
    expect(next.saved()[0].name).toBe('My view');
    await view.remove('My view');
    delete window.workspace;
    expect(view.current().source).toBe('github');
  });
});

describe('Direct tracker workflows', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    window.workspace = {
      'preferences.get': async () => ({ value: null }),
      'integration.status': async () => ({ value: [binding] }),
      'issue.list': async () => ({ value: { issues: [issue], partial: false } }),
      'issue.get': async () => ({ value: { ...issue, description: 'Original body' } }),
      'issue.fields': async () => ({ value: {} }),
    };
  });
  afterEach(() => {
    delete window.workspace;
  });
  it('names the person after a connected account, with the letters of a full name', () => {
    const store = TestBed.inject(TicketsStore);
    expect(store.avatar('You')).toBe('You');
    const jira = { ...binding, id: 'j', provider: 'jira', account: 'Sam Lee' } as const;
    store.bindings.set([{ ...binding, account: 'sam-lee-dev' }]);
    expect([store.me(), store.avatar('You'), store.avatar('Kim')]).toEqual([
      'sam-lee-dev',
      'sam-lee-dev',
      'Kim',
    ]);
    store.bindings.set([{ ...binding, account: 'sam-lee-dev' }, jira]);
    expect(store.me()).toBe('Sam Lee');
    store.bindings.set([
      { ...binding, account: 'sam-lee-dev' },
      { ...jira, pending: true },
    ]);
    expect(store.me()).toBe('sam-lee-dev');
    expect([accountName({ ...binding, account: 'sam' }), accountName(jira)]).toEqual([
      '@sam',
      'Sam Lee',
    ]);
  });
  it('prefers explicit project assignment to suggested projects and names every match', async () => {
    const f = TestBed.createComponent(Tasks);
    f.componentInstance.clear();
    const project = {
      folders: [],
      sources: ['github:example/api'],
      assignee: '',
      status: '',
      keyword: '',
      memory: '',
      revision: 1,
    };
    f.componentRef.setInput('projects', [
      { ...project, id: 'a', name: 'First' },
      { ...project, id: 'b', name: 'Second' },
    ]);
    await f.componentInstance.store.refresh();
    expect(f.componentInstance.locations().get(issue.id)).toEqual({
      text: '2 matching projects',
      title: 'First, Second',
    });
    f.componentRef.setInput('assignments', { [issue.id]: 'b' });
    expect(f.componentInstance.locations().get(issue.id)?.text).toBe('Second');
  });
  it('starts with my assignments and toggles people independently, including unassigned', async () => {
    const rows = [['Alice', 'You'], ['Bob'], [], ['You']].map((assignees, n) => ({
      ...issue,
      id: 'b.' + n,
      assignees,
      reporter: 'You',
    }));
    window.workspace!['issue.list'] = async () => ({ value: { issues: rows, partial: false } });
    const f = TestBed.createComponent(Tasks);
    const c = f.componentInstance;
    await c.store.refresh();
    f.detectChanges();
    await f.whenStable();
    const button = (name: string) => f.nativeElement.querySelector(`button[aria-label="${name}"]`);
    expect(c.results().total).toBe(2);
    expect(button('Assigned to me').getAttribute('aria-pressed')).toBe('true');
    button('Bob').click();
    expect(c.results().total).toBe(3);
    button('Assigned to me').click();
    expect(c.results().total).toBe(1);
    button('Bob').click();
    expect(c.results().total).toBe(4);
    button('Unassigned').click();
    expect(c.groups()[0].rows.map((r) => r.issue.id)).toEqual(['b.2']);
    expect(c.store.issues()).toHaveLength(4);
  });
  it('shows the ticket that a search names, whatever the filters say and whether a list has it', async () => {
    const other = { ...issue, id: 'b.1', key: 'api#1', assignees: ['Bob'] };
    const far = { ...issue, id: 'b.9', key: 'api#9', title: 'An old one', assignees: ['Bob'] };
    const resolve = vi.fn(async (_input: object): Promise<object> => ({ value: { id: far.id } }));
    Object.assign(window.workspace!, {
      'issue.list': async () => ({ value: { issues: [issue, other], partial: false } }),
      'issue.resolve': resolve,
      'issue.get': async () => ({ value: far }),
    });
    const f = TestBed.createComponent(Tasks);
    const c = f.componentInstance;
    await c.store.refresh();
    const keys = () => c.groups().flatMap((g) => g.rows.map((r) => r.issue.key));
    const search = (query: string) => {
      c.view.update({ query });
      f.detectChanges();
    };
    const empty = () => f.nativeElement.querySelector('.gw-empty')?.textContent.trim();
    c.view.update({ choices: { assignees: ['You'] }, tab: 'Running' });
    search('api#1');
    expect(keys()).toEqual(['api#1']);
    search('api#9');
    expect(empty()).toMatch(/^Looking for api#9…/);
    await vi.waitFor(() => expect(keys()).toEqual(['api#9']));
    f.detectChanges();
    expect(f.nativeElement.querySelector('.studio-row').textContent).toContain('An old one');
    expect(c.results().total).toBe(1);
    expect(c.store.issues()).toHaveLength(2);
    resolve.mockResolvedValue({ value: { id: '' } });
    search('api#404');
    await c.named.ask();
    f.detectChanges();
    expect(empty()).toMatch(/^No matching work/);
    resolve.mockResolvedValue({ error: 'AUTH_REQUIRED' });
    search('api#405');
    await c.named.ask();
    f.detectChanges();
    expect(empty()).toContain('api#405: Reconnect this account in Settings.');
  });
  it('paginates filtered rows, keeps the page on refresh and resets on criteria and size changes', async () => {
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      ...issue,
      id: 'b.' + index,
      title: 'Ticket ' + index,
      assignees: ['You'],
    }));
    window.workspace!['issue.list'] = async () => ({ value: { issues: rows, partial: false } });
    const f = TestBed.createComponent(Tasks);
    const c = f.componentInstance;
    await c.store.refresh();
    f.detectChanges();
    await f.whenStable();
    expect(f.nativeElement.querySelectorAll('.studio-row')).toHaveLength(50);
    expect(c.results().total).toBe(1000);
    f.nativeElement.querySelector('button[aria-label="Next page"]').click();
    await c.store.refresh();
    f.detectChanges();
    expect(c.page().from).toBe(51);
    expect(c.groups()[0].rows[0].issue.title).toBe('Ticket 50');
    f.nativeElement.querySelector('button[aria-label="Page 20"]').click();
    f.detectChanges();
    expect(c.page().from).toBe(951);
    expect(f.nativeElement.querySelector('button[aria-label="Next page"]').disabled).toBe(true);
    c.view.pageSize.set(25);
    expect(c.page()).toMatchObject({ page: 1, pages: 40 });
    c.goTo(4, true);
    c.view.update({ query: 'Ticket 999' });
    expect(c.page()).toMatchObject({ page: 1, pages: 1, from: 1, to: 1 });
    c.clear();
    c.goTo(20, false);
    c.toggleChoice('assignees', 'You');
    expect(c.page().page).toBe(1);
  });
  it('only opens browser sign-in after the native capability and an explicit action', async () => {
    const pending = { ...binding, pending: true, method: 'signin' };
    const begin = vi.fn(async () => ({ value: [pending] }));
    window.workspace!['integration.begin'] = begin;
    window.workspace!['integration.status'] = async () => ({ value: [] });
    const f = TestBed.createComponent(TicketSettings);
    f.detectChanges();
    await f.whenStable();
    const c = f.componentInstance;
    const login = f.nativeElement.querySelector(
      '[data-system="GitHub"] button',
    ) as HTMLButtonElement;
    expect(login.disabled).toBe(true);
    expect(login.getAttribute('aria-description')).toContain('unavailable');
    await c.signIn('github');
    expect(begin).not.toHaveBeenCalled();
    expect(f.nativeElement.textContent).not.toContain('Local preview');
    f.componentRef.setInput('simulated', true);
    f.componentRef.setInput('browserAuth', true);
    f.detectChanges();
    expect(login.disabled).toBe(false);
    expect(f.nativeElement.textContent).toContain('Local preview');
    expect(begin).not.toHaveBeenCalled();
    login.click();
    await vi.waitFor(() => expect(c.mode).toBe('review'));
    expect(begin).toHaveBeenCalledExactlyOnceWith({ provider: 'github', method: 'signin' });
    expect(c.store.bindings()).toEqual([]);
    expect(c.selectedScopes).toEqual(pending.scopes);
  });
  it('keeps acceptance criteria as literal text', async () => {
    const description = 'Brief\nAcceptance criteria\n- <script>\n- Another item';
    window.workspace!['issue.get'] = async () => ({ value: { ...issue, description } });
    const f = TestBed.createComponent(Ticket);
    f.componentRef.setInput('ticketId', issue.id);
    const c = f.componentInstance;
    await c.store.refresh();
    f.detectChanges();
    await c.reload();
    f.detectChanges();
    expect(c.brief()).toEqual({ text: 'Brief', criteria: ['<script>', 'Another item'] });
    expect(f.nativeElement.querySelector('.studio-bullets script')).toBeNull();
    expect(c.facts(news)).toContainEqual(['Sprint', 'Current']);
  });
  it('cancels a staged credential but never disconnects an accepted one', async () => {
    const proposed = { ...binding, pending: true };
    window.workspace!['integration.begin'] = async () => ({ value: [proposed] });
    window.workspace!['integration.result'] = async () => ({ value: [binding] });
    const disconnect = vi.fn(async () => ({ value: [] }));
    window.workspace!['integration.disconnect'] = disconnect;
    const f = TestBed.createComponent(TicketSettings);
    f.detectChanges();
    await f.whenStable();
    const c = f.componentInstance;
    c.open('github', 'connect');
    c.scope = 'example/api';
    await c.confirm();
    expect(c.mode).toBe('review');
    await c.confirm();
    expect(disconnect).not.toHaveBeenCalled();
    c.open('github', 'review', proposed);
    f.detectChanges();
    c.dialog().close();
    await f.whenStable();
    expect(disconnect).toHaveBeenCalledWith({ id: 'b' });
  });
  it('rejects a late page after disconnect', async () => {
    let resolve!: (r: { value: object }) => void;
    const delayed = new Promise<{ value: object }>((done) => (resolve = done));
    window.workspace!['issue.list'] = () => delayed;
    window.workspace!['integration.disconnect'] = async () => ({ value: [] });
    const store = TestBed.inject(TicketsStore);
    const refresh = store.refresh();
    await Promise.resolve();
    await Promise.resolve();
    window.workspace!['integration.status'] = async () => ({ value: [] });
    await store.configure('integration.disconnect', { id: 'b' });
    resolve({ value: { issues: [issue], partial: false } });
    await refresh;
    expect(store.issues()).toEqual([]);
  });
  it('keeps summaries on a brief outage and clears them on revocation', async () => {
    const store = TestBed.inject(TicketsStore);
    await store.refresh();
    expect(store.issues()).toEqual([issue]);
    window.workspace!['issue.list'] = async () => ({ error: 'UNAVAILABLE' });
    await store.refresh();
    expect(store.issues()).toEqual([issue]);
    expect(store.warnings().length).toBe(1);
    window.workspace!['issue.list'] = async () => ({ error: 'DENIED' });
    await store.refresh();
    expect(store.issues()).toEqual([]);
    expect(store.visible(issue)).toBe(false);
  });
  it('sends a sprint as a field of its own and keeps preview images out of real requests', async () => {
    const account = {
      ...binding,
      id: 'j',
      provider: 'jira',
      host: 'example.atlassian.net',
      scopes: ['WEB'],
    };
    window.workspace!['integration.status'] = async () => ({ value: [account] });
    window.workspace!['issue.fields'] = async () => ({
      value: {
        types: [{ id: '5', name: 'Task' }],
        assignees: [{ id: 'unassigned', name: 'Unassigned' }],
        sprints: [{ id: 6, name: 'Current', state: 'active' }],
      },
    });
    const create = vi.fn(async () => ({ error: 'DENIED' }));
    window.workspace!['issue.create'] = create;
    const f = newTicket();
    const c = f.componentInstance;
    await c.store.refresh();
    f.detectChanges();
    await f.whenStable();
    await c.destination('WEB');
    f.detectChanges();
    // Jira supports full rich Markdown formatting converted to ADF, plus file attachments.
    const tools = f.nativeElement.querySelectorAll('.studio-format button');
    expect(Array.from<Element>(tools).map((tool) => tool.getAttribute('aria-label'))).toEqual([
      'Heading',
      'Bold',
      'Italic',
      'Strikethrough',
      'Inline code',
      'Code block',
      'Quote',
      'Info panel',
      'Bulleted list',
      'Numbered list',
      'Task list',
      'Link',
      'Attach files',
    ]);
    expect(f.nativeElement.querySelector('#value-assignees').textContent).toBe('Automatic');
    expect(f.nativeElement.querySelector('#value-sprint').textContent).toBe('Backlog');
    c.fields.update((picks) => ({ ...picks, sprint: '6' }));
    f.detectChanges();
    expect(f.nativeElement.querySelector('#value-sprint').textContent).toBe('Current');
    c.summary.set('Preview');
    await c.create();
    expect(create).toHaveBeenCalledWith({
      id: 'j',
      scope: 'WEB',
      title: 'Preview',
      description: '',
      type: '5',
      priority: '',
      milestone: '',
      sprint: '6',
      assignees: [],
      labels: [],
      components: [],
      versions: [],
    });
  });
  it('blocks duplicate create requests after an unknown outcome', async () => {
    const create = vi.fn(async () => ({ error: 'OUTCOME_UNKNOWN' }));
    window.workspace!['issue.create'] = create;
    const f = newTicket();
    await f.componentInstance.store.refresh();
    f.detectChanges();
    await f.whenStable();
    const c = f.componentInstance;
    await c.destination('example/api');
    c.summary.set('Test');
    await c.create();
    await c.create();
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('preserves title and description when create fails', async () => {
    window.workspace!['issue.create'] = async () => ({ error: 'DENIED' });
    const f = newTicket();
    await f.componentInstance.store.refresh();
    f.detectChanges();
    await f.whenStable();
    const c = f.componentInstance;
    await c.destination('example/api');
    c.summary.set('Test');
    c.body.set('Body');
    await c.create();
    expect(c.error()).toContain('Access denied');
    expect(c.summary()).toBe('Test');
    expect(c.body()).toBe('Body');
  });
});

describe('Ticket writer', () => {
  it('keeps formatting literal and rejects credentials, relative URLs and active schemes', () => {
    expect(formatted('bold', 'important', '')).toBe('**important**');
    expect(formatted('list-ordered', 'one\ntwo', '')).toBe('1. one\n2. two');
    expect(formatted('link', 'docs', 'https://example.org/docs')).toBe(
      '[docs](<https://example.org/docs>)',
    );
    for (const link of ['javascript:alert(1)', '/relative', 'https://name:password@example.org']) {
      expect(formatted('link', 'docs', link)).toBe('');
    }
  });
  it('uses single and multiple selection controls with provider choices', async () => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    window.workspace = {
      'integration.status': async () => ({ value: [binding] }),
      'issue.list': async () => ({ value: { issues: [], partial: false } }),
      'issue.fields': async () => ({
        value: {
          labels: [
            { id: 'one', name: 'One' },
            { id: 'two', name: 'Two' },
          ],
          assignees: [{ id: 'demo', name: 'Demo' }],
          milestones: [{ id: '1', name: 'Milestone 1' }],
        },
      }),
    };
    const f = newTicket();
    await f.componentInstance.store.refresh();
    f.detectChanges();
    await f.whenStable();
    f.detectChanges();
    const pick = (field: string, id: string) => {
      const list: HTMLElement = f.nativeElement.querySelector('#ticket-' + field);
      // A menu with several choices stays open.
      if (list.hidden) f.nativeElement.querySelector(`[aria-controls="${list.id}"]`).click();
      list.querySelector<HTMLElement>(`[data-value="${id}"]`)!.click();
      f.detectChanges();
      return f.nativeElement.querySelector('#value-' + field).textContent;
    };
    await vi.waitFor(() => {
      f.detectChanges();
      expect(f.nativeElement.querySelectorAll('.studio-property')).toHaveLength(3);
    });
    expect(pick('labels', 'one')).toBe('One');
    expect(pick('labels', 'two')).toBe('One, Two');
    expect(pick('labels', 'two')).toBe('One');
    expect(pick('milestone', '1')).toBe('Milestone 1');
    expect(pick('milestone', '')).toBe('No milestone');
    expect(f.componentInstance.fields()).toMatchObject({ labels: ['one'], milestone: '' });
    expect(f.nativeElement.querySelector('[aria-label="Format description"]')).toBeTruthy();
    delete window.workspace;
  });
});
