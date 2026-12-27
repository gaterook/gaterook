import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toasts } from '../../kit/toast';
import { workspaceIcons } from '../icons';
import type { MemoryEntry, MemoryList, Project, Run } from '../model';
import { MemoryCard } from './memory-card';
import { MemoryNotes } from './memory-notes';
import { MemoryPage } from './memory-page';
import { MemoryStore } from './memory-store';

const project = { id: 'pay', name: 'Payments', folders: [] as string[] } as unknown as Project;
const run = { id: 'r1', ticket: 'j.1', linked: '', title: 'PAY-318 Show the reason', project: 'pay' } as Run;
const entry = (id: string, title: string, over: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id,
  title,
  text: 'Run `docker compose up` first.',
  by: 'codex',
  run: 'r1',
  source: 'PAY-318',
  updated: new Date().toISOString(),
  revision: 1,
  ...over,
});

describe('The memory in the window', () => {
  /** What the core would have, by the place that a view names. */
  let books: Record<string, MemoryEntry[]>;
  let closed: boolean;
  let calls: [method: string, input: Record<string, unknown>][];
  let refuse: Record<string, string>;
  let hold: Promise<void> | undefined;
  let fixture: ComponentFixture<unknown>;
  const reports = vi.fn();

  const host = () => fixture.nativeElement as HTMLElement;
  const text = (root: ParentNode | null, selector: string) =>
    root?.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
  const titles = () =>
    Array.from(host().querySelectorAll('summary > span:first-child'), (one) => one.textContent!.trim());
  const button = (name: string | RegExp, root: ParentNode = document) =>
    Array.from(root.querySelectorAll('button')).find((one) => {
      const label = one.getAttribute('aria-label') ?? one.textContent!.replace(/\s+/g, ' ').trim();
      return typeof name === 'string' ? label === name : name.test(label);
    })!;
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise((done) => setTimeout(done));
      fixture.detectChanges();
    }
  };
  const count = (method: string) => calls.filter(([name]) => name === method).length;
  async function show<T>(type: new () => T, inputs: Record<string, unknown>) {
    fixture = TestBed.createComponent(type);
    // A dialog of these views goes to the shell of the window.
    const shell = document.createElement('div');
    shell.className = 'gw-shell';
    shell.append(host());
    document.body.append(shell);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    await settle();
  }

  beforeEach(() => {
    [books, closed, calls, refuse, hold] = [{ pay: [], r1: [] }, false, [], {}, undefined];
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    };
    const at = ({ project, run }: Record<string, unknown>) => (books[String(project ?? run)] ??= []);
    const answers: Record<string, (input: Record<string, unknown>) => unknown> = {
      'memory.list': (input): MemoryList => {
        const query = String(input['query']).toLowerCase();
        const all = at(input);
        const found = all.filter(({ title }) => title.toLowerCase().includes(query));
        const from = Number(input['from']);
        return { entries: found.slice(from, from + 100), total: all.length, found: found.length, closed };
      },
      'memory.read': (input) => {
        const one = at(input).find(({ id }) => id === input['id']);
        if (!one) throw new Error('STALE');
        return { ...one, more: false, text: 'The whole text' };
      },
      'memory.put': (input) => {
        const { id = 'new', title, text, words } = input as Partial<MemoryEntry>;
        const list = at(input).filter((one) => one.id !== id);
        const saved = entry(id, title!, { text, words, by: 'developer' });
        books[String(input['project'] ?? input['run'])] = [saved, ...list];
        return saved;
      },
      'memory.drop': (input) => {
        const list = at(input);
        list.splice(list.findIndex(({ id }) => id === input['id']), 1);
        return true;
      },
      'memory.restore': (input) => at(input).push(entry(String(input['id']), 'Back')) > 0,
      'memory.keep': (input) => {
        const [one] = books['r1'].splice(books['r1'].findIndex(({ id }) => id === input['id']), 1);
        books['pay'].unshift(one);
        return { ...one, project: 'pay' };
      },
      'memory.agents': (input) => {
        closed = !input['agents'];
        return true;
      },
    };
    window.workspace = Object.fromEntries(
      Object.entries(answers).map(([method, answer]) => [
        method,
        async (input: Record<string, unknown>) => {
          calls.push([method, input]);
          await hold;
          if (refuse[method]) return { error: refuse[method] };
          try {
            return { value: answer(input) };
          } catch (e) {
            return { error: (e as Error).message };
          }
        },
      ]),
    ) as unknown as typeof window.workspace;
    reports.mockClear();
    TestBed.configureTestingModule({
      providers: [workspaceIcons(), { provide: Toasts, useValue: { report: reports } }],
    });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
  });

  it('shows the entries of a project with their begin, and opens the one that a link names', async () => {
    books['pay'] = [
      entry('a', 'The tests need Docker', { words: ['докер'] }),
      entry('b', 'Amounts are in cents', { by: 'developer', run: '', source: '', text: 'Long', more: true }),
    ];
    await show(MemoryPage, { project, runs: [run], entry: 'b', count: 2 });
    expect(text(host(), 'h1')).toBe('Memory 2');
    expect(titles()).toEqual(['The tests need Docker', 'Amounts are in cents']);
    expect(host().querySelector('.studio-memo-text code')?.textContent).toBe('docker compose up');
    const [first, second] = Array.from(host().querySelectorAll('details'));
    expect([first.open, second.open]).toEqual([false, true]);
    // A list has only the begin of a long text.
    second.dispatchEvent(new Event('toggle'));
    await settle();
    expect(text(second, '.studio-copy')).toBe('The whole text');
    expect(text(second, '.gw-toolbar p')).toBe('You · now');
    expect(document.activeElement).toBe(second.querySelector('summary'));
    first.open = true;
    first.dispatchEvent(new Event('toggle'));
    await settle();
    expect(text(first, '.gw-toolbar p')).toBe('Codex · PAY-318 · now');
    expect(first.querySelector('.gw-toolbar a')?.getAttribute('href')).toBe('#task/j.1/r1');
    expect(host().textContent).toContain('Also found by: докер');
  });

  it('shows the others when the entry of a link is gone, and asks for it once', async () => {
    books['pay'] = [entry('a', 'The tests need Docker')];
    await show(MemoryPage, { project, entry: 'gone' });
    expect(titles()).toEqual(['The tests need Docker']);
    fixture.componentRef.setInput('count', 5);
    await settle();
    expect([count('memory.list'), count('memory.read')]).toEqual([2, 1]);
  });

  it('counts only the last answer of a search', async () => {
    books['pay'] = [entry('a', 'Docker'), entry('b', 'Cents')];
    await show(MemoryPage, { project });
    const field = host().querySelector('input[type=search]') as HTMLInputElement;
    const search = (words: string) => {
      field.value = words;
      field.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    let go = () => {};
    hold = new Promise((done) => (go = done));
    search('dock');
    hold = undefined;
    search('cen');
    await settle();
    expect(titles()).toEqual(['Cents']);
    go();
    await settle();
    expect(titles()).toEqual(['Cents']);
    search('kubernetes');
    await settle();
    expect(text(host(), '.gw-empty__title')).toBe('No entry has these words');
    button('Clear search', host().querySelector('.gw-empty')!).click();
    await settle();
    expect(titles()).toEqual(['Docker', 'Cents']);
  });

  it('shows a hundred entries at first, and the rest on a press', async () => {
    books['pay'] = Array.from({ length: 130 }, (_, i) => entry('e' + i, 'Entry ' + i));
    await show(MemoryPage, { project });
    expect([titles().length, text(host(), 'h1')]).toEqual([100, 'Memory 130']);
    button('Show 30 more').click();
    await settle();
    expect([titles().length, titles()[129], !!button(/^Show/)]).toEqual([130, 'Entry 129', false]);
  });

  it('says what the memory is for while it is empty, and why it did not load', async () => {
    refuse = { 'memory.list': 'UNAVAILABLE' };
    await show(MemoryPage, { project });
    expect(text(host(), '.gw-empty__title')).toBe('The memory did not load');
    refuse = {};
    button('Try again').click();
    await settle();
    expect(text(host(), '.gw-empty__title')).toBe('Nothing remembered yet');
    expect(text(host(), 'h1')).toBe('Memory');
  });

  it('lets the person write an entry, and says why one is refused', async () => {
    await show(MemoryPage, { project });
    button('Add entry').click();
    await settle();
    const dialog = document.querySelector('dialog')!;
    const field = (id: string) => dialog.querySelector<HTMLInputElement>('#memory-' + id)!;
    const save = async () => {
      dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
      await settle();
    };
    await save();
    expect([text(dialog, '[role=alert]'), document.activeElement?.id, count('memory.put')]).toEqual([
      'Enter a title.',
      'memory-title',
      0,
    ]);
    field('title').value = ' The shop has a login ';
    field('text').value = 'password: hunter2-long';
    field('words').value = 'логин, , stripe ';
    refuse = { 'memory.put': 'SECRET' };
    await save();
    expect([text(dialog, '[role=alert]'), document.activeElement?.id]).toEqual([
      'This looks like a password or a key. Say where it is kept instead.',
      'memory-text',
    ]);
    // Nothing that was typed is lost.
    expect(field('text').value).toBe('password: hunter2-long');
    refuse = {};
    field('text').value = 'It stands in the password manager.';
    await save();
    expect(calls.at(-2)).toEqual([
      'memory.put',
      { project: 'pay', title: 'The shop has a login', text: 'It stands in the password manager.', words: ['логин', 'stripe'] },
    ]);
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(titles()).toEqual(['The shop has a login']);
    expect(document.activeElement).toBe(host().querySelector('summary'));
    expect(reports).toHaveBeenCalledWith('Entry added', 'The shop has a login');
  });

  it('never saves the begin of a long entry over the rest of it', async () => {
    books['pay'] = [entry('a', 'Long', { more: true, revision: 7, text: 'The begin' })];
    await show(MemoryPage, { project, entry: 'a' });
    const save = async () => {
      document.querySelector('dialog form')!.dispatchEvent(new Event('submit', { cancelable: true }));
      await settle();
    };
    refuse = { 'memory.read': 'UNAVAILABLE' };
    button('Edit entry: Long').click();
    await settle();
    await save();
    expect(count('memory.put')).toBe(0);
    button('Cancel').click();
    await settle();
    refuse = {};
    button('Edit entry: Long').click();
    await settle();
    expect(document.querySelector<HTMLTextAreaElement>('#memory-text')!.value).toBe('The whole text');
    await save();
    // Another change since then would be refused.
    expect(calls.find(([method]) => method === 'memory.put')?.[1]).toMatchObject({ id: 'a', revision: 7, text: 'The whole text' });
  });

  it('deletes without a question and takes it back', async () => {
    books['pay'] = [entry('a', 'The tests need Docker')];
    await show(MemoryPage, { project, entry: 'a' });
    button('Delete entry: The tests need Docker').click();
    await settle();
    expect(titles()).toEqual([]);
    const [title, body, , action] = reports.mock.lastCall!;
    expect([title, body, action.label]).toEqual(['Entry deleted', 'The tests need Docker', 'Undo']);
    const store = TestBed.inject(MemoryStore);
    expect([...store.gone()]).toEqual(['a']);
    action.run();
    await settle();
    expect([titles(), [...store.gone()]]).toEqual([['Back'], []]);
  });

  it('lets the person decide whether agents write here', async () => {
    await show(MemoryPage, { project });
    const agents = host().querySelector<HTMLInputElement>('#memory-agents')!;
    expect(agents.checked).toBe(true);
    refuse = { 'memory.agents': 'UNAVAILABLE' };
    agents.click();
    await settle();
    expect([agents.checked, !!text(host(), ':scope > .gw-field__error')]).toEqual([true, true]);
    refuse = {};
    agents.click();
    await settle();
    expect([agents.checked, closed]).toEqual([false, true]);
    expect(reports).toHaveBeenLastCalledWith('Agents only read this memory');
  });

  it('shows what was noted in a task, and nothing before', async () => {
    await show(MemoryNotes, { run, project: 'Payments', runs: [run] });
    expect([host().hidden, text(host(), 'h2')]).toEqual([true, undefined]);
    books['r1'] = [entry('n', 'An empty reason shows None')];
    fixture.componentRef.setInput('noted', 1);
    await settle();
    expect([host().hidden, text(host(), 'h2'), titles()]).toEqual([false, 'Memory 1', ['An empty reason shows None']]);
    // Another run of the same task has the same memory, so nothing blinks. Another task has its own.
    hold = new Promise(() => {});
    fixture.componentRef.setInput('run', { ...run, id: 'r2' });
    await settle();
    expect(titles()).toEqual(['An empty reason shows None']);
    fixture.componentRef.setInput('run', { ...run, id: 'r3', ticket: 'j.2' });
    await settle();
    expect(titles()).toEqual([]);
  });

  it('keeps an entry of a task for its project', async () => {
    books['r1'] = [entry('n', 'The tests need Docker')];
    await show(MemoryNotes, { run, project: 'Payments' });
    host().querySelector('details')!.open = true;
    host().querySelector('details')!.dispatchEvent(new Event('toggle'));
    await settle();
    button('Keep for Payments').click();
    await settle();
    expect(calls.find(([method]) => method === 'memory.keep')?.[1]).toEqual({ run: 'r1', id: 'n' });
    expect([titles(), books['pay'].length]).toEqual([[], 1]);
    expect(reports).toHaveBeenLastCalledWith('Kept for Payments', 'The tests need Docker', 'success', {
      label: 'Open',
      href: '#project/pay/memory/n',
    });
  });

  it('has a place on the card of a project', async () => {
    await show(MemoryCard, { project });
    expect(text(host(), 'p')).toBe('Agents note here what helps in later tasks.');
    books['pay'] = ['A', 'B', 'C'].map((name) => entry(name, name));
    fixture.componentRef.setInput('count', 3);
    await settle();
    expect(text(host(), 'h2')).toBe('Memory 3');
    expect(Array.from(host().querySelectorAll('li a'), (a) => a.getAttribute('href'))).toEqual([
      '#project/pay/memory/A',
      '#project/pay/memory/B',
    ]);
  });
});
