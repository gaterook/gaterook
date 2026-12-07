import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Run, RunPipeline, RunStage, RunStageId, RunStagePart } from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import {
  GwRunStages,
  STAGES,
  phaseRows,
  skippedLine,
  stageBoxes,
  stageRows,
  stagesCount,
  stagesSaved,
} from './run-stages';
import {
  BRIEF_REPORT, COMPARE_ONLY, HANDED_OFF, LEFT_OUT, MERGED, PLAN_REPORT, REVIEW_REPORT, afterWork, checks, closePartOf,
  closing, handedOff, limitedReview, mergedLocally, pipeline, run, waitingApproval, withStage,
} from './task.fixtures';

const ORDER = STAGES.map((s) => s.id);

const row = (rows: ReturnType<typeof stageRows>, id: RunStageId) => rows.find((r) => r.id === id)!;

describe('stageRows', () => {
  it('names the nine stages before the start, none of them started, and marks the ones turned off', () => {
    const rows = stageRows(null, ['plan-review']);
    expect(rows.map((r) => r.label)).toEqual([
      'Brief', 'Plan', 'Plan review', 'Test plan', 'Implementation', 'Checks', 'Findings', 'Hand off', 'Close',
    ]);
    expect(row(rows, 'brief')).toMatchObject({ state: 'pending', tone: '', icon: null, sr: ', not started', meta: null });
    expect(row(rows, 'plan-review')).toMatchObject({
      state: 'skipped', icon: 'skip-forward', sr: ', skipped', meta: 'Skipped by you',
    });
    // Before the start every stage can change but the work itself and the person's decision to hand it off.
    expect(rows.filter((r) => !r.changeable).map((r) => r.id)).toEqual(['implementation', 'hand-off']);
  });

  it('says what the agent does on the stage it is on, and marks the ones before it done', () => {
    const rows = stageRows(pipeline('brief'), [], run({ state: 'working' }), 'Claude Code');
    expect(row(rows, 'brief')).toMatchObject({
      state: 'current', tone: 'brand', icon: 'loader-circle', sr: ', in progress', meta: 'Claude Code is writing it',
    });
    expect(row(rows, 'plan')).toMatchObject({ state: 'pending', icon: null });

    const later = stageRows(pipeline('checks'), [], run({ state: 'working' }), 'Codex');
    expect(row(later, 'brief')).toMatchObject({ state: 'done', tone: 'success', icon: 'check', sr: ', done' });
    expect(row(later, 'test-plan').state).toBe('done');
    expect(row(later, 'checks').meta).toBe('Three checks at the same time');
  });

  it('marks an explicitly skipped review and links it only when an earlier round has a report', () => {
    const p = withStage(pipeline('implementation'), 'plan-review', { outcome: 'skipped', report: null });
    const review = (p: RunPipeline) => row(stageRows(p, []), 'plan-review');
    expect(review(p)).toMatchObject({ state: 'done', tone: '', icon: 'skip-forward', sr: ', review skipped', meta: 'Skipped by you', link: false });
    const history = withStage(p, 'plan-review', {
      parts: [{ round: 1, part: 'main', outcome: 'done', report: REVIEW_REPORT }],
    });
    expect(review(history).link).toBe(true);
  });

  it('says why the stage waits for the person: a question, calls in Approvals, a message', () => {
    const question = stageRows(pipeline('plan'), [], run({ state: 'working', waiting: 'question' }), 'Claude Code');
    expect(row(question, 'plan')).toMatchObject({
      tone: 'warning', icon: 'message-circle-question', sr: ', waits for your answer', meta: 'Asked you a question',
    });

    // On Implementation the step comes first, as in the kit.
    const calls = stageRows(
      pipeline('implementation'), [],
      run({ state: 'working', approvals: 2, plan: { done: 2, total: 4, current: 'Choose the retry limit' } }),
      'Claude Code',
    );
    expect(row(calls, 'implementation')).toMatchObject({
      tone: 'warning', icon: 'hourglass', sr: ', waits for your approval',
      meta: 'Step 3 of 4 · 2 calls wait for your approval',
    });

    const message = stageRows(pipeline('brief'), [], run({ state: 'idle' }), 'Claude Code');
    expect(row(message, 'brief')).toMatchObject({ tone: '', icon: 'clock', meta: 'Waits for your message' });
  });

  it('keeps the main session’s question off the test plan, which a session of its own writes', () => {
    const rows = stageRows(pipeline('implementation'), [], run({ state: 'working', waiting: 'question' }), 'Codex');
    expect(row(rows, 'implementation').tone).toBe('warning');
    expect(row(rows, 'test-plan')).toMatchObject({ tone: 'brand', meta: 'Alongside the work' });
  });

  it('says how the run stands when it isn’t working: stopped, failed, ready to hand off', () => {
    const plan = { done: 1, total: 4, current: 'Write the job' };
    expect(row(stageRows(pipeline('implementation'), [], run({ state: 'stopped', plan }), 'Codex'), 'implementation'))
      .toMatchObject({ icon: 'circle-stop', sr: ', stopped', meta: 'Stopped by you at step 2 of 4' });
    expect(row(stageRows(pipeline('plan'), [], run({ state: 'failed' }), 'Codex'), 'plan'))
      .toMatchObject({ tone: 'danger', icon: 'x', meta: 'Codex stopped with an error' });
    expect(row(stageRows(pipeline('hand-off'), [], run({ state: 'ready' }), 'Codex'), 'hand-off')).toMatchObject({
      tone: 'success', icon: 'git-pull-request', sr: ', ready for your review', meta: 'Ready for your review',
    });
    // A hand-off that stopped part way waits for the person to finish it.
    const partial = run({ state: 'idle', handoff: { ...HANDED_OFF, partial: true } });
    expect(row(stageRows(pipeline('hand-off'), [], partial, 'Codex'), 'hand-off')).toMatchObject({
      tone: 'warning', icon: 'triangle-alert', sr: ', hand-off incomplete', meta: 'Hand-off incomplete · waits for you',
    });
    // The agent's turn the person asked to open the pull request is the hand-off under way, not a report it owes.
    expect(row(stageRows(pipeline('hand-off'), [], run({ state: 'working' }), 'Codex'), 'hand-off'))
      .toMatchObject({ tone: 'brand', meta: 'Codex is handing off the work' });
    // After that turn, GateRook looks for the agent's pull request: the row says whose turn it is.
    expect(row(stageRows(pipeline('hand-off', [], { waiting: 'publish' }), [], run({ state: 'idle' }), 'Codex'), 'hand-off'))
      .toMatchObject({ tone: '', icon: 'clock', sr: ', waits for the agent’s pull request', meta: 'Waits for Codex’s pull request' });
    // Changed outside GateRook, the run can't go on.
    expect(row(stageRows(pipeline('implementation'), [], run({ state: 'changed' }), 'Codex'), 'implementation'))
      .toMatchObject({ tone: 'danger', icon: 'triangle-alert', sr: ', changed outside GateRook', meta: 'Changed outside GateRook' });
  });

  it('after the hand-off, says what Hand off did and what Close waits for', () => {
    const rows = (done: typeof HANDED_OFF, handoff: typeof HANDED_OFF | null = done) =>
      stageRows(handedOff(done), [], run({ state: 'handed-off', handoff }), 'Codex');
    const opened = rows(HANDED_OFF);
    expect(row(opened, 'hand-off')).toMatchObject({
      state: 'done', tone: 'success', icon: 'check', sr: ', done: open its result', meta: 'By you · pull request #214',
      link: true, at: '2026-10-22T12:40:00Z',
    });
    expect(row(opened, 'close')).toMatchObject({
      state: 'current', tone: '', icon: 'clock', sr: ', waiting', meta: 'Waits for the merge', at: null,
    });
    // Without the run's record, the stage's own report says it.
    expect(row(rows(HANDED_OFF, null), 'hand-off').meta).toBe('By you · pull request #214');
    const repo = (id: string, n: number) => ({
      id, folderDisplay: `~/code/${id}`, branch: 'gaterook/pay-311', commitSha: 'def4567', compareUrl: null, via: 'gh',
      pushed: true, pullRequestUrl: `https://github.com/acme/${id}/pull/${n}`,
    });
    const two = { ...HANDED_OFF, repositories: [repo('payments-api', 214), repo('web', 88)] };
    expect(row(rows(two), 'hand-off').meta).toBe('By you · 2 pull requests');

    // With only the compare page to open it from, Close waits for the pull request first.
    expect(row(rows(COMPARE_ONLY), 'hand-off').meta).toBe('Pushed by you · no pull request yet');
    expect(row(rows(COMPARE_ONLY), 'close')).toMatchObject({ icon: 'clock', meta: 'Waits for the pull request to be opened' });

    // Left out, the run stays on Hand off, which waits for the person: since when the branch went out.
    const leftOut = rows(LEFT_OUT);
    expect(row(leftOut, 'hand-off')).toMatchObject({
      state: 'current', tone: 'info', icon: 'git-merge', sr: ', waits for you', meta: 'Pushed by you · no pull request yet',
      at: '2026-10-22T12:40:00Z',
    });
    expect(row(leftOut, 'close')).toMatchObject({ state: 'pending', icon: null });

    // Merged on this computer from Hand off, nothing was pushed: who merged it, by the agent's name.
    const here = (by?: 'agent') => row(stageRows(mergedLocally(by), [], run({ state: 'idle' }), 'Codex'), 'hand-off');
    expect(here()).toMatchObject({ state: 'done', tone: 'success', meta: 'Merged by you on this computer', at: '2026-10-22T12:40:00Z' });
    expect(here('agent').meta).toBe('Merged by Codex on this computer');
    // Pushed with the pull request left out, then merged here: the merge is how it ended.
    expect(row(stageRows(mergedLocally('agent'), [], run({ state: 'idle', handoff: LEFT_OUT }), 'Codex'), 'hand-off').meta)
      .toBe('Merged by Codex on this computer');
  });

  it('on Close, says what it follows, what the agent does and which decision waits, in the tone of its alert', () => {
    const rows = (p: RunPipeline) => stageRows(p, [], run({ state: 'handed-off', handoff: HANDED_OFF }), 'Codex');
    const close = (p: RunPipeline) => row(rows(p), 'close');
    const open = closePartOf('merge', {
      outcome: 'waiting', summary: 'Waits for the merge',
      report: { pulls: [{ id: 'repo_1', branch: 'gaterook/pay-311', number: 214, state: 'open', ci: 'passed' }], via: 'cli' },
    });
    expect(close(closing([open]))).toMatchObject({ state: 'current', tone: '', icon: 'clock', meta: 'CI passed · waits for the merge' });
    expect(close(closing([MERGED], { waiting: 'environment' }))).toMatchObject({
      tone: 'info', icon: 'flask-conical', sr: ', merged: the test environment waits for you', meta: 'Pull request #214 merged · waits for you',
    });
    expect(close(closing([MERGED, closePartOf('environment', { outcome: 'working' })]))).toMatchObject({
      tone: 'brand', icon: 'loader-circle', meta: 'Checking on the test environment',
    });
    const paused = stageRows(closing([MERGED, closePartOf('environment', { outcome: 'working' })]), [], run({ state: 'stopped' }), 'Codex');
    expect(row(paused, 'close')).toMatchObject({ icon: 'circle-stop', sr: ', stopped', meta: 'Stopped by you' });
    const failed = withStage(closing([MERGED], { waiting: 'failed' }), 'close', { summary: 'CI failed on main after pull request #214 was merged.' });
    expect(close(failed)).toMatchObject({
      tone: 'warning', icon: 'triangle-alert', meta: 'CI failed on main after pull request #214 was merged · waits for you',
    });
    const rule = closing([MERGED, closePartOf('retro', { report: { rule: 'Run the stage tests', why: 'they caught it' } })], { waiting: 'rule' });
    expect(close(rule)).toMatchObject({ tone: 'brand', icon: 'lightbulb', meta: '1 rule suggested · waits for you' });
    // Ship takes the tone of the decision that waits; a warning marks it over the rest.
    const ship = (p: RunPipeline) => phaseRows(rows(p)).find((x) => x.id === 'ship')!;
    expect(ship(rule)).toMatchObject({ state: 'current', tone: 'brand', sr: ', a rule waits for you' });
    expect(ship(failed)).toMatchObject({ state: 'current', tone: 'warning' });
    // Closed: Close is done, with the core's own line, and Ship with it.
    const closed = withStage(closing([MERGED]), 'close', {
      state: 'done', outcome: 'done', summary: 'Closed · 1 rule added to the project', endedAt: '2026-10-22T13:30:00Z',
    });
    expect(close(closed)).toMatchObject({ state: 'done', tone: 'success', icon: 'check', meta: 'Closed · 1 rule added to the project' });
    expect(ship(closed)).toMatchObject({ state: 'done', tone: 'success', at: '2026-10-22T13:30:00Z' });
  });

  it('marks Ship by what waits: the merge plainly, a pull request left out for the person', () => {
    const ship = (done: typeof HANDED_OFF) =>
      phaseRows(stageRows(handedOff(done), [], run({ state: 'handed-off', handoff: done }), 'Codex')).find((x) => x.id === 'ship')!;
    expect(ship(HANDED_OFF)).toMatchObject({ state: 'current', tone: '', sr: ', waiting' });
    expect(ship(LEFT_OUT)).toMatchObject({ state: 'current', tone: 'info', sr: ', waits for you' });
  });

  it('says what a finished stage left and when it ended, and links it to the task file', () => {
    const rows = stageRows(waitingApproval(), [], run({ state: 'idle' }), 'Claude Code');
    expect(row(rows, 'brief')).toMatchObject({
      state: 'done', tone: 'success', icon: 'check', sr: ', done: open its result', meta: '2 criteria · medium risk',
      link: true, at: '2026-10-22T12:07:00Z',
    });
    expect(row(rows, 'plan')).toMatchObject({ meta: '3 steps', link: true });
    // A stage that finished without a result has nothing to open.
    const bare = stageRows(pipeline('implementation'), [], run({ state: 'working' }), 'Codex');
    expect(row(bare, 'brief')).toMatchObject({ sr: ', done', meta: null, link: false, at: null });
    const ended = withStage(pipeline('implementation'), 'plan-review', { outcome: 'ended', endedAt: '2026-10-22T12:11:00Z' });
    expect(row(stageRows(ended, [], run({ state: 'working' }), 'Codex'), 'plan-review'))
      .toMatchObject({ meta: 'Ended without a verdict', link: true });
  });

  it('says that the plan waits for the person’s approval, with the review’s verdict or why there is none', () => {
    const review = (p: RunPipeline) => row(stageRows(p, [], run({ state: 'idle' }), 'Claude Code'), 'plan-review');
    expect(review(waitingApproval())).toMatchObject({
      state: 'current', tone: 'warning', icon: 'user-check', sr: ', waits for your approval',
      meta: 'No blockers, 1 note · waits for your approval',
    });
    expect(review(waitingApproval({ summary: null, report: null, outcome: 'ended' })).meta)
      .toBe('No verdict · waits for your approval');
    expect(review(waitingApproval({ summary: null, report: null, outcome: null, rounds: 0, endedAt: null })).meta)
      .toBe('Not reviewed · waits for your approval');
  });

  it('says that the brief wasn’t reported, and that the review works between the agent’s turns', () => {
    const brief = stageRows(pipeline('brief', [], { waiting: 'brief' }), [], run({ state: 'idle' }), 'Codex');
    expect(row(brief, 'brief')).toMatchObject({
      tone: 'warning', icon: 'triangle-alert', sr: ', not reported', meta: 'Not reported · waits for you',
    });
    const review = stageRows(pipeline('plan-review'), [], run({ state: 'idle' }), 'Codex');
    expect(row(review, 'plan-review')).toMatchObject({
      tone: 'brand', icon: 'loader-circle', sr: ', in progress', meta: 'A separate session is checking it',
    });
  });

  it('says that a stage’s own session waits for a place, or that the usage limit stopped it until it resets', () => {
    const time = {
      clock: (t: string | null) => t?.slice(11, 16) ?? '',
      date: (t: string | null) => (t?.startsWith('2026-10-22') ? 'Today' : 'Oct 23'),
    } as TimeService;
    const queued = withStage(withStage(pipeline('plan-review'), 'plan', { report: PLAN_REPORT }), 'plan-review', { outcome: 'queued' });
    expect(row(stageRows(queued, [], run({ state: 'idle' }), 'Codex'), 'plan-review')).toMatchObject({
      tone: '', icon: 'clock', sr: ', queued', meta: 'Queued: this account already runs 3 sessions',
    });
    const review = (t: TimeService | null) => row(stageRows(limitedReview(), [], run({ state: 'idle' }), 'Codex', t), 'plan-review');
    expect(review(time)).toMatchObject({
      tone: 'warning', icon: 'gauge', sr: ', stopped at the usage limit', meta: 'Usage limit, back at 16:00 · waits for you',
    });
    expect(review(null).meta).toBe('Usage limit reached · waits for you');

    // The test plan's session, beside the work: its own place in the queue, its limit, or its end without one.
    const tests = (more: Partial<RunStage>, state: Run['state'] = 'working') =>
      row(stageRows(withStage(pipeline('implementation'), 'test-plan', more), [], run({ state }), 'Codex', time), 'test-plan');
    expect(tests({ outcome: 'queued' })).toMatchObject({ icon: 'clock', meta: 'Queued: this account already runs 3 sessions' });
    expect(tests({ outcome: 'limited', endedAt: '2026-10-23T09:00:00Z' })).toMatchObject({
      tone: 'warning', icon: 'gauge', sr: ', stopped at the usage limit', meta: 'Usage limit, back on Oct 23',
    });
    expect(tests({ outcome: 'ended' }, 'idle')).toMatchObject({
      tone: 'warning', icon: 'triangle-alert', sr: ', ended without a test plan', meta: 'Ended without a test plan',
    });
    expect(tests({ outcome: 'working' }, 'ready')).toMatchObject({ tone: 'brand', meta: 'Alongside the work' });
    // With the checks off, the work can wait for the hand-off while its test plan is still written.
    const late = withStage(pipeline('hand-off'), 'test-plan', { state: 'current', outcome: 'working' });
    expect(row(stageRows(late, [], run({ state: 'idle' }), 'Codex', time), 'test-plan')).toMatchObject({
      tone: 'brand', icon: 'loader-circle', meta: 'Still being written',
    });
    // A run the person stopped stands as the run does.
    expect(tests({ outcome: 'limited' }, 'stopped')).toMatchObject({ icon: 'circle-stop', meta: 'Stopped by you' });
    // Written: done while the work goes on, with what it left.
    const written = withStage(pipeline('implementation'), 'test-plan', { state: 'done', outcome: 'done', summary: '3 cases' });
    expect(row(stageRows(written, [], run({ state: 'working' }), 'Codex'), 'test-plan')).toMatchObject({
      state: 'done', tone: 'success', meta: '3 cases',
    });
  });

  it('says how far the checks got between the agent’s turns, and what stops them until the person answers', () => {
    const time = {
      clock: (t: string | null) => t?.slice(11, 16) ?? '',
      date: (t: string | null) => (t?.startsWith('2026-10-22') ? 'Today' : 'Oct 23'),
    } as TimeService;
    const at = (p: RunPipeline) => row(stageRows(p, [], run({ state: 'idle' }), 'Codex', time), 'checks');
    // They start once the test plan is written: until then they wait for it, or for the person when its limit hit.
    const writing = withStage(afterWork('checks'), 'test-plan', { state: 'current', outcome: 'working', summary: null, report: null });
    expect(at(writing)).toMatchObject({ tone: 'brand', icon: 'loader-circle', meta: 'Waits for the test plan' });
    expect(at({ ...writing, waiting: 'limit' })).toMatchObject({
      tone: 'warning', icon: 'gauge', sr: ', waits for the test plan', meta: 'Waits for the test plan · waits for you',
    });
    // Written, or off: the moment before the three sessions start.
    expect(at(afterWork('checks'))).toMatchObject({ tone: 'brand', icon: 'loader-circle', meta: 'Starting the three checks' });
    expect(at(afterWork('checks', ['test-plan'])).meta).toBe('Starting the three checks');
    const going = { outcome: 'working', report: null, endedAt: null } as const;
    const round = (more: Parameters<typeof checks>[1], p = afterWork('checks')) => withStage(p, 'checks', { parts: checks(1, more) });
    expect(at(round({ security: going }))).toMatchObject({ tone: 'brand', sr: ', in progress', meta: 'Three checks at the same time' });
    expect(at(withStage(round({ security: going }), 'checks', { summary: '2 of 3 in' })).meta).toBe('2 of 3 in');
    const queued = { outcome: 'queued', report: null } as const;
    expect(at(round({ tests: queued, 'code-review': queued, security: queued }))).toMatchObject({
      icon: 'clock', meta: 'Queued: this account already runs 3 sessions',
    });
    const limited = { outcome: 'limited', report: null, endedAt: '2026-10-22T16:00:00Z' } as const;
    expect(at(round({ security: limited }, afterWork('checks', [], { waiting: 'limit' })))).toMatchObject({
      tone: 'warning', icon: 'gauge', sr: ', stopped at the usage limit', meta: 'Usage limit, back at 16:00 · 2 of 3 in · waits for you',
    });
    const ended = withStage(round({ security: { outcome: 'ended', report: null } }, afterWork('checks', [], { waiting: 'check' })), 'checks', {
      summary: 'A check ended without a verdict · round 1 of 3',
    });
    expect(at(ended)).toMatchObject({
      tone: 'warning', icon: 'triangle-alert', sr: ', a check ended without a verdict',
      meta: 'A check ended without a verdict · round 1 of 3 · waits for you',
    });
    // While the agent works, the run's state says it.
    expect(row(stageRows(afterWork('checks'), [], run({ state: 'stopped' }), 'Codex'), 'checks').meta).toBe('Stopped by you');
  });

  it('says that the run stopped after its last round of checks, with what is left', () => {
    const p = withStage(afterWork('findings', [], { waiting: 'rounds', round: 3 }), 'findings', {
      state: 'current', outcome: 'waiting', summary: 'Stopped after 3 rounds · 1 finding left',
    });
    expect(row(stageRows(p, [], run({ state: 'idle' }), 'Codex'), 'findings')).toMatchObject({
      state: 'current', tone: 'warning', icon: 'triangle-alert', sr: ', stopped after its rounds of checks',
      meta: 'Stopped after 3 rounds · 1 finding left · waits for you',
    });
  });

  it('marks checks that found something nobody fixed, failed tests as a failure, and passed checks as done', () => {
    const finding: Partial<RunStagePart> = {
      report: { verdict: 'findings', findings: [{ finding: 'A', cause: 'implementation' }], evidence: [] },
    };
    const found = (part: 'tests' | 'code-review') => (part === 'tests' ? { tests: finding } : { 'code-review': finding });
    const at = (p: RunPipeline) => row(stageRows(p, [], run({ state: 'idle' }), 'Codex'), 'checks');
    const review = withStage(afterWork('hand-off', ['findings']), 'checks', {
      parts: checks(1, found('code-review')), summary: 'Code review: 1 finding', outcome: 'done',
    });
    expect(at(review)).toMatchObject({
      state: 'done', tone: 'warning', icon: 'triangle-alert', sr: ', done, with findings: open its result',
      meta: 'Code review: 1 finding', link: true,
    });
    const tests = withStage(afterWork('hand-off', ['findings']), 'checks', { parts: checks(1, found('tests')), summary: 'Tests: 1 finding' });
    expect(at(tests)).toMatchObject({ tone: 'danger', icon: 'x', sr: ', done, tests failed: open its result' });
    const passed = withStage(afterWork('hand-off'), 'checks', { parts: checks(1), summary: 'All 3 passed' });
    expect(at(passed)).toMatchObject({ tone: 'success', icon: 'check', sr: ', done: open its result', meta: 'All 3 passed' });
    // Only the last round counts: round 1 found something that round 2 no longer did.
    const fixed = withStage(afterWork('hand-off', [], { round: 2 }), 'checks', { parts: [...checks(1, found('tests')), ...checks(2)] });
    expect(at(fixed).tone).toBe('success');
    // The phase is no better than its stages.
    const verify = (p: RunPipeline) => phaseRows(stageRows(p, [], run({ state: 'idle' }), 'Codex')).find((x) => x.id === 'verify')!;
    expect(verify(review)).toMatchObject({ state: 'done', tone: 'warning', icon: 'triangle-alert', sr: ', done: the checks found something' });
    expect(verify(tests)).toMatchObject({ tone: 'danger', icon: 'x' });
    expect(verify(passed)).toMatchObject({ tone: 'success', icon: 'check', sr: ', done' });
    const skipped = withStage(review, 'checks', { outcome: 'skipped' });
    expect(at(skipped)).toMatchObject({ icon: 'skip-forward', link: true });
    expect(verify(skipped)).toMatchObject({ tone: 'warning', sr: ', verification skipped' });
    const allSkipped = checks(1).map(x => ({ ...x, outcome: 'skipped' as const, report: null }));
    expect(at(withStage(passed, 'checks', { outcome: 'skipped', parts: allSkipped })).link).toBe(true);
    const later = withStage(afterWork('implementation', [], { round: 2 }), 'findings', {
      parts: [{ round: 1, part: 'main', outcome: 'skipped', report: { round: 1, findings: [] } }],
    });
    expect(row(stageRows(later, [], run({ state: 'idle' }), 'Codex'), 'findings')).toMatchObject({ state: 'pending', link: true });
  });

  it('in a later round, puts the round first on Implementation and opens what earlier rounds left', () => {
    let p = afterWork('implementation', [], { round: 2 });
    p = withStage(p, 'implementation', { state: 'current' });
    p = withStage(p, 'checks', { state: 'pending', parts: checks(1, { tests: { report: { verdict: 'findings', findings: [], evidence: [] } } }) });
    p = withStage(p, 'findings', {
      state: 'pending', parts: [{ round: 1, part: 'main', outcome: 'done', report: { round: 1, findings: [], back: 'implementation' } }],
    });
    const plan = { done: 2, total: 4, current: 'Log at info' };
    const rows = stageRows(p, [], run({ state: 'working', plan }), 'Codex');
    expect(row(rows, 'implementation').meta).toBe('Round 2 · Step 3 of 4');
    expect(row(stageRows(p, [], run({ state: 'working' }), 'Codex'), 'implementation').meta).toBe('Round 2 · Codex is working on it');
    expect(row(stageRows(p, [], run({ state: 'working', waiting: 'question', plan }), 'Codex'), 'implementation').meta)
      .toBe('Round 2 · Step 3 of 4 · asked you a question');
    expect(row(stageRows({ ...p, waiting: 'work' }, [], run({ state: 'idle' }), 'Codex'), 'implementation'))
      .toMatchObject({ tone: 'warning', sr: ', not reported', meta: 'Round 2 · Not reported · waits for you' });
    // Ahead again, Checks and Findings keep what round 1 left: their names open it.
    expect(row(rows, 'checks')).toMatchObject({
      state: 'pending', icon: null, sr: ', not started in this round: open its earlier rounds', link: true,
    });
    expect(row(rows, 'findings').link).toBe(true);
    expect(row(rows, 'hand-off')).toMatchObject({ sr: ', not started', link: false });
    // Round 1 has no round to name.
    expect(row(stageRows(pipeline('implementation'), [], run({ state: 'working', plan }), 'Codex'), 'implementation').meta)
      .toBe('Step 3 of 4');
  });

  it('says that the agent revises a plan it reported before, unless it waits for the person', () => {
    const again = withStage(pipeline('plan'), 'plan', { rounds: 1, report: PLAN_REPORT });
    expect(row(stageRows(again, [], run({ state: 'working' }), 'Codex'), 'plan').meta).toBe('Codex is revising it');
    expect(row(stageRows(again, [], run({ state: 'working', waiting: 'question' }), 'Codex'), 'plan').meta)
      .toBe('Asked you a question');
    // A turn that ended without the revision: what is owed is the revision, not a first plan.
    const owed = withStage(pipeline('plan', [], { waiting: 'plan' }), 'plan', { rounds: 1, report: PLAN_REPORT });
    expect(row(stageRows(owed, [], run({ state: 'idle' }), 'Codex'), 'plan')).toMatchObject({
      tone: 'warning', sr: ', revision not reported', meta: 'Revision not reported · waits for you',
    });
  });
});

