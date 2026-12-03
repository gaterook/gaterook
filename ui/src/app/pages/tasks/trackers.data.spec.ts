import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, SignInFlow } from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { SIGN_IN_ENDED, connectionName, followSignIn, withScheme } from './trackers.data';

const WAITING: SignInFlow = {
  flowId: 'f1',
  kind: 'jira',
  state: 'waiting',
  sites: [],
  connection: null,
  error: null,
};

describe('followSignIn', () => {
  let handlers: ((data: unknown) => void)[];
  let signInFlow: ReturnType<typeof vi.fn>;
  let seen: SignInFlow[];
  let stop: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    handlers = [];
    seen = [];
    signInFlow = vi.fn().mockResolvedValue({ ...WAITING, state: 'choose-site' });
    const events = {
      on: (_: string, h: (data: unknown) => void) => {
        handlers.push(h);
        return () => (handlers = handlers.filter((x) => x !== h));
      },
    } as unknown as EventStream;
    stop = followSignIn({ signInFlow } as unknown as DevelopmentApi, events, 'f1', (f) =>
      seen.push(f),
    );
  });
  afterEach(() => vi.useRealTimers());

  it('reads the flow on its own events and every few seconds', async () => {
    handlers.forEach((h) => h({ flowId: 'f2', state: 'done' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(signInFlow).not.toHaveBeenCalled();
    handlers.forEach((h) => h({ flowId: 'f1', state: 'choose-site' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.map((f) => f.state)).toEqual(['choose-site']);
    await vi.advanceTimersByTimeAsync(3000);
    expect(signInFlow).toHaveBeenCalledTimes(2);
  });

  it('ends a flow the core no longer knows, and waits out other failures', async () => {
    signInFlow.mockRejectedValueOnce(new ApiError('network', 0, {}));
    await vi.advanceTimersByTimeAsync(3000);
    expect(seen).toEqual([]);
    signInFlow.mockRejectedValueOnce(new ApiError('not-found', 404, {}));
    await vi.advanceTimersByTimeAsync(3000);
    expect(seen).toEqual([{ ...WAITING, kind: '', state: 'failed', error: SIGN_IN_ENDED }]);
  });

  it('never goes back to an older answer that arrives after a newer one', async () => {
    let older!: (f: SignInFlow) => void;
    signInFlow
      .mockReturnValueOnce(new Promise((r) => (older = r)))
      .mockResolvedValueOnce({ ...WAITING, state: 'choose-site' });
    await vi.advanceTimersByTimeAsync(3000);
    handlers.forEach((h) => h({ flowId: 'f1', state: 'choose-site' }));
    await vi.advanceTimersByTimeAsync(0);
    older(WAITING);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.map((f) => f.state)).toEqual(['choose-site']);
  });

  it('stops listening and reading when stopped', async () => {
    stop();
    expect(handlers).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signInFlow).not.toHaveBeenCalled();
  });
});

describe('ticket system connection helpers', () => {
  it('adds https to a typed address and names a connection by its host', () => {
    expect(withScheme(' github.acme.example ')).toBe('https://github.acme.example');
    expect(withScheme('http://jira.local')).toBe('http://jira.local');
    expect(connectionName('acme.atlassian.net', ['acme-atlassian-net'])).toBe('acme-atlassian-net-2');
    expect(connectionName('10.0.0.5', [])).toBe('tracker-10-0-0-5');
  });
});
