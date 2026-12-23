import { Injectable, inject, signal } from '@angular/core';
import { codeOf, request } from './client';
import { Origins } from './folders';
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
  /** GitHub does not have the reviewed commit yet. GateRook pushes it once the person agrees. */
  readonly push?: boolean;
  /** The account comes from the GitHub CLI. With one from the settings the person pushes. */
  readonly pushable?: boolean;
  /** GitHub had commits that the run did not have when the pull request was read. */
  readonly ahead?: boolean;
  /** The newest commit of the run that the merge of this pull request brought to its base. */
  readonly landed?: string;
  /** What GitHub still wants before it takes a merge. */
  readonly waits?: readonly string[];
  /** How many checks still run and how many failed. GitHub waits only for those that it requires. */
  readonly running?: number;
  readonly failed?: number;
}
/** What GitHub is asked to do with a pull request. */
export type PullAct = 'pull.merge' | 'pull.draft' | 'update';
/** Whether a merged pull request has all the work that the run has in this repository. */
export const brought = (pull: Pull, repo: RepoChanges) =>
  pull.state === 'merged' && (pull.landed ?? pull.headSHA) === repo.head && !repo.dirty;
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

const refusal = (text: string, code: string) => Object.assign(new Error(text), { code });
const outdated = () =>
  refusal('These changes are out of date. Close this window and review them again.', 'STALE');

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
/** Why the work of a run did not get to GitHub, or did not get a pull request there. */
const publishRefusals: Readonly<Record<string, (repo: RepoChanges, scope: string) => string>> = {
  DENIED: (_, scope) =>
    `Your GitHub account cannot push to ${scope} or open a pull request there.`,
  BRANCH_DIVERGED: ({ branch }) =>
    `GitHub has commits on ${branch} that this run does not have, so GateRook pushed nothing. Pull them in the worktree of this run, then review the changes again.`,
  BASE_MISSING: ({ base }, scope) =>
    `GitHub has no branch ${base} in ${scope}. Push it yourself, then try again. GateRook pushes only the branch of this run.`,
  PUSH_REFUSED: ({ branch }) =>
    `GitHub refused ${branch}. A rule of the repository or a check of its commits does not allow it. Push the branch in a terminal to see the reason.`,
  PUSH_WORKFLOW: () =>
    'This branch changes a GitHub Actions workflow, which the sign-in of the GitHub CLI does not allow. Push the branch in a terminal, then try again.',
  PUSH_LFS: () =>
    'This branch has Git LFS files that GitHub does not have. Push the branch in a terminal, which uploads them, then try again.',
  PUSH_FAILED: ({ branch }) =>
    `${branch} did not reach GitHub. Check your connection, then try again. If that does not help, push the branch in a terminal.`,
  PULL_MISSING: ({ branch }) =>
    `${branch} is on GitHub now, but it has no pull request yet. Try again.`,
};
/** Why later commits did not get to the pull request that a run has already. */
const updateRefusals: typeof publishRefusals = {
  ...publishRefusals,
  DENIED: (_, scope) => `Your GitHub account cannot push to ${scope}.`,
  CONFLICT: ({ branch }) =>
    `This pull request is not open for ${branch} anymore, so GateRook pushed nothing.`,
};
/** Also the answer to a confirmation that came too late. */
const moved = () =>
  refusal(
    'GateRook pushed nothing. The changes are different now, or the question was open for too long. Check them, then push again.',
    'STALE',
  );
/** Another account can have the access that this one lacks. */
const access = (code: string) => (code === 'DENIED' ? 'GITHUB_ACCESS' : code);

/**
 * What each run changed, and the actions on it. The backend accepts an action only for the exact
 * content it read last, so every action first checks that the person saw that content.
 */
