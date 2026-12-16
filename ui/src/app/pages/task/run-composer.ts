import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
} from '@angular/core';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, Run, RunSent } from '../../core/api/development.api';
import { AgentModelsStore } from '../../core/stores/agent-models.store';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { accountModels } from './account-models';
import { AttachmentDraft, DraftAttachment, GwDraftAttachments } from './draft-attachments';
import { GwModelPicker } from './model-picker';
import { ComposerSetting, NativeMode, RunMessageDrafts } from './run-message-drafts';
import { GwRunUsage, RunUsage, reportsUsageMeters, unreportedUsage } from './run-usage';
import { MODES, active, modeLabel, resumable } from './task.data';

/** A request that waits, and its one-time refusal: the text refuses it and tells the agent what to do instead. */
export interface Refusal {
  readonly itemId: string;
  readonly optionId: string;
}

/**
 * Composes the next message with file grants and pasted screenshots, or answers the agent’s pending question.
 * Enter submits and Shift+Enter starts a new line. While the agent works, Enter offers the message to the turn in
 * progress and ⌘ Enter (Ctrl+Enter) keeps it for after that turn, as in Claude Desktop.
 */
@Component({
  selector: 'form[gwRunComposer]',
  imports: [GwIcon, GwMenu, GwMenuTrigger, GwModelPicker, GwDraftAttachments, GwRunUsage],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'gw-composer',
    '[class.gw-composer--sticky]': 'sticky()',
    id: 'tk-reply',
    method: 'dialog',
    '[attr.aria-label]': 'label()',
    '(submit)': 'submit($event)',
  },
  templateUrl: './run-composer.html',
  styles: `
    .gw-composer__row > .gw-kbd { align-self: center; }
    .continue-row { display: grid; grid-template-columns: auto minmax(0, 1fr); }
    .continue-row textarea { grid-column: 2; }
    .continue-row .send { grid-column: 1 / -1; justify-self: end; }
  `,
})
export class GwRunComposer {
  private readonly api = inject(DevelopmentApi);
  private readonly modelStore = inject(AgentModelsStore);
  private readonly toasts = inject(ToastService);
  private readonly host: HTMLElement = inject(ElementRef<HTMLElement>).nativeElement;
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly owner = inject(DestroyRef);
  private readonly drafts = inject(RunMessageDrafts);

  readonly run = input.required<Run>();
  readonly usage = input<RunUsage | null>(null);
  /** A standalone conversation pins the composer. The task workspace already has a fixed footer. */
  readonly sticky = input(true);
  /** The agent's name: Claude Code, Codex. */
  readonly agent = input.required<string>();
  protected readonly context = computed(() => this.meter('context'));
  protected readonly limits = computed(() => this.meter('limits'));
  /** The run's turn ended: the message asks for changes. */
  readonly review = input(false);
  readonly asked = input<'usage-limit' | null>(null);
  /** Identifies an unfinished turn while the agent waits for a reply. */
  readonly replySeq = input<number | null>(null);
  /** The question that waits for an answer: the text answers it. */
  readonly question = input<string | null>(null);
  /** A request that waits; when no question does, the text refuses it with a note, as in Claude Desktop. */
  readonly refusal = input<Refusal | null>(null);
  /** Identifies the item addressed by this text box when several are waiting. */
  readonly replyContext = input('');
  /** Asks the person before Bypass permissions; true once they confirmed. Without it nothing is bypassed. */
  readonly confirmBypass = input<() => Promise<boolean>>(() => Promise.resolve(false));
  /** The page can follow a message to acceptance even when navigation removes this composer. */
  readonly followUp = output<Promise<RunSent>>();
  readonly sent = output<Run>();
  readonly refreshRun = output<void>();

  protected readonly recipient = computed(() => `${this.run().id}/${this.run().agentGeneration ?? 0}`);
  private readonly draft = computed(() => this.drafts.for(this.run()));
  protected readonly fileDraft = new AttachmentDraft(this.recipient, () => this.replyItem(), undefined, () => this.draft().attachments);
  protected readonly desktop = this.fileDraft.desktop;
  protected readonly sending = computed(() => this.draft().sending());
  protected readonly busy = computed(() => this.sending() || this.fileDraft.pending());
  protected readonly model = computed(() => this.draft().setting(this.run(), 'model'));
  protected readonly effort = computed(() => this.draft().setting(this.run(), 'effort'));
  protected readonly mode = computed(() => this.draft().setting(this.run(), 'mode'));
  protected readonly quiet = computed(() => this.review() || !!this.asked());

  protected readonly modes = MODES;
  protected readonly canChangeMode = computed(() => active(this.run()));
  protected readonly canChooseModel = computed(() => this.canChangeMode() || resumable(this.run()));
  protected readonly catalog = accountModels(
    () => this.canChooseModel() ? this.run().accountId : undefined,
    () => this.run().agent, this.model,
  );
  private readonly modelChanges = linkedSignal({
    source: this.recipient,
    computation: (): string[] => [],
  });
  protected readonly recentModelIds = computed(() => [
    ...new Set([...this.modelChanges(), ...this.catalog.recentIds()]),
  ].slice(0, 3));
  protected readonly nativeModes = computed(() => this.catalog.nativeModes(
    this.run().agent, this.model(), this.effort(), this.draft().setting(this.run(), 'ultraMode'),
    this.draft().setting(this.run(), 'fastMode'),
  ));
  protected readonly modeLabel = modeLabel;
  /** The model row's name: it names context only while that control is on the row. */
  protected readonly modelToolbarLabel = computed(() =>
    this.canChooseModel() && this.context() ? 'Model and context' : this.context() ? 'Context' : 'Model');

