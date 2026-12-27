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
    for (const name of ['goOn', 'startOver', 'switch', 'offered'] as const)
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

  it('leaves the message box alone while the agent works or asks', () => {
    const bar = show(run('Running', { steps }));
    for (const status of ['Running', 'Needs you']) {
      bar.set(run(status, { steps }));
      expect(bar.host.textContent).toBe('');
      expect(bar.host.style.display).toBe('none');
    }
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

  it('says when Assist goes on by itself', () => {
    vi.useFakeTimers({ now: new Date(2026, 0, 2, 9), toFake: ['Date'] });
    const assist = { going: true, after: new Date(2026, 0, 2, 9, 4).toISOString(), waits: 'Codex stopped with an error.' };
    const bar = show(run('Failed', { mode: 'assist', assist }));
    expect(bar.text()).toBe('Codex stopped with an error. Assist goes on at 09:04.');
    expect(bar.main()).toBe('Continue');
    bar.set(run('Failed', { mode: 'assist', assist: { held: 'x' } }));
    expect(bar.text()).toBe('The messages and the changes are still here.');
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
    // The work of a merged chat can have left its folders, with only the test follow-ups left.
    const merged = run('Merged', { ticket: '', revision: 2 });
    bar.set(merged, { thread });
    expect(bar.buttons()).toEqual([]);
    const followUps = [{ label: 'Fix the issue' }, { label: 'Rerun the test' }];
    bar.set(merged, { thread: { ...thread, run: merged, next: followUps } });
    expect(bar.buttons()).toEqual(['Fix the issue', 'Rerun the test']);
    // An offer is out of date as soon as the agent works again.
    bar.set(run('Running'), { thread });
    expect(bar.buttons()).toEqual([]);
  });
});
