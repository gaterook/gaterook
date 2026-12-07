import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ApprovalItem } from '../../core/api/approvals.api';
import { Run, RunPipeline, RunStage } from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { GwRunStageCard, HandOffLink, skippedOpen, stageAsk, testPlanAsk } from './run-stage-card';
import { OwnChecks, PlanStep } from './task.data';
import {
  COMPARE_ONLY, HANDED_OFF, LEFT_OUT, MERGED, MERGED_214, PLAN_REPORT, PULL_214, TEST_PLAN_REPORT, afterWork, check, checks,
  closePartOf, closing, handedOff, limitedReview, mergedLocally, pipeline, run, waitingApproval, withStage,
} from './task.fixtures';

/** Close's parts after the merge, as the core leaves them in round 1. */
const ENV_PASSED = closePartOf('environment', {
  summary: '1 case passed on the test environment', startedAt: '2026-10-22T13:15:00Z', endedAt: '2026-10-22T13:21:00Z',
  report: { cases: [{ case: 'A refund on stage reaches the customer after a failure', result: 'passed', evidence: 'The email arrived' }] },
});
const ENV_FAILED = closePartOf('environment', {
  summary: '1 case failed on the test environment', startedAt: '2026-10-22T13:15:00Z', endedAt: '2026-10-22T13:21:00Z',
  report: { cases: [{ case: 'A refund on stage reaches the customer after a failure', result: 'failed', evidence: 'The webhook went out once' }] },
});
const RETRO_RULE = closePartOf('retro', {
  summary: '1 rule suggested', startedAt: '2026-10-22T13:22:00Z', endedAt: '2026-10-22T13:28:00Z',
  report: { rule: 'Run the refund tests against the stage database', why: 'the stage case caught a retry the local tests missed' },
});
/** PAY-311 on Close after its hand-off at 12:40, with `p` as its stages. */
const onClose = (p: RunPipeline) => run({ state: 'handed-off', handoff: HANDED_OFF, pipeline: p });
/** Why the core's last read of a pull request failed, with gh signed out. */
const SIGNED_OUT = 'The GitHub CLI could not read the pull request: it is signed out. Run gh auth login in a terminal, and GateRook reads it again.';

const time: Partial<TimeService> = {
  iso: (t) => t ?? '',
  absolute: (t) => t ?? '',
  relative: (t) => (t ? '1 min ago' : ''),
  clock: (t) => t?.slice(11, 16) ?? '',
  date: (t) => (t?.startsWith('2026-10-22') ? 'Today' : 'Oct 21'),
  secondsUntil: () => 180,
};

