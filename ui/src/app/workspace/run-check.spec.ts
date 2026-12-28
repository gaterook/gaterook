import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../kit/announcer';
import { Toasts } from '../kit/toast';
import { workspaceIcons } from './icons';
import type { Check, Run, Tested } from './model';
import { RunCheck } from './run-check';
import { RunReviews } from './run-reviews';
import type { TestNow } from './test-state';

const run = {
  id: 'r1',
  title: 'PAY-318 · Show the refund reason',
  ticket: 'jira.PAY-318',
  agent: 'codex',
  status: 'In review',
  revision: 1,
  checkouts: [{ id: 'api', base: 'main' }],
} as Run;
const first: Check = {
  title: 'Dev runs the reviewed commits',
  result: 'passed',
  finding: 'Build 0f3c9d2.',
};
const second: Check = {
  title: 'Support sees the reason',
  result: 'passed',
  finding: 'Refund 71 shows it.',
};
const waits: Check = { title: 'Old refunds stay as they are' };
const broken: Check = { ...waits, result: 'failed', finding: 'Refund 12 has no date.' };
const now = (state: TestNow['state'], over: Partial<Tested> = {}): TestNow => ({
  environment: over.environment ?? 'Dev',
  state,
  last: {
    environment: 'Dev',
    state: ['fixing', 'outdated', 'idle'].includes(state) ? 'failed' : (state as Tested['state']),
    agent: 'codex',
    checks: [first, second, waits],
    ...over,
  },
});
const refusal = (code: string, text = 'Text of the client') =>
  Object.assign(new Error(text), { code });

/** Stands in for the store: the card only shows it and calls its actions. */
class Reviews {
  dirty = false;
  readonly repos = () => [{ dirty: this.dirty }];
  readonly test = vi.fn(async (..._args: unknown[]) => undefined);
  readonly repair = vi.fn(async (..._args: unknown[]) => undefined);
  readonly stopTest = vi.fn(async (..._args: unknown[]) => true);
  readonly letAssist = vi.fn(async (..._args: unknown[]) => undefined);
}

