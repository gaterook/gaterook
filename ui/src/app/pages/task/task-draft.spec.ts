import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { CreatedIssue, DevelopmentApi, IssueDraftReply } from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { provideKitIcons } from '../../kit/icons';
import { JIRA } from './task.fixtures';
import { ToastService } from '../../kit/toast.service';
import { GwNewIssue } from '../tasks/new-issue';
import { TaskDraftInput, TaskDraftStore } from './task-draft.store';
import { TaskStartAttachments } from './task-start-attachments';

const before = { mimeType: 'image/jpeg', data: '/9j/4AA=' };
const after = { mimeType: 'image/png', data: 'iVBORw0KGgo=' };
const log = { attachment: 'grant_1', display: 'trace.log', folder: false, preview: null };
const input: TaskDraftInput = {
  connection: 'tr_1', scope: 'PAY', projectLabel: 'PAY · Payments', agent: 'codex', accountId: 'ac_1',
  prompt: 'Look into slow refunds.\nIt happens only on the second attempt.', agentLabel: 'Codex · Work',
  files: [
    { attachment: 'grant_2', display: 'before.jpg', folder: false, preview: { image: before, src: 'data:image/jpeg;base64,' + before.data } },
    { attachment: { clipboardPng: after.data }, display: 'Screenshot.png', folder: false, preview: { image: after, src: 'data:image/png;base64,' + after.data } },
    log,
  ],
  publishImages: true,
};
const scopes = [{ key: 'PAY', name: 'Payments', folders: [] }];
const generated = { summary: 'Speed up refund retries', description: 'Investigate the slower second refund attempt.' };
const made: CreatedIssue = { ref: { connectionId: 'tr_1', key: 'PAY-2' }, url: '', masked: 0, warnings: [] };

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => resolve = done);
  return { promise, resolve };
}