@Injectable({ providedIn: 'root' })
export class RunReviews {
  private readonly origins = inject(Origins);
  private readonly readings = signal<ReadonlyMap<string, Reading>>(new Map());
  private readonly pulls = signal<ReadonlyMap<string, Pull>>(new Map());
  /** What is on its way, by pull request. */
  private readonly acts = signal<ReadonlyMap<string, PullAct>>(new Map());
  /** Why the last reading failed, by run and by pull request that was never read. */
  private readonly failures = signal<ReadonlyMap<string, string>>(new Map());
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
  /** Why the changes of a run, or its pull request in one folder, could not be read. */
  failure(run: Run, folder = '') {
    return this.failures().get(folder ? run.id + '/' + folder : run.id) ?? '';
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
  /** Whether a repository comes from GitHub, where its pull requests are. */
  hosted(folder: string) {
    return !!this.origins.known().get(folder);
  }
  /** The person can add a remote at any time. */
  async readOrigins(run: Run) {
    const ids = this.repos(run).flatMap(({ id }) => (this.hosted(id) ? [] : id));
    await this.origins.load(ids);
  }
  /**
   * Whether a pull request stands for these changes. One that was closed, or that was merged
   * before the newest work, leaves room for another.
   */
  published(run: Run, repo: RepoChanges) {
    const pull = this.pull(run, repo.id);
    if (!pull) return !!this.pullNumber(run, repo.id);
    return pull.state === 'open' || brought(pull, repo);
  }
  /** What GitHub is asked to do now. The conversation and Details can both have started it. */
  doing(run: Run, folder: string) {
    return this.acts().get(run.id + '/' + folder);
  }
  private async during<T>(key: string, act: PullAct, work: () => Promise<T>) {
    const mark = (now?: PullAct) =>
      this.acts.update((all) => {
        const next = new Map(all);
        if (now) next.set(key, now);
        else next.delete(key);
        return next;
      });
    mark(act);
    try {
      return await work();
    } finally {
      mark();
    }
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
    this.fail(key, '');
    try {
      this.keepPull(key, await request<Pull>('pull.read', { id: run.id, folder }));
    } catch (e) {
      // What GitHub said last stays useful without a connection.
      if (!this.pulls().has(key)) this.fail(key, access(codeOf(e)) || 'UNAVAILABLE');
    }
  }
  private keepPull(key: string, pull: Pull) {
    this.pulls.update((all) => new Map(all).set(key, pull));
    this.fail(key, '');
  }
  /**
   * Merges an open pull request on GitHub, or turns it back into a draft, and returns it. The
   * system asks the person first, with the details that GitHub has at that moment.
   */
  async changePull(run: Run, folder: string, method: 'pull.merge' | 'pull.draft') {
    const key = run.id + '/' + folder;
    try {
      const pull = await this.during(key, method, () =>
        request<Pull>(method, { id: run.id, folder }),
      );
      this.keepPull(key, pull);
      return pull;
    } catch (e) {
      const code = codeOf(e);
      if (code !== 'CANCELLED') void this.readPull(run, folder);
      throw pullRefusals[code] ? refusal(pullRefusals[code], access(code)) : e;
    }
  }

  /**
   * Reads the changes of a run with a pull request again. The next commits for it can come from a
   * terminal, which does not change the revision of the run. They can also go to GitHub from there.
   */
  async refresh(run: Run) {
    if (run.status === 'Running') return;
    if (!checkoutsOf(run).some((c) => this.pullNumber(run, c.id))) return;
    await this.load(run, true);
    const apart = this.repos(run).flatMap((repo) => {
      const pull = this.pull(run, repo.id);
      return pull?.state === 'open' && pull.headSHA !== repo.head ? pull : [];
    });
    // The run can have by now what only GitHub had, so such an answer is not used again.
    if (apart.length) await this.readPulls(run, apart.some((pull) => pull.ahead) ? 0 : 5_000);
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
      const folders = (run.checkouts ?? []).flatMap((c) => (c.base ? c.id : []));
      const [main] = await Promise.all([this.read(run, first), this.origins.load(folders)]);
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
      this.fail(run.id, '');
      return true;
    } catch (e) {
      if (!current()) return false;
      // A turn can start in the meantime. Its end changes the revision, which asks again.
      if (codeOf(e) === 'BUSY') this.asked.delete(run.id);
      else this.fail(run.id, codeOf(e) || 'UNAVAILABLE');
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
          const reason = refusals[codeOf(e)]?.(target);
          throw reason ? refusal(reason, codeOf(e)) : e;
        }
        writes++;
        merged.push(repo.name + ' → ' + target);
      }
    } catch (e) {
      if (!merged.length || !(e instanceof Error)) throw e;
      const message = 'Merged ' + merged.join(', ') + '. The rest stopped: ' + e.message;
      throw refusal(message, codeOf(e));
    } finally {
      await this.reread(run, writes);
    }
  }
  /**
   * Opens a pull request and returns it, or nothing when the branch has one already. The system asks
   * the person before GitHub gets the branch or the pull request.
   */
  async publish(
    run: Run,
    repo: RepoChanges,
    text: { title: string; body: string; draft: boolean },
  ) {
    const { pull, isNew } = await this.send(run, repo, text, publishRefusals);
    return isNew ? pull : undefined;
  }
  /**
   * Pushes the newest commits of a run to its open pull request and returns it. The system asks the
   * person first. The backend knows which pull request that is, and opens no other one.
   */
  async update(run: Run, repo: RepoChanges) {
    try {
      const { pull } = await this.during(run.id + '/' + repo.id, 'update', () =>
        this.send(run, repo, { update: true }, updateRefusals),
      );
      return pull;
    } catch (e) {
      const code = codeOf(e);
      if (code === 'CANCELLED') throw e;
      // Something can have changed here or on GitHub. The person sees that together with the reason.
      void this.readPull(run, repo.id);
      await this.load(run, true);
      throw code === 'STALE' ? moved() : e;
    }
  }
  private async send(run: Run, repo: RepoChanges, what: object, reasons: typeof publishRefusals) {
    const { digest } = (await this.unchanged(run, repo)).diff;
    const target = { id: run.id, folder: repo.id, digest };
    const refused = (e: unknown) => {
      const code = codeOf(e);
      const scope = this.origins.known().get(repo.id) || 'this repository';
      const reason = reasons[code]?.(repo, scope);
      return reason ? refusal(reason, access(code)) : e;
    };
    let found: { preview: string; pull: Pull };
    try {
      found = await request('pull.preview', { ...target, ...what });
    } catch (e) {
      if (codeOf(e) !== 'STALE') throw refused(e);
      // An account of the settings cannot push.
      throw new Error(
        `GitHub does not have this commit on ${repo.branch}. Push the branch, then try again.`,
      );
    }
    const { number, push } = found.pull;
    const pull =
      number && !push
        ? found.pull
        : await request<Pull>('pull.create', { ...target, preview: found.preview }).catch((e) => {
            throw refused(e);
          });
    // GitHub needs a moment to tell whether it can merge the new commit.
    this.keepPull(run.id + '/' + repo.id, { waits: ['unknown'], ...pull });
    return { pull, isNew: !number };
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
  /** Without a code the reading has not failed. */
  private fail(id: string, code: string) {
    if ((this.failures().get(id) ?? '') === code) return;
    this.failures.update((all) => {
      const next = new Map(all);
      if (code) next.set(id, code);
      else next.delete(id);
      return next;
    });
  }
}
