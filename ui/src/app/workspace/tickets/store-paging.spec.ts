import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Binding, Issue, TicketsStore } from './tickets-store';

const jira: Binding = {
  id: 'j',
  provider: 'jira',
  host: 'example.atlassian.net',
  account: 'demo',
  scopes: ['WEB'],
  checked: '2026-01-01T00:00:00Z',
  pending: false,
};
const first: Issue = {
  id: 'j.1.1.1',
  source: 'jira',
  key: 'WEB-1',
  scope: 'WEB',
  title: 'First',
  status: 'Open',
  type: 'Task',
  phase: 'todo',
  revision: jira.checked,
};
const second = { ...first, id: 'j.1.2.2', key: 'WEB-2', title: 'Second' };
const page = (issues: Issue[], next?: string, partial = false) => ({
  value: { issues, next, partial },
});
function deferredPage() {
  let resolve!: (result: ReturnType<typeof page>) => void;
  const promise = new Promise<ReturnType<typeof page>>((done) => (resolve = done));
  return { promise, resolve };
}

describe('Task list continuation', () => {
  const list = vi.fn<NonNullable<typeof window.workspace>[string]>();
  let store: TicketsStore;
  beforeEach(() => {
    list.mockReset().mockResolvedValueOnce(page([first], 'next'));
    window.workspace = {
      'integration.status': async () => ({ value: [jira] }),
      'issue.list': list,
    };
    store = TestBed.inject(TicketsStore);
  });
  afterEach(() => {
    delete window.workspace;
  });

  it('loads one batch from the selected source and keeps the latest version of each issue', async () => {
    const other = { ...jira, id: 'other', host: 'other.atlassian.net' };
    window.workspace!['integration.status'] = async () => ({ value: [jira, other] });
    list.mockResolvedValueOnce(page([], 'other-next'));
    const older = { ...first, title: 'Older', revision: '2025-12-31T00:00:00Z' };
    list.mockResolvedValueOnce(page([older, second]));
    await store.refresh();
    expect(store.more()).toEqual([jira, other]);
    expect(store.warnings()).toEqual([]);
    await store.loadMore(jira.id);
    await store.loadMore(jira.id);
    expect(list).toHaveBeenCalledTimes(3);
    expect(list).toHaveBeenLastCalledWith({ id: 'j', cursor: 'next' });
    expect(store.issues()).toEqual([first, second]);
    expect(store.more()).toEqual([other]);
  });

  it('refreshes the requested depth atomically and follows only fresh cursors', async () => {
    await store.refresh();
    list.mockResolvedValueOnce(page([second], 'unread', true));
    await store.loadMore(jira.id);
    expect(store.warnings()).toHaveLength(1);
    const updated = { ...first, title: 'Updated' };
    list.mockResolvedValueOnce(page([updated], 'fresh'));
    const pending = deferredPage();
    list.mockReturnValueOnce(pending.promise);
    const refresh = store.refresh();
    await vi.waitFor(() => expect(list).toHaveBeenLastCalledWith({ id: 'j', cursor: 'fresh' }));
    expect(store.issues()).toEqual([first, second]);
    pending.resolve(page([second], 'remaining'));
    await refresh;
    expect(list).toHaveBeenCalledTimes(4);
    expect(store.issues()).toEqual([updated, second]);
    expect(store.warnings()).toEqual([]);
    expect(store.more()).toEqual([jira]);
  });

  it('discards a late continuation when the account is disconnected', async () => {
    await store.refresh();
    const pending = deferredPage();
    list.mockReturnValueOnce(pending.promise);
    const more = store.loadMore(jira.id);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    window.workspace!['integration.status'] = async () => ({ value: [] });
    window.workspace!['integration.disconnect'] = async () => ({ value: [] });
    await store.configure('integration.disconnect', { id: jira.id });
    pending.resolve(page([second], 'later'));
    await more;
    expect(store.issues()).toEqual([]);
    expect(store.more()).toEqual([]);
  });

  it('coalesces clicks and asks only for the changes after a concurrent edit', async () => {
    await store.refresh();
    const updated = { ...second, title: 'Edited', revision: '2026-01-02T00:00:00Z' };
    list.mockResolvedValueOnce(page([second], 'later'));
    list.mockResolvedValueOnce(page([updated]));
    const more = store.loadMore(jira.id);
    await store.loadMore(jira.id);
    store.changed();
    await more;
    await vi.waitFor(() => expect(store.busy()).toBe(false));
    expect(list).toHaveBeenCalledTimes(3);
    expect(list).toHaveBeenLastCalledWith({ id: 'j', since: expect.any(String) });
    expect(store.issues()).toEqual([updated, first]);
    expect(store.more()).toEqual([jira]);
  });

  it('never sends a cursor or retains results after a scope change', async () => {
    await store.refresh();
    window.workspace!['integration.status'] = async () => ({
      value: [{ ...jira, scopes: ['NEW'] }],
    });
    list.mockResolvedValueOnce(page([]));
    await store.loadMore(jira.id);
    expect(list).toHaveBeenLastCalledWith({ id: 'j' });
    expect(store.issues()).toEqual([]);
    expect(store.more()).toEqual([]);
  });

  it('keeps a batch on an outage of any length and drops all pages on denial', async () => {
    await store.refresh();
    list.mockResolvedValueOnce({ error: 'UNAVAILABLE' });
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await store.loadMore(jira.id);
    vi.useRealTimers();
    expect(store.issues()).toEqual([first]);
    expect(store.more()).toEqual([jira]);
    expect(store.warnings()).toHaveLength(1);
    list.mockResolvedValueOnce({ error: 'DENIED' });
    await store.loadMore(jira.id);
    expect(store.more()).toEqual([]);
    expect(store.issues()).toEqual([]);
    expect(store.visible(first)).toBe(false);
  });

  it('starts again from the head by itself when the place of the next batch is lost', async () => {
    await store.refresh();
    list.mockResolvedValueOnce({ error: 'STALE' });
    list.mockResolvedValueOnce(page([first], 'fresh'));
    list.mockResolvedValueOnce(page([second], 'last'));
    await store.loadMore(jira.id);
    expect(list.mock.calls.slice(1).map(([input]) => input)).toEqual([
      { id: 'j', cursor: 'next' },
      { id: 'j' },
      { id: 'j', cursor: 'fresh' },
    ]);
    expect(store.issues()).toEqual([first, second]);
    expect(store.warnings()).toEqual([]);
    list.mockResolvedValueOnce(page([]));
    await store.loadMore(jira.id);
    expect(list).toHaveBeenLastCalledWith({ id: 'j', cursor: 'last' });
  });

  it('gives up after a second lost place, keeps the list and offers another try', async () => {
    await store.refresh();
    list.mockResolvedValue({ error: 'STALE' });
    await store.loadMore(jira.id);
    expect(list).toHaveBeenCalledTimes(3);
    expect(store.issues()).toEqual([first]);
    expect(store.warnings()[0].error).toContain('changed');
    list.mockResolvedValue(page([second]));
    await store.retry(jira.id);
    expect(list).toHaveBeenLastCalledWith({ id: 'j' });
    expect(store.issues()).toEqual([second]);
    expect(store.warnings()).toEqual([]);
  });
});
