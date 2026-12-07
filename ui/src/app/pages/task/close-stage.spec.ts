import { Run, RunPipeline } from '../../core/api/development.api';
import {
  closeHeading, closeLook, closeRows, closeWaitLine, environmentCases, mergedSentence, withStop,
} from './close-stage';
import {
  HANDED_OFF, MERGED, MERGED_214, PULL_214, TEST_PLAN_REPORT, closePartOf, closing, withStage,
  run,
} from './task.fixtures';

const handed = (p: RunPipeline, more: Partial<Run> = {}) => run({ state: 'handed-off', handoff: HANDED_OFF, pipeline: p, ...more });
const rows = (p: RunPipeline, more: Partial<Run> = {}) => closeRows(handed(p, more), 'Codex');
const keyed = (p: RunPipeline, key: string, more: Partial<Run> = {}) => rows(p, more).find((r) => r.key === key);

/** Close reads pull request #214, still open: `pull` changes what it read. */
const following = (pull = PULL_214, more: object = {}) => closePartOf('merge', {
  outcome: 'waiting', summary: 'Waits for the merge', startedAt: '2026-10-22T12:40:00Z', report: { pulls: [pull], via: 'cli', ...more },
});
/** Merged at 13:10, while CI runs on main: Close follows it until CI passes. */
const CI_AFTER_MERGE = closePartOf('merge', {
  outcome: 'waiting', summary: 'Pull request #214 merged · waits for CI on main', startedAt: '2026-10-22T12:40:00Z',
  report: { pulls: [{ ...MERGED_214, mainCi: 'pending' }], via: 'cli' },
});
const STAGE_CASE = 'A refund on stage reaches the customer after a failure';
const ENV_PASSED = closePartOf('environment', {
  summary: '1 case passed on the test environment', startedAt: '2026-10-22T13:15:00Z', endedAt: '2026-10-22T13:21:00Z',
  report: { cases: [{ case: STAGE_CASE, result: 'passed', evidence: 'The customer got the refund email' }] },
});
const ENV_FAILED = closePartOf('environment', {
  summary: '1 case failed on the test environment', startedAt: '2026-10-22T13:15:00Z', endedAt: '2026-10-22T13:21:00Z',
  report: { cases: [{ case: STAGE_CASE, result: 'failed', evidence: 'The webhook went out once' }] },
});
const ENV_ENDED = closePartOf('environment', {
  outcome: 'ended', summary: 'The billing endpoint refused the call', endedAt: '2026-10-22T13:21:00Z',
  report: { problem: 'The billing endpoint refused the call' },
});
const RULE = 'Run the refund tests against the stage database';
const RETRO_RULE = closePartOf('retro', {
  summary: '1 rule suggested', startedAt: '2026-10-22T13:22:00Z', endedAt: '2026-10-22T13:28:00Z',
  report: { rule: RULE, why: 'The stage case caught a retry the local tests missed' },
});
const RETRO_NONE = closePartOf('retro', {
  summary: 'No rule suggested', endedAt: '2026-10-22T13:28:00Z', report: { why: 'Nothing in this task would change the next one' },
});
const done = (outcome: 'added' | 'skipped' | 'anyway' | 'none', rule?: string, already = false) => ({
  close: { state: 'done' as const, outcome: 'done' as const, endedAt: '2026-10-22T13:30:00Z' },
  main: closePartOf('main', {
    summary: 'Closed', endedAt: '2026-10-22T13:30:00Z', report: { outcome, ...(rule ? { rule } : {}), ...(already ? { already } : {}) },
  }),
});

