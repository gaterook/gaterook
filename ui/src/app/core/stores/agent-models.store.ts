import { Injectable, inject, signal } from '@angular/core';
import { isApiError } from '../api/api-error';
import { AgentModelList, DevelopmentAgent, DevelopmentApi } from '../api/development.api';
import { problem } from '../../pages/tasks/trackers.data';
import { safeStorage } from '../../kit/storage';

/** How long a discovered model list stays valid in memory before refreshing (or until restart). */
export const MODEL_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const PICKER_REFRESH_INTERVAL_MS = 60_000;
const SAVED_EFFORTS = 'gw-model-efforts';
const MAX_SAVED_EFFORTS = 500;

/** The effort a person last chose for a model of an account. */
type SavedEffort = readonly [accountId: string, model: string, effort: string];

export interface AccountModelsEntry {
  readonly list: AgentModelList | null;
  readonly loadedAt: number | null;
  /** When the CLI was last asked for models, including an unsuccessful refresh. */
  readonly checkedAt?: number;
  readonly refreshMessage?: string;
  readonly loading: boolean;
}

/**
 * In-memory cache of AI IDE model catalogs per account, shared across every task and picker.
 * Valid for 12 hours from load time or until application restart, whichever comes first.
 */
@Injectable({ providedIn: 'root' })
export class AgentModelsStore {
  private readonly api = inject(DevelopmentApi);
  private readonly entries = signal<ReadonlyMap<string, AccountModelsEntry>>(new Map());
  private readonly inFlight = new Map<string, Promise<AgentModelList>>();
  private readonly refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly generations = new Map<string, number>();
  /** Tracks each account's readiness signature so newly installed or signed-in IDEs preload immediately. */
  private readonly accountStates = new Map<string, string>();
  /** Newest first. Kept on this computer: a chosen effort outlives the catalogs and the core. */
  private readonly efforts = signal(readSavedEfforts());

  entry(accountId: string): AccountModelsEntry | undefined {
    return this.entries().get(accountId);
  }

  isFresh(accountId: string, now = Date.now()): boolean {
    return this.entryFresh(this.entries().get(accountId), now);
  }

  /**
   * Returns cached models immediately while fresh; deduplicates concurrent loads and refreshes once expired
   * or when forced.
   */
  ensure(
    accountId: string,
    options?: { readonly force?: boolean; readonly background?: boolean; readonly silent?: boolean },
  ): Promise<AgentModelList> {
    if (typeof this.api.accountModels !== 'function') {
      return Promise.resolve({ models: [], message: null });
    }
    const force = options?.force ?? false;
    const silent = options?.silent ?? false;
    const current = this.entries().get(accountId);
    if (!force && !silent && this.entryFresh(current)) {
      return Promise.resolve(current!.list!);
    }
    if (!force) {
      const running = this.inFlight.get(accountId);
      if (running) return running;
    }
    const generation = force ? this.bumpGeneration(accountId) : (this.generations.get(accountId) ?? 0);
    if (!silent) {
      const keep = current?.list?.models.length ? current.list : null;
      this.setEntry(accountId, {
        ...current,
        list: keep,
        loadedAt: keep ? current!.loadedAt : null,
        loading: !keep,
      });
    }
    const request = this.fetch(accountId, force, generation, force && silent).finally(() => {
      if (this.inFlight.get(accountId) === request) this.inFlight.delete(accountId);
    });
    this.inFlight.set(accountId, request);
    return request;
  }

  /** Opening the Codex picker rechecks the provider in the background after a minute. */
  async refreshOnOpen(accountId: string): Promise<void> {
    const pending = this.inFlight.get(accountId);
    if (pending) {
      // A preload can return an older catalog from the core's cache. Check its timestamp once it arrives.
      const generation = this.generations.get(accountId);
      await pending;
      if (this.generations.get(accountId) !== generation || this.inFlight.has(accountId)) return;
    }
    const checkedAt = this.entry(accountId)?.checkedAt;
    if (checkedAt !== undefined && Date.now() < checkedAt + PICKER_REFRESH_INTERVAL_MS) return;
    await this.ensure(accountId, { force: true, silent: true });
  }

  /**
   * Warms the cache in the background for every ready, signed-in (or unknown sign-in) account, immediately
   * starts loading newly connected IDEs/accounts, and evicts removed accounts.
   */
  preloadForAgents(agents: readonly DevelopmentAgent[]): void {
    const present = new Set<string>();
    const readyToPreload: { readonly id: string; readonly invalidate: boolean }[] = [];
    for (const agent of agents) {
      const ready = agent.state === 'ready';
      for (const account of agent.accounts ?? []) {
        present.add(account.id);
        const signature = `${agent.state}:${account.verified}:${account.signIn}`;
        const previous = this.accountStates.get(account.id);
        this.accountStates.set(account.id, signature);
        const usable = ready && account.verified && account.signIn !== 'notSignedIn';
        if (!usable) {
          if (previous !== undefined && previous !== signature) {
            this.evict(account.id);
          }
          continue;
        }
        const becameUsable = previous !== undefined && previous !== signature;
        readyToPreload.push({ id: account.id, invalidate: becameUsable });
      }
    }
    for (const known of [...this.accountStates.keys()]) {
      if (!present.has(known)) {
        this.accountStates.delete(known);
        this.evict(known);
      }
    }
    for (const known of [...this.entries().keys()]) {
      if (!present.has(known)) {
        this.evict(known);
      }
    }
    for (const item of readyToPreload) {
      if (item.invalidate) this.evict(item.id);
      if (!this.isFresh(item.id)) {
        void this.ensure(item.id, { background: true });
      }
    }
  }

