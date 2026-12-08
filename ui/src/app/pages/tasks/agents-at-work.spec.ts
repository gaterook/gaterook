import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Run } from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import {
  COMPARE_ONLY, HANDED_OFF, LEFT_OUT, MERGED, afterWork, checks, closing, handedOff, limitedReview, mergedLocally,
  pipeline, run, waitingApproval, withStage,
} from '../task/task.fixtures';
import { GwAgentsAtWork, handedOffNote, planLine, runMoment } from './agents-at-work';

describe('handedOffNote', () => {
  it('says what a handed-off run waits for, as its Stages card does, or what its hand-off opened', () => {
    const after = (done: typeof HANDED_OFF, off: Parameters<typeof handedOff>[1] = []) =>
      handedOffNote(run({ state: 'handed-off', handoff: done, pipeline: handedOff(done, off) }));
    expect(after(HANDED_OFF)).toBe('Waits for the merge');
    expect(after(COMPARE_ONLY)).toBe('Waits for the pull request to be opened');
    // Left out, its Hand off waits for the person.
    expect(after(LEFT_OUT)).toBe('No pull request yet');
    // Close off: nothing waits in GateRook, the pull request says where the work is.
    expect(after(HANDED_OFF, ['close'])).toBe('Pull request #214');
    expect(after(LEFT_OUT, ['close'])).toBe('No pull request yet');
    // Merged on this computer from Hand off, after a push that left the pull request out or without one.
    expect(handedOffNote(run({ state: 'handed-off', pipeline: mergedLocally('agent', ['close']) }))).toBe('Merged on this computer');
    expect(handedOffNote(run({ state: 'handed-off', handoff: LEFT_OUT, pipeline: mergedLocally(undefined, ['close']) })))
      .toBe('Merged on this computer');
    // A run from before stages, or one not handed off, has nothing to add.
    expect(handedOffNote(run({ state: 'handed-off', handoff: HANDED_OFF }))).toBeNull();
    expect(handedOffNote(run({ state: 'idle', pipeline: handedOff() }))).toBeNull();
  });
});

describe('runMoment', () => {
  it('names the last step of a run with when it happened', () => {
    // GateRook's own turn on Close ended at 14:00, after the hand-off at 12:40: the row still says when it was handed off.
    const later = '2026-10-22T14:00:00Z';
    expect(runMoment(run({ state: 'handed-off', handoff: HANDED_OFF, pipeline: closing([]), endedAt: later }), false))
      .toEqual({ verb: 'handed off', at: HANDED_OFF.at });
    // Once Close is done, the row says when.
    const closed = closing([MERGED], {}, { state: 'done', outcome: 'done', summary: 'Closed', endedAt: '2026-10-22T15:00:00Z' });
    expect(runMoment(run({ state: 'handed-off', handoff: HANDED_OFF, pipeline: closed, endedAt: later }), false))
      .toEqual({ verb: 'closed', at: '2026-10-22T15:00:00Z' });
    // A handed-off run without GateRook's hand-off report falls back to its last turn.
    expect(runMoment(run({ state: 'handed-off', handoff: null, endedAt: later }), false)).toEqual({ verb: 'handed off', at: later });
    expect(runMoment(run({ state: 'idle', endedAt: later }), true)).toEqual({ verb: 'finished', at: later });
    expect(runMoment(run({ state: 'stopped', endedAt: later }), false)).toEqual({ verb: 'ended', at: later });
    const started = run({ state: 'working', endedAt: null });
    expect(runMoment(started, false)).toEqual({ verb: 'started', at: started.createdAt });
  });
});

