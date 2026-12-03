import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, QueuedMessage } from '../../core/api/development.api';
import { DesktopBridge, GrantedPath } from '../../core/desktop/desktop-bridge';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwRunComposer } from './run-composer';
import { run } from './task.fixtures';

@Component({
  imports: [GwRunComposer],
  template: `<form
    gwRunComposer
    [run]="run()"
    [agent]="agent()"
    [review]="review()"
    [question]="question()"
    [confirmBypass]="confirm"
    (sent)="sent = sent + 1"
    (refreshRun)="refreshed = refreshed + 1"
  ></form>`,
})
class Host {
  readonly run = signal(run());
  readonly agent = signal('Claude Code');
  readonly review = signal(false);
  readonly question = signal<string | null>(null);
  readonly confirm = vi.fn().mockResolvedValue(true);
  sent = 0;
  refreshed = 0;
}

let api: Record<string, ReturnType<typeof vi.fn>>;
let desktop: Record<string, unknown>;

beforeEach(() => {
  api = {
    accountModels: vi.fn().mockResolvedValue({ models: [{ id: 'account-model', label: 'My model' }], message: null }),
    sendMessage: vi.fn().mockResolvedValue({ run: run(), masked: 0, warnings: [] }),
    answer: vi.fn().mockResolvedValue(run()),
    configureRun: vi.fn().mockResolvedValue(run()),
    sendQueuedNow: vi.fn().mockResolvedValue(run()),
    removeQueued: vi.fn().mockResolvedValue(run()),
  };
  desktop = {
    agentFilesPickerAvailable: true,
    agentFilePasteAvailable: true,
    agentFolderPickerAvailable: true,
    pasteAgentFiles: vi.fn().mockResolvedValue([{ token: 'gr_paste', display: 'notes.md' }]),
    chooseAgentFiles: vi.fn().mockResolvedValue([{ token: 'gr_1', display: 'error.log' }]),
    chooseAgentFolder: vi.fn().mockResolvedValue({ token: 'gr_2', display: '~/code/shared' }),
  };
  TestBed.configureTestingModule({
    providers: [
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: DesktopBridge, useValue: desktop },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
});
afterEach(() => (document.body.innerHTML = ''));

async function render(setup: (h: Host) => void = () => undefined) {
  const fixture: ComponentFixture<Host> = TestBed.createComponent(Host);
  setup(fixture.componentInstance);
  document.body.appendChild(fixture.nativeElement);
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await fixture.whenStable();
      await new Promise((r) => setTimeout(r));
    }
  };
  await settle();
  const el = fixture.nativeElement as HTMLElement;
  const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
  const type = async (value: string) => {
    box.value = value;
    box.dispatchEvent(new Event('input'));
    await settle();
  };
  const click = async (target: Element | null) => {
    (target as HTMLElement).click();
    await settle();
  };
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  const squash = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
  return { fixture, el, box, type, click, settle, host: fixture.componentInstance, lastToast, squash };
}

const waiting = (n: number, text: string, files = 0): QueuedMessage => ({
  id: `queued-${n}`,
  text,
  attachments: Array.from({ length: files }, (_, i) => ({ kind: 'file', name: `log-${i}.txt` })),
  at: '2026-10-22T12:20:00Z',
});

function paste(box: HTMLTextAreaElement, ...files: File[]): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files } });
  box.dispatchEvent(event);
  return event;
}

