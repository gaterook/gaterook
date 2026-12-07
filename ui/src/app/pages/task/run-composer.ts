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
import { DevelopmentApi, Run, RunMode, RunStageWait } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { accountModels } from './account-models';
import { AttachmentDraft, DraftAttachment, GwDraftAttachments } from './draft-attachments';
import { GwModelPicker } from './model-picker';
import { EFFORTS, MODES, active, effortLabel, modeLabel, resumable } from './task.data';

/** A request that waits, and its one-time refusal: the text refuses it and tells the agent what to do instead. */
export interface Refusal {
  readonly itemId: string;
  readonly optionId: string;
  /** The agent's plan: the text says what to change in it. */
  readonly plan: boolean;
}

/**
 * Composes the next message with file grants and pasted screenshots, or answers the agent’s pending question.
 * Enter submits and Shift+Enter starts a new line. While the agent works, Enter offers the message to the turn in
 * progress and ⌘ Enter (Ctrl+Enter) keeps it for after that turn, as in Claude Desktop.
 */
@Component({
  selector: 'form[gwRunComposer]',
  imports: [GwIcon, GwMenu, GwMenuTrigger, GwModelPicker, GwDraftAttachments],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'gw-composer gw-composer--sticky',
    id: 'tk-reply',
    method: 'dialog',
    '[attr.aria-label]': 'label()',
    '(submit)': 'submit($event)',
  },
  templateUrl: './run-composer.html',
  styles: `
    .continue-row { display: grid; grid-template-columns: auto minmax(0, 1fr); }
    .continue-row textarea { grid-column: 2; }
    .continue-row .send { grid-column: 1 / -1; justify-self: end; }
  `,
})
export class GwRunComposer {
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  private readonly host: HTMLElement = inject(ElementRef<HTMLElement>).nativeElement;
  private readonly cdr = inject(ChangeDetectorRef);

  readonly run = input.required<Run>();
  /** The agent's name: Claude Code, Codex. */
  readonly agent = input.required<string>();
  /** The run's turn ended: the message asks for changes. */
  readonly review = input(false);
  /**
   * What the page's alert asks of the person (a stage's wait, the hand-off, or the usage limit's Try again): its button
   * is the primary action, so Send is a default one. On the plan the text says what to change in it; after the work was
   * reported it asks for changes, which send the run back to Implementation.
   */
  readonly asked = input<RunStageWait | 'test-plan' | 'hand-off' | 'usage-limit' | null>(null);
  /** The question that waits for an answer: the text answers it. */
  readonly question = input<string | null>(null);
  /** A request that waits; when no question does, the text refuses it with a note, as in Claude Desktop. */
  readonly refusal = input<Refusal | null>(null);
  /** Identifies the item addressed by this text box when several are waiting. */
  readonly replyContext = input('');
  /** Asks the person before Bypass permissions; true once they confirmed. Without it nothing is bypassed. */
  readonly confirmBypass = input<() => Promise<boolean>>(() => Promise.resolve(false));
  readonly sent = output<Run>();
  readonly refreshRun = output<void>();

  private readonly recipient = computed(() => `${this.run().id}/${this.run().agentGeneration ?? 0}`);
  /** Keep the next message (null key) while a question or permission request uses the same text box. */
  private readonly drafts = linkedSignal({
    source: this.recipient,
    computation: (): ReadonlyMap<string | null, string> => new Map(),
  });
  protected readonly fileDraft = new AttachmentDraft(this.recipient, () => this.replyItem());
  protected readonly desktop = this.fileDraft.desktop;
  private readonly sending = signal(false);
  protected readonly busy = computed(() => this.sending() || this.fileDraft.pending());
  protected readonly model = linkedSignal(() => this.run().model ?? '');
  protected readonly effort = linkedSignal(() => this.run().effort ?? '');
  /** While the run plans in Plan only, the mode shown and chosen is the one the work takes. */
  protected readonly mode = linkedSignal<string>(() => this.run().pipeline?.workMode ?? this.run().mode);
  protected readonly planning = computed(() => !!this.run().pipeline?.workMode);
  /** Send is a default button while the review's Hand off or the alert's action is the primary one. */
  protected readonly quiet = computed(() => this.review() || !!this.asked());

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

