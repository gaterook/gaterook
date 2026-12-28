import { linkedSignal, type Signal } from '@angular/core';
import type { Check, Environment, Run, Tested, Thread } from './model';
import type { RunReviews } from './run-reviews';

/** What has to be true when no ticket says it. Production is only read, so its list is always this one. */
const general: Readonly<Record<Exclude<Environment, 'Branch'>, readonly string[]>> = {
  Dev: [
    'The changed behavior works as expected',
    'Edge cases work without duplicate effects or regressions',
  ],
  Production: [
    'Existing records show the expected outcome',
    'Errors and duplicate events stay at the level before the release',
  ],
};
/** The core takes one check less than forty from the page and adds the first one. */
const MOST = 39;
/** All that the agent checks in a test that starts now. The core sets the first line by the same rule. */
export function checksOf(
  run: Run,
  environment: Environment,
  criteria: readonly string[] | undefined,
  reviews: Pick<RunReviews, 'repos'>,
): readonly string[] {
  if (environment === 'Production') return ['The release contains the merged commits', ...general.Production];
  const loose = reviews.repos(run).some((r) => r.dirty) || run.checkouts?.some((c) => !c.base);
  const asked = (criteria ?? [])
    .map((text) => text.replace(/\.$/, ''))
    .filter(Boolean)
    .slice(0, MOST);
  return [`Dev runs the reviewed ${loose ? 'changes' : 'commits'}`, ...(asked.length ? asked : general.Dev)];
}

interface Words {
  readonly title: string;
  readonly name: string;
  readonly noun: string;
  readonly icon: string;
  readonly tone: string;
  /** How the agent goes about it. */
  readonly plan: string;
  readonly busy: string;
  readonly blocked: string;
}
/** The words for a test, which is a check on Production because it only reads there. */
export const environments: Readonly<Record<Environment, Words>> = {
  Branch: {
    title: 'Test the changes',
    name: 'Test',
    noun: 'test',
    icon: 'flask-conical',
    tone: 'dev',
    plan: 'where the work is',
    busy: 'is testing the changes',
    blocked: 'Couldn’t test the changes',
  },
  Dev: {
    title: 'Test on Dev',
    name: 'Dev test',
    noun: 'test',
    icon: 'flask-conical',
    tone: 'dev',
    plan: 'with test data',
    busy: 'is testing on Dev',
    blocked: 'Couldn’t test on Dev',
  },
  Production: {
    title: 'Verify on Production',
    name: 'Production check',
    noun: 'check',
    icon: 'activity',
    tone: 'prod',
    plan: 'without changing anything',
    busy: 'is checking Production',
    blocked: 'Couldn’t check Production',
  },
};

/** After a look around another agent checks what was found, in place of changes. */
const findings: Words = {
  ...environments.Branch,
  title: 'Check the findings',
  name: 'Check',
  noun: 'check',
  busy: 'is checking the findings',
  blocked: 'Couldn’t check the findings',
};
export const looksAround = ({ kind }: Pick<Run, 'kind'>) => kind === 'round';
export const wordsFor = (run: Pick<Run, 'kind'>, environment: Environment) => (looksAround(run) ? findings : environments[environment]);

/** How a test ended, for a notice. */
export function testEnd({ environment, state }: Pick<Tested, 'environment' | 'state'>) {
  const { name, blocked } = environments[environment];
  return state === 'blocked' ? blocked : `${name} ${state}`;
}

/** The request that repairs what a check of Production has found. */
export function repairOf(found: readonly Check[]) {
  const lines = found.map(({ title, finding }) => `- ${title}: ${finding}`);
  return lines.length > 1
    ? ['Fix the problems from the Production check:', ...lines].join('\n')
    : 'Fix the problem from the Production check: ' + found[0]?.finding;
}

export type TestState = Tested['state'] | 'idle' | 'fixing' | 'outdated';
/** A test that has begun, about the work as it is. The conversation shows it. */
export type Shown = Exclude<TestState, 'idle' | 'outdated'>;
export const begun = ({ state }: TestNow) => state !== 'idle' && state !== 'outdated';
/** The test that the work of a run can have now, with its last result. */
export interface TestNow {
  readonly environment: Environment;
  readonly state: TestState;
  readonly last?: Tested;
  /** The changes cannot be read, so nobody can tell whether the last result still counts. */
  readonly unread?: boolean;
}

/**
 * Work is tested on Dev before its merge and checked on Production after it. A test in progress,
 * or its fix, stays in front until it ends. Merged work that has not left this computer has no test,
 * because Production cannot have it. There is no answer while the conversation or the changes are being
 * read again: a result counts only for the work that it was about.
 */
export function testOf(
  run: Run,
  thread: Thread | undefined,
  reviews: Pick<RunReviews, 'covers' | 'failure'>,
): TestNow | null | undefined {
  if (thread?.run.revision !== run.revision) return undefined;
  const tests = thread.tests ?? {};
  const working = Object.values(tests).find((t) => t.state === 'running' || t.fixing);
  if (working) {
    const { environment, fixing } = working;
    return { environment, state: fixing ? 'fixing' : 'running', last: working };
  }
  const environment = run.status === 'Merged' ? 'Production' : latest(tests);
  const last = tests[environment];
  if (!last) return environment === 'Production' && run.standing?.unpushed ? null : { environment, state: 'idle' };
  const covers = reviews.covers(run, environment);
  const result: TestNow = { environment, state: last.state, last };
  if (covers) return result;
  if (covers === false) return { ...result, state: 'outdated' };
  if (!reviews.failure(run)) return undefined;
  // Merged work stays as it is, also when its folder is gone by now.
  return environment === 'Production' ? result : { ...result, state: 'outdated', unread: true };
}

/** Work can be tested on its branch and on Dev. The later result counts. */
function latest({ Branch, Dev }: NonNullable<Thread['tests']>): 'Branch' | 'Dev' {
  return Branch && (Branch.ended ?? '') > (Dev?.ended ?? '') ? 'Branch' : 'Dev';
}

/** The same for a page. While something is being read again the test stays as it was, and a new page waits for it. */
export function testSignal(
  run: Signal<Run>,
  thread: Signal<Thread | undefined>,
  reviews: Pick<RunReviews, 'covers' | 'failure'>,
) {
  return linkedSignal<{ run: string; now?: TestNow | null }, TestNow | undefined>({
    source: () => ({ run: run().id, now: testOf(run(), thread(), reviews) }),
    computation: ({ run, now }, before) => {
      if (now !== undefined) return now ?? undefined;
      return before?.source.run === run ? before.value : undefined;
    },
  });
}
