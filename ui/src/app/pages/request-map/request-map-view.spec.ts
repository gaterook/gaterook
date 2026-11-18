import { ClientsView } from '../../core/api/clients.api';
import { EndpointDetail } from '../../core/api/endpoints.api';
import { RouteCalls } from '../../core/api/request-map.api';
import { ReceivedShare, Share } from '../../core/api/teams.api';
import { chosenKeys, eventRoute, figures, hiddenNote, mapModel, pictured, routeRows, scoped, summary, weights } from './request-map-view';

/** What the map shows for what the core tells: nodes, routes between them, and the figures drawn from them. */
describe('request map view', () => {
  const endpoint = (slug: string, connections: { name: string; type: string; typeName: string; enabled?: boolean }[]): EndpointDetail =>
    ({ endpoint: { slug }, connections: connections.map((c) => ({ env: 'dev', health: 'ok', problem: null, tools: { read: 1, approval: 0, off: 0 }, ...c })) }) as unknown as EndpointDetail;
  const endpoints = [
    endpoint('dev', [{ name: 'dev-db', type: 'postgres', typeName: 'PostgreSQL' }, { name: 'dev-vm', type: 'ssh', typeName: 'SSH' }]),
    endpoint('incident-prod', [{ name: 'prod-logs', type: 'gcp-logging', typeName: 'GCP logs' }, { name: 'dev-db', type: 'postgres', typeName: 'PostgreSQL' }]),
  ];
  const clients = {
    scannedAt: null,
    clients: [
      { client: 'claude-desktop', name: 'Claude Desktop', links: [{ endpoint: 'dev', status: 'connected' }, { endpoint: 'incident-prod', status: 'connected' }] },
      { client: 'cursor', name: 'Cursor', links: [{ endpoint: 'dev', status: 'revoked' }] },
      { client: 'vscode', name: 'VS Code', links: [] },
    ],
  } as unknown as ClientsView;
  const shares = [
    {
      id: 'sh_1', endpoint: 'dev', mode: 'remote', title: 'Dev databases', state: 'active',
      grants: [
        { id: 'gr_priya', person: 'Priya Nair', email: 'priya@acme.example', external: false, state: 'live', sessions: 1 },
        { id: 'gr_jonas', person: 'Jonas Weber', email: 'jonas@partner.example', external: true, state: 'live', sessions: 0 },
        { id: 'gr_gone', person: 'Sam Lee', email: 'sam@acme.example', external: false, state: 'revoked', sessions: 0 },
      ],
    },
  ] as unknown as Share[];
  const route = (r: Partial<RouteCalls>): RouteCalls => ({ caller: 'app', client: 'claude-desktop', person: null, endpoint: 'dev', connection: 'dev-db', calls: 1, held: 0, refused: 0, failed: 0, lastAt: '2026-10-22T12:00:00Z', ...r });
  const routes = [
    route({ calls: 40, held: 2 }),
    route({ connection: 'dev-vm', calls: 4 }),
    route({ endpoint: 'incident-prod', connection: 'prod-logs', calls: 6, lastAt: '2026-10-22T12:20:00Z' }),
    route({ client: 'codex', calls: 10, refused: 1 }),
    route({ connection: null, calls: 3 }),
    route({ caller: 'teammate', client: 'teammate', person: 'priya@acme.example', calls: 14 }),
    route({ caller: 'teammate', client: 'teammate', person: 'Dana Kim', calls: 1 }),
    route({ connection: 'old-db', calls: 2 }),
  ];
  const model = mapModel({ endpoints, clients, shares, received: [], routes });

  it('lists each connection once, with the endpoints it serves, busiest first', () => {
    expect(model.services.map((s) => s.name)).toEqual(['dev-db', 'prod-logs', 'dev-vm', 'old-db']);
    expect(model.services[0].endpoints).toEqual(['dev', 'incident-prod']);
    expect(model.services[0].title).toBe('PostgreSQL');
    // A connection that was removed still has its calls, as a closed way.
    expect(model.services[3]).toMatchObject({ title: 'Removed connection', off: true });
  });

  it('puts AI apps first and teammates after them', () => {
    expect(model.callers.map((c) => c.key)).toEqual(['app:claude-desktop', 'app:codex', 'peer:gr_priya', 'peer:Dana Kim', 'peer:gr_jonas']);
    // An app that is connected appears without calls; one whose only link is revoked does not; one that only called does.
    expect(model.callers.find((c) => c.key === 'app:cursor')).toBeUndefined();
    expect(model.callers[1]).toMatchObject({ name: 'Codex', client: 'codex' });
  });

  it('knows a teammate by the grant of their share, and shows one it cannot place as a closed way', () => {
    expect(model.callers[2]).toMatchObject({ name: 'Priya Nair', initials: 'PN', share: 'Dev databases', live: true, external: false, off: false });
    expect(model.callers[4]).toMatchObject({ name: 'Jonas Weber', external: true, live: false });
    expect(model.callers[3]).toMatchObject({ name: 'Dana Kim', off: true });
    expect(model.callers.some((c) => c.name === 'Sam Lee')).toBe(false);
    expect(model.routes.find((r) => r.from === 'peer:gr_priya')?.to).toBe('service:dev-db');
  });

  it('sums a node\'s routes, and everything', () => {
    expect(figures(model, 'service:dev-db')).toMatchObject({ calls: 65, held: 2, refused: 1 });
    expect(figures(model, 'app:claude-desktop')).toMatchObject({ calls: 55, lastAt: '2026-10-22T12:20:00Z' });
    expect(figures(model, null).calls).toBe(80);
  });

  it('weighs a fibre in three steps against the busiest node', () => {
    const w = weights(model);
    expect(w.get('service:dev-db')).toBe(3);
    expect(w.get('peer:gr_priya')).toBe(2);
    expect(w.get('service:dev-vm')).toBe(1);
    expect(w.get('peer:gr_jonas')).toBe(0);
  });

  it('scopes to one endpoint', () => {
    const prod = scoped(model, 'incident-prod');
    expect(prod.services.map((s) => s.name)).toEqual(['dev-db', 'prod-logs']);
    expect(prod.callers.map((c) => c.key)).toEqual(['app:claude-desktop']);
    expect(figures(prod, null).calls).toBe(6);
    expect(scoped(model, null)).toBe(model);
  });

  it('highlights the chosen node with the other ends of its routes', () => {
    expect([...(chosenKeys(model, 'peer:gr_priya') ?? [])]).toEqual(['peer:gr_priya', 'service:dev-db']);
    expect([...(chosenKeys(model, 'service:prod-logs') ?? [])]).toEqual(['service:prod-logs', 'app:claude-desktop']);
    expect(chosenKeys(model, null)).toBeNull();
    expect(chosenKeys(model, 'gate')).toBeNull();
  });

  it('gives the routes as rows, busiest first, with the gateway\'s own tools named', () => {
    const rows = routeRows(model);
    expect(rows[0]).toMatchObject({ endpoint: 'dev', calls: 40, held: 2 });
    expect(rows[0].from.name).toBe('Claude Desktop');
    expect(rows.find((row) => row.to === null)?.calls).toBe(3);
    expect(routeRows(model, 'peer:gr_priya').map((row) => row.to?.name)).toEqual(['dev-db']);
  });

  it('says the map in one sentence', () => {
    expect(summary(model, 'hour', 2)).toBe('In the last hour, 2 AI apps and 2 teammates sent 80 requests through this computer to 4 services. 2 requests wait for you.');
    expect(summary(mapModel({ endpoints, clients, shares: [], received: [], routes: [] }), 'day', 0)).toBe('No requests passed this computer in the last 24 hours. Nothing waits for you.');
  });

  it('counts in the sentence what the requests reached, not what stands on the walls', () => {
    // Three services stand on the wall; the requests went to one of them.
    const one = mapModel({ endpoints, clients, shares, received: [], routes: [route({ connection: 'dev-vm', calls: 5 })] });
    expect(one.services.length).toBe(3);
    expect(summary(one, 'hour', 0)).toBe('In the last hour, 1 AI app sent 5 requests through this computer to 1 service. Nothing waits for you.');
    // The gateway's own tools reach no service.
    const own = mapModel({ endpoints, clients, shares, received: [], routes: [route({ connection: null, calls: 3 })] });
    expect(summary(own, 'hour', 0)).toBe('In the last hour, 1 AI app sent 3 requests through this computer. Nothing waits for you.');
  });

  it('keeps the busiest callers when the picture has fewer places, AI apps still first', () => {
    expect(pictured(model, 7)).toBe(model.callers);
    // Five callers, three places: Claude Desktop (55), Priya (14) and Codex (10) sent the most.
    expect(model.callers.map((c) => c.key)).toEqual(['app:claude-desktop', 'app:codex', 'peer:gr_priya', 'peer:Dana Kim', 'peer:gr_jonas']);
    expect(pictured(model, 3).map((c) => c.key)).toEqual(['app:claude-desktop', 'app:codex', 'peer:gr_priya']);
    // A teammate who asked stands before an app that did not.
    expect(pictured(model, 4).map((c) => c.key)).toEqual(['app:claude-desktop', 'app:codex', 'peer:gr_priya', 'peer:Dana Kim']);
    // Nobody asked: whoever can ask right now comes first, an app that is set up or a connected teammate.
    const quiet = mapModel({ endpoints, clients, shares, received: [], routes: [] });
    expect(quiet.callers.map((c) => c.key)).toEqual(['app:claude-desktop', 'peer:gr_jonas', 'peer:gr_priya']);
    expect(pictured(quiet, 2).map((c) => c.key)).toEqual(['app:claude-desktop', 'peer:gr_priya']);
  });

  it('says what the picture has no place for', () => {
    expect(hiddenNote({ callers: 0, services: 0, remotes: 0 })).toBeNull();
    expect(hiddenNote({ callers: 1, services: 0, remotes: 0 })).toBe('Not in the picture: 1 caller with fewer requests. The table lists every route.');
    expect(hiddenNote({ callers: 3, services: 12, remotes: 0 })).toBe('Not in the picture: 3 callers and 12 services with fewer requests. The table lists every route.');
    expect(hiddenNote({ callers: 3, services: 12, remotes: 2 })).toBe('Not in the picture: 3 callers, 12 services and 2 shared endpoints with fewer requests. The table lists every route.');
  });

  it('finds the ends of a call event', () => {
    expect(eventRoute(model, { client: 'codex', token: 'codex-laptop', endpoint: 'dev', connection: 'dev-db' })).toEqual({ from: 'app:codex', to: 'service:dev-db' });
    expect(eventRoute(model, { client: 'teammate', token: 'priya@acme.example', endpoint: 'dev', connection: 'dev-vm' })).toEqual({ from: 'peer:gr_priya', to: 'service:dev-vm' });
    expect(eventRoute(model, { client: 'teammate', token: 'priya@acme.example', endpoint: 'dev', connection: null })).toEqual({ from: 'peer:gr_priya', to: null });
    expect(eventRoute(model, { client: 'inspector', token: null, endpoint: 'dev', connection: 'nope' })).toEqual({ from: null, to: null });
  });

  it('puts what teammates share with this computer on the other wall, by the connection that brings it', () => {
    const received = [
      { id: 'gr_1', grant: 'gr_1', title: 'Staging services', host: 'priya@acme.example', hostName: 'Priya Nair', external: false, state: 'added', connection: 'priya-staging', endpoints: ['dev'], connected: true },
      { id: 'gr_2', grant: 'gr_2', title: 'Data warehouse', host: 'sam@acme.example', hostName: null, external: true, state: 'ready', connection: null, endpoints: [], connected: false },
      { id: 'rq_3', grant: null, title: 'Waiting', host: 'kim@acme.example', hostName: 'Kim', external: false, state: 'waiting', connection: null, endpoints: [], connected: false },
    ] as unknown as ReceivedShare[];
    const withPeer = [
      endpoint('dev', [{ name: 'dev-db', type: 'postgres', typeName: 'PostgreSQL' }, { name: 'priya-staging', type: 'peer-endpoint', typeName: 'Shared by a teammate' }, { name: 'old-peer', type: 'peer-endpoint', typeName: 'Shared by a teammate' }]),
    ];
    const shared = mapModel({
      endpoints: withPeer,
      clients,
      shares: [],
      received,
      routes: [route({ connection: 'priya-staging', calls: 7 }), route({ client: 'codex', connection: 'dev-db', calls: 2 })],
    });
    // A share's connection is no service of this computer.
    expect(shared.services.map((s) => s.name)).toEqual(['dev-db']);
    expect(shared.remotes.map((r) => r.key)).toEqual(['remote:priya-staging', 'remote:gr_2', 'remote:old-peer']);
    expect(shared.remotes[0]).toMatchObject({ kind: 'remote', name: 'Staging services', person: 'Priya Nair', initials: 'PN', live: true, off: false, endpoints: ['dev'] });
    // Approved and in no endpoint yet: a closed way, named by the address when there is no name.
    expect(shared.remotes[1]).toMatchObject({ name: 'Data warehouse', person: 'sam@acme.example', external: true, off: true });
    // A share's connection the list doesn't know still stands, by its name.
    expect(shared.remotes[2]).toMatchObject({ name: 'old-peer', title: 'Shared by a teammate', endpoints: ['dev'] });
    expect(shared.routes.find((r) => r.calls === 7)?.to).toBe('remote:priya-staging');
    expect(figures(shared, 'remote:priya-staging').calls).toBe(7);
    expect(weights(shared).get('remote:priya-staging')).toBe(3);
    expect(summary(shared, 'hour', 0)).toBe('In the last hour, 2 AI apps sent 9 requests through this computer to 1 service and 1 endpoint teammates share. Nothing waits for you.');
    expect(scoped(shared, 'dev').remotes.map((r) => r.key)).toEqual(['remote:priya-staging', 'remote:old-peer']);
    expect(scoped(shared, 'incident-prod').remotes).toEqual([]);
    expect(eventRoute(shared, { client: 'claude-desktop', token: null, endpoint: 'dev', connection: 'priya-staging' })).toEqual({ from: 'app:claude-desktop', to: 'remote:priya-staging' });
  });

  it('tells an app that is set up from one known only by its requests, and keeps callers without a client as one', () => {
    expect(model.callers[0]).toMatchObject({ key: 'app:claude-desktop', linked: true, endpoints: ['dev', 'incident-prod'] });
    const seen = mapModel({
      endpoints,
      clients,
      shares: [],
      received: [],
      routes: [route({ client: 'codex', calls: 2 }), route({ client: 'codex', endpoint: 'incident-prod', connection: 'prod-logs', calls: 1 }), route({ client: null, calls: 5 }), route({ client: null, connection: 'dev-vm', calls: 1 })],
    });
    const codex = seen.callers.find((c) => c.key === 'app:codex');
    expect(codex?.linked).toBeUndefined();
    expect(codex?.endpoints).toEqual(['dev', 'incident-prod']);
    expect(seen.callers.filter((c) => c.key === 'app:other')).toHaveLength(1);
    expect(seen.callers.find((c) => c.key === 'app:other')).toMatchObject({ name: 'Other apps', client: 'other' });
    expect(figures(seen, 'app:other').calls).toBe(6);
    // The event of such a call carries no client either.
    expect(eventRoute(seen, { client: null, token: 'ci-token', endpoint: 'dev', connection: 'dev-db' })).toEqual({ from: 'app:other', to: 'service:dev-db' });
  });

  it('matches a teammate by the label the core gives their calls: the address, else the name, 64 characters at most', () => {
    const long = `${'n'.repeat(70)}@acme.example`;
    const labelled = mapModel({
      endpoints,
      clients,
      received: [],
      shares: [{
        id: 'sh_2', endpoint: 'dev', mode: 'remote', title: 'Dev', state: 'active',
        grants: [
          { id: 'gr_blank', person: '  ', email: 'kim@acme.example', external: false, state: 'live', sessions: 0 },
          { id: 'gr_long', person: null, email: long, external: false, state: 'live', sessions: 0 },
          { id: 'gr_carol', person: 'Alice Adams', email: 'carol@acme.example', external: false, state: 'live', sessions: 0 },
        ],
      }] as unknown as Share[],
      routes: [
        route({ caller: 'teammate', client: 'teammate', person: 'kim@acme.example', calls: 3 }),
        route({ caller: 'teammate', client: 'teammate', person: long.slice(0, 64), calls: 2 }),
        route({ caller: 'teammate', client: 'teammate', person: null, calls: 1 }),
        route({ caller: 'teammate', client: 'teammate', person: 'carol@acme.example', calls: 4 }),
        route({ caller: 'teammate', client: 'teammate', person: 'Alice Adams', calls: 5 }),
      ],
    });
    // A chosen name is no label: calls carry the address, and a name another teammate took matches nobody's grant.
    expect(labelled.callers.find((c) => c.key === 'peer:gr_carol')).toMatchObject({ name: 'Alice Adams', label: 'carol@acme.example' });
    expect(figures(labelled, 'peer:gr_carol').calls).toBe(4);
    expect(labelled.callers.find((c) => c.key === 'peer:gr_blank')).toMatchObject({ name: 'kim@acme.example', label: 'kim@acme.example' });
    expect(figures(labelled, 'peer:gr_blank').calls).toBe(3);
    expect(figures(labelled, 'peer:gr_long').calls).toBe(2);
    // A call that names nobody is still somebody's: one closed way, called Teammate.
    expect(labelled.callers.find((c) => c.key === 'peer:teammate')).toMatchObject({ name: 'Teammate', off: true });
    expect(eventRoute(labelled, { client: 'teammate', token: long.slice(0, 64), endpoint: 'dev', connection: null }).from).toBe('peer:gr_long');
  });
});
