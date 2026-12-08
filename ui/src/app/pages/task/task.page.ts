import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { isApiError } from '../../core/api/api-error';
import { ApprovalItem } from '../../core/api/approvals.api';
import {
  CloseReport,
  DevelopmentApi,
  HandOffPlan,
  HandedOff,
  Issue,
  LocalMerge,
  Run,
  RunApproval,
  RunDiff,
  RunItem,
  RunPreview,
  RunStageId,
  WorkProfile,
  SwitchContext,
} from '../../core/api/development.api';
import { Env } from '../../core/api/types';
import { DesktopBridge, OpenInApp, RunBrowserPick } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwCopy } from '../../kit/copy';
import { GwToggle } from '../../kit/disclosure';
import { clientName, GwClientMark } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { GwSearchClearButton } from '../../kit/search';
import { GwTabs } from '../../kit/tabs';
import { ToastService } from '../../kit/toast.service';
import { runCard } from '../tasks/agents-at-work';
import { GwIssueStatus } from '../tasks/issue-status';
import { issueKind, priorityMark, statusTone } from '../tasks/issues.data';
import { openTrackerPage, problem } from '../tasks/trackers.data';
import { GwAgentAccountPicker } from './agent-account-picker';
import { GwBranchBadge } from './branch-badge';
import { GwRunComposer, Refusal } from './run-composer';
import { fullQueue } from './full-queue';
import { ReviewBranches } from './review-branch-action';
import { ReviewAction, reviewOf } from './run-review';
import { GwRunChanges } from './run-changes';
import { GwRunDiff } from './run-diff';
import { GwRunSubagents } from './run-subagents';
import { GwRunStages, stagesSaved } from './run-stages';
import { AskAnswer, GwRunStageCard, stageAsk, testPlanAsk } from './run-stage-card';
import { GwRunTaskFile } from './stage-report';
import { GwRunHandOff } from './run-hand-off';
import { pictureSrc } from './attachment-image';
import { AgentAsk, GwRunAsks } from './run-asks';
import { GwRunStart } from './run-start';
import { GwTaskVerification } from './task-verification-card';
import { GwRunTimeline } from './run-timeline';
import { verificationProgress, VerificationTarget } from './run-verification';
import { GwRunBrowser } from './run-browser-panel';
import { GwTicketDescription } from './ticket-description';
import {
  MODES,
  StartChoice,
  Working,
  accountOf,
  active,
  canContinueStage,
  canStopRun,
  pausedProfile,
  conversation,
  filesOf,
  folded,
  handOffSteps,
  latestOf,
  latestMessageOf,
  matchingFiles,
  modelLine,
  openingRun,
  othersStay,
  ownChecksOf,
  phaseOf,
  planOf,
  planning,
  pullRequestLeftOut,
  resumable,
  runsOfIssue,
  stageWait,
  startChoices,
  stepsOf,
  taskClosed,
  took,
  trackerName,
  subagentsOf,
  usageLimit,
  withResults,
  workingOf,
} from './task.data';
import { closePart, environmentCases } from './close-stage';
import { appAnchor } from '../clients/clients-view';

/** Other tools, including shell commands, can write to the worktree. */
const READ_ONLY_TOOLS = new Set(['read', 'search', 'fetch', 'think']);
/** How close to its end, in pixels, the page still counts as showing the newest entry. */
const NEAR_END = 80;
const DIFFS_PER_BATCH = 20;

/**
 * Hand off can still be opened, so its plan is worth reading: in Review, on a partial hand-off, or when the pull request
 * was left out. On Close the hand-off is done and nothing there opens it again.
 */
function handOffOpens(r: Run): boolean {
  if (r.pipeline?.stage === 'close') return false;
  return phaseOf(r) === 'review' || !!r.handoff?.partial || (r.state === 'handed-off' && pullRequestLeftOut(r.handoff));
}

/** An action of the page under way: its button shows a spinner, and the other actions wait for it. */
type Busy = 'skip-review' | 'skip-verification' | 'interrupt' | 'stop' | 'discard' | 'resume' | Exclude<AskAnswer, 'hand-off'>;

interface ReplyTarget {
  readonly itemId: string;
  readonly label: string;
  readonly refusal?: Refusal;
}

/**
 * A task (kit task.html): one issue and the agent run on it, from the start to the hand-off. A one-line stepper in the
 * header says where the run is, and each stage shows one thing to do. The first column holds the conversation (the
 * issue before a run) with the message box under it; the second holds what the person checks: the plan, the changes,
 * the review with its Hand off, what the hand-off did, and the run with its details folded. The header keeps the issue,
 * its status, the stepper and at most one action of the stage; the rest wait under More actions. On smaller screens
 * the conversation comes first. The whole page scrolls, with the second column in view and the message box on the
 * window's edge; the header leaves while it scrolls down and comes back as soon as it scrolls up. The run's events say
 * when to read its new items; no text comes with them. An issue's runs show as tabs in the header, from its first run on,
 * ended by New run with the start again; the header's stepper and actions and everything under the tabs are the
 * selected run's.
 *
 * Route: `/tasks/task?connection=&key=` (an issue key may hold a slash or a `#`), `&agent=&account=` from Tasks' Start
 * menu, `&run=` for the run in view (`new` for one being prepared); `#tk-reply`, `#tk-waiting` and `#tk-review` take
 * the keyboard to the answer, the request or the review.
 */
