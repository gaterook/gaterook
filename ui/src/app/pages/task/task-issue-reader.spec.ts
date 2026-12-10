import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, IssueField, IssueFields } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwTaskIssueReader } from './task-issue-reader';
import { ISSUE } from './task.fixtures';

const field = (id: string, name: string, kind: IssueField['kind'], more: Partial<IssueField> = {}): IssueField => ({
  id, name, kind, required: false, text: null, values: [], options: [], maxLength: null, ...more,
});

const FIELDS: IssueFields = {
  key: 'PAY-311',
  fields: [
    field('summary', 'Summary', 'text', { required: true, text: ISSUE.title, maxLength: 255 }),
    field('issuetype', 'Issue Type', 'select', { required: true, values: [{ id: '1', name: 'Bug' }],
      options: [{ id: '1', name: 'Bug' }, { id: '2', name: 'Task' }] }),
    field('priority', 'Priority', 'select', { values: [{ id: '3', name: 'Medium' }],
      options: [{ id: '2', name: 'High' }, { id: '3', name: 'Medium' }] }),
    field('assignee', 'Assignee', 'user', { values: [{ id: '5b10a2', name: 'Alex Morgan' }] }),
    field('description', 'Description', 'markup', { text: 'Refund webhooks that fail are lost.', maxLength: 32000 }),
    field('customfield_10042', 'Acceptance criteria', 'markup', { text: '* Retry at most three times.' }),
    field('labels', 'Labels', 'labels', { values: [{ id: 'refunds', name: 'refunds' }] }),
    field('components', 'Components', 'multi', { options: [{ id: '10', name: 'API' }, { id: '11', name: 'Web' }] }),
    field('customfield_10020', 'Sprint', 'sprint', { values: [{ id: '42', name: 'Sprint 42' }],
      options: [{ id: '42', name: 'Sprint 42' }, { id: '43', name: 'Sprint 43' }] }),
    field('customfield_10016', 'Story point estimate', 'number', { text: '3' }),
    field('customfield_10070', 'Area', 'readonly', { text: 'Payments › Refunds' }),
  ],
};

let api: Record<string, ReturnType<typeof vi.fn>>;
let handlers: [string, (e: unknown) => void][];

beforeEach(() => {
  handlers = [];
  api = {
    issueDetails: vi.fn().mockResolvedValue({ acceptanceCriteria: '* Retry at most three times.', comments: [],
      images: [], leftOut: [] }),
    issueFields: vi.fn().mockResolvedValue(FIELDS),
    editIssueField: vi.fn(),
    issueUsers: vi.fn().mockResolvedValue([{ id: '70121:abc', name: 'Grace Hopper' }]),
  };
  TestBed.configureTestingModule({
    providers: [
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: DesktopBridge, useValue: { openTrackerLink: vi.fn() } },
      { provide: TimeService, useValue: { relative: () => '2 min ago', absolute: (t: string) => t ?? '' } },
      { provide: EventStream, useValue: { on: (type: string, fn: (e: unknown) => void) => {
        handlers.push([type, fn]);
        return () => undefined;
      } } },
    ],
  });
});

afterEach(() => {
  document.body.innerHTML = '';
});

