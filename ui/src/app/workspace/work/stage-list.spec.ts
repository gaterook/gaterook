import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import type { Run } from '../model';
import { TicketsStore, type Binding, type Issue } from '../tickets/tickets-store';
import { StageList } from './stage-list';

const jira = {
  ...{ id: 'j', provider: 'jira', host: 'acme.atlassian.net', account: 'Alex', scopes: ['PAY'] },
  ...{ checked: 'today', pending: false },
} as unknown as Binding;
const issue = (n: number, over: Partial<Issue> = {}): Issue => ({
  ...{ id: 'j.' + n, source: 'jira', scope: 'PAY', key: 'PAY-' + n, title: 'Task ' + n, type: 'Task' },
  ...{ status: 'To Do', phase: 'todo', revision: `2026-01-01T00:${String(n).padStart(2, '0')}:00Z` },
  ...over,
});
const work = { files: 1, added: 2, removed: 1 };
/** A run of a ticket. The person asked for it at this minute. */
const run = (n: number, status: string, minute = n, over: Partial<Run> = {}) =>
  ({
    ...{ id: 'r' + n, title: `PAY-${n} · Task ${n}`, ticket: 'j.' + n, linked: '', project: '', agent: 'codex' },
    ...{ status, revision: 1, repository: '', updated: '2026-01-01T00:59:00Z' },
    asked: `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`,
    ...(status === 'In review' ? { standing: work } : {}),
    ...over,
  }) as Run;

