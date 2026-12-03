import {
  ChangeDetectionStrategy,
  Component,
  Directive,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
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
import { GwChatMarkdown } from './chat-markdown';
import { GwRunDiff } from './run-diff';
import {
  Entry,
  PermissionOption,
  QuestionOption,
  choiceOf,
  decisionLabel,
  folded,
  isStep,
  lines,
  questionMeta,
  trackerName,
  trackerWhere,
} from './task.data';

/** Each waiting question keeps its own choices until its fieldset leaves the conversation. */
@Directive({ selector: 'fieldset[gwQuestionPicks]', exportAs: 'gwQuestionPicks' })
class GwQuestionPicks {
  readonly labels = signal<ReadonlySet<string>>(new Set());

  pick(label: string, on: boolean): void {
    this.labels.update((now) => {
      const next = new Set(now);
      if (on) next.add(label);
      else next.delete(label);
      return next;
    });
  }
}

/**
 * A run's conversation (kit task.html, `gw-timeline`): what the person sent, what the agent said and did, and what it
 * asks, with the answers the person gives right here; last, its calls that wait in Approvals, each with Review there,
 * or a working line while the agent works. Tool calls in a row fold into one line that opens to them.
 * Messages render Markdown from the core's masked text. Commands and permission requests keep their literal text.
 */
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
    GwRunDiff,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-timeline' },
  templateUrl: './run-timeline.html',
  // The steps of an opened row stand clear of its summary: the kit's timeline has no nested variant.
  styles: `:host .gw-timeline { margin-block-start: var(--gw-space-3); }
    .gw-timeline__diagnostic { white-space: pre-wrap; overflow-wrap: anywhere; }`,
})
export class GwRunTimeline {
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  protected readonly time = inject(TimeService);

  readonly entries = input.required<readonly Entry[]>();
  readonly run = input.required<Run>();
  readonly agent = input.required<string>();
  readonly account = input('');
  /** Messages only: the agent's steps stay out. */
  readonly messagesOnly = input(false);
  /** The run's calls of its endpoints that wait in Approvals. */
  readonly calls = input<readonly ApprovalItem[]>([]);
  /** Waiting items to choose from when the message box can reply to several. */
  readonly replyChoices = input<readonly string[]>([]);
  readonly reply = output<string>();
  /** View diff of a step that changed files. */
  readonly diff = output<HTMLElement>();

  protected readonly lines = lines;
  /** When the first of the waiting calls was made. */
  protected readonly callsAt = computed(
    () => this.calls().map((c) => c.requestedAt).sort()[0] ?? null,
  );
  protected readonly decisionLabel = decisionLabel;
  protected readonly choiceOf = choiceOf;
  protected readonly shown = computed(() =>
    folded(this.messagesOnly() ? this.entries().filter((e) => !isStep(e)) : this.entries()),
  );
  /** The agent works and waits for nobody: its turn goes on even when nothing new shows for a while. */
  protected readonly working = computed(() => {
    const r = this.run();
    return (
      (r.state === 'starting' || r.state === 'working') &&
      !r.waiting &&
      !r.approvals &&
      !this.calls().length
    );
  });
  protected readonly tracker = computed(() => trackerName(this.run().trackerKind));
  protected readonly where = computed(() => trackerWhere(this.run().trackerKind));
  /** The first request or question that waits: `#tk-waiting` takes the person there. */
  protected readonly waiting = computed(
    () =>
      this.entries().find(
        (e) => (e.kind === 'permission' || e.kind === 'question') && e.state === 'waiting',
      )?.id ?? null,
  );
  /** The request or question being answered: its buttons wait. */
  protected readonly busy = signal<string | null>(null);
  protected readonly questionMeta = questionMeta;

  /** The picks in the order the agent offered them, one per line. */
  protected sendPicked(itemId: string, options: readonly QuestionOption[], selected: ReadonlySet<string>): void {
    const picks = options.filter((o) => selected.has(o.label)).map((o) => o.label);
    if (picks.length) void this.choose(itemId, picks.join('\n'));
  }

  protected async decide(itemId: string, option: PermissionOption): Promise<void> {
    if (this.busy()) return;
    this.busy.set(itemId);
    try {
      await this.api.decide(this.run().id, itemId, option.id);
    } catch (e) {
      const p = problem(e, 'The answer wasn’t sent');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.busy.set(null);
    }
  }

  protected async choose(itemId: string, choice: string): Promise<void> {
    if (this.busy()) return;
    this.busy.set(itemId);
    try {
      await this.api.answer(this.run().id, itemId, choice);
      this.toasts.show({ title: 'Answer sent', body: `${this.agent()} goes on with your answer.` });
    } catch (e) {
      const p = problem(e, 'The answer wasn’t sent');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.busy.set(null);
    }
  }
}
