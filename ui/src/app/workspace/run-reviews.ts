import { Injectable, signal } from '@angular/core';
import { request } from './client';
import { steps, type Review, type Run } from './model';
import { repoChanges, type RepoChanges } from './run-view';

export type Environment = 'Dev' | 'Production';
/** A pull request opened from this window. GitHub holds its current state. */
export interface Pull {
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
  readonly scope: string;
  readonly account: string;
  readonly head: string;
  readonly headSHA: string;
  readonly base: string;
}
interface Reading {
  readonly repos: readonly RepoChanges[];
  readonly saved: Review['saved'];
  readonly folder: string;
  readonly digest: string;
}
/** Patches take memory, so only the runs opened last keep theirs. */
const KEPT = 8;
const NONE: readonly RepoChanges[] = [];

function codeOf(e: unknown) {
  return e instanceof Error && 'code' in e ? e.code : undefined;
}
const outdated = () =>
  Object.assign(
    new Error('These changes are out of date. Close this window and review them again.'),
    {
      code: 'STALE',
    },
  );

/** Why a branch did not take the work. The backend changed nothing then. */
const refusals: Readonly<Record<string, (branch: string) => string>> = {
  CONFLICT: (branch) =>
    `The changes conflict with ${branch}. Ask the agent to merge ${branch} into its branch, then review the result.`,
  TARGET_BEHIND: (branch) =>
    `${branch} does not have the commit that this run started from. Update it first, or choose another branch.`,
  TARGET_DIRTY: (branch) =>
    `The project folder has ${branch} open with uncommitted changes. Commit them first, or choose another branch.`,
  TARGET_OPEN: (branch) =>
    `Another folder has ${branch} open. Switch it to another branch, or choose another one here.`,
};

/**
 * What each run changed, and the actions on it. The backend accepts an action only for the exact
 * content it read last, so every action first checks that the person saw that content.
 */
@Injectable({ providedIn: 'root' })
export class RunReviews {
  private readonly readings = signal<ReadonlyMap<string, Reading>>(new Map());
  private readonly pulls = signal<ReadonlyMap<string, Pull>>(new Map());
  private readonly failures = signal<ReadonlySet<string>>(new Set());
  /** The run revision that was asked for last, by run. */
  private readonly asked = new Map<string, number>();

  repos(run: Run | undefined) {
    return (run && this.readings().get(run.id)?.repos) || NONE;
  }
  /** The checklist steps done for the current content. New changes start them again. */
  done(run: Run, env: Environment): readonly string[] {
    return this.readings().get(run.id)?.saved[env]?.steps ?? [];
  }
  /** Whether a checklist can be saved: it belongs to the exact revision of the run's repositories. */
  ready(run: Run) {
    return this.readings().has(run.id);
  }
  failed(run: Run) {
    return this.failures().has(run.id);
  }
  pull(run: Run, folder: string) {
    return this.pulls().get(run.id + '/' + folder);
  }

  /** Reads the changes once for each revision of the run. They cannot be read while the agent works. */
  async load(run: Run, again = false) {
    const first = run.checkouts?.[0]?.id;
    if (!first || (!again && this.asked.get(run.id) === run.revision)) return;
    this.asked.set(run.id, run.revision);
    const current = () => this.asked.get(run.id) === run.revision;
    try {
      const main = await this.read(run, first);
      const others = (main.checkouts ?? []).filter((c) => c.changed && c.id !== first);
      const ids = others.map((c) => c.id);
      const rest = await Promise.all(ids.map((id) => this.read(run, id)));
      if (!current()) return;
      this.keep(run.id, {
        repos: repoChanges([main, ...rest], [first, ...ids]),
        saved: main.saved,
        folder: first,
        digest: main.diff.digest,
      });
      this.fail(run.id, false);
    } catch (e) {
      if (!current()) return;
      // A turn can start in the meantime. Its end changes the revision, which asks again.
      if (codeOf(e) === 'BUSY') this.asked.delete(run.id);
      else this.fail(run.id, true);
    }
  }

