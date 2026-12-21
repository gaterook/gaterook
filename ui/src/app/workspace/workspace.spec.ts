import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import { blank, createIntent, nextMatch, relevant, type Snapshot } from './model';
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
    history.replaceState(null, '', previous);
    send.mockClear();
  });
  async function setup() {
    const fixture = TestBed.createComponent(Workspace);
    await vi.waitFor(() => expect(fixture.componentInstance.app?.id).toBe('codex'));
    fixture.detectChanges();
    return fixture.componentInstance;
  }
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
