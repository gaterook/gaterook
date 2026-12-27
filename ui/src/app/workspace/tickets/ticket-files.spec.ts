import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toasts } from '../../kit/toast';
import { forMessage } from '../attachments';
import { workspaceIcons } from '../icons';
import { Ticket } from './ticket';
import { TicketsStore, type Binding, type Issue } from './tickets-store';

type Reply = { value: unknown } | { error: string };
const jira: Binding = {
  id: 'j',
  provider: 'jira',
  host: 'example.atlassian.net',
  account: 'demo',
  scopes: ['PAY'],
  checked: '',
  pending: false,
};
const issue: Issue = {
  id: 'j.1.67.67',
  key: 'PAY-5',
  revision: '1',
  source: 'jira',
  scope: 'PAY',
  title: 'Export stops',
  description: 'At 10,000 rows.',
  status: 'To Do',
  phase: 'todo',
  type: 'Task',
  comments: [],
  transitions: [],
};
const shot = { id: 'p1', name: 'Screenshot.png', size: 9, picture: true };
const archive = { id: 'a1', name: 'logs.zip', size: 90, ticketOnly: true };

it('gives a message only what an AI app can read, within its limits', () => {
  const log = (id: string, size: number) => ({ id, name: id + '.log', size });
  const picture = (id: string, size: number) => ({ id, name: id + '.png', size, picture: true });
  const files = [
    archive,
    log('one', 60 << 10),
    log('two', 60 << 10),
    log('three', 30 << 10),
    ...['a', 'b', 'c', 'd'].map((id) => picture(id, 5 << 20)),
  ];
  expect(forMessage(files).map((f) => f.id)).toEqual(['one', 'three', 'a', 'b', 'c']);
});