  /** The request the text refuses: none while a question waits, which is answered first. */
  protected readonly refusing = computed(() => (this.question() ? null : this.refusal()));
  private readonly replyItem = computed(() => this.question() ?? this.refusing()?.itemId ?? null);
  protected readonly text = computed(() => this.drafts().get(this.replyItem()) ?? '');
  protected readonly attachments = computed(() => (this.replyItem() ? [] : this.fileDraft.items()));
  private readonly instead = computed(() =>
    this.refusing()?.plan
      ? `Tell ${this.agent()} what to change in its plan`
      : `Tell ${this.agent()} what to do instead`,
  );
  /** The alert stands on the plan: its approval, or its review stopped at the usage limit. */
  private readonly onPlan = computed(() =>
    this.asked() === 'approval' || (this.asked() === 'limit' && this.run().pipeline?.stage === 'plan-review'));
  /**
   * The work was reported: a message asks for changes and sends the run back to Implementation. After the hand-off a
   * message continues the run as any would (kit task.html), though it takes the work back too.
   */
  private readonly afterWork = computed(() => {
    if (this.run().state === 'handed-off') return false;
    const stage = this.run().pipeline?.stage;
    return this.review() || stage === 'checks' || stage === 'findings' || stage === 'hand-off';
  });
  protected readonly label = computed(() =>
    this.question()
      ? `Answer ${this.agent()}`
      : this.refusing()
        ? this.instead()
        : this.onPlan()
          ? `Tell ${this.agent()} what to change in its plan`
          : this.afterWork()
            ? `Ask ${this.agent()} for changes`
            : `Message ${this.agent()}`,
  );
  protected readonly fieldLabel = computed(() =>
    this.question()
      ? `Your answer to ${this.agent()}`
      : this.refusing()
        ? this.instead()
        : this.onPlan()
          ? `What ${this.agent()} should change in its plan`
          : this.afterWork()
            ? `Ask ${this.agent()} for changes`
            : `Message to ${this.agent()}`,
  );
  /** Answers and notes carry text only; files and folders go with a message. */
  protected readonly canAdd = computed(
    () =>
      !this.replyItem() &&
      (this.desktop.agentFilesPickerAvailable || this.desktop.agentFolderPickerAvailable),
  );
  /** The core takes at most 10 files and folders with a message. */
  protected readonly tooMany = computed(() => !this.replyItem() && this.fileDraft.tooMany());
  private readonly needsContinuation = linkedSignal(() => this.run().needsContext === true);
  protected readonly offerContinuation = computed(() =>
    this.needsContinuation() && this.run().state === 'idle' && !this.run().waiting && !this.replyItem()
      && !this.run().queue?.length && !this.text().trim(),
  );
  protected readonly blocked = computed(
    () => (!this.text().trim() && !this.offerContinuation()) || this.busy() || this.tooMany(),
  );
  /** The message can wait for the end of the agent's turn in progress instead of joining it. */
  protected readonly canWait = computed(() => this.run().state === 'working' && !this.replyItem());

  /** Puts the keyboard in the text: Ask for changes, a link to `#tk-reply`. */
  focus(): void {
    this.host.querySelector<HTMLTextAreaElement>('#tk-reply-text')?.focus();
  }

  /** A review suggestion is an editable message. Keep anything the person has already drafted. */
  addSuggestion(prompt: string): void {
    if (!this.review() || this.sending()) return;
    this.appendPrompt(prompt);
  }

  replyToBrief(question: string): void {
    if (this.replyItem() || this.sending()) return;
    this.appendPrompt(question.split('\n').map(line => '> ' + line).join('\n') + '\n\n');
  }

  private appendPrompt(prompt: string): void {
    const draft = this.text();
    if (!draft.trim()) this.writeDraft(prompt);
    else if (draft !== prompt && !draft.endsWith('\n\n' + prompt)) {
      this.writeDraft(draft + '\n\n' + prompt);
    }
    this.focus();
  }