describe('The list of tasks beside a conversation', () => {
  let fixture: ComponentFixture<StageList>;
  let host: HTMLElement;
  let issues: Issue[];
  const get = vi.fn(async (input: object): Promise<{ value?: Issue; error?: string }> => ({
    value: issue(Number((input as { id: string }).id.slice(2)), { status: 'In Progress', phase: 'active' }),
  }));
  const finish = vi.fn();

  const words = (at?: Element | null) => at?.textContent?.trim().replace(/\s+/g, ' ');
  /** Each group with the keys of its rows. */
  const groups = () =>
    Array.from(host.querySelectorAll('.studio-stage'), (group) => [
      group.getAttribute('aria-label'),
      Array.from(group.querySelectorAll<HTMLElement>('.studio-task'), (row) => row.dataset['key']),
    ]);
  const row = (key: string) => host.querySelector<HTMLAnchorElement>(`[data-key="${key}"]`)!;
  /** The quick filters on their line, and the ones in the menu, each with its number. */
  const filters = () => Array.from(host.querySelectorAll('#views > [data-view]:not([data-overflow])'), words);
  const choices = () => Array.from(host.querySelectorAll('#views-menu [data-view]'), words);
  const more = () => host.querySelector<HTMLButtonElement>('#more-views')!;
  const choose = (name: string) => {
    more().click();
    fixture.detectChanges();
    const items = Array.from(host.querySelectorAll<HTMLElement>('#views-menu [data-view]'));
    items.find((item) => words(item)!.startsWith(name))!.click();
    fixture.detectChanges();
  };
  const field = () => host.querySelector<HTMLInputElement>('#find-task')!;
  const press = (name: string) => {
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('#stages button'));
    const button = buttons.find((b) => (b.ariaLabel ?? words(b)!).startsWith(name))!;
    button.click();
    fixture.detectChanges();
    return button;
  };
  const set = (inputs: Record<string, unknown>) => {
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
  };
  const type = (query: string) => {
    field().value = query;
    field().dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };
  const key = (at: Element, name: string) => {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
    at.dispatchEvent(event);
    fixture.detectChanges();
    return event.defaultPrevented;
  };
  async function show(inputs: Record<string, unknown> = {}) {
    fixture = TestBed.createComponent(StageList);
    host = fixture.nativeElement;
    document.body.append(host);
    fixture.componentInstance.finish.subscribe(finish);
    set({ runs: [], ...inputs });
    await TestBed.inject(TicketsStore).refresh();
    fixture.detectChanges();
  }

  beforeEach(() => {
    issues = [];
    window.workspace = {
      'integration.status': async () => ({ value: [jira] }),
      'issue.list': async () => ({ value: { issues, partial: false } }),
      'issue.get': get,
    };
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
    get.mockClear();
    finish.mockClear();
  });

  it('leaves old work out until its ticket is known, and says so', async () => {
    issues = [issue(1, { status: 'Done', phase: 'done' }), issue(5, { status: 'In Progress', phase: 'active' })];
    fixture = TestBed.createComponent(StageList);
    host = fixture.nativeElement;
    const store = TestBed.inject(TicketsStore);
    const empty = () => words(host.querySelector('.studio-stage-empty'));
    set({ runs: [run(1, 'Failed')] });
    expect([groups(), empty()]).toEqual([[], 'Loading tasks…']);
    expect(filters()).toEqual(['In progress', 'In review', 'To do']);
    // An agent at work and a question are there in any case, and so is a task that was known before.
    store.remember([issue(5, { status: 'In Progress', phase: 'active' })]);
    const runs = [run(1, 'Failed'), run(2, 'Running'), run(3, 'Needs you'), run(4, 'Merged'), run(5, 'Failed')];
    set({ runs });
    expect(groups()).toEqual([['In progress', ['PAY-5', 'PAY-3', 'PAY-2']]]);
    await store.refresh();
    fixture.detectChanges();
    expect(empty()).toBeUndefined();
    expect(filters()[0]).toMatch(/^In progress \d$/);
  });

  it('puts the work into its stages, with what waits for the person first', async () => {
    issues = [
      issue(1, { status: 'In Review', phase: 'active' }),
      ...[2, 3, 4, 5].map((n) => issue(n, { status: 'In Progress', phase: 'active' })),
      issue(6, { assignees: ['You'] }),
      issue(10),
      issue(7, { status: 'In Progress', phase: 'active', assignees: ['You'] }),
      issue(8, { status: 'In Progress', phase: 'active', assignees: ['Priya Nair'] }),
      issue(9, { status: 'Done', phase: 'done' }),
    ];
    const runs = [
      run(1, 'In review'),
      run(2, 'Running', 2, { steps: { done: 2, total: 4, now: 'Run the tests' } }),
      run(3, 'Needs you', 3, { waits: { since: '', question: 'How many retries?' } }),
      run(4, 'Merged', 4, { standing: { ...work, files: 0, into: ['main'] } }),
      run(5, 'Running'),
      run(0, 'In review', 9, { id: 'chat', ticket: '', title: 'Compare two caches', standing: undefined }),
    ];
    await show({ runs });
    // No archive, nothing of somebody else, and no chat that has its answer.
    expect(groups()).toEqual([
      ['In progress', ['PAY-3', 'PAY-5', 'PAY-4', 'PAY-2', 'PAY-7']],
      ['In review', ['PAY-1']],
      ['To do', []],
    ]);
    expect(host.querySelector('[data-stage="To do"] .gw-counter')!.textContent!.trim()).toBe('1');
    expect(row('PAY-2').hash).toBe('#task/j.2/r2');
    expect(row('PAY-7').hash).toBe('#task/j.7');
    expect(words(row('PAY-3'))).toBe('Task 3 Needs you: How many retries? PAY-3 Task In Progress');
    expect(words(row('PAY-7'))).toBe('Task 7 PAY-7 Task In Progress');
    // Merged work stays with its ticket. Its conversation closes that, so the list needs no button for a single one.
    expect(words(row('PAY-4'))).toBe('Task 4 Merged: Merged into main PAY-4 Task In Progress');
    expect(host.querySelector('[data-stage-done]')).toBeNull();
  });

  it('closes several merged tickets of a stage together', async () => {
    issues = [1, 2, 3, 4].map((n) => issue(n, { status: n === 4 ? 'In Progress' : 'In Review', phase: 'active' }));
    await show({ runs: [run(1, 'Merged'), run(2, 'In review'), run(3, 'Merged'), run(4, 'Merged')] });
    expect(host.querySelectorAll('[data-stage-done]')).toHaveLength(1);
    press('Move 2 merged to Done');
    expect(finish.mock.calls.map(([list]) => list.map(({ key }: Issue) => key))).toEqual([['PAY-3', 'PAY-1']]);
    type('Task');
    expect(host.querySelector('[data-stage-done]')).toBeNull();
  });

  it('keeps an agent in sight that works or asks on a closed ticket', async () => {
    issues = [1, 2, 3].map((n) => issue(n, { status: 'Done', phase: 'done' }));
    await show({ runs: [run(1, 'Running'), run(2, 'Needs you'), run(3, 'In review')] });
    expect(groups()).toEqual([['Done', ['PAY-2', 'PAY-1']]]);
  });

  it('begins a long stage with all that needs the person and the newest other rows', async () => {
    issues = Array.from({ length: 14 }, (_, n) => issue(n, { phase: 'active', status: 'In Review' }));
    // The two that ask are the oldest ones.
    const runs = issues.map((_, n) => (n < 12 ? run(n, 'In review', 20 + n) : run(n, 'Needs you', 14 - n)));
    await show({ runs });
    const asking = ['PAY-12', 'PAY-13'];
    const review = () => {
      const [[, keys]] = groups();
      expect(keys!.slice(0, 2)).toEqual(asking);
      return keys!.slice(2);
    };
    expect(review()).toEqual(['PAY-11', 'PAY-10', 'PAY-9', 'PAY-8', 'PAY-7']);
    expect(row('PAY-11').title).toBe('PAY-11 · Task 11');
    expect(words(row('PAY-11'))).toBe('Task 11 +2−1 PAY-11 Task In Review');
    press('Show 7 more');
    expect(review()).toHaveLength(12);
    // A folded group has nothing to show fewer of.
    press('In review');
    expect(host.querySelector('.studio-stage-more')).toBeNull();
    // Its name says what the rows would say.
    const note = () => words(host.querySelector('.studio-stage-head > .gw-badge'));
    expect(note()).toBe('2 need you');
    press('In review');
    expect(note()).toBeUndefined();
    press('Show fewer');
    expect(review()).toHaveLength(5);
    // The open task is always there: beyond the newest rows, in a folded group and in one that is left out.
    set({ current: 'j.0' });
    expect(review()).toEqual(['PAY-11', 'PAY-10', 'PAY-9', 'PAY-8', 'PAY-7', 'PAY-0']);
    expect(row('PAY-0').getAttribute('aria-current')).toBe('page');
    press('In review');
    expect(groups()[0]).toEqual(['In review', ['PAY-0']]);
  });

  it('leads to the rows of a name at the edge of the list, and folds the one beside its rows', async () => {
    issues = Array.from({ length: 6 }, (_, n) => issue(n, { phase: 'active', status: n === 3 ? 'In Review' : 'In Progress' }));
    issues[4] = issue(4, { assignees: ['You'] });
    await show({ runs: [run(1, 'Needs you'), run(2, 'Running'), run(3, 'In review')] });
    // Each group of rows is 300 pixels high in a list of 250, with three names of 28.
    const list = host.querySelector<HTMLElement>('#stages')!;
    const rect = (top: number, height: number) => ({ top, height, bottom: top + height }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === list) return rect(0, 250);
      if (this.matches('.studio-stage-head')) return rect(0, 28);
      const at = Array.from(host.querySelectorAll('ul')).indexOf(this as HTMLUListElement);
      return rect(28 + 328 * at - list.scrollTop, this.childElementCount ? 300 : 0);
    });
    const open = () => host.querySelector('[data-stage="In review"]')!.getAttribute('aria-expanded');
    press('In review');
    // Its first row stands right below the second name now.
    expect([list.scrollTop, open()]).toEqual([28 + 328 - 2 * 28, 'true']);
    press('In review');
    expect(open()).toBe('false');
    press('In review');
    expect(open()).toBe('true');
    // What nobody has begun starts folded, below everything else.
    list.scrollTop = 0;
    press('To do');
    fixture.detectChanges();
    expect(list.scrollTop).toBe(28 + 2 * 328 - 3 * 28);
    // The open task comes into sight between the names.
    set({ current: 'j.1' });
    expect(list.scrollTop).toBeLessThan(28);
    vi.restoreAllMocks();
  });

  it('brings the open task into sight again once it has moved to another stage', async () => {
    issues = [1, 2].map((n) => issue(n, { status: 'In Progress', phase: 'active' }));
    await show({ runs: [run(1, 'In review'), run(2, 'In review')], current: 'j.1' });
    const list = host.querySelector<HTMLElement>('#stages')!;
    const rect = (top: number, height: number) => ({ top, height, bottom: top + height }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === list) return rect(0, 200);
      if (this.matches('.studio-stage-head')) return rect(0, 28);
      return rect((this.dataset['key'] === 'PAY-1' ? 400 : 60) - list.scrollTop, 60);
    });
    // Its row was in sight before, and an agent at work moves nothing.
    set({ runs: [run(1, 'Running'), run(2, 'In review')] });
    expect(list.scrollTop).toBe(0);
    TestBed.inject(TicketsStore).saved({ ...issues[0], status: 'In Review', revision: '2026-01-01T02:00:00Z' });
    fixture.detectChanges();
    expect(groups()).toEqual([['In progress', ['PAY-2']], ['In review', ['PAY-1']]]);
    expect(list.scrollTop).toBe(400 + 60 - 200);
    vi.restoreAllMocks();
  });

  it('shows the open task also when its stage has no place here', async () => {
    issues = [issue(1), issue(2, { status: 'Done', phase: 'done' })];
    await show({ current: 'j.1' });
    expect(groups()).toEqual([['To do', ['PAY-1']]]);
    set({ current: 'j.2' });
    expect(groups()).toEqual([['Done', ['PAY-2']]]);
    expect(host.querySelector('.gw-counter')).toBeNull();
    set({ current: '' });
    expect(words(host.querySelector('#stages'))).toBe('No work in progress');
  });

  it('shows one stage alone and whole with a quick filter, and everything again with the same press', async () => {
    const mine = { assignees: ['You'] };
    issues = [
      ...Array.from({ length: 7 }, (_, n) => issue(n, { ...mine, status: 'In Review', phase: 'active' })),
      ...[8, 9].map((n) => issue(n, mine)),
      issue(10),
      issue(11, { ...mine, status: 'Done', phase: 'done' }),
    ];
    const chat = run(0, 'In review', 9, { id: 'chat', ticket: '', title: 'Compare two caches', standing: undefined });
    await show({ runs: [run(20, 'Needs you', 20, { ticket: 'gone.20' }), chat], current: 'j.8' });
    expect(filters()).toEqual(['In progress 1', 'In review 7', 'To do 2']);
    expect(choices()).toEqual(['All 10', 'Done 1']);
    const before = groups();
    const filter = (name: string) => host.querySelector<HTMLButtonElement>(`#views > [data-view="${name}"]`)!;
    const pressed = () => Array.from(host.querySelectorAll('#views [aria-pressed="true"]'), (b) => b.ariaLabel ?? words(b));
    const list = host.querySelector<HTMLElement>('#stages')!;
    list.scrollTop = 40;
    filter('In review').click();
    fixture.detectChanges();
    // Every row is there, and the open task of another stage is not.
    expect(groups()).toEqual([['In review', ['PAY-6', 'PAY-5', 'PAY-4', 'PAY-3', 'PAY-2', 'PAY-1', 'PAY-0']]]);
    expect(words(host.querySelector('.studio-stage-head'))).toBe('In review 7');
    expect(host.querySelector('#stages button')).toBeNull();
    expect([pressed(), list.scrollTop]).toEqual([['In review 7'], 0]);
    filter('In review').click();
    fixture.detectChanges();
    expect([pressed(), groups()]).toEqual([[], before]);
    // The menu has the other stages, and its button says which one is on.
    choose('Done');
    expect(groups()).toEqual([['Done', ['PAY-11']]]);
    expect(pressed()).toEqual(['More stages, Done']);
    choose('All');
    expect([pressed(), groups()]).toEqual([[], before]);
    expect(host.querySelector('#views-menu [aria-checked="true"]')!.textContent).toContain('All');
  });

  it('moves a quick filter that does not fit on the line into the menu', async () => {
    let room = 300;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { width: this.id === 'views' ? room : this.id === 'more-views' ? 28 : 90, height: 0, top: 0, bottom: 0 } as DOMRect;
    });
    const seen = new Set<() => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly tell: () => void) {}
        observe() {
          seen.add(this.tell);
        }
        disconnect() {}
      },
    );
    const resize = (width: number) => {
      room = width;
      for (const tell of seen) tell();
      fixture.detectChanges();
    };
    issues = [issue(1, { assignees: ['You'] })];
    await show();
    resize(300);
    expect(filters()).toHaveLength(3);
    expect(host.querySelector('#views-menu .gw-menu__divider')).toBeNull();
    resize(220);
    expect(filters()).toEqual(['In progress 0', 'In review 0']);
    expect(choices()).toEqual(['To do 1', 'All 1', 'Done 0']);
    expect(host.querySelector('#views-menu [data-view="To do"] + .gw-menu__divider')).not.toBeNull();
    choose('To do');
    expect(more().ariaLabel).toBe('More stages, To do');
    // It fits again, so it is pressed on the line.
    resize(300);
    expect(more().ariaLabel).toBe('More stages');
    expect(more().getAttribute('aria-pressed')).toBe('false');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('finds every task and chat, and goes on with the keyboard', async () => {
    issues = [issue(1, { title: 'Retry refunds' }), issue(2, { title: 'Refund report', status: 'Done', phase: 'done' }), issue(3)];
    const runs = [
      run(0, 'In review', 9, { id: 'chat', ticket: '', title: 'Find gaps in refund tests', standing: undefined }),
      run(3, 'Running'),
    ];
    await show({ runs });
    const before = groups();
    type('refund');
    expect(groups()).toEqual([
      ['To do', ['PAY-1']],
      ['Done', ['chat', 'PAY-2']],
    ]);
    expect(host.querySelector('[data-stage], .gw-counter')).toBeNull();
    // A quick filter holds in a search as well, and says when other stages have what it hides.
    host.querySelector<HTMLElement>('#views > [data-view="In review"]')!.click();
    fixture.detectChanges();
    expect(words(host.querySelector('#stages'))).toBe('No matches in “In review” Show all 3 matches in other stages');
    press('Show all 3 matches');
    expect(document.activeElement).toBe(field());
    expect(groups()).toHaveLength(2);
    expect(key(field(), 'ArrowDown')).toBe(true);
    expect(document.activeElement).toBe(row('PAY-1'));
    key(row('PAY-1'), 'ArrowDown');
    expect(document.activeElement).toBe(row('chat'));
    key(row('chat'), 'ArrowUp');
    key(row('PAY-1'), 'ArrowUp');
    expect(document.activeElement).toBe(field());
    const opened = vi.fn((event: Event) => event.preventDefault());
    row('PAY-1').addEventListener('click', opened);
    key(field(), 'Enter');
    expect(opened).toHaveBeenCalledOnce();
    type('no such task');
    expect(words(host.querySelector('#stages'))).toBe('No matches');
    // Escape brings the work back. An empty field leaves the key to the window around it.
    expect(key(field(), 'Escape')).toBe(true);
    expect([field().value, groups()]).toEqual(['', before]);
    expect(key(field(), 'Escape')).toBe(false);
    expect(key(field(), 'Enter')).toBe(false);
  });

  it('finds the ticket that a key names, also when no list has it', async () => {
    issues = [issue(1), issue(18)];
    await show();
    type('pay-1');
    expect(groups()).toEqual([['To do', ['PAY-1']]]);
  });

  it('asks for tickets that the lists leave out, one after the other', async () => {
    issues = [issue(1, { status: 'In Progress', phase: 'active' })];
    // Without its ticket nobody can tell whether merged work is over.
    const merged = { standing: { ...work, files: 0, into: ['main'] } };
    const runs = [run(1, 'In review'), run(2, 'Merged', 2, merged), run(3, 'Merged', 3, merged), run(4, 'In review', 4, { ticket: 'gone.4' })];
    // A chat is linked to the last one, and its heading needs the key.
    runs.push(run(5, 'In review', 0, { id: 'chat', ticket: '', linked: 'j.5', title: 'Compare two caches', standing: undefined }));
    let open = () => {};
    get.mockImplementationOnce(async () => {
      await new Promise<void>((done) => (open = done));
      return { value: issue(3, { status: 'Done', phase: 'done' }) };
    });
    await show({ runs });
    expect(groups()).toEqual([['In progress', ['PAY-4', 'PAY-1']]]);
    expect(words(row('PAY-1'))).toBe('Task 1 Ready to test PAY-1 Task In Progress');
    expect(words(row('PAY-4'))).toBe('Task 4 Ready to test PAY-4');
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    open();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(get).toHaveBeenCalledTimes(3);
      expect(groups()).toEqual([['In progress', ['PAY-4', 'PAY-2', 'PAY-1']]]);
    });
    // The connection of the last one is gone, so nobody asks for it. One closed ticket is over.
    expect(get.mock.calls.map(([input]) => input)).toEqual([{ id: 'j.3' }, { id: 'j.2' }, { id: 'j.5' }]);
  });
});