describe('Files of a ticket', () => {
  let attach: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;
  let now: Issue;
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    attach = vi.fn(async () => ({ value: [] }));
    now = issue;
    window.workspace = {
      'integration.status': async () => ({ value: [jira] }),
      'issue.list': async () => ({ value: { issues: [issue], partial: false } }),
      'issue.get': async () => ({ value: now }),
      'issue.fields': async () => ({ value: { sprints: [] } }),
      'issue.attach': attach,
      'preferences.get': async () => ({ value: null }),
    };
  });
  afterEach(() => {
    delete window.workspace;
  });

  it('reports only what did not get to the ticket, and shows the rest there', async () => {
    const store = TestBed.inject(TicketsStore);
    const { all } = TestBed.inject(Toasts);
    await store.refresh();
    store.keep(issue);
    now = { ...issue, files: [{ id: '9', name: 'Screenshot.png', size: 9, type: 'image/png' }] };
    await store.attach(issue, [shot]);
    expect(attach).toHaveBeenCalledWith({ id: issue.id, files: ['p1'] });
    expect(all()).toEqual([]);
    expect(store.detail(issue.id)?.files).toHaveLength(1);

    attach.mockResolvedValueOnce({ value: [{ name: 'logs.zip', problem: 'FILE_TOO_LARGE' }] });
    await store.attach(issue, [shot, archive]);
    expect(all().at(-1)).toMatchObject({
      tone: 'warning',
      title: 'PAY-5 did not get logs.zip',
      body: 'The ticket system takes only smaller files.',
      link: { href: '#task/j.1.67.67', label: 'Open' },
    });
    attach.mockResolvedValueOnce({ error: 'DENIED' });
    await store.attach(issue, [shot, archive]);
    expect(all().at(-1)).toMatchObject({
      title: 'PAY-5 did not get 2 files',
      body: 'This account cannot add files there.',
    });
  });

  describe('and its move to another status', () => {
    const work = { id: '21', name: 'In Progress', phase: 'active' as const };
    const review = { id: '31', name: 'In Review', phase: 'active' as const };
    let store: TicketsStore;
    let move: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;
    let changes: number;
    /** Something changes the ticket, and Jira notes when. */
    const change = (over: Partial<Issue> = {}) => {
      const revision = new Date(Date.UTC(2026, 11, 27, 10, 0, ++changes)).toISOString();
      now = { ...now, ...over, revision };
      return { value: now };
    };
    const statuses = () => move.mock.calls.map(([input]) => (input as { status: string }).status);
    const toasts = () => TestBed.inject(Toasts).all();
    beforeEach(async () => {
      changes = 0;
      now = { ...issue, transitions: [work, review] };
      change();
      // The core compares the versions before it sends anything.
      move = vi.fn(async (input) => {
        const { revision, status } = input as { revision: string; status: string };
        if (revision !== now.revision) return { error: 'STALE' };
        return change({ status: status === work.id ? work.name : review.name, phase: 'active' });
      });
      window.workspace!['issue.transition'] = move;
      store = TestBed.inject(TicketsStore);
      await store.refresh();
    });

    it('waits for the files that change the ticket at that moment, then tries again', async () => {
      let arrived!: (reply: Reply) => void;
      attach.mockReturnValue(new Promise((resolve) => (arrived = resolve)));
      const adding = store.attach(issue, [shot, archive]);
      move.mockImplementationOnce(async () => {
        change();
        return { error: 'STALE' };
      });
      const moving = store.follow(issue.id, 'In Progress');
      await vi.waitFor(() => expect(move).toHaveBeenCalledOnce());
      await new Promise((done) => setTimeout(done));
      expect(move).toHaveBeenCalledOnce();
      // The last file is there.
      change();
      arrived({ value: [] });
      await Promise.all([adding, moving]);
      expect(statuses()).toEqual(['21', '21']);
      expect(store.known(issue.id)?.status).toBe('In Progress');
      expect(store.change(issue.id)).toMatchObject({ busy: false, error: '' });
      expect(toasts()).toEqual([]);
    });

    it('leaves a ticket where somebody else has put it in the meantime', async () => {
      move.mockImplementationOnce(async () => {
        change({ status: 'Ready for QA', phase: 'active' });
        return { error: 'STALE' };
      });
      await store.follow(issue.id, 'In Progress');
      expect(move).toHaveBeenCalledOnce();
      expect(store.change(issue.id).error).toBe('');
      expect(toasts()).toEqual([]);
    });

    it('gives up on a ticket that never rests, and says what to do', async () => {
      move.mockImplementation(async () => {
        change();
        return { error: 'STALE' };
      });
      await store.follow(issue.id, 'In Progress');
      expect(move).toHaveBeenCalledTimes(3);
      const body = 'The ticket kept changing at that moment. Choose its status by hand.';
      expect(toasts()).toMatchObject([{ title: 'Could not confirm In Progress in Jira', body }]);
      expect(store.change(issue.id)).toMatchObject({ busy: false, unknown: false, error: body });
    });

    it('begins its review after the move that is still on its way', async () => {
      const begun = [store.follow(issue.id, 'In Progress'), store.follow(issue.id, 'In Review')];
      await Promise.all(begun);
      expect(statuses()).toEqual(['21', '31']);
      expect(store.known(issue.id)?.status).toBe('In Review');
    });
  });

  it('shows the files of a ticket, and adds more with an edit', async () => {
    const picture = vi.fn(async (_input: object) => ({
      value: { type: 'image/png', size: 3, data: 'AAAA' },
    }));
    window.workspace!['issue.picture'] = picture;
    window.workspace!['context.pick'] = async () => ({ value: { files: [archive], refused: [] } });
    now = {
      ...issue,
      files: [
        { id: '9', name: 'Screenshot.png', size: 3, type: 'image/png' },
        { id: '10', name: 'trace.zip', size: 90, type: 'application/zip' },
        { id: '11', name: 'huge.png', size: 6 << 20, type: 'image/png' },
      ],
    };
    const fixture = TestBed.createComponent(Ticket);
    fixture.componentRef.setInput('ticketId', issue.id);
    fixture.componentRef.setInput('view', 'issue');
    const host = fixture.nativeElement as HTMLElement;
    const settled = (check: () => void) =>
      vi.waitFor(() => {
        fixture.detectChanges();
        check();
      });
    await TestBed.inject(TicketsStore).refresh();
    await settled(() => expect(host.querySelectorAll('gw-files li')).toHaveLength(3));
    await settled(() =>
      expect(host.querySelector('[aria-label="View Screenshot.png"] img')).not.toBeNull(),
    );
    expect(picture.mock.calls).toEqual([[{ id: issue.id, file: '9', from: 0 }]]);
    const tags = Array.from(
      host.querySelectorAll('gw-files .gw-tag__label'),
      (tag) => tag.textContent,
    );
    expect(tags).toEqual(['trace.zip', 'huge.png']);
    // What a ticket has stays there.
    expect(host.querySelector('gw-files [aria-label^="Remove"]')).toBeNull();

    host.querySelector<HTMLElement>('#edit-issue')!.click();
    await settled(() => expect(host.querySelector('[aria-label="Attach files"]')).not.toBeNull());
    host.querySelector<HTMLElement>('[aria-label="Attach files"]')!.click();
    await settled(() =>
      expect(host.querySelector('gw-ticket-files li')?.textContent).toContain('logs.zip'),
    );
    const save = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Save changes'),
    );
    save!.click();
    await settled(() => expect(host.querySelector('gw-ticket-files')).toBeNull());
    expect(attach).toHaveBeenCalledExactlyOnceWith({ id: issue.id, files: ['a1'] });
  });
});
