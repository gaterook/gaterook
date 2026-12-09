import { Injectable, inject, signal } from '@angular/core';
import {
  ActiveTask,
  DevelopmentAgent,
  DevelopmentApi,
  Run,
  TrackerConnection,
  TrackerKind,
} from '../api/development.api';
import { EventStream } from '../events/event-stream';
import { AgentModelsStore } from './agent-models.store';

/** How long a run's events wait before the list is read again: the core sends one at most every 250 ms per run. */
const RUNS_LATER_MS = 300;

/**
 * The Development tab's shared state: the kinds of tracker, the connected trackers, the coding agents of this computer
 * and the runs (Tasks, Trackers, Agents, a task). The core's `development.trackers`, `development.agents` and
 * `development.run` events say when to read them again; an answer that arrives after a newer one is dropped.
 */
@Injectable({ providedIn: 'root' })
export class DevelopmentStore {
  private readonly api = inject(DevelopmentApi);
  private readonly events = inject(EventStream);
  private readonly models = inject(AgentModelsStore);
  private started = false;
  private agentsFollowed = false;
  private trackersRead = 0;
  private agentsRead = 0;

  readonly kinds = signal<readonly TrackerKind[] | null>(null);
  readonly connections = signal<readonly TrackerConnection[] | null>(null);
  readonly agents = signal<readonly DevelopmentAgent[] | null>(null);
  readonly trackersError = signal<unknown>(null);
  readonly agentsError = signal<unknown>(null);
  readonly runs = signal<readonly Run[] | null>(null);
  readonly runsError = signal<unknown>(null);
  /** How many runs wait for the person: the sidebar's Tasks counter; null until the core said. */
  readonly attention = signal<number | null>(null);
  readonly activeTasks = signal<readonly ActiveTask[]>([]);
  private summaryRead = 0;
  private runsRead = 0;
  private following = false;
  private later: ReturnType<typeof setTimeout> | undefined;

  /** Reads everything, and from the first call on follows the core's events. */
  async load(): Promise<void> {
    if (!this.started) {
      this.started = true;
      this.events.on('development.trackers', () => void this.refreshTrackers());
    }
    this.followAgents();
    await Promise.all([this.refreshTrackers(), this.refreshAgents()]);
  }

  /** Starts background preloading of connected AI IDE model catalogs at app startup and on new IDEs. */
  preloadModels(): void {
    this.followAgents();
    const current = this.agents();
    if (current !== null) {
      this.models.preloadForAgents(current);
    } else {
      void this.refreshAgents();
    }
  }

  /** Clears cached model lists when the core restarts so fresh startup preloading runs. */
  resetModels(): void {
    this.models.clear();
  }

  private followAgents(): void {
    if (this.agentsFollowed) return;
    this.agentsFollowed = true;
    this.events.on('development.agents', () => void this.refreshAgents());
    this.events.on('development.models', (e) => this.models.handleModelsEvent(e.accountId));
  }

  async refreshTrackers(): Promise<void> {
    const read = ++this.trackersRead;
    if (this.connections() === null) this.trackersError.set(null);
    try {
      const [kinds, connections] = await Promise.all([
        this.kinds() ?? this.api.trackers(),
        this.api.connections(),
      ]);
      if (read !== this.trackersRead) return;
      this.kinds.set(kinds);
      this.connections.set(connections);
      this.trackersError.set(null);
    } catch (e) {
      if (read === this.trackersRead) this.trackersError.set(e);
    }
  }

  async refreshAgents(): Promise<void> {
    const read = ++this.agentsRead;
    try {
      const agents = await this.api.agents();
      if (read !== this.agentsRead) return;
      this.agents.set(agents);
      this.agentsError.set(null);
      this.models.preloadForAgents(agents);
    } catch (e) {
      if (read === this.agentsRead) this.agentsError.set(e);
    }
  }

  /** From the shell's start: the runs' events keep the list and the sidebar's counter current. */
  followRuns(): void {
    if (this.following) return;
    this.following = true;
    this.events.on('development.run', () => this.runChanged());
    // A call of a run's endpoints that waits in Approvals counts for the run and the counter.
    this.events.on('approval.requested', () => this.runChanged());
    this.events.on('approval.resolved', () => this.runChanged());
    void this.refreshSummary();
  }

  /** Reads the runs, and from the first call on follows their events. */
  async loadRuns(): Promise<void> {
    this.followRuns();
    await this.refreshRuns();
  }

  async refreshRuns(): Promise<void> {
    const read = ++this.runsRead;
    try {
      const runs = await this.api.runs();
      if (read !== this.runsRead) return;
      this.runs.set(runs);
      this.runsError.set(null);
    } catch (e) {
      if (read === this.runsRead) this.runsError.set(e);
    }
  }

  /** A successful switch can reach the page before its list refresh or the agent's next state event. */
  applySwitchedRun(updated: Run): void {
    const runs = this.runs();
    const current = runs?.find(r => r.id === updated.id);
    if (!runs || !current || current.version >= updated.version
        || (current.agentGeneration ?? 0) > (updated.agentGeneration ?? 0)) return;
    ++this.runsRead;
    this.runs.set(runs.map(r => r.id === updated.id ? updated : r));
  }

  /** Queue-only mutations share the run version. Reconcile overlapping replies with the next list read. */
  setRun(updated: Run): void {
    ++this.runsRead;
    this.runs.update(runs => runs?.map(r =>
      r.id === updated.id && (r.agentGeneration ?? 0) === (updated.agentGeneration ?? 0) &&
        r.version <= updated.version && r.seq <= updated.seq ? updated : r,
    ) ?? null);
    this.runChanged();
  }

  /** Keep the last sidebar summary while the next one loads. */
  async refreshSummary(): Promise<void> {
    const read = ++this.summaryRead;
    try {
      const summary = await this.api.summary();
      if (read !== this.summaryRead) return;
      this.attention.set(summary.attention);
      this.activeTasks.set(summary.activeTasks ?? []);
    } catch {
      // Keep the last successful read.
    }
  }

  /** One read for a burst of run events: what changed, a new run, one that ended, the counter. */
  private runChanged(): void {
    if (this.later !== undefined) return;
    this.later = setTimeout(() => {
      this.later = undefined;
      if (this.runs()) void this.refreshRuns();
      void this.refreshSummary();
    }, RUNS_LATER_MS);
  }

  /** The list a scan answered with: newer than any read under way. */
  setAgents(agents: readonly DevelopmentAgent[]): void {
    ++this.agentsRead;
    this.agents.set(agents);
    this.agentsError.set(null);
    this.models.preloadForAgents(agents);
  }
}
