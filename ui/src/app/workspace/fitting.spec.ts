import { describe, expect, it } from 'vitest';
import { fitting, unpushed } from './fitting';
import type { Fitting, Run } from './model';
import type { NextStep, Stage } from './next-step';
import type { Pull } from './run-reviews';
import type { RepoChanges } from './run-view';
import type { TestNow } from './test-state';

const api = {
  ...{ id: 'api', name: 'api', base: 'main', branch: 'update/r1', head: '0f3c9d2', github: true },
  files: [{ path: 'api.ts', added: 2, removed: 1, binary: false, lines: [] }],
} as unknown as RepoChanges;
const landed = { ...api, merged: true, done: true, unpushed: true } as RepoChanges;
const idle = (environment: TestNow['environment']): TestNow => ({ environment, state: 'idle' });
interface Now {
  readonly fits?: readonly Fitting[];
  readonly stage?: Stage;
  readonly repos?: readonly RepoChanges[];
  readonly merges?: readonly RepoChanges[];
  readonly test?: TestNow;
  readonly pull?: Partial<Pull>;
  readonly lacks?: boolean;
  readonly standing?: Run['standing'];
}
const at = ({ fits, stage = 'create', repos = [api], merges = [api], test = idle('Dev'), pull, lacks = false, standing }: Now) =>
  fitting({ id: 'r1', fits, standing } as Run, { stage, merges, note: '', back: [], into: [] } as NextStep, test, {
    repos: () => repos,
    lacks: () => lacks,
    pull: () => pull as Pull | undefined,
  });

describe('What to do with finished work', () => {
  it('goes by the rules of GateRook while the agent says nothing', () => {
    const { chosen, first, others, possible, tests } = at({});
    expect([chosen, first, tests]).toEqual([false, 'merge', true]);
    expect(others).toEqual(['test_on_dev', 'code_review']);
    expect(possible).toEqual(['merge', 'pull_request', 'test_on_dev', 'code_review']);
    // No local branch can take it, so GitHub is the way on.
    expect(at({ merges: [] })).toMatchObject({ first: 'pull_request', others: ['test_on_dev', 'code_review'] });
    // Direct edits are where they belong already.
    expect(at({ stage: 'none', merges: [] })).toMatchObject({ first: undefined, others: ['test_on_dev', 'code_review'] });
    // Without a change nothing is proposed, although a test would be possible.
    expect(at({ stage: 'none', repos: [], merges: [] })).toMatchObject({ others: [], possible: ['test_on_dev'] });
  });

  it('goes by the word of the agent, which knows what was asked for and what is done', () => {
    // The person has asked for a test on Dev, and the agent has done it.
    expect(at({ fits: ['merge', 'pull_request'] })).toMatchObject({ chosen: true, tests: false, first: 'merge', others: ['pull_request'] });
    expect(at({ fits: ['pull_request', 'code_review'] })).toMatchObject({ first: 'pull_request', others: ['code_review'] });
    expect(at({ fits: ['test_on_dev', 'merge'] })).toMatchObject({ tests: true, first: 'test_on_dev', others: ['merge'] });
    // A review only drafts a request, so it takes the main button from nobody.
    expect(at({ fits: ['code_review', 'merge'] })).toMatchObject({ first: 'merge', others: ['code_review'] });
    expect(at({ fits: ['code_review'] })).toMatchObject({ chosen: true, unfinished: false, first: undefined, others: ['code_review'] });
  });

  it('shows nothing that is not possible, whatever the agent names', () => {
    // GitHub is not connected, and nothing is merged that could be pushed or released.
    const { others, first } = at({ stage: 'local', fits: ['pull_request', 'push', 'merge'] });
    expect([first, others]).toEqual(['merge', []]);
    // Nothing of it is possible any more, so the rules of GateRook apply again.
    const tested: TestNow = { environment: 'Dev', state: 'passed' };
    expect(at({ fits: ['test_on_dev'], test: tested })).toMatchObject({ chosen: false, first: 'merge', others: ['code_review'] });
    // The test has begun, so its card has all there is to do with it.
    expect(at({ test: { environment: 'Dev', state: 'running' } }).possible).not.toContain('test_on_dev');
  });

  it('knows work that is not finished from an agent that says nothing', () => {
    expect(at({ fits: [] })).toMatchObject({ chosen: true, unfinished: true, first: undefined, others: [], tests: false });
    expect(at({ fits: [] }).possible).toEqual(['merge', 'pull_request', 'test_on_dev', 'code_review']);
    expect(at({ fits: ['push'] })).toMatchObject({ chosen: false, unfinished: false, first: 'merge' });
  });

  it.each<Stage>(['away', 'reading', 'merge', 'update', 'view', 'several'])(
    'leaves the main button to a pull request or a missing repository: %s',
    (stage) => {
      expect(at({ stage })).toMatchObject({ settled: true, first: undefined, others: ['test_on_dev', 'code_review'] });
      // To merge means the pull request here. The agent has tested the work, so nothing asks for a test.
      expect(at({ stage, fits: ['merge'] })).toMatchObject({ settled: true, chosen: true, first: undefined, others: [], tests: false });
      expect(at({ stage }).possible).toEqual(['test_on_dev', 'code_review']);
    },
  );

  it('goes on after the merge with what is left', () => {
    const over = { stage: 'merged', repos: [landed], merges: [], test: undefined } as const;
    // The ticket has the main button then.
    expect(at({ ...over, lacks: true })).toMatchObject({ first: undefined, others: ['push'], possible: ['pull_request', 'push'] });
    // An open pull request takes the work to GitHub.
    expect(at({ ...over, pull: { state: 'open' } }).possible).toEqual([]);
    expect(at({ ...over, lacks: true, fits: ['pull_request', 'push'] })).toMatchObject({ first: 'pull_request', others: ['push'] });
    // Nobody tests on Dev what a branch has, also while the core has not ended the run yet.
    expect(at({ ...over, test: idle('Dev') }).possible).toEqual(['push']);
    const released = { ...over, repos: [], test: idle('Production') };
    expect(at(released)).toMatchObject({ first: undefined, others: ['check_production'] });
    expect(at({ ...released, fits: ['check_production'] })).toMatchObject({ first: 'check_production', others: [] });
  });

  it('knows the branches here that GitHub lacks', () => {
    const run = (standing?: Partial<NonNullable<Run['standing']>>) => ({ id: 'r1', standing }) as Run;
    expect(unpushed(run(), [landed, { ...landed, id: 'web', into: 'develop' }, { ...landed, id: 'old' }, api])).toEqual(['main', 'develop']);
    // The branch of the run has moved on with the merge, so no changes are left to go by.
    expect(unpushed(run({ unpushed: true, into: ['main'] }), [])).toEqual(['main']);
    expect(unpushed(run({ into: ['main'] }), [])).toEqual([]);
  });
});
