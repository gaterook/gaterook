import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import type { Run } from '../model';
import { RunRemoval } from '../run-delete';
import { type Issue, TicketsStore } from '../tickets/tickets-store';
import { Chats } from './chats';
import { RecentWork } from './recent-work';

const run = (id: string, minute: number, over: Partial<Run> = {}): Run => ({
  id,
  title: 'Chat ' + id,
  ticket: '',
  linked: '',
  project: '',
  agent: 'codex',
  model: '',
  effort: '',
  mode: 'manual',
  status: 'In review',
  revision: 1,
  branch: '',
  base: '',
  repository: 'api',
  tokens: 0,
  updated: `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`,
  messages: 1,
  ...over,
});

/** Finished work that nobody has merged. */
const standing = { files: 1, added: 2, removed: 1 };

describe('Lists of work', () => {
  const titles = (host: HTMLElement) =>
    Array.from(host.querySelectorAll('.studio-row .gw-text-h3'), (t) => t.textContent.trim());

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    // No ticket system is connected, so no list is on its way.
    TestBed.inject(TicketsStore).ready.set(true);
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
  });

  it('shows the newest chat first and says how much was said', () => {
    const fixture = TestBed.createComponent(Chats);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const create = vi.fn<() => void>();
    fixture.componentInstance.create.subscribe(create);
    const list = [
      run('a', 40, { messages: 3 }),
      run('b', 10, { repository: '' }),
      run('PAY-1', 50, { ticket: 'b.PAY-1' }),
    ];
    fixture.componentRef.setInput('runs', list);
    fixture.detectChanges();
    expect(titles(host)).toEqual(['Chat b', 'Chat a']);
    const [first, second] = host.querySelectorAll('.studio-row');
    expect(first.getAttribute('href')).toBe('#chat/b');
    expect(first.textContent).toMatch(/Quick chat ·\s+No project[^]*1 message\b/);
    expect(second.textContent).toMatch(/Quick chat ·\s+api[^]*3 messages/);
    // The list of the caller stays as it is.
    expect(list.map(({ id }) => id)).toEqual(['a', 'b', 'PAY-1']);
    const field = host.querySelector<HTMLInputElement>('#query')!;
    field.value = 'nothing';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(host.querySelector('.gw-empty')?.textContent).toContain('No matching work');
    host.querySelector<HTMLButtonElement>('.gw-empty button')!.click();
    fixture.detectChanges();
    expect(titles(host)).toHaveLength(2);
    host.querySelector<HTMLButtonElement>('.gw-btn--primary')!.click();
    expect(create).toHaveBeenCalledOnce();
    fixture.componentRef.setInput('runs', []);
    fixture.detectChanges();
    expect(host.querySelector('.gw-empty a')?.getAttribute('href')).toBe('#new');
  });
  it('offers to delete a chat, but neither one at work nor a ticket', () => {
    const list = [
      run('a', 1),
      run('works', 2, { status: 'Running' }),
      run('asks', 3, { status: 'Needs you' }),
      run('PAY-1', 4, { ticket: 'b.PAY-1', title: 'PAY-1 · Ticket' }),
    ];
    for (const page of [Chats, RecentWork]) {
      const fixture = TestBed.createComponent<Chats | RecentWork>(page);
      fixture.componentRef.setInput('runs', list);
      fixture.detectChanges();
      const buttons = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
          '.studio-entry > button',
        ),
      );
      expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
        'Delete chat Chat a',
      ]);
      const removal = TestBed.inject(RunRemoval);
      removal.run.set('');
      buttons[0].click();
      expect(removal.run()).toBe('a');
    }
  });
  it('puts recent work where its ticket is, and shows the word of the tracker', () => {
    const store = TestBed.inject(TicketsStore);
    const issue: Issue = {
      id: 'b.1.1.1',
      source: 'jira',
      scope: 'PAY',
      key: 'PAY-1',
      title: 'Payment checks',
      assignees: ['You'],
      type: 'Task',
      status: 'In progress',
      phase: 'active',
      revision: '2026-01-01T00:00:00Z',
    };
    store.bindings.set([
      {
        id: 'b',
        provider: 'jira',
        host: 'example.atlassian.net',
        account: 'demo',
        scopes: [issue.scope],
        checked: issue.revision,
        pending: false,
      },
    ]);
    store.saved(issue);
    const fixture = TestBed.createComponent(RecentWork);
    const host: HTMLElement = fixture.nativeElement;
    fixture.componentRef.setInput('runs', [run('r', 1, { ticket: issue.id, standing })]);
    fixture.detectChanges();
    const subject = host.querySelector('.studio-subject')!;
    const stage = () => host.querySelector('gw-stage-mark')?.textContent?.trim();
    expect(subject.textContent).toContain('In progress');
    expect(stage()).toBe('In progress');

    store.saved({ ...issue, status: 'Code Review', revision: '2026-01-01T00:01:00Z' });
    fixture.detectChanges();
    expect([subject.textContent!.includes('Code Review'), stage()]).toEqual([true, 'In review']);

    store.saved({ ...issue, status: 'Done', phase: 'done', revision: '2026-01-01T00:02:00Z' });
    fixture.detectChanges();
    expect(subject.textContent).toContain('Done');
    expect(subject.textContent).not.toContain('In progress');
    expect(stage()).toBe('Done');
  });

  it('lists unstarted, closed and merged tickets in their task tabs', () => {
    const issue = (key: string, phase: Issue['phase'] = 'todo'): Issue => ({
      id: 'b.' + key,
      source: 'jira',
      scope: 'PAY',
      key,
      title: key,
      status: phase === 'done' ? 'Closed' : 'Open',
      type: 'Task',
      phase,
      assignees: ['You'],
      revision: '2026-01-01T00:00:00Z',
    });
    vi.spyOn(TestBed.inject(TicketsStore), 'issues').mockReturnValue([
      issue('PAY-1'),
      issue('PAY-2', 'done'),
      { ...issue('PAY-3', 'active'), status: 'In Review' },
      issue('PAY-4', 'done'),
      { ...issue('PAY-5'), assignees: ['Sam'] },
      { ...issue('PAY-6'), assignees: [] },
      { ...issue('PAY-7'), assignees: ['Sam'] },
      { ...issue('PAY-8'), assignees: ['Sam', 'You'] },
    ]);
    const fixture = TestBed.createComponent(RecentWork);
    const host: HTMLElement = fixture.nativeElement;
    fixture.componentRef.setInput('runs', [
      run('merged', 1, { ticket: 'b.PAY-3', status: 'Merged' }),
      run('busy', 2, { ticket: 'b.PAY-4', status: 'Running' }),
      run('chat', 3),
      run('patch', 4, { standing }),
      run('tested', 0, { standing, test: { environment: 'Dev', state: 'passed', done: 2, total: 2 } }),
      run('other', 5, { ticket: 'b.PAY-7', status: 'Running' }),
      run('unknown', 6, { ticket: 'b.PAY-9', status: 'Running' }),
    ]);
    fixture.detectChanges();
    const select = (name: string) => {
      Array.from(host.querySelectorAll<HTMLElement>('[role=tab]'))
        .find((tab) => tab.textContent.trim().startsWith(name))!
        .click();
      fixture.detectChanges();
      const rows = Array.from(host.querySelectorAll('.studio-row'), (row) => row.getAttribute('href'));
      // The number of a tab is what stands behind it.
      const count = host.querySelector('[aria-selected=true] .gw-tabs__count')?.textContent;
      expect(count).toBe(rows.length + (rows.length === 1 ? ' task' : ' tasks'));
      return rows;
    };
    expect(host.querySelectorAll('.studio-row')).toHaveLength(5);
    expect(select('To do').sort()).toEqual(['#task/b.PAY-1', '#task/b.PAY-8']);
    // A chat is done with its answer.
    expect(select('Done')).toEqual(['#chat/chat', '#task/b.PAY-4/busy', '#task/b.PAY-2']);
    // Work stays in progress until somebody begins to test it.
    expect(select('In progress')).toEqual(['#chat/patch']);
    // The ticket of merged work is still open.
    expect(select('In review')).toEqual(['#task/b.PAY-3/merged', '#chat/tested']);
  });

  it('says that tasks are on their way instead of that there are none', () => {
    const store = TestBed.inject(TicketsStore);
    store.ready.set(false);
    const ticket: Issue = {
      ...{ id: 'b.PAY-1', source: 'jira', scope: 'PAY', key: 'PAY-1', title: 'Known', type: 'Task' },
      ...{ status: 'Done', phase: 'done', assignees: ['You'], revision: '2026-01-01T00:00:00Z' },
    };
    const fixture = TestBed.createComponent(RecentWork);
    const host: HTMLElement = fixture.nativeElement;
    const show = (...runs: Run[]) => {
      fixture.componentRef.setInput('runs', runs);
      fixture.detectChanges();
      return host.querySelector('.gw-empty__title')?.textContent?.trim();
    };
    const [one, two] = [run('one', 1, { ticket: 'b.PAY-1' }), run('two', 2, { ticket: 'b.PAY-2' })];
    expect(show(one, two)).toBe('Loading tasks…');
    // Without a task the answer of a ticket system changes nothing.
    expect(show()).toBe('No recent work');
    // What was known before the start is there at once. How much there is in all, nobody can say yet.
    store.remember([ticket]);
    expect(show(one, two)).toBeUndefined();
    expect(titles(host)).toEqual(['Known']);
    expect(host.querySelector('.gw-tabs__count')).toBeNull();
    const todo = () => Array.from(host.querySelectorAll<HTMLElement>('[role=tab]')).find((tab) => tab.textContent.includes('To do'))!;
    todo().click();
    expect(show(one, two)).toBe('Loading tasks…');
    store.ready.set(true);
    expect(show(one, two)).toBe('Nothing left to do');
  });

  it('shows five entries of recent work and all of them with a status', () => {
    const fixture = TestBed.createComponent(RecentWork);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const tab = (name: string) => {
      const found = Array.from(host.querySelectorAll<HTMLElement>('[role=tab]')).find((t) =>
        t.textContent.includes(name),
      )!;
      found.click();
      fixture.detectChanges();
      return found;
    };
    fixture.componentRef.setInput('runs', []);
    fixture.detectChanges();
    expect(host.textContent).toContain('No recent work');
    const asked = (minute: number) => ({ asked: run('', minute).updated });
    const list = [
      ...Array.from({ length: 6 }, (_, n) =>
        run('w' + n, 59, { ...asked(n), standing }),
      ),
      run('done', 1, asked(30)),
      run('asks', 1, { ...asked(40), status: 'Needs you' }),
    ];
    fixture.componentRef.setInput('runs', list);
    fixture.detectChanges();
    expect(titles(host)[0]).toBe('Chat asks');
    // What waits for the person stands above the recent work, and first in its stage.
    fixture.componentRef.setInput('waiting', [list[7]]);
    fixture.detectChanges();
    expect(titles(host)).toEqual(['Chat done', 'Chat w5', 'Chat w4', 'Chat w3', 'Chat w2']);
    fixture.componentRef.setInput('runs', [list[7]]);
    fixture.detectChanges();
    expect(host.querySelector('.gw-empty__title')?.textContent).toBe('No other work');
    fixture.componentRef.setInput('runs', list);
    fixture.detectChanges();
    expect(tab('In progress').getAttribute('aria-selected')).toBe('true');
    expect(titles(host)).toEqual(['Chat asks', 'Chat w5', 'Chat w4', 'Chat w3', 'Chat w2', 'Chat w1', 'Chat w0']);
    tab('In review');
    expect(host.querySelector('.gw-empty')?.textContent?.trim()).toBe('Nothing to review');
    tab('Recent work');
    expect(titles(host)).toHaveLength(5);
  });
});
