import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { CreatedIssue, DevelopmentApi, IssueDraftReply } from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { provideKitIcons } from '../../kit/icons';
import { JIRA } from './task.fixtures';
import { TaskDraftPage } from './task-draft.page';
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
  moreFields: false, publishImages: true,
};
const generated = { summary: 'Speed up refund retries', description: 'Investigate the slower second refund attempt.' };
const made: CreatedIssue = { ref: { connectionId: 'tr_1', key: 'PAY-2' }, url: '', masked: 0, warnings: [] };

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => resolve = done);
  return { promise, resolve };
}

describe('Preparing a task from Overview', () => {
  // Warm the lazy editor before timing the actual dialog interactions.
  beforeAll(() => import('../tasks/issue-description'), 60000);
  let api: Record<'draftIssue' | 'createMeta' | 'createIssue' | 'scopes', ReturnType<typeof vi.fn>>;
  const fixture = () => TestBed.createComponent(TaskDraftPage);
  async function show(f: ComponentFixture<TaskDraftPage>) {
    document.body.append(f.nativeElement);
    f.detectChanges();
    await f.whenStable();
    return f.nativeElement as HTMLElement;
  }
  function click(el: HTMLElement, text: string) {
    const button = [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === text)!;
    button.click();
  }

  beforeEach(() => {
    api = {
      draftIssue: vi.fn().mockResolvedValue(generated),
      createMeta: vi.fn().mockResolvedValue({ scope: 'PAY', types: [
        { id: 'epic', name: 'Epic', fields: [] }, { id: 'task', name: 'Task', fields: [] },
      ], sprints: [], assignees: [] }),
      createIssue: vi.fn().mockResolvedValue(made),
      scopes: vi.fn().mockResolvedValue([{ key: 'PAY', name: 'Payments', folders: [] }]),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]), provideKitIcons(), { provide: DevelopmentApi, useValue: api },
        { provide: DevelopmentStore, useValue: {
          connections: signal([{ ...JIRA, id: 'tr_1' }]), kinds: signal([{ kind: 'jira', capabilities: { attachments: true } }]),
        } },
      ],
    });
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(false);
    TestBed.inject(TaskDraftStore).current.set(input);
  });
  afterEach(() => { document.body.replaceChildren(); TestBed.resetTestingModule(); });

  it('uses the complete request once, then creates a task using the generated title and description', async () => {
    const writing = pending<IssueDraftReply>();
    api.draftIssue.mockReturnValue(writing.promise);
    const creating = pending<CreatedIssue>();
    api.createIssue.mockReturnValue(creating.promise);
    const first = fixture();
    const firstEl = await show(first);
    expect(firstEl.textContent).toContain('The agent is drafting the issue');
    expect(firstEl.textContent).toContain('trace.log');
    expect(firstEl.querySelector<HTMLButtonElement>('[aria-label="Remove before.jpg"]')?.disabled).toBe(true);
    expect(api.draftIssue).toHaveBeenCalledExactlyOnceWith({
      prompt: input.prompt, agent: 'codex', accountId: 'ac_1', clarifications: [], images: [before, after],
    });
    expect(api.createIssue).not.toHaveBeenCalled();
    first.destroy();

    const second = fixture();
    await show(second);
    writing.resolve(generated);
    await vi.waitFor(() => expect(api.createIssue).toHaveBeenCalledExactlyOnceWith({
      connection: 'tr_1', scope: 'PAY', type: 'task', ...generated, images: [before, after], fields: {},
    }));
    second.destroy();
    const third = fixture();
    await show(third);
    creating.resolve(made);
    await vi.waitFor(() => expect(TestBed.inject(Router).navigate).toHaveBeenCalledWith(['/tasks/task'], {
      queryParams: { connection: 'tr_1', key: 'PAY-2', agent: 'codex', account: 'ac_1' }, replaceUrl: true,
    }));
    expect(TestBed.inject(TaskStartAttachments).take('tr_1', 'PAY-2')).toEqual([log]);
    expect(api.draftIssue).toHaveBeenCalledTimes(1);
    expect(api.createIssue).toHaveBeenCalledTimes(1);
    third.destroy();
    await show(fixture());
    expect(api.createIssue).toHaveBeenCalledTimes(1);
  });

  it('asks for missing information and retries a failed drafting request with the same answer', async () => {
    api.draftIssue.mockResolvedValueOnce({ question: 'Which payment provider is affected?' })
      .mockRejectedValueOnce(new Error('The agent was unavailable.'));
    const f = fixture();
    const el = await show(f);
    await vi.waitFor(() => expect(el.querySelector('form label')?.textContent).toContain('Which payment provider'));
    expect(api.createIssue).not.toHaveBeenCalled();
    const reply = el.querySelector('textarea')!;
    expect(document.activeElement).toBe(reply);
    el.querySelector<HTMLButtonElement>('[aria-label="Remove before.jpg"]')!.click();
    reply.value = 'The test provider';
    reply.dispatchEvent(new Event('input'));
    f.detectChanges();
    click(el, 'Send answer');
    await vi.waitFor(() => expect(el.querySelector('[role=alert]')).not.toBeNull());
    expect(el.textContent).toContain(reply.value);
    click(el, 'Try again');
    await vi.waitFor(() => expect(api.createIssue).toHaveBeenCalledTimes(1));
    expect(api.draftIssue.mock.calls[1]).toEqual([{
      prompt: input.prompt, agent: 'codex', accountId: 'ac_1', images: [after],
      clarifications: [{ question: 'Which payment provider is affected?', answer: 'The test provider' }],
    }]);
    expect(api.draftIssue.mock.calls[2]).toEqual(api.draftIssue.mock.calls[1]);
    expect(api.createIssue.mock.calls[0][0].images).toEqual([after]);
  });

  it('uses the images to draft even when the tracker cannot publish them', async () => {
    TestBed.inject(TaskDraftStore).current.set({ ...input, publishImages: false });
    await show(fixture());
    await vi.waitFor(() => expect(TestBed.inject(Router).navigate).toHaveBeenCalled());
    expect(api.draftIssue.mock.calls[0][0].images).toEqual([before, after]);
    expect(api.createIssue.mock.calls[0][0].images).toEqual([]);
    expect(TestBed.inject(TaskStartAttachments).take('tr_1', 'PAY-2')).toEqual(input.files);
  });

  it('keeps a screenshot whose upload was unconfirmed for the run alongside regular files', async () => {
    api.createIssue.mockResolvedValueOnce({ ...made, unconfirmedImageIndexes: [1], warnings: ['Screenshot 2 upload failed.'] });
    await show(fixture());
    await vi.waitFor(() => expect(TestBed.inject(Router).navigate).toHaveBeenCalled());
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
    await vi.waitFor(() => expect(api.createIssue).toHaveBeenCalledTimes(1));
    expect(api.draftIssue.mock.calls[0][0].images).toEqual(Array(5).fill(before));
  });

  it('retains the generated draft after a publication error and offers manual review on return', async () => {
    api.createIssue.mockRejectedValueOnce(new Error('No response'));
    const first = fixture();
    await show(first);
    await vi.waitFor(() => expect(first.nativeElement.textContent).toContain('Review ticket fields'));
    expect(first.nativeElement.textContent).toContain(generated.summary);
    first.destroy();
    const el = await show(fixture());
    expect(el.textContent).toContain(generated.description);
    expect(api.createIssue).toHaveBeenCalledTimes(1);
    expect(api.draftIssue).toHaveBeenCalledTimes(1);
  });

  it('opens the generated draft with the full ticket editor when the project requires extra fields', async () => {
    api.createMeta.mockResolvedValue({ scope: 'PAY', types: [
      { id: 'task', name: 'Task', fields: [{ id: 'priority', name: 'Priority', required: true, options: [] }] },
    ], assignees: [], sprints: [] });
    const el = await show(fixture());
    await vi.waitFor(() => expect(el.querySelector<HTMLInputElement>('#tk-new-title')?.value).toBe(generated.summary), { timeout: 10000 });
    await vi.waitFor(() => expect(el.querySelector('dialog[open] #tk-new-desc')).not.toBeNull(), { timeout: 10000 });
    const dialog = el.querySelector<HTMLDialogElement>('dialog')!;
    expect(dialog.textContent).toContain('trace.log');
    const escape = new Event('cancel', { cancelable: true });
    expect(dialog.dispatchEvent(escape)).toBe(true);
    dialog.close();
    await vi.waitFor(() => {
      expect(el.querySelector('dialog')).toBeNull();
      expect([...el.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Review ticket fields')?.disabled).toBe(false);
    }, { timeout: 10000 });
    click(el, 'Review ticket fields');
    await vi.waitFor(() => expect(el.querySelector<HTMLInputElement>('#tk-new-title')?.value).toBe(generated.summary));
    expect(api.draftIssue).toHaveBeenCalledTimes(1);
    expect(api.createIssue).not.toHaveBeenCalled();
  }, 20000);

  it('rejoins creation from More fields when the person returns before the tracker answers', async () => {
    TestBed.inject(TaskDraftStore).current.set({ ...input, moreFields: true });
    const result = pending<CreatedIssue>();
    api.createIssue.mockReturnValueOnce(result.promise);
    const first = fixture();
    const el = await show(first);
    await vi.waitFor(() => expect(el.querySelector('#tk-new-create')?.getAttribute('aria-disabled')).toBeNull(),
      { timeout: 10000 });
    el.querySelector<HTMLButtonElement>('#tk-new-create')!.click();
    expect(api.createIssue).toHaveBeenCalledTimes(1);
    first.destroy();
    const secondEl = await show(fixture());
    expect(secondEl.textContent).toContain('Creating the issue');
    expect(secondEl.querySelector('dialog')).toBeNull();
    result.resolve(made);
    await vi.waitFor(() => expect(secondEl.textContent).toContain('PAY-2 was created'));
    expect(TestBed.inject(TaskStartAttachments).take('tr_1', 'PAY-2')).toEqual([log]);
    expect(api.createIssue).toHaveBeenCalledTimes(1);
  }, 20000);

  it('opens Overview from a draft link that has no request in this window', async () => {
    TestBed.inject(TaskDraftStore).clear();
    const el = await show(fixture());
    expect(el.textContent).toContain('No task draft in this window');
    expect(el.querySelector('.gw-empty a')?.getAttribute('href')).toBe('/overview');
    expect(api.draftIssue).not.toHaveBeenCalled();
  });
});
