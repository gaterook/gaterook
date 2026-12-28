import { Injectable, inject, signal } from '@angular/core';
import { codeOf, request } from './client';
import { Origins } from './folders';
import { Outbox } from './outbox';
import type { Environment, Review, Run, Tested } from './model';
import { changedSince, plural, repoChanges, type ChangedFile, type RepoChanges } from './run-view';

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
  /** Where the last test was about exactly these changes. */
  readonly tested: readonly Environment[];
  readonly folder: string;
  readonly digest: string;
  /** The revision of the run that was asked for. */
  readonly revision: number;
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
/** The run is not what the person saw. An action that ends with this finds out what changed. */
const outdated = () =>
  refusal('The folder of this run changed at that moment. Try again.', 'STALE');
const NOT_LOADED =
  'The changes did not load. Check that the folder of this run is still there, on its branch and without new links or very large files. Then try again.';
/** An action stopped because the run changed after the person saw it. */
export class Changed extends Error {
  readonly code = 'STALE';
  constructor(
    message: string,
    /** The files that are different, as they are now. There are none when only the commits are. */
    readonly files: readonly ChangedFile[] = [],
  ) {
    super(message);
  }
}
const joined = (names: readonly string[]) => new Intl.ListFormat('en').format(names);
/** Names a few files and counts the others. */
function listed(files: readonly ChangedFile[]) {
  const names = files.map(({ path }) => path);
  if (names.length > 3) names.splice(2, Infinity, plural(names.length - 2, 'more file'));
  return joined(names);
}
/** Tells that an action wrote to a repository, and what is different there since. */
type Wrote = (change: Partial<RepoChanges>) => void;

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
  STALE: () =>
    'GateRook sent nothing to GitHub. The question was open for too long, or something changed there. Try again.',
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
/** What a merge asks the agent for. */
function mergeWords({ checkouts = [] }: Run, targets: Readonly<Record<string, string>>) {
  const rows = checkouts.filter(({ id }) => targets[id]).map(({ id, name }) => [name, targets[id]]);
  const [first, ...others] = new Set(rows.map(([, target]) => target));
  return others.length
    ? `Merge these changes: ${rows.map(([name, target]) => `${name} into ${target}`).join(', ')}.`
    : `Merge these changes into ${first}.`;
}
const testWords = {
  Branch: 'Test these changes.',
  Dev: 'Test these changes on Dev.',
  Production: 'Check the release on Production.',
};

/** Why the agent did not begin with a test, a repair or a merge. */
function notStarted({ ticket }: Run, e: unknown) {
  const code = codeOf(e);
  if (code === 'STALE' || code === 'CONFLICT')
    return refusal(
      'This run changed in the meantime, so nothing was started. Look at its changes, then try again.',
      'STALE',
    );
  if (code !== 'DENIED') return e;
  const needs = [
    'its AI app is connected',
    ...(ticket ? ['its ticket system is connected'] : []),
    'its folders are still there',
  ];
  return refusal(
    `The agent cannot work in this run now. Check that ${joined(needs)}, then try again.`,
    code,
  );
}
/** Another account can have the access that this one lacks. */
const access = (code: string) => (code === 'DENIED' ? 'GITHUB_ACCESS' : code);

/**
 * What each run changed, and the actions on it. The backend accepts an action only for the exact
 * content it read last, so every action first checks that the person saw that content.
 */
@Injectable({ providedIn: 'root' })
export class RunReviews {
  private readonly origins = inject(Origins);
  /** What a button asks the agent for stands in the conversation at once, in the words of the core. */
  private readonly outbox = inject(Outbox);
  private readonly readings = signal<ReadonlyMap<string, Reading>>(new Map());
  private readonly pulls = signal<ReadonlyMap<string, Pull>>(new Map());
  /** What is on its way, by pull request. */
  private readonly acts = signal<ReadonlyMap<string, PullAct>>(new Map());
  /** Why the last reading failed, by run and by pull request that was never read. */
  private readonly failures = signal<ReadonlyMap<string, string>>(new Map());
  /** The run revision that was asked for last, by run. */
  private readonly asked = new Map<string, number>();
  private readonly pullsAsked = new Map<string, PullReading>();
  /** When each pull request on the page was asked for, or changed here, in the order of these. */
  private readonly turns = new Map<string, number>();
  private turn = 0;