  /** An element the person picked in the run's browser: its mention goes at the end of what they write. */
  mention(text: string): void {
    const draft = this.text();
    this.writeDraft(draft.trim() ? `${draft.trimEnd()} ${text}` : text);
    this.focus();
  }

  /** A waiting message taken back to edit: its text goes before what the message box holds. */
  restore(text: string): void {
    const draft = this.drafts().get(null) ?? '';
    this.writeDraft(draft.trim() ? `${text}\n\n${draft}` : text, null);
    this.focus();
  }

  focusAfterSwitch(): void {
    if (this.offerContinuation()) {
      this.host.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
    } else {
      this.focus();
    }
  }

  protected writeDraft(text: string, item = this.replyItem()): void {
    this.drafts.update((drafts) => {
      const next = new Map(drafts);
      if (text) next.set(item, text);
      else next.delete(item);
      return next;
    });
  }

  protected key(e: KeyboardEvent): void {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    void this.submit(e, (e.metaKey || e.ctrlKey) && this.canWait());
  }

  protected paste(event: ClipboardEvent): void {
    if (!this.replyItem()) this.fileDraft.paste(event);
  }

  /** `later`: the message waits for the end of the agent's turn in progress. */
  protected async submit(e: Event, later = false): Promise<void> {
    e.preventDefault();
    if (this.blocked()) return;
    const draft = this.text().trim();
    const continuing = this.offerContinuation();
    this.sending.set(true);
    const run = this.run();
    const recipient = this.recipient();
    const question = this.question();
    const refusal = this.refusing();
    const item = this.replyItem();
    const added = this.attachments();
    try {
      let updated: Run;
      if (question) {
        updated = await this.api.answer(run.id, question, draft);
        if (this.recipient() !== recipient) return;
        this.toasts.show({
          title: 'Answer sent',
          body: `${this.agent()} goes on with your answer.`,
        });
      } else if (refusal) {
        updated = await this.api.decide(run.id, refusal.itemId, refusal.optionId, draft);
        if (this.recipient() !== recipient) return;
        this.toasts.show({
          title: refusal.plan ? 'Plan sent back' : 'Request denied',
          body: `${this.agent()} gets your note.`,
        });
      } else {
        const attachments = added.map(a => a.attachment);
        const generation = run.agentGeneration ?? 0;
        const sent = await this.api.sendMessage(
          run.id, continuing ? `Continue working on ${run.key} from the current worktree.` : draft, attachments, generation,
          { onlyAfterSwitch: continuing, resumeIfNeeded: resumable(run), ...(later ? { later } : {}) },
        );
        if (this.recipient() !== recipient) return;
        if (this.run() === run) {
          this.needsContinuation.set(sent.run.state === 'idle' && sent.run.needsContext === true);
        }
        updated = sent.run;
        if (sent.queued && resumable(run)) {
          this.toasts.show({
            title: 'Message queued',
            body: `${this.agent()} is continuing ${run.key} with your message.`,
          });
        } else if (!sent.queued) {
          this.toasts.show({
            title: 'Message sent',
            body: run.pipeline && this.afterWork()
              ? `${this.agent()} continues ${run.key} with your message. The run is back on Implementation.`
              : this.review()
                ? `${this.agent()} continues ${run.key} with your message. The task is back in Work.`
                : `${this.agent()} goes on with your message.`,
          });
        }
      }
      // What was typed or attached while sending stays for the next message.
      if (this.drafts().get(item)?.trim() === draft) this.writeDraft('', item);
      this.fileDraft.items.update((now) => now.filter((a) => !added.includes(a)));
      this.sent.emit(updated);
    } catch (err) {
      const p = problem(
        err,
        question
          ? 'The answer wasn’t sent'
          : refusal
            ? 'The note wasn’t sent'
            : 'The message wasn’t sent',
      );
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
      if (continuing && err instanceof ApiError && err.status === 409) this.refreshRun.emit();
    } finally {
      this.sending.set(false);
    }
  }

  protected remove(a: DraftAttachment): void {
    this.fileDraft.remove(a);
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
