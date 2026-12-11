import { TestBed } from '@angular/core/testing';
import {
  AgentAccount,
  AgentModelList,
  DevelopmentAgent,
  DevelopmentApi,
} from '../api/development.api';
import { AgentModelsStore, MODEL_CACHE_TTL_MS } from './agent-models.store';

const account = (id: string, overrides: Partial<AgentAccount> = {}): AgentAccount =>
  ({
    id,
    name: id,
    folder: null,
    folderDisplay: null,
    usual: true,
    isDefault: true,
    signedInAs: null,
    signedInAsVerified: false,
    signIn: 'signedIn',
    signInCheckedAt: null,
    plan: null,
    limitedUntil: null,
    createdAt: '2026-12-09T00:00:00Z',
    version: 1,
    verified: true,
    ...overrides,
  }) as AgentAccount;

const agent = (
  id: string,
  state: DevelopmentAgent['state'],
  accounts: readonly AgentAccount[],
): DevelopmentAgent =>
  ({
    id,
    name: id,
    programs: [id],
    protocol: 'acp',
    accountEnv: null,
    loginCommand: null,
    interactiveLogin: false,
    maxAccounts: 0,
    state,
    program: state === 'ready' ? `/usr/bin/${id}` : null,
    programDisplay: state === 'ready' ? `/usr/bin/${id}` : null,
    version: state === 'ready' ? '1.0.0' : null,
    minimum: null,
    methods: [],
    accounts,
  }) as DevelopmentAgent;

