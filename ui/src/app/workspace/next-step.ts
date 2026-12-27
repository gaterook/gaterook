import type { Run } from './model';
import { brought, type Pull, type RunReviews } from './run-reviews';
import { finished, mergeable, plural, type RepoChanges } from './run-view';

/** Where finished work stands. The main button of its conversation takes it to the next stage. */
export type Stage =
  /** Nothing is left that GateRook can do, as with direct edits. */
  | 'none'
  /** Work without a pull request. */
  | 'create'
  /** A repository left the run with work that nobody has yet. */
  | 'away'
  /** The pull request is being read for the first time. */
  | 'reading'
  /** GitHub takes the pull request as it is. */
  | 'merge'
  /** The pull request lacks the newest work. */
  | 'update'
  /** Something on GitHub, or in the folder of the run, comes first. */
  | 'view'
  /** Several repositories, each with its own state. */
  | 'several'
  /** The agent merges the work into a branch on this computer. */
  | 'local'
  | 'merged';

/** One changed repository, with the pull request that stands for its changes. */
export interface Work {
  readonly repo: RepoChanges;
  /** Its number is known before GitHub describes it. */
  readonly number?: number;
  readonly pull?: Pull;
  /** Its pull request was merged with all of its work. */
  readonly landed: boolean;
  /** Merges have all of its work. */
  readonly done: boolean;
}
export interface NextStep {
  readonly stage: Stage;
  /** The repository that the stage is about, when it is about one. */
  readonly work?: Work;
  /** What keeps the work from its next stage, or what a merge has done already. */
  readonly note: string;
  /** The repositories that have to come back to the run first, by name. */
  readonly back: readonly string[];
  /** The repositories whose work a branch on this computer can take, as another way to go on. */
  readonly merges: readonly RepoChanges[];
  /** The branches that have taken the work of a repository. */
  readonly into: readonly string[];
}
type Reviews = Pick<RunReviews, 'repos' | 'unread' | 'pull' | 'pullNumber' | 'failure'>;

const list = (names: readonly string[]) => new Intl.ListFormat('en').format(names);

/** Why the open pull request of a finished run differs from it, and what GateRook can do next. */
export function lag(
  run: Run,
  repo: RepoChanges | undefined,
  pull: Pull | undefined,
):
  | { readonly why: string; readonly next?: 'commit' | 'push'; readonly ahead?: boolean }
  | undefined {
  if (!repo || repo.removed || pull?.state !== 'open' || !finished(run)) return undefined;
  if (repo.dirty) {
    const why = 'This run has changes that are not committed. ';
    if (repo.truncated)
      return {
        why: why + 'GateRook cannot check them here, so commit and push them in your Git client.',
      };
    return { why: why + 'Commit them first, then update this PR.', next: 'commit' };
  }
  if (repo.head === pull.headSHA) return undefined;
  if (pull.ahead)
    return {
      why: 'This PR has commits that this run does not have. Pull them in its worktree first.',
      ahead: true,
    };
  const why = 'This run has new commits. ';
  if (repo.truncated)
    return {
      why: why + 'GateRook cannot check the change here, so push the branch in your Git client.',
    };
  if (!pull.pushable)
    return { why: why + 'Without a sign-in in the GitHub CLI, push the branch yourself.' };
  return { why: why + 'Update this PR to add them.', next: 'push' };
}

/** What GitHub still wants before it takes a merge, in the words of the note. */
const wants: Readonly<Record<string, (pull: Pull) => string>> = {
  checks: ({ running = 0 }) =>
    `${plural(running, 'check')} ${running === 1 ? 'is' : 'are'} still running on GitHub`,
  failed: ({ failed = 0 }) => `${plural(failed, 'check')} failed on GitHub`,
  review: () => 'it needs an approving review',
  changes: () => 'a reviewer asked for changes',
  conflicts: ({ base }) => `it has conflicts with ${base}`,
  behind: ({ base }) => `it needs the latest commits of ${base} first`,
  rules: () => 'the rules of its repository do not allow it',
  unknown: () => 'GitHub is still checking it',
};
/** Why an open pull request cannot be merged yet. */
export function waitsFor(pull: Pull) {
  return list((pull.waits ?? []).map((what) => (wants[what] ?? wants['rules'])(pull)));
}
/** Checks that GitHub does not wait for. The person can want to know how they go. */
function besides(pull: Pull) {
  const { running, failed } = pull;
  return list([
    ...(running ? [wants['checks'](pull)] : []),
    ...(failed ? [wants['failed'](pull)] : []),
  ]);
}

function workOf(run: Run, repo: RepoChanges, reviews: Reviews): Work {
  const pull = reviews.pull(run, repo.id);
  const landed = pull ? brought(pull, repo) : !!repo.landed;
  // One that was closed, or merged before the newest work, leaves room for another.
  const stands = !pull || pull.state === 'open' || landed;
  return {
    repo,
    pull: stands ? pull : undefined,
    number: stands ? reviews.pullNumber(run, repo.id) : undefined,
    landed,
    done: landed || !!repo.done,
  };
}

