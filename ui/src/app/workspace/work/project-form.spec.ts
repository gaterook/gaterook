import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import type { Project } from '../model';
import { TicketsStore, type Binding } from '../tickets/tickets-store';
import { ProjectForm } from './project-form';

type Reply = { value: unknown } | { error: string };

const project: Project = {
  id: 'pay',
  name: 'Payments',
  folders: ['f-pay', 'f-web'],
  sources: ['jira:PAY', 'github:acme/payments', 'github:acme/web'],
  assignee: 'You',
  status: '',
  keyword: '',
  memory: '',
  revision: 3,
};
const folders = { 'f-pay': 'payments', 'f-web': 'web', 'f-api': 'api' };
const origins: Record<string, string> = { 'f-pay': 'acme/payments', 'f-web': 'acme/web' };
const github: Binding = {
  id: 'g',
  provider: 'github',
  host: 'github.com',
  account: 'sam',
  scopes: ['acme/payments', 'acme/web', 'acme/other'],
  checked: '',
  pending: false,
};

describe('Project form', () => {
  let fixture: ComponentFixture<ProjectForm>;
  let host: HTMLElement;
  let save: ReturnType<typeof vi.fn<(input: Project) => Promise<Reply>>>;
  let pick: ReturnType<typeof vi.fn<() => Promise<Reply>>>;
  const saved = vi.fn<(project: Project) => void>();
  const dismiss = vi.fn<() => void>();

  const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
    host.querySelector<T>(selector)!;
  const confirm = () => get('.gw-btn--primary');
  const branch = (name: string) => get(`[aria-label^="Default branch for ${name}:"]`);
  const chooseBranch = async (name: string, value: string) => {
    await press(branch(name));
    await press(get(`[aria-label="Default branch for ${name}"] [data-value="${value}"]`));
  };
  const name = () => get<HTMLInputElement>('#project-name');
  const rows = () =>
    Array.from(host.querySelectorAll('.studio-repo-row'), (row) =>
      row.querySelector('.gw-text-small')!.textContent.trim(),
    );
  const settled = async () => {
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(get('#repo-choose').getAttribute('aria-disabled')).toBeNull();
    });
  };
  const press = async (button: HTMLElement) => {
    button.click();
    await settled();
  };
  const type = (value: string) => {
    name().value = value;
    name().dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };
  async function show(inputs: Record<string, unknown> = {}) {
    fixture = TestBed.createComponent(ProjectForm);
    host = document.body;
    document.body.append(fixture.nativeElement);
    fixture.componentRef.setInput('folders', folders);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.componentInstance.saved.subscribe(saved);
    fixture.componentInstance.dismiss.subscribe(dismiss);
    fixture.detectChanges();
    await vi.waitFor(() => expect(get<HTMLDialogElement>('dialog').open).toBe(true));
  }

  beforeEach(() => {
    save = vi.fn(async (input) => ({ value: { ...input, id: input.id || 'new', revision: 4 } }));
    pick = vi.fn(async () => ({ value: { id: 'f-api', name: 'api' } }));
    window.workspace = {
      'project.save': save as (input: object) => Promise<Reply>,
      'repository.pick': pick,
      'repository.branches': async (input: object) => {
        const { id } = input as { id: string };
        if (id === 'f-notes' || id === 'f-api') return { value: { plain: 'none', branches: [] } };
        const branches = ['main', id === 'f-pay' ? 'release/2' : 'develop'];
        return { value: { branch: 'main', branches } };
      },
      // The person has decided about every folder before.
      'repository.folders': async (input: object) => ({
        value: (input as { ids: string[] }).ids.map((id) => ({
          id,
          name: id,
          place: '~/' + id,
          trusted: true,
          projects: [],
        })),
      }),
      'repository.origins': async (input: object) => ({
        value: Object.fromEntries(
          (input as { ids: string[] }).ids.flatMap((id) =>
            origins[id] ? [[id, origins[id]]] : [],
          ),
        ),
      }),
    };
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    TestBed.inject(TicketsStore).bindings.set([github]);
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
    saved.mockClear();
    dismiss.mockClear();
  });

  it('deletes a project once the person has confirmed it', async () => {
    const remove = vi.fn(async (_input: object): Promise<Reply> => ({ error: 'STALE' }));
    window.workspace!['project.delete'] = remove;
    const deleted = vi.fn();
    await show({ project, projects: [project] });
    fixture.componentInstance.deleted.subscribe(deleted);
    const click = async (selector: string, check: () => void) => {
      get(selector).click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        check();
      });
    };
    await click('#project-delete', () => expect(document.activeElement).toBe(get('#project-keep')));
    expect(get('.gw-dialog__title').textContent).toBe('Delete project?');
    expect(host.textContent).toContain('The tasks and chats of Payments stay here');
    expect(host.textContent).not.toContain('Its memory');
    fixture.componentRef.setInput('known', 6);
    fixture.detectChanges();
    expect(host.textContent!.replace(/\s+/g, ' ')).toContain('Its memory goes for good, with 6 entries.');
    await click('#project-keep', () => expect(document.activeElement).toBe(get('#project-delete')));
    expect(name().value).toBe('Payments');
    await click('#project-delete', () => expect(get('#project-gone')).not.toBeNull());
    await click('#project-gone', () =>
      expect(host.textContent).toContain('has just changed. Try again.'),
    );
    expect(deleted).not.toHaveBeenCalled();
    remove.mockResolvedValueOnce({ value: true });
    await click('#project-gone', () => expect(deleted).toHaveBeenCalledExactlyOnceWith(project));
    expect(remove).toHaveBeenLastCalledWith({ id: 'pay', revision: 3 });
    expect(get<HTMLDialogElement>('dialog').open).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });
  it('creates a project from its folders and suggests their GitHub issues', async () => {
    await show({ projects: [project] });
    expect(get<HTMLDialogElement>('dialog').getAttribute('aria-label')).toBe('New project');
    expect(get('#project-delete')).toBeNull();
    expect(confirm().disabled).toBe(true);
    await press(get('#repo-suggestions button[title="payments"]'));
    // Another project has the name of this folder.
    expect(name().value).toBe('payments 2');
    await press(get('#repo-suggestions button[title="web"]'));
    expect(name().value).toBe('payments 2');
    expect(rows()).toEqual(['payments', 'web']);
    get('[aria-label="Make web primary"]').click();
    fixture.detectChanges();
    expect(rows()).toEqual(['web', 'payments']);
    confirm().click();
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(save.mock.calls).toEqual([
      [
        {
          id: '',
          name: 'payments 2',
          folders: ['f-web', 'f-pay'],
          sources: ['github:acme/web', 'github:acme/payments'],
          assignee: '',
          status: '',
          keyword: '',
          memory: '',
          revision: 0,
        },
      ],
    ]);
    expect(dismiss).toHaveBeenCalledOnce();
  });
  it('keeps default branches with their folders through creation, reordering and edits', async () => {
    await show();
    await press(get('#repo-suggestions button[title="payments"]'));
    await press(get('#repo-suggestions button[title="web"]'));
    expect(branch('payments').textContent.trim()).toBe('Current branch');
    await chooseBranch('payments', 'release/2');
    await chooseBranch('web', 'develop');
    await press(get('[aria-label="Make web primary"]'));
    confirm().click();
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    const created = saved.mock.calls[0][0];
    expect(created.folders).toEqual(['f-web', 'f-pay']);
    expect(created.defaultBranches).toEqual({ 'f-pay': 'release/2', 'f-web': 'develop' });

    fixture.destroy();
    await show({ project: created });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(branch('web')?.textContent.trim()).toBe('develop');
      expect(branch('payments')?.textContent.trim()).toBe('release/2');
    });
    await chooseBranch('web', '');
    expect(branch('web').textContent.trim()).toBe('Current branch');
    await press(get('[aria-label="Remove payments"]'));
    confirm().click();
    await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1][0].defaultBranches).toBeUndefined();
    expect(created.defaultBranches).toEqual({ 'f-pay': 'release/2', 'f-web': 'develop' });
  });
  it('keeps saved defaults when branches are missing or unreadable', async () => {
    const defaultBranches = { 'f-web': 'gone', 'f-pay': 'release/2' };
    window.workspace!['repository.branches'] = async (input) =>
      'id' in input && input.id === 'f-pay'
        ? { error: 'DENIED' }
        : { value: { branch: 'main', branches: ['main'] } };
    await show({ project: { ...project, defaultBranches } });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(branch('web')?.textContent).toContain('gone (unavailable)');
      expect(get('[aria-label="Retry loading branches for payments"]')).not.toBeNull();
    });
    type('New name');
    confirm().click();
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].defaultBranches).toEqual(defaultBranches);
  });
  it('asks for a name that no other project has', async () => {
    await show({ projects: [project] });
    type('  ');
    await press(get('#repo-suggestions button[title="api"]'));
    expect(name().value).toBe('api');
    type(' ');
    confirm().click();
    await settled();
    expect(get('#project-error').textContent.trim()).toBe('Enter a project name.');
    type(' PAYMENTS ');
    expect(get('#project-error').hidden).toBe(true);
    confirm().click();
    await settled();
    expect(get('#project-error').textContent).toContain('already in use');
    expect(name().getAttribute('aria-invalid')).toBe('true');
    expect(save).not.toHaveBeenCalled();
  });
  it('drops only the issues of a repository whose folder left the project', async () => {
    await show({ project, projects: [project] });
    expect(name().value).toBe('Payments');
    expect(host.querySelector('#project-memory')).toBeNull();
    get('[aria-label="Remove web"]').click();
    fixture.detectChanges();
    confirm().click();
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0]).toEqual({
      ...project,
      folders: ['f-pay'],
      sources: ['jira:PAY', 'github:acme/payments'],
    });
  });
  it('keeps the text that goes to the agent in sight until the person clears it', async () => {
    await show({ project: { ...project, memory: 'Use tabs.' }, projects: [project] });
    const text = get<HTMLTextAreaElement>('#project-memory');
    expect(text.value).toBe('Use tabs.');
    text.value = '';
    text.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(host.querySelector('#project-memory')).not.toBeNull();
    confirm().click();
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].memory).toBe('');
  });
  it('says why a folder was not added', async () => {
    await show();
    pick.mockResolvedValueOnce({ error: 'CANCELLED' });
    await press(get('#repo-choose'));
    expect(get('#repo-error').hidden).toBe(true);
    pick.mockResolvedValueOnce({ error: 'DENIED' });
    await press(get('#repo-choose'));
    expect(get('#repo-error').textContent).toContain('Could not open this folder');
    await press(get('#repo-choose'));
    expect(rows()).toEqual(['api']);
    expect(get('#repo-error').hidden).toBe(true);
    await press(get('#repo-choose'));
    expect(get('#repo-error').textContent.trim()).toBe('This folder is already included.');
    expect(rows()).toEqual(['api']);
  });
  it('takes any folder and shows which ones have no branches', async () => {
    pick.mockResolvedValueOnce({ value: { id: 'f-notes', name: 'notes', plain: true } });
    await show({ branchless: { 'f-api': true } });
    await press(get('#repo-suggestions button[title="web"]'));
    await press(get('#repo-suggestions button[title="api"]'));
    await press(get('#repo-choose'));
    expect(rows()).toEqual(['web', 'api', 'notes']);
    const icons = Array.from(host.querySelectorAll('.studio-repo-row'), (row) =>
      row.querySelector('.gw-toolbar__start svg')!.classList.contains('lucide-folder-git-2'),
    );
    expect(icons).toEqual([true, false, false]);
    expect(host.querySelectorAll('[data-branch-control]')).toHaveLength(1);
    expect(branch('web')).not.toBeNull();
    confirm().click();
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0]).toMatchObject({
      name: 'web',
      folders: ['f-web', 'f-api', 'f-notes'],
      sources: ['github:acme/web'],
    });
  });
  it.each([
    ['FOLDER_PRIVATE', 'This folder holds private data'],
    ['INTEGRITY', 'The download was not the expected file'],
    ['UNAVAILABLE', 'The download did not finish.'],
  ])('says why a folder was refused with %s', async (error, reason) => {
    await show();
    pick.mockResolvedValueOnce({ error });
    await press(get('#repo-choose'));
    expect(get('#repo-error').textContent).toContain(reason);
    expect(rows()).toEqual([]);
  });
  it('keeps the window open when the project changed meanwhile', async () => {
    save.mockResolvedValueOnce({ error: 'STALE' }).mockResolvedValueOnce({ error: 'CONFLICT' });
    await show({ project, projects: [project] });
    confirm().click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.textContent).toContain('This project has just changed. Try saving again.');
    });
    confirm().click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(get('#project-error').textContent).toContain('already in use');
    });
    expect(saved).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });
  it('shows that a folder is on its way', async () => {
    let answer!: (reply: Reply) => void;
    pick.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await show();
    get('#repo-choose').click();
    fixture.detectChanges();
    // The desktop can download Git before it answers.
    expect(get('#repo-choose').getAttribute('aria-busy')).toBe('true');
    expect(get('#repo-choose .gw-spinner')).not.toBeNull();
    answer({ value: { id: 'f-api', name: 'api' } });
    await settled();
    expect(get('#repo-choose .gw-spinner')).toBeNull();
    expect(rows()).toEqual(['api']);
  });
  it('takes no folder that arrives after the window closed', async () => {
    let answer!: (reply: Reply) => void;
    pick.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await show();
    get('#repo-choose').click();
    fixture.detectChanges();
    get('.gw-dialog__close').click();
    await vi.waitFor(() => expect(dismiss).toHaveBeenCalledOnce());
    answer({ value: { id: 'f-api', name: 'api' } });
    await settled();
    expect(rows()).toEqual([]);
  });
});
