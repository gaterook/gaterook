import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Run, RunDiff } from '../api/development.api';
import { DevelopmentStore } from './development.store';
import { RunDiffs } from './run-diffs.store';

const run = (id: string, more: Partial<Run> = {}) => ({ id, state: 'idle', worktree: `/work/${id}`, ...more }) as Run;
const diff = (runId: string, chars = 10) => ({ runId, files: [], diff: 'x'.repeat(chars), insertions: 1, deletions: 0 }) as unknown as RunDiff;

describe('RunDiffs', () => {
  let runs: ReturnType<typeof signal<readonly Run[] | null>>;
  let diffs: RunDiffs;

  beforeEach(() => {
    runs = signal<readonly Run[] | null>(Array.from({ length: 12 }, (_, i) => run(`run_${i}`)));
    TestBed.configureTestingModule({ providers: [{ provide: DevelopmentStore, useValue: { runs } }] });
    diffs = TestBed.inject(RunDiffs);
  });

  it('keeps the last read of each run until a read fails', () => {
    diffs.remember('run_1', diff('run_1'));
    expect(diffs.diff('run_1')).toEqual(diff('run_1'));
    expect(diffs.diff('run_2')).toBeNull();
    diffs.forget('run_1');
    expect(diffs.diff('run_1')).toBeNull();
    // An answer that names another run is kept for none.
    diffs.remember('run_2', diff('run_3'));
    expect(diffs.diff('run_2')).toBeNull();
  });

  it('keeps nothing for a run that was discarded, changed outside GateRook, left without a worktree, or is gone', () => {
    for (const id of ['run_1', 'run_2', 'run_3', 'run_4']) diffs.remember(id, diff(id));
    runs.update(all => all!.filter(r => r.id !== 'run_4').map(r =>
      r.id === 'run_1' ? { ...r, state: 'discarded' as const } :
      r.id === 'run_2' ? { ...r, state: 'changed' as const } :
      r.id === 'run_3' ? { ...r, worktree: null } : r));
    expect(['run_1', 'run_2', 'run_3', 'run_4'].map(id => diffs.diff(id))).toEqual([null, null, null, null]);
    runs.set(null);
    diffs.remember('run_5', diff('run_5'));
    expect(diffs.diff('run_5')).toBeNull();
  });

  it('keeps the latest eight runs and at most 4 MiB characters of patches, dropping the oldest reads first', () => {
    for (let i = 0; i < 10; i++) diffs.remember(`run_${i}`, diff(`run_${i}`));
    expect(diffs.diff('run_0')).toBeNull();
    expect(diffs.diff('run_1')).toBeNull();
    expect(diffs.diff('run_2')).not.toBeNull();
    expect(diffs.diff('run_9')).not.toBeNull();
    // Reading a run again makes it the newest.
    diffs.remember('run_2', diff('run_2'));
    const mib = 1024 * 1024;
    diffs.remember('run_10', diff('run_10', 2 * mib));
    diffs.remember('run_11', diff('run_11', 2 * mib));
    // 4 MiB of the two large patches leave room for no other one.
    expect(diffs.diff('run_2')).toBeNull();
    expect(diffs.diff('run_9')).toBeNull();
    expect(diffs.diff('run_10')).not.toBeNull();
    expect(diffs.diff('run_11')).not.toBeNull();
    diffs.remember('run_3', diff('run_3', 4 * mib + 1));
    expect(diffs.diff('run_3')).toBeNull();
  });
});
