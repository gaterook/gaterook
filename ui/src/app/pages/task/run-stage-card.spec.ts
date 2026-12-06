import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Run, RunStage } from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { GwRunStageCard, stageAsk, testPlanAsk } from './run-stage-card';
import { PLAN_REPORT, limitedReview, pipeline, run, waitingApproval, withStage } from './task.fixtures';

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
      limited: false,
      icon: 'user-check',
      title: 'Approve the plan',
      body: 'Medium risk, so nothing changes in a file until you approve. The review found no blockers and left 1 note.',
      action: 'Approve plan',
      actionIcon: 'check',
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
      limited: true,
      icon: 'gauge',
      title: 'The plan review stopped at Claude Code’s usage limit',
      body: 'Usage resets at 16:00. The work can’t start until the plan is reviewed.',
      action: 'Try again',
      actionIcon: 'rotate-cw',
      caption: 'or write what to change below',
    });
    const tomorrow = { ...withStage(limitedReview(), 'plan-review', { endedAt: '2026-10-23T09:00:00Z' }), waiting: 'limit' } as const;
    expect(stageAsk(idle(tomorrow), 'Codex', time as TimeService)?.body).toBe(
      'Usage resets on Oct 21. The work can’t start until the plan is reviewed.',
    );
    // Without the reset time it says only what stands.
    expect(stageAsk(idle(limitedReview()), 'Codex')?.body).toBe('The work can’t start until the plan is reviewed.');
  });

  it('asks nothing while the agent works, on a run that ended, or on one started before stages', () => {
    expect(stageAsk(run({ state: 'working', pipeline: waitingApproval() }), 'Codex')).toBeNull();
    expect(stageAsk(run({ state: 'stopped', pipeline: waitingApproval() }), 'Codex')).toBeNull();
    expect(stageAsk(run({ state: 'idle', pipeline: pipeline('plan-review') }), 'Codex')).toBeNull();
    expect(stageAsk(run({ state: 'idle' }), 'Codex')).toBeNull();
    expect(stageAsk(null, 'Codex')).toBeNull();
  });
});

describe('testPlanAsk', () => {
  const implementing = (more: Partial<RunStage>, state: Run['state'] = 'working') =>
    run({ state, pipeline: withStage(pipeline('implementation'), 'test-plan', more) });

  it('asks to try the test plan again when the usage limit stopped it or its session ended without one', () => {
    expect(testPlanAsk(implementing({ outcome: 'limited', endedAt: '2026-10-22T16:00:00Z' }), 'Claude Code', time as TimeService))
      .toEqual({
        wait: 'test-plan',
        limited: true,
        icon: 'gauge',
        title: 'The test plan stopped at Claude Code’s usage limit',
        body: 'Usage resets at 16:00. The work goes on meanwhile, but the checks test by the test plan.',
        action: 'Try again',
        actionIcon: 'rotate-cw',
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
  template: `<section gwRunStageCard [run]="run()" agent="Claude Code"></section>`,
})
class Host {
  readonly run = signal<Run>(run({ state: 'working', pipeline: pipeline('brief') }));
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
      title: () => squash(el.querySelector('#tk-stage-t')?.textContent),
      description: () => squash(el.querySelector('.gw-card__description')?.textContent),
      body: () => squash(el.querySelector('.gw-card__body')?.textContent),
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
});