describe('stageAsk', () => {
  const idle = (p = waitingApproval()) => run({ state: 'idle', pipeline: p });

  it('asks to approve a plan of medium risk that the review let through, with what it noted', () => {
    expect(stageAsk(idle(), 'Claude Code')).toEqual({
      wait: 'approval',
      tone: 'warning',
      limited: false,
      icon: 'user-check',
      title: 'Approve the plan',
      body: 'Medium risk, so nothing changes in a file until you approve. The review found no blockers and left 1 note.',
      action: 'Approve plan',
      actionIcon: 'check',
      answer: 'approve',
      primary: true,
      other: null,
      subject: '',
      caption: 'or write what to change below',
    });
    const quiet = idle(waitingApproval({ report: { verdict: 'no-blockers' } }));
    expect(stageAsk(quiet, 'Claude Code')?.body).toBe(
      'Medium risk, so nothing changes in a file until you approve. The review found no blockers.',
    );
    // With the brief off nobody judged the risk, and the plan waits as for a medium one.
    const unjudged = idle({ ...waitingApproval({ report: { verdict: 'no-blockers' } }), risk: null });
    expect(stageAsk(unjudged, 'Claude Code')?.body).toBe(
      'The brief is off, so the risk is unknown and nothing changes in a file until you approve. The review found no blockers.',
    );
  });

  it('says what still blocks the plan after the last round, and why there is no verdict', () => {
    const blocked = waitingApproval({ rounds: 3, report: { verdict: 'blockers', blockers: ['The retry has no limit'] } });
    expect(stageAsk(idle(blocked), 'Codex')?.body).toBe(
      'The review still found 1 blocker after 3 rounds. Nothing changes in a file until you approve.',
    );
    const ended = waitingApproval({ summary: null, report: null, outcome: 'ended' });
    expect(stageAsk(idle(ended), 'Codex')?.body).toBe(
      'The review ended without a verdict. Nothing changes in a file until you approve.',
    );
    const never = waitingApproval({ summary: null, report: null, outcome: null, rounds: 0, endedAt: null });
    expect(stageAsk(idle(never), 'Codex')?.body).toBe(
      'The plan couldn’t be reviewed. Nothing changes in a file until you approve.',
    );
  });

  it('asks for the brief or the plan the agent ended its turn without', () => {
    expect(stageAsk(idle(pipeline('brief', [], { waiting: 'brief' })), 'Codex')).toMatchObject({
      wait: 'brief',
      tone: 'warning',
      answer: 'ask',
      icon: 'triangle-alert',
      title: 'Codex didn’t report the brief',
      body: 'Its turn ended without one, so the run can’t go on to the plan.',
      action: 'Ask for the brief',
      caption: 'or write to Codex below',
    });
    expect(stageAsk(idle(pipeline('plan', [], { waiting: 'plan' })), 'Codex')).toMatchObject({
      title: 'Codex didn’t report the plan',
      body: 'Its turn ended without one, so the work can’t start.',
      action: 'Ask for the plan',
    });
  });

  it('asks for the revised plan when the review sent the plan back and the turn ended without it', () => {
    const owed = withStage(pipeline('plan', [], { waiting: 'plan' }), 'plan', { rounds: 1, report: PLAN_REPORT });
    const back = withStage(owed, 'plan-review', {
      rounds: 1, summary: '1 blocker', report: { verdict: 'blockers', blockers: ['The retry has no limit'] },
    });
    expect(stageAsk(idle(back), 'Codex')).toMatchObject({
      wait: 'plan',
      title: 'Codex didn’t report the revised plan',
      body: 'The review sent the plan back with 1 blocker. Ask for a revision or use the saved plan to start work.',
      action: 'Ask for the revised plan',
    });
    // Sent back by the person's message, not by the review.
    expect(stageAsk(idle(owed), 'Codex')).toMatchObject({
      title: 'Codex didn’t report the revised plan',
      body: 'Its turn ended without one, so the work can’t start.',
    });
  });

  it('asks to try the review again that stopped at the usage limit, with when the limit resets', () => {
    expect(stageAsk(idle(limitedReview()), 'Claude Code', time as TimeService)).toEqual({
      wait: 'limit',
      tone: 'warning',
      limited: true,
      icon: 'gauge',
      title: 'The plan review stopped at Claude Code’s usage limit',
      body: 'Usage resets at 16:00. Try the review again or use the saved plan to start work.',
      action: 'Try again',
      actionIcon: 'rotate-cw',
      answer: 'retry',
      primary: true,
      other: null,
      subject: 'the plan review',
      caption: 'or write what to change below',
    });
    const tomorrow = { ...withStage(limitedReview(), 'plan-review', { endedAt: '2026-10-23T09:00:00Z' }), waiting: 'limit' } as const;
    expect(stageAsk(idle(tomorrow), 'Codex', time as TimeService)?.body).toBe(
      'Usage resets on Oct 21. Try the review again or use the saved plan to start work.',
    );
    // Without the reset time it says only what stands.
    expect(stageAsk(idle(limitedReview()), 'Codex')?.body).toBe('Try the review again or use the saved plan to start work.');
  });

  it('asks for the report of the work the agent ended its turn without, which the checks need', () => {
    expect(stageAsk(idle(pipeline('implementation', [], { waiting: 'work' })), 'Codex')).toMatchObject({
      wait: 'work',
      tone: 'warning',
      title: 'Codex didn’t report the work',
      body: 'Its turn ended without the report, so the checks can’t start.',
      action: 'Ask for the report',
      answer: 'ask',
      caption: 'or write to Codex below',
    });
    // A later round fixes what the checks found: they run again once it is reported.
    expect(stageAsk(idle(pipeline('implementation', [], { waiting: 'work', round: 2 })), 'Codex')).toMatchObject({
      title: 'Codex didn’t report the fixes of round 2',
      body: 'Its turn ended without the report, so the checks can’t run again.',
      action: 'Ask for the report',
    });
  });

  it('asks to try again what the usage limit stopped at Checks: the test plan they wait for, or the checks', () => {
    const testPlan = withStage(afterWork('checks', [], { waiting: 'limit' }), 'test-plan', {
      state: 'current', outcome: 'limited', endedAt: '2026-10-22T16:00:00Z', report: null, summary: null,
    });
    expect(stageAsk(idle(testPlan), 'Claude Code', time as TimeService)).toEqual({
      wait: 'limit',
      tone: 'warning',
      limited: true,
      icon: 'gauge',
      title: 'The test plan stopped at Claude Code’s usage limit',
      body: 'Usage resets at 16:00. The checks test by the test plan, so they wait for it.',
      action: 'Try again',
      actionIcon: 'rotate-cw',
      answer: 'retry',
      primary: true,
      other: null,
      subject: 'the test plan',
      caption: 'or write what to change below',
    });
    const stopped = { outcome: 'limited', report: null, summary: null, endedAt: '2026-10-23T09:00:00Z' } as const;
    const two = withStage(afterWork('checks', [], { waiting: 'limit' }), 'checks', {
      parts: checks(1, { 'code-review': stopped, security: stopped }),
    });
    expect(stageAsk(idle(two), 'Codex', time as TimeService)).toMatchObject({
      limited: true,
      title: 'The checks stopped at Codex’s usage limit',
      body: 'Usage resets on Oct 21. 1 of 3 checks is in: Code review and Security can’t run until then.',
      answer: 'retry',
      subject: 'the checks',
    });
    const all = withStage(afterWork('checks', [], { waiting: 'limit' }), 'checks', {
      parts: checks(1, { tests: stopped, 'code-review': stopped, security: stopped }),
    });
    expect(stageAsk(idle(all), 'Codex')?.body).toBe(
      'None of the 3 checks is in: Tests, Code review and Security can’t run until then.',
    );
    // Try again starts only the checks the limit stopped: its toast names the one.
    const one = withStage(afterWork('checks', [], { waiting: 'limit' }), 'checks', { parts: checks(1, { security: stopped }) });
    expect(stageAsk(idle(one), 'Codex')).toMatchObject({
      body: '2 of 3 checks are in: Security can’t run until then.',
      subject: 'the security check',
    });
  });

  it('asks to try again a check that ended without a verdict, naming it', () => {
    const ended = { outcome: 'ended', report: null, summary: null } as const;
    const one = withStage(afterWork('checks', [], { waiting: 'check' }), 'checks', { parts: checks(1, { security: ended }) });
    expect(stageAsk(idle(one), 'Codex')).toMatchObject({
      wait: 'check',
      tone: 'warning',
      limited: false,
      title: 'The security check ended without a verdict',
      body: '2 of 3 checks are in, so the round can’t end. Try it again.',
      action: 'Try again',
      answer: 'retry',
      subject: 'the security check',
    });
    const tests = withStage(afterWork('checks', [], { waiting: 'check' }), 'checks', { parts: checks(1, { tests: ended }) });
    expect(stageAsk(idle(tests), 'Codex')).toMatchObject({ title: 'The tests ended without a verdict', subject: 'the tests' });
    const two = withStage(afterWork('checks', [], { waiting: 'check' }), 'checks', {
      parts: checks(1, { tests: ended, security: ended }),
    });
    expect(stageAsk(idle(two), 'Codex')).toMatchObject({
      title: '2 checks ended without a verdict',
      body: '1 of 3 checks is in, so the round can’t end. Try them again.',
      subject: 'the checks',
    });
  });

  it('after the last round, offers to send the run back to Plan or to allow one more round', () => {
    const stuck = withStage(afterWork('findings', [], { waiting: 'rounds', round: 3 }), 'findings', {
      state: 'current', outcome: 'waiting',
      report: { round: 3, findings: [{ finding: 'The order is logged at debug', cause: 'implementation', from: 'code-review' }] },
    });
    expect(stageAsk(idle(stuck), 'Claude Code')).toEqual({
      wait: 'rounds',
      tone: 'warning',
      limited: false,
      icon: 'triangle-alert',
      title: 'Stopped after 3 rounds',
      body: '1 finding is still open after 3 rounds of checks. Back on Plan, Claude Code rethinks the approach and every '
        + 'later stage runs again; one more round has it fix the code once more.',
      action: 'Send back to Plan',
      actionIcon: 'undo-2',
      answer: 'send-back',
      primary: true,
      other: { label: 'Allow one more round', icon: 'rotate-cw', answer: 'allow-round' },
      subject: '',
      caption: 'or write what to change below',
    });
    // Without a plan to go back to, one more round is the answer.
    const planless = withStage(afterWork('findings', ['plan', 'plan-review'], { waiting: 'rounds', round: 3 }), 'findings', {
      state: 'current', outcome: 'waiting',
      report: { round: 3, findings: [{ finding: 'A', cause: 'implementation' }, { finding: 'B', cause: 'implementation' }] },
    });
    expect(stageAsk(idle(planless), 'Codex')).toMatchObject({
      body: '2 findings are still open after 3 rounds of checks. Plan is off for this run, so one more round has Codex '
        + 'fix the code once more.',
      action: 'Allow one more round',
      actionIcon: 'rotate-cw',
      answer: 'allow-round',
      other: null,
    });
  });

  it('at the hand-off, says the work is ready for review and how it was checked; Hand off is the answer', () => {
    const passed = withStage(afterWork('hand-off'), 'checks', { parts: checks(1), summary: 'All 3 passed', outcome: 'done' });
    expect(stageAsk(idle(passed), 'Claude Code')).toEqual({
      wait: 'hand-off',
      tone: 'success',
      limited: false,
      icon: 'circle-check',
      title: 'Ready for review',
      body: 'All 3 checks passed. Nothing has left this computer.',
      action: 'Hand off PAY-311',
      actionIcon: 'git-pull-request',
      answer: 'hand-off',
      primary: true,
      other: null,
      subject: '',
      caption: 'or write what to change below',
    });
    const second = withStage(afterWork('hand-off', [], { round: 2 }), 'checks', { parts: [...checks(1), ...checks(2)] });
    expect(stageAsk(idle(second), 'Codex')?.body).toBe('All 3 checks passed in round 2. Nothing has left this computer.');
    expect(stageAsk(idle(afterWork('hand-off', ['checks', 'findings'])), 'Codex')?.body).toBe(
      'Checks is off for this run, so nobody checked the work. Nothing has left this computer.',
    );
    // With Findings off, what the checks found goes to the hand-off still open: a warning, not a green light.
    const found = { report: { verdict: 'findings', findings: [{ finding: 'The order is logged at debug', cause: 'implementation' }], evidence: [] } } as const;
    const open = withStage(afterWork('hand-off', ['findings']), 'checks', { parts: checks(1, { 'code-review': found }) });
    expect(stageAsk(idle(open), 'Codex')).toMatchObject({
      tone: 'warning',
      icon: 'triangle-alert',
      title: 'Ready for review, with open findings',
      body: 'Findings is off for this run, so 1 finding from the checks is still open. Nothing has left this computer.',
      answer: 'hand-off',
    });
    // A hand-off that stopped part-way is finished from the same button.
    const partial = run({ state: 'idle', pipeline: passed, handoff: { partial: true } as unknown as Run['handoff'] });
    expect(stageAsk(partial, 'Codex')).toMatchObject({
      tone: 'warning', title: 'Hand-off incomplete', action: 'Finish the hand-off', answer: 'hand-off',
    });
    // The work came back after a hand-off: handing it off again goes where the first one went.
    expect(stageAsk(run({ state: 'idle', pipeline: passed, handoff: HANDED_OFF }), 'Codex')?.body)
      .toBe('All 3 checks passed. Handing off again adds the changes to pull request #214.');
    expect(stageAsk(run({ state: 'idle', pipeline: passed, handoff: LEFT_OUT }), 'Codex')?.body)
      .toBe('All 3 checks passed. Handing off again pushes the changes to gaterook/pay-311.');
  });

  it('after a hand-off that left the pull request out, says none is open yet; it can wait, so Send stays primary', () => {
    const leftOut = (off: Parameters<typeof handedOff>[1] = []) =>
      run({ state: 'handed-off', handoff: LEFT_OUT, pipeline: handedOff(LEFT_OUT, off) });
    expect(stageAsk(leftOut(), 'Codex', time as TimeService)).toEqual({
      wait: 'hand-off',
      tone: 'info',
      limited: false,
      icon: 'git-merge',
      title: 'No pull request is open yet',
      body: 'GateRook pushed the branch at 12:40. Close starts once the work is merged or a pull request is open.',
      action: 'Merge or open a pull request',
      actionIcon: 'git-merge',
      answer: 'hand-off',
      primary: false,
      other: null,
      subject: '',
      caption: '',
    });
    // Without Close, nothing follows: the hand-off is done once a pull request is open. Without a clock, no time.
    expect(stageAsk(leftOut(['close']), 'Codex')?.body)
      .toBe('GateRook pushed the branch. The hand-off is done once the work is merged or a pull request is open.');
    // A pull request open, or its compare page to open it from: Close waits, and asks nothing.
    expect(stageAsk(run({ state: 'handed-off', handoff: HANDED_OFF, pipeline: handedOff() }), 'Codex')).toBeNull();
    expect(stageAsk(run({ state: 'handed-off', handoff: COMPARE_ONLY, pipeline: handedOff(COMPARE_ONLY) }), 'Codex')).toBeNull();

    // GateRook can't read pull requests on the branch's host: the person marks the merge from the same alert.
    const p = handedOff(LEFT_OUT);
    const handOff = p.stages.find((s) => s.id === 'hand-off')!;
    const unreadable = withStage(p, 'hand-off', { report: { ...(handOff.report as object), unreadable: true } as RunStage['report'] });
    expect(stageAsk(run({ state: 'handed-off', handoff: LEFT_OUT, pipeline: unreadable }), 'Codex', time as TimeService)).toMatchObject({
      body: 'GateRook pushed the branch at 12:40. It can’t read pull requests there: mark the work merged once it is, and Close starts.',
      action: 'Merge or open a pull request', primary: false,
      other: { label: 'Mark as merged', icon: 'check', answer: 'mark-merged' },
    });
    // Reads that keep failing say why, so the person can fix it (sign gh in) or mark the merge.
    const failing = withStage(p, 'hand-off', {
      report: { ...(handOff.report as object), unreadable: true, failures: 3, problem: SIGNED_OUT } as RunStage['report'],
    });
    expect(stageAsk(run({ state: 'handed-off', handoff: LEFT_OUT, pipeline: failing }), 'Codex', time as TimeService)).toMatchObject({
      body: `GateRook pushed the branch at 12:40. ${SIGNED_OUT} Mark the work merged once it is, and Close starts.`,
      other: { label: 'Mark as merged', icon: 'check', answer: 'mark-merged' },
    });
    // A read that failed once only says nothing yet: it may work the next minute.
    const once = withStage(p, 'hand-off', {
      report: { ...(handOff.report as object), failures: 1, problem: SIGNED_OUT } as RunStage['report'],
    });
    expect(stageAsk(run({ state: 'handed-off', handoff: LEFT_OUT, pipeline: once }), 'Codex', time as TimeService)).toMatchObject({
      body: 'GateRook pushed the branch at 12:40. Close starts once the work is merged or a pull request is open.', other: null,
    });
    // Without Close, marking the merge ends the hand-off.
    const offAndFailing = withStage(handedOff(LEFT_OUT, ['close']), 'hand-off', {
      report: { ...(handOff.report as object), unreadable: true, failures: 3, problem: SIGNED_OUT } as RunStage['report'],
    });
    expect(stageAsk(run({ state: 'handed-off', handoff: LEFT_OUT, pipeline: offAndFailing }), 'Codex')).toMatchObject({
      body: `GateRook pushed the branch. ${SIGNED_OUT} Mark the work merged once it is, and the hand-off is done.`,
      other: { label: 'Mark as merged', icon: 'check', answer: 'mark-merged' },
    });
  });

  it('once the agent was asked for the pull request, says GateRook looks for it; it can wait, so Send stays primary', () => {
    expect(stageAsk(idle(afterWork('hand-off', [], { waiting: 'publish' })), 'Codex')).toEqual({
      wait: 'hand-off',
      tone: 'info',
      limited: false,
      icon: 'git-pull-request',
      title: 'Waits for Codex’s pull request',
      body: 'GateRook looks for it on gaterook/pay-311, and Close starts once it is open.',
      action: 'Hand off PAY-311',
      actionIcon: 'git-pull-request',
      answer: 'hand-off',
      primary: false,
      other: null,
      subject: '',
      caption: 'or write to Codex below',
    });
    // While that turn goes on, nothing is asked.
    expect(stageAsk(run({ state: 'working', pipeline: afterWork('hand-off', [], { waiting: 'publish' }) }), 'Codex')).toBeNull();

    // GateRook's reads of it keep failing: the alert says why, and the person can mark the merge from it.
    const asked = afterWork('hand-off', [], { waiting: 'publish' });
    const failing = withStage(asked, 'hand-off', {
      report: { via: 'agent', branch: 'gaterook/pay-311', unreadable: true, failures: 3, problem: SIGNED_OUT } as unknown as RunStage['report'],
    });
    expect(stageAsk(idle(failing), 'Codex')).toMatchObject({
      title: 'Waits for Codex’s pull request',
      body: `${SIGNED_OUT} Mark the work merged once it is, and Close starts.`,
      action: 'Hand off PAY-311', primary: false,
      other: { label: 'Mark as merged', icon: 'check', answer: 'mark-merged' },
    });
    // No way to read it there at all: said so, with the same way out.
    const noWay = withStage(asked, 'hand-off', {
      report: { via: 'agent', branch: 'gaterook/pay-311', unreadable: true } as unknown as RunStage['report'],
    });
    expect(stageAsk(idle(noWay), 'Codex')?.body)
      .toBe('GateRook can’t read pull requests there. Mark the work merged once it is, and Close starts.');
  });

  it('on Close, asks for the decision it waits for, with the action that answers it in one click', () => {
    const failure = 'Pull request #214 was closed without a merge.';
    const closedPull = closePartOf('merge', {
      outcome: 'ended', summary: failure, report: { pulls: [{ ...PULL_214, state: 'closed' }], via: 'cli', failure },
    });
    expect(stageAsk(onClose(closing([closedPull], { waiting: 'failed' })), 'Codex')).toEqual({
      wait: 'failed',
      tone: 'warning',
      limited: false,
      icon: 'triangle-alert',
      title: 'Pull request #214 was closed without a merge',
      // Close reads on while it waits: what clears the failure on GitHub is said too.
      body: 'Back on Implementation, Codex gets what failed and fixes it, and all three checks run again. '
        + 'Reopen the pull request, and Close goes on by itself.',
      action: 'Send back to Implementation',
      actionIcon: 'undo-2',
      answer: 'close-back',
      primary: true,
      other: { label: 'Close anyway', icon: null, answer: 'close-anyway' },
      subject: '',
      caption: '',
    });
    // CI that failed on the pull request, or on the branch it went into: running it again may clear it.
    for (const pull of [{ ...PULL_214, ci: 'failed' as const }, { ...MERGED_214, mainCi: 'failed' as const }]) {
      const ci = closePartOf('merge', { outcome: 'ended', summary: 'CI failed', report: { pulls: [pull], via: 'cli', failure: 'CI failed.' } });
      expect(stageAsk(onClose(closing([ci], { waiting: 'failed' })), 'Codex')?.body).toBe('Back on Implementation, Codex gets '
        + 'what failed and fixes it, and all three checks run again. If CI passes when it runs again, Close goes on by itself.');
    }
    // Cases that failed on the test environment are what goes back; with Checks off nothing runs again after the fix.
    const envFailed = withStage(closing([MERGED, ENV_FAILED], { waiting: 'failed' }), 'checks', { state: 'skipped' });
    expect(stageAsk(onClose(envFailed), 'Codex')).toMatchObject({
      title: '1 case failed on the test environment',
      body: 'Back on Implementation, Codex gets what failed and fixes it.',
    });

    const unread = closePartOf('merge', {
      outcome: 'waiting', report: { pulls: [PULL_214], via: 'cli', problem: 'GitHub answered 401: the token was revoked', failures: 3 },
    });
    expect(stageAsk(onClose(closing([unread], { waiting: 'merge' })), 'Codex')).toEqual({
      wait: 'merge',
      tone: 'info',
      limited: false,
      icon: 'git-merge',
      title: 'GateRook can’t read the pull request',
      body: 'GitHub answered 401: the token was revoked. Mark the work merged once it is, and Close goes on.',
      action: 'Mark as merged',
      actionIcon: 'check',
      answer: 'mark-merged',
      primary: false,
      other: null,
      subject: '',
      caption: '',
    });

    expect(stageAsk(onClose(closing([MERGED], { waiting: 'environment' })), 'Codex')).toEqual({
      wait: 'environment',
      tone: 'info',
      limited: false,
      icon: 'flask-conical',
      title: 'Ready for the test environment',
      body: 'Pull request #214 is merged. 1 case of the test plan needs the test environment: Codex runs it through the run’s '
        + 'endpoints, and a call that changes a service waits for your approval.',
      action: 'Check on the test environment',
      actionIcon: 'flask-conical',
      answer: 'check-environment',
      primary: true,
      other: null,
      subject: '',
      caption: '',
    });
    const envEnded = closePartOf('environment', { outcome: 'ended', report: { problem: 'The billing endpoint refused the call' } });
    expect(stageAsk(onClose(closing([MERGED, envEnded], { waiting: 'environment' })), 'Codex')).toMatchObject({
      tone: 'warning', icon: 'triangle-alert', title: 'The check on the test environment didn’t finish',
      body: 'The billing endpoint refused the call.', action: 'Check again', actionIcon: 'rotate-cw', answer: 'check-environment',
    });

    const retroEnded = closePartOf('retro', { outcome: 'ended', report: null });
    expect(stageAsk(onClose(closing([MERGED, ENV_PASSED, retroEnded], { waiting: 'retro' })), 'Codex')).toMatchObject({
      tone: 'warning', title: 'The retrospective didn’t finish', body: 'Codex ended its turn without it.',
      action: 'Try again', actionIcon: 'rotate-cw', answer: 'retry-retro', primary: true,
      other: { label: 'Close without a rule', icon: null, answer: 'close-without-rule' },
    });

    expect(stageAsk(onClose(closing([MERGED, ENV_PASSED, RETRO_RULE], { waiting: 'rule' })), 'Codex')).toEqual({
      wait: 'rule',
      tone: 'brand',
      limited: false,
      icon: 'lightbulb',
      title: '1 rule suggested for the project',
      body: '“Run the refund tests against the stage database.” From this task: the stage case caught a retry the local tests missed.',
      action: 'Add to project rules',
      actionIcon: 'plus',
      answer: 'add-rule',
      primary: true,
      other: { label: 'Skip', icon: null, answer: 'skip-rule' },
      subject: '',
      caption: '',
    });

    // The project has the same words already: its one answer closes the task, with nothing to add and nothing to skip.
    const waitingRule = closing([MERGED, ENV_PASSED, RETRO_RULE], { waiting: 'rule' });
    expect(stageAsk(run({ ...onClose(waitingRule), projectRules: { count: 4, max: 30, has: true } }), 'Codex')).toMatchObject({
      tone: 'brand', icon: 'lightbulb', title: 'The project has this rule already',
      body: '“Run the refund tests against the stage database.” PAY gives it to every new run, so there is nothing to add.',
      action: 'Close task', actionIcon: 'check', answer: 'add-rule', primary: true, other: null,
    });
    // As many rules as a project keeps: its settings open to remove one, and Skip still closes the task.
    expect(stageAsk(run({ ...onClose(waitingRule), projectRules: { count: 30, max: 30, has: false } }), 'Codex')).toMatchObject({
      tone: 'brand', title: '1 rule suggested for the project',
      body: '“Run the refund tests against the stage database.” From this task: the stage case caught a retry the local tests '
        + 'missed. PAY has 30 rules for agents, as many as a project keeps. Remove one in Ticket systems to add this one.',
      action: 'Open Ticket systems', actionIcon: 'plug-zap', answer: 'open-rules', primary: true,
      other: { label: 'Skip', icon: null, answer: 'skip-rule' },
    });
    // Room for one more: the plain suggestion.
    expect(stageAsk(run({ ...onClose(waitingRule), projectRules: { count: 29, max: 30, has: false } }), 'Codex'))
      .toMatchObject({ action: 'Add to project rules', answer: 'add-rule' });
    // The project by its name when the issue gives it, as the toasts say it.
    expect(stageAsk(run({ ...onClose(waitingRule), projectRules: { count: 4, max: 30, has: true } }), 'Codex', null, 'Payments')?.body)
      .toBe('“Run the refund tests against the stage database.” Payments gives it to every new run, so there is nothing to add.');
    expect(stageAsk(run({ ...onClose(waitingRule), projectRules: { count: 30, max: 30, has: false } }), 'Codex', null, 'Payments')?.body)
      .toContain(' Payments has 30 rules for agents, as many as a project keeps.');

    // While Close follows the merge, or the agent works on it, nothing is asked; a closed task asks nothing more.
    expect(stageAsk(onClose(closing([MERGED, closePartOf('environment', { outcome: 'working' })])), 'Codex')).toBeNull();
    const closed = closing([MERGED, closePartOf('main', { report: { outcome: 'none' } })], {}, { state: 'done', outcome: 'done' });
    expect(stageAsk(onClose(closed), 'Codex')).toBeNull();
  });

  it('asks nothing while the agent works, on a run that ended, or on one started before stages', () => {
    expect(stageAsk(run({ state: 'working', pipeline: waitingApproval() }), 'Codex')).toBeNull();
    expect(stageAsk(run({ state: 'stopped', pipeline: waitingApproval() }), 'Codex')).toBeNull();
    expect(stageAsk(run({ state: 'idle', pipeline: pipeline('plan-review') }), 'Codex')).toBeNull();
    // The checks run on sessions of their own between the agent's turns: nothing to answer yet.
    expect(stageAsk(run({ state: 'idle', pipeline: afterWork('checks') }), 'Codex')).toBeNull();
    expect(stageAsk(run({ state: 'working', pipeline: afterWork('hand-off') }), 'Codex')).toBeNull();
    expect(stageAsk(run({ state: 'handed-off', pipeline: afterWork('close') }), 'Codex')).toBeNull();
    expect(stageAsk(run({ state: 'idle' }), 'Codex')).toBeNull();
    expect(stageAsk(null, 'Codex')).toBeNull();
  });
});

