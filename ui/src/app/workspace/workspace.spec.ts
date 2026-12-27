import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Announcer } from '../kit/announcer';
import { Toasts } from '../kit/toast';
import { workspaceIcons } from './icons';
import { type Agent, blank, type Draft, nextMatch, ticketCommand, type Run, type Snapshot } from './model';
import { UNDECIDED } from './project-picker';
import { repositoriesOf } from './run-repos';
import type { Issue } from './tickets/tickets-store';
import { Workspace } from './workspace';

const project = { sources: [], assignee: '', status: '', keyword: '', memory: '', revision: 1 };

describe('Workspace', () => {
  const previous = location.href;
  const send = vi.fn(async (_input: object) => ({ value: { id: 'sent' } }));
  let snapshot: Snapshot;
  beforeEach(() => {
    history.replaceState(null, '', '#home');
    snapshot = {
      started: true,
      connected: { codex: true },
      folders: {},
      runs: [],
      projects: [],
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
      'workspace.snapshot': ok(snapshot),
      'agent.list': ok([{ id: 'codex', name: 'Codex', ready: true, installed: true }]),
      'preferences.get': ok(null),
      'services.status': ok({ state: 'offline', count: 0, message: 'Offline' }),
      'integration.status': ok([]),
      'draft.save': ok(1),
      'run.start': send,
    };
    TestBed.configureTestingModule({ imports: [Workspace], providers: [workspaceIcons()] });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete window.workspace;
    history.replaceState(null, '', previous);
    send.mockClear();
  });
  const toasts = () => TestBed.inject(Toasts).all().map(({ title }) => title);
  async function setup() {
    const fixture = TestBed.createComponent(Workspace);
    await vi.waitFor(() => expect(fixture.componentInstance.app?.id).toBe('codex'));
    fixture.detectChanges();
    return fixture.componentInstance;
  }
  it('keeps the logo and toggle in the sidebar and the desktop title separate from both action groups', async () => {
    vi.stubGlobal('workspaceTitlebar', true);
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    await vi.waitFor(() => expect(root.page).toBe('home'));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const bar = host.querySelector('.gw-titlebar')!;
    expect(host.classList.contains('workspace-desktop')).toBe(true);
    const sidebar = host.querySelector('#gw-sidebar .gw-sidebar__header')!;
    expect(sidebar.querySelector('a[aria-label="GateRook home"]')?.getAttribute('href')).toBe('#home');
    expect(bar.querySelector('.gw-logo, .gw-sidebar__toggle')).toBeNull();
    expect(bar.querySelector(':scope > .gw-titlebar__title')?.textContent).toBe('Home');
    // The menu starts as a rail, and its button keeps it open.
    const toggle = sidebar.querySelector<HTMLButtonElement>('[aria-controls="gw-sidebar"]')!;
    const menu = () => [
      host.querySelector('.gw-shell')!.hasAttribute('data-collapsed'),
      toggle.getAttribute('aria-label'),
      toggle.getAttribute('aria-expanded'),
    ];
    expect(menu()).toEqual([true, 'Expand sidebar', 'false']);
    toggle.click();
    expect(menu()).toEqual([false, 'Collapse sidebar', 'true']);
    bar.querySelector<HTMLButtonElement>('#workspace-search')!.click();
    expect(root.dialog).toBe('Search workspace');
    root.go('chats');
    await vi.waitFor(() => expect(root.page).toBe('chats'));
    fixture.detectChanges();
    expect(bar.querySelector('.gw-titlebar__drag a')?.getAttribute('href')).toBe('#home');
    expect(bar.querySelector('.studio-path')).toBeNull();
    expect(bar.querySelector(':scope > .gw-titlebar__title')?.textContent).toBe('Chats');
    root.go('welcome');
    await vi.waitFor(() => expect(root.page).toBe('welcome'));
    fixture.detectChanges();
    expect(bar.querySelector('.gw-titlebar__title')).toBeNull();
    expect(bar.querySelector('.gw-logo')).not.toBeNull();
    expect(bar.querySelector('[aria-label="Appearance"]')).not.toBeNull();
  });
  it('keeps the inline breadcrumb outside the desktop window', async () => {
    history.replaceState(null, '', '#chats');
    const fixture = TestBed.createComponent(Workspace);
    await vi.waitFor(() => expect(fixture.componentInstance.page).toBe('chats'));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.classList.contains('workspace-desktop')).toBe(false);
    expect(host.querySelector('.gw-titlebar__title')).toBeNull();
    expect(host.querySelector('.gw-titlebar__drag .studio-path + .gw-truncate')?.textContent).toBe('Chats');
    expect(host.querySelectorAll('button[aria-controls="gw-sidebar"]')).toHaveLength(1);
    expect(host.querySelector('.gw-sidebar__header .gw-sidebar__toggle')).not.toBeNull();
  });
  it('shows the workspace application version separately from the GRAI CLI version', async () => {
    snapshot.appVersion = '3.0.0';
    history.replaceState(null, '', '#settings/general');
    const fixture = TestBed.createComponent(Workspace);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('#workspace-version')?.textContent).toBe('GateRook 3.0.0');
    });
  });
  it('opens GRAI from the sidebar even in a project and keeps indexing in Settings', async () => {
    snapshot.folders = { src: 'Sample repository' };
    snapshot.projects = [
      { ...project, id: 'project', name: 'Sample', folders: ['src'] },
    ];
    const external = vi.fn();
    window.workspace!['services.open'] = external;
    history.replaceState(null, '', '#project/project');
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    await vi.waitFor(() => expect(root.project?.name).toBe('Sample'));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('.gw-titlebar a[href="#grai"]')).toBeNull();
    const link = host.querySelector<HTMLAnchorElement>('#gw-sidebar a[href="#grai"]')!;
    expect(link.getAttribute('aria-label')).toBe('GRAI offline');
    link.click();
    await vi.waitFor(() => expect(root.page).toBe('grai'));
    fixture.detectChanges();
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(host.querySelector('main h1.gw-sr-only')?.textContent).toBe('GRAI console');
    expect(host.querySelector('gw-grai-console header')).toBeNull();
    expect(host.querySelector('dialog[open]')).toBeNull();
    expect(root.results.find((row) => row[1] === 'GRAI')?.[0]).toBe('grai');
    host.querySelector<HTMLAnchorElement>('#gw-sidebar a[href="#settings"]')!.click();
    await vi.waitFor(() => expect(root.path).toBe('settings'));
    fixture.detectChanges();
    host.querySelector<HTMLAnchorElement>('main a[href="#settings/grai"]')!.click();
    await vi.waitFor(() => expect(root.path).toBe('settings/grai'));
    fixture.detectChanges();
    expect(host.querySelector('gw-grai-console')).toBeNull();
    const manage = Array.from(host.querySelectorAll<HTMLButtonElement>('main button')).find(
      (button) => button.textContent?.trim() === 'Manage',
    );
    manage!.click();
    expect(root.dialog).toBe('Repository indexing');
    expect(root.indexFolder).toBe('src');
    expect(external).not.toHaveBeenCalled();
    fixture.destroy();
  });
  it('answers a question about apps on its own card only, and shares one place beside the chat', async () => {
    const run: Run = {
      id: 'chat1',
      ticket: '',
      linked: '',
      title: 'Check the report',
      project: '',
      agent: 'codex',
      model: '',
      effort: '',
      mode: 'manual',
      status: 'Needs you',
      revision: 2,
      branch: '',
      base: '',
      repository: '',
      tokens: 0,
      updated: '2026-01-01T00:00:00Z',
    };
    const apps = [{ name: 'TextEdit', level: 'full' }];
    snapshot.runs = [run];
    history.replaceState(null, '', '#chat/chat1');
    window.workspace!['run.items'] = async () => ({
      value: { run, messages: [], questions: [{ id: 'apps', title: 'Use TextEdit?', options: ['Deny', 'Allow for run'], apps }] },
    });
    const reply = vi.fn(async () => ({ value: {} }));
    window.workspace!['run.answer'] = reply;
    let tell!: (news: object) => void;
    vi.stubGlobal('onWorkspaceComputer', (listener: typeof tell) => ((tell = listener), () => undefined));
    vi.stubGlobal('workspaceComputer', async () => ({ value: { app: null, control: true, screen: true } }));
    vi.stubGlobal('workspaceBrowser', async () => ({ value: null }));
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    await vi.waitFor(() => expect(root.thread?.run.id).toBe(run.id));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('#app-access')!.textContent).toContain('Allow Codex to use TextEdit?');
    expect(host.querySelector('#questions')).toBeNull();
    // Words in the message box are no answer to it.
    expect(root.question).toBeUndefined();
    root.draft.text = 'Allow for run';
    await root.send();
    expect(reply).not.toHaveBeenCalled();
    expect(root.draft.text).toBe('Allow for run');

    tell({ run: 'chat1', app: { name: 'TextEdit', title: '', window: 7 } });
    fixture.detectChanges();
    expect(host.querySelector('#app-window')).toBeTruthy();
    root.showApp(true);
    fixture.detectChanges();
    expect(host.querySelector('#web-pane gw-app-pane')).toBeTruthy();
    expect(host.querySelector('#app-window')).toBeNull();
    root.showDetails(true);
    fixture.detectChanges();
    expect(host.querySelector('#web-pane')).toBeNull();
    expect(host.querySelector('#app-window')).toBeTruthy();
    expect(root.panel).toBe(true);
    fixture.destroy();
  });
  it('shows automatic GRAI discovery and picks up restored access without a connect step', async () => {
    const status = vi.fn(async () => ({
      value: { state: 'authorization', version: '0.7.1', count: 0, message: 'Restore access in GRAI.' },
    }));
    const refresh = vi.fn(async () => ({
      value: { state: 'ready', version: '0.7.1', count: 3, message: 'Enabled services are available.' },
    }));
    window.workspace!['services.status'] = status;
    window.workspace!['services.refresh'] = refresh;
    history.replaceState(null, '', '#settings/grai');
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    await vi.waitFor(() => expect(root.hub.state).toBe('authorization'));
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Open GRAI');
    expect(fixture.nativeElement.textContent).not.toContain('Connect GateRook');
    expect(status).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(root.hub.count).toBe(3));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith({});
    fixture.destroy();
    window.dispatchEvent(new Event('online'));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
  it('scrolls the row of tabs to the open section of Settings', async () => {
    const shown: (string | undefined)[] = [];
    Element.prototype.scrollIntoView = function () { shown.push(this.textContent?.trim()); };
    history.replaceState(null, '', '#settings/grai');
    const fixture = TestBed.createComponent(Workspace);
    document.body.append(fixture.nativeElement);
    const settled = (check: () => void) => vi.waitFor(() => { fixture.detectChanges(); check(); });
    await settled(() => expect(shown).toEqual(['GRAI']));
    fixture.componentInstance.go('settings/general');
    await settled(() => expect(shown).toEqual(['GRAI', 'General']));
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    fixture.nativeElement.remove();
  });
  it('names the state of the GRAI CLI and keeps the keyboard in place while it is installed', async () => {
    const answers: ((value: { value: object }) => void)[] = [];
    const refresh = vi.fn(() => new Promise<{ value: object }>((resolve) => answers.push(resolve)));
    window.workspace!['services.status'] = async () => ({
      value: { state: 'missing', count: 0, message: 'GRAI setup failed. Retry with network access.' },
    });
    window.workspace!['services.refresh'] = refresh;
    history.replaceState(null, '', '#settings/grai');
    const fixture = TestBed.createComponent(Workspace);
    const host = fixture.nativeElement as HTMLElement;
    document.body.append(host);
    const say = vi.spyOn(TestBed.inject(Announcer), 'announce');
    const section = () => host.querySelector('#preferences .gw-section')!;
    const retry = () => section().querySelector('button');
    const settled = (check: () => void) => vi.waitFor(() => { fixture.detectChanges(); check(); });
    await settled(() => expect(retry()?.textContent).toBe('Retry installation'));
    expect(section().querySelector('[role="status"]')?.textContent).toBe('GRAI setup failed. Retry with network access.');
    retry()!.focus();
    retry()!.click();
    fixture.detectChanges();
    expect(retry()).toBeNull();
    expect(section().querySelector('.gw-status--info')?.textContent).toBe('Installing…');
    const place = document.activeElement;
    expect(section().contains(place)).toBe(true);
    // Another window can ask as well in the meantime.
    void fixture.componentInstance.probe();
    expect(refresh).toHaveBeenCalledTimes(1);
    answers[0]({ value: { state: 'offline', version: '0.7.1', count: 0, message: 'GRAI is offline.' } });
    await settled(() => expect(retry()?.textContent).toBe('Retry'));
    expect(document.activeElement).toBe(place);
    retry()!.click();
    fixture.detectChanges();
    expect(section().querySelector('.gw-status--info')?.textContent).toBe('Checking…');
    answers[1]({ value: { state: 'ready', version: '0.7.1', count: 3, message: 'Enabled services are available.' } });
    await settled(() => expect(section().querySelector('.gw-status--success')?.textContent).toBe('Ready'));
    expect(section().querySelector('a, button')).toBeNull();
    expect(say).toHaveBeenCalledExactlyOnceWith('GRAI CLI ready');
    host.remove();
  });
  it('follows an update of the GRAI CLI until it is ready', async () => {
    let hub: object = { state: 'checking', version: '0.7.1', count: 0, message: 'Updating GRAI…' };
    const status = vi.fn(async () => ({ value: hub }));
    window.workspace!['services.status'] = status;
    history.replaceState(null, '', '#settings/grai');
    const fixture = TestBed.createComponent(Workspace);
    const host = fixture.nativeElement as HTMLElement;
    const section = () => host.querySelector('#preferences .gw-section')!;
    const settled = (check: () => void) =>
      vi.waitFor(() => { fixture.detectChanges(); check(); }, { timeout: 4000 });
    await settled(() => expect(section().querySelector('.gw-status--info')?.textContent).toBe('Updating…'));
    expect(host.querySelector('.gw-nav a[href="#grai"]')?.textContent).toContain('Updating GRAI…');
    expect(section().querySelector('button')).toBeNull();
    hub = { state: 'ready', version: '0.8.0', count: 3, message: 'Enabled services are available.' };
    await settled(() => expect(section().querySelector('.gw-status--success')?.textContent).toBe('Ready'));
    const asked = status.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 1600));
    expect(status).toHaveBeenCalledTimes(asked);
    fixture.destroy();
  });
  it('turns the index of a repository on and off in its window, whatever the state of GRAI', async () => {
    snapshot.folders = { api: 'orders-service', web: 'web-app', old: 'Not in a project' };
    snapshot.projects = [
      { ...project, id: 'p1', name: 'Shop', folders: ['web', 'api'] },
      { ...project, id: 'p2', name: 'Orders', folders: ['api'] },
    ];
    snapshot.indexed = {};
    let finish!: (reply: { value?: boolean; error?: string }) => void;
    const index = vi.fn((_input: object) => new Promise<{ value?: boolean; error?: string }>((resolve) => { finish = resolve; }));
    window.workspace!['repository.index'] = index;
    window.workspace!['repository.search'] = async () => ({ value: ['src/orders.ts'] });
    history.replaceState(null, '', '#settings/grai');
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    const host = fixture.nativeElement as HTMLElement;
    document.body.append(host);
    const settled = (check: () => void) => vi.waitFor(() => { fixture.detectChanges(); check(); });
    const manage = () => Array.from(host.querySelectorAll<HTMLButtonElement>('#preferences button[aria-haspopup="dialog"]'));
    await settled(() => expect(manage()).toHaveLength(2));
    expect(manage().map((b) => b.getAttribute('aria-label')))
      .toEqual(['Manage the index of web-app', 'Manage the index of orders-service']);
    manage()[1].focus();
    manage()[1].click();
    fixture.detectChanges();
    const dialog = host.querySelector<HTMLDialogElement>('dialog[open]')!;
    const values = () => Array.from(dialog.querySelectorAll('dd'), (dd) => dd.textContent);
    const change = dialog.querySelector<HTMLButtonElement>('.studio-form > button')!;
    expect(values()).toEqual(['orders-service', 'Off']);
    expect(dialog.textContent).toContain('File contents are excluded.');
    expect(change.textContent).toBe('Allow indexing');
    change.focus();
    change.click();
    change.click();
    fixture.detectChanges();
    expect(index).toHaveBeenCalledExactlyOnceWith({ id: 'api', enabled: true });
    expect([change.textContent, change.getAttribute('aria-disabled')]).toEqual(['Working…', 'true']);
    snapshot.indexed = { api: true };
    finish({ value: true });
    await settled(() => expect(change.textContent).toBe('Disable index'));
    expect(values()).toEqual(['orders-service', 'Available locally']);
    expect(document.activeElement).toBe(change);
    root.query = 'orders';
    await root.findNames();
    fixture.detectChanges();
    expect(dialog.textContent).toContain('src/orders.ts');
    change.click();
    expect(index).toHaveBeenLastCalledWith({ id: 'api', enabled: false });
    fixture.detectChanges();
    expect(dialog.textContent).not.toContain('src/orders.ts');
    finish({ error: 'UNAVAILABLE' });
    await settled(() => expect(dialog.querySelector('[role="alert"]')).not.toBeNull());
    expect(change.textContent).toBe('Disable index');
    change.click();
    snapshot.indexed = {};
    finish({ value: false });
    await settled(() => expect(values()).toEqual(['orders-service', 'Off']));
    host.remove();
  });
  const claude: Agent = {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    account: 'developer@example.org',
    runner: 'Claude Code',
    desktop: true,
    installed: true,
    ready: true,
    canSignIn: false,
    models: ['model-one', 'model-two'],
    modelEfforts: { 'model-one': ['high'], 'model-two': [] },
    efforts: ['medium'],
  };
  it('requires a verified desktop and a current runner account before a conversation', async () => {
    const root = await setup();
    snapshot.connected[claude.id] = true;
    for (const change of [
      { desktop: false },
      { ready: false },
      { reconnect: true },
      { account: '' },
      { runner: '' },
    ]) {
      const app = { ...claude, ...change };
      root.apps = [app];
      expect(root.app).toBeUndefined();
      expect(root.linked(app)).toBe(false);
    }
    expect(root.primaryAction({ ...claude, reconnect: true })).toBe('connect');
    expect(root.actionLabel({ ...claude, reconnect: true })).toBe('Reconnect');
    expect(root.actionLabel(claude)).toBe('Disconnect');
  });
  it('keeps the approved runner identity, resets old options and honors the model effort list', async () => {
    const root = await setup();
    root.apps.push(claude);
    snapshot.connected[claude.id] = true;
    root.draft.model = 'previous';
    root.draft.effort = 'high';
    root.chooseApp(claude.id);
    expect(root.draft.model).toBe('');
    expect(root.draft.effort).toBe('');
    expect(root.efforts).toEqual(['medium']);
    root.draft.model = 'model-one';
    expect(root.efforts).toEqual(['high']);
    root.draft.model = 'model-two';
    expect(root.efforts).toEqual([]);
    root.draft.effort = 'high';
    root.append('Inspect');
    await root.send();
    expect(send).not.toHaveBeenCalled();
    root.draft.effort = '';
    await root.send();
    expect(send.mock.calls[0][0]).toMatchObject({ agent: claude.id, model: 'model-two', effort: '' });
  });
  it('distinguishes the Copilot desktop app from its CLI and account', async () => {
    const root = await setup();
    const copilot: Agent = { ...claude, id: 'copilot', name: 'GitHub Copilot', runner: 'GitHub Copilot CLI',
      ready: false, runnerIssue: 'missing', account: '' };
    expect(root.appStatus(copilot)).toBe('CLI not found');
    expect(root.primaryAction(copilot)).toBe('locate');
    expect(root.appStatus({ ...copilot, installed: false })).toBe('Not found');
    expect(root.appStatus({ ...copilot, runnerIssue: 'unverified' })).toBe('Check CLI');
    expect(root.appStatus({ ...copilot, runnerIssue: 'protocol' })).toBe('Check CLI');
    const verified = { ...copilot, runnerIssue: undefined, version: '1.0.129' };
    expect(root.appStatus({ ...verified, canSignIn: true })).toBe('Sign in');
    const ready = { ...verified, ready: true, account: 'example' };
    expect(root.appStatus(ready)).toBe('Detected');
    snapshot.connected['copilot'] = true;
    expect(root.appStatus(ready)).toBe('Connected');
    expect(root.appStatus(copilot)).toBe('CLI not found');
    expect(root.appStatus({ ...ready, reconnect: true })).toBe('Check account');
  });
  const signedOut = { ...claude, account: '', ready: false, canSignIn: true };
  const cursor = { ...claude, id: 'cursor', name: 'Cursor', runner: 'Cursor Agent CLI' };
  async function startDiscovery() {
    const pending = new Map<string, (response: { value?: Agent[]; error?: string }) => void>();
    const list = vi.fn((input: object) => new Promise<{ value?: Agent[]; error?: string }>((resolve) => {
      pending.set((input as { id: string }).id, resolve);
    }));
    window.workspace!['agent.list'] = list;
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    await vi.waitFor(() => expect(pending.size).toBe(5));
    fixture.detectChanges();
    return { fixture, root, host: fixture.nativeElement as HTMLElement, pending, list };
  }
  it('opens the picker immediately and connects a discovered runner without waiting for slower apps', async () => {
    snapshot.connected = {};
    const { fixture, root, host, pending, list } = await startDiscovery();
    const trigger = host.querySelector<HTMLButtonElement>('[aria-controls="studio-agent"]')!;
    expect(trigger.disabled).toBe(false);
    expect(trigger.querySelector('.gw-spinner')).not.toBeNull();
    expect(host.textContent).not.toContain('No AI apps found');
    trigger.click();
    const menu = host.querySelector<HTMLElement>('#studio-agent')!;
    expect(menu.hidden).toBe(false);
    expect(menu.textContent).toContain('Looking for apps…');
    expect(menu.querySelector('a')?.getAttribute('href')).toBe('#settings/apps');
    pending.get('cursor')!({ value: [{ ...cursor, account: '', ready: false, canSignIn: true }] });
    await vi.waitFor(() => expect(root.detected).toHaveLength(1));
    fixture.detectChanges();
    root.append('Keep this draft');
    window.workspace!['agent.connect'] = async () => {
      snapshot.connected[cursor.id] = true;
      return { value: cursor };
    };
    menu.querySelector<HTMLButtonElement>('[data-agent-id="cursor"]')!.click();
    await vi.waitFor(() => expect(root.draft.agent).toBe('cursor'));
    expect(root.scanning).toBe(true);
    expect(root.app).toMatchObject(cursor);
    expect(list).toHaveBeenCalledTimes(5);
    pending.get('claude-desktop')!({ value: [claude] });
    pending.get('copilot')!({ error: 'DENIED' });
    pending.get('antigravity')!({ error: 'STALE' });
    pending.get('codex')!({ value: [{ ...claude, id: 'codex', name: 'Codex' }] });
    await vi.waitFor(() => expect(root.scanning).toBe(false));
    fixture.detectChanges();
    expect(root.apps.map((app) => app.id)).toEqual(['claude-desktop', 'codex', 'cursor']);
    expect(root.app).toMatchObject(cursor);
    expect(root.draft.text).toBe('Keep this draft');
    expect(menu.textContent).toContain('Some apps could not be checked');
    expect(menu.querySelector('.gw-spinner')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
  it('puts nothing above the message while it looks for apps, and says what is missing afterwards', async () => {
    snapshot.connected = {};
    const { fixture, root, host, pending } = await startDiscovery();
    const trigger = host.querySelector<HTMLElement>('[aria-controls="studio-agent"]')!;
    const box = host.querySelector('.gw-composer__box')!;
    const status = host.querySelector('#app-check')!;
    expect(box.firstElementChild?.matches('label[for="prompt"]')).toBe(true);
    expect(box.querySelectorAll('.gw-btn .gw-spinner')).toHaveLength(1);
    // The spinner stands in for the chevron.
    expect(trigger.lastElementChild?.matches('.gw-spinner')).toBe(true);
    expect(trigger.title).toBe('Looking for apps…');
    expect(status.textContent).toBe('Looking for apps…');
    for (const finish of pending.values()) finish({ value: [] });
    await vi.waitFor(() => expect(root.scanning).toBe(false));
    fixture.detectChanges();
    expect(box.querySelector('.gw-spinner')).toBeNull();
    expect(trigger.lastElementChild?.matches('.gw-btn__chevron')).toBe(true);
    expect(trigger.title).toBe('Choose app');
    expect(status.textContent).toBe('');
    expect(host.querySelector('#app-needed')?.textContent).toContain('No AI apps found');
    expect(host.querySelector('#send')?.getAttribute('aria-describedby')).toBe('app-needed');
  });
  it('shows results in AI apps as they arrive and keeps the default independent of response order', async () => {
    history.replaceState(null, '', '#settings/apps');
    snapshot.connected = { 'claude-desktop': true, cursor: true };
    const { fixture, root, host, pending } = await startDiscovery();
    const section = host.querySelector('#ai-apps')!;
    expect(section.querySelector('[role="status"] .gw-spinner')).not.toBeNull();
    expect(section.textContent).not.toContain('No AI apps found');
    pending.get('cursor')!({ value: [cursor] });
    await vi.waitFor(() => expect(root.available).toHaveLength(1));
    fixture.detectChanges();
    expect(section.querySelector('[data-ai-app="cursor"]')?.textContent).toContain('Connected');
    expect(root.app).toBeUndefined();
    pending.get('claude-desktop')!({ value: [claude] });
    await vi.waitFor(() => expect(root.app?.id).toBe(claude.id));
    pending.get('copilot')!({ error: 'STALE' });
    pending.get('antigravity')!({ value: [] });
    pending.get('codex')!({ value: [] });
    await vi.waitFor(() => expect(root.scanning).toBe(false));
    fixture.detectChanges();
    expect(section.querySelector('.gw-spinner, [role="alert"]')).toBeNull();
    expect(section.textContent).toContain('2 found · 2 connected');
    expect(root.app?.id).toBe(claude.id);
    expect(root.draft.agent).toBe('');
  });
  async function composerWith(apps: Agent[]) {
    window.workspace!['agent.list'] = async () => ({ value: apps.slice() });
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    await vi.waitFor(() => expect(root.apps).toHaveLength(apps.length));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const trigger = host.querySelector<HTMLButtonElement>('[aria-controls="studio-agent"]')!;
    const menu = host.querySelector<HTMLElement>('#studio-agent')!;
    return { fixture, root, host, trigger, menu };
  }
  const pickerCursor: Agent = {
    ...claude, id: 'cursor', name: 'Cursor', runner: 'Cursor Agent CLI', models: [], efforts: [], modelEfforts: {},
  };
  /** Enough releases of one family that the others come with a search. */
  const releases = (family: string) => Array.from({ length: 12 }, (_, index) => `${family}${index + 1}[]`);
  function cachedCursor(modelsCheckedAt = Date.now()): Agent {
    return {
      id: 'cursor', name: 'Cursor', installed: false, ready: false, canSignIn: false, modelsCheckedAt,
      models: ['composer-2[]', 'composer-3[]', ...releases('kimi-k')], modelEfforts: { 'composer-2[]': ['high'] },
    };
  }
  it('searches and saves a cached model before verification, and only sends once the live account is ready', async () => {
    history.replaceState(null, '', '#new');
    const cached = cachedCursor();
    snapshot.connected = { cursor: true };
    snapshot.cachedModels = [cached];
    const read = vi.fn(async () => ({ value: snapshot }));
    window.workspace!['workspace.snapshot'] = read;
    const refresh = vi.fn();
    window.workspace!['agent.models'] = refresh;
    const { fixture, root, host, pending } = await startDiscovery();
    expect(read).toHaveBeenCalledExactlyOnceWith({ includeModels: true });
    expect(root.apps).toEqual([]);
    expect(root.available).toEqual([]);
    expect(root.app).toBeUndefined();
    expect(host.querySelector('#studio-agent [role="menuitemradio"]')).toBeNull();
    expect(host.querySelector('#app-needed')).toBeNull();
    expect(host.querySelector('#app-check')?.textContent).toBe('Checking your Cursor account…');
    const choice = host.querySelector<HTMLElement>('[aria-controls="studio-agent"]')!;
    expect(choice.querySelector('gw-agent-mark')).not.toBeNull();
    expect(choice.querySelectorAll('.gw-spinner')).toHaveLength(1);
    const submit = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!;
    expect(submit.disabled).toBe(true);
    expect(submit.getAttribute('aria-describedby')).toBe('app-check');
    root.draft.text = 'Read the parser';
    const click = (selector: string) => { host.querySelector<HTMLElement>(selector)!.click(); fixture.detectChanges(); };
    click('#studio-model-picker');
    click('[aria-controls="studio-model-picker-more"]');
    const field = host.querySelector<HTMLInputElement>('[aria-label="Search models by name or ID"]')!;
    field.value = 'composer 2';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    click('[data-value="composer-2[]"]');
    expect(root.draft.model).toBe('composer-2[]');
    click('#studio-model-picker');
    click('[aria-controls="studio-model-picker-effort"]');
    click('#studio-model-picker-effort [data-value="high"]');
    expect(root.draft).toMatchObject({ agent: 'cursor', model: 'composer-2[]', effort: 'high' });
    await root.send();
    expect(send).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    pending.get('cursor')!({ value: [{ ...cached, ...pickerCursor, connected: true,
      models: cached.models, modelEfforts: cached.modelEfforts }] });
    await vi.waitFor(() => expect(root.app?.account).toBe(pickerCursor.account));
    fixture.detectChanges();
    expect(submit.disabled).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    await root.send();
    expect(send.mock.calls[0][0]).toMatchObject({ agent: 'cursor', model: 'composer-2[]', effort: 'high' });
    expect(read).toHaveBeenLastCalledWith({});
  });
  it('refreshes a nearly expired preview only after verification and keeps search until a profile change', async () => {
    const cached = cachedCursor(Date.now() - 56 * 60_000);
    snapshot.connected = { cursor: true, 'claude-desktop': true };
    snapshot.drafts['launch'] = { ...blank(), agent: 'cursor' };
    snapshot.cachedModels = [cached];
    const refresh = vi.fn(async () => ({ error: 'BUSY' }));
    window.workspace!['agent.models'] = refresh;
    const { fixture, root, host, pending } = await startDiscovery();
    const trigger = host.querySelector<HTMLButtonElement>('#studio-model-picker')!;
    trigger.click();
    fixture.detectChanges();
    host.querySelector<HTMLElement>('[aria-controls="studio-model-picker-more"]')!.click();
    fixture.detectChanges();
    const field = host.querySelector<HTMLInputElement>('[aria-label="Search models by name or ID"]')!;
    field.value = 'composer';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    expect(refresh).not.toHaveBeenCalled();
    const live = { ...pickerCursor, connected: true, models: cached.models, modelsCheckedAt: cached.modelsCheckedAt };
    pending.get('cursor')!({ value: [live] });
    await vi.waitFor(() => expect(root.app?.account).toBe(live.account));
    fixture.detectChanges();
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ id: 'cursor' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe('composer');
    window.workspace!['agent.list'] = async () => ({ value: [{ ...live, extra: true }] });
    await root.scan();
    fixture.detectChanges();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });
  it('previews in provider order, discards failed checks and never reuses a disconnected catalog', async () => {
    const cached = cachedCursor();
    snapshot.connected = { cursor: true, 'claude-desktop': true };
    snapshot.cachedModels = [cached, { ...cached, id: claude.id, name: claude.name, models: ['opus'] }];
    const { root, pending } = await startDiscovery();
    const former = root.pickerApp!;
    expect(former.id).toBe(claude.id);
    pending.get(claude.id)!({ error: 'STALE' });
    await vi.waitFor(() => expect(root.pickerApp?.id).toBe('cursor'));
    root.chooseModel(former, 'opus');
    expect(root.draft.model).toBe('');
    snapshot.connected['cursor'] = false;
    await root.reload();
    expect(root.pickerApp).toBeUndefined();
    snapshot.connected['cursor'] = true;
    await root.reload();
    expect(root.pickerApp).toBeUndefined();
  });
  it('rejects expired previews and replaces a restored choice list with the verified one', async () => {
    const cached = cachedCursor();
    snapshot.connected = { cursor: true, 'claude-desktop': true };
    snapshot.cachedModels = [cached, { ...cached, id: claude.id, modelsCheckedAt: Date.now() - 60 * 60_000 }];
    const { root, pending } = await startDiscovery();
    expect(root.pickerApp).toBeUndefined();
    pending.get(claude.id)!({ error: 'DENIED' });
    await vi.waitFor(() => expect(root.pickerApp?.id).toBe('cursor'));
    root.chooseModel(root.pickerApp!, 'composer-2[]');
    root.draft.text = 'Read the parser';
    pending.get('cursor')!({ value: [{ ...pickerCursor, connected: true, models: ['composer-4[]'] }] });
    await vi.waitFor(() => expect(root.app?.account).toBe(pickerCursor.account));
    expect(root.pickerApp?.models).toEqual(['composer-4[]']);
    await root.send();
    expect(send).not.toHaveBeenCalled();
    expect(root.error).toContain('no longer offers');
  });
  it('cannot trust account fields or apply a choice that expires while discovery is pending', async () => {
    const now = Date.now();
    snapshot.connected = { cursor: true };
    snapshot.cachedModels = [{ ...cachedCursor(now), installed: true, ready: true, connected: true, account: 'stale' }];
    const { root } = await startDiscovery();
    const preview = root.pickerApp!;
    expect(preview.ready).toBe(false);
    expect(preview.account).toBeUndefined();
    expect(root.app).toBeUndefined();
    expect(root.state?.cachedModels).toBeUndefined();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60 * 60_000);
    try {
      expect(root.pickerApp).toBeUndefined();
      root.chooseModel(preview, 'composer-2[]');
      expect(root.draft.model).toBe('');
    } finally {
      clock.mockRestore();
    }
  });
  it('filters the quick chat catalog by family, searches all Cursor variants and sends the exact Fast choice', async () => {
    history.replaceState(null, '', '#new');
    snapshot.connected = { cursor: true };
    const slow = 'grok-4.7[context=256k,reasoning_effort=medium]';
    const fast = 'grok-4.7[fast=true,reasoning_effort=medium,context=256k]';
    const save = vi.fn(async (_input: object) => ({ value: 1 }));
    window.workspace!['draft.save'] = save;
    const remember = vi.fn(async (_input: object) => ({ value: null }));
    window.workspace!['agent.effort'] = remember;
    const { root, host, fixture } = await composerWith([{
      ...pickerCursor,
      models: ['default[]', ...releases('grok-3.'), fast, slow, 'composer-3[]'],
      modelLabels: { [slow]: 'Super Grok', [fast]: 'Super Grok' },
      modelEfforts: { [slow]: ['medium', 'high'], [fast]: ['medium', 'high'] },
    }]);
    const scan = vi.fn();
    window.workspace!['agent.list'] = scan;
    const click = (selector: string) => {
      host.querySelector<HTMLElement>(selector)!.click();
      fixture.detectChanges();
    };
    const trigger = '#studio-model-picker';
    const fastMode = '#studio-model-picker-menu [role="menuitemcheckbox"]';
    const list = (selector: string) => [...host.querySelectorAll<HTMLElement>(`#studio-model-picker-${selector}`)];
    const rows = () => list('models [role="menuitemradio"]');
    const others = () => list('found [role="option"]');
    root.append('Review the parser');
    click(trigger);
    expect(rows().map(row => row.dataset['value'])).toEqual(['', slow, 'composer-3[]']);
    expect(rows()[1].querySelector('.gw-menu__label')?.textContent).toBe('Super Grok');
    click('[aria-controls="studio-model-picker-more"]');
    expect(others().map(row => row.dataset['value'])).toEqual(['default[]', ...releases('grok-3.')]);
    expect(others()[0].textContent).toContain('Auto');
    const search = host.querySelector<HTMLInputElement>('[aria-label="Search models by name or ID"]')!;
    search.value = 'super fast';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    expect(others().map(row => row.dataset['value'])).toEqual([fast]);
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    fixture.detectChanges();
    expect(root.draft.model).toBe(fast);
    click(trigger);
    click('[aria-controls="studio-model-picker-effort"]');
    expect(list('effort [role="menuitemradio"]').map(row => row.dataset['value'])).toEqual(['', 'medium', 'high']);
    click('#studio-model-picker-effort [data-value="high"]');
    expect(root.draft).toMatchObject({ agent: 'cursor', model: fast, effort: 'high', text: 'Review the parser' });
    expect(host.querySelector(trigger)?.textContent).toContain('Super Grok · High · Fast');
    expect(host.querySelector(trigger)?.textContent).not.toContain('reasoning_effort');
    expect(remember).toHaveBeenCalledExactlyOnceWith({ id: 'cursor', effort: 'high' });
    expect(send).not.toHaveBeenCalled();
    click(trigger);
    click(fastMode);
    expect(root.draft).toMatchObject({ model: slow, effort: 'high' });
    click(fastMode);
    await root.send();
    expect(scan).not.toHaveBeenCalled();
    expect(save).toHaveBeenLastCalledWith({
      id: 'launch', draft: expect.objectContaining({ agent: 'cursor', model: fast, effort: 'high' }),
    });
    expect(send.mock.calls[0][0]).toMatchObject({ agent: 'cursor', model: fast, effort: 'high' });
  });
  describe('with the effort last chosen in an account', () => {
    const app: Agent = { ...claude, models: ['opus', 'haiku'], modelLabels: { opus: 'Opus 9', haiku: 'Haiku 9' },
      efforts: ['low', 'high', 'max'], modelEfforts: { haiku: [] } };
    const trigger = '#studio-model-picker';
    const summary = (host: HTMLElement) => host.querySelector(trigger)?.textContent?.replace(/\s+/g, ' ').trim();
    beforeEach(() => {
      snapshot.connected = { [app.id]: true };
      snapshot.savedEfforts = { [app.id]: 'high', codex: 'low' };
      // The core keeps the choice and answers every later snapshot with it.
      window.workspace!['workspace.snapshot'] = async () => ({ value: structuredClone(snapshot) });
    });
    it.each([
      ['opus', 'high', 'Model and effort: Opus 9 · High'],
      ['haiku', '', 'Model: Haiku 9'],
      ['', 'high', 'Model and effort: Default model · High'],
    ])('starts a new chat with "%s" at the level last chosen while the model offers it', async (model, effort, label) => {
      snapshot.drafts['launch'] = { ...blank(), agent: app.id, model, text: 'Review the parser' };
      const { root, host } = await composerWith([app]);
      expect(summary(host)).toBe(label);
      await root.send();
      expect(send.mock.calls[0][0]).toMatchObject({ agent: app.id, model, effort });
    });
    it('takes the level along to the next model and saves only an explicit one, before the core answers', async () => {
      let answer!: () => void;
      const saved = new Promise<void>(resolve => { answer = resolve; });
      const save = vi.fn(async (input: object) => {
        await saved;
        const { id, effort } = input as { id: string; effort: string };
        snapshot.savedEfforts![id] = effort;
        return { value: true };
      });
      window.workspace!['agent.effort'] = save;
      const { root, host, fixture } = await composerWith([app]);
      const click = (selector: string) => { host.querySelector<HTMLElement>(selector)!.click(); fixture.detectChanges(); };
      click(trigger);
      click(`${trigger}-models [data-value="haiku"]`);
      expect(root.draft).toMatchObject({ agent: app.id, model: 'haiku', effort: '' });
      click(trigger);
      expect(host.querySelector(`${trigger}-effort`)).toBeNull();
      click(`${trigger}-models [data-value="opus"]`);
      // A model that has the level gets it back.
      expect(root.draft).toMatchObject({ model: 'opus', effort: 'high' });
      expect(save).not.toHaveBeenCalled();
      click(trigger);
      click(`[aria-controls="studio-model-picker-effort"]`);
      click(`${trigger}-effort [data-value="max"]`);
      expect(root.draft).toMatchObject({ model: 'opus', effort: 'max' });
      expect(save).toHaveBeenCalledExactlyOnceWith({ id: app.id, effort: 'max' });
      root.draft = { ...blank(), agent: app.id, model: 'opus' };
      expect(root.effort).toBe('max');
      answer();
      await vi.waitFor(() => expect(root.state?.savedEfforts).toEqual(snapshot.savedEfforts));
      expect(root.effort).toBe('max');
      expect(root.state?.savedEfforts?.['codex']).toBe('low');
    });
    it('forgets the level with Default', async () => {
      const save = vi.fn(async (_input: object) => {
        delete snapshot.savedEfforts![app.id];
        return { value: true };
      });
      window.workspace!['agent.effort'] = save;
      snapshot.drafts['launch'] = { ...blank(), agent: app.id, model: 'opus', effort: 'max' };
      const { root, host, fixture } = await composerWith([app]);
      const click = (selector: string) => { host.querySelector<HTMLElement>(selector)!.click(); fixture.detectChanges(); };
      click(trigger);
      click(`[aria-controls="studio-model-picker-effort"]`);
      click(`${trigger}-effort [data-value=""]`);
      expect(save).toHaveBeenCalledExactlyOnceWith({ id: app.id, effort: '' });
      expect(root.draft).toMatchObject({ model: 'opus', effort: '' });
      expect(root.effort).toBe('');
    });
    it('puts back a level the core refused to keep', async () => {
      window.workspace!['agent.effort'] = async () => ({ error: 'DENIED' });
      const { root } = await composerWith([app]);
      root.chooseEffort(app, 'max');
      root.draft = { ...blank(), agent: app.id, model: 'opus' };
      expect(root.effort).toBe('max');
      await vi.waitFor(() => expect(root.error).toContain('Access denied'));
      expect(root.effort).toBe('high');
    });
    it('shows the effort of a run instead of the saved one', async () => {
      const { root } = await composerWith([app]);
      vi.spyOn(root, 'run', 'get').mockReturnValue({ id: 'run_1', agent: app.id, model: 'opus', effort: '' } as Run);
      root.draft = { ...blank(), agent: app.id, model: 'opus' };
      expect(root.effort).toBe('');
    });
  });
  it('loads a missing catalog once without scanning the other apps', async () => {
    snapshot.connected = { cursor: true };
    const { root, host, fixture } = await composerWith([pickerCursor]);
    let finish!: (result: { value: Agent }) => void;
    const pending = new Promise<{ value: Agent }>(resolve => { finish = resolve; });
    const refresh = vi.fn(() => pending);
    window.workspace!['agent.models'] = refresh;
    const scan = vi.fn();
    window.workspace!['agent.list'] = scan;
    const trigger = host.querySelector<HTMLButtonElement>('#studio-model-picker')!;
    const toggle = () => { trigger.click(); fixture.detectChanges(); };
    toggle();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelector('#studio-model-picker-menu [role="status"]')?.textContent).toContain('Loading models');
    });
    toggle();
    toggle();
    finish({ value: { ...pickerCursor, models: ['composer-3[]'] } });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(root.app?.models).toEqual(['composer-3[]']);
    });
    host.querySelector<HTMLButtonElement>('[data-value="composer-3[]"]')!.click();
    fixture.detectChanges();
    expect(trigger.textContent).toContain('Composer 3');
    expect(host.querySelector('#studio-model-picker-effort')).toBeNull();
    expect(scan).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ id: 'cursor' });
  });
  it('serves models instantly for 55 minutes and swaps labels and settings together in the background', async () => {
    snapshot.connected = { cursor: true };
    snapshot.savedEfforts = { cursor: 'low' };
    const model = 'composer-3[]';
    const now = Date.now();
    const { root, host, fixture } = await composerWith([{
      ...pickerCursor, models: [model], modelsCheckedAt: now, modelEfforts: { [model]: ['low'] },
    }]);
    root.chooseModel(root.app!, model);
    let finish!: (result: { value: Agent }) => void;
    const pending = new Promise<{ value: Agent }>(resolve => { finish = resolve; });
    const refresh = vi.fn(() => pending);
    window.workspace!['agent.models'] = refresh;
    const trigger = host.querySelector<HTMLButtonElement>('#studio-model-picker')!;
    const toggle = () => { trigger.click(); fixture.detectChanges(); };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 55 * 60_000 - 1);
    try {
      toggle();
      expect(refresh).not.toHaveBeenCalled();
      toggle();
      clock.mockReturnValue(now + 55 * 60_000);
      toggle();
      expect(refresh).toHaveBeenCalledExactlyOnceWith({ id: 'cursor' });
      expect(host.querySelector('#studio-model-picker-menu [role="status"]')).toBeNull();
      expect(trigger.textContent).toContain('Composer 3');
      expect(root.efforts).toEqual(['low']);
      finish({ value: {
        ...pickerCursor, models: [model, 'grok-4.7[]'], modelLabels: { [model]: 'New Composer' },
        modelEfforts: { [model]: ['low', 'high'] },
      } });
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(trigger.textContent).toContain('New Composer');
      });
      expect(root.efforts).toEqual(['low', 'high']);
      expect(root.draft).toMatchObject({ model, effort: 'low' });
      expect(host.querySelector('[data-value="grok-4.7[]"]')).not.toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
  it('keeps choices on transient failure until one hour, then blocks expired choices without losing the draft', async () => {
    snapshot.connected = { cursor: true };
    const model = 'composer-3[]';
    const now = Date.now();
    snapshot.drafts['launch'] = { ...blank(), agent: 'cursor', model, text: 'Review this' };
    const { root, host, fixture } = await composerWith([{ ...pickerCursor, models: [model], modelsCheckedAt: now }]);
    window.workspace!['agent.models'] = async () => ({ error: 'BUSY' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60 * 60_000 - 1);
    try {
      await root.refreshModels();
      expect(root.modelOptions(root.app!)).toHaveLength(1);
      clock.mockReturnValue(now + 60 * 60_000);
      await root.refreshModels();
      fixture.detectChanges();
      expect(host.querySelector('[data-value="composer-3[]"]')).toBeNull();
      expect(host.querySelector('#studio-model-picker-menu [role="status"]')?.textContent).toContain('Models unavailable');
      await root.send();
      expect(send).not.toHaveBeenCalled();
      expect(root.error).toContain('expired');
      expect(root.draft).toMatchObject({ model, text: 'Review this' });
    } finally {
      clock.mockRestore();
    }
  });
  it('reads an old list of models again before a start, and goes on when it still has the chosen one', async () => {
    snapshot.connected = { cursor: true };
    const model = 'composer-3[]';
    const now = Date.now();
    snapshot.drafts['launch'] = { ...blank(), agent: 'cursor', model, text: 'Review this' };
    const { root } = await composerWith([{ ...pickerCursor, models: [model], modelsCheckedAt: now }]);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60 * 60_000);
    const refresh = vi.fn(async () => ({ value: { ...pickerCursor, models: [model, 'grok-4.7[]'], modelsCheckedAt: Date.now() } }));
    window.workspace!['agent.models'] = refresh;
    try {
      await root.send();
      expect(refresh).toHaveBeenCalledOnce();
      expect(root.error).toBe('');
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ agent: 'cursor', model, text: 'Review this' }));
    } finally {
      clock.mockRestore();
    }
  });
  it('discards late model responses after account discovery and rejects a mismatched account', async () => {
    snapshot.connected = { cursor: true };
    const { root } = await composerWith([pickerCursor]);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    window.workspace!['agent.models'] = async () => {
      await pending;
      return { value: { ...pickerCursor, models: ['old-1[]'] } };
    };
    const refresh = root.refreshModels();
    window.workspace!['agent.list'] = async () => ({ value: [{ ...pickerCursor, account: 'new@example.org' }] });
    await root.scan();
    finish();
    await refresh;
    expect(root.app).toMatchObject({ account: 'new@example.org', models: [] });
    await root.refreshModels();
    expect(root.app).toBeUndefined();
    expect(root.error).toContain('reconnect');
  });
  it('blocks stale launch variants but recognizes equivalent Cursor parameters in the current catalog', async () => {
    snapshot.connected = { cursor: true };
    const saved = 'grok-4.7[reasoning_effort=medium,fast=false,context=256k]';
    const current = 'grok-4.7[context=256k,reasoning_effort=medium]';
    snapshot.drafts['launch'] = { ...blank(), agent: 'cursor', model: saved, effort: 'high', text: 'Review' };
    const { root, fixture, host } = await composerWith([{ ...pickerCursor, models: ['grok-4.7[context=128k]'] }]);
    await root.send();
    expect(send).not.toHaveBeenCalled();
    expect(root.error).toContain('no longer offers');
    window.workspace!['agent.list'] = async () => ({
      value: [{ ...pickerCursor, models: [current], modelEfforts: { [current]: ['high'] } }],
    });
    await root.scan();
    fixture.detectChanges();
    expect(host.querySelector<HTMLElement>('#studio-model-picker-models [aria-checked="true"]')?.dataset['value'])
      .toBe(current);
    await root.send();
    expect(send.mock.calls[0][0]).toMatchObject({ agent: 'cursor', model: current, effort: 'high' });
  });
  const localCursor = { ...cursor, local: true, account: 'local@example.org' };
  const separate = { ...cursor, account: '', ready: false, canSignIn: true };
  it('keeps full account labels available on hover for connected and detected apps', async () => {
    snapshot.connected = { cursor: true };
    const account = 'developer.with.a.long.login@engineering.example.org';
    const { trigger, menu } = await composerWith([{ ...localCursor, account }, { ...claude, account }]);
    trigger.click();
    const labels = menu.querySelectorAll<HTMLElement>('.gw-menu__label');
    expect(Array.from(labels, label => label.title)).toEqual([`Cursor · ${account}`, `Claude Desktop · ${account}`]);
    for (const label of labels) expect(label.textContent).toBe(label.title);
  });
  it('prefetches the bound profile before other runners finish and preserves the alternate account', async () => {
    snapshot.connected = {};
    const { fixture, root, host, pending } = await startDiscovery();
    const row = { ...pickerCursor, local: true, connected: true, alternate: separate };
    const refresh = vi.fn(async () => ({ value: { ...pickerCursor, local: true, connected: true, models: ['composer-3[]'] } }));
    window.workspace!['agent.models'] = refresh;
    pending.get('cursor')!({ value: [row] });
    await vi.waitFor(() => expect(root.app?.models).toEqual(['composer-3[]']));
    expect(root.app?.alternate).toEqual(separate);
    expect(root.app?.connected).toBe(true);
    expect(root.scanning).toBe(true);
    fixture.detectChanges();
    host.querySelector<HTMLButtonElement>('#studio-model-picker')!.click();
    fixture.detectChanges();
    expect(host.querySelector('#studio-model-picker-menu [role="status"]')).toBeNull();
    for (const [id, finish] of pending) if (id !== 'cursor') finish({ value: [] });
    await vi.waitFor(() => expect(root.scanning).toBe(false));
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ id: 'cursor' });
  });
  it('discards an old profile response when switching profiles with the same account name', async () => {
    history.replaceState(null, '', '#settings/apps');
    snapshot.connected = { cursor: true };
    const managed = { ...pickerCursor, connected: true };
    const local = { ...managed, local: true, alternate: managed };
    let finish!: (value: { value: Agent }) => void;
    const pending = new Promise<{ value: Agent }>(resolve => { finish = resolve; });
    const refresh = vi.fn().mockReturnValueOnce(pending)
      .mockResolvedValue({ value: { ...managed, models: ['managed-1[]'] } });
    window.workspace!['agent.models'] = refresh;
    window.workspace!['agent.switch'] = async () => ({ value: { ...managed, alternate: { ...local, alternate: undefined } } });
    const { root } = await composerWith([local]);
    expect(refresh).toHaveBeenCalledTimes(1);
    await root.manageApp(root.app!, 'switch');
    await vi.waitFor(() => expect(root.app?.models).toEqual(['managed-1[]']));
    finish({ value: { ...local, models: ['old-1[]'] } });
    await vi.waitFor(() => expect(root.modelsLoading(root.app!)).toBe(false));
    expect(root.app?.models).toEqual(['managed-1[]']);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
  it('uses the verified startup account without sign-in or waiting for the full scan', async () => {
    snapshot.connected = {};
    window.workspace!['agent.connect'] = vi.fn();
    const { fixture, root, host, pending } = await startDiscovery();
    pending.get('cursor')!({ value: [{ ...localCursor, connected: true, alternate: separate }] });
    await vi.waitFor(() => expect(root.app?.account).toBe(localCursor.account));
    fixture.detectChanges();
    expect(root.scanning).toBe(true);
    expect(host.querySelector('[aria-controls="studio-agent"]')?.textContent).toContain('Cursor');
    expect(host.querySelector('#app-needed')).toBeNull();
    expect(window.workspace!['agent.connect']).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    for (const [id, finish] of pending) if (id !== 'cursor') finish({ value: [] });
    await vi.waitFor(() => expect(root.scanning).toBe(false));
    expect(root.app?.id).toBe('cursor');
  });
  it('keeps earlier chats on their original account after a switch', async () => {
    const root = await setup();
    const run = { id: 'previous', agent: 'codex', accountMismatch: true } as Snapshot['runs'][number];
    snapshot.runs = [run];
    root.page = 'chat';
    root.id = run.id;
    root.draft.text = 'Keep this unsent';
    expect(root.app).toBeUndefined();
    await root.send();
    expect(send).not.toHaveBeenCalled();
    expect(root.draft.text).toBe('Keep this unsent');
    run.accountMismatch = false;
    expect(root.app?.id).toBe('codex');
  });
  it('offers a second private profile when the default is already managed', async () => {
    const root = await setup();
    const alternate = { ...separate, extra: true };
    expect(root.alternate({ ...cursor, alternate })).toBe(alternate);
    expect(root.alternate({ ...cursor, alternate: { ...localCursor, extra: true } })).toBeUndefined();
  });
  it('offers the local CLI account in the picker without starting a separate sign-in', async () => {
    const row = { ...localCursor, alternate: separate };
    const { root, fixture, menu, trigger, host } = await composerWith([row]);
    let finish!: () => void;
    const connect = vi.fn((_input: object) => new Promise<{ value: Agent }>((resolve) => {
      finish = () => resolve({ value: row });
    }));
    window.workspace!['agent.connect'] = connect;
    window.workspace!['agent.switch'] = vi.fn();
    root.append('Keep this draft');
    trigger.click();
    expect(menu.querySelector('[data-agent-action="switch"]')).toBeNull();
    const button = menu.querySelector<HTMLButtonElement>('[data-agent-id="cursor"]')!;
    expect(button.textContent).toContain(localCursor.account);
    expect(button.textContent).toContain('Use account');
    expect(connect).not.toHaveBeenCalled();
    button.click();
    fixture.detectChanges();
    expect(connect).toHaveBeenCalledExactlyOnceWith({ id: cursor.id });
    expect(host.querySelector('#app-needed')?.textContent).toContain('Connecting…');
    expect(host.querySelector('#app-needed')?.textContent).not.toContain('browser');
    snapshot.connected[cursor.id] = true;
    finish();
    await vi.waitFor(() => expect(root.draft.agent).toBe(cursor.id));
    expect(root.app?.account).toBe(localCursor.account);
    expect(root.draft.text).toBe('Keep this draft');
    expect(window.workspace!['agent.switch']).not.toHaveBeenCalled();
  });
  it('keeps the active account on cancellation or failure and switches only after verification in Settings', async () => {
    history.replaceState(null, '', '#settings/apps');
    snapshot.connected = { cursor: true, 'claude-desktop': true };
    snapshot.drafts['launch'] = { ...blank(), agent: claude.id, model: 'model-one', text: 'Unsent' };
    const local = { ...localCursor, alternate: separate };
    const managed = { ...cursor, alternate: localCursor };
    const { root, fixture, host } = await composerWith([local, claude]);
    let finish!: (result: { value?: Agent; error?: string }) => void;
    const change = vi.fn((_input: object) => new Promise<{ value?: Agent; error?: string }>((resolve) => { finish = resolve; }));
    window.workspace!['agent.switch'] = change;
    window.workspace!['agent.cancel'] = vi.fn(async () => ({ value: true }));
    const row = host.querySelector('[data-ai-app="cursor"]')!;
    const button = (action: string) => row.querySelector<HTMLButtonElement>('[data-agent-action="' + action + '"]')!;
    const current = () => root.available.find((a) => a.id === cursor.id)?.account;
    const done = async () => {
      await vi.waitFor(() => expect(root.appActions.has(cursor.id)).toBe(false));
      fixture.detectChanges();
    };
    expect(row.textContent).toContain('Signed in locally as ' + local.account);
    expect(button('switch').textContent).toBe('Sign in with another account');
    document.body.append(host);
    button('switch').focus();
    button('switch').click();
    fixture.detectChanges();
    expect(change).toHaveBeenCalledExactlyOnceWith({ id: cursor.id });
    // The steps in the browser take the place of that button, and the focus stays in the row.
    expect(button('switch')).toBeNull();
    expect(document.activeElement).toBe(button('cancel'));
    expect(row.querySelector('.gw-spinner')).not.toBeNull();
    expect(row.textContent).toContain('Follow the steps in your browser.');
    expect(current()).toBe(local.account);
    const late = finish;
    button('cancel').click();
    await done();
    expect(window.workspace!['agent.cancel']).toHaveBeenCalledExactlyOnceWith({ id: cursor.id });
    expect(current()).toBe(local.account);
    button('switch').click();
    late({ value: managed });
    finish({ error: 'AUTH_REQUIRED' });
    await done();
    expect(row.querySelector('[role="alert"]')?.textContent).toContain('did not finish');
    expect(current()).toBe(local.account);
    button('switch').click();
    finish({ value: managed });
    await done();
    expect(current()).toBe(managed.account);
    expect(button('switch').textContent).toBe('Switch to ' + local.account);
    button('switch').click();
    fixture.detectChanges();
    expect(row.textContent).toContain('Switching…');
    expect(row.textContent).not.toContain('browser');
    expect(current()).toBe(managed.account);
    finish({ value: { ...localCursor, alternate: cursor } });
    await done();
    expect(current()).toBe(local.account);
    expect(root.draft).toMatchObject({ text: 'Unsent', agent: claude.id, model: 'model-one' });
    expect(send).not.toHaveBeenCalled();
    expect(toasts()).toEqual(['Cursor connected', 'Cursor connected']);
    host.remove();
  });
  it('says in every row which account an app uses, or what it needs first', async () => {
    const root = await setup();
    const details = (over: Partial<Agent>) => root.appDetails({ ...cursor, account: 'dev@acme.example', ...over });
    expect(details({ installed: false, reason: 'Install the signed application.' })).toEqual(['Select a local installation']);
    expect(details({ ready: false, canSignIn: true, account: '', reason: 'Sign in to a separate profile.' }))
      .toEqual(['Sign in to start using this app.']);
    expect(details({ local: true })).toEqual(['Signed in locally as dev@acme.example']);
    expect(details({ extra: true })).toEqual(['Separate account · dev@acme.example']);
    expect(details({ alternate: localCursor })).toEqual(['Separate account · dev@acme.example']);
    expect(details({})).toEqual(['dev@acme.example account']);
    const reason = 'Account changed. Reconnect to confirm this account.';
    expect(details({ local: true, reconnect: true, reason })).toEqual(['Signed in locally as dev@acme.example', reason]);
    expect(details({ ready: false, runnerIssue: 'unverified', reason: 'Locate a signed copy.' })).toEqual(['Locate a signed copy.']);
  });
  it('offers the sign-in first when a connected app is signed out, and names an account it could not check', async () => {
    history.replaceState(null, '', '#settings/apps');
    snapshot.connected = { cursor: true };
    const lost = { ...separate, connected: true };
    const { root, fixture, host } = await composerWith([lost]);
    const row = () => host.querySelector<HTMLElement>('[data-ai-app="cursor"]')!;
    const shown = () => [row().querySelector('.gw-status')!.textContent!.trim(),
      row().querySelector('.gw-card__description')!.textContent,
      ...Array.from(row().querySelectorAll('button'), (b) => [b.textContent!.trim(), b.dataset['agentAction']])];
    const signIn = vi.fn(async () => {
      window.workspace!['agent.list'] = async () => ({ value: [{ ...cursor, connected: true }] });
      return { value: { ...cursor, connected: true } };
    });
    window.workspace!['agent.connect'] = signIn;
    expect(shown()).toEqual(['Sign in', 'Sign in to start using this app.', ['Disconnect', undefined], ['Sign in', 'connect']]);
    const [leave, main] = Array.from(row().querySelectorAll('button'));
    leave.click();
    fixture.detectChanges();
    expect(host.querySelector('dialog[open]')?.getAttribute('aria-label')).toBe('Disconnect Cursor?');
    root.close();
    main.click();
    await vi.waitFor(() => expect(root.appActions.size).toBe(0));
    fixture.detectChanges();
    expect(signIn).toHaveBeenCalledExactlyOnceWith({ id: 'cursor' });
    expect(shown()).toEqual(['Connected', cursor.account + ' account', ['Disconnect', undefined]]);

    // The account of the CLI is signed in, but nobody could ask it. A second sign-in is only the other way.
    const reason = 'The runner did not confirm the current account. Check its sign-in and scan again.';
    const unconfirmed = { ...localCursor, account: '', ready: false, connected: true, reason, alternate: separate };
    window.workspace!['agent.list'] = async () => ({ value: [unconfirmed] });
    await root.rescan();
    fixture.detectChanges();
    expect(shown()).toEqual(['Check account', reason, ['Sign in with another account', 'switch'], ['Disconnect', undefined]]);
  });
  it('tells what a scan has brought until something else changes, and keeps the focus on its button', async () => {
    history.replaceState(null, '', '#settings/apps');
    snapshot.connected = { cursor: true };
    const { root, fixture, host } = await composerWith([cursor, { ...claude, installed: false }]);
    document.body.append(host);
    const button = host.querySelector<HTMLButtonElement>('#app-scan')!;
    const summary = () => host.querySelector('#ai-apps [role="status"]')!.textContent!.trim().replace(/\s+/g, ' ');
    expect(summary()).toBe('1 found · 1 connected');
    let finish!: (apps: Agent[]) => void;
    const list = vi.fn(() => new Promise<{ value: Agent[] }>((resolve) => { finish = (value) => resolve({ value }); }));
    window.workspace!['agent.list'] = list;
    const scan = async (apps: Agent[]) => {
      button.focus();
      button.click();
      button.click();
      fixture.detectChanges();
      expect(summary()).toBe('Looking for apps…');
      expect([button.getAttribute('aria-disabled'), button.disabled]).toEqual(['true', false]);
      expect(document.activeElement).toBe(button);
      finish(apps);
      await vi.waitFor(() => expect(root.scanning).toBe(false));
      await vi.waitFor(() => { fixture.detectChanges(); expect(root.scanResult).not.toBe(''); });
    };
    await scan([cursor, claude]);
    expect(summary()).toBe('2 found · 1 connected · 1 newly found');
    await scan([cursor, claude]);
    expect(summary()).toBe('2 found · 1 connected · Scan complete');
    expect(list).toHaveBeenCalledTimes(2);
    window.workspace!['agent.connect'] = async () => {
      snapshot.connected[claude.id] = true;
      return { value: { ...claude, connected: true } };
    };
    host.querySelector<HTMLButtonElement>('[data-ai-app="claude-desktop"] [data-agent-action="connect"]')!.click();
    await vi.waitFor(() => expect(toasts()).toEqual(['Claude Desktop connected']));
    fixture.detectChanges();
    expect(summary()).toBe('2 found · 2 connected');
    window.workspace!['agent.list'] = async () => ({ error: 'UNAVAILABLE' });
    await root.rescan();
    fixture.detectChanges();
    expect(summary()).toBe('2 found · 2 connected');
    expect(host.querySelector('#ai-apps [role="alert"]')?.textContent).toContain('Some apps could not be checked.');
    host.remove();
  });
  it('names the person of the connected account, and nobody without one', async () => {
    const binding = { id: 'b', provider: 'jira', host: 'acme.atlassian.net', account: 'Alex Morgan', scopes: ['PAY'],
      checked: 'today', pending: false };
    const person = { name: 'Alex Morgan', workspace: 'acme', account: 'alex@acme.example' };
    let bindings: object[] = [];
    const read = vi.fn(async () => ({ value: { ...snapshot, ...(bindings.length ? { identity: person } : {}) } }));
    window.workspace!['workspace.snapshot'] = read;
    window.workspace!['integration.status'] = async () => ({ value: bindings });
    window.workspace!['issue.list'] = async () => ({ value: { issues: [], partial: false } });
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    const host = fixture.nativeElement as HTMLElement;
    document.body.append(host);
    const button = () => host.querySelector<HTMLButtonElement>('[data-action="account"]')!;
    const shown = () => host.querySelector('dialog[open]')!;
    const rows = () => Array.from(shown().querySelectorAll('.gw-kv__value'), (value) => value.textContent!.trim());
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(root.tickets.ready()).toBe(true);
      expect(button().getAttribute('aria-label')).toBe('Account: Local workspace This computer');
    });
    expect(button().querySelector('.gw-avatar')?.textContent).toBe('GR');
    const reads = read.mock.calls.length;
    bindings = [binding];
    await root.tickets.refresh();
    // The names come from the core as soon as the account is there.
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(button().textContent).toContain('Alex Morgan');
    });
    expect(read.mock.calls.length).toBe(reads + 1);
    expect(button().getAttribute('aria-label')).toBe('Account: Alex Morgan acme');
    expect(button().querySelector('.gw-avatar')?.textContent).toBe('AM');
    button().click();
    fixture.detectChanges();
    expect(shown().querySelector('h2')?.textContent).toBe('Alex Morgan');
    expect(rows()).toEqual(['acme', 'alex@acme.example']);
    expect(shown().querySelector('.studio-form a')?.getAttribute('href')).toBe('#settings');
    shown().querySelector<HTMLButtonElement>('.gw-dialog__footer .gw-btn')!.click();
    bindings = [];
    await root.tickets.refresh();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(button().textContent).toContain('Local workspace');
    });
    host.remove();
  });
  it('asks before it disconnects an app, and needs no other scan for it', async () => {
    history.replaceState(null, '', '#settings/apps');
    snapshot.connected = { cursor: true, 'claude-desktop': true };
    const run = {
      title: 'Check the imports', ticket: '', linked: '', project: '', agent: claude.id, model: '', effort: '',
      mode: 'manual', revision: 1, branch: '', base: '', repository: '', tokens: 0, updated: '2026-12-01T00:00:00Z',
    };
    snapshot.runs = [
      { ...run, id: 'r1', status: 'Running' }, { ...run, id: 'r2', status: 'Needs you' },
      { ...run, id: 'r3', status: 'In review' }, { ...run, id: 'r4', status: 'Running', agent: cursor.id },
    ];
    const { root, fixture, host } = await composerWith([claude, cursor]);
    document.body.append(host);
    const list = vi.fn(async () => ({ value: [claude, cursor] }));
    const disconnect = vi.fn(async (_input: object): Promise<{ value?: boolean; error?: string }> => {
      delete snapshot.connected[claude.id];
      return { value: true };
    });
    window.workspace!['agent.list'] = list;
    window.workspace!['agent.disconnect'] = disconnect;
    const button = host.querySelector<HTMLButtonElement>('[data-ai-app="claude-desktop"] > button')!;
    const question = () => host.querySelector<HTMLDialogElement>('dialog[open]');
    const asked = () => question()?.textContent?.replace(/\s+/g, ' ');
    const answer = (label: string) =>
      Array.from(question()!.querySelectorAll('button')).find((b) => b.textContent!.trim() === label)!;
    expect([button.textContent!.trim(), button.getAttribute('aria-label'), button.getAttribute('aria-haspopup')])
      .toEqual(['Disconnect', 'Disconnect Claude Desktop', 'dialog']);
    // Only the answer may reach the desktop, which looks for these attributes on the pressed button.
    expect(button.dataset['agentAction']).toBeUndefined();
    button.focus();
    button.click();
    fixture.detectChanges();
    expect(question()?.getAttribute('aria-label')).toBe('Disconnect Claude Desktop?');
    expect(asked()).toContain('Your account stays signed in.');
    expect(asked()).toContain('2 runs are still working and will stop.');
    expect(document.activeElement).toBe(answer('Cancel'));
    answer('Cancel').click();
    fixture.detectChanges();
    expect(question()).toBeNull();
    expect(disconnect).not.toHaveBeenCalled();
    button.click();
    fixture.detectChanges();
    expect({ ...answer('Disconnect').dataset }).toEqual({ agentId: claude.id, agentAction: 'disconnect' });
    answer('Disconnect').click();
    expect(disconnect).toHaveBeenCalledExactlyOnceWith({ id: claude.id });
    fixture.detectChanges();
    expect(question()).toBeNull();
    await vi.waitFor(() => expect(root.appActions.has(claude.id)).toBe(false));
    fixture.detectChanges();
    expect(button.textContent!.trim()).toBe('Connect');
    expect(root.available.map((a) => a.id)).toEqual([cursor.id]);
    expect(list).not.toHaveBeenCalled();
    expect(toasts()).toEqual(['Claude Desktop disconnected']);
    // A refused request leaves the app connected and says why.
    disconnect.mockResolvedValueOnce({ error: 'DENIED' });
    host.querySelector<HTMLButtonElement>('[data-ai-app="cursor"] > button')!.click();
    fixture.detectChanges();
    expect(asked()).toContain('1 run is still working and will stop.');
    answer('Disconnect').click();
    await vi.waitFor(() => expect(root.appErrors.has(cursor.id)).toBe(true));
    expect(root.available.map((a) => a.id)).toEqual([cursor.id]);
    expect(toasts()).toHaveLength(1);
    host.remove();
  });
  it('does not offer a switch to a nested, unrelated or unverified account', async () => {
    const root = await setup();
    for (const alternate of [claude, localCursor, { ...cursor, alternate: localCursor }, { ...cursor, account: '' },
      { ...cursor, runnerIssue: 'unverified' as const }]) {
      expect(root.alternate({ ...localCursor, alternate })).toBeUndefined();
    }
  });
  it('connects a detected app from the menu, selects its verified account and keeps the unsent draft', async () => {
    snapshot.connected = {};
    const apps: Agent[] = [signedOut, { ...signedOut, id: 'cursor', name: 'Cursor', installed: false }];
    const login = vi.fn(async (_input: object) => {
      snapshot.connected[claude.id] = true;
      apps[0] = claude;
      return { value: true };
    });
    const save = vi.fn(async (_input: object) => ({ value: 1 }));
    window.workspace!['agent.connect'] = login;
    window.workspace!['draft.save'] = save;
    const { fixture, root, trigger, menu } = await composerWith(apps);
    root.append('Unsaved prompt');
    expect(trigger.textContent).toContain('Choose app');
    trigger.click();
    expect(menu.hidden).toBe(false);
    expect(menu.querySelectorAll('button')).toHaveLength(1);
    expect(menu.querySelector('a')?.getAttribute('href')).toBe('#settings/apps');
    expect(login).not.toHaveBeenCalled();
    menu.querySelector<HTMLButtonElement>('[data-agent-action="connect"]')!.click();
    expect(login).toHaveBeenCalledExactlyOnceWith({ id: claude.id });
    expect(menu.hidden).toBe(true);
    await vi.waitFor(() => expect(root.draft.agent).toBe(claude.id));
    fixture.detectChanges();
    expect(trigger.title).toBe('Claude Desktop · developer@example.org');
    expect(menu.querySelector('[aria-checked="true"]')?.textContent).toContain(trigger.title);
    expect(save).toHaveBeenLastCalledWith({
      id: 'launch', draft: expect.objectContaining({ text: 'Unsaved prompt', agent: claude.id }),
    });
    expect(root.page).toBe('home');
    expect(send).not.toHaveBeenCalled();
  });
  it('keeps the returned account when a scan started before connect finishes late', async () => {
    const { root } = await composerWith([signedOut]);
    let finish!: () => void;
    window.workspace!['agent.list'] = () => new Promise((resolve) => { finish = () => resolve({ value: [signedOut] }); });
    const scan = root.scan();
    window.workspace!['agent.connect'] = async () => {
      snapshot.connected[claude.id] = true;
      return { value: claude };
    };
    await root.connectFromPicker(root.detected[0]);
    expect(root.app).toMatchObject(claude);
    finish();
    await scan;
    expect(root.app).toMatchObject(claude);
  });
  it('refreshes a stale sign-in and shows the detected account for explicit confirmation', async () => {
    const { fixture, root, host } = await composerWith([signedOut]);
    const list = vi.fn(async (_input: object) => ({ value: [claude] }));
    window.workspace!['agent.list'] = list;
    const login = vi.fn(async (_input: object) => ({ error: 'STALE' }));
    window.workspace!['agent.connect'] = login;
    await root.connectFromPicker(signedOut);
    fixture.detectChanges();
    expect(list).toHaveBeenCalledExactlyOnceWith({ id: claude.id });
    expect(login).toHaveBeenCalledTimes(1);
    const notice = host.querySelector('#app-needed')!;
    expect(notice.textContent).toContain('developer@example.org');
    expect(notice.textContent).toContain('Review the current account');
    expect(notice.querySelector('button')?.textContent).toBe('Connect');
    expect(root.draft.agent).toBe('');
    expect(root.available).toHaveLength(0);
  });
  it('explains a completed sign-in without a verified account', async () => {
    const { root } = await composerWith([signedOut]);
    window.workspace!['agent.connect'] = async () => ({ error: 'ACCOUNT_UNVERIFIED' });
    await root.connectFromPicker(signedOut);
    expect(root.appErrors.get(claude.id)).toContain('Choose Scan again in AI apps');
    expect(root.available).toHaveLength(0);
    window.workspace!['agent.list'] = async () => ({ value: [claude] });
    await root.scan();
    expect(root.appErrors.has(claude.id)).toBe(false);
    expect(root.available).toHaveLength(0);
  });
  it('cancels browser sign-in inline and retries without leaving the composer', async () => {
    snapshot.connected = {};
    const login = vi.fn().mockReturnValueOnce(new Promise(() => {})).mockResolvedValue({ error: 'EXPIRED' });
    const cancel = vi.fn(async (_input: object) => ({ value: true }));
    window.workspace!['agent.connect'] = login;
    window.workspace!['agent.cancel'] = cancel;
    const { fixture, root, host, trigger, menu } = await composerWith([signedOut]);
    root.append('Keep this draft');
    const connect = () => {
      trigger.click();
      menu.querySelector<HTMLButtonElement>('[data-agent-action="connect"]')!.click();
      fixture.detectChanges();
    };
    connect();
    expect(menu.textContent).toContain('Cancel');
    const notice = () => host.querySelector('#app-needed');
    expect(notice()?.querySelector('.gw-spinner--sm')).not.toBeNull();
    expect(notice()?.textContent).toContain('Signing in… Follow the steps in your browser.');
    await root.send();
    expect(location.hash).toBe('#home');
    host.querySelector<HTMLButtonElement>('#app-needed [data-agent-action="cancel"]')!.click();
    fixture.detectChanges();
    expect(notice()?.textContent).toContain('Cancelling…');
    expect(notice()?.querySelector('.gw-spinner')).toBeNull();
    await vi.waitFor(() => expect(root.pickerNotice).toBeUndefined());
    expect(cancel).toHaveBeenCalledWith({ id: claude.id });
    fixture.detectChanges();
    expect(notice()?.querySelector('.gw-spinner')).toBeNull();
    connect();
    await vi.waitFor(() => expect(root.appErrors.get(claude.id)).toContain('timed out'));
    fixture.detectChanges();
    expect(notice()?.querySelector('.gw-spinner')).toBeNull();
    expect(notice()?.textContent).not.toContain('Follow the steps');
    host.querySelector<HTMLButtonElement>('#app-needed [data-agent-action="connect"]')!.click();
    expect(login).toHaveBeenCalledTimes(3);
    expect(root.draft.text).toBe('Keep this draft');
    expect(send).not.toHaveBeenCalled();
  });
  it('shows sign-in progress through discovery and clears it before refreshing the linked account', async () => {
    snapshot.connected = {};
    const apps: Agent[] = [{ ...cursor, ready: false, canSignIn: true, account: '' }];
    const { fixture, root, trigger, menu, host } = await composerWith(apps);
    let finish!: () => void;
    window.workspace!['agent.connect'] = () => new Promise((resolve) => { finish = () => resolve({ value: true }); });
    trigger.click();
    menu.querySelector<HTMLButtonElement>('[data-agent-action="connect"]')!.click();
    apps[0] = cursor;
    await root.scan();
    fixture.detectChanges();
    expect(host.querySelector('#app-needed .gw-spinner--sm')).not.toBeNull();
    let refresh!: () => void;
    window.workspace!['workspace.snapshot'] = () => new Promise((resolve) => { refresh = () => resolve({ value: snapshot }); });
    finish();
    await vi.waitFor(() => expect(root.appActions.get(cursor.id)?.action).toBe('refresh'));
    fixture.detectChanges();
    expect(host.querySelector('#app-needed')?.textContent).toContain('Refreshing…');
    expect(host.querySelector('#app-needed .gw-spinner')).toBeNull();
    snapshot.connected[cursor.id] = true;
    refresh();
    await vi.waitFor(() => expect(root.draft.agent).toBe(cursor.id));
    fixture.detectChanges();
    expect(host.querySelector('#app-needed')).toBeNull();
  });
  it('keeps an explicit choice and its model when an earlier login finishes during discovery', async () => {
    const codex = { ...claude, id: 'codex', name: 'Codex', desktop: false };
    const apps: Agent[] = [signedOut, codex];
    const { fixture, root, trigger, menu } = await composerWith(apps);
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => { finish = resolve; });
    window.workspace!['agent.connect'] = async () => {
      await waiting;
      snapshot.connected[claude.id] = true;
      apps[0] = claude;
      return { value: true };
    };
    root.draft.model = 'model-one';
    root.draft.effort = 'high';
    const pending = root.connectFromPicker(signedOut);
    fixture.detectChanges();
    trigger.click();
    menu.querySelector<HTMLButtonElement>('[role="menuitemradio"]')!.click();
    const scan = root.scan();
    finish();
    await Promise.all([pending, scan]);
    expect(root.available).toHaveLength(2);
    expect(root.draft).toMatchObject({ agent: 'codex', model: 'model-one', effort: 'high' });
    expect(root.pickerNotice).toBeUndefined();
  });
  it('offers setup for a missing CLI and only management if no apps were detected', async () => {
    const copilot: Agent = {
      ...signedOut, id: 'copilot', name: 'GitHub Copilot', canSignIn: false, runnerIssue: 'missing',
    };
    const { fixture, root, menu } = await composerWith([copilot]);
    expect(menu.querySelector('button')?.textContent).toContain('Set up');
    expect(menu.querySelector('[data-agent-action="connect"]')).toBeNull();
    window.workspace!['agent.list'] = async () => ({ value: [{ ...copilot, installed: false }] });
    await root.scan();
    fixture.detectChanges();
    expect(menu.querySelector('button, [role="separator"]')).toBeNull();
    expect(menu.querySelector('a')?.textContent).toContain('Manage AI apps');
  });
  it('keeps other app controls and scanning available while browser login is pending', async () => {
    history.replaceState(null, '', '#settings/apps');
    const signingIn = { ...claude, ready: false, canSignIn: true };
    const apps = [signingIn, { ...signingIn, id: 'cursor', name: 'Cursor' }];
    window.workspace!['agent.list'] = async () => ({ value: apps });
    let finish!: (response: { error: string }) => void;
    const login = vi.fn(() => new Promise<{ error: string }>((resolve) => { finish = resolve; }));
    const cancel = vi.fn(async (_input: object) => ({ value: true }));
    window.workspace!['agent.connect'] = login;
    window.workspace!['agent.cancel'] = cancel;
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    await vi.waitFor(() => expect(root.apps).toHaveLength(2));
    fixture.detectChanges();
    const get = (selector: string): HTMLButtonElement => fixture.nativeElement.querySelector(selector);
    const button = (action: string) => get('[data-agent-id="claude-desktop"][data-agent-action="' + action + '"]');
    const spinner = () => get('[data-ai-app="claude-desktop"] .gw-status .gw-spinner--sm');
    expect(spinner()).toBeNull();
    button('connect').click();
    fixture.detectChanges();
    expect(spinner()).not.toBeNull();
    expect(get('[data-ai-app="claude-desktop"] [role="status"]').textContent).toContain('Follow the steps in your browser.');
    expect(get('[data-ai-app="cursor"] .gw-spinner')).toBeNull();
    expect(login).toHaveBeenCalledTimes(1);
    expect(root.busy).toBe(false);
    expect(get('#app-scan').disabled).toBe(false);
    expect(get('[data-agent-id="cursor"][data-agent-action="connect"]').disabled).toBe(false);
    expect(button('cancel').disabled).toBe(false);
    button('cancel').click();
    await vi.waitFor(() => expect(root.appActions.has(claude.id)).toBe(false));
    expect(cancel).toHaveBeenCalledWith({ id: claude.id });
    fixture.detectChanges();
    expect(spinner()).toBeNull();
    const stale = finish;
    button('connect').click();
    expect(login).toHaveBeenCalledTimes(2);
    stale({ error: 'CANCELLED' });
    await Promise.resolve();
    expect(root.appActions.get(claude.id)?.action).toBe('connect');
    expect(root.appErrors.has(claude.id)).toBe(false);
    fixture.detectChanges();
    expect(spinner()).not.toBeNull();
    finish({ error: 'EXPIRED' });
    await vi.waitFor(() => expect(root.appActions.has(claude.id)).toBe(false));
    fixture.detectChanges();
    expect(spinner()).toBeNull();
    expect(button('connect').disabled).toBe(false);
    expect(root.appErrors.get(claude.id)).toContain('timed out');
    button('connect').click();
    expect(root.appErrors.has(claude.id)).toBe(false);
    finish({ error: 'AUTH_REQUIRED' });
    await vi.waitFor(() => expect(root.appErrors.get(claude.id)).toContain('did not finish'));
    expect(root.appErrors.has('cursor')).toBe(false);
  });
  it('omits manual launch and empty toolbars for every desktop runner', async () => {
    history.replaceState(null, '', '#settings/apps');
    snapshot.connected = {};
    const apps = ['claude-desktop', 'codex', 'antigravity', 'cursor', 'copilot'].map((id) => ({
      ...claude, id, desktop: id !== 'codex', ready: false, canSignIn: true, account: '',
    }));
    window.workspace!['agent.list'] = async () => ({ value: apps });
    const fixture = TestBed.createComponent(Workspace);
    await vi.waitFor(() => expect(fixture.componentInstance.apps).toHaveLength(5));
    fixture.detectChanges();
    const list = fixture.nativeElement.querySelector('.studio-apps');
    expect(list.querySelectorAll('[data-agent-action="connect"]')).toHaveLength(5);
    expect(list.querySelector('[data-agent-action="open"]')).toBeNull();
    expect(list.querySelector('.gw-card__heading .gw-toolbar')).toBeNull();
    expect(list.textContent).not.toContain('Open application');
    const build = (version: string, size: number) => ({ version, size, source: 'example.org' });
    const reason = 'To run tasks, install the CLI here or locate it on this computer.';
    const missing: Agent[] = apps.map((app) => {
      const lost = { ...app, canSignIn: false, version: undefined, reason };
      if (app.id === 'copilot') return { ...lost, install: build('1.0.129', 173_759_084) };
      if (app.id === 'codex') return { ...lost, installed: false, install: build('0.173.0', 171_353_530) };
      if (app.id !== 'cursor') return app;
      return { ...app, version: '2026.12.20-aaaaaaa', install: build('2026.12.15-99da7c2', 169_836_000) };
    });
    window.workspace!['agent.list'] = async () => ({ value: missing });
    await fixture.componentInstance.scan();
    fixture.detectChanges();
    const button = (id: string) =>
      fixture.nativeElement.querySelector(`[data-ai-app="${id}"] [data-agent-action="install"]`) as HTMLElement | null;
    expect(button('copilot')?.textContent).toBe('Install CLI 1.0.129 · 174 MB');
    // Codex needs no desktop app, and a CLI that works gets the version that GateRook was tried with.
    expect(button('codex')?.textContent).toBe('Install CLI 0.173.0 · 171 MB');
    expect(button('codex')?.closest('li')?.textContent).toContain(reason);
    expect(button('cursor')?.textContent).toBe('Use tested CLI 2026.12.15 · 170 MB');
    expect(button('cursor')?.title).toMatch(/^From example\.org\./);
    expect(button('antigravity')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-agent-action="open"]')).toBeNull();
  });
  it('installs a runner only by provider ID, without connecting', async () => {
    const root = await setup();
    const app = { ...claude, id: 'copilot', ready: false };
    const install = vi.fn(async (_input: object) => ({ value: true }));
    window.workspace!['agent.install'] = install;
    await root.manageApp(app, 'install');
    expect(install).toHaveBeenCalledWith({ id: 'copilot' });
    for (const [error, words] of [
      ['UNAVAILABLE', /did not finish/],
      ['INTEGRITY', /not what its vendor published/],
    ] as const) {
      window.workspace!['agent.install'] = async () => ({ error });
      await root.manageApp(app, 'install');
      expect(root.appErrors.get('copilot')).toMatch(words);
      expect(root.appActions.has('copilot')).toBe(false);
    }
    expect(root.app?.id).toBe('codex');
    expect(snapshot.connected['copilot']).toBeFalsy();
    expect(send).not.toHaveBeenCalled();
  });
  it('keeps a single unsent draft across Home and New chat', async () => {
    const root = await setup();
    root.append('Check this change');
    history.replaceState(null, '', '#new');
    root.route();
    expect(root.draft.text).toBe('Check this change');
    expect(send).not.toHaveBeenCalled();
  });
  it('waits for a deliberate tracking choice and sends once even when the hub is offline', async () => {
    const root = await setup();
    root.tickets.bindings.set([
      {
        id: 'gh',
        provider: 'github',
        host: 'github.com',
        account: 'sample',
        scopes: ['example/api'],
        checked: 'today',
        pending: false,
      },
    ]);
    root.append('Review my branch');
    await root.send();
    expect(root.choosing).toBe(true);
    expect(send).not.toHaveBeenCalled();
    await Promise.all([root.send(), root.send()]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      text: 'Review my branch',
      mode: 'manual',
      draftID: 'launch',
      draftRevision: 1,
      checkouts: [],
    });
    expect(send.mock.calls[0][0]).not.toHaveProperty('queue');
    expect(root.choosing).toBe(false);
    // Without a ticket system there is nothing to choose.
    history.replaceState(null, '', '#new');
    root.route();
    root.tickets.bindings.set([]);
    root.append('Review it again');
    await root.send();
    expect(send).toHaveBeenCalledTimes(2);
  });
  describe('with a new ticket', () => {
    const issue: Issue = {
      id: 'b.10004', source: 'jira', scope: 'PAY', key: 'PAY-400', title: 'Retry failed webhooks', status: 'To do',
      type: 'Bug', phase: 'todo', revision: '1', description: 'Retry them.', comments: [], transitions: [],
    };
    // Jira answers with little more than the key.
    const reply = { id: issue.id, source: issue.source, scope: issue.scope, key: issue.key, title: issue.title };
    const call = vi.fn(async (_input: object): Promise<{ value: unknown } | { error: string }> => ({ value: true }));
    beforeEach(() => {
      call.mockClear();
      snapshot.folders = { api: 'API', web: 'Web' };
      snapshot.projects = ['api', 'web'].map((id) => ({
        ...project, id, name: id.toUpperCase(), folders: [id], sources: ['jira:' + (id === 'api' ? 'PAY' : 'WEB')],
      }));
      Object.assign(window.workspace!, {
        'integration.status': async () => ({
          value: [{ id: 'b', provider: 'jira', host: 'example.atlassian.net', account: 'demo', scopes: ['PAY', 'WEB'],
            checked: 'today', pending: false }],
        }),
        'issue.list': async () => ({ value: { issues: [], partial: false } }),
        'issue.get': async () => ({ value: issue }),
        'repository.branches': async () => ({
          value: { branch: 'main', head: 'aaa', branches: ['main'], heads: { main: 'aaa' }, dirty: false },
        }),
      });
    });
    async function ready(text = '') {
      const root = await setup();
      await vi.waitFor(() => expect(root.tickets.bindings()).toHaveLength(1));
      root.append(text);
      return root;
    }
    function visit(root: Workspace, page: string) {
      history.replaceState(null, '', '#' + page);
      root.route();
    }
    describe('asks before the first message of a chat', () => {
      async function ask(text = 'Retry the webhooks') {
        const fixture = TestBed.createComponent(Workspace);
        const root = fixture.componentInstance;
        const host = fixture.nativeElement as HTMLElement;
        document.body.append(host);
        onTestFinished(() => host.remove());
        await vi.waitFor(() => expect(root.tickets.bindings()).toHaveLength(1));
        await vi.waitFor(() => expect(root.app?.id).toBe('codex'));
        root.append(text);
        await root.branches;
        fixture.detectChanges();
        const get = (selector: string) => host.querySelector<HTMLElement>(selector);
        const press = (key: string, from = document.activeElement!) => {
          from.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
          fixture.detectChanges();
        };
        const answers = () => Array.from(host.querySelectorAll<HTMLElement>('#launch-choice button'));
        const named = (name: string) => answers().find((b) => b.textContent!.trim() === name)!;
        press('Enter', get('#prompt')!);
        expect(answers().map((b) => b.textContent!.trim())).toEqual([
          'Create ticket', 'Link ticket', 'Continue without a ticket',
        ]);
        expect(document.activeElement).toBe(get('#continue'));
        return { root, fixture, get, press, answers, named };
      }
      it('and leads through the answers and back to the text with the keyboard', async () => {
        const { root, fixture, get, press, answers, named } = await ask();
        // Nothing else on the page sends the message or leads to a ticket meanwhile.
        expect(get('#send, .studio-scope [data-action]')).toBeNull();
        expect(root.contextLink).toBe('');
        press('ArrowRight');
        expect(document.activeElement).toBe(named('Create ticket'));
        press('ArrowLeft');
        press('ArrowLeft');
        expect(document.activeElement).toBe(named('Link ticket'));
        press('Escape');
        expect(answers()).toEqual([]);
        await vi.waitFor(() => expect(document.activeElement).toBe(get('#prompt')));
        expect(root.draft.text).toBe('Retry the webhooks');
        // The next Enter asks again, and the rest of a double click on Send leaves the question open.
        press('Enter');
        const back = get('[aria-label="Back to editing (Esc)"]')!;
        const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail: 2 });
        back.dispatchEvent(down);
        back.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
        fixture.detectChanges();
        expect(answers()).toHaveLength(3);
        // The focus stays where another Enter goes on.
        expect(down.defaultPrevented).toBe(true);
        back.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
        fixture.detectChanges();
        expect(answers()).toEqual([]);
        expect(send).not.toHaveBeenCalled();
      });
      it('and sends these words without a ticket, also when they ask for one', async () => {
        const { root, fixture, get } = await ask();
        root.draft.text = 'Create a ticket: retry the webhooks';
        fixture.detectChanges();
        get('#continue')!.click();
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        expect(send.mock.calls[0][0]).toMatchObject({ text: 'Create a ticket: retry the webhooks', ticket: '' });
        expect(root.creating).toBeUndefined();
      });
      it('and links a ticket to the words, which wait for the start', async () => {
        const { root, fixture, get, answers, named } = await ask();
        named('Link ticket').click();
        fixture.detectChanges();
        expect(root.dialog).toBe('Link a ticket');
        // Without a ticket the question stays.
        root.close();
        fixture.detectChanges();
        expect(answers()).toHaveLength(3);
        root.selectIssue(reply as Issue);
        root.change.markForCheck();
        fixture.detectChanges();
        expect(answers()).toEqual([]);
        expect(get('#send')?.getAttribute('aria-label')).toBe('Start agent');
        expect(root.draft).toMatchObject({ ticket: issue.id, text: 'Retry the webhooks' });
        expect(send).not.toHaveBeenCalled();
      });
      it('and keeps the question for a person who closes the window that a command opens', async () => {
        const { root, fixture, get, press, answers } = await ask();
        press('Escape');
        await vi.waitFor(() => expect(document.activeElement).toBe(get('#prompt')));
        root.draft.text = 'Create a ticket: retry the webhooks';
        root.change.markForCheck();
        fixture.detectChanges();
        get('#send')!.focus();
        get('#send')!.click();
        await vi.waitFor(() => expect(get('gw-new-ticket dialog')).not.toBeNull());
        expect(root.creating).toMatchObject({ purpose: 'attach', text: 'retry the webhooks' });
        expect(answers()).toHaveLength(3);
        root.creating = undefined;
        get('#continue')!.click();
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        expect(send.mock.calls[0][0]).toMatchObject({ text: 'Create a ticket: retry the webhooks', ticket: '' });
      });
      it('and again on another page or for another text', async () => {
        const { root, fixture, press, answers, get } = await ask();
        visit(root, 'new');
        fixture.detectChanges();
        expect(answers()).toEqual([]);
        expect(root.draft.text).toBe('Retry the webhooks');
        press('Enter', get('#prompt')!);
        expect(answers()).toHaveLength(3);
        const text = get('#prompt') as HTMLTextAreaElement;
        text.value = '';
        text.dispatchEvent(new Event('input', { bubbles: true }));
        fixture.detectChanges();
        expect(answers()).toEqual([]);
      });
    });
    it('loads small models for the remembered drafting app without switching the chat', async () => {
      snapshot.connected['cursor'] = true;
      snapshot.drafts['launch'] = { ...blank(), agent: 'codex', text: 'Keep the chat' };
      const codex = { ...claude, id: 'codex', name: 'Codex', desktop: false };
      const model = { id: 'claude-haiku-5-5', label: 'Haiku 5.5' };
      const read = vi.fn(async () => ({
        value: { ...pickerCursor, models: ['claude-haiku-5-5[]'], draftModels: [model] },
      }));
      window.workspace!['agent.models'] = read;
      window.workspace!['preferences.get'] = async (input) => ({
        value: (input as { id: string }).id === 'ticketDrafter' ? { agent: 'cursor', model: model.id } : null,
      });
      const { root, fixture, host } = await composerWith([codex, pickerCursor]);
      await vi.waitFor(() => expect(root.tickets.bindings()).toHaveLength(1));
      fixture.detectChanges();
      host.querySelector<HTMLButtonElement>('#quick-task')!.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(host.querySelector('[aria-controls="draft-model"]')?.textContent).toContain('Haiku 5.5');
      });
      expect(read).toHaveBeenCalledExactlyOnceWith({ id: 'cursor' });
      expect(root.draft).toMatchObject({ agent: 'codex', text: 'Keep the chat' });
      expect(root.creating?.worker?.agent).toBe('codex');
    });
    it('shows unsent words only to the window that opens next to them', async () => {
      const root = await ready('Private words');
      root.files = [{ id: 'f1', name: 'trace.txt', size: 1 }];
      root.newTicket();
      expect(root.creating).toMatchObject({
        purpose: 'attach', text: 'Private words', files: root.files, preferred: 'codex', drafted: true,
        apps: [{ id: 'codex', label: 'Codex' }], worker: { agent: 'codex', mode: 'Manual' },
      });
      for (const [path, sources] of [
        ['tasks', []],
        ['settings', []],
        ['project/web', ['jira:WEB']],
      ] as const) {
        history.replaceState(null, '', '#' + path);
        root.route();
        expect(root.creating).toBeUndefined();
        root.newTicket();
        expect(root.creating).toMatchObject({ purpose: 'list', sources, text: '', files: [], drafted: false });
      }
    });
    it('says what comes next after a task was chosen for a new chat', async () => {
      const root = await ready();
      const say = vi.spyOn(TestBed.inject(Announcer), 'announce');
      root.selectIssue(reply as Issue);
      expect(say).toHaveBeenLastCalledWith(
        issue.key + ' selected. Press Enter to start with the task or add instructions.',
      );
      // Two projects take this task, so nothing can start before the person has chosen one.
      snapshot.projects[1].sources = ['jira:PAY'];
      root.detach();
      root.selectIssue(reply as Issue);
      expect(root.draft.project).toBe(UNDECIDED);
      expect(say).toHaveBeenLastCalledWith(issue.key + ' selected.');
    });
    it('leaves a chosen task on its page and takes the rest of the unsent chat along', async () => {
      const save = vi.fn(async (_input: object) => ({ value: 1 }));
      window.workspace!['draft.save'] = save;
      const root = await ready('Look at this first');
      root.attach([{ id: 'f1', name: 'trace.txt', size: 1 }]);
      root.selectProject('web');
      await root.branches;
      root.setRepos(root.selections.map((row) => ({ ...row, direct: true })));
      const chat = { ticket: '', project: 'web', text: 'Look at this first' };
      for (const page of ['new', 'home', 'tasks', 'new']) {
        root.selectIssue(reply as Issue);
        expect(root.draft).toMatchObject({ ...chat, ticket: issue.id, project: 'api' });
        visit(root, page);
        expect(root.draft).toMatchObject(chat);
        await vi.waitFor(() => expect(save.mock.lastCall?.[0]).toMatchObject({ id: 'launch', draft: chat }));
      }
      await root.branches;
      expect(root.selections).toMatchObject([{ id: 'web', direct: true }]);
      expect(root.files).toHaveLength(1);
      expect(send).not.toHaveBeenCalled();
    });
    it('keeps the task of a message that is on its way when the person goes on to another page', async () => {
      const root = await ready();
      const reading = Promise.all([window.workspace!['repository.branches']({ id: 'api' })]);
      let read = () => {};
      window.workspace!['repository.branches'] = async () => {
        await new Promise<void>((resolve) => (read = resolve));
        return (await reading)[0];
      };
      root.selectIssue(reply as Issue);
      const sent = root.send();
      visit(root, 'tasks');
      read();
      await vi.waitFor(() => {
        read();
        expect(send).toHaveBeenCalledOnce();
      });
      await sent;
      expect(send.mock.calls[0][0]).toMatchObject({ ticket: issue.id, project: 'api', checkouts: [{ id: 'api' }] });
      visit(root, 'new');
      expect(root.draft).toMatchObject({ ticket: '', project: 'api', text: '' });
    });
    it.each<[string, Partial<Draft>, Partial<Draft>]>([
      ['a task', { ticket: issue.id, project: UNDECIDED }, { project: 'api', text: '' }],
      ['a task and its project', { ticket: issue.id, project: 'web' }, { project: 'api', text: '' }],
      ['a task with instructions', { ticket: issue.id, project: 'web', text: 'Tests first' }, { project: 'web', text: 'Tests first' }],
      ['a chat in a project', { project: 'web' }, { project: 'web', text: '' }],
      ['a chat without folders', { text: 'What is a webhook?' }, { project: '', text: 'What is a webhook?' }],
    ])('never opens with the task of the last session: %s', async (_name, saved, kept) => {
      snapshot.drafts['launch'] = { ...blank(), agent: 'codex', mode: 'auto', revision: 7, ...saved };
      const root = await setup();
      expect(root.draft).toMatchObject({ agent: 'codex', mode: 'auto', revision: 7, ...kept, ticket: '' });
    });
    it('offers the tasks at once, and to connect a ticket system only when there is none', async () => {
      let answer = (_value: unknown[]) => {};
      window.workspace!['integration.status'] = () =>
        new Promise((resolve) => (answer = (value) => resolve({ value })));
      const fixture = TestBed.createComponent(Workspace);
      const root = fixture.componentInstance;
      await vi.waitFor(() => expect(root.app?.id).toBe('codex'));
      const scope = () => {
        fixture.detectChanges();
        return fixture.nativeElement.querySelector('.studio-scope').textContent;
      };
      expect(scope()).toContain('Select task');
      expect(root.sendLabel).toBe('Choose how to start');
      answer([]);
      await vi.waitFor(() => expect(scope()).toContain('Connect a ticket system'));
      expect(scope()).not.toContain('Select task');
      expect(root.sendLabel).toBe('Send message');
    });
    it('links a chat to the ticket that its first message became', async () => {
      snapshot.runs = [{ ...blank(), id: 'r1', title: 'Webhooks', ticket: '', linked: '', project: 'api', agent: 'codex',
        status: 'In review', revision: 7, branch: '', base: '', repository: '', tokens: 0, updated: '' } as Run];
      Object.assign(window.workspace!, {
        'chat.link': call,
        'run.items': async () => ({ value: { run: snapshot.runs[0], questions: null, plan: null, messages: [
          { role: 'codex', text: 'Hello' }, { role: 'You', text: 'Webhooks fail at night' }, { role: 'You', text: 'And?' },
        ] } }),
      });
      history.replaceState(null, '', '#chat/r1');
      const root = await ready('Later');
      await vi.waitFor(() => expect(root.thread?.messages).toHaveLength(3));
      root.newTicket();
      expect(root.creating).toMatchObject({ purpose: 'link', text: 'Webhooks fail at night', sources: ['jira:PAY'] });
      root.created({ issue: reply as Issue, files: [], another: false });
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith({ id: 'r1', revision: 7, ticket: issue.id }));
      expect(root.draft.text).toBe('Later');
      // The words of a command do not stay behind in the message box, also not after a restart.
      const saved = vi.fn(async (_input: object) => ({ value: 1 }));
      window.workspace!['draft.save'] = saved;
      root.draft.text = 'Create a ticket: retry the webhooks';
      root.edited();
      await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
      await root.send();
      expect(root.creating).toMatchObject({ purpose: 'link', text: 'retry the webhooks' });
      root.created({ issue: reply as Issue, files: [], another: false });
      expect(root.draft.text).toBe('');
      await vi.waitFor(() =>
        expect(saved).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: 'r1', draft: expect.objectContaining({ text: '' }) }),
        ),
      );
      expect(send).not.toHaveBeenCalled();
    });
    it('takes the words of the message into the ticket and waits with it', async () => {
      const root = await ready('Look at this first');
      await root.send();
      expect(root.choosing).toBe(true);
      root.newTicket();
      root.created({ issue: reply as Issue, files: [], another: false });
      expect(root.creating).toBeUndefined();
      expect(root.choosing).toBe(false);
      expect(root.draft).toMatchObject({ ticket: issue.id, text: '', project: 'api' });
      expect(send).not.toHaveBeenCalled();
    });
    const codexStart = { agent: 'codex', model: '', accountId: 'codex/managed/' };
    it('starts the work with the ticket alone, in the chosen project', async () => {
      const root = await ready('Retry the webhooks');
      root.newTicket();
      expect(root.creating).toMatchObject({ purpose: 'attach', text: 'Retry the webhooks' });
      const { rows } = await repositoriesOf(snapshot.projects[1], snapshot.folders, []);
      root.created({
        issue: reply as Issue, files: [],
        another: false,
        start: { ...codexStart, project: 'web', rows: [{ ...rows[0], direct: true }] },
      });
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(send.mock.calls[0][0]).toMatchObject({
        ticket: issue.id, text: '', project: 'web', branch: '', checkouts: [{ id: 'web', base: 'main', direct: true }],
      });
    });
    it('applies the run choice to the message without carrying modes over from another app', async () => {
      const root = await ready('Retry the webhooks');
      snapshot.connected[claude.id] = true;
      root.apps = [...root.apps, claude];
      const { rows } = await repositoriesOf(snapshot.projects[0], snapshot.folders, []);
      const start = {
        agent: claude.id, model: 'model-two', accountId: root.modelAccount(claude), project: 'api', rows,
      };
      Object.assign(root.draft, { agent: 'codex', model: 'coding', effort: 'high', fast: true, ultra: true });
      root.newTicket();
      expect(root.creating?.worker).toMatchObject({ agent: 'codex', model: 'coding' });
      root.created({ issue: reply as Issue, files: [], another: false, start });
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(send.mock.calls[0][0]).toMatchObject({
        draftID: 'task/' + issue.id, agent: claude.id, model: 'model-two', effort: '', fast: false, ultra: false,
      });
    });
    it('starts a ticket from the list with the app and model picked in the form', async () => {
      snapshot.connected[claude.id] = true;
      snapshot.drafts['launch'] = { ...blank(), agent: 'codex', text: 'Private words' };
      snapshot.runs = [run('r1', { mode: 'auto', model: 'gpt-8-astra' })];
      window.workspace!['issue.fields'] = async () => ({ value: { types: [{ id: '1', name: 'Task' }] } });
      window.workspace!['issue.create'] = async () => ({ value: reply });
      const codex = { ...claude, id: 'codex', name: 'Codex', models: ['gpt-8-astra'] };
      const { root, host, fixture } = await composerWith([codex, { ...claude, models: ['claude-opus-9'] }]);
      await vi.waitFor(() => expect(root.tickets.bindings()).toHaveLength(1));
      visit(root, 'tasks');
      root.quickTicket(issue.title);
      const click = async (selector: string) => {
        await vi.waitFor(() => {
          fixture.detectChanges();
          expect(host.querySelector(selector)).not.toBeNull();
        });
        host.querySelector<HTMLButtonElement>(selector)!.click();
        fixture.detectChanges();
      };
      await click('#ticket-manual');
      await click('[aria-controls="ticket-run-agent"]');
      expect(host.querySelector('#ticket-run-model')?.textContent).toContain('gpt-8-astra');
      await click('#ticket-run-agent [data-value="claude-desktop"]');
      await click('#ticket-run-model');
      await click('#ticket-run-model-menu [data-value="claude-opus-9"]');
      expect(root.draft).toMatchObject({ agent: 'codex', text: 'Private words' });
      await click('#ticket-start');
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(send.mock.calls[0][0]).toMatchObject({
        draftID: 'task/' + issue.id, agent: claude.id, model: 'claude-opus-9', mode: 'auto',
      });
    });
    it('keeps the new ticket unsent if the selected account changed during creation', async () => {
      const root = await ready();
      root.newTicket();
      const { rows } = await repositoriesOf(snapshot.projects[0], snapshot.folders, []);
      root.apps = [{ ...root.app!, account: 'different' }];
      root.created({ issue: reply as Issue, files: [], another: false, start: { ...codexStart, project: 'api', rows } });
      await vi.waitFor(() => expect(root.error).toContain('selected account'));
      expect(send).not.toHaveBeenCalled();
      expect(root.draft.ticket).toBe(issue.id);
    });
    it('gives the files of a new ticket to its agent as well, as far as that can read them', async () => {
      const attach = vi.fn(async (_input: object) => ({ value: [] }));
      window.workspace!['issue.attach'] = attach;
      const root = await ready();
      root.files = [];
      root.quickTicket();
      const { rows } = await repositoriesOf(snapshot.projects[0], snapshot.folders, []);
      const files = [
        { id: 'p1', name: 'Screenshot.png', size: 9, picture: true },
        { id: 'a1', name: 'logs.zip', size: 90, ticketOnly: true },
        { id: 'l1', name: 'long.log', size: 97 << 10 },
        { id: 'n1', name: 'notes.md', size: 5 },
      ];
      root.created({ issue: reply as Issue, files, another: false, start: { ...codexStart, project: 'api', rows } });
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(attach.mock.calls).toEqual([[{ id: issue.id, files: ['p1', 'a1', 'l1', 'n1'] }]]);
      expect(send.mock.calls[0][0]).toMatchObject({ ticket: issue.id, files: ['p1', 'n1'] });
      expect(attach.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
      // GitHub takes none, but the agent can still use them.
      send.mockClear();
      root.quickTicket();
      const github = { ...reply, id: 'g.1', source: 'github', key: 'api#1' } as Issue;
      root.created({ issue: github, files, another: false, start: { ...codexStart, project: 'api', rows } });
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(attach).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][0]).toMatchObject({ ticket: 'g.1', files: ['p1', 'n1'] });
    });
    it('names the branch after the new ticket and never creates it again when the start fails', async () => {
      const create = vi.fn();
      window.workspace!['issue.create'] = create;
      window.workspace!['run.start'] = call.mockResolvedValueOnce({ error: 'BUSY' });
      const root = await ready();
      root.draft.text = 'Create a ticket: retry the webhooks';
      await root.send();
      expect(root.creating).toMatchObject({ purpose: 'attach', text: 'retry the webhooks' });
      const { rows } = await repositoriesOf(snapshot.projects[0], snapshot.folders, []);
      root.created({ issue: reply as Issue, files: [], another: false, start: { ...codexStart, project: 'api', rows } });
      const started = { ticket: issue.id, text: '', project: 'api', branch: 'update/pay-400-retry-failed-webhooks' };
      await vi.waitFor(() => expect(root.error).not.toBe(''));
      expect(call.mock.calls.map(([input]) => input)).toMatchObject([started]);
      expect(root.draft).toMatchObject({ ticket: issue.id, project: 'api', text: '' });
      expect(root.busy).toBe(false);
      call.mockResolvedValueOnce({ value: { id: 'r1' } });
      await root.send();
      expect(call.mock.calls.map(([input]) => input)).toMatchObject([started, started]);
      expect(create).not.toHaveBeenCalled();
    });
    it('asks what a bare command is about, and can still send it as it is', async () => {
      const root = await ready('Create a ticket');
      await root.send();
      expect(root.creating).toMatchObject({ purpose: 'attach', text: '' });
      root.creating = undefined;
      expect(root.choosing).toBe(true);
      await root.send();
      expect(send.mock.calls[0][0]).toMatchObject({ text: 'Create a ticket', ticket: '' });
    });
    it('stays where the person is and offers the new ticket', async () => {
      Object.assign(window.workspace!, { 'issue.workProject.set': call });
      history.replaceState(null, '', '#project/web');
      const root = await ready();
      const { all } = TestBed.inject(Toasts);
      root.newTicket();
      root.created({ issue: reply as Issue, files: [], another: true });
      expect(root.creating).toBeDefined();
      expect(call).toHaveBeenCalledWith({ ticket: issue.id, project: 'web' });
      expect(all().at(-1)).toMatchObject({ title: 'Created PAY-400', link: undefined });
      root.created({ issue: reply as Issue, files: [], another: false });
      expect(root.creating).toBeUndefined();
      expect(location.hash).toBe('#project/web');
      expect(all().at(-1)).toMatchObject({ body: issue.title, link: { href: '#task/b.10004', label: 'Open' } });
    });
    const run = (id: string, over: Partial<Run>) => ({
      ...blank(), id, title: 'PAY-399 · Earlier', ticket: 'b.10003', linked: '', project: 'web', agent: 'codex',
      status: 'In review', revision: 1, branch: '', base: '', repository: '', tokens: 0, updated: '', ...over,
    }) as Run;
    it('starts from any page like the last run, and leaves the unsent chat alone', async () => {
      // The app has replaced the model of that run in the meantime.
      snapshot.runs = [run('r1', { mode: 'manual' }), run('r2', { mode: 'bypass', model: 'gone', effort: 'high' })];
      const root = await ready('Private words');
      root.tickets.saved(reply as Issue);
      visit(root, 'tasks');
      const key = new KeyboardEvent('keydown', { key: '\u2020', code: 'KeyT', metaKey: true, altKey: true, cancelable: true });
      root.key(key);
      expect(key.defaultPrevented).toBe(true);
      expect(root.creating).toMatchObject({ purpose: 'list', text: '', worker: { agent: 'codex', mode: 'Bypass' } });
      const { rows } = await repositoriesOf(snapshot.projects[0], snapshot.folders, []);
      root.created({ issue: reply as Issue, files: [], another: false, start: { ...codexStart, model: 'gone', project: 'api', rows } });
      expect(root.creating).toBeUndefined();
      expect([root.page, root.id, root.tab]).toEqual(['task', issue.id, 'new']);
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(send.mock.calls[0][0]).toMatchObject({
        ticket: issue.id, draftID: 'task/' + issue.id, project: 'api', agent: 'codex', mode: 'bypass', model: '', text: '',
        branch: 'update/pay-400-retry-failed-webhooks',
      });
      visit(root, 'new');
      expect(root.draft).toMatchObject({ text: 'Private words', ticket: '' });
    });
    it('proposes the project where work on such tickets went before', async () => {
      const root = await ready();
      root.tickets.saved({ ...issue, id: 'b.10003', key: 'PAY-399', scope: 'OPS' });
      root.tickets.saved({ ...issue, scope: 'OPS' });
      root.tickets.bindings.update(([b]) => [{ ...b, scopes: ['PAY', 'WEB', 'OPS'] }]);
      const ops = { source: 'jira', scope: 'OPS' } as const;
      expect(root.usualProject(ops)).toBe('');
      visit(root, 'task/' + issue.id);
      expect(root.draft.project).toBe('?');
      root.state!.runs = [run('r1', { project: 'api' }), run('r2', {}), run('r3', { project: '' })];
      expect(root.usualProject(ops)).toBe('web');
      expect(root.usualProject({ ...ops, scope: 'PAY' })).toBe('');
      root.state!.projects = root.state!.projects.filter((p) => p.id !== 'web');
      expect(root.usualProject(ops)).toBe('api');
    });
    it('creates tickets where the last run had its own until the person has chosen a place', async () => {
      snapshot.runs = [run('r1', {}), run('r2', { ticket: 'b.gone' })];
      const root = await ready();
      root.tickets.saved({ ...issue, id: 'b.10003', key: 'WEB-399', scope: 'WEB' });
      expect(root.tickets.usual()?.scope).toBe('PAY');
      root.quickTicket();
      expect(root.tickets.usual()).toMatchObject({ binding: { id: 'b' }, scope: 'WEB' });
      // A later run moves the place along.
      root.tickets.saved({ ...issue, id: 'b.10005', key: 'PAY-401', scope: 'PAY' });
      root.state!.runs = [...root.state!.runs, run('r3', { ticket: 'b.10005' })];
      root.quickTicket();
      expect(root.tickets.usual()?.scope).toBe('PAY');
      root.tickets.prefer('b', 'WEB');
      root.quickTicket();
      expect(root.tickets.usual()?.scope).toBe('WEB');
    });
    it('gives an empty new chat the settings of a run that began elsewhere', async () => {
      snapshot.runs = [run('r1', { mode: 'manual' })];
      const root = await ready();
      root.tickets.saved(reply as Issue);
      const { rows } = await repositoriesOf(snapshot.projects[0], snapshot.folders, []);
      const start = async (mode: string) => {
        visit(root, 'task/' + issue.id + '/new');
        root.chooseMode(mode);
        root.created({ issue: reply as Issue, files: [], another: false, start: { ...codexStart, project: 'api', rows } });
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(root.busy).toBe(false));
        send.mockClear();
        visit(root, 'home');
      };
      await start('auto');
      expect(root.draft).toMatchObject({ mode: 'auto', agent: 'codex', text: '' });
      // What the person has chosen for the chat stays.
      root.chooseMode('bypass');
      await start('manual');
      expect(root.draft.mode).toBe('bypass');
    });
    it('sends a command as it is when the person closes the window that it opened', async () => {
      const root = await ready('Create a ticket: retry the webhooks');
      await root.send();
      expect(root.creating).toMatchObject({ purpose: 'attach', text: 'retry the webhooks' });
      root.creating = undefined;
      // Other words are another command.
      root.draft.text += ' at night';
      await root.send();
      expect(root.creating).toMatchObject({ text: 'retry the webhooks at night' });
      root.creating = undefined;
      expect(send).not.toHaveBeenCalled();
      await root.send();
      expect(send.mock.calls[0][0]).toMatchObject({ text: 'Create a ticket: retry the webhooks at night', ticket: '' });
      // Later the same words are a command again.
      visit(root, 'home');
      root.draft.text = 'Create a ticket: retry the webhooks at night';
      await root.send();
      expect(root.creating).toMatchObject({ text: 'retry the webhooks at night' });
    });
    it('creates a ticket from what a search did not find', async () => {
      const root = await ready();
      root.open('Search workspace');
      for (const words of ['new ticket', 'create a task']) {
        root.query = words;
        expect(root.results.map(([, name]) => name)).toEqual(['New ticket']);
      }
      root.query = ' retry the webhooks ';
      expect(root.results).toEqual([['new-ticket/words', 'Create ticket “retry the webhooks”', 'ticket-plus', 'New ticket']]);
      root.choose(root.results[0][0]);
      expect(root.dialog).toBe('');
      expect(root.creating).toMatchObject({ purpose: 'list', text: 'retry the webhooks', drafted: false });
    });
  });
  it('begins a new chat like the last run when nothing unsent is left', async () => {
    snapshot.runs = [{ ...blank(), id: 'r1', title: 'Webhooks', ticket: '', linked: '', agent: 'codex', mode: 'bypass',
      status: 'In review', revision: 1, branch: '', base: '', repository: '', tokens: 0, updated: '' } as Run];
    const root = await setup();
    expect(root.draft).toMatchObject({ agent: 'codex', mode: 'bypass', text: '', ticket: '' });
  });
  it('blocks stale saves and preserves the user input', async () => {
    window.workspace!['draft.save'] = async () => ({ error: 'STALE' });
    const root = await setup();
    root.append('Keep my text');
    await root.send();
    expect(send).not.toHaveBeenCalled();
    expect(root.draft.text).toBe('Keep my text');
    expect(root.error).toContain('Draft not saved');
  });
  it('adds files in a window, returns to the message and says when one of them changed', async () => {
    const file = { id: 'f1', name: 'notes.md', size: 10 };
    window.workspace!['context.pick'] = async () => ({ value: { files: [file], refused: [] } });
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    const host = fixture.nativeElement as HTMLElement;
    document.body.append(host);
    await vi.waitFor(() => expect(root.app?.id).toBe('codex'));
    const press = (selector: string) =>
      vi.waitFor(() => {
        fixture.detectChanges();
        const button = host.querySelector<HTMLButtonElement>(selector + ':enabled');
        expect(button).not.toBeNull();
        button!.click();
      });
    root.append('Read the notes');
    await press('[aria-label="Add context"]');
    await press('dialog[open] #files');
    expect(root.files).toEqual([]);
    await press('dialog[open] #context-add');
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('prompt'));
    fixture.detectChanges();
    expect(host.querySelector('.gw-composer__added')?.textContent).toContain('notes.md');
    expect(host.querySelector('dialog[open]')).toBeNull();

    send.mockImplementationOnce(async () => ({ error: 'FILE_CHANGED' }) as never);
    await root.send();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ files: ['f1'] }));
    expect(root.error).toContain('An attached file changed');
    expect(root.files).toEqual([file]);

    // The window belongs to this page's message.
    await press('[aria-label="Add context"]');
    history.replaceState(null, '', '#tasks');
    root.route();
    expect(root.attaching).toBe(false);
    host.remove();
  });
  describe('with files from the clipboard', () => {
    const picture = { id: 'p1', name: 'Screenshot.png', size: 9, picture: true };
    type Reply = { value?: object; error?: string };
    async function open() {
      const asked: { files: string[]; answer: (reply: Reply) => void }[] = [];
      window.workspace!['context.paste'] = (input) =>
        new Promise((answer) => asked.push({ ...(input as { files: string[] }), answer }));
      window.workspace!['context.picture'] = async () => ({
        value: { type: 'image/png', size: 3, data: 'QUJD' },
      });
      const fixture = TestBed.createComponent(Workspace);
      const root = fixture.componentInstance;
      const host = fixture.nativeElement as HTMLElement;
      document.body.append(host);
      await vi.waitFor(() => expect(root.app?.id).toBe('codex'));
      fixture.detectChanges();
      // The desktop takes files out of the event before the page gets it.
      const paste = (taken = true) => {
        const event = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: { getData: () => 'words' } });
        if (taken) event.preventDefault();
        host.querySelector('#prompt')!.dispatchEvent(event);
      };
      const see = (check: () => void) =>
        vi.waitFor(() => {
          fixture.detectChanges();
          check();
        });
      return { fixture, root, host, asked, paste, see };
    }
    const files = (...list: object[]) => ({ value: { files: list, refused: [] } });

    it('shows a pasted picture in the message and opens it', async () => {
      const { root, host, asked, paste, see } = await open();
      paste(false);
      expect(asked).toHaveLength(0);
      paste();
      expect(asked).toHaveLength(1);
      asked[0].answer(files(picture));
      await see(() => expect(host.querySelector('.gw-composer__added img')).not.toBeNull());
      host.querySelector<HTMLElement>('[aria-label="View Screenshot.png"]')!.click();
      await see(() => expect(host.querySelector<HTMLDialogElement>('.gw-picture-viewer')?.open).toBe(true));
      host.querySelector<HTMLElement>('.gw-picture-viewer [aria-label="Close"]')!.click();
      await see(() => expect(host.querySelector('.gw-picture-viewer')).toBeNull());
      host.querySelector<HTMLElement>('[aria-label="Remove Screenshot.png"]')!.click();
      expect(root.files).toEqual([]);
      host.remove();
    });
    it('sends a message only with the files that were pasted before it', async () => {
      const { root, host, asked, paste } = await open();
      root.append('What is wrong here?');
      paste();
      const sent = root.send();
      void root.send();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(send).not.toHaveBeenCalled();
      asked[0].answer(files(picture));
      await sent;
      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ files: ['p1'] }));
      host.remove();
    });
    it('keeps the message when a file could not be added, and says why', async () => {
      const { root, host, asked, paste } = await open();
      root.append('What is wrong here?');
      paste();
      const sent = root.send();
      asked[0].answer({
        value: { files: [], refused: [{ name: 'movie.mov', problem: 'binary' }] },
      });
      await sent;
      expect(send).not.toHaveBeenCalled();
      expect(root.error).toContain('movie.mov');
      expect(root.draft.text).toBe('What is wrong here?');
      host.remove();
    });
    it('adds pastes that follow each other quickly and never more than fit', async () => {
      const { root, host, asked, paste } = await open();
      const note = { id: 'n1', name: 'notes.md', size: 2 };
      root.files.push(note);
      paste();
      paste();
      paste();
      const many = Array.from({ length: 8 }, (_, i) => ({ ...picture, id: 'm' + i }));
      // The answers can come in any order, and each knows only the files of its own request.
      asked[1].answer(files({ ...note, name: 'docs/notes.md' }, { ...picture, id: 'p2' }));
      asked[0].answer(files(note, picture));
      asked[2].answer(files(note, ...many));
      await vi.waitFor(() => expect(root.error).toContain('up to 10 files'));
      expect(root.files.map((f) => f.id)).toEqual(['n1', 'p1', 'p2']);
      expect(root.files[0].name).toBe('docs/notes.md');
      host.remove();
    });
  });
  it('never sends an attachment-only draft, an unresolved task or a repeated Enter', async () => {
    const root = await setup();
    root.files = [{ id: 'f', name: 'file', size: 10 }];
    await root.send();
    root.draft = { ...blank(), ticket: 'pending', project: '?' };
    await root.send();
    root.draft.project = '';
    root.enter(new KeyboardEvent('keydown', { key: 'Enter', repeat: true }));
    root.enter(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));
    expect(send).not.toHaveBeenCalled();
  });
  it('wraps search focus and limits intent matching', () => {
    expect(nextMatch('ArrowUp', 0, 5)).toBe(4);
    expect(nextMatch('ArrowDown', 4, 5)).toBe(0);
    expect(ticketCommand('Create a ticket: scope')).toBe('scope');
    expect(ticketCommand(' create issue for the parser')).toBe('for the parser');
    expect(ticketCommand('\u0421\u043e\u0437\u0434\u0430\u0439 \u0442\u0438\u043a\u0435\u0442 \u2014 API')).toBe('API');
    expect(ticketCommand('Create ticket')).toBe('');
    expect(ticketCommand('Create tickets')).toBeUndefined();
    expect(ticketCommand('Do not create a ticket')).toBeUndefined();
  });
});