@Component({
  selector: 'gw-task-page',
  imports: [
    NgTemplateOutlet,
    RouterLink,
    GwIcon,
    GwMenu,
    GwMenuTrigger,
    GwToggle,
    GwCopy,
    GwIssueStatus,
    GwDialog,
    GwDialogClose,
    GwSearchClearButton,
    GwTabs,
    GwClientMark,
    GwBranchBadge,
    GwAgentAccountPicker,
    GwRunTimeline,
    GwRunAsks,
    GwRunBrowser,
    GwRunComposer,
    GwRunStart,
    GwRunHandOff,
    GwRunChanges,
    GwRunDiff,
    GwRunSubagents,
    GwRunStages,
    GwTaskVerification,
    GwRunStageCard,
    GwRunTaskFile,
    GwTicketDescription,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page', '[style.--gw-page-head-size]': 'headSize()' },
  templateUrl: './task.page.html',
  styles: `
    .diff-search { width: auto; margin: 0 var(--gw-space-5) var(--gw-space-2); }
    .switch-summary { white-space: pre-wrap; }
    .tk-chat-heading { flex: 1 1 12rem; }
    .tk-chat-preview__text {
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 3;
      overflow: hidden;
      overflow-wrap: anywhere;
      white-space: pre-line;
      margin: var(--gw-space-1) 0 0;
    }
    @media (min-width: 1280px) {
      .gw-split:not(.tk-split--browser) > .gw-split__list {
        padding-inline-end: var(--gw-space-3);
        padding-block-end: var(--gw-space-3);
      }
      /* Keep the sticky composer's background inside the conversation so the last sidebar card stays clickable. */
      .gw-split:not(.tk-split--browser) > .gw-split__detail > .gw-composer--sticky::before { content: none; }
    }
    /* The run's browser open: beside the conversation at any width, as tall as the window, the cards out of sight. */
    .tk-split--browser { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-items: start; }
    .tk-split--browser > .gw-split__list {
      position: sticky;
      inset-block-start: calc(var(--gw-page-head-cover, 0px) + var(--gw-space-3));
      block-size: calc(100dvh - var(--gw-layout-titlebar-height) - 2 * var(--gw-space-3) - var(--gw-page-head-cover, 0px));
      overflow: hidden;
    }
    .tk-split--browser > .gw-split__list > :not(gw-run-browser) { display: none; }
  `,
})
export class TaskPage {
  private readonly api = inject(DevelopmentApi);
  protected readonly store = inject(DevelopmentStore);
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);
  protected readonly time = inject(TimeService);
  /** An agent's row on AI apps, where its accounts are. */
  protected readonly appAnchor = appAnchor;
  private readonly events = inject(EventStream);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly fragment = toSignal(this.route.fragment, { initialValue: null });
  private readonly stopDialog = viewChild.required<GwDialog>('stopDlg');
  private readonly switchDialog = viewChild.required<GwDialog>('switchDlg');
  private readonly discardDialog = viewChild.required<GwDialog>('discardDlg');
  private readonly diffDialog = viewChild.required<GwDialog>('diffDlg');
  private readonly exceptionDialog = viewChild.required<GwDialog>('exceptionDlg');
  protected readonly exceptions = signal<{target: VerificationTarget; tree: string; items: readonly string[]; error?: string} | null>(null);
  private readonly bypassDialog = viewChild.required<GwDialog>('bypassDlg');
  private readonly handoffDialog = viewChild.required<GwDialog>('handoffDlg');
  private readonly composer = viewChild(GwRunComposer);
  private readonly runBrowser = viewChild(GwRunBrowser);
  /** The run's browser shows as a column beside the conversation. */
  protected readonly browserOpen = computed(() => this.runBrowser()?.open() ?? false);
  /** The conversation's column: it ends with the message box. */
  private readonly column = viewChild<ElementRef<HTMLElement>>('column');
  private readonly handoffForm = viewChild(GwRunHandOff);
  private readonly taskFile = viewChild(GwRunTaskFile);
  /** The agent's target for a hand-off opened before its plan was read: the form takes it once it shows. */
  private pendingTarget: { readonly target?: string } | null = null;
  /** The start box: its Run card and options show in the second column. */
  protected readonly startForm = viewChild(GwRunStart);
  protected readonly stageSettings = viewChild('currentStages', {read: GwRunStages});
  private readonly head = viewChild.required<ElementRef<HTMLElement>>('head');
  private readonly pageEl: HTMLElement = inject(ElementRef).nativeElement;
  private readonly destroyRef = inject(DestroyRef);
  /** The header is out of the way while the page scrolls down (kit `gw-page__head`). */
  protected readonly away = signal(false);
  /** Its height: the sticky sidebar stays under it while it shows. */
  protected readonly headSize = signal<string | null>(null);

  readonly connection = input<string | undefined>();
  readonly key = input<string | undefined>();
  /** Start with this agent and account: Tasks' Start agent menu. */
  readonly agent = input<string | undefined>();
  readonly account = input<string | undefined>();
  /** The run in view, by its id, or `new` for another run being prepared. */
  readonly runParam = input<string | undefined>(undefined, { alias: 'run' });

  protected readonly issue = signal<Issue | null>(null);
  protected readonly issueReadAt = signal<string | null>(null);
  /** The Run card's On start row, as the connection's settings for runs say; none for a tracker without statuses. */
  protected readonly onStart = signal<string | null>(null);
  protected readonly items = signal<readonly RunItem[]>([]);
  protected readonly itemsLoaded = signal(false);
  protected readonly itemsError = signal<{
    readonly title: string;
    readonly detail: string;
  } | null>(null);
  protected readonly preview = signal<RunPreview | null>(null);
  protected readonly previewError = signal<{
    readonly title: string;
    readonly detail: string;
  } | null>(null);
  protected readonly reading = signal(false);
  protected readonly diff = signal<RunDiff | null>(null);
  protected readonly diffError = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly plan = signal<HandOffPlan | null>(null);
  protected readonly planError = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly apps = signal<readonly OpenInApp[]>([]);
  /** The run's endpoint calls that wait in Approvals. */
  protected readonly waitingCalls = signal<readonly ApprovalItem[]>([]);
  /** The plan's steps, folded in Review. */
  protected readonly planOpen = signal(false);
  protected readonly busy = signal<Busy | 'switch' | null>(null);
  /** A change in Stages of this run is being saved; on its own, so it never waits for the actions above. */
  protected readonly savingStages = signal(false);
  private readonly publishing = signal<readonly string[]>([]);
  protected readonly publicationPending = computed(() => this.publishing().includes(this.run()?.id ?? ''));
  protected readonly switchReview = signal<Run | null>(null);
  protected readonly switchAccount = signal('');
  protected readonly includeSummary = signal(true);
  protected readonly switchContext = signal<SwitchContext | null>(null);
  protected readonly switchContextError = signal(false);
  private switchContextReads = 0;
  private readonly focusAfterSwitch = signal<Run | null>(null);

  private seq = 0;
  /** The opening review already covers edits in this part of the conversation history. */
  private initialSeq = 0;
  private issueReads = 0;
  private following: string | null = null;
  private itemRead: { again: boolean } | null = null;
  private arrived: string | null = null;
  /** Only a run opened in Review gets an automatic landing there. */
  private openingReview = false;
  /** The run whose conversation was taken to its newest entry when it showed. */
  private shownEnd: string | null = null;
  /** The folded conversation was open at the last auto-scroll: opening it is no new entry to follow. */
  private chatShown = false;
  /** The issue the start review's state belongs to, and its reads: the last one wins. */
  protected readonly workProfile = signal<WorkProfile>('standard');
  private previewOf = '';
  protected readonly previewRequest = signal<{ agent?: string; account?: string; folderIds?: readonly string[] }>({});
  protected readonly baseBranches = signal<Readonly<Record<string, string>>>({});
  private previewReads = 0;
  private diffRead: { again: boolean } | null = null;
  private bypassAnswer: ((yes: boolean) => void) | null = null;

  protected readonly canStopRun = canStopRun;
  protected readonly resumable = resumable;
  protected readonly pausedProfile = pausedProfile;
  protected readonly keyText = computed(() => this.key() ?? '');
  /** The issue's runs that aren't discarded, oldest first. */
  protected readonly runs = computed(() => runsOfIssue(this.store.runs(), this.connection() ?? '', this.keyText()));
  /** The run tab chosen, as the address names it until another is chosen; another issue starts from its address. */
  private readonly chosen = linkedSignal({
    source: () => [this.runParam(), this.connection(), this.key()] as const,
    computation: ([run]) => run ?? null,
  });
  /** Start another run's New run tab is in view: the start again, while the other runs go on. */
  protected readonly newRun = computed(() => this.chosen() === 'new');
  /** The last read of the run in view: what its stages left, which the list leaves out. */
  private readonly results = signal<Run | null>(null);
  private resultsRead: { id: string; again: boolean } | null = null;
  /**
   * The run in view: the one chosen, else the one the task opens with, with what its stages left. An id of no run of
   * this issue falls back.
   */
  protected readonly run = computed(() => {
    if (this.newRun()) return null;
    const runs = this.runs();
    const r = runs.find((x) => x.id === this.chosen()) ?? openingRun(runs);
    return r && withResults(r, this.results());
  });
  /** A summary can advance before the request for its full plan and verdict returns. */
  protected readonly planDetailsCurrent = computed(() => {
    const run = this.run();
    const read = this.results();
    if (!read?.pipeline || read.id !== run?.id) return true;
    return read.seq >= run.seq && read.version >= run.version && read.pipeline.stage === run.pipeline?.stage
      && read.pipeline.waiting === run.pipeline?.waiting && read.agentGeneration === run.agentGeneration;
  });
  /** Discard removes the worktree but keeps the conversation alongside the next run's setup. */
  protected readonly conversationRun = computed(() => {
    const current = this.run();
    if (current) return current.state === 'changed' ? null : current;
    if (this.newRun()) return null;
    return this.store.runs()?.filter(r => r.connectionId === this.connection() && r.key === this.key()
      && r.state === 'discarded').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
  });
  /** The runs as tabs, which New run ends: whenever the issue has a run. */
  protected readonly tabs = computed(() => {
    const runs = this.runs();
    if (!runs.length) return null;
    return runs.map((r) => {
      const card = runCard(r, this.store.agents());
      return { id: `tk-run-${r.id}`, card, ended: card.status.rank === 5 ? (r.endedAt ?? r.updatedAt) : null };
    });
  });
  protected readonly selectedTab = computed(() => {
    const r = this.run();
    return this.newRun() ? 'tk-run-new' : r ? `tk-run-${r.id}` : null;
  });
  /** Dialogs name the run they act on when the issue has others. */
  protected readonly several = computed(() => this.runs().length > 1);
  /** "Codex's run on ORD-482 stays as it is.": what a discard or a hand-off leaves alone. */
  protected readonly othersNote = computed(() => {
    const r = this.run();
    const others = (this.tabs() ?? []).filter((t) => t.card.run.id !== r?.id).map((t) => t.card.agent);
    return r ? othersStay(r.key, others) : '';
  });
  /** What another run's start leaves alone: the runs there are. */
  protected readonly startOthers = computed(() => {
    const n = this.newRun() ? this.runs().length : 0;
    return !n ? '' : n === 1 ? 'Its other run stays as it is.' : `Its other ${n} runs stay as they are.`;
  });
  private readonly queue = fullQueue(this.run);
  private readonly lastSwitch = computed(() => this.items().map(i => i.kind).lastIndexOf('agent-switch'));
  private readonly agentItems = computed(() => this.items().slice(this.lastSwitch() + 1));
  protected readonly awaitingMessage = computed(() => {
    const r = this.run();
    return (r?.state === 'idle' || r?.state === 'ready') && (r.needsContext ??
      (this.lastSwitch() !== -1 && !this.agentItems().some(i => i.kind === 'user')));
  });
  /** Null until the runs are read. */
  protected readonly phase = computed(() =>
    this.store.runs() === null ? null : this.awaitingMessage() ? 'work' : phaseOf(this.run()),
  );
  private readonly connectionInfo = computed(
    () => this.store.connections()?.find((c) => c.id === this.connection()) ?? null,
  );
  protected readonly trackerKind = computed(
    () =>
      this.run()?.trackerKind ??
      this.preview()?.trackerKind ??
      this.connectionInfo()?.kind ??
      'jira',
  );
  protected readonly tracker = computed(() => trackerName(this.trackerKind()));
  protected readonly title = computed(
    () => this.issue()?.title ?? this.run()?.title ?? this.preview()?.title ?? this.keyText(),
  );
  protected readonly issueUrl = computed(
    () => this.issue()?.url ?? this.run()?.url ?? this.preview()?.url ?? null,
  );
  protected readonly status = computed(() => {
    const i = this.issue();
    return i?.status ? { text: i.status, tone: statusTone(i) } : null;
  });
  /** "Payments · Bug". */
  protected readonly kind = computed(() => {
    const i = this.issue();
    return i ? issueKind(i) : '';
  });
  /** GitHub's Issue row: "Open, assigned to alex". */
  protected readonly issueLine = computed(() => {
    const i = this.issue();
    return !i ? '' : i.assignee ? `${i.status}, assigned to ${i.assignee}` : i.status;
  });
  protected readonly priority = computed(() => {
    const p = this.issue()?.priority;
    return p ? { text: p, mark: priorityMark(p) } : null;
  });
  protected readonly agentInfo = computed(
    () => this.store.agents()?.find((a) => a.id === this.conversationRun()?.agent) ?? null,
  );
  protected readonly agentName = computed(() => this.agentInfo()?.name ?? clientName(this.conversationRun()?.agent ?? ''));
  protected readonly runAccount = computed(() => {
    const r = this.conversationRun();
    return r ? accountOf(this.store.agents(), r.agent, r.accountId) : null;
  });
  protected readonly entries = computed(() => {
    const r = this.conversationRun();
    if (!r) return [];
    // A finished turn appears at the end of its conversation during review.
    const finished = this.phase() === 'review' ? (r.endedAt ?? r.updatedAt) : null;
    const summaryId = finished && this.itemsLoaded() && !this.itemsError() ? this.review().summaryItemId : null;
    return conversation(this.items(), r.mode, finished, this.store.agents(), this.queue(), r.state === 'working', summaryId);
  });
  private readonly selectedReply = signal<string | null>(null);
  private readonly replyTargets = computed(() => {
    const targets: ReplyTarget[] = [];
    if (this.run()?.state !== 'working') return targets;
    for (const e of this.entries()) {
      if (e.kind === 'agent-switch') {
        targets.length = 0;
      } else if (e.kind === 'question' && e.state === 'waiting') {
        targets.push({ itemId: e.itemId, label: `Answering “${e.text}”` });
      } else if (e.kind === 'permission' && e.state === 'waiting') {
        const deny = e.options.find(o => o.kind === 'reject_once');
        if (deny) {
          targets.push({
            itemId: e.itemId,
            label: `Refusal note for “${e.mcpAction || e.command || e.paths.join(', ') || e.title}”`,
            refusal: { itemId: e.itemId, optionId: deny.id, plan: e.action === 'switch_mode' },
          });
        }
      }
    }
    return targets;
  });
  /** Questions take priority until the person chooses another waiting item. */
  protected readonly replyTarget = computed<ReplyTarget | undefined>(() => {
    const targets = this.replyTargets();
    return targets.find(t => t.itemId === this.selectedReply()) ?? targets.find(t => !t.refusal) ?? targets[0];
  });
  protected readonly replyChoices = computed(() => {
    const targets = this.replyTargets();
    return targets.length > 1 ? targets.map(t => t.itemId) : [];
  });
  /** The agent's requests and its calls in Approvals that wait for the person. */
  protected readonly approvals = computed(
    () =>
      this.entries().filter((e) => e.kind === 'permission' && e.state === 'waiting').length +
      this.waitingCalls().length,
  );
  /** What the agent does now, the conversation's last line; null when it doesn't work or waits for the person. */
  protected readonly working = computed<Working | null>(() => {
    const r = this.run();
    if (!r || (r.state !== 'starting' && r.state !== 'working') || this.verification()) return null;
    if (r.waiting || r.approvals || this.approvals() || this.replyTarget()) return null;
    if (r.state === 'starting') return { starting: true, now: null, agents: [] };
    return { starting: false, ...workingOf(this.agentItems()) };
  });
  /** The separate reviewer can still be running after the main agent has finished its turn. */
  protected readonly reviewingPlan = computed(() => {
    const r = this.run();
    const p = r?.pipeline;
    return !!r && active(r) && p?.stage === 'plan-review' && !p.waiting &&
      p.stages.some(s => s.id === 'plan-review' && s.outcome === 'working');
  });
  protected readonly verification = computed(() => verificationProgress(this.run()));
  protected readonly planned = computed(() => planOf(this.agentItems()));
  /** Where the read of the conversation stands: the steps, own checks and summary come from it. */
  protected readonly itemsState = computed(() => (this.itemsError() ? 'error' : this.itemsLoaded() ? 'ready' : 'loading'));
  /**
   * The commands of the agent's tests, lint, types and build on Implementation, from its conversation: in a later
   * round only those since the work of the round before was reported.
   */
  protected readonly ownChecks = computed(() => {
    const p = this.run()?.pipeline;
    if (p?.stage !== 'implementation') return [];
    const before = (p.stages.find((s) => s.id === 'implementation')?.parts ?? [])
      .filter((x) => x.round < p.round && x.endedAt).map((x) => x.endedAt!).sort();
    return ownChecksOf(this.entries(), before.at(-1) ?? null);
  });
  /**
   * The agent's first question or request that waits, on a run with stages: the page's alert answers it and the
   * conversation only says that it waits. A run started before stages answers it in its conversation.
   */
  protected readonly agentAsks = computed<AgentAsk | null>(() => {
    const r = this.run();
    if (!r?.pipeline || r.state !== 'working') return null;
    let first: AgentAsk | null = null;
    for (const e of this.entries()) {
      if (e.kind === 'agent-switch') first = null;
      else if (!first && (e.kind === 'question' || e.kind === 'permission') && e.state === 'waiting') first = e;
    }
    return first;
  });
  /** The run's calls of its endpoints that wait in Approvals while its agent works. */
  protected readonly calls = computed(() => (this.run()?.state === 'working' ? this.waitingCalls() : []));
  /**
   * How many calls wait in Approvals when nothing else of the agent does, on a run with stages: the alert says it, and
   * the stage's card has their rows with Review.
   */
  protected readonly callsAsk = computed(() => (this.run()?.pipeline && !this.agentAsks() ? this.calls().length : 0));
  /** Start collapsed unless the person previously chose to keep the conversation open. */
  protected readonly chatOpen = signal(false);
  protected readonly foldsChat = computed(() => !!this.conversationRun()?.pipeline);
  protected readonly latestMessage = computed(() => latestMessageOf(this.entries(), this.agentName()));
  /** "Claude Code asked you a question · 14:27". */
  protected readonly latest = computed(() => {
    const calls = this.conversationRun()?.state === 'working' ? this.waitingCalls() : [];
    return latestOf(this.entries(), this.agentName(), calls.map((c) => c.requestedAt).sort()[0] ?? null);
  });
  /** "14 entries": the rows of the opened conversation, the one of its waiting calls too. None: nothing to open. */
  protected readonly entryTotal = computed(
    () => folded(this.entries()).length + Number(this.reviewingPlan()) + Number(!!this.verification())
      + (this.conversationRun()?.state === 'working' && this.waitingCalls().length ? 1 : 0),
  );
  /** When the latest entry was: "14:27" today, "Sep 25 at 17:12" another day. */
  protected latestAt(at: string): string {
    return this.time.date(at) === 'Today' ? this.time.clock(at) : `${this.time.date(at)} at ${this.time.clock(at)}`;
  }
  /** Since when the agent waits for the person: its question, its request, or the first of its calls in Approvals. */
  protected readonly waitingSince = computed(() => {
    const asked = this.entries().filter((e) => (e.kind === 'question' || e.kind === 'permission') && e.state === 'waiting');
    return asked.at(-1)?.at ?? this.waitingCalls().map((c) => c.requestedAt).sort()[0] ?? null;
  });
  protected readonly subagents = computed(() => subagentsOf(this.agentItems()));
  protected readonly review = computed(() => reviewOf(this.items(), this.plan()));
  /**
   * The next messages the summary suggests in Review; Hand off is the Review card's own action. On Close the work is
   * handed off and merged: a turn GateRook asked for ends there, and testing or walking through it again isn't next.
   */
  protected readonly suggestions = computed(() =>
    this.phase() === 'review' && this.run()?.pipeline?.stage !== 'close' && this.itemsLoaded() && !this.itemsError()
      ? this.review().actions.filter(a => a.kind !== 'handoff') : [],
  );
  /** The pull request target the agent suggested for the hand-off, if any. */
  protected readonly handOffTarget = computed(() => this.review().actions.find(a => a.kind === 'handoff')?.target);
  /** What a hand-off did: the run was handed off, or a hand-off stopped partway on a run that keeps its worktree. */
  protected readonly handOff = computed(() => {
    const r = this.run();
    return r?.handoff && (r.state === 'handed-off' || (r.handoff.partial && r.state !== 'changed')) ? r.handoff : null;
  });
  protected readonly handOffSteps = computed(() => {
    const r = this.run();
    const h = this.handOff();
    return r && h ? handOffSteps(r.key, h, null, null).map(step => step[0].toUpperCase() + step.slice(1)) : [];
  });
  /** The hand-off left the pull request out: the card offers to open it, or the agent's merge. */
  protected readonly leftOut = computed(() => pullRequestLeftOut(this.handOff()));
  /** The pull request of a one-folder hand-off, and the folder the desktop opens it by. */
  protected readonly pullRequest = computed(() => {
    const repo = this.handOff()?.repositories?.length === 1 ? this.handOff()!.repositories![0] : null;
    return repo?.pullRequestUrl
      ? { folderId: repo.id, number: /\/pull\/(\d+)\/?$/.exec(repo.pullRequestUrl)?.[1] ?? null } : null;
  });
  protected readonly files = computed(() => filesOf(this.diff()));
  protected readonly diffQuery = signal('');
  private readonly diffFileLimit = linkedSignal({ source: this.diffQuery, computation: () => DIFFS_PER_BATCH });
  protected readonly diffMatches = computed(() => matchingFiles(this.files(), this.diffQuery()));
  protected readonly visibleDiffs = computed(() => this.diffMatches().slice(0, this.diffFileLimit()));
  protected readonly changedCount = computed(() => this.diff()?.files.length ?? 0);
  /** "2 files, +34 −6". */
  protected readonly changesText = computed(() => {
    const d = this.diff();
    const n = this.changedCount();
    return `${n} ${n === 1 ? 'file' : 'files'}, +${d?.insertions ?? 0} −${d?.deletions ?? 0}`;
  });
  /** The issue's pictures the start review offers, as the From card shows them. */
  protected readonly pictures = computed(() =>
    (this.preview()?.images ?? []).flatMap((i) => {
      const src = pictureSrc(i);
      return src ? [{ id: i.id, name: i.name, src }] : [];
    }),
  );
  protected readonly steps = computed(() => stepsOf(this.run(), this.awaitingMessage()));
  /**
   * The Stages card is the progress (before the start too, beside the start box), so the header has no stepper then;
   * a run started before stages keeps the stepper.
   */
  protected readonly stagesCard = computed(() => !this.run() || !!this.run()?.pipeline);
  /** The run is on Brief, Plan or Plan review: the first column has the stage's card, the agent has no steps yet. */
  protected readonly planningNow = computed(() => {
    const r = this.run();
    return !!r?.pipeline && planning(r.pipeline.stage) && this.phase() === 'work';
  });
  /**
   * The first column has the card of the stage the run is on: while it plans; on Implementation, with the agent's steps,
   * the changes so far and its own checks; and on Checks, Findings, Hand off and Close, where the checks, what is still
   * open, the package to hand off (or what the hand-off did) and what Close waits for stand.
   */
  protected readonly stageCard = computed(() => {
    const r = this.run();
    const stage = r?.pipeline?.stage;
    if (!r || !stage) return false;
    if (planning(stage)) return this.planningNow();
    return r.state !== 'changed' && r.state !== 'discarded';
  });
  /** What a hand-off did, in the card of its own: for a run without stages, whose Hand off and Close have no card. */
  protected readonly handOffCard = computed(() => (this.run()?.pipeline ? null : this.handOff()));
  /** What the run's stages ask of the person between turns: one alert with the one action that answers it. */
  protected readonly asked = computed(() => stageAsk(this.run(), this.agentName(), this.time, this.issue()?.projectName ?? null));
  /**
   * The agent's own turn stopped at its usage limit: its alert, unless a stage's limit already says it. Once the work is
   * reported the checks run on sessions of their own and the hand-off is GateRook's: the agent's limit waits for the
   * person's next message, and Try again would send one, which takes the run back to Implementation.
   */
  protected readonly mainLimitShown = computed(() => {
    const r = this.run();
    const after = !!r?.pipeline && ['checks', 'findings', 'hand-off', 'close'].includes(r.pipeline.stage);
    return !!r?.worktree && r.state !== 'changed' && !!this.limit() && this.asked()?.wait !== 'limit' && !after;
  });
  /**
   * The one alert of what is asked of the person: the stages' wait, else a test plan whose session stopped. While the
   * agent's own turn stands at its usage limit, that alert's Try again answers a brief, plan or test plan as well.
   */
  protected readonly shownAsk = computed(() => {
    const a = this.asked() ?? testPlanAsk(this.run(), this.agentName(), this.time);
    return a && (a.wait === 'approval' || a.wait === 'limit' || !this.mainLimitShown()) ? a : null;
  });
  /** Try again on the usage limit's alert: the agent takes a message, and no plan waits for the approval. */
  protected readonly retryShown = computed(() => {
    const r = this.run();
    return !!r && this.mainLimitShown() && this.asked()?.wait !== 'approval'
      && (r.state === 'idle' || r.state === 'ready' || resumable(r));
  });
  /**
   * The alert whose action is the primary one, so Send isn't; an alert for a step that can wait leaves it to Send, and
   * so do the agent's question or request and the calls in Approvals, which take the alert's place while they wait.
   */
  protected readonly composerAsk = computed(() => {
    if (this.agentAsks() || this.callsAsk()) return null;
    const a = this.shownAsk();
    return a?.primary ? a.wait : this.retryShown() ? 'usage-limit' : null;
  });
  protected modeSentence(mode: string): string {
    return MODES.find(m => m.id === mode)?.sentence ?? mode;
  }
  protected readonly modelText = computed(() => {
    const r = this.run();
    return r ? modelLine(r) : '';
  });
  protected readonly ended = computed(() => {
    const r = this.run();
    return r ? (r.endedAt ?? r.updatedAt) : null;
  });
  protected readonly ranFor = computed(() => {
    const r = this.run();
    return r && this.ended() ? took(r.createdAt, this.ended()!) : '';
  });
  /** What a run that ended says above its conversation. */
  protected readonly endNote = computed<{
    readonly tone: string;
    readonly icon: string;
    readonly title: string;
    readonly body: string | null;
  } | null>(() => {
    const r = this.run();
    switch (r?.state) {
      case 'failed':
        return { tone: 'danger', icon: 'circle-alert', title: 'The run failed', body: r.error };
      case 'interrupted':
        return {
          tone: 'info',
          icon: 'info',
          title: 'The agent session ended',
          body: 'Send a message to continue this conversation.',
        };
      case 'stopped':
        return {
          tone: 'info',
          icon: 'info',
          title: 'You stopped the run',
          body: 'Send a message to continue in the same worktree.',
        };
      case 'changed':
        return {
          tone: 'danger',
          icon: 'shield-alert',
          title: 'Changed outside GateRook',
          body: "This run was changed outside GateRook, so GateRook doesn't act on it. Its worktree stays where it is.",
        };
      default:
        return null;
    }
  });
  /** Why Interrupt is unavailable, or null while the agent works. */
  protected readonly interruptWhy = computed(() => {
    const r = this.run();
    if (this.awaitingMessage()) return 'The agent is ready for your next message.';
    if (r?.waiting || r?.approvals) return 'Nothing to interrupt: the agent is waiting for you.';
    if (r?.state === 'idle' || r?.state === 'ready') return 'Nothing to interrupt: the agent’s turn has ended.';
    return r?.state === 'starting' ? 'Nothing to interrupt yet: the agent is starting.' : null;
  });
  /** The apps the worktree opens in, as the desktop lists them: the first one is the button's. */
  protected readonly openIn = computed(() => {
    const apps = this.apps();
    return apps.length ? { first: apps[0], all: apps } : null;
  });
  protected readonly choices = computed(() =>
    startChoices(
      this.store.agents(),
      this.store.runs(),
      (iso) => this.time.clock(iso),
      this.time.minute(),
    ),
  );
  protected readonly canSwitch = computed(() => {
    const r = this.run();
    return !!r?.worktree && !taskClosed(r) && (r.state === 'working' || r.state === 'idle' || resumable(r));
  });
  /** The task closed on this run: Close's own result is in, and the run takes no more messages. */
  protected readonly closed = computed(() => taskClosed(this.run()));
  /**
   * The message box goes: a closed task takes no more messages, and the rule the retrospective suggests waits for
   * its two answers alone.
   */
  protected readonly noMessages = computed(() => {
    const r = this.run();
    return !!r && (taskClosed(r) || stageWait(r) === 'rule');
  });
  protected readonly canCompose = computed(() => {
    const r = this.run();
    return !!r && r.id === this.conversationRun()?.id && !this.noMessages()
      && (this.phase() === 'work' || this.phase() === 'review' || resumable(r));
  });
  protected readonly limit = computed(() => usageLimit(this.items(), this.time.minute()));
  protected readonly switchChoices = computed(() => {
    const r = this.switchReview() ?? this.run();
    return this.choices().filter(c => c.agent !== r?.agent || c.accountId !== r?.accountId);
  });
  protected readonly hasAlternative = computed(() => this.switchChoices().some(c => !c.unavailable));
  protected readonly agentPickerNote = computed(() => {
    if (this.store.agentsError()) return 'GateRook couldn’t check the available accounts.';
    if (!this.store.agents()) return 'Checking available accounts…';
    return this.hasAlternative() ? '' : 'No other account is available.';
  });
  protected readonly switchTarget = computed(() =>
    this.switchChoices().find(c => c.accountId === this.switchAccount() && !c.unavailable),
  );
  protected readonly switchStale = computed(() => {
    const reviewed = this.switchReview();
    const current = this.run();
    return !reviewed || current?.id !== reviewed.id || current.version !== reviewed.version;
  });
  protected readonly switchBlocked = computed(() =>
    !this.switchTarget() || this.switchStale() || !!this.busy() || (this.includeSummary() && !this.switchContext()),
  );
  protected readonly host = computed(() => {
    try {
      const h = new URL(this.connectionInfo()?.baseUrl ?? '').host;
      return h === 'api.github.com' ? 'github.com' : h;
    } catch {
      return '';
    }
  });
  /** What a fragment names is there: the start review, or the run's conversation. */
  protected readonly ready = computed(() => {
    const p = this.phase();
    return p === 'start' ? this.preview() !== null : p !== null && this.items().length > 0;
  });
  protected readonly runsError = computed(() => {
    const e = this.store.runsError();
    return e ? problem(e, 'The task didn’t load') : null;
  });
  /** The agent the Bypass permissions warning names: the run's, or the one the start review chose. */
  protected readonly bypassAgent = computed(
    () => (this.run() ? this.agentName() : this.preview()?.agentName) || 'The agent',
  );

  /** Bypass permissions never asks, outside the worktree too: the person confirms it in a warning first. */
  protected readonly confirmBypass = (): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      this.bypassAnswer?.(false);
      this.bypassAnswer = resolve;
      this.bypassDialog().open();
    });

  constructor() {
    void this.store.load();
    void this.store.loadRuns();
    this.desktop.listOpenInApps().then(
      (apps) => this.apps.set(apps),
      () => undefined,
    );

    effect(() => {
      const [c, k] = [this.connection(), this.key()];
      untracked(() => {
        this.issue.set(null);
        void this.readIssue(c, k);
        void this.readStart(c);
      });
    });
    // The run's items: all of them for another run, then those after the last one read.
    effect(() => {
      const id = this.conversationRun()?.id ?? null;
      untracked(() => this.follow(id));
    });
    // Not started: the preview of the agent and account asked for, or the project's defaults, which another run of the
    // issue starts from. The page stays when only its query changes, so another issue starts with nothing of the last
    // one's start review.
    effect(() => {
      const of = `${this.connection()}\n${this.key()}`;
      const [phase, fresh, agent, account] = [this.phase(), this.newRun(), this.agent(), this.account()];
      this.store.agents();
      untracked(() => {
        if (of !== this.previewOf) {
          this.previewOf = of;
          this.resetPreview();
        }
        if (phase === 'start' && !this.preview() && !this.reading())
          void (fresh ? this.readPreview() : this.readPreview(agent, account));
      });
    });
    // Conversation text and updates to other runs also refresh the shared list. Only a new
    // run or phase needs a worktree scan here. New tool activity is handled by pull().
    let previous: Run | null = null;
    effect(() => {
      const r = this.run();
      const phaseChanged = r?.id !== previous?.id || r?.state !== previous?.state ||
        r?.agentGeneration !== previous?.agentGeneration;
      const planChanged = phaseChanged || r?.version !== previous?.version ||
        r?.seq !== previous?.seq || r?.handoff?.partial !== previous?.handoff?.partial;
      // A stage's result comes with a stage that moves or an entry in the conversation.
      const [p, q] = [r?.pipeline, previous?.pipeline];
      const stagesChanged = planChanged || p?.stage !== q?.stage || p?.done !== q?.done || p?.round !== q?.round ||
        p?.waiting !== q?.waiting;
      previous = r;
      untracked(() => {
        if (!r || r.state === 'changed') return;
        if (r.pipeline && stagesChanged) void this.readResults(r.id);
        if (phaseChanged) void this.readDiff(r.id);
        if (planChanged && handOffOpens(r)) void this.readPlan(r.id);
      });
    });
    const offs = [
      this.events.on('development.run', (e) => {
        if (e.runId !== this.conversationRun()?.id) return;
        void this.pull();
        // The plan review and checks work in sessions of their own: one that starts or ends changes neither the run's state nor
        // its conversation, so only the run's own read says how far each check is.
        const r = this.run();
        // So do Close's reads of the pull request and CI, which change no more than its line on a handed-off run.
        const stage = r?.pipeline?.stage;
        if (r?.id === e.runId && (stage === 'plan-review' || stage === 'checks' || stage === 'hand-off' || stage === 'close')) void this.readResults(r.id);
      }),
      // A call of the run's endpoints waits in Approvals, or was decided.
      this.events.on('approval.requested', () => void this.readCalls()),
      this.events.on('approval.resolved', () => void this.readCalls()),
      // An external editor can change the worktree without a run event.
      this.onFocus(() => {
        this.catchUp();
        if (this.following && (this.phase() === 'work' || this.phase() === 'review'))
          void this.readDiff(this.following);
      }),
    ];
    inject(DestroyRef).onDestroy(() => offs.forEach((off) => off()));
    // A chat's auto-scroll: a working run opens at its newest entry, and a page that shows the conversation's end
    // keeps showing it as entries arrive. A person who scrolled up, or opened steps to read, stays there: the place
    // is measured before the new entries are drawn.
    effect(() => {
      this.waitingCalls();
      const id = this.phase() === 'work' && this.entries().length ? this.run()!.id : null;
      // A run with stages opens at its top, where what is asked of the person is: its folded conversation moves nothing,
      // opening it keeps the page where it is, and once open it follows new entries only while the page shows its end.
      if (this.foldsChat()) {
        const open = this.chatOpen();
        this.shownEnd = id;
        if (!open || !this.chatShown) {
          this.chatShown = open;
          return;
        }
      }
      const end = id ? this.end() : null;
      const opening = id !== this.shownEnd;
      if (!end || (!opening && Math.abs(end.below) >= NEAR_END)) return;
      const scrollTop = end.main.scrollTop;
      this.shownEnd = id;
      afterNextRender(() => {
        if (end.main.scrollTop === scrollTop) this.toNewest(opening ? 0 : end.below);
      }, { injector: this.injector });
    });
    effect(() => {
      const target = this.focusAfterSwitch();
      if (!target) return;
      const run = this.run();
      if (run?.id === target.id && run.agentGeneration === target.agentGeneration && run.state === 'starting') return;
      this.focusAfterSwitch.set(null);
      if (run?.id !== target.id || run.agentGeneration !== target.agentGeneration || !this.awaitingMessage()) return;
      afterNextRender(() => {
        const current = this.run();
        const active = this.doc.activeElement;
        const dialog = this.switchDialog().element;
        if (current?.id === target.id && current.agentGeneration === target.agentGeneration && this.awaitingMessage()
            && !dialog.open && (!active || active === this.doc.body || dialog.contains(active)
              || active.matches('[aria-controls="tk-switch"], [aria-controls="tk-reply-agent"]'))) {
          this.composer()?.focusAfterSwitch();
        }
      }, { injector: this.injector });
    });
    // A review opens after its complete history is rendered. Other links keep their own destinations.
    effect(() => {
      const f = this.fragment();
      if (this.phase() === 'review' && !this.run()?.pipeline && (!f || f === 'tk-review')) {
        if ((this.itemsLoaded() || this.itemsError()) && (this.openingReview || f) && this.arrived !== 'tk-review') {
          untracked(() => this.arrive('tk-review', !!f));
        }
      } else if (f && this.ready() && f !== this.arrived) {
        untracked(() => this.arrive(f));
      }
    });
    effect(() => {
      const form = this.handoffForm();
      const pending = this.pendingTarget;
      if (!form || !pending) return;
      this.pendingTarget = null;
      untracked(() => form.suggestTarget(pending.target));
    });
    afterNextRender(() => this.watchScroll());
  }

  /**
   * The page scrolls in the shell's main: the header leaves while it scrolls down past it and comes back as soon as it
   * scrolls up. 4px of travel counts as a direction, so a slow wheel doesn't flicker it.
   */
  private watchScroll(): void {
    const main = this.pageEl.closest<HTMLElement>('.gw-shell__main');
    if (!main) return;
    const head = this.head().nativeElement;
    let size = head.offsetHeight;
    let last = main.scrollTop;
    const sized = new ResizeObserver(() => {
      size = head.offsetHeight;
      this.headSize.set(`${size}px`);
    });
    const scrolled = (): void => {
      const y = main.scrollTop;
      if (y > size && Math.abs(y - last) < 4) return;
      // A run opened from its tab may scroll the page: the tabs stay while one has the keyboard.
      this.away.set(y > size && y > last && !this.doc.activeElement?.closest('.gw-page-header__tabs'));
      last = y;
    };
    sized.observe(head);
    // A delayed history response must not take the view or keyboard back from someone already using the page.
    const interacted = () => {
      if (!this.openingReview) return;
      this.openingReview = false;
      if (this.fragment() === 'tk-review') this.arrived = 'tk-review';
    };
    const interactions = ['wheel', 'pointerdown', 'keydown'] as const;
    for (const event of interactions) main.addEventListener(event, interacted, { passive: true });
    main.addEventListener('scroll', scrolled, { passive: true });
    this.destroyRef.onDestroy(() => {
      sized.disconnect();
      main.removeEventListener('scroll', scrolled);
      for (const event of interactions) main.removeEventListener(event, interacted);
    });
  }

  private async readIssue(connection: string | undefined, key: string | undefined): Promise<void> {
    const read = ++this.issueReads;
    if (!connection || !key) return;
    try {
      const issue = await this.api.issue(connection, key);
      // The last read wins: another ticket opened, or a start moved this one, while it was read.
      if (read === this.issueReads) {
        this.issue.set(issue);
        this.issueReadAt.set(new Date(this.time.now()).toISOString());
      }
    } catch {
      // The header falls back to the run's or the preview's title; the From card says nothing.
    }
  }

  protected async ticketStatusChanged(change: Promise<Issue | null>): Promise<void> {
    const updated = await change;
    if (!updated || this.destroyRef.destroyed || updated.connectionId !== this.connection() || updated.key !== this.key()) return;
    this.issue.update(issue => issue && { ...issue, status: updated.status, statusCategory: updated.statusCategory });
    await this.readIssue(updated.connectionId, updated.key);
    const r = this.run();
    if (r && this.phase() === 'review' && handOffOpens(r)) await this.readPlan(r.id);
  }

  /** What starting a run does to the ticket, from the connection's settings for runs; the row stays out unread. */
  private async readStart(connection: string | undefined): Promise<void> {
    this.onStart.set(null);
    if (!connection) return;
    try {
      const s = await this.api.runSettings(connection, false);
      if (connection !== this.connection() || !s.offers.statuses) return;
      this.onStart.set(s.startStatus ? `Moves the ticket to ${s.startStatus}` : 'Leaves the status as it is');
    } catch {
      // The Run card leaves the row out.
    }
  }

  /** The preview, with a ready agent when the project has no default one. */
  protected async readPreview(agent?: string, account?: string, folderIds?: readonly string[]): Promise<void> {
    const [c, k] = [this.connection(), this.key()];
    if (!c || !k) return;
    // The last read wins: another account, or another issue, chosen while one was read.
    this.previewRequest.set({ agent, account, folderIds });
    const selected = new Set(folderIds ?? this.preview()?.folderIds);
    if (this.preview()?.folderSource === 'remote' && folderIds === undefined) selected.add('remote');
    const overrides = Object.entries(this.baseBranches()).filter(([id]) => selected.has(id));
    const bases = overrides.length ? Object.fromEntries(overrides) : undefined;
    const folders = folderIds?.length ? folderIds : undefined;
    const profile = this.workProfile();
    const load = (selectedAgent?: string, selectedAccount?: string) => profile === 'standard'
      ? this.api.previewRun(c, k, selectedAgent, selectedAccount, folders, bases)
      : this.api.previewRun(c, k, selectedAgent, selectedAccount, folders, bases, profile);
    const read = ++this.previewReads;
    this.reading.set(true);
    this.previewError.set(null);
    try {
      let preview: RunPreview;
      try {
        preview = await load(agent, account);
      } catch (e) {
        const first = this.choices().find((x) => !x.unavailable);
        if (agent || !first || !isApiError(e) || (e.field !== '/agent' && e.kind !== 'conflict'))
          throw e;
        preview = await load(first.agent, first.accountId);
      }
      if (read === this.previewReads) this.preview.set(preview);
    } catch (e) {
      if (read === this.previewReads) this.previewError.set(problem(e, 'The run can’t be prepared'));
    } finally {
      if (read === this.previewReads) this.reading.set(false);
    }
  }

  protected chooseWorkProfile(profile: WorkProfile): void {
    if (this.workProfile() === profile) return;
    this.workProfile.set(profile);
    this.retryPreview();
  }

  protected chooseAccount(c: StartChoice): void {
    void this.readPreview(c.agent, c.accountId, this.previewRequest().folderIds);
  }

  protected chooseFolders(folderIds: readonly string[] | undefined): void {
    const { agent = this.preview()?.agent, account = this.preview()?.accountId } = this.previewRequest();
    if (folderIds === undefined || folderIds.length) {
      void this.readPreview(agent, account, folderIds);
    } else {
      // An empty local selection has no preview. Discard any response still in flight.
      ++this.previewReads;
      this.previewRequest.set({ agent, account, folderIds });
      this.previewError.set(null);
      this.reading.set(false);
    }
  }

  protected retryPreview(): void {
    const { agent, account, folderIds } = this.previewRequest();
    void this.readPreview(agent ?? this.preview()?.agent, account ?? this.preview()?.accountId, folderIds);
  }

  protected chooseBase({ id, branch }: { id: string; branch: string }): void {
    this.baseBranches.update(bases => ({ ...bases, [id]: branch }));
    this.retryPreview();
  }

  protected async started(run: Run): Promise<void> {
    this.preview.set(null);
    // The start may have moved the ticket: the header and the In Jira card show its status without a reload.
    void this.readIssue(this.connection(), this.key());
    const add = () => this.store.runs.update((runs) => (runs?.some((r) => r.id === run.id) ? runs : [...(runs ?? []), run]));
    if (this.newRun()) {
      // Its tab takes New run's place at once, with the keyboard on it; the other runs go on as they are.
      add();
      this.showRun(run.id);
      afterNextRender(() => this.doc.getElementById(`tk-run-${run.id}`)?.focus(), { injector: this.injector });
    }
    await this.store.refreshRuns();
    add();
  }

  /** A run's tab: the page shows that run in place. Leaving New run before its agent starts makes nothing. */
  protected chooseRun(id: string): void {
    this.showRun(id);
  }

  /** The arrows select a tab as they move to it (GwTabs). */
  protected tabSelected(tabId: string): void {
    const run = this.runs().find((r) => `tk-run-${r.id}` === tabId);
    if (run) this.chooseRun(run.id);
    else if (tabId === 'tk-run-new') this.openNewRun();
  }

  /** The New run tab: the start again, kept as it is while it stays in view. */
  protected openNewRun(): void {
    if (!this.newRun()) this.startAnotherRun();
  }

  /** Start another run, and New run: the start again, from the project's defaults and a preview of its own. */
  protected startAnotherRun(): void {
    this.resetPreview();
    this.showRun('new');
    afterNextRender(() => this.doc.getElementById('tk-run-new')?.focus(), { injector: this.injector });
  }

  /** Shows a run, `new` for the one being prepared or null for the one the task opens with, and the address names it. */
  private showRun(id: string | null): void {
    this.chosen.set(id);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { run: id },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** Forgets the start review, and any read of it under way. */
  private resetPreview(): void {
    this.workProfile.set('standard');
    ++this.previewReads;
    this.previewRequest.set({});
    this.baseBranches.set({});
    this.preview.set(null);
    this.previewError.set(null);
    this.reading.set(false);
  }

  protected messageChanged(updated: Run): void {
    const current = this.run();
    if (current?.id !== updated.id || (current.agentGeneration ?? 0) !== (updated.agentGeneration ?? 0)) return;
    this.store.setRun(updated);
    void this.pull();
  }

  private follow(id: string | null): void {
    if (id === this.following) return;
    this.following = id;
    this.arrived = null;
    this.openingReview = phaseOf(this.run()) === 'review';
    this.itemRead = null;
    this.diffRead = null;
    this.initialSeq = this.run()?.seq ?? 0;
    this.selectedReply.set(null);
    this.items.set([]);
    this.itemsLoaded.set(false);
    this.itemsError.set(null);
    this.diff.set(null);
    this.diffError.set(null);
    this.plan.set(null);
    this.planError.set(null);
    this.waitingCalls.set([]);
    this.seq = 0;
    if (id) void this.pull();
    this.catchUp();
    if (this.run()?.approvals) void this.readCalls();
  }

  /** A run that isn't running brings in what another app said in its conversation meanwhile; the event reads it. */
  private catchUp(): void {
    const r = this.run();
    if (r && r.id === this.following && resumable(r)) void this.api.catchUpRun(r.id).catch(() => undefined);
  }

  private onFocus(listener: () => void): () => void {
    const win = this.doc.defaultView;
    win?.addEventListener('focus', listener);
    return () => win?.removeEventListener('focus', listener);
  }

  /** The calls of the run that wait in Approvals; a run that ended has none (its tokens are revoked). */
  private async readCalls(): Promise<void> {
    const r = this.run();
    if (!r || r.id !== this.following) return;
    try {
      const rows = await this.api.runApprovals(r.id);
      if (r.id === this.following) this.waitingCalls.set(rows.map((a) => this.callOf(a, r)));
    } catch {
      // Tasks still counts them; Approvals lists them.
    }
  }

  /** A call as Approvals' compact row takes it: asked through the run's own endpoint token, so by its agent. */
  private callOf(a: RunApproval, r: Run): ApprovalItem {
    return {
      id: a.id,
      tool: a.tool,
      connection: a.connection,
      env: a.env as Env,
      endpoint: a.endpoint,
      client: r.agent,
      tokenLabel: null,
      requestedAt: a.createdAt,
      expiresAt: a.expiresAt,
      status: 'pending',
      summary: a.summary,
      decidedVia: null,
      decidedAt: null,
      commentPolicy: 'optional',
    };
  }

  /** The items after the last one read, page by page; an event while reading reads once more after. */
  protected async pull(): Promise<void> {
    const id = this.following;
    if (!id) return;
    if (this.itemRead) {
      this.itemRead.again = true;
      return;
    }
    const read = { again: false };
    this.itemRead = read;
    let changed = false;
    try {
      do {
        read.again = false;
        let more = true;
        while (more) {
          const page = await this.api.runItems(id, this.seq);
          if (this.itemRead !== read) return;
          this.merge(page.items);
          changed ||= page.items.some(
            (i) => i.seq > this.initialSeq && i.kind === 'tool' && !READ_ONLY_TOOLS.has(String(i.payload['kind'])),
          );
          this.seq = Math.max(this.seq, page.seq);
          more = page.more && page.items.length > 0;
        }
      } while (read.again);
      this.itemsLoaded.set(true);
      this.itemsError.set(null);
      if (changed && this.run()?.id === id) void this.readDiff(id);
    } catch (e) {
      if (this.itemRead === read) this.itemsError.set(problem(e, 'The conversation didn’t load'));
    } finally {
      if (this.itemRead === read) this.itemRead = null;
    }
  }

  private merge(items: readonly RunItem[]): void {
    if (!items.length) return;
    const byId = new Map(this.items().map((i) => [i.itemId, i]));
    for (const i of items) byId.set(i.itemId, i);
    this.items.set([...byId.values()].sort((a, b) => a.position - b.position));
  }

  /** One read at a time: changes while it reads ask for one more after it, not one each. */
  protected async readDiff(id: string): Promise<void> {
    if (id !== this.following) return;
    if (this.diffRead) {
      this.diffRead.again = true;
      return;
    }
    const read = { again: false };
    this.diffRead = read;
    try {
      do {
        read.again = false;
        try {
          const diff = await this.api.runDiff(id);
          if (this.diffRead !== read) return;
          this.diff.set(diff);
          this.diffError.set(null);
        } catch (e) {
          if (this.diffRead === read) this.diffError.set(problem(e, 'The changes didn’t load'));
        }
      } while (read.again && this.diffRead === read);
    } finally {
      if (this.diffRead === read) this.diffRead = null;
    }
  }

  /** The run's own read, for what its stages left; a read asked for while one runs goes again after it. */
  protected async readResults(id: string): Promise<void> {
    if (this.resultsRead?.id === id) {
      this.resultsRead.again = true;
      return;
    }
    const read = { id, again: false };
    this.resultsRead = read;
    try {
      do {
        read.again = false;
        try {
          const full = await this.api.run(id);
          if (this.resultsRead !== read) return;
          this.results.set(full);
        } catch {
          // shortcut: a failed read leaves the stages without what they left until the run changes; say so on the
          // Stages card if reads fail in practice.
        }
      } while (read.again && this.resultsRead === read);
    } finally {
      if (this.resultsRead === read) this.resultsRead = null;
    }
  }

  protected async readPlan(id: string): Promise<void> {
    try {
      const plan = await this.api.handOffPlan(id);
      if (id !== this.following) return;
      this.plan.set(plan);
      this.planError.set(null);
    } catch (e) {
      if (id === this.following) this.planError.set(problem(e, 'The hand-off can’t be prepared'));
    }
  }

  protected bypassClosed(value: string): void {
    const answer = this.bypassAnswer;
    this.bypassAnswer = null;
    answer?.(value === 'bypass');
  }

  protected async refreshHandOff(id: string): Promise<void> {
    await this.store.refreshRuns();
    if (this.following === id) await this.readPlan(id);
  }

  /** A complete hand-off closes the dialog and shows what it did; a partial one stays open on the remaining steps. */
  protected async handedOff(done: HandedOff): Promise<void> {
    const complete = !done.handoff.partial;
    if (complete) this.handoffDialog().close('handed-off');
    // The hand-off may have moved the ticket: the header shows its status without a reload.
    if (done.handoff.moved) void this.readIssue(this.connection(), this.key());
    await this.store.refreshRuns();
    // A run with stages shows the stage it is on next: Close, or Hand off when the pull request was left out.
    if (complete) this.arrive(done.run.pipeline ? 'tk-stage-t' : 'tk-done-t');
  }

  /** Hand off, with the pull request target the agent suggested when there is one. */
  protected openHandOff(opener?: HTMLElement, target?: string): void {
    this.handoffDialog().open(opener);
    const form = this.handoffForm();
    if (form) form.suggestTarget(target);
    else this.pendingTarget = { target };
  }

  /** Straight from the click: the desktop opens the page only for a window that has the focus. */
  protected openCompare(folderId?: string, kind: 'compare' | 'pull-request' = 'compare'): void {
    const id = this.run()?.id;
    if (!id) return;
    const opening = folderId === undefined
      ? this.desktop.openCompareUrl(id)
      : this.desktop.openCompareUrl(id, folderId, kind);
    opening.catch((e: unknown) =>
      this.toasts.show({
        tone: 'danger',
        title: 'The page didn’t open',
        body: e instanceof Error ? e.message : String(e),
      }),
    );
  }

  /** Straight from the click: the desktop opens the worktree only for a window that has the focus. */
  protected openWorktree(app: OpenInApp): void {
    const r = this.run();
    if (!r) return;
    const body =
      app.id === 'terminal'
        ? `${app.name} opens in the worktree of this run.`
        : app.id === 'files'
          ? `${app.name} shows the worktree of this run.`
          : this.phase() === 'work'
            ? `${app.name} opens the worktree of this run. Edits you make there are part of the run's changes.`
            : `${app.name} opens the worktree of ${r.key} with ${this.agentName()}'s changes.`;
    this.desktop.openWorktree(r.id, app.id).then(
      () => this.toasts.show({ title: `Opening ${app.name}`, body }),
      (e: unknown) =>
        this.toasts.show({
          tone: 'danger',
          title: 'The worktree didn’t open',
          body: e instanceof Error ? e.message : String(e),
        }),
    );
  }

  protected fileName(path: string): string {
    return path.split(/[\\/]/).pop() ?? path;
  }

  protected appIcon(id: string): string {
    return id === 'terminal'
      ? 'square-terminal'
      : id === 'files'
        ? 'folder-open'
        : 'app-window-mac';
  }

  protected openIssue(e: Event, url: string): void {
    e.preventDefault();
    const c = this.run()?.connectionId ?? this.connection();
    if (c) void openTrackerPage(this.desktop, this.toasts, c, url);
  }

  protected async interrupt(): Promise<void> {
    const r = this.run();
    if (!r || this.interruptWhy() || this.busy()) return;
    await this.act('interrupt', () => this.api.interruptRun(r.id), 'The run wasn’t interrupted');
  }

  protected askStop(opener: HTMLElement): void {
    const r = this.run();
    if (!r || !canStopRun(r) || this.busy() || this.savingStages()) return;
    this.stopDialog().open(opener);
  }

  protected async skipPlanReview(choice: { runId: string; planRound: number; afterBlockers: boolean }): Promise<void> {
    const run = this.run();
    if (!run || run.id !== choice.runId || this.busy() || this.savingStages()) return;
    if (await this.act('skip-review', () => this.api.skipPlanReview(run.id, choice.planRound, choice.afterBlockers), 'Implementation didn’t start')) {
      this.toasts.show({ tone: 'success', title: 'Plan approved', body: 'Implementation is starting with the selected plan.' });
      this.arrive('tk-stage-t');
    }
  }

  protected async reviewExceptions(choice: VerificationTarget): Promise<void> {
    const run = this.run();
    if (!run || run.id !== choice.runId || this.busy()) return;
    if (!run.pipeline?.workPolicy) return this.skipVerification(choice);
    this.exceptions.set({target: choice, tree: '', items: []});
    this.exceptionDialog().open();
    try {
      const record = await this.api.verificationRecord(run.id);
      if (this.exceptions()?.target !== choice || this.run()?.id !== choice.runId) return;
      const items = [...(this.verification()?.findings ?? [])];
      const current = record.checks.filter(check => check.tree === record.tree);
      const last = new Map(current.map(check => [JSON.stringify([check.repository, check.criterion, check.recipe, check.selector, check.phase]), check]));
      for (const check of last.values()) if (!['passed','build-passed','manual-passed','expected-red','baseline-captured'].includes(check.outcome)) {
        items.push(`${record.criterionLabels?.[check.criterion] ?? check.criterion} · ${check.recipe} · ${check.outcome}`);
      }
      for (const criterion of record.criteria) if (!current.some(c => c.criterion === criterion && ['passed','manual-passed'].includes(c.outcome)))
        items.push(`${record.criterionLabels?.[criterion] ?? criterion} · missing passing evidence`);
      for (const o of record.obligations ?? []) {
        const matching = current.filter(c => c.repository === o.repository && c.criterion === o.criterion && c.recipe === o.recipe
          && (!o.selector || c.selector === o.selector));
        if (!matching.length) items.push(`${o.repository} · ${o.recipe} ${o.selector} · ${o.reason}`);
      }
      if (!current.length && !record.criteria.length) items.push('No execution evidence on this snapshot.');
      this.exceptions.set({target: choice, tree: record.tree, items});
    } catch (e) {
      if (this.exceptions()?.target === choice) this.exceptions.set({target: choice, tree: '', items: [], error: problem(e, 'Could not review exceptions').detail});
    }
  }

  protected async acceptExceptions(): Promise<void> {
    const review = this.exceptions();
    if (!review?.tree) return;
    await this.skipVerification(review.target, review.tree);
    this.exceptionDialog().close();
  }

  protected async skipVerification(choice: VerificationTarget, tree?: string): Promise<void> {
    const target = this.verification()?.target;
    if (!target || target.runId !== choice.runId || target.stage !== choice.stage || target.round !== choice.round
      || this.busy() || this.savingStages()) return;
    const next = await this.act('skip-verification', () => tree ? this.api.skipVerification(choice.runId, choice.stage, choice.round, tree) : this.api.skipVerification(choice.runId, choice.stage, choice.round),
      'The verification step wasn’t skipped');
    const current = this.run();
    if (next?.pipeline?.stage === 'hand-off' && current?.id === choice.runId && current.pipeline?.stage === 'hand-off') {
      // Use the action's full reports immediately, even if an earlier read of the running checks is still in flight.
      this.results.set(next);
      if (this.resultsRead) {
        this.resultsRead = null;
        void this.readResults(choice.runId);
      }
      this.toasts.show({ title: 'Ready for hand off', body: 'Review the changes and any open findings.' });
      this.arrive('tk-stage-t');
    }
  }

  /** Approve plan, the alert's one action: the work starts in the mode chosen for it. */
  protected async approvePlan(): Promise<void> {
    const r = this.run();
    if (!r || this.busy()) return;
    // The plan the page shows: one the agent revised since isn't approved without being read. The list leaves the
    // stages' rounds out, so until the run's own read comes there is no plan on the page to approve.
    const plan = r.pipeline?.stages.find((s) => s.id === 'plan')?.rounds ?? 0;
    if (!plan) {
      void this.readResults(r.id);
      this.toasts.show({ title: 'The plan is still loading', body: 'Approve it once you’ve read it.' });
      return;
    }
    if (await this.act('approve', () => this.api.approvePlan(r.id, plan), 'The plan wasn’t approved')) {
      this.toasts.show({ tone: 'success', title: 'Plan approved', body: `${this.agentName()} starts the work.` });
      this.arrive('tk-reply');
    }
  }

  /**
   * An answer of the alert: approve the plan, ask for a report, try a stage's own session again, send the run back to
   * Plan or allow it one more round after its last round of checks, or open the hand-off; on Close, one of its
   * decisions.
   */
  protected answer(answer: AskAnswer, opener: HTMLElement): void {
    switch (answer) {
      case 'approve':
        void this.approvePlan();
        return;
      case 'ask':
        void this.askForStage();
        return;
      case 'send-back':
        void this.sendBackToPlan();
        return;
      case 'allow-round':
        void this.allowRound();
        return;
      case 'hand-off':
        this.openHandOff(opener, this.handOffTarget());
        return;
      case 'retry':
        void this.retryStages();
        return;
      case 'open-rules':
        this.openProjectRules();
        return;
      default:
        void this.closeAnswer(answer);
    }
  }

  /** The project's settings in Ticket systems, where the person removes a rule to make room for the suggested one. */
  private openProjectRules(): void {
    const r = this.run();
    if (!r) return;
    void this.router.navigate(['/tasks/trackers'], { queryParams: { connection: r.connectionId, edit: r.scope } });
  }

  /**
   * One of Close's decisions in one click (kit task.html): the merge the person marks, Send back to Implementation or
   * Close anyway after a failure, the check on the test environment, the retrospective again or the close without it,
   * and the rule added or skipped. Its toast says what happens next.
   */
  protected async closeAnswer(answer: Exclude<AskAnswer, 'approve' | 'ask' | 'send-back' | 'allow-round' | 'hand-off' | 'retry' | 'open-rules'>): Promise<void> {
    const r = this.run();
    if (!r || this.busy()) return;
    const agent = this.agentName();
    const p = r.pipeline;
    const checks = p?.stages.find((s) => s.id === 'checks')?.state !== 'skipped';
    const cases = p ? (environmentCases(p) ?? 0) : 0;
    const closedToast = (body: string) => ({ tone: 'success' as const, title: 'Task closed', body });
    const project = this.issue()?.projectName || r.scope || 'this project';
    const answers = {
      'mark-merged': {
        call: () => this.api.markMerged(r.id),
        failed: 'The work wasn’t marked merged',
        toast: {
          title: 'Marked as merged',
          body: cases ? 'The check on the test environment is next.' : `${agent} looks back at the task next.`,
        },
      },
      'close-back': {
        call: () => this.api.sendBackFromClose(r.id),
        failed: 'The run wasn’t sent back to Implementation',
        toast: {
          title: 'Sent back to Implementation',
          body: `${agent} fixes what failed${checks ? ', then ' + (p?.workPolicy ? 'the affected' : 'all three') + ' checks run again' : ''}.`,
        },
      },
      'close-anyway': {
        call: () => this.api.closeAnyway(r.id),
        failed: 'The task wasn’t closed',
        toast: closedToast(`${r.key} is closed as it is.`),
      },
      'check-environment': {
        call: () => this.api.checkEnvironment(r.id),
        failed: 'The check on the test environment didn’t start',
        toast: {
          title: 'Checking on the test environment',
          body: `${agent} runs ${cases ? `${cases === 1 ? 'the case' : `the ${cases} cases`} of the test plan` : 'the check'} through the run’s endpoints.`,
        },
      },
      'retry-retro': {
        call: () => this.api.retryRetro(r.id),
        failed: 'The retrospective didn’t start again',
        toast: { title: 'Trying the retrospective again', body: `${agent} looks back at the task.` },
      },
      'close-without-rule': {
        call: () => this.api.closeWithoutRule(r.id),
        failed: 'The task wasn’t closed',
        toast: closedToast(`${r.key} is closed without a new rule.`),
      },
      'add-rule': {
        call: () => this.api.addRule(r.id),
        failed: 'The rule wasn’t added',
        toast: {
          tone: 'success' as const,
          title: 'Rule added',
          // The project by its name, as the kit says it ("on Orders"), else its key.
          body: `Agents get it at the start of every run on ${project}. ${r.key} is closed.`,
        },
      },
      'skip-rule': {
        call: () => this.api.skipRule(r.id),
        failed: 'The rule wasn’t skipped',
        toast: closedToast(`${r.key} is closed without a new rule.`),
      },
    } satisfies Record<typeof answer, { call: () => Promise<Run>; failed: string; toast: { tone?: 'success'; title: string; body: string } }>;
    const a = answers[answer];
    const now = await this.act(answer, a.call, a.failed);
    if (!now) return;
    // The project had the rule already, as the alert said or as it turned out: nothing was added. The core's answer
    // says so; the run on the page can still carry the stages as they were read before the click.
    const close = now.pipeline ? (closePart(now.pipeline, 'main')?.report as CloseReport | null | undefined) : null;
    this.toasts.show(answer === 'add-rule' && close?.already
      ? closedToast(`${r.key} is closed. ${this.issue()?.projectName || r.scope || 'The project'} has this rule already, so nothing was added.`)
      : a.toast);
  }

  /** The answer in progress shows its spinner; the hand-off is a dialog, never busy. */
  protected answering(answer: AskAnswer): boolean {
    return answer !== 'hand-off' && this.busy() === answer;
  }

  /** Try again: the stage's own session starts once more, after the usage limit or an end without its report. */
  protected async retryStages(): Promise<void> {
    const r = this.run();
    if (!r || this.busy()) return;
    const what = this.shownAsk()?.subject || 'the plan review';
    if (await this.act('retry', () => this.api.retryStages(r.id), `${what[0].toUpperCase()}${what.slice(1)} didn’t start again`)) {
      const on = what === 'the checks' ? 'each' : what === 'the tests' ? 'them' : 'it';
      this.toasts.show({ title: `Trying ${what} again`, body: `A separate session of ${this.agentName()} starts on ${on}.` });
    }
  }

  /** Send back to Plan after the last round of checks: the agent revises the plan with what is still open. */
  protected async sendBackToPlan(): Promise<void> {
    const r = this.run();
    if (!r || this.busy()) return;
    if (await this.act('send-back', () => this.api.sendBackToPlan(r.id), 'The run wasn’t sent back to Plan')) {
      this.toasts.show({
        title: 'Sent back to Plan',
        body: `${this.agentName()} revises the plan with the findings. Every later stage runs again.`,
      });
    }
  }

  /** Allow one more round after the last round of checks: the agent fixes the findings, then all three checks run again. */
  protected async allowRound(): Promise<void> {
    const r = this.run();
    if (!r || this.busy()) return;
    const round = (r.pipeline?.round ?? 0) + 1;
    if (await this.act('allow-round', () => this.api.allowRound(r.id), 'One more round wasn’t allowed')) {
      this.toasts.show({
        title: `Round ${round} allowed`,
        body: `${this.agentName()} fixes the findings once more, then ${r.pipeline?.workPolicy ? 'the affected' : 'all three'} checks run again.`,
      });
    }
  }

  /**
   * Try again on the usage limit's alert: the agent goes on where its turn stopped, asked for the brief or the plan it
   * didn't report; a test plan the limit stopped starts again with it.
   */
  protected async retryLimit(): Promise<void> {
    const r = this.run();
    if (!r || this.busy() || !this.retryShown()) return;
    const wait = this.asked()?.wait;
    if (wait === 'brief' || wait === 'plan' || wait === 'work') return this.askForStage();
    this.busy.set('retry');
    try {
      // Nothing left to try again there is no failure: the message still goes.
      if (testPlanAsk(r, '')) await this.api.retryStages(r.id).catch(() => undefined);
      const sent = await this.api.sendMessage(
        r.id, `Continue working on ${r.key} from where you stopped.`, [], r.agentGeneration ?? 0,
        { resumeIfNeeded: resumable(r) },
      );
      this.store.setRun(sent.run);
      void this.store.refreshRuns();
      this.toasts.show({ title: 'Trying again', body: `${this.agentName()} goes on where it stopped.` });
    } catch (e) {
      const p = problem(e, `${this.agentName()} didn’t start again`);
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.busy.set(null);
    }
  }

  /** Ask for the brief, the plan or the report of the work the agent ended its turn without. */
  protected async askForStage(): Promise<void> {
    const r = this.run();
    const what = this.asked()?.wait;
    if (!r || this.busy() || (what !== 'brief' && what !== 'plan' && what !== 'work')) return;
    if (await this.act('ask', () => this.api.askForStage(r.id), `${this.agentName()} wasn’t asked`)) {
      const asked = what === 'work' ? 'the report of the work' : `the ${what}`;
      this.toasts.show({ title: `Asked for ${asked}`, body: `${this.agentName()} gets GateRook’s message now.` });
      this.arrive('tk-reply');
    }
  }

  /** A finished stage's name in the Stages card: the task file at that stage. */
  protected openTaskFile(e: { readonly stage: RunStageId; readonly opener: HTMLElement }): void {
    this.taskFile()?.open(e.stage, e.opener);
  }

  /** Save in Stages of this run: the core keeps what is off; a stage that has started stays as it was. */
  protected async setStages(off: readonly RunStageId[]): Promise<void> {
    const r = this.run();
    if (!r || this.savingStages()) return;
    const before = r.pipeline ?? null;
    this.savingStages.set(true);
    try {
      this.store.setRun(before?.workPolicy ? await this.api.setRunStages(r.id, off, before) : await this.api.setRunStages(r.id, off));
      this.toasts.show({ title: 'Stages saved', body: stagesSaved(off, before) });
    } catch (e) {
      const p = problem(e, 'The stages weren’t saved');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.savingStages.set(false);
    }
  }

  protected async stop(): Promise<void> {
    const r = this.run();
    if (!r || !canStopRun(r) || this.busy()) return;
    const ok = await this.act('stop', () => this.api.stopRun(r.id), 'The run didn’t stop');
    this.stopDialog().close(ok ? 'stopped' : '');
    if (ok)
      this.toasts.show({
        title: 'Run stopped',
        body: r.pipeline ? 'Select Continue run in Stages to pick up where it stopped.' : 'Send a message to continue in the same worktree.',
      });
  }

  protected async resume(): Promise<void> {
    const r = this.run();
    if (!r || !resumable(r) || taskClosed(r) || this.busy() || this.savingStages()) return;
    if (await this.act('resume', () => this.api.resumeRun(r.id, canContinueStage(r)), 'The run didn’t continue'))
      this.toasts.show({
        title: 'Run continued',
        body: this.run()?.watchingPullRequest ? 'GateRook is watching the pull request again.' : `${this.agentName()} picks up the same conversation.`,
      });
  }

  protected askSwitch(opener: HTMLElement, accountId = ''): void {
    if (!this.canSwitch() || this.busy()) return;
    this.switchReview.set(this.run());
    this.switchAccount.set(accountId);
    this.includeSummary.set(true);
    void this.readSwitchContext();
    this.switchDialog().openAfterRender(opener);
  }

  protected closeSwitchReview(): void {
    this.switchReview.set(null);
    this.switchContext.set(null);
  }

  protected async readSwitchContext(): Promise<void> {
    const review = this.switchReview();
    if (!review || this.switchStale()) return;
    const read = ++this.switchContextReads;
    this.switchContext.set(null);
    this.switchContextError.set(false);
    const current = () => read === this.switchContextReads && this.switchReview() === review && !this.switchStale();
    try {
      const preview = await this.api.switchContext(review.id);
      if (!current()) return;
      if (preview.text && !preview.digest) this.switchContextError.set(true);
      else this.switchContext.set(preview);
    } catch {
      if (current()) this.switchContextError.set(true);
    }
  }

  protected async switchAgent(): Promise<void> {
    const r = this.switchReview();
    const target = this.switchTarget();
    if (!r || !target || !this.canSwitch() || this.switchBlocked()) return;
    const preview = this.switchContext();
    const digest = this.includeSummary() && preview?.text ? preview.digest : null;
    this.busy.set('switch');
    try {
      const updated = await this.api.switchAgent(
        r, target.agent, target.accountId, digest ?? undefined, r.state === 'working',
      );
      this.store.applySwitchedRun(updated);
      this.switchDialog().close('switched');
      if (updated.state === 'failed') {
        this.toasts.show({ tone: 'danger', title: `${target.agentName} couldn’t start`,
          body: updated.error ?? 'Check the account in AI apps and try again.' });
      } else {
        this.focusAfterSwitch.set(updated);
        this.shownEnd = null;
        this.toasts.show({ title: `Switched to ${target.agentName} · ${target.accountName}`,
          body: `Choose “Continue in ${target.agentName}?” in the message box or send your own instructions.` });
      }
      void this.pull();
    } catch (error) {
      const p = problem(error, 'The agent didn’t switch');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
      if (isApiError(error) && error.status === 409 && error.title === 'Conversation changed') {
        void this.readSwitchContext();
      }
      void this.store.refreshAgents();
    } finally {
      void this.store.refreshRuns();
      this.busy.set(null);
    }
  }

  protected askDiscard(opener: HTMLElement): void {
    this.discardDialog().open(opener);
  }

  protected async discard(): Promise<void> {
    const r = this.run();
    if (!r || this.busy()) return;
    const [name, others] = [this.several() ? `${this.agentName()}'s run` : 'Run', this.othersNote()];
    const ok = await this.act(
      'discard',
      () => this.api.discardRun(r.id, r.branch),
      `The run on ${r.key} wasn’t discarded`,
    );
    this.discardDialog().close(ok ? 'discarded' : '');
    if (!ok) return;
    // The address stops naming a run that is gone: the task shows the one it opens with.
    if (this.chosen() === r.id) this.showRun(null);
    this.toasts.show({
      title: `${name} on ${r.key} discarded`,
      body: `The worktree and the branch are deleted.${others && ` ${others}`}`,
    });
  }

  /**
   * Runs `call`, then reads the runs again: the run as the core answered, or null (with a toast) when it refused. A
   * conflict means the run changed since the page read it, so the page reads it again too, with what its stages left.
   */
  private async act(
    what: Busy,
    call: () => Promise<Run>,
    failed: string,
  ): Promise<Run | null> {
    this.busy.set(what);
    try {
      // The answer is the run as it is now: the page shows it at once, so its action can't be clicked twice.
      const now = await call();
      this.store.setRun(now);
      void this.store.refreshRuns();
      return now;
    } catch (e) {
      const p = problem(e, failed);
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
      if (isApiError(e) && e.kind === 'conflict') {
        void this.store.refreshRuns();
        const id = this.run()?.id;
        if (id) void this.readResults(id);
      }
      return null;
    } finally {
      this.busy.set(null);
    }
  }

  /** View in browser from the conversation: the run's browser beside it, at the tab of that page or at the page again. */
  protected viewBrowser(page: { tabId: string; url?: string }): void {
    this.runBrowser()?.openAt(page.tabId, page.url);
  }

  /** An element the person picked in the run's browser goes into their message, by the agent's reference to it. */
  protected mentionElement(pick: RunBrowserPick): void {
    const composer = this.composer();
    if (!composer) {
      this.toasts.show({ title: 'The element wasn’t added', body: `${this.agentName()} takes no messages in this run now.` });
      return;
    }
    // The page without its query and fragment, which can hold a token.
    let page = pick.url;
    try {
      const u = new URL(pick.url);
      page = u.host + u.pathname;
    } catch {
      // The address as it is.
    }
    composer.mention(`[${pick.label} · ref ${pick.ref} in browser tab ${pick.tabId} · ${page}]`);
  }

  protected openDiff(opener: HTMLElement): void {
    this.diffQuery.set('');
    this.diffFileLimit.set(DIFFS_PER_BATCH);
    const id = this.run()?.id;
    if (id) void this.readDiff(id);
    this.diffDialog().open(opener);
  }

  protected async publishWithAgent(request: ReviewBranches): Promise<void> {
    const run = this.run();
    if (!run || this.busy() || this.publicationPending() || this.phase() !== 'review' && run.state !== 'handed-off') return;
    if (request.action === 'merge') return this.mergeLocally(run, request);
    const current = () => !this.destroyRef.destroyed && this.run()?.id === run.id &&
      (this.run()?.agentGeneration ?? 0) === (run.agentGeneration ?? 0);
    this.publishing.update(ids => [...ids, run.id]);
    try {
      const sent = await this.api.publishWithAgent(run.id, { ...request, action: 'pr', agentGeneration: run.agentGeneration ?? 0 });
      if (!current()) return;
      this.handoffDialog().close('sent');
      this.messageChanged(sent.run);
      this.arrive('tk-reply');
      if (sent.warnings.length) this.toasts.show({ tone: 'warning', title: 'Agent request sent', body: sent.warnings.join(' ') });
    } catch (error) {
      if (!current()) return;
      const p = problem(error, 'The agent request wasn’t sent');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
      if (isApiError(error) && error.status === 409) await this.refreshHandOff(run.id);
    } finally {
      this.publishing.update(ids => ids.filter(id => id !== run.id));
    }
  }

  /**
   * GateRook commits the run's work and merges it into the chosen local branches. A repository whose changes conflict
   * is left as it was: its toast offers to bring the branch into the task, where the conflicts can be resolved.
   */
  private async mergeLocally(run: Run, request: ReviewBranches): Promise<void> {
    const { headSha, treeSha, targets } = request;
    this.publishing.update(ids => [...ids, run.id]);
    try {
      const done = await this.api.mergeLocally(run.id, { headSha, treeSha, targets });
      if (this.destroyRef.destroyed || this.run()?.id !== run.id) return;
      const merged = done.merges.filter(m => m.sha);
      const where = (m: LocalMerge) => this.multiRepo(done.merges) ? m.folderDisplay + ' into ' + m.target : m.target;
      if (merged.length) {
        const moved = merged.filter(m => m.checkout).map(m => m.checkout);
        this.toasts.show({ tone: 'success', title: 'Merged into ' + merged.map(where).join(', '),
          body: 'GateRook committed the task’s work and merged it. Nothing was pushed.'
            + (moved.length ? ' The checkout in ' + moved.join(', ') + ' moved with it.' : '') });
      }
      for (const m of done.merges.filter(c => c.conflicts.length)) {
        const tip = targets[m.id];
        this.toasts.show({ tone: 'warning', title: 'Nothing merged into ' + where(m),
          body: 'The task’s changes conflict with ' + m.target + ' in ' + m.conflicts.join(', ') + '. Bring '
            + m.target + ' into the task, resolve the conflicts there, then merge again.',
          actions: tip ? [{ label: 'Bring ' + m.target + ' into the task', onClick: () => void this.bringIn(run.id, m.id, tip) }] : [] });
      }
      if (done.merges.every(m => m.sha)) this.handoffDialog().close('merged');
      await this.refreshHandOff(run.id);
    } catch (error) {
      if (this.destroyRef.destroyed || this.run()?.id !== run.id) return;
      const p = problem(error, 'Nothing was merged');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
      if (isApiError(error) && error.status === 409) await this.refreshHandOff(run.id);
    } finally {
      this.publishing.update(ids => ids.filter(id => id !== run.id));
    }
  }

  private multiRepo(merges: readonly LocalMerge[]): boolean {
    return merges.length > 1 || (this.plan()?.repositories?.length ?? 0) > 1;
  }

  /** Brings a local branch into the task, as Update branch does; conflicts stay in the files to resolve. */
  private async bringIn(runId: string, repository: string, target: { readonly branch: string; readonly sha: string }): Promise<void> {
    try {
      const b = await this.api.bringIn(runId, { repository, branch: target.branch, sha: target.sha });
      if (b.conflicts.length) {
        this.toasts.show({ tone: 'warning', title: target.branch + ' is in the task, with conflicts',
          body: 'Resolve the conflict markers in ' + b.conflicts.join(', ') + ', or ask ' + this.agentName()
            + ' to. GateRook records the merge with its next commit.' });
      } else {
        this.toasts.show({ tone: 'success', title: 'Brought ' + target.branch + ' into the task' });
      }
    } catch (error) {
      const p = problem(error, target.branch + ' wasn’t brought in');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    }
    if (!this.destroyRef.destroyed) await this.refreshHandOff(runId);
  }

  /** A waiting message taken back to edit goes to the message box. */
  protected editQueued(text: string): void {
    this.composer()?.restore(text);
  }

  protected replyToBrief(question: string): void {
    if (this.canCompose() && !this.replyTarget()) this.composer()?.replyToBrief(question);
  }

  /** A suggested next message goes to the message box; one with a pull request target opens Hand off with it. */
  protected chooseReviewAction(action: ReviewAction): void {
    if (action.kind === 'handoff' || action.target) {
      const opener = this.doc.activeElement instanceof HTMLElement ? this.doc.activeElement : undefined;
      this.openHandOff(opener, action.target);
    } else {
      this.composer()?.addSuggestion(action.prompt);
    }
  }

  protected showMoreDiffs(): void {
    this.diffFileLimit.update(n => n + DIFFS_PER_BATCH);
  }

  /** The scrolling page, and how far below its edge the conversation's column ends: 0 where the newest entry shows. */
  private end(): { readonly main: Element; readonly below: number } | null {
    const column = this.column()?.nativeElement;
    const main = column?.closest('main');
    return column && main
      ? { main, below: column.getBoundingClientRect().bottom - main.getBoundingClientRect().bottom }
      : null;
  }

  /** In-place updates such as a new command preview keep the reader's position when the end hasn't moved. */
  protected toNewest(previousGap = 0): void {
    if (this.foldsChat() && !this.chatOpen()) return;
    const end = this.end();
    if (end && end.below !== previousGap) end.main.scrollTop += end.below;
  }

  protected selectReply(itemId: string): void {
    this.selectedReply.set(itemId);
    afterNextRender(() => this.composer()?.focus(), { injector: this.injector });
  }

  /** Explicit destinations take keyboard focus. Default review positioning only scrolls. */
  private arrive(id: string, focus = true): void {
    const destination = focus ? id : null;
    this.arrived = destination;
    this.openingReview = false;
    const run = this.following;
    afterNextRender(
      () => {
        if (this.following !== run || this.arrived !== destination) return;
        const target =
          id === 'tk-reply'
            ? this.doc.getElementById('tk-reply-text')
            : id === 'tk-review'
              ? this.doc.getElementById('tk-review-t')
              : this.doc.getElementById(id);
        if (!target) return;
        if (id === 'tk-review') this.positionReview(this.doc.getElementById('tk-summary') ?? target, focus);
        else target.scrollIntoView?.({ block: id === 'tk-reply' ? 'nearest' : 'start' });
        if (focus) target.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }

  private positionReview(summary: HTMLElement, focusSummary: boolean): void {
    const main = this.pageEl.closest('main');
    const sidebar = this.pageEl.querySelector<HTMLElement>('aside.gw-split__list');
    if (!main || !sidebar) return;
    const viewport = main.getBoundingClientRect();
    const summaryTop = summary.getBoundingClientRect().top - viewport.top;
    if (getComputedStyle(sidebar).position === 'sticky') {
      sidebar.scrollTop = 0;
      // Keep the last messages above the agent's summary, with the Review card at the top of the adjacent column.
      main.scrollTop += summaryTop - main.clientHeight / 3;
    } else {
      // In one column, leave room for the conversation above the Review card.
      const handoffTop = sidebar.getBoundingClientRect().top - viewport.top;
      const offset = handoffTop - main.clientHeight / 2;
      main.scrollTop += focusSummary ? Math.min(offset, summaryTop) : offset;
    }
  }
}
