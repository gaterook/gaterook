import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import type { Agent, Run, Snapshot } from '../model';
import type { Issue } from '../tickets/tickets-store';
import { Workspace } from '../workspace';
import { AssistStore, type AssistView, type Idea, type Release } from './assist-store';

const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`;
const run = (id: string, over: Partial<Run> = {}): Run => ({
  ...{ id, title: id, ticket: '', linked: '', project: 'shop', agent: 'codex', model: '', effort: '', mode: 'manual', status: 'In review' },
  ...{ revision: 1, branch: '', base: '', repository: '', tokens: 0, updated: at(30), asked: at(20) },
  ...over,
});
const issue = (key: string, over: Partial<Issue> = {}): Issue => ({
  ...{ id: 'b.' + key, source: 'jira', scope: 'PAY', key, title: 'Ticket ' + key, status: 'To Do', type: 'Bug', phase: 'todo', assignees: ['You'], revision: at(0) },
  ...over,
});
const release = (over: Partial<Release> = {}): Release => ({
  ...{ project: 'shop', name: 'Shop', id: 'rel', state: 'ready', run: 'helper', before: '', version: '1.1.0', changes: [], todo: [], ticked: [], checks: [], notes: [] },
  ...{ steps: [], back: [], question: '', tasks: ['m1'], tickets: [], seen: [], next: [], roots: ['shop'] },
  ...over,
});
const view = (over: Partial<AssistView> = {}) =>
  ({
    ...{ revision: 1, ready: true, on: true, level: 'autopilot', projects: {}, source: 'mine', slots: 2, own: false, guards: [], keep: 25, kinds: [] },
    ...{ tester: { agent: '', model: '', effort: '' }, queue: [], releases: [], moved: [], ideas: [], quiet: [], rounds: [], times: 'work', hour: 9, hooks: [] },
    ...over,
  }) as AssistView;

describe('The window while Assist works', () => {
  const previous = location.href;
  let snapshot: Snapshot;
  let assist: AssistView;

  beforeEach(() => {
    const nothing = { present: false, code: 'NONE', schema: 0, services: 0, disabled: 0 };
    assist = view();
    snapshot = {
      ...{ started: true, connected: { codex: true, cursor: true }, folders: {}, assignments: {}, drafts: {}, assist: 1 },
      runs: [
        run('own', { agent: 'cursor', mode: 'auto' }),
        run('m1', { ticket: 'b.PAY-1', title: 'PAY-1 · Merged', status: 'Merged', mode: 'assist', taken: true, asked: at(40) }),
        run('helper', { kind: 'release', title: 'Release of Shop', mode: 'bypass', status: 'Running', asked: at(50) }),
      ],
      projects: [{ id: 'shop', name: 'Shop', folders: [], memory: '', revision: 1, keyword: '', sources: ['jira:PAY'] }] as unknown as Snapshot['projects'],
      migration: { ...nothing, trackers: 0, accounts: 0, runs: 0 },
    };
    const app = (id: string, name: string) => ({ id, name, installed: true, ready: true, desktop: true, runner: name, account: 'dev', canSignIn: false, models: [] }) as unknown as Agent;
    const ok = (value: unknown) => async () => ({ value });
    window.workspace = {
      'workspace.snapshot': async () => ({ value: structuredClone(snapshot) }),
      'agent.list': ok([app('codex', 'Codex'), app('cursor', 'Cursor')]),
      'preferences.get': ok(null),
      'services.status': ok({ state: 'offline', count: 0, message: 'Offline' }),
      'integration.status': ok([{ id: 'b', provider: 'jira', host: 'acme.atlassian.net', account: 'Alex Morgan', scopes: ['PAY'], checked: 'today', pending: false }]),
      'issue.list': ok({ issues: [issue('PAY-1', { phase: 'active', status: 'In Review' }), issue('PAY-2')], partial: false }),
      'issue.get': async (input) => ({ value: { ...issue((input as { id: string }).id.slice(2)), description: '', comments: [] } }),
      'draft.save': ok(1),
      'run.items': async (input) => ({ value: { run: snapshot.runs.find(({ id }) => id === (input as { id: string }).id), messages: [], questions: null, plan: null } }),
      'assist.get': async () => ({ value: assist }),
    };
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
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
    const text = (selector: string) => host.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
    await settled(() => {
      expect(root.scanning).toBe(false);
      expect(root.tickets.issues()).toHaveLength(2);
      expect(root.assist.view()).toBeDefined();
    });
    return { fixture, root, host, settled, text };
  }

  it('counts a release among what waits, and finds it in the search', async () => {
    assist = view({ releases: [release()] });
    const { root, host, text, settled } = await open();
    expect(['#waiting .gw-counter', '.gw-nav a[href="#home"] .gw-counter', '[data-action="inbox"] .gw-counter'].map(text)).toEqual(['1', '1', '1']);
    expect(text('#waiting li')).toBe('Release Shop 1.1.0 1 change, tested Open');
    // Its release closes the ticket, so nobody has to.
    expect(host.querySelector('#work-list')!.textContent).not.toContain('Move to Done');
    root.open('Search workspace');
    root.query = 'release sh';
    await settled(() => expect(text('#matches .gw-menu__label')).toBe('Release Shop 1.1.0'));
    root.close();
    root.go('release/shop');
    await settled(() => expect(host.querySelector('gw-release-page h1')).not.toBeNull());
    expect(root.title()).toBe('Release Shop 1.1.0');
  });

  it('says on Home what Autopilot does, what it needs from the person, and that it needs nothing', async () => {
    snapshot.runs.push(run('a1', { title: 'Sort the orders', mode: 'assist', status: 'Running', asked: at(45) }));
    const { fixture, root, host, text, settled } = await open();
    const titles = (selector: string) => [...host.querySelectorAll(selector + ' .gw-text-h3')].map((one) => one.textContent!.trim());
    expect([titles('[gwAssistNow]'), text('#waiting')]).toEqual([
      ['Sort the orders'],
      'Waiting for you Nothing needs you Questions, merges and releases for you show up here.',
    ]);
    // What stands above is not repeated below.
    expect(titles('#work-list')).not.toContain('Sort the orders');
    // Three rows are enough beside the other card, together with the release.
    const asks = ['w1', 'w2', 'w3', 'w4'].map((id, n) => run(id, { title: 'Question ' + id, status: 'Needs you', waits: { since: at(n), question: 'How?' } }));
    root.state = { ...root.state!, runs: [...root.state!.runs, ...asks] };
    root.assist.view.set(view({ releases: [release()] }));
    await settled(() => expect(titles('#waiting')).toEqual(['Question w1', 'Question w2', 'Release Shop 1.1.0']));
    expect(text('#waiting .gw-counter')).toBe('5');
    const more = [...host.querySelectorAll<HTMLElement>('#waiting button')].find((one) => one.textContent!.includes('Show 2 more'))!;
    more.click();
    fixture.detectChanges();
    expect(titles('#waiting')).toHaveLength(5);
    // Only the person merges this one, and its button says so. It leads to the task, where they do it.
    const yours = run('t1', {
      ...{ title: 'Tested', mode: 'assist', standing: { added: 1, removed: 0, files: 1, uncommitted: 1 } as Run['standing'] },
      assist: { held: 'Tested. Only you merge into main.', yours: true },
    });
    root.state = { ...root.state!, runs: [...root.state!.runs.filter(({ status }) => status !== 'Needs you'), yours] };
    root.assist.view.set(view());
    await settled(() => expect(text('#waiting li')).toBe('Quick chat Tested Chat · Tested. Only you merge into main. Merge…'));
    expect(host.querySelector('#waiting li a.gw-btn')!.getAttribute('aria-label')).toBe('Merge: Tested');
    // Without Autopilot the card has the whole row, and it is there only while something waits.
    root.assist.view.set(view({ level: 'merge' }));
    root.state = { ...root.state!, runs: root.state!.runs.filter(({ id }) => id !== 't1') };
    await settled(() => expect([host.querySelector('.studio-pilot'), host.querySelector('#waiting')]).toEqual([null, null]));
    expect(titles('#work-list')).toContain('Sort the orders');
  });

  it('puts an idea into the message box, where the person sends it or removes it', async () => {
    const one: Idea = {
      ...{ id: 'i1', project: 'shop', kind: 'slow', title: 'Speed up the order page', fact: 'Opens in 2.8 s', why: 'Everybody waits.' },
      ...{ done: ['It opens within a second.'], found: '' },
    };
    assist = view({ level: 'review', ideas: [one], kinds: ['slow'] });
    const { root, host, text, settled } = await open('#tasks/ideas');
    await settled(() => expect(text('[role="tab"][aria-selected="true"]')).toBe('Ideas 1 idea'));
    expect(text('#work-list')).toContain('Speed up the order pageShop · Opens in 2.8 s');
    // Nothing that sorts tickets fits ideas, but for the search.
    const filters = () => ['#task-filters', '#task-saved', '#source', '.task-assignees'].filter((part) => host.querySelector(part)).length;
    expect([filters(), text('h1'), host.querySelector<HTMLInputElement>('.studio-catalog [type="search"]')!.placeholder]).toEqual([0, 'Tasks 1', 'Search ideas…']);
    [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent!.includes('To do'))!.click();
    await settled(() => expect([location.hash, filters(), host.querySelector<HTMLInputElement>('.studio-catalog [type="search"]')!.placeholder]).toEqual(['#tasks', 4, 'Search tasks…']));
    [...host.querySelectorAll<HTMLElement>('.studio-catalog [role="tab"]')].at(-1)!.click();
    await settled(() => expect(host.querySelector('.studio-idea')).not.toBeNull());
    host.querySelector<HTMLElement>('.studio-idea')!.click();
    await settled(() => expect(text('gw-idea-context summary')).toBe('Speed up the order page Opens in 2.8 s'));
    expect([location.hash, root.draft.project, root.sendLabel, host.querySelector('[gwIdeaLine], .studio-ideas')]).toEqual(['#home', 'shop', 'Create ticket and start', null]);
    // The person can also write the ticket themselves. It has its words already.
    root.newTicket();
    expect(root.creating).toMatchObject({ purpose: 'attach', written: true, drafted: false, idea: 'i1', text: expect.stringContaining('Speed up the order page\n\nOpens in 2.8 s. Everybody waits.') });
    root.creating = undefined;
    root.removeIdea();
    await settled(() => expect(text('.studio-ideas')).toBe('Speed up the order page'));
    expect(root.draft.text).toBe('');
  });

  describe('a yes to an idea', () => {
    const one = { id: 'i1', project: 'shop', kind: 'slow', title: 'Speed up the order page', fact: 'Opens in 2.8 s', why: 'Everybody waits.', done: ['It opens within a second.'], found: '' } as Idea;
    const file = vi.fn();
    const start = vi.fn();
    let answer: { value?: unknown; error?: string };
    beforeEach(() => {
      file.mockReset();
      start.mockReset();
      answer = { value: issue('PAY-9', { title: 'The order page opens within a second' }) };
      snapshot.folders = { f1: 'shop' };
      snapshot.projects[0].folders = ['f1'];
      Object.assign(window.workspace!, {
        'repository.branches': async () => ({ value: { branch: 'main', head: 'a', heads: { main: 'a' }, branches: ['main'], dirty: false } }),
        'assist.file': async (input: object) => {
          file(input);
          // The core has no idea left once there is a ticket.
          if (answer.value) assist = view({ ...assist, ideas: [] });
          return answer;
        },
        'run.start': async (input: object) => {
          start(input);
          return { value: run('new', { ticket: 'b.PAY-9', status: 'Running' }) };
        },
      });
      assist = view({ level: 'review', ideas: [one], kinds: ['slow'] });
    });

    it('creates its ticket and starts on that, with what the person has added', async () => {
      const { root, host, settled, text } = await open();
      root.takeIdea(one);
      await settled(() => expect(text('#send')).toBe('Create ticket and start'));
      root.draft.text = 'Only for large customers';
      const sent = root.send();
      // The page of the run is there at once, with the words of the idea.
      await settled(() => expect(host.textContent).toContain('Creating the ticket…'));
      expect(root.departure!.thread.messages[0].text).toMatch(/^Speed up the order page\n\nOpens in 2\.8 s\. Everybody waits\.[^]*Only for large customers$/);
      await sent;
      expect(file).toHaveBeenCalledExactlyOnceWith({ id: 'i1', agent: 'cursor', text: 'Only for large customers' });
      await settled(() => expect(start).toHaveBeenCalledOnce());
      expect(start.mock.calls[0][0]).toMatchObject({ ticket: 'b.PAY-9', project: 'shop', agent: 'cursor', text: 'Only for large customers', checkouts: [{ id: 'f1', base: 'main', direct: false, head: 'a' }] });
      expect(start.mock.calls[0][0]).not.toHaveProperty('idea');
      await settled(() => expect([root.idea, root.choosing, root.assist.ideas().length]).toEqual([undefined, false, 0]));
      // Nothing of it is left in the message box of Home.
      root.go('home');
      root.route();
      expect(root.draft.text).toBe('');
    });

    it('asks where the ticket belongs when nobody can tell', async () => {
      answer = { error: 'NO_PLACE' };
      const { root, settled } = await open();
      root.takeIdea(one);
      root.draft.text = 'Only for large customers';
      await root.send();
      await settled(() => expect([root.choosing, root.idea?.id, root.draft.text]).toEqual([true, 'i1', 'Only for large customers']));
      expect(start).not.toHaveBeenCalled();
      // Another reason stands at the message, and a press tries it again.
      answer = { error: 'REFUSED' };
      root.reconsider();
      await root.send();
      await settled(() => expect(root.error).toMatch(/^The provider refused this change/));
      expect([root.choosing, root.idea?.id, root.assist.ideas().length]).toEqual([false, 'i1', 1]);
    });

    it('starts from the list, where the person stays', async () => {
      const { host, settled } = await open('#tasks/ideas');
      const button = () => host.querySelector<HTMLButtonElement>('[aria-label="Create a ticket and start: Speed up the order page"]');
      await settled(() => expect(button()?.textContent?.trim()).toBe('Start'));
      button()!.click();
      // The idea is decided, so it leaves the list with the press.
      await settled(() => expect(host.querySelector('.studio-idea')).toBeNull());
      await settled(() => expect(start).toHaveBeenCalledOnce());
      expect(file).toHaveBeenCalledExactlyOnceWith({ id: 'i1', agent: 'cursor', text: '' });
      expect(start.mock.calls[0][0]).toMatchObject({ ticket: 'b.PAY-9', project: 'shop', agent: 'cursor', text: '', checkouts: [{ id: 'f1' }] });
      expect(location.hash).toBe('#tasks/ideas');
    });

    it('is asked for on Home, also by Autopilot, unless that takes its own ideas', async () => {
      assist = view({ ideas: [one], kinds: ['slow'] });
      const { root, host, settled, text } = await open();
      await settled(() => expect(text('.studio-ideas')).toBe('Speed up the order page'));
      expect(text('#pilot-title')).toBe('Autopilot');
      root.assist.view.set(view({ ideas: [one], kinds: ['slow'], own: true }));
      await settled(() => expect(host.querySelector('.studio-ideas')).toBeNull());
    });
  });

  it('starts a chat from an idea without a ticket, and gives it back after a refusal', async () => {
    const one = { id: 'i1', project: '', kind: 'slow', title: 'Speed up the order page', fact: 'Opens in 2.8 s', why: 'Everybody waits.', done: ['It opens within a second.'], found: '' } as Idea;
    assist = view({ level: 'review', ideas: [one] });
    const { root, settled } = await open();
    let error = 'DENIED';
    const start = vi.fn(async (_input: object) => ({ error }));
    window.workspace!['run.start'] = start;
    root.takeIdea(one);
    root.draft.project = '';
    root.draft.text = 'Only for large customers';
    await root.send(undefined, true);
    root.choosing = true;
    await root.send(undefined, true);
    await settled(() => expect(start).toHaveBeenCalledOnce());
    expect(start.mock.calls[0][0]).toMatchObject({ idea: 'i1', text: 'Only for large customers', ticket: '' });
    await settled(() => expect([root.idea?.id, root.draft.text]).toEqual(['i1', 'Only for large customers']));
    // Assist has begun with it a moment ago.
    [error, assist] = ['STALE', view({ level: 'review' })];
    root.choosing = true;
    await root.send(undefined, true);
    await settled(() => expect(root.error).toMatch(/^Somebody works on this idea already/));
    expect([root.idea?.id, root.draft.text]).toEqual(['i1', 'Only for large customers']);
  });

  it('keeps the conversations of Assist itself out of every list', async () => {
    const { root, host } = await open();
    expect(root.state!.runs.map(({ id }) => id)).toEqual(['own', 'm1']);
    expect(host.textContent).not.toContain('Release of Shop');
    root.go('chat/helper');
    await vi.waitFor(() => expect(root.run?.id).toBe('helper'));
  });

  it('begins a task the way the person did last, and not the way Autopilot does', async () => {
    assist = view({ level: 'ideas' });
    const { root } = await open('#task/b.PAY-2/new');
    await vi.waitFor(() => expect(root.draft.ticket).toBe('b.PAY-2'));
    expect([root.draft.agent, root.draft.mode]).toEqual(['cursor', 'auto']);
  });

  it('begins new tasks with Assist until the person chooses another mode', async () => {
    assist = view({ level: 'review', raised: at(25) });
    const { root } = await open('#task/b.PAY-2/new');
    await vi.waitFor(() => expect(root.draft.mode).toBe('assist'));
    expect([root.draft.agent, root.startNote]).toEqual(['cursor', 'Assist moves the ticket to In Progress and, once the work is finished, to In Review.']);
    // Their own task has another mode since.
    const store = TestBed.inject(AssistStore);
    store.view.set(view({ level: 'review', raised: at(15) }));
    TestBed.tick();
    expect(root.draft.mode).toBe('auto');
    // What they have written stays the way they have set it up.
    root.draft.text = 'Only on Dev';
    root.chooseMode('manual');
    store.view.set(view({ level: 'review', raised: at(55) }));
    TestBed.tick();
    expect(root.draft.mode).toBe('manual');
  });

  it('goes back to the mode from before once Assist is off', async () => {
    snapshot.runs.push(run('later', { mode: 'assist', asked: at(45) }));
    assist = view({ level: 'review', raised: at(25), rested: at(5) });
    const { root } = await open('#task/b.PAY-2/new');
    await vi.waitFor(() => expect(root.draft.mode).toBe('assist'));
    const store = TestBed.inject(AssistStore);
    store.view.set(view({ level: 'review', on: false, raised: at(25), rested: at(50) }));
    TestBed.tick();
    // Nothing goes on by itself any more, and the person has worked in this mode before.
    expect(root.draft.mode).toBe('auto');
    // One who takes the mode of Assist for a single task all the same keeps it for the next one.
    store.view.set(view({ level: 'review', on: false, raised: at(25), rested: at(40) }));
    TestBed.tick();
    expect(root.draft.mode).toBe('assist');
    root.state!.runs = root.state!.runs.filter(({ mode }) => mode === 'assist');
    store.view.set(view({ level: 'review', on: false, raised: at(25), rested: at(55) }));
    TestBed.tick();
    expect(root.draft.mode).toBe('manual');
  });

  it('asks before the repair of a release takes the place of unsent words', async () => {
    assist = view({ level: 'review', kinds: ['slow'], releases: [release({ state: 'failing', why: '4% of requests fail' })] });
    const { root, host, settled } = await open();
    root.draft.text = 'An unsent thought';
    root.idea = { id: 'i1', project: 'shop', kind: 'slow', title: 'Speed up', fact: '', why: '', done: [], found: '' } as Idea;
    root.go('release/shop');
    await settled(() => expect(host.querySelector('gw-release-page h1')).not.toBeNull());
    root.repairRelease('Fix the problem');
    expect([root.dialog, root.draft.text]).toEqual(['New chat', 'An unsent thought']);
    root.close();
    expect(root.draft.text).toBe('An unsent thought');
    root.repairRelease('Fix the problem');
    root.newChat(true);
    await settled(() => expect(location.hash).toBe('#new'));
    // The idea stays in its lists, and nobody sends it with the repair.
    expect([root.draft.text, root.draft.project, root.draft.mode, root.idea, root.dialog]).toEqual(['Fix the problem', 'shop', 'assist', undefined, '']);
    // A second press brings no question about its own words.
    root.go('release/shop');
    await settled(() => expect(host.querySelector('gw-release-page h1')).not.toBeNull());
    root.repairRelease('Fix the problem');
    await settled(() => expect([location.hash, root.dialog, root.draft.text]).toEqual(['#new', '', 'Fix the problem']));
  });

  it('gives the picture of an idea to its ticket, and nothing of it to another message', async () => {
    const one = { id: 'i1', project: 'shop', kind: 'slow', title: 'Speed up the order page', fact: 'Opens in 2.8 s', why: 'Everybody waits.', done: ['It opens within a second.'], found: '', picture: true } as Idea;
    const shot = { id: 'p1', name: 'Screenshot.jpg', size: 9, picture: true };
    const asked = vi.fn(async (input: { action: string }) => ({ value: input.action === 'picture' ? shot : assist }));
    window.workspace!['assist.idea'] = asked as never;
    assist = view({ level: 'review', ideas: [one], kinds: ['slow'] });
    const { root, settled } = await open();
    root.takeIdea(one);
    await settled(() => expect(root.aboutIdea?.id).toBe('i1'));
    root.newTicket();
    const origin = root.creating!;
    expect(await origin.picture).toEqual(shot);
    // The window that the person writes in stays the same one.
    expect([root.creating, origin.files]).toEqual([origin, []]);
    root.created({ issue: issue('PAY-9'), another: false, files: [shot] } as never, origin);
    expect(root.files).toEqual([]);
    // GitHub takes no files, so the agent gets it with the message.
    root.takeIdea(one);
    root.newTicket();
    root.created({ issue: issue('acme/web#4', { source: 'github' }), another: false, files: [shot] } as never, root.creating);
    expect(root.files).toEqual([shot]);
  });

  it('keeps the keyboard on the tabs of the tasks', async () => {
    assist = view({ level: 'review', kinds: ['slow'] });
    const { host, settled } = await open('#tasks');
    const chosen = () => host.querySelector<HTMLElement>('.studio-catalog [role="tab"][aria-selected="true"]')!;
    await settled(() => expect(chosen()).not.toBeNull());
    chosen().focus();
    chosen().dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    await settled(() => expect(location.hash).toBe('#tasks/ideas'));
    await settled(() => expect(document.activeElement).toBe(chosen()));
    chosen().dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    await settled(() => expect(location.hash).toBe('#tasks'));
    await settled(() => expect(document.activeElement).toBe(chosen()));
  });

  it('begins with Assist in a workspace without any run', async () => {
    snapshot.runs = [];
    assist = view({ level: 'review', raised: at(25) });
    const { root } = await open();
    await vi.waitFor(() => expect(root.draft.mode).toBe('assist'));
  });

  it('keeps the mode of an empty message for the next start', async () => {
    const saves = vi.fn(async (_input: object) => ({ value: 2 }));
    window.workspace!['draft.save'] = saves;
    const empty = { text: '', ticket: '', project: 'shop', agent: 'cursor', model: '', effort: '', mode: 'manual', revision: 1 };
    snapshot.drafts = { launch: empty } as unknown as Snapshot['drafts'];
    assist = view({ level: 'ideas' });
    const { root } = await open();
    await vi.waitFor(() => expect(root.draft.project).toBe('shop'));
    const store = TestBed.inject(AssistStore);
    await vi.waitFor(() => expect(store.view()).toBeTruthy());
    TestBed.tick();
    // It was saved before Assist was on.
    expect(root.draft.mode).toBe('manual');
    store.view.set(view({ level: 'review', raised: at(55) }));
    TestBed.tick();
    expect(root.draft.mode).toBe('assist');
    await vi.waitFor(() => expect(JSON.stringify(saves.mock.calls.at(-1))).toContain('"mode":"assist"'), { timeout: 3000 });
  });
});
