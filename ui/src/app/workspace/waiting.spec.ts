import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../kit/announcer';
import { workspaceIcons } from './icons';
import type { ApprovalRequest, Question, Run, Snapshot, Thread } from './model';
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
  assignees: ['You'],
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
  /** What the core tells about the requests of a run. */
  let requests: Record<string, Pick<Thread, 'request' | 'decisions'>>;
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
      r4: [question('Which host?')],
    };
    requests = {};
    items = vi.fn(async (input) => {
      const { id } = input as { id: string };
      const value = snapshot.runs.find((r) => r.id === id);
      const asked = { questions: questions[id] ?? null, ...requests[id] };
      return { value: { run: value, messages: [], ...asked, plan: null } };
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
    // What waits longest comes first, also on a ticket that is out of reach by now.
    const order = [
      ['Out of reach OPS-9 · Waiting for your answer', '#task/x.OPS-9/r4'],
      ['Not in the lists PAY-9 · Waiting for your answer', '#task/b.PAY-9/r3'],
      ['Webhooks fail at night Chat · Review file change: queue.ts', '#chat/c1'],
      ['Retry the webhooks PAY-311 · How many retries?', '#task/b.PAY-311/r1'],
    ];
    expect(waiting('#waiting')).toEqual(order);
    expect(numbers()).toEqual(['4', '4', '4']);
    expect(get('.gw-nav a[href="#home"]').getAttribute('aria-label')).toBe('Home, 4 waiting');
    expect(get('.gw-nav a[href="#tasks"]').getAttribute('aria-label')).toBe('Tasks');
    expect(get(bell).getAttribute('aria-label')).toBe('Notifications, 4 waiting');
    // Of a ticket in the list above, only a run that is still in work is news here.
    expect(recent()).toEqual(['#task/b.PAY-311/r2', '#chat/c2']);
    expect(
      Array.from(host.querySelectorAll('[role=tab]'), (tab) => tab.firstChild!.textContent!.trim()),
    ).toEqual(['Recent work', 'In progress', 'In review', 'Merged', 'To do', 'Done']);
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
    await settled(() => expect(waiting('#waiting')).toEqual(order.slice(0, 3)));
    expect(numbers()).toEqual(['3', '3', '3']);
    expect(recent()).toEqual(['#task/b.PAY-311/r2', '#chat/c2']);
    // The conversation stays with its page, so the agent gets its answer.
    click('#waiting a[aria-label="Answer: Out of reach"]');
    await settled(() => expect(document.activeElement).toBe(get('#agent-question')));
    expect([root.run?.id, get('#agent-question').textContent!.trim()]).toEqual([
      'r4',
      'Which host?',
    ]);
  });

  it('begins with five on Home, and shows the others at a press', async () => {
    const [one] = snapshot.runs.filter((r) => r.id === 'c1');
    snapshot.runs = Array.from({ length: 7 }, (_, n) => ({
      ...{ ...one, id: 'c' + n, title: 'Chat ' + n },
      waits: { since: `2026-01-01T00:0${n}:00Z`, question: 'Which one?' },
    }));
    const { host, get, click, settled, numbers, waiting } = await open();
    expect(numbers()).toEqual(['7', '7', '7']);
    expect(waiting('#waiting')).toHaveLength(5);
    const more = () => get('#waiting .gw-card__body > button');
    expect(more().textContent!.trim()).toBe('Show 2 more');
    click('#waiting .gw-card__body > button');
    await settled(() => expect(waiting('#waiting')).toHaveLength(7));
    expect(more()).toBeNull();
    // The keyboard goes on with the first of them.
    await settled(() => expect(document.activeElement).toBe(host.querySelectorAll('#waiting .studio-subject')[5]));
    click(bell);
    expect(waiting('dialog[open]')).toHaveLength(7);
  });

  it('leaves no empty block or number', async () => {
    snapshot.runs = snapshot.runs.filter((r) => r.status !== 'Needs you');
    const { host, get, click } = await open();
    expect(
      host.querySelector('#waiting, #stages .gw-badge--warning, [href="#home"] .gw-counter, ' + bell + ' .gw-counter'),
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
    await without('r4');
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

  describe('for a decision in GRAI', () => {
    const console = vi.fn<NonNullable<Window['workspaceGrai']>>();
    const asks: ApprovalRequest = {
      id: 'Q1',
      connection: 'orders-dev',
      tool: 'sql_execute',
      change: true,
      environment: 'dev',
      endpoint: 'default',
      language: 'sql',
      text: 'DELETE FROM carts;',
    };
    const change = (id: string, over: Partial<Run>) => {
      const runs = snapshot.runs.map((r) =>
        r.id === id ? { ...r, ...over, revision: r.revision + 1 } : r,
      );
      snapshot = { ...snapshot, runs };
    };

    beforeEach(() => {
      const deadline = new Date(Date.now() + 285_000).toISOString();
      const request = { ...asks, deadline };
      const waits = { since: at(40), request };
      snapshot.runs = snapshot.runs.map((r) => (r.id === 'r1' ? { ...r, waits } : r));
      delete questions['r1'];
      requests['r1'] = { request, decisions: {} };
      window.workspace!['services.status'] = async () => ({
        value: { state: 'ready', count: 1, message: 'Ready' },
      });
      vi.stubGlobal('workspaceGrai', console.mockReset().mockResolvedValue({ value: true }));
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.id === 'web-page' ? new DOMRect(240, 56, 700, 600) : new DOMRect();
      });
    });
    const title = () => document.querySelector('.gw-titlebar .gw-text-h3')?.textContent;
    /** What the native view of GRAI shows. */
    const shown = () => console.mock.calls.filter(([action]) => action === 'show').at(-1)?.[2];

    it('stands first and leads to the exact request', async () => {
      const { root, host, settled, get, click, waiting } = await open();
      const [first, second] = waiting('#waiting');
      expect(first).toEqual([
        'Retry the webhooks PAY-311 · Wants to change orders-dev · auto-deny in 4 min',
        '#task/b.PAY-311/r1',
      ]);
      expect(second[0]).toBe('Out of reach OPS-9 · Waiting for your answer');
      const buttons = Array.from(host.querySelectorAll('#waiting .gw-btn'), (a) => [
        a.textContent!.trim(),
        a.classList.contains('gw-btn--primary'),
      ]);
      expect(buttons).toEqual([
        ['Review', true],
        ['Answer', false],
        ['Answer', false],
        ['Answer', false],
      ]);
      click(bell);
      click('dialog[open] a[aria-label="Review the request: Retry the webhooks"]');
      expect(root.dialog).toBe('');
      await settled(() => expect(root.page).toBe('grai'));
      expect(location.hash).toBe('#grai/request/Q1');
      expect(title()).toBe('Review request');
      expect(get('main h1').textContent).toBe('Review request');
      const back = get('.gw-titlebar a[aria-label="Back to PAY-311"]');
      expect(back.getAttribute('href')).toBe('#task/b.PAY-311/r1');
      await settled(() => expect(shown()).toBe('r1/Q1'));
    });

    it('returns to the task with the outcome that the core reports', async () => {
      const said = vi.spyOn(TestBed.inject(Announcer), 'announce');
      const ends = [
        ['running', 'Approved in GRAI.'],
        ['completed', 'Approved in GRAI.'],
        ['failed', 'Approved in GRAI.'],
        ['rejected', 'Declined in GRAI.'],
        ['expired', 'The request expired.'],
        ['cancelled', 'GRAI withdrew the request.'],
        ['unknown', 'The request no longer waits.'],
      ];
      const { root, settled } = await open('#grai/request/Q1');
      for (const [n, [state, words]] of ends.entries()) {
        const id = 'Q' + (n + 1);
        await settled(() => expect(root.requested?.request).toBe(id));
        await settled(() => expect(shown()).toBe('r1/' + id));
        // The next request of the same run waits already.
        const request = { ...asks, id: 'Q' + (n + 2) };
        requests['r1'] = { request, decisions: { [id]: state } };
        change('r1', { waits: { since: at(41), request } });
        said.mockClear();
        await root.poll();
        await settled(() => expect(root.run?.id).toBe('r1'));
        expect(location.hash).toBe('#task/b.PAY-311/r1');
        expect(said).toHaveBeenCalledExactlyOnceWith(`${words} Back in PAY-311.`);
        await settled(() => expect(root.approval?.id).toBe(request.id));
        location.hash = '#grai/request/' + request.id;
      }
    });

    it('stays with a request that its run has left behind', async () => {
      const { root, settled } = await open('#grai/request/Q1');
      await settled(() => expect(shown()).toBe('r1/Q1'));
      change('r1', { status: 'Stopped', waits: undefined });
      requests['r1'] = { request: null, decisions: { Q1: 'left' } };
      await root.poll();
      expect(location.hash).toBe('#grai/request/Q1');
      expect(root.back).toEqual(['task/b.PAY-311/r1', 'PAY-311']);
      // Another run changes nothing here.
      change('c1', { status: 'Stopped', waits: undefined });
      items.mockClear();
      await root.poll();
      expect(items).not.toHaveBeenCalled();
    });

    it('takes the outcome from the core alone', async () => {
      const { root, settled } = await open('#grai/request/Q1');
      await settled(() => expect(shown()).toBe('r1/Q1'));
      const claim = { type: 'grai:request', id: 'Q1', state: 'approved' };
      window.dispatchEvent(new MessageEvent('message', { data: claim, origin: location.origin }));
      // A reply or a question of the agent is no decision either.
      change('r1', { title: 'PAY-311 · Approved in GRAI', messages: 9 });
      await root.poll();
      expect(location.hash).toBe('#grai/request/Q1');
      expect(root.requested?.run.id).toBe('r1');
    });

    it('opens the list of approvals for a request that no longer waits', async () => {
      const { root, settled } = await open('#grai/request/OLD');
      await settled(() => expect(shown()).toBe('/'));
      expect(title()).toBe('GRAI');
      expect(root.back).toEqual(['home', 'Home']);
      // The same page of GRAI goes on, without another sign-in.
      location.hash = '#grai/request/Q1';
      await settled(() => expect(shown()).toBe('r1/Q1'));
      location.hash = '#grai';
      await settled(() => expect(shown()).toBe(''));
      expect(console.mock.calls.map(([action]) => action)).toEqual(['show', 'show', 'show']);
      for (const path of ['request', 'request/', 'request/a%20b', 'request/Q1/more', 'other/Q1']) {
        location.hash = '#grai/' + path;
        await settled(() => expect(location.hash, path).toBe('#grai'));
      }
    });
  });
});