describe('Message box', () => {
  it('continues the switched agent once and offers a retry if the core still needs the first message', async () => {
    const target = run({ agent: 'codex', state: 'idle', needsContext: true, agentGeneration: 2 });
    const { el, host, settle, click } = await render(h => {
      h.run.set(target);
      h.agent.set('Codex');
    });
    const send = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(send.textContent?.trim()).toBe('Continue in Codex?');
    expect(send.getAttribute('aria-disabled')).toBeNull();
    expect(api['sendMessage']).not.toHaveBeenCalled();

    let accepted!: () => void;
    api['sendMessage'].mockReturnValueOnce(new Promise(resolve => {
      accepted = () => resolve({ run: { ...target, state: 'working' }, masked: 0, warnings: [] });
    }));
    send.click();
    send.click();
    await settle();
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(
      'run_1', 'Continue working on PAY-311 from the current worktree.', [], 2, { onlyAfterSwitch: true, resumeIfNeeded: false },
    );
    expect(send.getAttribute('aria-busy')).toBe('true');
    accepted();
    await settle();
    expect(send.textContent?.trim()).toBe('');

    host.run.set({ ...target, state: 'working' });
    await settle();
    expect(send.textContent?.trim()).toBe('');
    host.run.set({ ...target, version: target.version + 2 });
    await settle();
    expect(send.textContent?.trim()).toBe('Continue in Codex?');
    host.run.set({ ...target, needsContext: false });
    await settle();
    await click(send);
    expect(api['sendMessage']).toHaveBeenCalledTimes(1);
  });

  it('honors drafts, attachments and pending questions after a switch', async () => {
    const target = run({ state: 'idle', needsContext: true, agentGeneration: 1 });
    const { el, host, type, click, settle, lastToast } = await render(h => h.run.set(target));
    const send = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    host.question.set('it_7');
    await settle();
    expect(send.textContent?.trim()).toBe('');
    expect(send.getAttribute('aria-disabled')).toBe('true');
    host.question.set(null);
    host.run.set({ ...target, state: 'starting' });
    await settle();
    expect(send.textContent?.trim()).toBe('');
    host.run.set(target);
    await settle();
    expect(send.textContent?.trim()).toBe('Continue in Claude Code?');

    await click(el.querySelector('[aria-label="Add files or a folder to your message"]'));
    await click(el.querySelector('#tk-reply-add .gw-menu__item'));
    api['sendMessage'].mockRejectedValueOnce(new ApiError('conflict', 409, { title: 'Agent changed' }));
    await click(send);
    expect(api['sendMessage']).toHaveBeenLastCalledWith('run_1', expect.any(String), ['gr_1'], 1, { onlyAfterSwitch: true, resumeIfNeeded: false });
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'Agent changed' });
    expect(el.querySelector('.gw-composer__added')).not.toBeNull();
    expect(host.sent).toBe(0);
    expect(host.refreshed).toBe(1);

    await type('Finish the regression test first.');
    expect(send.getAttribute('aria-label')).toBe('Send to Claude Code');
    await click(send);
    expect(api['sendMessage']).toHaveBeenLastCalledWith('run_1', 'Finish the regression test first.', ['gr_1'], 1, { onlyAfterSwitch: false, resumeIfNeeded: false });
    expect(el.querySelector('.gw-composer__added')).toBeNull();
    expect(send.getAttribute('aria-disabled')).toBe('true');
  });

  it('clears a draft and its attachments when a different agent takes over the same run', async () => {
    const { el, host, box, type, click, settle } = await render();
    await type('Message for the original agent');
    await click(el.querySelector('[aria-label="Add files or a folder to your message"]'));
    await click(el.querySelector('#tk-reply-add .gw-menu__item'));
    expect(el.querySelector('.gw-composer__added')).not.toBeNull();
    host.run.set(run({ agent: 'codex', accountId: 'work', agentGeneration: 1 }));
    await settle();
    expect(el.querySelector('.gw-composer__added')).toBeNull();
    expect(box.value).toBe('');
    await type('Work from the existing changes');
    await click(el.querySelector('button[type="submit"]'));
    expect(api['sendMessage']).toHaveBeenCalledWith('run_1', 'Work from the existing changes', [], 1, { onlyAfterSwitch: false, resumeIfNeeded: false });
  });

  it('queues a message sent while the agent works, and sends a waiting one now', async () => {
    const first = waiting(1, 'Also add a test', 2);
    api['sendMessage'].mockResolvedValueOnce({ run: run({ queue: [first] }), masked: 0, warnings: [], queued: true });
    const { el, type, click, host, lastToast, squash } = await render();
    expect(el.querySelector('.queue')).toBeNull();

    await type('Also add a test');
    await click(el.querySelector('button[type="submit"]'));
    expect(lastToast()).toMatchObject({
      title: 'Message queued',
      body: 'Claude Code gets it when its turn ends. Send now interrupts the turn.',
    });
    // The core's answer shows at once, before the run is read again.
    expect(squash(el.querySelector('#tk-queue-t')!.textContent)).toBe(
      '1 message waits for Claude Code to finish its turn',
    );
    const row = el.querySelector('.queue__row')!;
    expect(row.querySelector('.gw-truncate')!.textContent).toBe('Also add a test');
    expect(squash(row.querySelector('.gw-badge')!.textContent)).toBe('2 files and folders added');

    const sent = host.sent;
    await click(row.querySelector('[aria-label="Send now: Also add a test"]'));
    expect(api['sendQueuedNow']).toHaveBeenCalledWith('run_1', 'queued-1');
    expect(el.querySelector('.queue')).toBeNull();
    expect(host.sent).toBe(sent + 1);
  });

  it('removes a waiting message, keeps the list when the core refuses, and can’t interrupt an agent that starts', async () => {
    const [first, second] = [waiting(1, 'Also add a test'), waiting(2, 'And the README')];
    api['removeQueued'].mockResolvedValueOnce(run({ state: 'starting', queue: [second] }));
    const { el, click, lastToast, squash } = await render((h) => {
      h.run.set(run({ state: 'starting', queue: [first, second] }));
    });
    expect(squash(el.querySelector('#tk-queue-t')!.textContent)).toBe(
      '2 messages wait for Claude Code to finish its turn',
    );
    const now = el.querySelector('[aria-label="Send now: Also add a test"]')!;
    expect(now.getAttribute('aria-disabled')).toBe('true');
    expect(el.querySelector(`#${now.getAttribute('aria-describedby')}`)!.textContent).toBe(
      'Nothing to interrupt yet: Claude Code is starting.',
    );
    await click(now);
    expect(api['sendQueuedNow']).not.toHaveBeenCalled();

    await click(el.querySelector('[aria-label="Remove the waiting message: Also add a test"]'));
    expect(api['removeQueued']).toHaveBeenCalledWith('run_1', 'queued-1');
    expect(Array.from(el.querySelectorAll('.queue__row .gw-truncate')).map((t) => t.textContent)).toEqual([
      'And the README',
    ]);

    api['removeQueued'].mockRejectedValueOnce(
      new ApiError('not-found', 404, { title: 'No such message', detail: 'This message no longer waits: it was sent or removed.' }),
    );
    await click(el.querySelector('[aria-label="Remove the waiting message: And the README"]'));
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'No such message' });
    expect(el.querySelectorAll('.queue__row')).toHaveLength(1);
  });

  it('in a review says that the waiting messages weren’t sent, and sends one at once', async () => {
    const { el, click, squash } = await render((h) => {
      h.review.set(true);
      h.run.set(run({ state: 'idle', queue: [waiting(1, 'Also add a test')] }));
    });
    expect(squash(el.querySelector('#tk-queue-t')!.textContent)).toBe(
      '1 message waits: the last turn didn’t end on its own. Send one now, or they go after Claude Code’s next turn.',
    );
    await click(el.querySelector('[aria-label="Send now: Also add a test"]'));
    expect(api['sendQueuedNow']).toHaveBeenCalledWith('run_1', 'queued-1');
  });

  it('sends the next message with the files and folders added, once, on Enter', async () => {
    const { el, box, type, click, settle, host, lastToast } = await render();
    const form = el.querySelector('form')!;
    expect(form.classList).toContain('gw-composer--sticky');
    expect(form.getAttribute('aria-label')).toBe('Message Claude Code');
    expect(box.placeholder).toBe('Message Claude Code');

    await click(el.querySelector('[aria-label="Add files or a folder to your message"]'));
    await click(el.querySelector('#tk-reply-add .gw-menu__item'));
    await click(el.querySelector('[aria-label="Add files or a folder to your message"]'));
    await click(el.querySelectorAll('#tk-reply-add .gw-menu__item')[1]);
    expect(
      Array.from(el.querySelectorAll('.gw-composer__added .gw-tag__label')).map(
        (t) => t.textContent,
      ),
    ).toEqual(['error.log', '~/code/shared · read only']);

    await type('Use 3 retries');
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }));
    await settle();
    expect(api['sendMessage']).not.toHaveBeenCalled();
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settle();
    expect(api['sendMessage']).toHaveBeenCalledWith('run_1', 'Use 3 retries', ['gr_1', 'gr_2'], 0, { onlyAfterSwitch: false, resumeIfNeeded: false });
    expect(lastToast()).toMatchObject({
      title: 'Message sent',
      body: 'Claude Code goes on with your message.',
    });
    expect(host.sent).toBe(1);
    // The grants went once: nothing keeps them.
    expect(box.value).toBe('');
    expect(el.querySelector('.gw-composer__added')).toBeNull();
  });

  it('answers the question that waits, with text only', async () => {
    const { el, box, type, click } = await render((h) => h.question.set('it_7'));
    expect(el.querySelector('form')!.getAttribute('aria-label')).toBe('Answer Claude Code');
    expect(el.querySelector('label[for="tk-reply-text"]')!.textContent).toBe(
      'Your answer to Claude Code',
    );
    expect(el.querySelector('[aria-label^="Add files"]')).toBeNull();
    expect(box.maxLength).toBe(10000);
    await type('3 times, then give up');
    await click(el.querySelector('button[type="submit"]'));
    expect(api['answer']).toHaveBeenCalledWith('run_1', 'it_7', '3 times, then give up');
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it.each(['idle', 'ready'] as const)('waits for pasted files before sending from %s in Review', async state => {
    const { el, box, type, settle } = await render(h => {
      h.run.set(run({ state }));
      h.review.set(true);
    });
    let resolve!: (grants: GrantedPath[]) => void;
    const grant = desktop['pasteAgentFiles'] as ReturnType<typeof vi.fn>;
    grant.mockReturnValueOnce(new Promise<GrantedPath[]>(done => resolve = done));
    await type('Review these files');
    const enter = () => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(paste(box, new File([], 'trace.log'), new File([], 'debug.log')).defaultPrevented).toBe(true);
    expect(paste(box, new File([], 'notes.md')).defaultPrevented).toBe(true);
    enter();
    await settle();
    expect(box.value).toBe('Review these files');
    expect(grant.mock.calls).toEqual([[], []]);
    expect(el.querySelector('[aria-label="Remove notes.md"]')).not.toBeNull();
    expect(el.querySelector('button[type="submit"]')?.getAttribute('aria-busy')).toBe('true');
    enter();
    expect(api['sendMessage']).not.toHaveBeenCalled();

    resolve([{ token: 'gr_trace', display: 'trace.log' }, { token: 'gr_debug', display: 'debug.log' }]);
    await settle();
    expect(el.querySelector('[aria-label="Remove trace.log"]')).not.toBeNull();
    enter();
    await settle();
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(
      'run_1', 'Review these files', expect.arrayContaining(['gr_trace', 'gr_debug', 'gr_paste']), 0,
      { onlyAfterSwitch: false, resumeIfNeeded: state === 'ready' },
    );
    expect(el.querySelector('.gw-composer__added')).toBeNull();
  });

  it('leaves plain text paste and paste into text-only answers to the textarea', async () => {
    const { box, host, settle } = await render();
    expect(paste(box).defaultPrevented).toBe(false);
    host.question.set('it_7');
    await settle();
    expect(paste(box, new File([], 'notes.md')).defaultPrevented).toBe(false);
    expect(desktop['pasteAgentFiles']).not.toHaveBeenCalled();
  });

  it('discards grants from the previous agent and reports a failed paste in the current draft', async () => {
    const { el, box, host, type, settle, lastToast } = await render();
    let resolve!: (grants: GrantedPath[]) => void;
    const grant = desktop['pasteAgentFiles'] as ReturnType<typeof vi.fn>;
    grant.mockReturnValueOnce(new Promise<GrantedPath[]>(done => resolve = done))
      .mockRejectedValueOnce(new Error('The pasted file is unavailable.'));
    const file = new File([], 'notes.md');
    paste(box, file);
    host.run.set(run({ agent: 'codex', agentGeneration: 1 }));
    await settle();
    await type('New draft');
    expect(el.querySelector('button[type="submit"]')?.getAttribute('aria-disabled')).toBeNull();
    resolve([{ token: 'gr_old', display: 'notes.md' }]);
    paste(box, file);
    await settle();
    expect(el.querySelector('.gw-composer__added')).toBeNull();
    expect(box.value).toBe('New draft');
    expect(lastToast()).toMatchObject({ tone: 'danger', body: 'The pasted file is unavailable.' });
  });

  it('in a review asks for changes, doesn’t stick, and keeps the text when sending fails', async () => {
    api['sendMessage'].mockRejectedValueOnce(
      new ApiError('conflict', 409, {
        title: 'Changed outside GateRook',
        detail: 'This run was changed outside GateRook.',
      }),
    );
    const { el, box, type, click, lastToast } = await render((h) => h.review.set(true));
    const form = el.querySelector('form')!;
    expect(form.classList).not.toContain('gw-composer--sticky');
    expect(form.getAttribute('aria-label')).toBe('Ask Claude Code for changes');
    await type('Also log the retries');
    await click(el.querySelector('button[type="submit"]'));
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'Changed outside GateRook' });
    expect(box.value).toBe('Also log the retries');
    await click(el.querySelector('button[type="submit"]'));
    expect(lastToast()).toMatchObject({
      title: 'Message sent',
      body: 'Claude Code continues PAY-311 with your message. The task is back in Work.',
    });
  });

  it('won’t send more than 10 files and folders, and says so next to the add button', async () => {
    (desktop['chooseAgentFiles'] as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      Array.from({ length: 10 }, (_, i) => ({ token: `gr_${i + 10}`, display: `log-${i}.txt` })),
    );
    const { el, type, click } = await render();
    const add = async (item: number) => {
      await click(el.querySelector('[aria-label="Add files or a folder to your message"]'));
      await click(el.querySelectorAll('#tk-reply-add .gw-menu__item')[item]);
    };
    await add(0);
    await type('See the logs');
    const send = el.querySelector('button[type="submit"]')!;
    expect(send.getAttribute('aria-disabled')).toBeNull();
    expect(el.querySelector('#tk-reply-limit')).toBeNull();

    await add(1);
    expect(el.querySelector('#tk-reply-limit')!.textContent).toBe(
      'A message takes at most 10 files.',
    );
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(send.getAttribute('aria-describedby')).toBe('tk-reply-keys tk-reply-limit');
    await click(send);
    expect(api['sendMessage']).not.toHaveBeenCalled();

    await click(el.querySelector('[aria-label="Remove the folder ~/code/shared"]'));
    expect(el.querySelector('#tk-reply-limit')).toBeNull();
    await click(send);
    expect(api['sendMessage'].mock.calls[0][2]).toHaveLength(10);
  });

  it('won’t send an empty message', async () => {
    const { el, click } = await render();
    const send = el.querySelector('button[type="submit"]')!;
    expect(send.getAttribute('aria-disabled')).toBe('true');
    await click(send);
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it('changes the run’s model, effort and mode at once, and puts a refused one back', async () => {
    const { el, click, host } = await render();
    const pick = async (menu: string, value: string) => {
      await click(
        el.querySelector(`[aria-controls="${menu}"]`) ??
          el.querySelector(`#${menu}`)!.previousElementSibling,
      );
      await click(el.querySelector(`#${menu} [data-value="${value}"]`));
    };
    await click(el.querySelector('#tk-reply-model'));
    await click(el.querySelector('#tk-reply-model-menu .other-models'));
    await click(el.querySelector('#tk-reply-model-menu [data-value="account-model"]'));
    expect(api['configureRun']).toHaveBeenLastCalledWith('run_1', { model: 'account-model' }, 0);
    expect(el.querySelector('#tk-reply-model')!.textContent).toContain('My model');
    await pick('tk-reply-effort', 'max');
    expect(api['configureRun']).toHaveBeenLastCalledWith('run_1', { effort: 'max' }, 0);
    api['configureRun'].mockRejectedValueOnce(
      new ApiError('unprocessable', 422, {
        title: 'Mode not changed',
        detail: 'The agent refused.',
      }),
    );
    await pick('tk-reply-mode', 'bypass');
    expect(host.confirm).toHaveBeenCalledTimes(1);
    expect(api['configureRun']).toHaveBeenLastCalledWith('run_1', { mode: 'bypass' }, 0);
    expect(el.querySelector('#tk-reply-mode [aria-selected="true"]')!.textContent).toContain(
      'Edit in its worktree',
    );
    expect(
      el.querySelector('[aria-controls="tk-reply-mode"] [data-gw-menu-value]')!.textContent,
    ).toBe('Edit in its worktree');
    expect(
      el.querySelector('[aria-controls="tk-reply-effort"] [data-gw-menu-value]')!.textContent,
    ).toBe('Max');
  });

  it('offers the latest family model while a run uses an older one and restores the selection on refusal', async () => {
    api['accountModels'].mockResolvedValue({
      models: [
        { id: 'claude-opus-4-6', label: 'Opus 4.6', favorite: true },
        { id: 'claude-opus-4-9', label: 'Opus 4.9' },
      ],
      recentModelIds: ['claude-opus-4-6'], message: null,
    });
    const { el, click } = await render(h => h.run.set(run({ model: 'claude-opus-4-6' })));
    const trigger = el.querySelector<HTMLButtonElement>('#tk-reply-model')!;
    const latest = () => el.querySelector('#tk-reply-model-menu [role="option"][data-value="claude-opus-4-9"]');
    expect(trigger.textContent).toContain('Opus 4.6');
    await click(trigger);
    expect(el.querySelector('#tk-reply-model-menu [data-value="claude-opus-4-6"]')).toBeNull();
    api['configureRun'].mockRejectedValueOnce(new Error('Model unavailable'));
    await click(latest());
    expect(trigger.textContent).toContain('Opus 4.6');
    await click(trigger);
    await click(latest());
    expect(api['configureRun']).toHaveBeenLastCalledWith('run_1', { model: 'claude-opus-4-9' }, 0);
    expect(trigger.textContent).toContain('Opus 4.9');
  });

  it('keeps the active ACP run model and only promotes a recent shortcut after the agent accepts it', async () => {
    api['accountModels'].mockResolvedValue({
      models: [{ id: 'opus', label: 'Opus' }, { id: 'fast', label: 'Fast' }, { id: 'small', label: 'Small' }],
      recentModelIds: ['fast', 'small', 'opus'], message: null,
    });
    const { el, click } = await render(h => h.run.set(run({ agent: 'copilot' })));
    const trigger = el.querySelector<HTMLButtonElement>('#tk-reply-model')!;
    const shortcuts = () => [...el.querySelectorAll<HTMLButtonElement>('[aria-label="Recently used models"] button')];
    expect(trigger.textContent).toContain('Opus');
    await click(trigger);
    api['configureRun'].mockRejectedValueOnce(new Error('Model unavailable'));
    await click(shortcuts()[1]);
    expect(trigger.textContent).toContain('Opus');
    await click(trigger);
    expect(shortcuts().map(b => b.dataset['value'])).toEqual(['fast', 'small', 'opus']);
    await click(shortcuts()[1]);
    await click(trigger);
    expect(shortcuts().map(b => b.dataset['value'])).toEqual(['small', 'fast', 'opus']);
  });

  it('selects a search match with Enter while keeping the next message as a draft', async () => {
    const { el, box, type, click, settle } = await render();
    await type('A message for later.');
    await click(el.querySelector('#tk-reply-model'));
    const search = el.querySelector<HTMLInputElement>('#tk-reply-model-menu [role="combobox"]')!;
    search.value = 'my model';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    search.dispatchEvent(enter);
    await settle();
    expect(enter.defaultPrevented).toBe(true);
    expect(api['configureRun']).toHaveBeenCalledWith('run_1', { model: 'account-model' }, 0);
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(box.value).toBe('A message for later.');
  });

  it('switches to Bypass permissions only once the person confirms it', async () => {
    const { el, click, host } = await render((h) => h.confirm.mockResolvedValue(false));
    await click(el.querySelector('[aria-controls="tk-reply-mode"]'));
    await click(el.querySelector('#tk-reply-mode [data-value="bypass"]'));
    expect(host.confirm).toHaveBeenCalledTimes(1);
    expect(api['configureRun']).not.toHaveBeenCalled();
    expect(
      el.querySelector('[aria-controls="tk-reply-mode"] [data-gw-menu-value]')!.textContent,
    ).toBe('Edit in its worktree');
  });

  it('keeps what was typed while a message was sent', async () => {
    let answer!: () => void;
    api['sendMessage'].mockReturnValueOnce(
      new Promise((r) => (answer = () => r({ run: run(), masked: 0, warnings: [] }))),
    );
    const { el, box, type, settle } = await render();
    await type('Run the tests');
    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await type('And the linter');
    answer();
    await settle();
    expect(box.value).toBe('And the linter');
  });

  it('shows the desktop’s error as it comes when a picker fails', async () => {
    (desktop['chooseAgentFiles'] as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Choosing files for an agent needs the GateRook desktop app.'),
    );
    const { el, click, lastToast } = await render();
    await click(el.querySelector('[aria-label="Add files or a folder to your message"]'));
    await click(el.querySelector('#tk-reply-add .gw-menu__item'));
    expect(lastToast()).toMatchObject({
      tone: 'danger',
      title: 'The files weren’t added',
      body: 'Choosing files for an agent needs the GateRook desktop app.',
    });
  });
});
