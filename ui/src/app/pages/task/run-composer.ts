import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, QueuedMessage, Run, RunMode } from '../../core/api/development.api';
import { DesktopBridge, GrantedPath, desktopErrorText } from '../../core/desktop/desktop-bridge';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { accountModels } from './account-models';
import { GwModelPicker } from './model-picker';
import { EFFORTS, MODES, active, effortLabel, modeLabel, resumable } from './task.data';

/** A file or a folder added to the next message: its grant goes with it once, its display shows here. */
interface Added extends GrantedPath {
  readonly folder: boolean;
}

/**
 * The message box of a run (kit task.html, `gw-composer`): the answer to the agent's question when one waits, else
 * the next message, with pasted files or files and folders chosen in the desktop's dialogs. Only their grants go to
 * the core, once. A message sent while the agent works waits for its turn to end: above the box, each waiting message has
 * Send now, which interrupts the turn for it, and Remove. Under the box the model, effort and mode, which change the
 * run at once. Enter sends, Shift+Enter starts a new line. In a review it asks for changes and doesn't stick to the
 * window's edge.
 */
@Component({
  selector: 'form[gwRunComposer]',
  imports: [GwIcon, GwMenu, GwMenuTrigger, GwModelPicker],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'gw-composer',
    id: 'tk-reply',
    method: 'dialog',
    '[class.gw-composer--sticky]': '!review()',
    '[attr.aria-label]': 'label()',
    '(submit)': 'submit($event)',
  },
  templateUrl: './run-composer.html',
  styles: `
    .queue { gap: var(--gw-space-1); padding: var(--gw-space-2) var(--gw-space-3); }
    .queue__list { display: flex; flex-direction: column; gap: var(--gw-space-1); margin: 0; padding: 0; list-style: none; }
    .queue__row { display: flex; align-items: center; gap: var(--gw-space-2); min-width: 0; }
    .queue__row > .gw-truncate { flex: 1 1 auto; }
    .continue-row { display: grid; grid-template-columns: auto minmax(0, 1fr); }
    .continue-row textarea { grid-column: 2; }
    .continue-row button[type=submit] { grid-column: 1 / -1; justify-self: end; }
  `,
})
export class GwRunComposer {
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  private readonly host: HTMLElement = inject(ElementRef<HTMLElement>).nativeElement;
  private readonly cdr = inject(ChangeDetectorRef);
  protected readonly desktop = inject(DesktopBridge);

  readonly run = input.required<Run>();
  /** The agent's name: Claude Code, Codex. */
  readonly agent = input.required<string>();
  /** The run's turn ended: the message asks for changes. */
  readonly review = input(false);
  /** The question that waits for an answer: the text answers it. */
  readonly question = input<string | null>(null);
  /** Asks the person before Bypass permissions; true once they confirmed. Without it nothing is bypassed. */
  readonly confirmBypass = input<() => Promise<boolean>>(() => Promise.resolve(false));
  readonly sent = output<void>();
  readonly refreshRun = output<void>();

  private readonly recipient = computed(() => `${this.run().id}/${this.run().agentGeneration ?? 0}`);
  protected readonly text = linkedSignal({ source: this.recipient, computation: () => '' });
  protected readonly added = linkedSignal({ source: this.recipient, computation: (): readonly Added[] => [] });
  private readonly pendingPastes = linkedSignal({
    source: () => [this.recipient(), this.question()],
    computation: (): readonly Promise<readonly GrantedPath[]>[] => [],
  });
  private readonly sending = signal(false);
  protected readonly busy = computed(() => this.sending() || this.pendingPastes().length > 0);
  /** The messages that wait for the agent: the core's answer shows before the run's next read does. */
  protected readonly queue = linkedSignal<readonly QueuedMessage[]>(() => this.run().queue ?? []);
  /** The waiting message being sent now or removed: the buttons wait. */
  protected readonly acting = signal<string | null>(null);
  protected readonly model = linkedSignal(() => this.run().model ?? '');
  protected readonly effort = linkedSignal(() => this.run().effort ?? '');
  protected readonly mode = linkedSignal<string>(() => this.run().mode);

  protected readonly modes = MODES;
  protected readonly efforts = EFFORTS;
  protected readonly canConfigure = computed(() => active(this.run()));
  protected readonly catalog = accountModels(() => this.canConfigure() ? this.run().accountId : undefined);
  private readonly modelChanges = linkedSignal({
    source: this.recipient,
    computation: (): { id: string; version: number }[] => [],
  });
  protected readonly recentModelIds = computed(() => [
    ...new Set([...this.modelChanges().map(m => m.id), ...this.catalog.recentIds()]),
  ].slice(0, 3));
  protected readonly effortLabel = effortLabel;
  protected readonly modeLabel = modeLabel;