describe('skippedOpen', () => {
  it('names each stage the person turned off with what nobody did, once for a stage that went off with another', () => {
    expect(skippedOpen(afterWork('hand-off', ['plan-review', 'test-plan']))).toEqual([
      'Plan review, turned off by you: nobody checked the plan before the work',
      'Test plan, turned off by you: no cases were written from the criteria for the tests',
    ]);
    // Plan review goes off with Plan, Findings with Checks: only the stage the person turned off is named.
    expect(skippedOpen(afterWork('hand-off', ['plan', 'plan-review', 'checks', 'findings']))).toEqual([
      'Plan, turned off by you: the work started without a plan',
      'Checks, turned off by you: nobody checked the work',
    ]);
    expect(skippedOpen(afterWork('hand-off'))).toEqual([]);
  });
});

describe('testPlanAsk', () => {
  const implementing = (more: Partial<RunStage>, state: Run['state'] = 'working') =>
    run({ state, pipeline: withStage(pipeline('implementation'), 'test-plan', more) });

  it('asks to try the test plan again when the usage limit stopped it or its session ended without one', () => {
    expect(testPlanAsk(implementing({ outcome: 'limited', endedAt: '2026-10-22T16:00:00Z' }), 'Claude Code', time as TimeService))
      .toEqual({
        wait: 'test-plan',
        tone: 'info',
        limited: true,
        icon: 'gauge',
        title: 'The test plan stopped at Claude Code’s usage limit',
        body: 'Usage resets at 16:00. The work goes on meanwhile, but the checks test by the test plan.',
        action: 'Try again',
        actionIcon: 'rotate-cw',
        answer: 'retry',
        primary: true,
        other: null,
        subject: 'the test plan',
        caption: '',
      });
    expect(testPlanAsk(implementing({ outcome: 'ended' }, 'idle'), 'Codex')).toMatchObject({
      limited: false,
      icon: 'triangle-alert',
      title: 'The test plan’s session ended without one',
      body: 'The work goes on meanwhile, but the checks test by the test plan.',
    });
  });

  it('asks nothing while the test plan is written, waits for a place, is done or off, or once the run stopped', () => {
    for (const outcome of ['working', 'queued'] as const) {
      expect(testPlanAsk(implementing({ outcome }), 'Codex')).toBeNull();
    }
    expect(testPlanAsk(implementing({ state: 'done', outcome: 'done' }), 'Codex')).toBeNull();
    expect(testPlanAsk(run({ state: 'working', pipeline: pipeline('implementation', ['test-plan']) }), 'Codex')).toBeNull();
    expect(testPlanAsk(implementing({ outcome: 'limited' }, 'stopped'), 'Codex')).toBeNull();
    expect(testPlanAsk(run({ state: 'working' }), 'Codex')).toBeNull();
  });
});

