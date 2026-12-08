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

  it('keeps a finished conversation available for review after the agent exits', () => {
    const host = mount([run({ state: 'ready' })]);
    expect(host.querySelector('.gw-counter')?.textContent).toContain('1 need you');
    expect(host.querySelector('li .gw-badge')?.textContent).toContain('Ready for review');
    expect(host.querySelector('.gw-client-card__actions a')?.getAttribute('href')).toContain('#tk-review');
    expect(host.querySelector('li .gw-text-caption')?.textContent).toContain('finished');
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