describe('phaseRows', () => {
  const phase = (phases: ReturnType<typeof phaseRows>, id: string) => phases.find((p) => p.id === id)!;

  it('holds the nine stages in four phases, in their order, none started before the start', () => {
    const phases = phaseRows(stageRows(null, []));
    expect(phases.map((p) => [p.label, p.stages.map((s) => s.label)])).toEqual([
      ['Prepare', ['Brief', 'Plan', 'Plan review']],
      ['Work', ['Test plan', 'Implementation']],
      ['Verify', ['Checks', 'Findings']],
      ['Ship', ['Hand off', 'Close']],
    ]);
    expect(phases.every((p) => p.state === 'pending' && p.icon === null && p.sr === ', not started')).toBe(true);
    // Every stage is in exactly one phase.
    expect(phases.flatMap((p) => p.stages.map((s) => s.id))).toEqual(ORDER);
  });

  it('skips a phase whose stages are all off, and keeps one with a stage still on', () => {
    const phases = phaseRows(stageRows(null, ['checks', 'findings', 'plan-review']));
    expect(phase(phases, 'verify')).toMatchObject({ state: 'skipped', icon: 'skip-forward', sr: ', skipped' });
    expect(phase(phases, 'prepare').state).toBe('pending');
  });

  it('opens the phase the run is on, marked as the stage that waits for the person or else the work', () => {
    const working = phaseRows(stageRows(pipeline('implementation'), [], run({ state: 'working' }), 'Codex'));
    expect(working.map((p) => p.state)).toEqual(['done', 'current', 'pending', 'pending']);
    expect(phase(working, 'work')).toMatchObject({ tone: 'brand', icon: null, sr: ', in progress' });

    // The test plan's own session goes on while the work waits for an answer: the phase says what waits.
    const asked = phaseRows(stageRows(pipeline('implementation'), [], run({ state: 'working', waiting: 'question' }), 'Codex'));
    expect(phase(asked, 'work')).toMatchObject({ tone: 'warning', sr: ', waits for your answer' });

    const approval = phaseRows(stageRows(waitingApproval(), [], run({ state: 'idle' }), 'Claude Code'));
    expect(phase(approval, 'prepare')).toMatchObject({ state: 'current', tone: 'warning', sr: ', waits for your approval' });
  });

  it('ends a finished phase when its last stage ended, or says nothing when none says', () => {
    const p = withStage(
      withStage(pipeline('implementation'), 'brief', { endedAt: '2026-10-22T12:07:00Z', report: BRIEF_REPORT }),
      'plan-review',
      { endedAt: '2026-10-22T12:11:00Z', outcome: 'done' },
    );
    expect(phase(phaseRows(stageRows(p, [], run({ state: 'working' }), 'Codex')), 'prepare')).toMatchObject({
      state: 'done', tone: 'success', icon: 'check', sr: ', done', at: '2026-10-22T12:11:00Z',
    });
    expect(phase(phaseRows(stageRows(pipeline('checks'), [], run({ state: 'working' }), 'Codex')), 'work').at).toBeNull();
  });
});

