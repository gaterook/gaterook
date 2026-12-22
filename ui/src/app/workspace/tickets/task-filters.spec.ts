import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe as group, expect, it, vi } from 'vitest';
import { provideKitIcons } from '../../kit/icons';
import { TaskView, describe, empty, options, projectNames, type Names } from './task-view';
import { Tasks, type Binding, type Issue } from './tickets';

const jira: Binding = {
  id: 'j',
  provider: 'jira',
  host: 'example.atlassian.net',
  account: 'Alex Morgan',
  scopes: ['PAY', 'ORD'],
  scopeNames: { PAY: 'Payments', ORD: 'Orders' },
  checked: '2026-01-01T00:00:00Z',
  pending: false,
};
const task = (key: string, over: Partial<Issue> = {}): Issue => ({
  id: 'j.' + key,
  source: 'jira',
  key,
  scope: key.split('-')[0],
  title: 'Task ' + key,
  status: 'To do',
  type: 'Bug',
  phase: 'todo',
  revision: jira.checked,
  assignees: ['You'],
  ...over,
});
const sprint = {
  id: 7,
  name: 'Sprint 7',
  state: 'active',
  startDate: '2026-01-01',
  endDate: '2026-02-01',
};

group('Task filter names', () => {
  const issues = [
    task('PAY-1', { priority: 'Low', sprints: [sprint] }),
    task('ORD-2', { priority: 'Highest', assignees: ['zoe'] }),
    task('ORD-3', { priority: 'Blocker', assignees: [] }),
    task('ORD-4', { assignees: ['Alex'] }),
  ];
  const names: Names = {
    projects: projectNames([jira], issues),
    sprints: new Map([['sprint-7', 'Sprint 7']]),
  };
  it('names projects and keeps the codes of two projects with one name', () => {
    expect([...names.projects]).toEqual([
      ['PAY', 'Payments'],
      ['ORD', 'Orders'],
    ]);
    const twins = projectNames(
      [
        {
          ...jira,
          scopes: ['PAY', 'OLD', 'WEB'],
          scopeNames: { PAY: 'Payments', OLD: 'Payments' },
        },
      ],
      [task('WEB-1', { project: 'Website' })],
    );
    expect([...twins.values()]).toEqual(['PAY · Payments', 'OLD · Payments', 'Website']);
  });
  it('lists the values of each field in reading order, with the chosen ones', () => {
    const list = (key: Parameters<typeof options>[1], choices = {}) =>
      options(issues, key, { ...empty(), choices }, names);
    expect(list('scope')).toEqual(['ORD', 'PAY']);
    expect(list('assignees')).toEqual(['You', 'Alex', 'zoe', 'Unassigned']);
    expect(list('priority')).toEqual(['Highest', 'Low', 'Blocker', 'None']);
    expect(list('labels')).toEqual([]);
    expect(list('labels', { labels: ['gone'] })).toEqual(['gone']);
  });
  it('describes a filter in words', () => {
    expect(describe(empty(), names)).toBe('');
    const filter = {
      query: ' refund ',
      source: 'jira' as const,
      sprint: 'sprint-7',
      tab: 'Running',
      choices: { scope: ['ORD', 'PAY'], priority: ['High', 'Low'] },
    };
    expect(describe(filter, names)).toBe(
      '“refund” / Jira / Agent · Running / Sprint 7 / Project · Orders, Payments / Priority · High, Low',
    );
    expect(describe({ ...empty(), sprint: 'sprint-1' }, names)).toBe('Unavailable sprint');
  });
});

