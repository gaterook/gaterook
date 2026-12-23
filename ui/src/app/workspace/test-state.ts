import type { Environment, Run, Tested, Thread } from './model';
import type { RunReviews } from './run-reviews';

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

/** How a test ended, for a notice. */
export function testEnd({ environment, state }: Pick<Tested, 'environment' | 'state'>) {
  const { name, blocked } = environments[environment];
  return state === 'blocked' ? blocked : `${name} ${state}`;
}

export type TestState = Tested['state'] | 'idle' | 'fixing' | 'outdated';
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
 * or its fix, stays in front until it ends. There is no answer while the conversation or the changes
 * are being read again: a result counts only for the work that it was about.
 */
export function testOf(
  run: Run,
  thread: Thread | undefined,
  reviews: Pick<RunReviews, 'covers' | 'failure'>,
): TestNow | undefined {
  if (thread?.run.revision !== run.revision) return undefined;
  const tests = thread.tests ?? {};
  const working = Object.values(tests).find((t) => t.state === 'running' || t.fixing);
  if (working) {
    const { environment, fixing } = working;
    return { environment, state: fixing ? 'fixing' : 'running', last: working };
  }
  const environment = run.status === 'Merged' ? 'Production' : 'Dev';
  const last = tests[environment];
  if (!last) return { environment, state: 'idle' };
  const covers = reviews.covers(run, environment);
  const result: TestNow = { environment, state: last.state, last };
  if (covers) return result;
  if (covers === false) return { ...result, state: 'outdated' };
  if (!reviews.failure(run)) return undefined;
  // Merged work stays as it is, also when its folder is gone by now.
  return environment === 'Production' ? result : { ...result, state: 'outdated', unread: true };
}