  /** Commits the reviewed changes on the run's own branches. */
  async commit(run: Run, repos: readonly RepoChanges[], title: string) {
    let writes = 0;
    try {
      for (const repo of repos) {
        const { diff } = await this.unchanged(run, repo);
        await this.record(run, repo, diff.digest, title);
        writes++;
      }
    } finally {
      await this.reread(run, writes);
    }
  }
  /**
   * Commits what is not committed yet and merges it into the chosen branch of each repository,
   * which is the one it started from by default. Pushes nothing.
   */
  async merge(
    run: Run,
    repos: readonly RepoChanges[],
    title: string,
    into: Readonly<Record<string, string>> = {},
  ) {
    let writes = 0;
    const merged: string[] = [];
    try {
      for (const repo of repos) {
        let { digest } = (await this.unchanged(run, repo)).diff;
        if (repo.dirty) {
          digest = await this.record(run, repo, digest, title);
          writes++;
        }
        const target = into[repo.id] ?? repo.base;
        try {
          await request('review.execute', { id: run.id, folder: repo.id, digest, target });
        } catch (e) {
          const reason = refusals[String(codeOf(e))]?.(target);
          throw reason ? Object.assign(new Error(reason), { code: codeOf(e) }) : e;
        }
        writes++;
        merged.push(repo.name + ' → ' + target);
      }
    } catch (e) {
      if (!merged.length || !(e instanceof Error)) throw e;
      const message = 'Merged ' + merged.join(', ') + '. The rest stopped: ' + e.message;
      throw Object.assign(new Error(message), { code: codeOf(e) });
    } finally {
      await this.reread(run, writes);
    }
  }
  /** Opens a pull request, or finds the one that is open for this commit already. */
  async publish(
    run: Run,
    repo: RepoChanges,
    text: { title: string; body: string; draft: boolean },
  ) {
    const { digest } = (await this.unchanged(run, repo)).diff;
    const target = { id: run.id, folder: repo.id, digest };
    let found: { preview: string; pull: Pull };
    try {
      found = await request('pull.preview', { ...target, ...text });
    } catch (e) {
      if (codeOf(e) !== 'DENIED' && codeOf(e) !== 'STALE') throw e;
      throw new Error(
        `GitHub does not have this commit on ${repo.branch}. Push the branch, and check that Settings includes this repository.`,
      );
    }
    const pull = found.pull.number
      ? found.pull
      : await request<Pull>('pull.create', { ...target, preview: found.preview });
    this.pulls.update((all) => new Map(all).set(run.id + '/' + repo.id, pull));
  }
  async check(run: Run, environment: Environment, done: readonly string[]) {
    const reading = this.readings().get(run.id);
    if (!reading) throw outdated();
    const { saved } = await request<Review>('checklist.save', {
      id: run.id,
      folder: reading.folder,
      environment,
      steps: done,
      verified: done.length === steps.length,
      revision: reading.saved[environment]?.revision ?? 0,
      digest: reading.digest,
    });
    if (this.readings().get(run.id) === reading) this.keep(run.id, { ...reading, saved });
  }

  private read(run: Run, folder: string) {
    return request<Review>('review.diff', { id: run.id, folder });
  }
  /**
   * The digest also depends on the run's revision, which the other actions raise. Take the new one
   * only while the content is still what the person reviewed.
   */
  private async unchanged(run: Run, repo: RepoChanges) {
    const next = await this.read(run, repo.id);
    if (next.head !== repo.head || next.dirty !== repo.dirty || next.diff.patch !== repo.patch) {
      throw outdated();
    }
    return next;
  }
  private async record(run: Run, repo: RepoChanges, digest: string, title: string) {
    const folder = repo.id;
    const head = await request<string>('review.commit', { id: run.id, folder, digest, title });
    const next = await this.read(run, folder);
    if (next.head !== head || next.dirty) throw outdated();
    return next.diff.digest;
  }
  /** Each write raises the run's revision by one. */
  private async reread(run: Run, writes: number) {
    if (writes) await this.load({ ...run, revision: run.revision + writes }, true);
  }
  private keep(id: string, reading: Reading) {
    this.readings.update((all) => {
      const next = new Map(all);
      next.delete(id);
      next.set(id, reading);
      for (const old of next.keys()) {
        if (next.size <= KEPT) break;
        next.delete(old);
        this.asked.delete(old);
      }
      return next;
    });
  }
  private fail(id: string, failed: boolean) {
    if (this.failures().has(id) === failed) return;
    this.failures.update((all) => {
      const next = new Set(all);
      if (failed) next.add(id);
      else next.delete(id);
      return next;
    });
  }
}
