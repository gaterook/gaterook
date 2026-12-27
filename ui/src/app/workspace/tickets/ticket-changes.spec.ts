import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toasts } from '../../kit/toast';
import { workspaceIcons } from '../icons';
import { Ticket, TicketsStore, type Binding, type Issue } from './tickets';

const jira: Binding = {
  id: 'j',
  provider: 'jira',
  host: 'example.atlassian.net',
  account: 'demo',
  scopes: ['PAY'],
  checked: '2026-01-01T00:00:00Z',
  pending: false,
};
const comment = (id: string, body: string, revision = '2026-01-01') => ({
  id,
  body,
  revision,
  author: 'You',
  own: true,
  edited: false,
});
const ticket = (id: string, over: Partial<Issue> = {}): Issue => ({
  id: 'j.' + id,
  source: 'jira',
  key: 'PAY-' + id,
  scope: 'PAY',
  title: 'Ticket ' + id,
  status: 'To do',
  phase: 'todo',
  type: 'Task',
  revision: 'r1',
  description: '',
  transitions: [{ id: '11', name: 'In progress' }],
  comments: [comment('c1', 'First')],
  ...over,
});

type Reply = { value?: unknown; error?: string };
type Method = (input: { id: string; revision?: string }) => Promise<Reply>;

/** A change keeps to its ticket while the person or somebody else goes on. */
describe('Changes of a ticket', () => {
  let now: Record<string, Issue>;
  const get = vi.fn<Method>();
  const send = vi.fn<Method>();
  const field = '#comment';

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    now = { 'j.1': ticket('1'), 'j.2': ticket('2') };
    get.mockReset().mockImplementation(async ({ id }) => ({ value: now[id] }));
    send.mockReset();
    window.workspace = {
      'integration.status': async () => ({ value: [jira] }),
      'issue.list': async () => ({ value: { issues: Object.values(now), partial: false } }),
      'issue.fields': async () => ({ error: 'UNAVAILABLE' }),
      'issue.get': get as never,
      'issue.edit': send as never,
      'issue.transition': send as never,
      'comment.create': send as never,
      'comment.edit': send as never,
    };
  });
  afterEach(() => {
    delete window.workspace;
  });

  async function open() {
    const f = TestBed.createComponent(Ticket);
    document.body.append(f.nativeElement);
    const host: HTMLElement = f.nativeElement;
    const one = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
      host.querySelector<T>(selector)!;
    const settled = (check: () => void) =>
      vi.waitFor(() => {
        f.detectChanges();
        check();
      });
    const go = async (id: string) => {
      f.componentRef.setInput('ticketId', id);
      await settled(() => expect(one('#edit-issue').disabled).toBe(false));
    };
    const type = (text: string, selector = field) => {
      const box = one<HTMLTextAreaElement>(selector);
      box.value = text;
      box.dispatchEvent(new Event('input'));
      f.detectChanges();
    };
    const press = (label: string) => {
      const button = [...host.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === label,
      );
      button!.click();
      f.detectChanges();
    };
    const box = () => one<HTMLTextAreaElement>(field);
    const alert = () => host.querySelector('[role="alert"]')?.textContent?.trim();
    const store = TestBed.inject(TicketsStore);
    f.componentRef.setInput('ticketId', 'j.1');
    await settled(() => expect(box()).toBeTruthy());
    await go('j.1');
    return { f, host, one, settled, go, type, press, box, alert, store };
  }
  const later = () => {
    let answer!: (reply: Reply) => void;
    return {
      reply: new Promise<Reply>((resolve) => (answer = resolve)),
      answer: (r: Reply) => answer(r),
    };
  };
  const sent = () => send.mock.calls.map(([input]) => input);
  const toasts = () =>
    TestBed.inject(Toasts)
      .all()
      .map(({ title }) => title);

  it('saves an edit into its own ticket although another one is open by then', async () => {
    const { host, one, settled, go, type, press, store } = await open();
    one('#edit-issue').click();
    await settled(() => expect(one('#summary')).toBeTruthy());
    type('Renamed', '#summary');
    window.workspace!['issue.fields'] = async () => ({ value: { current: {}, revision: 'r2' } });
    now['j.1'] = ticket('1', { revision: 'r2', description: 'Theirs' });
    const refusal = later();
    send
      .mockReturnValueOnce(refusal.reply)
      .mockResolvedValueOnce({ value: { ...now['j.1'], revision: 'r3', title: 'Renamed' } });
    press('Save changes');
    // The form is closed, and the page has the new title before the tracker has.
    await settled(() => expect(one('h1').textContent?.trim()).toBe('Renamed'));
    expect(one('#summary')).toBeNull();
    await go('j.2');
    expect(one('h1').textContent?.trim()).toBe('Ticket 2');
    refusal.answer({ error: 'STALE' });
    await settled(() => expect(toasts()).toEqual(['Updated PAY-1']));
    expect(store.detail('j.1')?.title).toBe('Renamed');
    expect(sent()).toEqual([
      { id: 'j.1', revision: 'r1', title: 'Renamed' },
      { id: 'j.1', revision: 'r2', title: 'Renamed' },
    ]);
    expect(one('h1').textContent?.trim()).toBe('Ticket 2');
    expect(store.draft('j.1').issue).toBeUndefined();
    expect(toasts()).toEqual(['Updated PAY-1']);
  });

  it('posts a comment once, whatever the person looks at in the meantime', async () => {
    const { f, host, one, settled, go, type, press, box, store } = await open();
    const posting = later();
    send.mockReturnValueOnce(posting.reply);
    type('Second');
    press('Add comment');
    const comments = () =>
      Array.from(host.querySelectorAll('.studio-comment'), (c) =>
        c.textContent!.replace(/\s+/g, ' ').trim(),
      );
    await settled(() => expect(comments().at(-1)).toMatch(/You Sending….*Second$/));
    expect(box().value).toBe('');
    await go('j.2');
    expect(box().value).toBe('');
    expect(box().disabled).toBe(false);
    type('For the other ticket');
    // Back before the tracker has answered. The comment is still on its way, and the next one waits for it.
    const early = later();
    get.mockReturnValueOnce(early.reply);
    f.componentRef.setInput('ticketId', 'j.1');
    await settled(() => expect(comments().at(-1)).toMatch(/You Sending….*Second$/));
    type('Third');
    one('#comment-form').dispatchEvent(new Event('submit'));
    posting.answer({
      value: ticket('1', {
        revision: 'r2',
        comments: [comment('c1', 'First'), comment('c2', 'Second')],
      }),
    });
    await settled(() => expect(comments().at(-1)).not.toContain('Sending'));
    // An answer from before the change does not hide it.
    early.answer({ value: ticket('1') });
    await Promise.resolve();
    await settled(() => expect(comments()).toHaveLength(2));
    expect(box().value).toBe('Third');
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.draft('j.2').comment).toBe('For the other ticket');
    expect(toasts()).toEqual(['Comment added']);
  });

  it('reports a failure on the ticket that it belongs to, once', async () => {
    const { settled, go, type, press, box, alert } = await open();
    const posting = later();
    send.mockReturnValueOnce(posting.reply);
    type('Second');
    press('Add comment');
    await go('j.2');
    posting.answer({ error: 'UNAVAILABLE' });
    await go('j.2');
    expect(alert()).toBeUndefined();
    await go('j.1');
    await settled(() => expect(alert()).toContain('Unavailable'));
    expect(box().value).toBe('Second');
    await go('j.2');
    await go('j.1');
    expect(alert()).toBeUndefined();
    expect(box().value).toBe('Second');
  });

  it('asks for a look at the ticket after an unknown outcome, also on a later visit', async () => {
    const { f, one, settled, go, type, press, box, alert } = await open();
    send.mockResolvedValueOnce({ error: 'OUTCOME_UNKNOWN' });
    type('Second');
    press('Add comment');
    await settled(() => expect(alert()).toContain('The result is unknown'));
    await go('j.2');
    expect(alert()).toBeUndefined();
    f.componentRef.setInput('ticketId', 'j.1');
    await settled(() => expect(alert()).toContain('The result is unknown'));
    one('#comment-form').dispatchEvent(new Event('submit'));
    expect(send).toHaveBeenCalledTimes(1);
    press('Reload ticket');
    await go('j.1');
    expect(alert()).toBeUndefined();
    expect(box().value).toBe('Second');
  });

  it('keeps unsent text when the tracker refuses a change but still shows the ticket', async () => {
    const { host, settled, type, press, box, alert } = await open();
    send.mockResolvedValue({ error: 'DENIED' });
    type('Second');
    press('Add comment');
    await settled(() => expect(alert()).toContain('Access denied'));
    await settled(() => expect(box().disabled).toBe(false));
    expect(box().value).toBe('Second');
    expect(host.textContent).toContain('First');
    // Without access to the ticket its text goes too.
    get.mockResolvedValue({ error: 'DENIED' });
    press('Add comment');
    await settled(() => expect(box()).toBeNull());
    expect(host.textContent).not.toContain('First');
    expect(TestBed.inject(TicketsStore).drafts.get('j.1')?.comment || '').toBe('');
  });

  it('sends a change again when somebody else changed something that it does not concern', async () => {
    const { one, settled, type, press, box, alert } = await open();
    now['j.1'] = ticket('1', { revision: 'r2', title: 'Theirs' });
    send
      .mockResolvedValueOnce({ error: 'STALE' })
      .mockResolvedValueOnce({ value: { ...now['j.1'], revision: 'r3' } });
    type('Second');
    press('Add comment');
    await settled(() => expect(box().value).toBe(''));
    await settled(() => expect(document.activeElement).toBe(box()));
    expect(sent()).toEqual([
      { id: 'j.1', revision: 'r1', body: 'Second' },
      { id: 'j.1', revision: 'r2', body: 'Second' },
    ]);
    expect(alert()).toBeUndefined();
    now['j.1'] = ticket('1', {
      revision: 'r4',
      status: 'In progress',
      transitions: [{ id: '31', name: 'Done' }],
    });
    send.mockResolvedValueOnce({ error: 'STALE' });
    one('[aria-label^="Jira status"]').click();
    press('In progress');
    await settled(() => expect(alert()).toContain('This ticket changed'));
    expect(one('[aria-label^="Jira status"]').textContent).toContain('In progress');
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('shows both versions of a comment before one replaces the other', async () => {
    const { host, one, settled, type, press, box, alert } = await open();
    press('Edit');
    await settled(() => expect(box().value).toBe('First'));
    type('Mine');
    now['j.1'] = ticket('1', { revision: 'r2', comments: [comment('c1', 'Theirs', '2026-01-02')] });
    send.mockResolvedValueOnce({ error: 'STALE' }).mockResolvedValueOnce({
      value: ticket('1', { revision: 'r3', comments: [comment('c1', 'Mine', '2026-01-03')] }),
    });
    press('Save comment');
    await settled(() => expect(alert()).toContain('This ticket changed'));
    expect(send).toHaveBeenCalledTimes(1);
    expect(box().value).toBe('Mine');
    expect(one('#comment-form details').textContent).toContain('Theirs');
    expect(toasts()).toEqual([]);
    press('Save comment');
    await settled(() => expect(host.querySelector('#comment-form details')).toBeNull());
    await settled(() => expect(toasts()).toEqual(['Comment saved']));
    expect(sent()[1]).toEqual({
      id: 'j.1',
      revision: 'r2',
      comment: 'c1',
      commentRevision: '2026-01-02',
      body: 'Mine',
    });
    await settled(() => expect(box().value).toBe(''));
  });

  it('follows a comment that changed while its text was still the old one', async () => {
    const { host, settled, go, press, box, alert } = await open();
    press('Edit');
    await settled(() => expect(box().value).toBe('First'));
    now['j.1'] = ticket('1', { revision: 'r2', comments: [comment('c1', 'Theirs', '2026-01-02')] });
    await go('j.2');
    await go('j.1');
    await settled(() => expect(box().value).toBe('Theirs'));
    expect(host.querySelector('#comment-form details')).toBeNull();
    expect(alert()).toBeUndefined();
    press('Save comment');
    await settled(() => expect(box().value).toBe(''));
    expect(send).not.toHaveBeenCalled();
    expect(toasts()).toEqual([]);
  });

  it('moves the text of a comment that somebody deleted into the new one', async () => {
    const { settled, go, type, press, box, alert } = await open();
    type('A question');
    press('Edit');
    await settled(() => expect(box().value).toBe('First'));
    type('Mine');
    now['j.1'] = ticket('1', { revision: 'r2', comments: [] });
    await go('j.2');
    await go('j.1');
    await settled(() => expect(box().value).toBe('A question\n\nMine'));
    expect(alert()).toContain('no longer in Jira');
  });

  it('reads the ticket again when the work of a run is merged', async () => {
    const { f, settled, go } = await open();
    const show = (...statuses: string[]) => {
      const runs = statuses.map((status, i) => ({
        ...{ id: 'r' + i, ticket: 'j.1', agent: 'codex', status },
      }));
      f.componentRef.setInput('runs', runs);
      f.detectChanges();
    };
    const done = [{ id: '31', name: 'Done', phase: 'done' as const }];
    now['j.1'] = ticket('1', { transitions: done });
    await go('j.2');
    await go('j.1');
    show('In review');
    const { closing } = f.componentInstance;
    await settled(() => expect(closing()?.label).toBe('Move PAY-1 to Done'));
    get.mockClear();
    // The pull request of the run has closed the ticket.
    now['j.1'] = ticket('1', { status: 'Done', phase: 'done', transitions: [], revision: 'r2' });
    show('Merged');
    await settled(() => expect(closing()).toBeUndefined());
    expect(get.mock.calls).toEqual([[{ id: 'j.1' }]]);
    show('Merged', 'Running');
    show('Merged', 'In review');
    expect(get).toHaveBeenCalledOnce();
  });

  it('says on a run that its status change failed', async () => {
    const { f, one, settled, press, alert } = await open();
    f.componentRef.setInput('view', 'new');
    await settled(() => expect(one('#issue-panel').hidden).toBe(true));
    send.mockResolvedValueOnce({ error: 'UNAVAILABLE' });
    one('[aria-label^="Jira status"]').click();
    press('In progress');
    await settled(() => expect(alert()).toContain('Unavailable'));
    expect(one('[aria-label^="Jira status"]').textContent).toContain('To do');
  });
});
