import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Run } from './model';
import { newsOf, Notices, resultOf } from './notices';

const run = (status: string, over: Partial<Run> = {}) => ({ id: 'r1', agent: 'codex', status, ...over }) as Run;

describe('Notices of the system', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    TestBed.resetTestingModule();
  });

  it('are about what an agent needs and where it could not go on', () => {
    const working = run('Running');
    const asks = (waits: Run['waits']) => newsOf(working, run('Needs you', { waits }));
    expect(asks({ since: '', question: 'How many retries?' })).toBe('Codex asks: How many retries?');
    const request = { id: 'q', connection: 'orders-dev', tool: 'sql_execute', text: 'DELETE FROM carts' };
    expect(asks({ since: '', request })).toBe('Codex needs your decision about orders-dev');
    expect(asks({ since: '' })).toBe('Codex needs your answer');
    expect(newsOf(working, run('Failed'))).toBe('Codex could not go on');
    // The person has stopped it, or knows already. What has finished is told once Git has been asked.
    for (const [before, now] of [
      ['Running', 'Stopped'],
      ['Running', 'Running'],
      ['Needs you', 'Needs you'],
      ['Failed', 'Failed'],
      ['Running', 'In review'],
    ])
      expect(newsOf(run(before), run(now))).toBe('');
    const test = (state: string) => ({ test: { environment: 'Dev', state, done: 1, total: 3 } }) as Partial<Run>;
    expect(newsOf(run('Running', test('running')), run('In review', test('failed')))).toBe('Dev test failed');
    expect(newsOf(run('In review', test('failed')), run('In review', test('failed')))).toBe('');
    // Assist takes care of what its test has found.
    expect(newsOf(run('Running', test('running')), run('Running', { ...test('failed'), assist: { going: true } }))).toBe('');
  });

  it('say what an agent leaves behind', () => {
    const standing = { files: 0, added: 0, removed: 0 };
    expect(resultOf(run('In review'))).toBe('Codex has finished');
    const held = 'The test passed. This changes payments, so you merge it.';
    expect(resultOf(run('In review', { assist: { held } }))).toBe(held);
    expect(resultOf(run('In review', { standing: { ...standing, files: 1 } }))).toBe('Codex has finished. 1 file changed');
    expect(resultOf(run('In review', { standing: { ...standing, files: 3 } }))).toBe('Codex has finished. 3 files changed');
    expect(resultOf(run('Merged', { standing: { ...standing, into: ['main', 'develop'] } }))).toBe(
      'Codex has finished. The work is in main and develop',
    );
  });

  it('go to the desktop only while the person is somewhere else', () => {
    const tell = vi.fn();
    vi.stubGlobal('workspaceNotices', tell);
    const front = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const notices = TestBed.inject(Notices);
    notices.show(run('In review'), 'PAY-1 · Retry refunds', 'Codex has finished');
    expect(tell).not.toHaveBeenCalled();
    front.mockReturnValue(false);
    notices.show(run('In review'), 'PAY-1 · Retry refunds', 'Codex has finished');
    expect(tell).toHaveBeenCalledExactlyOnceWith('show', {
      ...{ run: 'r1', title: 'PAY-1 · Retry refunds', body: 'Codex has finished' },
    });
    tell.mockClear();
    // The icon learns only of another number.
    for (const count of [0, 2, 2, 1]) notices.count(count);
    expect(tell.mock.calls).toEqual([
      ['count', 0],
      ['count', 2],
      ['count', 1],
    ]);
  });

  it('do nothing in a browser', () => {
    const notices = TestBed.inject(Notices);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    notices.show(run('Failed'), 'A chat', 'Codex could not go on');
    notices.count(3);
    expect(() => notices.listen(vi.fn(), vi.fn())()).not.toThrow();
  });
});
