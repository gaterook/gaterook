import { computed, effect, inject, resource, untracked } from '@angular/core';
import { AgentModelList, AgentModelOption, DevelopmentApi } from '../../core/api/development.api';
import { AgentModelsStore } from '../../core/stores/agent-models.store';
import { cursorModelOption } from './cursor-model';

/**
 * The current account's model list, served from the shared 12-hour cache, plus a live probe when Claude needs
 * model-specific modes or Cursor needs a saved variant that the cached catalog does not offer.
 */
export function accountModels(accountId: () => string | undefined, provider: () => string, selectedModel: () => string) {
  const api = inject(DevelopmentApi);
  const store = inject(AgentModelsStore);
  effect(() => {
    const id = accountId();
    if (!id) return;
    // A new preview for the same account must not reload a completed empty or failed catalog.
    untracked(() => {
      const current = store.entry(id);
      if (!current) {
        void store.ensure(id);
        return;
      }
      if (!current.loading && current.loadedAt !== null && current.list?.models.length && !store.isFresh(id)) {
        void store.ensure(id);
      }
    });
  });
  const entry = computed(() => {
    const id = accountId();
    return id ? store.entry(id) : undefined;
  });
  const catalogValue = computed(() => entry()?.list ?? undefined);
  const loading = computed(() => {
    const id = accountId();
    if (!id) return false;
    const current = entry();
    return current ? current.loading : true;
  });
  const pending = new Map<string, Promise<AgentModelList>>();
  function probe(account: string, model: string): Promise<AgentModelList> {
    const key = JSON.stringify([account, model]);
    const existing = pending.get(key);
    if (existing) return existing;
    const promise = api.accountModels(account, model).finally(() => pending.delete(key));
    pending.set(key, promise);
    return promise;
  }
  function needsProbe(list: AgentModelList | undefined, model: string): boolean {
    if (!list || !model) return false;
    if (provider() === 'cursor') return model.endsWith(']') && !cursorModelOption(model, list.models);
    return provider() === 'claude-code' && !!list.defaultModel && model !== list.defaultModel;
  }
  const nativeSettings = resource({
    params: () => {
      const account = accountId();
      const model = selectedModel();
      return account && needsProbe(catalogValue(), model) ? { account, model } : undefined;
    },
    loader: ({ params }) => probe(params.account, params.model),
  });
  const selectedOption = (list: AgentModelList | undefined, model: string) =>
    list?.models.find(option => option.id === (model || list.defaultModel));
  return {
    defaultModel: computed(() => catalogValue()?.defaultModel ?? ''),
    refreshOnOpen(): void {
      const id = accountId();
      if (id && provider() === 'codex') void store.refreshOnOpen(id);
    },
    optionAfterPick(agent: string, model: string): Promise<AgentModelOption | undefined> {
      const list = catalogValue();
      const account = accountId();
      if (agent === 'claude-code' && account && needsProbe(list, model)) {
        return probe(account, model).then(result => selectedOption(result, model));
      }
      return Promise.resolve(selectedOption(list, model));
    },
    options: computed(() => {
      if (provider() === 'cursor' && nativeSettings.hasValue() && nativeSettings.value().models.length) {
        return nativeSettings.value().models;
      }
      return catalogValue()?.models ?? [];
    }),
    recentIds: computed(() => {
      const current = catalogValue();
      return current?.recentModelIds?.filter(id => id === '' || current.models.some(m => m.id === id)) ?? [];
    }),
    savedEfforts: computed(() => store.savedEfforts(accountId() ?? '')),
    saveEffort(model: string, effort: string): void {
      const id = accountId();
      if (id) store.saveEffort(id, model, effort);
    },
    /** A missing capability or default means the provider could not report this setting. */
    nativeModes(agent: string, model: string, effort: string, ultra: boolean | null, fast: boolean | null) {
      if (agent !== 'codex' && agent !== 'claude-code') return { ultra: null, fast: null };
      const base = catalogValue();
      const list = agent === 'claude-code' && needsProbe(base, model)
        ? (nativeSettings.hasValue() ? nativeSettings.value() : undefined) : base;
      const option = selectedOption(list, model);
      const defaultUltra = agent === 'codex' && effort ? false : list?.ultraMode;
      return {
        ultra: option?.supportsUltra ? ultra ?? defaultUltra ?? null : null,
        fast: option?.supportsFast ? fast ?? list?.fastMode ?? null : null,
      };
    },
    loading,
    checkingModes: nativeSettings.isLoading,
    message: computed(() => entry()?.refreshMessage ?? catalogValue()?.message ?? null),
    canRetry: computed(() => !loading() && !!catalogValue()?.message),
    retry: () => {
      const id = accountId();
      if (id) void store.ensure(id, { force: true });
    },
  };
}
