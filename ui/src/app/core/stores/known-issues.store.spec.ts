import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ApiError } from '../api/api-error';
import { DevelopmentApi, Issue, TrackerConnection } from '../api/development.api';
import { EventStream } from '../events/event-stream';
import { TimeService } from '../time/time.service';
import { DevelopmentStore } from './development.store';
import { KNOWN_ISSUE_FRESH_MS, KnownIssues } from './known-issues.store';

const JIRA = { id: 'tc_1', kind: 'jira', state: 'connected', version: 1 } as TrackerConnection;
const ISSUE = { connectionId: 'tc_1', key: 'PAY-311', title: 'Retry refunds', status: 'In Progress' } as Issue;

describe('KnownIssues', () => {
  let api: { issue: ReturnType<typeof vi.fn> };
  let connections: ReturnType<typeof signal<readonly TrackerConnection[] | null>>;
  let clock: number;
  let known: KnownIssues;

  beforeEach(() => {
    api = { issue: vi.fn().mockResolvedValue(ISSUE) };
    connections = signal<readonly TrackerConnection[] | null>([JIRA]);
    clock = Date.parse('2026-12-14T10:00:00Z');
    TestBed.configureTestingModule({
      providers: [
        { provide: DevelopmentApi, useValue: api },
        { provide: DevelopmentStore, useValue: { connections } },
        { provide: TimeService, useValue: { now: () => clock } },
      ],
    });
    known = TestBed.inject(KnownIssues);
  });

  it('shares a read in flight and answers from a current read without asking again', async () => {
    const [first, second] = [known.read(ISSUE), known.read(ISSUE)];
    expect(known.pending(ISSUE)).toBe(true);
    expect(await first).toEqual(ISSUE);
    expect(await second).toEqual(ISSUE);
    expect(known.issue(ISSUE)).toEqual(ISSUE);
    expect(known.readAt(ISSUE)).toBe('2026-12-14T10:00:00.000Z');
    clock += KNOWN_ISSUE_FRESH_MS - 1;
    await known.read(ISSUE);
    expect(api.issue).toHaveBeenCalledOnce();
    clock += 1;
    await known.read(ISSUE);
    expect(api.issue).toHaveBeenCalledTimes(2);
  });

  it('shows nothing read under other credentials or settings, or while the connection is not connected', async () => {
    known.remember(ISSUE);
    expect(known.issue(ISSUE)).toEqual(ISSUE);
    connections.set([{ ...JIRA, state: 'changed' }]);
    expect(known.issue(ISSUE)).toBeNull();
    connections.set([{ ...JIRA, version: 2 }]);
    expect(known.issue(ISSUE)).toBeNull();
    connections.set(null);
    expect(known.issue(ISSUE)).toBeNull();
    // A read that began under version 1 answers for none when version 2 arrives meanwhile.
    connections.set([JIRA]);
    let answer!: (issue: Issue) => void;
    api.issue.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const read = known.read({ ...ISSUE, key: 'PAY-312' });
    connections.set([{ ...JIRA, version: 2 }]);
    answer({ ...ISSUE, key: 'PAY-312' });
    await read;
    expect(known.issue({ ...ISSUE, key: 'PAY-312' })).toBeNull();
  });

  it('forgets an issue whose read is refused, retries only once the failure is old, and never for an unknown connection', async () => {
    known.remember(ISSUE);
    clock += KNOWN_ISSUE_FRESH_MS;
    api.issue.mockRejectedValueOnce(new ApiError('bad-request', 403, { title: 'Forbidden' }));
    await expect(known.read(ISSUE)).rejects.toBeInstanceOf(ApiError);
    expect(known.issue(ISSUE)).toBeNull();
    expect(known.failed(ISSUE)).toBe(true);
    expect(await known.read(ISSUE)).toBeNull();
    expect(api.issue).toHaveBeenCalledOnce();
    clock += KNOWN_ISSUE_FRESH_MS;
    expect(await known.read(ISSUE)).toEqual(ISSUE);
    expect(known.failed(ISSUE)).toBe(false);
    expect(await known.read({ ...ISSUE, connectionId: 'tc_9' })).toBeNull();
    expect(api.issue).toHaveBeenCalledTimes(2);
  });

  it('reads an issue again after GateRook changed it, showing the last read meanwhile', async () => {
    await known.read(ISSUE);
    TestBed.inject(EventStream).emit('development.issue-status', { connectionId: ISSUE.connectionId, key: ISSUE.key });
    let answer!: (issue: Issue) => void;
    api.issue.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const read = known.read(ISSUE);
    expect(known.issue(ISSUE)).toEqual(ISSUE);
    expect(known.pending(ISSUE)).toBe(false);
    answer({ ...ISSUE, status: 'Done' });
    await read;
    expect(known.issue(ISSUE)?.status).toBe('Done');
  });
});
