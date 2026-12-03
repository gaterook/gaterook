import { computed, inject, resource } from '@angular/core';
import { AgentModelList, DevelopmentApi } from '../../core/api/development.api';
import { problem } from '../tasks/trackers.data';

/** Only the current account's answer can populate its picker, even when another request finishes later. */
export function accountModels(accountId: () => string | undefined) {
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
  return {
    options: computed(() => catalog.value()?.models ?? []),
    recentIds: computed(() => {
      const list = catalog.value();
      return list?.recentModelIds?.filter(id => id === '' || list.models.some(m => m.id === id)) ?? [];
    }),
    loading: catalog.isLoading,
    message: computed(() => catalog.value()?.message ?? null),
    canRetry: computed(() => !catalog.isLoading() && !!catalog.value()?.message),
    retry: () => catalog.reload(),
  };
}