describe('planLine', () => {
  it('says the step the agent is on, or that all are done', () => {
    expect(planLine({ state: 'working', plan: { done: 1, total: 3, current: 'Fix it' } })).toBe('Step 2 of 3: Fix it');
    expect(planLine({ state: 'idle', plan: { done: 3, total: 3, current: null } })).toBe('All 3 steps done');
    expect(planLine({ state: 'idle', plan: { done: 1, total: 1, current: null } })).toBe('All 1 step done');
  });

  it('says the agent is making its plan until it reports one, and when an ended run never did', () => {
    expect(planLine({ state: 'starting', plan: null })).toBe('Making a plan');
    expect(planLine({ state: 'working' })).toBe('Making a plan');
    expect(planLine({ state: 'idle', plan: null })).toBe('No plan reported');
    expect(planLine({ state: 'working', plan: { done: 0, total: 0, current: null } })).toBe('Making a plan');
  });

  it('says the stage a run with stages is on, in the task page’s words', () => {
    expect(planLine({ state: 'working', pipeline: pipeline('brief') })).toBe('Writing the brief');
    expect(planLine({ state: 'starting', pipeline: pipeline('plan') })).toBe('Making the plan');
    expect(planLine({ state: 'stopped', pipeline: pipeline('plan') })).toBe('Plan');
    expect(planLine({
      state: 'working', pipeline: pipeline('implementation'),
      plan: { done: 2, total: 4, current: 'Choose the retry limit' },
    })).toBe('Implementation, step 3 of 4: Choose the retry limit');
    expect(planLine({ state: 'working', pipeline: pipeline('implementation') })).toBe('Implementation');
    // A later round of the work fixes what the checks found.
    expect(planLine({
      state: 'working', pipeline: pipeline('implementation', [], { round: 2 }), plan: { done: 0, total: 2, current: 'Log at info' },
    })).toBe('Implementation, round 2, step 1 of 2: Log at info');
    expect(planLine({ state: 'working', pipeline: pipeline('checks', [], { round: 2 }) }))
      .toBe('Running the 3 checks, round 2');
    // The checks run on sessions of their own between the agent's turns.
    expect(planLine({ state: 'idle', pipeline: pipeline('checks', [], { round: 2 }) })).toBe('Running the 3 checks, round 2');
    expect(planLine({ state: 'ready', pipeline: pipeline('hand-off') })).toBe('All 3 checks passed');
    expect(planLine({ state: 'ready', pipeline: pipeline('hand-off', [], { round: 2 }) }))
      .toBe('All 3 checks passed in round 2');
    expect(planLine({ state: 'handed-off', pipeline: pipeline('close') })).toBe('Waits for the merge');
  });

  it('says first what the stages wait for between turns, and that a separate session still checks the plan', () => {
    expect(planLine({ state: 'idle', pipeline: waitingApproval() })).toBe('The plan waits for your approval');
    expect(planLine({ state: 'idle', pipeline: pipeline('brief', [], { waiting: 'brief' }) }))
      .toBe('The brief wasn’t reported');
    expect(planLine({ state: 'ready', pipeline: pipeline('plan', [], { waiting: 'plan' }) }))
      .toBe('The plan wasn’t reported');
    // The agent's turn ended, and the review of its plan goes on, or stopped at the usage limit.
    expect(planLine({ state: 'idle', pipeline: pipeline('plan-review') })).toBe('A separate session is checking the plan');
    expect(planLine({ state: 'idle', pipeline: limitedReview() })).toBe('The plan review waits for the usage limit');
  });

  it('says what stops the run after the work: a report, the usage limit, a check without a verdict, the last round', () => {
    expect(planLine({ state: 'idle', pipeline: pipeline('implementation', [], { waiting: 'work' }) }))
      .toBe('The work wasn’t reported');
    expect(planLine({ state: 'idle', pipeline: pipeline('implementation', [], { waiting: 'work', round: 2 }) }))
      .toBe('The fixes of round 2 weren’t reported');
    const testPlan = withStage(pipeline('checks', [], { waiting: 'limit' }), 'test-plan', { state: 'current' });
    expect(planLine({ state: 'idle', pipeline: testPlan })).toBe('The test plan waits for the usage limit');
    expect(planLine({ state: 'idle', pipeline: pipeline('checks', [], { waiting: 'limit' }) }))
      .toBe('The checks wait for the usage limit');
    expect(planLine({ state: 'idle', pipeline: pipeline('checks', [], { waiting: 'check' }) }))
      .toBe('A check ended without a verdict');
    expect(planLine({ state: 'idle', pipeline: pipeline('findings', [], { waiting: 'rounds', round: 3 }) }))
      .toBe('Stopped after 3 rounds of checks');
  });

  it('says what Close waits for after the hand-off, what the agent does on it, and the agent’s pull request it looks for', () => {
    expect(planLine({ state: 'handed-off', pipeline: closing([], { waiting: 'rule' }) })).toBe('Add it to the project’s rules, or skip it');
    expect(planLine({ state: 'handed-off', pipeline: closing([], { waiting: 'merge' }) })).toBe('GateRook can’t read the pull request');
    expect(planLine({ state: 'idle', pipeline: closing([MERGED], { waiting: 'environment' }) }))
      .toBe('Merged · the check on the test environment waits for your start');
    // GateRook resumed the run for the agent's turn on the test environment or the retrospective.
    expect(planLine({ state: 'working', pipeline: closing([MERGED]) })).toBe('Closing the task');
    const closed = withStage(closing([MERGED]), 'close', { state: 'done', summary: 'Closed · 1 rule added to the project' });
    expect(planLine({ state: 'handed-off', pipeline: closed })).toBe('Closed · 1 rule added to the project');
    expect(planLine({ state: 'idle', pipeline: afterWork('hand-off', [], { waiting: 'publish' }) })).toBe('Waits for the agent’s pull request');
  });

  it('names the stages turned off, so nobody takes them for checked', () => {
    expect(planLine({ state: 'ready', pipeline: pipeline('hand-off', ['plan-review']) }))
      .toBe('All 3 checks passed · Plan review skipped');
    // With Findings off the checks may have found something: the list doesn't claim they passed.
    expect(planLine({ state: 'ready', pipeline: pipeline('hand-off', ['findings']) }))
      .toBe('Checks done · ready to hand off · Findings skipped');
    // Without the checks nothing passed them.
    expect(planLine({ state: 'ready', pipeline: pipeline('hand-off', ['checks', 'findings']) }))
      .toBe('Ready to hand off · Checks and Findings skipped');
  });
});

