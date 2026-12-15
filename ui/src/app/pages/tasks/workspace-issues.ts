import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { DevelopmentApi, Issue, IssuePage, IssueQuery, TrackerConnection, trackerHost } from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { TimeService } from '../../core/time/time.service';
import { problem } from './trackers.data';

export const issueId = (issue: Pick<Issue, 'connectionId' | 'key'>): string => JSON.stringify([issue.connectionId, issue.key]);

/** How long a list counts as current when Tasks opens again. An issue changed through GateRook reads it again at once. */
export const LIST_FRESH_MS = 30_000;
/** Pages one sync follows at most. The core keeps a list's first thousand issues. */
const MAX_PAGES = 40;

interface SitePage {
  readonly connection: TrackerConnection;
  readonly items: readonly Issue[];
  /** The prefix of items already shown. Later items are buffered for Load more. */
  readonly shown: number;
  readonly next: string | null;
  readonly visited: ReadonlySet<string>;
  /** `sync` while nothing can be shown yet, `more` while the next page is read. */
  readonly pending: 'sync' | 'more' | null;
  /** The list is read again in the background. It stays as it is until the new one is complete. */
  readonly refreshing: boolean;
  /** An issue changed while Tasks didn't show the list. */
  readonly stale: boolean;
  readonly syncedAt: string | null;
  readonly error: string | null;
  readonly request: number;
}

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every(id => b.has(id));