describe('Preparing a task from New ticket', () => {
  // Warm the lazy editor before timing the actual dialog interactions.
  beforeAll(() => import('../tasks/issue-description'), 60000);
  let api: Record<'draftIssue' | 'createMeta' | 'createIssue' | 'scopes', ReturnType<typeof vi.fn>>;
  const kinds = signal([{ kind: 'jira', capabilities: { attachments: true, priority: true } }]);
  const fixture = () => TestBed.createComponent(GwNewIssue);
  async function show(f: ComponentFixture<GwNewIssue>) {
    document.body.append(f.nativeElement);
    f.detectChanges();
    await f.whenStable();
    f.componentInstance.open();
    await f.whenStable();
    const el = f.nativeElement as HTMLElement;
    click(el, 'Resume draft');
    await f.whenStable();
    return el;
  }
  function click(el: HTMLElement, text: string) {
    const button = [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === text)!;
    button.click();
  }

  async function reviewDialog(el: HTMLElement) {
    await vi.waitFor(() => {
      expect(el.querySelector('dialog[open] #tk-new-desc'), el.textContent?.trim()).not.toBeNull();
      expect(el.querySelector('#tk-new-create')?.getAttribute('aria-disabled')).toBeNull();
    }, { timeout: 10000 });
    return el.querySelector<HTMLDialogElement>('dialog[open]')!;
  }
  function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function pasteInto(editor: HTMLElement, data: string | File) {
    editor.focus();
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', {
      value: { files: typeof data === 'string' ? [] : [data],
        getData: (format: string) => format === 'text/plain' && typeof data === 'string' ? data : '' },
    });
    editor.dispatchEvent(paste);
  }
  function pressEnter(el: HTMLElement, options: KeyboardEventInit = {}) {
    const key = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options });
    el.dispatchEvent(key);
    return key;
  }

  beforeEach(() => {
    kinds.set([{ kind: 'jira', capabilities: { attachments: true, priority: true } }]);
    api = {
      draftIssue: vi.fn().mockResolvedValue(generated),
      createMeta: vi.fn().mockResolvedValue({ scope: 'PAY', types: [
        { id: 'epic', name: 'Epic', fields: [] }, { id: 'task', name: 'Task', fields: [] },
      ], sprints: [], assignees: [] }),
      createIssue: vi.fn().mockResolvedValue(made),
      scopes: vi.fn().mockResolvedValue(scopes),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'overview', children: [] }]), provideKitIcons(), { provide: DevelopmentApi, useValue: api },
        { provide: DevelopmentStore, useValue: {
          connections: signal([{ ...JIRA, id: 'tr_1' }]), kinds, agents: signal([]), runs: signal([]),
        } },
      ],
    });
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(false);
    TestBed.inject(TaskDraftStore).current.set(input);
  });
  afterEach(() => { document.body.replaceChildren(); TestBed.resetTestingModule(); });

  it('opens the generated ticket for review on return and publishes only the edits explicitly confirmed', async () => {
    const writing = pending<IssueDraftReply>();
    api.draftIssue.mockReturnValue(writing.promise);
    const creating = pending<CreatedIssue>();
    api.createIssue.mockReturnValue(creating.promise);
    const first = fixture();
    const firstEl = await show(first);
    expect(firstEl.textContent).toContain('The agent is drafting the issue');
    expect(firstEl.querySelector<HTMLButtonElement>('[aria-label="Remove before.jpg"]')?.disabled).toBe(true);
    expect(api.draftIssue).toHaveBeenCalledExactlyOnceWith({
      prompt: input.prompt, agent: 'codex', accountId: 'ac_1', clarifications: [], images: [before, after],
    });
    click(firstEl, 'Cancel');
    await first.whenStable();
    writing.resolve(generated);
    await writing.promise;
    expect(api.createIssue).not.toHaveBeenCalled();
    expect(TestBed.inject(Router).navigate).not.toHaveBeenCalled();

    expect(firstEl.querySelector('dialog[open]')).toBeNull();
    first.destroy();
    const second = fixture();
    const el = await show(second);
    const dialog = await reviewDialog(el);
    const title = dialog.querySelector<HTMLInputElement>('#tk-new-title')!;
    const description = dialog.querySelector<HTMLElement>('#tk-new-desc')!;
    expect(title.value).toBe(generated.summary);
    expect(description.textContent).toBe(generated.description);
    expect(dialog.querySelector<HTMLSelectElement>('#tk-new-destination')?.selectedOptions[0].textContent).toContain(input.scope);
    expect(dialog.querySelector('[aria-controls="tk-new-type"]')?.textContent).toContain('Task');
    expect(dialog.querySelector('[aria-label="Preview before.jpg"]')).not.toBeNull();
    expect(dialog.textContent).toContain('trace.log');
    type(title, 'Show the latest refund attempt');
    pasteInto(description, 'Match the refund to its receipt. ');
    dialog.querySelector<HTMLButtonElement>('[aria-label="Remove before.jpg"]')!.click();
    await second.whenStable();
    expect(api.createIssue).not.toHaveBeenCalled();
    expect(TestBed.inject(Router).navigate).not.toHaveBeenCalled();

    click(dialog, 'Create');
    expect(api.createIssue).toHaveBeenCalledTimes(1);
    expect(api.createIssue.mock.calls[0][0]).toMatchObject({
      connection: 'tr_1', scope: 'PAY', type: 'task', summary: 'Show the latest refund attempt',
      description: expect.stringContaining('Match the refund to its receipt.'), images: [after], fields: {},
      descriptionDoc: { type: 'doc' },
    });
    await second.whenStable();
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('#tk-new-create')?.getAttribute('aria-busy')).toBe('true');
    click(dialog, 'Create');
    expect(api.createIssue).toHaveBeenCalledTimes(1);
    creating.resolve(made);
    await vi.waitFor(() => expect(dialog.open).toBe(false));
    expect(TestBed.inject(Router).navigate).not.toHaveBeenCalled();
    expect(TestBed.inject(ToastService).toasts()).toMatchObject([{
      tone: 'success', timeout: 0, actions: [{ label: 'Open task' }],
    }]);
    expect(TestBed.inject(TaskStartAttachments).take('tr_1', 'PAY-2')).toEqual([log]);
    expect(TestBed.inject(TaskDraftStore).current()).toBeNull();
    expect(api.draftIssue).toHaveBeenCalledTimes(1);
    expect(api.createIssue).toHaveBeenCalledTimes(1);
  }, 20000);

  it('keeps generated list items one line apart through review, reopening and creation', async () => {
    const description = [
      'Search parameters:', '', '- Title', '- Location', '  • City', '',
      'Scope of work:', '4. Inspect', '7. Verify', '', 'First paragraph.', '', 'Second paragraph.',
    ].join('\n');
    api.draftIssue.mockResolvedValueOnce({
      ...generated, description: description.replace('- Location', '\n \t\n- Location').replaceAll('\n', '\r\n'),
    });
    TestBed.inject(TaskDraftStore).current.set({ ...input, files: [] });
    const f = fixture();
    const el = await show(f);
    const dialog = await reviewDialog(el);
    // A blank paragraph already occupies a line. Extra margins on either side double the gap.
    const paragraphs = dialog.querySelectorAll('#tk-new-desc > p');
    expect(paragraphs[1].textContent).toBe('');
    for (const p of paragraphs) expect(getComputedStyle(p).marginBlock).toBe('0px');
    click(dialog, 'Cancel');
    await f.whenStable();
    f.componentInstance.open();
    await f.whenStable();
    click(el, 'Resume draft');
    click(await reviewDialog(el), 'Create');

    const request = api.createIssue.mock.calls[0][0];
    expect.soft(request.description).toBe(description);
    // The tracker puts a blank line between paragraphs, even when the plain text had none.
    const text = (text: string) => ({ type: 'text', text });
    const br = { type: 'hard_break' };
    expect(request.descriptionDoc.content).toEqual([
      { type: 'paragraph', content: [text('Search parameters:')] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [text('- Title'), br, text('- Location'), br, text('  • City')] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [text('Scope of work:')] },
      { type: 'paragraph', content: [text('4. Inspect'), br, text('7. Verify')] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [text('First paragraph.')] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [text('Second paragraph.')] },
    ]);
  }, 20000);

  it('asks for missing information and retries a failed drafting request with the same answer', async () => {
    api.draftIssue.mockResolvedValueOnce({ question: 'Which payment provider is affected?' })
      .mockRejectedValueOnce(new Error('The agent was unavailable.'));
    const f = fixture();
    const el = await show(f);
    await vi.waitFor(() => expect(el.querySelector('label[for=task-draft-answer]')?.textContent).toContain('Which payment provider'));
    expect(api.createIssue).not.toHaveBeenCalled();
    const reply = el.querySelector<HTMLTextAreaElement>('#task-draft-answer')!;
    expect(document.activeElement).toBe(reply);
    el.querySelector<HTMLButtonElement>('[aria-label="Remove before.jpg"]')!.click();
    reply.value = 'The test provider';
    reply.dispatchEvent(new Event('input'));
    f.detectChanges();
    click(el, 'Send answer');
    await vi.waitFor(() => expect(el.querySelector('[role=alert]')).not.toBeNull());
    expect(el.textContent).toContain(reply.value);
    click(el, 'Try again');
    const dialog = await reviewDialog(el);
    expect(api.createIssue).not.toHaveBeenCalled();
    expect(api.draftIssue.mock.calls[1]).toEqual([{
      prompt: input.prompt, agent: 'codex', accountId: 'ac_1', images: [after],
      clarifications: [{ question: 'Which payment provider is affected?', answer: 'The test provider' }],
    }]);
    expect(api.draftIssue.mock.calls[2]).toEqual(api.draftIssue.mock.calls[1]);
    click(dialog, 'Create');
    expect(api.createIssue.mock.calls[0][0].images).toEqual([after]);
  }, 20000);

  it('submits only Shift+Enter as a clarification shortcut and waits for Create after the answer', async () => {
    api.draftIssue.mockResolvedValueOnce({ question: 'Which refund?' });
    const nextTurn = pending<IssueDraftReply>();
    api.draftIssue.mockReturnValueOnce(nextTurn.promise);
    const f = fixture();
    const el = await show(f);
    await vi.waitFor(() => expect(el.querySelector<HTMLTextAreaElement>('#task-draft-answer')).not.toBeNull());
    const reply = el.querySelector<HTMLTextAreaElement>('#task-draft-answer')!;
    type(reply, '  ');
    pressEnter(reply, { shiftKey: true });
    type(reply, 'The second refund');
    expect(pressEnter(reply).defaultPrevented).toBe(false);
    for (const options of [{ repeat: true }, { isComposing: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
      pressEnter(reply, { shiftKey: true, ...options });
    }
    expect(api.draftIssue).toHaveBeenCalledTimes(1);
    const answer = 'The second refund\nfor the same receipt.';
    type(reply, answer);
    expect(pressEnter(reply, { shiftKey: true }).defaultPrevented).toBe(true);
    pressEnter(reply, { shiftKey: true, repeat: true });
    expect(api.draftIssue).toHaveBeenCalledTimes(2);
    expect(api.draftIssue.mock.calls[1][0]).toMatchObject({
      clarifications: [{ question: 'Which refund?', answer }], images: [before, after],
    });
    expect(api.createIssue).not.toHaveBeenCalled();
    nextTurn.resolve(generated);
    await reviewDialog(el);
    expect(api.createIssue).not.toHaveBeenCalled();
  }, 20000);

  it('uses the images to draft even when the tracker cannot publish them', async () => {
    TestBed.inject(TaskDraftStore).current.set({ ...input, publishImages: false });
    kinds.set([{ kind: 'jira', capabilities: { attachments: false, priority: false } }]);
    const dialog = await reviewDialog(await show(fixture()));
    expect(api.createIssue).not.toHaveBeenCalled();
    click(dialog, 'Create');
    await vi.waitFor(() => expect(dialog.open).toBe(false));
    expect(TestBed.inject(Router).navigate).not.toHaveBeenCalled();
    expect(api.draftIssue.mock.calls[0][0].images).toEqual([before, after]);
    expect(api.createIssue.mock.calls[0][0].images).toEqual([]);
    expect(TestBed.inject(TaskStartAttachments).take('tr_1', 'PAY-2')).toEqual(input.files);
  });

  it('keeps a screenshot whose upload was unconfirmed for the run alongside regular files', async () => {
    api.createIssue.mockResolvedValueOnce({ ...made, unconfirmedImageIndexes: [1], warnings: ['Screenshot 2 upload failed.'] });
    const dialog = await reviewDialog(await show(fixture()));
    click(dialog, 'Create');
    await vi.waitFor(() => expect(dialog.open).toBe(false));
    expect(TestBed.inject(Router).navigate).not.toHaveBeenCalled();
    expect(TestBed.inject(TaskStartAttachments).take('tr_1', 'PAY-2')).toEqual([input.files[1], log]);
  });

  it('allows removal and retry when more images than the agent can accept were selected', async () => {
    const files = Array.from({ length: 6 }, (_, i) => ({ ...input.files[0], display: 'view-' + i + '.jpg' }));
    TestBed.inject(TaskDraftStore).current.set({ ...input, files });
    const el = await show(fixture());
    expect(el.querySelector('[role=alert]')?.textContent).toContain('at most 5 screenshots');
    expect(api.draftIssue).not.toHaveBeenCalled();
    el.querySelector<HTMLButtonElement>('[aria-label="Remove view-5.jpg"]')!.click();
    click(el, 'Try again');
    await reviewDialog(el);
    expect(api.createIssue).not.toHaveBeenCalled();
    expect(api.draftIssue.mock.calls[0][0].images).toEqual(Array(5).fill(before));
  });

  it('preserves the reviewed fields on a publication error and retries only after another Create', async () => {
    api.createIssue.mockRejectedValueOnce(new Error('No response'));
    const f = fixture();
    const el = await show(f);
    const dialog = await reviewDialog(el);
    type(dialog.querySelector<HTMLInputElement>('#tk-new-title')!, 'Retry the reviewed refund');
    await f.whenStable();
    click(dialog, 'Create');
    await vi.waitFor(() => expect(dialog.querySelector('[role=alert]')?.textContent)
      .toContain('Check the ticket system for this issue before trying again.'));
    expect(dialog.querySelector('[role=alert]')?.textContent).toContain('Couldn’t confirm issue creation');
    expect(dialog.querySelector<HTMLInputElement>('#tk-new-title')?.value).toBe('Retry the reviewed refund');
    expect(api.createIssue).toHaveBeenCalledTimes(1);
    expect(TestBed.inject(Router).navigate).not.toHaveBeenCalled();
    click(dialog, 'Create');
    await vi.waitFor(() => expect(dialog.open).toBe(false));
    expect(TestBed.inject(Router).navigate).not.toHaveBeenCalled();
    expect(api.createIssue).toHaveBeenCalledTimes(2);
    expect(api.createIssue.mock.calls[1]).toEqual(api.createIssue.mock.calls[0]);
    expect(api.draftIssue).toHaveBeenCalledTimes(1);
  }, 20000);

  it.each(['Cancel', 'navigation'])('keeps edits, formatting and attachment choices on %s and return', async (exit) => {
    api.createMeta.mockResolvedValue({ scope: 'PAY', types: [
      { id: 'task', name: 'Task', fields: [{ id: 'priority', name: 'Priority', required: true,
        options: [{ id: 'high', name: 'High' }, { id: 'low', name: 'Low' }] }] },
    ], assignees: [], sprints: [] });
    const first = fixture();
    const el = await show(first);
    const dialog = await reviewDialog(el);
    const original = dialog.querySelector<HTMLElement>('#tk-new-desc')!;
    type(dialog.querySelector<HTMLInputElement>('#tk-new-title')!, 'Reviewed refund receipt');
    dialog.querySelector<HTMLButtonElement>('[aria-label="Remove Screenshot.png"]')!.click();
    dialog.querySelector<HTMLButtonElement>('[aria-controls="tk-new-priority"]')!.click();
    await first.whenStable();
    dialog.querySelector<HTMLButtonElement>('#tk-new-priority [data-value="high"]')!.click();
    const code = dialog.querySelector<HTMLButtonElement>('button[aria-label="Code block"]')!;
    code.click();
    pasteInto(original, 'receipt_id');
    await first.whenStable();
    expect(original.textContent).toContain('receipt_id');
    pressEnter(original, { keyCode: 13, ...(/Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) });
    const inline = { mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR4nO3NsQkAAAjAsP7/tF7hIASyp6ZbAoFAIBAIBAKB4EuwNof8LkGrxSIAAAAASUVORK5CYII=' };
    const bytes = Uint8Array.from(atob(inline.data), char => char.charCodeAt(0));
    pasteInto(original, new File([bytes], 'receipt.png', { type: inline.mimeType }));
    const src = 'data:image/png;base64,' + inline.data;
    await vi.waitFor(() => expect(original.querySelector('img')?.getAttribute('src')).toBe(src));
    if (exit === 'Cancel') {
      click(dialog, 'Cancel');
      await vi.waitFor(() => expect(el.querySelector('dialog[open]')).toBeNull());
    } else {
      await TestBed.inject(Router).navigateByUrl('/overview');
    }
    expect(api.createIssue).not.toHaveBeenCalled();
    first.destroy();

    if (exit === 'Cancel') {
      const loadingScopes = pending<typeof scopes>();
      api.scopes.mockReturnValue(loadingScopes.promise);
      const interim = fixture();
      const nextEl = await show(interim);
      await vi.waitFor(() => expect(nextEl.querySelector('dialog[open]')?.textContent).toContain('Loading projects'));
      click(nextEl, 'Cancel');
      await interim.whenStable();
      interim.destroy();
      loadingScopes.resolve(scopes);
    }
    const nextEl = await show(fixture());
    expect(api.draftIssue).toHaveBeenCalledTimes(1);
    expect(api.createIssue).not.toHaveBeenCalled();
    const reopened = await reviewDialog(nextEl);
    expect(reopened.querySelector<HTMLInputElement>('#tk-new-title')?.value).toBe('Reviewed refund receipt');
    expect(reopened.querySelector('#tk-new-desc')?.textContent).toContain('receipt_id');
    expect(reopened.querySelector('#tk-new-desc img')?.getAttribute('src')).toBe(src);
    expect(reopened.querySelector('[aria-controls="tk-new-priority"] [data-gw-menu-value]')?.textContent).toBe('High');
    expect(reopened.querySelector('[aria-label="Remove Screenshot.png"]')).toBeNull();
    expect(reopened.querySelector('[aria-label="Remove before.jpg"]')).not.toBeNull();
    click(reopened, 'Create');
    expect(api.createIssue).toHaveBeenCalledTimes(1);
    expect(api.createIssue.mock.calls[0][0]).toMatchObject({
      summary: 'Reviewed refund receipt', fields: { priority: 'high' }, images: [inline, before], descriptionDoc: {
        type: 'doc', content: expect.arrayContaining([
          expect.objectContaining({ type: 'code_block' }),
          { type: 'paragraph', content: [{ type: 'screenshot', attrs: { index: 0 } }] },
        ]),
      },
    });
  }, 20000);

  it('leaves a fresh form alone when a cancelled request finishes late', async () => {
    const writing = pending<IssueDraftReply>();
    api.draftIssue.mockReturnValueOnce(writing.promise);
    const f = fixture();
    const el = await show(f);
    click(el, 'Cancel');
    await f.whenStable();
    f.componentInstance.open();
    await f.whenStable();
    const prompt = el.querySelector<HTMLTextAreaElement>('#tk-new-text')!;
    type(prompt, 'New request');
    writing.resolve(generated);
    await f.whenStable();
    expect(el.querySelector('#tk-new-text')).toBe(prompt);
    expect(prompt.value).toBe('New request');
    expect(api.createIssue).not.toHaveBeenCalled();
    expect(TestBed.inject(Router).navigate).not.toHaveBeenCalled();
  });
});