  repos(run: Run | undefined): readonly RepoChanges[] {
    return (run && this.readings().get(run.id)?.repos) || NONE;
  }
  /** The repositories that left the run and whose changes cannot be read, by name. */
  unread(run: Run | undefined): readonly string[] {
    return (run && this.readings().get(run.id)?.unread) || NONE;
  }
  /** Whether the work of a run has been read, so that a test can be about exactly that. */
  ready(run: Run) {
    return this.readings().has(run.id);
  }
  /**
   * Whether the last test there was about exactly the present work. Nobody can tell while the reading
   * is from an earlier revision of the run.
   */
  covers(run: Run, environment: Environment) {
    const reading = this.readings().get(run.id);
    return reading?.revision === run.revision ? reading.tested.includes(environment) : undefined;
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
  /** A merge on this computer has the work, and GitHub has neither that nor a pull request with it. */
  lacks(run: Run, repo: RepoChanges) {
    return !!repo.unpushed && !!repo.github && !this.published(run, repo);
  }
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
    const turn = ++this.turn;
    this.fail(key, '');
    try {
      this.keepPull(key, await request<Pull>('pull.read', { id: run.id, folder }), turn);
    } catch (e) {
      // What GitHub said last stays useful without a connection.
      if (!this.pull(run, folder)) this.fail(key, access(codeOf(e)) || 'UNAVAILABLE');
    }
  }
  /** An answer that comes late does not know what happened since it was asked for. */
  private keepPull(key: string, pull: Pull, turn = ++this.turn) {
    if (turn < (this.turns.get(key) ?? 0)) return;
    this.turns.set(key, turn);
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
   * Reads the changes of a run again that has a pull request or a test. The next commits can come
   * from a terminal, which does not change the revision of the run. They can also go to GitHub from
   * there.
   */
  async refresh(run: Run) {
    if (run.status === 'Running') return;
    if (!run.test && !checkoutsOf(run).some((c) => this.pullNumber(run, c.id))) return;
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
        tested: main.tested,
        folder: first,
        digest: main.diff.digest,
        revision: run.revision,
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

  /** Lets the agent repair what its test on Dev has found, in the mode of the run. */
  async repair(run: Run, test?: Tested) {
    try {
      const input = { id: run.id, revision: run.revision };
      const [first, ...others] = test?.checks.filter(({ result }) => result === 'failed') ?? [];
      const from = test?.environment === 'Branch' ? 'the test' : 'the Dev test';
      const words = others.length
        ? [`Fix the problems from ${from}:`, ...[first, ...others].map((c) => `- ${c.title}: ${c.finding}`)].join('\n')
        : `Fix the problem from ${from}: ${first?.finding ?? ''}`;
      const fix = () => request<Run>('check.fix', input);
      await this.outbox.during(run.id, words, fix, test && { ...test, fixing: true });
    } catch (e) {
      throw notStarted(run, e);
    }
  }
  /** Lets Assist go on with a run that it has left to the person, or test the same work once more. */
  async letAssist({ id, revision }: Run, again = false) {
    await request('run.assist', { id, revision, ...(again ? { again } : {}) });
  }
  /** Stops a test, and tells whether there was one. It can have ended by itself at that moment. */
  async stopTest({ id, revision }: Run) {
    try {
      await request('check.stop', { id, revision });
      return true;
    } catch (e) {
      if (codeOf(e) !== 'STALE') throw e;
      return false;
    }
  }
  /** Commits the reviewed changes on the run's own branches. */
  async commit(run: Run, repos: readonly RepoChanges[], title: string) {
    await this.act(run, repos, async (repo, wrote) => {
      const { diff } = await this.unchanged(run, repo);
      await this.record(run, repo, diff.digest, title, wrote);
    });
  }
  /**
   * Asks the agent to merge its work into a local branch of each repository. It does that in the
   * conversation, by the same rules as after a message of the person, and it resolves conflicts too.
   */
  async merge(run: Run, targets: Readonly<Record<string, string>>) {
    try {
      const input = { id: run.id, revision: run.revision, targets };
      await this.outbox.during(run.id, mergeWords(run, targets), () => request<Run>('run.merge', input));
    } catch (e) {
      throw notStarted(run, e);
    }
  }
  /**
   * Opens a pull request and returns it, or nothing when the branch has one already. The system asks
   * the person before GitHub gets the branch or the pull request.
   */
  async publish(
    run: Run,
    repo: RepoChanges,
    text: { title: string; body: string; draft: boolean; base?: string },
  ) {
    const [{ pull, isNew }] = await this.act(run, [repo], () =>
      this.send(run, repo, text, publishRefusals, text.base),
    );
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
  private async send(
    run: Run,
    repo: RepoChanges,
    what: object,
    reasons: typeof publishRefusals,
    base = repo.base,
  ) {
    const { digest } = (await this.unchanged(run, repo)).diff;
    const target = { id: run.id, folder: repo.id, digest };
    const refused = (e: unknown) => {
      const code = codeOf(e);
      const scope = this.origins.known().get(repo.id) || 'this repository';
      const reason = reasons[code]?.({ ...repo, base }, scope);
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
  /**
   * Gives the work to its agent for a test. It is about all changes of the run together, as the
   * person saw them, so the backend refuses it for any other ones. The next try is about those.
   */
  async test(run: Run, environment: Environment, checks: readonly string[], first = '') {
    const start = () => this.startTest(run, environment, checks);
    const titles = [first, ...checks].filter(Boolean).map((title) => ({ title }));
    const test = { environment, state: 'running', agent: run.agent, checks: titles } as const;
    await this.outbox.during(run.id, testWords[environment], start, test);
  }
  private async startTest(run: Run, environment: Environment, checks: readonly string[]) {
    // The changes can still be on their way to the page.
    if (!this.ready(run)) await this.load(run, true);
    const reading = this.readings().get(run.id);
    if (!reading) throw refusal(NOT_LOADED, this.failure(run));
    try {
      const { folder, digest, revision } = reading;
      if (revision !== run.revision) throw outdated();
      return await request<Run>('check.start', { id: run.id, revision, environment, folder, digest, checks });
    } catch (e) {
      const reason = notStarted(run, e);
      if (codeOf(reason) !== 'STALE') throw reason;
      await this.load(run, true);
      const seen = new Map(reading.repos.map((repo) => [repo.id, repo]));
      throw this.difference(run, reading.repos, seen, reading, true) ?? reason;
    }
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
  private async record(run: Run, repo: RepoChanges, digest: string, title: string, wrote: Wrote) {
    const folder = repo.id;
    const input = { id: run.id, folder, digest, title };
    const head = await request<string>('review.commit', input).catch((e) => {
      if (codeOf(e) !== 'STALE') throw e;
      throw refusal(
        'Git could not commit this. If a merge, a rebase or another Git command is not finished in the folder of this run, finish it. Then try again.',
        'STALE',
      );
    });
    wrote({ head, dirty: false });
    const next = await this.read(run, folder);
    if (next.head !== head || next.dirty) throw outdated();
    return next.diff.digest;
  }
  /**
   * Works on the repositories one by one, with the changes that the person saw. When the run has
   * others by now, they are read before the reason is given. So the next try is about what is on
   * screen again, and nobody has to wait for another turn of the agent.
   */
  private async act<T>(
    run: Run,
    repos: readonly RepoChanges[],
    work: (repo: RepoChanges, wrote: Wrote) => Promise<T>,
  ) {
    const reading = this.readings().get(run.id);
    const seen = new Map([...this.repos(run), ...repos].map((repo) => [repo.id, repo]));
    const done: T[] = [];
    let writes = 0;
    let failed: unknown;
    try {
      for (const repo of repos) {
        const result = await work(repo, (change) => {
          seen.set(repo.id, { ...seen.get(repo.id)!, ...change });
          writes++;
        });
        done.push(result);
      }
    } catch (e) {
      failed = e;
    }
    const stale = codeOf(failed) === 'STALE';
    // Each write raises the run's revision by one.
    if (writes || stale) await this.load({ ...run, revision: run.revision + writes }, true);
    if (!failed) return done;
    const left = repos.slice(done.length);
    throw (stale && this.difference(run, left, seen, reading)) || failed;
  }
  /**
   * What is not as the person saw it, or nothing when something else was in the way. An agent can
   * also test what cannot be shown here. The other actions need to show it first.
   */
  private difference(
    run: Run,
    left: readonly RepoChanges[],
    seen: ReadonlyMap<string, RepoChanges>,
    reading?: Reading,
    test = false,
  ) {
    const failed = this.failure(run);
    if (failed) return refusal(NOT_LOADED, failed);
    const now = new Map(this.repos(run).map((repo) => [repo.id, repo]));
    const several = (run.checkouts?.length ?? 0) > 1;
    const files = (repos: Iterable<RepoChanges>) =>
      [...repos].flatMap(({ id, name }) =>
        changedSince(seen.get(id), now.get(id)).map((file) =>
          several ? { ...file, path: `${file.path} in ${name}` } : file,
        ),
      );
    const goesOn = test
      ? now.size > 0 || !left.length
      : left.some(({ id }) => now.get(id)?.truncated === false);
    if (!goesOn) {
      // Nothing can go on here. The page keeps what it had, which counts again once it is back.
      if (reading) this.keep(run.id, { ...reading, repos: [...seen.values()] });
      if (!left.some(({ id }) => now.has(id))) {
        const where = several ? ' in ' + joined(left.map(({ name }) => name)) : '';
        return refusal(
          `The changes${where} are not in the folder of this run anymore. Put them back, then try again.`,
          'STALE',
        );
      }
      const unclear = files(left);
      return new Changed(
        `${listed(unclear) || 'Something'} changed in the meantime, and GateRook cannot check that here. Undo it and try again, or finish in your Git client.`,
        unclear,
      );
    }
    const other = files(new Map([...seen, ...now]).values());
    if (other.length)
      return new Changed(
        `${listed(other)} changed in the meantime. Check the changes, then try again.`,
        other,
      );
    const moved = [...seen.values()].some(({ id, head, dirty }) => {
      const repo = now.get(id);
      return repo && (repo.head !== head || repo.dirty !== dirty);
    });
    return moved
      ? new Changed(
          'The files are the same, but the commits of this run changed in the meantime. Check the commit, then try again.',
        )
      : undefined;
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
