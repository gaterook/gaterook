import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import type { Project } from '../model';
import { NewTicket, type CreatedTicket, type TicketOrigin } from './new-ticket';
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
  purpose: 'repeat',
  text: '',
  files: [],
  apps,
  preferred: 'claude-desktop',
  sources: [],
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

describe('New ticket', () => {
  let draft: ReturnType<typeof vi.fn<Call>>;
  let cancel: ReturnType<typeof vi.fn<Call>>;
  let prepare: ReturnType<typeof vi.fn<Call>>;
  let create: ReturnType<typeof vi.fn<Call>>;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    draft = vi.fn<Call>(async () => ({ value: proposal }));
    cancel = vi.fn<Call>(async () => ({ value: true }));
    prepare = vi.fn<Call>(async () => ({ value: true }));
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
              }
            : { labels: [{ id: 'bug', name: 'bug' }] },
      }),
      'issue.draft': draft,
      'issue.draft.cancel': cancel,
      'issue.draft.prepare': prepare,
      'issue.create': create,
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

  async function open(over: Partial<TicketOrigin> = {}, projects: Project[] = []) {
    const fixture = TestBed.createComponent(NewTicket);
    fixture.componentRef.setInput('origin', { ...origin, ...over });
    fixture.componentRef.setInput('projects', projects);
    fixture.componentRef.setInput('folders', { api: 'api', web: 'web' });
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
      expect(fixture.componentInstance.step()).toBeDefined();
      expect(fixture.componentInstance.metadata()).toBeDefined();
    });
    await settle();
    const find = <T extends HTMLElement>(selector: string) => host.querySelector<T>(selector)!;
    const press = async (label: string) => {
      const button = [
        ...host.querySelectorAll<HTMLButtonElement>('.gw-dialog__footer button'),
      ].find((b) => b.textContent?.trim() === label);
      expect(button, label).toBeDefined();
      button!.click();
      await settle();
    };
    const type = async (selector: string, value: string) => {
      const field = find<HTMLTextAreaElement>(selector);
      field.value = value;
      field.dispatchEvent(new Event('input'));
      await settle();
    };
    const key = async (selector: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...init });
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
      title: () => find('#new-ticket-title').textContent,
      note: () => find('.gw-dialog__description').textContent,
    };
  }

  it('drafts a request in the chosen app and creates what the person has reviewed', async () => {
    const t = await open();
    expect(t.title()).toBe('New ticket');
    expect(t.find('.gw-dialog').classList).toContain('gw-dialog--md');
    expect(t.find('#draft-agent-value').textContent).toBe('Claude Desktop · Work');
    expect(t.find('#summary')).toBeNull();
    t.find('[aria-controls="draft-agent"]').click();
    t.find('#draft-agent [data-value="codex"]').click();
    await t.type('#ticket-request', ' Retry the webhooks ');
    await t.press('Draft ticket');
    expect(draft).toHaveBeenCalledExactlyOnceWith({ agent: 'codex', text: 'Retry the webhooks' });
    expect(t.title()).toBe('Review ticket');
    expect(t.note()).toBe('Drafted by Codex · Personal');
    expect(t.find('.gw-dialog').classList).toContain('gw-dialog--lg');
    expect(t.find<HTMLInputElement>('#summary').value).toBe(proposal.title);
    expect(t.find<HTMLTextAreaElement>('#description').value).toBe(text);
    expect(t.find('#value-type').textContent).toBe('Bug');
    // A second ticket needs a request of its own.
    expect(t.host.textContent).not.toContain('Create another');
    expect(create).not.toHaveBeenCalled();
    await t.type('#summary', 'Retry refund webhooks');
    await t.press('Create ticket');
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: 'j',
        scope: 'PAY',
        title: 'Retry refund webhooks',
        description: text,
        type: 'type-Bug',
      }),
    );
    expect(t.created).toMatchObject([{ issue: { key: 'PAY-400' }, another: false }]);
    expect(t.created[0].start).toBeUndefined();
  });

  it('sends a request with Enter, but never an empty one, a held key or an unfinished word', async () => {
    const t = await open();
    const field = t.find<HTMLTextAreaElement>('#ticket-request');
    const report = vi.spyOn(field, 'reportValidity');
    await t.type('#ticket-request', '  \n ');
    expect((await t.key('#ticket-request')).defaultPrevented).toBe(true);
    expect(report).toHaveBeenCalledOnce();
    await t.type('#ticket-request', 'Fix the sync');
    await t.key('#ticket-request', { shiftKey: true });
    await t.key('#ticket-request', { isComposing: true });
    await t.key('#ticket-request', { repeat: true });
    expect(draft).not.toHaveBeenCalled();
    await t.key('#ticket-request');
    expect(draft).toHaveBeenCalledOnce();
  });

  it('is ready for the title of the next ticket after "Create another"', async () => {
    const t = await open({ apps: [] });
    document.body.append(t.host);
    t.find('.gw-dialog__footer input').click();
    await t.type('#summary', 'Retry refund webhooks');
    const confirm = t.find('.gw-dialog__footer .gw-btn--primary');
    confirm.focus();
    let answer = () => {};
    const value = { id: 'j.1.1.1', key: 'PAY-400', source: 'jira', scope: 'PAY', title: 'T' };
    create.mockReturnValueOnce(new Promise((done) => (answer = () => done({ value }))));
    await t.press('Create ticket');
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
    expect(t.find<HTMLInputElement>('#summary').value).toBe('');
  });

  it('asks one question and sends the answer with it', async () => {
    const question = {
      question: 'What happens to the other orders?',
      options: ['Skip the order.'],
    };
    draft.mockResolvedValueOnce({ value: { ...proposal, ...question } });
    const t = await open({ text: 'Fix order sync timeouts' });
    expect(draft).toHaveBeenCalledExactlyOnceWith({
      agent: 'claude-desktop',
      text: 'Fix order sync timeouts',
    });
    expect(t.title()).toBe('One question before review');
    expect(t.note()).toBe('Claude Desktop · Work · Jira · Payments');
    expect(t.find('.studio-request').textContent).toBe('Fix order sync timeouts');
    expect(t.find('label[for="ticket-answer"]').textContent).toBe(question.question);
    await t.key('#ticket-answer', { shiftKey: true });
    expect(draft).toHaveBeenCalledOnce();
    t.find('#ticket-suggestions button').click();
    await t.settle();
    expect(t.find<HTMLTextAreaElement>('#ticket-answer').value).toBe('Skip the order.');
    let answer!: (reply: Reply) => void;
    draft.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await t.key('#ticket-answer', { shiftKey: true });
    expect(draft).toHaveBeenLastCalledWith({
      agent: 'claude-desktop',
      text: 'Fix order sync timeouts',
      question: question.question,
      answer: 'Skip the order.',
    });
    expect(t.title()).toBe('Preparing ticket');
    expect(t.find('#ticket-drafting').textContent).toContain('with your answer');
    expect([...t.host.querySelectorAll('.studio-request')].map((p) => p.textContent)).toEqual([
      'Fix order sync timeouts',
      'Skip the order.',
    ]);
    answer({ value: proposal });
    await vi.waitFor(async () => {
      await t.settle();
      expect(t.title()).toBe('Review ticket');
    });
  });

  it('uses the draft that came with the question when the person skips it', async () => {
    draft.mockResolvedValueOnce({ value: { ...proposal, question: 'Which provider?' } });
    const t = await open({ text: 'Retry the webhooks' });
    expect(t.find('#ticket-suggestions')).toBeNull();
    await t.press('Skip question');
    expect(draft).toHaveBeenCalledOnce();
    expect(t.title()).toBe('Review ticket');
    expect(t.find<HTMLTextAreaElement>('#description').value).toBe(text);
  });

  it('lets the person write the ticket while the app still works on it', async () => {
    let answer!: (reply: Reply) => void;
    draft.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const t = await open({ text: 'Retry the webhooks\nThey fail at night.' });
    expect(t.title()).toBe('Preparing ticket');
    await t.press('Edit manually');
    expect(cancel).toHaveBeenCalledOnce();
    answer({ value: proposal });
    await t.settle();
    expect(t.title()).toBe('New ticket');
    expect(t.find<HTMLInputElement>('#summary').value).toBe('Retry the webhooks');
    expect(t.find<HTMLTextAreaElement>('#description').value).toBe(
      'Retry the webhooks\nThey fail at night.',
    );
    expect(t.find('#value-type').textContent).toBe('Task');
  });

  it('stops the app when the window closes, and only then', async () => {
    draft.mockImplementationOnce(() => new Promise(() => undefined));
    const waiting = await open({ text: 'Retry the webhooks' });
    waiting.fixture.destroy();
    expect(cancel).toHaveBeenCalledOnce();
    const finished = await open({ text: 'Retry the webhooks' });
    finished.fixture.destroy();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('lets the app start while the person still writes', async () => {
    const t = await open();
    expect(prepare).toHaveBeenCalledExactlyOnceWith({ agent: 'claude-desktop' });
    t.find('[aria-controls="draft-agent"]').click();
    t.find('#draft-agent [data-value="codex"]').click();
    expect(prepare).toHaveBeenLastCalledWith({ agent: 'codex' });
    await t.type('#ticket-request', 'Fix order sync timeouts');
    draft.mockResolvedValueOnce({ value: { ...proposal, question: 'Which orders?' } });
    await t.press('Draft ticket');
    // The answer to the question goes to another session.
    expect(t.title()).toBe('One question before review');
    expect(prepare).toHaveBeenCalledTimes(3);
    await t.type('#ticket-answer', 'All of them.');
    await t.press('Send answer');
    expect(t.title()).toBe('Review ticket');
    t.fixture.destroy();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('ends a session that nobody uses', async () => {
    const manual = await open();
    await manual.press('Fill in manually');
    expect(cancel).toHaveBeenCalledOnce();
    manual.fixture.destroy();
    let known = () => {};
    prepare.mockReturnValueOnce(new Promise((done) => (known = () => done({ value: true }))));
    const closed = await open();
    closed.fixture.destroy();
    await Promise.resolve();
    // The core has to hear of the session first.
    expect(cancel).toHaveBeenCalledOnce();
    known();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(2));
    // Words that already exist need no session that waits.
    await open({ text: 'Retry the webhooks' });
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('closes with Escape, except while it creates the ticket', async () => {
    const { fixture, host } = await open();
    const escape = () =>
      host.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
    // An event handler of a template that returns false would keep the window open.
    expect(escape()).toBe(true);
    fixture.componentInstance.saving.set(true);
    expect(escape()).toBe(false);
  });

  it('keeps the request when an app fails or is disconnected', async () => {
    draft.mockResolvedValueOnce({ error: 'UNAVAILABLE' });
    const t = await open({ text: 'Retry the webhooks' });
    const alert = () => t.find('[role="alert"]').textContent;
    expect(t.title()).toBe('Ticket not drafted');
    expect(alert()).toContain('Claude Desktop · Work did not draft this ticket.');
    expect(t.find('#ticket-drafting')).toBeNull();
    draft.mockResolvedValueOnce({ error: 'DENIED' });
    await t.press('Try again');
    expect(alert()).toContain('is no longer connected');
    await t.press('Edit manually');
    expect(t.find<HTMLTextAreaElement>('#description').value).toBe('Retry the webhooks');
    expect(cancel).not.toHaveBeenCalled();
  });

  it('sends words that already exist only to the app of the message box', async () => {
    const without = await open({ text: 'Retry the webhooks', apps: [], preferred: '' });
    expect(without.title()).toBe('New ticket');
    expect(without.find('#summary')).not.toBeNull();
    const other = await open({ text: 'Retry the webhooks', preferred: 'cursor' });
    expect(other.find<HTMLInputElement>('#summary').value).toBe('Retry the webhooks');
    const long = await open({ text: 'x'.repeat(10001) });
    expect(long.find<HTMLTextAreaElement>('#description').value).toHaveLength(10001);
    expect(draft).not.toHaveBeenCalled();
  });

  it('goes to the chosen account when a system has several', async () => {
    const second: Binding = {
      ...jira,
      id: 'second',
      host: 'second.atlassian.net',
      scopes: ['OPS', 'PAY'],
    };
    window.workspace!['integration.status'] = async () => ({ value: [jira, second, github] });
    TestBed.inject(TicketsStore).preferred.set('second');
    const t = await open({ apps: [], preferred: '' });
    expect([t.window.binding()?.id, t.window.scope()]).toEqual(['second', 'OPS']);
    const options = [...t.find<HTMLSelectElement>('#destination').options];
    expect(options.map((o) => o.text.trim())).toEqual([
      'Jira · example.atlassian.net',
      'Jira · second.atlassian.net',
      'GitHub',
    ]);
    t.window.switchProvider(jira);
    await t.settle();
    t.window.summary = 'Retry the webhooks';
    await t.window.create();
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'j', scope: 'PAY' }),
    );
    // A project that only the second account shows decides before the default.
    TestBed.inject(TicketsStore).preferred.set('');
    const ops = await open({ apps: [], preferred: '', sources: ['jira:OPS'] });
    expect(ops.window.binding()?.id).toBe('second');
  });

  it('writes the criteria the way the tracker shows them and leaves edited text alone', async () => {
    const t = await open({ text: 'Retry the webhooks' });
    const body = () => t.find<HTMLTextAreaElement>('#description').value;
    t.window.switchProvider(github);
    await t.settle();
    expect(body()).toBe(
      proposal.description +
        '\n\n## Acceptance criteria\n\n- Stop after three retries.\n- Log the refund ID.',
    );
    await t.type('#description', 'My own text');
    t.window.switchProvider(jira);
    await t.settle();
    expect(body()).toBe('My own text');
    expect(t.find<HTMLInputElement>('#summary').value).toBe(proposal.title);
    await vi.waitFor(async () => {
      await t.settle();
      expect(t.find('#value-type').textContent).toBe('Bug');
    });
  });

  it('puts a ticket where the project in front has its own', async () => {
    const t = await open({ sources: ['github:example/api'] });
    expect(t.window.selected()).toBe('github');
    const w = await open({ sources: ['jira:WEB', 'github:example/api'] });
    expect([w.window.selected(), w.window.scope()]).toEqual(['jira', 'WEB']);
  });

  it('says what stays in the workspace when a chat becomes a ticket', async () => {
    const t = await open({ purpose: 'link', text: 'Retry the webhooks', files: ['trace.txt'] });
    expect(t.host.textContent).toContain('Only the reviewed ticket is linked.');
    expect(t.host.textContent).toContain('These files stay in the workspace.');
    expect(t.find('.gw-tag__label').textContent).toBe('trace.txt');
    await t.press('Create ticket');
    expect(JSON.stringify([...draft.mock.calls, ...create.mock.calls])).not.toContain('trace');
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
    const start: Partial<TicketOrigin> = { purpose: 'start', text: 'Retry the webhooks' };
    const sources = (t: Awaited<ReturnType<typeof open>>) =>
      vi.waitFor(async () => {
        await t.settle();
        const lines = [...t.host.querySelectorAll('#run-sources span')].map((s) => s.textContent);
        expect(lines.length).toBeGreaterThan(0);
        return lines;
      });

    it('proposes the project of the destination and shows its repositories', async () => {
      const t = await open(start, projects);
      expect(t.find<HTMLSelectElement>('#run-project').value).toBe('payments');
      expect(await sources(t)).toEqual(['api · main · Worktree', 'web · main · Worktree']);
      void t.window.destination('WEB');
      await t.settle();
      expect(t.find<HTMLSelectElement>('#run-project').value).toBe('site');
      expect(await sources(t)).toEqual(['web · main · Worktree']);
      await vi.waitFor(async () => {
        await t.settle();
        expect(t.window.metadata()).toBeDefined();
      });
      await t.press('Create and start');
      expect(t.created[0].start).toMatchObject({
        project: 'site',
        rows: [{ id: 'web', base: 'main', direct: false, included: true }],
      });
    });

    it('waits for a choice when no project or several match', async () => {
      const t = await open(start, []);
      const field = t.find<HTMLSelectElement>('#run-project');
      expect(field.selectedOptions[0].textContent).toBe('Choose project');
      expect(t.find('#run-sources').textContent).toContain('Choose where to work on this ticket.');
      await t.press('Create and start');
      expect(create).not.toHaveBeenCalled();
      expect(field.validationMessage).toBe('Choose a work project or No Project.');
      field.value = '';
      field.dispatchEvent(new Event('change'));
      await t.settle();
      expect(t.find('#run-sources').textContent).toContain('Ticket only · No local folders');
      expect(t.find('#review-repos')).toBeNull();
      await t.press('Create and start');
      expect(t.created[0].start).toEqual({ project: '', rows: [] });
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
      expect(t.find<HTMLSelectElement>('#run-project').value).toBe('site');
      expect(await sources(t)).toEqual(['web · release · Worktree']);
    });

    it('does not create a ticket for repositories that do not open', async () => {
      window.workspace!['repository.branches'] = async () => ({ error: 'DENIED' });
      const t = await open(start, projects);
      await vi.waitFor(async () => {
        await t.settle();
        expect(t.find('#ticket-workspace [role="alert"]').textContent).toContain('Access denied');
      });
      await t.press('Create and start');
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
