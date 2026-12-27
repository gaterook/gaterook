import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { AssistStore, type AssistView } from '../assist/assist-store';
import type { Run } from '../model';
import { ticketIcons } from '../tickets/ticket-icons';
import type { Issue } from '../tickets/tickets-store';
import { TaskCard } from './task-card';

const issue = (over: Partial<Issue> = {}) =>
  ({
    id: 'j.1',
    source: 'jira',
    key: 'PAY-1',
    type: 'Bug',
    status: 'In Progress',
    phase: 'active',
    ...over,
  }) as Issue;
const run = (status: string, over: Partial<Run> = {}) =>
  ({
    id: 'r',
    title: 'PAY-1 · Retry refunds',
    ticket: 'j.1',
    agent: 'codex',
    status,
    ...over,
  }) as Run;
const work = { files: 2, added: 20, removed: 4 };

describe('The card of a task', () => {
  const words = (at?: Element | null) => at?.textContent?.trim().replace(/\s+/g, ' ');
  function show(inputs: { run?: Run; issue?: Issue; key?: string }) {
    TestBed.configureTestingModule({ providers: [ticketIcons], imports: [TaskCard] });
    const fixture = TestBed.createComponent(TaskCard);
    for (const [name, value] of Object.entries({ name: 'Retry refunds', key: 'PAY-1', ...inputs }))
      fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    // What only the eye sees has its words beside it.
    const said = host.cloneNode(true) as HTMLElement;
    for (const part of said.querySelectorAll('[aria-hidden="true"]')) part.remove();
    const [signal, status] = ['first', 'last'].map((at) => {
      const badge = host.querySelector(`.studio-task-line:${at}-child .gw-badge`);
      const tone = Array.from(badge?.classList ?? []).find(
        (name) => !['gw-badge', 'gw-badge--sm'].includes(name),
      );
      return badge && [words(badge), tone!.replace('gw-badge--', ''), badge.getAttribute('title')];
    });
    return {
      host,
      signal,
      status,
      lines: Array.from(said.querySelectorAll('.studio-task-line'), words),
    };
  }
  afterEach(() => TestBed.resetTestingModule());

  it('says when Autopilot takes a ticket that nobody has begun', () => {
    TestBed.configureTestingModule({ providers: [ticketIcons], imports: [TaskCard] });
    const queue = ['j.0', 'j.1'].map((id) => ({ id, key: '', title: '', project: '' }));
    const store = TestBed.inject(AssistStore);
    store.view.set({ on: true, level: 'autopilot', queue } as unknown as AssistView);
    const [todo, first] = [issue({ status: 'To Do', phase: 'todo' }), issue({ id: 'j.0', status: 'To Do', phase: 'todo' })];
    const line = (issue: Issue, over: Partial<Run> | null = null) => {
      const fixture = TestBed.createComponent(TaskCard);
      for (const [name, value] of Object.entries({ name: 'Retry refunds', key: 'PAY-1', issue, run: over ? run('In review', over) : undefined }))
        fixture.componentRef.setInput(name, value);
      fixture.detectChanges();
      return words(fixture.nativeElement.querySelector('.studio-task-line'));
    };
    expect([line(first), line(todo)]).toEqual(['Retry refunds Next for Autopilot', 'Retry refunds Autopilot, after 1 other']);
    expect(line(todo, { standing: work })).not.toContain('Autopilot');
    store.view.set({ on: true, level: 'merge', queue } as unknown as AssistView);
    expect(line(todo)).toBe('Retry refunds');
  });

  it('shows the title, the ticket with its status, and how far the plan is', () => {
    const steps = { done: 2, total: 4, now: 'Run the tests' };
    const { host, lines, signal, status } = show({
      issue: issue(),
      run: run('Running', { steps }),
    });
    expect(lines).toEqual([
      'Retry refunds Codex · Step 3 of 4',
      'PAY-1 Bug In Progress AI plan 2 of 4 steps done',
    ]);
    expect(host.querySelector('.gw-spinner')!.getAttribute('title')).toBe('Codex · Step 3 of 4');
    expect(host.querySelector('.studio-task-type')!.innerHTML).toContain('gw-fg-danger');
    expect([signal, status]).toEqual([null, ['In Progress', 'info', 'Jira: In Progress']]);
    const bar = host.querySelector<HTMLElement>('.gw-progress')!;
    expect([words(bar.nextElementSibling), bar.style.getPropertyValue('--gw-progress')]).toEqual([
      '2/4',
      '0.5',
    ]);
    expect(bar.classList).not.toContain('gw-progress--success');
  });

  it('keeps the plan of finished work, and says that a test can begin', () => {
    const finished = run('In review', { standing: work, steps: { done: 7, total: 7 } });
    const { host, lines, signal } = show({ issue: issue(), run: finished });
    expect(lines).toEqual([
      'Retry refunds Ready to test',
      'PAY-1 Bug In Progress AI plan 7 of 7 steps done',
    ]);
    expect(host.querySelector('.gw-progress')!.classList).toContain('gw-progress--success');
    expect(signal).toEqual(['Ready to test', 'success', 'Ready to test']);
    expect(host.querySelector('.gw-spinner')).toBeNull();
  });

  it.each<[string, string, Run['waits']]>([
    ['message-circle-question', 'How many retries?', { since: '', question: 'How many retries?' }],
    [
      'hourglass',
      'Change orders-dev',
      { since: '', request: { id: 'q', connection: 'orders-dev', tool: 'sql_execute' } },
    ],
  ])(
    'says in a badge that the agent needs the person, and in its tip for what: %s',
    (icon, text, waits) => {
      const { host, signal } = show({ issue: issue(), run: run('Needs you', { waits }) });
      expect(signal).toEqual([`Needs you: ${text}`, 'warning', text]);
      expect(host.querySelector('.gw-badge svg')!.outerHTML).toContain(icon);
    },
  );

  it.each<[string, { run?: Run; issue?: Issue; key?: string }, string[]]>([
    [
      'a chat',
      { key: '', run: run('Running', { ticket: '', title: 'Compare two caches' }) },
      ['Retry refunds Codex · Working', 'Chat'],
    ],
    [
      'a ticket that nobody has begun',
      { issue: issue({ status: 'To Do', phase: 'todo', type: 'Story' }) },
      ['Retry refunds', 'PAY-1 Story To Do'],
    ],
    ['a ticket that is not loaded', { run: run('Stopped') }, ['Retry refunds Stopped', 'PAY-1']],
    [
      'a GitHub issue',
      {
        key: 'web#4',
        issue: issue({ source: 'github', type: 'Issue', status: 'Open', phase: 'todo' }),
      },
      ['Retry refunds', 'web#4 Issue Open'],
    ],
    [
      'tested work',
      { issue: issue({ status: 'In Review' }), run: run('In review', { standing: work }) },
      ['Retry refunds +20−4', 'PAY-1 Bug In Review'],
    ],
    [
      'merged work',
      { issue: issue(), run: run('Merged', { standing: { ...work, files: 0, into: ['main'] } }) },
      ['Retry refunds Merged: Merged into main', 'PAY-1 Bug In Progress'],
    ],
    // The badge of the ticket says its status already.
    [
      'a status of the team',
      { issue: issue({ status: 'Ready for QA' }) },
      ['Retry refunds', 'PAY-1 Bug Ready for QA'],
    ],
    [
      'closed work that no branch has',
      {
        issue: issue({ status: 'Done', phase: 'done' }),
        run: run('In review', { standing: work }),
      },
      ['Retry refunds Not merged', 'PAY-1 Bug Done'],
    ],
  ])('says what matters about %s', (_, inputs, lines) => {
    expect(show(inputs).lines).toEqual(lines);
  });
});
