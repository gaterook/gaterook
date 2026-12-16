import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  OnChanges,
  SimpleChanges,
  TemplateRef,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { ApprovalItem } from '../../core/api/approvals.api';
import { DevelopmentApi, Run } from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { GwCodeBlock } from '../../code/code-block';
import { GwCopy } from '../../kit/copy';
import { GwToggle } from '../../kit/disclosure';
import { GwApprovalRequestCompact } from '../../kit/elements/approval-request/approval-request-compact';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { GwMessageAttachments } from './message-attachments';
import { GwChatMarkdown } from './chat-markdown';
import { GwRunDiff } from './run-diff';
import { GwQuestionPicks, RunAnswering } from './run-answering';
import { ChatAnswerStep, RunMessageDrafts } from './run-message-drafts';
import { ChatQuestions, Entry, NextStep, NextSteps, PermissionOption, Working, QuestionOption, choiceOf, decisionLabel, folded, isStep, lines, questionMeta, sameChatQuestions, trackerName, trackerWhere } from './task.data';

@Component({
  selector: 'ol[gwRunTimeline]',
  imports: [
    GwIcon,
    GwToggle,
    GwCopy,
    GwCodeBlock,
    GwApprovalRequestCompact,
    GwQuestionPicks,
    GwChatMarkdown,
    GwMessageAttachments,
    NgTemplateOutlet,
    GwRunDiff,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-timeline' },
  templateUrl: './run-timeline.html',
  styles: `
    /* The steps of an opened row stand clear of its summary. */
    :host .gw-timeline { margin-block-start: var(--gw-space-3); }

    .message-author {
      display: flex;
      align-items: center;
      gap: var(--gw-space-1);
    }
    .agent-message > .gw-timeline__content { padding-block-start: 0; }
    .agent-message .message-author { min-block-size: var(--gw-timeline-marker); }
    .chat-answer-options button {
      height: auto; min-height: var(--gw-size-control-sm); max-width: 100%;
      white-space: pre-wrap; overflow-wrap: anywhere; text-align: start;
    }
    .chat-answer-input { margin-block-start: var(--gw-space-2); }
    .message-controls { display: grid; justify-items: end; align-self: start; }
    .copy-action { position: relative; display: flex; }
    .copy-action .gw-tooltip__bubble {
      inset: auto;
      inset-inline-end: calc(100% + var(--gw-space-1));
      top: 50%;
      transform: translateY(-50%);
    }
    .message-copy[data-copied] + .gw-tooltip__bubble { opacity: 1; visibility: visible; }
    @media (hover: hover) and (pointer: fine) {
      .gw-timeline__item:not(:hover):not(:focus-within) :is(.queue-detail, .message-copy:not([data-copied])) {
        opacity: 0;
        pointer-events: none;
      }
    }

    /* Carry the timeline past a message whose icon is inside the bubble. */
    .gw-timeline__item--outgoing:not(:last-child)::before {
      top: calc(-1 * var(--gw-space-1));
    }
    .gw-timeline__item--outgoing > .gw-timeline__content {
      grid-column: 2 / -1;
      justify-self: end;
      max-inline-size: min(90%, 72ch);
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: baseline;
      gap: var(--gw-space-1) var(--gw-space-3);
      padding: var(--gw-space-2) var(--gw-space-3);
      background: var(--gw-color-brand-subtle);
      border: var(--gw-border-width-default) solid var(--gw-color-brand-border);
      border-radius: var(--gw-radius-md);
      overflow-wrap: anywhere;
    }
    .gw-timeline__item--outgoing .message-controls { grid-column: 2; grid-row: 1 / span 2; }
    .gw-timeline__item--outgoing gw-chat-markdown { grid-column: 1; }
    .gw-timeline__item--outgoing .gw-tag-list { grid-column: 1 / -1; }
    .queued-actions {
      grid-column: 2 / -1;
      justify-content: end;
      gap: var(--gw-space-0-5);
      margin-block-start: var(--gw-space-1);
      --gw-color-bg-hover: transparent;
      --gw-color-bg-active: transparent;
    }
    .gw-timeline__diagnostic, .chat-answer-preview { white-space: pre-wrap; overflow-wrap: anywhere; }
  `,
})
export class GwRunTimeline implements OnChanges {
  protected readonly browserView = inject(DesktopBridge).runBrowserAvailable;
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  private readonly owner = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly drafts = inject(RunMessageDrafts);
  protected readonly time = inject(TimeService);

  readonly entries = input.required<readonly Entry[]>();
  readonly run = input.required<Run>();
  readonly agent = input.required<string>();
  readonly account = input('');
  readonly summaryState = input<'loading' | 'error' | 'ready'>('ready');
  /** Messages only: the agent's steps stay out. */
  readonly messagesOnly = input(false);
  /** What the agent does now, while it works and nothing waits for the person. */
  readonly working = input<Working | null>(null);
  /** The run's calls of its endpoints that wait in Approvals. */
  readonly calls = input<readonly ApprovalItem[]>([]);
  /** Waiting items to choose from when the message box can reply to several. */
  readonly replyChoices = input<readonly string[]>([]);
  readonly chatQuestions = input<ChatQuestions | null>(null);
  readonly summaryItemId = input<string>();
  readonly finishedActions = input<TemplateRef<unknown>>();
  /** The worktree has changes: a turn that waits for a reply offers them with its last message. */
  readonly changed = input(false);
  readonly pickAnswer = output<{ from: ChatQuestions; option?: string }>();
  /** The next steps the agent offered at a new stage of the ticket, under its last message once its turn ends. */
  readonly nextSteps = input<NextSteps | null>(null);
  /** A next step to send; without one, the person writes their own. */
  readonly pickNextStep = output<{ from: NextSteps; step?: NextStep }>();
  /** Messages to go on with, under the summary of the finished turn; a click puts one in the message box. */
  readonly reply = output<string>();
  /** View diff of a step that changed files. */
  readonly diff = output<HTMLElement>();
  /** The current server state after a timeline action or an answer to a waiting item. */
  readonly runChanged = output<Run>();
  /** The current run's queued text was restored. Focus its composer. */
  readonly edit = output<void>();
  readonly refresh = output<void>();
  /**
   * View in browser: the run's browser at the tab of a page the agent opened ('' for the current one), or that page
   * again at its address once its tab has closed.
   */
  readonly viewBrowser = output<{ tabId: string; url?: string }>();
  private readonly draft = computed(() => this.drafts.for(this.run()));
  protected readonly sending = computed(() => this.draft().sending());
  private readonly customAnswer = viewChild<ElementRef<HTMLTextAreaElement>>('customAnswer');
  private readonly stepTitle = viewChild<ElementRef<HTMLElement>>('stepTitle');
  protected readonly chatStep = computed<ChatAnswerStep | null>(() => {
    const from = this.chatQuestions();
    if (!from) return null;
    const saved = this.draft().chatStep();
    if (saved && sameChatQuestions(saved.from, from)) return { ...saved, from };
    return { from, index: 0, answers: from.questions.map(q => ({ text: '', custom: !q.options.length })) };
  });

  /** Several input events can arrive before the view renders the latest answer. */
  private currentStep(shown: ChatAnswerStep): ChatAnswerStep | null {
    const step = this.chatStep();
    return !this.sending() && step?.from === shown.from && step.index === shown.index ? step : null;
  }

  protected writeCustom(shown: ChatAnswerStep, text: string): void {
    const step = this.currentStep(shown);
    if (!step) return;
    const answers = [...step.answers];
    answers[step.index] = { text, custom: true };
    this.draft().chatStep.set({ ...step, answers });
    if (!step.answers[step.index].custom) this.focusStep();
  }

  protected advance(shown: ChatAnswerStep, option?: string): void {
    const step = this.currentStep(shown);
    if (!step) return;
    const question = step.from.questions[step.index];
    const text = option ?? step.answers[step.index].text.trim();
    if (!text || (option !== undefined && !question.options.includes(option))) return;
    const answers = [...step.answers];
    answers[step.index] = { text, custom: option === undefined };
    this.draft().chatStep.set({ ...step, answers, index: step.index + 1 });
    this.focusStep();
  }

  protected previous(shown: ChatAnswerStep): void {
    const step = this.currentStep(shown);
    if (!step?.index) return;
    this.draft().chatStep.set({ ...step, index: step.index - 1 });
    this.focusStep();
  }

  private focusStep(): void {
    afterNextRender(() => (this.customAnswer() ?? this.stepTitle())?.nativeElement.focus(), { injector: this.injector });
  }

  /** The same question can move to the summary while the person is typing in a grouped answer. */
  ngOnChanges(changes: SimpleChanges): void {
    const field = this.customAnswer()?.nativeElement;
    if (!field || field !== field.ownerDocument.activeElement || field.closest('#tk-summary')) return;
    const moved = this.summaryQuestions();
    const previous: Run = changes['run']?.previousValue ?? this.run();
    if (!moved || previous.id !== this.run().id || previous.agentGeneration !== this.run().agentGeneration ||
        !sameChatQuestions(moved, changes['chatQuestions']?.previousValue ?? moved)) return;
    const { selectionStart, selectionEnd, selectionDirection } = field;
    afterNextRender(() => {
      const next = this.customAnswer()?.nativeElement;
      if (!next || next.ownerDocument.activeElement !== next.ownerDocument.body || this.summaryQuestions() !== moved) return;
      next.focus();
      next.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    }, { injector: this.injector });
  }

  protected readonly queueAction = computed(() => this.draft().pendingQueueItem());
  /** A turn that takes messages reads one sent now at its next step; any other turn is interrupted for it. */
  protected readonly sendNowTitle = computed(() => {
    const run = this.run();
    if (run.state !== 'working') return null;
    return run.takesInput ? `${this.agent()} reads it at its next step` : 'Interrupt this turn and send the message';
  });

  protected queueStatus(later: boolean): string {
    switch (this.run().state) {
      case 'starting': return `Queued · ${this.agent()} is starting`;
      case 'idle': return 'Queued · Waiting for the next turn';
      default: return later ? 'Queued · After this turn' : 'Queued';
    }
  }

  /** The latest notice of a mode, while the turn in progress doesn't run in it yet: it offers to apply it at once. */
  protected readonly modeOffer = computed(() => {
    const run = this.run();
    if (run.state !== 'working' || !run.modePending) return null;
    const last = this.entries().filter((e) => e.kind === 'notice' && e.apply !== undefined).at(-1);
    return last?.kind === 'notice' && last.apply ? last.id : null;
  });
  protected readonly applyingMode = signal(false);

  protected readonly lines = lines;
  /** When the first of the waiting calls was made. */
  protected readonly callsAt = computed(
    () => this.calls().map((c) => c.requestedAt).sort()[0] ?? null,
  );
  protected readonly decisionLabel = decisionLabel;
  protected readonly choiceOf = choiceOf;
  /** A turn can end with a separate message (or a tool) after asking for a reply. Keep one answer form at the wait. */
  protected readonly summaryQuestions = computed(() => {
    const last = this.entries().at(-1);
    const prompt = this.chatQuestions();
    return last?.kind === 'finished' && prompt && (last.open !== undefined || prompt.itemId === this.summaryItemId())
      ? prompt : null;
  });
  protected readonly shown = computed(() => {
    const moved = this.summaryQuestions()?.itemId;
    const messagesOnly = this.messagesOnly();
    const entries = this.entries();
    return folded(moved || messagesOnly
      ? entries.filter(e => !(e.kind === 'agent' && e.id === moved) && !(messagesOnly && isStep(e)))
      : entries);
  });
  protected readonly tracker = computed(() => trackerName(this.run().trackerKind));
  protected readonly where = computed(() => trackerWhere(this.run().trackerKind));
  /** The first request or question that waits: `#tk-waiting` takes the person there, unless the page's alert has it. */
  protected readonly waiting = computed(() =>
    (this.entries().find((e) => (e.kind === 'permission' || e.kind === 'question') && e.state === 'waiting')
          ?.id ?? null),
  );
  private readonly answering = new RunAnswering(this.api, this.toasts, updated => this.runChanged.emit(updated));
  /** The request or question being answered: its buttons wait. */
  protected readonly busy = this.answering.busy;
  protected readonly questionMeta = questionMeta;

  protected sendPicked(itemId: string, options: readonly QuestionOption[], selected: ReadonlySet<string>): void {
    void this.answering.sendPicked(this.run().id, itemId, options, selected);
  }

  /** Edit takes the message out of the queue, then puts its text in the message box. */
  protected async changeQueued(id: string, action: 'send' | 'remove' | 'edit', text = ''): Promise<void> {
    const run = this.run();
    const draft = this.draft();
    const stillHere = () => !this.owner.destroyed && this.draft() === draft;
    if (draft.pendingQueueItem() || (action === 'send' && run.state === 'starting')) return;
    draft.pendingQueueItem.set(id);
    try {
      const updated = action === 'send'
        ? await this.api.sendQueuedNow(run.id, id)
        : await this.api.removeQueued(run.id, id);
      if (updated.id !== run.id || (updated.agentGeneration ?? 0) !== (run.agentGeneration ?? 0)) return;
      if (action === 'edit') draft.restoreQueued(text);
      if (!stillHere()) return;
      this.runChanged.emit(updated);
      if (action === 'edit' && stillHere()) this.edit.emit();
    } catch (e) {
      const p = problem(e, action === 'send' ? 'The message wasn’t sent'
        : action === 'edit' ? 'The message can’t be edited' : 'The message wasn’t removed');
      this.toasts.show({ tone: 'danger', title: stillHere() ? p.title : run.key + ' · ' + p.title, body: p.detail });
      if (stillHere()) this.refresh.emit();
    } finally {
      draft.pendingQueueItem.set(null);
    }
  }

  protected async applyMode(): Promise<void> {
    if (this.applyingMode()) return;
    this.applyingMode.set(true);
    try {
      this.runChanged.emit(await this.api.applyRunMode(this.run().id));
    } catch (e) {
      const p = problem(e, 'The mode wasn’t applied');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
      this.refresh.emit();
    } finally {
      this.applyingMode.set(false);
    }
  }

  protected decide(itemId: string, option: PermissionOption): Promise<void> {
    return this.answering.decide(this.run().id, itemId, option);
  }

  protected choose(itemId: string, choice: string): Promise<void> {
    return this.answering.answer(this.run().id, itemId, choice);
  }
}
