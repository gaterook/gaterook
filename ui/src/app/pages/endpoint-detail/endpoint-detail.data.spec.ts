import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivityApi } from '../../core/api/activity.api';
import { ApiError } from '../../core/api/api-error';
import { ClientsApi, ClientsView } from '../../core/api/clients.api';
import { ConnectionsApi } from '../../core/api/connections.api';
import { ConnectorTypesApi } from '../../core/api/connector-types.api';
import { EndpointCheck, EndpointDetail, EndpointsApi, TokensApi, ToolGroup, ToolRow } from '../../core/api/endpoints.api';
import { PoliciesApi } from '../../core/api/policies.api';
import { SettingsApi } from '../../core/api/settings.api';
import { OAuthApi, OAuthGrant } from '../../core/api/tunnel.api';
import { EventStream } from '../../core/events/event-stream';
import { EndpointsStore } from '../../core/stores/endpoints.store';
import { DEMO_GRANTS } from '../../dev/fixtures-clients';
import { connected } from '../clients/clients.fixtures';
import { EndpointDetailData, LIVE_RELOAD_MS, ToolPairChange, builtInDescriptions } from './endpoint-detail.data';
import { clientsView, connectionRows, detail, groups, policies, risk, settings, summary, tokens, tool } from './endpoint-detail.fixtures';

/** The page's data service against fake admin API services and a fake event stream. */

class FakeEvents {
  readonly handlers = new Map<string, Set<(data: unknown) => void>>();
  on(type: string, h: (data: unknown) => void): () => void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(h);
    return () => this.handlers.get(type)!.delete(h);
  }
  emit(type: string, data: unknown): void {
    this.handlers.get(type)?.forEach((h) => h(data));
  }
}

let events: FakeEvents;
let calls: string[];
let detailAnswer: () => Promise<EndpointDetail>;
let setModeAnswer: () => Promise<unknown>;
let modeBodies: unknown[];
let confirmAnswer: () => Promise<unknown>;
let addAnswer: (name: string) => Promise<EndpointDetail>;
let grantsAnswer: () => Promise<unknown>;
let clientsAnswer: () => Promise<ClientsView>;
let settingsBodies: unknown[];
let toolsAnswer: (slug: string) => Promise<ToolGroup[]>;
let checkAnswer: () => Promise<EndpointCheck>;
/** While set, the fakes that go through `held` answer only once it resolves (a slow core). */
let hold: Promise<void> | null;
const held = <T>(answer: () => T): Promise<T> => (hold ?? Promise.resolve()).then(answer);
const CHECK: EndpointCheck = { tools: 18, revisions: 2, instructionsChars: 827, instructionsMax: 4000, gatewayP95Ms: 3, problems: [], text: '' };