describe('Agents at work', () => {
  afterEach(() => TestBed.resetTestingModule());

  function mount(runs: readonly Run[]) {
    TestBed.configureTestingModule({
      providers: [
        provideKitIcons(),
        provideRouter([]),
        { provide: DevelopmentStore, useValue: { runs: signal(runs), agents: signal(null) } },
        { provide: TimeService, useValue: { iso: (s: string) => s, absolute: (s: string) => s, relative: () => '2 min ago' } },
      ],
    });
    const fixture = TestBed.createComponent(GwAgentsAtWork);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('lists the runs under their own heading with a link to their calls in Activity', () => {
    const host = mount([
      run({ key: 'ORD-482', state: 'working', waiting: null, plan: { done: 2, total: 5, current: 'Run the web tests' } }),
    ]);
    expect(host.querySelector('#tk-runs-t')!.textContent!.trim()).toBe('Agents at work');
    expect(host.querySelector('.gw-section__actions a')!.getAttribute('href')).toBe('/activity?q=client:claude-code');
    expect(host.querySelector('li .gw-text-small')!.textContent).toBe('Step 3 of 5: Run the web tests');
  });

  it('keeps a finished conversation available for review after the agent exits', () => {
    const host = mount([run({ state: 'ready' })]);
    expect(host.querySelector('.gw-counter')?.textContent).toContain('1 need you');
    expect(host.querySelector('li .gw-badge')?.textContent).toContain('Ready for review');
    expect(host.querySelector('.gw-client-card__actions a')?.getAttribute('href')).toContain('#tk-review');
    expect(host.querySelector('li .gw-text-caption')?.textContent).toContain('finished');
  });

  it('takes the person to the plan that waits for approval, and to a stage the agent didn’t report', () => {
    const host = mount([
      run({ state: 'idle', pipeline: waitingApproval() }),
      run({ id: 'run_2', key: 'PAY-312', state: 'idle', pipeline: pipeline('brief', [], { waiting: 'brief' }) }),
      // A plan under review waits for that session, not for the person.
      run({ id: 'run_3', key: 'PAY-313', state: 'idle', pipeline: pipeline('plan-review') }),
      run({ id: 'run_4', key: 'PAY-314', state: 'idle', pipeline: limitedReview() }),
    ]);
    expect(host.querySelector('.gw-counter')?.textContent).toContain('3 need you');
    const actions = Array.from(host.querySelectorAll('.gw-client-card__actions a')).map((a) => [
      a.textContent?.replace(/\s+/g, ' ').trim(),
      a.getAttribute('href')?.split('#')[1] ?? null,
    ]);
    expect(actions).toEqual([
      ['Review plan of PAY-311', 'tk-asked'],
      ['Open task PAY-312', 'tk-asked'],
      // A run that needs the person comes before one that doesn't.
      ['Open task PAY-314', 'tk-asked'],
      ['Open task PAY-313', null],
    ]);
    expect(Array.from(host.querySelectorAll('li .gw-badge')).map((b) => b.textContent?.trim())).toEqual([
      'Plan waits for your approval',
      'Brief not reported',
      'Plan review at the usage limit',
    ]);
  });

  it('takes the person to what waits after the work: the findings after the last round, the changes to hand off', () => {
    const host = mount([
      run({ state: 'idle', pipeline: afterWork('findings', [], { waiting: 'rounds', round: 3 }) }),
      run({ id: 'run_2', key: 'PAY-312', state: 'idle', pipeline: withStage(afterWork('hand-off'), 'checks', { parts: checks(1) }) }),
      run({ id: 'run_3', key: 'PAY-313', state: 'idle', pipeline: afterWork('checks', [], { waiting: 'check' }) }),
      // Checks under way wait for their sessions, not for the person.
      run({ id: 'run_4', key: 'PAY-314', state: 'idle', pipeline: afterWork('checks') }),
    ]);
    expect(host.querySelector('.gw-counter')?.textContent).toContain('3 need you');
    const actions = Array.from(host.querySelectorAll('.gw-client-card__actions a')).map((a) => [
      a.textContent?.replace(/\s+/g, ' ').trim(),
      a.getAttribute('href')?.split('#')[1] ?? null,
    ]);
    expect(actions).toEqual([
      ['Review findings of PAY-311', 'tk-asked'],
      ['Open task PAY-313', 'tk-asked'],
      ['Review changes of PAY-312', 'tk-asked'],
      ['Open task PAY-314', null],
    ]);
  });

  it('is left out while no agent is at work', () => {
    const host = mount([run({ state: 'stopped' })]);
    expect(host.querySelector('section')).toBeNull();
  });

  it('links a run waiting for evidence to its verification card', () => {
    const host = mount([run({state: 'idle', pipeline: afterWork('checks', [], {waiting: 'verification'})})]);
    const link = host.querySelector('.gw-client-card__actions a');
    expect(link?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Review verification of PAY-311');
    expect(link?.getAttribute('href')).toContain('#tk-evidence-title');
  });
});