  protected readonly noun = computed(() => (this.question() ? 'answer' : 'message'));
  protected readonly label = computed(() =>
    this.question()
      ? `Answer ${this.agent()}`
      : this.review()
        ? `Ask ${this.agent()} for changes`
        : `Message ${this.agent()}`,
  );
  protected readonly fieldLabel = computed(() =>
    this.question()
      ? `Your answer to ${this.agent()}`
      : this.review()
        ? `Ask ${this.agent()} for changes`
        : `Message to ${this.agent()}`,
  );
  /** "2 messages wait for Claude Code to finish its turn"; after a turn that didn't end on its own, what to do. */
  protected readonly queueNote = computed(() => {
    const n = this.queue().length;
    const wait = n === 1 ? '1 message waits' : `${n} messages wait`;
    return this.review()
      ? `${wait}: the last turn didn’t end on its own. Send one now, or they go after ${this.agent()}’s next turn.`
      : `${wait} for ${this.agent()} to finish its turn`;
  });
  /** Why Send now is unavailable, or null. */
  protected readonly sendNowWhy = computed(() =>
    this.run().state === 'starting' ? `Nothing to interrupt yet: ${this.agent()} is starting.` : null,
  );
  /** Answers carry text only; files and folders go with a message. */
  protected readonly canAdd = computed(
    () =>
      !this.question() &&
      (this.desktop.agentFilesPickerAvailable || this.desktop.agentFolderPickerAvailable),
  );
  /** The core takes at most 10 files and folders with a message. */
  protected readonly tooMany = computed(() => this.added().length > 10);
  private readonly needsContinuation = linkedSignal(() => this.run().needsContext === true);
  protected readonly offerContinuation = computed(() =>
    this.needsContinuation() && this.run().state === 'idle' && !this.run().waiting && !this.question()
      && !this.queue().length && !this.text().trim(),
  );
  protected readonly blocked = computed(
    () => (!this.text().trim() && !this.offerContinuation()) || this.busy() || this.tooMany(),
  );

  /** Puts the keyboard in the text: Ask for changes, a link to `#tk-reply`. */
  focus(): void {
    this.host.querySelector<HTMLTextAreaElement>('#tk-reply-text')?.focus();
  }

  /** A review suggestion is an editable message. Keep anything the person has already drafted. */
  addSuggestion(prompt: string): void {
    if (!this.review() || this.sending()) return;
    this.text.update(draft => {
      if (!draft.trim()) return prompt;
      if (draft === prompt || draft.endsWith('\n\n' + prompt)) return draft;
      return draft + '\n\n' + prompt;
    });
    this.focus();
  }

  focusAfterSwitch(): void {
    if (this.offerContinuation()) {
      this.host.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
    } else {
      this.focus();
    }
  }

  protected key(e: KeyboardEvent): void {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    void this.submit(e);
  }

  protected async paste(event: ClipboardEvent): Promise<void> {
    if (this.question() || !event.clipboardData?.files.length) return;
    event.preventDefault();
    const request = this.desktop.pasteAgentFiles();
    this.pendingPastes.update(pending => [...pending, request]);
    try {
      const grants = await request;
      if (this.pendingPastes().includes(request)) this.add(grants.map(file => ({ ...file, folder: false })));
    } catch (err) {
      if (this.pendingPastes().includes(request)) {
        this.toasts.show({
          tone: 'danger',
          title: 'The files weren’t added',
          body: desktopErrorText(err, 'Paste the files again or choose them with the add button.'),
        });
      }
    } finally {
      this.pendingPastes.update(pending => pending.filter(other => other !== request));
    }
  }

