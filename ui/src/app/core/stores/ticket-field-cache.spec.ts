import { TestBed } from '@angular/core/testing';
import { ApiError } from '../api/api-error';
import { CreateMeta, DevelopmentApi, TrackerConnection, TrackerScope } from '../api/development.api';
import { EventStream } from '../events/event-stream';
import { TicketFieldCache } from './ticket-field-cache';

const conn = (id: string, state = 'connected') => ({ id, state }) as TrackerConnection;
const scope = (key: string) => ({ key }) as TrackerScope;
const meta = (scopeKey: string): CreateMeta => ({
  scope: scopeKey,
  types: [{ id: '10001', name: 'Task', fields: [] }],
  assignees: [{ id: scopeKey + '-user', name: scopeKey + ' user' }],
  sprints: [],
});

describe('TicketFieldCache', () => {
  let api: {
    connections: ReturnType<typeof vi.fn>;
    scopes: ReturnType<typeof vi.fn>;
    createMeta: ReturnType<typeof vi.fn>;
  };
  let cache: TicketFieldCache;
  let events: EventStream;

  beforeEach(() => {
    api = {
      connections: vi.fn().mockResolvedValue([conn('tc_1'), conn('tc_2', 'needs-sign-in')]),
      scopes: vi.fn((id: string) => Promise.resolve(id === 'tc_1' ? [scope('PAY'), scope('ORD')] : [scope('acme/web')])),
      createMeta: vi.fn((id: string, scopeKey: string) => Promise.resolve(meta(id + ':' + scopeKey))),
    };
    TestBed.configureTestingModule({ providers: [{ provide: DevelopmentApi, useValue: api }] });
    cache = TestBed.inject(TicketFieldCache);
    events = TestBed.inject(EventStream);
  });

  it('reads issue types and users once for every project of a connected tracker', async () => {
    cache.start();
    await vi.waitFor(() => expect(api.createMeta).toHaveBeenCalledTimes(2));
    expect(api.scopes).toHaveBeenCalledExactlyOnceWith('tc_1');
    expect(api.createMeta.mock.calls).toEqual([
      ['tc_1', 'PAY'],
      ['tc_1', 'ORD'],
    ]);
    expect(cache.peek('tc_1', 'PAY')).toEqual({ meta: meta('tc_1:PAY') });
    expect(cache.peek('tc_1', 'ORD')).toEqual({ meta: meta('tc_1:ORD') });

    cache.start();
    const reads = api.connections.mock.calls.length;
    events.emit('development.trackers', { changed: true, connectionId: 'tc_1' });
    await vi.waitFor(() => expect(api.connections.mock.calls.length).toBeGreaterThan(reads));
    expect(api.createMeta).toHaveBeenCalledTimes(2);
    expect(api.scopes).toHaveBeenCalledTimes(1);
    await expect(cache.meta('tc_1', 'PAY')).resolves.toEqual(meta('tc_1:PAY'));
    expect(api.createMeta).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed project failed until it is read again on purpose', async () => {
    const down = new ApiError('server', 503, { title: 'Jira is down', detail: 'Try later.' });
    api.createMeta.mockImplementation((id: string, scopeKey: string) =>
      scopeKey === 'ORD' ? Promise.reject(down) : Promise.resolve(meta(id + ':' + scopeKey)),
    );
    cache.start();
    await vi.waitFor(() => expect(cache.peek('tc_1', 'ORD')).toEqual({ error: down }));
    expect(cache.peek('tc_1', 'PAY')).toEqual({ meta: meta('tc_1:PAY') });
    await expect(cache.meta('tc_1', 'ORD')).rejects.toBe(down);
    expect(api.createMeta).toHaveBeenCalledTimes(2);

    api.createMeta.mockResolvedValue(meta('tc_1:ORD'));
    await expect(cache.meta('tc_1', 'ORD', true)).resolves.toEqual(meta('tc_1:ORD'));
    expect(api.createMeta).toHaveBeenCalledTimes(3);
    expect(cache.peek('tc_1', 'ORD')).toEqual({ meta: meta('tc_1:ORD') });
  });

  it('reads a connection again when its credential changed, and reads a new connection once', async () => {
    cache.start();
    await vi.waitFor(() => expect(api.createMeta).toHaveBeenCalledTimes(2));
    api.createMeta.mockClear();
    api.scopes.mockClear();

    api.connections.mockResolvedValue([conn('tc_1'), conn('tc_2')]);
    events.emit('development.trackers', { changed: true, connectionId: 'tc_1', reloadTicketFields: true });
    await vi.waitFor(() => expect(api.createMeta).toHaveBeenCalledTimes(3));
    expect(new Set(api.createMeta.mock.calls.map((call) => call.join('\0')))).toEqual(new Set([
      'tc_1\0PAY', 'tc_1\0ORD', 'tc_2\0acme/web',
    ]));
    expect(new Set(api.scopes.mock.calls.map((call) => call[0]))).toEqual(new Set(['tc_1', 'tc_2']));

    api.connections.mockResolvedValue([conn('tc_2')]);
    events.emit('development.trackers', { changed: true, connectionId: 'tc_1' });
    await vi.waitFor(() => expect(cache.peek('tc_1', 'PAY')).toBeNull());
    expect(cache.peek('tc_2', 'acme/web')).toEqual({ meta: meta('tc_2:acme/web') });
    expect(api.createMeta).toHaveBeenCalledTimes(3);
  });

  it('shares one read while a project is still loading', async () => {
    let finish!: (meta: CreateMeta) => void;
    api.createMeta.mockReturnValue(new Promise<CreateMeta>((resolve) => (finish = resolve)));
    const first = cache.meta('tc_1', 'PAY');
    const second = cache.meta('tc_1', 'PAY');
    expect(api.createMeta).toHaveBeenCalledTimes(1);
    finish(meta('tc_1:PAY'));
    await expect(first).resolves.toEqual(meta('tc_1:PAY'));
    await expect(second).resolves.toEqual(meta('tc_1:PAY'));
    expect(api.createMeta).toHaveBeenCalledTimes(1);
  });

  it('drops the lists when the core process is replaced and reads them again', async () => {
    cache.start();
    await vi.waitFor(() => expect(api.createMeta).toHaveBeenCalledTimes(2));
    cache.reset();
    await vi.waitFor(() => expect(api.createMeta).toHaveBeenCalledTimes(4));
    expect(cache.peek('tc_1', 'PAY')).toEqual({ meta: meta('tc_1:PAY') });
  });
});
