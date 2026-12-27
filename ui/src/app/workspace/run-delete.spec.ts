import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import type { Checkout, Run } from './model';
import { RunDelete, RunRemoval } from './run-delete';

type Reply = { value: unknown } | { error: string };

const repo = (name: string, over: Partial<Checkout> = {}): Checkout => ({
  id: name,
  name,
  base: 'main',
  branch: 'update/fix-login',
  direct: false,
  merged: false,
  ...over,
});
const original = { branch: 'main', direct: true };
const run = (over: Partial<Run> = {}): Run => ({
  id: 'r1',
  title: 'Fix the login',
  ticket: '',
  linked: '',
  project: 'web',
  agent: 'codex',
  model: '',
  effort: '',
  mode: 'manual',
  status: 'Stopped',
  revision: 4,
  branch: '',
  base: '',
  repository: '',
  tokens: 0,
  updated: '2026-01-01T00:00:00Z',
  checkouts: [repo('web')],
  ...over,
});

describe('The question before a run is deleted', () => {
  let fixture: ComponentFixture<RunDelete>;
  const preview = vi.fn<(input: object) => Promise<Reply>>();
  const remove = vi.fn<(input: object) => Promise<Reply>>();
  const deleted = vi.fn<(run: Run) => void>();
  const stale = vi.fn<() => void>();

  const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
    document.querySelector<T>(selector)!;
  const dialog = () => get<HTMLDialogElement>('#run-delete');
  const button = () => get('[data-delete-run]');
  const text = (selector: string) => get(selector)?.textContent.replace(/\s+/g, ' ').trim();
  const click = (detail = 1) =>
    button().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }));
  const until = (check: () => void) =>
    vi.waitFor(() => {
      fixture.detectChanges();
      check();
    });
  async function ask(over: Partial<Run> = {}) {
    fixture.componentRef.setInput('runs', [run({ id: 'other', title: 'Other' }), run(over)]);
    TestBed.inject(RunRemoval).run.set('r1');
    await until(() => expect(dialog().open).toBe(true));
  }

  beforeEach(() => {
    for (const mock of [preview, remove, deleted, stale]) mock.mockReset();
    preview.mockResolvedValue({ value: [] });
    remove.mockResolvedValue({ value: true });
    window.workspace = { 'run.delete.preview': preview, 'run.delete': remove };
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    fixture = TestBed.createComponent(RunDelete);
    fixture.componentRef.setInput('runs', []);
    fixture.componentInstance.deleted.subscribe(deleted);
    fixture.componentInstance.stale.subscribe(stale);
    document.body.append(fixture.nativeElement);
    fixture.detectChanges();
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
  });

  it.each<[string, Partial<Run>, string]>([
    [
      'a chat with a worktree',
      {},
      '“Fix the login” and its worktree are deleted for good. Commits on the branch stay.',
    ],
    [
      'a run on a ticket, with a repository that has left it',
      { ticket: 'b.7', removed: [repo('api')] },
      'This run and its worktrees are deleted for good. The ticket and commits on the branches stay.',
    ],
    [
      'a chat in an original folder',
      { checkouts: [repo('web', original)] },
      '“Fix the login” is deleted for good. Files in the original folder stay.',
    ],
    [
      'a run in both',
      { ticket: 'b.7', checkouts: [repo('web'), repo('docs', { ...original, base: '' })] },
      'This run and its worktree are deleted for good. The ticket, commits on the branch and files in the original folder stay.',
    ],
    [
      'a run without folders',
      { ticket: 'b.7', checkouts: [] },
      'This run is deleted for good. The ticket stays.',
    ],
    ['a chat without folders', { checkouts: undefined }, '“Fix the login” is deleted for good.'],
  ])('says what goes and what stays: %s', async (_, over, words) => {
    await ask(over);
    expect(text('#run-delete-text')).toBe(words);
    const kind = over.ticket ? 'run' : 'chat';
    expect(text('#run-delete-title')).toBe(`Delete ${kind}?`);
    expect(text('[data-delete-run]')).toBe('Delete ' + kind);
    // Only a worktree can have work that is lost.
    await until(() => expect(button().disabled).toBe(false));
    expect(preview.mock.calls).toEqual(/worktree/.test(words) ? [[{ id: 'r1' }]] : []);
  });

  it('names the memory of a task when its last run goes', async () => {
    const list = vi.fn(async () => ({ value: { entries: [], total: 2, found: 2, closed: false } }));
    window.workspace!['memory.list'] = list;
    const ready = () => until(() => expect(button().disabled).toBe(false));
    await ask({ ticket: 'b.7' });
    await ready();
    expect(text('#run-delete-memory')).toBe('The memory of its task goes too, with 2 entries.');
    get('#run-delete footer button').click();
    await until(() => expect(dialog().open).toBe(false));
    // Another run of the task still begins with it.
    list.mockClear();
    fixture.componentRef.setInput('runs', [run({ id: 'other', ticket: 'b.7' }), run({ ticket: 'b.7' })]);
    TestBed.inject(RunRemoval).run.set('r1');
    await until(() => expect(dialog().open).toBe(true));
    await ready();
    expect([get('#run-delete-memory'), list.mock.calls.length]).toEqual([null, 0]);
  });

  it('deletes at one press, after it has looked for work that is lost', async () => {
    let found!: (reply: Reply) => void;
    preview.mockReturnValue(new Promise((resolve) => (found = resolve)));
    await ask();
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel');
    expect(button().disabled).toBe(true);
    found({
      value: [
        { name: 'web', files: 1 },
        { name: 'api', files: 12 },
        { name: 'docs', files: 2, more: true },
      ],
    });
    await until(() => expect(button().disabled).toBe(false));
    expect(Array.from(document.querySelectorAll('#unsaved-work p'), (p) => p.textContent.trim())).toEqual([
      '1 file in web is not committed and will be lost.',
      '12 files in api are not committed and will be lost.',
      'Work in docs that is on no branch will be lost.',
    ]);
    // The desktop takes the answer only from the press of the button that names the run.
    expect(button().dataset['deleteRun']).toBe('r1');
    click(2);
    expect(remove).not.toHaveBeenCalled();
    click();
    click();
    expect(remove.mock.calls).toEqual([[{ id: 'r1', revision: 4, unsaved: true }]]);
    await until(() => expect(dialog().open).toBe(false));
    expect(deleted.mock.calls.map(([{ id }]) => id)).toEqual(['r1']);
    expect(TestBed.inject(RunRemoval).run()).toBe('');
  });

  it('looks again when there is new work, and deletes it only after it has named it', async () => {
    await ask();
    await until(() => expect(button().disabled).toBe(false));
    expect(get('#unsaved-work')).toBeNull();
    remove.mockResolvedValueOnce({ error: 'STALE' });
    preview.mockResolvedValue({ value: [{ name: 'web', files: 3 }] });
    click();
    expect(remove).toHaveBeenLastCalledWith({ id: 'r1', revision: 4, unsaved: false });
    await until(() => expect(text('[role=alert].gw-field__error')).toMatch(/Check once more/));
    expect(text('#unsaved-work')).toBe('3 files in web are not committed and will be lost.');
    expect(stale).toHaveBeenCalledOnce();
    expect(deleted).not.toHaveBeenCalled();
    click();
    expect(remove).toHaveBeenLastCalledWith({ id: 'r1', revision: 4, unsaved: true });
    await until(() => expect(dialog().open).toBe(false));
  });

  it('stays open after a refusal, and says nothing about a no to the question of the system', async () => {
    await ask({ checkouts: [] });
    await until(() => expect(button().disabled).toBe(false));
    for (const [error, words] of [
      ['CANCELLED', undefined],
      ['BUSY', 'GateRook is still at work here. Try again in a moment.'],
    ] as const) {
      await until(() => expect(button().getAttribute('aria-busy')).toBeNull());
      remove.mockResolvedValueOnce({ error });
      click();
      await until(() => expect(button().getAttribute('aria-busy')).toBeNull());
      expect(text('.gw-field__error')).toBe(words);
      expect(dialog().open).toBe(true);
    }
    expect(deleted).not.toHaveBeenCalled();
  });

  it('deletes nothing while nobody knows what is lost', async () => {
    preview.mockResolvedValue({ error: 'DENIED' });
    await ask();
    await until(() => expect(text('.gw-field__error')).toMatch(/^Access denied/));
    click();
    expect(remove).not.toHaveBeenCalled();
  });
});