async function render(editing = true) {
  const fixture: ComponentFixture<GwTaskIssueReader> = TestBed.createComponent(GwTaskIssueReader);
  document.body.appendChild(fixture.nativeElement);
  fixture.componentRef.setInput('issue', ISSUE);
  fixture.componentRef.setInput('tracker', 'Jira');
  fixture.componentRef.setInput('jira', true);
  fixture.componentRef.setInput('editing', editing);
  fixture.componentRef.setInput('pictureUploads', true);
  const edited: IssueField[] = [];
  fixture.componentInstance.edited.subscribe(f => edited.push(f));
  const host = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise(resolve => setTimeout(resolve));
      fixture.detectChanges();
      await fixture.whenStable();
    }
  };
  await settle();
  const squash = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
  const button = (label: string, within: ParentNode = host) => Array.from(within.querySelectorAll<HTMLElement>('button'))
    .find(b => squash(b.getAttribute('aria-label') ?? b.textContent) === label) ?? null;
  const click = async (target: Element | null) => {
    expect(target).not.toBeNull();
    (target as HTMLElement).click();
    await settle();
  };
  const type = async (control: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    control.value = value;
    control.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
  };
  const emit = (type: string, e: unknown) => handlers.filter(([t]) => t === type).forEach(([, fn]) => fn(e));
  /** The visual editor of a formatted field, once it has loaded. */
  const visual = async (id: string) => {
    await vi.waitFor(() => expect(host.querySelector(`#tk-edit-${id}-desc[contenteditable=true]`)).not.toBeNull());
    await settle();
    return host.querySelector<HTMLElement>(`#tk-edit-${id}-desc`)!;
  };
  /** Pastes text, or pictures, where the cursor is in the visual editor. */
  const paste = async (editor: HTMLElement, text: string, files: File[] = []) => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files, getData: (t: string) => t === 'text/plain' ? text : '' } });
    editor.dispatchEvent(event);
    await settle();
  };
  const press = async (editor: HTMLElement, init: KeyboardEventInit) => {
    editor.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    await settle();
  };
  return { fixture, host, settle, squash, button, click, type, edited, emit, visual, paste, press };
}