describe('closeRows', () => {
  it('while the pull request is open, says how CI stands on it and what comes after the merge', () => {
    expect(rows(closing([following()]))).toEqual([
      { key: 'CI', icon: 'circle-check', tone: 'success', text: 'Passed on pull request #214' },
      { key: 'Test environment', icon: null, tone: null, text: 'Starts after the merge: 1 case of the test plan runs there' },
      { key: 'Retrospective', icon: null, tone: null, text: 'After that: what this task adds to the project’s rules' },
      { key: 'Until then', icon: null, tone: null, text: 'The worktree stays, and PAY-311 stays In Review in Jira' },
    ]);
    expect(keyed(closing([following({ ...PULL_214, ci: 'pending' })]), 'CI'))
      .toMatchObject({ icon: 'clock', tone: 'muted', text: 'Running on pull request #214' });
    expect(keyed(closing([following({ ...PULL_214, ci: 'none' })]), 'CI'))
      .toMatchObject({ icon: null, text: 'None ran on pull request #214' });
    expect(keyed(closing([following({ ...PULL_214, ci: 'unknown' })]), 'CI'))
      .toMatchObject({ icon: null, text: 'GateRook couldn’t read it on pull request #214' });
    // Before Close read anything, only what follows; a GitHub task has no status in Jira to keep.
    expect(rows(closing([]), { trackerKind: 'github' }).map((r) => [r.key, r.text])).toEqual([
      ['Test environment', 'Starts after the merge: 1 case of the test plan runs there'],
      ['Retrospective', 'After that: what this task adds to the project’s rules'],
      ['Until then', 'The worktree stays'],
    ]);
  });

  it('says why the last read failed while Close still follows, and leaves it to the alert once it waits for the mark', () => {
    const failing = following(PULL_214, { problem: 'GitHub answered 502', failures: 1 });
    expect(keyed(closing([failing]), 'Last read'))
      .toEqual({ key: 'Last read', icon: 'triangle-alert', tone: 'warning', text: 'GitHub answered 502.' });
    expect(keyed(closing([failing], { waiting: 'merge' }), 'Last read')).toBeUndefined();
  });

  it('once merged, has the pull request, CI on the branch it went into and the test environment that waits for you', () => {
    expect(rows(closing([MERGED], { waiting: 'environment' }))).toEqual([
      { key: 'Pull request', icon: 'circle-check', tone: 'success', text: '#214 merged into', code: 'main', at: '2026-10-22T13:10:00Z' },
      { key: 'CI', icon: 'circle-check', tone: 'success', text: 'Passed on', code: 'main' },
      { key: 'Test environment', icon: null, tone: null, text: '1 case of the test plan waits for your start' },
      { key: 'Retrospective', icon: null, tone: null, text: 'After that: what this task adds to the project’s rules' },
      { key: 'Until then', icon: null, tone: null, text: 'The worktree stays, and PAY-311 stays In Review in Jira' },
    ]);
    // Merged while CI runs on main: Close still follows it, and the test environment waits for CI to pass.
    expect(rows(closing([CI_AFTER_MERGE])).map((r) => [r.key, r.text, r.code])).toEqual([
      ['Pull request', '#214 merged into', 'main'],
      ['CI', 'Running on', 'main'],
      ['Test environment', 'Starts once CI passes on main: 1 case of the test plan runs there', undefined],
      ['Retrospective', 'After that: what this task adds to the project’s rules', undefined],
      ['Until then', 'The worktree stays, and PAY-311 stays In Review in Jira', undefined],
    ]);
    expect(keyed(closing([CI_AFTER_MERGE]), 'CI')).toMatchObject({ icon: 'clock', tone: 'muted' });
    // Still running on main 2 hours after the merge: Close stopped waiting for it, and says so.
    const unfinished = { ...MERGED, report: { pulls: [{ ...MERGED_214, mainCi: 'unfinished' as const }], via: 'cli' } };
    expect(keyed(closing([unfinished], { waiting: 'environment' }), 'CI'))
      .toEqual({ key: 'CI', icon: 'clock', tone: 'warning', text: 'Didn’t finish on', code: 'main', rest: ' within 2 hours' });
    expect(keyed(closing([unfinished], { waiting: 'environment' }), 'Test environment')?.text)
      .toBe('1 case of the test plan waits for your start');
  });

  it('marks a pull request closed without a merge, a merge you marked and one made on this computer', () => {
    const closedPull = closePartOf('merge', {
      outcome: 'ended', report: { pulls: [{ ...PULL_214, state: 'closed' }], via: 'cli', failure: 'Pull request #214 was closed without a merge.' },
    });
    expect(keyed(closing([closedPull], { waiting: 'failed' }), 'Pull request'))
      .toEqual({ key: 'Pull request', icon: 'circle-x', tone: 'danger', text: '#214 was closed without a merge' });

    const marked = closePartOf('merge', { endedAt: '2026-10-22T13:12:00Z', report: { pulls: [], via: 'marked' } });
    expect(rows(closing([marked]))[0])
      .toEqual({ key: 'Merge', icon: 'circle-check', tone: 'success', text: 'Marked merged by you', at: '2026-10-22T13:12:00Z' });

    const local = (merges: { id: string; branch?: string; target: string; folder?: string }[]) =>
      closePartOf('merge', { endedAt: '2026-10-22T13:12:00Z', report: { pulls: [], via: 'local', merges } });
    expect(rows(closing([local([{ id: 'repo_1', target: 'main', folder: '~/code/payments-api' }])]))[0]).toEqual({
      key: 'Merge', icon: 'circle-check', tone: 'success', text: 'Merged on this computer into', code: 'main', at: '2026-10-22T13:12:00Z',
    });
    // A repository without its folder is named by the branch merged, never by GateRook's own id.
    const two = [{ id: 'repo_1', target: 'main', folder: '~/code/payments-api' }, { id: 'repo_2', branch: 'gaterook/pay-311', target: 'develop' }];
    expect(rows(closing([local(two)]))[0]).toMatchObject({
      text: 'Merged on this computer into 2 branches', lines: ['~/code/payments-api into main', 'gaterook/pay-311 into develop'],
    });
  });

  it('has a row for each of several pull requests, by its folder, with CI under it', () => {
    const web = { ...PULL_214, id: 'repo_2', folder: '~/code/web', number: 88, url: 'https://github.com/acme/web/pull/88', ci: 'pending' as const };
    const two = closing([closePartOf('merge', { outcome: 'waiting', report: { pulls: [MERGED_214, web], via: 'cli' } })]);
    expect(rows(two).slice(0, 2)).toEqual([
      {
        key: '~/code/payments-api', icon: 'circle-check', tone: 'success', text: '#214 merged into', code: 'main',
        at: '2026-10-22T13:10:00Z', lines: ['CI: Passed on main'],
      },
      { key: '~/code/web', icon: 'git-pull-request', tone: 'muted', text: '#88 is open', lines: ['CI: Running on #88'] },
    ]);
  });

  it('says what happens on the test environment: under way, passed, failed with what showed it, or didn’t finish', () => {
    const working = closePartOf('environment', { outcome: 'working', startedAt: '2026-10-22T13:15:00Z' });
    expect(keyed(closing([MERGED, working]), 'Test environment')).toEqual({
      key: 'Test environment', icon: 'loader-circle', tone: 'brand', text: 'Codex is checking 1 case', sep: ' · started ',
      at: '2026-10-22T13:15:00Z',
    });
    expect(keyed(closing([MERGED, ENV_PASSED]), 'Test environment')).toEqual({
      key: 'Test environment', icon: 'circle-check', tone: 'success', text: '1 case passed on the test environment',
      at: '2026-10-22T13:21:00Z',
    });
    expect(keyed(closing([MERGED, ENV_FAILED], { waiting: 'failed' }), 'Test environment')).toEqual({
      key: 'Test environment', icon: 'circle-x', tone: 'danger', text: '1 case failed on the test environment',
      at: '2026-10-22T13:21:00Z', lines: [`${STAGE_CASE}: The webhook went out once.`],
    });
    // A case written as a sentence keeps one stop before what shows it, not ".:".
    const sentence = closePartOf('environment', {
      summary: '1 case failed on the test environment', startedAt: '2026-10-22T13:15:00Z', endedAt: '2026-10-22T13:21:00Z',
      report: { cases: [{ case: 'Re-run npm test on the merged branch.', result: 'failed', evidence: 'No merge found' }] },
    });
    expect(keyed(closing([MERGED, sentence], { waiting: 'failed' }), 'Test environment')?.lines)
      .toEqual(['Re-run npm test on the merged branch: No merge found.']);
    expect(keyed(closing([MERGED, ENV_ENDED], { waiting: 'environment' }), 'Test environment')).toEqual({
      key: 'Test environment', icon: 'triangle-alert', tone: 'warning', text: 'The billing endpoint refused the call.',
      at: '2026-10-22T13:21:00Z',
    });
  });

  it('says when nothing runs on the test environment: Test plan off, no case needs it, or the task closed first', () => {
    const off = withStage(closing([]), 'test-plan', { state: 'skipped', report: null });
    expect(keyed(off, 'Test environment')?.text).toBe('Nothing runs there: Test plan is off for this run');
    const local = { cases: TEST_PLAN_REPORT.cases.filter((c) => c.where === 'local') };
    expect(keyed(withStage(closing([]), 'test-plan', { report: local }), 'Test environment')?.text)
      .toBe('Nothing runs there: no case of the test plan needs it');
    const staged = { cases: TEST_PLAN_REPORT.cases.map((c) => ({ ...c, where: 'test-environment' as const })) };
    expect(keyed(withStage(closing([MERGED], { waiting: 'environment' }), 'test-plan', { report: staged }), 'Test environment')?.text)
      .toBe('3 cases of the test plan wait for your start');
    const anyway = done('anyway');
    expect(keyed(closing([MERGED, anyway.main], {}, anyway.close), 'Test environment')?.text).toBe('Not run');
  });

  it('says what the retrospective suggests, and what closes the task while the rule waits for you', () => {
    const rule = closing([MERGED, ENV_PASSED, RETRO_RULE], { waiting: 'rule' });
    expect(rows(rule).slice(-2)).toEqual([
      { key: 'Retrospective', icon: 'lightbulb', tone: 'brand', text: '1 rule suggested', sep: ' at ', at: '2026-10-22T13:28:00Z', rest: ', waits for you' },
      { key: 'Closes', icon: null, tone: null, text: 'When you add or skip the rule. Its status in Jira stays yours to move.' },
    ]);
    expect(keyed(rule, 'Closes', { trackerKind: 'github' })?.text).toBe('When you add or skip the rule.');
    expect(keyed(closing([MERGED, ENV_PASSED, closePartOf('retro', { outcome: 'working', startedAt: '2026-10-22T13:22:00Z' })]), 'Retrospective'))
      .toEqual({ key: 'Retrospective', icon: 'loader-circle', tone: 'brand', text: 'Codex is looking back at the task', sep: ' · started ', at: '2026-10-22T13:22:00Z' });
    expect(keyed(closing([MERGED, ENV_PASSED, RETRO_NONE]), 'Retrospective')).toEqual({
      key: 'Retrospective', icon: 'circle-check', tone: 'success', text: 'No rule suggested', at: '2026-10-22T13:28:00Z',
      lines: ['Nothing in this task would change the next one.'],
    });
    const ended = closePartOf('retro', { outcome: 'ended', endedAt: '2026-10-22T13:28:00Z', report: null });
    expect(keyed(closing([MERGED, ENV_PASSED, ended], { waiting: 'retro' }), 'Retrospective'))
      .toMatchObject({ icon: 'triangle-alert', tone: 'warning', text: 'Ended without a report' });
  });

  it('once closed, says what happened to the rule and that the worktree stays until you discard the run', () => {
    const added = done('added', RULE);
    const closed = closing([MERGED, ENV_PASSED, RETRO_RULE, added.main], {}, added.close);
    expect(rows(closed).slice(-2)).toEqual([
      { key: 'Retrospective', icon: 'circle-check', tone: 'success', text: `Added to the project’s rules: “${RULE}.”` },
      { key: 'Worktree', icon: null, tone: null, text: 'Stays until you discard the run' },
    ]);
    // Added when the project had it already: nothing was added, and the card says so.
    const kept = done('added', RULE, true);
    expect(keyed(closing([MERGED, ENV_PASSED, RETRO_RULE, kept.main], {}, kept.close), 'Retrospective'))
      .toEqual({ key: 'Retrospective', icon: 'circle-check', tone: 'success', text: `The project had its rule already: “${RULE}.”` });
    const skipped = done('skipped', RULE);
    expect(keyed(closing([MERGED, ENV_PASSED, RETRO_RULE, skipped.main], {}, skipped.close), 'Retrospective'))
      .toEqual({ key: 'Retrospective', icon: null, tone: null, text: `You skipped its rule: “${RULE}.”` });
    const anyway = done('anyway');
    expect(keyed(closing([MERGED, ENV_FAILED, anyway.main], {}, anyway.close), 'Retrospective')?.text)
      .toBe('Not run: you closed the task after the failure');
  });
});