describe('stagesCount', () => {
  it('counts the stages that are on before the start, then the risk and what is done', () => {
    expect(stagesCount(null, [])).toBe('All 9 are on');
    expect(stagesCount(null, ['plan-review'])).toBe('8 of 9 are on');
    expect(stagesCount(pipeline('plan', [], { risk: 'medium', done: 4 }), [])).toBe('Medium risk · 4 of 9 done');
    expect(stagesCount(pipeline('hand-off', ['plan-review'], { done: 6 }), [])).toBe('6 of 8 done · 1 skipped');
  });
});

describe('skippedLine', () => {
  it('names one or two stages turned off and counts more', () => {
    expect(skippedLine(pipeline('brief'))).toBe('');
    expect(skippedLine(pipeline('brief', ['plan-review']))).toBe('Plan review skipped');
    expect(skippedLine(pipeline('brief', ['checks', 'findings']))).toBe('Checks and Findings skipped');
    expect(skippedLine(pipeline('brief', ['plan', 'plan-review', 'test-plan']))).toBe('3 stages skipped');
  });
});

describe('stageBoxes', () => {
  it('turns Plan review off with Plan and Findings with Checks, and says so', () => {
    const rows = stageRows(null, []);
    const checked = new Set(ORDER.filter((id) => id !== 'plan' && id !== 'checks'));
    const boxes = stageBoxes(rows, checked);
    const box = (id: RunStageId) => boxes.find((b) => b.id === id)!;
    expect(box('plan')).toMatchObject({ on: false, fixed: false });
    expect(box('plan-review')).toMatchObject({ on: false, fixed: true });
    expect(box('plan-review').hint).toContain('Off with Plan.');
    expect(box('findings')).toMatchObject({ on: false, fixed: true });
    expect(box('findings').hint).toContain('Off with Checks.');
    expect(box('implementation')).toMatchObject({ on: true, fixed: true, hint: 'The work itself. It can’t be skipped.' });
    expect(box('hand-off')).toMatchObject({
      on: true, fixed: true, hint: 'What was done and how it was checked. Sending it is your decision, so it can’t be skipped.',
    });
  });

  it('keeps a stage that has started as it is, and says why', () => {
    const rows = stageRows(pipeline('implementation'), [], run({ state: 'working' }), 'Codex');
    const boxes = stageBoxes(rows, new Set(ORDER));
    const box = (id: RunStageId) => boxes.find((b) => b.id === id)!;
    expect(box('plan')).toMatchObject({ on: true, fixed: true });
    expect(box('plan').hint).toBe('Steps, threats, rollback. It has started, so it stays as it is.');
    expect(box('test-plan').fixed).toBe(true);
    expect(box('checks')).toMatchObject({ on: true, fixed: false });
  });
});

