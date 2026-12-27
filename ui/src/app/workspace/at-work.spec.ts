import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AtWork } from './at-work';
import { workspaceIcons } from './icons';
import type { Run } from './model';

const run = (status: string, over: Partial<Run> = {}) =>
  ({ id: 'r1', title: 'PAY-1 · Retry refunds', ticket: 'b.PAY-1', agent: 'codex', status, revision: 1, ...over }) as Run;

describe('The end of a conversation while something is at work', () => {
  beforeEach(() => TestBed.configureTestingModule({ providers: [workspaceIcons()] }));
  afterEach(() => TestBed.resetTestingModule());
  function show(first: Run) {
    const fixture = TestBed.createComponent(AtWork);
    const host: HTMLElement = fixture.nativeElement;
    const calls: string[] = [];
    fixture.componentInstance.stop.subscribe(() => calls.push('stop'));
    fixture.componentInstance.details.subscribe(() => calls.push('details'));
    const words = (at?: Element | null) => at?.textContent?.trim().replace(/\s+/g, ' ');
    const set = (inputs: Record<string, unknown>) => {
      for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
      fixture.detectChanges();
    };
    set({ run: first });
    return {
      ...{ host, set, calls },
      said: () => words(host.querySelector('[role="status"]')),
      buttons: () => Array.from(host.querySelectorAll('button'), words),
      press: (id: string) => host.querySelector<HTMLElement>(id)!.click(),
    };
  }

  it('says who works and how far the plan is', () => {
    const steps = { done: 1, total: 4, now: 'Read the failing test' };
    const line = show(run('Running', { steps }));
    expect(line.said()).toBe('Codex is working · step 2 of 4 Read the failing test');
    expect(line.host.querySelector('.gw-spinner')!.getAttribute('aria-hidden')).toBe('true');
    // Without a step at hand there is none to name.
    for (const steps of [{ done: 4, total: 4 }, undefined]) {
      line.set({ run: run('Running', { steps }) });
      expect(line.said()).toBe('Codex is working');
    }
  });

  it('has Stop only when the message box has none', () => {
    const line = show(run('Running'));
    expect(line.buttons()).toEqual([]);
    line.set({ stoppable: true });
    expect(line.buttons()).toEqual(['Stop']);
    line.press('#agent-stop');
    expect(line.calls).toEqual(['stop']);
  });

  it('names the subagents that nothing else shows, also while the card of a test has the progress', () => {
    const line = show(run('Running', { test: { environment: 'Dev', state: 'running', done: 0, total: 3 } }));
    expect(line.host.style.display).toBe('none');
    line.set({ helpers: 2, stoppable: true });
    expect(line.host.style.display).toBe('');
    expect(line.said()).toBeUndefined();
    expect(line.buttons()).toEqual(['2 subagents working']);
    line.press('#subagents-working');
    expect(line.calls).toEqual(['details']);
    line.set({ run: run('In review'), helpers: 0 });
    expect(line.host.style.display).toBe('none');
    expect(line.host.textContent!.trim()).toBe('');
  });
});
