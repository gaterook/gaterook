import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { DevelopmentApi, Issue, IssuePage, TrackerConnection, trackerHost } from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { problem } from './trackers.data';

export const issueId = (issue: Pick<Issue, 'connectionId' | 'key'>): string => JSON.stringify([issue.connectionId, issue.key]);

interface SitePage {
  readonly connection: TrackerConnection;
  readonly items: readonly Issue[];
  /** The prefix of items already shown. Later items are buffered for Load more. */
  readonly shown: number;
  readonly next: string | null;
  readonly visited: ReadonlySet<string>;
  readonly pending: 'sync' | 'more' | null;
  readonly syncedAt: string | null;
  readonly error: string | null;
  readonly request: number;
}

/** The merged tracker endpoint has no cursor. Keep each site's snapshot and cursor together. */
@Injectable()
export class WorkspaceIssues {
  /** The account's open issues; {@link DoneWorkspaceIssues} reads its done ones. */
  protected readonly scope: 'mine' | 'done' = 'mine';
  private readonly api = inject(DevelopmentApi);
  private readonly time = inject(TimeService);
  private readonly destroy = inject(DestroyRef);
  private sequence = 0;
  readonly sites = signal<ReadonlyMap<string, SitePage>>(new Map());
  readonly shownIssues = computed(() => [...this.sites().values()].flatMap(site => site.items.slice(0, site.shown)));
  readonly bufferedIssues = computed(() => [...this.sites().values()].flatMap(site => site.items.slice(site.shown)));
  readonly hasCursor = computed(() => [...this.sites().values()].some(site => site.next));

  connect(connections: readonly TrackerConnection[]): void {
    const active = new Set(connections.map(c => c.id));
    if ([...this.sites().keys()].some(id => !active.has(id))) {
      this.sites.update(sites => new Map([...sites].filter(([id]) => active.has(id))));
    }
    for (const connection of connections) {
      const previous = this.sites().get(connection.id)?.connection;
      if (previous?.version === connection.version && previous.state === connection.state) continue;
      void this.read(connection, false, true);
    }
  }

  refresh(connectionId?: string): void {
    for (const [id, site] of this.sites()) {
      if (!connectionId || connectionId === id) void this.read(site.connection, false);
    }
  }

  readAhead(): void {
    for (const site of this.sites().values()) {
      if (site.next && !site.pending && !site.error) void this.read(site.connection, true);
    }
  }

  reveal(): void {
    this.sites.update(sites => new Map([...sites].map(([id, site]) => [id, { ...site, shown: site.items.length }])));
  }

  updateIssue(issue: Issue): void {
    const site = this.sites().get(issue.connectionId);
    if (!site || !site.items.some(row => row.key === issue.key)) return;
    this.write({ ...site, items: site.items.map(row => row.key === issue.key ? issue : row) });
  }

  private write(site: SitePage): void {
    this.sites.update(sites => new Map(sites).set(site.connection.id, site));
  }

  private async read(connection: TrackerConnection, append: boolean, initial = false): Promise<void> {
    const request = ++this.sequence;
    const previous = initial ? undefined : this.sites().get(connection.id);
    const query = { connection: connection.id, scope: this.scope,
      ...(connection.settings['issueJql'] ? { sort: 'filter' as const } : {}) };
    const next = previous?.next ?? null;
    const visited = append && previous ? previous.visited : new Set<string>();
    const current = () => {
      const site = this.sites().get(connection.id);
      return !this.destroy.destroyed && site?.request === request ? site : undefined;
    };
    const pending: SitePage = { connection, request, items: previous?.items ?? [], shown: previous?.shown ?? 0,
      next, visited, syncedAt: previous?.syncedAt ?? null, pending: append ? 'more' : 'sync', error: null };
    this.write(pending);

    // Let a local snapshot paint while Jira is being contacted. A live answer always wins.
    if (initial) void this.api.cachedIssues(query).then(cache => {
      if (current()?.pending && cache.syncedAt) {
        this.write({ ...pending, items: cache.items, shown: cache.items.length, syncedAt: cache.syncedAt });
      }
    }, () => undefined);
    try {
      const page: IssuePage = await this.api.issues(append && next ? { ...query, cursor: next } : query);
      const live = current();
      if (!live) return;
      const unique = new Map((append ? live.items : []).map(row => [issueId(row), row]));
      for (const row of page.items) unique.set(issueId(row), row);
      const completed = append && next ? new Set(visited).add(next) : visited;
      this.write({ ...live, items: [...unique.values()], shown: append ? live.shown : unique.size, visited: completed,
        next: page.next && !completed.has(page.next) ? page.next : null, pending: null,
        syncedAt: new Date(this.time.now()).toISOString(), error: null });
    } catch (error) {
      // The core invalidates the snapshot when access is revoked. Read it again before showing it.
      const cache = await this.api.cachedIssues(query).catch(() => null);
      const live = current();
      if (!live) return;
      const items = cache?.items ?? [];
      const samePage = append && items.length === live.items.length &&
        items.every((row, i) => issueId(row) === issueId(live.items[i]));
      const detail = problem(error, 'Tasks did not load').detail;
      this.write({ ...live, items, shown: samePage ? live.shown : items.length, syncedAt: cache?.syncedAt ?? null,
        pending: null, next: samePage ? next : null,
        error: `${trackerHost(connection.baseUrl)} · ${detail}` });
    }
  }
}

/** The same sites' done issues, which the open list leaves out. Tasks reads them while its Done view is shown. */
@Injectable()
export class DoneWorkspaceIssues extends WorkspaceIssues {
  protected override readonly scope = 'done';
}
