import { Injectable, inject, signal } from '@angular/core';
import { AgentModelList, DevelopmentAgent, DevelopmentApi } from '../api/development.api';
import { problem } from '../../pages/tasks/trackers.data';

/** How long a discovered model list stays valid in memory before refreshing (or until restart). */
export const MODEL_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

export interface AccountModelsEntry {
  readonly list: AgentModelList | null;
  readonly loadedAt: number | null;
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
        list: keep,
        loadedAt: keep ? current!.loadedAt : null,
        loading: !keep,
      });
    }
    let request!: Promise<AgentModelList>;
    request = this.fetch(accountId, force, generation, () => {
      if (this.inFlight.get(accountId) === request) this.inFlight.delete(accountId);
    });
    this.inFlight.set(accountId, request);
    return request;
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
    onDone: () => void,
  ): Promise<AgentModelList> {
    try {
      const list = await this.api.accountModels(accountId, force);
      if ((this.generations.get(accountId) ?? 0) === generation) {
        const now = Date.now();
        const loadedAt = list.models.length ? resolvedLoadedAt(list.loadedAt, now) : null;
        this.setEntry(accountId, { list, loadedAt, loading: false });
      }
      return list;
    } catch (err) {
      const fallback: AgentModelList = {
        models: [],
        message: problem(err, 'The models didn’t load').detail,
      };
      if ((this.generations.get(accountId) ?? 0) === generation) {
        const previous = this.entries().get(accountId);
        // A running task keeps the last catalog. A failed refresh must not put the selector back into loading.
        if (previous?.list?.models.length) {
          this.setEntry(accountId, { ...previous, loading: false });
        } else {
          this.setEntry(accountId, { list: fallback, loadedAt: null, loading: false });
        }
      }
      const kept = this.entries().get(accountId);
      return kept?.list?.models.length ? kept.list : fallback;
    } finally {
      onDone();
    }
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