  /** Refreshes one account silently after the core finishes a background preload. */
  handleModelsEvent(accountId: string): void {
    if (!accountId) return;
    const current = this.entries().get(accountId);
    void this.ensure(accountId, { background: true, silent: !!current?.list?.models.length });
  }

  /** Updates recent model shortcuts synchronously when the user picks or starts with a model. */
  rememberModel(accountId: string, modelId: string): void {
    const current = this.entries().get(accountId);
    if (!current?.list) return;
    const existing = current.list.recentModelIds ?? [];
    const nextRecent = [modelId, ...existing.filter((id) => id !== modelId)].slice(0, 3);
    this.setEntry(accountId, {
      ...current,
      list: { ...current.list, recentModelIds: nextRecent },
    });
  }

  /** The efforts chosen on this account, by model. */
  savedEfforts(accountId: string): Readonly<Record<string, string>> {
    return Object.fromEntries(
      this.efforts().filter(([account]) => account === accountId).map(([, model, effort]) => [model, effort]),
    );
  }

  /** Keeps an effort the person chose for a model. Default, an empty effort, forgets the last one. */
  saveEffort(accountId: string, model: string, effort: string): void {
    const others = this.efforts().filter(([account, id]) => account !== accountId || id !== model);
    const next = effort ? [[accountId, model, effort] as const, ...others].slice(0, MAX_SAVED_EFFORTS) : others;
    this.efforts.set(next);
    safeStorage.set(SAVED_EFFORTS, JSON.stringify(next));
  }

  /** Clears all cached model lists (e.g. when the core restarts). */
  clear(): void {
    for (const id of [...this.generations.keys(), ...this.entries().keys()]) {
      this.bumpGeneration(id);
    }
    this.inFlight.clear();
    this.accountStates.clear();
    for (const id of this.refreshTimers.keys()) this.clearRefresh(id);
    this.entries.set(new Map());
  }

  private async fetch(
    accountId: string,
    force: boolean,
    generation: number,
    silentRefresh: boolean,
  ): Promise<AgentModelList> {
    let list: AgentModelList;
    let keepOnError = silentRefresh;
    try {
      list = await this.api.accountModels(accountId, force);
    } catch (err) {
      list = { models: [], message: problem(err, 'The models didn’t load').detail };
      const temporary = !isApiError(err) || err.kind === 'network' || err.kind === 'server' || [408, 429].includes(err.status);
      keepOnError = !silentRefresh || temporary;
    }
    if ((this.generations.get(accountId) ?? 0) !== generation) return list;
    const now = Date.now();
    const previous = this.entry(accountId);
    // A temporary CLI failure can be a successful HTTP response containing only a message.
    if (keepOnError && !list.models.length && list.message && previous?.list?.models.length) {
      const refreshMessage = silentRefresh ? 'Showing the last loaded models. ' + list.message : previous.refreshMessage;
      this.setEntry(accountId, { ...previous, checkedAt: now, loading: false, refreshMessage });
      return previous.list;
    }
    const loadedAt = list.models.length ? resolvedLoadedAt(list.loadedAt, now) : null;
    this.setEntry(accountId, { list, loadedAt, checkedAt: force ? now : loadedAt ?? now, loading: false });
    return list;
  }

  private entryFresh(entry: AccountModelsEntry | undefined, now = Date.now()): boolean {
    return (
      !!entry?.list?.models.length &&
      entry.loadedAt !== null &&
      now < entry.loadedAt + MODEL_CACHE_TTL_MS
    );
  }

  private evict(accountId: string): void {
    this.bumpGeneration(accountId);
    this.clearRefresh(accountId);
    this.inFlight.delete(accountId);
    if (!this.entries().has(accountId)) return;
    this.entries.update((map) => {
      const next = new Map(map);
      next.delete(accountId);
      return next;
    });
  }

  private setEntry(accountId: string, entry: AccountModelsEntry): void {
    this.entries.update((map) => {
      const next = new Map(map);
      next.set(accountId, entry);
      return next;
    });
    if (entry.loadedAt !== null && entry.list?.models.length && !entry.loading) {
      this.scheduleRefresh(accountId, entry.loadedAt);
    } else if (!entry.list?.models.length) {
      this.clearRefresh(accountId);
    }
  }

  /** Reloads a successful catalog when its 12-hour TTL elapses, without a loading state. */
  private scheduleRefresh(accountId: string, loadedAt: number): void {
    this.clearRefresh(accountId);
    const delay = loadedAt + MODEL_CACHE_TTL_MS - Date.now();
    if (delay <= 0) return;
    const timer = setTimeout(() => {
      this.refreshTimers.delete(accountId);
      if (this.entryFresh(this.entries().get(accountId))) return;
      void this.ensure(accountId, { silent: true });
    }, delay);
    this.refreshTimers.set(accountId, timer);
  }

  private clearRefresh(accountId: string): void {
    const timer = this.refreshTimers.get(accountId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.refreshTimers.delete(accountId);
  }

  private bumpGeneration(accountId: string): number {
    const next = (this.generations.get(accountId) ?? 0) + 1;
    this.generations.set(accountId, next);
    return next;
  }
}

function resolvedLoadedAt(serverLoadedAt: string | null | undefined, now: number): number {
  if (!serverLoadedAt) return now;
  const parsed = Date.parse(serverLoadedAt);
  return Number.isFinite(parsed) && parsed <= now ? parsed : now;
}

function readSavedEfforts(): readonly SavedEffort[] {
  try {
    const saved: unknown = JSON.parse(safeStorage.get(SAVED_EFFORTS) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved.filter((entry): entry is SavedEffort =>
      Array.isArray(entry) && entry.length === 3 && entry.every(value => typeof value === 'string'),
    ).slice(0, MAX_SAVED_EFFORTS);
  } catch {
    return [];
  }
}