describe('stagesSaved', () => {
  it('names what is off for the run, or that all is on', () => {
    expect(stagesSaved([], null)).toBe('All stages are on for this run.');
    expect(stagesSaved(['plan-review'], null)).toBe('Plan review is off for this run.');
    expect(stagesSaved(['checks', 'findings'], null)).toBe('Checks and Findings are off for this run.');
    expect(stagesSaved(['plan', 'plan-review', 'close'], null)).toBe('Plan, Plan review and Close are off for this run.');
  });

  it('on a run, leaves out a stage that has passed, which isn’t news', () => {
    const p = pipeline('implementation', ['plan-review']);
    expect(stagesSaved(['plan-review', 'close'], p)).toBe('Close is off for this run.');
    expect(stagesSaved(['plan-review'], p)).toBe('Every stage still ahead is on.');
  });
});

@Component({
  imports: [GwRunStages],
  template: `<section gwRunStages [pipeline]="pipeline()" [off]="off()" [run]="run()" agent="Claude Code"
    [saving]="saving()" (changed)="saved.push($event)" (openFile)="files.push($event)"></section>`,
})
class Host {
  readonly pipeline = signal<RunPipeline | null>(null);
  readonly off = signal<readonly RunStageId[]>([]);
  readonly run = signal<Run | null>(null);
  readonly saving = signal(false);
  readonly saved: (readonly RunStageId[])[] = [];
  readonly files: { readonly stage: RunStageId; readonly opener: HTMLElement }[] = [];
}

