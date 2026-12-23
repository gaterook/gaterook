import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import type { Question, Run, Snapshot } from './model';
import type { Issue } from './tickets/tickets-store';
import { Workspace } from './workspace';

const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`;
const issue = (key: string, title: string): Issue => ({
  id: 'b.' + key,
  source: 'jira',
  scope: 'PAY',
  key,
  title,
  status: 'In progress',
  type: 'Bug',
  phase: 'active',
  revision: at(0),
});
const run = (id: string, over: Partial<Run> = {}): Run => ({
  id,
  title: id,
  ticket: '',
  linked: '',
  project: '',
  agent: 'codex',
  model: '',
  effort: '',
  mode: 'manual',
  status: 'Needs you',
  revision: 1,
  branch: '',
  base: '',
  repository: '',
  tokens: 0,
  updated: at(30),
  ...over,
});
const question = (title: string): Question => ({
  id: 'ask-' + title,
  title,
  options: ['Yes', 'No'],
});

describe('Work that waits for the person', () => {
  const previous = location.href;
  const bell = '[data-action="inbox"]';
  let snapshot: Snapshot;
  let questions: Record<string, Question[]>;
  let items: ReturnType<typeof vi.fn<(input: object) => Promise<{ value: unknown }>>>;

  beforeEach(() => {
    const nothing = { present: false, code: 'NONE', schema: 0, services: 0, disabled: 0 };
    snapshot = {
      started: true,
      connected: { codex: true },
      folders: {},
      runs: [
        // Its other run goes on with its work.
        run('r1', {
          title: 'PAY-311 · An older title',
          ticket: 'b.PAY-311',
          waits: { since: at(20), question: 'How many retries?' },
        }),
        run('r2', {
          title: 'PAY-311 · An older title',
          ticket: 'b.PAY-311',
          status: 'Running',
          updated: at(31),
        }),
        run('c1', {
          title: 'Webhooks fail at night',
          updated: at(50),
          waits: { since: at(10), question: 'Review file change: queue.ts' },
        }),
        run('r3', {
          title: 'PAY-9 · Not in the lists',
          ticket: 'b.PAY-9',
          waits: { since: at(5) },
        }),
        run('r4', { title: 'OPS-9 · Out of reach', ticket: 'x.OPS-9', waits: { since: at(1) } }),
        run('c2', { title: 'Explain the parser', status: 'In review' }),
      ],
      projects: [],
      assignments: {},
      drafts: {},
      migration: { ...nothing, trackers: 0, accounts: 0, runs: 0 },
    };
    questions = {
      r1: [question('How many retries?')],
      c1: [{ ...question('Review file change: queue.ts\nBefore\na\nAfter\nb'), id: 'consent-1' }],
      r3: [question('Which queue?')],
    };
    items = vi.fn(async (input) => {
      const { id } = input as { id: string };
      const value = snapshot.runs.find((r) => r.id === id);
      return { value: { run: value, messages: [], questions: questions[id] ?? null, plan: null } };
    });
    const ok = (value: unknown) => async () => ({ value });
    window.workspace = {
      'workspace.snapshot': async () => ({ value: snapshot }),
      'agent.list': async () => ({ value: [] }),
      'preferences.get': ok(null),
      'services.status': ok({ state: 'offline', count: 0, message: 'Offline' }),
      'integration.status': ok([
        {
          id: 'b',
          provider: 'jira',
          host: 'acme.atlassian.net',
          account: 'Alex Morgan',
          scopes: ['PAY'],
          checked: 'today',
          pending: false,
        },
      ]),
      'issue.list': ok({ issues: [issue('PAY-311', 'Retry the webhooks')], partial: false }),
      'issue.get': ok({ ...issue('PAY-311', 'Retry the webhooks'), description: '', comments: [] }),
      'draft.save': ok(1),
      'run.items': items,
    };
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    TestBed.configureTestingModule({ imports: [Workspace], providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.workspace;
    history.replaceState(null, '', previous);
  });

  async function open(hash = '#home') {
    history.replaceState(null, '', hash);
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const settled = (check: () => void) =>
      vi.waitFor(() => {
        fixture.detectChanges();
        check();
      });
    const get = <T extends HTMLElement = HTMLElement>(selector: string) =>
      host.querySelector<T>(selector)!;
    const click = (selector: string) => {
      get(selector).click();
      fixture.detectChanges();
    };
    const text = (from: Element | null) => from?.textContent?.replace(/\s+/g, ' ').trim();
    /** The rows of a list of waiting work: the text and the address of each. */
    const waiting = (scope: string) =>
      Array.from(host.querySelectorAll(scope + ' .studio-waiting > li'), (row) => [
        text(row.querySelector('a.studio-subject')),
        row.querySelector('a.studio-subject')!.getAttribute('href'),
      ]);
    const numbers = () => [
      text(get('#waiting .gw-counter')),
      text(get('.gw-nav a[href="#home"] .gw-counter')),
      text(get(bell + ' .gw-counter')),
    ];
    const recent = () =>
      Array.from(host.querySelectorAll('#work-list .studio-row'), (row) =>
        row.getAttribute('href'),
      );
    await settled(() => {
      expect(root.scanning).toBe(false);
      expect(root.tickets.issues()).toHaveLength(1);
    });
    return { fixture, root, host, settled, get, click, text, waiting, numbers, recent };
  }

  it('is the same on Home, in the menu and at the bell', async () => {
    const { root, host, settled, get, click, waiting, numbers, recent } = await open();
    // What waits longest comes first. A ticket out of reach has no page that leads to the question.
    const order = [
      ['Not in the lists PAY-9 · Waiting for your answer', '#task/b.PAY-9/r3'],
      ['Webhooks fail at night Chat · Review file change: queue.ts', '#chat/c1'],
      ['Retry the webhooks PAY-311 · How many retries?', '#task/b.PAY-311/r1'],
    ];
    expect(waiting('#waiting')).toEqual(order);
    expect(numbers()).toEqual(['3', '3', '3']);
    expect(get('.gw-nav a[href="#home"]').getAttribute('aria-label')).toBe('Home, 3 waiting');
    expect(get('.gw-nav a[href="#tasks"]').getAttribute('aria-label')).toBe('Tasks');
    expect(get(bell).getAttribute('aria-label')).toBe('Notifications, 3 waiting');
    // Of a ticket in the list above, only a run that is still in work is news here.
    expect(recent()).toEqual(['#task/b.PAY-311/r2', '#task/x.OPS-9/r4', '#chat/c2']);
    expect(
      Array.from(host.querySelectorAll('[role=tab]'), (tab) => tab.textContent!.trim()),
    ).toEqual(['Recent work', 'Running', 'In review']);
    // Nothing is answered in the list, so no row has a button of its own.
    expect(host.querySelector('.studio-waiting button, #waiting .gw-btn--primary')).toBeNull();
    click(bell);
    expect(get('dialog[open] .gw-dialog__title').textContent!.trim()).toBe('Waiting for you');
    expect(waiting('dialog[open]')).toEqual(order);
    click('dialog[open] a[aria-label="Answer: Retry the webhooks"]');
    expect(root.dialog).toBe('');
    await settled(() => expect(document.activeElement).toBe(get('#agent-question')));
    expect(root.run?.id).toBe('r1');
    expect(get('#agent-question').textContent!.trim()).toBe('How many retries?');
    // Answered work goes back to the list below.
    snapshot = {
      ...snapshot,
      runs: snapshot.runs.map((r) =>
        r.id === 'r1' ? { ...r, status: 'Stopped', waits: undefined, revision: 2 } : r,
      ),
    };
    await root.poll();
    get('.gw-nav a[href="#home"]').click();
    await settled(() => expect(waiting('#waiting')).toEqual(order.slice(0, 2)));
    expect(numbers()).toEqual(['2', '2', '2']);
    expect(recent()).toContain('#task/b.PAY-311/r1');
  });

  it('leaves no empty block or number', async () => {
    snapshot.runs = snapshot.runs.filter((r) => r.status !== 'Needs you');
    const { host, get, click } = await open();
    expect(
      host.querySelector('#waiting, .gw-nav .gw-counter, ' + bell + ' .gw-counter'),
    ).toBeNull();
    expect(get('.gw-nav a[href="#home"]').getAttribute('aria-label')).toBe('Home');
    expect(get(bell).getAttribute('aria-label')).toBe('Notifications');
    click(bell);
    expect(get('dialog[open] .studio-form').textContent!.trim()).toBe(
      'Nothing is waiting for you.',
    );
  });

  it('leads to the question of a run that is open already', async () => {
    const { fixture, root, settled, get, click } = await open('#chat/c1');
    await settled(() => expect(get('#agent-question')).not.toBeNull());
    get('#prompt').focus();
    get(bell).focus();
    click(bell);
    click('dialog[open] a[aria-label="Answer: Webhooks fail at night"]');
    expect(root.dialog).toBe('');
    await settled(() => expect(document.activeElement).toBe(get('#agent-question')));
    expect(location.hash).toBe('#chat/c1');
    // The title alone closes the window and leaves the focus where it was.
    get(bell).focus();
    click(bell);
    click('dialog[open] a.studio-subject[href="#chat/c1"]');
    expect(root.dialog).toBe('');
    // jsdom follows a link a moment later.
    await new Promise((done) => setTimeout(done));
    fixture.detectChanges();
    expect(document.activeElement).not.toBe(get('#agent-question'));
  });

  it('waits for the conversation, and not for a person who has gone on', async () => {
    let arrive = () => {};
    const late = () => new Promise<void>((done) => (arrive = done));
    const answered = items.getMockImplementation()!;
    items.mockImplementation(async (input) => {
      await late();
      return answered(input);
    });
    const { root, settled, get, click } = await open();
    click('#waiting a[aria-label="Answer: Webhooks fail at night"]');
    await settled(() => expect(root.run?.id).toBe('c1'));
    await settled(() => expect(items).toHaveBeenCalled());
    expect(get('#agent-question')).toBeNull();
    arrive();
    await settled(() => expect(document.activeElement).toBe(get('#agent-question')));
    get('.gw-nav a[href="#home"]').click();
    await settled(() => expect(root.page).toBe('home'));
    items.mockClear();
    click('#waiting a[aria-label="Answer: Retry the webhooks"]');
    await settled(() => expect(items).toHaveBeenCalled());
    get('#prompt').focus();
    arrive();
    await settled(() => expect(get('#agent-question')).not.toBeNull());
    expect(document.activeElement).toBe(get('#prompt'));
  });

  it('does not take an earlier question for the one that waits', async () => {
    const { root, settled, get, click } = await open('#task/b.PAY-311/r1');
    await settled(() => expect(get('#agent-question')).not.toBeNull());
    get('.gw-nav a[href="#home"]').click();
    await settled(() => expect(root.page).toBe('home'));
    snapshot = {
      ...snapshot,
      runs: snapshot.runs.map((r) =>
        r.id === 'r1'
          ? { ...r, revision: 9, waits: { since: at(40), question: 'Which queue?' } }
          : r,
      ),
    };
    questions['r1'] = [question('Which queue?')];
    await root.poll();
    await settled(() => expect(get('#waiting').textContent).toContain('Which queue?'));
    click('#waiting a[aria-label="Answer: Retry the webhooks"]');
    await settled(() => expect(document.activeElement).toBe(get('#agent-question')));
    expect(get('#agent-question').textContent!.trim()).toBe('Which queue?');
  });

  it('keeps the keyboard in place when the list changes', async () => {
    const { root, host, settled, get, click, waiting } = await open();
    const answer = (title: string) => `a[aria-label="Answer: ${title}"]`;
    get('#waiting ' + answer('Webhooks fail at night')).focus();
    const without = async (id: string) => {
      snapshot = {
        ...snapshot,
        runs: snapshot.runs.map((r) =>
          r.id === id ? { ...r, status: 'Running', waits: undefined } : r,
        ),
      };
      await root.poll();
    };
    await without('r3');
    await settled(() => expect(waiting('#waiting')).toHaveLength(2));
    expect(document.activeElement).toBe(get('#waiting ' + answer('Webhooks fail at night')));
    await without('c1');
    await settled(() => expect(waiting('#waiting')).toHaveLength(1));
    await settled(() => expect(document.activeElement).toBe(get('#prompt')));
    // The window of the bell goes on at its own button.
    click(bell);
    get('dialog[open] ' + answer('Retry the webhooks')).focus();
    await without('r1');
    await settled(() => expect(host.querySelector('.studio-waiting')).toBeNull());
    await settled(() =>
      expect(document.activeElement).toBe(get('dialog[open] .gw-dialog__footer .gw-btn')),
    );
  });
});
