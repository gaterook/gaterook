import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import { stageOf } from '../work/stages';
import { TicketSettings } from './ticket-settings';
import { TicketsStore, type Binding, type Issue } from './tickets-store';

const jira: Binding = {
  id: 'j',
  provider: 'jira',
  account: 'demo',
  host: 'example.atlassian.net',
  scopes: ['WEB', 'OPS'],
  pending: false,
  checked: '2026-01-01T00:00:00Z',
};
const ticket = (n: number, status: string, scope = 'WEB'): Issue => ({
  id: 'j.1.' + n + '.' + n,
  source: 'jira',
  scope,
  key: scope + '-' + n,
  title: 'Private title',
  phase: 'active',
  type: 'Task',
  status,
  revision: jira.checked,
});

describe('Jira stages', () => {
  let store: TicketsStore;
  let rows: Issue[];
  const stages = () => store.issues().map((issue) => stageOf(undefined, issue));
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    rows = [ticket(1, 'In Progress'), ticket(2, 'Ready for release'), ticket(3, 'Ready for QA')];
    window.workspace = {
      'integration.status': async () => ({ value: [jira] }),
      'issue.list': async () => ({ value: { issues: rows, partial: false } }),
      'issue.stages': async () => ({ value: {} }),
      'issue.stages.map': vi.fn(async () => ({ value: {} })),
      'issue.transition': vi.fn(),
    };
    store = TestBed.inject(TicketsStore);
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    delete window.workspace;
  });

  it('splits familiar statuses immediately without an AI request or tracker write', async () => {
    await store.refresh();
    expect(stages()).toEqual(['In progress', 'In review', 'In review']);
    expect(window.workspace!['issue.stages.map']).not.toHaveBeenCalled();
    expect(window.workspace!['issue.transition']).not.toHaveBeenCalled();
  });

  it('asks once for distinct unknown names and reuses the result across views in that project', async () => {
    rows = [ticket(1, 'Control'), ticket(2, ' CONTROL '), ticket(3, 'Salida'), ticket(4, 'Control', 'OPS')];
    window.workspace!['issue.stages'] = async ({ scope }: { scope?: string }) => ({
      value: scope === 'OPS' ? { control: { auto: 'work' } } : {},
    });
    let answer!: () => void;
    const map = vi.fn(
      () =>
        new Promise<{ value: object }>((resolve) => {
          answer = () => resolve({ value: { control: { auto: 'review' }, salida: { auto: 'release' } } });
        }),
    );
    window.workspace!['issue.stages.map'] = map;
    await store.refresh();
    store.keep(rows[0]);
    await store.refresh();
    expect(map).toHaveBeenCalledExactlyOnceWith({ id: 'j', scope: 'WEB', names: ['control', 'salida'] });
    expect(stages()).toEqual(Array(4).fill('In progress'));
    answer();
    await vi.waitFor(() => expect(stages()).toEqual(['In review', 'In review', 'In review', 'In progress']));
    expect(stageOf(undefined, store.detail(rows[0].id))).toBe('In review');
    await store.refresh();
    expect(map).toHaveBeenCalledOnce();
    expect(window.workspace!['issue.transition']).not.toHaveBeenCalled();
  });

  it('lets the person override a stage and return to automatic in Settings', async () => {
    const set = vi.fn(async ({ stage }: { stage?: string }) => ({
      value: stage ? { 'ready for qa': { manual: stage } } : {},
    }));
    window.workspace!['issue.stages.set'] = set;
    await store.refresh();
    store.keep(rows[2]);
    const view = TestBed.createComponent(TicketSettings);
    view.detectChanges();
    const select: HTMLSelectElement = view.nativeElement.querySelector(
      '[aria-label="Stage for Ready for QA in WEB"]',
    );
    expect(select.value).toBe('');
    const choose = async (value: string) => {
      select.value = value;
      select.dispatchEvent(new Event('change'));
      await view.whenStable();
      view.detectChanges();
      expect(select.value).toBe(value);
    };
    await choose('work');
    expect(set).toHaveBeenCalledWith({ id: 'j', scope: 'WEB', names: ['ready for qa'], stage: 'work' });
    expect(stages()[2]).toBe('In progress');
    expect(stageOf(undefined, store.detail(rows[2].id))).toBe('In progress');
    expect(store.known(rows[2].id)?.status).toBe('Ready for QA');
    await choose('');
    expect(stages()[2]).toBe('In review');
    expect(window.workspace!['issue.transition']).not.toHaveBeenCalled();
  });

  it('keeps offline grouping and drops project choices when access ends', async () => {
    rows = [ticket(1, 'Waiting for verification'), ticket(2, 'Building')];
    const map = vi.fn(async () => ({ error: 'UNAVAILABLE' }));
    window.workspace!['issue.stages.map'] = map;
    await store.refresh();
    await store.refresh();
    expect(stages()).toEqual(['In review', 'In progress']);
    expect(map).toHaveBeenCalledOnce();
    window.workspace!['issue.list'] = async () => ({ error: 'DENIED' });
    await store.refresh();
    expect(store.stages.projects()).toEqual([]);
    expect(stages()).toEqual([]);
  });
});