function setup(): EndpointDetailData {
  events = new FakeEvents();
  calls = [];
  settingsBodies = [];
  modeBodies = [];
  hold = null;
  toolsAnswer = () => Promise.resolve(groups());
  checkAnswer = () => Promise.resolve(CHECK);
  detailAnswer = () => Promise.resolve(detail());
  setModeAnswer = () => Promise.resolve(groups());
  confirmAnswer = () => Promise.reject(new ApiError('conflict', 409, { detail: 'The tool changed.' }));
  addAnswer = () => Promise.resolve(detail());
  grantsAnswer = () => Promise.reject(new ApiError('not-available', 404, {}));
  clientsAnswer = () => Promise.resolve(clientsView());
  const endpoints: Partial<EndpointsApi> = {
    get: (slug) => {
      calls.push(`get ${slug}`);
      return detailAnswer();
    },
    tools: (slug) => {
      calls.push(`tools ${slug}`);
      return toolsAnswer(slug);
    },
    check: () => checkAnswer(),
    setMode: (slug, change) => {
      calls.push(`mode ${change.toolKey} ${change.mode}`);
      modeBodies.push(change);
      return setModeAnswer() as never;
    },
    confirmReadOnly: (slug, c) => {
      calls.push(`confirm ${c.toolKey}`);
      return confirmAnswer() as never;
    },
    bulk: (slug, r) => {
      calls.push(`bulk ${r.group} ${r.mode}`);
      return Promise.resolve({ changed: ['sql_query'], skipped: [{ toolKey: 'sql_execute', reason: 'Mutates data' }] });
    },
    addConnection: (slug, name) => {
      calls.push(`add ${name}`);
      return addAnswer(name);
    },
    removeConnection: (slug, name) => {
      calls.push(`remove ${name}`);
      return Promise.resolve({ stoppedTools: ['sql_query'] });
    },
    previewConnection: (slug, name) => (name === 'stage-db' ? Promise.resolve({ connection: name } as never) : Promise.reject(new Error('down'))),
    dismissRisk: (slug, reason) => {
      calls.push(`dismiss ${reason}`);
      return held(() => risk({ state: 'dismissed', dismissed: { by: 'you', reason } }));
    },
    disable: (slug) => {
      calls.push(`disable ${slug}`);
      return held(() => summary({ status: 'disabled' }));
    },
    delete: (slug, confirm) => {
      calls.push(`delete ${slug} ${confirm}`);
      return Promise.resolve({ clients: [], tokensRevoked: [], rejectedApprovals: 0, notes: [] });
    },
    updateSettings: (slug, update) => {
      settingsBodies.push(update);
      return held(() => settings({ instructions: update.instructions ?? null, version: 9 }));
    },
  };
  TestBed.configureTestingModule({
    providers: [
      EndpointDetailData,
      { provide: EndpointsApi, useValue: endpoints },
      {
        provide: TokensApi,
        useValue: {
          list: () => {
            calls.push('tokens');
            return Promise.resolve(tokens());
          },
          revoke: (id: string) => {
            calls.push(`revoke ${id}`);
            return Promise.resolve({ id, rejectedApprovals: 0 });
          },
          revokeGrant: (id: string) => {
            calls.push(`revoke-grant ${id}`);
            return Promise.resolve({ id, rejectedApprovals: 1 });
          },
        },
      },
      {
        provide: ClientsApi,
        useValue: {
          list: () => {
            calls.push('clients');
            return clientsAnswer();
          },
        },
      },
      { provide: ConnectionsApi, useValue: { list: () => Promise.resolve({ items: connectionRows(), facets: {}, total: 10 }) } },
      { provide: ConnectorTypesApi, useValue: { get: (t: string) => held(() => ({ tools: [{ name: `${t}_tool`, description: `What ${t}_tool does.` }] })) } },
      { provide: PoliciesApi, useValue: { all: () => Promise.resolve(policies()) } },
      { provide: SettingsApi, useValue: { get: () => Promise.resolve({ name: 'authorization', values: { clientRegistration: 'cimd' }, version: 0, updatedAt: null }) } },
      {
        provide: ActivityApi,
        useValue: {
          facets: (r: { q: string }) =>
            Promise.resolve(r.q.includes('client:codex') ? { tool: [{ name: 'http_get', count: 1 }, { name: 'http_request', count: 3 }] } : { client: [{ name: 'codex', count: 4 }] }),
        },
      },
      { provide: OAuthApi, useValue: { grants: () => (calls.push('grants'), grantsAnswer()) } },
      { provide: EventStream, useValue: events },
      { provide: EndpointsStore, useValue: { list: signal([summary()]), load: () => Promise.resolve() } },
    ],
  });
  return TestBed.inject(EndpointDetailData);
}

afterEach(() => vi.useRealTimers());

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Lets every promise that can go on do so. */
const settled = (): Promise<void> => new Promise((done) => setTimeout(done));