const time: Partial<TimeService> = {
  iso: (t) => t ?? '',
  absolute: (t) => t ?? '',
  clock: (t) => t?.slice(11, 16) ?? '',
  date: (t) => (t?.startsWith('2026-10-22') ? 'Today' : 'Oct 21'),
};

beforeEach(() => {
  TestBed.configureTestingModule({ providers: [provideKitIcons(), { provide: TimeService, useValue: time }] });
  TestBed.inject(AriaDisabledGuard).install();
});
afterEach(() => (document.body.innerHTML = ''));

async function render(setup: (h: Host) => void = () => undefined) {
  const fixture: ComponentFixture<Host> = TestBed.createComponent(Host);
  setup(fixture.componentInstance);
  document.body.appendChild(fixture.nativeElement);
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await fixture.whenStable();
      await new Promise((r) => setTimeout(r));
    }
  };
  await settle();
  const el = fixture.nativeElement as HTMLElement;
  const change = () => el.querySelector<HTMLButtonElement>('.gw-card__actions button') ?? undefined;
  const dialog = () => el.querySelector<HTMLDialogElement>('dialog')!;
  const box = (id: RunStageId) => el.querySelector<HTMLInputElement>(`#tk-stages-${id}`)!;
  const toggle = async (id: RunStageId) => {
    box(id).click();
    await settle();
  };
  const click = async (b: Element | undefined) => {
    (b as HTMLElement).click();
    await settle();
  };
  return { el, change, dialog, box, toggle, click, host: fixture.componentInstance, settle };
}

