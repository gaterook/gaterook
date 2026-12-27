import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import type { Account, Run, Thread } from './model';
import { RunBar } from './run-bar';

const run = (status: string, over: Partial<Run> = {}) =>
  ({ id: 'r1', title: 'PAY-1 · Retry refunds', ticket: 'b.PAY-1', agent: 'codex', status, revision: 1, ...over }) as Run;
const steps = { done: 1, total: 4, now: 'Read the failing test' };

describe('The bar of a run without finished work', () => {
  beforeEach(() => TestBed.configureTestingModule({ providers: [workspaceIcons()] }));
  afterEach(() => {
    vi.useRealTimers();
    TestBed.resetTestingModule();
  });
  function show(first: Run, inputs: Record<string, unknown> = {}) {
    const fixture = TestBed.createComponent(RunBar);
    const host: HTMLElement = fixture.nativeElement;
    const { componentInstance: bar } = fixture;
    const calls: unknown[] = [];
    for (const name of ['stop', 'goOn', 'startOver', 'switch', 'offered'] as const)
      bar[name].subscribe((value) => calls.push(value === undefined ? name : [name, value]));
    const words = (at?: Element | null) => at?.textContent?.trim().replace(/\s+/g, ' ');
    const set = (run: Run, more: Record<string, unknown> = {}) => {
      for (const [name, value] of Object.entries({ ...more, run })) fixture.componentRef.setInput(name, value);
      fixture.detectChanges();
    };
    set(first, inputs);
    return {
      ...{ host, set, calls },
      title: () => words(host.querySelector('[role="status"]')),
      text: () => words(host.querySelector('.studio-next-text > :not([role])')),
      buttons: () => Array.from(host.querySelectorAll('button'), words),
      main: () => words(host.querySelector('.gw-btn--primary')),
      press: (name: string) =>
        Array.from(host.querySelectorAll('button'))
          .find((b) => words(b) === name)!
          .click(),
    };
  }

  it('says what the agent does, how far it is, and stops it', () => {
    const bar = show(run('Running', { steps }));
    expect([bar.title(), bar.text()]).toEqual(['Codex is working · step 2 of 4', 'Read the failing test']);
    expect(bar.host.querySelector('.gw-spinner')).not.toBeNull();
    expect(bar.buttons()).toEqual(['Stop']);
    bar.press('Stop');
    expect(bar.calls).toEqual(['stop']);
    bar.set(run('Running'));
    expect(bar.title()).toBe('Codex is working');
    // The card of a test has its own progress, and a question a card of its own.
    bar.set(run('Running', { test: { environment: 'Dev', state: 'running', done: 0, total: 3 } }));
    expect(bar.host.textContent).toBe('');
    bar.set(run('Needs you'));
    expect(bar.host.textContent).toBe('');
    expect(bar.host.style.display).toBe('none');
  });

  it.each([
    ['Stopped', 'Codex stopped at step 2 of 4', 'The messages and the changes are still here.'],
    ['Interrupted', 'Codex was interrupted at step 2 of 4', 'GateRook closed while it worked. The messages and the changes are still here.'],
    ['Failed', 'Codex could not go on at step 2 of 4', 'The app ended without an answer.'],
  ])('goes on after a run that ended without a result: %s', (status, title, text) => {
    const messages = [
      { role: 'You', text: 'Go on', time: '' },
      { role: 'Status', text: 'The app ended without an answer.\nexit status 1', time: '' },
    ];
    const thread = { run: run(status), messages: status === 'Failed' ? messages : messages.slice(0, 1) };
    const bar = show(run(status, { steps }), { thread });
    expect([bar.title(), bar.text()]).toEqual([title, text]);
    expect(bar.buttons()).toEqual(['Start over', 'Continue']);
    expect(bar.main()).toBe('Continue');
    bar.press('Continue');
    bar.press('Start over');
    expect(bar.calls).toEqual(['goOn', 'startOver']);
    // A chat has no task to begin again.
    bar.set(run(status, { ticket: '' }));
    expect(bar.buttons()).toEqual(['Continue']);
  });

  it('offers another app once the plan of this one is used up', () => {
    vi.useFakeTimers({ now: new Date(2026, 0, 2, 9), toFake: ['Date'] });
    const reset = new Date(2026, 0, 2, 14, 30).toISOString();
    const account = { limits: { fiveHour: { left: 0, reset }, weekly: { left: 40 } } } as unknown as Account;
    const other = { id: 'claude-desktop', name: 'Claude Desktop' };
    const bar = show(run('Failed'), { account, other });
    expect(bar.title()).toBe('Codex reached its 5-hour limit');
    expect(bar.text()).toBe('It renews at 14:30. The messages and the changes are still here.');
    expect(bar.buttons()).toEqual(['Try again', 'Switch to Claude Desktop']);
    bar.press('Switch to Claude Desktop');
    bar.press('Try again');
    expect(bar.calls).toEqual([['switch', 'claude-desktop'], 'goOn']);
    const weekly = { left: 0, reset: new Date(2026, 0, 5, 9).toISOString() };
    bar.set(run('Failed'), { account: { limits: { weekly } }, other: undefined });
    expect(bar.title()).toBe('Codex reached its weekly limit');
    expect(bar.text()).toMatch(/^It renews on Monday at 09:00\./);
    expect(bar.main()).toBe('Continue');
    // A run that the person stopped did not reach a limit.
    bar.set(run('Stopped'));
    expect(bar.title()).toBe('Codex stopped');
  });

  it('shows an answer only when the agent offers a way on', () => {
    const next = [{ label: 'Add a test for the timeout' }];
    const bar = show(run('In review'), { thread: { run: run('In review'), messages: [] } });
    expect(bar.host.textContent).toBe('');
    const thread = { run: run('In review'), messages: [], next } as unknown as Thread;
    bar.set(run('In review'), { thread });
    expect(bar.title()).toBe('Codex has finished');
    expect(bar.buttons()).toEqual(['Add a test for the timeout']);
    bar.press('Add a test for the timeout');
    expect(bar.calls).toEqual([['offered', 'Add a test for the timeout']]);
    // An offer is out of date as soon as the agent works again.
    bar.set(run('Running'), { thread });
    expect(bar.buttons()).toEqual(['Stop']);
  });
});
