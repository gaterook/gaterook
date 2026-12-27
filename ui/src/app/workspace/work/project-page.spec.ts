import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toasts } from '../../kit/toast';
import { workspaceIcons } from '../icons';
import type { Project, Run } from '../model';
import { TicketsStore, type Binding, type Issue } from '../tickets/tickets-store';
import { ProjectPage } from './project-page';

const project: Project = {
  id: 'pay',
  name: 'Payments',
  folders: ['f-pay', 'f-web'],
  sources: ['jira:PAY', 'github:acme/web'],
  assignee: '',
  status: '',
  keyword: '',
  memory: '',
  revision: 1,
};
const other: Project = { ...project, id: 'web', name: 'Web', folders: ['f-web'], sources: [] };
const jira: Binding = {
  id: 'j',
  provider: 'jira',
  host: 'acme.atlassian.net',
  account: 'Sam Lee',
  scopes: ['PAY', 'OPS'],
  scopeNames: { PAY: 'Payments', OPS: 'Operations' },
  checked: '',
  pending: false,
};
const github: Binding = {
  ...jira,
  id: 'g',
  provider: 'github',
  host: 'github.com',
  account: 'sam',
  scopes: ['acme/web', 'acme/payments'],
  scopeNames: {},
};
const issue = (key: string, title: string, over: Partial<Issue> = {}): Issue => ({
  id: 'j.' + key,
  source: 'jira',
  scope: key.split('-')[0],
  key,
  title,
  status: 'To do',
  type: 'Task',
  phase: 'todo',
  revision: '2026-01-01T00:00:00Z',
  ...over,
});
const issues = [
  issue('PAY-1', 'Retry refunds', { assignees: ['You'] }),
  issue('PAY-2', 'Export the ledger', { assignees: ['Kim'], status: 'In progress' }),
  issue('OPS-1', 'Rotate the logs'),
  issue('PAY-3', 'Round the totals'),
];
const pull = issue('web#4', 'Wrong time zone', {
  id: 'g.web#4',
  source: 'github',
  scope: 'acme/web',
  status: 'Open',
});
const run = (id: string, over: Partial<Run> = {}): Run => ({
  id,
  title: id,
  ticket: '',
  linked: '',
  project: 'pay',
  agent: 'codex',
  model: '',
  effort: '',
  mode: 'manual',
  status: 'Done',
  revision: 1,
  branch: '',
  base: '',
  repository: 'payments',
  tokens: 0,
  updated: '2026-01-02T00:00:00Z',
  messages: 2,
  ...over,
});