const squash = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

describe('GwRunStages', () => {
  it('lists the stages before the start and saves the ones turned off, with what follows them', async () => {
    const { el, change, dialog, box, toggle, click, host } = await render();
    expect(squash(el.querySelector('.gw-card__description')?.textContent)).toBe('All 9 are on');
    expect(el.querySelector('ol')?.getAttribute('aria-label')).toBe('Stages the run goes through, in order');
    // Four rows, not nine: each phase names its stages.
    expect([...el.querySelectorAll('.gw-timeline__item')].map((li) => squash(li.textContent))).toEqual([
      'Prepare, not started Brief · Plan · Plan review',
      'Work, not started Test plan · Implementation',
      'Verify, not started Checks · Findings',
      'Ship, not started Hand off · Close',
    ]);

    await click(change());
    expect(dialog().open).toBe(true);
    // A confirmation starts on Cancel.
    expect(dialog().querySelector('[autofocus]')?.textContent?.trim()).toBe('Cancel');
    expect(box('implementation').disabled).toBe(true);
    expect(box('implementation').checked).toBe(true);

    await toggle('plan');
    expect(box('plan-review').checked).toBe(false);
    expect(box('plan-review').disabled).toBe(true);
    expect(squash(el.querySelector('#tk-stages-plan-review-h')?.textContent)).toContain('Off with Plan.');
    // Turning Plan on again gives Plan review back as it was.
    await toggle('plan');
    expect(box('plan-review').checked).toBe(true);
    expect(box('plan-review').disabled).toBe(false);

    await toggle('checks');
    await click(dialog().querySelector('button[type="submit"]')!);
    expect(dialog().open).toBe(false);
    expect(host.saved).toEqual([['checks', 'findings']]);
  });

  it('changes nothing on Save when nothing changed, nor on Cancel', async () => {
    const { change, dialog, toggle, click, host } = await render();
    await click(change());
    await click(dialog().querySelector('button[type="submit"]')!);
    await click(change());
    await toggle('close');
    await click([...dialog().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel'));
    expect(dialog().open).toBe(false);
    expect(host.saved).toEqual([]);
  });

  it('offers run controls for a running, stopped or interrupted pipeline', async () => {
    const { el, host, settle } = await render();
    const control = () => el.querySelector<HTMLButtonElement>('button[aria-controls="tk-stop"]');
    const continues = () => [...el.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Continue run');
    expect(control()).toBeNull();
    expect(continues()).toBe(false);
    const stages = pipeline('checks');
    host.pipeline.set(stages);
    for (const state of ['starting', 'working', 'idle', 'stopped', 'interrupted', 'ready', 'failed', 'handed-off', 'discarded', 'changed'] as const) {
      host.run.set(run({ state, pipeline: stages }));
      await settle();
      expect(!!control(), state).toBe(['starting', 'working', 'idle'].includes(state));
      expect(continues(), state).toBe(state === 'stopped' || state === 'interrupted');
    }
    host.pipeline.set(waitingApproval());
    host.run.set(run({ state: 'idle', pipeline: waitingApproval() }));
    await settle();
    expect(control()?.textContent?.trim()).toBe('Stop all');
  });

  it('opens with the stages the run has off, and shows them as skipped', async () => {
    const { el, change, box, click } = await render((h) => h.off.set(['plan-review']));
    expect(squash(el.querySelector('.gw-card__description')?.textContent)).toBe('8 of 9 are on');
    // In a phase's row a stage that is off says so after its name.
    expect(squash(el.querySelector('[data-stage="plan-review"]')?.textContent)).toBe('Plan review skipped');
    await click(change());
    expect(box('plan-review').checked).toBe(false);
    expect(box('plan').checked).toBe(true);
  });

  it('shows the spinner on the working stage and removes it when the stage waits for an answer', async () => {
    const { el, host, settle } = await render((h) => {
      h.pipeline.set(pipeline('brief'));
      h.run.set(run({ state: 'working' }));
    });
    const brief = el.querySelector('[data-stage="brief"]')!;
    expect(brief.querySelector('.gw-timeline__marker .gw-spinner')?.getAttribute('aria-hidden')).toBe('true');
    expect(el.querySelectorAll('.gw-spinner')).toHaveLength(1);

    host.run.set(run({ state: 'working', waiting: 'question' }));
    await settle();
    expect(el.querySelector('.gw-spinner')).toBeNull();
    expect(squash(brief.textContent)).toContain('waits for your answer');
  });

  it('on a run, shows where it is and keeps what has started as it is', async () => {
    const { el, change, box, click } = await render((h) => {
      h.pipeline.set(pipeline('implementation', [], { risk: 'medium', done: 3 }));
      h.run.set(run({ state: 'working', plan: { done: 1, total: 3, current: 'Write the job' } }));
    });
    expect(squash(el.querySelector('.gw-card__description')?.textContent)).toBe('Medium risk · 3 of 9 done');
    expect(el.querySelector('ol')?.getAttribute('aria-label')).toBe('Stages of the run on PAY-311');
    const current = el.querySelector('[aria-current="step"]')!;
    expect(current.getAttribute('data-stage')).toBe('test-plan');
    expect(squash(el.querySelector('[data-stage="implementation"]')?.textContent)).toBe(
      'Implementation, in progress Step 2 of 3',
    );
    // Work is open, under its name; the phase before it is one row, and so is each one ahead.
    const work = el.querySelector('[data-phase="work"]')!;
    expect(work.querySelector('ol')?.getAttribute('aria-label')).toBe('Stages of Work');
    expect(work.querySelector(':scope > .gw-timeline__marker')?.className).toBe('gw-timeline__marker gw-timeline__marker--brand');
    expect(work.hasAttribute('aria-current')).toBe(false);
    expect(squash(el.querySelector('[data-phase="prepare"]')?.textContent)).toBe('Prepare, done Brief · Plan · Plan review');
    expect(el.querySelector('[data-phase="prepare"] ol')).toBeNull();
    expect(squash(el.querySelector('[data-phase="verify"]')?.textContent)).toBe('Verify, not started Checks · Findings');
    await click(change());
    expect(box('plan').disabled).toBe(true);
    expect(box('test-plan').disabled).toBe(true);
    expect(box('checks').disabled).toBe(false);
  });

  it('offers no Change on a run that is over, nor when nothing is left to change', async () => {
    const discarded = await render((h) => {
      h.pipeline.set(pipeline('brief'));
      h.run.set(run({ state: 'discarded' }));
    });
    expect(discarded.change()).toBeUndefined();
    document.body.innerHTML = '';

    const closing = await render((h) => {
      h.pipeline.set(pipeline('close'));
      h.run.set(run({ state: 'handed-off' }));
    });
    expect(closing.change()).toBeUndefined();
  });

  it('still offers Change on a hand-off that left the pull request out, for Close, which hasn’t started', async () => {
    const p = handedOff(LEFT_OUT);
    const { el, change, box, click } = await render((h) => {
      h.pipeline.set(p);
      h.run.set(run({ state: 'handed-off', handoff: LEFT_OUT, pipeline: p }));
    });
    expect(squash(el.querySelector('[data-stage="hand-off"]')?.textContent))
      .toBe('Hand off, waits for you Pushed by you · no pull request yet 12:40');
    await click(change());
    expect(box('hand-off').disabled).toBe(true);
    expect(box('close').disabled).toBe(false);
  });

  it('opens the task file from a finished stage’s name, and says when the stage ended', async () => {
    const p = withStage(waitingApproval(), 'brief', { endedAt: '2026-10-21T16:40:00Z' });
    const { el, click, host } = await render((h) => {
      h.pipeline.set(p);
      h.run.set(run({ state: 'idle', pipeline: p }));
    });
    const brief = el.querySelector<HTMLButtonElement>('[data-stage="brief"] .gw-timeline__title button')!;
    expect(squash(brief.textContent)).toBe('Brief, done: open its result');
    expect(squash(el.querySelector('[data-stage="brief"] .gw-timeline__meta')?.textContent)).toBe('2 criteria · medium risk');
    // Another day says the day; today the time.
    expect(squash(el.querySelector('[data-stage="brief"] time')?.textContent)).toBe('Oct 21');
    expect(squash(el.querySelector('[data-stage="plan"] time')?.textContent)).toBe('12:10');
    // The stage the run is on has no result to open yet.
    expect(el.querySelector('[data-stage="plan-review"] button')).toBeNull();
    expect(squash(el.querySelector('[data-stage="plan-review"]')?.textContent))
      .toBe('Plan review, waits for your approval No blockers, 1 note · waits for your approval');
    await click(brief);
    expect(host.files).toEqual([{ stage: 'brief', opener: brief }]);
  });

  it('opens the task file from a stage’s name in a finished phase’s row, which ends with its last stage', async () => {
    const p = withStage(
      withStage(pipeline('implementation', [], { risk: 'medium', done: 3 }), 'brief', {
        summary: '2 criteria · medium risk', rounds: 1, outcome: 'done', endedAt: '2026-10-22T12:07:00Z', report: BRIEF_REPORT,
      }),
      'plan-review',
      { summary: 'No blockers', rounds: 1, outcome: 'done', endedAt: '2026-10-22T12:11:00Z', report: REVIEW_REPORT },
    );
    const { el, click, host } = await render((h) => {
      h.pipeline.set(p);
      h.run.set(run({ state: 'working', pipeline: p }));
    });
    const prepare = el.querySelector('[data-phase="prepare"]')!;
    // Brief left a report and Plan review a verdict: their names open them. Plan left nothing to open.
    expect([...prepare.querySelectorAll('button')].map((b) => b.getAttribute('data-stage'))).toEqual(['brief', 'plan-review']);
    expect(squash(prepare.textContent)).toBe(
      'Prepare, done Brief, done: open its result · Plan · Plan review, done: open its result 12:11',
    );
    expect(prepare.querySelector('time')?.getAttribute('datetime')).toBe('2026-10-22T12:11:00Z');
    const review = prepare.querySelector<HTMLButtonElement>('button[data-stage="plan-review"]')!;
    await click(review);
    expect(host.files).toEqual([{ stage: 'plan-review', opener: review }]);
  });

  it('waits while a change is being saved', async () => {
    const { change, dialog, click } = await render((h) => {
      h.pipeline.set(pipeline('brief'));
      h.run.set(run({ state: 'working' }));
      h.saving.set(true);
    });
    expect(change()?.getAttribute('aria-disabled')).toBe('true');
    expect(change()?.getAttribute('aria-busy')).toBe('true');
    await click(change());
    expect(dialog().open).toBe(false);
  });
});
