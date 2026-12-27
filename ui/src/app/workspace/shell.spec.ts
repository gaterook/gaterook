import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toasts } from '../kit/toast';
import { workspaceIcons } from './icons';
import { type Agent, blank, type Project, type Run, type Snapshot } from './model';
import { TicketsStore, type Binding, type Issue } from './tickets/tickets-store';
import { Workspace } from './workspace';

type Reply = { value: unknown } | { error: string };

const run = (id: string, over: Partial<Run> = {}): Run => ({
  id,
  title: 'Explain the parser',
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
  repository: '',
  tokens: 0,
  updated: '2026-01-01T00:00:00Z',
  ...over,
});
const app = (id: string, name: string, over: Partial<Agent> = {}): Agent => ({
  id,
  name,
  installed: true,
  ready: true,
  canSignIn: false,
  desktop: true,
  runner: name + ' CLI',
  account: id + '@example.com',
  ...over,
});
const project: Project = {
  id: 'web',
  name: 'Web shop',
  folders: ['f'],
  sources: [],
  assignee: '',
  status: '',
  keyword: '',
  memory: '',
  revision: 1,
};
const binding = {
  id: 'b',
  provider: 'jira',
  host: 'acme.atlassian.net',
  account: 'Alex Morgan',
  scopes: ['PAY'],
  checked: 'today',
  pending: false,
} as unknown as Binding;
const older: Issue = {
  id: 'b.7',
  source: 'jira',
  scope: 'PAY',
  key: 'PAY-7',
  title: 'An older ticket',
  status: 'Done',
  type: 'Task',
  phase: 'done',
  revision: '1',
};

