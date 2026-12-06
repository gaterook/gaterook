import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Run } from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { limitedReview, pipeline, run, waitingApproval } from '../task/task.fixtures';
import { GwAgentsAtWork, planLine } from './agents-at-work';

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
    expect(planLine({ state: 'working', pipeline: pipeline('checks', [], { round: 2 }) }))
      .toBe('Running the 3 checks, round 2');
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

  it('names the stages turned off, so nobody takes them for checked', () => {
    expect(planLine({ state: 'ready', pipeline: pipeline('hand-off', ['plan-review']) }))
      .toBe('All 3 checks passed in round 1 · Plan review skipped');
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

  it('is left out while no agent is at work', () => {
    const host = mount([run({ state: 'stopped' })]);
    expect(host.querySelector('section')).toBeNull();
  });
});
