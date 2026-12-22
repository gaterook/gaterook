import { Injectable, signal } from '@angular/core';
import { request } from './client';
import { steps, type Review, type Run } from './model';
import { repoChanges, type RepoChanges } from './run-view';

export type Environment = 'Dev' | 'Production';
/** A pull request that a run opened, as GitHub had it when it was read last. */
export interface Pull {
  readonly number: number;
  readonly state: 'open' | 'merged' | 'closed';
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
  readonly unread: readonly string[];
  readonly saved: Review['saved'];
  readonly folder: string;
  readonly digest: string;
}
interface PullReading {
  /** What was asked for: the run's revision and the numbers of its pull requests. */
  readonly asked: string;
  readonly at: number;
}
/** Patches take memory, so only the runs opened last keep theirs. */
const KEPT = 8;
const NONE: readonly never[] = [];

/** Every repository that the run has or had. A pull request stays with its repository. */
const checkoutsOf = (run: Run) => [...(run.checkouts ?? []), ...(run.removed ?? [])];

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
    `${branch} does not have the commit that these changes start from. Update it first, or choose another branch.`,
  TARGET_DIRTY: (branch) =>
    `The project folder has ${branch} open with uncommitted changes. Commit them first, or choose another branch.`,
  TARGET_OPEN: (branch) =>
    `Another folder has ${branch} open. Switch it to another branch, or choose another one here.`,
};

/** Why GitHub, or the backend, did not change a pull request. */
const pullRefusals: Readonly<Record<string, string>> = {
  REFUSED:
    'GitHub does not allow this yet. Check the reviews, required checks and conflicts on the pull request.',
  STALE: 'The pull request or its branch changed. Check the current state and try again.',
  CONFLICT: 'This pull request does not belong to the branch of this run anymore.',
  DENIED:
    'Your GitHub account cannot change this pull request. Check its access to the repository.',
  OUTCOME_UNKNOWN:
    'GitHub did not confirm the change. Check the pull request before you try again.',
};

/**
 * What each run changed, and the actions on it. The backend accepts an action only for the exact
 * content it read last, so every action first checks that the person saw that content.
 */
@Injectable({ providedIn: 'root' })
export class RunReviews {
  private readonly readings = signal<ReadonlyMap<string, Reading>>(new Map());
  private readonly pulls = signal<ReadonlyMap<string, Pull>>(new Map());
  /** Runs, and pull requests that were never read, whose last reading failed. */
  private readonly failures = signal<ReadonlySet<string>>(new Set());
  /** The run revision that was asked for last, by run. */
  private readonly asked = new Map<string, number>();
  private readonly pullsAsked = new Map<string, PullReading>();

  repos(run: Run | undefined): readonly RepoChanges[] {
    return (run && this.readings().get(run.id)?.repos) || NONE;
  }
  /** The repositories that left the run and whose changes cannot be read, by name. */
  unread(run: Run | undefined): readonly string[] {
    return (run && this.readings().get(run.id)?.unread) || NONE;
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
    const pull = this.pulls().get(run.id + '/' + folder);
    const own = checkoutsOf(run).find((c) => c.id === folder);
    // A repository that started again in this run has another branch than its earlier pull request.
    return pull && own && own.branch !== pull.head ? undefined : pull;
  }
  /** The number is known before GitHub answers. */
  pullNumber(run: Run, folder: string) {
    return this.pull(run, folder)?.number ?? checkoutsOf(run).find((c) => c.id === folder)?.pull;
  }
  pullFailed(run: Run, folder: string) {
    return this.failures().has(run.id + '/' + folder);
  }
  /**
   * Whether a pull request stands for these changes. One that was closed, or that was merged
   * before the newest work, leaves room for another.
   */
  published(run: Run, repo: RepoChanges) {
    const pull = this.pull(run, repo.id);
    if (!pull) return !!this.pullNumber(run, repo.id);
    if (pull.state === 'merged') return pull.headSHA === repo.head && !repo.dirty;
    return pull.state === 'open';
  }

  /**
   * Reads the pull requests of a run on GitHub, once for each of its revisions. A person can also
   * change them there, so a reading older than `maxAge` milliseconds is repeated.
   */
  async readPulls(run: Run, maxAge = Infinity) {
    const opened = checkoutsOf(run).filter((c) => this.pullNumber(run, c.id));
    const asked = [run.revision, ...opened.map((c) => this.pullNumber(run, c.id))].join();
    const last = this.pullsAsked.get(run.id);
    if (!opened.length || (last?.asked === asked && Date.now() - last.at < maxAge)) return;
    this.pullsAsked.set(run.id, { asked, at: Date.now() });
    await Promise.all(opened.map((c) => this.readPull(run, c.id)));
  }
  private async readPull(run: Run, folder: string) {
    const key = run.id + '/' + folder;
    this.fail(key, false);
    try {
      this.keepPull(key, await request<Pull>('pull.read', { id: run.id, folder }));
    } catch {
      // What GitHub said last stays useful without a connection.
      this.fail(key, !this.pulls().has(key));
    }
  }
  private keepPull(key: string, pull: Pull) {
    this.pulls.update((all) => new Map(all).set(key, pull));
    this.fail(key, false);
  }
  /**
   * Merges an open pull request on GitHub, or turns it back into a draft. The system asks the
   * person first, with the details that GitHub has at that moment.
   */
  async changePull(run: Run, folder: string, method: 'pull.merge' | 'pull.draft') {
    try {
      this.keepPull(run.id + '/' + folder, await request<Pull>(method, { id: run.id, folder }));
    } catch (e) {
      const code = String(codeOf(e));
      if (code !== 'CANCELLED') void this.readPull(run, folder);
      throw pullRefusals[code] ? Object.assign(new Error(pullRefusals[code]), { code }) : e;
    }
  }

  /**
   * Reads the changes once for each revision of the run, and tells whether there is a new reading.
   * They cannot be read while the agent works.
   */
  async load(run: Run, again = false) {
    const first = run.checkouts?.[0]?.id;
    if (!first || (!again && this.asked.get(run.id) === run.revision)) return false;
    this.asked.set(run.id, run.revision);
    const current = () => this.asked.get(run.id) === run.revision;
    try {
      const main = await this.read(run, first);
      const reviews = [main];
      const ids = [first];
      for (const { id, changed } of main.checkouts ?? []) {
        if (!changed || id === first) continue;
        // What does not fit follows one by one: the backend takes few requests at a time.
        const diff = main.others?.[id];
        reviews.push(diff ? { ...main, diff } : await this.read(run, id));
        ids.push(id);
      }
      if (!current()) return false;
      this.keep(run.id, {
        repos: repoChanges(reviews, ids),
        unread: main.unread ?? NONE,
        saved: main.saved,
        folder: first,
        digest: main.diff.digest,
      });
      this.fail(run.id, false);
      return true;
    } catch (e) {
      if (!current()) return false;
      // A turn can start in the meantime. Its end changes the revision, which asks again.
      if (codeOf(e) === 'BUSY') this.asked.delete(run.id);
      else this.fail(run.id, true);
      return false;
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
  /** Opens a pull request and returns it. Finds nothing new when one is open for this commit already. */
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
    this.keepPull(run.id + '/' + repo.id, pull);
    return found.pull.number ? undefined : pull;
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
        this.pullsAsked.delete(old);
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
