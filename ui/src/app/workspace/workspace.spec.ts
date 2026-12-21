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
    delete window.workspace;
    vi.unstubAllGlobals();
    history.replaceState(null, '', previous);
    send.mockClear();
  });
  async function setup() {
    const fixture = TestBed.createComponent(Workspace);
    await vi.waitFor(() => expect(fixture.componentInstance.app?.id).toBe('codex'));
    fixture.detectChanges();
    return fixture.componentInstance;
  }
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
    finish({ error: 'DENIED' });
    await vi.waitFor(() => expect(root.appActions.has(claude.id)).toBe(false));
    fixture.detectChanges();
    expect(button('connect').disabled).toBe(false);
  });
  it('opens a desktop app and installs a runner only by provider ID, without connecting', async () => {
    const root = await setup();
    const app = { ...claude, id: 'copilot', ready: false, canInstall: true };
    const open = vi.fn(async (_input: object) => ({ value: true }));
    const install = vi.fn(async (_input: object) => ({ value: true }));
    window.workspace!['agent.open'] = open;
    window.workspace!['agent.install'] = install;
    await root.manageApp(app, 'open');
    await root.manageApp(app, 'install');
    expect(open).toHaveBeenCalledWith({ id: 'copilot' });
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
