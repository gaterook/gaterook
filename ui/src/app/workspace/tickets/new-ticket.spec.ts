import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import type { ModelCatalog, Project } from '../model';
import { NewTicket, headline, type CreatedTicket,
  type SentTicket, type TicketOrigin } from './new-ticket';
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
  {
    id: 'claude-desktop',
    label: 'Claude Desktop · Work',
    accountId: 'claude-desktop/managed/Work',
  },
  { id: 'codex', label: 'Codex · Personal', accountId: 'codex/managed/Personal' },
];
const origin: TicketOrigin = {
  purpose: 'list',
  text: '',
  files: [],
  apps,
  preferred: 'claude-desktop',
  sources: [],
  worker: { agent: 'codex', model: '', mode: 'Bypass' },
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
  /** Nobody presses a key sooner than this after the window has changed. */
  let pace: number;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    let clock = 0;
    pace = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += pace));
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
    vi.restoreAllMocks();
    delete window.workspace;
  });

  async function open(
    over: Partial<TicketOrigin> = {},
    projects: Project[] = [],
    usual = '',
    catalogs: (ModelCatalog & { id: string })[] = [...(over.apps ?? apps)],
  ) {
    const fixture = TestBed.createComponent(NewTicket);
    fixture.componentRef.setInput('origin', { ...origin, ...over });
    fixture.componentRef.setInput('catalogs', catalogs);
    fixture.componentRef.setInput('projects', projects);
    fixture.componentRef.setInput('folders', { api: 'api', web: 'web' });
    fixture.componentRef.setInput('usual', () => usual);
    const created: CreatedTicket[] = [];
    fixture.componentInstance.created.subscribe((ticket) => created.push(ticket));
    const sent: SentTicket[] = [];
    fixture.componentInstance.sent.subscribe((ticket) => sent.push(ticket));
    const refused: string[] = [];
    fixture.componentInstance.refused.subscribe((reason) => refused.push(reason));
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
      sent,
      refused,
      open: () => fixture.componentInstance.dialog().isOpen(),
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
  /** The person writes the ticket without an app. */
  async function byHand(...how: Parameters<typeof open>) {
    const t = await open(...how);
    if (t.find('#ticket-manual')) await t.press('#ticket-manual');
    return t;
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
    await t.press('#ticket-manual');
    expect(document.activeElement).toBe(t.find('#summary'));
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
    const t = await byHand();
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
    fixture.componentRef.setInput('origin', { ...origin, apps: [] });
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
    const t = await byHand();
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
    const t = await byHand();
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

  it('closes with the press, and offers a window for the next ticket after "Create another"', async () => {
    const t = await open({ apps: [] });
    t.find('.gw-dialog__footer input').click();
    await t.type('#summary', 'Retry refund webhooks');
    t.window.fields.update((fields) => ({ ...fields, assignees: ['jo'] }));
    const fields = t.window.fields();
    let answer = () => {};
    const value = { id: 'j.1.1.1', key: 'PAY-400', source: 'jira', scope: 'PAY', title: 'T' };
    create.mockReturnValueOnce(new Promise((done) => (answer = () => done({ value }))));
    const confirm = t.find('#ticket-create');
    await t.press('#ticket-create');
    expect(t.open()).toBe(false);
    confirm.click();
    expect(create).toHaveBeenCalledOnce();
    expect(t.created).toEqual([]);
    const { next, ...sent } = t.sent[0];
    expect(sent).toEqual({ title: 'Retry refund webhooks', files: [] });
    answer();
    await vi.waitFor(() =>
      expect(t.created).toMatchObject([{ issue: { key: 'PAY-400' }, another: true }]),
    );
    // The next one is empty and goes to the same place with the same fields.
    const like = { account: 'j', scope: 'PAY', fields: { ...fields, type: '' } };
    expect(next).toMatchObject({ text: '', files: [], like });
    const second = await open(next);
    expect(second.form()).toEqual(['', '']);
    expect(second.window.another).toBe(true);
    expect([second.window.scope(), second.window.fields()]).toEqual(['PAY', fields]);
  });

  it('comes back as it was when there is no ticket', async () => {
    create.mockResolvedValueOnce({ error: 'REFUSED' });
    const t = await open({ apps: [] });
    await t.type('#summary', 'Retry refund webhooks');
    await t.type('#description', 'They fail at night.');
    await t.press('#ticket-create');
    await vi.waitFor(() => expect(t.refused).toHaveLength(1));
    expect([t.open(), t.created]).toEqual([false, []]);
    t.window.reopen();
    await t.settle();
    expect(t.open()).toBe(true);
    expect(t.form()).toEqual(['Retry refund webhooks', 'They fail at night.']);
    expect(t.find('[role="alert"]').textContent).toContain(t.refused[0]);
    // The next press sends the same words again.
    await t.press('#ticket-create');
    await vi.waitFor(() => expect(t.created).toHaveLength(1));
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
  });

  describe('with an AI app', () => {
    it('asks for a few words, opens the form with the ticket and creates nothing by itself', async () => {
      const answer = later();
      const t = await open();
      document.body.append(t.host);
      const labels = () =>
        Array.from(t.host.querySelectorAll('.gw-dialog__footer button'), (b) =>
          b.textContent.trim(),
        );
      expect(t.find('#summary')).toBeNull();
      expect(labels()).toEqual(['Create manually', 'Cancel']);
      const words = () => t.find<HTMLTextAreaElement>('#ticket-request');
      const send = () => t.find<HTMLButtonElement>('#ticket-ask');
      expect(send().disabled).toBe(true);
      await t.type('#ticket-request', ' \n');
      await t.key('#ticket-request');
      await t.type('#ticket-request', 'Retry the webhooks\nThey fail at night. ');
      await t.key('#ticket-request', { isComposing: true });
      await t.key('#ticket-request', { repeat: true });
      expect((await t.key('#ticket-request', { shiftKey: true })).defaultPrevented).toBe(false);
      expect(draft).not.toHaveBeenCalled();
      words().focus();
      await t.key('#ticket-request');
      expect(draft).toHaveBeenCalledExactlyOnceWith({
        agent: 'claude-desktop',
        text: 'Retry the webhooks\nThey fail at night.',
      });
      expect(t.find('#ticket-drafting').title).toBe('Claude Desktop is writing the ticket');
      expect([words().readOnly, send().getAttribute('aria-label')]).toEqual([true, 'Stop']);
      await t.key('#ticket-request');
      expect(draft).toHaveBeenCalledOnce();
      answer({ value: proposal });
      await t.settle();
      expect(t.form()).toEqual([proposal.title, text]);
      expect(t.find('#value-type').textContent).toBe('Bug');
      expect(document.activeElement).toBe(t.find('#summary'));
      expect(labels()).toEqual(['Cancel', 'Create and start', 'Create']);
      expect(create).not.toHaveBeenCalled();
      await t.key('#summary');
      expect(create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title: proposal.title, description: text, type: 'type-Bug' }),
      );
      t.host.remove();
    });

    it('does not take a second Enter for the form that has just opened', async () => {
      const t = await open({ text: 'Retry the webhooks' });
      pace = 0;
      await t.press('#ticket-ask');
      expect(t.form()).toEqual([proposal.title, text]);
      expect((await t.key('#summary')).defaultPrevented).toBe(true);
      await t.key('#summary', { metaKey: true });
      expect(create).not.toHaveBeenCalled();
      pace = 1000;
      await t.key('#summary');
      expect(create).toHaveBeenCalledOnce();
    });

    it('stops with the same button and keeps the words', async () => {
      const answer = later();
      const t = await open({ text: 'Retry the webhooks' });
      document.body.append(t.host);
      t.find('#ticket-ask').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      // The second half of a double click finds Stop in the same place.
      t.find('#ticket-ask').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
      await t.settle();
      expect(cancel).not.toHaveBeenCalled();
      await t.press('#ticket-ask');
      expect(cancel).toHaveBeenCalledOnce();
      answer({ value: proposal });
      await t.settle();
      const words = t.find<HTMLTextAreaElement>('#ticket-request');
      expect([words.value, words.readOnly]).toEqual(['Retry the webhooks', false]);
      // The app gets ready for the next try.
      expect(early).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(words);
      expect(t.find('#ticket-drafting')).toBeNull();
      t.host.remove();
    });

    it('begins at once with the words of a message, and gives them back in the form', async () => {
      const answer = later();
      const t = await open({ ...message, text: 'Retry the webhooks\nThey fail at night.' });
      expect(draft).toHaveBeenCalledExactlyOnceWith({
        agent: 'claude-desktop',
        text: 'Retry the webhooks\nThey fail at night.',
      });
      answer({ value: proposal });
      await t.settle();
      expect(t.form()).toEqual([proposal.title, text]);
      // The person's own words are one press away, until they change the draft.
      await t.press('#ticket-undo');
      expect(t.form()).toEqual(['Retry the webhooks', 'Retry the webhooks\nThey fail at night.']);
      expect(t.find('#value-type').textContent).toBe('Task');
      const again = later();
      await t.press('#ticket-write');
      // The form stays usable while the app writes into it.
      expect(t.find('#ticket-drafting')).not.toBeNull();
      expect(t.find<HTMLButtonElement>('#ticket-create').disabled).toBe(false);
      again({ value: proposal });
      await t.settle();
      expect(t.form()).toEqual([proposal.title, text]);
      await t.type('#summary', 'Retry refund webhooks');
      expect(t.find('#ticket-undo')).toBeNull();
      await t.press('#ticket-create');
      expect(create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title: 'Retry refund webhooks', description: text }),
      );
    });

    it('creates the ticket from the words of the person when they do not wait', async () => {
      const answers = [later(), later()];
      const t = await open(message);
      await t.press('#ticket-manual');
      expect(cancel).toHaveBeenCalledOnce();
      expect(t.form()).toEqual(['Retry the webhooks', '']);
      answers[0]({ value: proposal });
      await t.settle();
      expect(t.form()).toEqual(['Retry the webhooks', '']);
      await t.press('#ticket-write');
      await t.press('#ticket-create');
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title: 'Retry the webhooks', description: '' }),
      );
      answers[1]({ value: proposal });
      await t.settle();
      expect(t.window.summary()).toBe('Retry the webhooks');
    });

    it('does not write over what the person has typed in the meantime', async () => {
      const answer = later();
      const t = await byHand({ text: 'Retry the webhooks' });
      await t.press('#ticket-write');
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
      await TestBed.inject(TicketsStore).refresh();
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
      expect(t.window.request()).toBe('Retry the webhooks');
      expect(draft).not.toHaveBeenCalled();
      t.find('[aria-controls="draft-agent"]').click();
      t.find('#draft-agent [data-value="codex"]').click();
      await t.settle();
      expect(t.find('[aria-controls="draft-agent"]').textContent.trim()).toBe('Codex');
      expect(t.find('#ticket-ask').title).toBe('Write with Codex · Personal (Enter)');
      await t.press('#ticket-ask');
      expect(draft).toHaveBeenCalledExactlyOnceWith({ agent: 'codex', text: 'Retry the webhooks' });
      expect(t.find('#ticket-write').title).toBe('Write with Codex · Personal');
      expect((await open({ apps: [] })).find('#ticket-ai')).toBeNull();
      const one = await open({ apps: [apps[0]] });
      expect(one.find('#draft-agent')).toBeNull();
      await one.press('#ticket-manual');
      expect(one.find('#ticket-write')).not.toBeNull();
      expect(one.find('#draft-agent')).toBeNull();
      expect(draft).toHaveBeenCalledOnce();
    });

    const luna = { id: 'gpt-6-luna', label: 'GPT-6 Luna' };
    const mini = { id: 'gpt-6-mini', label: 'GPT-6 Mini' };
    const catalogs = [
      { id: 'codex', draftModels: [luna, mini] },
      { id: 'claude-desktop', draftModels: [{ id: 'haiku', label: 'Haiku 5.5' }] },
    ];
    const picker = '[aria-controls="draft-model"]';
    it('uses the chosen small model for early starts, drafts, answers and rewrites', async () => {
      const t = await open({ text: 'Fix it' }, [], '', catalogs);
      expect(t.find(picker).textContent.trim()).toBe('Haiku 5.5');
      await t.press('[aria-controls="draft-agent"]');
      await t.press('#draft-agent [data-value="codex"]');
      expect(t.find(picker).textContent.trim()).toBe('GPT-6 Luna');
      expect(t.find('#draft-model').querySelectorAll('[role="option"]')).toHaveLength(2);
      expect(early).toHaveBeenLastCalledWith({ agent: 'codex', model: luna.id });
      await t.press(picker);
      await t.press('#draft-model [data-value="gpt-6-mini"]');
      const choice = { agent: 'codex', model: mini.id };
      expect(early).toHaveBeenLastCalledWith(choice);
      expect(saved).toHaveBeenLastCalledWith({ id: 'ticketDrafter', value: choice });
      const finish = later();
      await t.press('#ticket-ask');
      expect(t.find<HTMLButtonElement>(picker).disabled).toBe(true);
      expect(draft).toHaveBeenCalledExactlyOnceWith({ ...choice, text: 'Fix it' });
      finish({ value: { ...proposal, question: 'Where?', options: ['Here'] } });
      await t.settle();
      expect(early).toHaveBeenLastCalledWith(choice);
      expect(t.find(picker).textContent.trim()).toBe('GPT-6 Mini');
      await t.press('#ticket-suggestions button');
      expect(draft).toHaveBeenLastCalledWith({
        ...choice,
        text: 'Fix it',
        question: 'Where?',
        answer: 'Here',
      });
      await t.press(picker);
      await t.press('#draft-model [data-value="gpt-6-luna"]');
      await t.press('#ticket-write');
      expect(draft).toHaveBeenLastCalledWith(
        expect.objectContaining({ agent: 'codex', model: luna.id }),
      );
      expect(t.window.origin().worker).toEqual(origin.worker);
      t.fixture.destroy();
      const again = await open({}, [], '', catalogs);
      expect(again.window.app()?.id).toBe('codex');
      expect(again.find(picker).textContent.trim()).toBe('GPT-6 Luna');
    });

    it('restores the drafting preference without sending a message to a different app', async () => {
      window.workspace!['preferences.get'] = async (input) => ({
        value:
          (input as { id: string }).id === 'ticketDrafter'
            ? { agent: 'codex', model: mini.id }
            : null,
      });
      const t = await open(message, [], '', catalogs);
      expect(t.find(picker).textContent.trim()).toBe('GPT-6 Mini');
      expect(draft).not.toHaveBeenCalled();
      await t.press('#ticket-ask');
      expect(draft).toHaveBeenCalledExactlyOnceWith({
        agent: 'codex',
        model: mini.id,
        text: message.text,
      });
    });

    it('keeps the saved model for a message sent before model discovery finishes', async () => {
      const choice = { agent: 'codex', model: mini.id };
      window.workspace!['preferences.get'] = async (input) => ({
        value: (input as { id: string }).id === 'ticketDrafter' ? choice : null,
      });
      await open({ ...message, preferred: 'codex' }, [], '', [{ id: 'codex' }]);
      expect(draft).toHaveBeenCalledExactlyOnceWith({ ...choice, text: message.text });
    });

    it('falls back to available choices and accepts late catalogs without losing the text', async () => {
      window.workspace!['preferences.get'] = async () => ({
        value: { agent: 'codex', model: 'old' },
      });
      const t = await open({ apps: [apps[1]] });
      expect(t.find(picker)).toBeNull();
      await t.type('#ticket-request', 'Keep this');
      t.fixture.componentRef.setInput('catalogs', catalogs);
      await t.settle();
      expect(t.find(picker).textContent.trim()).toBe('GPT-6 Luna');
      expect(t.find('#draft-agent')).toBeNull();
      await t.press('#ticket-ask');
      expect(draft).toHaveBeenCalledExactlyOnceWith({
        agent: 'codex',
        model: luna.id,
        text: 'Keep this',
      });
      t.fixture.destroy();
      const other = await open({ apps: [apps[0]] }, [], '', catalogs);
      expect(other.find(picker).textContent.trim()).toBe('Haiku 5.5');
      expect(saved).not.toHaveBeenCalled();
    });

    it('takes no text that is too long for an app, and leaves the form to it', async () => {
      const long = await open({ ...message, text: 'x'.repeat(10001) });
      expect(long.window.body()).toHaveLength(10001);
      expect(long.find<HTMLButtonElement>('#ticket-write').disabled).toBe(true);
      // The title that stands in the form as well does not count twice.
      const words = 'Retry the webhooks. ' + 'x'.repeat(9980);
      const whole = await byHand({ text: words });
      expect(whole.window.summary() + whole.window.body()).not.toHaveLength(words.length);
      expect(whole.find<HTMLButtonElement>('#ticket-write').disabled).toBe(false);
      const t = await open();
      await t.type('#ticket-request', 'x'.repeat(10001));
      await t.key('#ticket-request');
      expect(t.find('[role="alert"]').textContent).toContain('too long for a draft');
      expect(t.find<HTMLButtonElement>('#ticket-ask').disabled).toBe(true);
      expect(draft).not.toHaveBeenCalled();
      await t.press('#ticket-manual');
      expect(t.window.body()).toHaveLength(10001);
    });

    it('starts the app once there is something to work with, and ends what nobody needs', async () => {
      const t = await open();
      expect(early).not.toHaveBeenCalled();
      await t.type('#ticket-request', 'R');
      await t.type('#ticket-request', 'Retry');
      expect(early).toHaveBeenCalledExactlyOnceWith({ agent: 'claude-desktop' });
      t.fixture.destroy();
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      const form = await byHand();
      await form.type('#summary', 'Retry the webhooks');
      expect(early).toHaveBeenCalledOnce();
      await form.type('#description', 'They fail');
      await form.type('#description', 'They fail at night');
      expect(early).toHaveBeenCalledTimes(2);
      form.fixture.destroy();
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(2));
      later();
      const waiting = await open(message);
      waiting.fixture.destroy();
      expect(cancel).toHaveBeenCalledTimes(3);
      const finished = await open(message);
      finished.fixture.destroy();
      expect(cancel).toHaveBeenCalledTimes(3);
    });

    it('keeps the words when the app fails or is disconnected', async () => {
      draft.mockResolvedValueOnce({ error: 'UNAVAILABLE' });
      const t = await open(message);
      const alert = () => t.find('[role="alert"]').textContent;
      expect(alert()).toContain('Claude Desktop · Work did not draft this ticket.');
      expect(t.find('#ticket-drafting')).toBeNull();
      expect(t.find<HTMLTextAreaElement>('#ticket-request').value).toBe('Retry the webhooks');
      draft.mockResolvedValueOnce({ error: 'DENIED' });
      await t.press('#ticket-ask');
      expect(alert()).toContain('is no longer connected');
      await t.press('#ticket-manual');
      expect(t.form()).toEqual(['Retry the webhooks', '']);
      draft.mockResolvedValueOnce({ error: 'UNAVAILABLE' });
      await t.press('#ticket-write');
      expect(alert()).toContain('did not draft this ticket.');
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

    it('asks for the next ticket the way the person wrote the last one', async () => {
      const t = await open({ text: 'Retry the webhooks' });
      document.body.append(t.host);
      await t.press('#ticket-ask');
      t.find('.gw-dialog__footer input').click();
      await t.press('#ticket-create');
      expect(t.created[0].another).toBe(true);
      t.host.remove();
      const next = await open(t.sent[0].next);
      expect(next.find<HTMLTextAreaElement>('#ticket-request').value).toBe('');
      await next.type('#ticket-request', 'Second');
      // The app starts early for this one as well.
      expect(early).toHaveBeenCalledTimes(2);
      await next.press('#ticket-manual');
      // The type of the first ticket came from its draft.
      expect(next.find('#value-type').textContent).toBe('Task');
      await next.press('#ticket-create');
      expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Second' }));
      // The form is where the person wrote this one.
      const third = await open(next.sent[0].next);
      expect(third.form()).toEqual(['', '']);
    });

    it('can be used before the ticket systems have answered, and asks for one without any', async () => {
      let answer!: (reply: Reply) => void;
      window.workspace!['integration.status'] = () => new Promise((resolve) => (answer = resolve));
      const fixture = TestBed.createComponent(NewTicket);
      fixture.componentRef.setInput('origin', origin);
      const host = fixture.nativeElement as HTMLElement;
      fixture.detectChanges();
      await fixture.whenStable();
      const field = host.querySelector<HTMLTextAreaElement>('#ticket-request')!;
      field.value = 'Retry the webhooks';
      field.dispatchEvent(new Event('input'));
      answer({ value: [] });
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(host.textContent).toContain('Connect a Jira project or GitHub repository');
      });
      expect(host.querySelector('#ticket-request, #ticket-manual')).toBeNull();
      TestBed.inject(TicketsStore).bindings.set([jira]);
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(host.querySelector<HTMLTextAreaElement>('#ticket-request')?.value).toBe(
          'Retry the webhooks',
        );
      });
    });

    it('keeps a draft that is faster than the ticket systems', async () => {
      let answer!: (reply: Reply) => void;
      window.workspace!['integration.status'] = () => new Promise((resolve) => (answer = resolve));
      const fixture = TestBed.createComponent(NewTicket);
      fixture.componentRef.setInput('origin', { ...origin, text: 'Retry the webhooks' });
      const host = fixture.nativeElement as HTMLElement;
      const settle = async () => {
        fixture.detectChanges();
        await fixture.whenStable();
        await new Promise((resolve) => setTimeout(resolve));
        fixture.detectChanges();
      };
      await settle();
      host.querySelector<HTMLElement>('#ticket-ask')!.click();
      await settle();
      expect(draft).toHaveBeenCalledOnce();
      expect(host.textContent).toContain('Loading destinations…');
      answer({ value: [jira] });
      await vi.waitFor(async () => {
        await settle();
        expect(host.querySelector<HTMLInputElement>('#summary')?.value).toBe(proposal.title);
      });
      expect(host.querySelector('#ticket-undo')).not.toBeNull();
    });
  });

  it('closes with Escape, except while it creates the ticket', async () => {
    const { fixture, host } = await byHand();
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
    const t = await byHand();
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
    const t = await byHand({ sources: ['github:example/api'] });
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
    expect(t.find('#ticket-run-model')).toBeNull();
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

    it('gives the app and the ticket what the person adds to the request', async () => {
      const t = await open();
      expect(t.find('gw-ticket-files').hidden).toBe(true);
      await give(t, '#ticket-request', event('paste'));
      const dropped = event('drop', { dataTransfer: { files: [trace], types: ['Files'] } });
      await give(t, '#ticket-request', dropped);
      await t.press('[aria-label="Attach files"]');
      expect(taken.paste).toHaveBeenCalledWith({ files: [], ticket: true });
      expect(names(t)).toHaveLength(3);
      // An archive says nothing to the app. The ticket takes it all the same.
      expect(t.host.textContent).toMatch(
        /Claude Desktop can’t read logs\.zip\.\s+Only the ticket gets\s+it\./,
      );
      await t.type('#ticket-request', 'Export stops');
      await t.key('#ticket-request');
      const files = ['p1', 'f1', 'a1'];
      expect(draft).toHaveBeenCalledExactlyOnceWith({
        agent: 'claude-desktop',
        text: 'Export stops',
        files,
      });
      expect(t.form()[0]).toBe(proposal.title);
      expect(names(t)).toHaveLength(3);
      await t.press('#ticket-create');
      expect(t.created[0].files.map((f) => f.id)).toEqual(files);
    });
    it('asks the app once the file is here that was pasted right before', async () => {
      const t = await open({ text: 'Export stops' });
      let arrive!: (reply: Reply) => void;
      const paste = () => new Promise<Reply>((resolve) => (arrive = resolve));
      window.workspace!['context.paste'] = paste;
      await give(t, '#ticket-request', event('paste'));
      await t.key('#ticket-request');
      expect(t.find('#ticket-drafting')).not.toBeNull();
      expect(draft).not.toHaveBeenCalled();
      arrive({ value: { files: [shot], refused: [] } });
      await t.settle();
      expect(draft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ files: ['p1'] }));

      // Without the file the person decides again.
      const other = await open({ text: 'Export stops' });
      await give(other, '#ticket-request', event('paste'));
      await other.key('#ticket-request');
      arrive({ value: { files: [], refused: [{ name: 'video.mov', problem: 'huge' }] } });
      await other.settle();
      expect(draft).toHaveBeenCalledOnce();
      expect(other.find('[role="alert"]').textContent).toContain('Skipped video.mov');
      expect(other.find('#ticket-drafting')).toBeNull();
      // Nobody asks for a window that is closed by then.
      await give(other, '#ticket-request', event('paste'));
      await other.key('#ticket-request');
      other.fixture.destroy();
      arrive({ value: { files: [shot], refused: [] } });
      await new Promise((resolve) => setTimeout(resolve));
      expect(draft).toHaveBeenCalledOnce();
    });
    it('needs no words with a file that the app can read', async () => {
      const t = await open();
      await t.press('[aria-label="Attach files"]');
      expect(t.find<HTMLButtonElement>('#ticket-ask').disabled).toBe(true);
      await give(t, '#ticket-request', event('paste'));
      await t.press('#ticket-ask');
      expect(draft).toHaveBeenCalledExactlyOnceWith({
        agent: 'claude-desktop',
        text: '',
        files: ['a1', 'p1'],
      });
      await t.press('#ticket-undo');
      expect(t.form()).toEqual(['', '']);
    });
    it('lets the app write into the form from a file alone', async () => {
      const t = await byHand();
      const write = () => t.find<HTMLButtonElement>('#ticket-write');
      t.window.files.set([archive]);
      await t.settle();
      expect(write().disabled).toBe(true);
      t.window.files.set([archive, trace]);
      await t.settle();
      await t.press('#ticket-write');
      expect(draft).toHaveBeenCalledExactlyOnceWith({
        agent: 'claude-desktop',
        text: '',
        files: ['a1', 'f1'],
      });
      expect(t.form()).toEqual([proposal.title, text]);
    });
    it('waits with the files of a message, and gives them to the ticket only with a press', async () => {
      const t = await open({ ...message, files: [trace, shot] });
      expect(draft).not.toHaveBeenCalled();
      expect(names(t)).toHaveLength(2);
      await t.press('#ticket-ask');
      expect(draft).toHaveBeenCalledExactlyOnceWith({
        agent: 'claude-desktop',
        text: 'Retry the webhooks',
        files: ['f1', 'p1'],
      });
      expect(t.host.textContent).toContain('These files stay in the workspace.');
      expect(names(t)).toEqual([]);
      await t.press('#ticket-share');
      expect(names(t)).toHaveLength(2);
      await t.press('#ticket-create');
      expect(t.created[0].files).toEqual([trace, shot]);
    });
    it('takes files for the app alone where the ticket cannot have them', async () => {
      const t = await open({ sources: ['github:example/api'] });
      await give(t, '#ticket-request', event('paste'));
      // Only what an app can read is of use here.
      expect(taken.paste).toHaveBeenCalledExactlyOnceWith({ files: [] });
      expect(t.host.textContent).not.toContain('GitHub takes files only');
      await t.press('#ticket-ask');
      expect(draft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ files: ['p1'] }));
      expect(t.find('gw-ticket-files').textContent).toContain(
        'GitHub takes files only on its own page.',
      );
    });
    it('says so when a file has changed before the app could read it', async () => {
      draft.mockResolvedValueOnce({ error: 'FILE_CHANGED' });
      const t = await open({ text: 'Export stops' });
      await give(t, '#ticket-request', event('paste'));
      await t.press('#ticket-ask');
      expect(t.find('[role="alert"]').textContent).toContain('A file changed');
      expect(names(t)).toHaveLength(1);
    });

    it('takes what the person pastes, drops and picks, and hands it over with the ticket', async () => {
      const t = await byHand();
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
      const t = await byHand();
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
    it('gives GitHub none, says so and keeps them for an agent', async () => {
      const t = await byHand({ sources: ['github:example/api'] });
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
      expect(t.created[0].files).toEqual([trace]);
    });
    it('attaches the files of a message once the person says so', async () => {
      const t = await byHand({ ...message, files: [trace, shot] });
      await t.press('#ticket-share');
      expect(t.host.textContent).not.toContain('These files stay in the workspace.');
      expect(names(t)).toHaveLength(2);
      await t.press('#ticket-create');
      expect(t.created[0].files).toEqual([trace, shot]);
    });
    it('begins the next ticket without the files of the last one', async () => {
      const t = await byHand();
      t.window.files.set([trace]);
      t.window.another = true;
      await t.type('#summary', 'Export stops');
      await t.press('#ticket-create');
      expect(t.created[0]).toMatchObject({ another: true, files: [trace] });
      expect(t.sent[0].next?.files).toEqual([]);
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
      const t = await byHand();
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
      const t = await byHand(start, projects);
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
      const t = await byHand(start, projects.slice(1));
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
      expect(t.created[0].start).toEqual({
        project: '',
        rows: [],
        agent: 'codex',
        model: '',
        accountId: apps[1].accountId,
      });
    });

    it('says who starts to work and needs a connected app for it', async () => {
      const t = await byHand(start, projects);
      expect(t.find('#ticket-start').title).toContain('Starts Codex · Bypass');
      await t.key('#description', { ctrlKey: true, shiftKey: true });
      expect(t.created[0].start?.project).toBe('payments');
      const nobody = await byHand({ ...start, worker: undefined }, projects);
      expect(nobody.find<HTMLButtonElement>('#ticket-start').disabled).toBe(true);
      await nobody.key('#description', { ctrlKey: true, shiftKey: true });
      expect(create).toHaveBeenCalledOnce();
    });

    it('chooses the run app and its full model without changing who writes the ticket', async () => {
      const catalogs: (ModelCatalog & { id: string })[] = [
        { id: 'codex', models: ['coding'], modelLabels: { coding: 'Coding model' } },
        {
          id: 'claude-desktop',
          models: ['haiku', 'opus'],
          defaultModel: 'haiku',
          modelLabels: { haiku: 'Haiku 7', opus: 'Opus 6' },
          draftModels: [{ id: 'haiku', label: 'Haiku 7' }],
        },
      ];
      const worker = { agent: 'codex', model: 'coding', mode: 'Bypass' };
      const t = await byHand({ ...start, worker }, projects, '', catalogs);
      const agent = '[aria-controls="ticket-run-agent"]';
      expect(t.find(agent).textContent).toContain('Codex');
      expect(t.find('#ticket-run-model').textContent).toContain('Coding model');
      await t.press(agent);
      await t.press('#ticket-run-agent [data-value="claude-desktop"]');
      expect(t.find('#ticket-start').title).toContain('Starts Claude Desktop · Bypass');
      expect(t.find('#ticket-run-model').textContent).toContain('Haiku 7');
      await t.press('#ticket-run-model');
      expect(t.find('#ticket-run-model-menu [data-value="coding"]')).toBeNull();
      await t.press('#ticket-run-model-menu [data-value="opus"]');
      expect(t.find('#ticket-run-model').textContent).toContain('Opus 6');
      expect(t.find('[aria-controls="draft-model"]').textContent).toContain('Haiku 7');
      expect(saved).not.toHaveBeenCalled();
      await t.key('#description', { ctrlKey: true, shiftKey: true });
      expect(t.created[0].start).toMatchObject({
        agent: 'claude-desktop',
        model: 'opus',
        accountId: apps[0].accountId,
        project: 'payments',
      });
      expect(create.mock.calls[0][0]).not.toHaveProperty('model');
    });

    it('uses late models only for the selected app and leaves Create independent', async () => {
      const t = await byHand(start, projects);
      const needs = vi.fn();
      t.window.needsModels.subscribe(needs);
      await t.press('#ticket-run-model');
      expect(needs).toHaveBeenCalledWith('codex');
      t.fixture.componentRef.setInput('catalogs', [
        { id: 'codex', models: ['gpt-8-astra'] },
        { id: 'claude-desktop', models: ['other'] },
      ]);
      await t.settle();
      expect(t.find('#ticket-run-model-menu [data-value="other"]')).toBeNull();
      await t.press('#ticket-run-model-menu [data-value="gpt-8-astra"]');
      expect(t.find('#ticket-run-model').textContent).toContain('gpt-8-astra');
      t.fixture.componentRef.setInput('catalogs', [apps[0]]);
      await t.settle();
      expect(t.find<HTMLButtonElement>('#ticket-start').disabled).toBe(true);
      await t.key('#summary', { metaKey: true, shiftKey: true });
      expect(create).not.toHaveBeenCalled();
      await t.press('#ticket-create');
      expect(t.created[0].start).toBeUndefined();
    });

    it('creates without a work project, and proposes the one of earlier work', async () => {
      const undecided = await byHand(start, [projects[1]]);
      expect(place(undecided)).toBe('Choose project');
      await undecided.press('#ticket-create');
      expect(undecided.created).toHaveLength(1);
      const t = await byHand(start, [projects[1]], 'site');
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
      const t = await byHand(
        { ...start, setup: { project: 'site', picked: true, rows } },
        projects,
      );
      expect(place(t)).toBe('SITE');
      expect(await sources(t)).toEqual(['web · release · Worktree']);
    });

    it('does not create a ticket for repositories that do not open', async () => {
      window.workspace!['repository.branches'] = async () => ({ error: 'DENIED' });
      const t = await byHand(start, projects);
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
      const t = await byHand(start, projects);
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
