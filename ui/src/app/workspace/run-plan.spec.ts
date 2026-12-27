import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { workspaceIcons } from './icons';
import type { PlanStep, Run } from './model';
import { RunPlan, awaitsPlan } from './run-plan';

const run = (status: string, over: Partial<Run> = {}) =>
  ({ id: 'r1', title: 'PAY-1 · Retry refunds', ticket: 'b.PAY-1', agent: 'codex', status, revision: 1, ...over }) as Run;
const plan = (...states: PlanStep['state'][]) => states.map((state, n) => ({ state, text: 'Step ' + (n + 1) }));

describe('The plan of the agent', () => {
  beforeEach(() => TestBed.configureTestingModule({ providers: [workspaceIcons()] }));
  afterEach(() => TestBed.resetTestingModule());
  function show(first: Run, steps: PlanStep[]) {
    const fixture = TestBed.createComponent(RunPlan);
    const host: HTMLElement = fixture.nativeElement;
    const set = (run: Run, steps: PlanStep[]) => {
      fixture.componentRef.setInput('run', run);
      fixture.componentRef.setInput('steps', steps);
      fixture.detectChanges();
    };
    set(first, steps);
    const words = (at?: Element | null) => at?.textContent?.trim().replace(/\s+/g, ' ');
    const toggle = () => host.querySelector<HTMLButtonElement>('button')!;
    return {
      ...{ host, set, words, toggle },
      press: () => {
        toggle().click();
        fixture.detectChanges();
      },
      open: () => [toggle().getAttribute('aria-expanded'), !host.querySelector<HTMLElement>('#plan-steps')!.hidden],
      steps: () => Array.from(host.querySelectorAll('#plan-steps li'), words),
      hand: () => host.querySelector('#plan-steps [aria-current="step"]'),
      bar: () => {
        const bar = host.querySelector('[role="progressbar"]')!;
        return [...['valuenow', 'valuemax'].map((name) => Number(bar.getAttribute('aria-' + name))), bar.classList.contains('gw-progress--success')];
      },
    };
  }

  it('says which step is at hand, and counts what is done', () => {
    const at = show(run('Running'), plan('done', 'current', 'pending'));
    expect(at.words(at.host.querySelector('h2'))).toBe('AI plan');
    expect(at.words(at.toggle())).toBe('2 / 3 Step 2 of 3');
    expect(at.bar()).toEqual([1, 3, false]);
    expect(at.steps()).toEqual(['Step 1, done', 'Step 2, in progress', 'Step 3, not done yet']);
    expect(at.hand()!.querySelector('.gw-spinner')).not.toBeNull();
    // Between two steps the number is what is done.
    at.set(run('Running'), plan('done', 'pending', 'pending'));
    expect(at.words(at.toggle())).toBe('1 / 3 1 of 3 steps done');
  });

  it('says by the mark of the step what holds the work', () => {
    const steps = plan('done', 'current');
    const waits = { since: '', question: 'How many?' };
    const at = show(run('Needs you', { waits }), steps);
    expect(at.words(at.hand())).toBe('Step 2, waiting for you');
    expect(at.hand()!.querySelector('.lucide-message-circle-question-mark, .lucide-message-circle-question')).not.toBeNull();
    at.set(run('Needs you', { waits: { ...waits, request: { connection: 'orders' } } } as Partial<Run>), steps);
    expect(at.hand()!.querySelector('.lucide-hourglass')).not.toBeNull();
    at.set(run('Stopped'), steps);
    expect(at.hand()!.querySelector('.lucide-circle-dot')).not.toBeNull();
    expect(at.host.querySelector('.gw-spinner')).toBeNull();
  });

  it('folds a plan that is done, unless the person has decided otherwise for this run', () => {
    const at = show(run('Running'), plan('done', 'current'));
    expect(at.open()).toEqual(['true', true]);
    at.set(run('In review'), plan('done', 'done'));
    expect([at.open(), at.bar()]).toEqual([['false', false], [2, 2, true]]);
    expect(at.host.querySelector('p')).toBeNull();
    // The step at hand stays in sight in a folded plan.
    at.set(run('Running'), plan('done', 'current'));
    at.press();
    expect(at.open()).toEqual(['false', false]);
    expect(at.words(at.host.querySelector('p[aria-current="step"]'))).toBe('Step 2, in progress');
    at.set(run('Running', { id: 'r2' }), plan('current', 'pending'));
    expect(at.open()[0]).toBe('true');
    at.set(run('Running'), plan('done', 'current'));
    expect(at.open()[0]).toBe('false');
    at.press();
    at.set(run('In review'), plan('done', 'done'));
    expect(at.open()[0]).toBe('true');
  });

  it('is expected for work on files alone', () => {
    const checkouts = [{ id: 'api', name: 'api', base: 'main' }] as Run['checkouts'];
    expect(awaitsPlan(run('Running', { checkouts }))).toBe(true);
    expect(awaitsPlan(run('Needs you', { checkouts }))).toBe(true);
    for (const other of [
      run('Running', { checkouts: [] }),
      run('Running', { checkouts: null } as unknown as Partial<Run>),
      run('In review', { checkouts }),
      run('Running', { checkouts, test: { environment: 'Dev', state: 'running', done: 0, total: 3 } }),
    ])
      expect(awaitsPlan(other)).toBe(false);
    const at = show(run('Running', { checkouts }), []);
    expect(at.words(at.host)).toBe('AI plan No plan yet');
  });
});