describe('The window around the pages', () => {
  const previous = location.href;
  let snapshot: Snapshot;
  let apps: Agent[];
  let recent: Reply;
  const save = vi.fn(async (_input: object): Promise<Reply> => ({ value: true }));
  const read = vi.fn(async (_input: object): Promise<Reply> => ({ value: older }));

  beforeEach(() => {
    apps = [app('codex', 'Codex')];
    recent = { value: null };
    const nothing = { present: false, code: 'NONE', schema: 0, services: 0, disabled: 0 };
    snapshot = {
      started: true,
      connected: { codex: true },
      folders: { f: 'web-shop' },
      runs: [run('r1'), run('r2', { title: 'Compare two caches' })],
      projects: [project],
      assignments: {},
      drafts: {},
      migration: { ...nothing, trackers: 0, accounts: 0, runs: 0 },
    };
    const ok = (value: unknown) => async () => ({ value });
    window.workspace = {
      'workspace.snapshot': async () => ({ value: snapshot }),
      'agent.list': async () => ({ value: apps }),
      'preferences.get': async (input) =>
        'id' in input && input.id === 'recent' ? recent : { value: null },
      'preferences.save': save,
      'services.status': ok({ state: 'offline', count: 0, message: 'Offline' }),
      'integration.status': ok([binding]),
      'issue.list': ok({ issues: [], partial: false }),
      'issue.get': read,
      'draft.save': ok(1),
      'repository.branches': ok({
        branch: 'main',
        head: 'aaa',
        branches: ['main'],
        heads: { main: 'aaa' },
        dirty: false,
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
    TestBed.configureTestingModule({ imports: [Workspace], providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    delete window.workspace;
    history.replaceState(null, '', previous);
    save.mockClear();
    read.mockClear();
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
    const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
      host.querySelector<T>(selector)!;
    const text = (selector: string) => get(selector)?.textContent?.replace(/\s+/g, ' ').trim();
    const to = async (path: string) => {
      root.go(path);
      await settled(() => expect(root.path).toBe(path));
    };
    const sheet = get<HTMLDialogElement>('dialog.gw-dialog:not([gwDialog])');
    await settled(() => {
      expect(root.scanning).toBe(false);
      expect(root.tickets.ready()).toBe(true);
    });
    return { fixture, root, host, settled, get, text, to, sheet };
  }
  const press = (target: Element, key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it('lets no old work ask for something at a start, and gives the icon of the app the number of the bell', async () => {
    const tell = vi.fn();
    vi.stubGlobal('workspaceNotices', tell);
    vi.stubGlobal('onWorkspaceNotices', () => () => undefined);
    const ticket = (n: number, phase: Issue['phase']): Issue => ({
      ...older,
      ...{ id: 'b.' + n, key: 'PAY-' + n, title: 'Ticket ' + n, assignees: ['You'] },
      ...{ phase, status: phase === 'done' ? 'Done' : 'In Progress' },
    });
    const failed = (n: number) =>
      run('f' + n, { title: `PAY-${n} · Ticket ${n}`, ticket: 'b.' + n, status: 'Failed', updated: `2026-01-0${n}T00:00:00Z` });
    snapshot.runs = [7, 8, 9, 6].map(failed);
    // GateRook knew that one was closed and one was open when it ended. It has heard nothing about the others.
    const knownTickets = { 'b.7': ticket(7, 'done'), 'b.8': ticket(8, 'active') };
    const reads = vi.fn(async (input: object) => ({
      value: { ...snapshot, ...('includeModels' in input ? { knownTickets } : {}) },
    }));
    window.workspace!['workspace.snapshot'] = reads;
    let answer!: (reply: Reply) => void;
    window.workspace!['issue.list'] = () => new Promise<Reply>((resolve) => (answer = resolve));
    const { host, settled, get, text, fixture } = await open();
    const waits = () =>
      Array.from(host.querySelectorAll('#waiting .studio-subject .gw-mono'), (key) => key.textContent);
    expect(waits()).toEqual(['PAY-8']);
    expect(get('[data-action="inbox"]').getAttribute('aria-label')).toBe('Notifications, 1 waiting');
    expect(Array.from(host.querySelectorAll('#work-list .studio-row .gw-mono'), (key) => key.textContent)).toEqual(['PAY-7']);
    expect(host.querySelector('.gw-tabs__count')).toBeNull();
    // No other number was there before.
    expect(tell.mock.calls).toEqual([['count', 1]]);

    // Somebody has closed one while GateRook was not running. The list has only the latest tickets, so it asks for the rest.
    const ask = vi.fn(async (_input: object): Promise<Reply> => ({ value: ticket(6, 'active') }));
    window.workspace!['issue.get'] = ask;
    const before = reads.mock.calls.length;
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    answer({ value: { issues: [ticket(7, 'done'), ticket(8, 'done'), ticket(9, 'done')], partial: false, next: '3' } });
    await settled(() => expect(waits()).toEqual(['PAY-6']));
    expect(ask.mock.calls).toEqual([[{ id: 'b.6' }]]);
    expect(text('.gw-tabs__count')).toBe('1 task');
    TestBed.inject(TicketsStore).keep(ticket(6, 'done'));
    fixture.detectChanges();
    expect(waits()).toEqual([]);
    expect(get('[data-action="inbox"]').getAttribute('aria-label')).toBe('Notifications');
    // The runs are the same all the time, and the icon follows the tickets.
    expect(reads.mock.calls.length).toBe(before);
    expect(tell.mock.calls.at(-1)).toEqual(['count', 0]);
  });

  it('leads from the title bar to a new ticket, from the sidebar to the pages, and to a new chat with its keys', async () => {
    const { fixture, root, host, get, settled } = await open();
    const rows = () =>
      Array.from(host.querySelectorAll('.gw-nav__list')[0].querySelectorAll('.gw-nav__label'), (row) => row.textContent);
    // Home has the same message box, so a new chat has no row.
    expect(rows()).toEqual(['Home', 'Tasks', 'Chats']);
    const button = get('.gw-titlebar__actions > #quick-task');
    expect([button.textContent!.trim(), button.nextElementSibling!.id]).toEqual(['New ticket', 'workspace-search']);
    button.click();
    expect(root.creating).toMatchObject({ purpose: 'list', text: '' });
    root.creating = undefined;
    fixture.detectChanges();
    // Without a ticket system there is nowhere to create one.
    root.tickets.bindings.set([]);
    fixture.detectChanges();
    expect(host.querySelector('#quick-task')).toBeNull();
    expect(press(document.body, 'n', { code: 'KeyN', metaKey: true, altKey: true })).toBe(true);
    await settled(() => expect(root.page).toBe('new'));
  });

  it('answers nothing with an Enter key that is still held', async () => {
    const { fixture, root, get, sheet } = await open();
    root.open('Account');
    const button = sheet.querySelector('button')!;
    expect(press(button, 'Enter')).toBe(false);
    expect(press(button, 'Enter', { repeat: true })).toBe(true);
    expect(press(button, 'ArrowDown', { repeat: true })).toBe(false);
    // In a text the key goes on adding lines. The message box looks after itself.
    const note = document.body.appendChild(document.createElement('textarea'));
    expect(press(note, 'Enter', { repeat: true })).toBe(false);
    expect(get('#prompt')).toBeTruthy();
    document.body.append(button);
    fixture.destroy();
    expect(press(button, 'Enter', { repeat: true })).toBe(false);
  });

  describe('after a run is deleted', () => {
    const remove = vi.fn(async (input: object): Promise<Reply> => {
      const { id } = input as { id: string };
      snapshot = { ...snapshot, runs: snapshot.runs.filter((r) => r.id !== id) };
      return { value: true };
    });
    const saved = vi.fn(async (_input: object): Promise<Reply> => ({ value: 1 }));
    const visit = async (hash: string) => {
      Object.assign(window.workspace!, { 'run.delete': remove, 'draft.save': saved });
      remove.mockClear();
      saved.mockClear();
      const page = await open(hash);
      return {
        ...page,
        /** The button is in the heading of the page, or in a list. */
        deletes: async (place: string) => {
          page.get(place + ' [aria-haspopup=dialog][title^=Delete]').click();
          await page.settled(() => expect(page.get('[data-delete-run]').disabled).toBe(false));
          page.get('[data-delete-run]').click();
          await page.settled(() => expect(page.get<HTMLDialogElement>('#run-delete').open).toBe(false));
        },
        rows: () =>
          Array.from(page.host.querySelectorAll('.studio-row .gw-text-h3'), (row) =>
            row.textContent.trim(),
          ),
        toasts: () => TestBed.inject(Toasts).all().map(({ title }) => title),
      };
    };

    it('its chat makes way for the list of the others', async () => {
      const { root, settled, text, deletes, rows, toasts, get } = await visit('#chat/r1');
      const length = history.length;
      await deletes('.studio-heading');
      expect(remove.mock.calls).toEqual([[{ id: 'r1', revision: 1, unsaved: false }]]);
      await settled(() => expect([location.hash, rows()]).toEqual(['#chats', ['Compare two caches']]));
      // The way back does not lead to a chat that is gone, and nothing is saved for it.
      expect(history.length).toBe(length);
      expect(toasts()).toEqual(['Chat deleted']);
      expect(document.activeElement).toBe(get('#main'));
      expect(saved.mock.calls.filter(([input]) => 'id' in input && input.id === 'r1')).toEqual([]);
      expect(root.error).toBe('');
      await deletes('#work-list');
      await settled(() => expect(text('.gw-empty__title')).toBe('No chats yet'));
      expect(document.activeElement).toBe(get('#main'));
    });

    it('its ticket goes on with another run, or with the start of a new one', async () => {
      const ticket = { ticket: older.id, title: 'PAY-7 · An older ticket' };
      snapshot.runs = [run('r1', ticket), run('r2'), run('r3', { ...ticket, status: 'Stopped' })];
      const { settled, text, deletes, toasts } = await visit('#task/b.7/r3');
      await settled(() => expect(text('.studio-heading h1')).toBe('An older ticket'));
      await deletes('.studio-heading');
      await settled(() => expect(location.hash).toBe('#task/b.7/r1'));
      expect(toasts()).toEqual(['Run deleted']);
      await deletes('.studio-heading');
      await settled(() => expect(location.hash).toBe('#task/b.7/new'));
      expect(remove.mock.calls.map(([input]) => 'id' in input && input.id)).toEqual(['r3', 'r1']);
      expect(snapshot.runs.map(({ id }) => id)).toEqual(['r2']);
    });

    it('is not there while its agent works or asks', async () => {
      snapshot.runs = [run('r1', { status: 'Running' })];
      const { root, host, text, settled } = await visit('#chat/r1');
      expect(text('#agent-working')).toBe('Codex is working');
      expect(host.querySelector('[title^=Delete], .studio-heading [aria-label=Stop]')).toBeNull();
      expect(host.querySelector('#composer [aria-label=Stop]')).not.toBeNull();
      // The heading has Stop while the agent waits for an answer.
      snapshot.runs = [run('r1', { status: 'Needs you', revision: 2 })];
      await root.poll();
      await settled(() => expect(host.querySelector('.studio-heading [aria-label=Stop]')).not.toBeNull());
      expect(host.querySelector('[title^=Delete], #agent-working')).toBeNull();
    });
  });

  describe('searches', () => {
    const search = async () => {
      const page = await open();
      const field = () => page.sheet.querySelector('input')!;
      const type = (value: string) => {
        field().value = value;
        field().dispatchEvent(new Event('input'));
        page.fixture.detectChanges();
      };
      const names = () =>
        Array.from(page.sheet.querySelectorAll('[role=option]'), (o) =>
          o.querySelector('.gw-truncate, span')?.textContent?.trim(),
        );
      page.root.open('Search workspace');
      page.fixture.detectChanges();
      return { ...page, field, type, names };
    };

    it('in what the person sees of a page, a chat or a project', async () => {
      const { field, type, sheet, text, root } = await search();
      const list = () => sheet.querySelector<HTMLElement>('#matches')!;
      const count = () => sheet.querySelector('[role=status]')!.textContent!.trim();
      expect(field().getAttribute('aria-label')).toBe('Find a task, chat or project');
      expect(count()).toBe('');
      type('  COMPARE two ');
      expect(root.results.map((row) => row[1])).toEqual(['Compare two caches']);
      expect(count()).toBe('1 result');
      type('cookies');
      expect(root.results.map((row) => row[1])).toEqual(['Browser']);
      // An address or the name of an icon is not on screen.
      for (const hidden of ['settings/', 'folder-git-2', 'r1']) {
        type(hidden);
        expect(root.results.map((row) => row[1])).toEqual([`Create ticket “${hidden}”`]);
      }
      type('web shop');
      expect(root.results.map((row) => [row[1], row[3]])).toEqual([['Web shop', '1 repo']]);
      expect(field().getAttribute('aria-expanded')).toBe('true');
      type(' nowhere ');
      expect(text('#matches a')).toContain('Create ticket “nowhere”');
      expect(count()).toBe('No results. Enter creates a ticket.');
      // Without a ticket system nothing can be created.
      root.tickets.bindings.set([]);
      type('nowhere');
      expect([list().hidden, list().children.length]).toEqual([true, 0]);
      expect(field().getAttribute('aria-expanded')).toBe('false');
      expect(field().getAttribute('aria-activedescendant')).toBeNull();
      expect(text('dialog[open] .gw-empty__title')).toBe('No matches for “nowhere”');
      expect(count()).toBe('No results');
    });

    it('from the work that the person has begun, each with its stage', async () => {
      const standing = { files: 2, added: 9, removed: 1 };
      snapshot.runs = [
        run('r1', { title: 'Compare two caches' }),
        run('r2', { ticket: 'b.7', title: 'PAY-7 · An older ticket', status: 'In review', standing }),
        run('r3', { title: 'Why is the build slow?', status: 'Running', asked: '2026-01-03T00:00:00Z' }),
      ];
      read.mockResolvedValue({ value: { ...older, status: 'In progress', phase: 'active' } });
      const { root, type } = await search();
      const rows = () => root.results.map(([path, name, , hint]) => [path, name, hint]);
      expect(rows().slice(0, 3)).toEqual([
        ['chat/r3', 'Why is the build slow?', 'In progress'],
        ['task/b.7', 'PAY-7  An older ticket', 'In progress'],
        ['new', 'New chat', ''],
      ]);
      // Nothing stands there twice, and what is done stays below.
      type('older ticket');
      expect(rows()).toHaveLength(1);
      type('two caches');
      expect(rows()).toEqual([['chat/r1', 'Compare two caches', '']]);
    });

    it('and opens a ticket by its key or address, although no list has it', async () => {
      let answer!: (reply: Reply) => void;
      const resolve = vi.fn((_input: object) => new Promise<Reply>((done) => (answer = done)));
      window.workspace!['issue.resolve'] = resolve;
      let ticket!: (reply: Reply) => void;
      read.mockReturnValueOnce(new Promise((done) => (ticket = done)));
      const { field, type, sheet, text, root, settled } = await search();
      const status = () => sheet.querySelector('[role=status]')!.textContent!.trim();
      type('pay-7');
      // The result has its place at once, and it is the one that Enter opens.
      expect(text('#matches a')).toBe('PAY-7Looking in Jira…');
      expect(sheet.querySelectorAll('#matches .gw-spinner')).toHaveLength(1);
      expect(status()).toBe('Looking for PAY-7…');
      press(field(), 'Enter');
      press(field(), 'Enter');
      expect(resolve.mock.calls).toEqual([[{ url: 'https://acme.atlassian.net/browse/PAY-7' }]]);
      expect(root.dialog).toBe('Search workspace');
      answer({ value: { id: 'b.7', key: 'PAY-7', title: 'An older ticket' } });
      // The page opens before the rest of the ticket is here.
      await settled(() => expect(root.id).toBe('b.7'));
      expect([sheet.open, root.page]).toEqual([false, 'task']);
      ticket({ value: older });
      await settled(() => expect(root.tickets.detail('b.7')).toBeTruthy());
      expect(read).toHaveBeenCalledOnce();
      // Now it is known, and stands before the chat that has its key in the title.
      snapshot = { ...snapshot, runs: [run('r3', { title: 'Why PAY-7 waits' })] };
      await root.poll();
      root.open('Search workspace');
      type('PAY-7');
      expect(root.results.map(([path, name]) => [path, name])).toEqual([
        ['task/b.7', 'PAY-7  An older ticket'],
        ['chat/r3', 'Why PAY-7 waits'],
      ]);
      type('https://acme.atlassian.net/browse/PAY-7?focusedCommentId=1');
      expect(root.results.map((row) => row[1])).toEqual(['PAY-7  An older ticket']);
      expect(resolve).toHaveBeenCalledOnce();
    });

    it('and offers no new ticket for the key of one', async () => {
      const resolve = vi.fn(async (_input: object): Promise<Reply> => ({ value: { id: '' } }));
      window.workspace!['issue.resolve'] = resolve;
      const { field, type, text, root, settled } = await search();
      type('PAY-404');
      await settled(() => expect(text('dialog[open] .gw-empty__title')).toBe('No matches for “PAY-404”'));
      resolve.mockResolvedValue({ error: 'AUTH_REQUIRED' });
      type('PAY-8');
      await settled(() => expect(text('#matches a')).toBe('PAY-8Reconnect this account in Settings.'));
      // The next Enter asks again.
      resolve.mockResolvedValue({ value: { id: 'b.7', key: 'PAY-7', title: 'An older ticket' } });
      press(field(), 'Enter');
      await settled(() => expect(root.id).toBe('b.7'));
    });

    it('and shows the title of a ticket before the rest of it is here', async () => {
      window.workspace!['issue.resolve'] = async () => ({
        value: { id: 'b.7', key: 'PAY-7', title: 'An older ticket' },
      });
      read.mockReturnValueOnce(new Promise(() => {}));
      const { type, sheet, text, settled } = await search();
      type('PAY-7');
      await settled(() => expect(text('#matches a')).toBe('PAY-7 An older ticketPAY'));
      expect(sheet.querySelector('#matches .gw-spinner')).toBeNull();
      expect(sheet.querySelector('[role=status]')!.textContent!.trim()).toBe('1 result');
    });

    it('and closes with its shortcut or the first Escape', async () => {
      const { field, type, sheet, root, fixture } = await search();
      type('caches');
      expect(press(field(), 'Escape')).toBe(true);
      expect([root.dialog, sheet.open]).toEqual(['', false]);
      expect(press(document.body, 'k', { metaKey: true })).toBe(true);
      expect(sheet.open).toBe(true);
      expect(root.query).toBe('');
      fixture.detectChanges();
      expect(press(field(), 'k', { metaKey: true })).toBe(true);
      expect(sheet.open).toBe(false);
      expect(press(document.body, 'k', { metaKey: true, shiftKey: true })).toBe(false);
      // Another window keeps its place.
      root.open('Account');
      press(document.body, 'k', { ctrlKey: true });
      expect(root.dialog).toBe('Account');
    });

    it('and follows the pointer only while it moves', async () => {
      const { sheet, root, fixture } = await search();
      const move = (index: number, clientY: number) => {
        sheet
          .querySelector('#result-' + index)!
          .dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 9, clientY }));
        fixture.detectChanges();
        return root.index;
      };
      expect(move(2, 40)).toBe(2);
      press(sheet.querySelector('input')!, 'ArrowDown');
      expect(root.index).toBe(3);
      // The list has scrolled under a pointer that rests.
      expect(move(5, 40)).toBe(3);
      expect(move(5, 41)).toBe(5);
    });
  });

  describe('pasted into an empty message', () => {
    const write = (root: Workspace, text: string) => {
      root.draft.text += text;
      root.edited();
    };
    const clipboard = (value: string) => {
      const event = new Event('paste', { cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, 'clipboardData', { value: { getData: () => value } });
      return event;
    };
    const paste = async (value: string) => {
      const page = await open('#home');
      const { root, fixture } = page;
      const event = clipboard(value);
      root.paste(event);
      // The browser adds the text to the field afterwards.
      if (!event.defaultPrevented) write(root, value);
      fixture.detectChanges();
      return { ...page, held: event.defaultPrevented };
    };
    let answer!: (reply: Reply) => void;
    beforeEach(() => {
      window.workspace!['issue.resolve'] = () => new Promise<Reply>((done) => (answer = done));
    });

    it('the address of a ticket selects it as soon as the ticket is found', async () => {
      const { root, settled, held } = await paste('https://acme.atlassian.net/browse/PAY-7');
      expect([held, root.draft.ticket]).toEqual([false, '']);
      answer({ value: { id: 'b.7', key: 'PAY-7', title: 'An older ticket' } });
      await settled(() => expect(root.draft).toMatchObject({ ticket: 'b.7', text: '' }));
    });

    it('it stays in a message that goes on', async () => {
      const { root, settled } = await paste('PAY-7');
      write(root, ' is slow');
      answer({ value: { id: 'b.7', key: 'PAY-7', title: 'An older ticket' } });
      await settled(() => expect(root.draft).toMatchObject({ ticket: 'b.7', text: 'PAY-7 is slow' }));
    });

    it('it leaves a message alone that the person has gone away from', async () => {
      const { root, to } = await paste('PAY-7');
      await to('new');
      expect(root.draft.text).toBe('PAY-7');
      answer({ value: { id: 'b.7', key: 'PAY-7', title: 'An older ticket' } });
      await vi.waitFor(() => expect(root.tickets.detail('b.7')).toBeTruthy());
      await new Promise((done) => setTimeout(done));
      expect(root.draft).toMatchObject({ ticket: '', text: 'PAY-7' });
    });

    it('it is only a text when there is no such ticket, or when the person has removed it', async () => {
      const { root } = await paste('PAY-404');
      answer({ value: { id: '' } });
      await new Promise((done) => setTimeout(done));
      expect(root.draft).toMatchObject({ ticket: '', text: 'PAY-404' });
      root.draft.text = '';
      root.paste(clipboard('PAY-7'));
      answer({ value: { id: 'b.7', key: 'PAY-7', title: 'An older ticket' } });
      await vi.waitFor(() => expect(root.tickets.detail('b.7')).toBeTruthy());
      expect(root.draft).toMatchObject({ ticket: '', text: '' });
    });
  });

  it('closes its shared window with a click beside it', async () => {
    const { root, sheet } = await open();
    root.open('Account');
    vi.spyOn(sheet, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 300, 200));
    const click = (target: Element, clientX: number, clientY: number) =>
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX, clientY }));
    click(sheet, 150, 150);
    click(sheet.querySelector('p, h2')!, 5, 5);
    expect(sheet.open).toBe(true);
    click(sheet, 5, 5);
    expect([root.dialog, sheet.open]).toEqual(['', false]);
  });

  it('keeps an error only where it happened', async () => {
    const { root, to } = await open();
    root.error = 'The folder is gone.';
    root.open('Search workspace');
    root.close();
    expect(root.error).toBe('The folder is gone.');
    root.open('Account');
    expect(root.error).toBe('');
    root.error = 'Not now.';
    root.close();
    expect(root.error).toBe('');
    root.error = 'The folder is gone.';
    await to('chats');
    expect(root.error).toBe('');
    // What a failed reading says goes with the next one that works, and nothing else does.
    const list = window.workspace!['workspace.snapshot'];
    window.workspace!['workspace.snapshot'] = async () => ({ error: 'BUSY' });
    await root.poll();
    expect(root.error).toContain('busy');
    window.workspace!['workspace.snapshot'] = list;
    await root.poll();
    expect(root.error).toBe('');
    root.error = 'Not sent.';
    await root.poll();
    expect(root.error).toBe('Not sent.');
  });

  it('leads with a key to the search of the page, or else to the one above the list of tasks', async () => {
    const { get, to } = await open('#chats');
    const slash = (at: Element = document.body) => {
      const event = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      at.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(slash()).toBe(true);
    expect(document.activeElement).toBe(get('main #query'));
    // In a text it is a character like any other.
    expect(slash(document.activeElement!)).toBe(false);
    await to('home');
    expect(slash()).toBe(false);
    await to('chat/r1');
    expect(slash()).toBe(true);
    expect(document.activeElement).toBe(get('#find-task'));
  });

  it('leads from Settings back to a conversation, and only to the one before', async () => {
    const { get, to } = await open('#chat/r1');
    const back = () => get<HTMLAnchorElement>('main a[href^="#chat/"], main a[href="#home"]');
    await to('settings/apps');
    expect(back()?.getAttribute('href')).toBe('#chat/r1');
    await to('settings/browser');
    expect(back()?.getAttribute('href')).toBe('#chat/r1');
    await to('tasks');
    await to('settings/apps');
    expect(back()).toBeNull();
  });

  describe('starts a chat', () => {
    /** Sends a message that the core takes its time for. */
    async function sending() {
      const page = await open('#new');
      let answer!: (reply: Reply) => void;
      const start = vi.fn((_input: object) => new Promise<Reply>((resolve) => (answer = resolve)));
      window.workspace!['run.start'] = start;
      const { root } = page;
      await page.settled(() => expect(root.selections).toHaveLength(1));
      root.append('Compare the two parsers');
      Object.assign(root.draft, { mode: 'plan', ticket: '' });
      void root.send();
      if (root.choosing) void root.send();
      await page.settled(() => expect(start).toHaveBeenCalledOnce());
      snapshot = {
        ...snapshot,
        runs: [run('r9', { title: 'Compare the two parsers' }), ...snapshot.runs],
      };
      return { ...page, answer: () => answer({ value: { id: 'r9' } }) };
    }

    it('and shows its conversation at once, on the page where the person waits', async () => {
      const { root, answer, settled, to, get, text } = await sending();
      await settled(() => expect(text('#thread .studio-user')).toBe('Compare the two parsers'));
      expect([text('h1'), text('#agent-working')]).toEqual(['Compare the two parsers', 'Starting Codex…']);
      expect([root.path, get<HTMLTextAreaElement>('#prompt').value]).toEqual(['new', '']);
      answer();
      await settled(() => expect(root.path).toBe('chat/r9'));
      await to('new');
      expect(root.draft).toMatchObject({ text: '', project: 'web', agent: 'codex', mode: 'plan' });
    });

    it('and leaves the person on the page they went to meanwhile', async () => {
      const { root, answer, settled, to } = await sending();
      await to('chats');
      answer();
      await settled(() => expect(root.list[0].id).toBe('r9'));
      expect(root.path).toBe('chats');
      await to('new');
      expect(root.draft).toMatchObject({ text: '', project: 'web', agent: 'codex', mode: 'plan' });
    });

    it('and does not close a window for it', async () => {
      const { root, answer, settled, sheet } = await sending();
      root.open('Search workspace');
      answer();
      await settled(() => expect(root.departure).toBeUndefined());
      expect([root.path, sheet.open, root.draft.text]).toEqual(['new', true, '']);
    });
  });

  describe('has an app for the next message', () => {
    it('that says so when it is gone from this computer', async () => {
      snapshot.drafts = {
        launch: { ...blank(), text: 'Look at this', agent: 'cursor', project: 'web' },
      };
      const { root, settled, text } = await open();
      await settled(() => expect(text('#app-needed')).toBe('Cursor was not foundFind AI apps'));
      apps = [];
      snapshot.connected = {};
      root.draft.agent = '';
      await root.scan();
      await settled(() => expect(text('#app-needed')).toBe('No AI apps foundFind AI apps'));
    });

    it('that no other app takes over once it is connected in Settings', async () => {
      apps.push(app('cursor', 'Cursor'));
      window.workspace!['agent.connect'] = async () => {
        snapshot.connected['cursor'] = true;
        return { value: apps[1] };
      };
      const { root, to } = await open();
      const disconnected = async () => {
        snapshot.connected = {};
        await root.reload();
      };
      const connect = () =>
        root.manageApp(
          root.apps.find((a) => a.id === 'cursor')!,
          'connect',
        );
      root.append('Look at this');
      root.draft.agent = 'codex';
      await to('settings/apps');
      await connect();
      expect(root.available.map((a) => a.id)).toEqual(['codex', 'cursor']);
      expect(root.app?.id).toBe('codex');
      // Without its app the message waits for it.
      await disconnected();
      await connect();
      expect([root.app, root.disconnected?.id]).toEqual([undefined, 'codex']);
      // An empty message has nothing to lose.
      root.draft.text = '';
      await disconnected();
      await connect();
      expect(root.app?.id).toBe('cursor');
    });
  });

  it('says why a file is not the app that was missing, unless its window was closed', async () => {
    apps.push(app('cursor', 'Cursor', { installed: false, ready: false }));
    const locate = vi.fn(async (): Promise<Reply> => ({ error: 'CANCELLED' }));
    window.workspace!['agent.locate'] = locate;
    const { root, settled, text, get } = await open('#settings/apps');
    const cursor = () => root.apps.find((a) => a.id === 'cursor')!;
    await settled(() => expect(get('[data-ai-app=cursor]')).toBeTruthy());
    await root.manageApp(cursor(), 'locate');
    await settled(() => expect(root.appActions.size).toBe(0));
    expect(text('[data-ai-app=cursor] [role=alert]')).toBeUndefined();
    locate.mockResolvedValueOnce({ error: 'DENIED' });
    await root.manageApp(cursor(), 'locate');
    await settled(() => expect(text('[data-ai-app=cursor] [role=alert]')).toBeTruthy());
  });

  it('takes the name of a project that has just changed', async () => {
    const { root } = await open('#project/web');
    expect(document.title).toBe('Web shop · GateRook');
    snapshot = { ...snapshot, projects: [{ ...project, name: 'Store' }] };
    await root.reload();
    expect(document.title).toBe('Store · GateRook');
  });
});