describe('closeHeading', () => {
  const heading = (p: RunPipeline, more: Partial<Run> = {}) => closeHeading(handed(p, more), 'Codex');

  it('while it follows the merge, names what it waits for', () => {
    expect(heading(closing([following()]))).toEqual({ text: 'Waits for pull request #214 to be merged', at: null, after: '' });
    expect(heading(closing([]), { handoff: { ...HANDED_OFF, pullRequestUrl: null, repositories: [] } }).text)
      .toBe('Waits for the pull request to be opened and merged');
    expect(heading(closing([], { waiting: 'merge' })).text).toBe('GateRook can’t read the pull request · waits for you');
    expect(heading(closing([], { waiting: 'failed' })).text).toBe('Close failed · waits for your decision');
    // Merged already, it waits for CI on the branch it went into, not for the merge.
    expect(heading(closing([CI_AFTER_MERGE]))).toEqual({ text: 'Merged', at: '2026-10-22T13:10:00Z', after: ' · waits for CI on main' });
  });

  it('once merged, has when, and after it whose step is next', () => {
    const merged = (parts: Parameters<typeof closing>[0], waiting: RunPipeline['waiting'] = null) =>
      heading(closing(parts, { waiting }));
    expect(merged([MERGED], 'environment')).toEqual({ text: 'Merged', at: '2026-10-22T13:10:00Z', after: ' · the next step is yours' });
    expect(merged([MERGED, ENV_ENDED], 'environment').after).toBe(' · the check on the test environment didn’t finish');
    expect(merged([MERGED, closePartOf('environment', { outcome: 'working' })]).after).toBe(' · Codex is checking it on the test environment');
    expect(merged([MERGED, ENV_PASSED, closePartOf('retro', { outcome: 'working' })]).after).toBe(' · Codex is looking back at the task');
    expect(merged([MERGED, ENV_PASSED, RETRO_RULE], 'rule').after).toBe(' · the last step is yours');
    expect(merged([MERGED, ENV_PASSED, closePartOf('retro', { outcome: 'ended' })], 'retro').after).toBe(' · the retrospective didn’t finish');
    // A merge you marked counts from when you marked it.
    expect(merged([closePartOf('merge', { endedAt: '2026-10-22T13:12:00Z', report: { pulls: [], via: 'marked' } })]).at)
      .toBe('2026-10-22T13:12:00Z');
  });

  it('once closed, has when and how', () => {
    const closed = (outcome: Parameters<typeof done>[0], rule?: string, already = false) => {
      const d = done(outcome, rule, already);
      return heading(closing([MERGED, d.main], {}, d.close));
    };
    expect(closed('added', RULE)).toEqual({ text: 'Closed', at: '2026-10-22T13:30:00Z', after: ' · 1 rule added to the project' });
    expect(closed('added', RULE, true).after).toBe(' · the project already had the rule');
    expect(closed('skipped', RULE).after).toBe(' · the rule was skipped');
    expect(closed('anyway')).toEqual({ text: 'Closed by you', at: '2026-10-22T13:30:00Z', after: ' · after a failure' });
    expect(closed('none').after).toBe('');
  });
});