/** What a run has to show for its work so far. */
function stateOf(run: Run, reviews: Reviews) {
  const repos = reviews.repos(run);
  // Direct edits are in the person's own folder already.
  const works = repos.filter((repo) => !repo.direct).map((repo) => workOf(run, repo, reviews));
  const left = works.filter(({ done }) => !done);
  // A repository that a local merge has finished takes no part in the pull requests.
  const counted = works.filter(({ done, landed }) => !done || landed);
  return {
    works,
    left,
    counted,
    opened: counted.filter(({ number }) => number),
    gone: left.filter(({ repo }) => repo.removed).map(({ repo }) => repo.name),
    unread: reviews.unread(run),
    direct: works.length < repos.length,
  };
}
type State = ReturnType<typeof stateOf>;

function stageOf(run: Run, state: State, failed: (repo: RepoChanges) => boolean): Stage {
  const { works, left, counted, opened, gone, unread, direct } = state;
  if (!left.length) {
    if (unread.length) return 'away';
    // Nothing is left to show once the branch of the run has moved on with the merge.
    if (!works.length && !direct && run.status === 'Merged') return 'merged';
    return works.length && !direct ? 'merged' : 'none';
  }
  const possible = left.some(({ number, repo }) => number || repo.github);
  if (opened.length && counted.length > 1 && possible) return 'several';
  if (gone.length) return 'away';
  const [work] = opened;
  if (work && !work.landed) {
    const { pull, repo } = work;
    if (!pull) return failed(repo) ? 'view' : 'reading';
    const late = lag(run, repo, pull);
    if (late) return late.next ? 'update' : 'view';
    return pull.draft || pull.waits?.length ? 'view' : 'merge';
  }
  if (left.some(({ repo }) => !repo.truncated && repo.github)) return 'create';
  return left.some(({ repo }) => mergeable(repo)) ? 'local' : 'none';
}

function noteOf(run: Run, stage: Stage, state: State) {
  const { left, counted, opened, gone, unread } = state;
  const landed = opened.filter((work) => work.landed);
  // Two repositories can have the same number.
  const alike = new Set(opened.map(({ number }) => number)).size < opened.length;
  const named = ({ number, repo }: Work) => `PR #${number}` + (alike ? ` in ${repo.name}` : '');
  const lacks = (works: readonly Work[]) =>
    `${list(works.map(named))} ${works.length > 1 ? 'don’t' : 'doesn’t'} have the latest changes yet.`;
  const notes: string[] = [];
  if (stage === 'several') {
    // One that can never have a pull request does not count.
    const all = counted.filter(({ number, repo }) => number || repo.github).length;
    const late = left.filter(({ repo, pull }) => lag(run, repo, pull));
    const ahead = late.filter(({ repo, pull }) => lag(run, repo, pull)?.ahead);
    const behind = late.filter((work) => !ahead.includes(work));
    if (landed.length) notes.push(`${landed.length} of ${all} PRs merged.`);
    if (behind.length) notes.push(lacks(behind));
    if (ahead.length)
      notes.push(
        `${list(ahead.map(named))} ${ahead.length > 1 ? 'have' : 'has'} commits that this run does not have.`,
      );
  } else {
    const [work] = opened;
    if (landed.length > 1) notes.push(`${list(landed.map(named))} are merged.`);
    else if (landed.length)
      notes.push(`${named(work)} is merged into ${work.pull?.base ?? work.repo.base}.`);
    else if (work && !gone.length) {
      const { pull, repo } = work;
      const late = lag(run, repo, pull);
      const waits = pull && waitsFor(pull);
      const others = pull && besides(pull);
      if (!pull) {
        if (stage === 'view') notes.push(`GateRook could not read ${named(work)} on GitHub.`);
      } else if (late) notes.push(late.next ? lacks([work]) : late.why);
      else if (pull.draft)
        notes.push(`${named(work)} is a draft. Mark it as ready on GitHub before merging.`);
      else if (waits) notes.push(`${named(work)} can’t be merged yet: ${waits}.`);
      else if (others) notes.push(`${others}.`);
    }
    if (stage === 'none' && left.length)
      notes.push('GateRook cannot check these changes here. Finish them in your Git client.');
  }
  if (gone.length)
    notes.push(
      `Add ${list(gone)} back to the run to finish ${gone.length > 1 ? 'their' : 'its'} changes.`,
    );
  if (unread.length)
    notes.push(
      `The changes in ${list(unread)} cannot be read. Add ${unread.length > 1 ? 'them' : 'it'} back to the run to finish them.`,
    );
  return notes.join(' ');
}

/** The stages that are about one pull request. */
const single: readonly Stage[] = ['reading', 'view', 'update', 'merge'];

/** The one next step for the work of a finished run, and what to say about it. */
export function nextStep(run: Run, reviews: Reviews): NextStep {
  const state = stateOf(run, reviews);
  const stage = stageOf(run, state, ({ id }) => !!reviews.failure(run, id));
  const { works, opened, gone, unread } = state;
  return {
    stage,
    work: single.includes(stage) ? opened[0] : undefined,
    note: noteOf(run, stage, state),
    back: [...gone, ...unread],
    merges: works.filter(({ repo, landed }) => !landed && mergeable(repo)).map(({ repo }) => repo),
    into: works.flatMap(({ repo, pull, landed, done }) => {
      if (landed) return pull?.base ?? repo.base;
      return done || repo.merged ? (repo.into ?? repo.base) : [];
    }),
  };
}
