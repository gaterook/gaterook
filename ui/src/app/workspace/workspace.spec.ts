import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import { type Agent, blank, createIntent, nextMatch, relevant, type Snapshot } from './model';
import { Workspace } from './workspace';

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
    const toggle = sidebar.querySelector<HTMLButtonElement>('[aria-controls="gw-sidebar"]')!;
    toggle.click();
    expect(host.querySelector('.gw-shell')?.hasAttribute('data-collapsed')).toBe(true);
    expect(toggle.getAttribute('aria-label')).toBe('Expand sidebar');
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
    expect(host.querySelectorAll('[aria-controls="gw-sidebar"]')).toHaveLength(1);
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
      { id: 'project', name: 'Sample', folders: ['src'], sources: [], keyword: '', memory: '', revision: 1 },
    ];
    const external = vi.fn();
    window.workspace!['services.open'] = external;
    history.replaceState(null, '', '#project/project');
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    await vi.waitFor(() => expect(root.project?.name).toBe('Sample'));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('.gw-titlebar #grai')).toBeNull();
    const link = host.querySelector<HTMLAnchorElement>('#gw-sidebar a#grai')!;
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
  it('shows live app requests without a new transcript revision and allows denial without opening Browser', async () => {
    const run = {
      id: 'chat1',
      title: 'Review the reader',
      ticket: '',
      linked: '',
      project: '',
      agent: 'codex',
      model: '',
      effort: '',
      mode: 'manual',
      status: 'Running',
      revision: 2,
      branch: '',
      base: '',
      repository: '',
      tokens: 0,
      updated: '2026-01-01T00:00:00Z',
    };
    snapshot.runs = [run];
    history.replaceState(null, '', '#chat/chat1');
    const items = vi.fn(async () => ({ value: { run, messages: [], questions: null } }));
    window.workspace!['run.items'] = items;
    const call = vi.fn(async (name: string, _input: object) => {
      if (name === 'decline') snapshot.runs = [run];
      return { value: null };
    });
    vi.stubGlobal('workspaceBrowser', call);
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    await vi.waitFor(() => expect(root.thread?.run.id).toBe(run.id));
    fixture.detectChanges();
    const deny = () => fixture.nativeElement.querySelector('[data-web="deny-app"]');
    expect(deny()).toBeNull();
    snapshot.runs = [{ ...run, appAccessRequested: true }];
    await root.poll();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Codex requests access');
    deny().click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(deny()).toBeNull();
    });
    expect(call.mock.calls.filter(([name]) => name !== 'shareState')).toEqual([['decline', { runId: run.id }]]);
    expect(items).toHaveBeenCalledTimes(1);
    expect(root.browser).toBe(false);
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
    expect(root.appLabel(claude.id)).toBe('Claude Desktop · Claude Code');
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
      ready: false, canInstall: true, runnerIssue: 'missing', account: '' };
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
  const cursor: Agent = {
    ...claude, id: 'cursor', name: 'Cursor', runner: 'Cursor Agent CLI', models: [], efforts: [], modelEfforts: {},
  };
  it('filters the quick chat catalog by family, searches all Cursor variants and sends the exact Fast choice', async () => {
    history.replaceState(null, '', '#new');
    snapshot.connected = { cursor: true };
    const slow = 'grok-4.7[context=256k,reasoning_effort=medium]';
    const fast = 'grok-4.7[fast=true,reasoning_effort=medium,context=256k]';
    const save = vi.fn(async (_input: object) => ({ value: 1 }));
    window.workspace!['draft.save'] = save;
    const { root, host, fixture } = await composerWith([{
      ...cursor,
      models: ['default[]', 'grok-4.6[]', fast, slow, 'composer-3[]'],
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
    const rows = () => [...host.querySelectorAll<HTMLElement>('#studio-model-picker-options [role="option"]')];
    root.append('Review the parser');
    click(trigger);
    expect(rows().map(row => row.dataset['value'])).toEqual(['', slow, 'composer-3[]']);
    expect(rows()[1].textContent).toContain('Super Grok (256k, Medium)');
    click('.other-models');
    expect(rows().map(row => row.dataset['value'])).toContain(fast);
    expect(rows().find(row => row.dataset['value'] === 'default[]')?.textContent).toContain('Auto');
    const search = host.querySelector<HTMLInputElement>('[aria-label="Search models"]')!;
    search.value = 'super fast';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    expect(rows().map(row => row.dataset['value'])).toEqual([fast]);
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    fixture.detectChanges();
    expect(root.draft).toMatchObject({ agent: 'cursor', model: fast, text: 'Review the parser' });
    expect(host.querySelector(trigger)?.textContent).toContain('Super Grok');
    expect(host.querySelector(trigger)?.textContent).not.toContain('reasoning_effort');
    expect(send).not.toHaveBeenCalled();
    click(trigger);
    click('.effort-entry');
    const levels = [...host.querySelectorAll<HTMLElement>('#studio-model-picker-effort [role="option"]')];
    expect(levels.map(row => row.dataset['value'])).toEqual(['', 'medium', 'high']);
    click('#studio-model-picker-effort [data-value="high"]');
    click(trigger);
    click('.picker-main [role="switch"]');
    expect(root.draft).toMatchObject({ model: slow, effort: 'high' });
    click('.picker-main [role="switch"]');
    await root.send();
    expect(scan).not.toHaveBeenCalled();
    expect(save).toHaveBeenLastCalledWith({
      id: 'launch', draft: expect.objectContaining({ agent: 'cursor', model: fast, effort: 'high' }),
    });
    expect(send.mock.calls[0][0]).toMatchObject({ agent: 'cursor', model: fast, effort: 'high' });
  });
  it('loads a missing catalog once without scanning the other apps', async () => {
    snapshot.connected = { cursor: true };
    const { root, host, fixture } = await composerWith([cursor]);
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
      expect(host.querySelector('.picker-main [role="status"]')?.textContent).toContain('Loading models');
    });
    toggle();
    toggle();
    finish({ value: { ...cursor, models: ['composer-3[]'] } });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(root.app?.models).toEqual(['composer-3[]']);
    });
    host.querySelector<HTMLButtonElement>('[data-value="composer-3[]"]')!.click();
    fixture.detectChanges();
    expect(trigger.textContent).toContain('Composer 3');
    expect(host.querySelector('.effort-entry')).toBeNull();
    expect(scan).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ id: 'cursor' });
  });
  it('serves models instantly for 55 minutes and swaps labels and settings together in the background', async () => {
    snapshot.connected = { cursor: true };
    const model = 'composer-3[]';
    const now = Date.now();
    const { root, host, fixture } = await composerWith([{
      ...cursor, models: [model], modelsCheckedAt: now, modelEfforts: { [model]: ['low'] },
    }]);
    root.chooseModel(root.app!, model, 'low');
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
      expect(host.querySelector('.picker-main [role="status"]')).toBeNull();
      expect(trigger.textContent).toContain('Composer 3');
      expect(root.efforts).toEqual(['low']);
      finish({ value: {
        ...cursor, models: [model, 'grok-4.7[]'], modelLabels: { [model]: 'New Composer' },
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
    const { root, host, fixture } = await composerWith([{ ...cursor, models: [model], modelsCheckedAt: now }]);
    window.workspace!['agent.models'] = async () => ({ error: 'BUSY' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60 * 60_000 - 1);
    try {
      await root.refreshModels();
      expect(root.modelOptions(root.app!)).toHaveLength(1);
      clock.mockReturnValue(now + 60 * 60_000);
      await root.refreshModels();
      fixture.detectChanges();
      expect(host.querySelector('[data-value="composer-3[]"]')).toBeNull();
      expect(host.querySelector('.picker-main [role="status"]')?.textContent).toContain('Models unavailable');
      await root.send();
      expect(send).not.toHaveBeenCalled();
      expect(root.error).toContain('expired');
      expect(root.draft).toMatchObject({ model, text: 'Review this' });
    } finally {
      clock.mockRestore();
    }
  });
  it('discards late model responses after account discovery and rejects a mismatched account', async () => {
    snapshot.connected = { cursor: true };
    const { root } = await composerWith([cursor]);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    window.workspace!['agent.models'] = async () => {
      await pending;
      return { value: { ...cursor, models: ['old-1[]'] } };
    };
    const refresh = root.refreshModels();
    window.workspace!['agent.list'] = async () => ({ value: [{ ...cursor, account: 'new@example.org' }] });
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
    const { root, fixture, host } = await composerWith([{ ...cursor, models: ['grok-4.7[context=128k]'] }]);
    await root.send();
    expect(send).not.toHaveBeenCalled();
    expect(root.error).toContain('no longer offers');
    window.workspace!['agent.list'] = async () => ({
      value: [{ ...cursor, models: [current], modelEfforts: { [current]: ['high'] } }],
    });
    await root.scan();
    fixture.detectChanges();
    expect(host.querySelector<HTMLElement>('#studio-model-picker-options [aria-selected="true"]')?.dataset['value'])
      .toBe(current);
    await root.send();
    expect(send.mock.calls[0][0]).toMatchObject({ agent: 'cursor', model: current, effort: 'high' });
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
    await root.send();
    expect(location.hash).toBe('#home');
    host.querySelector<HTMLButtonElement>('#app-needed [data-agent-action="cancel"]')!.click();
    await vi.waitFor(() => expect(root.pickerNotice).toBeUndefined());
    expect(cancel).toHaveBeenCalledWith({ id: claude.id });
    fixture.detectChanges();
    connect();
    await vi.waitFor(() => expect(root.appErrors.get(claude.id)).toContain('timed out'));
    fixture.detectChanges();
    host.querySelector<HTMLButtonElement>('#app-needed [data-agent-action="connect"]')!.click();
    expect(login).toHaveBeenCalledTimes(3);
    expect(root.draft.text).toBe('Keep this draft');
    expect(send).not.toHaveBeenCalled();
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
    button('connect').click();
    fixture.detectChanges();
    expect(login).toHaveBeenCalledTimes(1);
    expect(root.busy).toBe(false);
    expect(get('#app-scan').disabled).toBe(false);
    expect(get('[data-agent-id="cursor"][data-agent-action="connect"]').disabled).toBe(false);
    expect(button('cancel').disabled).toBe(false);
    button('cancel').click();
    await vi.waitFor(() => expect(root.appActions.has(claude.id)).toBe(false));
    expect(cancel).toHaveBeenCalledWith({ id: claude.id });
    fixture.detectChanges();
    const stale = finish;
    button('connect').click();
    expect(login).toHaveBeenCalledTimes(2);
    stale({ error: 'CANCELLED' });
    await Promise.resolve();
    expect(root.appActions.get(claude.id)?.action).toBe('connect');
    expect(root.appErrors.has(claude.id)).toBe(false);
    finish({ error: 'EXPIRED' });
    await vi.waitFor(() => expect(root.appActions.has(claude.id)).toBe(false));
    fixture.detectChanges();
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
    const missing = apps.map((app) =>
      app.id === 'copilot' ? { ...app, canInstall: true, canSignIn: false } : app,
    );
    window.workspace!['agent.list'] = async () => ({ value: missing });
    await fixture.componentInstance.scan();
    fixture.detectChanges();
    const copilot = fixture.nativeElement.querySelector('[data-ai-app="copilot"]');
    expect(copilot.querySelector('[data-agent-action="install"]')).not.toBeNull();
    expect(copilot.querySelector('[data-agent-action="open"]')).toBeNull();
  });
  it('installs a runner only by provider ID, without connecting', async () => {
    const root = await setup();
    const app = { ...claude, id: 'copilot', ready: false, canInstall: true };
    const install = vi.fn(async (_input: object) => ({ value: true }));
    window.workspace!['agent.install'] = install;
    await root.manageApp(app, 'install');
    expect(install).toHaveBeenCalledWith({ id: 'copilot' });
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
  it('wraps search focus, limits intent matching and requires a matching project scope', () => {
    expect(nextMatch('ArrowUp', 0, 5)).toBe(4);
    expect(nextMatch('ArrowDown', 4, 5)).toBe(0);
    expect(createIntent('Create a ticket: scope')).toBe(true);
    expect(createIntent('Do not create a ticket')).toBe(false);
    const issue = {
      source: 'github',
      scope: 'example/api',
      key: 'api#4',
      title: 'Review',
      labels: ['backend'],
    };
    const project = {
      id: 'project',
      name: 'Sample',
      folders: ['src'],
      sources: ['github:example/api'],
      keyword: 'BACKEND',
      memory: '',
      revision: 1,
    };
    expect(relevant(issue, project)).toBe(true);
    expect(relevant({ ...issue, scope: 'example/tools' }, project)).toBe(false);
  });
});