describe('closeLook', () => {
  const look = (p: RunPipeline) => closeLook({ handoff: HANDED_OFF }, p);

  it('while it follows the merge, says how CI stands and that the merge is next, without asking you', () => {
    expect(look(closing([following()]))).toEqual({ tone: '', icon: 'clock', sr: ', waiting', meta: 'CI passed · waits for the merge' });
    expect(look(closing([following({ ...PULL_214, ci: 'pending' })])).meta).toBe('CI running · waits for the merge');
    expect(look(closing([])).meta).toBe('Waits for the merge');
    expect(look(closing([CI_AFTER_MERGE])).meta).toBe('Pull request #214 merged · waits for CI on main');
    expect(closeLook({ handoff: null }, closing([])).meta).toBe('Waits for the pull request to be opened');
  });

  it('marks each decision Close waits for in the tone of its alert', () => {
    const failed = withStage(closing([MERGED, ENV_FAILED], { waiting: 'failed' }), 'close', { summary: '1 case failed on the test environment' });
    expect(look(failed)).toEqual({
      tone: 'warning', icon: 'triangle-alert', sr: ', failed: waits for your decision', meta: '1 case failed on the test environment · waits for you',
    });
    expect(look(closing([following()], { waiting: 'merge' })))
      .toEqual({ tone: 'info', icon: 'git-merge', sr: ', waits for you to mark the merge', meta: 'Can’t read the pull request · waits for you' });
    expect(look(closing([MERGED], { waiting: 'environment' }))).toEqual({
      tone: 'info', icon: 'flask-conical', sr: ', merged: the test environment waits for you', meta: 'Pull request #214 merged · waits for you',
    });
    expect(look(closing([MERGED, ENV_ENDED], { waiting: 'environment' })))
      .toMatchObject({ tone: 'warning', icon: 'triangle-alert', meta: 'Test environment check didn’t finish · waits for you' });
    expect(look(closing([MERGED, ENV_PASSED, RETRO_RULE], { waiting: 'rule' })))
      .toEqual({ tone: 'brand', icon: 'lightbulb', sr: ', a rule waits for you', meta: '1 rule suggested · waits for you' });
    expect(look(closing([MERGED, ENV_PASSED, closePartOf('retro', { outcome: 'ended' })], { waiting: 'retro' })))
      .toMatchObject({ tone: 'warning', meta: 'Retrospective didn’t finish · waits for you' });
  });

  it('says what the agent does after the merge', () => {
    expect(look(closing([MERGED, closePartOf('environment', { outcome: 'working' })])))
      .toEqual({ tone: 'brand', icon: 'loader-circle', sr: ', in progress', meta: 'Checking on the test environment' });
    expect(look(closing([MERGED, ENV_PASSED, closePartOf('retro', { outcome: 'working' })])).meta).toBe('Looking back at the task');
  });
});

