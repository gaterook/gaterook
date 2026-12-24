import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import type { Project } from '../model';
import { NewTicket, headline, type CreatedTicket, type TicketOrigin } from './new-ticket';
import type { Proposal } from './ticket-draft';
import { TicketsStore, type Binding } from './tickets-store';

type Reply = { value: unknown } | { error: string };
type Call = (input: object) => Promise<Reply>;

const jira: Binding = {
  id: 'j',
  provider: 'jira',
  host: 'example.atlassian.net',
  account: 'demo',
  scopes: ['PAY', 'WEB'],
  scopeNames: { PAY: 'Payments', WEB: 'Web' },
  checked: '',
  pending: false,
};
const github: Binding = {
  id: 'g',
  provider: 'github',
  host: 'github.com',
  account: 'demo',
  scopes: ['example/api'],
  checked: '',
  pending: false,
};
const apps = [
  { id: 'claude-desktop', label: 'Claude Desktop · Work' },
  { id: 'codex', label: 'Codex · Personal' },
];
const origin: TicketOrigin = {
  purpose: 'list',
  text: '',
  files: [],
  apps,
  preferred: 'claude-desktop',
  sources: [],
  worker: { agent: 'codex', mode: 'Bypass' },
};
/** What the window gets from a message box with a connected app. */
const message: Partial<TicketOrigin> = {
  purpose: 'attach',
  text: 'Retry the webhooks',
  drafted: true,
};
const proposal: Proposal = {
  title: 'Retry failed refund webhooks',
  type: 'Bug',
  description: 'A webhook can fail while the provider is unavailable.',
  criteria: ['Stop after three retries.', 'Log the refund ID.'],
};
const text = [
  'A webhook can fail while the provider is unavailable.',
  'Acceptance criteria',
  '- Stop after three retries.',
  '- Log the refund ID.',
].join('\n');
const trace = { id: 'f1', name: 'trace.txt', size: 5 };
const people = [
  { id: 'jo', name: 'Jo' },
  { id: 'me', name: 'Alex' },
];

it('takes a title from the start of a longer text', () => {
  expect(headline('  Retry the webhooks\nThey fail at night.')).toBe('Retry the webhooks');
  const sentence = 'The webhooks of the payment provider fail every night. ';
  expect(headline(sentence + 'Nobody retries them. '.repeat(9))).toBe(
    (sentence + 'Nobody retries them. '.repeat(3)).trim(),
  );
  const long = headline('word '.repeat(60));
  expect(long).toMatch(/^(word )+word…$/);
  expect(long.length).toBeLessThanOrEqual(120);
  expect(headline('x'.repeat(300))).toBe('x'.repeat(119) + '…');
});

