import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi } from '../../core/api/development.api';
import { AgentModelsStore } from '../../core/stores/agent-models.store';
import { DesktopBridge, GrantedPath, PastedAgentFile } from '../../core/desktop/desktop-bridge';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { DialogStack } from '../../kit/dialog';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwRunComposer, Refusal } from './run-composer';
import { RunUsage, runUsage } from './run-usage';
import { item, run } from './task.fixtures';

@Component({
  imports: [GwRunComposer],
  template: `<form
    gwRunComposer
    [run]="run()"
    [usage]="usage()"
    [agent]="agent()"
    [review]="review()"
    [replySeq]="replySeq()"
    [question]="question()"
    [refusal]="refusal()"
    [confirmBypass]="confirm"
    (sent)="sent = sent + 1"
    (refreshRun)="refreshed = refreshed + 1"
  ></form>`,
})
class Host {
  readonly run = signal(run());
  readonly usage = signal<RunUsage | null>(null);
  readonly agent = signal('Claude Code');
  readonly review = signal(false);
  readonly replySeq = signal<number | null>(null);
  readonly question = signal<string | null>(null);
  readonly refusal = signal<Refusal | null>(null);
  readonly confirm = vi.fn().mockResolvedValue(true);
  sent = 0;
  refreshed = 0;
}

let api: Record<string, ReturnType<typeof vi.fn>>;
let desktop: Record<string, unknown>;

beforeEach(() => {
  api = {
    accountModels: vi.fn().mockResolvedValue({ models: [{ id: 'account-model', label: 'My model' }], message: null }),
    suggestReply: vi.fn().mockResolvedValue({ text: null }),
    sendMessage: vi.fn().mockResolvedValue({ run: run(), masked: 0, warnings: [] }),
    answer: vi.fn().mockResolvedValue(run()),
    decide: vi.fn().mockResolvedValue(run()),
    configureRun: vi.fn().mockResolvedValue(run()),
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
afterEach(() => {
  document.body.innerHTML = '';
  localStorage.removeItem('gw-model-efforts');
});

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
  return { fixture, el, box, type, click, settle, host: fixture.componentInstance, lastToast };
}

function paste(box: HTMLTextAreaElement, ...files: File[]): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files } });
  box.dispatchEvent(event);
  return event;
}

