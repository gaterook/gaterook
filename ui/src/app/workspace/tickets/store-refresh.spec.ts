import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Binding, Issue, TicketsStore } from './tickets-store';

const MINUTE = 60_000;
const NOW = Date.parse('2026-01-05T09:00:00Z');
const jira: Binding = {
  id: 'j',
  provider: 'jira',
  host: 'example.atlassian.net',
  account: 'demo',
  scopes: ['WEB'],
  checked: '2026-01-01T00:00:00Z',
  pending: false,
};
const next = { id: 5, name: 'Next', state: 'future', startDate: '', endDate: '' };
interface Query {
  since?: string;
  cursor?: string;
}

/** A Jira site as the core reads it. It counts what a request costs: one point and one for each ticket. */
class Site {
  issues: Issue[];
  points = 0;
  readonly queries: Query[] = [];
  error = '';
  /** Until when it refuses everything, and whether the core has met that. */
  until = 0;
  met = false;
  constructor(count: number) {
    this.issues = Array.from({ length: count }, (_, n) => ({
      id: 'j.1.' + (n + 1) + '.' + (n + 1),
      source: 'jira' as const,
      key: 'WEB-' + (n + 1),
      scope: 'WEB',
      title: 'Task ' + (n + 1),
      status: 'Open',
      type: 'Task',
      phase: 'todo' as const,
      revision: new Date(NOW - (n + 10) * 60 * MINUTE).toISOString(),
    }));
  }
  change(at: number, change: Partial<Issue>) {
    this.issues[at] = {
      ...this.issues[at],
      revision: new Date(Date.now()).toISOString(),
      ...change,
    };
    return this.issues[at];
  }
  answer({ since, cursor }: Query) {
    this.queries.push({ ...(since ? { since } : {}), ...(cursor ? { cursor } : {}) });
    if (Date.now() < this.until) {
      this.met = true;
      return { error: 'RATE_LIMITED' };
    }
    if (this.error) return { error: this.error };
    const start = Number(cursor ?? 0);
    const oldest = since ? Date.parse(since) - 6 * MINUTE : 0;
    const rows = this.issues
      .filter((i) => Date.parse(i.revision) >= oldest)
      .sort((a, b) => b.revision.localeCompare(a.revision));
    const issues = rows.slice(start, start + 1000);
    this.points += Math.max(1, Math.ceil(issues.length / 100)) + issues.length;
    const end = start + issues.length;
    return { value: { issues, partial: false, next: end < rows.length ? '' + end : undefined } };
  }
}

