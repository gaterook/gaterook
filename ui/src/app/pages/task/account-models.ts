import { computed, inject, resource } from '@angular/core';
import { AgentModelList, AgentModelOption, DevelopmentApi } from '../../core/api/development.api';
import { problem } from '../tasks/trackers.data';
import { cursorModelOption } from './cursor-model';

/** Only the current account's answer can populate its picker, even when another request finishes later. */
export function accountModels(accountId: () => string | undefined, provider: () => string, selectedModel: () => string) {
  const api = inject(DevelopmentApi);
  const catalog = resource({
    params: accountId,
    loader: async ({ params }): Promise<AgentModelList> => {
      try {
        return await api.accountModels(params);
      } catch (err) {
        return { models: [], message: problem(err, 'The models didn’t load').detail };
      }
    },
  });
  // Keep the account list visible while Claude checks model-specific modes or Cursor checks a saved variant.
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
      return account && needsProbe(catalog.value(), model) ? { account, model } : undefined;
    },
    loader: ({ params }) => probe(params.account, params.model),
  });
  const selectedOption = (list: AgentModelList | undefined, model: string) =>
    list?.models.find(option => option.id === (model || list.defaultModel));
  return {
    defaultModel: computed(() => catalog.value()?.defaultModel ?? ''),
    optionAfterPick(agent: string, model: string): Promise<AgentModelOption | undefined> {
      const list = catalog.value();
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
      return catalog.value()?.models ?? [];
    }),
    recentIds: computed(() => {
      const list = catalog.value();
      return list?.recentModelIds?.filter(id => id === '' || list.models.some(m => m.id === id)) ?? [];
    }),
    /** A missing capability or default means the provider could not report this setting. */
    nativeModes(agent: string, model: string, effort: string, ultra: boolean | null, fast: boolean | null) {
      if (agent !== 'codex' && agent !== 'claude-code') return { ultra: null, fast: null };
      const base = catalog.value();
      const list = agent === 'claude-code' && needsProbe(base, model)
        ? (nativeSettings.hasValue() ? nativeSettings.value() : undefined) : base;
      const option = selectedOption(list, model);
      const defaultUltra = agent === 'codex' && effort ? false : list?.ultraMode;
      return {
        ultra: option?.supportsUltra ? ultra ?? defaultUltra ?? null : null,
        fast: option?.supportsFast ? fast ?? list?.fastMode ?? null : null,
      };
    },
    loading: catalog.isLoading,
    checkingModes: nativeSettings.isLoading,
    message: computed(() => catalog.value()?.message ?? null),
    canRetry: computed(() => !catalog.isLoading() && !!catalog.value()?.message),
    retry: () => catalog.reload(),
  };
}