describe('AgentModelsStore', () => {
  let api: { accountModels: ReturnType<typeof vi.fn> };
  let store: AgentModelsStore;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T10:00:00Z'));
    api = {
      accountModels: vi.fn(),
    };
    TestBed.configureTestingModule({
      providers: [{ provide: DevelopmentApi, useValue: api }],
    });
    store = TestBed.inject(AgentModelsStore);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('caches loaded models for 12 hours using server loadedAt and refreshes once expired', async () => {
    api.accountModels
      .mockResolvedValueOnce({
        models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
        message: null,
        recentModelIds: ['gemini-4-neon'],
        loadedAt: '2026-12-09T09:00:00Z',
      } satisfies AgentModelList)
      .mockResolvedValueOnce({
        models: [{ id: 'gemini-5', label: 'Gemini 5' }],
        message: null,
        recentModelIds: [],
        loadedAt: '2026-12-09T21:00:00Z',
      } satisfies AgentModelList);

    const first = await store.ensure('ac_cursor');
    expect(first.models.map((m) => m.id)).toEqual(['gemini-4-neon']);
    expect(store.entry('ac_cursor')?.loading).toBe(false);
    expect(api.accountModels).toHaveBeenCalledTimes(1);

    // 10h 59m after 10:00 = 11h 59m after server loadedAt (09:00): still fresh.
    vi.advanceTimersByTime(10 * 60 * 60 * 1000 + 59 * 60 * 1000);
    const cached = await store.ensure('ac_cursor');
    expect(cached.models.map((m) => m.id)).toEqual(['gemini-4-neon']);
    expect(api.accountModels).toHaveBeenCalledTimes(1);

    // 1 more minute reaches 12h from server loadedAt: expires and reloads.
    vi.advanceTimersByTime(60 * 1000);
    expect(store.isFresh('ac_cursor')).toBe(false);
    const refreshed = await store.ensure('ac_cursor');
    expect(refreshed.models.map((m) => m.id)).toEqual(['gemini-5']);
    expect(api.accountModels).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent loads for the same account', async () => {
    let resolve!: (value: AgentModelList) => void;
    api.accountModels.mockReturnValueOnce(new Promise<AgentModelList>((r) => (resolve = r)));

    const first = store.ensure('ac_1');
    const second = store.ensure('ac_1');
    expect(store.entry('ac_1')?.loading).toBe(true);
    expect(api.accountModels).toHaveBeenCalledTimes(1);

    resolve({ models: [{ id: 'sonnet', label: 'Sonnet' }], message: null });
    const [a, b] = await Promise.all([first, second]);
    expect(a.models.map((m) => m.id)).toEqual(['sonnet']);
    expect(b.models.map((m) => m.id)).toEqual(['sonnet']);
  });

  it('does not cache failures or empty model lists for 12 hours and supports forced refresh', async () => {
    api.accountModels
      .mockResolvedValueOnce({ models: [], message: 'Temporarily unavailable' })
      .mockResolvedValueOnce({ models: [{ id: 'opus', label: 'Opus' }], message: null })
      .mockResolvedValueOnce({ models: [{ id: 'opus-2', label: 'Opus 2' }], message: null });

    const failed = await store.ensure('ac_1');
    expect(failed.message).toBe('Temporarily unavailable');
    expect(store.isFresh('ac_1')).toBe(false);

    const recovered = await store.ensure('ac_1');
    expect(recovered.models.map((m) => m.id)).toEqual(['opus']);
    expect(store.isFresh('ac_1')).toBe(true);

    const forced = await store.ensure('ac_1', { force: true });
    expect(forced.models.map((m) => m.id)).toEqual(['opus-2']);
    expect(api.accountModels).toHaveBeenLastCalledWith('ac_1', true);
  });

  it('preloads ready connected accounts, immediately preloads newly connected IDEs, and evicts removed accounts', async () => {
    api.accountModels.mockImplementation((id: string) =>
      Promise.resolve({ models: [{ id: `m-${id}`, label: `Model ${id}` }], message: null }),
    );

    store.preloadForAgents([
      agent('codex', 'ready', [account('ac_codex', { signIn: 'signedIn' })]),
      agent('cursor', 'missing', [account('ac_cursor', { signIn: 'unknown' })]),
      agent('copilot', 'ready', [account('ac_copilot', { signIn: 'notSignedIn' })]),
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(api.accountModels).toHaveBeenCalledTimes(1);
    expect(api.accountModels).toHaveBeenCalledWith('ac_codex', false);
    expect(store.isFresh('ac_codex')).toBe(true);

    // Cursor becomes installed/ready and Copilot signs in -> both preload immediately without waiting for selection.
    store.preloadForAgents([
      agent('codex', 'ready', [account('ac_codex', { signIn: 'signedIn' })]),
      agent('cursor', 'ready', [account('ac_cursor', { signIn: 'signedIn' })]),
      agent('copilot', 'ready', [account('ac_copilot', { signIn: 'signedIn' })]),
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(api.accountModels).toHaveBeenCalledTimes(3);
    expect(store.isFresh('ac_cursor')).toBe(true);
    expect(store.isFresh('ac_copilot')).toBe(true);

    // Removing ac_copilot evicts its cached models.
    store.preloadForAgents([
      agent('codex', 'ready', [account('ac_codex', { signIn: 'signedIn' })]),
      agent('cursor', 'ready', [account('ac_cursor', { signIn: 'signedIn' })]),
    ]);
    expect(store.entry('ac_copilot')).toBeUndefined();
    expect(store.entry('ac_cursor')?.list?.models[0].id).toBe('m-ac_cursor');
  });

  it('keeps a loaded catalog when a later refresh fails', async () => {
    api.accountModels
      .mockResolvedValueOnce({ models: [{ id: 'sonnet', label: 'Sonnet' }], message: null })
      .mockRejectedValueOnce(new Error('The CLI is busy'));

    await store.ensure('ac_1');
    const kept = await store.ensure('ac_1', { force: true });
    expect(kept.models.map((m) => m.id)).toEqual(['sonnet']);
    expect(store.entry('ac_1')?.list?.models.map((m) => m.id)).toEqual(['sonnet']);
    expect(store.entry('ac_1')?.loading).toBe(false);
    expect(store.isFresh('ac_1')).toBe(true);
  });

  it('updates recent models synchronously and clears everything on reset', async () => {
    api.accountModels.mockResolvedValue({
      models: [
        { id: 'a', label: 'A' },
        { id: 'b', label: 'B' },
      ],
      recentModelIds: ['a'],
      message: null,
    });
    await store.ensure('ac_1');
    store.rememberModel('ac_1', 'b');
    expect(store.entry('ac_1')?.list?.recentModelIds).toEqual(['b', 'a']);

    store.clear();
    expect(store.entry('ac_1')).toBeUndefined();
    expect(MODEL_CACHE_TTL_MS).toBe(12 * 60 * 60 * 1000);
  });
});
