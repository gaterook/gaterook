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
import { ClipboardPng, DevelopmentApi, Run, RunMode } from '../../core/api/development.api';
import { DesktopBridge, PastedAgentFile, desktopErrorText } from '../../core/desktop/desktop-bridge';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { accountModels } from './account-models';
import { GwAttachmentImage } from './attachment-image';
import { GwModelPicker } from './model-picker';
import { pictureSrc } from './run-start';
import { EFFORTS, MODES, active, effortLabel, modeLabel, resumable } from './task.data';

interface Added {
  readonly attachment: string | ClipboardPng;
  readonly display: string;
  readonly folder: boolean;
  readonly preview: string | null;
  readonly diskPreviewBytes?: number;
}

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const ATTACHMENT_LIMIT = 'A message takes at most 10 files. Remove an attachment or paste fewer files.';

function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : Number(data.endsWith('='));
  return data.length * 3 / 4 - padding;
}

/** A request that waits, and its one-time refusal: the text refuses it and tells the agent what to do instead. */
export interface Refusal {
  readonly itemId: string;
  readonly optionId: string;
  /** The agent's plan: the text says what to change in it. */
  readonly plan: boolean;
}

/**
 * Composes the next message with file grants and pasted screenshots, or answers the agent’s pending question.
 * Enter submits and Shift+Enter starts a new line.
 */
@Component({
  selector: 'form[gwRunComposer]',
  imports: [GwIcon, GwMenu, GwMenuTrigger, GwModelPicker, GwAttachmentImage],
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
    .continue-row { display: grid; grid-template-columns: auto minmax(0, 1fr); }
    .continue-row textarea { grid-column: 2; }
    .continue-row button[type=submit] { grid-column: 1 / -1; justify-self: end; }
    .image-remove { margin: 0; }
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
  private readonly added = linkedSignal({
    source: this.recipient,
    computation: (): readonly Added[] => [],
  });
  private readonly pendingPastes = linkedSignal({
    source: () => [this.recipient(), this.question() ?? this.refusal()?.itemId],
    computation: (): readonly { count: number }[] => [],
  });
  private readonly sending = signal(false);
  protected readonly busy = computed(() => this.sending() || this.pendingPastes().length > 0);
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

  /** The request the text refuses: none while a question waits, which is answered first. */
  protected readonly refusing = computed(() => (this.question() ? null : this.refusal()));
  private readonly replyItem = computed(() => this.question() ?? this.refusing()?.itemId ?? null);
  protected readonly text = computed(() => this.drafts().get(this.replyItem()) ?? '');
  protected readonly attachments = computed(() => (this.replyItem() ? [] : this.added()));
  private readonly instead = computed(() =>
    this.refusing()?.plan
      ? `Tell ${this.agent()} what to change in its plan`
      : `Tell ${this.agent()} what to do instead`,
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
  protected readonly tooMany = computed(() => this.attachments().length > MAX_ATTACHMENTS);
  private readonly needsContinuation = linkedSignal(() => this.run().needsContext === true);
  protected readonly offerContinuation = computed(() =>
    this.needsContinuation() && this.run().state === 'idle' && !this.run().waiting && !this.replyItem()
      && !this.run().queue?.length && !this.text().trim(),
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
    const draft = this.text();
    if (!draft.trim()) this.writeDraft(prompt);
    else if (draft !== prompt && !draft.endsWith('\n\n' + prompt)) {
      this.writeDraft(draft + '\n\n' + prompt);
    }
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
    void this.submit(e);
  }

  protected async paste(event: ClipboardEvent): Promise<void> {
    if (this.replyItem() || !event.clipboardData?.files.length) return;
    event.preventDefault();
    const batch = { count: event.clipboardData.files.length };
    this.pendingPastes.update(pending => [...pending, batch]);
    try {
      const count = this.pendingPastes().reduce((total, pending) => total + pending.count, this.added().length);
      if (count > MAX_ATTACHMENTS) throw new Error(ATTACHMENT_LIMIT);
      const files = await this.desktop.pasteAgentFiles();
      if (!this.pendingPastes().includes(batch)) return;
      if (this.added().length + files.length > MAX_ATTACHMENTS) throw new Error(ATTACHMENT_LIMIT);
      this.add(files);
    } catch (err) {
      if (this.pendingPastes().includes(batch)) {
        this.toasts.show({
          tone: 'danger',
          title: 'The files weren’t added',
          body: desktopErrorText(err, 'Paste the files again or choose them with the add button.'),
        });
      }
    } finally {
      this.pendingPastes.update(pending => pending.filter(other => other !== batch));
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
          { onlyAfterSwitch: continuing, resumeIfNeeded: resumable(run) },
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
            body: this.review()
              ? `${this.agent()} continues ${run.key} with your message. The task is back in Work.`
              : `${this.agent()} goes on with your message.`,
          });
        }
      }
      // What was typed or attached while sending stays for the next message.
      if (this.drafts().get(item)?.trim() === draft) this.writeDraft('', item);
      this.added.update((now) => now.filter((a) => !added.includes(a)));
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

  protected async addFiles(): Promise<void> {
    const recipient = this.recipient();
    try {
      const files = await this.desktop.chooseAgentFiles();
      if (files && this.recipient() === recipient) this.add(files);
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
      if (folder && this.recipient() === recipient) this.add([folder], true);
    } catch (e) {
      this.toasts.show({
        tone: 'danger',
        title: 'The folder wasn’t added',
        body: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private add(files: readonly PastedAgentFile[], folder = false): void {
    const next = [...this.added()];
    let remainingPreviewBytes = MAX_ATTACHMENT_BYTES - next.reduce((size, a) => size + (a.diskPreviewBytes ?? 0), 0);
    for (const file of files) {
      if ('clipboardPng' in file) {
        next.push({ attachment: file, display: 'Screenshot.png', folder: false,
          preview: pictureSrc({ mimeType: 'image/png', data: file.clipboardPng }) });
      } else if (!next.some(item => item.attachment === file.token)) {
        const bytes = file.preview ? base64Bytes(file.preview.data) : 0;
        const preview = !folder && file.preview && next.length < MAX_ATTACHMENTS && bytes <= remainingPreviewBytes
          ? pictureSrc(file.preview) : null;
        next.push({ attachment: file.token, display: file.display, folder, preview, diskPreviewBytes: preview ? bytes : 0 });
        if (preview) remainingPreviewBytes -= bytes;
      }
    }
    const bytes = next.reduce((size, { attachment }) =>
      size + (typeof attachment === 'string' ? 0 : base64Bytes(attachment.clipboardPng)), 0);
    if (bytes > MAX_ATTACHMENT_BYTES) {
      throw new Error('A message takes at most 25 MiB of attachments. Remove a screenshot or paste a smaller one.');
    }
    this.added.set(next);
  }

  protected remove(a: Added): void {
    this.added.update(all => all.filter(item => item !== a));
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