describe('EndpointDetailData', () => {
  it('loads the endpoint with its tools, tokens, clients, connections, policies and tool sentences', async () => {
    const data = setup();
    await data.open('dev');
    expect(data.summary()?.slug).toBe('dev');
    expect(data.groups()).toHaveLength(5);
    expect(data.tokens()).toHaveLength(5);
    expect(data.clientsState()).toBe('ready');
    expect(data.connections()).toHaveLength(10);
    expect(data.policies()?.dev).toBeTruthy();
    expect(data.check()?.instructionsChars).toBe(827);
    expect(data.authorization()).toEqual({ clientRegistration: 'cimd' });
    expect(data.descriptions()['postgres_tool']).toBe('What postgres_tool does.');
    expect(data.descriptions()['list_connections']).toBe(builtInDescriptions('dev')['list_connections']);
    // OAuth is off: no sign-ins to ask for.
    expect(data.grantsState()).toBe('ready');
  });

  it('says not found for a 404 with a problem, and fails or goes stale otherwise', async () => {
    const data = setup();
    detailAnswer = () => Promise.reject(new ApiError('not-found', 404, { detail: 'No endpoint nope.' }, { detail: 'No endpoint nope.' }));
    await data.open('nope');
    expect(data.notFound()).toBe(true);
    expect(data.error()).toBeNull();

    detailAnswer = () => Promise.reject(new ApiError('server', 500, { detail: 'Boom.' }));
    await data.open('dev');
    expect(data.error()).toBeTruthy();
    expect(data.notFound()).toBe(false);

    detailAnswer = () => Promise.resolve(detail());
    await data.refresh();
    expect(data.error()).toBeNull();
    detailAnswer = () => Promise.reject(new ApiError('network', 0, {}));
    await data.refresh();
    expect(data.stale()).toBeTruthy();
    expect(data.summary()?.slug).toBe('dev');
  });

  it('follows approvals of this endpoint, health and client drift', async () => {
    const data = setup();
    await data.open('dev');
    calls.length = 0;
    events.emit('approval.requested', { endpoint: 'other' });
    events.emit('approval.requested', { endpoint: 'dev' });
    events.emit('approval.resolved', {});
    await Promise.resolve();
    expect(calls.filter((c) => c === 'get dev')).toHaveLength(2);

    events.emit('connection.health', { name: 'billing-api', state: 'healthy', latencyMs: 40, message: null, checkedAt: '2026-10-22T12:31:00.000Z' });
    // billing-api was unreachable: a new state starts at the check that found it (the event doesn't say since when).
    expect(data.connections()?.find((r) => r.name === 'billing-api')?.health).toEqual({
      state: 'healthy',
      latencyMs: 40,
      message: null,
      checkedAt: '2026-10-22T12:31:00.000Z',
      since: '2026-10-22T12:31:00.000Z',
    });
    expect(data.detail()?.connections.find((c) => c.name === 'billing-api')?.health).toBe('healthy');

    events.emit('clients.drift', {});
    await Promise.resolve();
    expect(calls).toContain('clients');
  });

  it('updates an open shared endpoint from the latest received catalog, even when the previous read finishes last', async () => {
    const data = setup();
    const peer = { ...detail().connections[0], type: 'peer-endpoint', name: 'sam-share' };
    const shared = (mode: 'APPROVAL' | 'READ_ONLY', description: string): ToolGroup[] => [{
      group: 'Shared', connection: peer.name, env: peer.env,
      tools: [tool('shared_query', mode, { shared: true, storedMode: 'READ_ONLY', description })],
    }];
    const before = detail({ connections: [peer], endpoint: { description: 'Before' } });
    const initial = shared('APPROVAL', 'The host asks for approval.');
    detailAnswer = async () => before;
    toolsAnswer = async () => initial;
    await data.open('dev');

    const slowDetail = deferred<EndpointDetail>();
    const slowTools = deferred<ToolGroup[]>();
    detailAnswer = () => slowDetail.promise;
    toolsAnswer = () => slowTools.promise;
    calls.length = 0;
    events.emit('team.received', {});
    await settled();
    expect(calls).toEqual(['get dev', 'tools dev']);

    const current = shared('READ_ONLY', 'The host runs reads.');
    detailAnswer = async () => detail({ connections: [peer], endpoint: { description: 'Current' } });
    toolsAnswer = async () => current;
    events.emit('team.received', {});
    await settled();
    expect(data.groups()).toEqual(current);
    expect(data.summary()?.description).toBe('Current');

    slowDetail.resolve(before);
    slowTools.resolve(initial);
    await settled();
    expect(data.groups()).toEqual(current);
    expect(data.summary()?.description).toBe('Current');
  });

  it('ignores received catalogs on an endpoint with only local connections', async () => {
    const data = setup();
    await data.open('dev');
    calls.length = 0;
    events.emit('team.received', {});
    await settled();
    expect(calls).toEqual([]);
  });

  it('reloads tokens, clients and the header once after a burst of calls on this endpoint', async () => {
    const data = setup();
    await data.open('dev');
    vi.useFakeTimers();
    calls.length = 0;
    for (let i = 0; i < 5; i++) events.emit('audit.call', { endpoint: 'dev' });
    events.emit('audit.call', { endpoint: 'other' });
    await vi.advanceTimersByTimeAsync(LIVE_RELOAD_MS - 1);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.sort()).toEqual(['clients', 'get dev', 'tokens']);
  });

  it('refreshes an OAuth connection and sign-ins only for this endpoint without a tool call', async () => {
    const data = setup();
    detailAnswer = () => Promise.resolve(detail({ settings: { oauthEnabled: true } }));
    const link = connected('cursor', { endpoint: 'dev', method: 'oauth' }).link;
    let status: 'needs-restart' | 'connected' = 'needs-restart';
    clientsAnswer = () => Promise.resolve({ ...clientsView(), clients: clientsView().clients.map((c) => c.client === 'cursor' ? { ...c, status, links: [{ ...link, status }] } : c) });
    grantsAnswer = () => Promise.resolve([]);
    await data.open('dev');
    expect(data.clients()?.clients.find((c) => c.client === 'cursor')?.status).toBe('needs-restart');
    calls.length = 0;
    events.emit('oauth.grant.changed', { id: 'og_other', endpoint: 'stage-readonly' });
    await Promise.resolve();
    expect(calls).toEqual([]);

    status = 'connected';
    const grant: OAuthGrant = { ...DEMO_GRANTS[0], id: 'og_cursor', client: 'localhost', clientName: 'Cursor', clientKind: 'dcr', endpoint: 'dev', ingress: 'LOCAL' };
    grantsAnswer = () => Promise.resolve([grant]);
    events.emit('oauth.grant.changed', { id: grant.id, endpoint: 'dev' });
    await Promise.resolve();
    await Promise.resolve();
    expect(calls.sort()).toEqual(['clients', 'get dev', 'grants']);
    expect(data.clients()?.clients.find((c) => c.client === 'cursor')?.status).toBe('connected');
    expect(data.grants()).toEqual([grant]);
  });

  it.each(['success', 'failure'] as const)('ignores a late grant %s from the previous endpoint', async (outcome) => {
    const data = setup();
    detailAnswer = () => Promise.resolve(detail({ settings: { oauthEnabled: true } }));
    grantsAnswer = () => Promise.resolve([]);
    await data.open('dev');

    const pending = deferred<OAuthGrant[]>();
    grantsAnswer = () => pending.promise;
    events.emit('oauth.grant.changed', { id: 'og_dev', endpoint: 'dev' });

    const stageGrant: OAuthGrant = { ...DEMO_GRANTS[0], id: 'og_stage', endpoint: 'stage-readonly', ingress: 'LOCAL' };
    grantsAnswer = () => Promise.resolve([stageGrant]);
    detailAnswer = () => Promise.resolve(detail({ endpoint: { slug: 'stage-readonly' }, settings: { oauthEnabled: true } }));
    await data.open('stage-readonly');
    expect(data.grants()).toEqual([stageGrant]);
    if (outcome === 'success') pending.resolve([{ ...DEMO_GRANTS[0], id: 'og_dev', endpoint: 'dev', ingress: 'LOCAL' }]);
    else pending.reject(new ApiError('not-available', 404, {}));
    await Promise.resolve();
    expect(data.grants()).toEqual([stageGrant]);
    expect(data.grantsState()).toBe('ready');
  });

  it('keeps a newly revoked grant from returning when an older reload finishes', async () => {
    const data = setup();
    const grant: OAuthGrant = { ...DEMO_GRANTS[0], id: 'og_cursor', endpoint: 'dev', ingress: 'LOCAL' };
    detailAnswer = () => Promise.resolve(detail({ settings: { oauthEnabled: true } }));
    grantsAnswer = () => Promise.resolve([grant]);
    await data.open('dev');
    const pending = deferred<OAuthGrant[]>();
    grantsAnswer = () => pending.promise;
    events.emit('oauth.grant.changed', { id: grant.id, endpoint: 'dev' });
    grantsAnswer = () => Promise.resolve([]);
    events.emit('oauth.grant.changed', { id: grant.id, endpoint: 'dev' });
    await Promise.resolve();
    expect(data.grants()).toEqual([]);
    pending.resolve([grant]);
    await Promise.resolve();
    expect(data.grants()).toEqual([]);
  });

  it.each(['success', 'failure'] as const)('ignores a pending grant %s after disposal', async (outcome) => {
    const data = setup();
    const pending = deferred<OAuthGrant[]>();
    detailAnswer = () => Promise.resolve(detail({ settings: { oauthEnabled: true } }));
    grantsAnswer = () => pending.promise;
    await data.open('dev');
    data.stop();
    if (outcome === 'success') pending.resolve([{ ...DEMO_GRANTS[0], endpoint: 'dev', ingress: 'LOCAL' }]);
    else pending.reject(new ApiError('not-available', 404, {}));
    await Promise.resolve();
    expect(data.grants()).toBeNull();
    expect(data.grantsState()).toBe('loading');
  });

  it('re-reads the tools when the core refuses a mode, and passes the refusal on', async () => {
    const data = setup();
    await data.open('dev');
    setModeAnswer = () => Promise.reject(new ApiError('unprocessable', 422, { detail: 'Read only is not allowed.' }));
    calls.length = 0;
    await expect(data.setMode({ toolKey: 'sql_execute', connection: 'dev-db', mode: 'READ_ONLY', version: 0 })).rejects.toThrow('Read only is not allowed.');
    expect(calls).toEqual(['mode sql_execute READ_ONLY', 'tools dev', 'get dev']);

    calls.length = 0;
    await expect(data.confirmReadOnly({ toolKey: 'github_list', connection: 'gh', definitionHash: 'h' })).rejects.toThrow('The tool changed.');
    expect(calls).toEqual(['confirm github_list', 'tools dev', 'get dev']);

    const r = await data.bulk('dev-db', 'READ_ONLY', [{ toolKey: 'sql_execute', definitionHash: null }]);
    expect(r.skipped).toEqual([{ toolKey: 'sql_execute', reason: 'Mutates data' }]);
  });

  it('allows read only as the confirmation, then the mode at the version the confirmation gave back', async () => {
    const data = setup();
    await data.open('dev');
    const withGh = (row: Partial<ToolRow>): ToolGroup[] => [
      ...groups(),
      { group: 'MCP server', connection: 'gh', env: 'dev', tools: [tool('github_list', 'APPROVAL', { declaredBy: 'github-mcp', readOnlyConfirmed: true, version: 4, ...row })] },
    ];
    confirmAnswer = () => Promise.resolve(withGh({}));
    const answer = withGh({ mode: 'READ_ONLY', storedMode: 'READ_ONLY', version: 5 });
    setModeAnswer = () => Promise.resolve(answer);
    calls.length = 0;
    await data.confirmReadOnly({ toolKey: 'github_list', connection: 'gh', definitionHash: 'hash-github_list' });
    expect(calls).toEqual(['confirm github_list', 'mode github_list READ_ONLY', 'get dev']);
    expect(modeBodies).toEqual([{ toolKey: 'github_list', connection: 'gh', mode: 'READ_ONLY', definitionHash: 'hash-github_list', version: 4 }]);
    expect(data.groups()).toBe(answer);

    // The confirmation counts, the mode change doesn't: the picker re-reads what the core keeps.
    setModeAnswer = () => Promise.reject(new ApiError('conflict', 409, { detail: 'Changed elsewhere.' }));
    calls.length = 0;
    await expect(data.confirmReadOnly({ toolKey: 'github_list', connection: 'gh', definitionHash: 'hash-github_list' })).rejects.toThrow('Changed elsewhere.');
    expect(calls).toEqual(['confirm github_list', 'mode github_list READ_ONLY', 'tools dev', 'get dev']);
  });

  it('adds connections one by one and reports the ones the core refused', async () => {
    const data = setup();
    await data.open('dev');
    addAnswer = (name) => (name === 'prod-replica' ? Promise.reject(new ApiError('unprocessable', 422, { detail: 'Goes only on a prod endpoint.' })) : Promise.resolve(detail()));
    const r = await data.addConnections(['stage-db', 'prod-replica']);
    expect(r).toEqual({ added: ['stage-db'], refused: [{ name: 'prod-replica', reason: 'Goes only on a prod endpoint.' }] });
    expect(calls.filter((c) => c.startsWith('add'))).toEqual(['add stage-db', 'add prod-replica']);

    const p = await data.previews(['stage-db', 'billing-api']);
    expect(p.get('stage-db')).toEqual({ connection: 'stage-db' });
    expect(p.get('billing-api')).toBeNull();
  });

  it('revokes a named token or a client’s access through its own route', async () => {
    const data = setup();
    await data.open('dev');
    await data.revoke(tokens()[1]);
    await data.revoke(tokens()[4]);
    expect(calls).toContain('revoke tok_inspector-debug');
    expect(calls).toContain('revoke-grant gr_cx');
  });

  it('dismisses the risk in place, disables in place, and deletes with the slug as confirmation', async () => {
    const data = setup();
    await data.open('dev');
    await data.dismissRisk('sandbox only');
    expect(data.risk()?.state).toBe('dismissed');
    await data.disable();
    expect(data.summary()?.status).toBe('disabled');
    await data.remove();
    expect(calls).toContain('delete dev dev');
  });

  it('saves settings with the version it read and keeps the answer', async () => {
    const data = setup();
    await data.open('dev');
    // The core answers the reload that follows with what it now keeps.
    detailAnswer = () => Promise.resolve(detail({ settings: { instructions: 'Be careful.', version: 9 } }));
    await data.updateSettings({ instructions: 'Be careful.' });
    expect(settingsBodies).toEqual([{ instructions: 'Be careful.', version: 8 }]);
    expect(data.settings()?.instructions).toBe('Be careful.');
    expect(data.settings()?.version).toBe(9);
  });

  it('lists the OAuth sign-ins only when OAuth is on, and says when the core can’t', async () => {
    const data = setup();
    detailAnswer = () => Promise.resolve(detail({ settings: { oauthEnabled: true } }));
    await data.open('dev');
    await Promise.resolve();
    await Promise.resolve();
    expect(data.grantsState()).toBe('not-available');
    grantsAnswer = () => Promise.resolve([
      { id: 'local', endpoint: 'dev', client: 'cursor', ingress: 'LOCAL' },
      { id: 'remote', endpoint: 'dev', client: 'claude.ai', ingress: 'TUNNEL' },
    ]);
    await data.refresh();
    await Promise.resolve();
    expect(data.grants()?.map((g) => g.id)).toEqual(['local']);
  });

  it('finds which client called a moving connection today, and with which tool', async () => {
    const data = setup();
    await data.open('dev');
    const called = await data.calledToday('billing-api', Date.parse('2026-10-22T14:30:00+02:00'));
    expect([...called]).toEqual([['codex', 'http_request']]);
  });

  describe('an answer that arrives after the route moved to another endpoint', () => {
    const stageGroups = (): ToolGroup[] => [{ group: 'PostgreSQL', connection: 'stage-db', env: 'stage', tools: [tool('sql_query', 'READ_ONLY', { version: 7 })] }];

    /** The route moves from dev to stage-readonly, whose answers are told apart from dev's. */
    async function moveToStage(data: EndpointDetailData): Promise<void> {
      hold = null;
      detailAnswer = () => Promise.resolve(detail({ endpoint: { slug: 'stage-readonly', description: 'Stage, read only' }, settings: { version: 3 } }));
      toolsAnswer = () => Promise.resolve(stageGroups());
      checkAnswer = () => Promise.resolve({ ...CHECK, instructionsChars: 12 });
      await data.open('stage-readonly');
    }

    const shownIsStage = (data: EndpointDetailData): void => {
      expect(data.summary()).toMatchObject({ slug: 'stage-readonly', description: 'Stage, read only', status: 'running' });
      expect(data.groups()).toEqual(stageGroups());
      expect(data.settings()).toMatchObject({ version: 3, instructions: null });
      expect(data.risk()?.state).toBe('present');
      expect(data.check()?.instructionsChars).toBe(12);
    };

    it('leaves the endpoint shown now as it is: modes, a confirmation, added connections, settings, the risk, Disable', async () => {
      const data = setup();
      await data.open('dev');
      const mode = deferred<ToolGroup[]>();
      const confirm = deferred<ToolGroup[]>();
      const add = deferred<EndpointDetail>();
      const core = deferred<void>();
      setModeAnswer = () => mode.promise;
      confirmAnswer = () => confirm.promise;
      addAnswer = () => add.promise;
      hold = core.promise;
      // Asked on dev, every one still on its way...
      const asked = [
        data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'APPROVAL', version: 0 }),
        data.confirmReadOnly({ toolKey: 'sql_query', connection: 'dev-db', definitionHash: 'hash-sql_query' }),
        data.addConnections(['stage-db']),
        data.updateSettings({ instructions: 'Be careful.' }),
        data.dismissRisk('sandbox only'),
        data.disable(),
      ];
      // ...when a link leads to another endpoint.
      await moveToStage(data);
      shownIsStage(data);
      // Nothing the page re-reads afterwards is answered: only the late answers themselves could change what it shows.
      detailAnswer = () => new Promise(() => undefined);
      toolsAnswer = () => new Promise(() => undefined);

      mode.resolve(groups());
      confirm.resolve(groups());
      add.resolve(detail());
      core.resolve();
      const [saved, dismissed, disabled] = await Promise.all(asked.slice(3));
      await settled();

      // Each did what it was asked on dev and says so; none of it is drawn over stage-readonly.
      expect(calls).toContain('mode sql_query APPROVAL');
      expect(calls).toContain('add stage-db');
      expect(saved).toMatchObject({ instructions: 'Be careful.', version: 9 });
      expect(dismissed).toMatchObject({ state: 'dismissed' });
      expect(disabled).toMatchObject({ status: 'disabled' });
      shownIsStage(data);
    });

    it('re-reads nothing of the endpoint left when its mode or confirmation is refused', async () => {
      const data = setup();
      await data.open('dev');
      const mode = deferred<ToolGroup[]>();
      const confirm = deferred<ToolGroup[]>();
      setModeAnswer = () => mode.promise;
      confirmAnswer = () => confirm.promise;
      const asked = [
        data.setMode({ toolKey: 'sql_execute', connection: 'dev-db', mode: 'READ_ONLY', version: 0 }),
        data.confirmReadOnly({ toolKey: 'sql_query', connection: 'dev-db', definitionHash: 'hash-sql_query' }),
      ];
      await moveToStage(data);
      calls.length = 0;
      mode.reject(new ApiError('unprocessable', 422, { detail: 'Read only is not allowed.' }));
      confirm.reject(new ApiError('conflict', 409, { detail: 'The tool changed.' }));
      const outcomes = await Promise.allSettled(asked);
      expect(outcomes.map((o) => o.status)).toEqual(['rejected', 'rejected']);
      expect(calls.some((c) => c.startsWith('tools'))).toBe(false);
      shownIsStage(data);
    });

    it('keeps the check of the endpoint shown now when the one that follows a settings save comes late', async () => {
      const data = setup();
      await data.open('dev');
      const late = deferred<EndpointCheck>();
      checkAnswer = () => late.promise;
      await data.updateSettings({ instructions: 'Be careful.' });
      await moveToStage(data);
      late.resolve({ ...CHECK, instructionsChars: 999 });
      await Promise.resolve();
      await Promise.resolve();
      shownIsStage(data);
    });

    it('keeps the tool sentences of the endpoint left out of the one shown now', async () => {
      const data = setup();
      const types = deferred<void>();
      hold = types.promise;
      const first = data.open('dev');
      await settled();
      // dev's connector types are still being read when the route moves on; the next endpoint's answer waits too.
      const next = deferred<EndpointDetail>();
      hold = null;
      detailAnswer = () => next.promise;
      void data.open('stage-readonly');
      types.resolve();
      await first;
      expect(data.descriptions()).toEqual({});
      next.resolve(detail({ endpoint: { slug: 'stage-readonly' } }));
      await data.refresh();
      expect(data.descriptions()['list_connections']).toBe(builtInDescriptions('stage-readonly')['list_connections']);
    });
  });

  describe('two changes of one tool made in one gesture', () => {
    /** A core that keeps one pair's row, checks the version of every change against it and answers one at a time. */
    function statefulCore() {
      const row = { mode: 'READ_ONLY' as ToolRow['mode'], overrides: null as ToolRow['overrides'], version: 4 };
      const answers: { resolve: () => void }[] = [];
      const answer = (): ToolGroup[] =>
        groups().map((g) => g.connection === 'dev-db' ? { ...g, tools: g.tools.map((t) => t.toolKey === 'sql_query' ? { ...t, mode: row.mode, storedMode: row.mode, overrides: row.overrides, version: row.version } : t) } : g);
      toolsAnswer = () => Promise.resolve(answer());
      setModeAnswer = () => {
        const change = modeBodies.at(-1) as ToolPairChange;
        const gate = deferred<void>();
        answers.push({ resolve: () => gate.resolve() });
        return gate.promise.then(() => {
          if (change.version !== row.version) throw new ApiError('conflict', 409, { detail: 'Changed elsewhere.' });
          row.mode = change.mode;
          if (change.overrides !== undefined) row.overrides = change.overrides;
          row.version += 1;
          return answer();
        });
      };
      return { row, answers };
    }

    const shown = (data: EndpointDetailData) => data.groups()!.find((g) => g.connection === 'dev-db')!.tools.find((t) => t.toolKey === 'sql_query')!;

    it('sends them one after another, the mode with the version its own limits change produced', async () => {
      const data = setup();
      const core = statefulCore();
      await data.open('dev');
      expect(shown(data).version).toBe(4);

      // A limit field is left by clicking a mode of the same tool: both were read from the row at version 4.
      const limits = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'READ_ONLY', overrides: { rowLimit: 100 }, version: 4 });
      const picked = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'APPROVAL', definitionHash: 'hash-sql_query', version: 4 });
      await settled();
      // The mode waits for the answer to the limits.
      expect(modeBodies).toHaveLength(1);
      core.answers[0].resolve();
      await limits;
      expect(modeBodies).toHaveLength(2);
      expect(modeBodies[1]).toEqual({ toolKey: 'sql_query', connection: 'dev-db', mode: 'APPROVAL', definitionHash: 'hash-sql_query', version: 5 });
      // The answer in between is not drawn: the list keeps showing the pick until the last answer.
      expect(shown(data)).toMatchObject({ mode: 'READ_ONLY', overrides: null, version: 4 });
      core.answers[1].resolve();
      await picked;
      expect(core.row).toEqual({ mode: 'APPROVAL', overrides: { rowLimit: 100 }, version: 6 });
      expect(shown(data)).toMatchObject({ mode: 'APPROVAL', overrides: { rowLimit: 100 }, version: 6 });
    });

    it('still refuses the second when someone else changed the tool in between', async () => {
      const data = setup();
      const core = statefulCore();
      await data.open('dev');
      const limits = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'READ_ONLY', overrides: { rowLimit: 100 }, version: 4 });
      const picked = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'APPROVAL', definitionHash: 'hash-sql_query', version: 4 });
      await settled();
      core.answers[0].resolve();
      await limits;
      // Another window switched the tool off: the row is at 6 now, not at the 5 our limits change left it at.
      core.row.mode = 'OFF';
      core.row.version = 6;
      core.answers[1].resolve();
      await expect(picked).rejects.toThrow('Changed elsewhere.');
      expect(modeBodies[1]).toMatchObject({ mode: 'APPROVAL', version: 5 });
      // The list re-reads what the core keeps.
      expect(shown(data)).toMatchObject({ mode: 'OFF', overrides: { rowLimit: 100 }, version: 6 });
    });

    it('sends a change read from a row nobody of ours touched as it is, and limits read before our own change too', async () => {
      const data = setup();
      const core = statefulCore();
      await data.open('dev');
      // A mode, then limits read before it was answered: the limits carry the mode they were read with, so they go
      // with their own version and the core refuses them instead of putting that mode back.
      const picked = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'APPROVAL', definitionHash: 'hash-sql_query', version: 4 });
      const limits = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'READ_ONLY', overrides: { rowLimit: 100 }, version: 4 });
      await settled();
      core.answers[0].resolve();
      await picked;
      core.answers[1].resolve();
      await expect(limits).rejects.toThrow('Changed elsewhere.');
      expect(modeBodies.map((b) => (b as ToolPairChange).version)).toEqual([4, 4]);
      expect(core.row).toEqual({ mode: 'APPROVAL', overrides: null, version: 5 });

      // Later, with the list read again, a stale version is not sent on by an old change of ours.
      const stale = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'OFF', definitionHash: 'hash-sql_query', version: 4 });
      await settled();
      core.answers[2].resolve();
      await expect(stale).rejects.toThrow('Changed elsewhere.');
      expect(modeBodies.at(-1)).toMatchObject({ mode: 'OFF', version: 4 });
    });

    it('still sends the second on the endpoint that was left, and takes no version from it for the endpoint shown now', async () => {
      const data = setup();
      const core = statefulCore();
      await data.open('dev');
      const limits = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'READ_ONLY', overrides: { rowLimit: 100 }, version: 4 });
      const picked = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'APPROVAL', definitionHash: 'hash-sql_query', version: 4 });
      await settled();
      // The route moves on while both are on their way: the same connection and tool are on that endpoint too.
      const stage: ToolGroup[] = [{ group: 'PostgreSQL', connection: 'dev-db', env: 'stage', tools: [tool('sql_query', 'READ_ONLY', { version: 4 })] }];
      toolsAnswer = () => Promise.resolve(stage);
      detailAnswer = () => Promise.resolve(detail({ endpoint: { slug: 'stage-readonly' } }));
      await data.open('stage-readonly');

      core.answers[0].resolve();
      await limits;
      // A mode picked on stage-readonly now, at the version its own row shows.
      const onStage = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'OFF', definitionHash: 'hash-sql_query', version: 4 });
      core.answers[1].resolve();
      await picked;
      expect(core.row).toEqual({ mode: 'APPROVAL', overrides: { rowLimit: 100 }, version: 6 });
      await settled();
      core.answers[2].resolve();
      await onStage.catch(() => undefined);

      expect(calls.filter((c) => c.startsWith('mode'))).toEqual(['mode sql_query READ_ONLY', 'mode sql_query APPROVAL', 'mode sql_query OFF']);
      // dev's second change followed its first; the one for stage-readonly went with its own row's version.
      expect(modeBodies.map((b) => (b as ToolPairChange).version)).toEqual([4, 5, 4]);
      expect(data.groups()).toEqual(stage);
    });

    it('shows the answer to a change when only another endpoint’s change waits behind it', async () => {
      const data = setup();
      const core = statefulCore();
      await data.open('dev');
      const onDev = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'APPROVAL', definitionHash: 'hash-sql_query', version: 4 });
      await settled();
      // The route goes to another endpoint, where a mode is picked too, and comes back before the first is answered.
      detailAnswer = () => Promise.resolve(detail({ endpoint: { slug: 'stage-readonly' } }));
      await data.open('stage-readonly');
      const onStage = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'OFF', definitionHash: 'hash-sql_query', version: 5 });
      detailAnswer = () => Promise.resolve(detail());
      await data.open('dev');
      expect(shown(data)).toMatchObject({ mode: 'READ_ONLY', version: 4 });

      core.answers[0].resolve();
      await onDev;
      // The answer of the change behind it is never drawn here, so this one is.
      expect(shown(data)).toMatchObject({ mode: 'APPROVAL', version: 5 });
      await settled();
      core.answers[1].resolve();
      await onStage;
      expect(calls.filter((c) => c.startsWith('mode'))).toEqual(['mode sql_query APPROVAL', 'mode sql_query OFF']);
      expect(shown(data)).toMatchObject({ mode: 'APPROVAL', version: 5 });
    });

    it('sends two modes picked in a row in order, and the last one stays', async () => {
      const data = setup();
      const core = statefulCore();
      await data.open('dev');
      const off = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'OFF', definitionHash: 'hash-sql_query', version: 4 });
      const approval = data.setMode({ toolKey: 'sql_query', connection: 'dev-db', mode: 'APPROVAL', definitionHash: 'hash-sql_query', version: 4 });
      await settled();
      core.answers[0].resolve();
      await off;
      core.answers[1].resolve();
      await approval;
      expect(modeBodies.map((b) => [(b as ToolPairChange).mode, (b as ToolPairChange).version])).toEqual([['OFF', 4], ['APPROVAL', 5]]);
      expect(shown(data)).toMatchObject({ mode: 'APPROVAL', version: 6 });
    });
  });

  it('stops listening when it is destroyed', async () => {
    const data = setup();
    await data.open('dev');
    expect(events.handlers.get('audit.call')?.size).toBe(1);
    expect(events.handlers.get('oauth.grant.changed')?.size).toBe(1);
    data.stop();
    expect(events.handlers.get('audit.call')?.size).toBe(0);
    expect(events.handlers.get('oauth.grant.changed')?.size).toBe(0);
    calls.length = 0;
    events.emit('oauth.grant.changed', { id: 'og_cursor', endpoint: 'dev' });
    await Promise.resolve();
    expect(calls).toEqual([]);
  });
});
