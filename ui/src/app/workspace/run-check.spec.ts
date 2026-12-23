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
    const [startOver, failed, ready, allowed] = Array.from({ length: 4 }, () => vi.fn());
    const refresh = vi.fn(async (): Promise<void> => undefined);
    allowed.mockReturnValue(true);
    card.startOver.subscribe(startOver);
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
      ...{ fixture, host, set, buttons, settle, startOver, failed, ready, allowed, refresh },
      title: () => words(host.querySelector('.gw-card__title')),
      text: () => words(host.querySelector('.gw-card__description')),
      offered: () => buttons().map(words),
      main: () => words(host.querySelector('.gw-btn--primary')),
      tile: () => host.querySelector('.gw-icon-tile')!.className.split('--')[1],
      plan: () => Array.from(host.querySelectorAll('.studio-bullets li'), words),
      rows: () => Array.from(host.querySelectorAll('.studio-check-list li'), words),
      alert: () => words(host.querySelector('[role="alert"]')),
      press: async (index = 0) => {
        buttons()[index].focus();
        buttons()[index].click();
        await settle();
      },
    };
  }

  it('says what the agent is about to check', () => {
    const card = show({ environment: 'Dev', state: 'idle' }, {}, [
      'Support sees the reason.',
      'Old refunds stay as they are',
    ]);
    expect(card.host.getAttribute('role')).toBe('region');
    expect(card.host.getAttribute('aria-labelledby')).toBe(card.host.querySelector('h2')!.id);
    expect(card.title()).toBe('Test on Dev');
    expect(card.text()).toBe('Codex runs 3 checks with test data.');
    expect(card.offered()).toEqual(['Start test']);
    // The next step of the work is the main one.
    expect(card.main()).toBeUndefined();
    expect(words(card.host.querySelector('summary'))).toBe('What Codex checks');
    expect(card.plan()).toEqual([
      'Dev runs the reviewed commits',
      'Support sees the reason',
      'Old refunds stay as they are',
    ]);
    expect(card.ready).toHaveBeenCalledOnce();
  });
  const words = (at: Element | null) => at?.textContent?.trim();

  it('has checks of its own for work without acceptance criteria', () => {
    reviews.dirty = true;
    const dev = show({ environment: 'Dev', state: 'idle' });
    expect(dev.plan()).toEqual([
      'Dev runs the reviewed changes',
      'The changed behavior works as expected',
      'Edge cases work without duplicate effects or regressions',
    ]);
    // Nothing may be changed there, so what a ticket asks for cannot be tried out.
    const production = show({ environment: 'Production', state: 'idle' }, { status: 'Merged' }, [
      'Support sees the reason',
    ]);
    expect(production.title()).toBe('Verify on Production');
    expect(production.text()).toBe('Codex runs 3 checks without changing anything.');
    expect(production.offered()).toEqual(['Start check']);
    expect(production.plan()).toEqual([
      'The release contains the merged commits',
      'Existing records show the expected outcome',
      'Errors and duplicate events stay at the level before the release',
    ]);
  });

  it('starts the test that the card describes, once', async () => {
    const many = Array.from({ length: 60 }, (_, i) => `Case ${i}.`);
    const card = show({ environment: 'Dev', state: 'idle' }, {}, many);
    expect(card.text()).toBe('Codex runs 40 checks with test data.');
    let answer!: () => void;
    reviews.test.mockReturnValue(new Promise((resolve) => (answer = () => resolve(undefined))));
    const announce = vi.spyOn(TestBed.inject(Announcer), 'announce');
    await card.press();
    expect(card.buttons()[0].getAttribute('aria-busy')).toBe('true');
    await card.press();
    expect(reviews.test).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'r1', revision: 1 }),
      'Dev',
      card.plan().slice(1),
    );
    expect(announce).not.toHaveBeenCalledWith('Codex is testing on Dev.');
    answer();
    await card.settle();
    expect(card.refresh).toHaveBeenCalledOnce();
    expect(announce).toHaveBeenLastCalledWith('Codex is testing on Dev.');
  });

  it('shows how far the agent is, and leaves the focus on the button', async () => {
    const card = show({ environment: 'Dev', state: 'idle' });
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
    expect(card.offered()).toEqual(['Ask Codex to fix it', 'Test again']);
    expect(card.main()).toBe('Ask Codex to fix it');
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

  it('counts nothing after a change of the code', () => {
    const card = show(now('outdated'));
    expect(card.title()).toBe('Dev test is out of date');
    expect(card.text()).toBe('The code changed after the last test.');
    expect(card.offered()).toEqual(['Test again']);
    // The next test has its own list, and the results of the last one are gone.
    expect(card.rows()).toEqual([]);
    expect(card.plan()[0]).toBe('Dev runs the reviewed commits');
    // A repository that cannot be read hides whether anything has changed.
    card.set({ ...now('outdated', { state: 'passed' }), unread: true });
    expect([card.title(), card.tile()]).toEqual(['Dev test may be out of date', 'neutral']);
    expect(card.text()).toBe(
      'GateRook could not read the changes, so it cannot tell whether this result still counts.',
    );
    expect(card.offered()).toEqual(['Test again']);
    expect(card.rows()).toEqual([]);
  });

  it('asks the agent for a fix and leaves the focus close by', async () => {
    const card = show(now('failed', { checks: [first, second, broken] }));
    const announce = vi.spyOn(TestBed.inject(Announcer), 'announce');
    const fixing = now('fixing', { checks: [first, second, broken] });
    const prompt = document.body.appendChild(document.createElement('textarea'));
    prompt.id = 'prompt';
    card.refresh.mockImplementation(async () => card.set(fixing, { status: 'Running' }));
    await card.press();
    expect(reviews.repair).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'r1' }));
    expect(card.title()).toBe('Codex is fixing the problem');
    expect(card.text()).toBe('Refund 12 has no date.');
    expect(card.offered()).toEqual([]);
    expect(announce).toHaveBeenLastCalledWith('Codex is fixing the problem.');
    expect(document.activeElement).toBe(prompt);
    card.set(now('fixing', { checks: [first, broken, broken] }));
    expect(card.text()).toBe('2 of 3 checks failed.');
  });

  it.each([
    [[first, broken], 'Fix the problem from the Production check: Refund 12 has no date.'],
    [
      [first, broken, { ...second, result: 'failed' as const }],
      'Fix the problems from the Production check:\n' +
        '- Old refunds stay as they are: Refund 12 has no date.\n' +
        '- Support sees the reason: Refund 71 shows it.',
    ],
  ])('leaves merged work alone and drafts its fix', async (checks, request) => {
    const failed = now('failed', { environment: 'Production', checks });
    const card = show(failed, { status: 'Merged' });
    expect(card.title()).toBe('Production check failed');
    expect(card.offered()).toEqual(['Fix in a new run', 'Check again']);
    card.set(failed, { status: 'Merged', ticket: '' });
    expect(card.main()).toBe('Fix in a new chat');
    await card.press();
    expect(card.startOver).toHaveBeenCalledExactlyOnceWith(request);
    expect(reviews.repair).not.toHaveBeenCalled();
    expect(card.refresh).not.toHaveBeenCalled();
  });

  it('ignores a press that was meant for the button before', async () => {
    const card = show(now('running'), { status: 'Running' });
    // The test fails under the hand of the person who wants to stop it.
    card.set(now('failed', { checks: [first, second, broken] }));
    clock -= 700;
    await card.press();
    expect(reviews.repair).not.toHaveBeenCalled();
    clock += 700;
    await card.press();
    expect(reviews.repair).toHaveBeenCalledOnce();
  });

  it('takes nothing from the test on Dev into the check of Production', async () => {
    const card = show({ environment: 'Dev', state: 'idle' });
    reviews.test.mockRejectedValueOnce(refusal('BUSY'));
    await card.press();
    expect(card.alert()).toBe('Text of the client');
    card.set({ environment: 'Production', state: 'idle' }, { status: 'Merged' });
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
    );
  });

  it('starts nothing without the AI app', async () => {
    const card = show({ environment: 'Dev', state: 'idle' });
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
    const card = show({ environment: 'Dev', state: 'idle' });
    const announce = vi.spyOn(TestBed.inject(Announcer), 'announce');
    reviews.test.mockRejectedValueOnce(refusal('STALE', text));
    await card.press();
    expect(card.alert()).toBe(text);
    expect(card.refresh).toHaveBeenCalledOnce();
    expect(announce).not.toHaveBeenCalledWith('Codex is testing on Dev.');
    expect(card.buttons()[0].getAttribute('aria-busy')).toBeNull();
    // What is new on the page does not hide it, and the next test does.
    card.set(now('outdated'));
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
    const card = show({ environment: 'Dev', state: 'idle' });
    let fail!: () => void;
    reviews.test.mockReturnValue(
      new Promise((_, reject) => (fail = () => reject(refusal('BUSY')))),
    );
    await card.press();
    card.set({ environment: 'Dev', state: 'idle' }, { id: 'r2' });
    expect(card.buttons()[0].getAttribute('aria-busy')).toBeNull();
    fail();
    await card.settle();
    expect(card.alert()).toBeUndefined();
    expect(card.failed).toHaveBeenCalledExactlyOnceWith(
      'PAY-318 · Show the refund reason: Text of the client',
    );
  });

  it('tells about a failure when the person has left the page', async () => {
    const card = show({ environment: 'Dev', state: 'idle' });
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
    const card = show({ environment: 'Dev', state: 'idle' }, {}, [text]);
    expect(card.plan()[1]).toBe(text);
    card.set(
      now('blocked', { why: text, checks: [first, { ...second, title: text, finding: text }] }),
    );
    expect(card.text()).toBe(text);
    expect(card.rows()[1]).toBe(`Passed: ${text} ${text}`);
    expect(card.host.querySelector('img, a, strong')).toBeNull();
  });
});