describe('A task list that stays open', () => {
  let store: TicketsStore;
  let site: Site;
  let status: () => Binding[];
  function open(count: number) {
    site = new Site(count);
    status = () => {
      const limited = site.met && Date.now() < site.until;
      return [limited ? { ...jira, limited: new Date(site.until).toISOString() } : jira];
    };
    window.workspace = {
      'integration.status': async () => ({ value: status() }),
      'issue.list': async (input) => site.answer(input),
    };
    store = TestBed.inject(TicketsStore);
    return store.refresh();
  }
  beforeEach(() => void vi.useFakeTimers({ now: NOW }));
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete window.workspace;
  });
  const wait = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MINUTE);
  const focus = async () => {
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
  };
  const titles = () => store.issues().map((i) => i.title);
  /** What the person would see after a complete read. */
  const complete = () =>
    [...site.issues].sort((a, b) => b.revision.localeCompare(a.revision)).map((i) => i.title);

  it('begins with what was known before the start, until a ticket system says more', async () => {
    const opened = open(2);
    const [first, second] = site.issues;
    store.remember([
      { ...first, status: 'Done', phase: 'done' },
      { ...second, id: 'j.1.9.9', key: 'WEB-9' },
    ]);
    const known = (id: string) => [store.known(id)?.status, store.told(id)?.status];
    // The core has left out what no account may show, so it counts before the connections are here.
    expect([store.reading(), known(first.id), known(second.id)]).toEqual([
      true,
      ['Done', undefined],
      [undefined, undefined],
    ]);
    await opened;
    expect([store.reading(), known(first.id)]).toEqual([false, ['Open', 'Open']]);
    // No list has this one, so the last word about it still counts.
    expect(known('j.1.9.9')).toEqual(['Open', undefined]);
    // Neither a list that fails nor one that waits says that a task is gone.
    site.error = 'UNAVAILABLE';
    await store.refresh();
    expect(known('j.1.9.9')).toEqual(['Open', undefined]);
    site.error = 'DENIED';
    await store.refresh();
    expect(known('j.1.9.9')).toEqual([undefined, undefined]);
  });
  it.each([
    ['is disconnected', []],
    ['has another project now', [{ ...jira, scopes: ['OPS'] }]],
  ])('keeps nothing of an account that %s', async (_what, bindings) => {
    await open(0);
    store.remember(new Site(1).issues);
    expect(store.known('j.1.1.1')?.key).toBe('WEB-1');
    status = () => bindings;
    await store.refresh();
    expect(store.known('j.1.1.1')).toBeUndefined();
  });
  it('reads a ticket that no list has once, and forgets one that the account may not see', async () => {
    const opened = open(1);
    const [{ id, ...rest }] = site.issues;
    const get = vi.fn(async (input: object) => {
      const { id: asked } = input as { id: string };
      return asked === 'j.1.7.7'
        ? { value: { ...rest, id: asked } }
        : { error: asked === 'j.1.8.8' ? 'DENIED' : 'RATE_LIMITED' };
    });
    window.workspace!['issue.get'] = get;
    store.remember(
      ['j.1.7.7', 'j.1.8.8', 'j.1.9.9'].map((ticket) => ({ ...rest, id: ticket, status: 'Old' })),
    );
    await opened;
    const asked = new Set<string>();
    await store.complete(['j.1.7.7', 'j.1.8.8', 'j.1.9.9', 'j.1.6.6'], asked);
    expect(get).toHaveBeenCalledTimes(3);
    expect(
      ['j.1.7.7', 'j.1.8.8', 'j.1.9.9', id].map((ticket) => store.known(ticket)?.status),
    ).toEqual(['Open', undefined, 'Old', 'Open']);
    // After a limit the rest gets another try.
    expect([...asked]).toEqual(['j.1.7.7', 'j.1.8.8']);
  });

  it('costs a small part of the hourly quota that everybody shares, and misses nothing', async () => {
    await open(2500);
    await store.loadMore(jira.id);
    expect(store.issues()).toHaveLength(2000);
    const before = site.points;
    for (let minute = 0; minute < 60; minute++) {
      if (minute % 3 === 0) site.change(minute, { title: 'Changed ' + minute });
      await wait(1);
    }
    // Jira gives 65,000 points. The complete list again every half minute took 242,400.
    expect(site.points - before).toBeLessThan(500);
    expect(titles()).toEqual(complete().slice(0, 2000));
    expect(store.more()).toEqual([jira]);
  });

  it('brings a person who comes back up to date, but not twice in a moment', async () => {
    await open(3);
    site.change(2, { title: 'Latest' });
    await focus();
    expect(site.queries).toHaveLength(1);
    await wait(0.5);
    await focus();
    await focus();
    expect(site.queries).toHaveLength(2);
    expect(site.queries[1]).toEqual({ since: new Date(NOW).toISOString() });
    expect(titles()[0]).toBe('Latest');
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await wait(30);
    expect(site.queries).toHaveLength(2);
  });

  it('keeps the same rows when nothing has changed, so that nothing is drawn again', async () => {
    await open(3);
    const rows = store.issues();
    site.change(0, {});
    await wait(2);
    const changed = store.issues();
    expect(changed).not.toBe(rows);
    expect(changed[1]).toBe(rows[1]);
    await wait(2);
    expect(store.issues()).toBe(changed);
  });

  it('shows a ticket once after a move and a sprint for all of its tickets', async () => {
    await open(4);
    for (const at of [0, 1, 2]) site.change(at, { sprints: [next] });
    await wait(2);
    // Jira does not touch the tickets of a sprint when it starts. Only one of them changes later.
    await wait(20);
    const active = { ...next, state: 'active' };
    site.change(0, { sprints: [active] });
    site.change(3, { id: 'j.2.4.4', key: 'APP-9' });
    await wait(2);
    expect(store.issues().map((i) => i.key)).toEqual(['WEB-1', 'APP-9', 'WEB-2', 'WEB-3']);
    expect(store.issues().map((i) => i.sprints?.[0].state)).toEqual([
      'active',
      undefined,
      'active',
      'active',
    ]);
  });

  it('reads everything again after some hours, because nothing tells about a deleted ticket', async () => {
    await open(3);
    site.issues.splice(1, 1);
    await wait(5 * 60);
    expect(store.issues()).toHaveLength(3);
    await wait(62);
    expect(store.issues()).toHaveLength(2);
    expect(site.queries.filter((q) => !q.since)).toHaveLength(2);
  });

  it('reads a list that cannot be followed once more, then waits', async () => {
    await open(3);
    await wait(16);
    site.queries.length = 0;
    site.error = 'STALE';
    await wait(10);
    // The changes, then the whole list. Neither is asked for again within a quarter of an hour.
    expect(site.queries).toEqual([{ since: expect.any(String) }, {}]);
    expect(store.issues()).toHaveLength(3);
    site.error = '';
    site.change(1, { title: 'Followed' });
    await wait(8);
    expect(titles()[0]).toBe('Followed');
    expect(store.warnings()).toEqual([]);
  });

  it('puts a changed or a new ticket into the list without a request', async () => {
    await open(3);
    const saved: Issue = {
      ...site.change(2, { title: 'Edited' }),
      description: 'Long text',
      comments: [],
      transitions: [],
    };
    store.saved(saved);
    store.saved({ ...saved, id: 'j.1.9.9', key: 'WEB-9', title: 'New' });
    expect(titles()).toEqual(['Edited', 'New', 'Task 1', 'Task 2']);
    expect(store.issues()[0]).not.toHaveProperty('description');
    expect(store.detail(saved.id)).toEqual(saved);
    expect(site.queries).toHaveLength(1);
    // The search of Jira still has the old version.
    site.issues[2] = { ...saved, title: 'Task 3', revision: new Date(NOW - MINUTE).toISOString() };
    await store.refresh();
    expect(titles().slice(0, 2)).toEqual(['Edited', 'New']);
  });

  it('keeps a change that is saved while an older answer is on its way', async () => {
    await open(3);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    window.workspace!['issue.list'] = async (input) => {
      const answer = site.answer(input);
      await held;
      return answer;
    };
    const old = site.issues[1];
    const read = store.refresh();
    await vi.advanceTimersByTimeAsync(0);
    store.saved({ ...old, title: 'Edited', revision: new Date(NOW).toISOString() });
    release();
    await read;
    expect(titles()).toEqual(['Edited', 'Task 1', 'Task 3']);
  });

  it('shares one read of a ticket, except after a change', async () => {
    await open(1);
    let reads = 0;
    window.workspace!['issue.get'] = async () => ({
      value: { ...site.issues[0], title: 'Read ' + ++reads },
    });
    const [a, b, c] = await Promise.all([
      store.load('j.1.1.1'),
      store.load('j.1.1.1'),
      store.load('j.1.1.1', true),
    ]);
    expect([a.title, b.title, c.title]).toEqual(['Read 1', 'Read 1', 'Read 2']);
    expect((await store.load('j.1.1.1')).title).toBe('Read 3');
  });

  it('takes a ticket without access out of the list', async () => {
    await open(3);
    store.forget((id) => id === 'j.1.2.2');
    expect(titles()).toEqual(['Task 1', 'Task 3']);
  });

  it('sends nothing during a limit and goes on by itself when it ends', async () => {
    await open(3);
    site.until = NOW + 20 * MINUTE;
    await wait(2);
    expect(site.queries).toHaveLength(2);
    expect(store.issues()).toHaveLength(3);
    expect(store.warnings()[0].binding.limited).toBe('2026-01-05T09:20:00.000Z');
    expect(store.warnings()[0].checked).toEqual(new Date(NOW));
    await wait(10);
    await focus();
    await store.retry(jira.id);
    await store.refresh();
    expect(site.queries).toHaveLength(2);
    site.change(1, { title: 'During the limit' });
    await wait(7.9);
    expect(site.queries).toHaveLength(2);
    await wait(0.2);
    expect(site.queries).toHaveLength(3);
    expect(titles()[0]).toBe('During the limit');
    expect(store.warnings()).toEqual([]);
  });

  it('tells when a limit ends that a single ticket has met', async () => {
    await open(3);
    window.workspace!['issue.get'] = async () => ({ error: 'RATE_LIMITED' });
    site.until = NOW + 20 * MINUTE;
    site.met = true;
    await expect(store.load('j.1.1.1')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(store.binding('j.1.1.1')?.limited).toBe('2026-01-05T09:20:00.000Z');
    expect(store.issues()).toHaveLength(3);
  });

  it('asks less and less often for a list that never comes, and at once on request', async () => {
    await open(0);
    status = () => [{ ...jira, id: 'k' }];
    site.error = 'UNAVAILABLE';
    await wait(2);
    site.queries.length = 0;
    await wait(60);
    expect(site.queries.length).toBeLessThan(8);
    const before = site.queries.length;
    await store.retry('k');
    expect(site.queries).toHaveLength(before + 1);
  });

  it('forgets a list without access, and reads it again as soon as the account is connected', async () => {
    await open(3);
    site.error = 'AUTH_REQUIRED';
    await wait(2);
    expect(store.issues()).toEqual([]);
    expect(store.denied()).toEqual(['j']);
    expect(store.refused()).toEqual(['j']);
    expect(store.warnings()[0].error).toContain('Jira no longer accepts your API token.');
    await wait(30);
    site.error = '';
    const again = { ...jira, checked: '2026-01-05T09:32:00Z' };
    status = () => [again];
    window.workspace!['integration.result'] = async () => ({ value: [again] });
    await store.configure('integration.result', { id: 'j', scopes: ['WEB'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.issues()).toHaveLength(3);
    expect(store.denied()).toEqual([]);
    expect(store.refused()).toEqual([]);
  });

  it('learns from a single ticket that a token is no longer accepted, but not that access is lost', async () => {
    await open(3);
    const answer = vi.fn(async (_input: object) => ({ error: 'DENIED' }));
    window.workspace!['issue.get'] = answer;
    await expect(store.load('j.1.1.1')).rejects.toThrow('Access denied');
    expect([store.refused(), store.issues().length]).toEqual([[], 3]);
    answer.mockResolvedValue({ error: 'AUTH_REQUIRED' });
    await expect(store.load('j.1.1.1')).rejects.toThrow();
    expect([store.refused(), store.issues()]).toEqual([['j'], []]);
    // It comes back by itself if the tracker accepts the token after all.
    await wait(2);
    expect([store.refused(), store.issues().length]).toEqual([[], 3]);
  });

  it('keeps the list when its sign-in is renewed and drops it when the account changes', async () => {
    await open(3);
    const rows = store.issues();
    status = () => [{ ...jira, checked: '2026-01-05T09:01:00Z' }];
    await wait(2);
    expect(store.issues()).toBe(rows);
    expect(store.bindings()[0].checked).toBe('2026-01-05T09:01:00Z');
    expect(site.queries[1].since).toBeDefined();
    status = () => [{ ...jira, method: 'token' }];
    await wait(2);
    expect(site.queries[2]).toEqual({});
  });
});
