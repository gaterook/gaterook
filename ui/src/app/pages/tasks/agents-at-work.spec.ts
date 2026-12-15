import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Run } from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { run } from '../task/task.fixtures';
import { GwAgentsAtWork, planLine, runMoment } from './agents-at-work';

describe('native agent progress', () => {
  it('shows only the steps reported by the agent', () => {
    expect(planLine({})).toBeNull();
    expect(planLine({ plan: { done: 0, total: 0, current: null } })).toBeNull();
    expect(planLine({ plan: { done: 1, total: 3, current: 'Fix it' } })).toBe('Step 2 of 3: Fix it');
    expect(planLine({ plan: { done: 1, total: 3, current: null } })).toBe('1 of 3 steps done');
    expect(planLine({ plan: { done: 3, total: 3, current: null } })).toBe('All 3 steps done');
    expect(planLine({ plan: { done: 1, total: 1, current: null } })).toBe('1 step done');
  });

  it('uses the conversation timestamps', () => {
    const later = '2026-10-22T14:00:00Z';
    expect(runMoment(run({ state: 'idle', endedAt: later }), true)).toEqual({ verb: 'finished', at: later });
    expect(runMoment(run({ state: 'stopped', endedAt: later }), false)).toEqual({ verb: 'ended', at: later });
    const started = run({ state: 'working', endedAt: null });
    expect(runMoment(started, false)).toEqual({ verb: 'started', at: started.createdAt });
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

  it('leaves finished work that waits for a review to its ticket and counts only what waits for you', () => {
    const host = mount([
      run({ id: 'review', key: 'GR-66', state: 'ready', plan: { done: 4, total: 4, current: null } }),
      run({ id: 'finished', key: 'GR-65', state: 'idle' }),
      run({ id: 'solved', key: 'GR-70', state: 'idle', replySolved: true, plan: { done: 1, total: 2, current: 'Confirm' } }),
      run({ id: 'working', key: 'GR-67', state: 'working' }),
    ]);
    expect([...host.querySelectorAll('li h3 a')].map((a) => a.textContent)).toEqual(['GR-67']);
    expect(host.querySelector('.gw-counter')).toBeNull();
    expect(host.querySelector('ul')!.getAttribute('aria-label')).toBe('Runs, 1');
    expect(host.textContent).not.toContain('Ready for review');
  });

  it('is left out while every run finished and waits for a review', () => {
    const host = mount([run({ state: 'ready' }), run({ id: 'run_2', key: 'PAY-312', state: 'idle' })]);
    expect(host.querySelector('section')).toBeNull();
  });

  it('keeps a run whose agent waits for your reply after it exits, first and counted', () => {
    const host = mount([
      run({ id: 'working', key: 'GR-67', state: 'working' }),
      run({ id: 'reply', key: 'GR-24', state: 'ready', endedAt: '2026-10-22T13:00:00Z',
        plan: { done: 4, total: 5, current: 'Confirm the commit message' } }),
    ]);
    expect(host.querySelector('#tk-runs-t')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('Agents at work , 1 need you');
    expect([...host.querySelectorAll('li h3 a')].map((a) => a.textContent)).toEqual(['GR-24', 'GR-67']);
    expect(host.querySelector('li .gw-badge')?.textContent).toContain('Waiting for your reply');
    expect(host.querySelector('.gw-client-card__actions a')?.textContent).toContain('Answer');
    expect(host.querySelector('.gw-client-card__actions a')?.getAttribute('href')).toContain('#tk-reply');
    expect(host.querySelector('li .gw-text-caption')?.textContent).toContain('started 2 min ago');
  });

  it('is left out while no agent is at work', () => {
    const host = mount([run({ state: 'stopped' })]);
    expect(host.querySelector('section')).toBeNull();
  });

  it('opens a working task without inventing a plan', () => {
    const host = mount([run({state: 'working'})]);
    expect(host.querySelector('.gw-client-card__actions a')?.textContent).toContain('Open task');
    expect(host.querySelector('li .gw-text-small')).toBeNull();
  });
});
