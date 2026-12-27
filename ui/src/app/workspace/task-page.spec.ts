import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../kit/announcer';
import { workspaceIcons } from './icons';
import type { Run, Snapshot } from './model';
import { TaskView, empty } from './tickets/task-view';
import type { Issue } from './tickets/tickets-store';
import { Workspace } from './workspace';

type Reply = { value: unknown } | { error: string };

const row: Issue = {
  id: 'b.10001',
  source: 'jira',
  scope: 'PAY',
  key: 'PAY-318',
  title: 'Show the refund reason',
  status: 'To do',
  type: 'Story',
  phase: 'todo',
  revision: '1',
};
const full: Issue = {
  ...row,
  description:
    'Support cannot see why a refund was made.\n\nAcceptance criteria\n- Show the reason.',
  comments: [
    {
      id: 'c1',
      revision: '2026-01-01',
      author: 'Sam',
      body: 'Seen again.',
      own: false,
      edited: false,
    },
  ],
  transitions: [{ id: '11', name: 'In progress' }],
};
const checkouts = [
  { id: 'api', name: 'API', base: 'main', branch: 'update/r1', direct: false, merged: false },
];
const changes = {
  checkouts: [{ ...checkouts[0], head: 'aaa', changed: true, dirty: true }],
  diff: {
    digest: 'd',
    patch: 'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n',
    truncated: false,
  },
  head: 'aaa',
  branch: 'update/r1',
  dirty: true,
  tested: [],
};
const started = (id: string, over: Partial<Run> = {}): Run => ({
  id,
  title: 'PAY-318 · Show the refund reason',
  ticket: row.id,
  linked: '',
  project: 'p',
  agent: 'codex',
  model: '',
  effort: '',
  mode: 'manual',
  status: 'In review',
  revision: 1,
  branch: '',
  base: '',
  repository: '',
  tokens: 0,
  updated: '2026-01-01T00:00:00Z',
  ...over,
});