describe('Project page', () => {
  let fixture: ComponentFixture<ProjectPage>;
  let store: TicketsStore;
  let host: HTMLElement;
  let bindings: Binding[];
  let lost: Issue;
  const save = vi.fn(async (input: object) => ({ value: input }));
  const assign = vi.fn<(id: string) => void>();
  const changed = vi.fn<() => void>();

  const text = (selector: string) =>
    Array.from(document.querySelectorAll(selector), (e) =>
      e.textContent.replace(/\s+/g, ' ').trim(),
    );
  /** The groups of work with the titles of their rows. */
  const groups = () => {
    fixture.detectChanges();
    return Object.fromEntries(
      Array.from(host.querySelectorAll('.studio-project-group'), (group) => [
        group.getAttribute('aria-label'),
        Array.from(group.querySelectorAll('.studio-row .gw-text-h3'), (title) => title.textContent.trim()),
      ]),
    );
  };
  const button = (label: string) =>
    Array.from(document.querySelectorAll('button')).find(
      (b) => (b.getAttribute('aria-label') ?? b.textContent.trim()) === label,
    )!;
  const until = (check: () => void) =>
    vi.waitFor(() => {
      fixture.detectChanges();
      check();
    });
  async function show(inputs: Record<string, unknown> = {}) {
    fixture = TestBed.createComponent(ProjectPage);
    host = fixture.nativeElement;
    document.body.append(host);
    const all = {
      project,
      projects: [project, other],
      folders: { 'f-pay': 'payments', 'f-web': 'web' },
      ...inputs,
    };
    for (const [name, value] of Object.entries(all)) fixture.componentRef.setInput(name, value);
    fixture.componentInstance.assign.subscribe(assign);
    fixture.componentInstance.changed.subscribe(changed);
    fixture.detectChanges();
    store = TestBed.inject(TicketsStore);
    await store.refresh();
    fixture.detectChanges();
  }

  beforeEach(() => {
    bindings = [jira, github];
    lost = issue('PAY-9', 'An older ticket');
    window.workspace = {
      'integration.status': async () => ({ value: bindings }),
      'issue.list': async (input: object) => ({
        value: { issues: (input as { id: string }).id === 'j' ? issues : [pull], partial: false },
      }),
      'issue.get': async () => ({ value: lost }),
      'repository.origins': async () => ({ value: { 'f-web': 'acme/web' } }),
      'project.save': save,
    };
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
    for (const mock of [save, assign, changed]) mock.mockClear();
  });

  it('names its folders after what they are', async () => {
    await show({ project: { ...project, defaultBranches: { 'f-pay': 'release/2' } } });
    expect(text('li [title="Default branch: release/2"]')).toEqual(['release/2']);
    expect(text('.gw-card__title')[0]).toBe('Repositories 2');
    fixture.componentRef.setInput('branchless', { 'f-web': true });
    fixture.detectChanges();
    expect(text('.gw-card__title')[0]).toBe('Folders 2');
    const icons = Array.from(host.querySelectorAll('li.studio-meta > svg'), (icon) =>
      icon.classList.contains('lucide-folder-git-2'),
    );
    expect(icons).toEqual([true, false]);
  });

  it('sorts the work into tasks of its own, suggestions and chats', async () => {
    await show({
      assignments: { 'j.PAY-1': 'pay', 'j.PAY-3': 'web', 'j.OPS-1': 'pay' },
      runs: [
        run('Older chat'),
        run('Newer chat'),
        run('Chat of another project', { project: 'web' }),
        run('OPS-1 · Rotate the logs', {
          ticket: 'j.OPS-1',
          status: 'Needs you',
          updated: '2026-01-05T00:00:00Z',
        }),
      ],
    });
    expect(groups()).toEqual({
      'Project tasks': ['Rotate the logs', 'Retry refunds'],
      'Suggested tasks': ['Export the ledger', 'Wrong time zone'],
      Chats: ['Newer chat', 'Older chat'],
    });
    expect(text('[aria-label="Project tasks"] .studio-sprint-heading button')).toEqual(['In progress1', 'To do1']);
    // A project that no longer exists keeps no ticket away from the others.
    fixture.componentRef.setInput('assignments', { 'j.PAY-3': 'gone' });
    expect(groups()['Suggested tasks']).toContain('Round the totals');
  });
  it('shows a ticket of its own that the loaded lists leave out', async () => {
    await show({ assignments: { 'j.PAY-9': 'pay' } });
    await until(() => expect(groups()['Project tasks']).toEqual(['An older ticket']));
  });
  it('asks for a few of its own tickets one by one, in every project anew', async () => {
    const get = vi.fn(async (_input: object) => ({ error: 'UNAVAILABLE' }));
    window.workspace!['issue.get'] = get;
    const mine = (name: string) => Array.from({ length: 12 }, (_, i) => `j.${name}-${i + 20}`);
    const assignments = Object.fromEntries([
      ...mine('PAY').map((id) => [id, 'pay']),
      ...mine('OPS').map((id) => [id, 'web']),
    ]);
    await show({ assignments });
    await until(() => expect(get).toHaveBeenCalledTimes(10));
    fixture.componentRef.setInput('project', other);
    await until(() => expect(get).toHaveBeenCalledTimes(20));
    const asked = get.mock.calls.map(([input]) => (input as { id: string }).id);
    expect(asked).toEqual([...mine('PAY').slice(0, 10), ...mine('OPS').slice(0, 10)]);
    fixture.componentRef.setInput('project', project);
    fixture.detectChanges();
    expect(get).toHaveBeenCalledTimes(20);
  });
  it('narrows the work by words and by where it comes from', async () => {
    await show({ runs: [run('Refund chat')] });
    const kinds = text('#project-kind label');
    expect(kinds).toEqual(['All work', 'Jira', 'GitHub', 'Chats']);
    const field = host.querySelector<HTMLInputElement>('#query')!;
    field.value = 'refund';
    field.dispatchEvent(new Event('input'));
    expect(groups()).toEqual({ 'Suggested tasks': ['Retry refunds'], Chats: ['Refund chat'] });
    host.querySelector<HTMLInputElement>('input[value=GitHub]')!.click();
    expect(groups()).toEqual({});
    expect(host.textContent).toContain('No matching work');
    button('Clear filters').click();
    expect(Object.keys(groups())).toEqual(['Suggested tasks', 'Chats']);
    expect(field.value).toBe('');
    expect(document.activeElement).toBe(field);
  });
  it('starts another project without the search of this one', async () => {
    await show();
    const field = host.querySelector<HTMLInputElement>('#query')!;
    field.value = 'ledger';
    field.dispatchEvent(new Event('input'));
    expect(groups()['Suggested tasks']).toEqual(['Export the ledger']);
    fixture.componentRef.setInput('project', { ...other, sources: ['jira:OPS'] });
    expect(groups()).toEqual({ 'Suggested tasks': ['Rotate the logs'] });
    expect(field.value).toBe('');
  });
  it('sums up the folders and the sources', async () => {
    await show();
    expect(text('.studio-project-map li')).toEqual(['payments Primary', 'web']);
    await until(() =>
      expect(text('.studio-source-line')).toEqual(['Jira PAY', 'GitHub 1 of 2 repos · web']),
    );
    bindings = [jira];
    await store.refresh();
    fixture.detectChanges();
    expect(text('.studio-source-line')[1]).toBe('GitHub Connect GitHub');
    expect(text('#project-kind label')).toEqual(['All work', 'Jira', 'Chats']);
  });
  it('connects a ticket system without leaving the page', async () => {
    bindings = [jira];
    const list = vi.spyOn(TestBed.inject(TicketsStore), 'refresh');
    await show({ browserAuth: true });
    // The window reads nothing on its own.
    expect(list).toHaveBeenCalledOnce();
    const connect = button('Connect GitHub');
    expect(connect.getAttribute('aria-haspopup')).toBe('dialog');
    connect.focus();
    connect.click();
    fixture.detectChanges();
    const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(dialog.querySelector('.gw-dialog__title')?.textContent?.trim()).toBe(
      'Connect GitHub Issues',
    );
    expect(dialog.textContent).toContain('Sign in with GitHub');
    dialog.querySelector<HTMLButtonElement>('[aria-label^="Close"]')!.click();
    await until(() => expect(document.activeElement).toBe(connect));
    // The button leaves with the missing connection, so the keyboard goes on from what took its place.
    connect.click();
    bindings = [jira, github];
    await store.refresh();
    fixture.detectChanges();
    dialog.close();
    await until(() =>
      expect(document.activeElement).toBe(host.querySelector('[data-system=GitHub] button')),
    );
    expect(document.activeElement?.textContent).not.toContain('Connect');
  });
  it('keeps a suggestion here and goes on from its row', async () => {
    await show();
    button('Add PAY-2 to this project').click();
    expect(assign).toHaveBeenCalledExactlyOnceWith('j.PAY-2');
    fixture.componentRef.setInput('assignments', { 'j.PAY-2': 'pay' });
    await until(() => expect(groups()['Project tasks']).toEqual(['Export the ledger']));
    await until(() => expect(document.activeElement?.getAttribute('href')).toBe('#task/j.PAY-2'));
  });
  it('adds any ticket that has no project', async () => {
    await show({ assignments: { 'j.PAY-1': 'pay', 'j.PAY-3': 'web' } });
    button('Add task').click();
    await until(() => expect(text('#match-count')).toEqual(['3 tasks']));
    const options = text('#matches button');
    expect(options.some((o) => o.includes('Rotate the logs'))).toBe(true);
    expect(options.some((o) => /Retry refunds|Round the totals/.test(o))).toBe(false);
  });
  it('tells an empty project from one that is still loading', async () => {
    let answer!: (reply: { value: unknown }) => void;
    window.workspace!['issue.list'] = () => new Promise((resolve) => (answer = resolve));
    bindings = [jira];
    fixture = TestBed.createComponent(ProjectPage);
    host = fixture.nativeElement;
    document.body.append(host);
    fixture.componentRef.setInput('project', other);
    void TestBed.inject(TicketsStore).refresh();
    await until(() => expect(host.textContent).toContain('Loading tasks…'));
    expect(host.textContent).not.toContain('No work yet');
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    answer({ value: { issues: [], partial: false } });
    await until(() => expect(host.textContent).toContain('No work yet'));
    button('Set up task sources').click();
    await until(() => expect(document.querySelector('dialog[open] #project-sources')).toBeTruthy());
  });

  describe('Task sources', () => {
    const open = async (inputs: Record<string, unknown> = {}) => {
      await show(inputs);
      button('Manage task sources').click();
      await until(() =>
        expect(document.querySelector('dialog[open] [data-github-repo]')).toBeTruthy(),
      );
    };
    const count = () => {
      fixture.detectChanges();
      return text('#project-source-count')[0];
    };
    const box = (selector: string) => document.querySelector<HTMLInputElement>(selector)!;
    const choose = (selector: string, value: string) => {
      const field = document.querySelector<HTMLSelectElement>(selector)!;
      field.value = value;
      field.dispatchEvent(new Event(field.localName === 'input' ? 'input' : 'change'));
    };

    it('count the tasks that a change would suggest and save it', async () => {
      await open({ assignments: { 'j.PAY-1': 'pay' } });
      expect(count()).toBe('3 suggested tasks');
      box('[data-jira-key=OPS]').click();
      expect(count()).toBe('4 suggested tasks');
      choose('#jira-assignee', 'Kim');
      expect(count()).toBe('2 suggested tasks');
      choose('#jira-keyword', 'nothing');
      expect(count()).toBe('1 suggested task');
      choose('#jira-keyword', '');
      box('[data-github-repo="acme/web"]').click();
      expect(count()).toBe('1 suggested task');
      expect(text('#jira-filter-count')).toEqual(['1']);
      button('Save changes').click();
      await until(() => expect(changed).toHaveBeenCalledOnce());
      expect(save).toHaveBeenCalledExactlyOnceWith({
        ...project,
        sources: ['jira:PAY', 'jira:OPS'],
        assignee: 'Kim',
      });
      expect(TestBed.inject(Toasts).all()).toMatchObject([{ title: 'Task sources updated' }]);
      await until(() => expect(document.querySelector('dialog[open]')).toBeNull());
      expect(document.activeElement).toBe(button('Manage task sources'));
    });
    it('forget the filters together with the last Jira project', async () => {
      await open({ project: { ...project, status: 'To do' } });
      expect(document.querySelector<HTMLDetailsElement>('#project-jira-filters')!.open).toBe(true);
      button('Clear selection').click();
      expect(count()).toBe('1 suggested task');
      expect(document.querySelector<HTMLElement>('#project-jira-filters')!.hidden).toBe(true);
      button('Save changes').click();
      await until(() => expect(save).toHaveBeenCalledOnce());
      expect(save.mock.calls[0][0]).toMatchObject({ sources: ['github:acme/web'], status: '' });
    });
    it('keep a source whose access is gone until the person clears it', async () => {
      await open({ project: { ...project, sources: ['jira:PAY', 'jira:OLD', 'github:gone/web'] } });
      const paused = text('dialog[open] section p');
      expect(paused).toEqual(['Paused · OLD. Manage access', 'Paused · gone/web. Manage access']);
      box('[data-jira-key=PAY]').click();
      button('Save changes').click();
      await until(() => expect(save).toHaveBeenCalledOnce());
      expect(save.mock.calls[0][0]).toMatchObject({ sources: ['jira:OLD', 'github:gone/web'] });
    });
    it('stay open when the project changed meanwhile', async () => {
      window.workspace!['project.save'] = async () => ({ error: 'STALE' });
      await open();
      button('Save changes').click();
      await until(() =>
        expect(text('dialog[open] [role=alert]')).toEqual([
          'This project has just changed. Try saving again.',
        ]),
      );
      expect(changed).not.toHaveBeenCalled();
      expect(TestBed.inject(Toasts).all()).toEqual([]);
    });
  });
});