describe('New ticket', () => {
  let draft: ReturnType<typeof vi.fn<Call>>;
  let early: ReturnType<typeof vi.fn<Call>>;
  let cancel: ReturnType<typeof vi.fn<Call>>;
  let create: ReturnType<typeof vi.fn<Call>>;
  let saved: ReturnType<typeof vi.fn<Call>>;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    draft = vi.fn<Call>(async () => ({ value: proposal }));
    early = vi.fn<Call>(async () => ({ value: true }));
    cancel = vi.fn<Call>(async () => ({ value: true }));
    saved = vi.fn<Call>(async () => ({ value: true }));
    create = vi.fn<Call>(async () => ({
      value: { id: 'j.1.1.1', key: 'PAY-400', source: 'jira', scope: 'PAY', title: 'T' },
    }));
    window.workspace = {
      'integration.status': async () => ({ value: [jira, github] }),
      'issue.list': async () => ({ value: { issues: [], partial: false } }),
      'issue.fields': async (input) => ({
        value:
          (input as { id: string }).id === 'j'
            ? {
                types: ['Task', 'Bug', 'Story'].map((name) => ({ id: 'type-' + name, name })),
                sprints: [],
                assignees: people,
                me: 'me',
              }
            : { labels: [{ id: 'bug', name: 'bug' }] },
      }),
      'issue.draft': draft,
      'issue.draft.prepare': early,
      'issue.draft.cancel': cancel,
      'issue.create': create,
      'preferences.get': async () => ({ value: null }),
      'preferences.save': saved,
      'repository.branches': async (input) => ({
        value: {
          branch: 'main',
          head: 'a1',
          heads: { main: 'a1' },
          branches: ['main', 'release'],
          dirty: (input as { id: string }).id === 'web',
        },
      }),
    };
  });
  afterEach(() => {
    delete window.workspace;
  });

  async function open(over: Partial<TicketOrigin> = {}, projects: Project[] = [], usual = '') {
    const fixture = TestBed.createComponent(NewTicket);
    fixture.componentRef.setInput('origin', { ...origin, ...over });
    fixture.componentRef.setInput('projects', projects);
    fixture.componentRef.setInput('folders', { api: 'api', web: 'web' });
    fixture.componentRef.setInput('usual', () => usual);
    const created: CreatedTicket[] = [];
    fixture.componentInstance.created.subscribe((ticket) => created.push(ticket));
    const host = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
      // Replies of the simulated desktop arrive in later tasks.
      await new Promise((resolve) => setTimeout(resolve));
      fixture.detectChanges();
    };
    await settle();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.componentInstance.metadata()).toBeDefined();
    });
    await settle();
    const find = <T extends HTMLElement>(selector: string) => host.querySelector<T>(selector)!;
    const press = async (selector: string) => {
      find(selector).click();
      await settle();
    };
    const type = async (selector: string, value: string) => {
      const field = find<HTMLTextAreaElement>(selector);
      field.value = value;
      field.dispatchEvent(new Event('input'));
      await settle();
    };
    const key = async (selector: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        cancelable: true,
        bubbles: true,
        ...init,
      });
      find(selector).dispatchEvent(event);
      await settle();
      return event;
    };
    return {
      fixture,
      window: fixture.componentInstance,
      host,
      created,
      find,
      press,
      type,
      key,
      settle,
      form: () => [
        find<HTMLInputElement>('#summary').value,
        find<HTMLTextAreaElement>('#description').value,
      ],
    };
  }
  /** Lets the test decide when the app answers. */
  function later() {
    let answer!: (reply: Reply) => void;
    draft.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    return (reply: Reply) => answer(reply);
  }

  it('creates a ticket from a title and Enter, in one window and without an AI app', async () => {
    const t = await open();
    document.body.append(t.host);
    const buttons = [...t.host.querySelectorAll('.gw-dialog__footer button')];
    expect(buttons.map((b) => b.textContent?.trim())).toEqual([
      'Cancel',
      'Create and start',
      'Create',
    ]);
    expect(t.find('#ticket-create').classList).toContain('gw-btn--primary');
    await t.type('#summary', ' Retry the webhooks ');
    expect((await t.key('#summary')).defaultPrevented).toBe(true);
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: 'j',
        scope: 'PAY',
        title: 'Retry the webhooks',
        description: '',
        type: 'type-Task',
        // The task list starts with the person's own tasks.
        assignees: ['me'],
      }),
    );
    expect(t.created).toMatchObject([{ issue: { key: 'PAY-400' }, another: false }]);
    expect(t.created[0].start).toBeUndefined();
    // Nothing went to an AI app, and none had to start for these few words.
    expect([...draft.mock.calls, ...early.mock.calls, ...cancel.mock.calls]).toEqual([]);
    t.host.remove();
  });

  it('needs a title, a finished word and a new press of the key', async () => {
    const t = await open();
    const report = vi.spyOn(t.find<HTMLInputElement>('#summary'), 'reportValidity');
    await t.type('#summary', '  ');
    await t.key('#summary');
    expect(report).toHaveBeenCalledOnce();
    await t.type('#summary', 'Fix the sync');
    await t.key('#summary', { isComposing: true });
    await t.key('#summary', { repeat: true });
    await t.key('#description');
    expect(create).not.toHaveBeenCalled();
    await t.key('#description', { metaKey: true });
    expect(create).toHaveBeenCalledOnce();
  });

  it('waits for the fields of the project when the person is faster', async () => {
    const read = window.workspace!['issue.fields'];
    let answer = () => {};
    window.workspace!['issue.fields'] = (input) =>
      new Promise((done) => (answer = () => void read(input).then(done)));
    const fixture = TestBed.createComponent(NewTicket);
    fixture.componentRef.setInput('origin', origin);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.componentInstance.scope()).toBe('PAY');
    });
    const t = fixture.componentInstance;
    fixture.detectChanges();
    t.summary.set('Retry the webhooks');
    const done = t.create();
    expect(t.saving()).toBe('create');
    expect(create).not.toHaveBeenCalled();
    answer();
    await done;
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'type-Task' }));
  });

  it('starts the next ticket where the last one went, also after a restart', async () => {
    const t = await open();
    void t.window.destination('WEB');
    await t.settle();
    await t.type('#summary', 'Retry the webhooks');
    await t.press('#ticket-create');
    const place = { account: 'j', scope: 'WEB' };
    expect(saved).toHaveBeenCalledExactlyOnceWith({ id: 'newTicket', value: place });
    expect((await open()).window.scope()).toBe('WEB');
    TestBed.resetTestingModule().configureTestingModule({ providers: [workspaceIcons()] });
    window.workspace!['preferences.get'] = async () => ({
      value: { account: 'g', scope: 'example/api' },
    });
    const again = await open();
    expect([again.window.selected(), again.window.scope()]).toEqual(['github', 'example/api']);
    // A place that is gone gives way, and so does one that cannot be read.
    for (const reply of [{ value: { account: 'old', scope: 'X' } }, { error: 'UNAVAILABLE' }]) {
      TestBed.resetTestingModule().configureTestingModule({ providers: [workspaceIcons()] });
      window.workspace!['preferences.get'] = async () => reply;
      expect((await open()).window.scope()).toBe('PAY');
    }
  });

  it('puts a longer text into the description and takes its title from it', async () => {
    const t = await open();
    const paste = (value: string) => {
      const event = new Event('paste', { cancelable: true, bubbles: true });
      Object.defineProperty(event, 'clipboardData', { value: { getData: () => value } });
      t.find('#summary').dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(paste('Retry the webhooks')).toBe(false);
    expect(paste(' Retry the webhooks\nThey fail at night. ')).toBe(true);
    await t.settle();
    expect(t.form()).toEqual(['Retry the webhooks', 'Retry the webhooks\nThey fail at night.']);
    expect(paste('More\nlines')).toBe(true);
    await t.settle();
    expect(t.form()[0]).toBe('Retry the webhooks');
    expect(t.form()[1]).toMatch(/at night\.\n\nMore\nlines$/);
  });

  it('is ready for the title of the next ticket after "Create another"', async () => {
    const t = await open({ apps: [] });
    document.body.append(t.host);
    t.find('.gw-dialog__footer input').click();
    await t.type('#summary', 'Retry refund webhooks');
    const confirm = t.find('#ticket-create');
    confirm.focus();
    let answer = () => {};
    const value = { id: 'j.1.1.1', key: 'PAY-400', source: 'jira', scope: 'PAY', title: 'T' };
    create.mockReturnValueOnce(new Promise((done) => (answer = () => done({ value }))));
    await t.press('#ticket-create');
    expect(confirm.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(confirm);
    confirm.click();
    expect(create).toHaveBeenCalledOnce();
    answer();
    await vi.waitFor(() =>
      expect(t.created).toMatchObject([{ issue: { key: 'PAY-400' }, another: true }]),
    );
    await vi.waitFor(async () => {
      await t.settle();
      expect(document.activeElement).toBe(t.find('#summary'));
    });
    expect(t.form()).toEqual(['', '']);
    t.host.remove();
  });

  describe('with an AI app', () => {
    it('writes the ticket into the form, which stays usable meanwhile', async () => {
      const answer = later();
      const t = await open({ ...message, text: 'Retry the webhooks\nThey fail at night.' });
      expect(draft).toHaveBeenCalledExactlyOnceWith({
        agent: 'claude-desktop',
        text: 'Retry the webhooks\nThey fail at night.',
      });
      expect(t.form()).toEqual(['Retry the webhooks', 'Retry the webhooks\nThey fail at night.']);
      expect(t.find('#ticket-drafting').title).toBe('Claude Desktop is writing the ticket');
      expect(t.find<HTMLButtonElement>('#ticket-create').disabled).toBe(false);
      answer({ value: proposal });
      await t.settle();
      expect(t.form()).toEqual([proposal.title, text]);
      expect(t.find('#value-type').textContent).toBe('Bug');
      expect(create).not.toHaveBeenCalled();
      // The person's own words are one press away, until they change the draft.
      await t.press('#ticket-undo');
      expect(t.form()).toEqual(['Retry the webhooks', 'Retry the webhooks\nThey fail at night.']);
      expect(t.find('#value-type').textContent).toBe('Task');
      await t.press('#ticket-write');
      expect(t.form()).toEqual([proposal.title, text]);
      await t.type('#summary', 'Retry refund webhooks');
      expect(t.find('#ticket-undo')).toBeNull();
      await t.press('#ticket-create');
      expect(create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title: 'Retry refund webhooks', description: text }),
      );
    });

    it('creates the ticket from the words in the form when the person does not wait', async () => {
      const answer = later();
      const t = await open(message);
      await t.press('#ticket-create');
      expect(cancel).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title: 'Retry the webhooks', description: '' }),
      );
      answer({ value: proposal });
      await t.settle();
      expect(t.window.summary()).toBe('Retry the webhooks');
    });

    it('does not write over what the person has typed in the meantime', async () => {
      const answer = later();
      const t = await open(message);
      await t.type('#description', 'Only refunds.');
      answer({ value: { ...proposal, question: 'Which provider?' } });
      await t.settle();
      expect(t.form()).toEqual(['Retry the webhooks', 'Only refunds.']);
      expect(t.find('#ticket-question')).toBeNull();
      await t.press('#ticket-use');
      expect(t.form()).toEqual([proposal.title, text]);
      expect(t.find('#ticket-question')).not.toBeNull();
      await t.press('#ticket-undo');
      expect(t.form()).toEqual(['Retry the webhooks', 'Only refunds.']);
    });

    it('shows its question beside the finished draft and takes an answer with one press', async () => {
      const question = {
        question: 'What happens to the other orders?',
        options: ['Skip the order.'],
      };
      draft.mockResolvedValueOnce({ value: { ...proposal, ...question } });
      const t = await open(message);
      expect(t.form()).toEqual([proposal.title, text]);
      expect(t.find('label[for="ticket-answer"]').textContent).toBe(question.question);
      // The app starts again for the answer.
      expect(early).toHaveBeenCalledExactlyOnceWith({ agent: 'claude-desktop' });
      await t.press('#ticket-suggestions button');
      const asked = { agent: 'claude-desktop', text: 'Retry the webhooks' };
      expect(draft).toHaveBeenLastCalledWith({
        ...asked,
        question: question.question,
        answer: 'Skip the order.',
      });
      expect(t.find('#ticket-question')).toBeNull();
      await t.press('#ticket-undo');
      expect(t.form()).toEqual(['Retry the webhooks', '']);

      draft.mockResolvedValueOnce({ value: { ...proposal, ...question, options: [] } });
      await t.press('#ticket-write');
      expect(draft).toHaveBeenLastCalledWith(asked);
      expect(t.find('#ticket-suggestions')).toBeNull();
      await t.key('#ticket-answer');
      expect(draft).toHaveBeenCalledTimes(3);
      await t.type('#ticket-answer', ' Cancel them. ');
      await t.key('#ticket-answer');
      expect(draft).toHaveBeenLastCalledWith(expect.objectContaining({ answer: 'Cancel them.' }));
      expect(create).not.toHaveBeenCalled();
    });

    it('lets the person choose the app and never sends words by itself elsewhere', async () => {
      const t = await open({ text: 'Retry the webhooks' });
      expect(t.window.summary()).toBe('Retry the webhooks');
      expect(draft).not.toHaveBeenCalled();
      t.find('[aria-controls="draft-agent"]').click();
      t.find('#draft-agent [data-value="codex"]').click();
      await t.settle();
      expect(t.find('#ticket-write').title).toBe('Write with Codex · Personal');
      await t.press('#ticket-write');
      expect(draft).toHaveBeenCalledExactlyOnceWith({ agent: 'codex', text: 'Retry the webhooks' });
      const long = await open({ ...message, text: 'x'.repeat(10001) });
      expect(long.window.body()).toHaveLength(10001);
      expect(long.find<HTMLButtonElement>('#ticket-write').disabled).toBe(true);
      expect((await open({ apps: [] })).find('#ticket-ai')).toBeNull();
      expect((await open({ apps: [apps[0]] })).find('#draft-agent')).toBeNull();
      expect(draft).toHaveBeenCalledOnce();
    });

    it('starts the app once there is something to work with, and ends what nobody needs', async () => {
      const t = await open();
      await t.type('#summary', 'Retry the webhooks');
      expect(early).not.toHaveBeenCalled();
      await t.type('#description', 'They fail');
      await t.type('#description', 'They fail at night');
      expect(early).toHaveBeenCalledExactlyOnceWith({ agent: 'claude-desktop' });
      t.fixture.destroy();
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      later();
      const waiting = await open(message);
      waiting.fixture.destroy();
      expect(cancel).toHaveBeenCalledTimes(2);
      const finished = await open(message);
      finished.fixture.destroy();
      expect(cancel).toHaveBeenCalledTimes(2);
    });

    it('keeps the words when the app fails or is disconnected', async () => {
      draft.mockResolvedValueOnce({ error: 'UNAVAILABLE' });
      const t = await open(message);
      const alert = () => t.find('[role="alert"]').textContent;
      expect(alert()).toContain('Claude Desktop · Work did not draft this ticket.');
      expect(t.find('#ticket-drafting')).toBeNull();
      expect(t.form()).toEqual(['Retry the webhooks', '']);
      draft.mockResolvedValueOnce({ error: 'DENIED' });
      await t.press('#ticket-write');
      expect(alert()).toContain('is no longer connected');
      await t.press('#ticket-create');
      expect(create).toHaveBeenCalledOnce();
    });

    it('writes the criteria the way the tracker shows them and leaves edited text alone', async () => {
      const t = await open(message);
      t.window.switchProvider(github);
      await t.settle();
      expect(t.form()[1]).toBe(
        proposal.description +
          '\n\n## Acceptance criteria\n\n- Stop after three retries.\n- Log the refund ID.',
      );
      await t.type('#description', 'My own text');
      t.window.switchProvider(jira);
      await t.settle();
      expect(t.form()).toEqual([proposal.title, 'My own text']);
      await vi.waitFor(async () => {
        await t.settle();
        expect(t.find('#value-type').textContent).toBe('Bug');
      });
    });
  });

  it('closes with Escape, except while it creates the ticket', async () => {
    const { fixture, host } = await open();
    const escape = () =>
      host.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
    // An event handler of a template that returns false would keep the window open.
    expect(escape()).toBe(true);
    fixture.componentInstance.saving.set('create');
    expect(escape()).toBe(false);
  });

  it('goes to the chosen account when a system has several', async () => {
    const second: Binding = {
      ...jira,
      id: 'second',
      host: 'second.atlassian.net',
      scopes: ['OPS', 'PAY'],
    };
    window.workspace!['integration.status'] = async () => ({ value: [jira, second, github] });
    const store = TestBed.inject(TicketsStore);
    store.prefer('second');
    const t = await open();
    expect([t.window.binding()?.id, t.window.scope()]).toEqual(['second', 'OPS']);
    const options = [...t.find<HTMLSelectElement>('#destination').options];
    expect(options.map((o) => o.text.trim())).toEqual([
      'Jira · example.atlassian.net',
      'Jira · second.atlassian.net',
      'GitHub',
    ]);
    // A project that only one account shows decides before the last place.
    store.prefer('j', 'WEB');
    const ops = await open({ sources: ['jira:OPS'] });
    expect(ops.window.binding()?.id).toBe('second');
  });

  it('says why a title is too long for another tracker', async () => {
    const t = await open({ sources: ['github:example/api'] });
    await t.type('#summary', 'x'.repeat(256));
    t.window.switchProvider(jira);
    await vi.waitFor(() => expect(t.window.loading()).toBe(false));
    await t.settle();
    const said = vi.spyOn(HTMLInputElement.prototype, 'setCustomValidity');
    await t.press('#ticket-create');
    expect(said.mock.calls).toEqual([['Use at most 255 characters.'], ['']]);
    expect(create).not.toHaveBeenCalled();
    said.mockRestore();
    await t.type('#summary', 'x'.repeat(255));
    await t.press('#ticket-create');
    expect(create).toHaveBeenCalledOnce();
  });

  it('puts a ticket where the project in front has its own', async () => {
    const t = await open({ sources: ['github:example/api'] });
    expect(t.window.selected()).toBe('github');
    const w = await open({ sources: ['jira:WEB', 'github:example/api'] });
    expect([w.window.selected(), w.window.scope()]).toEqual(['jira', 'WEB']);
  });

  it('says what stays in the workspace when a chat becomes a ticket', async () => {
    const t = await open({ ...message, purpose: 'link', files: [trace] });
    expect(t.host.textContent).toContain('Only the ticket is linked.');
    expect(t.host.textContent).toContain('These files stay in the workspace.');
    expect(t.find('.gw-tag__label').textContent).toBe('trace.txt');
    // The chat goes on, so there is nothing to start.
    expect(t.find('#ticket-start')).toBeNull();
    await t.key('#summary', { metaKey: true, shiftKey: true });
    expect(create).not.toHaveBeenCalled();
    await t.press('#ticket-create');
    expect(JSON.stringify([...draft.mock.calls, ...create.mock.calls])).not.toContain('trace');
    expect(t.created[0].files).toEqual([]);
  });

  describe('with files', () => {
    const shot = { id: 'p1', name: 'Screenshot.png', size: 9, picture: true };
    const archive = { id: 'a1', name: 'logs.zip', size: 90, ticketOnly: true };
    let taken: Record<'pick' | 'drop' | 'paste', ReturnType<typeof vi.fn<Call>>>;
    beforeEach(() => {
      const added = (...files: object[]) =>
        vi.fn<Call>(async (input) => {
          const known = (input as { files: string[] }).files.map((id) => ({
            id,
            name: id,
            size: 1,
          }));
          return { value: { files: [...known, ...files], refused: [] } };
        });
      taken = { pick: added(archive), drop: added(trace), paste: added(shot) };
      for (const [how, call] of Object.entries(taken)) window.workspace!['context.' + how] = call;
      window.workspace!['context.picture'] = async () => ({ error: 'FILE_CHANGED' });
    });
    /** The desktop keeps the files of an event out of the page and says so with this. */
    const event = (type: string, files: object = {}) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(e, { clipboardData: { getData: () => '' }, ...files });
      return e;
    };
    async function give(t: Awaited<ReturnType<typeof open>>, selector: string, e: Event) {
      if (e.type === 'paste')
        t.host.addEventListener('paste', (now) => now.preventDefault(), {
          capture: true,
          once: true,
        });
      t.find(selector).dispatchEvent(e);
      await t.settle();
    }
    const names = (t: Awaited<ReturnType<typeof open>>) =>
      Array.from(t.host.querySelectorAll('gw-files li'), (li) => li.textContent.trim());

    it('takes what the person pastes, drops and picks, and hands it over with the ticket', async () => {
      const t = await open();
      expect(t.find('gw-ticket-files').hidden).toBe(true);
      await give(t, '#summary', event('paste'));
      const dropped = event('drop', { dataTransfer: { files: [trace], types: ['Files'] } });
      await give(t, '#description', dropped);
      expect(dropped.defaultPrevented).toBe(true);
      await t.press('[aria-label="Attach files"]');
      await t.settle();
      expect(taken.paste).toHaveBeenCalledWith({ files: [], ticket: true });
      expect(taken.pick).toHaveBeenCalledWith({ files: ['p1', 'f1'], ticket: true });
      expect(names(t)).toHaveLength(3);
      await t.press('gw-files [aria-label="Remove f1"], gw-files [aria-label="Remove trace.txt"]');
      expect(names(t)).toHaveLength(2);
      await t.type('#summary', 'Export stops');
      await t.press('#ticket-create');
      expect(create.mock.calls[0][0]).not.toHaveProperty('files');
      expect(t.created[0].files.map((f) => f.id)).toEqual(['p1', 'a1']);
    });
    it('leaves plain text to the field, and says why a file stays away', async () => {
      const t = await open();
      t.find('#description').dispatchEvent(event('paste'));
      await t.settle();
      expect(taken.paste).not.toHaveBeenCalled();
      const refused = [{ name: 'video.mov', problem: 'huge' }];
      window.workspace!['context.paste'] = async () => ({ value: { files: [], refused } });
      await give(t, '#description', event('paste'));
      expect(t.find('gw-ticket-files [role="alert"]').textContent).toContain(
        '100 MB. Skipped video.mov',
      );
    });
    it('gives GitHub none, and says so', async () => {
      const t = await open({ sources: ['github:example/api'] });
      expect(t.find('[aria-label="Attach files"]')).toBeNull();
      await give(t, '#description', event('paste'));
      expect(taken.paste).not.toHaveBeenCalled();
      expect(t.find('gw-ticket-files').textContent).toContain(
        'GitHub takes files only on its own page.',
      );
      t.window.switchProvider(jira);
      await t.settle();
      expect(t.find('gw-ticket-files').hidden).toBe(true);
      t.window.switchProvider(github);
      t.window.files.set([trace]);
      await t.type('#summary', 'Export stops');
      await t.press('#ticket-create');
      expect(t.created[0].files).toEqual([]);
    });
    it('attaches the files of a message once the person says so', async () => {
      const t = await open({ ...message, drafted: false, files: [trace, shot] });
      await t.press('#ticket-share');
      expect(t.host.textContent).not.toContain('These files stay in the workspace.');
      expect(names(t)).toHaveLength(2);
      await t.press('#ticket-create');
      expect(t.created[0].files).toEqual([trace, shot]);
    });
    it('begins the next ticket without the files of the last one', async () => {
      const t = await open();
      t.window.files.set([trace]);
      t.window.another = true;
      await t.type('#summary', 'Export stops');
      await t.press('#ticket-create');
      expect(t.created[0]).toMatchObject({ another: true, files: [trace] });
      expect(t.window.files()).toEqual([]);
    });
  });

  it('opens with the fields that it knows, and keeps the choice when newer ones arrive', async () => {
    const first = await open();
    expect(first.window.fields()).toMatchObject({ type: 'type-Task', assignees: ['me'] });
    first.fixture.destroy();
    let finish!: (reply: Reply) => void;
    const ask = vi.fn<Call>(() => new Promise((resolve) => (finish = resolve)));
    window.workspace!['issue.fields'] = ask;
    // A recent answer is still good.
    const second = await open();
    expect(ask).not.toHaveBeenCalled();
    expect(second.host.textContent).not.toContain('Checking available fields');
    second.fixture.destroy();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 6 * 60_000);
    try {
      const t = await open();
      expect(ask).toHaveBeenCalledOnce();
      expect(t.window.loading()).toBe(false);
      t.window.fields.update((picks) => ({ ...picks, type: 'type-Bug', assignees: ['jo'] }));
      finish({
        value: { types: [{ id: 'type-Bug', name: 'Bug' }], assignees: [people[1]], me: 'me' },
      });
      await t.settle();
      expect(t.window.metadata()?.types).toHaveLength(1);
      expect(t.window.fields()).toMatchObject({ type: 'type-Bug', assignees: [] });
      // The tracker takes nothing that it no longer offers, so the window asks once more.
      create.mockResolvedValueOnce({ error: 'INVALID_INPUT' });
      await t.type('#summary', 'Export stops');
      await t.press('#ticket-create');
      expect(ask).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  describe('that starts at once', () => {
    const project = (id: string, sources: string[], folders: string[]): Project => ({
      id,
      name: id.toUpperCase(),
      folders,
      sources,
      assignee: '',
      status: '',
      keyword: '',
      memory: '',
      revision: 1,
    });
    const projects = [
      project('payments', ['jira:PAY'], ['api', 'web']),
      project('site', ['jira:WEB'], ['web']),
    ];
    const start: Partial<TicketOrigin> = { text: 'Retry the webhooks' };
    type Window = Awaited<ReturnType<typeof open>>;
    const place = (t: Window) => t.find('gw-project-picker > button').textContent.trim();
    const pick = async (t: Window, id: string) => {
      const list = t.find('#pick-repo');
      if (list.hidden) t.find('gw-project-picker > button').click();
      list.querySelector<HTMLElement>(`[data-value="${id}"]`)!.click();
      await t.settle();
    };
    const sources = (t: Window) =>
      vi.waitFor(async () => {
        await t.settle();
        const repos = t.find('.studio-run-picker');
        expect(repos).not.toBeNull();
        return repos.title.split('\n');
      });

    it('proposes the project of the destination and shows its repositories', async () => {
      const t = await open(start, projects);
      expect(place(t)).toBe('PAYMENTS');
      expect(await sources(t)).toEqual(['api · main · Worktree', 'web · main · Worktree']);
      void t.window.destination('WEB');
      await t.settle();
      expect(place(t)).toBe('SITE');
      expect(await sources(t)).toEqual(['web · main · Worktree']);
      await vi.waitFor(async () => {
        await t.settle();
        expect(t.window.metadata()).toBeDefined();
      });
      await t.press('#ticket-start');
      expect(t.created[0].start).toMatchObject({
        project: 'site',
        rows: [{ id: 'web', base: 'main', direct: false, included: true }],
      });
    });

    it('waits for a choice when no project or several match', async () => {
      const t = await open(start, projects.slice(1));
      expect(place(t)).toBe('Choose project');
      await t.press('#ticket-start');
      expect(create).not.toHaveBeenCalled();
      // The choice opens by itself. A window for a new project has no room here.
      expect(t.find('#pick-repo').hidden).toBe(false);
      expect(t.find('#pick-repo').textContent).not.toContain('New project');
      await pick(t, '');
      expect(place(t)).toBe('No Project');
      expect(t.find('.studio-run-picker')).toBeNull();
      await t.press('#ticket-start');
      expect(t.created[0].start).toEqual({ project: '', rows: [] });
    });

    it('says who starts to work and needs a connected app for it', async () => {
      const t = await open(start, projects);
      expect(t.find('#ticket-start').title).toContain('Starts Codex · Bypass');
      await t.key('#description', { ctrlKey: true, shiftKey: true });
      expect(t.created[0].start?.project).toBe('payments');
      const nobody = await open({ ...start, worker: undefined }, projects);
      expect(nobody.find<HTMLButtonElement>('#ticket-start').disabled).toBe(true);
      await nobody.key('#description', { ctrlKey: true, shiftKey: true });
      expect(create).toHaveBeenCalledOnce();
    });

    it('creates without a work project, and proposes the one of earlier work', async () => {
      const undecided = await open(start, [projects[1]]);
      expect(place(undecided)).toBe('Choose project');
      await undecided.press('#ticket-create');
      expect(undecided.created).toHaveLength(1);
      const t = await open(start, [projects[1]], 'site');
      expect(place(t)).toBe('SITE');
    });

    it('keeps the setup of the message', async () => {
      const repo = {
        branch: 'main',
        head: 'a1',
        heads: { main: 'a1' },
        branches: ['main', 'release'],
        dirty: false,
      };
      const rows = [
        { id: 'web', name: 'web', repo, base: 'release', direct: false, included: true },
      ];
      const t = await open({ ...start, setup: { project: 'site', picked: true, rows } }, projects);
      expect(place(t)).toBe('SITE');
      expect(await sources(t)).toEqual(['web · release · Worktree']);
    });

    it('does not create a ticket for repositories that do not open', async () => {
      window.workspace!['repository.branches'] = async () => ({ error: 'DENIED' });
      const t = await open(start, projects);
      await vi.waitFor(async () => {
        await t.settle();
        expect(t.find('#ticket-workspace [role="alert"]').textContent).toContain('Access denied');
      });
      await t.press('#ticket-start');
      expect(create).not.toHaveBeenCalled();
    });

    it('reads the repositories again after a download that they needed', async () => {
      const read = window.workspace!['repository.branches'];
      window.workspace!['repository.branches'] = async () => ({ error: 'GIT_REQUIRED' });
      window.workspace!['program.install'] = async () => {
        window.workspace!['repository.branches'] = read;
        return { value: true };
      };
      const t = await open(start, projects);
      await vi.waitFor(async () => {
        await t.settle();
        expect(t.find('#ticket-workspace [role="alert"]').textContent).toContain('needs Git');
      });
      expect(t.find('#ticket-workspace').textContent).not.toContain('Check repositories');
      const download = t.find('#ticket-workspace gw-remedy button');
      expect(download.textContent.trim()).toBe('Download Git');
      download.click();
      expect(await sources(t)).toEqual(['api · main · Worktree', 'web · main · Worktree']);
    });
  });
});
