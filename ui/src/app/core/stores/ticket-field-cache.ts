import { Injectable, inject } from '@angular/core';
import { CreateMeta, DevelopmentApi, TrackerConnection, TrackerScope } from '../api/development.api';
import { EventStream } from '../events/event-stream';

/**
 * Issue types and assignable users for every project of every connected tracker, loaded once when GateRook starts.
 * The New ticket form reads a project from here. A later open or a switch of project does not ask again. A failure
 * stays until Try again. Replacing a token or signing in again reads that connection once more.
 */
@Injectable({ providedIn: 'root' })
export class TicketFieldCache {
  private readonly api = inject(DevelopmentApi);
  private readonly events = inject(EventStream);
  private readonly ready = new Map<string, CreateMeta>();
  private readonly failed = new Map<string, unknown>();
  /** The read currently in flight, so a second ask waits for it instead of starting another. */
  private readonly current = new Map<string, Promise<CreateMeta>>();
  /** Connections whose projects were listed for this run. A later change does not list them again. */
  private readonly listed = new Set<string>();
  private started = false;
  private generation = 0;

  /** Loads every connected tracker's projects, and again when a connection is added or its credential changes. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.events.on('development.trackers', (data) => {
      const reload = data.reloadTicketFields && data.connectionId ? data.connectionId : null;
      void this.warm(reload);
    });
    void this.warm(null);
  }

  /** A new core process: the lists belong to the one that exited. */
  reset(): void {
    this.generation++;
    this.ready.clear();
    this.failed.clear();
    this.current.clear();
    this.listed.clear();
    void this.warm(null);
  }

  /** The lists already read, or the failure of that read. Null while the first read has not finished. */
  peek(connection: string, scope: string): { readonly meta: CreateMeta } | { readonly error: unknown } | null {
    const key = this.key(connection, scope);
    const meta = this.ready.get(key);
    if (meta) return { meta };
    const error = this.failed.get(key);
    if (error !== undefined) return { error };
    return null;
  }

  /**
   * The lists for one project. A project already read, or one whose read failed, is not requested again unless
   * `refresh` is set (Try again, or a replaced credential).
   */
  meta(connection: string, scope: string, refresh = false): Promise<CreateMeta> {
    const key = this.key(connection, scope);
    if (!refresh) {
      const meta = this.ready.get(key);
      if (meta) return Promise.resolve(meta);
      const error = this.failed.get(key);
      if (error !== undefined) return Promise.reject(error);
      const pending = this.current.get(key);
      if (pending) return pending;
    }
    const gen = this.generation;
    const task = this.api.createMeta(connection, scope).then(
      (meta) => {
        if (gen === this.generation && this.current.get(key) === task) {
          this.ready.set(key, meta);
          this.failed.delete(key);
        }
        return meta;
      },
      (error: unknown) => {
        if (gen === this.generation && this.current.get(key) === task) {
          this.ready.delete(key);
          this.failed.set(key, error);
        }
        throw error;
      },
    );
    this.current.set(key, task);
    // The caller handles the rejection. This chain only clears the in-flight read.
    void task.finally(() => {
      if (this.current.get(key) === task) this.current.delete(key);
    }).catch(() => undefined);
    return task;
  }

  private key(connection: string, scope: string): string {
    return connection + '\0' + scope;
  }

  private forget(connection: string): void {
    const prefix = connection + '\0';
    for (const key of [...this.ready.keys(), ...this.failed.keys(), ...this.current.keys()]) {
      if (key.startsWith(prefix)) {
        this.ready.delete(key);
        this.failed.delete(key);
        this.current.delete(key);
      }
    }
    this.listed.delete(connection);
  }

  private async warm(reload: string | null): Promise<void> {
    const gen = this.generation;
    if (reload) this.forget(reload);
    let connections: readonly TrackerConnection[];
    try {
      connections = await this.api.connections();
    } catch {
      return;
    }
    if (gen !== this.generation) return;
    const known = new Set(connections.map((connection) => connection.id));
    for (const id of [...this.listed]) {
      if (!known.has(id)) this.forget(id);
    }
    await Promise.all(
      connections.filter((connection) => connection.state === 'connected').map((connection) => this.warmConnection(connection.id, gen)),
    );
  }

  private async warmConnection(connection: string, gen: number): Promise<void> {
    if (this.listed.has(connection) || gen !== this.generation) return;
    let scopes: readonly TrackerScope[];
    try {
      scopes = await this.api.scopes(connection);
    } catch {
      return;
    }
    if (gen !== this.generation) return;
    this.listed.add(connection);
    await Promise.all(scopes.map((scope) => this.meta(connection, scope.key).catch(() => undefined)));
  }
}
