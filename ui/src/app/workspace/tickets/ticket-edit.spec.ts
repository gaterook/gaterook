import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import { briefOf } from '../run-view';
import { TicketEdit, described, noPicks, type Metadata } from './ticket-edit';
import { Ticket, type Binding, type Issue } from './tickets';

const jira: Binding = {
  id: 'j',
  provider: 'jira',
  host: 'example.atlassian.net',
  account: 'demo',
  scopes: ['PAY'],
  scopeNames: { PAY: 'Payments' },
  checked: '2026-01-01T00:00:00Z',
  pending: false,
};
const issue: Issue = {
  id: 'j.10311',
  source: 'jira',
  key: 'PAY-311',
  scope: 'PAY',
  title: 'Retry refund webhooks',
  status: 'To do',
  phase: 'todo',
  type: 'Bug',
  priority: 'High',
  revision: 'r1',
  description: 'The webhook fails once.\nAcceptance criteria\n- It is sent again\n- It is logged',
  assignees: ['You'],
  labels: [],
  sprints: [
    { id: 14, name: 'Sprint 14', state: 'active', startDate: '2026-01-01', endDate: '2026-01-15' },
  ],
  transitions: [],
  comments: [],
};
const options = (names: Record<string, string>) =>
  Object.entries(names).map(([id, name]) => ({ id, name }));
const metadata: Metadata = {
  me: 'alex',
  types: options({ 1: 'Task', 2: 'Bug', 3: 'Story' }),
  priorities: options({ 1: 'High', 2: 'Medium' }),
  assignees: options({ alex: 'Alex Morgan', unassigned: 'Unassigned', sam: 'Sam Lee' }),
  sprints: [
    { id: 14, name: 'Sprint 14', state: 'active' },
    { id: 15, name: 'Sprint 15', state: 'future' },
  ],
  components: options({ 7: 'API', 8: 'Web' }),
  current: { ...noPicks(), type: '2', priority: '1', sprint: '14', assignees: ['alex'] },
  revision: 'r1',
};

describe('described', () => {
  const texts = [
    '',
    'Only text',
    'Text\n\nWith paragraphs\n',
    'Text\nAcceptance criteria\n- One\n- Two',
    'Text\n\n\n## Acceptance criteria:\n\n* One\n\n* Two\n',
    'Acceptance Criteria\n1. One\n2. Two',
    'Text\nAcceptance criteria\n- One\nand a note',
  ];
  it.each(texts)('keeps the exact text of what did not change: %j', (original) => {
    const { text, criteria } = briefOf(original);
    for (const source of ['jira', 'github'] as const)
      expect(described(source, original, text, criteria.join('\n'))).toBe(original);
  });
  it('replaces one part without touching the other', () => {
    const original = 'Text\n\n\n## Acceptance criteria:\n\n* One\n\n* Two\n';
    expect(described('github', original, 'New', 'One\nTwo')).toBe(
      'New\n\n\n## Acceptance criteria:\n\n* One\n\n* Two\n',
    );
    expect(described('github', original, 'Text', 'One\n\n  Three  \n')).toBe(
      'Text\n\n\n## Acceptance criteria:\n\n* One\n* Three',
    );
    expect(described('jira', 'Acceptance criteria\n1. One', '', 'Two\nThree')).toBe(
      'Acceptance criteria\n1. Two\n2. Three',
    );
  });
  it('adds the section in the form of the tracker and drops it with its last criterion', () => {
    expect(described('jira', 'Text', 'Text', 'One')).toBe('Text\nAcceptance criteria\n- One');
    expect(described('github', 'Text', 'Text', 'One')).toBe(
      'Text\n\n## Acceptance criteria\n\n- One',
    );
    expect(described('github', '', '', 'One')).toBe('## Acceptance criteria\n\n- One');
    expect(described('jira', 'Text\nAcceptance criteria\n- One', 'Text', ' \n')).toBe('Text');
  });
  it('reads the line endings that a browser sends to GitHub', () => {
    expect(described('github', 'A\r\nB\r\n\r\nAcceptance criteria\r\n- C', 'A', 'C')).toBe(
      'A\n\nAcceptance criteria\n- C',
    );
  });
});

