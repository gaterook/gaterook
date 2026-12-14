import { Injectable, inject } from '@angular/core';
import { RunDiff } from '../api/development.api';
import { DevelopmentStore } from './development.store';

/** Runs whose changes are kept at most. The oldest reads are dropped first. */
const LIMIT = 8;
/** Characters of patch text kept at most over all runs. The core sends up to 1 MiB characters for one run. */
const MAX_CHARS = 4 * 1024 * 1024;

/**
 * The changes last read for recent runs. A task page that opens a run again shows them at once and reads them again,
 * instead of reading from nothing. They stay in memory only, and only for a run whose worktree GateRook still acts on:
 * a run that was discarded or changed outside GateRook, and one whose last read failed, has none.
 */
@Injectable({ providedIn: 'root' })
export class RunDiffs {
  private readonly store = inject(DevelopmentStore);
  /** By run, in the order of their reads: the first entries are the oldest. */
  private readonly diffs = new Map<string, RunDiff>();

  /** The changes last read for the run, while GateRook still acts on its worktree. */
  diff(runId: string): RunDiff | null {
    const diff = this.diffs.get(runId) ?? null;
    if (diff && !this.kept(runId)) this.diffs.delete(runId);
    return diff && this.diffs.has(runId) ? diff : null;
  }

  /** A read of the run's changes succeeded. */
  remember(runId: string, diff: RunDiff): void {
    this.diffs.delete(runId);
    for (const id of [...this.diffs.keys()]) if (!this.kept(id)) this.diffs.delete(id);
    if (diff.runId !== runId || !this.kept(runId) || diff.diff.length > MAX_CHARS) return;
    this.diffs.set(runId, diff);
    let chars = 0;
    for (const kept of this.diffs.values()) chars += kept.diff.length;
    for (const [id, oldest] of this.diffs) {
      if (this.diffs.size <= LIMIT && chars <= MAX_CHARS) break;
      this.diffs.delete(id);
      chars -= oldest.diff.length;
    }
  }

  /** A read of the run's changes failed, or its worktree is gone: nothing is shown before the next read succeeds. */
  forget(runId: string): void {
    this.diffs.delete(runId);
  }

  private kept(runId: string): boolean {
    const run = this.store.runs()?.find(r => r.id === runId);
    return !!run?.worktree && run.state !== 'changed' && run.state !== 'discarded';
  }
}
