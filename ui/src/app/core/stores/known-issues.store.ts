import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { DevelopmentApi, Issue, TrackerConnection } from '../api/development.api';
import { EventStream } from '../events/event-stream';
import { TimeService } from '../time/time.service';
import { DevelopmentStore } from './development.store';

type IssueRef = Pick<Issue, 'connectionId' | 'key'>;

/** The last read of one issue. */
interface IssueRead {
  /** Null when that read failed: the issue is forgotten until a read succeeds. */
  readonly issue: Issue | null;
  /** The version of the connection it was read under. New credentials or settings read it again. */
  readonly version: number;
  /** When it was read, in milliseconds. */
  readonly at: number;
  /** An event said the issue changed after it was read. */
  readonly stale: boolean;
}

/** How long a read issue counts as current when a page asks for it again. An issue changed through GateRook is read again at once. */
export const KNOWN_ISSUE_FRESH_MS = 60_000;
/** Issues kept at most. The oldest reads are forgotten first. */
const LIMIT = 300;

const readId = (ref: IssueRef): string => JSON.stringify([ref.connectionId, ref.key]);

/**
 * Issues read one by one: those of runs that the issue lists leave out, and the ones opened on a task page. The task
 * workspace and the task page share them, so a page that opens again shows the last read at once while a read that is no
 * longer current runs in the background. A read counts only while its connection is connected with the version it was
 * read under, and a read that fails forgets the issue.
 */
@Injectable({ providedIn: 'root' })
export class KnownIssues {
  private readonly api = inject(DevelopmentApi);
  private readonly store = inject(DevelopmentStore);
  private readonly time = inject(TimeService);
  private readonly reads = signal<ReadonlyMap<string, IssueRead>>(new Map());
  /** Reads in flight, by issue. */
  private readonly inFlight = signal<ReadonlyMap<string, Promise<Issue>>>(new Map());

  constructor() {
    const events = inject(EventStream);
    const destroy = inject(DestroyRef);
    for (const type of ['development.issue-status', 'development.issue-changed'] as const) {
      destroy.onDestroy(events.on(type, (event) => this.changed(event)));
    }
  }

  /** The issue as last read, while its connection still has the version it was read under. */
  issue(ref: IssueRef): Issue | null {
    return this.current(ref)?.issue ?? null;
  }

  /** When {@link issue} was read, as an ISO time. */
  readAt(ref: IssueRef): string | null {
    const read = this.current(ref);
    return read?.issue ? new Date(read.at).toISOString() : null;
  }

  /** Whether the last read of the issue failed under its connection's current version. */
  failed(ref: IssueRef): boolean {
    const read = this.current(ref);
    return !!read && !read.issue;
  }

  /** Whether the issue is being read while no earlier read can be shown. */
  pending(ref: IssueRef): boolean {
    return this.inFlight().has(readId(ref)) && !this.issue(ref);
  }

  /** An issue read elsewhere: the task page's own read, or its status after a change. */
  remember(issue: Issue): void {
    const source = this.source(issue.connectionId);
    if (source) this.put(readId(issue), { issue, version: source.version, at: this.time.now(), stale: false });
  }

  /** A read of the issue failed elsewhere: it is not shown until a read succeeds. */
  forget(ref: IssueRef): void {
    const source = this.source(ref.connectionId);
    if (source) this.put(readId(ref), { issue: null, version: source.version, at: this.time.now(), stale: false });
  }

  /**
   * Reads the issue unless a read in flight or one younger than `freshFor` can answer. A failed read rejects and
   * forgets the issue; a failure younger than `freshFor` is not retried.
   */
  read(ref: IssueRef, freshFor = KNOWN_ISSUE_FRESH_MS): Promise<Issue | null> {
    const id = readId(ref);
    const running = this.inFlight().get(id);
    if (running) return running;
    const known = this.current(ref);
    if (known && !known.stale && this.time.now() - known.at < freshFor) return Promise.resolve(known.issue);
    const source = this.source(ref.connectionId);
    if (!source) return Promise.resolve(null);
    const read = this.api.issue(ref.connectionId, ref.key).then(
      (issue) => {
        // A read started under other credentials or settings answers for none.
        if (this.source(ref.connectionId)?.version === source.version) {
          this.put(id, { issue, version: source.version, at: this.time.now(), stale: false });
        }
        return issue;
      },
      (error: unknown) => {
        if (this.source(ref.connectionId)?.version === source.version) {
          this.put(id, { issue: null, version: source.version, at: this.time.now(), stale: false });
        }
        throw error;
      },
    );
    this.inFlight.update((reads) => new Map(reads).set(id, read));
    void read.finally(() => this.inFlight.update((reads) => {
      if (reads.get(id) !== read) return reads;
      const left = new Map(reads);
      left.delete(id);
      return left;
    })).catch(() => undefined);
    return read;
  }

  private current(ref: IssueRef): IssueRead | null {
    const read = this.reads().get(readId(ref));
    return read && this.source(ref.connectionId)?.version === read.version ? read : null;
  }

  private source(connectionId: string): TrackerConnection | null {
    return this.store.connections()?.find((c) => c.id === connectionId && c.state === 'connected') ?? null;
  }

  private changed(ref: IssueRef): void {
    const read = this.reads().get(readId(ref));
    if (read && !read.stale) this.put(readId(ref), { ...read, stale: true });
  }

  private put(id: string, read: IssueRead): void {
    this.reads.update((reads) => {
      const next = new Map(reads);
      next.delete(id);
      next.set(id, read);
      // Insertion order is the order of the reads: the first entries are the oldest.
      for (const oldest of next.keys()) {
        if (next.size <= LIMIT) break;
        next.delete(oldest);
      }
      return next;
    });
  }
}