  protected async submit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.blocked()) return;
    const draft = this.text().trim();
    const continuing = this.offerContinuation();
    this.sending.set(true);
    const run = this.run();
    const recipient = this.recipient();
    const question = this.question();
    const added = this.added();
    try {
      if (question) {
        await this.api.answer(run.id, question, draft);
        if (this.recipient() !== recipient) return;
        this.toasts.show({
          title: 'Answer sent',
          body: `${this.agent()} goes on with your answer.`,
        });
      } else {
        const grants = added.map((a) => a.token);
        const generation = run.agentGeneration ?? 0;
        const sent = await this.api.sendMessage(
          run.id, continuing ? `Continue working on ${run.key} from the current worktree.` : draft, grants, generation,
          { onlyAfterSwitch: continuing, resumeIfNeeded: resumable(run) },
        );
        if (this.recipient() !== recipient) return;
        if (this.run() === run) {
          this.needsContinuation.set(sent.run.state === 'idle' && sent.run.needsContext === true);
        }
        this.queue.set(sent.run.queue ?? []);
        this.toasts.show(
          sent.queued
            ? {
                title: 'Message queued',
                body: resumable(run)
                  ? `${this.agent()} is continuing ${run.key} with your message.`
                  : `${this.agent()} gets it when its turn ends. Send now interrupts the turn.`,
              }
            : {
                title: 'Message sent',
                body: this.review()
                  ? `${this.agent()} continues ${run.key} with your message. The task is back in Work.`
                  : `${this.agent()} goes on with your message.`,
              },
        );
      }
      // The grants were sent once: nothing keeps them. What was typed or added meanwhile stays for the next one.
      if (this.text().trim() === draft) this.text.set('');
      this.added.update((now) => now.filter((a) => !added.includes(a)));
      this.sent.emit();
    } catch (err) {
      const p = problem(err, question ? 'The answer wasn’t sent' : 'The message wasn’t sent');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
      if (continuing && err instanceof ApiError && err.status === 409) this.refreshRun.emit();
    } finally {
      this.sending.set(false);
    }
  }

  /** Send now: the turn in progress is interrupted and the message starts the next one. */
  protected sendNow(m: QueuedMessage): Promise<void> {
    return this.act(m, (runId) => this.api.sendQueuedNow(runId, m.id), 'The message wasn’t sent');
  }

  /** Remove: the message is never sent. */
  protected unqueue(m: QueuedMessage): Promise<void> {
    return this.act(m, (runId) => this.api.removeQueued(runId, m.id), 'The message wasn’t removed');
  }

  private async act(
    m: QueuedMessage,
    call: (runId: string) => Promise<Run>,
    failed: string,
  ): Promise<void> {
    if (this.acting()) return;
    const runId = this.run().id;
    const recipient = this.recipient();
    this.acting.set(m.id);
    try {
      const run = await call(runId);
      if (this.recipient() === recipient) this.queue.set(run.queue ?? []);
    } catch (e) {
      const p = problem(e, failed);
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.acting.set(null);
      // The conversation and the run are read again: a message that went meanwhile shows there, not here.
      this.sent.emit();
    }
  }

  protected async addFiles(): Promise<void> {
    const recipient = this.recipient();
    try {
      const files = await this.desktop.chooseAgentFiles();
      if (files && this.recipient() === recipient) this.add(files.map((f) => ({ ...f, folder: false })));
    } catch (e) {
      this.toasts.show({
        tone: 'danger',
        title: 'The files weren’t added',
        body: e instanceof Error ? e.message : String(e),
      });
    }
  }

  protected async addFolder(): Promise<void> {
    const recipient = this.recipient();
    try {
      const folder = await this.desktop.chooseAgentFolder();
      if (folder && this.recipient() === recipient) this.add([{ ...folder, folder: true }]);
    } catch (e) {
      this.toasts.show({
        tone: 'danger',
        title: 'The folder wasn’t added',
        body: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private add(more: readonly Added[]): void {
    const have = new Set(this.added().map((a) => a.token));
    this.added.update((a) => [...a, ...more.filter((m) => !have.has(m.token))]);
  }

  protected remove(a: Added): void {
    this.added.update((all) => all.filter((x) => x.token !== a.token));
    this.focus();
  }

  /** A new model, effort or mode: the run changes at once; the picker goes back when the core refuses. */
  protected async change(field: 'model' | 'effort' | 'mode', value: string): Promise<void> {
    const run = this.run();
    const recipient = this.recipient();
    const slot = field === 'model' ? this.model : field === 'effort' ? this.effort : this.mode;
    const was = slot();
    if (value === was) return;
    slot.set(value);
    // The menu already shows the pick: render it now, so putting a refused one back reaches the screen.
    this.cdr.detectChanges();
    // Bypass permissions never asks, outside the worktree too: only on the person's word.
    if (field === 'mode' && value === 'bypass' &&
        (!(await this.confirmBypass()()) || this.recipient() !== recipient)) {
      if (this.recipient() === recipient && slot() === value) slot.set(was);
      return;
    }
    try {
      const changed = await this.api.configureRun(
        run.id,
        field === 'model'
          ? { model: value }
          : field === 'effort'
            ? { effort: value }
            : { mode: value as RunMode },
        run.agentGeneration ?? 0,
      );
      if (field === 'model' && this.recipient() === recipient) {
        // The core's versions keep successful changes in order even if replies arrive out of order.
        this.modelChanges.update(changes =>
          [{ id: value, version: changed.version }, ...changes]
            .sort((a, b) => b.version - a.version)
            .filter((entry, index, sorted) => sorted.findIndex(m => m.id === entry.id) === index)
            .slice(0, 3));
      }
    } catch (e) {
      // A newer pick stays.
      if (this.recipient() === recipient && slot() === value) slot.set(was);
      const p = problem(e, 'The change wasn’t made');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    }
  }
}
