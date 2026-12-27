import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import type { Agent, Run, Snapshot } from '../model';
import type { Issue } from '../tickets/tickets-store';
import { Workspace } from '../workspace';
import { AssistStore, type AssistView, type Release } from './assist-store';

const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`;
const run = (id: string, over: Partial<Run> = {}): Run => ({
  ...{ id, title: id, ticket: '', linked: '', project: 'shop', agent: 'codex', model: '', effort: '', mode: 'manual', status: 'In review' },
  ...{ revision: 1, branch: '', base: '', repository: '', tokens: 0, updated: at(30), asked: at(20) },
  ...over,
});
const issue = (key: string, over: Partial<Issue> = {}): Issue => ({
  ...{ id: 'b.' + key, source: 'jira', scope: 'PAY', key, title: 'Ticket ' + key, status: 'To Do', type: 'Bug', phase: 'todo', assignees: ['You'], revision: at(0) },
  ...over,
});
const release = (over: Partial<Release> = {}): Release => ({
  ...{ project: 'shop', name: 'Shop', id: 'rel', state: 'ready', run: 'helper', before: '', version: '1.1.0', changes: [], todo: [], ticked: [], checks: [], notes: [] },
  ...{ steps: [], back: [], question: '', tasks: ['m1'], tickets: [], seen: [] },
  ...over,
});
const view = (over: Partial<AssistView> = {}) =>
  ({
    ...{ revision: 1, ready: true, on: true, level: 'autopilot', projects: {}, source: 'mine', slots: 2, own: false, guards: [], keep: 25, kinds: [] },
    ...{ tester: { agent: '', model: '', effort: '' }, queue: [], releases: [], moved: [] },
    ...over,
  }) as AssistView;

describe('The window while Assist works', () => {
  const previous = location.href;
  let snapshot: Snapshot;
  let assist: AssistView;

  beforeEach(() => {
    const nothing = { present: false, code: 'NONE', schema: 0, services: 0, disabled: 0 };
    assist = view();
    snapshot = {
      ...{ started: true, connected: { codex: true, cursor: true }, folders: {}, assignments: {}, drafts: {}, assist: 1 },
      runs: [
        run('own', { agent: 'cursor', mode: 'auto' }),
        run('m1', { ticket: 'b.PAY-1', title: 'PAY-1 · Merged', status: 'Merged', mode: 'assist', taken: true, asked: at(40) }),
        run('helper', { kind: 'release', title: 'Release of Shop', mode: 'bypass', status: 'Running', asked: at(50) }),
      ],
      projects: [{ id: 'shop', name: 'Shop', folders: [], memory: '', revision: 1, keyword: '', sources: ['jira:PAY'] }] as unknown as Snapshot['projects'],
      migration: { ...nothing, trackers: 0, accounts: 0, runs: 0 },
    };
    const app = (id: string, name: string) => ({ id, name, installed: true, ready: true, desktop: true, runner: name, account: 'dev', canSignIn: false, models: [] }) as unknown as Agent;
    const ok = (value: unknown) => async () => ({ value });
    window.workspace = {
      'workspace.snapshot': async () => ({ value: structuredClone(snapshot) }),
      'agent.list': ok([app('codex', 'Codex'), app('cursor', 'Cursor')]),
      'preferences.get': ok(null),
      'services.status': ok({ state: 'offline', count: 0, message: 'Offline' }),
      'integration.status': ok([{ id: 'b', provider: 'jira', host: 'acme.atlassian.net', account: 'Alex Morgan', scopes: ['PAY'], checked: 'today', pending: false }]),
      'issue.list': ok({ issues: [issue('PAY-1', { phase: 'active', status: 'In Review' }), issue('PAY-2')], partial: false }),
      'issue.get': async (input) => ({ value: { ...issue((input as { id: string }).id.slice(2)), description: '', comments: [] } }),
      'draft.save': ok(1),
      'run.items': async (input) => ({ value: { run: snapshot.runs.find(({ id }) => id === (input as { id: string }).id), messages: [], questions: null, plan: null } }),
      'assist.get': async () => ({ value: assist }),
    };
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    TestBed.configureTestingModule({ imports: [Workspace], providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.workspace;
    history.replaceState(null, '', previous);
  });

  async function open(hash = '#home') {
    history.replaceState(null, '', hash);
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const settled = (check: () => void) =>
      vi.waitFor(() => {
        fixture.detectChanges();
        check();
      });
    const text = (selector: string) => host.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
    await settled(() => {
      expect(root.scanning).toBe(false);
      expect(root.tickets.issues()).toHaveLength(2);
      expect(root.assist.view()).toBeDefined();
    });
    return { fixture, root, host, settled, text };
  }

  it('counts a release among what waits, and finds it in the search', async () => {
    assist = view({ releases: [release()] });
    const { root, host, text, settled } = await open();
    expect(['#waiting .gw-counter', '.gw-nav a[href="#home"] .gw-counter', '[data-action="inbox"] .gw-counter'].map(text)).toEqual(['1', '1', '1']);
    expect(text('#waiting li')).toBe('Release Shop 1.1.0 1 change, tested Open');
    // Its release closes the ticket, so nobody has to.
    expect(host.querySelector('#work-list')!.textContent).not.toContain('Move to Done');
    root.open('Search workspace');
    root.query = 'release sh';
    await settled(() => expect(text('#matches .gw-menu__label')).toBe('Release Shop 1.1.0'));
    root.close();
    root.go('release/shop');
    await settled(() => expect(host.querySelector('gw-release-page h1')).not.toBeNull());
    expect(root.title()).toBe('Release Shop 1.1.0');
  });

  it('keeps the conversations of Assist itself out of every list', async () => {
    const { root, host } = await open();
    expect(root.state!.runs.map(({ id }) => id)).toEqual(['own', 'm1']);
    expect(host.textContent).not.toContain('Release of Shop');
    root.go('chat/helper');
    await vi.waitFor(() => expect(root.run?.id).toBe('helper'));
  });

  it('begins a task the way the person did last, and not the way Autopilot does', async () => {
    assist = view({ level: 'ideas' });
    const { root } = await open('#task/b.PAY-2/new');
    await vi.waitFor(() => expect(root.draft.ticket).toBe('b.PAY-2'));
    expect([root.draft.agent, root.draft.mode]).toEqual(['cursor', 'auto']);
  });

  it('begins new tasks with Assist until the person chooses another mode', async () => {
    assist = view({ level: 'review', raised: at(25) });
    const { root } = await open('#task/b.PAY-2/new');
    await vi.waitFor(() => expect(root.draft.mode).toBe('assist'));
    expect([root.draft.agent, root.startNote]).toEqual(['cursor', 'Assist moves the ticket to In Progress and, once the work is finished, to In Review.']);
    // Their own task has another mode since.
    const store = TestBed.inject(AssistStore);
    store.view.set(view({ level: 'review', raised: at(15) }));
    TestBed.tick();
    expect(root.draft.mode).toBe('auto');
    // What they have written stays the way they have set it up.
    root.draft.text = 'Only on Dev';
    root.chooseMode('manual');
    store.view.set(view({ level: 'review', raised: at(55) }));
    TestBed.tick();
    expect(root.draft.mode).toBe('manual');
  });
});