@Component({
  imports: [GwRunStageCard],
  template: `<section gwRunStageCard [run]="run()" agent="Claude Code" [planned]="planned()" [stepping]="stepping()"
    [ownChecks]="ownChecks()" [itemsState]="itemsState()" [waitingSince]="waitingSince()" [calls]="calls()" (openLink)="opened.push($event)"></section>`,
})
class Host {
  readonly run = signal<Run>(run({ state: 'working', pipeline: pipeline('brief') }));
  readonly planned = signal<{ readonly steps: readonly PlanStep[]; readonly done: number } | null>(null);
  readonly stepping = signal(false);
  readonly ownChecks = signal<readonly OwnChecks[]>([]);
  readonly itemsState = signal<'loading' | 'error' | 'ready'>('ready');
  readonly waitingSince = signal<string | null>(null);
  readonly calls = signal<readonly ApprovalItem[]>([]);
  readonly opened: HandOffLink[] = [];
}

/** PAY-311's steps on Implementation, as Claude Code marks them: on step 3 of 4. */
const STEPS: { readonly steps: readonly PlanStep[]; readonly done: number } = {
  steps: [
    { text: 'Add a failing test for a retry that succeeds', status: 'done' },
    { text: 'Retry failed webhooks with backoff', status: 'done' },
    { text: 'Choose the retry limit', status: 'current' },
    { text: 'Log the last failure with the refund id', status: 'pending' },
  ],
  done: 2,
};
const TEST_COMMAND = "./gradlew :payments:test --tests '*RefundWebhook*'";
/** A call of the run's agent to one of its services, waiting in Approvals since 12:28. */
const CALL: ApprovalItem = {
  id: 'ap_1',
  tool: 'sql_execute',
  connection: 'orders-db',
  env: 'dev',
  endpoint: 'default',
  client: 'claude-code',
  tokenLabel: null,
  requestedAt: '2026-10-22T12:28:00Z',
  expiresAt: '2026-10-22T12:33:00Z',
  status: 'pending',
  summary: 'UPDATE orders SET state = 1',
  decidedVia: null,
  decidedAt: null,
  commentPolicy: 'optional',
};
/** The commands Claude Code ran this round, as GateRook saw them run. */
const OWN: readonly OwnChecks[] = [
  {
    kind: 'tests', label: 'Tests', more: 0,
    runs: [{ command: TEST_COMMAND, result: 'passed', at: '2026-10-22T12:24:00Z', failedAt: '2026-10-22T12:16:00Z' }],
  },
  {
    kind: 'lint', label: 'Lint', more: 2,
    runs: [
      { command: './gradlew ktlintCheck', result: 'running', at: '2026-10-22T12:26:00Z', failedAt: null },
      { command: 'npx eslint .', result: 'failed', at: '2026-10-21T16:02:00Z', failedAt: null },
    ],
  },
];

