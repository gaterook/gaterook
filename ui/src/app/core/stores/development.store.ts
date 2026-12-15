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
import { safeStorage } from '../../kit/storage';
import { AgentModelsStore } from './agent-models.store';

/** How long a run's events wait before the list is read again: the core sends one at most every 250 ms per run. */
const RUNS_LATER_MS = 300;
const SOLVED_REPLIES = 'gw-solved-replies';

/** Only an inferred reply wait can be dismissed. Actual requests and work in flight take precedence. */
export function canSolveReply(run: Run): boolean {
  return (run.state === 'idle' || run.state === 'ready') && !!run.plan && run.plan.done < run.plan.total
    && !run.needsContext && !run.waiting && !run.approvals && !run.pendingWork && !run.queue?.length
    && !(run.state === 'idle' && run.background);
}

/** Older cores only expose the sequence of all items, including notices. */
const replyKey = (run: Run) => JSON.stringify([run.id, run.agentGeneration ?? 0, run.replySeq ?? run.seq]);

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
  private readonly solvedReplies = new Set(safeStorage.get(SOLVED_REPLIES)?.split('\n').filter(Boolean));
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
      this.replaceRuns(runs.map(run => this.withReplyState(run)));
      this.runsError.set(null);
    } catch (e) {
      if (read === this.runsRead) this.runsError.set(e);
    }
  }

  setReplySolved(run: Run, solved: boolean): void {
    const runs = this.runs();
    const current = runs?.find(r => r.id === run.id);
    if (!runs || !current || !canSolveReply(current) || replyKey(current) !== replyKey(run)) return;
    this.replaceRuns(runs.map(r => r === current ? { ...r, replySolved: solved } : r));
  }

  private withReplyState(run: Run): Run {
    const solved = canSolveReply(run) && this.solvedReplies.has(replyKey(run));
    return solved === !!run.replySolved ? run : { ...run, replySolved: solved };
  }

  /** Retain only current waits, including when a run disappears or a new turn replaces it. */
  private replaceRuns(runs: readonly Run[]): void {
    this.runs.set(runs);
    const keys = runs.filter(r => r.replySolved).map(replyKey);
    if (keys.length === this.solvedReplies.size && keys.every(key => this.solvedReplies.has(key))) return;
    this.solvedReplies.clear();
    for (const key of keys) this.solvedReplies.add(key);
    safeStorage.set(SOLVED_REPLIES, keys.join('\n'));
  }

  /** A successful switch can reach the page before its list refresh or the agent's next state event. */
  applySwitchedRun(updated: Run): void {
    const runs = this.runs();
    const current = runs?.find(r => r.id === updated.id);
    if (!runs || !current || current.version >= updated.version
        || (current.agentGeneration ?? 0) > (updated.agentGeneration ?? 0)) return;
    ++this.runsRead;
    this.replaceRuns(runs.map(r => r.id === updated.id ? this.withReplyState(updated) : r));
  }

  /** Queue-only mutations share the run version. Reconcile overlapping replies with the next list read. */
  setRun(updated: Run): void {
    ++this.runsRead;
    const runs = this.runs();
    if (runs) this.replaceRuns(runs.map(r =>
      r.id === updated.id && (r.agentGeneration ?? 0) === (updated.agentGeneration ?? 0) &&
        r.version <= updated.version && r.seq <= updated.seq ? this.withReplyState(updated) : r,
    ));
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
