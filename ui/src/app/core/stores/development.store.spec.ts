import { TestBed } from '@angular/core/testing';
import {
  DevelopmentAgent,
  DevelopmentApi,
  Run,
  TrackerConnection,
  TrackerKind,
} from '../api/development.api';
import { ApiError } from '../api/api-error';
import { EventStream } from '../events/event-stream';
import { DevelopmentStore } from './development.store';

const KIND = { kind: 'jira', label: 'Jira' } as TrackerKind;
const conn = (id: string, version = 1) =>
  ({ id, kind: 'jira', baseUrl: 'https://acme.atlassian.net', version }) as TrackerConnection;
const agent = (id: string) =>
  ({ id, name: id, state: 'ready', accounts: [] }) as unknown as DevelopmentAgent;

describe('DevelopmentStore', () => {
  let api: {
    trackers: ReturnType<typeof vi.fn>;
    connections: ReturnType<typeof vi.fn>;
    agents: ReturnType<typeof vi.fn>;
    runs: ReturnType<typeof vi.fn>;
    summary: ReturnType<typeof vi.fn>;
  };
  let store: DevelopmentStore;
  let events: EventStream;

  beforeEach(() => {
    api = {
      trackers: vi.fn().mockResolvedValue([KIND]),
      connections: vi.fn().mockResolvedValue([conn('tc_1')]),
      agents: vi.fn().mockResolvedValue([agent('codex')]),
      runs: vi.fn().mockResolvedValue([]),
      summary: vi.fn().mockResolvedValue({ attention: 2 }),
    };
    TestBed.configureTestingModule({ providers: [{ provide: DevelopmentApi, useValue: api }] });
    store = TestBed.inject(DevelopmentStore);
    events = TestBed.inject(EventStream);
  });

  it('reads the kinds of ticket system, the connections and the agents', async () => {
    expect(store.connections()).toBeNull();
    await store.load();
    expect(store.kinds()).toEqual([KIND]);
    expect(store.connections()).toEqual([conn('tc_1')]);
    expect(store.agents()).toEqual([agent('codex')]);
  });

  it('reads the connections again on development.trackers, and the agents on development.agents', async () => {
    await store.load();
    api.connections.mockResolvedValue([conn('tc_1', 2), conn('tc_2')]);
    events.emit('development.trackers', { changed: true, connectionId: 'tc_2' });
    await vi.waitFor(() => expect(store.connections()).toEqual([conn('tc_1', 2), conn('tc_2')]));
    expect(api.agents).toHaveBeenCalledTimes(1);

    api.agents.mockResolvedValue([agent('codex'), agent('cursor')]);
    events.emit('development.agents', { changed: true });
    await vi.waitFor(() => expect(store.agents()?.map((a) => a.id)).toEqual(['codex', 'cursor']));
    // The kinds don't change while the core runs: read once.
    expect(api.trackers).toHaveBeenCalledTimes(1);
  });

  it('subscribes once however often pages load it', async () => {
    await store.load();
    await store.load();
    api.connections.mockClear();
    events.emit('development.trackers', { changed: true });
    await vi.waitFor(() => expect(api.connections).toHaveBeenCalledTimes(1));
  });

  it('keeps the last answer and says why when a later read fails', async () => {
    await store.load();
    const down = new ApiError('network', 0, {});
    api.connections.mockRejectedValue(down);
    api.agents.mockRejectedValue(down);
    await store.load();
    expect(store.connections()).toEqual([conn('tc_1')]);
    expect(store.trackersError()).toBe(down);
    expect(store.agentsError()).toBe(down);
    api.connections.mockResolvedValue([conn('tc_1')]);
    await store.refreshTrackers();
    expect(store.trackersError()).toBeNull();
  });

  it('never lets an older answer overwrite a newer one', async () => {
    await store.load();
    let first!: (v: TrackerConnection[]) => void;
    api.connections
      .mockReturnValueOnce(new Promise((r) => (first = r)))
      .mockResolvedValueOnce([conn('tc_1', 3)]);
    const older = store.refreshTrackers();
    await store.refreshTrackers();
    first([conn('tc_1', 2)]);
    await older;
    expect(store.connections()).toEqual([conn('tc_1', 3)]);
  });

  it('reads the runs and the sidebar counter, and once more after a burst of run events', async () => {
    const run = (id: string) => ({ id, state: 'working' }) as Run;
    api.runs.mockResolvedValue([run('run_1')]);
    await store.loadRuns();
    expect(store.runs()).toEqual([run('run_1')]);
    await vi.waitFor(() => expect(store.attention()).toBe(2));

    api.runs.mockResolvedValue([run('run_1'), run('run_2')]);
    api.summary.mockResolvedValue({ attention: 3 });
    for (let seq = 1; seq <= 3; seq++)
      events.emit('development.run', { runId: 'run_1', state: 'working', waiting: null, seq });
    await vi.waitFor(() => expect(store.runs()).toHaveLength(2));
    await vi.waitFor(() => expect(store.attention()).toBe(3));
    expect(api.runs).toHaveBeenCalledTimes(2);
    expect(api.summary).toHaveBeenCalledTimes(2);
  });

  it('reconciles queue replies arriving out of order at the same version and sequence', async () => {
    const empty = { id: 'run_1', seq: 1, version: 1, queue: [] } as unknown as Run;
    const pending: Run = { ...empty, queue: [{ id: 'user-2', text: 'Follow up', at: '2026-10-22T12:20:00Z', attachments: [] }] };
    api.runs.mockResolvedValue([empty]);
    await store.refreshRuns();
    store.setRun(empty);
    store.setRun(pending);
    expect(store.runs()).toEqual([pending]);
    await vi.waitFor(() => expect(store.runs()).toEqual([empty]));
  });

  it('remembers a solved reply after restart only for the same run, agent and conversation update', async () => {
    const original = { id: 'a', state: 'idle', seq: 7, replySeq: 7, version: 1, waiting: null, approvals: 0,
      plan: { done: 1, total: 2, current: 'Review the patch' } } as Run;
    const other = { ...original, id: 'b' };
    api.runs.mockResolvedValue([original, other]);
    await store.refreshRuns();
    store.setReplySolved(original, true);
    // Making room for another agent adds a notice before the program closes.
    const ready = { ...original, state: 'ready' as const, seq: 8, version: 2 };
    api.runs.mockResolvedValue([ready, other]);
    const restarted = TestBed.runInInjectionContext(() => new DevelopmentStore());
    await restarted.refreshRuns();
    expect(restarted.runs()?.map(r => !!r.replySolved)).toEqual([true, false]);
    restarted.setRun({ ...ready, version: 3 });
    expect(restarted.runs()?.[0].replySolved).toBe(true);
    restarted.setRun({ ...ready, seq: 9, replySeq: 9, version: 4 });
    restarted.setReplySolved(ready, true);
    expect(restarted.runs()?.[0].replySolved).toBeFalsy();
    restarted.setReplySolved(other, true);
    restarted.applySwitchedRun({ ...other, version: 2, agentGeneration: 1 });
    expect(restarted.runs()?.[1].replySolved).toBeFalsy();
    api.runs.mockResolvedValue([{ ...other, agentGeneration: 1 }]);
    await restarted.refreshRuns();
    expect(restarted.runs()?.[0].replySolved).toBeFalsy();
  });

  it('drops a solved marker when an approval arrives even at the same sequence', async () => {
    const run = { id: 'approval', state: 'idle', seq: 9, version: 2, waiting: null, approvals: 0,
      plan: { done: 0, total: 1, current: 'Confirm' } } as Run;
    api.runs.mockResolvedValue([run]);
    await store.refreshRuns();
    store.setReplySolved(run, true);
    expect(store.runs()?.[0].replySolved).toBe(true);
    store.setRun({ ...run, approvals: 1, replySolved: true });
    expect(store.runs()?.[0].replySolved).toBeFalsy();
    store.setReplySolved(run, true);
    expect(store.runs()?.[0].replySolved).toBeFalsy();
  });

  it('reads the runs and the counter again when a call waits in Approvals or is decided', async () => {
    api.runs.mockResolvedValue([{ id: 'run_1', state: 'working', approvals: 0 } as Run]);
    await store.loadRuns();
    await vi.waitFor(() => expect(store.attention()).toBe(2));

    api.runs.mockResolvedValue([{ id: 'run_1', state: 'working', approvals: 1 } as Run]);
    api.summary.mockResolvedValue({ attention: 3 });
    events.emit('approval.requested', {
      id: 'ap_1',
      endpoint: 'dev',
      connection: 'dev-db',
      env: 'dev',
      tool: 'sql_execute',
      summary: null,
      commentPolicy: 'optional',
      expiresAt: '2026-12-03T12:05:00Z',
    });
    await vi.waitFor(() => expect(store.runs()?.[0].approvals).toBe(1));
    await vi.waitFor(() => expect(store.attention()).toBe(3));

    api.runs.mockResolvedValue([{ id: 'run_1', state: 'working', approvals: 0 } as Run]);
    events.emit('approval.resolved', { id: 'ap_1', status: 'approved', via: 'ui' });
    await vi.waitFor(() => expect(store.runs()?.[0].approvals).toBe(0));
  });

  it('keeps a newer sidebar summary when an older request arrives after a task ended', async () => {
    const task = { connectionId: 'tc_1', key: 'PAY-1', title: 'Update payment view' };
    let finish!: (value: { attention: number; activeTasks: (typeof task)[] }) => void;
    api.summary.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ attention: 0, activeTasks: [] });
    const earlier = store.refreshSummary();
    await store.refreshSummary();
    finish({ attention: 1, activeTasks: [task] });
    await earlier;
    expect(store.activeTasks()).toEqual([]);
    expect(store.attention()).toBe(0);
  });

  it('says why the runs didn’t load, and keeps the counter hidden while the core has no summary', async () => {
    const down = new ApiError('network', 0, {});
    api.runs.mockRejectedValue(down);
    api.summary.mockRejectedValue(new ApiError('not-found', 404, {}));
    await store.loadRuns();
    expect(store.runs()).toBeNull();
    expect(store.runsError()).toBe(down);
    expect(store.attention()).toBeNull();
  });

  it('takes the list a scan answers with', async () => {
    await store.load();
    store.setAgents([agent('copilot')]);
    expect(store.agents()?.map((a) => a.id)).toEqual(['copilot']);
  });

  it('preloads ready connected accounts on startup and when development.agents announces a new IDE', async () => {
    const accountModels = vi.fn().mockResolvedValue({
      models: [{ id: 'm1', label: 'M1' }],
      message: null,
    });
    (api as Record<string, unknown>)['accountModels'] = accountModels;
    api.agents.mockResolvedValueOnce([
      {
        id: 'codex',
        name: 'Codex',
        state: 'ready',
        accounts: [{ id: 'ac_codex', verified: true, signIn: 'signedIn' }],
      } as unknown as DevelopmentAgent,
    ]);

    store.preloadModels();
    await vi.waitFor(() => expect(accountModels).toHaveBeenCalledWith('ac_codex', false));

    api.agents.mockResolvedValueOnce([
      {
        id: 'codex',
        name: 'Codex',
        state: 'ready',
        accounts: [{ id: 'ac_codex', verified: true, signIn: 'signedIn' }],
      } as unknown as DevelopmentAgent,
      {
        id: 'cursor',
        name: 'Cursor',
        state: 'ready',
        accounts: [{ id: 'ac_cursor', verified: true, signIn: 'signedIn' }],
      } as unknown as DevelopmentAgent,
    ]);
    events.emit('development.agents', { changed: true });
    await vi.waitFor(() => expect(accountModels).toHaveBeenCalledWith('ac_cursor', false));
    expect(accountModels).toHaveBeenCalledTimes(2);
  });
});