describe('TicketEdit', () => {
  let answer: Metadata;
  beforeEach(() => {
    answer = metadata;
    window.workspace = { 'issue.fields': vi.fn(async () => ({ value: answer })) };
  });
  afterEach(() => {
    delete window.workspace;
  });

  it('sends only what the person changed', async () => {
    const edit = new TicketEdit(issue);
    await edit.load();
    expect(window.workspace!['issue.fields']).toHaveBeenCalledExactlyOnceWith({ id: issue.id });
    expect(edit.changes()).toBeUndefined();
    edit.set({ priority: '2', components: ['7', '8'], sprint: '' });
    expect(edit.changes()).toEqual({
      title: issue.title,
      priority: '2',
      components: ['7', '8'],
      sprint: '',
    });
    edit.set({ priority: '1', components: [], sprint: '14', criteria: 'It is sent again' });
    expect(edit.changes()).toEqual({
      title: issue.title,
      description: 'The webhook fails once.\nAcceptance criteria\n- It is sent again',
    });
  });

  it('follows the tracker in everything that the person left alone', async () => {
    const edit = new TicketEdit(issue);
    await edit.load();
    edit.set({ title: 'Retry webhooks', priority: '2' });
    answer = {
      ...metadata,
      revision: 'r2',
      current: { ...metadata.current!, type: '1', assignees: ['sam'] },
    };
    expect(edit.follow({ ...issue, revision: 'r2', description: 'Shorter.' })).toBe(true);
    await edit.load();
    expect(edit.values()).toMatchObject({
      title: 'Retry webhooks',
      text: 'Shorter.',
      criteria: '',
      type: '1',
      priority: '2',
      assignees: ['sam'],
    });
    expect(edit.clashes()).toEqual([]);
    expect(edit.changes()).toEqual({ title: 'Retry webhooks', priority: '2' });
    expect(edit.follow({ ...issue, revision: 'r2' })).toBe(false);
  });

  it('asks only about values that both changed, and can take the ones of the tracker', async () => {
    const edit = new TicketEdit(issue);
    await edit.load();
    edit.set({ title: 'Mine', type: '3', text: 'The same words' });
    answer = {
      ...metadata,
      revision: 'r2',
      current: { ...metadata.current!, type: '1', priority: '2' },
    };
    edit.follow({ ...issue, revision: 'r2', title: 'Theirs', description: 'The same words' });
    await edit.load();
    expect(edit.clash()).toBe('title and type');
    expect(edit.theirs()).toEqual({ title: 'Theirs', type: '1' });
    expect(edit.changes()).toEqual({ title: 'Mine', type: '3' });
    edit.useTheirs();
    expect(edit.values()).toMatchObject({ title: 'Theirs', type: '1', priority: '2' });
    expect(edit.clashes()).toEqual([]);
    expect(edit.changes()).toBeUndefined();
  });

  it('keeps the last answer of the tracker and reports a failed one until it is repeated', async () => {
    const edit = new TicketEdit(issue);
    const replies: ((reply: { value?: Metadata; error?: string }) => void)[] = [];
    window.workspace!['issue.fields'] = () => new Promise((resolve) => replies.push(resolve));
    const reads = [edit.load(), edit.load()];
    replies[1]({ error: 'UNAVAILABLE' });
    replies[0]({ value: metadata });
    await Promise.all(reads);
    expect(edit.metadata()).toBeUndefined();
    expect(edit.failed()).toBeTruthy();
    const again = edit.load();
    expect(edit.failed()).toBe('');
    replies[2]({ value: metadata });
    await again;
    expect(edit.metadata()).toBe(metadata);
  });
});