describe('GwRunStageCard', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRouter([]), provideKitIcons(), { provide: TimeService, useValue: time }] });
  });

  const squash = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  async function render(r: Run, more: Partial<{
    planned: { readonly steps: readonly PlanStep[]; readonly done: number } | null; stepping: boolean;
    ownChecks: readonly OwnChecks[]; itemsState: 'loading' | 'error' | 'ready'; waitingSince: string | null;
    calls: readonly ApprovalItem[];
  }> = {}) {
    const fixture = TestBed.createComponent(Host);
    fixture.componentInstance.run.set(r);
    if (more.planned !== undefined) fixture.componentInstance.planned.set(more.planned);
    if (more.stepping !== undefined) fixture.componentInstance.stepping.set(more.stepping);
    if (more.ownChecks !== undefined) fixture.componentInstance.ownChecks.set(more.ownChecks);
    if (more.itemsState !== undefined) fixture.componentInstance.itemsState.set(more.itemsState);
    if (more.waitingSince !== undefined) fixture.componentInstance.waitingSince.set(more.waitingSince);
    if (more.calls !== undefined) fixture.componentInstance.calls.set(more.calls);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    return {
      el,
      host: fixture.componentInstance,
      /** The header's action, and the rows of the body's list, each as its key and its value. */
      action: () => el.querySelector<HTMLButtonElement>('.gw-card__actions button'),
      rows: () => [...el.querySelectorAll('.gw-card__body .gw-kv__row')].map((r) => [
        squash(r.querySelector('dt')?.textContent), squash(r.querySelector('dd')?.textContent),
      ]),
      did: () => [...el.querySelectorAll('[aria-label="What GateRook did"] li')].map((li) => squash(li.textContent)),
      title: () => squash(el.querySelector('#tk-stage-t')?.textContent),
      description: () => squash(el.querySelector('.gw-card__description')?.textContent),
      body: () => squash(el.querySelector('.gw-card__body')?.textContent),
      /** The column headings of the card's table. */
      heads: () => [...el.querySelectorAll('thead th')].map((th) => squash(th.textContent)),
      /** The rows of a section's list, each as its key and its value. */
      kv: (id: string) => [...el.querySelectorAll(`[aria-labelledby="${id}"] .gw-kv__row`)].map((r) => [
        squash(r.querySelector('dt')?.textContent), squash(r.querySelector('dd')?.textContent),
      ]),
    };
  }

  it('names the stage the run is on and says what shows there once the agent reports it', async () => {
    const brief = await render(run({ state: 'working', pipeline: pipeline('brief') }));
    expect(brief.title()).toBe('Brief');
    expect(brief.description()).toBe('Claude Code is writing it, started 1 min ago');
    expect(brief.body()).toContain('The brief shows here when it is done');
    expect(brief.el.querySelector('time')?.getAttribute('datetime')).toBe('2026-10-22T12:05:00Z');

    const plan = await render(run({ state: 'working', pipeline: pipeline('plan') }));
    expect(plan.title()).toBe('Plan');
    expect(plan.description()).toBe('Claude Code is making it from the brief');
    expect(plan.body()).toContain('The plan shows here when it is done');

    const missing = await render(run({ state: 'idle', pipeline: pipeline('plan', [], { waiting: 'plan' }) }));
    expect(missing.description()).toBe('Claude Code ended its turn without it');
  });

  it('on Plan review, has the verdict, its note and the plan it checked, and says that it waits for you', async () => {
    const { title, description, el } = await render(run({ state: 'idle', pipeline: waitingApproval() }));
    expect(title()).toBe('Plan review');
    expect(description()).toBe('Checked by a separate session of Claude Code at 12:11 · waits for your approval');
    expect(squash(el.querySelector('#tk-stage-verdict')?.textContent)).toBe('No blockers 1 note: Cap the total wait.');
    expect(el.querySelector('[aria-label="Notes of the review"]')).toBeNull();
    expect(squash(el.querySelector('#tk-stage-plan-t')?.textContent)).toBe('The plan · 3 steps');
    expect(el.querySelectorAll('gw-stage-report ol li')).toHaveLength(3);

    const checking = await render(run({ state: 'idle', pipeline: withStage(pipeline('plan-review'), 'plan', { report: PLAN_REPORT }) }));
    expect(checking.description()).toBe('A separate session of Claude Code is checking it');
    expect(checking.el.querySelector('.gw-badge')).toBeNull();

    const never = await render(run({
      state: 'idle',
      pipeline: waitingApproval({ summary: null, report: null, outcome: null, rounds: 0, endedAt: null }),
    }));
    expect(never.description()).toBe('The plan wasn’t reviewed · waits for your approval');

    // Its session waits for a place, or stopped at the usage limit: the person tries again from the alert.
    const queued = await render(run({
      state: 'idle',
      pipeline: withStage(withStage(pipeline('plan-review'), 'plan', { report: PLAN_REPORT }), 'plan-review', { outcome: 'queued' }),
    }));
    expect(queued.description()).toBe('Queued: this account already runs 3 sessions');
    const limited = await render(run({ state: 'idle', pipeline: limitedReview() }));
    expect(limited.description()).toBe('The review stopped at Claude Code’s usage limit');
    expect(limited.el.querySelector('.gw-badge')).toBeNull();
    expect(squash(limited.el.querySelector('#tk-stage-plan-t')?.textContent)).toBe('The plan · 3 steps');
  });

  it('only offers a review override while the review or its blocked revision is pending', async () => {
    const reviewing = { ...waitingApproval(), waiting: null };
    for (const state of ['stopped', 'starting', 'interrupted', 'handed-off', 'failed', 'ready'] as const) {
      const { el } = await render(run({ state, pipeline: reviewing }));
      expect(el.querySelector('[aria-controls="tk-skip-review"]'), state).toBeNull();
    }
    const superseded = withStage(
      { ...waitingApproval({ report: { verdict: 'blockers', blockers: ['Add a retry limit'] } }), stage: 'plan', waiting: 'plan' },
      'plan', { endedAt: '2026-10-22T12:14:00Z' },
    );
    for (const p of [waitingApproval(), superseded, pipeline('plan-review', ['plan-review']), pipeline('plan'), pipeline('implementation')]) {
      const { el } = await render(run({ state: 'idle', pipeline: p }));
      expect(el.querySelector('[aria-controls="tk-skip-review"]'), p.stage).toBeNull();
    }
  });

  it('on Plan again after the review, says what it found and shows the plan being revised', async () => {
    const p = withStage(
      withStage(pipeline('plan', [], { risk: 'medium' }), 'plan', { rounds: 1, report: PLAN_REPORT }),
      'plan-review',
      { rounds: 1, summary: '1 blocker', report: { verdict: 'blockers', blockers: ['The retry has no limit'] } },
    );
    const { description, el } = await render(run({ state: 'working', pipeline: p }));
    expect(description()).toBe('Claude Code is revising it');
    expect(squash(el.querySelector('#tk-stage-verdict')?.textContent)).toBe('1 blocker The retry has no limit');
    expect(squash(el.querySelector('#tk-stage-plan-t')?.textContent)).toBe('The plan before · 3 steps');

    const owed = await render(run({ state: 'idle', pipeline: { ...p, waiting: 'plan' } }));
    expect(owed.description()).toBe('Claude Code ended its turn without revising it');
  });

  it('lists the review’s notes, or the blockers it sent the plan back with, one to a line when there are several', async () => {
    const notes = ['Cap the total wait.', 'Name the lease in the log.', 'Test a retry after a slow success.'];
    const { el } = await render(run({
      state: 'idle',
      pipeline: waitingApproval({ summary: 'No blockers, 3 notes', report: { verdict: 'no-blockers', notes } }),
    }));
    expect(squash(el.querySelector('#tk-stage-verdict')?.textContent)).toBe('No blockers 3 notes:');
    const listed = [...el.querySelectorAll('[aria-label="Notes of the review"] li')].map((li) => squash(li.textContent));
    expect(listed).toEqual(['1. Cap the total wait.', '2. Name the lease in the log.', '3. Test a retry after a slow success.']);

    const blockers = ['The retry has no limit.', 'A whole-cent float under-refunds.'];
    const back = withStage(
      withStage(pipeline('plan', [], { risk: 'medium' }), 'plan', { rounds: 1, report: PLAN_REPORT }),
      'plan-review',
      { rounds: 1, summary: '2 blockers', report: { verdict: 'blockers', blockers, notes } },
    );
    const sent = await render(run({ state: 'working', pipeline: back }));
    // The blockers are what sent it back: its notes stay in the task file.
    expect(squash(sent.el.querySelector('#tk-stage-verdict')?.textContent)).toBe('2 blockers');
    const found = [...sent.el.querySelectorAll('[aria-label="Blockers the review found"] li')].map((li) => squash(li.textContent));
    expect(found).toEqual(['1. The retry has no limit.', '2. A whole-cent float under-refunds.']);
    expect(sent.el.querySelector('[aria-label="Notes of the review"]')).toBeNull();
  });

  it('on Implementation, has the agent’s steps with a progress bar, and says which step waits for you since when', async () => {
    const working = run({ state: 'working', pipeline: pipeline('implementation', [], { risk: 'medium' }) });
    const on = await render(working, { planned: STEPS, stepping: true });
    expect(on.title()).toBe('Implementation');
    expect(on.description()).toBe('Claude Code · step 3 of 4');
    expect(squash(on.el.querySelector('#tk-stage-steps-n')?.textContent)).toBe('2 of 4 steps done');
    const bar = on.el.querySelector('[role="progressbar"]')!;
    expect([bar.getAttribute('aria-valuenow'), bar.getAttribute('aria-valuemax')]).toEqual(['2', '4']);
    const steps = () => [...on.el.querySelectorAll('ol li')].map((li) => squash(li.textContent));
    expect(steps()).toEqual([
      'Add a failing test for a retry that succeeds, done',
      'Retry failed webhooks with backoff, done',
      'Choose the retry limit, in progress',
      'Log the last failure with the refund id, not done yet',
    ]);
    expect(on.el.querySelector('[aria-current="step"] .gw-spinner')).not.toBeNull();

    // A question or a request: the step waits for you, since the time it was asked.
    const asked = await render({ ...working, waiting: 'question' }, { planned: STEPS, waitingSince: '2026-10-22T12:27:40Z' });
    expect(asked.description()).toBe('Claude Code · step 3 of 4 · waiting for your answer since 12:27');
    expect(squash(asked.el.querySelector('[aria-current="step"]')?.textContent)).toBe('Choose the retry limit, waiting for your answer');
    const calls = await render({ ...working, approvals: 2 }, { planned: STEPS, waitingSince: '2026-10-22T12:29:12Z' });
    expect(calls.description()).toBe('Claude Code · step 3 of 4 · waiting for your approval since 12:29');
    expect(squash(calls.el.querySelector('[aria-current="step"]')?.textContent)).toBe('Choose the retry limit, waiting for your approval');

    // Stopped by you: where it stopped; all done: the bar says so.
    const stopped = await render({ ...working, state: 'stopped' }, { planned: STEPS });
    expect(stopped.description()).toBe('Claude Code · stopped by you at step 3 of 4');
    expect(squash(stopped.el.querySelector('#tk-stage-steps-n')?.textContent)).toBe('2 of 4 steps done, stopped in step 3');
    expect(squash(stopped.el.querySelector('[aria-current="step"]')?.textContent)).toBe('Choose the retry limit, stopped here');
    const all = { steps: STEPS.steps.map((x) => ({ ...x, status: 'done' as const })), done: 4 };
    const finished = await render({ ...working, state: 'idle', pipeline: { ...working.pipeline!, waiting: 'work' } }, { planned: all });
    expect(finished.description()).toBe('Claude Code · all 4 steps done · ended its turn without the report');
    expect(squash(finished.el.querySelector('#tk-stage-steps-n')?.textContent)).toBe('All 4 steps done');
    expect(finished.el.querySelector('.gw-progress--success')).not.toBeNull();

    // A later round fixes what the checks found; before the agent lists its steps, the card says where they show.
    const fixes = await render(run({ state: 'working', pipeline: afterWork('implementation', [], { round: 2 }) }));
    expect(fixes.description()).toBe('Claude Code · fixes of round 2 · working');
    expect(fixes.body()).toContain('Claude Code hasn’t listed its steps yet. They show here as it marks them with its plan or to-do tool.');
    expect(fixes.el.querySelector('[role="progressbar"]')).toBeNull();
  });

  it('on Implementation, has the agent’s own checks as GateRook saw them run, or says none ran yet', async () => {
    const working = run({ state: 'working', pipeline: pipeline('implementation') });
    const { el } = await render(working, { planned: STEPS, ownChecks: OWN });
    // Each command on a line of its own.
    const lines = (dd: Element | null) => squash([...(dd?.childNodes ?? [])].map((n) => (n.nodeName === 'BR' ? ' ' : n.nodeType === Node.COMMENT_NODE ? '' : n.textContent)).join(''));
    expect([...el.querySelectorAll('[aria-labelledby="tk-stage-own-t"] .gw-kv__row')].map((r) => [
      squash(r.querySelector('dt')?.textContent), lines(r.querySelector('dd')),
    ])).toEqual([
      ['Tests', `${TEST_COMMAND} failed at 12:16, then passed at 12:24`],
      ['Lint', './gradlew ktlintCheck running since 12:26 npx eslint . failed on Oct 21 and 2 more in the conversation'],
    ]);
    expect(squash(el.querySelector('[aria-labelledby="tk-stage-own-t"] .gw-text-caption')?.textContent)).toBe(
      'Results of the commands Claude Code ran in its worktree, as GateRook saw them run.',
    );
    expect(el.querySelectorAll('[aria-labelledby="tk-stage-own-t"] time')[1].getAttribute('datetime')).toBe('2026-10-22T12:24:00Z');

    const none = await render(working, { planned: STEPS });
    expect(squash(none.el.querySelector('[aria-labelledby="tk-stage-own-t"]')?.textContent)).toBe(
      'Its own checks None yet. The tests, lint, types and build Claude Code runs in its worktree show here as GateRook sees them run.',
    );
  });

  it('on Implementation, says that the steps and its own checks load with the conversation, or that they didn’t', async () => {
    const asked = { ...run({ state: 'working', pipeline: pipeline('implementation') }), waiting: 'question' as const };
    const shown = (el: HTMLElement) => [
      squash(el.querySelector('.gw-card__body > p')?.textContent),
      squash(el.querySelector('[aria-labelledby="tk-stage-own-t"]')?.textContent),
    ];
    // Both come from the conversation: before it is read, neither says the agent hasn't any.
    const loading = await render(asked, { itemsState: 'loading' });
    expect(loading.description()).toBe('Claude Code · waiting for your answer');
    expect(shown(loading.el)).toEqual(['Loading the steps…', 'Its own checks Loading the checks…']);
    const failed = await render(asked, { itemsState: 'error' });
    expect(shown(failed.el)).toEqual([
      'Couldn’t read the steps: the conversation didn’t load.',
      'Its own checks Couldn’t read them: the conversation didn’t load.',
    ]);
    // What an earlier read brought stays when a later one fails.
    const kept = await render(asked, { itemsState: 'error', planned: STEPS, ownChecks: OWN });
    expect(kept.el.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(kept.kv('tk-stage-own-t')).toHaveLength(2);
  });

  it('puts the calls of the run that wait in Approvals first in its card, each with Review there', async () => {
    const working = run({ state: 'working', approvals: 1, pipeline: pipeline('implementation') });
    const { el } = await render(working, { planned: STEPS, waitingSince: CALL.requestedAt, calls: [CALL] });
    const list = el.querySelector('[aria-label="Requests of this run in Approvals, 1"]')!;
    // Before what the stage shows: the person's turn comes first.
    expect(el.querySelector('.gw-card__body')!.firstElementChild).toBe(list);
    expect(list.querySelector('a')!.getAttribute('href')).toBe('/approvals/ap_1');
    // The run is the agent's: its rows don't repeat who asked.
    expect(squash(list.querySelector('.gw-approval-request__title')!.textContent)).toBe(
      'sql_execute on orders-db environment dev',
    );
    expect(squash(el.querySelector('.gw-card__description')?.textContent)).toBe(
      'Claude Code · step 3 of 4 · waiting for your approval since 12:28',
    );

    const none = await render(working, { planned: STEPS });
    expect(none.el.querySelector('[aria-label^="Requests of this run in Approvals"]')).toBeNull();
  });

  it('on Checks, has the round’s three checks as far as they got, and what earlier rounds sent back', async () => {
    const writing = withStage(afterWork('checks'), 'test-plan', { state: 'current', outcome: 'working', summary: null, report: null });
    const waits = await render(run({ state: 'idle', pipeline: writing }));
    expect(waits.title()).toBe('Checks');
    expect(waits.description()).toBe('Round 1 of 3 · waits for the test plan');
    expect(waits.body()).toBe(
      'Tests by the test plan, a code review and a security review start once the test plan is written: the tests check its cases.',
    );
    // Written, or off: the moment before the three sessions start.
    const starting = await render(run({ state: 'idle', pipeline: afterWork('checks') }));
    expect(starting.description()).toBe('Round 1 of 3 · starting');
    expect(starting.body()).toBe('Tests by the test plan, a code review and a security review start now: the tests check its cases.');
    const untested = await render(run({ state: 'idle', pipeline: afterWork('checks', ['test-plan']) }));
    expect(untested.body()).toBe('Tests, a code review and a security review start now.');
    // Work that asks before a command: the tests check can't ask, so it reads and runs nothing.
    const asking = await render(run({ state: 'idle', pipeline: afterWork('checks', [], { workMode: 'ask' }) }));
    expect(asking.body()).toBe(
      'Tests by the test plan, a code review and a security review start now: the tests check its cases. In this run’s mode no command runs without you, so the tests check reads the tests and runs none.',
    );
    // The reviewed plan's mode counts, not the mode the run started in.
    const planned = await render(run({ state: 'idle', mode: 'ask', pipeline: afterWork('checks') }));
    expect(planned.body()).toBe('Tests by the test plan, a code review and a security review start now: the tests check its cases.');

    const going = { outcome: 'working', report: null, summary: null, endedAt: null } as const;
    const queued = { outcome: 'queued', report: null, summary: null, startedAt: null, endedAt: null } as const;
    const round = withStage(afterWork('checks'), 'checks', { parts: checks(1, { 'code-review': going, security: queued }) });
    const { description, el } = await render(run({ state: 'idle', pipeline: round }));
    expect(description()).toBe('Three separate sessions of Claude Code, at the same time · round 1 of 3');
    const rows = [...el.querySelectorAll('tbody tr')].map((r) => squash(r.textContent));
    expect(rows).toEqual([
      'Tests, by the test plan Passed 3 of 3 cases passed',
      'Code review Checking',
      'Security Queued This account already runs 3 sessions',
    ]);
    expect([...el.querySelectorAll('thead th')].map((th) => squash(th.textContent))).toEqual(['Check', 'Round 1 · 12:30']);

    // Round 2: round 1 sent its findings back, and only this round's checks show.
    let second = withStage(afterWork('checks', [], { round: 2 }), 'checks', { parts: [...checks(1), ...checks(2, { security: going })] });
    second = withStage(second, 'findings', {
      parts: [{ round: 1, part: 'main', outcome: 'done', summary: '2 findings went back to Implementation', report: { round: 1, findings: [], back: 'implementation' } }],
    });
    const later = await render(run({ state: 'idle', pipeline: second }));
    expect(later.description()).toBe('Three separate sessions of Claude Code, at the same time · round 2 of 3');
    expect(later.heads()).toEqual(['Check', 'Round 2 · 12:30']);
    expect(later.body()).toContain('Round 1: 2 findings went back to Implementation.');

    // With Findings off nothing goes back, so there is no limit of rounds to count against.
    const counted = await render(run({ state: 'idle', pipeline: withStage(afterWork('checks', ['findings']), 'checks', { parts: checks(1) }) }));
    expect(counted.description()).toBe('Three separate sessions of Claude Code, at the same time · round 1');
  });

  it('on Findings after the last round, has what is still open and the rounds each check failed in', async () => {
    const found = (finding: string) => ({ report: { verdict: 'findings', findings: [{ finding, cause: 'implementation' }], evidence: [] } }) as const;
    let p = afterWork('findings', [], { waiting: 'rounds', round: 3 });
    p = withStage(p, 'checks', {
      state: 'done',
      parts: [1, 2, 3].flatMap((n) => checks(n, { 'code-review': found('The order is logged at debug') })),
    });
    const open = { round: 3, findings: [{ finding: 'The order is logged at debug', cause: 'implementation', from: 'code-review', evidence: 'retry.ts:42' }] } as const;
    p = withStage(p, 'findings', {
      state: 'current', outcome: 'waiting', summary: 'Stopped after 3 rounds · 1 finding left', report: open,
      parts: [
        { round: 1, part: 'main', outcome: 'done', report: { ...open, round: 1, back: 'implementation' } },
        { round: 2, part: 'main', outcome: 'done', report: { ...open, round: 2, back: 'implementation' } },
        { round: 3, part: 'main', outcome: 'waiting', startedAt: '2026-10-22T13:05:00Z', endedAt: null, report: open },
      ],
    });
    const { title, description, heads, el } = await render(run({ state: 'idle', pipeline: p }));
    expect(title()).toBe('Findings');
    expect(description()).toBe('Round 3 of 3 · 1 finding left · stopped at 13:05');
    expect(heads()).toEqual(['Finding', 'From', 'Cause', 'Failed in']);
    // Each cell, its pieces apart: the finding and, under it, what shows it.
    const cells = [...el.querySelectorAll('tbody tr')].map((r) =>
      [...r.children].map((c) => squash([...c.childNodes].filter((n) => n.nodeType !== Node.COMMENT_NODE).map((n) => n.textContent).join(' '))));
    expect(cells).toEqual([['The order is logged at debug retry.ts:42', 'Code review', 'The code', 'Rounds 1, 2 and 3']]);
  });

  it('on Hand off, has what changed, how it was checked and what is still open, before your decision', async () => {
    const passed = withStage(afterWork('hand-off', ['plan-review']), 'checks', { parts: checks(1) });
    const { title, description, kv, el } = await render(run({ state: 'idle', pipeline: passed }));
    expect(title()).toBe('Hand off');
    // Ready once the last check ended (12:34), not when the work was reported (12:29).
    expect(description()).toBe('Prepared by Claude Code at 12:34 · your decision');
    expect(squash(el.querySelector('[aria-labelledby="tk-stage-what-t"]')?.textContent)).toBe(
      'What changed A failed refund webhook is sent again 3 times with backoff; after the last try the refund id is logged. '
        + 'Claude Code’s summary, unverified',
    );
    expect(kv('tk-stage-checked-t')).toEqual([
      ['Checks', 'All 3 checks passed'],
      ['Tests, by the test plan', 'Passed 3 of 3 cases passed'],
      ['Code review', 'Passed Nothing to change'],
      ['Security', 'Passed Nothing to change'],
      ['Its own checks', 'npm test -- refunds passed, 14 passed'],
    ]);
    expect(kv('tk-stage-open-t')).toEqual([
      ['Skipped', 'Plan review, turned off by you: nobody checked the plan before the work'],
      ['Risks', '1 case of the test plan needs the test environment: it runs after the merge, at Close'],
      ['Its open points', 'The backoff stops at 30 s.'],
      ['Rollback', 'Revert the commit.'],
      ['Documents', 'docs/refunds.md'],
    ]);
    // Cases on the test environment that Close won't run, and none without a test plan.
    const staged = { ...TEST_PLAN_REPORT, cases: TEST_PLAN_REPORT.cases.map((c) => ({ ...c, where: 'test-environment' as const })) };
    const unrun = await render(run({
      state: 'idle',
      pipeline: withStage(withStage(afterWork('hand-off', ['close']), 'test-plan', { report: staged }), 'checks', { parts: checks(1) }),
    }));
    expect(unrun.kv('tk-stage-open-t')).toContainEqual(
      ['Risks', '3 cases of the test plan need the test environment, and Close, which runs them after the merge, is off'],
    );
    const untested = await render(run({
      state: 'idle', pipeline: withStage(afterWork('hand-off', ['test-plan']), 'checks', { parts: checks(1) }),
    }));
    expect(untested.kv('tk-stage-open-t').map(([key]) => key)).not.toContain('Risks');
    // With the checks off, the work waits for the hand-off while a session still writes the test plan.
    const writing = { state: 'current', outcome: 'working', summary: null, report: null } as const;
    const early = await render(run({ state: 'idle', pipeline: withStage(afterWork('hand-off', ['checks']), 'test-plan', writing) }));
    expect(early.kv('tk-stage-open-t')).toContainEqual(
      ['Risks', 'The test plan is still being written: hand off after it, or Close has no cases to run on the test environment'],
    );
    const unclosed = await render(run({
      state: 'idle', pipeline: withStage(afterWork('hand-off', ['checks', 'close']), 'test-plan', writing),
    }));
    expect(unclosed.kv('tk-stage-open-t')).toContainEqual(
      ['Risks', 'The test plan is still being written: a hand-off now ends it without one'],
    );

    // With Findings off, what the checks found is still open, under who found it.
    const found = { report: { verdict: 'findings', findings: [{ finding: 'The order is logged at debug', cause: 'implementation' }], evidence: [] } } as const;
    const open = await render(run({
      state: 'idle',
      pipeline: withStage(afterWork('hand-off', ['findings']), 'checks', { parts: checks(1, { 'code-review': found }) }),
    }));
    expect(open.kv('tk-stage-checked-t')[0]).toEqual(['Checks', 'Findings is off for this run, so 1 finding from the checks is still open']);
    expect(open.kv('tk-stage-checked-t')[2]).toEqual(['Code review', '1 finding The order is logged at debug']);
    expect(open.kv('tk-stage-open-t')).toContainEqual(['Findings', 'Code review: The order is logged at debug']);
  });

  it('keeps skipped checks and open findings visible at hand-off', async () => {
    const skipped = { outcome: 'skipped', report: null } as const;
    const finding = { finding: 'Retries can send the same refund twice', cause: 'implementation', from: 'code-review' } as const;
    const parts = checks(1, { tests: skipped, security: skipped, 'code-review': {
      report: { verdict: 'findings', findings: [finding], evidence: [] },
    } });
    const p = withStage(afterWork('hand-off'), 'checks', { outcome: 'skipped', parts });
    const r = run({ state: 'idle', pipeline: withStage(p, 'findings', {
      outcome: 'skipped', report: { round: 1, findings: [finding] },
    }) });
    const { kv } = await render(r);
    expect(kv('tk-stage-checked-t')).toContainEqual(['Tests, by the test plan', 'Skipped']);
    expect(kv('tk-stage-open-t')).toContainEqual(['Findings', 'Code review: Retries can send the same refund twice']);
    expect(stageAsk(r, 'Codex')).toMatchObject({ tone: 'warning', title: 'Ready for review, with open findings',
      body: 'You skipped 2 checks. 1 finding is still open. Nothing has left this computer.' });
    const limited = withStage(p, 'test-plan', { state: 'current', outcome: 'limited', report: null });
    const paused = await render(run({ state: 'idle', pipeline: limited }));
    expect(paused.kv('tk-stage-open-t')).toContainEqual(['Risks',
      'The test plan stopped at the usage limit. Handing off now leaves Close without cases for the test environment']);
  });

  it('on Close, says what it waits for, opens the pull request and says what stays until the merge', async () => {
    const { title, description, action, rows, host } = await render(run({ state: 'handed-off', handoff: HANDED_OFF, pipeline: handedOff() }));
    expect(title()).toBe('Close');
    expect(description()).toBe('Waits for pull request #214 to be merged');
    expect(squash(action()?.textContent)).toBe('Open pull request #214 (opens in your browser)');
    expect(rows()).toEqual([
      ['Test environment', 'Starts after the merge: 1 case of the test plan runs there'],
      ['Retrospective', 'After that: what this task adds to the project’s rules'],
      ['Until then', 'The worktree stays, and PAY-311 stays In Review in Jira'],
    ]);
    action()!.click();
    expect(host.opened).toEqual([{ folderId: 'repo_1', kind: 'pull-request', label: 'Open pull request #214' }]);

    // The compare page is where the person opens the pull request GateRook couldn't.
    const compare = await render(run({ state: 'handed-off', handoff: COMPARE_ONLY, pipeline: handedOff(COMPARE_ONLY) }));
    expect(compare.description()).toBe('Waits for the pull request to be opened and merged');
    expect(squash(compare.action()?.textContent)).toBe('Open the compare page (opens in your browser)');
    expect(compare.rows().at(-1)).toEqual(['Until then', 'The worktree stays']);

    // The person opened it from there since: the pull request Close found is what opens.
    const found = closePartOf('merge', {
      outcome: 'waiting', report: { pulls: [{ ...PULL_214, number: 215, url: 'https://github.com/acme/payments-api/pull/215' }], via: 'cli' },
    });
    const opened = await render(run({ state: 'handed-off', handoff: COMPARE_ONLY, pipeline: withStage(handedOff(COMPARE_ONLY), 'close', { parts: [found] }) }));
    expect(squash(opened.action()?.textContent)).toBe('Open pull request #215 (opens in your browser)');
    opened.action()!.click();
    expect(opened.host.opened).toEqual([{ folderId: 'repo_1', kind: 'pull-request', label: 'Open pull request #215' }]);

    // Marked merged with none open: the compare page has nothing left to open.
    const marked = closePartOf('merge', { report: { pulls: [], via: 'marked' } });
    const merged = await render(run({
      state: 'handed-off', handoff: COMPARE_ONLY,
      pipeline: { ...withStage(handedOff(COMPARE_ONLY), 'close', { parts: [marked] }), waiting: 'environment' },
    }));
    expect(merged.action()).toBeNull();

    // Two repositories: their pull requests are a row of the list, and nothing stands in the header.
    const repos = [
      HANDED_OFF.repositories![0],
      { ...HANDED_OFF.repositories![0], id: 'repo_2', folderDisplay: '~/code/web', pullRequestUrl: 'https://github.com/acme/web/pull/88' },
    ];
    const two = { ...HANDED_OFF, repositories: repos };
    const both = await render(run({ state: 'handed-off', handoff: two, pipeline: handedOff(two, ['test-plan']), trackerKind: 'github' }));
    expect(both.description()).toBe('Waits for 2 pull requests to be merged');
    expect(both.action()).toBeNull();
    expect(both.rows().map(([key]) => key)).toEqual(['Pull requests', 'Test environment', 'Retrospective', 'Until then']);
    expect([...both.el.querySelectorAll('.gw-kv__value button')].map((b) => squash(b.textContent))).toEqual([
      'Open pull request #214 · ~/code/payments-api (opens in your browser)',
      'Open pull request #88 · ~/code/web (opens in your browser)',
    ]);
    expect(both.rows().slice(1)).toEqual([
      ['Test environment', 'Nothing runs there: Test plan is off for this run'],
      ['Retrospective', 'After that: what this task adds to the project’s rules'],
      ['Until then', 'The worktree stays'],
    ]);
  });

  it('on Close after the merge, says when it was merged and whose step is next, part by part', async () => {
    const merged = await render(onClose(closing([MERGED], { waiting: 'environment' })));
    expect(merged.title()).toBe('Close');
    expect(merged.description()).toBe('Merged at 13:10 · the next step is yours');
    expect(merged.rows()).toEqual([
      ['Pull request', '#214 merged into main · 13:10'],
      ['CI', 'Passed on main'],
      ['Test environment', '1 case of the test plan waits for your start'],
      ['Retrospective', 'After that: what this task adds to the project’s rules'],
      ['Until then', 'The worktree stays, and PAY-311 stays In Review in Jira'],
    ]);
    // The branch is code, apart from the words around it; each time is a <time> with its moment.
    const value = merged.el.querySelector('.gw-kv__value')!;
    expect(value.querySelector('.gw-mono')?.textContent).toBe('main');
    expect(value.querySelector('time')?.getAttribute('datetime')).toBe('2026-10-22T13:10:00Z');
    expect(value.querySelector('svg')?.getAttribute('class')).toContain('gw-fg-success');

    const working = await render(onClose(closing([MERGED, closePartOf('environment', { outcome: 'working', startedAt: '2026-10-22T13:15:00Z' })])));
    expect(working.description()).toBe('Merged at 13:10 · Claude Code is checking it on the test environment');
    expect(working.rows()[2]).toEqual(['Test environment', 'Claude Code is checking 1 case · started 13:15']);
    const stopped = await render(run({ state: 'stopped', pipeline: closing([MERGED, closePartOf('environment', { outcome: 'working' })]) }));
    expect(stopped.description()).toBe('Stopped by you');
    expect(stopped.rows()[2]).toEqual(['Test environment', 'Stopped by you']);

    // The kit's state: the rule the retrospective suggests is the last step, and the card says what closes the task.
    const rule = await render(onClose(closing([MERGED, ENV_PASSED, RETRO_RULE], { waiting: 'rule' })));
    expect(rule.description()).toBe('Merged at 13:10 · the last step is yours');
    expect(rule.rows().slice(2)).toEqual([
      ['Test environment', '1 case passed on the test environment · 13:21'],
      ['Retrospective', '1 rule suggested at 13:28, waits for you'],
      ['Closes', 'When you add or skip the rule. Its status in Jira stays yours to move.'],
    ]);
  });

  it('on Close after a failure, says it waits for your decision and what failed, under what showed it', async () => {
    const failed = await render(onClose(closing([MERGED, ENV_FAILED], { waiting: 'failed' })));
    expect(failed.description()).toBe('Close failed · waits for your decision');
    expect(failed.rows()[2][0]).toBe('Test environment');
    expect(failed.rows()[2][1]).toMatch(/^1 case failed on the test environment · 13:21/);
    // Each failed case on a line of its own, under the row's text, with what showed it.
    const lines = [...failed.el.querySelectorAll('.gw-kv__value .gw-fg-secondary')];
    expect(lines.map((l) => squash(l.textContent))).toEqual([
      'A refund on stage reaches the customer after a failure: The webhook went out once.',
    ]);
    expect(lines[0].previousElementSibling?.tagName).toBe('BR');
    expect(failed.el.querySelector('.gw-kv__value svg.gw-fg-danger')).not.toBeNull();
  });

  it('once closed, says when and how, and that the worktree stays until you discard the run', async () => {
    const main = closePartOf('main', { endedAt: '2026-10-22T13:30:00Z', report: { outcome: 'added', rule: 'Run the refund tests against the stage database' } });
    const closed = await render(onClose(closing([MERGED, ENV_PASSED, RETRO_RULE, main], {}, { state: 'done', outcome: 'done' })));
    expect(closed.description()).toBe('Closed at 13:30 · 1 rule added to the project');
    expect(closed.rows().slice(-2)).toEqual([
      ['Retrospective', 'Added to the project’s rules: “Run the refund tests against the stage database.”'],
      ['Worktree', 'Stays until you discard the run'],
    ]);
    // The pull request stays a click away.
    expect(squash(closed.action()?.textContent)).toBe('Open pull request #214 (opens in your browser)');
  });

  it('after the hand-off, keeps the card named Hand off with what GateRook did when Close is off or the pull request was left out', async () => {
    const off = await render(run({ state: 'handed-off', handoff: HANDED_OFF, pipeline: handedOff(HANDED_OFF, ['close']) }));
    expect(off.title()).toBe('Hand off');
    expect(off.description()).toBe('Handed off by you at 12:40 · pull request #214');
    expect(off.did()).toEqual([
      'Pushed gaterook/pay-311, done', 'Opened pull request #214, done', 'Commented on PAY-311, done', 'Moved it to In Review, done',
    ]);
    expect(squash(off.action()?.textContent)).toBe('Open pull request #214 (opens in your browser)');
    expect(off.body()).toContain('The worktree stays until you discard the run.');

    const leftOut = await render(run({ state: 'handed-off', handoff: LEFT_OUT, pipeline: handedOff(LEFT_OUT) }));
    expect(leftOut.title()).toBe('Hand off');
    expect(leftOut.description()).toBe('Handed off by you at 12:40 · the pull request was left out');
    expect(leftOut.did()).toEqual(['Pushed gaterook/pay-311, done']);
    expect(leftOut.action()).toBeNull();

    // Merged on this computer with Close off: who merged what, and no decision left.
    const here = await render(run({ state: 'handed-off', pipeline: mergedLocally('agent', ['close']) }));
    expect(here.title()).toBe('Hand off');
    expect(here.description()).toBe('Merged by Claude Code on this computer at 12:40');
    expect(here.did()).toEqual(['Merged gaterook/pay-311 into main, done']);
    expect(here.action()).toBeNull();
    expect(here.body()).toContain('The worktree stays until you discard the run.');
    // Pushed with the pull request left out before: both steps, the push first.
    const both = await render(run({ state: 'handed-off', handoff: LEFT_OUT, pipeline: mergedLocally(undefined, ['close']) }));
    expect(both.description()).toBe('Merged by you on this computer at 12:40');
    expect(both.did()).toEqual(['Pushed gaterook/pay-311, done', 'Merged gaterook/pay-311 into main, done']);
  });
});
