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
import { DevelopmentApi, Run, RunMode } from '../../core/api/development.api';
import { DesktopBridge, GrantedPath } from '../../core/desktop/desktop-bridge';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { accountModels } from './account-models';
import { GwModelPicker } from './model-picker';
import { EFFORTS, MODES, effortLabel, modeLabel } from './task.data';

/** A file or a folder added to the next message: its grant goes with it once, its display shows here. */
interface Added extends GrantedPath {
  readonly folder: boolean;
}

/** A request that waits, and its one-time refusal: the text refuses it and tells the agent what to do instead. */
export interface Refusal {
  readonly itemId: string;
  readonly optionId: string;
  /** The agent's plan: the text says what to change in it. */
  readonly plan: boolean;
}

/**
 * The message box of a run (kit task.html, `gw-composer`): the answer to the agent's question when one waits, else
 * the next message, with files and folders the person chose in the desktop's own dialogs (only their grants go to the
 * core, once). Under it the model, effort and mode, which change the run at once. Enter sends, Shift+Enter starts a
 * new line. In a review it asks for changes and doesn't stick to the window's edge.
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
  readonly sent = output<void>();

  private readonly runId = computed(() => this.run().id);
  /** Keep the next message (null key) while a question or permission request uses the same text box. */
  private readonly drafts = linkedSignal({
    source: this.runId,
    computation: (): ReadonlyMap<string | null, string> => new Map(),
  });
  private readonly added = linkedSignal({
    source: this.runId,
    computation: (): readonly Added[] => [],
  });
  protected readonly sending = signal(false);
  protected readonly model = linkedSignal(() => this.run().model ?? '');
  protected readonly effort = linkedSignal(() => this.run().effort ?? '');
  protected readonly mode = linkedSignal<string>(() => this.run().mode);

  protected readonly modes = MODES;
  protected readonly efforts = EFFORTS;
  protected readonly catalog = accountModels(() => this.run().accountId);
  private readonly modelChanges = linkedSignal({
    source: () => this.run().id,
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
  protected readonly tooMany = computed(() => this.attachments().length > 10);
  protected readonly blocked = computed(
    () => !this.text().trim() || this.sending() || this.tooMany(),
  );

  /** Puts the keyboard in the text: Ask for changes, a link to `#tk-reply`. */
  focus(): void {
    this.host.querySelector<HTMLTextAreaElement>('#tk-reply-text')?.focus();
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

  protected async submit(e: Event): Promise<void> {
    e.preventDefault();
    const text = this.text().trim();
    if (this.blocked()) return;
    this.sending.set(true);
    const run = this.run();
    const question = this.question();
    const refusal = this.refusing();
    const item = this.replyItem();
    const added = this.attachments();
    try {
      if (question) {
        await this.api.answer(run.id, question, text);
        this.toasts.show({
          title: 'Answer sent',
          body: `${this.agent()} goes on with your answer.`,
        });
      } else if (refusal) {
        await this.api.decide(run.id, refusal.itemId, refusal.optionId, text);
        this.toasts.show({
          title: refusal.plan ? 'Plan sent back' : 'Request denied',
          body: `${this.agent()} gets your note.`,
        });
      } else {
        await this.api.sendMessage(
          run.id,
          text,
          added.map((a) => a.token),
        );
        if (this.run().id === run.id) {
          this.added.update((now) => now.filter((a) => !added.includes(a)));
        }
        this.toasts.show({
          title: 'Message sent',
          body: this.review()
            ? `${this.agent()} continues ${run.key} with your message. The task is back in Work.`
            : `${this.agent()} goes on with your message.`,
        });
      }
      if (this.run().id === run.id && this.drafts().get(item)?.trim() === text) {
        this.writeDraft('', item);
      }
      this.sent.emit();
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
    } finally {
      this.sending.set(false);
    }
  }

  protected async addFiles(): Promise<void> {
    const runId = this.run().id;
    try {
      const files = await this.desktop.chooseAgentFiles();
      if (files && this.run().id === runId) this.add(files.map((f) => ({ ...f, folder: false })));
    } catch (e) {
      this.toasts.show({
        tone: 'danger',
        title: 'The files weren’t added',
        body: e instanceof Error ? e.message : String(e),
      });
    }
  }

  protected async addFolder(): Promise<void> {
    const runId = this.run().id;
    try {
      const folder = await this.desktop.chooseAgentFolder();
      if (folder && this.run().id === runId) this.add([{ ...folder, folder: true }]);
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
    const runId = this.run().id;
    const slot = field === 'model' ? this.model : field === 'effort' ? this.effort : this.mode;
    const was = slot();
    if (value === was) return;
    slot.set(value);
    // The menu already shows the pick: render it now, so putting a refused one back reaches the screen.
    this.cdr.detectChanges();
    // Bypass permissions never asks, outside the worktree too: only on the person's word.
    if (field === 'mode' && value === 'bypass' && !(await this.confirmBypass()())) {
      if (slot() === value) slot.set(was);
      return;
    }
    try {
      const changed = await this.api.configureRun(
        runId,
        field === 'model'
          ? { model: value }
          : field === 'effort'
            ? { effort: value }
            : { mode: value as RunMode },
      );
      if (field === 'model' && this.run().id === runId) {
        // The core's versions keep successful changes in order even if replies arrive out of order.
        this.modelChanges.update(changes =>
          [{ id: value, version: changed.version }, ...changes]
            .sort((a, b) => b.version - a.version)
            .filter((entry, index, sorted) => sorted.findIndex(m => m.id === entry.id) === index)
            .slice(0, 3));
      }
    } catch (e) {
      // A newer pick stays.
      if (this.run().id === runId && slot() === value) slot.set(was);
      const p = problem(e, 'The change wasn’t made');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    }
  }
}
