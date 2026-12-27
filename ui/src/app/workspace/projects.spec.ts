import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toasts } from '../kit/toast';
import { workspaceIcons } from './icons';
import { blank, type Project, type Snapshot } from './model';
import type { Issue } from './tickets/tickets-store';
import { Workspace } from './workspace';

const project = (id: string, sources: string[]): Project => ({
  id,
  name: id.toUpperCase(),
  folders: [id],
  sources,
  assignee: '',
  status: '',
  keyword: '',
  memory: '',
  revision: 1,
});
const issue: Issue = {
  id: 'b.10001',
  source: 'jira',
  scope: 'PAY',
  key: 'PAY-1',
  title: 'Retry refunds',
  status: 'To do',
  type: 'Bug',
  phase: 'todo',
  revision: '1',
  description: 'Retry them.',
  comments: [],
  transitions: [],
};

describe('Projects of the workspace', () => {
  const previous = location.href;
  let snapshot: Snapshot;
  let fixture: ComponentFixture<Workspace>;
  let root: Workspace;
  let host: HTMLElement;
  const saveDraft = vi.fn(async (_input: object) => ({ value: 1 }));
  const setProject = vi.fn(async ({ ticket, project }: { ticket: string; project: string }) => {
    snapshot = { ...snapshot, assignments: project ? { [ticket]: project } : {} };
    return { value: null };
  });

  beforeEach(() => {
    snapshot = {
      started: true,
      connected: { codex: true },
      folders: { api: 'API', web: 'Web' },
      runs: [],
      projects: [project('api', ['jira:PAY']), project('web', ['jira:PAY'])],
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
    const ok = (value: unknown) => async () => ({ value });
    window.workspace = {
      'workspace.snapshot': async () => ({ value: structuredClone(snapshot) }),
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
          account: 'Sam Lee',
          scopes: ['PAY'],
          checked: '2026-01-01T00:00:00Z',
          pending: false,
        },
      ]),
      'issue.list': ok({ issues: [issue], partial: false }),
      'issue.get': ok(issue),
      'issue.workProject.set': setProject as (input: object) => Promise<{ value: unknown }>,
      'draft.save': saveDraft,
      'repository.origins': ok({}),
      'repository.branches': ok({
        branch: 'main',
        head: 'aaa',
        branches: ['main'],
        heads: { main: 'aaa' },
        dirty: false,
      }),
    };
    TestBed.configureTestingModule({ imports: [Workspace], providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
    history.replaceState(null, '', previous);
    saveDraft.mockClear();
    setProject.mockClear();
  });
  const visit = (hash: string) => {
    history.replaceState(null, '', hash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    fixture.detectChanges();
  };
  async function show(hash = '#home') {
    history.replaceState(null, '', hash);
    fixture = TestBed.createComponent(Workspace);
    root = fixture.componentInstance;
    host = fixture.nativeElement;
    document.body.append(host);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(root.app?.id).toBe('codex');
      expect(root.tickets.issues()).toHaveLength(1);
    });
  }
  const press = (label: string, within = 'body') =>
    vi.waitFor(() => {
      fixture.detectChanges();
      const button = Array.from(document.querySelectorAll<HTMLButtonElement>(within + ' button'))
        .filter((b) => !b.disabled)
        .find((b) => (b.getAttribute('aria-label') ?? b.textContent.trim()) === label);
      expect(button, label).toBeTruthy();
      button!.click();
    });
  const toasts = () =>
    TestBed.inject(Toasts)
      .all()
      .map(({ title }) => title);

  it('start an unsent chat in the first one and leave a written one alone', async () => {
    await show();
    expect(root.draft).toMatchObject({ project: 'api', text: '' });
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ imports: [Workspace], providers: [workspaceIcons()] });
    snapshot.drafts = { launch: { ...blank(), text: 'No project here', revision: 4 } };
    await show();
    expect(root.draft).toMatchObject({ project: '', text: 'No project here', revision: 4 });
  });
  it('starts with each repository default and keeps overrides only for this run', async () => {
    const defaults = { api: 'develop', web: 'release', docs: 'removed' };
    snapshot.projects = [
      { ...project('shop', []), folders: ['api', 'web', 'docs'], defaultBranches: defaults },
    ];
    snapshot.folders = { api: 'API', web: 'Web', docs: 'Docs' };
    const heads = { main: 'aaa', develop: 'bbb', release: 'ccc' };
    window.workspace!['repository.branches'] = async () => ({
      value: {
        branch: 'main',
        head: heads.main,
        branches: Object.keys(heads),
        heads,
        dirty: false,
      },
    });
    await show('#new');
    await root.branches;
    const bases = () => root.selectedRows.map(({ base }) => base);
    expect(bases()).toEqual(['develop', 'release', 'main']);
    root.setRepos(
      root.selections.map((row) => (row.id === 'api' ? { ...row, base: 'main' } : row)),
    );
    await root.loadBranches();
    expect(bases()).toEqual(['main', 'release', 'main']);
    root.selectProject('shop');
    await root.branches;
    const start = vi.fn(async (_input: object) => ({ error: 'DENIED' }));
    window.workspace!['run.start'] = start;
    root.tickets.bindings.set([]);
    root.append('Review these branches');
    await root.send();
    expect(start.mock.lastCall?.[0]).toMatchObject({
      checkouts: [
        { id: 'api', base: 'develop', head: 'bbb', direct: false },
        { id: 'web', base: 'release', head: 'ccc', direct: false },
        { id: 'docs', base: 'main', head: 'aaa', direct: false },
      ],
    });
  });

  it('ask before a chat of their own replaces an unsent one', async () => {
    await show();
    root.append('Look at the logs');
    visit('#project/web');
    await press('New chat', 'main');
    fixture.detectChanges();
    const sheet = host.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(sheet.getAttribute('aria-label')).toBe('Start a new chat in WEB?');
    expect(sheet.classList).toContain('gw-dialog--warning');
    expect(sheet.textContent).toContain('This replaces the current unsent chat draft.');
    await press('Cancel', 'dialog[open]');
    expect(root.draft).toMatchObject({ project: 'api', text: 'Look at the logs' });
    expect(location.hash).toBe('#project/web');
    await press('New chat', 'main');
    await press('Start new chat', 'dialog[open]');
    expect(root.draft).toMatchObject({ project: 'web', text: '', ticket: '' });
    expect(location.hash).toBe('#new');
  });
  it('go on with an unsent chat that is theirs already', async () => {
    await show('#project/api');
    root.append('Look at the logs');
    root.newChat();
    expect(root.dialog).toBe('');
    expect(root.draft).toMatchObject({ project: 'api', text: 'Look at the logs' });
    expect(location.hash).toBe('#new');
  });
  it('open a new chat with the keyboard, also where Option types another character', async () => {
    await show('#tasks');
    root.append('Look at the logs');
    const event = new KeyboardEvent('keydown', {
      key: 'Dead',
      code: 'KeyN',
      metaKey: true,
      altKey: true,
      cancelable: true,
      bubbles: true,
    });
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(location.hash).toBe('#new');
    visit('#new');
    expect(root.draft.text).toBe('Look at the logs');
  });
  it('give the first one to the unsent chat on the page', async () => {
    snapshot.projects = [];
    snapshot.drafts = { launch: { ...blank(), text: 'Fix the export', revision: 1 } };
    await show();
    expect(root.draft.project).toBe('');
    root.edit();
    snapshot.projects = [project('api', [])];
    root.projectSaved(snapshot.projects[0]);
    await vi.waitFor(() => expect(root.draft.project).toBe('api'));
    expect(location.hash).toBe('#home');
    expect(root.draft.text).toBe('Fix the export');
    // The next one opens instead.
    root.edit();
    snapshot.projects = [...snapshot.projects, project('web', [])];
    root.projectSaved(snapshot.projects[1]);
    await vi.waitFor(() => expect(location.hash).toBe('#project/web'));
    expect(root.draft.project).toBe('api');
  });
  it('leave their messages and work behind when the person deletes one', async () => {
    snapshot.projects = [project('api', []), project('web', [])];
    snapshot.drafts = {
      launch: { ...blank(), text: 'Fix the export', project: 'web', revision: 1 },
    };
    await show();
    expect(root.draft.project).toBe('web');
    visit('#project/web');
    const [api, web] = snapshot.projects;
    root.edit(web);
    snapshot.projects = [api];
    root.projectDeleted(web);
    await vi.waitFor(() => expect(location.hash).toBe('#home'));
    await vi.waitFor(() =>
      expect(root.draft).toMatchObject({ text: 'Fix the export', project: 'api' }),
    );
    expect(root.state?.projects).toHaveLength(1);
  });
  it('go to the picker that asked for a new one', async () => {
    await show('#task/' + issue.id + '/issue');
    root.addProject('workspace');
    snapshot.projects = [...snapshot.projects, project('ops', [])];
    root.projectSaved(snapshot.projects[2]);
    await vi.waitFor(() =>
      expect(setProject).toHaveBeenCalledWith({ ticket: issue.id, project: 'ops' }),
    );
    expect(location.hash).toContain('task/');
  });
  it('take the tickets that the person opens from their pages', async () => {
    await show('#tasks');
    visit('#task/' + issue.id + '/new');
    expect(root.draft.project).toBe('?');
    visit('#project/web');
    visit('#task/' + issue.id + '/new');
    expect(root.draft.project).toBe('web');
  });
  it('say which ticket they got and lost', async () => {
    await show('#project/web');
    root.assign(issue.id, 'web');
    await vi.waitFor(() => expect(toasts()).toEqual(['PAY-1 added to WEB']));
    root.assign(issue.id, '');
    await vi.waitFor(() =>
      expect(toasts()).toEqual(['PAY-1 added to WEB', 'PAY-1 removed from the project']),
    );
    window.workspace!['issue.workProject.set'] = async () => ({ error: 'STALE' });
    root.assign(issue.id, 'web');
    await vi.waitFor(() => expect(root.error).not.toBe(''));
    expect(toasts()).toHaveLength(2);
  });
  it('take the keyboard along to their pages', async () => {
    await show();
    const focused = () => document.activeElement?.id;
    expect(focused()).not.toBe('main');
    visit('#project/web');
    expect(focused()).toBe('main');
    host.querySelector<HTMLInputElement>('#query')!.focus();
    visit('#project/api');
    expect(focused()).toBe('main');
    visit('#settings/browser');
    expect(focused()).toBe('main');
    visit('#settings');
    expect(focused()).toBe('tab-tickets');
    const panel = host.querySelector('#preferences')!;
    expect(panel.getAttribute('aria-labelledby')).toBe('tab-tickets');
    visit('#settings/general');
    expect(focused()).toBe('tab-general');
    expect(panel.getAttribute('aria-labelledby')).toBe('tab-general');
    // The tabs of one ticket keep the keyboard where it is.
    visit('#task/' + issue.id + '/issue');
    expect(focused()).toBe('main');
    const link = host.querySelector<HTMLElement>('#gw-sidebar a')!;
    link.focus();
    visit('#task/' + issue.id + '/new');
    expect(document.activeElement).toBe(link);
    visit('#new');
    await vi.waitFor(() => expect(focused()).toBe('prompt'));
  });
  it('have pages with names, and an unknown address leads home', async () => {
    await show();
    for (const [hash, page, title] of [
      ['#project/web', 'project', 'WEB'],
      ['#project/web/memory', 'project', 'Memory'],
      ['#project/none/memory', 'home', 'Home'],
      ['#project/none', 'home', 'Home'],
      ['#chat/none', 'home', 'Home'],
      ['#nowhere', 'home', 'Home'],
      ['#chats', 'chats', 'Chats'],
      ['#settings/none', 'settings', 'Settings'],
      ['#usage', 'usage', 'Usage & limits'],
    ]) {
      visit(hash);
      expect([hash, root.page, document.title]).toEqual([hash, page, title + ' · GateRook']);
    }
  });
});