function tab(box: HTMLTextAreaElement, modifiers: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, ...modifiers });
  box.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('Message box', () => {
  it('offers a reply as a placeholder and accepts it with plain Tab without sending the answer', async () => {
    const reply = 'Run both checks.';
    api['suggestReply'].mockResolvedValue({ text: reply });
    const { box, el, type, settle } = await render(h => {
      h.run.set(run({ state: 'working', waiting: 'question', agentGeneration: 2 }));
      h.question.set('2@question:checks');
    });
    expect(box.placeholder).toBe(reply);
    expect(box.value).toBe('');
    expect(el.querySelector('button[type=submit]')?.getAttribute('aria-disabled')).toBe('true');
    expect(el.querySelector('.gw-composer__row kbd')?.textContent).toBe('Tab');
    expect(el.querySelector('#tk-reply-keys')?.textContent).toContain('Tab');
    box.focus();
    for (const key of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey', 'isComposing', 'repeat']) {
      expect(tab(box, { [key]: true })).toBe(false);
    }
    expect(tab(box)).toBe(true);
    await settle();
    expect(box.value).toBe(reply);
    expect(document.activeElement).toBe(box);
    expect(el.querySelector('.gw-composer__row kbd')).toBeNull();
    expect(tab(box)).toBe(false);
    expect(api['answer']).not.toHaveBeenCalled();
    await type(reply + ' Include lint.');
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settle();
    expect(api['answer']).toHaveBeenCalledExactlyOnceWith('run_1', '2@question:checks', reply + ' Include lint.');
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(tab(box)).toBe(false);
    expect(api['suggestReply']).toHaveBeenCalledExactlyOnceWith('run_1', 2, { questionId: '2@question:checks' });
  });

  it('waits until a restored draft is empty and keeps normal Tab behavior for an empty result', async () => {
    const first = await render();
    await first.type('My own reply');
    first.fixture.destroy();
    const { box, type } = await render(h => {
      h.run.set(run({ state: 'idle' }));
      h.replySeq.set(9);
    });
    expect(box.value).toBe('My own reply');
    expect(tab(box)).toBe(false);
    expect(api['suggestReply']).not.toHaveBeenCalled();
    await type('');
    expect(api['suggestReply']).toHaveBeenCalledOnce();
    expect(box.placeholder).toBe('Message Claude Code');
    expect(tab(box)).toBe(false);
  });

  it('requests one suggestion per reply wait across refreshes and edits, and keeps the normal send path', async () => {
    const waiting = run({ agent: 'codex', state: 'ready', seq: 20 });
    api['suggestReply'].mockResolvedValue({ text: 'Please run the tests.' });
    const { box, host, settle, type } = await render(h => {
      h.run.set(waiting);
      h.agent.set('Codex');
      h.replySeq.set(19);
    });
    expect(box.placeholder).toBe('Please run the tests.');
    host.run.set({ ...waiting, seq: 21 });
    await type(' ');
    expect(tab(box)).toBe(false);
    await type('');
    expect(tab(box)).toBe(true);
    await settle();
    expect(api['sendMessage']).not.toHaveBeenCalled();
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settle();
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith('run_1', 'Please run the tests.', [], 0,
      { onlyAfterSwitch: false, resumeIfNeeded: true });
    expect(api['suggestReply']).toHaveBeenCalledExactlyOnceWith('run_1', 0, { replySeq: 19 });
  });

  it('ignores late replies after a new turn or agent switch and never overwrites a draft', async () => {
    const pending: ((text: string) => void)[] = [];
    api['suggestReply'].mockImplementation(() => new Promise(resolve => pending.push(text => resolve({ text }))));
    const { box, host, type, settle } = await render(h => {
      h.run.set(run({ state: 'idle' }));
      h.replySeq.set(7);
    });
    expect(tab(box)).toBe(false);
    host.replySeq.set(8);
    await settle();
    pending[0]('Prior turn');
    await settle();
    expect(tab(box)).toBe(false);
    host.run.set(run({ state: 'idle', agentGeneration: 1 }));
    await settle();
    pending[1]('Prior agent');
    await settle();
    expect(tab(box)).toBe(false);
    await type('Keep my draft');
    pending[2]('New suggestion');
    await settle();
    expect(api['suggestReply']).toHaveBeenCalledTimes(3);
    expect(tab(box)).toBe(false);
    expect(box.value).toBe('Keep my draft');
  });

  it('leaves Tab to the browser outside a reply wait or when a suggestion is unavailable', async () => {
    const { host, box, settle, lastToast } = await render();
    host.run.set(run({ waiting: 'permission' }));
    host.refusal.set({ itemId: 'permit', optionId: 'no' });
    await settle();
    host.refusal.set(null);
    host.run.set(run({ state: 'idle' }));
    await settle();
    host.replySeq.set(3);
    for (const change of [{ needsContext: true }, { agent: 'cursor' }, { replySolved: true }, { approvals: 1 },
      { queue: [{ id: 'q', text: 'Already sent', at: run().createdAt, attachments: [] }] }]) {
      host.run.set(run({ state: 'idle', ...change }));
      await settle();
      expect(tab(box)).toBe(false);
    }
    expect(api['suggestReply']).not.toHaveBeenCalled();
    api['suggestReply'].mockRejectedValueOnce(new Error('Unavailable'));
    host.run.set(run({ state: 'idle' }));
    await settle();
    expect(api['suggestReply']).toHaveBeenCalledOnce();
    expect(box.placeholder).toBe('Message Claude Code');
    expect(tab(box)).toBe(false);
    expect(lastToast()).toBeUndefined();
  });

  it.each([
    ['claude-code', 'Claude Code'], ['codex', 'Codex'],
  ])('keeps %s usage controls available when either reading is missing', async (agent, name) => {
    const { el, host, click, settle } = await render(h => {
      h.run.set(run({ agent }));
      h.agent.set(name);
    });
    const context = el.querySelector<HTMLButtonElement>('[aria-controls="tk-reply-context"]')!;
    const plan = el.querySelector<HTMLButtonElement>('[aria-controls="tk-reply-limits"]')!;
    expect(context.classList.contains('gw-composer__context')).toBe(true);
    expect(context.classList.contains('gw-btn--icon')).toBe(false);
    expect(plan.classList.contains('gw-btn--icon')).toBe(true);
    expect(context.querySelector('rect[stroke-dasharray]')).not.toBeNull();
    expect(plan.querySelector('circle[stroke-dasharray]')).toBeNull();
    expect(el.querySelectorAll('#tk-reply-context [role="meter"], #tk-reply-limits [role="meter"]')).toHaveLength(0);
    await click(plan);
    expect(el.querySelector('#tk-reply-limits')?.textContent).toContain(name + " hasn't reported plan limits");
    await click(context);
    expect(el.querySelector('#tk-reply-context')?.textContent).toContain(name + " hasn't reported context usage");

    const reading = item(1, 'usage', { agentGeneration: 0, contextUsed: 0, contextWindow: 50000 });
    const quota = item(2, 'usage', { agentGeneration: 0, windows: [{ label: 'Weekly limit', usedPercent: 88 }] });
    host.usage.set(runUsage([reading], 0, Date.now()));
    await settle();
    expect(context.getAttribute('aria-expanded')).toBe('true');
    expect(context.classList.contains('gw-composer__context')).toBe(true);
    expect(el.querySelector('#tk-reply-context [role="meter"]')?.getAttribute('aria-valuenow')).toBe('0');
    expect(plan.querySelector('circle[stroke-dasharray]')).toBeNull();
    host.usage.set(runUsage([reading, quota], 0, Date.now()));
    await settle();
    expect(plan.querySelector('circle[stroke-dasharray]')?.getAttribute('stroke-dasharray')).toBe('0.88 1');
    host.usage.set(runUsage([reading, quota], 1, Date.now()));
    await settle();
    expect(context.getAttribute('aria-label')).not.toContain('50,000');
    expect(plan.getAttribute('aria-label')).not.toContain('88%');
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it.each([
    ['cursor', 'Cursor'], ['copilot', 'GitHub Copilot'], ['antigravity', 'Antigravity'],
  ])('hides %s usage controls until that agent reports a reading, and shows them again for an agent that reports', async (agent, name) => {
    const { el, host, settle } = await render(h => {
      h.run.set(run({ agent }));
      h.agent.set(name);
    });
    const options = el.querySelector('.gw-composer__options')!;
    const toolbar = options.querySelector('.gw-toolbar')!;
    const contextButton = () => el.querySelector<HTMLButtonElement>('[aria-controls="tk-reply-context"]');
    const limitsButton = () => el.querySelector<HTMLButtonElement>('[aria-controls="tk-reply-limits"]');
    expect(toolbar.getAttribute('aria-label')).toBe('Model');
    expect([...toolbar.children].map(child => child.tagName)).toEqual(['GW-MODEL-PICKER']);
    expect(contextButton()).toBeNull();
    expect(limitsButton()).toBeNull();
    expect(options.querySelectorAll(':scope > .gw-menu-host')).toHaveLength(1);
    expect(options.querySelector('rect[stroke-dasharray], svg[lucideIcon="circle-dashed"]')).toBeNull();

    const reading = item(1, 'usage', { agentGeneration: 0, contextUsed: 0, contextWindow: 50000 });
    const quota = item(2, 'usage', { agentGeneration: 0, windows: [{ label: 'Weekly limit', usedPercent: 88 }] });
    host.usage.set(runUsage([reading], 0, Date.now()));
    await settle();
    expect(contextButton()?.querySelector('[role="meter"], .gw-progress')).not.toBeNull();
    expect(limitsButton()).toBeNull();
    expect(toolbar.querySelector(':scope > .gw-menu-host')).not.toBeNull();
    host.usage.set(runUsage([reading, quota], 0, Date.now()));
    await settle();
    expect(limitsButton()?.querySelector('circle[stroke-dasharray]')?.getAttribute('stroke-dasharray')).toBe('0.88 1');
    expect(options.querySelectorAll(':scope > .gw-menu-host')).toHaveLength(2);

    host.usage.set(null);
    host.run.set(run({ agent: 'claude-code' }));
    host.agent.set('Claude Code');
    await settle();
    expect(contextButton()?.querySelector('rect[stroke-dasharray]')).not.toBeNull();
    expect(limitsButton()?.querySelector('svg[lucideIcon="circle-dashed"]')).not.toBeNull();
    expect(toolbar.getAttribute('aria-label')).toBe('Model and context');

    host.run.set(run({ agent }));
    host.agent.set(name);
    await settle();
    expect(contextButton()).toBeNull();
    expect(limitsButton()).toBeNull();
    expect([...toolbar.children].map(child => child.tagName)).toEqual(['GW-MODEL-PICKER']);
    expect(options.querySelectorAll(':scope > .gw-menu-host')).toHaveLength(1);
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it('opens the model and effort block from the button directly below the message input', async () => {
    const { el } = await render();
    const toolbar = el.querySelector('#tk-reply-text')!.closest('.gw-composer__box')!.nextElementSibling!;
    expect(toolbar.classList).toContain('gw-composer__options');
    const button = toolbar.querySelector<HTMLButtonElement>('#tk-reply-model')!;
    expect(button.classList).toContain('gw-btn--ghost');
    expect(button.textContent).toContain('Default effort');
    button.click();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelector('#tk-reply-model-menu')!.hasAttribute('hidden')).toBe(false);
  });

  it('puts an element picked in the run\'s browser at the end of the message, with the keyboard in it', async () => {
    const { fixture, box, type, settle } = await render();
    const composer = fixture.debugElement.query(By.directive(GwRunComposer)).injector.get(GwRunComposer);
    composer.mention('[button "Save" · ref e12 in browser tab t1 · localhost:5173/settings]');
    await settle();
    expect(box.value).toBe('[button "Save" · ref e12 in browser tab t1 · localhost:5173/settings]');
    await type('Make this red: ');
    composer.mention('[link "Docs" · ref e3 in browser tab t1 · localhost:5173/]');
    await settle();
    expect(box.value).toBe('Make this red: [link "Docs" · ref e3 in browser tab t1 · localhost:5173/]');
    expect(document.activeElement).toBe(box);
  });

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

  it('restores a message, its file and a separate question draft when returning to the task', async () => {
    const first = await render();
    await first.type('Review the attached trace');
    paste(first.box, new File([], 'notes.md'));
    await first.settle();
    first.host.question.set('question_1');
    await first.settle();
    await first.type('Use the short timeout');
    first.fixture.destroy();

    const other = await render(h => {
      h.run.set(run({ id: 'run_2', key: 'OPS-4' }));
      h.question.set('question_1');
    });
    expect(other.box.value).toBe('');
    await other.type('Independent answer');
    other.host.run.set(run());
    await other.settle();
    expect(other.box.value).toBe('Use the short timeout');
    await other.click(other.el.querySelector('button[type="submit"]'));
    expect(api['answer']).toHaveBeenLastCalledWith('run_1', 'question_1', 'Use the short timeout');
    other.host.question.set(null);
    await other.settle();
    expect(other.box.value).toBe('Review the attached trace');
    expect(other.el.querySelector('[aria-label="Remove notes.md"]')).not.toBeNull();
    other.host.run.set(run({ id: 'run_2', key: 'OPS-4' }));
    await other.settle();
    expect(other.box.value).toBe('');
    expect(other.el.querySelector('.gw-composer__added')).toBeNull();
    other.host.question.set('question_1');
    await other.settle();
    expect(other.box.value).toBe('Independent answer');
  });

  it('settles an outstanding send in its original run after navigation and keeps a concurrent draft intact', async () => {
    const first = await render();
    await first.type('For PAY-311 only');
    paste(first.box, new File([], 'notes.md'));
    await first.settle();
    let finish!: (value: { run: ReturnType<typeof run> }) => void;
    api['sendMessage'].mockReturnValueOnce(new Promise(done => finish = done));
    await first.click(first.el.querySelector('button[type="submit"]'));
    first.fixture.destroy();

    const second = await render(h => h.run.set(run({ id: 'run_2', key: 'OPS-4' })));
    await second.type('For OPS-4 only');
    expect(second.el.querySelector('button[type="submit"]')?.getAttribute('aria-busy')).toBeNull();
    second.host.run.set(run());
    await second.settle();
    expect(second.el.querySelector('button[type="submit"]')?.getAttribute('aria-busy')).toBe('true');
    await second.click(second.el.querySelector('button[type="submit"]'));
    expect(api['sendMessage']).toHaveBeenCalledTimes(1);
    second.host.run.set(run({ id: 'run_2', key: 'OPS-4' }));
    await second.settle();
    finish({ run: run() });
    await second.settle();
    expect(second.host.sent).toBe(0);
    expect(second.box.value).toBe('For OPS-4 only');
    await second.click(second.el.querySelector('button[type="submit"]'));
    expect(api['sendMessage'].mock.calls.map(call => call.slice(0, 3))).toEqual([
      ['run_1', 'For PAY-311 only', ['gr_paste']], ['run_2', 'For OPS-4 only', []],
    ]);
    second.host.run.set(run());
    await second.settle();
    expect(second.box.value).toBe('');
    expect(second.el.querySelector('.gw-composer__added')).toBeNull();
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
    // The conversation shows the message: no toast repeats it.
    expect(lastToast()).toBeUndefined();
    expect(host.sent).toBe(1);
    // The grants went once: nothing keeps them.
    expect(box.value).toBe('');
    expect(el.querySelector('.gw-composer__added')).toBeNull();
  });

  it('answers the question that waits, with text only', async () => {
    const { el, box, type, click, lastToast } = await render((h) => h.question.set('it_7'));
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
    expect(lastToast()).toBeUndefined();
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

  it('removes one of two identical screenshots and keeps the remaining one with file grants on retry', async () => {
    const { box, el, type, click, settle } = await render(h => {
      h.run.set(run({ state: 'ready' }));
      h.review.set(true);
    });
    const png = { clipboardPng: 'iVBORw0KGgo=' };
    const image = new File([], 'image.png', { type: 'image/png' });
    const grant = desktop['pasteAgentFiles'] as ReturnType<typeof vi.fn>;
    grant.mockResolvedValueOnce([{ token: 'gr_log', display: 'error.log' }, png, png]);
    paste(box, new File([], 'error.log'), image, image);
    await settle();
    await click(el.querySelector('[aria-label="Add files or a folder to your message"]'));
    await click(el.querySelectorAll('#tk-reply-add .gw-menu__item')[1]);
    const screenshots = () => el.querySelectorAll('[aria-label="Remove Screenshot.png"]');
    expect(screenshots()).toHaveLength(2);
    await click(screenshots()[0]);
    expect(screenshots()).toHaveLength(1);
    expect(el.querySelector<HTMLImageElement>('[aria-label="Preview Screenshot.png"] img')?.src)
      .toBe('data:image/png;base64,' + png.clipboardPng);
    await type('Compare the log and screenshot');
    const send = el.querySelector('button[type="submit"]');
    api['sendMessage'].mockRejectedValueOnce(new Error('Try again'));
    await click(send);
    expect(screenshots()).toHaveLength(1);
    await click(send);
    const request = ['run_1', 'Compare the log and screenshot', ['gr_log', png, 'gr_2'], 0,
      { onlyAfterSwitch: false, resumeIfNeeded: true }];
    expect(api['sendMessage'].mock.calls).toEqual([request, request]);
    expect(screenshots()).toHaveLength(0);
  });

  it('opens a file preview, restores focus to its button, and sends only its grant', async () => {
    const { el, click, type } = await render();
    const file = { token: 'gr_picture', display: 'incident.png', preview: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } };
    (desktop['chooseAgentFiles'] as ReturnType<typeof vi.fn>).mockResolvedValueOnce([file, {
      token: 'gr_notes', display: 'notes.txt',
    }]);
    await click(el.querySelector('[aria-label="Add files or a folder to your message"]'));
    await click(el.querySelector('#tk-reply-add .gw-menu__item'));
    const opener = el.querySelector<HTMLButtonElement>('button[aria-label="Preview incident.png"]')!;
    const thumbnail = opener.querySelector('img')!;
    expect(opener.type).toBe('button');
    expect(opener.getAttribute('aria-haspopup')).toBe('dialog');
    expect(thumbnail.src).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(el.querySelector('[aria-label="Preview notes.txt"]')).toBeNull();
    opener.focus();
    await click(opener);
    const dialog = el.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(dialog.getAttribute('aria-label')).toBe(file.display);
    expect(dialog.querySelector('img')?.src).toBe(thumbnail.src);
    expect(document.activeElement).toBe(dialog.querySelector('[aria-label="Close preview"]'));
    const fit = dialog.querySelector('[aria-label="Fit image to window"]');
    const actual = dialog.querySelector('[aria-label="View image at 100%"]');
    const stage = dialog.querySelector<HTMLElement>('[role="region"]')!;
    expect(fit?.getAttribute('aria-pressed')).toBe('true');
    await click(actual);
    expect(actual?.getAttribute('aria-pressed')).toBe('true');
    expect(stage.tabIndex).toBe(0);
    await click(dialog.querySelector('img'));
    expect(dialog.open).toBe(true);
    await click(fit);
    expect(actual?.getAttribute('aria-pressed')).toBe('false');
    expect(stage.hasAttribute('tabindex')).toBe(false);
    await click(dialog.querySelector('[data-image-stage]'));
    expect(document.activeElement).toBe(opener);
    await click(opener);
    const reopened = el.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(reopened.querySelector('[aria-label="Fit image to window"]')?.getAttribute('aria-pressed')).toBe('true');
    await click(reopened.querySelector('[aria-label="Close preview"]'));
    expect(document.activeElement).toBe(opener);
    expect(el.querySelector('dialog')).toBeNull();
    await type('Read the notes and image');
    await click(el.querySelector('button[type="submit"]'));
    expect(api['sendMessage'].mock.calls[0][2]).toEqual(['gr_picture', 'gr_notes']);
  });

  it('keeps granted files usable when repeated picks reach the draft preview byte limit', async () => {
    const { el, click } = await render();
    const fiveMiB = 5 * 1024 * 1024;
    const preview = { mimeType: 'image/png', data: 'A'.repeat(Math.ceil(fiveMiB / 3) * 4 - 1) + '=' };
    const picker = desktop['chooseAgentFiles'] as ReturnType<typeof vi.fn>;
    picker.mockResolvedValueOnce(Array.from({ length: 5 }, (_, i) => ({ token: 'gr_' + i, display: i + '.png', preview })))
      .mockResolvedValueOnce([{ token: 'gr_extra', display: 'more.png', preview }]);
    const choose = async () => {
      await click(el.querySelector('[aria-label="Add files or a folder to your message"]'));
      await click(el.querySelector('#tk-reply-add .gw-menu__item'));
    };
    await choose();
    await choose();
    expect(el.querySelectorAll('gw-attachment-image')).toHaveLength(5);
    expect(el.querySelector('[aria-label="Remove more.png"]')).not.toBeNull();
    expect(el.querySelector('[aria-label="Preview more.png"]')).toBeNull();
  });

  it('keeps failed previews as removable files and dismisses an open preview when the recipient changes', async () => {
    const { box, el, host, click, settle } = await render();
    const grant = desktop['pasteAgentFiles'] as ReturnType<typeof vi.fn>;
    grant.mockResolvedValueOnce([
      { token: 'gr_invalid', display: 'unsafe.svg', preview: { mimeType: 'image/svg+xml', data: 'AAAA' } },
      { token: 'gr_failed', display: 'invalid.png', preview: { mimeType: 'image/png', data: 'AAAA' } },
      { clipboardPng: 'iVBORw0KGgo=' },
    ]);
    paste(box, new File([], 'unsafe.svg'), new File([], 'invalid.png'), new File([], 'image.png'));
    await settle();
    expect(el.querySelector('[aria-label="Preview unsafe.svg"]')).toBeNull();
    expect(el.querySelector('[aria-label="Remove unsafe.svg"]')).not.toBeNull();
    el.querySelector('[aria-label="Preview invalid.png"] img')!.dispatchEvent(new Event('error'));
    await settle();
    expect(el.querySelector('[aria-label="Preview invalid.png"]')).toBeNull();
    await click(el.querySelector('[aria-label="Remove invalid.png"]'));
    expect(el.querySelector('[aria-label="Remove invalid.png"]')).toBeNull();
    const screenshot = el.querySelector<HTMLButtonElement>('[aria-label="Preview Screenshot.png"]')!;
    await click(screenshot);
    const dialog = el.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(TestBed.inject(DialogStack).top()).toBe(dialog);
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
    await settle();
    expect(el.querySelector('dialog')).toBeNull();
    expect(document.activeElement).toBe(screenshot);
    await click(screenshot);
    host.run.set(run({ agent: 'codex', agentGeneration: 1 }));
    await settle();
    expect(el.querySelector('dialog,img')).toBeNull();
    expect(TestBed.inject(DialogStack).top()).toBeNull();
  });

  it('limits the number of images including outstanding pastes', async () => {
    const { box, el, settle, lastToast } = await render();
    const grant = desktop['pasteAgentFiles'] as ReturnType<typeof vi.fn>;
    const image = new File([], 'image.png', { type: 'image/png' });
    const images = Array<File>(10).fill(image);
    grant.mockResolvedValueOnce(images.map(() => ({ clipboardPng: 'iVBORw0KGgo=' })));
    paste(box, ...images);
    paste(box, image);
    await settle();
    expect(grant).toHaveBeenCalledTimes(1);
    expect(lastToast()?.body).toContain('at most 10 files');
    expect(el.querySelectorAll('[aria-label="Remove Screenshot.png"]')).toHaveLength(10);
  });

  it('releases the screenshot byte budget when a screenshot is removed', async () => {
    const { box, el, click, settle, lastToast } = await render();
    const image = new File([], 'image.png', { type: 'image/png' });
    const fiveMiB = 5 * 1024 * 1024;
    const png = { clipboardPng: 'A'.repeat(Math.ceil(fiveMiB / 3) * 4 - 1) + '=' };
    const grant = desktop['pasteAgentFiles'] as ReturnType<typeof vi.fn>;
    grant.mockResolvedValueOnce(Array(5).fill(png)).mockResolvedValue([{ clipboardPng: 'iVBORw0KGgo=' }]);
    paste(box, ...Array<File>(5).fill(image));
    await settle();
    const screenshots = () => el.querySelectorAll('[aria-label="Remove Screenshot.png"]');
    expect(screenshots()).toHaveLength(5);
    paste(box, image);
    await settle();
    expect(screenshots()).toHaveLength(5);
    expect(lastToast()?.body).toContain('at most 25 MiB');
    await click(screenshots()[0]);
    paste(box, image);
    await settle();
    expect(screenshots()).toHaveLength(5);
  });

  it('discards screenshots and grants from the previous agent and reports a failed paste in the current draft', async () => {
    const { el, box, host, type, settle, lastToast } = await render();
    let resolve!: (files: PastedAgentFile[]) => void;
    const grant = desktop['pasteAgentFiles'] as ReturnType<typeof vi.fn>;
    grant.mockReturnValueOnce(new Promise<PastedAgentFile[]>(done => resolve = done))
      .mockRejectedValueOnce(new Error('The pasted file is unavailable.'));
    const file = new File([], 'notes.md');
    paste(box, file);
    host.run.set(run({ agent: 'codex', agentGeneration: 1 }));
    await settle();
    await type('New draft');
    expect(el.querySelector('button[type="submit"]')?.getAttribute('aria-disabled')).toBeNull();
    resolve([{ token: 'gr_old', display: 'notes.md' }, { clipboardPng: 'iVBORw0KGgo=' }]);
    paste(box, file);
    await settle();
    expect(el.querySelector('.gw-composer__added')).toBeNull();
    expect(box.value).toBe('New draft');
    expect(lastToast()).toMatchObject({ tone: 'danger', body: 'The pasted file is unavailable.' });
  });

  it('while a request waits, refuses it with your note on what to do instead', async () => {
    const { el, box, type, click, host, settle, lastToast } = await render((h) =>
      h.refusal.set({ itemId: 'it_8', optionId: 'deny' }),
    );
    expect(el.querySelector('form')!.getAttribute('aria-label')).toBe(
      'Tell Claude Code what to do instead',
    );
    expect(el.querySelector('[aria-label^="Add files"]')).toBeNull();
    expect(box.maxLength).toBe(10000);
    await type('Run the unit tests only');
    await click(el.querySelector('button[type="submit"]'));
    expect(api['decide']).toHaveBeenCalledWith('run_1', 'it_8', 'deny', 'Run the unit tests only');
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(lastToast()).toBeUndefined();


  });

  it('in a review asks for changes on the window’s edge and keeps the text when sending fails', async () => {
    api['sendMessage'].mockRejectedValueOnce(
      new ApiError('conflict', 409, {
        title: 'Changed outside GateRook',
        detail: 'This run was changed outside GateRook.',
      }),
    );
    const { el, box, type, click, lastToast } = await render((h) => h.review.set(true));
    const form = el.querySelector('form')!;
    expect(form.classList).toContain('gw-composer--sticky');
    expect(form.getAttribute('aria-label')).toBe('Ask Claude Code for changes');
    await type('Also log the retries');
    await click(el.querySelector('button[type="submit"]'));
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'Changed outside GateRook' });
    expect(box.value).toBe('Also log the retries');
    await click(el.querySelector('button[type="submit"]'));
    expect(api['sendMessage']).toHaveBeenCalledTimes(2);
    expect(box.value).toBe('');
    expect(TestBed.inject(ToastService).toasts().map(t => t.title)).toEqual(['Changed outside GateRook']);
  });

  it('applies the attachment limit to the message and keeps its draft while replying to the agent', async () => {
    (desktop['chooseAgentFiles'] as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      Array.from({ length: 10 }, (_, i) => ({ token: `gr_${i + 10}`, display: `log-${i}.txt` })),
    );
    const { el, box, type, click, host, settle } = await render();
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

    host.run.update((r) => ({ ...r, version: r.version + 1 }));
    host.refusal.set({ itemId: 'p', optionId: 'deny' });
    await settle();
    expect(box.value).toBe('');
    expect(el.querySelector('.gw-composer__added')).toBeNull();
    expect(el.querySelector('#tk-reply-limit')).toBeNull();
    await type('Leave the files alone');
    host.question.set('q');
    await settle();
    expect(box.value).toBe('');
    await type('Unit tests');
    await click(send);
    expect(api['answer']).toHaveBeenCalledWith('run_1', 'q', 'Unit tests');
    host.question.set(null);
    await settle();
    expect(box.value).toBe('Leave the files alone');
    await click(send);
    expect(api['decide']).toHaveBeenCalledWith('run_1', 'p', 'deny', 'Leave the files alone');
    host.refusal.set(null);
    await settle();
    expect(box.value).toBe('See the logs');
    expect(el.querySelectorAll('.gw-composer__added .gw-tag')).toHaveLength(11);
    expect(send.getAttribute('aria-disabled')).toBe('true');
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

  it.each(['ready', 'stopped', 'interrupted', 'failed'] as const)(
    'offers the current account’s model and effort for a %s run without changing its permissions', async state => {
      const { el, host, settle } = await render(h => h.run.set(run({ state, agent: 'codex', accountId: 'ac_codex', model: null })));
      expect(api['accountModels']).toHaveBeenCalledWith('ac_codex', false);
      expect(el.querySelector('#tk-reply-model')?.textContent).toContain('Default model');
      expect(el.querySelector('#tk-reply-model')?.textContent).toContain('Default effort');
      expect(el.querySelector('[aria-controls="tk-reply-mode"]')).toBeNull();
      expect(api['configureRun']).not.toHaveBeenCalled();
      host.run.set(run({ state: 'discarded' }));
      await settle();
      expect(el.querySelector('#tk-reply-model')).toBeNull();
      expect(el.querySelector('[aria-controls="tk-reply-model-effort"]')).toBeNull();
    },
  );

  it('waits for every pick before resuming once, even if a run refresh arrives between them', async () => {
    const ready = run({ state: 'ready', agentGeneration: 2 });
    const { el, host, box, click, type, settle } = await render(h => h.run.set(ready));
    let saveModel!: () => void, saveEffort!: () => void;
    const withModel = { ...ready, model: 'account-model', effort: 'high', version: ready.version + 1 };
    api['configureRun'].mockReturnValueOnce(new Promise(resolve => { saveModel = () => resolve(withModel); }))
      .mockReturnValueOnce(new Promise(resolve => {
        saveEffort = () => resolve({ ...withModel, effort: 'max', version: withModel.version + 1 });
      }));
    await type('Check the retries');
    await click(el.querySelector('#tk-reply-model'));
    await click(el.querySelector('#tk-reply-model-menu .other-models'));
    await click(el.querySelector('#tk-reply-model-options [data-value="account-model"]'));
    await click(el.querySelector('#tk-reply-model-effort [data-value="high"]'));
    await click(el.querySelector('#tk-reply-model'));
    await click(el.querySelector('#tk-reply-model-options [data-value="account-model"]'));
    await click(el.querySelector('#tk-reply-model-effort [data-value="max"]'));
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settle();
    expect(api['sendMessage']).not.toHaveBeenCalled();
    saveModel();
    host.run.set(withModel);
    await settle();
    expect(api['configureRun'].mock.calls).toEqual([
      ['run_1', { model: 'account-model', effort: 'high' }, 2], ['run_1', { effort: 'max' }, 2],
    ]);
    expect(el.querySelector('#tk-reply-model')?.textContent).toContain('Max');
    expect(api['sendMessage']).not.toHaveBeenCalled();
    saveEffort();
    await settle();
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith('run_1', 'Check the retries', [], 2,
      { onlyAfterSwitch: false, resumeIfNeeded: true });
    expect(box.value).toBe('');
  });

  it('retains the draft when a pick is refused and does not send a delayed reply after changing recipients', async () => {
    const ready = run({ state: 'ready' });
    const { el, host, box, click, type, settle } = await render(h => h.run.set(ready));
    let refuse!: () => void;
    api['configureRun'].mockReturnValueOnce(new Promise((_resolve, reject) => {
      refuse = () => reject(new Error('Effort unavailable'));
    }));
    const pick = async () => {
      await click(el.querySelector('#tk-reply-model'));
      await click(el.querySelector('#tk-reply-model-options [aria-selected="true"]'));
      await click(el.querySelector('#tk-reply-model-effort [data-value="high"]'));
    };
    const enter = () => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await type('Check the retries');
    await pick();
    enter();
    refuse();
    await settle();
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(box.value).toBe('Check the retries');
    expect(el.querySelector('#tk-reply-model')?.textContent).toContain('Default');

    let accept!: () => void;
    api['configureRun'].mockReturnValueOnce(new Promise(resolve => {
      accept = () => resolve({ ...ready, effort: 'high', version: ready.version + 1 });
    }));
    await pick();
    enter();
    host.run.set(run({ id: 'run_2', accountId: 'ac_cc_1' }));
    await settle();
    await type('Separate draft');
    accept();
    await settle();
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(box.value).toBe('Separate draft');
    expect(el.querySelector('#tk-reply-model')?.textContent).toContain('Default');
    host.run.set(ready);
    await settle();
    expect(box.value).toBe('Check the retries');
    expect(el.querySelector('#tk-reply-model')?.textContent).toContain('High');
    enter();
    await settle();
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith('run_1', 'Check the retries', [], 0,
      { onlyAfterSwitch: false, resumeIfNeeded: true });
  });

  it('toggles the native Ultra setting both ways without replacing ordinary effort', async () => {
    api['accountModels'].mockResolvedValue({ models: [{ id: 'opus', label: 'Opus', supportsUltra: true }],
      defaultModel: 'opus', ultraMode: false, message: null });
    const { el, click } = await render(h => h.run.set(run({ model: 'opus', effort: 'high', ultraMode: true })));
    await click(el.querySelector('#tk-reply-model'));
    await click(el.querySelector('#tk-reply-model-options [data-value="opus"]'));
    const toggle = el.querySelector<HTMLInputElement>('#tk-reply-model-effort [role="switch"]')!;
    expect(toggle.checked).toBe(true);
    await click(toggle);
    expect(api['configureRun']).toHaveBeenLastCalledWith('run_1', { ultraMode: false }, 0);
    expect(toggle.checked).toBe(false);
    await click(toggle);
    expect(api['configureRun']).toHaveBeenLastCalledWith('run_1', { ultraMode: true }, 0);
    expect(toggle.checked).toBe(true);
    api['configureRun'].mockRejectedValueOnce(new Error('The provider refused the change'));
    await click(toggle);
    expect(toggle.checked).toBe(true);
    expect(el.querySelector('#tk-reply-model-effort [aria-selected="true"]')?.textContent).toContain('High');
  });

  it.each(['claude-code', 'codex'])('changes native Fast mode independently of Ultra in %s', async agent => {
    api['accountModels'].mockResolvedValue({ models: [{ id: 'native', label: 'Native', supportsUltra: true, supportsFast: true }],
      defaultModel: 'native', ultraMode: true, fastMode: false, message: null });
    const { el, click } = await render(h => h.run.set(run({ agent, model: 'native' })));
    await click(el.querySelector('#tk-reply-model'));
    const fast = el.querySelector<HTMLInputElement>('#tk-reply-model-menu .picker-main [role="switch"]')!;
    expect(el.querySelector('#tk-reply-model-menu.open')).toBeNull();
    expect(fast.checked).toBe(false);
    await click(fast);
    expect(api['configureRun']).toHaveBeenLastCalledWith('run_1', { fastMode: true }, 0);
    expect(fast.checked).toBe(true);
    await click(fast);
    expect(api['configureRun']).toHaveBeenLastCalledWith('run_1', { fastMode: false }, 0);
    await click(el.querySelector('#tk-reply-model-options [data-value="native"]'));
    const switches = el.querySelectorAll<HTMLInputElement>('#tk-reply-model-effort [role="switch"]');
    expect(switches).toHaveLength(1);
    expect(switches[0].checked).toBe(true);
  });

  it('turns Ultra off in the model change when the next Codex model does not support it', async () => {
    api['accountModels'].mockResolvedValue({ models: [
      { id: 'first', label: 'First', favorite: true, supportsUltra: true, supportsFast: true },
      { id: 'second', label: 'Second', favorite: true, supportsUltra: false, supportsFast: false },
    ], defaultModel: 'first', ultraMode: false, message: null });
    const { el, click } = await render(h => h.run.set(run({ agent: 'codex', model: 'first', ultraMode: true, fastMode: true })));
    await click(el.querySelector('#tk-reply-model'));
    await click(el.querySelector('#tk-reply-model-menu .other-models'));
    await click(el.querySelector('#tk-reply-model-options [data-value="second"]'));
    await click(el.querySelector('#tk-reply-model-effort [data-value=""]'));
    expect(api['configureRun']).toHaveBeenLastCalledWith('run_1', { model: 'second', ultraMode: false, fastMode: false }, 0);
    await click(el.querySelector('#tk-reply-model'));
    await click(el.querySelector('#tk-reply-model-options [data-value="second"]'));
    const switches = [...el.querySelectorAll<HTMLInputElement>('#tk-reply-model-menu [role="switch"]')];
    expect(switches.map(control => [control.checked, control.disabled])).toEqual([[false, true], [false, true]]);
  });

  it('changes the run’s model, effort and mode at once, and puts a refused one back', async () => {
    const { el, click, host } = await render();
    await click(el.querySelector('#tk-reply-model'));
    await click(el.querySelector('#tk-reply-model-menu .other-models'));
    await click(el.querySelector('#tk-reply-model-options [data-value="account-model"]'));
    expect(api['configureRun']).not.toHaveBeenCalled();
    await click(el.querySelector('#tk-reply-model-effort [data-value="max"]'));
    expect(api['configureRun']).toHaveBeenCalledExactlyOnceWith('run_1', { model: 'account-model', effort: 'max' }, 0);
    expect(el.querySelector('#tk-reply-model')!.textContent).toContain('My model');
    expect(TestBed.inject(AgentModelsStore).savedEfforts('ac_cc_2')).toEqual({ 'account-model': 'max' });
    api['configureRun'].mockRejectedValueOnce(
      new ApiError('unprocessable', 422, {
        title: 'Mode not changed',
        detail: 'The agent refused.',
      }),
    );
    await click(el.querySelector('[aria-controls="tk-reply-mode"]'));
    await click(el.querySelector('#tk-reply-mode [data-value="bypass"]'));
    expect(host.confirm).toHaveBeenCalledTimes(1);
    expect(api['configureRun']).toHaveBeenLastCalledWith('run_1', { mode: 'bypass' }, 0);
    expect(el.querySelector('#tk-reply-mode [aria-selected="true"]')!.textContent).toContain(
      'Edit in its worktree',
    );
    expect(
      el.querySelector('[aria-controls="tk-reply-mode"] [data-gw-menu-value]')!.textContent,
    ).toBe('Edit in its worktree');
    expect(el.querySelector('#tk-reply-model .settings')!.textContent).toBe(' · Max');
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
    const pickLatest = async () => {
      await click(el.querySelector('#tk-reply-model-options [data-value="claude-opus-4-9"]'));
      await click(el.querySelector('#tk-reply-model-effort [data-value=""]'));
    };
    expect(trigger.textContent).toContain('Opus 4.6');
    await click(trigger);
    expect(el.querySelector('#tk-reply-model-menu [data-value="claude-opus-4-6"]')?.getAttribute('aria-selected')).toBe('true');
    api['configureRun'].mockRejectedValueOnce(new Error('Model unavailable'));
    await pickLatest();
    expect(trigger.textContent).toContain('Opus 4.6');
    await click(trigger);
    await pickLatest();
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
    expect(document.activeElement).toBe(el.querySelector('#tk-reply-model-effort [data-value=""]'));
    await click(document.activeElement);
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

  it('reuses cached models without a loading spinner or repeat request when switching runs', async () => {
    api['accountModels'].mockImplementation((id: string) =>
      Promise.resolve({ models: [{ id: `m-${id}`, label: `Model ${id}` }], message: null }),
    );
    const { el, host, settle } = await render((h) =>
      h.run.set(run({ id: 'run_1', agent: 'cursor', accountId: 'ac_cursor' })),
    );
    expect(api['accountModels']).toHaveBeenCalledTimes(1);

    host.run.set(run({ id: 'run_2', agent: 'codex', accountId: 'ac_codex' }));
    await settle();
    expect(api['accountModels']).toHaveBeenCalledTimes(2);

    host.run.set(run({ id: 'run_3', agent: 'cursor', accountId: 'ac_cursor' }));
    TestBed.tick();
    expect(el.querySelector('#tk-reply-model .gw-spinner')).toBeNull();
    await settle();
    expect(api['accountModels']).toHaveBeenCalledTimes(2);
  });

  it('keeps the reply model when Codex is temporarily busy and throttles repeated menu opens', async () => {
    const current = { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' };
    const message = 'Other model lists are loading. Try again in a moment.';
    api['accountModels']
      .mockResolvedValueOnce({ models: [current], loadedAt: new Date(Date.now() - 120_000).toISOString(), message: null })
      .mockResolvedValueOnce({ models: [], message });
    const { el, click } = await render(host => host.run.set(run({
      state: 'working', agent: 'codex', accountId: 'ac_codex', model: current.id,
    })));
    const trigger = el.querySelector<HTMLButtonElement>('#tk-reply-model')!;
    await click(trigger);
    expect(api['accountModels'].mock.calls).toEqual([['ac_codex', false], ['ac_codex', true]]);
    expect(el.querySelector('#tk-reply-model-menu [role="status"]')?.textContent).toContain('Showing the last loaded models. ' + message);
    expect(el.querySelector('#tk-reply-model-menu [aria-selected="true"]')?.textContent).toContain(current.label);
    expect(trigger.textContent).toContain(current.label);
    await click(trigger);
    await click(trigger);
    expect(api['accountModels']).toHaveBeenCalledTimes(2);
    expect(api['configureRun']).not.toHaveBeenCalled();
  });

  it('keeps a chosen model without a loading indicator while the catalog loads and after a refresh fails', async () => {
    let finish!: (list: { models: { id: string; label: string }[]; message: null }) => void;
    api['accountModels']
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('The CLI is busy'));
    const fixture = TestBed.createComponent(Host);
    fixture.componentInstance.run.set(run({ state: 'working', model: 'opus' }));
    document.body.appendChild(fixture.nativeElement);
    TestBed.tick();
    const el = fixture.nativeElement as HTMLElement;
    const trigger = el.querySelector<HTMLButtonElement>('#tk-reply-model')!;
    expect(trigger.textContent).toContain('opus');
    expect(trigger.querySelector('.gw-spinner')).toBeNull();
    expect(trigger.getAttribute('aria-busy')).toBeNull();
    trigger.click();
    TestBed.tick();
    expect(el.querySelector('#tk-reply-model-menu [role="status"]')?.textContent).toContain('Loading models');

    const store = TestBed.inject(AgentModelsStore);
    const pending = store.ensure('ac_cc_2');
    finish({ models: [{ id: 'opus', label: 'Opus' }], message: null });
    await pending;
    TestBed.tick();
    expect(trigger.querySelector('.gw-spinner')).toBeNull();
    expect(trigger.textContent).toContain('Opus');

    await store.ensure('ac_cc_2', { force: true });
    TestBed.tick();
    expect(trigger.querySelector('.gw-spinner')).toBeNull();
    expect(trigger.textContent).toContain('Opus');
    expect(el.querySelector('#tk-reply-model-menu')?.textContent).toContain('Opus');
  });

  it('keeps a single send button beside the draft during a turn', async () => {
    const { el, box, type, click } = await render(h => {
      h.run.set(run({ agent: 'codex', takesInput: true }));
      h.agent.set('Codex');
    });
    const submit = el.querySelector('button[type="submit"]')!;
    expect(box.parentElement!.lastElementChild).toBe(submit);
    expect(submit.querySelector('svg[lucideIcon="corner-down-left"]')).not.toBeNull();
    expect(el.querySelector('button[aria-label="More send options"]')).toBeNull();
    expect(submit.getAttribute('title')).toBe('Codex reads it at its next step');
    await type('Use the helper');
    await click(submit);
    expect(api['sendMessage']).toHaveBeenLastCalledWith('run_1', 'Use the helper', [], 0,
      { onlyAfterSwitch: false, resumeIfNeeded: false });
  });

  it('keeps a message for after the turn in progress on Command+Enter or Control+Enter', async () => {
    const { box, type, settle } = await render((h) => h.run.set(run({ takesInput: true })));
    await type('Then update the changelog');
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true }));
    await settle();
    expect(api['sendMessage']).toHaveBeenLastCalledWith('run_1', 'Then update the changelog', [], 0,
      { onlyAfterSwitch: false, resumeIfNeeded: false, later: true });

    await type('Also the docs');
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }));
    await settle();
    expect(api['sendMessage']).toHaveBeenLastCalledWith('run_1', 'Also the docs', [], 0,
      { onlyAfterSwitch: false, resumeIfNeeded: false, later: true });

    await type('Use the helper');
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settle();
    expect(api['sendMessage']).toHaveBeenLastCalledWith('run_1', 'Use the helper', [], 0,
      { onlyAfterSwitch: false, resumeIfNeeded: false });
  });

  it('sends at once on ⌘ Enter when no turn is in progress', async () => {
    const { el, box, type, settle } = await render((h) => h.run.set(run({ state: 'idle' })));
    expect(el.querySelector('button[aria-label="More send options"]')).toBeNull();
    expect(el.querySelector('button[type="submit"]')!.getAttribute('title')).toBeNull();
    await type('Go on');
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }));
    await settle();
    expect(api['sendMessage']).toHaveBeenCalledWith('run_1', 'Go on', [], 0, { onlyAfterSwitch: false, resumeIfNeeded: false });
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
