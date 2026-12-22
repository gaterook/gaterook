import type { Type } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FolderSettings, FolderTrustDialog, type KnownFolder } from './folder-trust';
import { workspaceIcons } from './icons';
import { ProjectForm } from './work/project-form';

type Reply = { value: unknown } | { error: string };

const folder = (id: string, over: Partial<KnownFolder> = {}): KnownFolder => ({
  id,
  name: id,
  place: '~/work/' + id,
  projects: [],
  ...over,
});

describe('Trust in a folder', () => {
  let known: Record<string, KnownFolder>;
  let trust: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;
  let pick: ReturnType<typeof vi.fn<() => Promise<Reply>>>;
  let shown: ComponentFixture<unknown>[];

  const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
    document.querySelector<T>(selector)!;
  const render = () => shown.forEach((fixture) => fixture.detectChanges());
  const until = (check: () => void) =>
    vi.waitFor(() => {
      render();
      check();
    });
  const question = () => get<HTMLDialogElement>('#folder-trust');
  const opened = (open = true) => until(() => expect(question().open).toBe(open));
  const option = (words: string) =>
    Array.from(question().querySelectorAll<HTMLButtonElement>('.studio-auth button')).find((b) =>
      b.textContent.includes(words),
    )!;
  const problem = () => question().querySelector('[role=alert]')?.textContent.trim() ?? '';
  const click = (button: HTMLElement, detail = 1) =>
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }));
  function show(component: Type<unknown>, inputs: Record<string, unknown> = {}) {
    const fixture = TestBed.createComponent(component);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    shown.push(fixture);
    // TestBed takes the component before this one off the page.
    document.body.append(...shown.map((f) => f.nativeElement));
    fixture.detectChanges();
  }

  beforeEach(() => {
    known = {
      api: folder('api'),
      web: folder('web', { trusted: true, projects: ['Shop', 'Pay'] }),
    };
    trust = vi.fn(async (input) => {
      const { id, trusted } = input as { id: string; trusted: boolean };
      known[id] = { ...known[id], trusted };
      return { value: true };
    });
    pick = vi.fn(async () => ({ value: { id: 'api', name: 'api' } }));
    window.workspace = {
      'repository.pick': pick,
      'repository.trust': trust,
      'repository.folders': async (input) => {
        const { ids } = input as { ids?: string[] };
        return { value: ids ? ids.map((id) => known[id]) : [known['web']] };
      },
    };
    shown = [];
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
  });

  describe('in the window of a project', () => {
    const project = 'dialog[aria-label="New project"]';
    const rows = () =>
      Array.from(document.querySelectorAll('.studio-repo-row .gw-text-small'), (row) =>
        row.textContent.trim(),
      );
    const settled = () =>
      until(() => expect(get('#repo-choose').getAttribute('aria-disabled')).toBeNull());
    beforeEach(async () => {
      show(FolderTrustDialog);
      show(ProjectForm, { folders: { api: 'api', web: 'web' } });
      await until(() => expect(get<HTMLDialogElement>(project).open).toBe(true));
    });

    it('is asked about once, when the folder is chosen for the first time', async () => {
      get('#repo-choose').click();
      await opened();
      expect(get('#trust-place').textContent).toBe('~/work/api');
      expect(document.activeElement?.textContent.trim()).toBe('Cancel');
      expect(rows()).toEqual([]);
      const yes = option('Trust folder');
      // The desktop takes the answer only from the click on the button that names the folder.
      expect(yes.dataset['trustFolder']).toBe('api');
      click(yes);
      expect(trust.mock.calls).toEqual([[{ id: 'api', trusted: true }]]);
      await opened(false);
      await settled();
      expect(rows()).toEqual(['api']);
      get('[aria-label="Remove api"]').click();
      render();
      get('#repo-choose').click();
      await until(() => expect(rows()).toEqual(['api']));
      expect(question().open).toBe(false);
      expect(trust).toHaveBeenCalledOnce();
    });

    it('can stay limited to where the folder is added', async () => {
      get('#repo-suggestions button[title="api"]').click();
      await opened();
      expect(option('Only where').dataset['trustFolder']).toBeUndefined();
      click(option('Only where'));
      await settled();
      expect(trust.mock.calls).toEqual([[{ id: 'api', trusted: false }]]);
      expect(rows()).toEqual(['api']);
    });

    it('takes no folder from a window that was closed', async () => {
      get('#repo-choose').click();
      await opened();
      click(get('#folder-trust .gw-dialog__footer button'));
      await settled();
      expect([rows(), trust.mock.calls]).toEqual([[], []]);
      expect(get('#repo-error').hidden).toBe(true);
      await until(() => expect(document.activeElement?.id).toBe('repo-choose'));
    });

    it('is asked about for each dropped folder in turn, until the window is closed', async () => {
      const names = ['api', 'ops', 'docs'];
      for (const id of names) known[id] = folder(id);
      window.workspace!['repository.drop'] = async () => ({
        value: names.map((id) => ({ id, name: id })),
      });
      const items = names.map(() => ({ webkitGetAsEntry: () => ({ isDirectory: true }) }));
      const drop = { isTrusted: true, preventDefault: vi.fn(), dataTransfer: { items } };
      (shown[1].componentInstance as ProjectForm)['drop'](drop as unknown as DragEvent);
      await opened();
      expect(get('#trust-place').textContent).toBe('~/work/api');
      click(option('Trust folder'));
      await until(() => expect(get('#trust-place').textContent).toBe('~/work/ops'));
      await opened();
      expect(rows()).toEqual(['api']);
      expect(option('Trust folder').dataset['trustFolder']).toBe('ops');
      question().close();
      await settled();
      expect(question().open).toBe(false);
      expect(rows()).toEqual(['api']);
      expect(trust.mock.calls).toEqual([[{ id: 'api', trusted: true }]]);
    });

    it('says why a folder cannot be trusted and still takes it for the project', async () => {
      get('#repo-choose').click();
      await opened();
      trust.mockResolvedValueOnce({ error: 'DENIED' });
      click(option('Trust folder'));
      await until(() => expect(problem()).toContain('contains private data'));
      expect(question().open).toBe(true);
      click(option('Only where'));
      await settled();
      expect(rows()).toEqual(['api']);
      // Another folder starts without the problem of this one.
      expect(problem()).toBe('');
    });

    it('ends when the window closes before the answer arrives', async () => {
      get('#repo-choose').click();
      await opened();
      let answer!: (reply: Reply) => void;
      trust.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      click(option('Trust folder'));
      question().close();
      await settled();
      answer({ value: true });
      await until(() => expect(trust).toHaveBeenCalledTimes(2));
      expect(trust).toHaveBeenLastCalledWith({ id: 'api', trusted: false });
      expect(rows()).toEqual([]);
    });

    it('takes no answer from the second click of a double click', async () => {
      get('#repo-choose').click();
      await opened();
      click(option('Trust folder'), 2);
      click(option('Only where'), 2);
      render();
      expect(trust).not.toHaveBeenCalled();
      expect(question().open).toBe(true);
    });

    it('is not asked about for a project window that has closed', async () => {
      let found!: (reply: Reply) => void;
      window.workspace!['repository.folders'] = () => new Promise((resolve) => (found = resolve));
      get('#repo-choose').click();
      await until(() => expect(found).toBeDefined());
      get(project + ' .gw-dialog__close').click();
      found({ value: [known['api']] });
      await settled();
      expect(question().open).toBe(false);
      expect(rows()).toEqual([]);
    });
  });

  describe('in Settings', () => {
    const control = (name: string) => get<HTMLInputElement>(`[aria-label="Trust ${name}"]`);
    const list = () =>
      Array.from(
        document.querySelectorAll('#folder-list .studio-web-setting'),
        (row) =>
          row.querySelector('h3')!.textContent.trim() +
          (row.querySelector<HTMLInputElement>('input')?.checked ? ' on' : ' off'),
      );
    const settled = () =>
      until(() => expect(get('#folder-add').getAttribute('aria-disabled')).toBeNull());
    beforeEach(() => show(FolderTrustDialog));

    it('is switched off at once and on only in the window', async () => {
      show(FolderSettings);
      await until(() => expect(list()).toEqual(['web on']));
      const words = get('#folder-web').textContent.replace(/\s+/g, ' ').trim();
      expect(words).toBe('~/work/web · In Shop, Pay');
      control('web').click();
      await until(() => expect(list()).toEqual(['web off']));
      expect(trust.mock.calls).toEqual([[{ id: 'web', trusted: false }]]);
      control('web').focus();
      control('web').click();
      await opened();
      // The switch shows what counts.
      expect(list()).toEqual(['web off']);
      question().close();
      await settled();
      expect(document.activeElement).toBe(control('web'));
      expect(list()).toEqual(['web off']);
      control('web').click();
      await opened();
      click(option('Trust folder'));
      await until(() => expect(list()).toEqual(['web on']));
    });

    it('takes another folder', async () => {
      show(FolderSettings);
      await until(() => expect(list()).toEqual(['web on']));
      get('#folder-add').click();
      await opened();
      click(option('Trust folder'));
      await until(() => expect(list()).toEqual(['api on', 'web on']));
      expect(get('#folder-api').textContent).toContain('Not in a project');
      await settled();
      // It is trusted already, so there is nothing to ask.
      get('#folder-add').click();
      await settled();
      expect([question().open, trust.mock.calls.length]).toEqual([false, 1]);
      pick.mockResolvedValueOnce({ error: 'DENIED' });
      get('#folder-add').click();
      await until(() =>
        expect(get('#trusted-folders [role=alert]')?.textContent).toContain('Could not open'),
      );
      pick.mockResolvedValueOnce({ error: 'CANCELLED' });
      get('#folder-add').click();
      await until(() => expect(get('#trusted-folders [role=alert]')).toBeNull());
    });

    it('shows that a folder is on its way and whether it has branches', async () => {
      known['api'] = folder('api', { plain: true });
      let answer!: (reply: Reply) => void;
      pick.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      show(FolderSettings);
      await until(() => expect(list()).toEqual(['web on']));
      const busy = () => get('#folder-add').getAttribute('aria-busy');
      get('#folder-add').click();
      await until(() => expect(busy()).toBe('true'));
      answer({ value: { id: 'api', name: 'api' } });
      await opened();
      expect(busy()).toBeNull();
      click(option('Only where'));
      await until(() => expect(list()).toEqual(['api off', 'web on']));
      const icons = Array.from(document.querySelectorAll('#folder-list svg'), (svg) =>
        svg.classList.contains('lucide-folder-git-2'),
      );
      expect(icons).toEqual([false, true]);
    });

    it('says when there is no folder yet', async () => {
      window.workspace!['repository.folders'] = async () => ({ value: [] });
      show(FolderSettings);
      await until(() => expect(get('#folder-list').textContent).toContain('No folders yet'));
    });
  });
});