/**
 * The merged tracker endpoint has no cursor. Keep each site's snapshot and cursor together. The lists outlive the page:
 * Tasks shows the last ones at once when it opens again and syncs them in the background.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceIssues {
  /** The account's open issues; {@link DoneWorkspaceIssues} reads its done ones. */
  protected readonly scope: 'mine' | 'done' = 'mine';
  private readonly api = inject(DevelopmentApi);
  private readonly time = inject(TimeService);
  private readonly destroy = inject(DestroyRef);
  private sequence = 0;
  private attached = 0;
  /** Every site read in this session, also the ones Tasks doesn't show now. */
  private readonly known = signal<ReadonlyMap<string, SitePage>>(new Map());
  /** The sites Tasks shows. */
  private readonly wanted = signal<ReadonlySet<string>>(new Set(), { equal: sameIds });
  readonly sites = computed(() => new Map([...this.known()].filter(([id]) => this.wanted().has(id))));
  readonly shownIssues = computed(() => [...this.sites().values()].flatMap(site => site.items.slice(0, site.shown)));
  readonly bufferedIssues = computed(() => [...this.sites().values()].flatMap(site => site.items.slice(site.shown)));
  readonly hasCursor = computed(() => [...this.sites().values()].some(site => site.next));
  /** A shown list is read again in the background. */
  readonly refreshing = computed(() => [...this.sites().values()].some(site => site.refreshing));

  constructor() {
    const events = inject(EventStream);
    for (const type of ['development.issue-status', 'development.issue-changed'] as const) {
      this.destroy.onDestroy(events.on(type, event => this.changed(event.connectionId)));
    }
  }

  /**
   * Tasks is open: a change of an issue through GateRook syncs the shown lists at once instead of when Tasks opens
   * again. Returns the function to call when it closes.
   */
  attach(): () => void {
    this.attached++;
    let open = true;
    return () => {
      if (open) this.attached--;
      open = false;
    };
  }

  /** Shows these sites' lists. A new connection, credential or configuration reads its own; an old list is synced. */
  connect(connections: readonly TrackerConnection[]): void {
    this.wanted.set(new Set(connections.map(c => c.id)));
    for (const connection of connections) {
      const site = this.known().get(connection.id);
      if (site?.connection.version !== connection.version || site.connection.state !== connection.state) {
        void this.read(connection, false, true);
      } else if (this.due(site)) {
        void this.read(connection, false);
      }
    }
  }

  /** Syncs the shown lists, or the one of a connection. Each stays as it is until its new list is complete. */
  refresh(connectionId?: string): void {
    for (const [id, site] of this.sites()) {
      if (!connectionId || connectionId === id) void this.read(site.connection, false);
    }
  }

  readAhead(): void {
    for (const site of this.sites().values()) {
      if (site.next && !site.pending && !site.refreshing && !site.error) void this.read(site.connection, true);
    }
  }

  reveal(): void {
    const wanted = this.wanted();
    this.known.update(sites => new Map([...sites].map(([id, site]) =>
      [id, wanted.has(id) ? { ...site, shown: site.items.length } : site])));
  }

  updateIssue(issue: Issue): void {
    const site = this.known().get(issue.connectionId);
    if (!site || !site.items.some(row => row.key === issue.key)) return;
    this.write({ ...site, items: site.items.map(row => row.key === issue.key ? issue : row) });
  }

  private changed(connectionId: string): void {
    const site = this.known().get(connectionId);
    if (!site) return;
    if (this.attached && this.wanted().has(connectionId)) void this.read(site.connection, false);
    else if (!site.stale) this.write({ ...site, stale: true });
  }

  /** Whether a list shown again is synced: it changed, failed, or is older than {@link LIST_FRESH_MS}. */
  private due(site: SitePage): boolean {
    if (site.pending || site.refreshing) return false;
    const age = this.time.now() - (site.syncedAt ? Date.parse(site.syncedAt) : Number.NaN);
    return site.stale || !!site.error || !(age < LIST_FRESH_MS);
  }

  private write(site: SitePage): void {
    this.known.update(sites => new Map(sites).set(site.connection.id, site));
  }

  private async read(connection: TrackerConnection, append: boolean, initial = false): Promise<void> {
    const request = ++this.sequence;
    // A saved filter keeps its own order. Otherwise the open tasks come in the ticket system's order of work, so a
    // sprint's queue reads as its board does; done ones, the recently updated first.
    const sort = connection.settings['issueJql'] ? 'filter' as const : this.scope === 'mine' ? 'rank' as const : null;
    const query: IssueQuery = { connection: connection.id, scope: this.scope, ...(sort ? { sort } : {}) };
    const current = () => {
      const site = this.known().get(connection.id);
      return !this.destroy.destroyed && site?.request === request ? site : undefined;
    };
    const previous = initial ? undefined : this.known().get(connection.id);
    if (append) {
      if (previous?.next) await this.readNext(previous, request, query, current);
      return;
    }
    let base: SitePage;
    if (previous && (previous.pending !== 'sync' || previous.items.length)) {
      base = { ...previous, connection, request, pending: null, refreshing: true, stale: false, error: null };
      this.write(base);
    } else {
      base = { connection, request, items: [], shown: 0, next: null, visited: new Set(), pending: 'sync',
        refreshing: false, stale: false, syncedAt: null, error: null };
      this.write(base);
      // Paint the core's snapshot while the tracker is contacted. It is read again below.
      const cache = await this.api.cachedIssues(query).catch(() => null);
      if (!current()) return;
      if (cache?.syncedAt) {
        base = { ...base, items: cache.items, shown: cache.items.length, syncedAt: cache.syncedAt, pending: null, refreshing: true };
        this.write(base);
      }
    }
    try {
      // As many issues as the list had, or one page. The list on screen changes once, when they are all read.
      const unique = new Map<string, Issue>();
      const visited = new Set<string>();
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: IssuePage = await this.api.issues(cursor ? { ...query, cursor } : query);
        if (!current()) return;
        if (cursor) visited.add(cursor);
        for (const row of page.items) unique.set(issueId(row), row);
        cursor = page.next && !visited.has(page.next) ? page.next : null;
      } while (cursor && unique.size < base.items.length && ++pages < MAX_PAGES);
      const live = current();
      if (!live) return;
      const items = [...unique.values()];
      // Load more pressed meanwhile still counts. Tasks a list kept for Load more stay there.
      const shown = live.shown >= live.items.length ? items.length : Math.min(live.shown, items.length);
      this.write({ ...live, items, shown, next: cursor, visited, pending: null, refreshing: false, stale: false,
        syncedAt: new Date(this.time.now()).toISOString(), error: null });
    } catch (error) {
      await this.failed(connection, query, error, current);
    }
  }

  private async readNext(site: SitePage, request: number, query: IssueQuery, current: () => SitePage | undefined): Promise<void> {
    const next = site.next!;
    this.write({ ...site, request, pending: 'more', error: null });
    try {
      const page: IssuePage = await this.api.issues({ ...query, cursor: next });
      const live = current();
      if (!live) return;
      const unique = new Map(live.items.map(row => [issueId(row), row]));
      for (const row of page.items) unique.set(issueId(row), row);
      const visited = new Set(live.visited).add(next);
      this.write({ ...live, items: [...unique.values()], visited, next: page.next && !visited.has(page.next) ? page.next : null,
        pending: null, syncedAt: new Date(this.time.now()).toISOString(), error: null });
    } catch (error) {
      await this.failed(site.connection, query, error, current);
    }
  }

  private async failed(connection: TrackerConnection, query: IssueQuery, error: unknown, current: () => SitePage | undefined): Promise<void> {
    // The core forgets its snapshot when access is refused. Read it again before showing anything.
    const cache = await this.api.cachedIssues(query).catch(() => null);
    const live = current();
    if (!live) return;
    // While the core keeps its snapshot, the list read with the same credentials stays, pages read past it included.
    const keep = !!cache?.syncedAt && live.items.length > 0;
    const items = keep ? live.items : cache?.items ?? [];
    const detail = problem(error, 'Tasks did not load').detail;
    this.write({ ...live, items, shown: keep ? live.shown : items.length, next: keep ? live.next : null,
      visited: keep ? live.visited : new Set(), syncedAt: keep ? live.syncedAt : cache?.syncedAt ?? null,
      pending: null, refreshing: false, error: `${trackerHost(connection.baseUrl)} · ${detail}` });
  }
}

/** The same sites' done issues, which the open list leaves out. Tasks reads them while its Done view is shown. */
@Injectable({ providedIn: 'root' })
export class DoneWorkspaceIssues extends WorkspaceIssues {
  protected override readonly scope = 'done';
}