describe('closeWaitLine', () => {
  it('says why Close waits, or the choice its alert offers, under the badge that names the wait', () => {
    const failed = withStage(closing([], { waiting: 'failed' }), 'close', { summary: 'Pull request #214 was closed without a merge.' });
    expect(closeWaitLine(failed, 'failed')).toBe('Pull request #214 was closed without a merge');
    // The list has no part of Close: the choice, which the alert explains.
    expect(closeWaitLine(closing([]), 'failed')).toBe('Send it back to Implementation, or close it as it is');
    expect(closeWaitLine(closing([]), 'merge')).toBe('GateRook can’t read the pull request');
    expect(closeWaitLine(closing([]), 'environment')).toBe('Merged · the check on the test environment waits for your start');
    expect(closeWaitLine(closing([]), 'rule')).toBe('Add it to the project’s rules, or skip it');
    expect(closeWaitLine(closing([]), 'retro')).toBe('Try it again, or close the task without a rule');
  });
});

describe('Close helpers', () => {
  it('says what is merged: a pull request, several, or the work you marked or merged here', () => {
    expect(mergedSentence({ pulls: [MERGED_214], via: 'cli' })).toBe('Pull request #214 is merged');
    expect(mergedSentence({ pulls: [MERGED_214, { ...MERGED_214, id: 'repo_2', number: 88 }], via: 'cli' })).toBe('2 pull requests are merged');
    expect(mergedSentence({ pulls: [], via: 'marked' })).toBe('The work is merged');
    expect(mergedSentence(null)).toBe('The work is merged');
  });

  it('counts the test plan’s cases on the test environment, none when it is off', () => {
    expect(environmentCases(closing([]))).toBe(1);
    expect(environmentCases(withStage(closing([]), 'test-plan', { state: 'skipped' }))).toBeNull();
    expect(environmentCases(withStage(closing([]), 'test-plan', { report: null }))).toBe(0);
  });

  it('ends a sentence with its stop once', () => {
    expect(withStop('Refunds round down')).toBe('Refunds round down.');
    expect(withStop('Refunds round down? ')).toBe('Refunds round down?');
    expect(withStop('“Refunds round down.”')).toBe('“Refunds round down.”');
    expect(withStop(' ')).toBe('');
  });
});
