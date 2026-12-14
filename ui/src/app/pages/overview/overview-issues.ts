import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { isApiError } from '../../core/api/api-error';
import { DevelopmentApi, Issue, TrackerConnection, TrackerScope } from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { TimeService } from '../../core/time/time.service';
import { problem } from '../tasks/trackers.data';

export interface ProjectList {
  readonly version: number;
  readonly items?: readonly TrackerScope[];
  readonly failure?: { readonly denied: boolean; readonly detail: string };
  /** When the items were read, in milliseconds. */
  readonly readAt?: number;
}

export interface OverviewSnapshot {
  readonly mine: readonly Issue[];
  readonly recent: readonly Issue[];
  readonly failedConnections: ReadonlySet<string>;
}

/** How long Overview's ticket statuses count as current when it opens again. An issue changed through GateRook reads them at once. */
export const OVERVIEW_FRESH_MS = 30_000;
/** How long a tracker's project list counts as current. */
export const PROJECTS_FRESH_MS = 5 * 60_000;

const signatureOf = (trackers: readonly TrackerConnection[]) =>
  JSON.stringify(trackers.map(t => [t.id, t.version, t.state]));

/**
 * What Overview read from the ticket systems: the assigned issues with the statuses of recent runs, and each tracker's
 * projects. They outlive the page, so Overview shows them at once when it opens again and reads them again in the
 * background. Other trackers, credentials or settings start without them.
 */
@Injectable({ providedIn: 'root' })
export class OverviewIssues {
  private readonly api = inject(DevelopmentApi);
  private readonly time = inject(TimeService);
  /** The trackers {@link snapshot} belongs to: their ids, versions and states. */
  private signature = signatureOf([]);
  private readAt = 0;
  private stale = false;
  private reads = 0;
  private loading: Promise<void> | null = null;
  private readonly projectReads = new Map<string, object>();
  readonly snapshot = signal<OverviewSnapshot | null>(null);
  readonly error = signal<{ readonly title: string; readonly detail: string } | null>(null);
  readonly scopes = signal<ReadonlyMap<string, ProjectList>>(new Map());
  /** The task lists were shown once for these trackers: later work whose issue is being read waits outside them. */
  readonly settled = signal(false);

  constructor() {
    const events = inject(EventStream);
    const destroy = inject(DestroyRef);
    for (const type of ['development.issue-status', 'development.issue-changed'] as const) {
      destroy.onDestroy(events.on(type, () => this.stale = true));
    }
  }

  /** Overview opens or its trackers change: shows what is known for them and reads what is no longer current. */
  open(trackers: readonly TrackerConnection[]): void {
    const signature = signatureOf(trackers);
    if (signature !== this.signature) {
      // A different connection, sign-in or configuration needs its own snapshot.
      this.signature = signature;
      this.snapshot.set(null);
      this.error.set(null);
      this.settled.set(false);
      void this.load(trackers);
    } else if (!this.loading && (this.stale || this.error() || !this.snapshot() || !(this.time.now() - this.readAt < OVERVIEW_FRESH_MS))) {
      void this.load(trackers);
    }
    for (const tracker of trackers) {
      const list = this.scopes().get(tracker.id);
      const due = list?.version !== tracker.version || !!list.failure ||
        (!!list.items && !(this.time.now() - (list.readAt ?? 0) < PROJECTS_FRESH_MS));
      if (due && !(list?.version === tracker.version && this.projectReads.has(tracker.id))) void this.loadScopes(tracker);
    }
  }

  /** Publish assigned issues and the tracker statuses of recent runs together. The last ones stay meanwhile. */
  load(trackers: readonly TrackerConnection[]): Promise<void> {
    const loading = this.read(trackers);
    this.loading = loading;
    void loading.finally(() => {
      if (this.loading === loading) this.loading = null;
    });
    return loading;
  }

  private async read(trackers: readonly TrackerConnection[]): Promise<void> {
    const read = ++this.reads;
    const signature = signatureOf(trackers);
    if (!this.snapshot()) this.error.set(null);
    if (!trackers.length) return;
    this.stale = false;
    const current = () => read === this.reads && signature === this.signature;
    try {
      const [mine, recent] = await Promise.all([
        this.api.issues({ scope: 'mine' }),
        this.api.issues({ scope: 'all' }),
      ]);
      if (!current()) return;
      const failed = new Set([...mine.failed, ...recent.failed]);
      const failedConnections = new Set(trackers
        .filter(t => failed.has(t.name) || t.state === 'changed')
        .map(t => t.id));
      this.snapshot.set({ mine: mine.items, recent: recent.items, failedConnections });
      this.readAt = this.time.now();
      this.error.set(failed.size ? {
        title: 'Some ticket statuses couldn’t be checked',
        detail: 'Some tasks may be missing or out of date. Check your ticket systems and try again.',
      } : null);
    } catch (e) {
      if (!current()) return;
      if (isApiError(e) && (e.status === 401 || e.status === 403 || e.kind === 'locked')) this.snapshot.set(null);
      const failure = problem(e, 'Your issues didn’t load');
      this.error.set(this.snapshot()
        ? { ...failure, detail: `${failure.detail} Showing the last known ticket statuses.` }
        : failure);
    }
  }

  /** Reads a tracker's projects. A list of the same tracker stays while it is read again, unless access is refused. */
  async loadScopes(tracker: TrackerConnection): Promise<void> {
    const previous = this.scopes().get(tracker.id);
    const kept = previous?.version === tracker.version && previous.items ? previous : null;
    const token = {};
    this.projectReads.set(tracker.id, token);
    if (!kept) this.scopes.update(lists => new Map(lists).set(tracker.id, { version: tracker.version }));
    let result: ProjectList;
    try {
      result = { version: tracker.version, items: await this.api.scopes(tracker.id), readAt: this.time.now() };
    } catch (e) {
      const denied = isApiError(e) && (e.status === 403 || (e.status === 422 && e.title === 'Sign-in refused'));
      result = { version: tracker.version, failure: { denied, detail: problem(e, 'Projects unavailable').detail } };
    }
    if (this.projectReads.get(tracker.id) !== token) return;
    this.projectReads.delete(tracker.id);
    // A refresh that fails for another reason keeps the projects it had. It is tried again when Overview opens.
    if (kept && result.failure && !result.failure.denied) return;
    this.scopes.update(lists => new Map(lists).set(tracker.id, result));
  }
}
