import type { Fitting, Run } from './model';
import type { NextStep, Stage } from './next-step';
import type { RunReviews } from './run-reviews';
import type { RepoChanges } from './run-view';
import type { TestNow } from './test-state';

/** In these stages the main button is about a pull request or a missing repository, whatever else fits. */
const settled: readonly Stage[] = ['away', 'reading', 'merge', 'update', 'view', 'several'];
/** What takes the work on, in the order of GateRook. The other actions only draft a request, so none of them is the main button. */
const onward: readonly Fitting[] = ['merge', 'pull_request', 'test_on_dev', 'check_production'];
const all: readonly Fitting[] = [...onward, 'code_review', 'push'];

/** What to do with finished work. */
export interface Fits {
  /** All that is possible now. */
  readonly possible: readonly Fitting[];
  /** The agent has said what fits. Otherwise GateRook goes by its own rules. */
  readonly chosen: boolean;
  /** The agent says that something is left to do before any of the actions. */
  readonly unfinished: boolean;
  /** The test on Dev fits, so the work waits for it. */
  readonly tests: boolean;
  /** The action of the main button. Without one that is about a pull request, a repository or the ticket, or there is none. */
  readonly first?: Fitting;
  /** What else fits, the most useful first. */
  readonly others: readonly Fitting[];
  /** The main button is about a pull request or a missing repository. */
  readonly settled: boolean;
}

/** The branches here that have the work, and GitHub does not. */
export function unpushed(run: Run, repos: readonly RepoChanges[]): readonly string[] {
  const { unpushed, into = [] } = run.standing ?? {};
  // No changes are left once the branch of the run has moved on with the merge.
  if (!repos.length) return unpushed ? into : [];
  return [...new Set(repos.flatMap((r) => (r.unpushed ? (r.into ?? r.base) : [])))];
}

/**
 * Which actions fit finished work. Its agent knows what the person asked for and what it has done already, so it names them.
 * A name is no more than that: only what is possible shows, and the person presses it. Without a word of the agent, and once
 * nothing that it named is possible any more, the rules of GateRook apply.
 */
export function fitting(
  run: Run,
  { stage, merges }: NextStep,
  test: TestNow | undefined,
  reviews: Pick<RunReviews, 'repos' | 'lacks' | 'pull'>,
): Fits {
  const repos = reviews.repos(run);
  const over = stage === 'merged';
  const about = settled.includes(stage);
  const changed = repos.some(({ files }) => files.length > 0);
  // A test on its branch does not take the place of one on Dev.
  const branch = test?.environment === 'Branch' && !['running', 'fixing'].includes(test.state);
  const due = branch ? 'Dev' : ['idle', 'outdated'].includes(test?.state ?? '') ? test?.environment : undefined;
  const missing = over && repos.some((repo) => reviews.lacks(run, repo));
  // An open pull request takes merged work to GitHub in its own way.
  const opened = repos.some(({ id }) => reviews.pull(run, id)?.state === 'open');
  const can: Readonly<Record<Fitting, boolean>> = {
    // A merge on this computer is the quickest way on, so it comes before a new pull request.
    merge: !about && !over && stage !== 'none' && merges.length > 0,
    pull_request: stage === 'create' || missing,
    test_on_dev: !over && due === 'Dev',
    check_production: due === 'Production',
    // The agent can review the code while no branch has it.
    code_review: !over && changed,
    push: over && unpushed(run, repos).length > 0 && (missing || !opened),
  };
  const possible = all.filter((name) => can[name]);
  // To merge can mean the pull request, which has the main button then.
  const named = run.fits?.filter((name) => can[name] || (about && name === 'merge')) ?? [];
  const chosen = named.length > 0 || run.fits?.length === 0;
  const usual: readonly Fitting[] = over
    ? ['check_production', 'push']
    : [
        can.merge ? 'merge' : 'pull_request',
        ...(changed ? (['test_on_dev', 'check_production', 'code_review'] as const) : []),
      ];
  const list = (chosen ? named : usual).filter((name) => can[name]);
  const first = about ? undefined : list.find((name) => (chosen ? onward : onward.slice(0, 2)).includes(name));
  return {
    possible,
    chosen,
    unfinished: chosen && !named.length,
    tests: list.includes('test_on_dev'),
    first,
    others: list.filter((name) => name !== first),
    settled: about,
  };
}
