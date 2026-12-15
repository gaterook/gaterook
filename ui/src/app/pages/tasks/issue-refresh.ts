import { DestroyRef, DOCUMENT, inject } from '@angular/core';
import { DevelopmentApi, Issue, IssuePage, IssueQuery } from '../../core/api/development.api';

export const issueId = (issue: Pick<Issue, 'connectionId' | 'key'>): string => JSON.stringify([issue.connectionId, issue.key]);
export const LIST_FRESH_MS = 30_000;
/** Pages one sync follows at most. The core keeps a list's first thousand issues. */
const MAX_PAGES = 40;

/** Changes made in Jira itself have no GateRook event. Catch up on return and while the page stays visible. */
export function onJiraRefresh(refresh: () => void): void {
  const doc = inject(DOCUMENT);
  const win = doc.defaultView;
  const visible = () => {
    if (!doc.hidden) refresh();
  };
  const timer = setInterval(visible, LIST_FRESH_MS);
  win?.addEventListener('focus', visible);
  doc.addEventListener('visibilitychange', visible);
  inject(DestroyRef).onDestroy(() => {
    clearInterval(timer);
    win?.removeEventListener('focus', visible);
    doc.removeEventListener('visibilitychange', visible);
  });
}

/** Replace a list in one step, following fresh cursors until it covers the rows already loaded. */
export async function readIssuePages(api: DevelopmentApi, query: IssueQuery, count: number, current: () => boolean) {
  const unique = new Map<string, Issue>();
  const visited = new Set<string>();
  let cursor: string | null = null;
  let page: IssuePage;
  do {
    page = await api.issues(cursor ? { ...query, cursor } : query);
    if (!current()) return null;
    if (cursor) visited.add(cursor);
    for (const row of page.items) unique.set(issueId(row), row);
    cursor = page.next && !visited.has(page.next) ? page.next : null;
  } while (cursor && unique.size < count && visited.size + 1 < MAX_PAGES);
  return { items: [...unique.values()], next: cursor, failed: page.failed, visited };
}