  /** The context bar or the plan ring, or nothing when this agent does not report that meter. */
  private meter(kind: 'context' | 'limits') {
    const reported = this.usage()?.[kind] ?? null;
    if (reported) return reported;
    return reportsUsageMeters(this.run().agent) ? unreportedUsage(kind, this.agent()) : null;
  }

  /** The request the text refuses: none while a question waits, which is answered first. */
  protected readonly refusing = computed(() => (this.question() ? null : this.refusal()));
  private readonly replyItem = computed(() => this.question() ?? this.refusing()?.itemId ?? null);
  protected readonly text = computed(() => this.draft().texts().get(this.replyItem())?.text ?? '');
  protected readonly attachments = computed(() => (this.replyItem() ? [] : this.fileDraft.items()));
  private readonly instead = computed(() =>
    `Tell ${this.agent()} what to do instead`,
  );
  protected readonly label = computed(() =>
    this.question()
      ? `Answer ${this.agent()}`
      : this.refusing()
        ? this.instead()
        : this.review()
            ? `Ask ${this.agent()} for changes`
            : `Message ${this.agent()}`,
  );
  protected readonly fieldLabel = computed(() =>
    this.question()
      ? `Your answer to ${this.agent()}`
      : this.refusing()
        ? this.instead()
        : this.review()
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

  private readonly replyWait = computed(() => {
    const run = this.run();
    if ((run.agent !== 'codex' && run.agent !== 'claude-code') || run.needsContext || run.approvals || run.queue?.length ||
        this.refusing() || this.review() || this.asked()) return null;
    if (this.question()) return run.state === 'working' && run.waiting === 'question' ? this.question() : null;
    return (run.state === 'idle' || run.state === 'ready') && !run.waiting && !run.replySolved ? this.replySeq() : null;
  });
  /** One request per wait. Ordinary refreshes and edits leave its result in place. */
  private readonly replyOffer = linkedSignal({
    source: () => [this.recipient(), this.replyWait()],
    computation: (): { readonly text: string | null } | null => null,
  });
  protected readonly hint = computed(() => this.text() || this.busy() ? null : this.replyOffer()?.text);

  constructor() {
    effect(() => {
      const wait = this.replyWait();
      if (wait === null || this.replyOffer() || this.busy() || this.text()) return;
      const run = this.run();
      const pending = { text: null };
      this.replyOffer.set(pending);
      const target = typeof wait === 'string' ? { questionId: wait } : { replySeq: wait };
      void this.api.suggestReply(run.id, run.agentGeneration ?? 0, target).then(reply => {
        if (reply?.text && !this.owner.destroyed && this.replyOffer() === pending) this.replyOffer.set(reply);
      }).catch(() => {
        // A suggestion is optional. Keep the usual placeholder and keyboard navigation.
      });
    });
  }

  /** Puts the keyboard in the text: Ask for changes, a link to `#tk-reply`. */
  focus(): void {
    this.host.querySelector<HTMLTextAreaElement>('#tk-reply-text')?.focus();
  }

  /**
   * Sends just the answers, or a next step, leaving any unfinished message and its file grants alone. `resumesWork`
   * false keeps the ticket where it is: a next step such as a merge or a deployment isn't more work on it.
   */
  sendSuggestion(itemId: string, text: string, isCurrent: () => boolean, resumesWork = true): void {
    if (this.replyItem() || this.sending()) return;
    void this.send(false, { itemId, text, isCurrent, resumesWork });
  }

  appendPrompt(prompt: string): void {
    if (this.replyItem() || this.sending()) return;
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

  focusAfterSwitch(): void {
    if (this.offerContinuation()) {
      this.host.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
    } else {
      this.focus();
    }
  }

  protected writeDraft(text: string, item = this.replyItem()): void {
    this.draft().write(item, text);
  }

  protected key(e: KeyboardEvent): void {
    if (e.isComposing || e.shiftKey || e.defaultPrevented) return;
    if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.repeat) {
      const hint = this.hint();
      const box = e.currentTarget as HTMLTextAreaElement;
      if (hint && !box.value && box.placeholder === hint) {
        e.preventDefault();
        this.writeDraft(hint);
      }
      return;
    }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    this.submit(e, (e.metaKey || e.ctrlKey) && this.canWait());
  }

  protected paste(event: ClipboardEvent): void {
    if (!this.replyItem()) this.fileDraft.paste(event);
  }

  /** `later`: the message waits for the end of the agent's turn in progress. */
  protected submit(e: Event, later = false): void {
    e.preventDefault();
    if (!this.blocked()) void this.send(later);
  }

  private async send(later: boolean,
    suggestion?: { itemId: string; text: string; isCurrent: () => boolean; resumesWork: boolean }): Promise<void> {
    const continuing = !suggestion && this.offerContinuation();
    const run = this.run();
    const owner = this.draft();
    const stillHere = () => !this.owner.destroyed && this.draft() === owner;
    const question = this.question();
    const wait = this.replyWait();
    const refusal = this.refusing();
    const item = this.replyItem();
    const entry = suggestion ? undefined : owner.texts().get(item);
    const draft = suggestion?.text ?? entry?.text.trim() ?? '';
    const added = suggestion ? [] : this.attachments();
    owner.sending.set(true);
    try {
      const settings = owner.pendingSettings();
      if (settings.length && (!(await Promise.all(settings)).every(Boolean) || !stillHere())) return;
      if (suggestion && !suggestion.isCurrent()) return;
      // What was sent shows in the conversation, so only a failure gets a toast.
      let updated: Run;
      if (question) {
        updated = await this.api.answer(run.id, question, draft);
      } else if (refusal) {
        updated = await this.api.decide(run.id, refusal.itemId, refusal.optionId, draft);
      } else {
        const attachments = added.map(a => a.attachment);
        const generation = run.agentGeneration ?? 0;
        const request = this.api.sendMessage(
          run.id, continuing ? `Continue working on ${run.key} from the current worktree.` : draft, attachments, generation,
          { onlyAfterSwitch: continuing, resumeIfNeeded: resumable(run), ...(later ? { later } : {}) },
        );
        if (!continuing && (suggestion?.resumesWork ?? true)) this.followUp.emit(request);
        const sent = await request;
        if (suggestion) {
          if (!sent.queued) owner.answeredChatItem.set(suggestion.itemId);
          if (owner.chatStep()?.from.itemId === suggestion.itemId) owner.chatStep.set(null);
        }
        if (stillHere() && this.run() === run) {
          this.needsContinuation.set(sent.run.state === 'idle' && sent.run.needsContext === true);
        }
        updated = sent.run;
      }
      // Settle the original submission even after navigation. Later edits and additions belong to the next message.
      if (stillHere() && wait !== null && this.replyWait() === wait) this.replyOffer.set({ text: null });
      if (entry && owner.texts().get(item) === entry) owner.write(item, '');
      if (added.length) owner.attachments.update(now => now.filter(a => !added.includes(a)));
      if (stillHere()) this.sent.emit(updated);
    } catch (err) {
      const p = problem(
        err,
        question
          ? 'The answer wasn’t sent'
          : refusal
            ? 'The note wasn’t sent'
            : 'The message wasn’t sent',
      );
      this.toasts.show({ tone: 'danger', title: stillHere() ? p.title : run.key + ' · ' + p.title, body: p.detail });
      if (stillHere() && continuing && err instanceof ApiError && err.status === 409) this.refreshRun.emit();
    } finally {
      owner.sending.set(false);
    }
  }

  protected remove(a: DraftAttachment): void {
    this.fileDraft.remove(a);
    this.focus();
  }

  /** Show a setting immediately and restore it if the provider refuses the change. */
  protected change(field: NativeMode, value: boolean): void;
  protected change(field: Exclude<ComposerSetting, NativeMode>, value: string): void;
  protected change(field: ComposerSetting, value: string | boolean): void {
    const run = this.run();
    const draft = this.draft();
    if (this.sending() || value === draft.setting(run, field)) return;
    const modes = this.nativeModes();
    const ultra = modes.ultra || draft.setting(run, 'ultraMode') === true;
    const fast = modes.fast || draft.setting(run, 'fastMode') === true;
    const modelOption = field === 'model' && typeof value === 'string' && (ultra || fast)
      ? this.catalog.optionAfterPick(run.agent, value).catch(() => undefined) : null;
    const stillHere = () => !this.owner.destroyed && this.draft() === draft;
    draft.saveSetting(field, value, async () => {
      try {
        if (field === 'mode' && value === 'bypass' &&
            (!stillHere() || !(await this.confirmBypass()()) || !stillHere())) return null;
        const option = await modelOption;
        const change = {
          [field]: value,
          ...(ultra && option?.supportsUltra === false ? { ultraMode: false } : {}),
          ...(fast && option?.supportsFast === false ? { fastMode: false } : {}),
        };
        const changed = await this.api.configureRun(run.id, change, run.agentGeneration ?? 0);
        if (field === 'model' && typeof value === 'string' && stillHere()) {
          this.modelChanges.update(ids => [value, ...ids.filter(id => id !== value)].slice(0, 3));
        }
        if (field === 'model' && typeof value === 'string' && run.accountId) {
          this.modelStore.rememberModel(run.accountId, value);
        }
        return changed;
      } catch (e) {
        const p = problem(e, 'The change wasn’t made');
        this.toasts.show({ tone: 'danger', title: stillHere() ? p.title : run.key + ' · ' + p.title, body: p.detail });
        return null;
      }
    });
    // The menu already shows the pick. Render it now so a refused choice returns to its previous label.
    this.cdr.detectChanges();
  }
}