describe('Editing a ticket', () => {
  type Reply = { value?: unknown; error?: string };
  let now: Issue;
  let fields: () => Promise<Reply>;
  const save = vi.fn<(input: object) => Promise<Reply>>();

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    now = issue;
    fields = async () => ({ value: { ...metadata, revision: now.revision } });
    save.mockReset().mockImplementation(async () => ({ value: { ...now, revision: 'saved' } }));
    window.workspace = {
      'integration.status': async () => ({ value: [jira] }),
      'issue.list': async () => ({ value: { issues: [now], partial: false } }),
      'issue.get': async () => ({ value: now }),
      'issue.fields': () => fields(),
      'issue.edit': save,
    };
  });
  afterEach(() => {
    delete window.workspace;
  });

  async function open() {
    const f = TestBed.createComponent(Ticket);
    f.componentRef.setInput('ticketId', issue.id);
    document.body.append(f.nativeElement);
    const c = f.componentInstance;
    const host: HTMLElement = f.nativeElement;
    const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
      host.querySelector<T>(selector)!;
    const settled = (check: () => void) =>
      vi.waitFor(() => {
        f.detectChanges();
        check();
      });
    const type = (selector: string, value: string) => {
      const input = get<HTMLInputElement>(selector);
      input.value = value;
      input.dispatchEvent(new Event('input'));
      f.detectChanges();
    };
    const press = (label: string) => {
      const button = [...host.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === label,
      );
      button!.click();
      f.detectChanges();
    };
    const pick = (field: string, label: string) => {
      const menu = get('#ticket-' + field);
      // A menu with several choices stays open.
      if (menu.hidden) get(`[aria-controls="${menu.id}"]`).click();
      const row = [...menu.querySelectorAll('button')].find(
        (b) => b.querySelector('.gw-menu__label')?.textContent === label,
      );
      row!.click();
      f.detectChanges();
    };
    await settled(() => expect(get('#edit-issue').disabled).toBe(false));
    get('#edit-issue').click();
    await settled(() => expect(get('#summary')).toBeTruthy());
    const ready = () =>
      settled(() => expect(get('[aria-controls="ticket-type"]').disabled).toBe(false));
    return { f, c, host, get, settled, type, press, pick, ready };
  }

  it('says that formatting can get lost only when the description has some', async () => {
    const hint = () => get('#ticket-editor > .gw-field__hint')?.textContent?.trim();
    const { get, press, settled, f } = await open();
    expect(hint()).toBeUndefined();
    press('Cancel');
    now = { ...issue, rich: [{ type: 'hr', raw: '' }] };
    await f.componentInstance.reload();
    f.detectChanges();
    get('#edit-issue').click();
    await settled(() =>
      expect(hint()).toBe('Paragraphs that you change lose their formatting. The others keep it.'),
    );
  });

  it('takes the place of the text, and closes without a request when nothing changed', async () => {
    const { host, get, settled, press, ready } = await open();
    await settled(() => expect(document.activeElement).toBe(get('#summary')));
    expect(host.querySelector('.studio-issue-content, #comments-heading')).toBeNull();
    expect(get<HTMLSelectElement>('#destination-repo').value).toBe('PAY · Payments');
    expect(get<HTMLTextAreaElement>('#description').value).toBe('The webhook fails once.');
    expect(get<HTMLTextAreaElement>('#ticket-criteria').value).toBe(
      'It is sent again\nIt is logged',
    );
    await ready();
    press('Save changes');
    await settled(() => expect(document.activeElement).toBe(get('#edit-issue')));
    expect(save).not.toHaveBeenCalled();
    expect(host.querySelector('#summary')).toBeNull();
  });

  it('names the fields at once and offers them when the tracker has answered', async () => {
    let answer!: (reply: Reply) => void;
    fields = () => new Promise((resolve) => (answer = resolve));
    const { host, get, settled } = await open();
    const rows = () =>
      Array.from(host.querySelectorAll('.studio-property'), (row) => [
        row.querySelector('.gw-field__label')?.textContent,
        row.querySelector('.gw-truncate')?.textContent,
      ]);
    expect(rows()).toEqual([
      ['Type', 'Bug'],
      ['Assignee', 'demo'],
      ['Sprint', 'Sprint 14'],
      ['Priority', 'High'],
      ['Labels', 'None'],
    ]);
    expect(host.querySelector('#ticket-properties .gw-btn:enabled')).toBeNull();
    expect(get('#ticket-properties').getAttribute('aria-busy')).toBe('true');
    answer({ error: 'UNAVAILABLE' });
    await settled(() => expect(get('#ticket-properties [role="alert"]')).toBeTruthy());
    fields = async () => ({ value: metadata });
    get('#ticket-properties > button').click();
    await settled(() => expect(rows()).toContainEqual(['Assignee', 'Alex Morgan']));
    expect(rows()).toContainEqual(['Components', 'None']);
    expect(host.querySelector('#ticket-properties .gw-btn:disabled')).toBeNull();
    get('[aria-controls="ticket-sprint"]').click();
    expect(
      Array.from(get('#ticket-sprint').querySelectorAll('button'), (b) => [
        b.querySelector('.gw-menu__label')?.textContent,
        b.querySelector('.gw-menu__hint')?.textContent,
      ]),
    ).toEqual([
      ['Backlog', undefined],
      ['Sprint 14', 'Current'],
      ['Sprint 15', 'Next'],
    ]);
  });

  it('saves the changed fields and shows the ticket again', async () => {
    const { get, settled, type, press, pick, ready } = await open();
    await ready();
    type('#summary', '  Retry webhooks  ');
    type('#ticket-criteria', 'It is sent again');
    pick('assignees', 'Unassigned');
    pick('sprint', 'Backlog');
    pick('components', 'API');
    pick('components', 'Web');
    pick('components', 'API');
    press('Save changes');
    await settled(() => expect(document.activeElement).toBe(get('#edit-issue')));
    expect(save).toHaveBeenCalledExactlyOnceWith({
      id: issue.id,
      revision: 'r1',
      title: 'Retry webhooks',
      description: 'The webhook fails once.\nAcceptance criteria\n- It is sent again',
      assignees: ['unassigned'],
      sprint: '',
      components: ['8'],
    });
  });

  it('points at a value that cannot be saved', async () => {
    const { host, get, settled, type, press, ready } = await open();
    await ready();
    type('#summary', '   ');
    press('Save changes');
    expect(get<HTMLInputElement>('#summary').validity.valueMissing).toBe(true);
    type('#summary', 'Retry webhooks');
    type('#ticket-criteria', 'x'.repeat(33000));
    press('Save changes');
    expect(document.activeElement).toBe(get('#description'));
    expect(host.querySelector('#ticket-editor [role="alert"]')?.textContent).toBe(
      'The description is too long.',
    );
    expect(save).not.toHaveBeenCalled();
    press('Cancel');
    await settled(() => expect(host.querySelector('#summary')).toBeNull());
  });

  it('keeps an edit while the person looks at something else', async () => {
    const { f, get, settled, type, ready } = await open();
    await ready();
    type('#description', 'It fails.');
    f.componentRef.setInput('view', 'new');
    await settled(() => expect(get('#description')).toBeNull());
    f.componentRef.setInput('view', 'issue');
    await settled(() => expect(get<HTMLTextAreaElement>('#description').value).toBe('It fails.'));
  });

  it('saves on top of a change by somebody else that does not concern it', async () => {
    const { settled, type, press, ready, host } = await open();
    await ready();
    type('#summary', 'Retry webhooks');
    now = { ...issue, revision: 'r2', description: 'Theirs.' };
    save.mockResolvedValueOnce({ error: 'STALE' });
    press('Save changes');
    await settled(() => expect(host.querySelector('#summary')).toBeNull());
    await settled(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls.map(([input]) => input)).toEqual([
      { id: issue.id, revision: 'r1', title: 'Retry webhooks' },
      { id: issue.id, revision: 'r2', title: 'Retry webhooks' },
    ]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('leaves the decision to the person when both changed the same value', async () => {
    const { settled, type, press, pick, ready, host, get } = await open();
    await ready();
    type('#summary', 'Mine');
    type('#description', 'My text');
    pick('type', 'Task');
    now = { ...issue, revision: 'r2', title: 'Theirs', description: 'Their text' };
    fields = async () => ({
      value: { ...metadata, revision: 'r2', current: { ...metadata.current!, type: '3' } },
    });
    save.mockResolvedValueOnce({ error: 'STALE' });
    press('Save changes');
    await settled(() =>
      expect(get('.gw-alert').textContent).toContain(
        'Somebody else also changed the title, description, and type.',
      ),
    );
    expect(save).toHaveBeenCalledTimes(1);
    expect(host.querySelector('#summary + .gw-field__hint')?.textContent).toBe('In Jira: Theirs');
    expect(get('details .studio-copy').textContent).toBe('Their text');
    expect(get('#ticket-properties .gw-field__hint').textContent?.trim()).toBe('In Jira: Story');
    expect(get<HTMLInputElement>('#summary').value).toBe('Mine');
    press('Save changes');
    await settled(() => expect(host.querySelector('#summary')).toBeNull());
    expect(save).toHaveBeenLastCalledWith({
      id: issue.id,
      revision: 'r2',
      title: 'Mine',
      description: 'My text',
      type: '1',
    });
  });

  it('does not save over a change whose fields could not be read', async () => {
    const { settled, type, press, ready, get } = await open();
    await ready();
    type('#summary', 'Mine');
    now = { ...issue, revision: 'r2' };
    fields = async () => ({ error: 'UNAVAILABLE' });
    save.mockResolvedValueOnce({ error: 'STALE' });
    press('Save changes');
    await settled(() =>
      expect(get('.gw-alert--danger').textContent).toContain('This ticket changed'),
    );
    expect(save).toHaveBeenCalledTimes(1);
    expect(get<HTMLInputElement>('#summary').value).toBe('Mine');
  });
});
