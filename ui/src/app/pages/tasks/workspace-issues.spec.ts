import { TestBed } from '@angular/core/testing';
import { ApiError } from '../../core/api/api-error';
import { CachedIssues, DevelopmentApi, Issue, IssuePage, IssueQuery, TrackerConnection } from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { TimeService } from '../../core/time/time.service';
import { LIST_FRESH_MS } from './issue-refresh';
import { WorkspaceIssues } from './workspace-issues';

const JIRA = { id: 'tc_1', kind: 'jira', state: 'connected', version: 1, baseUrl: 'https://acme.atlassian.net', settings: {} } as unknown as TrackerConnection;
const issue = (key: string) => ({ connectionId: 'tc_1', key, title: key, status: 'To Do' }) as Issue;
const page = (items: Issue[], next: string | null = null): IssuePage => ({ items, next, failed: [] });

describe('WorkspaceIssues', () => {
  let api: {
    issues: ReturnType<typeof vi.fn<(q: IssueQuery) => Promise<IssuePage>>>;
    cachedIssues: ReturnType<typeof vi.fn<(q: IssueQuery) => Promise<CachedIssues>>>;
  };
  let clock: number;
  let listing: WorkspaceIssues;
  const keys = () => listing.shownIssues().map(i => i.key);
  const site = () => listing.sites().get(JIRA.id)!;

  beforeEach(async () => {
    api = {
      issues: vi.fn(async (q: IssueQuery) => q.cursor ? page([issue('PAY-2')]) : page([issue('PAY-1')], 'second')),
      cachedIssues: vi.fn(async () => ({ items: [], syncedAt: null })),
    };
    clock = Date.parse('2026-12-14T10:00:00Z');
    TestBed.configureTestingModule({
      providers: [
        { provide: DevelopmentApi, useValue: api },
        { provide: TimeService, useValue: { now: () => clock } },
      ],
    });
    listing = TestBed.inject(WorkspaceIssues);
    listing.connect([JIRA]);
    await vi.waitFor(() => expect(site().pending).toBeNull());
    listing.readAhead();
    await vi.waitFor(() => expect(site().items).toHaveLength(2));
    listing.reveal();
    api.issues.mockClear();
  });

  it('keeps the list while it syncs and replaces it once as many issues as it had are read', async () => {
    let first!: (value: IssuePage) => void;
    let second!: (value: IssuePage) => void;
    api.issues.mockImplementation(q => new Promise(resolve => { if (q.cursor) second = resolve; else first = resolve; }));
    listing.refresh();
    expect(site().refreshing).toBe(true);
    expect(site().pending).toBeNull();
    first(page([issue('PAY-3')], 'second'));
    await vi.waitFor(() => expect(api.issues).toHaveBeenCalledTimes(2));
    expect(keys()).toEqual(['PAY-1', 'PAY-2']);
    second(page([issue('PAY-2')]));
    await vi.waitFor(() => expect(keys()).toEqual(['PAY-3', 'PAY-2']));
    expect(site().refreshing).toBe(false);
    expect(site().next).toBeNull();
  });

  it('keeps the detail status when an earlier list read arrives after it', async () => {
    let release!: (result: IssuePage) => void;
    api.issues.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    listing.refresh();
    listing.updateIssue({ ...issue('PAY-1'), status: 'In Review', statusCategory: 'indeterminate' });
    release(page([issue('PAY-1'), issue('PAY-3')]));
    await vi.waitFor(() => expect(site().refreshing).toBe(false));
    expect(keys()).toEqual(['PAY-1', 'PAY-3']);
    expect(listing.shownIssues()[0].status).toBe('In Review');
  });

  it('syncs a list shown again once it is old or GateRook changed an issue while Tasks was closed', async () => {
    listing.connect([JIRA]);
    expect(api.issues).not.toHaveBeenCalled();
    TestBed.inject(EventStream).emit('development.issue-status', { connectionId: JIRA.id, key: 'PAY-1' });
    expect(api.issues).not.toHaveBeenCalled();
    listing.connect([JIRA]);
    await vi.waitFor(() => expect(site().refreshing).toBe(false));
    expect(api.issues).toHaveBeenCalledTimes(2);
    clock += LIST_FRESH_MS;
    listing.connect([JIRA]);
    await vi.waitFor(() => expect(api.issues).toHaveBeenCalledTimes(4));
    // While Tasks is open, a change syncs at once.
    const detach = listing.attach();
    TestBed.inject(EventStream).emit('development.issue-changed', { connectionId: JIRA.id, key: 'PAY-1', field: 'summary' });
    await vi.waitFor(() => expect(api.issues).toHaveBeenCalledTimes(6));
    detach();
  });

  it('shows only what the core still keeps when a sync fails: nothing once access is refused', async () => {
    api.issues.mockRejectedValue(new ApiError('server', 503, { detail: 'Jira is offline.' }));
    api.cachedIssues.mockResolvedValue({ items: [issue('PAY-1')], syncedAt: '2026-12-14T09:59:00Z' });
    listing.refresh();
    await vi.waitFor(() => expect(site().error).toContain('Jira is offline.'));
    expect(keys()).toEqual(['PAY-1', 'PAY-2']);

    api.issues.mockRejectedValue(new ApiError('bad-request', 403, { title: 'Forbidden', detail: 'Access was removed.' }));
    api.cachedIssues.mockResolvedValue({ items: [], syncedAt: null });
    listing.refresh();
    await vi.waitFor(() => expect(site().error).toContain('Access was removed.'));
    expect(keys()).toEqual([]);
  });

  it('reads a new list for other credentials or settings without showing the old one', async () => {
    let answer!: (value: IssuePage) => void;
    api.issues.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    listing.connect([{ ...JIRA, version: 2 }]);
    expect(keys()).toEqual([]);
    await vi.waitFor(() => expect(api.issues).toHaveBeenCalledOnce());
    answer(page([issue('OPS-1')]));
    await vi.waitFor(() => expect(keys()).toEqual(['OPS-1']));
  });
});
