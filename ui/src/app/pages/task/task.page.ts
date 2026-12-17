import { DOCUMENT, DecimalPipe, NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  booleanAttribute,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  resource,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { isApiError } from '../../core/api/api-error';
import { ApprovalItem } from '../../core/api/approvals.api';
import { DevelopmentApi, RunActions, Issue, ProjectBranches, Run, RunApproval, RunDiff, RunItem, RunPreview, RunSent, SwitchContext } from '../../core/api/development.api';
import { Env } from '../../core/api/types';
import { DesktopBridge, OpenInApp, RunBrowserPick, desktopErrorText } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { DevelopmentStore, canSolveReply } from '../../core/stores/development.store';
import { KnownIssues } from '../../core/stores/known-issues.store';
import { RunDiffs } from '../../core/stores/run-diffs.store';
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
import { onJiraRefresh } from '../tasks/issue-refresh';
import { GwIssueStatus } from '../tasks/issue-status';
import { issueKind, priorityMark, statusGroup, statusTone } from '../tasks/issues.data';
import { openTrackerPage, problem } from '../tasks/trackers.data';
import { GwAgentAccountPicker } from './agent-account-picker';
import { GwRepositoryPr, pullActivity } from './repository-pr';
import { GwBranchBadge } from './branch-badge';
import { GwRunComposer, Refusal } from './run-composer';
import { runUsage } from './run-usage';
import { fullQueue } from './full-queue';
import { GwReviewBranchAction, ReviewBranches } from './review-branch-action';
import { RunMessageDrafts } from './run-message-drafts';
import { finalReply, reviewPrompt } from './run-review';
import { GwRunChanges } from './run-changes';
import { GwRunDiff } from './run-diff';
import { GwTurboWorkers, workersOf } from './run-turbo-workers';
import { GwRunSubagents } from './run-subagents';
import { pictureSrc } from './attachment-image';
import { GwRunStart, placeholderPreview, previewFolderIds, previewFolders } from './run-start';
import { GwRunTimeline } from './run-timeline';
import { GwRunBrowser } from './run-browser-panel';
import { GwComputerUseAccess } from './computer-use-access';
import { GwTaskDelivery } from './task-delivery';
import { TaskWorkspaceResize } from './task-workspace-resize';
import { GwIssueFieldEditor } from './issue-field-editor';
import { GwTaskIssueReader } from './task-issue-reader';
import { GwTicketDescription } from './ticket-description';
import { ChatQuestions, MODES, NextStep, NextSteps, StartChoice, Working, accountOf, active, canStopRun, chatQuestions, choiceOf, conversation, filesOf, inBackground, matchingFiles, modelLine, nextSteps, openingRun, othersStay, phaseOf, planOf, quotedQuestion, resumable, runStatus, runsOfIssue, sameChatQuestions, startChoices, took, trackerName, trackerWhere, subagentsOf, usageLimit, workingOf } from './task.data';
import { appAnchor } from '../clients/clients-view';

/** Other tools, including shell commands, can write to the worktree. */
const READ_ONLY_TOOLS = new Set(['read', 'search', 'fetch', 'think']);
/** How close to its end, in pixels, the page still counts as showing the newest entry. */
const NEAR_END = 80;
const DIFFS_PER_BATCH = 100;

/** An action of the page under way: its button shows a spinner, and the other actions wait for it. */
type Busy = 'retry' | 'interrupt' | 'stop' | 'discard' | 'resume';

interface ReplyTarget {
  readonly itemId: string;
  readonly label: string;
  readonly refusal?: Refusal;
}

/** The issue, its agent conversations, reported plan and repository actions. */
@Component({
  selector: 'gw-task-page',
  imports: [
    NgTemplateOutlet,
    DecimalPipe,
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
    GwRunBrowser,
    GwComputerUseAccess,
    GwRunComposer,
    GwRunStart,
    GwReviewBranchAction,
    GwRepositoryPr,
    GwRunChanges,
    GwRunDiff,
    GwRunSubagents,
    GwTurboWorkers,
    GwTicketDescription,
    GwTaskIssueReader,
    GwIssueFieldEditor,
    GwTaskDelivery,
    TaskWorkspaceResize,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.gw-page]': '!workspace()', '[class.tk-workspace]': 'workspace()', '[style.--gw-page-head-size]': 'headSize()' },
  templateUrl: './task.page.html',
  styles: `
    :host(.tk-workspace) { display: contents; }
    .work-identity .gw-link { min-height: var(--gw-size-target-min); }
    #work-title button { cursor: pointer; text-align: start; }
    #work-title button:is(:hover, :focus-visible) { background: var(--gw-color-bg-hover); }
    .work-thread > * + * { margin-block-start: var(--gw-space-4); }
    .work-composition > * + * { margin-block-start: var(--gw-space-3); }
    .work-start-issue > h3 { margin-block-end: var(--gw-space-3); }
    :host .work-status-line { column-gap: var(--gw-space-4); }
    .work-status-line .gw-page-header__actions { margin-inline-start: auto; }
    #tk-chat-actions { align-items: flex-start; margin-block-start: var(--gw-space-2); }
    .diff-tools { display: flex; align-items: center; gap: var(--gw-space-2); margin: 0 var(--gw-space-5) var(--gw-space-2); }
    .diff-tools > .gw-search { flex: 1; }
    /* A diff clips its overflow, so without this the drawer would squeeze each file to fit instead of scrolling. */
    .diff-files > * { flex-shrink: 0; }
    .switch-summary { white-space: pre-wrap; }
    .tk-chat-heading { flex: 1 1 12rem; }
    @media (min-width: 1280px) {
      .gw-split > .gw-split__list {
        padding-inline-end: var(--gw-space-3);
        padding-block-end: var(--gw-space-3);
      }
      /* Keep the sticky composer's background inside the conversation so the last sidebar card stays clickable. */
      .gw-split > .gw-split__detail > .gw-composer--sticky::before { content: none; }
    }
  `,
})
export class TaskPage {
  protected readonly branchActions = ['merge', 'pr'] as const;
  protected readonly itemsState = computed(() => this.itemsError() ? 'error' : this.itemsLoaded() ? 'ready' : 'loading');

  private readonly api = inject(DevelopmentApi);
  protected readonly store = inject(DevelopmentStore);
  /** The last read of each issue: an issue opened again shows it while it is read again. */
  private readonly known = inject(KnownIssues);
  /** The changes last read for recent runs, shown while a run's changes are read again. */
  private readonly diffs = inject(RunDiffs);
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
  private readonly bypassDialog = viewChild.required<GwDialog>('bypassDlg');
  private readonly composer = viewChild(GwRunComposer);
  protected readonly runBrowser = viewChild(GwRunBrowser);
  /** The conversation's column: it ends with the message box. */
  private readonly column = viewChild<ElementRef<HTMLElement>>('column');
  private readonly transcript = viewChild<ElementRef<HTMLElement>>('transcript');
  /** The start box: its Run card and options show in the second column. */
  protected readonly startForm = viewChild(GwRunStart);
  private readonly head = viewChild.required<ElementRef<HTMLElement>>('head');
  private readonly pageEl: HTMLElement = inject(ElementRef).nativeElement;
  private readonly destroyRef = inject(DestroyRef);
  /** The header is out of the way while the page scrolls down (kit `gw-page__head`). */
  protected readonly away = signal(false);
  /** Its height: the sticky sidebar stays under it while it shows. */
  protected readonly headSize = signal<string | null>(null);

  readonly workspace = input(false, { transform: booleanAttribute });
  readonly pane = input<'chat' | 'list' | 'details'>('chat');
  readonly paneChange = output<'chat' | 'list' | 'details'>();
  readonly issueLoaded = output<Issue>();
  readonly connection = input<string | undefined>();
  readonly key = input<string | undefined>();
  /** The issue as Tasks' list has it, without its description: the header shows it until the issue is read. */
  readonly listedIssue = input<Issue | null>(null);
  /** Start with this agent and account: Tasks' Start agent menu. */
  readonly agent = input<string | undefined>();
  readonly account = input<string | undefined>();
  /** The run in view, by its id, or `new` for another run being prepared. */
  readonly runParam = input<string | undefined>(undefined, { alias: 'run' });

  private readonly query = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  protected readonly reader = viewChild(GwTaskIssueReader);
  protected readonly editingTitle = linkedSignal({
    source: () => [this.key(), this.connection()] as const,
    computation: () => false,
  });
  protected readonly issueTab = linkedSignal(() => this.query().get('tab') === 'issue');
  private readonly tabFragment = computed(() => {
    const id = this.fragment();
    return id?.startsWith('tk-run-') || (this.workspace() && id === 'work-tab-issue') ? id : null;
  });
  protected readonly readSource = linkedSignal({
    source: () => [this.key(), this.connection()] as const,
    computation: () => false,
  });
  private readonly thread = viewChild<ElementRef<HTMLElement>>('thread');
  protected readonly issue = signal<Issue | null>(null);
  /** The header's issue: the one read, else the list's while it is read. */
  protected readonly shownIssue = computed(() => {
    const listed = this.listedIssue();
    return this.issue() ?? (!this.issueError() && listed?.connectionId === this.connection() && listed?.key === this.key() ? listed : null);
  });
  protected readonly issueError = signal<{ readonly title: string; readonly detail: string } | null>(null);
  protected readonly issueDone = computed(() => {
    const issue = this.shownIssue();
    return !!issue && statusGroup(issue) === 'done';
  });
  protected readonly runStatus = runStatus;
  protected readonly statusChange = signal<Promise<Issue | null> | null>(null);
  protected readonly issueReadAt = signal<string | null>(null);
  /** The Run card's On start row, as the connection's settings for runs say; none for a tracker without statuses. */
  protected readonly onStart = signal<string | null>(null);
  protected readonly items = signal<readonly RunItem[]>([]);
  protected readonly pullActivity = signal<ReadonlyMap<string, number>>(new Map());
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
  protected readonly plan = signal<RunActions | null>(null);
  protected readonly checkingBranches = signal(false);
  protected readonly planError = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly apps = signal<readonly OpenInApp[]>([]);
  /** The run's endpoint calls that wait in Approvals. */
  protected readonly waitingCalls = signal<readonly ApprovalItem[]>([]);
  protected readonly busy = signal<Busy | 'switch' | null>(null);
  private readonly publishing = signal<readonly string[]>([]);
  private readonly messageDrafts = inject(RunMessageDrafts);
  protected readonly publicationPending = computed(() => {
    const run = this.run();
    return !!run && (!!run.mergeQueue || this.publishing().includes(run.id) || this.messageDrafts.for(run).sending());
  });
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
  private pendingIssueRead: number | null = null;
  /** The issue shown is an earlier read from {@link KnownIssues}, not yet confirmed by this page's own read. */
  private seeded = false;
  private following: string | null = null;
  private itemRead: { again: boolean; done: Promise<void> } | null = null;
  private callsRead = 0;
  private arrived: string | null = null;
  /** Only a run opened in Review gets an automatic landing there. */
  private openingReview = false;
  /** The run whose conversation was taken to its newest entry when it showed. */
  private shownEnd: string | null = null;
  private workspacePinned = true;
  private workspaceLayout: { width: number; height: number; tail: number } | null = null;
  /** The issue the start review's state belongs to, and its reads: the last one wins. */
  private previewOf = '';
  protected readonly previewRequest = signal<{ agent?: string; account?: string; folderIds?: readonly string[] }>({});
  protected readonly baseBranches = signal<Readonly<Record<string, string>>>({});
  /** Keep grants only in this run's setup. Unchecking a row keeps it available without sending its token. */
  protected readonly manualFolders = signal<ReadonlyMap<string, ProjectBranches & { token: string }>>(new Map());
  protected readonly folderPicker = signal<object | null>(null);
  private previewReads = 0;
  private diffRead: { again: boolean } | null = null;
  /** The changes shown are an earlier read from {@link RunDiffs}, not yet confirmed by a read of this page. */
  private diffSeeded = false;
  private bypassAnswer: ((yes: boolean) => void) | null = null;
  protected readonly active = active;
  protected readonly resumable = resumable;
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
  protected readonly anotherRun = computed(() => this.newRun() && this.runs().length > 0);
  /** The selected run, or the default run for this issue. */
  protected readonly run = computed(() => {
    if (this.newRun()) return null;
    const runs = this.runs();
    return runs.find((x) => x.id === this.chosen()) ?? openingRun(runs);
  });
  /** Discard removes the worktree but keeps the conversation alongside the next run's setup. */
  protected readonly conversationRun = computed(() => {
    const current = this.run();
    if (current) return current.state === 'changed' ? null : current;
    if (this.newRun()) return null;
    return this.store.runs()?.filter(r => r.connectionId === this.connection() && r.key === this.key()
      && r.state === 'discarded').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
  });
  private readonly conversationId = computed(() => this.conversationRun()?.id ?? null);
  /** The workspace also offers the issue and first-run setup before any runs exist. */
  protected readonly tabs = computed(() => {
    const runs = this.runs();
    if (!runs.length && !this.workspace()) return null;
    return runs.map((r) => {
      const card = runCard(r, this.store.agents(), null, this.issueDone());
      return { id: `tk-run-${r.id}`, card, ended: card.status.rank === 5 ? (r.endedAt ?? r.updatedAt) : null };
    });
  });
  protected readonly chatTab = computed(() => {
    const r = this.run();
    return r ? `tk-run-${r.id}` : 'tk-run-new';
  });
  protected readonly selectedTab = computed(() => this.workspace() && this.issueTab() ? 'work-tab-issue' : this.chatTab());
  /** Dialogs name the run they act on when the issue has others. */
  protected readonly several = computed(() => this.runs().length > 1);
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
  protected readonly phase = computed(() => {
    if (this.store.runs() === null) return null;
    const r = this.run();
    if (this.awaitingMessage() || (r && active(r) && (r.waiting || r.approvals))) return 'work';
    return phaseOf(r, this.progress());
  });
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
  protected readonly where = computed(() => trackerWhere(this.trackerKind()));
  /** The issue's tracker lets a person change its fields in the issue tab. */
  protected readonly issueEditing = computed(
    () => !!this.store.kinds()?.find((k) => k.kind === this.trackerKind())?.capabilities.editing,
  );
  /** The issue's tracker takes pictures pasted into a formatted field. */
  protected readonly issuePictures = computed(
    () => !!this.store.kinds()?.find((k) => k.kind === this.trackerKind())?.capabilities.attachments,
  );
  protected readonly title = computed(
    () => this.shownIssue()?.title ?? this.run()?.title ?? this.preview()?.title ?? this.keyText(),
  );
  protected readonly issueUrl = computed(
    () => this.shownIssue()?.url ?? this.run()?.url ?? this.preview()?.url ?? null,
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
  /** The agent's turn ended with its plan unfinished: nothing goes on until the person replies. */
  protected readonly turnOpen = computed(() => {
    const r = this.run();
    return !!r && r.id === this.conversationRun()?.id && (r.state === 'idle' || r.state === 'ready')
      && !r.replySolved && !r.waiting && !r.approvals && !this.awaitingMessage() && !inBackground(r) && this.phase() === 'work';
  });
  protected readonly canToggleReply = computed(() => {
    const run = this.run();
    return !!run && canSolveReply(run) && !this.awaitingMessage() && this.phase() === 'work'
      && !this.waitingQuestion() && !this.approvals();
  });

  protected toggleReply(run: Run): void {
    if (this.busy() || !this.canToggleReply() || this.run() !== run) return;
    // Changing the priority of the default run must not switch conversations under the person.
    if (this.several() && this.chosen() !== run.id) {
      this.chosen.set(run.id);
      void this.router.navigate([], {
        relativeTo: this.route, queryParams: { run: run.id }, queryParamsHandling: 'merge', replaceUrl: true,
      });
    }
    this.store.setReplySolved(run, !run.replySolved);
  }

  /** The agent's turn ended while work it left running in the background goes on: it goes on by itself after it. */
  protected readonly backgroundWork = computed(() => {
    const r = this.run();
    return !!r && r.id === this.conversationRun()?.id && inBackground(r) && !r.waiting && !this.awaitingMessage();
  });
  /** A live request can outlast the turn that opened it. Old transcript items alone cannot reopen it. */
  private readonly acceptsAnswers = computed(() => {
    const r = this.run();
    return r?.state === 'working' || (r?.state === 'idle' && !!r.waiting);
  });
  protected readonly entries = computed(() => {
    const r = this.conversationRun();
    if (!r) return [];
    // A finished turn appears at the end of its conversation during review, and so does one that waits for a reply
    // or for the work its agent left running in the background.
    const open = this.turnOpen() ? this.currentPlanStep() ?? '' : undefined;
    const background = this.backgroundWork();
    const finished = this.phase() === 'review' || open !== undefined || background ? (r.endedAt ?? r.updatedAt) : null;
    const summaryId = finished && this.itemsLoaded() && !this.itemsError() ? this.review()?.itemId ?? null : null;
    return conversation(this.items(), r.mode, finished, this.store.agents(), this.queue(), this.acceptsAnswers(), summaryId,
      open, background);
  });
  private readonly selectedReply = signal<string | null>(null);
  private readonly replyTargets = computed(() => {
    const targets: ReplyTarget[] = [];
    if (!this.acceptsAnswers()) return targets;
    for (const e of this.entries()) {
      if (e.kind === 'agent-switch') {
        targets.length = 0;
      } else if (e.kind === 'question' && e.state === 'waiting' && e.allowOther !== false) {
        targets.push({ itemId: e.itemId, label: `Answering “${e.text}”` });
      } else if (e.kind === 'permission' && e.state === 'waiting') {
        const deny = e.options.find(o => o.kind === 'reject_once');
        if (deny) {
          targets.push({
            itemId: e.itemId,
            label: `Refusal note for “${e.mcpAction || e.command || e.paths.join(', ') || e.fallbackTitle || e.title}”`,
            refusal: { itemId: e.itemId, optionId: deny.id },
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
  private readonly waitingQuestion = computed(() =>
    this.agentItems().some(i => i.kind === 'question' && i.payload['state'] === 'waiting'));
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
    if (!r || (r.state !== 'starting' && r.state !== 'working')) return null;
    if (r.waiting || r.approvals || this.approvals() || this.waitingQuestion()) return null;
    if (r.state === 'starting') return { starting: true, now: null, agents: [] };
    return { starting: false, ...workingOf(this.agentItems()) };
  });
  protected readonly planned = computed(() => planOf(this.agentItems()));
  /** Open plan steps, kept per run so an update_plan refresh does not fold a plan the person opened. */
  private readonly planOpenByRun = signal<ReadonlyMap<string, boolean>>(new Map());
  protected readonly planOpen = computed(() => {
    const id = this.run()?.id;
    return !!id && this.planOpenByRun().get(id) === true;
  });
  protected togglePlan(): void {
    const id = this.run()?.id;
    if (!id) return;
    this.planOpenByRun.update((open) => {
      const next = new Map(open);
      next.set(id, next.get(id) !== true);
      return next;
    });
  }
  protected readonly currentPlanStep = computed(() => {
    const plan = this.planned();
    return plan ? plan.steps.find(step => step.status === 'current')?.text : this.run()?.plan?.current;
  });
  /** Steps done and in all, and the 1-based number of the step in progress (null between steps). */
  protected readonly progress = computed(() => {
    const steps = this.planned();
    const run = this.run();
    const summary = run?.plan;
    if (steps?.steps.length) {
      const at = run?.replySolved ? -1 : steps.steps.findIndex(step => step.status === 'current');
      return { done: steps.done, total: steps.steps.length, step: at < 0 ? null : at + 1 };
    }
    // The summary names the step in progress but not where it is: it follows the ones done.
    return summary?.total
      ? { done: summary.done, total: summary.total, step: summary.current && !run?.replySolved ? Math.min(summary.done + 1, summary.total) : null }
      : null;
  });
  protected readonly subagents = computed(() => subagentsOf(this.agentItems()));
  protected readonly review = computed(() => finalReply(this.agentItems()));
  protected readonly pendingRequest = computed(() => {
    const r = this.run();
    if (!r || !active(r)) return null;
    if (r.waiting) return r.waiting;
    if (r.state === 'working' && this.waitingQuestion()) return 'question';
    return r.approvals || this.approvals() ? 'permission' : null;
  });
  /** The AI plan describes the conversation. A Git request needs a free agent and a current branch review. */
  protected readonly branchBlock = computed(() => {
    const r = this.run();
    const request = this.pendingRequest();
    if (request === 'question') return 'Answer the question in the conversation, then wait for the agent to finish.';
    if (request) return 'Resolve the approval request in the conversation, then wait for the agent to finish.';
    if (r?.mergeQueue) return r.mergeQueue;
    if (!r || r.state === 'starting' || r.state === 'working') return 'Wait for the agent to finish its turn.';
    if (r.state !== 'idle' && r.state !== 'ready') return resumable(r)
      ? 'Continue the run and wait for the agent to finish.' : 'Start a new run to create a pull request.';
    if (this.awaitingMessage()) return 'Send the new agent a message and wait for its reply.';
    if (r.queue?.length) return 'Send or remove the queued messages first.';
    if (inBackground(r)) return 'Wait for the background work to finish.';
    if (r.turboCode && (this.itemsState() !== 'ready' || workersOf(this.agentItems()).some(w => w.status !== 'processed'))) {
      return 'Wait for the agent to process the TurboCode results.';
    }
    return r.pendingWork ? 'Wait for the agent to finish its pending work.' : null;
  });
  protected readonly showActions = computed(() => !this.branchBlock() || !!this.pendingRequest() ||
    !!this.run()?.mergeQueue || (this.phase() === 'review' && !!this.queue().length));
  protected readonly publicationBlock = computed(() => {
    const reason = this.branchBlock();
    if (reason) return reason;
    if (this.busy() || this.publicationPending()) return 'Wait for the current action to finish.';
    if (this.checkingBranches()) return 'Checking the repository and target branch…';
    if (this.planError()) return 'Branch review failed. Select Refresh branches in Quick actions.';
    return null;
  });
  /** Both Quick actions locations show the same next status and refresh together when either menu opens. */
  protected readonly quickChoices = resource({
    params: () => {
      const ticket = this.issue();
      return ticket && this.showActions() && statusTone(ticket) !== 'success' ? ticket : undefined;
    },
    loader: ({ params }) => this.api.issueTransitions(params.connectionId, params.key),
  });
  private readonly diffRepository = signal<string | null>(null);
  protected readonly drawerTotals = computed(() => {
    const id = this.diffRepository();
    const diff = this.diff();
    return id ? diff?.repositoryPatches?.find(part => part.id === id) : diff;
  });
  protected readonly drawerFiles = computed(() => {
    const files = filesOf(this.diff());
    const totals = this.drawerTotals();
    if (!totals) return [];
    return 'prefix' in totals ? files.filter(file => file.path.startsWith(totals.prefix + '/')) : files;
  });
  protected readonly diffQuery = signal('');
  private readonly diffFileLimit = linkedSignal({ source: this.diffQuery, computation: () => DIFFS_PER_BATCH });
  protected readonly diffMatches = computed(() => matchingFiles(this.drawerFiles(), this.diffQuery()));
  protected readonly visibleDiffs = computed(() => this.diffMatches().slice(0, this.diffFileLimit()));
  /** Paths of expanded files within the current diff. */
  protected readonly expandedDiffs = signal<ReadonlySet<string>>(new Set());
  protected readonly allDiffsExpanded = computed(() => {
    const open = this.expandedDiffs();
    return this.visibleDiffs().every(f => open.has(f.path));
  });
  /** The one file the search narrows the diff to. */
  private readonly foundDiff = computed(() => {
    const matches = this.diffMatches();
    return this.diffQuery() && matches.length === 1 ? matches[0].path : null;
  });
  // A folder ID can recur in several runs. Drop its PR state and any pending dialog on a change of recipient.
  protected readonly repositoryRows = computed(() => {
    const run = this.run();
    const diff = this.diff();
    return run?.repositories?.map((repo, _, repos) => {
      const multi = repos.length > 1;
      const totals = multi ? diff?.repositoryPatches?.find(part => part.id === repo.id) : diff;
      const hasFiles = totals && 'prefix' in totals
        ? !!diff?.files.some(file => file.path.startsWith(totals.prefix + '/'))
        : !!totals?.files.length;
      return {
        ...repo, key: [run.id, run.agentGeneration, repo.id, repo.branch, repo.baseBranch].join(':'),
        totals, hasFiles, scope: multi ? repo.id : null,
      };
    }) ?? [];
  });
  // Keep each lookup mounted so a PR opened by the agent can appear after an empty diff.
  private readonly pullRows = viewChildren(GwRepositoryPr);
  protected readonly visibleRepositoryIds = computed(() => {
    const ids = new Set(this.repositoryRows().filter(repo => repo.hasFiles).map(repo => repo.id));
    for (const row of this.pullRows()) {
      if (row.visible().length) ids.add(row.repo().id);
    }
    return ids;
  });
  protected readonly changedCount = computed(() => this.diff()?.files.length ?? 0);
  /** The issue's pictures the start review offers, as the From card shows them. */
  protected readonly pictures = computed(() =>
    (this.preview()?.images ?? []).flatMap((i) => {
      const src = pictureSrc(i);
      return src ? [{ id: i.id, name: i.name, src }] : [];
    }),
  );
  /** Those pictures by attachment name, for the pictures a description names: the ones the agent gets. */
  protected readonly pictureByName = computed(() => {
    const byName = new Map(this.pictures().map((picture) => [picture.name, picture.src]));
    return (name: string) => {
      const url = byName.get(name);
      return url ? { url, alt: name } : undefined;
    };
  });
  /**
   * What the start box shows: the core's preview, or before its first one of the issue is in, the issue alone
   * ({@link placeholderPreview}). The box doesn't wait for the core, which reads the ticket system for it.
   */
  protected readonly startPreview = computed(() => {
    const [c, k] = [this.connection(), this.key()];
    return this.preview() ?? (c && k ? placeholderPreview(c, k, this.trackerKind()) : null);
  });

  protected readonly mainLimitShown = computed(() => {
    const r = this.run();
    return !!r?.worktree && r.state !== 'changed' && !!this.limit();
  });
  /** Try again on the usage limit's alert: the agent takes a message, and no plan waits for the approval. */
  protected readonly retryShown = computed(() => {
    const r = this.run();
    return !!r && this.mainLimitShown()
      && (r.state === 'idle' || r.state === 'ready' || resumable(r));
  });
  protected modeSentence(run: Run): string {
    const mode = run.mode;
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
    return !!r?.worktree && (r.state === 'working' || r.state === 'idle' || resumable(r));
  });
  protected readonly canCompose = computed(() => {
    const r = this.run();
    if (!r || r.id !== this.conversationRun()?.id) return false;
    if (this.acceptsAnswers() && !this.replyTarget() && (r.waiting === 'question' || this.waitingQuestion())) {
      return false;
    }
    return this.phase() === 'work' || this.phase() === 'review' || resumable(r);
  });
  private readonly suggestionRun = computed(() => {
    const run = this.run();
    if (!run || !['working', 'idle', 'ready'].includes(run.state) || !this.canCompose() ||
        this.itemsState() !== 'ready' || run.waiting || run.approvals || this.approvals() || this.waitingQuestion()) return null;
    return run;
  });
  protected readonly chatQuestions = computed(() => {
    const run = this.suggestionRun();
    if (!run) return null;
    // At a reply wait only explicit questions may offer one-click answers below the agent's final message.
    const prompt = chatQuestions(this.agentItems(), this.queue(), run, this.turnOpen());
    return prompt?.itemId === this.messageDrafts.for(run).answeredChatItem() ? null : prompt;
  });

  /** The next steps the agent offered for its ticket's new stage, until the person sends anything after them. */
  protected readonly nextSteps = computed(() => {
    const run = this.suggestionRun();
    if (!run || run.mergeQueue) return null;
    const offered = nextSteps(this.agentItems(), this.queue(), run);
    return offered?.itemId === this.messageDrafts.for(run).answeredChatItem() ? null : offered;
  });

  private readonly finishedTurn = computed(() => this.phase() === 'review' && this.showActions() && !!this.suggestionRun() &&
    !this.chatQuestions() && !this.queue().length && !this.busy());
  protected readonly canGuideReview = computed(() => this.finishedTurn() && !this.publicationPending());
  protected readonly showChatActions = computed(() => {
    const ticket = this.issue();
    return !!ticket && statusGroup(ticket) !== 'review' && this.finishedTurn();
  });

  protected draftReview(): void {
    if (!this.canGuideReview()) return;
    this.askInChat();
    this.composer()?.appendPrompt(reviewPrompt(!this.diffError() && this.changedCount() > 0));
  }

  protected showStaging(): void {
    if (this.workspace() && this.canGuideReview()) this.arrive('tk-staging');
  }

  /**
   * Sends the next step the person picked, as it reads, as their message; without one they write their own. The
   * ticket stays where it is: a next step such as a merge or a deployment isn't more work on it.
   */
  protected pickNextStep(pick: { from: NextSteps; step?: NextStep }): void {
    const current = this.nextSteps();
    if (!current || pick.from !== current) return;
    const step = pick.step;
    if (!step) {
      this.askInChat();
      return;
    }
    if (!current.steps.includes(step)) return;
    this.composer()?.sendSuggestion(current.itemId, choiceOf(step.label).label, () => {
      // Saving a setting can refresh the run or leave other steps offered.
      const latest = this.nextSteps();
      return latest?.itemId === current.itemId && latest.steps.some(s => s.label === step.label);
    }, false);
  }

  protected pickAnswer({ from, option }: { from: ChatQuestions; option?: string }): void {
    const run = this.suggestionRun();
    if (!run || from !== this.chatQuestions()) return;
    let text: string;
    if (from.questions.length === 1) {
      const question = from.questions[0];
      if (option === undefined) {
        this.composer()?.appendPrompt(quotedQuestion(question.title));
        return;
      }
      if (!question.options.includes(option)) return;
      text = option;
    } else {
      const step = this.messageDrafts.for(run).chatStep();
      if (!step || step.index !== from.questions.length || !sameChatQuestions(step.from, from) ||
          step.answers.length !== from.questions.length || step.answers.some(answer => !answer.text.trim())) return;
      text = from.questions.map((q, i) => quotedQuestion(q.title) + step.answers[i].text).join('\n\n');
    }
    // Saving a setting can refresh the run or leave a different set of questions waiting.
    this.composer()?.sendSuggestion(from.itemId, text, () => sameChatQuestions(from, this.chatQuestions()));
  }
  protected readonly usage = computed(() => runUsage(this.agentItems(), this.run()?.agentGeneration ?? 0, this.time.minute()));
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
  /** What a fragment names is there: the start box, or the run's conversation. */
  protected readonly ready = computed(() => {
    const p = this.phase();
    return p === 'start' ? this.startPreview() !== null : p !== null && this.items().length > 0;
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

  ngOnInit(): void {
    // The workspace owns the queue's shared connections, agents and runs.
    if (!this.workspace()) {
      void this.store.load();
      void this.store.loadRuns();
    }
  }

  constructor() {
    this.desktop.listOpenInApps().then(
      (apps) => this.apps.set(apps),
      () => undefined,
    );

    effect(() => {
      const [c, k] = [this.connection(), this.key()];
      untracked(() => {
        if (this.workspace()) {
          // Browser back or a deep link can switch tasks while a confirmation is open.
          for (const dialog of this.pageEl.querySelectorAll<HTMLDialogElement>('dialog[open]')) dialog.close();
        }
        // An issue read before shows at once. It is read again all the same.
        const known = c && k ? { connectionId: c, key: k } : null;
        this.issue.set(known && this.known.issue(known));
        this.issueReadAt.set(known && this.known.readAt(known));
        this.seeded = !!this.issue();
        this.issueError.set(null);
        this.statusChange.set(null);
        void this.readIssue(c, k);
        void this.readStart(c);
      });
    });
    effect(() => {
      this.key();
      this.connection();
      if (this.workspace() && this.issueTab()) this.readSource.set(true);
    });
    // A cold link can arrive before its run tab exists in the DOM.
    effect(() => {
      const tab = this.tabFragment();
      if (tab && (tab === 'work-tab-issue' || tab === 'tk-run-new' || this.runs().some(r => tab === `tk-run-${r.id}`))) {
        untracked(() => this.tabSelected(tab));
      }
    });
    // The run's items: all of them for another run, then those after the last one read.
    effect(() => {
      const id = this.conversationId();
      untracked(() => this.follow(id));
    });
    // Not started: the preview of the agent and account asked for, or the project's defaults, which another run of the
    // issue starts from. The page stays when only its query changes, so another issue starts with nothing of the last
    // one's start review.
    effect(() => {
      const of = `${this.connection()}\n${this.key()}`;
      const [phase, fresh, agent, account] = [this.phase(), this.anotherRun(), this.agent(), this.account()];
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
    // Clearing a request can free the agent without changing the run version or transcript.
    let previous: Run | null = null;
    let available = false;
    effect(() => {
      const r = this.run();
      const sameRun = r?.id === previous?.id;
      // A shared merge can finish in another task without starting a turn here.
      const phaseChanged = !sameRun || r?.state !== previous?.state ||
        r?.agentGeneration !== previous?.agentGeneration || (!!previous?.mergeQueue && !r?.mergeQueue);
      const planChanged = !available || phaseChanged || r?.version !== previous?.version ||
        r?.seq !== previous?.seq;
      const approvalsChanged = sameRun && r?.approvals !== previous?.approvals;
      previous = r;
      available = !this.branchBlock();
      untracked(() => {
        if (!r || r.state === 'changed') return;
        // On return from the browser the list can know about a question whose event the chat missed.
        if (sameRun && r.seq > this.seq) void this.pull();
        if (approvalsChanged) {
          if (r.approvals) void this.readCalls();
          else {
            this.callsRead++;
            this.waitingCalls.set([]);
          }
        }
        if (phaseChanged) void this.readDiff(r.id);
        if (planChanged && available) void this.readPlan(r.id);
      });
    });
    onJiraRefresh(() => {
      const site = this.connectionInfo();
      if (site?.kind === 'jira' && site.state === 'connected' && !this.statusChange() && this.pendingIssueRead !== this.issueReads) {
        void this.readIssue(site.id, this.key(), true);
      }
    });
    const offs = [
      this.events.on('development.issue-status', e => {
        if (e.connectionId === this.connection() && e.key === this.key()) void this.readIssue(e.connectionId, e.key);
      }),
      this.events.on('development.issue-changed', e => {
        if (e.connectionId === this.connection() && e.key === this.key()) void this.readIssue(e.connectionId, e.key);
      }),
      this.events.on('development.run', (e) => {
        if (e.runId !== this.conversationRun()?.id) return;
        void this.pull();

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
    // In Tasks, every conversation opens at its newest message. A standalone review has its own landing point.
    effect(() => {
      this.waitingCalls();
      if (this.workspace()) {
        const id = this.conversationId();
        if (id && this.workspaceChatVisible() && !this.fragment() && this.entries().length) {
          afterNextRender(() => this.followWorkspaceTail(id), { injector: this.injector });
        }
        return;
      }
      const id = this.phase() === 'work' && this.entries().length ? this.run()!.id : null;
      const end = id ? this.end() : null;
      const opening = id !== this.shownEnd;
      if (!end || (!opening && Math.abs(end.below) >= NEAR_END)) return;
      const scrollTop = end.main.scrollTop;
      this.shownEnd = id;
      afterNextRender(() => {
        if (id === this.conversationId() && end.main.scrollTop === scrollTop) this.toNewest(opening ? 0 : end.below);
      }, { injector: this.injector });
    });
    // The viewport and message heights can change after rendering, e.g. when a picture loads or the inspector resizes.
    effect(onCleanup => {
      if (!this.workspace()) return;
      const thread = this.thread()?.nativeElement;
      const transcript = this.transcript()?.nativeElement;
      const id = this.conversationId();
      if (!thread || !transcript || !id) return;
      const resized = new ResizeObserver(() => this.followWorkspaceTail(id));
      resized.observe(thread);
      resized.observe(transcript);
      onCleanup(() => resized.disconnect());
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
      if (this.tabFragment()) return;
      if (this.phase() === 'review' && (!f || f === 'tk-review')) {
        if ((this.itemsLoaded() || this.itemsError()) && (this.openingReview || f) && this.arrived !== 'tk-review') {
          untracked(() => this.arrive('tk-review', !!f));
        }
      } else if (f && this.ready() && f !== this.arrived) {
        untracked(() => this.arrive(f));
      }
    });
    afterNextRender(() => this.watchScroll());
  }

  /**
   * The page scrolls in the shell's main: the header leaves while it scrolls down past it and comes back as soon as it
   * scrolls up. 4px of travel counts as a direction, so a slow wheel doesn't flicker it.
   */
  private watchScroll(): void {
    if (this.workspace()) return;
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

  /** A follow-up resumes work on a ticket in review, regardless of the run's own phase. */
  protected async followUp(request: Promise<RunSent>): Promise<void> {
    if (this.statusChange()) return;
    const original = this.seeded ? null : this.issue();
    const sent = await request.catch(() => null); // The composer handles a failed send.
    if (!sent) return;
    const { connectionId, key } = sent.run;
    const here = () => !this.destroyRef.destroyed && this.connection() === connectionId && this.key() === key;
    // The fresh read can replace a cached ticket while sending. Never decide from a list or cache entry alone.
    const current = here() && !this.seeded ? this.issue() : original;
    const issue = current ?? await this.api.issue(connectionId, key).catch(() => null);
    if (!issue || issue.connectionId !== connectionId || issue.key !== key || statusGroup(issue) !== 'review') return;

    if (here() && this.statusChange()) return;
    const change = this.moveToProgress(issue);
    if (here()) await this.ticketStatusChanged(change);
  }

  private async moveToProgress(issue: Issue): Promise<Issue | null> {
    const { connectionId, key, status } = issue;
    const title = `Message sent, but ${key} couldn’t move to In progress`;
    try {
      const choices = await this.api.issueTransitions(connectionId, key);
      const move = choices.find(t => t.status.toLowerCase() === 'in progress' && statusGroup(t) === 'progress');
      if (!move) {
        this.toasts.show({ tone: 'warning', title, body: `No transition from ${status} to In progress is available.` });
        return null;
      }
      const moved = await this.api.transitionIssue(connectionId, key, move.id, status, move.status);
      return { ...issue, status: moved.status, statusCategory: moved.statusCategory };
    } catch (error) {
      this.toasts.show({ tone: 'warning', title, body: problem(error, title).detail });
      return null;
    }
  }

  protected async ticketStatusChanged(change: Promise<Issue | null>): Promise<void> {
    this.statusChange.set(change);
    const updated = await change;
    if (this.destroyRef.destroyed || this.statusChange() !== change) return;
    this.statusChange.set(null);
    if (!updated) {
      await this.readIssue(this.connection(), this.key());
      return;
    }
    if (updated.connectionId !== this.connection() || updated.key !== this.key()) return;
    // A read started before the tracker confirmed the change may still be in flight.
    ++this.issueReads;
    const issue = this.issue();
    if (issue) {
      const current = { ...issue, status: updated.status, statusCategory: updated.statusCategory };
      if (statusGroup(current) === 'review' && this.pageEl.querySelector('#tk-chat-actions :focus')) {
        this.composer()?.focus();
      }
      this.issue.set(current);
      this.known.remember(current);
      this.issueLoaded.emit(current);
      // The rest of an earlier read is confirmed by a read that starts after the change.
      if (this.seeded) void this.readIssue(this.connection(), this.key());
    } else {
      // Only the list's copy was shown: the read it superseded is made again.
      void this.readIssue(this.connection(), this.key());
    }
  }

  private async readIssue(connection: string | undefined, key: string | undefined, refresh = false): Promise<void> {
    const read = ++this.issueReads;
    if (!connection || !key) return;
    this.pendingIssueRead = read;
    const site = this.connectionInfo();
    const current = () => !this.destroyRef.destroyed && read === this.issueReads && connection === this.connection()
      && key === this.key() && (!site || (site.version === this.connectionInfo()?.version && site.state === this.connectionInfo()?.state));
    try {
      const issue = await this.api.issue(connection, key);
      // The last read wins: another ticket opened, or a start moved this one, while it was read.
      if (current()) {
        const previous = this.issue();
        // Leave the status menu and its workflow choices alone when Jira has no changes.
        if (!refresh || !previous || previous.updatedAt !== issue.updatedAt ||
          previous.status !== issue.status || previous.statusCategory !== issue.statusCategory) this.issue.set(issue);
        this.seeded = false;
        this.known.remember(issue);
        this.issueError.set(null);
        this.issueLoaded.emit(issue);
        this.issueReadAt.set(new Date(this.time.now()).toISOString());
      }
    } catch (error) {
      if (current()) {
        this.known.forget({ connectionId: connection, key });
        // An earlier read that this one could not confirm is not shown any longer.
        if (this.seeded || (isApiError(error) && [401, 403, 404, 422].includes(error.status))) {
          this.issue.set(null);
          this.issueReadAt.set(null);
          this.seeded = false;
        }
        this.issueError.set(problem(error, 'The issue didn’t load'));
      }
    } finally {
      if (this.pendingIssueRead === read) this.pendingIssueRead = null;
    }
  }

  protected retryIssue(): void {
    this.issueError.set(null);
    void this.readIssue(this.connection(), this.key());
  }

  /** A field changed in the issue tab: the title, type, priority and assignee shown elsewhere are read again. */
  protected issueEdited(): void {
    void this.readIssue(this.connection(), this.key());
  }

  protected editTitle(): void {
    this.readSource.set(true);
    if (this.reader()?.fields.error()) this.reader()?.fields.reload();
    this.editingTitle.set(true);
  }

  protected closeTitle(): void {
    this.editingTitle.set(false);
    afterNextRender(() => this.doc.querySelector<HTMLElement>('#work-title button')?.focus(), { injector: this.injector });
  }

  protected openRunSetup(): void {
    this.arrive('tk-start-text');
  }

  private showIssue(issue: boolean): void {
    if (issue === this.issueTab()) return;
    this.issueTab.set(issue);
    void this.router.navigate([], {
      relativeTo: this.route, queryParams: { tab: issue ? 'issue' : null },
      queryParamsHandling: 'merge', replaceUrl: true,
    });
  }

  protected askInChat(): void {
    this.showIssue(false);
    this.paneChange.emit('chat');
    afterNextRender(() => this.composer()?.focus(), { injector: this.injector });
  }

  protected async viewRequest(): Promise<void> {
    const id = this.following;
    // A run update can arrive before the matching conversation item or endpoint request.
    if (!this.doc.getElementById('tk-waiting')) {
      await Promise.all([this.pull(), this.readCalls(), this.store.refreshRuns()]);
      if (this.destroyRef.destroyed || id !== this.following) return;
      if (this.pendingRequest() && !this.waitingCalls().length &&
          !this.entries().some(e => (e.kind === 'question' || e.kind === 'permission') && e.state === 'waiting')) {
        this.toasts.show({ tone: 'warning', title: 'The request hasn’t loaded',
          body: this.run()?.approvals ? 'Check Approvals for this run.' : 'Reopen the task to refresh the conversation.' });
      }
    }
    this.arrive('tk-waiting');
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
    const selected = new Set(folderIds ?? previewFolderIds(this.preview()));
    const tokens = [...this.manualFolders()].filter(([id]) => selected.has(id)).map(([, choice]) => choice.token);
    const overrides = Object.entries(this.baseBranches()).filter(([id]) => selected.has(id));
    const bases = overrides.length ? Object.fromEntries(overrides) : undefined;
    // A lone GitHub clone is discovered by its origin and has no configured id.
    const folders = folderIds?.length && !(folderIds.length === 1 && folderIds[0] === 'remote') ? folderIds : undefined;
    // Another choice for the issue on screen: the core may take the issue from that preview, not the ticket system.
    const from = this.preview()?.previewId;
    const load = (selectedAgent?: string, selectedAccount?: string) =>
      this.api.previewRun(c, k, selectedAgent, selectedAccount, folders, bases, from, ...(tokens.length ? [tokens] : []));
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

  protected chooseAccount(c: StartChoice): void {
    // Show the pick at once: the switcher and instructions placeholder must not wait for previewRun.
    const current = this.preview();
    if (current && (current.agent !== c.agent || current.accountId !== c.accountId)) {
      this.preview.set({
        ...current,
        agent: c.agent,
        agentName: c.agentName,
        accountId: c.accountId,
        accountName: c.accountName,
        model: null,
        effort: null,
      });
    }
    void this.readPreview(c.agent, c.accountId, this.previewRequest().folderIds);
  }

  protected async addFolder(): Promise<void> {
    const task = this.preview();
    if (!task || !this.desktop.projectFolderPickerAvailable || this.folderPicker()) return;
    const pick = {};
    this.folderPicker.set(pick);
    const current = () => !this.destroyRef.destroyed && this.folderPicker() === pick && this.phase() === 'start';
    try {
      const picked = await this.desktop.chooseProjectFolder();
      if (!picked || !current()) return;
      const project = await this.api.scopeBranches(task.connectionId, task.scope, { folderToken: picked.token });
      const preview = this.preview();
      if (!current() || !preview) return;
      const { folder, branches, defaultBranch } = project;
      if (!folder || !defaultBranch) {
        this.toasts.show({ tone: 'danger', title: 'The folder wasn’t added', body: 'Choose a Git repository with at least one commit.' });
        return;
      }
      const selected = new Set(this.previewRequest().folderIds ?? previewFolderIds(preview));
      // Compare the core's canonical folder, including for an alias of a clone found by its GitHub remote.
      const match = previewFolders(preview).find(f => f.id === folder.id || f.folder === folder.folder);
      const id = match?.id ?? folder.id;
      if (!match || this.manualFolders().has(id)) {
        this.manualFolders.update(choices => new Map(choices).set(id, { ...project, token: picked.token }));
        // A fresh grant may replace an expired one whose selected branch has since gone away.
        if (this.baseBranches()[id] && !branches.includes(this.baseBranches()[id])) {
          this.baseBranches.update(bases => ({ ...bases, [id]: defaultBranch }));
        }
      } else if (selected.has(id)) {
        this.toasts.show({ title: 'Repository already selected', body: folder.folderDisplay });
        return;
      }
      this.chooseFolders([...selected.add(id)]);
    } catch (error) {
      if (current()) this.toasts.show({ tone: 'danger', title: 'The folder wasn’t added',
        body: isApiError(error) ? error.detail : desktopErrorText(error, 'Choose a Git repository again.') });
    } finally {
      if (this.folderPicker() === pick) this.folderPicker.set(null);
    }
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
    if (run.key !== this.key() || run.connectionId !== this.connection()) {
      this.store.setRun(run);
      void this.store.refreshRuns();
      return;
    }
    this.resetPreview();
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

  /** Selecting a tab changes the view. Only submitting the setup starts an agent. */
  protected tabSelected(tabId: string): void {
    if (tabId === 'work-tab-issue') {
      this.showIssue(true);
      return;
    }
    if (tabId === 'tk-run-new') {
      if (this.store.runs() === null) this.showRun('new');
      else if (this.newRun() || !this.runs().length) this.showIssue(false);
      else this.startAnotherRun();
      return;
    }
    const run = this.runs().find((r) => `tk-run-${r.id}` === tabId);
    if (run) this.showRun(run.id);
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
    if (this.workspace()) {
      this.issueTab.set(false);
      if (this.pane() && this.pane() !== 'chat') this.paneChange.emit('chat');
    }
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: this.workspace() ? { run: id, tab: null } : { run: id },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** Forgets the start review, and any read of it under way. */
  private resetPreview(): void {
    ++this.previewReads;
    this.previewRequest.set({});
    this.baseBranches.set({});
    this.manualFolders.set(new Map());
    this.folderPicker.set(null);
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
    this.shownEnd = null;
    this.workspacePinned = true;
    this.workspaceLayout = null;
    this.arrived = null;
    this.openingReview = !this.workspace() && phaseOf(this.run()) === 'review';
    this.itemRead = null;
    this.callsRead++;
    this.diffRead = null;
    this.initialSeq = this.run()?.seq ?? 0;
    this.selectedReply.set(null);
    this.items.set([]);
    this.pullActivity.set(new Map());
    this.itemsLoaded.set(false);
    this.itemsError.set(null);
    // The changes last read for this run show at once. The read that follows replaces them.
    this.diff.set(id ? this.diffs.diff(id) : null);
    this.diffSeeded = !!this.diff();
    this.diffError.set(null);
    this.plan.set(null);
    this.checkingBranches.set(false);
    this.planError.set(null);
    this.waitingCalls.set([]);
    this.seq = 0;
    if (id) void this.pull();
    else if (this.workspace()) afterNextRender(() => {
      const thread = this.thread()?.nativeElement;
      if (thread && !this.conversationRun() && !this.fragment()) thread.scrollTop = 0;
    }, { injector: this.injector });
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
    const read = ++this.callsRead;
    try {
      const rows = await this.api.runApprovals(r.id);
      if (read === this.callsRead) this.waitingCalls.set(rows.map((a) => this.callOf(a, r)));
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
      return this.itemRead.done;
    }
    let finish!: () => void;
    const read = { again: false, done: new Promise<void>(resolve => finish = resolve) };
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
      finish();
    }
  }

  private merge(items: readonly RunItem[]): void {
    if (!items.length) return;
    this.pullActivity.update(previous => pullActivity(previous, items));
    const byId = new Map(this.items().map((i) => [i.itemId, i]));
    for (const i of items) byId.set(i.itemId, i);
    this.items.set([...byId.values()].sort((a, b) => a.position - b.position));
  }

  protected focusAfterPull(): void {
    this.pageEl.querySelector<HTMLElement>(
      '[aria-labelledby="tk-changes-t"] li:not([hidden]) button, #tk-review-t, button[aria-controls="tk-run"]',
    )?.focus();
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
          const previous = this.diff();
          // An external edit changes the reviewed tree without a new agent turn.
          if (previous && !this.diffSeeded && !this.checkingBranches() &&
              (diff.treeSha !== previous.treeSha || diff.headSha !== previous.headSha || diff.baseSha !== previous.baseSha)) {
            void this.readPlan(id);
          }
          this.diff.set(diff);
          this.diffSeeded = false;
          this.diffs.remember(id, diff);
          this.diffError.set(null);
        } catch (e) {
          if (this.diffRead !== read) return;
          this.diffs.forget(id);
          // Changes kept from an earlier visit that this read could not confirm are not shown any longer.
          if (this.diffSeeded) {
            this.diff.set(null);
            this.diffSeeded = false;
          }
          this.diffError.set(problem(e, 'The changes didn’t load'));
        }
      } while (read.again && this.diffRead === read);
    } finally {
      if (this.diffRead === read) this.diffRead = null;
    }
  }

  private actionsRead = 0;

  protected async readPlan(id: string): Promise<void> {
    if (id !== this.following || this.branchBlock()) return;
    const read = ++this.actionsRead;
    this.checkingBranches.set(true);
    try {
      const plan = await this.api.runActions(id);
      if (id !== this.following || read !== this.actionsRead) return;
      this.plan.set(plan);
      this.planError.set(null);
    } catch (e) {
      if (id === this.following && read === this.actionsRead) this.planError.set(problem(e, 'The available actions couldn’t be loaded'));
    } finally {
      if (id === this.following && read === this.actionsRead) this.checkingBranches.set(false);
    }
  }

  protected bypassClosed(value: string): void {
    const answer = this.bypassAnswer;
    this.bypassAnswer = null;
    answer?.(value === 'bypass');
  }

  protected async refreshActions(id: string): Promise<void> {
    await this.store.refreshRuns();
    if (this.following === id) await this.readPlan(id);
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
    if (!r || !canStopRun(r) || this.busy()) return;
    this.stopDialog().open(opener);
  }

  /**
   * Try again on the usage limit's alert: the agent goes on where its turn stopped, asked for the brief or the plan it
   * didn't report; a test plan the limit stopped starts again with it.
   */
  protected async retryLimit(): Promise<void> {
    const r = this.run();
    if (!r || this.busy() || !this.retryShown()) return;
    this.busy.set('retry');
    try {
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

  protected async stop(): Promise<void> {
    const r = this.run();
    if (!r || !canStopRun(r) || this.busy()) return;
    const ok = await this.act('stop', () => this.api.stopRun(r.id), 'The run didn’t stop');
    this.stopDialog().close(ok ? 'stopped' : '');
    if (ok)
      this.toasts.show({
        title: 'Run stopped',
        body: 'Send a message to continue in the same worktree.',
      });
  }

  protected async resume(): Promise<void> {
    const r = this.run();
    if (!r || !resumable(r) || this.busy()) return;
    if (await this.act('resume', () => this.api.resumeRun(r.id), 'The run didn’t continue'))
      this.toasts.show({
        title: 'Run continued',
        body: `${this.agentName()} picks up the same conversation.`,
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
    this.diffs.forget(r.id);
    // The address stops naming a run that is gone: the task shows the one it opens with.
    if (this.chosen() === r.id) this.showRun(null);
    this.toasts.show({
      title: `${name} on ${r.key} discarded`,
      body: `The worktree and the branch are deleted.${others && ` ${others}`}`,
    });
  }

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
        if (id) void this.readPlan(id);
      }
      return null;
    } finally {
      this.busy.set(null);
    }
  }

  /** Open the requested tab over the conversation without switching the active workspace pane. */
  protected viewBrowser(page: { tabId: string; url?: string }): void {
    this.runBrowser()?.openAt(page.tabId, page.url);
  }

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

  protected openDiff(opener: HTMLElement, repository: string | null = null): void {
    this.diffRepository.set(repository);
    this.diffQuery.set('');
    this.diffFileLimit.set(DIFFS_PER_BATCH);
    this.expandedDiffs.set(new Set());
    const id = this.run()?.id;
    if (id) void this.readDiff(id);
    this.diffDialog().open(opener);
  }

  protected readonly publishWithAgent = async (request: ReviewBranches): Promise<boolean> => {
    const run = this.run();
    if (!run || this.publicationBlock() || !this.plan()) return false;
    const current = () => !this.destroyRef.destroyed && this.run()?.id === run.id &&
      (this.run()?.agentGeneration ?? 0) === (run.agentGeneration ?? 0);
    this.publishing.update(ids => [...ids, run.id]);
    try {
      const sent = await this.api.publishWithAgent(run.id, { ...request, agentGeneration: run.agentGeneration ?? 0 });
      if (!current()) return true;
      this.messageChanged(sent.run);
      if (!request.prMode) this.arrive('tk-reply');
      if (sent.run.mergeQueue) {
        this.toasts.show({ tone: sent.warnings.length ? 'warning' : 'info', title: 'Merge queued',
          body: [sent.run.mergeQueue, ...sent.warnings].join(' ') });
      } else if (sent.warnings.length) {
        this.toasts.show({ tone: 'warning', title: 'Agent request sent', body: sent.warnings.join(' ') });
      }
      return true;
    } catch (error) {
      if (!current()) return false;
      const p = problem(error, 'The agent request wasn’t sent');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
      if (isApiError(error) && error.status === 409) await this.refreshActions(run.id);
      return false;
    } finally {
      this.publishing.update(ids => ids.filter(id => id !== run.id));
    }
  };

  /** The timeline restored the queued message into this run’s own draft. */
  protected editQueued(): void {
    this.composer()?.focus();
  }

  protected showMoreDiffs(): void {
    this.diffFileLimit.update(n => n + DIFFS_PER_BATCH);
  }

  /** A search that narrows the files to one opens it; typing on leaves that file as the person set it. */
  protected searchDiffs(query: string): void {
    const before = this.foundDiff();
    this.diffQuery.set(query);
    const found = this.foundDiff();
    if (found && found !== before) this.setDiffExpanded(found, true);
  }

  protected setDiffExpanded(path: string, open: boolean): void {
    this.expandedDiffs.update(paths => {
      const next = new Set(paths);
      if (open) next.add(path);
      else next.delete(path);
      return next;
    });
  }

  /** Opens every file shown, or closes them all once every one shown is open. */
  protected toggleAllDiffs(): void {
    this.expandedDiffs.set(
      this.allDiffsExpanded() ? new Set() : new Set([...this.expandedDiffs(), ...this.visibleDiffs().map(f => f.path)]),
    );
  }

  /** The scrolling page, and how far below its edge the conversation's column ends: 0 where the newest entry shows. */
  private end(): { readonly main: Element; readonly below: number } | null {
    if (this.workspace()) {
      if (!this.workspaceChatVisible()) return null;
      // An archived chat ends the thread too: the next run's setup is in the message box's place under it.
      const main = this.thread()?.nativeElement;
      return main ? { main, below: main.scrollHeight - main.clientHeight - main.scrollTop } : null;
    }
    const column = this.column()?.nativeElement;
    const main = column?.closest('main');
    return column && main
      ? { main, below: column.getBoundingClientRect().bottom - main.getBoundingClientRect().bottom }
      : null;
  }

  private workspaceChatVisible(): boolean {
    // A secondary pane replaces the chat only at narrow widths. Widening the window can reveal both again.
    const pane = this.pane() ?? 'chat';
    return !this.issueTab() && (pane === 'chat' || !!this.thread()?.nativeElement.getClientRects().length);
  }

  private followWorkspaceTail(id: string): void {
    if (this.conversationId() !== id || this.fragment()) return;
    if (!this.entries().length || (!this.items().length && !this.itemsLoaded())) return;
    const end = this.end();
    if (!end) return;
    const { main, below } = end;
    const tail = main.scrollTop + below;
    this.workspaceLayout = { width: main.clientWidth, height: main.clientHeight, tail };
    if (!this.workspacePinned) return;
    if (below) main.scrollTop = tail;
    this.shownEnd = id;
  }

  protected workspaceScrolled(): void {
    if (!this.shownEnd || this.shownEnd !== this.conversationId()) return;
    const end = this.end();
    const layout = this.workspaceLayout;
    if (!end || !layout) return;
    const { main, below } = end;
    // While text reflows, the browser can scroll its anchor before ResizeObserver has seen the new dimensions.
    if (main.clientWidth !== layout.width || main.clientHeight !== layout.height
        || Math.abs(main.scrollTop + below - layout.tail) > 1) return;
    // Scroll offsets can be fractional even when the browser is at the last pixel.
    this.workspacePinned = Math.abs(below) <= 1;
  }

  /** In-place updates such as a new command preview keep the reader's position when the end hasn't moved. */
  protected toNewest(previousGap = 0): void {
    const end = this.end();
    if (end && end.below !== previousGap) end.main.scrollTop += end.below;
  }

  protected selectReply(itemId: string): void {
    this.selectedReply.set(itemId);
    afterNextRender(() => this.composer()?.focus(), { injector: this.injector });
  }

  /** Explicit destinations take keyboard focus. Default review positioning only scrolls. */
  private arrive(id: string, focus = true): void {
    if (this.workspace()) {
      if (id !== 'tk-reply' && id !== 'tk-staging') this.workspacePinned = false;
      this.showIssue(false);
      this.paneChange.emit(id === 'tk-review' || id === 'tk-staging' ? 'details' : 'chat');
    }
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
        if (id === 'tk-staging') this.revealInInspector(target);
        else if (id === 'tk-review' && !this.workspace()) this.positionReview(this.doc.getElementById('tk-summary') ?? target, focus);
        else target.scrollIntoView?.({ block: id === 'tk-reply' ? 'nearest' : 'start' });
        if (focus) target.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }

  /** scrollIntoView can move the entire workspace even when the row is already visible. */
  private revealInInspector(target: HTMLElement): void {
    const inspector = target.closest<HTMLElement>('.work-inspector');
    if (!inspector) return;
    const pane = inspector.getBoundingClientRect();
    const row = target.getBoundingClientRect();
    if (row.top < pane.top || row.height > pane.height) inspector.scrollTop += row.top - pane.top;
    else if (row.bottom > pane.bottom) inspector.scrollTop += row.bottom - pane.bottom;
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
      const actionsTop = sidebar.getBoundingClientRect().top - viewport.top;
      const offset = actionsTop - main.clientHeight / 2;
      main.scrollTop += focusSummary ? Math.min(offset, summaryTop) : offset;
    }
  }
}