describe('Task page', () => {
  const previous = location.href;
  let snapshot: Snapshot;
  let issue: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;
  let saved: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;

  beforeEach(() => {
    // Each look at the clock is later than the one before, so every press is meant.
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 1000));
    snapshot = {
      started: true,
      connected: { codex: true },
      folders: { api: 'API' },
      runs: [],
      projects: [
        {
          id: 'p',
          name: 'Payments',
          folders: ['api'],
          sources: ['jira:PAY'],
          assignee: '',
          status: '',
          keyword: '',
          memory: '',
          revision: 1,
        },
      ],
      assignments: {},
      drafts: {},
      migration: {
        present: false,
        code: 'NONE',
        schema: 0,
        services: 0,
        disabled: 0,
        trackers: 0,
        accounts: 0,
        runs: 0,
      },
    };
    issue = vi.fn(async () => ({ value: full }));
    saved = vi.fn(async () => ({ value: 1 }));
    const ok = (value: unknown) => async () => ({ value });
    window.workspace = {
      'workspace.snapshot': async () => ({ value: snapshot }),
      'agent.list': ok([
        { id: 'codex', name: 'Codex', ready: true, installed: true, connected: true },
      ]),
      'preferences.get': ok(null),
      'services.status': ok({ state: 'offline', count: 0, message: 'Offline' }),
      'integration.status': ok([
        {
          id: 'b',
          provider: 'jira',
          host: 'example.atlassian.net',
          account: 'demo',
          scopes: ['PAY'],
          checked: '2026-01-01T00:00:00Z',
          pending: false,
        },
      ]),
      'issue.list': ok({ issues: [row], partial: false }),
      'issue.get': issue,
      'draft.save': saved,
      'repository.origins': ok({ api: 'acme/api' }),
      'repository.branches': ok({
        branch: 'main',
        head: 'aaa',
        branches: ['main'],
        heads: { main: 'aaa' },
        dirty: false,
      }),
      // The person has decided about every folder before.
      'repository.folders': async (input) => ({
        value: (input as { ids: string[] }).ids.map((id) => ({
          id,
          name: id,
          place: '~/' + id,
          trusted: false,
          projects: [],
        })),
      }),
      'run.items': async (input) => ({
        value: {
          run: snapshot.runs.find((r) => 'id' in input && r.id === input.id),
          messages: [],
          questions: null,
          plan: null,
        },
      }),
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
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.workspace;
    history.replaceState(null, '', previous);
  });

  async function open(hash: string, rows = 1) {
    history.replaceState(null, '', hash);
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    const host: HTMLElement = fixture.nativeElement;
    const settled = (check: () => void) =>
      vi.waitFor(() => {
        fixture.detectChanges();
        check();
      });
    const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
      host.querySelector<T>(selector)!;
    const go = async (path: string) => {
      root.go(path);
      await vi.waitFor(() => expect('#' + root.path).toBe(location.hash));
      fixture.detectChanges();
    };
    await settled(() => {
      expect(root.tickets.issues()).toHaveLength(rows);
      expect(root.app?.id).toBe('codex');
      expect(root.page).toBe('task');
    });
    return { fixture, root, host, settled, get, go };
  }
  const prompt = '#prompt';
  const selected = '.studio-runs [aria-selected="true"]';
  /** A button of the block with the next steps, or an item of its menu. */
  const step = (host: HTMLElement, name: string) =>
    Array.from(host.querySelectorAll<HTMLButtonElement>('#review-actions button')).find((button) =>
      button.textContent!.trim().startsWith(name),
    )!;
  /** The buttons that lead on. A page has one at most, so that the next step is plain. */
  const mains = (host: HTMLElement) =>
    Array.from(
      host.querySelectorAll(
        '#thread .gw-btn--primary, #next-step .gw-btn--primary, #composer [type="submit"].gw-btn--primary',
      ),
      (button) => button.textContent!.trim() || button.getAttribute('aria-label'),
    );
  const pull = {
    ...{ number: 7, state: 'open', url: 'https://github.example/7', title: 'Show it', body: '' },
    ...{ draft: false, scope: 'acme/api', account: 'alex', head: 'update/r1', headSHA: 'aaa' },
    ...{ base: 'main', pushable: true },
  };
  /** What a review says about the repository of a run, with everything committed. */
  const committed = (over: object = {}) => ({
    ...changes,
    dirty: false,
    checkouts: [{ ...changes.checkouts[0], dirty: false, ...over }],
  });
  const usageWindow = 'dialog[open][aria-label="Run usage"]';

  it('leaves reviewed and completed tickets alone and never guesses a Jira transition', async () => {
    const transition = vi.fn();
    window.workspace!['issue.transition'] = transition;
    const { root } = await open('#task/b.10001/issue');
    for (const state of [
      { status: 'In review', phase: 'active' },
      { status: 'Done', phase: 'done' },
      { transitions: [{ id: '12', name: 'In review', phase: 'active' }] },
    ]) {
      issue.mockResolvedValue({ value: { ...full, ...state } });
      await root.tickets.begin(row.id);
    }
    expect(transition).not.toHaveBeenCalled();
    expect(root.tickets.change(row.id).busy).toBe(false);
  });

  it('offers the next status of the ticket in the conversation, and moves it only with a press', async () => {
    const steps = [
      { id: '11', name: 'In Progress', phase: 'active' as const },
      { id: '21', name: 'In Review', phase: 'active' as const },
      { id: '31', name: 'Done', phase: 'done' as const },
    ];
    let now = { ...full, status: 'In Progress', phase: 'active' as string, revision: '2026-01-01T09:00:00Z', transitions: steps };
    issue.mockImplementation(async () => ({ value: now }));
    const move = vi.fn(async (input: object) => {
      const { name, phase } = steps.find(({ id }) => id === (input as { status: string }).status)!;
      now = { ...now, status: name, phase, revision: '2026-01-01T11:00:00Z' };
      return { value: now };
    });
    Object.assign(window.workspace!, {
      'issue.transition': move,
      'review.diff': async () => ({ value: committed() }),
      'workspace.snapshot': async () => ({ value: structuredClone(snapshot) }),
    });
    const standing = { files: 1, added: 3, removed: 0, since: '2026-01-01T10:00:00Z' };
    snapshot.runs = [started('r1', { status: 'In review', checkouts, standing })];
    const { root, host, settled } = await open('#task/b.10001/r1');
    const quick = () => Array.from(host.querySelectorAll('[aria-label="Quick actions"] > button'), (part) => part.textContent.trim());
    const stage = () => host.querySelector('[gwStageStepper] [aria-current]')!.textContent.trim().replace(/^\d\s+/, '');
    await settled(() => expect(quick()).toEqual(['Move to In Review', 'Test on Dev', 'Code review']));
    expect(stage()).toBe('In progress');
    expect(move).not.toHaveBeenCalled();
    step(host, 'Move to In Review').focus();
    step(host, 'Move to In Review').click();
    await settled(() => expect(stage()).toBe('In review'));
    expect(move).toHaveBeenCalledExactlyOnceWith({ id: row.id, revision: '2026-01-01T09:00:00Z', status: '21' });
    // The button is gone, and a second Enter merges nothing.
    await settled(() => expect(quick()).toEqual(['Test on Dev', 'Code review']));
    await vi.waitFor(() => expect(document.activeElement?.textContent).toContain('Test on Dev'));

    // The agent has changed the work since. Its ticket stays where it is until the person moves it.
    snapshot.runs = [started('r1', { status: 'In review', revision: 2, checkouts, standing: { ...standing, since: '2026-01-01T12:00:00Z' } })];
    await root.poll();
    await settled(() => expect(quick()).toEqual(['Move back to In Progress', 'Test on Dev', 'Code review']));
    expect(stage()).toBe('In review');
    expect(move).toHaveBeenCalledOnce();
  });

  it('does not repeat a Jira transition with an unknown outcome', async () => {
    const transition = vi.fn(async () => ({ error: 'OUTCOME_UNKNOWN' }));
    window.workspace!['issue.transition'] = transition;
    const { root } = await open('#task/b.10001/issue');
    await root.tickets.begin(row.id);
    await root.tickets.begin(row.id);
    expect(transition).toHaveBeenCalledTimes(1);
    expect(root.tickets.change(row.id)).toMatchObject({ busy: false, unknown: true });
  });

  it('opens from the list row at once and fills in the rest without moving the person', async () => {
    let answer!: (reply: Reply) => void;
    issue.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { host, get, settled } = await open('#task/b.10001/issue');
    expect(get('h1').textContent?.trim()).toBe(row.title);
    expect(host.textContent).not.toContain('Loading ticket');
    const panel = get('#issue-panel');
    expect(panel.getAttribute('aria-busy')).toBe('true');
    expect(Array.from(panel.querySelectorAll('[role="status"]'), (el) => el.textContent)).toEqual([
      'Loading PAY-318 from Jira',
    ]);
    expect(panel.querySelector('.studio-facts')?.textContent).toContain('Story');
    expect(get('#edit-issue').disabled).toBe(true);
    // Everything that is on this computer works in the meantime.
    get('#run-tab-new').click();
    await settled(() => expect(get(selected).id).toBe('run-tab-new'));
    const box = get<HTMLTextAreaElement>(prompt);
    box.focus();
    box.value = 'Keep it short';
    box.dispatchEvent(new Event('input'));
    answer({ value: full });
    await settled(() =>
      expect(get('#thread').textContent).toContain('Support cannot see why a refund was made.'),
    );
    expect(get('#thread [aria-busy]').getAttribute('aria-busy')).toBe('false');
    expect(get(prompt)).toBe(box);
    expect(box.value).toBe('Keep it short');
    expect(document.activeElement).toBe(box);
  });

  it('takes a work project before the tracker answers and shows it at once', async () => {
    snapshot.projects.push({ ...snapshot.projects[0], id: 'q', name: 'Orders' });
    snapshot.runs = [started('r1')];
    snapshot.assignments = { [row.id]: 'p' };
    const silence = () => new Promise<Reply>(() => {});
    issue.mockImplementation(silence);
    let answer!: (reply: Reply) => void;
    const set = vi.fn((_input: object) => new Promise<Reply>((resolve) => (answer = resolve)));
    Object.assign(window.workspace!, { 'issue.list': silence, 'issue.workProject.set': set });
    const { root, get, settled } = await open('#task/b.10001/issue', 0);
    // The run on this computer names the ticket, here and in the list of recent work.
    expect(get('h1').textContent?.trim()).toBe(row.title);
    expect(get('#stages a').textContent).toContain(row.title);
    const picker = () => get('[aria-label^="Work project"]');
    const pick = (name: string) => {
      picker().click();
      Array.from(document.querySelectorAll<HTMLElement>('#pick-workspace [role^="menuitem"]'))
        .find((item) => item.textContent?.includes(name))!
        .click();
    };
    expect(picker().textContent).toContain('Payments');
    pick('Orders');
    await settled(() => expect(picker().textContent).toContain('Orders'));
    expect(set).toHaveBeenCalledExactlyOnceWith({ ticket: row.id, project: 'q' });
    answer({ error: 'DENIED' });
    await settled(() => expect(picker().textContent).toContain('Payments'));
    expect(root.error).not.toBe('');
    pick('Orders');
    snapshot = { ...snapshot, assignments: { [row.id]: 'q' } };
    answer({ value: true });
    await settled(() => expect(root.state?.assignments[row.id]).toBe('q'));
    expect(picker().textContent).toContain('Orders');
  });

  it('asks for the project of a run only once the ticket is known', async () => {
    snapshot.projects[0].sources = ['jira:OTHER'];
    let rows!: (reply: Reply) => void;
    issue.mockReturnValue(new Promise(() => {}));
    window.workspace!['issue.list'] = () => new Promise<Reply>((resolve) => (rows = resolve));
    const { get, settled } = await open('#task/b.10001', 0);
    const card = () => get('#thread .gw-card');
    expect(card().textContent).not.toContain('Where should the agent work?');
    expect(card().querySelector('.gw-skeleton')).toBeTruthy();
    rows({ value: { issues: [row], partial: false } });
    await settled(() => expect(card().textContent).toContain('Where should the agent work?'));
  });

  it('picks the only matching project of a ticket that is not in the list', async () => {
    let answer!: (reply: Reply) => void;
    issue.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    window.workspace!['issue.list'] = async () => ({ value: { issues: [], partial: false } });
    const { root, get, settled } = await open('#task/b.10001/new', 0);
    expect(root.draft.project).not.toBe('p');
    answer({ value: full });
    await settled(() => expect(root.draft.project).toBe('p'));
    await settled(() => expect(get('#thread').textContent).toContain('API · main'));
  });

  it('shows the settings that a run has, also when it was being read during the change', async () => {
    snapshot.runs = [started('r1')];
    const { root, settled } = await open('#task/b.10001/r1');
    await vi.waitFor(() => expect(root.thread?.run.id).toBe('r1'));
    const configure = vi.fn(async (input: object) => {
      const [run] = snapshot.runs;
      const { mode } = input as Run;
      snapshot = { ...snapshot, runs: [{ ...run, mode, revision: run.revision + 1 }] };
      return { value: snapshot.runs[0] };
    });
    // The answer from before the change arrives after it.
    const old = snapshot;
    const held: ((reply: Reply) => void)[] = [];
    let hold = true;
    Object.assign(window.workspace!, {
      'run.configure': configure,
      'workspace.snapshot': () =>
        hold
          ? new Promise<Reply>((resolve) => held.push(resolve))
          : Promise.resolve({ value: snapshot }),
    });
    const reading = root.poll();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    root.chooseMode('auto');
    await vi.waitFor(() => expect(configure).toHaveBeenCalledOnce());
    hold = false;
    held[0]({ value: old });
    await reading;
    await settled(() => expect(root.busy).toBe(false));
    expect(root.draft.mode).toBe('auto');
    root.chooseMode('manual');
    await vi.waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
    expect(configure).toHaveBeenLastCalledWith({ id: 'r1', revision: 2, mode: 'manual' });
    await settled(() => expect(root.draft.mode).toBe('manual'));
    // A change from elsewhere shows up as well, and an answer that was overtaken does not undo it.
    hold = true;
    const late = root.reload();
    hold = false;
    const [run] = snapshot.runs;
    const before = snapshot;
    snapshot = { ...snapshot, runs: [{ ...run, mode: 'auto', revision: 4 }] };
    await root.poll();
    expect(root.draft.mode).toBe('auto');
    held[1]({ value: before });
    await late;
    expect(root.draft.mode).toBe('auto');
    expect(root.run?.revision).toBe(4);
  });

  it('shows the last text at once on a return visit and replaces it in place', async () => {
    const { get, go, settled } = await open('#task/b.10001/issue');
    await settled(() => expect(get('#issue-panel').textContent).toContain('Seen again.'));
    expect(get('#edit-issue').disabled).toBe(false);
    let answer!: (reply: Reply) => void;
    issue.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await go('home');
    await go('task/b.10001/issue');
    const panel = get('#issue-panel');
    expect(panel.textContent).toContain('Seen again.');
    expect(panel.getAttribute('aria-busy')).toBe('false');
    expect(panel.querySelector('.gw-skeleton')).toBeNull();
    // An edit needs the current text.
    expect(get('#edit-issue').disabled).toBe(true);
    answer({ value: { ...full, description: 'A clearer text.' } });
    await settled(() => expect(get('#issue-panel').textContent).toContain('A clearer text.'));
    expect(get('#edit-issue').disabled).toBe(false);
  });

  it('keeps the runs usable when the tracker does not answer, and tries again on request', async () => {
    snapshot.runs = [started('r1')];
    issue.mockResolvedValue({ error: 'UNAVAILABLE' });
    const { get, settled } = await open('#task/b.10001/issue');
    await settled(() =>
      expect(get('#issue-panel [role="alert"]').textContent).toContain(
        'PAY-318 did not load from Jira',
      ),
    );
    get('#run-tab-0').click();
    await settled(() => expect(get(selected).id).toBe('run-tab-0'));
    expect(get(prompt)).toBeTruthy();
    get('#issue-tab').click();
    await settled(() => expect(get(selected).id).toBe('issue-tab'));
    issue.mockResolvedValue({ value: full });
    get('#issue-panel [role="alert"] button').click();
    await settled(() => expect(get('#issue-panel').textContent).toContain('Seen again.'));
    expect(get('#issue-panel [role="alert"]')).toBeNull();
  });

  it.each([
    ['signin', '#settings'],
    ['token', undefined],
  ])(
    'waits for the end of a limit of an account with a %s and loads the task by itself',
    async (method, settings) => {
      const account = {
        id: 'b',
        provider: 'jira',
        method,
        host: 'example.atlassian.net',
        account: 'demo',
        scopes: ['PAY'],
        checked: '2026-01-01T00:00:00Z',
        pending: false,
      };
      let limited: { limited?: string } = {};
      window.workspace!['integration.status'] = async () => ({
        value: [{ ...account, ...limited }],
      });
      issue.mockImplementation(async () => {
        limited = { limited: new Date(Date.now() + 20 * 60_000).toISOString() };
        return { error: 'RATE_LIMITED' };
      });
      const { root, get, settled } = await open('#task/b.10001/issue');
      await settled(() => expect(get('#ticket-limit')).toBeTruthy());
      const note = get('#ticket-limit').textContent!.replace(/\s+/g, ' ');
      expect(note).toMatch(/Jira limits requests until \d+:\d\d\s[AP]M\./);
      expect(note).toContain(
        'PAY-318 then loads by itself. Runs and their messages are still here.',
      );
      expect(note.includes('shares this limit')).toBe(!!settings);
      expect(get('#ticket-limit a')?.getAttribute('href')).toBe(settings);
      expect(get('#issue-panel [role="alert"]')).toBeNull();
      expect(get('#issue-panel').getAttribute('aria-busy')).toBe('false');
      // What the list knows stays on the page.
      expect(get('#issue-panel .studio-facts').textContent).toContain('Story');
      root.tickets.changed();
      await settled(() => expect(root.tickets.busy()).toBe(false));
      expect(issue).toHaveBeenCalledOnce();
      limited = {};
      issue.mockResolvedValue({ value: full });
      root.tickets.changed();
      await settled(() => expect(get('#issue-panel').textContent).toContain('Seen again.'));
      expect(get('#ticket-limit')).toBeNull();
      expect(issue).toHaveBeenCalledTimes(2);
    },
  );

  it('asks for a new token when the tracker accepts the old one no longer', async () => {
    snapshot.runs = [started('r1')];
    issue.mockResolvedValue({ error: 'AUTH_REQUIRED' });
    const lists = window.workspace!['issue.list'];
    // The answer about the ticket concerns the whole account, so the list goes too.
    const { root, get, settled } = await open('#task/b.10001/issue', 0);
    const alert = '#issue-panel [role="alert"]';
    window.workspace!['issue.list'] = async () => ({ error: 'AUTH_REQUIRED' });
    await settled(() =>
      expect(get(alert)?.textContent).toContain('Jira no longer accepts your API token.'),
    );
    expect(get(alert).textContent).toContain('Runs and their messages are still here.');
    expect(get(alert + ' a').getAttribute('href')).toBe('#settings');
    expect(get(alert + ' button')).toBeNull();
    // The task comes back with the new token, without another click.
    window.workspace!['issue.list'] = lists;
    issue.mockResolvedValue({ value: full });
    await root.tickets.refresh();
    await settled(() => expect(get('#issue-panel').textContent).toContain('Seen again.'));
    expect(get(alert)).toBeNull();
  });

  it('removes the text and the unsent comment as soon as the task is out of reach', async () => {
    snapshot.runs = [started('r1')];
    const { root, get, go, settled } = await open('#task/b.10001/issue');
    await settled(() => expect(get('#issue-panel').textContent).toContain('Seen again.'));
    root.tickets.draft(row.id).comment = 'Private note';
    issue.mockResolvedValue({ error: 'DENIED' });
    await go('home');
    await go('task/b.10001/issue');
    await settled(() => expect(get('#issue-panel [role="alert"]')).toBeTruthy());
    expect(get('#issue-panel').textContent).not.toContain('Seen again.');
    expect(root.tickets.detail(row.id)).toBeUndefined();
    expect(root.tickets.drafts.get(row.id)?.comment || '').toBe('');
    // A run belongs to this computer, so its key and messages stay.
    get('#run-tab-0').click();
    await settled(() => expect(get(selected).id).toBe('run-tab-0'));
    expect(get('h1').textContent?.trim()).toBe(row.title);
  });

  it('prepares another run on the task itself, with its own draft and settings', async () => {
    snapshot.runs = [started('r1', { mode: 'auto' })];
    snapshot.drafts = {
      launch: {
        text: 'Something else',
        project: '',
        agent: 'codex',
        model: '',
        effort: '',
        mode: 'manual',
        ticket: '',
        revision: 3,
      },
    };
    let prepared!: () => void;
    const start = vi.fn(async (_input: object) => {
      await new Promise<void>((resolve) => (prepared = resolve));
      snapshot.runs = [...snapshot.runs, started('r2', { status: 'Running' })];
      return { value: snapshot.runs[1] };
    });
    const active = { ...full, status: 'In Progress', phase: 'active' as const, revision: '2' };
    const transition = vi.fn(async () => {
      issue.mockResolvedValue({ value: active });
      return { value: active };
    });
    window.workspace!['issue.transition'] = transition;
    window.workspace!['run.start'] = start;
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const { root, host, get, settled } = await open('#task/b.10001');
    // The address names the run, and the last one opens first.
    expect(location.hash).toBe('#task/b.10001/r1');
    expect(get('#run-tab-0').getAttribute('aria-selected')).toBe('true');
    expect(root.panel).toBe(true);
    get('[aria-label="New run"]').click();
    await settled(() => expect(get(selected).id).toBe('run-tab-new'));
    expect(location.hash).toBe('#task/b.10001/new');
    expect(root.page).toBe('task');
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('prompt'));
    expect(host.querySelectorAll('.studio-runs [role="tab"]')).toHaveLength(3);
    expect(root.panel).toBe(false);
    expect(root.draft).toMatchObject({
      ticket: row.id,
      project: 'p',
      agent: 'codex',
      mode: 'auto',
    });
    const box = get<HTMLTextAreaElement>(prompt);
    box.value = 'Start with the tests';
    box.dispatchEvent(new Event('input'));
    // The unsent run waits in its tab while the person looks at another one.
    get('#run-tab-0').click();
    await settled(() => expect(get<HTMLTextAreaElement>(prompt).value).toBe(''));
    get('#run-tab-new').click();
    await settled(() =>
      expect(get<HTMLTextAreaElement>(prompt).value).toBe('Start with the tests'),
    );
    await vi.waitFor(() => expect(root.selectedRows).toHaveLength(1));
    expect(get('#composer > [role="status"]').textContent).toBe('');
    // Preparing the folders takes a while. The conversation is there at once, and its box is free.
    get('#send').click();
    await settled(() => expect(get('#agent-working')?.textContent?.trim()).toBe('Starting Codex…'));
    await settled(() => expect(get('#thread .studio-user')?.textContent?.trim()).toBe('Start with the tests'));
    expect(get('#thread .studio-disclosure summary').textContent).toBe('Task context · PAY-318');
    expect([get<HTMLTextAreaElement>(prompt).value, get(selected).id]).toEqual(['', 'run-tab-new']);
    expect(get('#send').getAttribute('aria-label')).toBe('Stop');
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(transition).not.toHaveBeenCalled();
    prepared();
    await settled(() =>
      expect(transition).toHaveBeenCalledExactlyOnceWith({ id: row.id, revision: '1', status: '11' }),
    );
    await settled(() => expect(root.tickets.detail(row.id)?.status).toBe('In Progress'));
    expect(start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        draftID: 'task/b.10001',
        ticket: row.id,
        project: 'p',
        mode: 'auto',
        text: 'Start with the tests',
        checkouts: [{ id: 'api', base: 'main', direct: false, head: 'aaa' }],
      }),
    );
    expect(saved).toHaveBeenCalled();
    for (const [input] of saved.mock.calls) expect(input).toMatchObject({ id: 'task/b.10001' });
    await settled(() => expect(get(selected).id).toBe('run-tab-1'));
    expect(location.hash).toBe('#task/b.10001/r2');
    // The heading says how far the task is, and the end of the conversation what its agent does.
    expect(get('.gw-stepper [aria-current="step"]').textContent).toContain('In progress');
    expect(get('#thread #agent-working').textContent!.trim()).toBe('Codex is working');
    expect(host.querySelector('#next-step .gw-card')).toBeNull();
    expect(host.querySelector('#run-tab-new')).toBeNull();
    expect(root.panel).toBe(true);
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('prompt'));
    expect(snapshot.drafts['launch'].text).toBe('Something else');
  });

  it('shows an error above the message box, or above a page that has none', async () => {
    const refused = async () => ({ error: 'BUSY' });
    Object.assign(window.workspace!, { 'run.start': refused, 'issue.workProject.set': refused });
    const { root, get, go, settled } = await open('#task/b.10001/new');
    await vi.waitFor(() => expect(root.selectedRows).toHaveLength(1));
    get('#send').click();
    await settled(() => expect(get('#composer > [role="alert"]').textContent).toContain('is busy'));
    expect(get('#main > [role="alert"]')).toBeNull();
    get('#composer > [role="alert"] button').click();
    await settled(() => expect(get('#composer > [role="alert"]')).toBeNull());
    await go('task/b.10001/issue');
    await root.assign(row.id, '');
    await settled(() => expect(get('#main > [role="alert"]').textContent).toContain('is busy'));
  });

  it('shows an error above the page while Details covers the message box', async () => {
    window.workspace!['issue.workProject.set'] = async () => ({ error: 'BUSY' });
    snapshot.runs = [started('r1')];
    const { root, get, settled } = await open('#task/b.10001/r1');
    // In a narrow window, Details takes the place of the conversation.
    Object.assign(get(prompt), { checkVisibility: () => !root.panel });
    await root.assign(row.id, '');
    await settled(() => expect(get('#composer > [role="alert"]')).not.toBeNull());
    get('#details-toggle').click();
    await settled(() => expect(get('#main > [role="alert"]')?.textContent).toContain('is busy'));
    expect(get('#composer > [role="alert"]')).toBeNull();
    get('#details-toggle').click();
    await settled(() => expect(get('#composer > [role="alert"]')).not.toBeNull());
    expect(get('#main > [role="alert"]')).toBeNull();
  });

  it('shows that a message is on its way only in its own conversation', async () => {
    snapshot.runs = [started('r1'), started('r2')];
    let sent!: () => void;
    window.workspace!['run.send'] = async () => {
      await new Promise<void>((resolve) => (sent = resolve));
      return { value: snapshot.runs[0] };
    };
    const { root, get, settled } = await open('#task/b.10001/r1');
    const words = () => get('#thread').querySelectorAll('.studio-user').length;
    const working = () => get('#agent-working')?.textContent?.trim();
    const box = get<HTMLTextAreaElement>(prompt);
    await settled(() => expect(get('#thread .studio-messages')).not.toBeNull());
    const before = words();
    box.value = 'Go on';
    box.dispatchEvent(new Event('input'));
    get('#send').click();
    // The words are there before the core has taken them, and the box is free for the next ones.
    await settled(() => expect(working()).toBe('Codex is working'));
    await settled(() => expect([words(), box.value, get('#send').disabled]).toEqual([before + 1, '', false]));
    get('#run-tab-1').click();
    await settled(() => expect(root.run?.id).toBe('r2'));
    // Nothing of this conversation is on its way, and it takes a message at the same time.
    await settled(() => expect(words()).toBe(before));
    expect([working(), get('#send').disabled]).toEqual([undefined, false]);
    get('#run-tab-0').click();
    await settled(() => expect([working(), words()]).toEqual(['Codex is working', before + 1]));
    snapshot.runs[0] = started('r1', { status: 'Running', revision: 9 });
    sent();
    await settled(() => expect(root.thread?.run.revision).toBe(9));
    expect(working()).toBe('Codex is working');
  });

  it('starts in a folder without Git, after the download that another one needs', async () => {
    snapshot.projects[0].folders = ['api', 'notes'];
    snapshot.folders = { api: 'API', notes: 'Notes' };
    snapshot.plain = { notes: true };
    const plain = { branch: '', head: '', heads: {}, branches: [], dirty: false, plain: 'none' };
    const tracked = { ...plain, branch: 'main', branches: ['main'], heads: { main: 'aaa' } };
    window.workspace!['repository.branches'] = async (input) => ({
      value: 'id' in input && input.id === 'notes' ? plain : { ...tracked, plain: undefined },
    });
    const install = vi.fn(async (_input: object) => ({ value: true }));
    window.workspace!['program.install'] = install;
    const start = vi.fn(async (_input: object): Promise<Reply> => ({ error: 'GIT_REQUIRED' }));
    window.workspace!['run.start'] = start;
    const { root, get, settled } = await open('#task/b.10001/new');
    const card = () => get('.studio-messages, #thread').textContent!.replace(/\s+/g, ' ');
    await settled(() => expect(card()).toContain('Notes · No branch · Local'));
    expect(card()).toContain('API · main · Worktree');
    expect(root.folders).toEqual(['api']);
    await root.send();
    await settled(() => expect(get('#composer [role="alert"]').textContent).toContain('needs Git'));
    get('#composer gw-remedy button').click();
    await settled(() => expect(root.error).toBe(''));
    expect(install).toHaveBeenCalledExactlyOnceWith({ id: 'git' });
    await settled(() => expect(root.selections).toHaveLength(2));
    snapshot.runs = [started('r1', { status: 'Running' })];
    start.mockResolvedValueOnce({ value: snapshot.runs[0] });
    await root.send();
    expect(start.mock.calls[1][0]).toMatchObject({
      checkouts: [
        { id: 'api', base: 'main', direct: false, head: 'aaa' },
        { id: 'notes', base: '', direct: true, head: '' },
      ],
    });
  });

  it('names the branch before the start and keeps the repositories of an unsent run', async () => {
    snapshot.projects = [
      snapshot.projects[0],
      { ...snapshot.projects[0], id: 'q', name: 'Tools', folders: ['tools'], sources: [] },
    ];
    snapshot.folders = { api: 'API', tools: 'Tools' };
    const heads: Record<string, string> = { main: 'aaa', develop: 'ddd' };
    let gone = false;
    window.workspace!['repository.branches'] = async (input) =>
      gone && 'id' in input && input.id === 'tools'
        ? { error: 'DENIED' }
        : {
            value: {
              branch: 'main',
              head: 'aaa',
              branches: Object.keys(heads),
              heads: { ...heads },
              dirty: false,
            },
          };
    let moved = true;
    const start = vi.fn(async (_input: object) => {
      if (moved) return { error: 'STALE' };
      snapshot.runs = [started('r1', { status: 'Running' })];
      return { value: snapshot.runs[0] };
    });
    window.workspace!['run.start'] = start;
    const { root, get, settled } = await open('#task/b.10001/new');
    const card = () => get('.studio-messages, #thread').textContent!.replace(/\s+/g, ' ');
    await settled(() =>
      expect(card()).toContain('New branch · update/pay-318-show-the-refund-reason'),
    );
    expect(card()).toContain('The start moves the ticket to In Progress. You make every later move.');
    get('.studio-run-picker').click();
    await settled(() => expect(get('[data-add-repo="tools"]')).toBeTruthy());
    get('[data-add-repo="tools"]').click();
    await settled(() => expect(get('[data-remove-repo="tools"]')).toBeTruthy());
    get('dialog[open] .gw-btn--primary').click();
    await settled(() => expect(card()).toContain('Tools · main · Worktree'));
    get('#issue-tab').click();
    await settled(() => expect(get('#issue-tab').getAttribute('aria-selected')).toBe('true'));
    get('#run-tab-new').click();
    await settled(() => expect(card()).toContain('Tools · main · Worktree'));
    // Another program committed to main and took the name while the form was open.
    Object.assign(heads, { main: 'bbb', 'update/pay-318-show-the-refund-reason': 'ccc' });
    await root.send();
    expect(root.error).toContain('The project or its repositories changed.');
    await settled(() => expect(card()).toContain('update/pay-318-show-the-refund-reason-2'));
    expect(card()).toContain('Tools · main · Worktree');
    moved = false;
    await root.send();
    const checkouts = ['api', 'tools'].map((id) => ({ id, base: 'main', direct: false }));
    expect(start.mock.calls.map(([input]) => input)).toMatchObject([
      {
        branch: 'update/pay-318-show-the-refund-reason',
        checkouts: checkouts.map((c) => ({ ...c, head: 'aaa' })),
      },
      {
        branch: 'update/pay-318-show-the-refund-reason-2',
        checkouts: checkouts.map((c) => ({ ...c, head: 'bbb' })),
      },
    ]);
    // The next run starts from the project again.
    await settled(() => expect(get('[aria-label="New run"]')).toBeTruthy());
    get('[aria-label="New run"]').click();
    await settled(() => expect(card()).toContain('API · main · Worktree'));
    expect(card()).not.toContain('Tools');
    // A folder that cannot be read any more leaves the run instead of blocking it.
    root.setRepos([
      ...root.selections,
      { ...root.selections[0], id: 'tools', name: 'Tools', extra: true },
    ]);
    gone = true;
    await root.loadBranches();
    expect(root.error).toBe('Tools could not be opened. This run goes on without it.');
    expect(root.selectedRows.map((r) => r.id)).toEqual(['api']);
  });

  it('keeps a browser open for each run and gives way to Details', async () => {
    snapshot.runs = [started('r1'), started('r2')];
    const page = {
      current: 't',
      tabs: [{ id: 't', title: 'Orders' }],
      address: 'https://example.org/',
    };
    const call = vi.fn(async (name: string, _input: { runId: string }) => ({
      value: name === 'show' ? page : null,
    }));
    vi.stubGlobal('workspaceBrowser', call);
    const { root, host, get, settled } = await open('#task/b.10001/r1');
    get('#browser-toggle').click();
    await settled(() => expect(document.activeElement?.id).toBe('web-pane'));
    get('#run-tab-1').click();
    await settled(() => expect(root.run?.id).toBe('r2'));
    expect(get('#web-pane')).toBeNull();
    get('#run-tab-0').focus();
    get('#run-tab-0').click();
    await settled(() => expect(get('#web-pane')).toBeTruthy());
    expect(document.activeElement?.id).toBe('run-tab-0');
    // A mention stays beside the conversation and leaves room for the person's own words.
    root.append('[button Pay] ');
    expect(root.draft.text).toBe('[button Pay] ');
    expect(root.browser).toBe(true);
    get('#details-toggle').click();
    await settled(() => expect(get('#web-pane')).toBeNull());
    expect(host.querySelector('#details')).toBeTruthy();
    expect(root.browser).toBe(false);
  });

  it('leads from the list to the run opened last, and names it in its usage', async () => {
    const run = (id: string, status: string): Run => ({
      ...started(id),
      title: 'PAY-318 · Its name at the start',
      status,
    });
    snapshot.runs = [run('r1', 'In review'), run('r2', 'In review')];
    const { root, get, go, settled } = await open('#task/b.10001/r1');
    TestBed.inject(TaskView).current.set(empty());
    get('#run-usage').click();
    const subtitle = () => get('dialog[open] .gw-dialog__description').textContent;
    await settled(() => expect(subtitle()).toBe('PAY-318 · Run 1 · Show the refund reason'));
    await go('tasks');
    const leads = () => get<HTMLAnchorElement>('.studio-row')?.hash;
    await settled(() => expect(leads()).toBe('#task/b.10001/r1'));
    get<HTMLAnchorElement>('.studio-row').click();
    await settled(() => expect(root.run?.id).toBe('r1'));
    await go('task/b.10001/r2');
    await go('tasks');
    await settled(() => expect(leads()).toBe('#task/b.10001/r2'));
  });
  it('leads from a list to the changes that wait for a review', async () => {
    window.workspace!['review.diff'] = async () => ({ value: committed() });
    const standing = { files: 1, added: 1, removed: 1 };
    snapshot.runs = [started('r1', { checkouts, standing })];
    const { root, get, go, settled } = await open('#task/b.10001/issue');
    TestBed.inject(TaskView).current.set(empty());
    await go('tasks');
    const review = '#work-list [aria-label="Review: Show the refund reason"]';
    await settled(() => expect(get(review)).not.toBeNull());
    get(review).click();
    await settled(() => expect(root.run?.id).toBe('r1'));
    await settled(() => expect(get('dialog[open] .gw-dialog__title')?.textContent).toContain('Review changes'));
    get('dialog[open] [aria-label^="Close"]').click();
    // The button did its work once. The page opens without the window from now on.
    await go('tasks');
    await go('task/b.10001/r1');
    await settled(() => expect(get('#review-actions .gw-btn--primary')).not.toBeNull());
    expect(get('dialog[open]')).toBeNull();
  });

  it('sends what the agent has offered, and leaves the message box alone', async () => {
    const next = [{ label: 'Add a test for the timeout', detail: 'Only the retry has one.' }];
    const send = vi.fn(async (_input: object): Promise<Reply> => {
      snapshot.runs = [started('r1', { status: 'Running', revision: 2 })];
      return { value: snapshot.runs[0] };
    });
    const items = window.workspace!['run.items'];
    Object.assign(window.workspace!, {
      'run.next': send,
      'run.items': async (input: object) => {
        const { value } = (await items(input)) as { value: object };
        return { value: { ...value, next: snapshot.runs[0].status === 'Running' ? null : next } };
      },
      'workspace.snapshot': async () => ({ value: structuredClone(snapshot) }),
    });
    snapshot.runs = [started('r1')];
    const { root, host, get, settled } = await open('#task/b.10001/r1');
    await settled(() => expect(get('.studio-offer')).not.toBeNull());
    root.draft.text = 'My own words';
    get('.studio-offer').click();
    await settled(() => expect(root.run?.status).toBe('Running'));
    expect(send).toHaveBeenCalledExactlyOnceWith({ id: 'r1', revision: 1, label: 'Add a test for the timeout' });
    expect(root.draft.text).toBe('My own words');
    await settled(() => expect(host.querySelector('.studio-offer')).toBeNull());
  });

  it('compares finished work with Git by itself, and leaves its ticket in the review', async () => {
    const standing = { files: 1, added: 3, removed: 0, since: '2026-01-01T10:00:00Z' };
    let fresh = false;
    const survey = vi.fn(async (_input: object) => {
      const [run] = snapshot.runs;
      if (fresh) snapshot.runs = [{ ...run, standing }];
      return { value: fresh };
    });
    const move = vi.fn(async (_input: object) => ({ value: { ...full, status: 'In Progress', phase: 'active', revision: '2' } }));
    const transitions = [{ id: '11', name: 'In Progress', phase: 'active' as const }];
    issue.mockResolvedValue({ value: { ...full, status: 'In Review', phase: 'active', transitions } });
    Object.assign(window.workspace!, {
      'runs.survey': survey,
      'issue.transition': move,
      'workspace.snapshot': async () => ({ value: structuredClone(snapshot) }),
    });
    snapshot.runs = [started('r1', { status: 'Running' })];
    const { root, settled } = await open('#task/b.10001/issue');
    // Somebody can have merged work while GateRook was closed.
    expect(survey.mock.calls).toEqual([[{}]]);
    fresh = true;
    snapshot.runs = [started('r1', { status: 'In review', revision: 2 })];
    await root.poll();
    await settled(() => expect(root.state?.runs[0].standing).toEqual(standing));
    expect(survey).toHaveBeenLastCalledWith({ id: 'r1' });
    fresh = false;
    await root.poll();
    expect(survey).toHaveBeenCalledTimes(2);
    root.resumeDiscovery();
    expect(survey).toHaveBeenCalledTimes(3);
    snapshot.runs = [started('r1', { status: 'Running', revision: 3, standing })];
    await root.poll();
    snapshot.runs = [started('r1', { status: 'In review', revision: 4, standing })];
    await root.poll();
    await settled(() => expect(survey).toHaveBeenCalledTimes(4));
    // Only the person moves it, whatever the agent has changed.
    expect(move).not.toHaveBeenCalled();
  });

  it('knows how finished work stands also when the page of the run has asked Git first', async () => {
    const standing = { files: 1, added: 3, removed: 0, since: '2026-01-01T10:00:00Z' };
    // The answer to the page is stored already, so the comparison finds nothing new.
    const survey = vi.fn(async (_input: object) => {
      snapshot.runs = [{ ...snapshot.runs[0], standing }];
      return { value: false };
    });
    Object.assign(window.workspace!, {
      'runs.survey': survey,
      'workspace.snapshot': async () => ({ value: structuredClone(snapshot) }),
    });
    snapshot.runs = [started('r1', { status: 'Running' })];
    const { root, settled } = await open('#task/b.10001/issue');
    snapshot.runs = [started('r1', { status: 'In review', revision: 2 })];
    await root.poll();
    await settled(() => expect(root.state?.runs[0].standing).toEqual(standing));
  });

  it('says in the heading that closed work is in no branch, and lets it be merged', async () => {
    window.workspace!['workspace.snapshot'] = async () => ({ value: structuredClone(snapshot) });
    const standing = { files: 1, added: 3, removed: 0, since: '2026-01-01T10:00:00Z' };
    const closed = { ...full, status: 'Done', phase: 'done', moved: '2026-01-01T11:00:00Z' };
    issue.mockResolvedValue({ value: closed });
    snapshot.runs = [started('r1', { status: 'In review', standing })];
    const { root, host, settled } = await open('#task/b.10001/r1');
    const steps = () =>
      Array.from(host.querySelectorAll<HTMLElement>('[gwStageStepper] > li'), (li) => [li.title, li.dataset['state']].join(' '));
    await settled(() =>
      expect(steps()).toEqual(['To do complete', 'In progress complete', 'In review complete', 'Done complete']),
    );
    expect(root.closedTicket).toEqual({ over: true, says: 'Jira says Done' });
    // The agent goes on after that, and its changes are new.
    snapshot.runs = [started('r1', { status: 'In review', revision: 2, standing: { ...standing, since: '2026-01-01T12:00:00Z' } })];
    await root.poll();
    await settled(() => expect(root.closedTicket).toEqual({ over: false, says: 'changed after PAY-318 was closed' }));
    expect(steps().at(-1), 'The ticket is still closed').toBe('Done complete');
  });

  it('looks after its agents while nobody sees the page, and tells the desktop', async () => {
    const tell = vi.fn();
    let hear!: (news: object) => void;
    vi.stubGlobal('workspaceNotices', tell);
    vi.stubGlobal('onWorkspaceNotices', (listener: typeof hear) => ((hear = listener), () => undefined));
    window.workspace!['workspace.snapshot'] = async () => ({ value: structuredClone(snapshot) });
    snapshot.runs = [started('r1', { status: 'Running' })];
    const { root, settled } = await open('#task/b.10001/issue');
    expect(tell.mock.calls).toEqual([['count', 0]]);
    tell.mockClear();
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    snapshot.runs = [started('r1', { status: 'Needs you', revision: 2, waits: { since: '', question: 'How many?' } })];
    hear({ look: true });
    await settled(() => expect(root.state?.runs[0].status).toBe('Needs you'));
    expect(tell.mock.calls).toEqual([
      ['show', { run: 'r1', title: 'PAY-318 · Show the refund reason', body: 'Codex asks: How many?' }],
      ['count', 1],
    ]);
    // A press on the notice leads to the run.
    hear({ open: 'gone' });
    hear({ open: 'r1' });
    await settled(() => expect(location.hash).toBe('#task/b.10001/r1'));
    tell.mockClear();
    snapshot.runs = [started('r1', { revision: 3 })];
    hear({ look: true });
    await vi.waitFor(() => expect(tell).toHaveBeenCalledWith('show', expect.objectContaining({ body: 'Codex has finished' })));
    expect(tell).toHaveBeenCalledWith('count', 0);
    // Without an agent at work there is nothing to look after.
    const reads = vi.spyOn(root, 'reload');
    hear({ look: true });
    expect(reads).not.toHaveBeenCalled();
  });

  it('asks an account what is left when the person comes to its numbers', async () => {
    const refresh = vi.fn(async (_input: object): Promise<Reply> => ({ value: false }));
    window.workspace!['usage.refresh'] = refresh;
    const asked = () => refresh.mock.calls.splice(0).map(([input]) => input);
    const work = { id: 'work', agent: 'codex', name: 'work@example.com', connected: true };
    snapshot.accounts = [{ ...work, limits: {} }];
    const updated = new Date().toISOString();
    snapshot.runs = [
      started('r1', { account: 'work', updated }),
      started('r2', { account: 'gone', updated }),
    ];
    const { root, host, get, go, settled } = await open('#task/b.10001/r2');
    expect(asked()).toEqual([]);
    await go('task/b.10001/r1');
    expect(asked()).toEqual([{ id: 'codex' }]);
    // Every reading starts the app of the account, so going around does not repeat it.
    await go('task/b.10001/issue');
    await go('task/b.10001/r1');
    window.dispatchEvent(new Event('focus'));
    expect(asked()).toEqual([]);
    await go('usage');
    await settled(() => expect(host.querySelectorAll('.studio-usage-row')).toHaveLength(2));
    expect(asked()).toEqual([{}]);
    await go('usage/runs');
    expect(asked()).toEqual([]);
    // The window of a run asks for its account alone. No answer is no reason for a message.
    refresh.mockResolvedValueOnce({ error: 'UNAVAILABLE' });
    await settled(() => expect(get('.studio-usage-list[data-runs]')).toBeTruthy());
    get('.studio-usage-row').click();
    await settled(() => expect(get(usageWindow)).toBeTruthy());
    expect(asked()).toEqual([{ id: 'codex' }]);
    expect(root.error).toBe('');
    // After some minutes the numbers are old enough.
    const later = Date.now() + 11 * 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    window.dispatchEvent(new Event('focus'));
    expect(asked()).toEqual([{}]);
  });
  it.each([undefined, { micros: 180_000, estimated: true }])(
    'shows the provider price after a turn with cost %j, keeping the draft',
    async (cost) => {
      let running = started('r1', { account: 'work', status: 'Running', tokens: 10 });
      snapshot.runs = [running];
      const refresh = vi.fn(async (): Promise<Reply> => {
        snapshot = { ...snapshot, runs: [{ ...running, cost: { micros: 270_000 } }] };
        return { value: true };
      });
      window.workspace!['usage.refresh'] = refresh;
      const { root, get, settled } = await open('#task/b.10001/r1');
      expect(refresh).not.toHaveBeenCalled();
      const box = get<HTMLTextAreaElement>(prompt);
      box.value = 'And the next step';
      box.dispatchEvent(new Event('input'));
      expect(get('#run-usage').textContent).not.toContain('$');
      running = { ...running, status: 'In review', tokens: 40, revision: 2, cost };
      snapshot = { ...snapshot, runs: [running] };
      await root.poll();
      await settled(() => expect(get('#run-usage').textContent).toContain('$0.27'));
      expect(refresh).toHaveBeenCalledExactlyOnceWith({ id: 'codex' });
      get('#run-usage').focus();
      get('#run-usage').click();
      await settled(() => expect(get(usageWindow)).toBeTruthy());
      get(usageWindow + ' footer button').click();
      await settled(() => expect(get(usageWindow)).toBeNull());
      expect(document.activeElement?.id).toBe('run-usage');
      expect(root.draft.text).toBe('And the next step');
    },
  );
  it('says that task browsers are off only to a person who opens one', async () => {
    snapshot.runs = [started('r1')];
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 10,
      y: 60,
      width: 300,
      height: 300,
    } as DOMRect);
    let off = false;
    const page = {
      current: 't',
      tabs: [{ id: 't', title: 'Orders' }],
      address: 'https://example.org/',
    };
    vi.stubGlobal('workspaceBrowser', async (name: string) => ({
      value: name === 'show' ? (off ? { off } : page) : null,
    }));
    const { root, get, go, settled } = await open('#task/b.10001/r1');
    get('#browser-toggle').click();
    await settled(() => expect(get('#web-pane')).toBeTruthy());
    await go('settings/browser');
    off = true;
    await go('task/b.10001/r1');
    await settled(() => expect(get('#web-pane')).toBeNull());
    expect(root.dialog).toBe('');
    get('#browser-toggle').click();
    await settled(() => expect(root.dialog).toBe('Task browsers are off'));
    expect(get('dialog[open] a[href="#settings/browser"]').textContent).toContain(
      'Open browser settings',
    );
    expect(get('#web-pane')).toBeNull();
  });

  it('shows the end of the conversation after an answer, wherever the person was', async () => {
    let run = started('r1', { status: 'Needs you' });
    const question = { id: 'a', title: 'Which one?', options: ['First', 'Second'] };
    snapshot.runs = [run];
    Object.assign(window.workspace!, {
      'run.items': async () => ({
        value: {
          run,
          messages: [{ role: 'codex', text: 'Reading.' }],
          questions: run.status === 'Needs you' ? [question] : null,
          plan: null,
        },
      }),
      'run.answer': async () => {
        await new Promise<void>((resolve) => (answered = resolve));
        snapshot.runs = [(run = started('r1', { status: 'Running', revision: 2 }))];
        return { value: null };
      },
    });
    let answered: (() => void) | undefined;
    const { get, settled } = await open('#task/b.10001/r1');
    await settled(() => expect(get('#questions li button').textContent).toContain('First'));
    const thread = get('#thread');
    Object.defineProperties(thread, {
      scrollHeight: { value: 900 },
      clientHeight: { value: 300 },
    });
    thread.scrollTop = 0;
    get('#questions li button').click();
    // The message box waits for the answer from the card.
    await settled(() => expect(get('#send').disabled).toBe(true));
    answered!();
    await settled(() => expect(thread.scrollTop).toBe(900));
    expect(get('#send').disabled).toBe(false);
  });

  it('keeps the buttons for the changes in sight, unless the person reads older messages', async () => {
    let answer: ((reply: { value: object }) => void) | undefined;
    window.workspace!['review.diff'] = () => new Promise((resolve) => (answer = resolve));
    snapshot.runs = [started('r1', { checkouts })];
    const { fixture, root, get, settled } = await open('#task/b.10001/r1');
    await settled(() => expect(answer).toBeTruthy());
    const thread = get('#thread');
    let height = 900;
    Object.defineProperties(thread, {
      scrollHeight: { get: () => height + (get('#review-actions') ? 100 : 0) },
      clientHeight: { value: 300 },
    });
    thread.scrollTop = 600;
    answer!({ value: changes });
    await settled(() => expect(get('#review-actions')).toBeTruthy());
    await settled(() => expect(thread.scrollTop).toBe(1000));

    // The second time, a long answer has come in and the person has gone on to read it.
    for (const [revision, at] of [
      [2, 100],
      [3, 1800],
    ]) {
      thread.scrollTop = at;
      answer = undefined;
      snapshot.runs = [started('r1', { checkouts, revision })];
      await root.poll();
      height = 2900;
      const head = 'head-' + revision;
      answer!({ value: { ...changes, checkouts: [{ ...changes.checkouts[0], head }] } });
      await vi.waitFor(() => expect(root.reviews.repos(root.run)[0].head).toBe(head));
      await fixture.whenStable();
      expect(thread.scrollTop).toBe(at);
    }
  });

  it('keeps the end of the conversation in sight when something takes room from it', async () => {
    const resized = new Map<Element, () => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly changed: () => void) {}
        observe(element: Element) {
          resized.set(element, this.changed);
        }
        disconnect() {}
      },
    );
    snapshot.runs = [started('r1')];
    const { root, get, settled } = await open('#task/b.10001/r1');
    const thread = get('#thread');
    let [top, room] = [0, 300];
    Object.defineProperties(thread, {
      scrollHeight: { value: 900 },
      clientHeight: { get: () => room },
      scrollTop: { get: () => top, set: (to: number) => (top = Math.min(to, 900 - room)) },
    });
    root.toEnd();
    root.error = 'GateRook is busy.';
    await settled(() => expect(top).toBe(600));
    const resize = (height: number) => {
      room = height;
      resized.get(thread)!();
      return top;
    };
    expect(resize(100)).toBe(800);
    // Details covers it in a narrow window.
    expect(resize(0)).toBe(800);
    // The person reads older messages.
    top = 100;
    expect(resize(200)).toBe(100);
  });

  it('lets the agent merge in the conversation while the person goes on, and ends the run', async () => {
    let merged = false;
    window.workspace!['review.diff'] = async () => ({ value: committed({ merged, done: merged }) });
    const merge = vi.fn(async (_input: object) => {
      snapshot.runs = [started('r1', { status: 'Running', revision: 2, checkouts })];
      return { value: snapshot.runs[0] };
    });
    window.workspace!['run.merge'] = merge;
    // The page learns of the turn only when it reads the workspace again.
    window.workspace!['workspace.snapshot'] = async () => ({ value: structuredClone(snapshot) });
    snapshot.runs = [started('r1', { checkouts })];
    const { root, host, get, settled } = await open('#task/b.10001/r1');
    await settled(() => expect(mains(host)).toEqual(['Merge to main']));
    step(host, 'Merge to main').focus();
    step(host, 'Merge to main').click();
    await settled(() => expect(root.run?.status).toBe('Running'));
    expect(merge).toHaveBeenCalledExactlyOnceWith({
      ...{ id: 'r1', revision: 1 },
      targets: { api: 'main' },
    });
    // Nothing is in the way. The person can write to the agent, or go on elsewhere.
    expect(get('dialog[open]')).toBeNull();
    await settled(() => expect(get('#agent-working')).toBeTruthy());
    await settled(() => expect(document.activeElement).toBe(get('#prompt')));
    expect(root.busy).toBe(false);
    merged = true;
    snapshot.runs = [started('r1', { status: 'Merged', revision: 3, checkouts })];
    await root.poll();
    await settled(() => expect(root.run?.status).toBe('Merged'));
    await settled(() => expect(step(host, 'Review changes')).toBeTruthy());
    // The branch that the run started from has the work, so no merge is left.
    expect(step(host, 'Merge to main')).toBeUndefined();
    expect(mains(host)).toEqual(['Continue']);
    expect(get('#review-actions [role="status"]').textContent).toBe('Merged into main');
    expect(step(host, 'Verify on Production')).toBeTruthy();
    expect(get('.gw-stepper [aria-current="step"]').textContent).toContain('To do');
  });

  it('has the button that the agent finds fitting, and none while it has not finished', async () => {
    Object.assign(window.workspace!, {
      'review.diff': async () => ({ value: committed() }),
      'workspace.snapshot': async () => ({ value: structuredClone(snapshot) }),
    });
    const standing = { files: 1, added: 3, removed: 0, committed: true };
    snapshot.runs = [started('r1', { status: 'In review', checkouts, standing, fits: [] })];
    const { root, host, get, settled } = await open('#task/b.10001/r1');
    await settled(() => expect(get('#review-actions [role="status"]')?.textContent).toBe('Not finished yet'));
    // The next message is the way on, so the message box has the main button.
    expect(mains(host)).toEqual(['Continue']);
    expect(host.querySelector('#stages [aria-current="page"]')?.textContent).toContain('Not finished');
    snapshot.runs = [started('r1', { status: 'In review', revision: 2, checkouts, standing, fits: ['test_on_dev', 'merge'] })];
    await root.poll();
    await settled(() => expect(mains(host)).toEqual(['Test on Dev']));
    snapshot.runs = [started('r1', { status: 'In review', revision: 3, checkouts, standing, fits: ['merge'] })];
    await root.poll();
    await settled(() => expect(mains(host)).toEqual(['Merge to main']));
    expect(host.querySelector('#stages [aria-current="page"]')?.textContent).not.toContain('Ready to test');
  });

  it('merges the pull request from the conversation, and then offers to finish the ticket', async () => {
    const done = { id: '31', name: 'Done', phase: 'done' as const };
    const transitions = [{ id: '11', name: 'In progress', phase: 'active' as const }, done];
    issue.mockResolvedValue({ value: { ...full, transitions } });
    const own = [{ ...checkouts[0], pull: 7 }];
    const merge = vi.fn(async (_input: object) => {
      snapshot.runs = [started('r1', { status: 'Merged', revision: 2, checkouts: own })];
      return { value: { ...pull, state: 'merged', landed: 'aaa' } };
    });
    const move = vi.fn(async (_input: object) => ({
      value: { ...full, status: 'Done', phase: 'done', revision: '2', transitions: [] },
    }));
    Object.assign(window.workspace!, {
      'review.diff': async () => ({ value: committed({ github: true }) }),
      'pull.read': async () => ({ value: pull }),
      'pull.merge': merge,
      'issue.transition': move,
    });
    snapshot.runs = [started('r1', { checkouts: own })];
    const { root, host, settled } = await open('#task/b.10001/r1');
    await settled(() => expect(mains(host)).toEqual(['Merge PR #7']));
    window.workspace!['pull.read'] = async () => ({
      value: { ...pull, state: 'merged', landed: 'aaa' },
    });
    step(host, 'Merge PR #7').focus();
    step(host, 'Merge PR #7').click();
    // Nobody else tells the page about the end of the run.
    await settled(() => expect(root.run?.status).toBe('Merged'));
    await settled(() => expect(mains(host)).toEqual(['Move PAY-318 to Done']));
    expect(merge).toHaveBeenCalledExactlyOnceWith({ id: 'r1', folder: 'api' });
    expect(host.querySelector('#next-step-note')?.textContent?.trim()).toBe('PR #7 · Jira still says To do');
    expect(document.activeElement).toBe(step(host, 'Move PAY-318 to Done'));
    // The merge leaves the ticket alone.
    expect(move).not.toHaveBeenCalled();
    step(host, 'Move PAY-318 to Done').click();
    // No step is left, so the keyboard goes on with the next message.
    await settled(() => expect(document.activeElement).toBe(host.querySelector('#prompt')));
    expect(move).toHaveBeenCalledExactlyOnceWith({ id: row.id, revision: '1', status: '31' });
    expect(mains(host)).toEqual(['Continue']);
  });

  it.each([
    ['is done', { phase: 'done' as const }],
    [
      'can be finished in two ways',
      {
        transitions: ['Released', "Won't do"].map((name) => ({
          id: name,
          name,
          phase: 'done' as const,
        })),
      },
    ],
    [
      'cannot be finished from here',
      { transitions: [{ id: '11', name: 'In progress', phase: 'active' as const }] },
    ],
  ])('leaves a ticket alone that %s', async (_when, over) => {
    issue.mockResolvedValue({ value: { ...full, ...over } });
    window.workspace!['review.diff'] = async () => ({
      value: committed({ merged: true, done: true }),
    });
    snapshot.runs = [started('r1', { status: 'Merged', checkouts })];
    const { root, host, settled } = await open('#task/b.10001/r1');
    await settled(() => expect(step(host, 'Review changes')).toBeTruthy());
    await vi.waitFor(() => expect(issue).toHaveBeenCalled());
    await settled(() => expect(root.tickets.detail(row.id)).toBeTruthy());
    expect(mains(host)).toEqual(['Continue']);
  });

  it('leads back to the repository that left the run with its work', async () => {
    const web = { ...checkouts[0], id: 'web', name: 'Web' };
    snapshot.folders = { api: 'API', docs: 'Docs', web: 'Web' };
    snapshot.runs = [started('r1', { checkouts, removed: [web] })];
    const left = { ...web, head: 'bbb', changed: true, dirty: false, removed: true };
    const { diff } = changes;
    window.workspace!['review.diff'] = async () => {
      const [api] = committed({ github: true }).checkouts;
      return { value: { ...changes, checkouts: [api, left], others: { web: diff } } };
    };
    const { host, settled } = await open('#task/b.10001/r1');
    await settled(() => expect(mains(host)).toEqual(['Manage repos']));
    expect(host.querySelector('#next-step-note')?.textContent).toContain(
      'Add Web back to the run to finish its changes.',
    );
    step(host, 'Manage repos').click();
    await settled(() => expect(host.querySelector('dialog[open] [data-add-repo]')).toBeTruthy());
    const offered = Array.from(host.querySelectorAll<HTMLElement>('dialog[open] [data-add-repo]'));
    expect(offered.map((folder) => folder.dataset['addRepo'])).toEqual(['web', 'docs']);
    expect(document.activeElement).toBe(offered[0]);
  });

  it('offers a commit from a terminal for the open pull request when the person comes back', async () => {
    let head = 'aaa';
    const review = vi.fn(async () => ({ value: { ...committed({ head, github: true }), head } }));
    const preview = vi.fn(async (_input: object) => ({
      value: { preview: 'p1', pull: { ...pull, headSHA: head, push: true } },
    }));
    const create = vi.fn(async (_input: object) => ({ value: { ...pull, headSHA: head } }));
    Object.assign(window.workspace!, {
      'review.diff': review,
      'pull.read': async () => ({ value: pull }),
      'pull.preview': preview,
      'pull.create': create,
    });
    snapshot.runs = [started('r1', { checkouts: [{ ...checkouts[0], pull: 7 }] })];
    const { root, host, get, settled } = await open('#task/b.10001/r1');
    const main = () => get('dialog[open] .gw-btn--primary');
    await settled(() => expect(mains(host)).toEqual(['Merge PR #7']));
    // What the person decides about stays as it was opened.
    step(host, 'Merge to…').click();
    await settled(() => expect(main()?.textContent?.trim()).toBe('Merge to main'));
    head = 'bbb';
    const read = review.mock.calls.length;
    window.dispatchEvent(new Event('focus'));
    expect(review).toHaveBeenCalledTimes(read);
    get('dialog[open] footer button').click();
    root.show({ kind: 'view', folder: 'api' });
    await settled(() => expect(get('dialog[open] .gw-kv')).toBeTruthy());
    expect(main()).toBeNull();
    window.dispatchEvent(new Event('focus'));
    await settled(() => expect(main()?.textContent?.trim()).toBe('Update PR'));
    expect(mains(host)).toEqual(['Update PR #7']);
    main().click();
    await settled(() => expect(root.reviews.pull(root.run!, 'api')?.headSHA).toBe('bbb'));
    const target = { id: 'r1', folder: 'api', digest: 'd' };
    expect(preview).toHaveBeenCalledExactlyOnceWith({ ...target, update: true });
    expect(create).toHaveBeenCalledExactlyOnceWith({ ...target, preview: 'p1' });
    await settled(() => expect(main()).toBeNull());
    expect(get('dialog[open] .gw-kv').textContent).toContain('bbb');
    // GitHub needs a moment to tell whether it can merge the new commit.
    expect(mains(host)).toEqual(['View PR #7']);
    expect(host.querySelector('#next-step-note')?.textContent).toContain(
      'PR #7 can’t be merged yet: GitHub is still checking it.',
    );
  });

  it('goes on with what came from an editor or a terminal, without another turn', async () => {
    const part = (path: string) =>
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`;
    // Only what GateRook does here gives the run another revision.
    const folder = { head: 'aaa', dirty: true, patch: part('x.ts') };
    const digest = () => JSON.stringify(folder);
    const review = vi.fn(async () => {
      const { patch, ...state } = folder;
      const diff = { ...changes.diff, patch, digest: digest() };
      return { value: { ...committed({ ...state, github: true }), ...state, diff } };
    });
    const commit = vi.fn(async (_input: object) => {
      Object.assign(folder, { head: 'bbb', dirty: false });
      snapshot.runs = [started('r1', { checkouts, revision: 2 })];
      return { value: folder.head };
    });
    const pull = {
      ...{ number: 0, state: 'open', url: '', title: 'Show it', body: '', draft: false },
      ...{ scope: 'acme/api', account: 'alex', head: 'update/r1', headSHA: 'ccc', base: 'main' },
    };
    const create = vi.fn(async (_input: object) => ({ value: { ...pull, number: 7 } }));
    Object.assign(window.workspace!, {
      'review.diff': review,
      'review.commit': commit,
      'pull.preview': async () => ({ value: { preview: 'p1', pull } }),
      'pull.create': create,
    });
    snapshot.runs = [started('r1', { checkouts })];
    const { host, get, settled } = await open('#task/b.10001/r1');
    const action = (name: string) => step(host, name);
    const main = () => get('dialog[open] .gw-btn--primary');
    const refused = (path: string) =>
      settled(() => {
        expect(get('dialog[open] [role="alert"]')?.textContent).toBe(
          path + ' changed in the meantime. Check the changes, then try again.',
        );
        const files = host.querySelectorAll('dialog[open] .gw-diff__filename');
        expect(Array.from(files, (file) => file.textContent)).toEqual([path]);
        expect(main().getAttribute('aria-busy')).not.toBe('true');
      });
    await settled(() => expect(action('Create PR')).toBeTruthy());
    action('Create PR').click();
    await settled(() => expect(main()?.textContent?.trim()).toBe('Commit changes'));

    folder.patch += part('by-hand.ts');
    const read = review.mock.calls.length;
    window.dispatchEvent(new Event('focus'));
    expect(review).toHaveBeenCalledTimes(read);
    const size = () => get('#next-step-note').textContent;
    expect(size()).toContain('+1−1');
    main().click();
    await refused('by-hand.ts');
    expect(commit).not.toHaveBeenCalled();
    expect(size()).toContain('+2−2');
    const seen = digest();
    main().click();
    await settled(() => expect(main()?.textContent?.trim()).toBe('Create PR'));
    expect(commit).toHaveBeenCalledExactlyOnceWith({
      ...{ id: 'r1', folder: 'api', digest: seen },
      title: 'PAY-318 · Show the refund reason',
    });

    Object.assign(folder, { head: 'ccc', patch: folder.patch + part('late.ts') });
    main().click();
    await refused('late.ts');
    expect(create).not.toHaveBeenCalled();
    main().click();
    await settled(() => expect(get('dialog[open]')).toBeNull());
    expect(create).toHaveBeenCalledExactlyOnceWith({
      ...{ id: 'r1', folder: 'api', digest: digest(), preview: 'p1' },
    });
  });

  it('reads the changes of a run that waits for an answer, but not of one that works', async () => {
    snapshot.runs = [started('r1', { status: 'Running', checkouts })];
    const review = vi.fn(async () => ({ value: changes }));
    window.workspace!['review.diff'] = review;
    const { root, host, get, settled } = await open('#task/b.10001/r1');
    await vi.waitFor(() => expect(root.thread?.run.id).toBe('r1'));
    expect(review).not.toHaveBeenCalled();
    snapshot.runs = [started('r1', { status: 'Needs you', revision: 2, checkouts })];
    window.workspace!['run.items'] = async () => ({
      value: {
        run: snapshot.runs[0],
        messages: [{ role: 'codex', text: 'One question.' }],
        questions: [{ id: 'ask-1', title: 'How many?', options: ['3', '5 (Recommended)'] }],
        plan: null,
      },
    });
    await root.poll();
    get('#details-toggle').click();
    const summary = '#studio-changes .studio-pr-head > button[aria-expanded]';
    await settled(() => expect(get(summary)?.getAttribute('aria-expanded')).toBe('false'));
    expect(get('#studio-changes').textContent).not.toContain('x.ts');
    get(summary).click();
    await settled(() => expect(get('#studio-changes').textContent).toContain('x.ts'));
    // The question comes first: nothing acts on the changes yet.
    expect(host.querySelector('#questions')?.textContent).toContain('How many?');
    expect(host.querySelector('#review-actions')).toBeNull();
    expect(get('#studio-changes').textContent).toContain('Answer the agent first');
  });

  it.each([
    ['In review', true, 'Codex has finished. Changes are ready for review.'],
    ['In review', false, 'Codex has finished.'],
    ['Needs you', true, 'Codex needs your answer.'],
    ['Stopped', false, 'Codex has stopped.'],
  ])(
    'tells a person who cannot see the page that a run is %s now',
    async (status, changed, news) => {
      const say = vi.spyOn(TestBed.inject(Announcer), 'announce');
      window.workspace!['review.diff'] = async () => ({
        value: changed ? changes : { ...changes, diff: { ...changes.diff, patch: '' } },
      });
      snapshot.runs = [started('r1', { status: 'Running', checkouts })];
      const { root } = await open('#task/b.10001/r1');
      await vi.waitFor(() => expect(root.thread?.run.id).toBe('r1'));
      // A part of the answer is no news.
      snapshot.runs = [started('r1', { status: 'Running', revision: 2, checkouts })];
      await root.poll();
      expect(say).not.toHaveBeenCalled();
      snapshot.runs = [started('r1', { status, revision: 3, checkouts })];
      await root.poll();
      await vi.waitFor(() => expect(say).toHaveBeenCalledExactlyOnceWith(news));
      await root.poll();
      expect(say).toHaveBeenCalledOnce();
    },
  );
});
