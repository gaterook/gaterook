import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Run, RunStage } from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { GwRunStageCard, HandOffLink, skippedOpen, stageAsk, testPlanAsk } from './run-stage-card';
import {
  COMPARE_ONLY, HANDED_OFF, LEFT_OUT, PLAN_REPORT, TEST_PLAN_REPORT, afterWork, check, checks, handedOff, limitedReview,
  pipeline, run, waitingApproval, withStage,
} from './task.fixtures';

const time: Partial<TimeService> = {
  iso: (t) => t ?? '',
  absolute: (t) => t ?? '',
  relative: (t) => (t ? '1 min ago' : ''),
  clock: (t) => t?.slice(11, 16) ?? '',
  date: (t) => (t?.startsWith('2026-10-22') ? 'Today' : 'Oct 21'),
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
      body: 'The review sent the plan back with 1 blocker, and the work can’t start until a revised one is through.',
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
      body: 'Usage resets at 16:00. The work can’t start until the plan is reviewed.',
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
      'Usage resets on Oct 21. The work can’t start until the plan is reviewed.',
    );
    // Without the reset time it says only what stands.
    expect(stageAsk(idle(limitedReview()), 'Codex')?.body).toBe('The work can’t start until the plan is reviewed.');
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
  template: `<section gwRunStageCard [run]="run()" agent="Claude Code" (openLink)="opened.push($event)"></section>`,
})
class Host {
  readonly run = signal<Run>(run({ state: 'working', pipeline: pipeline('brief') }));
  readonly opened: HandOffLink[] = [];
}

describe('GwRunStageCard', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideKitIcons(), { provide: TimeService, useValue: time }] });
  });

  const squash = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  async function render(r: Run) {
    const fixture = TestBed.createComponent(Host);
    fixture.componentInstance.run.set(r);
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
    expect(squash(el.querySelector('.gw-card__body > p')?.textContent)).toBe('No blockers 1 note: Cap the total wait.');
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

  it('on Plan again after the review, says what it found and shows the plan being revised', async () => {
    const p = withStage(
      withStage(pipeline('plan', [], { risk: 'medium' }), 'plan', { rounds: 1, report: PLAN_REPORT }),
      'plan-review',
      { rounds: 1, summary: '1 blocker', report: { verdict: 'blockers', blockers: ['The retry has no limit'] } },
    );
    const { description, el } = await render(run({ state: 'working', pipeline: p }));
    expect(description()).toBe('Claude Code is revising it');
    expect(squash(el.querySelector('.gw-card__body > p')?.textContent)).toBe('1 blocker The retry has no limit');
    expect(squash(el.querySelector('#tk-stage-plan-t')?.textContent)).toBe('The plan before · 3 steps');

    const owed = await render(run({ state: 'idle', pipeline: { ...p, waiting: 'plan' } }));
    expect(owed.description()).toBe('Claude Code ended its turn without revising it');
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
    expect(description()).toBe('Prepared by Claude Code at 12:29 · your decision');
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
  });
});
