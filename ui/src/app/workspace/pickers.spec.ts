import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BranchMenu } from './branch-menu';
import { workspaceIcons } from './icons';
import type { Branches, Checkout, Project, Run, Selection } from './model';
import { FolderTrust } from './folder-trust';
import { RunRepos, type SaveRepos } from './run-repos';
import { TaskPicker, issueIn } from './task-picker';
import { issueURL } from './tickets/ticket-name';
import { TicketsStore, type Binding, type Issue } from './tickets/tickets-store';

/** The person has decided about every folder before. */
const decided = async (input: object) => ({
  value: (input as { ids: string[] }).ids.map((id) => ({
    id,
    name: id,
    place: '~/' + id,
    trusted: false,
    projects: [],
  })),
});
beforeEach(() => {
  window.workspace = { 'repository.folders': decided };
  TestBed.configureTestingModule({ providers: [workspaceIcons()] });
});
afterEach(() => {
  TestBed.resetTestingModule();
  document.body.replaceChildren();
  delete window.workspace;
});
function type(field: HTMLInputElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event('input'));
}
function press(target: Element, key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('RunRepos', () => {
  const row = (id: string, over: Partial<Selection> = {}, dirty = false): Selection => ({
    id,
    name: id,
    base: 'main',
    direct: false,
    included: true,
    repo: { branch: 'main', head: 'aaa', heads: {}, branches: ['main', 'develop'], dirty },
    ...over,
  });
  function show(rows: Selection[], inputs: Record<string, unknown> = {}) {
    const fixture = TestBed.createComponent(RunRepos);
    document.body.append(fixture.nativeElement);
    fixture.componentRef.setInput('project', 'Payments');
    fixture.componentRef.setInput('rows', rows);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    const applied = vi.fn<(rows: Selection[]) => void>();
    fixture.componentInstance.applied.subscribe(applied);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
      host.querySelector<T>(selector)!;
    const act = (what: () => void) => {
      what();
      fixture.detectChanges();
    };
    const open = async () => {
      get('.studio-run-picker').click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(get<HTMLDialogElement>('dialog').open).toBe(true);
      });
    };
    const names = () =>
      Array.from(host.querySelectorAll('.studio-repo-name .gw-text-h3'), (n) => n.textContent);
    const offered = () =>
      Array.from(host.querySelectorAll('[data-add-repo]'), (n) => n.textContent!.trim());
    /** Until the window has taken the folder, or said why not. */
    const settled = () =>
      vi.waitFor(() => {
        fixture.detectChanges();
        expect(get('#repo-choose').getAttribute('aria-disabled')).toBeNull();
      });
    const add = async (id: string) => {
      get(`[data-add-repo="${id}"]`).click();
      await settled();
    };
    const component = fixture.componentInstance;
    return { fixture, host, get, act, open, applied, names, offered, settled, add, component };
  }
  const apply = '.gw-dialog__footer .gw-btn--primary';
  const refused = (code: string) => async () => ({ error: code });

  it('sums up where a run works', () => {
    const { get } = show([
      row('api'),
      row('web', { base: 'develop' }),
      row('old', { included: false }),
    ]);
    const text = get('.studio-run-picker').textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('2 repos');
    expect(text).toContain('main');
    expect(text).toContain('+1');
    expect(text).toContain('Worktree');
    expect(get('.studio-run-picker').title).toBe('api · main · Worktree\nweb · develop · Worktree');
  });

  it('changes the run only on Apply', async () => {
    const rows = [row('api'), row('web'), row('old', { included: false })];
    const { get, act, open, applied, names, add } = show(rows);
    await open();
    expect(names()).toEqual(['api', 'web']);
    // The primary repository always takes part.
    expect(get('[data-remove-repo="api"]')).toBeNull();
    act(() => get('[data-remove-repo="web"]').click());
    await add('old');
    expect(names()).toEqual(['api', 'old']);
    act(() => get('.gw-dialog__footer > .gw-btn:not(.gw-btn--primary)').click());
    expect(applied).not.toHaveBeenCalled();
    await open();
    expect(names()).toEqual(['api', 'web']);
    await add('old');
    const direct = get<HTMLInputElement>('[aria-label="Use a worktree for web"]');
    act(() => direct.click());
    expect(get('#repo-policy').textContent).toContain('Direct edits in web.');
    act(() => get(apply).click());
    expect(applied).toHaveBeenCalledOnce();
    expect(applied.mock.calls[0][0].map((r) => [r.id, r.included, r.direct])).toEqual([
      ['api', true, false],
      ['web', true, true],
      ['old', true, false],
    ]);
  });

  it('restores each project branch and keeps direct edits on the checked-out branch', async () => {
    const defaults = {
      folders: ['api', 'web'],
      defaultBranches: { api: 'develop', web: 'gone' },
    };
    const { get, act, open, host, applied } = show([row('api'), row('web')], { defaults });
    await open();
    const shown = () =>
      Array.from(host.querySelectorAll('[data-branch-control]'), (b) => b.textContent.trim());
    act(() => get('#repo-restore').click());
    expect(shown()).toEqual(['develop', 'main']);
    const worktree = get<HTMLInputElement>('[aria-label="Use a worktree for api"]');
    act(() => worktree.click());
    expect(shown()).toEqual(['main']);
    act(() => get(apply).click());
    expect(applied.mock.calls[0][0][0]).toMatchObject({ base: 'main', direct: true });
    expect(defaults.defaultBranches.api).toBe('develop');
  });

  it('keeps a folder with uncommitted changes in its own worktree', async () => {
    const { host, get, act, open, applied } = show([row('api'), row('web', {}, true)]);
    await open();
    const isolated = () =>
      Array.from(host.querySelectorAll<HTMLInputElement>('.gw-switch__input'), (i) => i.checked);
    expect(get<HTMLInputElement>('[aria-label="Use a worktree for web"]').disabled).toBe(true);
    // There is only one switch left to change, so the shortcut for all of them is gone.
    expect(get('#repo-toggle-all')).toBeNull();
    act(() => get<HTMLInputElement>('[aria-label="Use a worktree for api"]').click());
    expect(isolated()).toEqual([false, true]);
    act(() => get(apply).click());
    expect(applied.mock.calls[0][0].map((r) => r.direct)).toEqual([true, false]);
  });

  it('offers one branch for all only when every repository has it', async () => {
    const rows = [row('api'), row('web')];
    const { host, get, act, open } = show(rows);
    await open();
    const pick = (index: number, branch: string) => {
      act(() => host.querySelectorAll<HTMLElement>('[data-branch-control]')[index].click());
      act(() => get(`#pick-source-${index} [data-value="${branch}"]`).click());
    };
    pick(1, 'develop');
    expect(get('#repo-same-branch').textContent).toContain('Use develop for all');
    act(() => get('#repo-same-branch').click());
    const shown = () =>
      Array.from(host.querySelectorAll('[data-branch-control]'), (b) => b.textContent!.trim());
    expect(shown()).toEqual(['develop', 'develop']);
    expect(get('#repo-same-branch')).toBeNull();
    act(() => get('#repo-restore').click());
    expect(shown()).toEqual(['main', 'main']);
    const other = show([
      row('api'),
      row('docs', { repo: { ...rows[0].repo, branches: ['main'] } }),
    ]);
    await other.open();
    other.act(() => other.get('[data-branch-control]').click());
    other.act(() => other.get('#pick-source-0 [data-value="develop"]').click());
    expect(other.get('#repo-same-branch')).toBeNull();
  });

  it('takes other repositories for this run and drops them with Restore defaults', async () => {
    const branches = vi.fn(async (input: object) => ({
      value: {
        ...row('x').repo,
        branch: 'id' in input && input.id === 'tools' ? 'develop' : 'main',
      },
    }));
    window.workspace = {
      'repository.folders': decided,
      'repository.branches': branches,
      'repository.pick': async () => ({ value: { id: 'picked', name: 'infra' } }),
    };
    const rows = [row('api'), row('web', { included: false })];
    const folders = { api: 'api', web: 'web', tools: 'tools', docs: 'docs' };
    const { get, act, open, applied, names, offered, settled, add } = show(rows, { folders });
    await open();
    // The project's own folders come before the ones of other projects.
    expect(offered()).toEqual(['web', 'tools', 'docs']);
    await add('tools');
    get('#repo-choose').click();
    await settled();
    expect(names()).toEqual(['api', 'tools', 'infra']);
    expect(get('#repo-count').textContent).toBe('3');
    expect(branches.mock.calls).toEqual([[{ id: 'tools' }], [{ id: 'picked' }]]);
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('repo-choose'));
    act(() => get('[data-remove-repo="picked"]').click());
    // It stays within reach as long as the window is open.
    expect(offered()).toEqual(['web', 'docs', 'infra']);
    act(() => get(apply).click());
    expect(applied.mock.calls[0][0].map((r) => [r.id, r.base, r.included, !!r.extra])).toEqual([
      ['api', 'main', true, false],
      ['web', 'main', false, false],
      ['tools', 'develop', true, true],
    ]);
    const again = show(applied.mock.calls[0][0], { folders });
    await again.open();
    expect(again.names()).toEqual(['api', 'tools']);
    again.act(() => again.get('#repo-restore').click());
    expect(again.names()).toEqual(['api', 'web']);
    expect(again.offered()).toEqual(['tools', 'docs']);
  });

  it('says why a folder was not added and lets the person close the folder window', async () => {
    const { get, open, names, settled, add } = show([row('api')], { folders: { gone: 'gone' } });
    window.workspace = {
      'repository.folders': decided,
      'repository.pick': async () => ({ value: { id: 'api', name: 'api' } }),
      'repository.branches': refused('DENIED'),
    };
    await open();
    const problem = () => get('#repo-error').textContent!.trim();
    get('#repo-choose').click();
    await settled();
    expect(problem()).toBe('This folder is already included.');
    expect(get('#repo-choose').getAttribute('aria-invalid')).toBe('true');
    await add('gone');
    expect(problem()).toContain('Could not open gone.');
    window.workspace['repository.pick'] = refused('CANCELLED');
    get('#repo-choose').click();
    await settled();
    expect(get('#repo-error').hidden).toBe(true);
    expect(names()).toEqual(['api']);
  });

  it('adds dropped folders and nothing that arrives after the window closed', async () => {
    const files = [new File([], 'one'), new File([], 'two')];
    const event = (folder: boolean, isTrusted = true) => {
      const items = files.map(() => ({ webkitGetAsEntry: () => ({ isDirectory: folder }) }));
      const drop = { isTrusted, preventDefault: vi.fn(), dataTransfer: { items, files } };
      return drop as unknown as DragEvent;
    };
    let answer = (_: unknown) => {};
    // The desktop knows the files of the drop. The page names none.
    const dropped = vi.fn(async (_: object) => ({
      value: files.map(({ name }) => ({ id: name, name })),
    }));
    window.workspace = {
      'repository.folders': decided,
      'repository.drop': dropped,
      'repository.branches': async () => ({ value: row('x').repo }),
    };
    const { get, act, open, names, settled, component } = show([row('api')]);
    await open();
    act(() => component['drop'](event(true, false)));
    expect(dropped).not.toHaveBeenCalled();
    act(() => component['drop'](event(false)));
    expect(get('#repo-error').textContent).toContain('Drop folders only.');
    component['drop'](event(true));
    // Only while it handles the drop can the page ask for the folders.
    expect(dropped.mock.calls).toEqual([[{}]]);
    await settled();
    expect(names()).toEqual(['api', 'one', 'two']);
    window.workspace['repository.branches'] = () =>
      new Promise((resolve) => (answer = () => resolve({ value: row('x').repo })));
    act(() => get('[data-remove-repo="two"]').click());
    act(() => get('[data-add-repo="two"]').click());
    expect(get<HTMLButtonElement>(apply).disabled).toBe(true);
    act(() => get('.gw-dialog__close').click());
    await open();
    answer(undefined);
    await new Promise((resolve) => setTimeout(resolve));
    act(() => {});
    expect(names()).toEqual(['api']);
  });

  it('stops at the number of repositories that a run can hold', async () => {
    const rows = Array.from({ length: 16 }, (_, i) => row('r' + i));
    const { get, open, names, add } = show(rows, { folders: { more: 'more' } });
    await open();
    await add('more');
    expect(get('#repo-error').textContent).toContain('up to 16 repositories');
    expect(names()).toHaveLength(16);
  });

  it('leaves out a folder that is still being read when the person restores the defaults', async () => {
    let answer = (_: unknown) => {};
    window.workspace = {
      'repository.folders': decided,
      'repository.branches': () =>
        new Promise((resolve) => (answer = () => resolve({ value: row('x').repo }))),
    };
    const { get, act, open, names } = show([row('api')], { folders: { docs: 'docs' } });
    await open();
    act(() => get('[data-add-repo="docs"]').click());
    act(() => get('#repo-restore').click());
    expect(get('#repo-choose').getAttribute('aria-disabled')).toBeNull();
    answer(undefined);
    await new Promise((resolve) => setTimeout(resolve));
    act(() => {});
    expect(names()).toEqual(['api']);
  });

  describe('with a folder that has no branches', () => {
    const plain = (id: string, why = 'none', over: Partial<Selection> = {}) =>
      row(id, {
        base: '',
        direct: true,
        repo: { branch: '', head: '', heads: {}, branches: [], dirty: false, plain: why },
        ...over,
      });
    const summary = (get: (selector: string) => HTMLElement) =>
      get('.studio-run-picker').textContent!.replace(/\s+/g, ' ').trim();

    it('uses it as it is', async () => {
      const { host, get, act, open, applied } = show([row('api'), plain('notes'), row('web')]);
      expect(summary(get)).toContain('3 folders');
      expect(summary(get)).toContain('main');
      expect(get('.studio-run-picker .gw-counter')).toBeNull();
      expect(get('.studio-run-picker').title).toContain('notes · No branch · Local');
      await open();
      const line = host.querySelectorAll('#repo-list > li')[1];
      expect(line.textContent).toContain('No Git');
      expect(line.querySelector('[data-branch-control]')).toBeNull();
      const worktree = get<HTMLInputElement>('[aria-label="Use a worktree for notes"]');
      expect([worktree.checked, worktree.disabled]).toEqual([false, true]);
      expect(get('#repo-policy').textContent).toContain('The agent edits notes directly.');
      act(() => get('#repo-toggle-all').click());
      expect(get('#repo-policy').textContent).toContain('Direct edits in api, web.');
      act(() => get('#repo-toggle-all').click());
      act(() => get('#repo-restore').click());
      act(() => get(apply).click());
      expect(applied.mock.calls[0][0].map((r) => [r.id, r.base, r.direct])).toEqual([
        ['api', 'main', false],
        ['notes', '', true],
        ['web', 'main', false],
      ]);
    });

    it('takes one for this run and needs no branch at all', async () => {
      window.workspace = {
        'repository.folders': decided,
        'repository.pick': async () => ({ value: { id: 'drafts', name: 'drafts', plain: true } }),
        'repository.branches': async () => ({ value: plain('x').repo }),
      };
      const { get, act, open, applied, names, settled } = show([plain('notes')]);
      expect(summary(get)).toContain('1 folder');
      expect(get('.studio-run-picker .lucide-git-branch')).toBeNull();
      await open();
      get('#repo-choose').click();
      await settled();
      expect(names()).toEqual(['notes', 'drafts']);
      expect(get('#repo-same-branch')).toBeNull();
      act(() => get(apply).click());
      expect(applied.mock.calls[0][0].map((r) => [r.id, r.base, r.direct])).toEqual([
        ['notes', '', true],
        ['drafts', '', true],
      ]);
    });

    it('uses its branches once Git is there', async () => {
      const install = vi.fn(async (_input: object) => ({ value: true }));
      const branches = vi.fn(async (_input: object) => ({ value: row('x').repo }));
      window.workspace = { 'program.install': install, 'repository.branches': branches };
      const { host, get, act, open, applied } = show([row('api'), plain('web', 'missing')]);
      await open();
      const line = () => host.querySelectorAll('#repo-list > li')[1];
      expect(line().textContent).toContain('Git not installed');
      line().querySelector<HTMLButtonElement>('gw-remedy button')!.click();
      await vi.waitFor(() => {
        act(() => {});
        expect(line().querySelector('[data-branch-control]')?.textContent?.trim()).toBe('main');
      });
      expect(install).toHaveBeenCalledExactlyOnceWith({ id: 'git' });
      expect(branches).toHaveBeenCalledExactlyOnceWith({ id: 'web' });
      act(() => get(apply).click());
      expect(applied.mock.calls[0][0].map((r) => [r.id, r.base, r.direct])).toEqual([
        ['api', 'main', false],
        ['web', 'main', false],
      ]);
    });

    it('says so for a started run', async () => {
      const api = { id: 'api', name: 'api', base: 'main', branch: 'update/r1' };
      const notes = { id: 'notes', name: 'notes', base: '', branch: '', direct: true };
      const checkouts = [
        { ...notes, merged: false },
        { ...api, direct: false, merged: false },
      ];
      const { host, get, open } = show([], {
        run: { id: 'r1', status: 'In review', revision: 1, checkouts } as Run,
      });
      expect(summary(get)).toContain('2 folders');
      expect(summary(get)).toContain('update/r1');
      await open();
      expect(host.querySelector('#repo-list > li')?.textContent).toContain('No branch');
      expect(get('#repo-policy').textContent).toContain('The agent edits notes directly.');
    });
  });

  describe('of a started run', () => {
    const checkout = (id: string, over: Partial<Checkout> = {}): Checkout => ({
      ...{ id, name: id, base: 'main', branch: 'update/r1', direct: false, merged: false },
      ...over,
    });
    const started = (over: Partial<Run> = {}) =>
      ({
        ...{ id: 'r1', title: 'PAY-1 · Refunds', status: 'In review', revision: 4 },
        checkouts: [checkout('api'), checkout('web')],
        ...over,
      }) as Run;
    const heads = { main: 'aaa', develop: 'ddd', release: 'rrr' };
    const problem = (code: string) => Object.assign(new Error('Unavailable.'), { code });
    /** The project has `api` and `docs`. The run took `web` as well. */
    function showRun(over: Partial<Run> = {}, defaults = ['api', 'docs']) {
      const save = vi.fn<SaveRepos>(async () => {});
      const report = vi.fn<(problem: string) => void>();
      type Answer = { value: Branches } | { error: string };
      const branches = vi.fn(async (_: object): Promise<Answer> => ({
        value: { ...row('x').repo, heads },
      }));
      window.workspace = { 'repository.folders': decided, 'repository.branches': branches };
      const names = ['api', 'web', 'docs', 'tools'];
      const view = show([], {
        ...{ run: started(over), defaults: { folders: defaults }, save, report },
        folders: Object.fromEntries(names.map((id) => [id, id])),
      });
      /** Applies the change, and answers it when the test says so. */
      const applying = () => {
        let done = () => {};
        let fail = (_: string) => {};
        const answer = new Promise<void>((resolve, reject) => {
          done = resolve;
          fail = (code) => reject(problem(code));
        });
        save.mockReturnValueOnce(answer);
        view.act(() => view.get(apply).click());
        return { done, fail };
      };
      const busy = () => view.get(apply).getAttribute('aria-busy') === 'true';
      const shown = () => view.get<HTMLDialogElement>('dialog').open;
      const switches = () =>
        Array.from(view.host.querySelectorAll<HTMLInputElement>('.gw-switch__input'), (i) => [
          i.checked,
          i.disabled,
        ]);
      const note = () => view.get('#repo-note').textContent!.trim();
      return { ...view, save, report, branches, applying, busy, shown, switches, note };
    }

    it('takes other repositories and leaves the ones that it has as they are', async () => {
      const run = showRun({ removed: [checkout('infra')] });
      const { host, get, act, open, names, offered, add, save } = run;
      expect(get('.studio-run-picker').textContent).toContain('update/r1');
      await open();
      expect(get('.gw-dialog__description').textContent).toContain('are fixed for this run');
      expect(names()).toEqual(['api', 'web']);
      expect(run.switches()).toEqual([
        [true, true],
        [true, true],
      ]);
      expect(host.querySelector('[data-branch-control], #repo-toggle-all')).toBeNull();
      expect(get('[data-remove-repo="api"]')).toBeNull();
      expect(offered()).toEqual(['docs', 'tools', 'infra']);
      // A repository that the run has says all of this by itself.
      expect(run.branches).not.toHaveBeenCalled();
      expect(run.note()).toContain('Your files stay unchanged.');
      act(() => get('[data-remove-repo="web"]').click());
      expect(run.note()).toContain('Removed repositories keep their branch and changes.');
      // The project's folders come first, and the ones of this run alone last.
      expect(offered()).toEqual(['docs', 'web', 'tools', 'infra']);
      await add('docs');
      expect(names()).toEqual(['api', 'docs']);
      act(() => host.querySelector<HTMLElement>('[data-branch-control]')!.click());
      act(() => get('#pick-source-1 [data-value="develop"]').click());
      const { done } = run.applying();
      expect(run.busy()).toBe(true);
      act(() => get(apply).click());
      done();
      await vi.waitFor(() => expect(run.shown()).toBe(false));
      expect(save).toHaveBeenCalledExactlyOnceWith(started({ removed: [checkout('infra')] }), [
        { id: 'api', base: 'main', head: '', direct: false },
        { id: 'docs', base: 'develop', head: 'ddd', direct: false },
      ]);
      expect(run.report).not.toHaveBeenCalled();
    });

    it('asks for nothing when it has the same repositories again', async () => {
      const { get, act, open, add, branches, save, note, shown } = showRun();
      await open();
      act(() => get('[data-remove-repo="web"]').click());
      await add('web');
      expect(note()).toContain('Your files stay unchanged.');
      act(() => get(apply).click());
      expect(shown()).toBe(false);
      expect(branches).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    });

    it('applies project branches only to repositories new to the run', async () => {
      const { fixture, get, act, open, settled, save } = showRun();
      fixture.componentRef.setInput('defaults', {
        folders: ['api', 'docs'],
        defaultBranches: { api: 'develop', docs: 'develop' },
      });
      await open();
      act(() => get('#repo-restore').click());
      await settled();
      act(() => get(apply).click());
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(save.mock.calls[0][1]).toMatchObject([
        { id: 'api', base: 'main' },
        { id: 'docs', base: 'develop', head: 'ddd' },
      ]);
    });

    it('brings a repository back as it was', async () => {
      const removed = [checkout('docs', { base: 'release', branch: 'release', direct: true })];
      const { host, get, act, open, names, settled, save, switches, shown } = showRun({ removed });
      await open();
      get('#repo-restore').focus();
      act(() => get('#repo-restore').click());
      await settled();
      // The project does not have the other repository.
      expect(names()).toEqual(['api', 'docs']);
      await new Promise((resolve) => setTimeout(resolve));
      expect(document.activeElement?.id).toBe('repo-restore');
      expect(switches()).toEqual([
        [true, true],
        [false, true],
      ]);
      expect(host.querySelector('[data-branch-control]')).toBeNull();
      expect(get('#repo-policy').textContent).toContain('Direct edits in docs.');
      act(() => get(apply).click());
      await vi.waitFor(() => expect(shown()).toBe(false));
      expect(save.mock.calls[0][1]).toMatchObject([
        { id: 'api' },
        { id: 'docs', base: 'release', head: 'rrr', direct: true },
      ]);
    });

    it('restores the other folders when one does not open', async () => {
      const { get, act, open, names, settled, branches } = showRun({}, ['api', 'docs', 'web', 'x']);
      branches.mockResolvedValueOnce({ error: 'DENIED' });
      branches.mockResolvedValueOnce({ error: 'BUSY' });
      await open();
      act(() => get('#repo-restore').click());
      await settled();
      expect(names()).toEqual(['api', 'web']);
      expect(get('#repo-error').textContent).toContain('Could not open docs.');
    });

    it('asks about a folder that the person chooses for the first time, and not about the project', async () => {
      const { act, get, names, open, settled, save } = showRun({}, ['api', 'docs']);
      const lookups = vi.fn(async (input: object) => ({
        value: (input as { ids: string[] }).ids.map((id) => ({
          id,
          name: id,
          place: '~/' + id,
          projects: [],
        })),
      }));
      window.workspace!['repository.folders'] = lookups;
      const trust = TestBed.inject(FolderTrust);
      await open();
      act(() => get('[data-add-repo="tools"]').click());
      await vi.waitFor(() => expect(trust.question()?.id).toBe('tools'));
      // Closing the question takes the folder nowhere.
      act(() => trust.end());
      await settled();
      expect(names()).toEqual(['api', 'web']);
      expect(get('#repo-error').hidden).toBe(true);
      act(() => get('[data-add-repo="tools"]').click());
      await vi.waitFor(() => expect(trust.question()?.id).toBe('tools'));
      act(() => trust.end(false));
      await settled();
      expect(names()).toEqual(['api', 'web', 'tools']);
      // The folders of the project come back without a question.
      lookups.mockClear();
      act(() => get('#repo-restore').click());
      await settled();
      expect(names()).toEqual(['api', 'docs']);
      expect(lookups).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    });

    it('waits until the agent has finished', async () => {
      const { fixture, get, act, open, add, note } = showRun({ status: 'Running' });
      await open();
      await add('docs');
      expect(note()).toContain('when it has finished');
      expect(get<HTMLButtonElement>(apply).disabled).toBe(true);
      act(() => fixture.componentRef.setInput('run', started()));
      expect(note()).toContain('starts a new session and reads this conversation');
      expect(get<HTMLButtonElement>(apply).disabled).toBe(false);
    });

    it.each([
      ['STALE', /^Could not add infra, docs\. Something has changed .* apply again\.$/],
      ['BUSY', /^Could not add infra, docs\. Something else is working/],
      ['DENIED', /^Could not add infra, docs\. Each folder has to be apart from the others/],
      ['WORKTREE_CHANGED', /^Could not add infra\. The worktree is on another branch/],
      ['OUTCOME_UNKNOWN', /^This took too long\. Check the repositories of the run/],
      ['UNAVAILABLE', /^Could not add infra, docs\. Unavailable\.$/],
    ])('says why it kept its repositories: %s', async (code, reason) => {
      const run = showRun({ removed: [checkout('infra')] });
      const { get, act, open, add, branches, save, applying, busy, shown } = run;
      await open();
      await add('infra');
      await add('docs');
      branches.mockResolvedValue({
        value: { ...row('x').repo, heads: { ...heads, main: 'bbb' } },
      });
      applying().fail(code);
      await vi.waitFor(() => {
        act(() => {});
        expect(get('#repo-error').textContent!.trim()).toMatch(reason);
        expect(busy()).toBe(false);
      });
      expect(shown()).toBe(true);
      expect(run.report).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.activeElement?.id).toBe('repo-choose'));
      act(() => get(apply).click());
      await vi.waitFor(() => expect(shown()).toBe(false));
      // Only what has changed is read again.
      const head = code === 'STALE' ? 'bbb' : 'aaa';
      const joined = [
        { id: 'infra', head },
        { id: 'docs', head },
      ];
      expect(save.mock.calls[1][1]).toMatchObject([{ id: 'api' }, { id: 'web' }, ...joined]);
      expect(branches).toHaveBeenCalledTimes(code === 'STALE' ? 4 : 2);
    });

    it('says what an original folder needs, and stays quiet after a no', async () => {
      const { get, act, open, add, applying, busy, shown } = showRun();
      await open();
      await add('docs');
      act(() => get('[aria-label="Use a worktree for docs"]').click());
      applying().fail('CANCELLED');
      const answered = () =>
        vi.waitFor(() => {
          act(() => {});
          expect(busy()).toBe(false);
        });
      await answered();
      expect(shown()).toBe(true);
      expect(get('#repo-error').hidden).toBe(true);
      applying().fail('STALE');
      await answered();
      expect(get('#repo-error').textContent).toContain('without uncommitted changes');
    });

    it('keeps a change in the window that is opened again before the answer', async () => {
      const { fixture, get, act, open, add, names, applying, busy, shown } = showRun();
      const close = () => act(() => get('.gw-dialog__close').click());
      await open();
      await add('docs');
      const first = applying();
      close();
      await open();
      expect(names()).toEqual(['api', 'web', 'docs']);
      expect(busy()).toBe(true);
      first.fail('BUSY');
      await vi.waitFor(() => {
        act(() => {});
        expect(get('#repo-error').textContent).toContain('Something else is working');
      });
      expect(shown()).toBe(true);
      const second = applying();
      close();
      // The window of another run does not wait for this one.
      act(() => fixture.componentRef.setInput('run', started({ id: 'r2' })));
      await open();
      expect(names()).toEqual(['api', 'web']);
      expect(busy()).toBe(false);
      second.done();
      await new Promise((resolve) => setTimeout(resolve));
      expect(shown()).toBe(true);
    });

    it.each(['closed the window', 'left the page'])(
      'tells the page about a failure after the person %s',
      async (where) => {
        const { fixture, get, act, open, add, applying, report } = showRun();
        await open();
        await add('docs');
        const { fail } = applying();
        if (where === 'left the page') fixture.destroy();
        else act(() => get('.gw-dialog__close').click());
        fail('BUSY');
        await vi.waitFor(() =>
          expect(report).toHaveBeenCalledExactlyOnceWith(
            expect.stringMatching(/^PAY-1 · Refunds: Could not add docs\. Something else is/),
          ),
        );
      },
    );
  });
});