describe('Test of the finished work', () => {
  let reviews: Reviews;
  /** The clock of the page, in milliseconds. */
  let clock: number;
  beforeEach(() => {
    reviews = new Reviews();
    clock = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    TestBed.configureTestingModule({
      providers: [workspaceIcons(), { provide: RunReviews, useValue: reviews }],
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    TestBed.resetTestingModule();
    document.body.replaceChildren();
  });

  function show(test: TestNow, over: Partial<Run> = {}, criteria?: readonly string[]) {
    const fixture = TestBed.createComponent(RunCheck);
    const { componentRef, componentInstance: card } = fixture;
    const [failed, ready, allowed] = Array.from({ length: 3 }, () => vi.fn());
    const refresh = vi.fn(async (): Promise<void> => undefined);
    allowed.mockReturnValue(true);
    card.failed.subscribe(failed);
    card.ready.subscribe(ready);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const set = (test: TestNow, over: Partial<Run> = {}) => {
      componentRef.setInput('test', test);
      componentRef.setInput('run', { ...run, ...over });
      fixture.detectChanges();
      clock += 1000;
    };
    componentRef.setInput('criteria', criteria);
    componentRef.setInput('refresh', refresh);
    componentRef.setInput('allowed', allowed);
    set(test, over);
    const words = (at?: Element | null) => at?.textContent?.trim().replace(/\s+/g, ' ');
    const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>('button'));
    const settle = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
      fixture.detectChanges();
    };
    return {
      ...{ fixture, host, set, buttons, settle, failed, ready, allowed, refresh },
      title: () => words(host.querySelector('.gw-card__title')),
      text: () => words(host.querySelector('.gw-card__description')),
      offered: () => buttons().map(words),
      main: () => words(host.querySelector('.gw-btn--primary')),
      tile: () => host.querySelector('.gw-icon-tile')!.className.split('--')[1],
      rows: () => Array.from(host.querySelectorAll('.studio-check-list li'), words),
      alert: () => words(host.querySelector('[role="alert"]')),
      press: async (index = 0) => {
        buttons()[index].focus();
        buttons()[index].click();
        await settle();
      },
    };
  }

  it('names the app that tests for Assist, and asks Assist for another test', async () => {
    const branch = (state: TestNow['state'], over: Partial<Tested> = {}) =>
      now(state, { environment: 'Branch', agent: 'cursor', ...over });
    const card = show(branch('running'), { mode: 'assist' });
    expect([card.title(), card.offered()]).toEqual(['Cursor is testing the changes', ['Stop test']]);
    card.set(branch('blocked', { why: 'No port was free.' }), { mode: 'assist' });
    expect([card.title(), card.text(), card.offered()]).toEqual(['Couldn’t test the changes', 'No port was free.', ['Try again']]);
    await card.press();
    // The same work is tested once more, however the last test ended.
    expect(reviews.letAssist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'r1' }), true);
    expect(reviews.test).not.toHaveBeenCalled();
    // Without its mode nobody tests the branch again.
    card.set(branch('passed'), { mode: 'bypass' });
    expect([card.title(), card.offered()]).toEqual(['Test passed', []]);
  });

  it('speaks of findings after a look around, where a wrong one is no problem of the work', () => {
    const look = { kind: 'round', mode: 'bypass' } as Partial<Run>;
    const card = show(now('running', { environment: 'Branch', agent: 'cursor' }), look);
    expect([card.title(), card.offered()]).toEqual(['Cursor is checking the findings', ['Stop check']]);
    const done = show(now('failed', { environment: 'Branch', agent: 'cursor', checks: [second, broken] }), look);
    expect([done.title(), done.text(), done.offered()]).toEqual(['Findings checked', expect.stringContaining('Cursor confirmed 1 of 2.'), []]);
    expect(done.rows().at(-1)).toContain('Not confirmed');
  });
  it('starts the test again with all that has to be true now, once', async () => {
    const card = show(now('passed', { checks: [first, second] }), {}, ['Support sees the reason.', 'Old refunds stay']);
    expect(card.host.getAttribute('role')).toBe('region');
    expect(card.host.getAttribute('aria-labelledby')).toBe(card.host.querySelector('h2')!.id);
    expect(card.ready).toHaveBeenCalledOnce();
    let answer!: () => void;
    reviews.test.mockReturnValue(new Promise((resolve) => (answer = () => resolve(undefined))));
    const announce = vi.spyOn(TestBed.inject(Announcer), 'announce');
    await card.press();
    expect(card.buttons()[0].getAttribute('aria-busy')).toBe('true');
    await card.press();
    expect(reviews.test).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'r1', revision: 1 }),
      'Dev',
      ['Support sees the reason', 'Old refunds stay'],
      expect.stringMatching(/^Dev runs the reviewed/),
    );
    expect(announce).not.toHaveBeenCalledWith('Codex is testing on Dev.');
    answer();
    await card.settle();
    expect(card.refresh).toHaveBeenCalledOnce();
    expect(announce).toHaveBeenLastCalledWith('Codex is testing on Dev.');
  });

  it('shows how far the agent is, and leaves the focus on the button', async () => {
    const card = show(now('stopped'));
    await card.press();
    card.set(now('running', { checks: [first, second, waits, waits] }), { status: 'Running' });
    expect(card.title()).toBe('Codex is testing on Dev');
    expect(card.text()).toBe('2 of 4 checks done');
    expect(card.rows()).toEqual([
      'Passed: Dev runs the reviewed commits Build 0f3c9d2.',
      'Passed: Support sees the reason Refund 71 shows it.',
      'Checking: Old refunds stay as they are',
      'Waiting: Old refunds stay as they are',
    ]);
    expect(card.host.querySelectorAll('.gw-spinner')).toHaveLength(1);
    expect(card.offered()).toEqual(['Stop test']);
    expect(document.activeElement).toBe(card.buttons()[0]);
  });

  it('gives the result as the word of the agent', () => {
    vi.useFakeTimers({ now: new Date(2026, 0, 2, 15), toFake: ['Date'] });
    const ended = new Date(2026, 0, 2, 14, 31).toISOString();
    const card = show(now('passed', { ended, checks: [first, second] }));
    expect([card.title(), card.tile()]).toEqual(['Dev test passed', 'success']);
    expect(card.text()).toBe('Codex reported 2 of 2 checks passed at 14:31.');
    expect(card.offered()).toEqual(['Test again']);
    expect(card.main()).toBeUndefined();
    vi.setSystemTime(new Date(2026, 0, 3, 9));
    // Another agent works in the run by now.
    card.set(now('failed', { ended, checks: [first, broken], agent: 'claude-desktop' }));
    expect([card.title(), card.tile()]).toEqual(['Dev test failed', 'danger']);
    expect(card.text()).toBe('Claude Desktop reported 1 of 2 checks passed on Jan 2 at 14:31.');
    expect(card.rows()[1]).toBe('Failed: Old refunds stay as they are Refund 12 has no date.');
    // Both actions for a failure are together above the message box.
    expect(card.offered()).toEqual([]);
    expect(card.main()).toBeUndefined();
  });

  it('names what kept the agent from testing', () => {
    const why = 'Dev runs an older build. Deploy this branch to Dev, then try again.';
    const card = show(now('blocked', { why, checks: [{ title: first.title }, waits] }));
    expect([card.title(), card.tile()]).toEqual(['Couldn’t test on Dev', 'warning']);
    expect(card.text()).toBe(why);
    expect(card.offered()).toEqual(['Try again']);
    expect(card.rows()).toEqual([]);
    // What the agent has seen before is worth a look.
    card.set(now('blocked', { why }));
    expect(card.rows()).toHaveLength(3);
    card.set(now('blocked', { why, environment: 'Production' }), { status: 'Merged' });
    expect(card.title()).toBe('Couldn’t check Production');
  });

  it('keeps the results of a test that was stopped', async () => {
    const card = show(now('running'), { status: 'Running' });
    await card.press();
    expect(reviews.stopTest).toHaveBeenCalledOnce();
    // The agent takes a moment to stop.
    expect(card.buttons()[0].getAttribute('aria-busy')).toBe('true');
    card.set(now('stopped'));
    expect(card.title()).toBe('Dev test stopped');
    expect(card.text()).toBe('2 of 3 checks finished. The rest did not run.');
    expect(card.rows()[2]).toBe('Did not run: Old refunds stay as they are');
    expect(card.offered()).toEqual(['Test again']);
    expect(card.buttons()[0].getAttribute('aria-busy')).toBeNull();
    expect(document.activeElement).toBe(card.buttons()[0]);
  });

  it('says what the agent repairs, and offers nothing meanwhile', () => {
    const card = show(now('fixing', { checks: [first, second, broken] }), { status: 'Running' });
    expect(card.title()).toBe('Codex is fixing the problem');
    expect(card.text()).toBe('Refund 12 has no date.');
    expect(card.offered()).toEqual([]);
    card.set(now('fixing', { checks: [first, broken, broken] }));
    expect(card.text()).toBe('2 of 3 checks failed.');
  });

  it('leaves merged work alone after a problem on Production', () => {
    const card = show(now('failed', { environment: 'Production', checks: [first, broken] }), { status: 'Merged' });
    expect(card.title()).toBe('Production check failed');
    expect(card.offered()).toEqual([]);
    expect(card.main()).toBeUndefined();
  });

  it('ignores a press that was meant for the button before', async () => {
    const card = show(now('running'), { status: 'Running' });
    // The test ends under the hand of the person who wants to stop it.
    card.set(now('passed', { checks: [first, second] }));
    clock -= 700;
    await card.press();
    expect(reviews.test).not.toHaveBeenCalled();
    clock += 700;
    await card.press();
    expect(reviews.test).toHaveBeenCalledOnce();
  });

  it('takes nothing from the test on Dev into the check of Production', async () => {
    const card = show(now('stopped'));
    reviews.test.mockRejectedValueOnce(refusal('BUSY'));
    await card.press();
    expect(card.alert()).toBe('Text of the client');
    card.set(now('blocked', { environment: 'Production' }), { status: 'Merged' });
    expect(card.alert()).toBeUndefined();
    // The button was still about Dev when the person reached for it.
    clock -= 700;
    await card.press();
    expect(reviews.test).toHaveBeenCalledOnce();
    clock += 700;
    await card.press();
    expect(reviews.test).toHaveBeenLastCalledWith(
      expect.anything(),
      'Production',
      expect.anything(),
      'The release contains the merged commits',
    );
  });

  it('starts nothing without the AI app', async () => {
    const card = show(now('stopped'));
    card.allowed.mockReturnValue(false);
    await card.press();
    expect(reviews.test).not.toHaveBeenCalled();
    expect(card.refresh).not.toHaveBeenCalled();
    // A test that runs can be stopped in any case.
    card.set(now('running'));
    await card.press();
    expect(reviews.stopTest).toHaveBeenCalledOnce();
  });

  it('says why nothing was started', async () => {
    const text = 'by-hand.ts changed in the meantime. Check the changes, then try again.';
    const card = show(now('stopped'));
    const announce = vi.spyOn(TestBed.inject(Announcer), 'announce');
    reviews.test.mockRejectedValueOnce(refusal('STALE', text));
    await card.press();
    expect(card.alert()).toBe(text);
    expect(card.refresh).toHaveBeenCalledOnce();
    expect(announce).not.toHaveBeenCalledWith('Codex is testing on Dev.');
    expect(card.buttons()[0].getAttribute('aria-busy')).toBeNull();
    // What is new on the page does not hide it, and the next test does.
    card.set(now('blocked'));
    expect(card.alert()).toBe(text);
    card.set(now('running'));
    expect(card.alert()).toBeUndefined();
  });

  it('says why a test goes on, and nothing about one that has just ended', async () => {
    const card = show(now('running'));
    reviews.stopTest.mockResolvedValueOnce(false);
    await card.press();
    expect(card.alert()).toBeUndefined();
    expect(card.buttons()[0].getAttribute('aria-busy')).toBeNull();
    reviews.stopTest.mockRejectedValueOnce(refusal('DENIED'));
    await card.press();
    expect(card.alert()).toBe('Text of the client');
  });

  it('tells about a failure when the person is in another run already', async () => {
    const card = show(now('stopped'));
    let fail!: () => void;
    reviews.test.mockReturnValue(
      new Promise((_, reject) => (fail = () => reject(refusal('BUSY')))),
    );
    await card.press();
    card.set(now('stopped'), { id: 'r2' });
    expect(card.buttons()[0].getAttribute('aria-busy')).toBeNull();
    fail();
    await card.settle();
    expect(card.alert()).toBeUndefined();
    expect(card.failed).toHaveBeenCalledExactlyOnceWith(
      'PAY-318 · Show the refund reason: Text of the client',
    );
  });

  it('tells about a failure when the person has left the page', async () => {
    const card = show(now('stopped'));
    let fail!: () => void;
    reviews.test.mockReturnValue(
      new Promise((_, reject) => (fail = () => reject(refusal('BUSY')))),
    );
    await card.press();
    card.fixture.destroy();
    fail();
    const news = { title: 'Show the refund reason', body: 'Text of the client', tone: 'warning' };
    await vi.waitFor(() => expect(TestBed.inject(Toasts).all()).toMatchObject([news]));
    expect(card.failed).not.toHaveBeenCalled();
  });

  it('shows the words of the agent and of the ticket as plain text', () => {
    const text = '<img src=x onerror=alert(1)> **bold** [link](https://example.com)';
    const card = show(now('blocked', { why: text, checks: [first, { ...second, title: text, finding: text }] }));
    expect(card.text()).toBe(text);
    expect(card.rows()[1]).toBe(`Passed: ${text} ${text}`);
    expect(card.host.querySelector('img, a, strong')).toBeNull();
  });
});
