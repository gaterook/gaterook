import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { ApprovalItem } from '../../core/api/approvals.api';
import { DevelopmentApi, Run } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { TimeService } from '../../core/time/time.service';
import { GwCodeBlock } from '../../code/code-block';
import { GwCopy } from '../../kit/copy';
import { GwDialog, GwDialogClose, GwDialogOpen } from '../../kit/dialog';
import { GwToggle } from '../../kit/disclosure';
import { GwApprovalRequestCompact } from '../../kit/elements/approval-request/approval-request-compact';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { GwMessageAttachments } from './message-attachments';
import { GwChatMarkdown } from './chat-markdown';
import { GwRunDiff } from './run-diff';
import { GwQuestionPicks, RunAnswering } from './run-answering';
import { ReviewAction } from './run-review';
import { checkPreviews, VerificationProgress, VerificationTarget } from './run-verification';
import { GwStageReport } from './stage-report';
import {
  Entry,
  PermissionOption,
  Working,
  QuestionOption,
  choiceOf,
  decisionLabel,
  folded,
  isStep,
  legacyBriefQuestions,
  lines,
  planReviewReports,
  questionMeta,
  trackerName,
  trackerWhere,
} from './task.data';

/**
 * A run's conversation (kit task.html, `gw-timeline`): what the person sent, what the agent said and did, and what it
 * asks, with the answers the person gives right here; then, while the agent works, what it does now (its latest step
 * and its subagents'), in Messages only too; last, its calls that wait in Approvals, each with Review there. Tool calls
 * in a row fold into one line that opens to them. On a run with stages the page answers what waits in its alert, and
 * the calls have their rows in the stage's card: the conversation only says what waits (`answeredAbove`).
 * Messages render Markdown from the core's masked text. Commands and permission requests keep their literal text.
 */
@Component({
  selector: 'ol[gwRunTimeline]',
  imports: [
    GwIcon,
    GwToggle,
    GwCopy,
    GwDialog,
    GwDialogClose,
    GwDialogOpen,
    GwStageReport,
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
    .gw-timeline__diagnostic { white-space: pre-wrap; overflow-wrap: anywhere; }
    .verification-skip {
      align-self: flex-start;
      max-inline-size: 100%;
      block-size: auto;
      min-block-size: var(--gw-size-control-sm);
      white-space: normal;
    }
    .review-blockers {
      margin-block: var(--gw-space-1);
      padding-inline-start: var(--gw-space-4);
      list-style: disc;
    }
    .review-blockers span {
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      overflow: hidden;
      overflow-wrap: anywhere;
    }
    .brief-questions { margin-block-start: var(--gw-space-2); }
    .brief-questions li { display: flex; align-items: baseline; gap: var(--gw-space-2); }
    .brief-questions li > span { overflow-wrap: anywhere; min-inline-size: 0; }
    .brief-questions button { flex: none; }
  `,
})
export class GwRunTimeline {
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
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
  readonly reviewingPlan = input(false);
  readonly verification = input<VerificationProgress | null>(null);
  readonly actionBusy = input(false);
  readonly skipping = input(false);
  readonly skipVerification = output<VerificationTarget>();
  /** The run's calls of its endpoints that wait in Approvals. */
  readonly calls = input<readonly ApprovalItem[]>([]);
  /** Waiting items to choose from when the message box can reply to several. */
  readonly replyChoices = input<readonly string[]>([]);
  /**
   * The page's alert answers the agent's waiting question or request, and the stage's card has the rows of the calls
   * that wait in Approvals: here they only say that they wait, without a second set of answers.
   */
  readonly answeredAbove = input(false);
  /** Messages to go on with, under the summary of the finished turn; a click puts one in the message box. */
  readonly suggestions = input<readonly ReviewAction[]>([]);
  readonly suggestionsGenerated = input(false);
  readonly suggest = output<ReviewAction>();
  readonly reply = output<string>();
  readonly canReply = input(false);
  readonly replyToQuestion = output<string>();
  /** View diff of a step that changed files. */
  readonly diff = output<HTMLElement>();
  /** The run as the core answered a change made here: a queued message sent or removed, the mode applied. */
  readonly queueChanged = output<Run>();
  /** The text of a waiting message taken back to edit in the message box. */
  readonly edit = output<string>();
  readonly refresh = output<void>();
  /**
   * View in browser: the run's browser at the tab of a page the agent opened ('' for the current one), or that page
   * again at its address once its tab has closed.
   */
  readonly viewBrowser = output<{ tabId: string; url?: string }>();
  /** The desktop app can show the run's browser; a browser tab can't. */
  protected readonly browserView = inject(DesktopBridge).runBrowserAvailable;
  protected readonly queueAction = signal<string | null>(null);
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
  protected readonly earlierBriefQuestions = computed(() => legacyBriefQuestions(
    this.entries(), this.run().pipeline?.stages.find(s => s.id === 'brief'), this.summaryState() === 'ready',
  ));
  protected readonly reviews = computed(() => planReviewReports(
    this.entries(), this.run().pipeline?.stages.find(s => s.id === 'plan-review'), this.summaryState() === 'ready',
  ));
  protected readonly checkResults = computed(() => checkPreviews(
    this.entries(), this.run().pipeline?.stages.find(s => s.id === 'checks'), this.summaryState() === 'ready',
  ));
  protected readonly shown = computed(() =>
    folded(this.messagesOnly() ? this.entries().filter((e) => !isStep(e)) : this.entries()),
  );
  protected readonly tracker = computed(() => trackerName(this.run().trackerKind));
  protected readonly where = computed(() => trackerWhere(this.run().trackerKind));
  /** The first request or question that waits: `#tk-waiting` takes the person there, unless the page's alert has it. */
  protected readonly waiting = computed(() =>
    this.answeredAbove()
      ? null
      : (this.entries().find((e) => (e.kind === 'permission' || e.kind === 'question') && e.state === 'waiting')
          ?.id ?? null),
  );
  private readonly answering = new RunAnswering(this.api, this.toasts);
  /** The request or question being answered: its buttons wait. */
  protected readonly busy = this.answering.busy;
  protected readonly questionMeta = questionMeta;

  protected sendPicked(itemId: string, options: readonly QuestionOption[], selected: ReadonlySet<string>): void {
    void this.answering.sendPicked(this.run().id, this.agent(), itemId, options, selected);
  }

  /** Edit takes the message out of the queue, then puts its text in the message box. */
  protected async changeQueued(id: string, action: 'send' | 'remove' | 'edit', text = ''): Promise<void> {
    const run = this.run();
    if (this.queueAction() || (action === 'send' && run.state === 'starting')) return;
    this.queueAction.set(id);
    try {
      const updated = action === 'send'
        ? await this.api.sendQueuedNow(run.id, id)
        : await this.api.removeQueued(run.id, id);
      this.queueChanged.emit(updated);
      if (action === 'edit') this.edit.emit(text);
    } catch (e) {
      const p = problem(e, action === 'send' ? 'The message wasn’t sent'
        : action === 'edit' ? 'The message can’t be edited' : 'The message wasn’t removed');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
      this.refresh.emit();
    } finally {
      this.queueAction.set(null);
    }
  }

  protected async applyMode(): Promise<void> {
    if (this.applyingMode()) return;
    this.applyingMode.set(true);
    try {
      this.queueChanged.emit(await this.api.applyRunMode(this.run().id));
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
    return this.answering.answer(this.run().id, this.agent(), itemId, choice);
  }
}