describe('BranchMenu', () => {
  it('finds a branch by any words of its name and picks it from the keyboard', () => {
    const fixture = TestBed.createComponent(BranchMenu);
    document.body.append(fixture.nativeElement);
    const branches = ['main', 'develop', 'update/pay-318-refund', 'update/pay-311-retry'];
    for (const [name, value] of Object.entries({
      index: 0,
      repository: 'api',
      branches,
      value: 'develop',
    }))
      fixture.componentRef.setInput(name, value);
    const picked = vi.fn();
    fixture.componentInstance.picked.subscribe(picked);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const field = host.querySelector('input')!;
    const cursor = () => host.querySelector('[data-cursor]')?.getAttribute('data-value');
    const key = (name: string) => {
      const handled = press(field, name);
      fixture.detectChanges();
      return handled;
    };
    host.querySelector('button')!.click();
    fixture.detectChanges();
    // It starts at the current branch.
    expect(cursor()).toBe('develop');
    expect(field.getAttribute('aria-activedescendant')).toBe('source-0-1');
    key('ArrowUp');
    key('ArrowUp');
    expect(cursor()).toBe('update/pay-311-retry');
    key('ArrowDown');
    expect(cursor()).toBe('main');
    type(field, 'PAY refund');
    fixture.detectChanges();
    expect(host.querySelectorAll('[role="option"]')).toHaveLength(1);
    expect(key('Enter')).toBe(true);
    expect(picked).toHaveBeenCalledExactlyOnceWith('update/pay-318-refund');
    expect(key('a')).toBe(false);
    type(field, 'nothing like this');
    fixture.detectChanges();
    expect(host.querySelector<HTMLElement>('.gw-menu__note')?.hidden).toBe(false);
    key('Enter');
    expect(picked).toHaveBeenCalledOnce();
  });
});