group('Task filter windows', () => {
  let stored: Record<string, unknown>;
  const save = vi.fn(async (input: object): Promise<{ value?: unknown; error?: string }> => {
    const { id, value } = input as { id: string; value: unknown };
    stored[id] = value;
    return { value: true };
  });
  const rows = [
    task('PAY-1', { labels: ['refunds'], sprints: [sprint] }),
    task('ORD-2', { assignees: ['Priya Nair'], priority: 'High' }),
  ];
  beforeEach(() => {
    stored = {};
    TestBed.configureTestingModule({ providers: [provideKitIcons()] });
    window.workspace = {
      'preferences.get': async (p) => ({ value: stored[(p as { id: string }).id] ?? null }),
      'preferences.save': save,
      'integration.status': async () => ({ value: [jira] }),
      'issue.list': async () => ({ value: { issues: rows, partial: false } }),
    };
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
    save.mockClear();
  });

  async function show() {
    const fixture = TestBed.createComponent(Tasks);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const view = TestBed.inject(TaskView);
    const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
      host.querySelector<T>(selector);
    const until = (check: () => void) =>
      vi.waitFor(() => {
        fixture.detectChanges();
        check();
      });
    const text = (selector: string) => find(selector)?.textContent?.replace(/\s+/g, ' ').trim();
    const press = async (name: string, inside = 'dialog[open] ') => {
      await until(() => expect(named(name, inside)).toBeDefined());
      named(name, inside)!.focus();
      named(name, inside)!.click();
      fixture.detectChanges();
    };
    const named = (name: string, inside: string) =>
      Array.from(host.querySelectorAll<HTMLButtonElement>(inside + 'button:not(:disabled)')).find(
        (b) =>
          (b.getAttribute('aria-label') ?? b.textContent)?.replace(/\s+/g, ' ').trim() === name,
      );
    const open = async (selector: string) => {
      await until(() => expect(find(selector)).not.toBeNull());
      find(selector)!.focus();
      find(selector)!.click();
      await until(() => expect(find('dialog[open]')).not.toBeNull());
    };
    const closed = () => until(() => expect(find('dialog')).toBeNull());
    const listed = () =>
      Array.from(host.querySelectorAll('.studio-row .gw-mono'), (key) => key.textContent);
    await until(() => expect(find('.studio-row')).not.toBeNull());
    return { fixture, host, view, find, until, text, press, open, closed, listed };
  }

  it('applies a choice only when the person asks for it', async () => {
    const t = await show();
    expect(t.listed()).toEqual(['PAY-1']);
    await t.open('#task-filters');
    // Names instead of codes, and the first project takes the focus.
    expect(document.activeElement?.textContent?.trim()).toBe('Orders');
    const sections = Array.from(t.host.querySelectorAll('dialog h3'), (h) => h.textContent);
    expect(sections).toEqual([
      'Project',
      'Assignee',
      'Priority',
      'Issue type',
      'Tracker status',
      'Labels',
    ]);
    await t.press('Orders');
    await t.press('Cancel');
    await t.closed();
    expect(document.activeElement?.id).toBe('task-filters');
    expect(t.listed()).toEqual(['PAY-1']);

    await t.open('#task-filters');
    expect(t.find('dialog [aria-pressed="true"]')?.textContent?.trim()).toBe('You');
    await t.press('Clear selection');
    await t.press('Orders');
    await t.press('Apply filters');
    await t.closed();
    expect(document.activeElement?.id).toBe('task-filters');
    expect(t.listed()).toEqual(['ORD-2']);
    expect(t.text('.gw-tag')).toBe('Project · Orders');
    await t.press('Remove Project filter Orders', '');
    expect(document.activeElement?.id).toBe('task-filters');
    expect(t.listed()).toEqual(['PAY-1', 'ORD-2']);
  });
  it('searches a long list of people', async () => {
    window.workspace!['issue.list'] = async () => ({
      value: {
        issues: Array.from({ length: 8 }, (_, i) =>
          task('PAY-' + i, { assignees: [i ? 'Person ' + i : 'You'] }),
        ),
        partial: false,
      },
    });
    const t = await show();
    await t.open('#task-filters');
    const search = t.find<HTMLInputElement>('dialog [type="search"]')!;
    const people = () =>
      Array.from(t.host.querySelectorAll('[aria-labelledby="task-field-assignees"] button'), (b) =>
        b.textContent?.trim(),
      );
    expect(people()).toHaveLength(8);
    search.value = 'person 3';
    search.dispatchEvent(new Event('input'));
    t.fixture.detectChanges();
    expect(people()).toEqual(['Person 3']);
    search.value = 'nobody';
    search.dispatchEvent(new Event('input'));
    t.fixture.detectChanges();
    expect(people()).toEqual([]);
    expect(t.text('dialog [role="status"]')).toBe('No matching assignees');
  });
  it('keeps the startup choice only on Apply, and stays open when that fails', async () => {
    const t = await show();
    const mine = () => t.find<HTMLInputElement>('dialog [type="checkbox"]')!;
    await t.open('#task-filters');
    await vi.waitFor(() => expect(mine().checked).toBe(true));
    mine().click();
    await t.press('Cancel');
    await t.closed();
    expect(save).not.toHaveBeenCalled();
    expect(t.view.current().choices.assignees).toEqual(['You']);

    await t.open('#task-filters');
    await vi.waitFor(() => expect(mine().checked).toBe(true));
    mine().click();
    save.mockImplementationOnce(async () => ({ error: 'UNAVAILABLE' }));
    await t.press('Apply filters');
    await t.until(() => expect(t.find('dialog [role="alert"]')).not.toBeNull());
    expect(t.view.mineByDefault()).toBe(true);
    expect(t.view.current().choices.assignees).toEqual(['You']);

    await t.press('Apply filters');
    await t.closed();
    expect(save).toHaveBeenLastCalledWith({ id: 'tasksMine', value: false });
    expect(t.view.current().choices).toEqual({});
    // An avatar changes the list on screen and never the default.
    save.mockClear();
    await t.press('Assigned to me', '');
    expect(save).not.toHaveBeenCalled();
    const next = new TaskView();
    await next.load();
    expect(next.mineByDefault()).toBe(false);
    expect(next.current().choices).toEqual({});
  });
  it('saves, applies and deletes filters', async () => {
    const t = await show();
    t.view.current.set(empty());
    await t.open('#task-saved');
    expect(t.text('dialog .gw-dialog__body')).toContain('You can save that combination here.');
    await t.press('Choose filters');
    await t.until(() => expect(t.text('dialog[open] h2')).toBe('Filter tasks'));
    await t.press('High');
    await t.press('Apply filters');
    await t.closed();
    expect(t.find('#task-saved')?.title).toBe('Save or apply a filter');

    await t.open('#task-saved');
    expect(t.text('dialog .gw-dialog__body')).toBe('Current filter Priority · High');
    await t.press('Save current filter');
    await t.until(() => expect(document.activeElement?.id).toBe('task-filter-name'));
    expect(t.text('dialog h2')).toBe('Save filter');
    const field = t.find<HTMLInputElement>('#task-filter-name')!;
    const enter = (init: KeyboardEventInit = {}) => {
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ...init }));
      t.fixture.detectChanges();
    };
    enter({ isComposing: true });
    expect(t.find('#task-name-error')?.hidden).toBe(true);
    enter();
    expect(t.text('#task-name-error')).toBe('Enter a filter name.');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    field.value = ' <b>Urgent</b> ';
    field.dispatchEvent(new Event('input'));
    t.fixture.detectChanges();
    expect(t.find('#task-name-error')?.hidden).toBe(true);
    save.mockImplementationOnce(async () => ({ error: 'UNAVAILABLE' }));
    enter();
    await t.until(() => expect(t.find('#task-name-error')?.hidden).toBe(false));
    expect(field.hasAttribute('aria-invalid')).toBe(false);
    expect(t.view.saved()).toEqual([]);
    enter();
    await t.closed();
    expect(document.activeElement?.id).toBe('task-saved');
    expect(t.find('#task-saved')?.title).toBe('Saved filters · <b>Urgent</b>');
    expect(t.text('#task-applied')).toBe('<b>Urgent</b>');

    t.view.current.set({ ...empty(), source: 'github' });
    await t.open('#task-saved');
    // A name in use cannot be taken again.
    await t.press('Save current filter');
    await t.until(() => expect(t.find('#task-filter-name')).not.toBeNull());
    const second = t.find<HTMLInputElement>('#task-filter-name')!;
    second.value = '<B>urgent</B>';
    second.dispatchEvent(new Event('input'));
    await t.press('Save filter');
    expect(t.text('#task-name-error')).toBe('This name is already in use. Choose another.');
    await t.press('Cancel');
    await t.closed();

    await t.open('#task-saved');
    const [use] = Array.from(t.host.querySelectorAll<HTMLButtonElement>('dialog .gw-menu__item'));
    expect(use.textContent).toContain('Priority · High');
    use.click();
    await t.closed();
    expect(t.listed()).toEqual(['ORD-2']);

    await t.open('#task-saved');
    expect(t.find('dialog [aria-current="true"]')).not.toBeNull();
    expect(t.find('#task-save')).toBeNull();
    save.mockImplementationOnce(async () => ({ error: 'UNAVAILABLE' }));
    await t.press('Delete filter <b>Urgent</b>');
    await t.until(() => expect(t.find('dialog [role="alert"]')).not.toBeNull());
    await t.press('Delete filter <b>Urgent</b>');
    await t.closed();
    expect(stored['filters']).toEqual([]);
    expect(t.view.current().choices).toEqual({ priority: ['High'] });
    expect(document.activeElement?.id).toBe('task-saved');
  });
  it('disables a filter of a disconnected tracker and never overwrites unread filters', async () => {
    const saved = { name: 'Reviews', view: { ...empty(), source: 'github' } };
    stored['filters'] = [saved];
    const t = await show();
    await t.open('#task-saved');
    const use = t.find('dialog .gw-menu__item')!;
    expect(use.disabled).toBe(true);
    expect(use.textContent).toContain('Disconnected');
    await t.press('Close');
    await t.closed();

    stored['filters'] = 'broken';
    const next = TestBed.inject(TaskView);
    next.ready.set(false);
    next.saved.set([]);
    await next.load();
    await t.open('#task-saved');
    expect(t.text('dialog [role="alert"]')).toContain('could not be verified');
    expect(t.find('#task-save')).toBeNull();
    stored['filters'] = [saved];
    await t.press('Retry');
    await t.until(() => expect(t.text('dialog .gw-menu__item')).toContain('Reviews'));
    expect(save).not.toHaveBeenCalled();
  });
  it('offers to clear only what has no reset of its own', async () => {
    const t = await show();
    const shown = (change: Partial<ReturnType<typeof empty>>) => {
      t.view.current.set({ ...empty(), ...change });
      t.fixture.detectChanges();
      return !!t.find('#task-clear');
    };
    expect(shown({})).toBe(false);
    expect(shown({ tab: 'To do' })).toBe(false);
    expect(shown({ query: 'task' })).toBe(false);
    expect(shown({ query: 'task', tab: 'To do' })).toBe(true);
    expect(shown({ source: 'jira' })).toBe(true);
    expect(shown({ sprint: 'sprint-7' })).toBe(true);
    expect(shown({ sprint: 'sprint-6' })).toBe(true);
    // A sprint that has no tasks left stays on screen as the reason for the empty list.
    await t.until(() => expect(t.text('#task-sprint option:checked')).toBe('Unavailable sprint'));
    await t.press('Clear all', '');
    expect(t.view.current()).toEqual(empty());
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Search tasks');
  });
});