describe('The issue tab: changing fields', () => {
  it('shows every field Jira lets the person change, the long ones as sections and the rest as details', async () => {
    const { host, squash, button } = await render();

    expect(api['issueFields']).toHaveBeenCalledExactlyOnceWith('tc_1', 'PAY-311');
    expect(button('Bug, change Issue Type')).not.toBeNull();
    expect(button('Medium, change Priority')).not.toBeNull();
    expect(button('Alex Morgan, change Assignee')).not.toBeNull();
    expect(button('Edit Summary')).not.toBeNull();
    expect(button('Edit Description')).not.toBeNull();
    expect(button('Edit Acceptance criteria')).not.toBeNull();
    expect(host.querySelectorAll('#tk-source-criteria')).toHaveLength(0);
    const details = host.querySelector('[aria-labelledby="tk-source-details"] dl')!;
    expect(Array.from(details.querySelectorAll('dt'), dt => squash(dt.textContent))).toEqual(['Labels', 'Components',
      'Sprint', 'Story point estimate', 'Area']);
    expect(button('Sprint 42, change Sprint', details)).not.toBeNull();
    expect(button('None, change Components', details)).not.toBeNull();
    expect(squash(details.lastElementChild?.textContent)).toBe('Area Payments › Refunds');
    expect(details.lastElementChild?.querySelector('button')).toBeNull();
    expect(host.querySelector('gw-issue-status')).not.toBeNull();
  });

  it('changes a choice in place, sends the value it saw and gives the focus back to the field', async () => {
    const { fixture, host, button, click, edited } = await render();
    const high = { ...FIELDS.fields[2], values: [{ id: '2', name: 'High' }] };
    api['editIssueField'].mockResolvedValue({ field: high, masked: 0 });

    await click(button('Medium, change Priority'));
    const select = host.querySelector<HTMLSelectElement>('select#tk-edit-priority')!;
    expect(document.activeElement).toBe(select);
    select.value = '2';
    select.dispatchEvent(new Event('change'));
    await click(button('Save Priority'));

    expect(api['editIssueField']).toHaveBeenCalledExactlyOnceWith({ connection: 'tc_1', key: 'PAY-311',
      field: 'priority', from: ['3'], to: ['2'] });
    expect(host.querySelector('select#tk-edit-priority')).toBeNull();
    expect(document.activeElement).toBe(button('High, change Priority'));
    expect(edited.map(f => f.id)).toEqual(['priority']);
    expect(TestBed.inject(ToastService).toasts().at(-1)?.title).toBe('Priority changed in PAY-311');
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('saves a summary with Enter and closes without a request when nothing changed', async () => {
    const { host, button, click, type, settle } = await render();
    api['editIssueField'].mockResolvedValue({ field: { ...FIELDS.fields[0], text: 'Retry refund webhooks' }, masked: 1 });

    await click(button('Edit Summary'));
    const input = host.querySelector<HTMLInputElement>('#tk-edit-summary')!;
    expect(input.value).toBe(ISSUE.title);
    await click(button('Save Summary'));
    expect(api['editIssueField']).not.toHaveBeenCalled();
    expect(host.querySelector('#tk-edit-summary')).toBeNull();

    await click(button('Edit Summary'));
    await type(host.querySelector<HTMLInputElement>('#tk-edit-summary')!, 'Retry refund webhooks');
    host.querySelector('#tk-edit-summary')!.closest('form')!.requestSubmit();
    await settle();

    expect(api['editIssueField']).toHaveBeenCalledExactlyOnceWith({ connection: 'tc_1', key: 'PAY-311',
      field: 'summary', from: ISSUE.title, to: 'Retry refund webhooks' });
    expect(host.textContent).toContain('Retry refund webhooks');
    expect(TestBed.inject(ToastService).toasts().at(-1)?.body).toContain('masked 1 value');
  });

  it('edits the description in the visual editor and keeps the draft when Jira changed it in between', async () => {
    const { host, button, click, settle, visual, paste, press } = await render();
    const changed = { type: 'urn:gaterook:development:issue-field-changed', title: 'The field has changed',
      detail: 'Description changed in Jira after you opened it. Check its new value before you change it.' };
    api['editIssueField'].mockRejectedValueOnce(new ApiError('conflict', 409, changed, changed));
    // The tab read the fields when it opened; the read after the refusal finds the newer description.
    api['issueFields'].mockResolvedValueOnce({ ...FIELDS, fields: FIELDS.fields.map(f =>
      f.id === 'description' ? { ...f, text: 'Webhooks retry three times.' } : f) });

    await click(button('Edit Description'));
    const editor = await visual('description');
    expect(editor.textContent).toBe('Refund webhooks that fail are lost.');
    expect(editor.getAttribute('aria-labelledby')).toBe('tk-edit-description-desc-l');
    expect(host.querySelector('#tk-edit-description-desc-l')?.textContent).toBe('Description');
    // The cursor starts at the end of the text.
    await paste(editor, ' Retry them.');
    await press(editor, { key: 'Enter', metaKey: true });

    const toDoc = { type: 'doc', content: [{ type: 'paragraph',
      content: [{ type: 'text', text: 'Refund webhooks that fail are lost. Retry them.' }] }] };
    expect(api['editIssueField']).toHaveBeenCalledExactlyOnceWith({ connection: 'tc_1', key: 'PAY-311',
      field: 'description', from: 'Refund webhooks that fail are lost.', to: null, toDoc });
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Jira now has: Webhooks retry three times.');
    expect(api['issueFields']).toHaveBeenCalledTimes(2);
    expect(host.querySelector('#tk-edit-description-desc')?.textContent).toBe('Refund webhooks that fail are lost. Retry them.');

    // The newer value was shown, so the next Save replaces it knowingly: from is what the person has now seen.
    api['editIssueField'].mockResolvedValue({ field: null, masked: 0, warnings: [] });
    await click(button('Save over it Description'));
    await settle();
    expect(api['editIssueField']).toHaveBeenLastCalledWith({ connection: 'tc_1', key: 'PAY-311',
      field: 'description', from: 'Webhooks retry three times.', to: null, toDoc });
  });

  it('keeps Jira formatting the editor can’t show, shows the issue’s pictures and sends back blocks left alone', async () => {
    const png = 'iVBORw0KGgo=';
    api['issueDetails'].mockResolvedValue({ acceptanceCriteria: null, comments: [], leftOut: [],
      images: [{ id: '1', name: 'screenshot-1.png', mimeType: 'image/png', data: png }] });
    const text = 'h2. Steps\n||Step||Result||\n|1|ok|\n\nSee [the log|https://example.test/log] !screenshot-1.png|thumbnail!';
    api['issueFields'].mockResolvedValue({ ...FIELDS, fields: FIELDS.fields.map(f =>
      f.id === 'description' ? { ...f, text } : f) });
    const { host, button, click, settle, visual, paste } = await render();
    api['editIssueField'].mockResolvedValue({ field: null, masked: 0,
      warnings: ['Not every picture was attached. Check the issue’s attachments.'] });

    await click(button('Edit Description'));
    const editor = await visual('description');
    expect(editor.querySelector('div[data-kept] pre')?.textContent).toBe('||Step||Result||\n|1|ok|');
    expect(editor.querySelector('code[data-kept]')?.textContent).toBe('[the log|https://example.test/log]');
    expect(editor.querySelector('img[data-kept]')?.getAttribute('src')).toBe(`data:image/png;base64,${png}`);
    expect(editor.querySelector('img[data-kept]')?.getAttribute('alt')).toBe('screenshot-1.png');
    expect(host.textContent).toContain('Tables, panels and other Jira formatting');

    // Nothing changed: Save closes the editor without a request.
    await click(button('Save Description'));
    expect(api['editIssueField']).not.toHaveBeenCalled();
    expect(host.querySelector('#tk-edit-description-desc')).toBeNull();

    await click(button('Edit Description'));
    const again = await visual('description');
    // The last paragraph changes: its link and picture stay as written in it, the blocks above go back as they were.
    await paste(again, ' Repro: ');
    const picture = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])], 'shot.png', { type: 'image/png' });
    await paste(again, '', [picture]);
    await vi.waitFor(() => expect(again.querySelector('img[alt="Screenshot 1"]')).not.toBeNull());
    await click(button('Save Description'));
    await settle();

    const sent = api['editIssueField'].mock.calls[0][0];
    expect(sent).toMatchObject({ field: 'description', from: text, to: null });
    expect(sent.toDoc.content).toEqual([
      { type: 'raw_block', attrs: { wiki: 'h2. Steps' } },
      { type: 'raw_block', attrs: { wiki: '||Step||Result||\n|1|ok|' } },
      { type: 'paragraph', content: [{ type: 'text', text: 'See ' },
        { type: 'raw', attrs: { wiki: '[the log|https://example.test/log]' } }, { type: 'text', text: ' ' },
        { type: 'raw', attrs: { wiki: '!screenshot-1.png|thumbnail!' } }, { type: 'text', text: ' Repro: ' },
        { type: 'screenshot', attrs: { index: 0 } }] },
    ]);
    expect(sent.images).toEqual([{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]);
    expect(TestBed.inject(ToastService).toasts().at(-1)).toMatchObject({ tone: 'warning',
      body: 'Not every picture was attached. Check the issue’s attachments.' });
  });

  it('cancels a description draft only with Cancel, not with Escape', async () => {
    const { host, button, click, visual, paste, press } = await render();

    await click(button('Edit Description'));
    const editor = await visual('description');
    await press(editor, { key: 'Escape' });
    expect(host.querySelector('#tk-edit-description-desc')).toBeNull();

    await click(button('Edit Description'));
    const again = await visual('description');
    await paste(again, 'A draft ');
    await press(again, { key: 'Escape' });
    expect(host.querySelector('#tk-edit-description-desc')).not.toBeNull();
    await click(button('Cancel', host.querySelector('gw-issue-field-editor')!));
    expect(host.querySelector('#tk-edit-description-desc')).toBeNull();
    expect(document.activeElement).toBe(button('Edit Description'));
  });

  it('keeps the draft and the fields when Jira can’t be reached, without reading them again', async () => {
    const { host, button, click, type, settle } = await render();
    api['editIssueField'].mockRejectedValue(new ApiError('conflict', 409, { title: 'The ticket system can’t be reached',
      detail: 'GateRook couldn’t reach acme.atlassian.net.' }));

    await click(button('Edit Summary'));
    await type(host.querySelector<HTMLInputElement>('#tk-edit-summary')!, 'Retry refund webhooks');
    await click(button('Save Summary'));

    await settle();

    expect(host.querySelector('[role=alert]')?.textContent).toContain('couldn’t reach');
    expect(api['issueFields']).toHaveBeenCalledOnce();
    expect(host.querySelector<HTMLInputElement>('#tk-edit-summary')?.value).toBe('Retry refund webhooks');
  });

  it('keeps the fields and an open editor when reading them again fails', async () => {
    const { host, button, click, settle, emit, visual, paste } = await render();

    await click(button('Edit Description'));
    await paste(await visual('description'), ' Draft text');
    api['issueFields'].mockRejectedValueOnce(new ApiError('network', 0, {}));
    // The editor is open, so another window's change doesn't read the fields again; a conflict does.
    emit('development.issue-changed', { connectionId: 'tc_1', key: 'PAY-311', field: 'description' });
    await settle();
    expect(api['issueFields']).toHaveBeenCalledOnce();

    const changed = { type: 'urn:gaterook:development:issue-field-changed', title: 'The field has changed',
      detail: 'Description changed in Jira after you opened it.' };
    api['editIssueField'].mockRejectedValue(new ApiError('conflict', 409, changed, changed));
    await click(button('Save Description'));
    await settle();

    expect(api['issueFields']).toHaveBeenCalledTimes(2);
    expect(host.querySelector('#tk-edit-description-desc')?.textContent).toBe('Refund webhooks that fail are lost. Draft text');
    expect(button('Medium, change Priority')).not.toBeNull();
    expect(host.querySelector('.gw-alert--warning[role=alert]')).not.toBeNull();
  });

  it('reads labels from the words typed and a number as text', async () => {
    const { host, button, click, type } = await render();
    api['editIssueField'].mockResolvedValue({ field: null, masked: 0 });

    await click(button('refunds, change Labels'));
    await type(host.querySelector<HTMLInputElement>('#tk-edit-labels')!, 'refunds  webhooks refunds');
    await click(button('Save Labels'));

    expect(api['editIssueField']).toHaveBeenLastCalledWith({ connection: 'tc_1', key: 'PAY-311', field: 'labels',
      from: ['refunds'], to: ['refunds', 'webhooks'] });
    expect(api['issueFields']).toHaveBeenCalledTimes(2);

    await click(button('3, change Story point estimate'));
    await type(host.querySelector<HTMLInputElement>('#tk-edit-customfield_10016')!, '5');
    await click(button('Save Story point estimate'));
    expect(api['editIssueField']).toHaveBeenLastCalledWith(expect.objectContaining({ field: 'customfield_10016',
      from: '3', to: '5' }));
  });

  it('writes nothing for a field opened and saved untouched, even a time Jira keeps to the second', async () => {
    const at = field('customfield_10050', 'Starts', 'datetime', { text: '2026-12-10T09:00:23.512Z' });
    api['issueFields'].mockResolvedValue({ ...FIELDS, fields: [...FIELDS.fields, at] });
    const { host, button, click } = await render();

    await click(button(`${'2026-12-10T09:00:23.512Z'}, change Starts`));
    expect(host.querySelector<HTMLInputElement>('#tk-edit-customfield_10050')?.value).toMatch(/^2026-12-\d\dT\d\d:\d\d$/);
    await click(button('Save Starts'));

    expect(api['editIssueField']).not.toHaveBeenCalled();
    expect(host.querySelector('#tk-edit-customfield_10050')).toBeNull();
  });

  it('keeps the names of people chosen from an earlier search', async () => {
    const reviewers = field('customfield_10060', 'Reviewers', 'users');
    api['issueFields'].mockResolvedValue({ ...FIELDS, fields: [...FIELDS.fields, reviewers] });
    api['issueUsers'].mockImplementation((_c: string, _k: string, _f: string, q: string) => Promise.resolve(
      q === 'gr' ? [{ id: '70121:abc', name: 'Grace Hopper' }] : q === 'sa' ? [{ id: '5c22b9', name: 'Sam Lee' }] : []));
    const { host, button, click, type, settle } = await render();
    const search = async (text: string) => {
      await type(host.querySelector<HTMLInputElement>('#tk-edit-customfield_10060')!, text);
      await new Promise(resolve => setTimeout(resolve, 300));
      await settle();
    };

    await click(button('None, change Reviewers'));
    await search('gr');
    await click(Array.from(host.querySelectorAll<HTMLElement>('#tk-edit-customfield_10060-options [role=option]'))
      .find(option => option.textContent?.includes('Grace'))!);
    await search('sa');

    expect(api['issueUsers']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'customfield_10060', 'sa');
    expect(host.querySelector('[aria-label="Selected Reviewers"]')?.textContent).toContain('Grace Hopper');
  });

  it('finds people in Jira as the person types and can unassign', async () => {
    const { host, button, click, type, settle } = await render();
    api['editIssueField'].mockResolvedValue({ field: null, masked: 0 });

    await click(button('Alex Morgan, change Assignee'));
    const input = host.querySelector<HTMLInputElement>('#tk-edit-assignee')!;
    await type(input, 'gr');
    await new Promise(resolve => setTimeout(resolve, 300));
    await settle();
    expect(api['issueUsers']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'assignee', 'gr');
    const options = Array.from(host.querySelectorAll<HTMLElement>('#tk-edit-assignee-options [role=option]'));
    expect(options.map(o => o.textContent?.trim())).toEqual(['Unassigned', 'Alex Morgan', 'Grace Hopper']);
    await click(options[2]);
    await click(button('Save Assignee'));

    expect(api['editIssueField']).toHaveBeenLastCalledWith({ connection: 'tc_1', key: 'PAY-311', field: 'assignee',
      from: ['5b10a2'], to: ['70121:abc'] });
  });

  it('cancels with Escape and leaves a field nobody can change here read-only', async () => {
    const { host, button, click, settle } = await render();

    await click(button('Sprint 42, change Sprint'));
    const select = host.querySelector<HTMLSelectElement>('select#tk-edit-customfield_10020')!;
    expect(Array.from(select.options, o => o.textContent)).toEqual(['Backlog', 'Sprint 42', 'Sprint 43']);
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();

    expect(host.querySelector('select#tk-edit-customfield_10020')).toBeNull();
    expect(api['editIssueField']).not.toHaveBeenCalled();
    expect(button('Payments › Refunds, change Area')).toBeNull();
  });

  it('reads the fields again after a change made in another window', async () => {
    const { emit, settle } = await render();

    emit('development.issue-changed', { connectionId: 'tc_1', key: 'OTHER-1', field: 'summary' });
    emit('development.issue-changed', { connectionId: 'tc_1', key: 'PAY-311', field: 'summary' });
    await settle();

    expect(api['issueFields']).toHaveBeenCalledTimes(2);
  });

  it('stays as it was without the tracker’s editing and keeps the issue readable when the fields fail', async () => {
    const plain = await render(false);
    expect(api['issueFields']).not.toHaveBeenCalled();
    expect(plain.host.querySelector('gw-issue-status, #tk-field-priority, gw-issue-field-editor')).toBeNull();
    expect(plain.host.textContent).toContain('Refund webhooks that fail are lost.');
    plain.fixture.destroy();
    document.body.innerHTML = '';

    api['issueFields'].mockRejectedValueOnce(new ApiError('conflict', 409, { title: 'The ticket system can’t be reached',
      detail: 'Jira did not answer.' }));
    const { host, button, click } = await render();
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Jira did not answer.');
    expect(host.textContent).toContain('Refund webhooks that fail are lost.');
    await click(button('Try again', host.querySelector('[role=alert]')!));
    expect(button('Medium, change Priority')).not.toBeNull();
  });
});