describe('TaskPicker', () => {
  const bindings: Binding[] = [
    { id: 'j', provider: 'jira', host: 'example.atlassian.net', scopes: ['PAY', 'WEB'] },
    { id: 'g', provider: 'github', host: 'github.com', scopes: ['acme/web'] },
  ].map((b) => ({ ...b, account: 'demo', checked: '', pending: false }) as Binding);
  const issue = (key: string, over: Partial<Issue> = {}): Issue => ({
    id: 'j.' + key,
    source: 'jira',
    scope: key.split('-')[0],
    key,
    title: 'Task ' + key,
    status: 'To do',
    type: 'Task',
    phase: 'todo',
    revision: '1',
    ...over,
  });
  const issues = [
    issue('WEB-1'),
    issue('PAY-9', { phase: 'done', status: 'Done' }),
    issue('PAY-2', { phase: 'active', status: 'In progress' }),
    issue('PAY-1', { title: 'Retry failed refunds' }),
  ];
  const remote = issue('web#7', { id: 'g.web#7', source: 'github', scope: 'acme/web' });
  const project = { id: 'p', name: 'Payments', folders: [], sources: ['jira:PAY'] };
  const projects = [
    { ...project, assignee: '', status: '', keyword: '', memory: '', revision: 1 },
  ] satisfies Project[];

  async function show(inputs: Record<string, unknown> = {}) {
    window.workspace = {
      ...window.workspace,
      'integration.status': async () => ({ value: bindings }),
      'issue.list': async (input) => ({
        value: {
          issues: 'id' in input && input.id === 'j' ? issues : [remote],
          partial: false,
        },
      }),
    };
    await TestBed.inject(TicketsStore).refresh();
    const fixture = TestBed.createComponent(TaskPicker);
    document.body.append(fixture.nativeElement);
    fixture.componentRef.setInput('projects', projects);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    const picked = vi.fn<(issue: Issue) => void>();
    fixture.componentInstance.picked.subscribe(picked);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const field = host.querySelector('input')!;
    const keys = () =>
      Array.from(host.querySelectorAll('#matches button'), (b) =>
        b.querySelector('.gw-menu__hint')!.textContent!.split(' · ')[0].trim(),
      );
    const search = (value: string) => {
      type(field, value);
      fixture.detectChanges();
    };
    return { fixture, host, field, keys, search, picked };
  }

  it('starts with the open tasks of the project and finds one by its words or its address', async () => {
    const { host, field, keys, search, picked } = await show({ project: 'p', value: 'j.PAY-2' });
    expect(keys()).toEqual(['PAY-1', 'PAY-2', 'WEB-1', 'web#7', 'PAY-9']);
    expect(host.querySelector('[aria-current="true"]')?.textContent).toContain('PAY-2');
    expect(host.querySelector('#match-count')?.textContent).toBe('5 tasks');
    search('https://example.atlassian.net/browse/PAY-1');
    expect(keys()).toEqual(['PAY-1']);
    search('https://github.com/acme/web/issues/7');
    expect(keys()).toEqual(['web#7']);
    search('refunds retry');
    expect(host.querySelector('#match-count')?.textContent).toBe('1 task');
    press(field, 'Enter');
    expect(picked.mock.calls.map(([i]) => i.key)).toEqual(['PAY-1']);
    // Enter does not guess between several tasks.
    search('pay');
    press(field, 'Enter');
    expect(picked).toHaveBeenCalledOnce();
    search('nothing');
    expect(host.querySelector('#matches')?.textContent).toContain('No matching tasks');
  });

  it('starts with the task that the message names', async () => {
    const { field, keys } = await show({ text: 'Why is pay-2 slow?' });
    expect([field.value, keys()]).toEqual(['PAY-2', ['PAY-2']]);
    const all = [...issues, remote];
    const named = (text: string) => issueIn(text, all, bindings)?.key;
    expect(named('See\nhttps://github.com/acme/web/issues/7 first')).toBe('web#7');
    expect(named('https://example.atlassian.net/browse/PAY-9')).toBe('PAY-9');
    // Part of a word, or an address on another host, names nothing.
    for (const text of ['', 'pay', 'XPAY-2', 'PAY-22', 'https://example.com/browse/PAY-9'])
      expect(named(text)).toBeUndefined();
  });

  it('finds a task that no list has by the key in the message, and takes it before the others', async () => {
    let answer!: (reply: object) => void;
    const far = issue('PAY-20', { id: 'j.1.20.20', phase: 'done' });
    window.workspace = {
      'issue.resolve': () => new Promise((done) => (answer = done)),
      'issue.get': async () => ({ value: far }),
    };
    const { fixture, host, field, keys, search, picked } = await show({
      text: 'Compare with PAY-20',
    });
    const matches = () => host.querySelector('#matches')!.textContent.replace(/\s+/g, ' ').trim();
    expect([field.value, matches()]).toEqual(['PAY-20', 'PAY-20Looking in Jira…']);
    press(field, 'Enter');
    answer({ value: { id: far.id } });
    await vi.waitFor(() => expect(picked).toHaveBeenCalledExactlyOnceWith(far));
    // It is before tasks that only have the same beginning, and Enter takes it.
    search('PAY-2');
    expect(keys()).toEqual(['PAY-2']);
    press(field, 'Enter');
    expect(picked).toHaveBeenCalledTimes(2);
    search('https://example.atlassian.net/browse/PAY-3');
    await vi.waitFor(() => expect(answer).toBeTruthy());
    press(field, 'Enter');
    answer({ error: 'AUTH_REQUIRED' });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(matches()).toBe('PAY-3Reconnect this account in Settings.');
    });
    press(field, 'Enter');
    // The window can be closed by the time the answer comes.
    fixture.destroy();
    answer({ value: { id: far.id } });
    await new Promise((done) => setTimeout(done));
    expect(picked).toHaveBeenCalledTimes(2);
  });

  it('moves from the search into the list and back', async () => {
    const { host, field } = await show();
    const rows = Array.from(host.querySelectorAll<HTMLElement>('#matches button'));
    field.focus();
    press(field, 'ArrowDown');
    expect(document.activeElement).toBe(rows[0]);
    press(rows[0], 'ArrowDown');
    expect(document.activeElement).toBe(rows[1]);
    for (let i = 0; i < 9; i++) press(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(rows.at(-1));
    press(rows[0], 'ArrowUp');
    expect(document.activeElement).toBe(field);
  });

  it('holds "Load more" while the tracker limits requests, and says until when', async () => {
    const { fixture, host, keys } = await show();
    const store = TestBed.inject(TicketsStore);
    let limited: { limited?: string } = {};
    const list = vi.fn(async (input: object) => {
      if (!('cursor' in input))
        return {
          value: { issues, partial: false, next: 'id' in input && input.id === 'j' && 'n' },
        };
      limited = { limited: new Date(Date.now() + 60_000).toISOString() };
      return { error: 'RATE_LIMITED' };
    });
    window.workspace!['issue.list'] = list;
    window.workspace!['integration.status'] = async () => ({
      value: bindings.slice(0, 1).map((b) => ({ ...b, method: 'signin', ...limited })),
    });
    await store.refresh();
    fixture.detectChanges();
    const more = () =>
      Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent.includes('Load more from Jira'),
      )!;
    const before = keys();
    expect(host.querySelector('gw-source-notes')!.textContent).toBe('');
    more().click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(more().title).toContain('Jira limits requests until');
    });
    expect(more().disabled).toBe(true);
    const note = host.querySelector('gw-source-notes [role="status"]')!;
    expect(note.textContent).toContain('The list then updates by itself.');
    // Neither a button that would fail nor a link that would leave the window with its choice.
    expect(note.querySelector('a, button')).toBeNull();
    expect(keys()).toEqual(before);
    list.mockResolvedValue({
      value: { issues: [issue('PAY-3', { revision: '2026-01-02' })], partial: false, next: false },
    });
    limited = {};
    store.changed();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(more().disabled).toBe(false);
    });
    expect(keys()).toEqual(
      [...before, 'PAY-3'].sort((a, b) => before.indexOf(a) - before.indexOf(b)),
    );
    expect(host.querySelector('gw-source-notes')!.textContent).toBe('');
  });

  it('limits the list to one tracker', async () => {
    const { fixture, host, keys } = await show();
    host.querySelector<HTMLInputElement>('input[value="github"]')!.click();
    fixture.detectChanges();
    expect(keys()).toEqual(['web#7']);
    expect(issueURL(remote, bindings)).toBe('https://github.com/acme/web/issues/7');
    expect(issueURL(issues[0], [])).toBe('');
    // The same key can exist on two Jira sites. The address belongs to the site of the task's account.
    const second = { ...bindings[0], id: 'j2', host: 'second.atlassian.net' };
    const twin = { ...issues[0], id: 'j2.1.1.1' };
    const both = [...bindings, second];
    expect(issueURL(twin, both)).toBe('https://second.atlassian.net/browse/' + twin.key);
    expect(issueIn(issueURL(twin, both), [issues[0], twin], both)).toBe(twin);
  });
});
