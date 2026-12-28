import { NgTemplateOutlet } from '@angular/common';
import {
  afterEveryRender,
  afterNextRender,
  afterRenderEffect,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  Injector,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { AgentModelOption } from '../pages/task/task.data';
import { Announcer } from '../kit/announcer';
import { besideDialog } from '../kit/dialog';
import { GwSidebarToggle } from '../kit/sidebar';
import { GwMenu, GwMenuTrigger } from '../kit/menu';
import { MenuService } from '../kit/menu.service';
import { GwIcon } from '../kit/icons';
import { ThemeService, GwThemeControl } from '../kit/theme';
import { GwToasts, Toasts } from '../kit/toast';
import { cursorModelLabel, cursorModelOption } from '../pages/task/cursor-model';
import { GwModelPicker } from '../pages/task/model-picker';
import { NamedTickets } from './tickets/named-tickets';
import { NewTicket, type CreatedTicket, type SentTicket, type TicketOrigin } from './tickets/new-ticket';
import type { TicketName } from './tickets/ticket-name';
import type { UsualProject } from './tickets/ticket-start';
import { initials } from './tickets/ticket-icons';
import { Tasks, Ticket, TicketSettings, TicketsStore, beginning, systemName, type Issue } from './tickets/tickets';
import { failure } from './tickets/tickets-store';
import { AccessBanner, WorkspaceBrowser, BrowserSettings } from './browser/browser';
import { WebPeek } from './browser/web-peek';
import { AppRequest } from './computer/app-request';
import { AppPane, AppWindow } from './computer/app-window';
import { Computer } from './computer/computer';
import { AssistControl } from './assist/assist-control';
import { AssistNow, inHand } from './assist/assist-now';
import { AssistSettingsPage } from './assist/assist-settings';
import { AssistStore, releaseName, releasePath, requestOf, type Idea } from './assist/assist-store';
import { AssistWindow } from './assist/assist-window';
import { IdeaContext, IdeaLine, ideasPath } from './assist/ideas';
import { QueueBar } from './assist/queue-bar';
import { ReleasePage } from './assist/release-page';
import { AtWork } from './at-work';
import { FolderSettings, FolderTrustDialog } from './folder-trust';
import { PaneEdge } from './pane-edge';
import { DeleteRunButton, RunDelete } from './run-delete';
import { AddContext } from './add-context';
import { MOST_FILES, TOO_MANY, forMessage, takeFiles } from './attachments';
import { fileIcon } from './file-view';
import { codeOf, request } from './client';
import { fitting } from './fitting';
import { folderIcon } from './folders';
import { Questions } from './questions';
import { Transcript } from './transcript';
import { GraiConsole } from './grai-console';
import { ApprovalRequestCard } from './approval-request';
import { Linked } from './address-link';
import { Formatted } from './formatted';
import { AgentMark, Loading, RunState, SourceMark, agentName, modeIcon } from './parts';
import { ProjectPicker, UNDECIDED } from './project-picker';
import { RunDetails, type RunRepository } from './run-details';
import { RunRepos, placement, repositoriesOf, type SaveRepos } from './run-repos';
import { RemedyButton } from './remedy';
import { nextStep } from './next-step';
import { InOrder, Outbox, messageOf, type Outgoing } from './outbox';
import { Notices, newsOf, resultOf } from './notices';
import { ReviewActions, type Following } from './review-actions';
import { RunBar } from './run-bar';
import { RunDialogs, revisionsOf, type ReviewStep } from './run-review';
import { RunTest } from './run-test';
import { RunReviews } from './run-reviews';
import {
  active,
  briefOf,
  finished,
  plural,
  resolveProject,
  runPath,
  splitTitle,
  wide,
  workBranch,
  workTitle,
} from './run-view';
import { TaskPicker } from './task-picker';
import { testEnd, testOf } from './test-state';
import { WorkspaceUpgrade } from './upgrade';
import { answering, sharesOf } from './usage/usage';
import { RunUsage } from './usage/run-usage';
import { UsageDialog } from './usage/usage-dialog';
import { UsagePage } from './usage/usage-page';
import { Chats } from './work/chats';
import { Pictures, PictureTile, PictureViewer, type Viewing } from './pictures';
import { ProjectForm } from './work/project-form';
import { MemoryPage } from './memory/memory-page';
import { MemoryStore } from './memory/memory-store';
import { ProjectPage } from './work/project-page';
import { RecentWork } from './work/recent-work';
import { WaitingRows } from './work/waiting-rows';
import { Arrival, type Part } from './work/arrival';
import { Finishing, FinishWindow } from './work/finish-window';
import { StageList } from './work/stage-list';
import { inWork, signOf, stageOf, stuck, unmerged } from './work/stages';
import { undecided, waitingOf, workOf } from './work/work';
import {
  blank,
  navigation,
  modelAge,
  MODEL_TTL_MS,
  nextMatch,
  relevant,
  runModels,
  settings,
  ticketCommand,
  type Agent,
  type Attachment,
  type Branches,
  type Choice,
  type Draft,
  type ModelCatalog,
  type Project,
  type Selection,
  type Run,
  type Snapshot,
  type Status,
  type Thread,
} from './model';

/** A run that has been sent off, as its page shows it until the core has it. */
export interface Departure {
  readonly run: Run;
  readonly thread: Thread;
  /** What the person waits for. */
  readonly phase: string;
  /** The person has stopped the agent before it could begin. */
  readonly stopped?: boolean;
}
/** A window for a new ticket that has closed, and what waits for its ticket. */
interface SentAway {
  readonly title: string;
  /** The notice about it. */
  readonly notice: number;
  /** The page where the person has pressed the button. */
  readonly visits: number;
  /** The chat that gets a link to the ticket. */
  readonly chat?: Run;
  /** Tells the unsent message whether it has got the ticket. */
  readonly settle?: (made: boolean) => void;
  /** The unsent message whose words are in the ticket. */
  readonly draft?: { readonly id: string; readonly text: string };
  /** What was in the message box before the page showed the new run. */
  readonly page?: string;
  /** There is no ticket, so the window waits until no other one is open. */
  readonly refused?: boolean;
}
/** The pages with a name of their own. Projects, tasks and chats have the name of what they show. */
const titles: Readonly<Record<string, string>> = {
  ...Object.fromEntries(navigation.map(([page, name]) => [page, name])),
  welcome: 'Welcome',
  grai: 'GRAI',
  settings: 'Settings',
  usage: 'Usage & limits',
  release: 'Release',
};
const NO_EFFORTS: readonly string[] = [];
const NO_MODELS: readonly AgentModelOption[] = [];
const MODEL_REFRESH_AFTER_MS = MODEL_TTL_MS - 5 * 60_000;
/** What a plan has left is asked for again after this time, when the person comes back to it. */
const USAGE_TTL_MS = 10 * 60_000;
/** How a request in GRAI ended, by its state in the core. */
const outcomes: Readonly<Record<string, string>> = {
  running: 'Approved in GRAI.',
  completed: 'Approved in GRAI.',
  failed: 'Approved in GRAI.',
  rejected: 'Declined in GRAI.',
  cancelled: 'GRAI withdrew the request.',
  expired: 'The request expired.',
};

function catalogOf(app: Agent): ModelCatalog {
  const { models, modelLabels, modelEfforts, efforts, modelsCheckedAt, defaultModel, fastModels, ultraModels } = app;
  return { models, modelLabels, modelEfforts, efforts, modelsCheckedAt, defaultModel, fastModels, ultraModels };
}

function withCatalogTime(app: Agent) {
  return { ...app, modelsCheckedAt: app.modelsCheckedAt ?? Date.now() };
}

const appCatalog = ['claude-desktop', 'codex', 'antigravity', 'cursor', 'copilot'];
const appOrder = (a: Agent, b: Agent) => appCatalog.indexOf(a.id) - appCatalog.indexOf(b.id);

interface AppOperation {
  action: 'connect' | 'switch' | 'disconnect' | 'install' | 'locate' | 'refresh';
  readonly signIn: boolean;
  cancelling: boolean;
}

/** Repeats a list until what it is made of changes, so the views below it only update for a reason. */
function remembered<T>() {
  let last: { parts: readonly unknown[]; value: T } | undefined;
  return (parts: readonly unknown[], make: () => T) => {
    if (!last || parts.some((part, i) => part !== last!.parts[i])) last = { parts, value: make() };
    return last.value;
  };
}

/** Drafts of new runs carry the id of their ticket. */
const TASK = 'task/';
/** The message box of a run whose ticket is on its way. Nothing of it goes to the core yet. */
const STARTING = 'starting/';
/** A pause that long ends a stretch of typing. */
const TYPING_MS = 300;
/** Conversations stay in memory, so going back to a run shows it at once. */
const THREADS = 12;
/** So many tickets of old work are read for the list of what waits when no list of tickets has them. */
const OLD_TICKETS = 10;
/** The search is the one window that says nothing about an error, and the one that its own shortcut closes. */
const SEARCH = 'Search workspace';
/** The results of the search that open the window for a new ticket, empty or with the words of the search. */
const NEW_TICKET = 'new-ticket';
const TICKET_OF_WORDS = 'new-ticket/words';
/** The result for a ticket that the search names and no list has, before the ticket system has answered. */
const LOOKUP = 'lookup/';
/** The permission modes, each with what it lets the agent do. */
const permissions = [
  ['manual', 'Manual', 'You approve every edit and each change with git or gh.'],
  ['auto', 'Auto', 'Edits apply at once. You approve each change with git or gh.'],
  ['bypass', 'Bypass', 'Edits and shell commands run without asking.'],
  ['assist', 'Assist', 'Tests, has problems fixed and merges. Asks before risky changes.'],
] as const;
/** The menu moves its check on its own. New rows put it back where the setting is. */
const modeRows = () => permissions.map(([id, label, hint]) => ({ id, label, hint, key: Symbol(id) }));

/** The repositories of an unsent run, as the person set them for a project. */
interface Setup {
  readonly project: string;
  readonly rows: readonly Selection[];
}

@Component({
  selector: 'gw-root',
  templateUrl: './workspace.html',
  imports: [
    AccessBanner,
    AddContext,
    AgentMark,
    AppPane,
    AppRequest,
    AppWindow,
    FinishWindow,
    Formatted,
    Linked,
    GwMenu,
    GwMenuTrigger,
    GwModelPicker,
    GwToasts,
    GraiConsole,
    ApprovalRequestCard,
    AssistControl,
    AssistNow,
    AssistSettingsPage,
    AssistWindow,
    IdeaContext,
    IdeaLine,
    QueueBar,
    ReleasePage,
    PictureTile,
    PictureViewer,
    Loading,
    ProjectForm,
    MemoryPage,
    ProjectPage,
    ProjectPicker,
    Questions,
    RemedyButton,
    ReviewActions,
    AtWork,
    PaneEdge,
    RunBar,
    RunDetails,
    RunDialogs,
    RunRepos,
    RunState,
    RunTest,
    RunUsage,
    StageList,
    SourceMark,
    TaskPicker,
    Transcript,
    WebPeek,
    WorkspaceBrowser,
    WorkspaceUpgrade,
    UsageDialog,
    UsagePage,
    BrowserSettings,
    FolderSettings,
    FolderTrustDialog,
    DeleteRunButton,
    RunDelete,
    Chats,
    RecentWork,
    WaitingRows,
    FormsModule,
    NgTemplateOutlet,
    GwSidebarToggle,
    GwIcon,
    GwThemeControl,
    Tasks,
    Ticket,
    NewTicket,
    TicketSettings,
  ],
  host: {
    '[class.workspace-desktop]': 'desktopTitlebar',
    '(window:hashchange)': 'moved()',
    '(window:keydown)': 'key($event)',
    '(window:focus)': 'resumeDiscovery()',
    '(window:online)': 'resumeDiscovery()',
  },
})
export class Workspace {
  readonly desktopTitlebar = window.workspaceTitlebar === true;
  readonly theme = inject(ThemeService);
  readonly tickets = inject(TicketsStore);
  readonly assist = inject(AssistStore);
  private readonly memory = inject(MemoryStore);
  private readonly computer = inject(Computer);
  readonly change = inject(ChangeDetectorRef);
  readonly sheet = viewChild.required<ElementRef<HTMLDialogElement>>('sheet');
  /** The pages in the sidebar. A new chat begins on Home as well, so it has no place of its own there. */
  readonly nav = navigation.filter(([page]) => page !== 'new');
  readonly settings = settings;
  permissions = modeRows();
  readonly modeIcon = modeIcon;
  readonly undecided = UNDECIDED;
  readonly ticketOfWords = TICKET_OF_WORDS;
  readonly agentName = agentName;
  readonly runPath = runPath;
  readonly finished = finished;
  readonly stageOf = stageOf;
  readonly plural = plural;
  readonly fileIcon = fileIcon;
  readonly pictures = inject(Pictures);
  readonly encode = encodeURIComponent;
  readonly reviews = inject(RunReviews);
  private readonly toasts = inject(Toasts);
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  private readonly owner = inject(DestroyRef);
  private readonly taskPage = viewChild(Ticket);
  private readonly dialogs = viewChild(RunDialogs);
  private readonly nextSteps = viewChild(ReviewActions);
  private readonly repos = viewChild(RunRepos);
  state?: Snapshot;
  returnTo = '';
  page = '';
  id = '';
  /** The open tab of a task: `issue`, `new`, or the id of a run. */
  tab = '';
  path = '';
  error = '';
  private refused = { text: '', code: '' };
  /** The code of the error on screen, when it came from the core. */
  get lacking() {
    return this.error === this.refused.text ? this.refused.code : '';
  }
  busy = false;
  /** The conversation whose answer is on its way. The person can open another one meanwhile. */
  private outgoing = '';
  /** That takes a moment. */
  private slow = false;
  /** What the person has sent and the core has not taken yet. */
  private readonly outbox = inject(Outbox);
  /** The drafts, the settings and the messages of one conversation reach the core in their order. */
  private readonly inOrder = new InOrder();
  /** The runs as the core has told them last. Those on screen have their next words already. */
  private told: Run[] = [];
  /** The conversations of Assist itself. No list shows them, but each has a page, and what they use counts. */
  private helpers: readonly Run[] = [];
  /** The runs that start on the page of their task, by their unsent message. */
  private readonly departures = new Map<string, Departure>();
  /** The run that has just been sent off on this page. It takes the place of the page until the person goes on. */
  setOff?: Departure;
  /** How many pages the person has opened. */
  private visits = 0;
  /** A ticket on its way for an unsent message. It resolves to whether the message has got it. */
  making?: { readonly id: string; readonly title: string; readonly done: Promise<boolean> };
  /** The last press on the button of the message box stopped the agent. */
  private stopped = false;
  /** The browser or Details covers the message box, and an error above it with that. */
  private covered = false;
  scanFailed = false;
  private asking = false;
  hub: Status = { state: 'checking', count: 0, message: 'Checking GRAI…' };
  apps: Agent[] = [];
  // A startup catalog can populate the composer but never establishes a verified app or account.
  private readonly startupModels = new Map<string, Agent>();
  private openedPreview = '';
  private restoredPicker = '';
  private readonly catalogs = new WeakMap<Agent, AgentModelOption[]>();
  private readonly refreshingModels = new WeakSet<Agent>();
  private readonly prefetchedModels = new WeakSet<Agent>();
  draft = blank();
  draftID = 'launch';
  files: Attachment[] = [];
  /** The message box asks whether its new work gets a ticket. Until the answer, the message stays unsent. */
  choosing = false;
  panel = false;
  /** The person has opened or closed Details on this page. Until then it follows the run. */
  private panelAsked = false;
  /** The window that adds files to the message is open. */
  attaching = false;
  /** The window for a new ticket, while it is open. */
  creating?: TicketOrigin;
  /** The tickets on their way. Their windows are closed, and come back when there is no ticket. */
  private readonly sentTickets = new Map<TicketOrigin, SentAway>();
  private readonly newTickets = viewChildren(NewTicket);
  private departed = 0;
  /** A message such as "create a ticket" that the person did not want a ticket for. The next press sends it. */
  private declined = '';
  thread?: Thread;
  /** The conversation could not be read and there is no earlier copy. */
  threadFailed = '';
  dialog = '';
  private readonly words = signal('');
  /** What the person types into the search field of a window. */
  get query() {
    return this.words();
  }
  set query(words: string) {
    this.words.set(words);
  }
  index = 0;
  /** Where the pointer last was over the results of the search. */
  private pointer = '';
  /** The error of the last reading. It goes with the next one that succeeds. */
  private unread = '';
  /** The run whose usage is on screen. */
  usageOf = '';
  /** When the usage page, or the account of a run, last asked what is left. */
  private readonly usageAsked = new Map<string, number>();
  /** What has to be fixed in a new chat, while the person decides about an unsent one. */
  private repair = '';
  /** The window for a project, while it is open. A new project comes without one. */
  editing?: { readonly project?: Project };
  selections: Selection[] = [];
  /** The repositories that the person set for an unsent run, until it starts. */
  private readonly setups = new Map<string, Setup>();
  /** Where the unsent chat worked before it took a task. */
  private before: { readonly project: string; readonly picked: boolean; readonly setup?: Setup } = { project: '', picked: false };
  /** Reading the branches of the selected project. */
  branches?: Promise<readonly Selection[]>;
  queueID = '';
  queueText = '';
  private branchEpoch = 0;
  /** The runs whose browser is open beside the conversation. */
  private readonly browsing = new Set<string>();
  /** The person opened a browser on this page, so they are told why there is none. */
  private browserAsked = false;
  /** A project created from a picker is chosen there. */
  private picker: '' | 'workspace' | 'repo' = '';
  private readonly waitingOnce = remembered<readonly Run[]>();
  private readonly aboveOnce = remembered<readonly Run[]>();
  private readonly substituteOnce = remembered<{ readonly id: string; readonly name: string } | undefined>();
  private readonly followingOnce = remembered<Following | undefined>();
  private readonly ticketRunsOnce = remembered<Run[]>();
  private readonly linkedChatsOnce = remembered<Run[]>();
  private readonly repositoriesOnce = remembered<readonly RunRepository[]>();
  private readonly workBranchOnce = remembered<string>();
  private readonly ticketWindowsOnce = remembered<readonly TicketOrigin[]>();
  private readonly shownOnce = remembered<Thread | undefined>();
  private readonly placesOnce = remembered<(readonly [path: string, name: string, icon: string, hint: string])[]>();
  private readonly threads = new Map<string, Thread>();
  /** The run opened last for each task. */
  lastRun: ReadonlyMap<string, string> = new Map();
  /** Unsent messages whose project the person picked. */
  private readonly chosen = new Set<string>();
  /** Unsent messages whose model and effort come from an earlier run. The person has not looked at them. */
  private readonly inherited = new Set<string>();
  /** Where the person opened a ticket, when that was the page of a project. */
  private readonly origins = new Map<string, string>();
  /** The tab whose message box takes the focus: a new run, or a run that has just started. */
  private arriving = '';
  /** The run whose question gets the focus as soon as it is on screen. */
  private toAnswer = '';
  /** The run whose changes or next step the person comes for. */
  private toWork?: { readonly run: string; readonly part: Part };
  private readonly arrival = inject(Arrival);
  private readonly notices = inject(Notices);
  protected readonly finishing = inject(Finishing);
  /** The request on the page of GRAI: the run that waits for it, and what that one is called here. */
  requested?: { readonly run: Run; readonly request: string; readonly name: string; seen?: number };
  private failedWrites = new Set<string>();
  private dirtyDrafts = new Map<string, number>();
  private drafts = new Map<string, Draft>();
  private readonly versions = new Map<string, number>();
  private attachments = new Map<string, Attachment[]>();
  /** Texts that wait for a pause of the person before the core stores them. */
  private readonly pauses = new Map<string, { readonly timer: number; readonly store: () => void }>();
  private timer?: number;
  private polling?: Promise<void>;
  private queued?: Promise<void>;
  /** How many snapshots were asked for, and which of them is on screen. */
  private loads = 0;
  private loaded = 0;
  private checkingHub = false;
  /** Where the conversation stood when it last showed its end. */
  private end = 0;
  private readonly menus = inject(MenuService);
  constructor() {
    // Keep an open picker on screen as more providers arrive.
    const { menus } = this;
    afterRenderEffect((onCleanup) => {
      const panel = menus.current?.panel;
      if (panel?.id !== 'studio-agent' || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => { if (menus.current?.panel === panel) menus.place(); });
      observer.observe(panel);
      onCleanup(() => observer.disconnect());
    });
    // An error or a longer message takes room from the conversation. Its end stays in sight.
    let thread: HTMLElement | null = null;
    const room =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(() => {
            if (thread?.clientHeight && this.atEnd) this.showEnd();
          });
    afterEveryRender({
      read: () => {
        // The icon of the app says the same as the bell, whatever has changed it.
        if (this.state) this.notices.count(this.waits);
        const shown = document.getElementById('thread');
        if (shown !== thread) {
          room?.disconnect();
          thread = shown;
          if (shown) room?.observe(shown);
        }
        const box = this.error ? document.getElementById('prompt') : null;
        const covered = box?.checkVisibility?.() === false;
        if (covered === this.covered) return;
        this.covered = covered;
        this.change.markForCheck();
      },
    });
    effect(() => {
      this.outbox.all();
      untracked(() => this.showSent());
    });
    let turned: string | undefined;
    effect(() => {
      const view = this.assist.view();
      const now = view && `${view.raised ?? ''} ${view.rested ?? ''}`;
      if (now === undefined || now === turned) return;
      const first = turned === undefined;
      turned = now;
      untracked(() => this.adoptAssist(!first));
    });
    // The numbers beside the memory of a project come from the core.
    effect(() => {
      if (this.memory.version()) untracked(() => void this.reload().catch(() => undefined));
    });
    effect(() => {
      this.tickets.issues();
      this.tickets.detail(this.id);
      untracked(() => {
        this.followTicket();
        if (this.page === 'task') this.entitle();
      });
    });
    // Only its ticket tells whether old work still waits, and not every ticket is in a list.
    const asked = new Set<string>();
    effect(() => {
      if (this.tickets.reading() || this.tickets.busy()) return;
      this.tickets.issues();
      untracked(() => {
        const old = undecided(this.state?.runs ?? [], (id) => this.tickets.told(id));
        const missing = old.filter((id) => !asked.has(id) && this.tickets.binding(id));
        void this.tickets.complete(missing.slice(0, OLD_TICKETS - asked.size), asked);
      });
    });
    // A press in a list leads to a part of a run. Its link opens the page.
    effect(() => {
      const to = this.arrival.to();
      if (to) untracked(() => this.leadTo(to));
    });
    // A held Enter key must not answer what it has just opened. In a text it adds lines.
    const held = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || !e.repeat || (e.target as Element | null)?.closest?.('textarea,[contenteditable]')) return;
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener('keydown', held, true);
    // A window that waits for its turn comes once the one in front is closed.
    const closed = () => window.setTimeout(() => this.reopenTicket());
    document.addEventListener('close', closed, true);
    // Nobody types in a window that is left, so the text goes to the core before the pause is over.
    const left = () => [...this.pauses.values()].forEach(({ store }) => store());
    for (const type of ['blur', 'pagehide']) window.addEventListener(type, left);
    // A connected or disconnected account changes whose workspace this is. The first list comes with the start.
    let listed = false;
    effect(() => {
      this.tickets.bindings();
      if (listed) untracked(() => void this.poll());
      listed = this.tickets.ready();
    });
    void this.boot();
    // Nobody sees the page, and its own timers are slow. An agent can finish or ask something meanwhile.
    const unheard = this.notices.listen(
      () => {
        // Assist can begin something meanwhile, and the browser of its agents needs to hear of it.
        if (document.hidden && (this.moves() || (this.assist.on() && ++this.looks % 2 === 0))) void this.poll();
      },
      (id) => {
        const run = this.state?.runs.find((r) => r.id === id);
        const release = this.assist.view()?.releases.find((r) => r.run === id);
        if (run) this.go(runPath(run));
        else if (release) this.go(releasePath(release));
      },
    );
    const refresh = window.setInterval(() => {
      if (!document.hidden && this.moves()) void this.poll();
      // GateRook is installing or updating GRAI.
      if (!document.hidden && this.state && this.hub.state === 'checking') void this.probe('background');
    }, 1400);
    const status = window.setInterval(() => {
      if (!document.hidden && this.state) void this.probe('background');
      // Assist can begin something while no agent works.
      if (!document.hidden && this.assist.on() && !this.moves()) void this.poll();
    }, 10000);
    inject(DestroyRef).onDestroy(() => {
      unheard();
      window.clearInterval(refresh);
      window.clearInterval(status);
      window.clearTimeout(this.timer);
      document.removeEventListener('keydown', held, true);
      document.removeEventListener('close', closed, true);
      for (const type of ['blur', 'pagehide']) window.removeEventListener(type, left);
      room?.disconnect();
    });
  }
  /** How often the desktop has asked a page that nobody sees. */
  private looks = 0;
  /** An agent is at work, or a release is on its way. */
  private moves() {
    const releases = this.assist.view()?.releases ?? [];
    const runs = [...(this.state?.runs ?? []), ...this.helpers];
    return runs.some((r) => this.active(r)) || releases.some(({ state }) => state === 'sending') || this.assist.stirs();
  }
  /** All that has used an AI app. */
  get everything() {
    return this.everythingOnce([this.state?.runs, this.helpers], () => [...(this.state?.runs ?? []), ...this.helpers]);
  }
  private readonly everythingOnce = remembered<Run[]>();
  private async boot() {
    await this.attempt(async () => {
      await this.reload(true);
      for (const id of appCatalog) void this.discoverApp(id);
      void this.probe('initial');
      void this.tickets.refresh();
      void this.survey();
      if (!location.hash) {
        const legacy =
          location.pathname === '/tasks/trackers'
            ? 'settings'
            : location.pathname.startsWith('/tasks')
              ? 'tasks'
              : '';
        history.replaceState(null, '', '#' + (legacy || (this.state?.started ? 'home' : 'welcome')));
      }
      this.route();
      if (new URLSearchParams(location.search).get('dialog') === 'new-issue') this.newTicket();
    });
  }
  async attempt(fn: () => Promise<void>) {
    this.error = '';
    try {
      await fn();
    } catch (e) {
      // Closing a system window is an answer, not a problem.
      const code = codeOf(e);
      if (code !== 'CANCELLED') this.error = e instanceof Error ? e.message : 'Unavailable. Try again.';
      this.refused = { text: this.error, code };
    } finally {
      this.change.markForCheck();
    }
  }
  async reload(includeModels = false) {
    const load = ++this.loads;
    const state = await request<Snapshot>('workspace.snapshot', includeModels ? { includeModels: true } : {});
    // An older answer that comes late would bring back what has changed since.
    if (load < this.loaded) return;
    this.loaded = load;
    this.holdWaiting();
    this.holdSteps();
    this.reportTests(state);
    this.notify(state);
    const over = this.justOver(state);
    this.helpers = state.runs.filter(({ kind }) => kind);
    state.runs = state.runs.filter(({ kind }) => !kind);
    this.told = state.runs;
    this.outbox.settle([...state.runs, ...this.helpers], this.thread);
    void this.assist.follow(state.assist).catch(() => undefined);
    // The first page has to know which old work is over, and the ticket systems answer later.
    if (includeModels) this.tickets.remember(Object.values(state.knownTickets ?? {}));
    this.state = state;
    this.showSent();
    if (includeModels && this.state.cachedModels) {
      const { cachedModels, ...workspace } = this.state;
      this.state = workspace;
      for (const row of cachedModels) {
        if (!appCatalog.includes(row.id) || !row.models?.length || !Number.isSafeInteger(row.modelsCheckedAt) ||
            modelAge(row) >= MODEL_TTL_MS) continue;
        const { id, name } = row;
        this.startupModels.set(id, { id, name, ...catalogOf(row), installed: false, ready: false, canSignIn: false });
      }
    }
    for (const id of this.startupModels.keys()) {
      if (!this.state.connected[id]) this.startupModels.delete(id);
    }
    this.matchRun();
    if (this.page) this.entitle();
    this.change.markForCheck();
    for (const run of over) void this.afterTurn(run);
  }
  /** The words that the person has just sent, and their agents at work. */
  private showSent() {
    const runs = this.outbox.applied(this.told);
    if (!this.state || this.state.runs === runs) return;
    // The button that was pressed is gone now.
    this.holdSteps();
    this.state = { ...this.state, runs };
    this.change.markForCheck();
  }
  private toldOf(id: string) {
    return this.told.find((run) => run.id === id);
  }
  /** Tells somebody in another app what an agent needs, and where it could not go on. */
  private notify({ runs }: Snapshot) {
    for (const run of runs) {
      const before = this.toldOf(run.id);
      const news = before && newsOf(before, run);
      if (news) this.notices.show(run, this.nameOf(run), news);
    }
  }
  /** The name of the work of a run, with the key of its ticket. */
  private nameOf(run: Run) {
    const { key, title } = this.known(run.ticket) ?? splitTitle(run.title);
    return [run.ticket && key, title].filter(Boolean).join(' · ');
  }
  /** The runs whose agents have finished since the last snapshot. A test asks for no new work. */
  private justOver({ runs }: Snapshot) {
    return runs.filter((run) => {
      const before = this.toldOf(run.id);
      return finished(run) && !!before && active(before) && before.test?.state !== 'running';
    });
  }
  /** What the agent has left is compared with Git at once. */
  private async afterTurn({ id }: Run) {
    await this.survey(id);
    const run = this.state?.runs.find((r) => r.id === id);
    if (run && finished(run)) this.notices.show(run, this.nameOf(run), resultOf(run));
  }
  /**
   * Compares finished runs with Git, or only the one that has just finished. Somebody can have merged or changed their
   * work in the meantime, and the lists show that although nobody has opened the runs. The page of the run that has just
   * finished asks Git as well. If its answer was first, the core has no news here, and the window reads the runs all the same.
   */
  private async survey(id = '') {
    try {
      if ((await request<boolean>('runs.survey', id ? { id } : {})) || id) await this.reload();
    } catch {
      // The lists keep what they know. The page of a run says why its changes cannot be read.
    }
  }
  /** A test goes on while the person is on another page, where its card does not show how it ended. */
  private reportTests({ runs }: Snapshot) {
    for (const run of runs) {
      const { id, test } = run;
      if (!test || test.state === 'running' || id === this.run?.id) continue;
      // Assist goes on by itself after its own tests.
      if (test.environment === 'Branch') continue;
      if (this.toldOf(id)?.test?.state !== 'running') continue;
      this.toasts.report(testEnd(test), workTitle(run), test.state === 'passed' ? 'success' : 'warning');
    }
  }
  private scanAgain = false;
  private discovery?: Promise<void>;
  private readonly checkingApps = new Map<string, symbol>();
  /** What the last scan by hand has brought, next to the counts of apps. */
  scanResult = '';
  get scanning() {
    return this.checkingApps.size > 0 || !!this.discovery;
  }
  async rescan() {
    if (this.scanning) return;
    const before = this.found;
    this.scanResult = '';
    await this.scan();
    const added = this.found - before;
    if (!this.scanFailed) this.scanResult = added > 0 ? ` · ${added} newly found` : ' · Scan complete';
    this.change.markForCheck();
  }
  private async discoverApp(id: string) {
    const check = Symbol(id);
    this.checkingApps.set(id, check);
    try {
      const row = (await request<Agent[]>('agent.list', { id })).find((a) => a.id === id);
      if (row && this.checkingApps.get(id) === check) {
        if (row.connected && this.state) this.state.connected[id] = true;
        this.apps = [...this.apps.filter((a) => a.id !== id), withCatalogTime(row)].sort(appOrder);
      }
    } catch (error) {
      if (this.checkingApps.get(id) === check && !(error instanceof Error && 'code' in error && error.code === 'STALE')) {
        this.scanFailed = true;
      }
    } finally {
      if (this.checkingApps.get(id) === check) {
        this.checkingApps.delete(id);
        const preview = this.startupModels.get(id);
        this.startupModels.delete(id);
        if (this.openedPreview === id) {
          this.openedPreview = '';
          const live = this.app;
          if (preview && live?.id === id && live.models?.length && live.modelsCheckedAt === preview.modelsCheckedAt &&
              modelAge(preview) < MODEL_TTL_MS) {
            // Preserve the open search only when discovery verified the same catalog.
            this.restoredPicker = this.modelAccount(live);
            void this.refreshModels();
          }
        }
      }
      this.prefetchModels();
      this.change.markForCheck();
    }
  }
  scan() {
    if (this.discovery) {
      this.scanAgain = true;
      return this.discovery;
    }
    return (this.discovery = this.scanApps());
  }
  modelAccount(app: Agent) {
    return [app.id, app.local ? 'local' : app.extra ? 'extra' : 'managed', app.account || ''].join('/');
  }
  pickerAccount(app: Agent) {
    const account = this.modelAccount(app);
    return this.startupModels.get(app.id) === app || this.restoredPicker === account ? app.id + '/startup' : account;
  }
  openModels(app: Agent) {
    if (this.startupModels.get(app.id) === app) this.openedPreview = app.id;
    else if (this.app === app) void this.refreshModels();
  }
  private checkingAccount(app: Agent) {
    return !!this.discovery || this.checkingApps.has(app.id) || this.appActions.has(app.id);
  }
  modelsLoading(app: Agent) {
    return this.checkingAccount(app) || this.refreshingModels.has(app);
  }
  readonly ticketModelsLoading = (id: string) => this.apps.some(a => a.id === id && this.modelsLoading(a));
  private prefetchModels() {
    const app = this.app;
    if (!app?.connected || this.modelsLoading(app) || this.prefetchedModels.has(app)) return;
    if (app.models?.length && modelAge(app) < MODEL_TTL_MS) return;
    this.prefetchedModels.add(app);
    void this.refreshModels();
  }
  async refreshModels(agent?: string) {
    const app = agent ? this.available.find((a) => a.id === agent) : this.app;
    if (!app || this.modelsLoading(app)) return;
    if (app.models?.length && modelAge(app) < MODEL_REFRESH_AFTER_MS) return;
    this.refreshingModels.add(app);
    this.change.markForCheck();
    // A scan or profile switch can invalidate a response even for the same account label.
    const current = () => !this.checkingAccount(app) && this.apps.includes(app) && this.linked(app);
    try {
      const next = withCatalogTime(await request<Agent>('agent.models', { id: app.id }));
      if (!current()) return;
      if (this.modelAccount(next) !== this.modelAccount(app) || (next.local && next.extra) ||
          !this.linked(next) || (app.connected && !next.connected) || next.canSignIn || next.runnerIssue) {
        this.invalidateModels(app);
      } else if (next.models?.length && modelAge(next) < MODEL_TTL_MS &&
          (!app.models?.length || modelAge(next) <= modelAge(app))) {
        // Keep the verified discovery row and its alternate account, replacing only the model catalog.
        this.apps = this.apps.map(a => a === app ? { ...app, ...catalogOf(next) } : a);
      }
    } catch (error) {
      // A temporary failure leaves the old catalog usable only until its original expiry.
      if (current() && error instanceof Error && 'code' in error && ['DENIED', 'AUTH_REQUIRED', 'STALE'].includes(String(error.code))) {
        this.invalidateModels(app);
      }
    } finally {
      this.refreshingModels.delete(app);
      this.change.markForCheck();
    }
  }
  private invalidateModels(app: Agent) {
    if (this.app === app) this.error = 'Check the account and reconnect the app in Settings.';
    this.apps = this.apps.map(a => a === app
      ? { ...a, reconnect: true, models: [], modelLabels: {}, efforts: [], modelEfforts: {} }
      : a);
  }
  private async scanApps() {
    this.checkingApps.clear();
    this.startupModels.clear();
    this.openedPreview = '';
    do {
      this.scanAgain = false;
      this.scanFailed = false;
      const previous = this.apps;
      try {
        const rows = await request<Agent[]>('agent.list');
        // A connection can finish before an older scan. Keep its verified row.
        if (this.apps === previous) {
          this.apps = rows.map(withCatalogTime).sort(appOrder);
          for (const row of rows) {
            if (row.connected && this.state) this.state.connected[row.id] = true;
            if (row.ready && !this.appActions.has(row.id)) this.appErrors.delete(row.id);
          }
        }
      } catch (error) {
        this.scanFailed = !(error instanceof Error && 'code' in error && error.code === 'STALE');
      }
    } while (this.scanAgain);
    this.discovery = undefined;
    this.prefetchModels();
    this.change.markForCheck();
  }
  resumeDiscovery() {
    if (!this.state || document.hidden) return;
    void this.probe('resume');
    void this.survey();
    // A pull request can be merged or closed on GitHub in the meantime.
    if (this.run) {
      void this.reviews.readPulls(this.run, 30_000);
      void this.reviews.readOrigins(this.run);
      // A window that is open keeps the changes that the person decides about.
      if (!this.dialogs()?.deciding()) void this.reviews.refresh(this.run);
    }
    this.renewUsage();
  }
  async probe(reason: 'initial' | 'resume' | 'background' | 'retry' = 'retry') {
    if (this.checkingHub) return;
    this.checkingHub = true;
    this.asking = reason === 'initial' || reason === 'retry';
    try {
      this.hub = await request<Status>(
        reason === 'retry' || reason === 'resume' ? 'services.refresh' : 'services.status',
      );
    } catch {
      this.hub = {
        state: 'offline',
        count: 0,
        message: 'GRAI is offline. Check the local installation and retry.',
      };
    }
    this.checkingHub = false;
    this.asking = false;
    if (reason === 'retry' && this.hub.state === 'ready') this.announcer.announce('GRAI CLI ready');
    this.change.markForCheck();
  }
  indexFolder = '';
  /** Reading the file names of a large repository takes a moment. */
  indexing = false;
  indexMatches: string[] = [];
  indexResults = false;
  private searchGeneration = 0;
  /** The person waits for GRAI: an answer about its state, an installation or an update. */
  get connecting() {
    return this.asking || this.hub.state === 'checking';
  }
  get graiLabel() {
    if (this.connecting) return this.hub.state === 'checking' ? this.hub.message : 'Checking GRAI…';
    if (this.hub.state === 'ready') return 'GRAI';
    return this.hub.state === 'authorization' ? 'GRAI access' : 'GRAI offline';
  }
  /** The repositories of all projects. Several projects can share one. */
  get folders() {
    const { projects = [], folders = {}, plain = {} } = this.state ?? {};
    return [...new Set(projects.flatMap((p) => p.folders))].filter((id) => Object.hasOwn(folders, id) && !plain[id]);
  }
  openIndex(id: string) {
    this.indexFolder = id;
    this.indexMatches = [];
    this.indexResults = false;
    this.searchGeneration++;
    this.open('Repository indexing');
  }
  async toggleIndex(enable: boolean) {
    const id = this.indexFolder;
    if (this.indexing) return;
    this.indexing = true;
    this.searchGeneration++;
    this.query = '';
    this.indexMatches = [];
    this.indexResults = false;
    await this.attempt(async () => {
      try {
        await request('repository.index', { id, enabled: enable });
        await this.reload();
      } finally {
        this.indexing = false;
      }
    });
  }
  async findNames() {
    const id = this.indexFolder;
    const seq = ++this.searchGeneration;
    this.indexMatches = [];
    this.indexResults = false;
    if (!this.query.trim() || !this.state?.indexed?.[id]) return;
    await this.attempt(async () => {
      const names = await request<string[]>('repository.search', { id, query: this.query });
      if (seq === this.searchGeneration && this.state?.indexed?.[id]) {
        this.indexResults = true;
        this.indexMatches = names;
      }
    });
  }
  afterTransfer() {
    this.resumeDiscovery();
    void this.attempt(() => this.reload());
  }
  readonly appActions = new Map<string, AppOperation>();
  readonly appErrors = new Map<string, string>();
  private selection = 0;
  private pickerTarget = '';
  get pickerNotice() {
    const target = this.pickerTarget;
    if (!this.appActions.has(target) && !this.appErrors.has(target)) return;
    return this.apps.find((a) => a.id === target && a.installed && !this.linked(a));
  }
  get detected() {
    return this.apps.filter((a) => a.installed && !this.linked(a));
  }
  /** The app that the next message is for, while it is installed but not connected. */
  get disconnected() {
    return this.scanning ? undefined : this.detected.find((a) => a.id === this.draft.agent);
  }
  /** The app that the next message is for, when it is gone from this computer. */
  get missing() {
    const { agent } = this.draft;
    if (!agent || this.scanning || this.scanFailed || !this.found) return '';
    return this.apps.some((a) => a.id === agent && a.installed) ? '' : agent;
  }
  /** What the message box still waits for before it can send. A notice above the text shows its own progress. */
  get appCheck() {
    if (this.app || !this.scanning || this.pickerNotice || this.run?.accountMismatch) return '';
    const { pickerApp } = this;
    return pickerApp ? `Checking your ${pickerApp.name} account…` : 'Looking for apps…';
  }
  canConnect(a: Agent) {
    return a.installed && !a.runnerIssue && (a.id === 'codex' || (a.desktop && a.runner)) &&
      (a.canSignIn || (a.ready && (a.id === 'codex' || !!a.account)));
  }
  accountLabel(a: Agent) {
    return a.account ? a.name + ' · ' + a.account : a.name;
  }
  alternate(app: Agent) {
    const other = app.alternate;
    if (!other || other.alternate || other.id !== app.id || other.name !== app.name ||
        other.runner !== app.runner || (other.local && other.extra) || (!!other.local === !!app.local && !!other.extra === !!app.extra) || !this.canConnect(other)) return;
    if (other.ready ? !other.account || other.canSignIn : other.local || other.account || !other.canSignIn) return;
    return other;
  }
  switchLabel(other: Agent) {
    return other.ready ? 'Switch to ' + other.account : 'Sign in with another account';
  }
  /** The account of an app, and what to repair before a run can use it. */
  appDetails(a: Agent) {
    if (!a.installed) return [a.install && a.reason ? a.reason : 'Select a local installation'];
    if (a.canSignIn) return ['Sign in to start using this app.'];
    const { account = '', reason = '' } = a;
    const separate = a.extra || this.alternate(a);
    const signedIn = a.local ? 'Signed in locally as ' + account
      : separate ? 'Separate account · ' + account : account + ' account';
    return [a.ready && account ? signedIn : '', reason].filter(Boolean);
  }
  /** The button that gives GateRook its own copy of a CLI. A CLI that works already is another version of it. */
  installLabel({ install, version }: Agent) {
    if (!install) return '';
    const size = Math.round(install.size / 1e6) + ' MB';
    return `${version ? 'Use tested' : 'Install'} CLI ${install.version.split('-')[0]} · ${size}`;
  }
  /** The app that the open window asks about. */
  leaving?: Agent;
  askDisconnect(a: Agent) {
    if (this.appActions.has(a.id)) return;
    this.leaving = a;
    this.open('Disconnect app');
  }
  /** Disconnecting ends the turns that an app is working on, also those that wait for an answer. */
  workingRuns(a: Agent) {
    return this.list.filter((r) => r.agent === a.id && (r.status === 'Running' || r.status === 'Needs you')).length;
  }
  connectFromPicker(a: Agent) {
    if (!this.canConnect(a) || this.linked(a) || this.appActions.has(a.id)) return;
    // A sign-in comes first. The person confirms the account that it leads to.
    if (this.run && a.ready && a.id !== this.draft.agent) return this.offer(a);
    this.pickerTarget = a.id;
    return this.manageApp(a, 'connect');
  }
  private applyConnected(app: Agent, target: Agent, result: Agent | boolean) {
    if (!this.apps.includes(app) || !result || typeof result !== 'object' ||
        result.id !== app.id || result.name !== app.name || result.runner !== app.runner ||
        result.canSignIn || result.runnerIssue || !result.account || !this.linked(result) ||
        !!target.local !== !!result.local || !!target.extra !== !!result.extra || (target.ready && result.account !== target.account)) return false;
    this.checkingApps.delete(app.id);
    this.apps = this.apps.map((row) => row === app ? withCatalogTime(result) : row);
    return true;
  }
  async manageApp(
    app: Agent,
    action: 'connect' | 'switch' | 'disconnect' | 'install' | 'locate' | 'cancel',
    connected = (previousApp?: string) => this.joined(app.id, previousApp),
  ) {
    const id = app.id;
    const pending = this.appActions.get(id);
    if (action === 'cancel') {
      if (!pending || (pending.action !== 'connect' && pending.action !== 'switch') || pending.cancelling) return;
      pending.cancelling = true;
      this.appErrors.delete(id);
      this.change.markForCheck();
      try {
        const stopped = await request<boolean>('agent.cancel', { id });
        if (this.appActions.get(id) !== pending) return;
        this.appActions.delete(id);
        this.appErrors.delete(id);
        if (!stopped) {
          await this.reload();
          await this.scan();
        }
      } catch {
        if (this.appActions.get(id) === pending) {
          pending.cancelling = false;
          this.appErrors.set(id, 'Could not cancel sign-in. Try again.');
        }
      } finally {
        this.change.markForCheck();
      }
      return;
    }
    if (pending) return;
    const target = action === 'switch' ? this.alternate(app) : app;
    if (!target) return;
    if (action === 'switch') {
      if (this.path !== 'settings/apps' || !this.apps.includes(app)) return;
      if (this.pickerTarget === id) this.pickerTarget = '';
    }
    const connecting = action === 'connect' || action === 'switch';
    this.scanResult = '';
    // A late browser callback must not replace a newer choice or a different draft.
    const choice = connecting ? ++this.selection : this.selection;
    const draft = this.draft;
    const previousApp = this.app?.id;
    // Scanning can change canSignIn while the original request is still in progress.
    const operation: AppOperation = { action, signIn: connecting && target.canSignIn, cancelling: false };
    this.appActions.set(id, operation);
    this.appErrors.delete(id);
    this.change.markForCheck();
    try {
      const result = await request<Agent | boolean>('agent.' + action, { id });
      if (this.appActions.get(id) !== operation) return;
      operation.action = 'refresh';
      this.appErrors.delete(id);
      this.change.markForCheck();
      await this.reload();
      if (action === 'disconnect') {
        // The row stays as it is without the connection, so no app has to start for it.
        this.apps = this.apps.map((row) => row.id !== id ? row
          : { ...row, connected: false, reconnect: false, reason: row.reconnect ? '' : row.reason });
        this.checkingApps.delete(id);
        // A scan under way started with the old connection.
        if (this.discovery) void this.scan();
        this.toasts.report(app.name + ' disconnected');
      } else if (!connecting || !this.applyConnected(app, target, result)) {
        await this.scan();
      } else if (operation.signIn && typeof result === 'object' && result.connected && !result.alternate) {
        // The first workspace sign-in can make a second account available.
        void this.discoverApp(id);
      }
      if (connecting && !operation.cancelling && this.available.some((a) => a.id === id)) {
        this.toasts.report(app.name + ' connected');
      }
      if (choice === this.selection && this.draft === draft && !operation.cancelling) {
        if (action === 'connect') connected(previousApp);
        // An account switch in Settings must not move an existing draft to another app.
        if (action === 'switch' && !draft.agent && previousApp && this.app?.id !== previousApp) {
          this.chooseApp(previousApp, previousApp);
        }
      }
    } catch (error) {
      if (!operation.cancelling && this.appActions.get(id) === operation) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        // Closing a system window is an answer, not a problem.
        if (code === 'CANCELLED') return;
        let message = error instanceof Error ? error.message : 'Try again.';
        if (connecting && operation.action !== 'refresh' && code === 'STALE') {
          operation.action = 'refresh';
          this.change.markForCheck();
          if (this.discovery) await this.scan();
          else await this.discoverApp(id);
          const current = this.apps.find((row) => row.id === id);
          if (action === 'switch') {
            message = 'The account changed. Review the available accounts in AI apps and choose again.';
          } else if (current?.ready && this.canConnect(current) && !this.linked(current)) {
            message = `Review the current account, then choose ${this.actionLabel(current)}.`;
          }
        } else if (operation.action !== 'refresh' && operation.signIn) {
          const retry = action === 'switch' ? this.switchLabel(target) : 'Sign in';
          if (code === 'EXPIRED') message = `Browser sign-in timed out. Choose ${retry} to try again.`;
          if (code === 'AUTH_REQUIRED') message = `Browser sign-in did not finish. Choose ${retry} to try again.`;
          if (code === 'ACCOUNT_UNVERIFIED') message = 'Sign-in finished, but the account could not be verified. Choose Scan again in AI apps.';
          if (code === 'DENIED') message = `Sign-in was blocked. Return to GateRook and choose ${retry} again.`;
        } else if (action === 'install' && operation.action !== 'refresh') {
          message = code === 'INTEGRITY' ? 'The download is not what its vendor published, so nothing of it was kept. Try again later.'
            : 'The download did not finish. Check your connection and try again.';
        }
        this.appErrors.set(id, message);
      }
    } finally {
      if (this.appActions.get(id) === operation) this.appActions.delete(id);
      this.prefetchModels();
      this.change.markForCheck();
    }
  }
  connectingApp(id: string) {
    const pending = this.appActions.get(id);
    return (pending?.action === 'connect' || pending?.action === 'switch') &&
      !pending.cancelling && !this.appErrors.has(id);
  }
  appStatus(a: Agent) {
    const pending = this.appActions.get(a.id);
    if (pending?.action === 'connect' || pending?.action === 'switch') {
      if (pending.cancelling) return 'Cancelling…';
      if (pending.signIn) return 'Signing in…';
      return pending.action === 'switch' ? 'Switching…' : 'Connecting…';
    }
    if (pending?.action === 'refresh') return 'Refreshing…';
    if (!a.installed) return 'Not found';
    if (a.runnerIssue === 'missing') return 'CLI not found';
    if (a.runnerIssue) return 'Check CLI';
    if (this.linked(a)) return 'Connected';
    if (a.canSignIn) return 'Sign in';
    if (this.state?.connected[a.id] || a.reconnect) return 'Check account';
    if (!a.ready && a.runner) return a.desktop || a.id === 'codex' ? 'Check account' : 'Check app';
    return 'Detected';
  }
  /** A connected app that needs its account again. That comes first, and Disconnect stays beside it. */
  lapsed(a: Agent) {
    return !!this.state?.connected[a.id] && (!!a.reconnect || a.canSignIn);
  }
  primaryAction(a: Agent) {
    if (this.state?.connected[a.id] && !this.lapsed(a)) return 'disconnect';
    return a.installed && (a.ready || a.canSignIn) ? 'connect' : 'locate';
  }
  actionLabel(a: Agent) {
    switch (this.primaryAction(a)) {
      case 'disconnect':
        return 'Disconnect';
      case 'locate':
        return 'Locate…';
      case 'connect':
        return this.connectLabel(a);
    }
  }
  connectLabel(a: Agent) {
    if (a.canSignIn) return 'Sign in';
    return a.reconnect ? 'Reconnect' : a.local ? 'Use account' : 'Connect';
  }
  /**
   * An app connected at the message box answers there. One connected in Settings takes only a draft that has nothing in
   * it and no app of its own, so a message never moves to another app by itself.
   */
  private joined(id: string, previousApp?: string) {
    const { draft } = this;
    const empty = !draft.text.trim() && !draft.ticket && !this.files.length;
    if (this.pickerTarget === id || (!previousApp && empty)) this.chooseApp(id, previousApp);
  }
  chooseApp(id: string, previousApp = this.app?.id) {
    const app = this.available.find((a) => a.id === id);
    if (!app) return;
    this.selection++;
    this.pickerTarget = '';
    if (this.run) {
      if (app !== this.app) this.offer(app);
      return;
    }
    if (this.draft.agent === id) return;
    this.draft.agent = id;
    this.inherited.delete(this.draftID);
    this.prefetchModels();
    if (previousApp !== id) Object.assign(this.draft, { model: '', effort: '', fast: false, ultra: false });
    this.edited();
  }
  /**
   * Another app or account for the run on screen. It reads the conversation only with the next message, and until then
   * the person can go back. One that is not connected yet asks before it connects.
   */
  successor?: Agent;
  private offer(app: Agent) {
    if (this.linked(app)) {
      this.handOver(app.id);
      return;
    }
    // The focus returns to the button of the menu after the dialog.
    this.menus.close(true);
    this.successor = app;
    this.open('Connect and switch agent?');
  }
  /** The conversation names the files that came with earlier messages. Their contents are not kept. */
  get attachedBefore() {
    return !!this.thread?.messages.some((m) => m.files?.length);
  }
  confirmAgent() {
    const { successor: app, run } = this;
    this.close();
    if (!app || !run) return;
    if (this.linked(app)) {
      this.handOver(app.id);
      return;
    }
    this.pickerTarget = app.id;
    void this.manageApp(app, 'connect', () => {
      this.pickerTarget = '';
      this.handOver(app.id);
      this.focus();
    });
  }
  /** The next message goes to this app. It starts with its default model at the level last chosen for it. */
  private handOver(agent: string) {
    const app = this.available.find((a) => a.id === agent);
    if (!app) return;
    this.configureRun({ agent, model: '', effort: this.lastEffort(app, ''), fast: false, ultra: false });
  }
  modelOptions(app: Agent) {
    if (modelAge(app) >= MODEL_TTL_MS) return NO_MODELS;
    let options = this.catalogs.get(app);
    if (!options) {
      options = runModels(app).map(({ id, label }) => ({
        id, label,
        supportsFast: !!app.fastModels?.includes(id), supportsUltra: !!app.ultraModels?.includes(id),
      }));
      this.catalogs.set(app, options);
    }
    return options;
  }
  private offeredModel(app: Agent, model: string) {
    // A saved Cursor variant can reappear with its parameters in a different order.
    if (app.id !== 'cursor' || !model || app.models?.includes(model)) return model;
    return cursorModelOption(model, this.modelOptions(app))?.id ?? model;
  }
  /** The name of a model, as its app shows it. Without a model it is the default one. */
  readonly modelLabel = (agent: string, chosen: string) => {
    const app = this.apps.find(a => a.id === agent);
    const model = chosen || app?.defaultModel;
    if (!model) return 'Default model';
    const id = app ? this.offeredModel(app, model) : model;
    const label = app && this.modelOptions(app).find(option => option.id === id)?.label;
    return agent === 'cursor' ? cursorModelLabel(id, label) : label || id;
  };
  chooseModel(app: Agent, model: string) {
    if (model && modelAge(app) >= MODEL_TTL_MS) return;
    const id = this.offeredModel(app, model);
    if (id && !app.models?.includes(id)) return;
    const same = (id || app.defaultModel) === (this.offeredModel(app, this.draft.model) || app.defaultModel);
    // The level goes along. A model without it runs at its default, until one that has it.
    const saved = this.state?.savedEfforts?.[app.id] ?? '';
    const kept = this.effort || (this.effortsOf(app, this.draft.model).includes(saved) ? '' : saved);
    this.settle(app, {
      model: id,
      effort: this.effortsOf(app, id).includes(kept) ? kept : '',
      // The modes stay with the model they were chosen for.
      ...(same ? {} : { fast: false, ultra: false }),
    });
  }
  /** Whether the next message uses a mode, or null when its model doesn't have it. */
  modeOf(app: Agent, mode: 'fast' | 'ultra') {
    const id = this.offeredModel(app, this.draft.model) || app.defaultModel;
    return id && app[mode === 'fast' ? 'fastModels' : 'ultraModels']?.includes(id) ? !!this.draft[mode] : null;
  }
  /** Keeps a choice for the next message at once. A run then tells the core. */
  settle(app: Agent, choice: Partial<Choice>) {
    if (app !== this.pickerApp || this.busy) return;
    const { draft } = this;
    if (!this.run) {
      // Pin even the implicit first app so a later sign-in cannot move the selection to another runner.
      this.inherited.delete(this.draftID);
      this.selection++;
      this.pickerTarget = '';
      Object.assign(draft, { agent: app.id }, choice);
      this.edited();
      return;
    }
    if (Object.entries(choice).every(([name, value]) => (draft[name as keyof Choice] || '') === (value || ''))) return;
    const { model, effort, fast = false, ultra = false } = { ...draft, ...choice };
    this.configureRun({ model, effort, fast, ultra });
  }
  chooseMode(mode: string) {
    if (!permissions.some(([id]) => id === mode) || mode === this.draft.mode) return;
    if (this.run) {
      if (this.app) this.configureRun({ mode });
      return;
    }
    this.draft.mode = mode;
    this.inherited.delete(this.draftID);
    this.edited();
  }
  get modeLabel() {
    return this.modeName(this.draft.mode);
  }
  private modeName(mode: string) {
    return permissions.find(([id]) => id === mode)?.[1] ?? mode;
  }
  /** The run whose settings are on their way to the core. The person can type on, and the focus stays on their button. */
  configuring = '';
  private changes = Promise.resolve();
  /**
   * Who answers the next message shows at once. The approvals count from the next edit, so they wait for the answer.
   * Several choices reach the core in their order, and a refusal brings back what it has.
   */
  private configureRun(settings: { mode: string } | (Partial<Choice> & { model: string })) {
    const run = this.run;
    if (!run || this.busy) return;
    const { id } = run;
    this.configuring = id;
    if (!('mode' in settings)) Object.assign(this.draft, settings);
    const change = this.inOrder.run(id, async () => {
      await this.attempt(async () => {
        const revision = this.toldOf(id)?.revision;
        this.replaceRun(await request<Run>('run.configure', { id, revision, ...settings }));
      });
      if (this.changes !== change) return;
      this.configuring = '';
      this.permissions = modeRows();
      this.matchRun();
      this.change.markForCheck();
      void this.poll();
    });
    this.changes = change;
  }
  /** Shows what a command answered. A snapshot that was asked for before it does not know that yet. */
  private replaceRun(saved: Run) {
    this.told = this.told.map((r) => (r.id === saved.id ? saved : r));
    this.loaded = this.loads + 1;
    this.showSent();
  }
  /** The run works in other repositories from its next message on. */
  readonly saveRepos: SaveRepos = async ({ id, revision }, checkouts) => {
    try {
      this.replaceRun(await request<Run>('run.checkouts.set', { id, revision, checkouts }));
    } finally {
      // After a refusal, or without an answer, the run can be different from what is shown here.
      void this.poll();
    }
  };
  readonly showProblem = (problem: string) => {
    this.error = problem;
    this.change.markForCheck();
  };
  /** The levels of every model without a list of its own. */
  commonEfforts(app: Agent) {
    return modelAge(app) < MODEL_TTL_MS ? app.efforts ?? NO_EFFORTS : NO_EFFORTS;
  }
  get efforts() {
    const a = this.pickerApp;
    return a ? this.effortsOf(a, this.draft.model) : NO_EFFORTS;
  }
  private effortsOf(a: Agent, model: string) {
    if (modelAge(a) >= MODEL_TTL_MS) return NO_EFFORTS;
    const id = this.offeredModel(a, model);
    if (a.modelEfforts && Object.hasOwn(a.modelEfforts, id)) {
      return a.modelEfforts[id] ?? NO_EFFORTS;
    }
    return this.commonEfforts(a);
  }
  /** A new chat starts at the level last chosen in its account. A run keeps its own. */
  get effort() {
    const a = this.pickerApp;
    if (this.draft.effort || !a || this.run) return this.draft.effort;
    return this.lastEffort(a, this.draft.model);
  }
  /** The level last chosen in the account, while the model offers it. */
  private lastEffort(a: Agent, model: string) {
    const saved = this.state?.savedEfforts?.[a.id] ?? '';
    return this.effortsOf(a, model).includes(saved) ? saved : '';
  }
  /** A level for the model in view. The account keeps it for the chats that follow, and Default forgets it. */
  chooseEffort(app: Agent, effort: string) {
    void this.attempt(async () => {
      const state = this.state;
      if (!state) return;
      // Show the choice at once. The core's copy follows, or puts back what it kept.
      const { [app.id]: _previous, ...others } = state.savedEfforts ?? {};
      this.state = { ...state, savedEfforts: effort ? { ...others, [app.id]: effort } : others };
      try {
        await request('agent.effort', { id: app.id, effort });
      } finally {
        await this.reload();
      }
    });
    // The level is one of the model in view, which the message names from now on.
    const model = this.offeredModel(app, this.draft.model || app.defaultModel || '');
    this.settle(app, { effort, ...(model && app.models?.includes(model) ? { model } : {}) });
  }
  /** The account that answers the next message of a run. */
  accountOf(run: Run) {
    const { account } = answering(run);
    return this.state?.accounts?.find((a) => a.id === account);
  }
  /** The run whose usage is on screen, with the numbers that have come since. */
  get measured() {
    return this.usageOf ? this.state?.runs.find((r) => r.id === this.usageOf) : undefined;
  }
  showUsage(run: Run) {
    this.usageOf = run.id;
    void this.refreshUsage(run.shares ? '' : answering(run).agent);
  }
  /** Asks the connected accounts, or the one of an app, what is left of their plans. */
  private async refreshUsage(id = '') {
    try {
      if (await request<boolean>('usage.refresh', id ? { id } : {})) await this.reload();
    } catch {
      // The numbers on screen say how old they are.
    }
  }
  /** Every reading starts the app of the account, so what the person comes back to can be some minutes old. */
  private renewUsage(opened = false) {
    const { page, run } = this;
    const account = run && this.accountOf(run);
    const key = page === 'usage' ? page : account?.connected ? account.id : '';
    const age = Date.now() - (this.usageAsked.get(key) ?? 0);
    if (!key || (age < USAGE_TTL_MS && !(opened && key === page))) return;
    this.usageAsked.set(key, Date.now());
    void this.refreshUsage(account?.agent);
  }
  get found() {
    return this.apps.filter((a) => a.installed).length;
  }
  linked(a: Agent) {
    return !!(
      this.state?.connected[a.id] &&
      a.installed &&
      a.ready &&
      !a.reconnect &&
      (a.id === 'codex' || (a.desktop && a.runner && a.account))
    );
  }
  get available() {
    return this.apps.filter((a) => this.linked(a));
  }
  get app() {
    const { run } = this;
    if (run?.accountMismatch && run.id !== this.configuring) return;
    const id = this.draft.agent;
    if (id) return this.available.find((a) => a.id === id);
    const first = this.available[0];
    // Keep the default independent of the order in which runners respond.
    if (first && this.checkingApps.size) {
      for (const other of appCatalog) {
        if (other === first.id) break;
        if (this.checkingApps.has(other) && this.state?.connected[other]) return;
      }
    }
    return first;
  }
  get pickerApp() {
    const verified = this.app;
    if (verified || this.run?.accountMismatch) return verified;
    const pending = (id: string) => this.checkingApps.has(id) && this.state?.connected[id];
    const id = this.draft.agent || appCatalog.find(pending);
    const preview = id && pending(id) ? this.startupModels.get(id) : undefined;
    return preview && modelAge(preview) < MODEL_TTL_MS ? preview : undefined;
  }
  get project() {
    return this.page === 'project' ? this.state?.projects.find((p) => p.id === this.id) : undefined;
  }
  get selected() {
    return this.state?.projects.find((p) => p.id === this.draft.project);
  }
  get run() {
    // The page shows a run that the core does not have yet.
    if (this.setOff) return undefined;
    const runs = this.state?.runs;
    if (this.page === 'chat') return [...(runs ?? []), ...this.helpers].find((r) => r.id === this.id);
    return this.page === 'task' ? runs?.find((r) => r.id === this.tab && r.ticket === this.id) : undefined;
  }
  /** The ticket of the unsent message. */
  get issue() {
    return this.known(this.draft.ticket);
  }
  /** The ticket of the unsent message with its description. */
  get ticketDetail() {
    return this.tickets.detail(this.draft.ticket);
  }
  /** What the start of a run does to its ticket. */
  get startNote() {
    const { issue, ticketDetail } = this;
    if (issue?.source !== 'jira') return 'The issue stays open on GitHub until you close it.';
    // Not every team has such a status. Its page knows that once the ticket is read.
    const moves = issue.phase === 'todo' && (!ticketDetail?.transitions || !!beginning(ticketDetail));
    if (moves && this.draft.mode === 'assist')
      return 'Assist moves the ticket to In Progress and, once the work is finished, to In Review.';
    return moves
      ? 'The start moves the ticket to In Progress. You make every later move.'
      : 'The ticket keeps its status until you move it.';
  }
  /** The issue linked to the chat on screen. */
  get linkedIssue() {
    return this.known(this.run?.linked ?? '');
  }
  private known(id: string) {
    return this.tickets.known(id);
  }
  get list() {
    return [...(this.state?.runs ?? [])].sort((a, b) => b.updated.localeCompare(a.updated));
  }
  /** What cannot go on without the person. Home, its place in the menu, the bell and the icon of the app say the same. */
  get waiting() {
    const runs = this.state?.runs;
    const { tickets } = this;
    return this.waitingOnce([runs, tickets.issues(), tickets.seen()], () => waitingOf(runs ?? [], (id) => this.known(id)));
  }
  /** How much waits for the person: work of theirs, and releases. */
  get waits() {
    return this.waiting.length + this.assist.waiting().length;
  }
  /** Beside Autopilot the card has half of the row, and three rows are enough there with the releases. */
  get mostWaiting() {
    return this.assist.takes() ? Math.max(1, 3 - this.assist.waiting().length) : 5;
  }
  /** The runs that Home shows above the recent work. */
  get above() {
    const { waiting } = this;
    const runs = this.assist.takes() ? this.state?.runs : undefined;
    return this.aboveOnce([waiting, runs], () => [...waiting, ...inHand(runs ?? [])]);
  }
  /** Old work can still turn out to wait for the person, because nobody knows its ticket yet. */
  get unsure() {
    return this.tickets.reading() && undecided(this.state?.runs ?? [], (id) => this.known(id)).length > 0;
  }
  /** Whose workspace this is. Without a connected ticket system nobody has a name yet. */
  get person() {
    const { identity } = this.state ?? {};
    return identity ?? { name: 'Local workspace', workspace: 'This computer', account: 'Current operating system user' };
  }
  get letters() {
    const { identity } = this.state ?? {};
    return identity ? initials(identity.name.replace('@', '')) : 'GR';
  }
  /** The runs of the task on screen, in the order they started. */
  get ticketRuns() {
    const runs = this.state?.runs;
    return this.ticketRunsOnce([runs, this.id], () => runs?.filter((r) => r.ticket === this.id) ?? []);
  }
  /** Chats linked to the task on screen. */
  get linkedChats() {
    return this.linkedChatsOnce([this.state?.runs, this.id], () =>
      this.list.filter((r) => !r.ticket && r.linked === this.id),
    );
  }
  /** Where the run works, or where the run being prepared will work. */
  get repositories() {
    return this.repositoriesOnce([this.run?.checkouts, this.run ?? this.selections], () => {
      if (this.run) return this.run.checkouts ?? [];
      return this.selectedRows.map(({ id, name, base, direct }) => ({ id, name, base, direct, branch: '' }));
    });
  }
  get runProject() {
    const id = this.run?.project ?? this.draft.project;
    return this.state?.projects.find((p) => p.id === id);
  }
  /** The project of the run on screen, or of the one being prepared, for as long as there is such a project. */
  get projectID() {
    const id = this.run?.project ?? this.draft.project;
    return this.state?.projects.some((p) => p.id === id) ? id : '';
  }
  get projectName() {
    return this.runProject?.name ?? this.run?.repository ?? '';
  }
  /** Another run is being prepared for the task on screen. */
  get drafting() {
    const id = TASK + this.id;
    return this.tab === 'new' || !this.ticketRuns.length || this.drafts.has(id) || !!this.state?.drafts[id];
  }
  readonly active = active;
  readonly folderIcon = folderIcon;
  readonly placement = placement;
  matches(str: string, query: string) {
    return str.toLowerCase().includes(query.trim().toLowerCase());
  }
  go(path: string) {
    this.close();
    location.hash = path;
  }
  ticket(id: string) {
    this.creating = undefined;
    this.go(TASK + encodeURIComponent(id));
  }
  openTab(tab: string) {
    // Tabs reached with the arrow keys keep the focus.
    if (tab === 'new' && !this.drafting) this.arriving = tab;
    this.go(TASK + encodeURIComponent(this.id) + '/' + tab);
  }
  /** The tab in the address, or the run opened last. */
  private taskTab(tab: string) {
    const runs = this.ticketRuns;
    if (tab === 'issue' || tab === 'new' || runs.some((r) => r.id === tab)) return tab;
    const last = this.lastRun.get(this.id);
    return (runs.find((r) => r.id === last) ?? runs.at(-1))?.id ?? 'new';
  }
  /** The address has changed. A page that has opened with it already stays as it is. */
  protected moved() {
    if (location.hash !== '#' + this.path) this.route();
  }
  route() {
    if (!this.state) return;
    this.visits++;
    this.close();
    // An error is about the page where it happened.
    this.error = '';
    this.attaching = false;
    this.creating = undefined;
    this.choosing = false;
    this.usageOf = '';
    this.setOff = undefined;
    this.panel = false;
    this.panelAsked = false;
    this.browserAsked = false;
    const last = { path: this.path, page: this.page, memory: this.memoryEntry !== undefined };
    const from = this.page === 'project' ? this.id : '';
    const before = this.id;
    // Settings leads back to the conversation that the person came from. Its own tabs change nothing.
    const talking = ['chat', 'new', 'home'].includes(this.page) || (this.page === 'task' && this.tab !== 'issue');
    if (this.page !== 'settings') this.returnTo = talking ? '#' + this.path : '';
    const decode = (part = '') => {
      try {
        return decodeURIComponent(part);
      } catch {
        return '';
      }
    };
    this.path = location.hash.slice(1) || 'home';
    this.scanResult = '';
    const [page, id, tab] = this.path.split('/');
    this.page = page;
    this.id = decode(id);
    this.tab = '';
    const started = this.run;
    if (started?.ticket) {
      this.page = 'task';
      this.id = started.ticket;
      this.tab = started.id;
    } else if (page === 'task') this.tab = this.taskTab(decode(tab));
    if (this.page === 'task') {
      // The address always names the run, so the desktop knows whose browser may open.
      this.path = TASK + encodeURIComponent(this.id) + '/' + this.tab;
      if (location.hash !== '#' + this.path) history.replaceState(history.state, '', '#' + this.path);
      if (this.id !== before) this.origins.set(this.id, from);
      if (this.run) this.lastRun = new Map(this.lastRun).set(this.id, this.run.id);
      this.panel = !!this.run && wide();
    } else this.redirect();
    this.requested = this.page === 'grai' ? this.waitingFor(decode(tab)) : undefined;
    this.thread = this.run && this.threads.get(this.run.id);
    this.showSubagents();
    this.threadFailed = '';
    if (!this.state.started && page !== 'welcome') {
      this.state.started = true;
      void this.attempt(async () => {
        await request('workspace.welcome');
      });
    }
    if (this.path !== last.path) this.leaveTask();
    this.useDraft(this.run?.id ?? (this.tab === 'new' ? TASK + this.id : 'launch'));
    this.followTicket();
    if (this.run) this.toEnd();
    if (this.run || this.requested) void this.poll();
    this.renewUsage(this.page !== last.page);
    this.entitle();
    if (this.page === 'new' || (this.arriving && [this.tab, this.id].includes(this.arriving))) this.focus();
    else if (last.path && (this.page !== last.page || this.id !== before || last.memory !== (this.memoryEntry !== undefined)))
      this.land(this.page === last.page);
    this.arriving = '';
    if (this.toAnswer !== this.run?.id) this.toAnswer = '';
    if (this.toWork?.run !== this.run?.id) this.toWork = undefined;
    this.toQuestion();
    this.toChanges();
    document.querySelector('main')?.scrollTo?.(0, 0);
    if (this.page === 'settings') this.showTab();
  }
  /** An address that leads nowhere, such as that of a removed project, opens the closest page there is. */
  private redirect() {
    const sections = [...this.settings.map(([path]) => path), 'usage', 'usage/runs'];
    let path = this.path;
    if (this.page === 'project' ? !this.project : this.page === 'chat' ? !this.run : !titles[this.page]) path = 'home';
    else if (this.page === 'release' && !this.state?.projects.some(({ id }) => id === this.id)) path = 'home';
    else if (['settings', 'usage'].includes(this.page) && !sections.includes(path)) path = this.page;
    // The desktop shows GRAI only on these two pages.
    else if (this.page === 'grai' && !/^grai(\/request\/[\w-]{1,64})?$/.test(path)) path = this.page;
    if (path === this.path) return;
    this.path = path;
    [this.page, this.id = ''] = path.split('/');
    history.replaceState(history.state, '', '#' + path);
  }
  /** The run that waits for a request. Nothing waits for one that is decided or made up. */
  private waitingFor(request: string) {
    const run = this.state?.runs.find(
      (r) => r.waits?.request && [r.waits.request.id, this.threads.get(r.id)?.request?.id].includes(request),
    );
    if (!run) return undefined;
    const name = run.ticket ? this.known(run.ticket)?.key || splitTitle(run.title).key || 'Task' : run.title;
    return { run, request, name };
  }
  /** What the page of GRAI shows. Without a run that waits for the request, that is the list of approvals. */
  get graiTarget() {
    if (this.page !== 'grai' || this.id !== 'request') return '';
    const { run, request } = this.requested ?? {};
    return (run?.id ?? '') + '/' + (request ?? '');
  }
  /** The page of a request is done as soon as the core reports how it ended. The conversation shows what follows. */
  private async leaveRequest() {
    const { requested } = this;
    const run = requested && this.state?.runs.find((r) => r.id === requested.run.id);
    if (!run || run.revision === requested.seen) return;
    const t = await request<Thread>('run.items', { id: run.id });
    this.keepThread(t);
    if (requested !== this.requested) return;
    requested.seen = run.revision;
    const state = t.decisions?.[requested.request];
    // GRAI still holds a request that its run has left behind.
    if (!state || state === 'left') return;
    this.announcer.announce(`${outcomes[state] ?? 'The request no longer waits.'} Back in ${requested.name}.`);
    location.replace('#' + runPath(run));
  }
  /** The memory of the project is open: the entry that the link has named, or nothing in particular. */
  get memoryEntry(): string | undefined {
    const [page, , part, entry = ''] = this.path.split('/');
    if (page !== 'project' || part !== 'memory') return undefined;
    try {
      return decodeURIComponent(entry);
    } catch {
      return '';
    }
  }
  /** The link in the title bar that leads back. */
  get back(): readonly [path: string, name: string] {
    if (this.requested) return [runPath(this.requested.run), this.requested.name];
    if (this.project && this.memoryEntry !== undefined) return ['project/' + this.project.id, this.project.name];
    const name = this.page === 'task' ? 'Tasks' : this.run ? 'Chats' : 'Home';
    return [name.toLowerCase(), name];
  }
  /** Shows the latest messages of a run. */
  toEnd() {
    // The core can answer after the window has closed.
    if (this.owner.destroyed) return;
    afterNextRender(() => this.showEnd(), { injector: this.injector });
  }
  private showEnd() {
    const thread = document.getElementById('thread');
    if (!thread || !(this.run || this.departure)) return;
    const title = document.querySelector('#agent-question, #agent-request');
    const card = title?.closest<HTMLElement>('.gw-card');
    // Messages that load above a card move the scroll position, and the card stays where the person sees it.
    const place = () => (card?.offsetTop ?? 0) - thread.scrollTop;
    const stayed = Math.abs(thread.scrollTop - this.end) < 1 || Math.abs(place() - this.place) < 1;
    const fresh = card !== this.introduced || stayed || title === document.activeElement;
    this.introduced = card;
    thread.scrollTop = thread.scrollHeight;
    // A question or a request that is longer than the window shows from its start, until the person goes on to its end.
    // The space below the card would push the title out of sight as well.
    const room = thread.clientHeight - (parseFloat(getComputedStyle(thread).paddingBottom) || 0);
    if (card && fresh && card.offsetHeight > room) card.scrollIntoView({ block: 'start' });
    this.end = thread.scrollTop;
    this.place = place();
  }
  /** Where the last question or request stood in the window then. */
  private place = 0;
  /** The last question or request that the person has seen from its start. */
  private introduced?: HTMLElement | null;
  /** Whether the person reads the latest messages, also when more has appeared below them since. */
  private get atEnd() {
    const thread = document.getElementById('thread');
    if (!thread) return true;
    const last = thread.scrollHeight - thread.clientHeight;
    // Between the two, the person has gone on to read what is new.
    return [last, Math.min(this.end, last)].some((end) => Math.abs(thread.scrollTop - end) < 80);
  }
  /** Something is about to appear after the messages. It has to be in sight, unless the person reads older ones. */
  follow() {
    if (this.atEnd) this.toEnd();
  }
  /** A new run starts with the settings of the run on this task that was open last, or else of the last one at all. */
  private prepared(ticket: string): Draft {
    const runs = this.ticketRuns;
    const last = runs.find((r) => r.id === this.lastRun.get(ticket)) ?? runs.at(-1) ?? this.lastOwn;
    return { ...blank(), ticket, project: this.projectFor(ticket), ...this.settingsOf(last) };
  }
  /** The last run that the person has begun. What Autopilot works with is none of their choices. */
  private get lastOwn() {
    return this.state?.runs.filter(({ taken }) => !taken).at(-1);
  }
  /** How a run goes on now, for the one after it. An app that is no longer connected leaves its place to another. */
  private settingsOf(run?: Run): Partial<Draft> {
    const mode = this.modeAfter(run);
    if (!run) return mode ? { mode } : {};
    const { agent, model, effort, fast = false, ultra = false } = run.next ?? run;
    return { mode, ...(this.state?.connected[agent] ? { agent, model, effort, fast, ultra } : {}) };
  }
  /**
   * The mode of the next run. Assist builds and tests what the person starts, until they choose another mode again. Once
   * they have turned it off, the mode from before counts, until they take that of Assist themselves.
   */
  private modeAfter(run?: Run) {
    const { raised = '', rested = '', ready, on } = this.assist.view() ?? {};
    const since = (moment: string) => Date.parse(run?.asked ?? '') > Date.parse(moment);
    if (this.assist.reaches('review') && !since(raised)) return 'assist';
    if (run?.mode !== 'assist' || !ready || on || !rested || since(rested)) return run?.mode ?? '';
    return this.state?.runs.filter(({ taken, mode }) => !taken && mode !== 'assist').at(-1)?.mode ?? blank().mode;
  }
  /** Assist has just been turned on or off, or its settings are here. A message that the person has set up themselves stays as it is. */
  private adoptAssist(now: boolean) {
    const mode = this.modeAfter(this.lastOwn);
    for (const [id, draft] of this.drafts) {
      const saved = this.state?.drafts[id];
      const fresh = this.inherited.has(id) || ((now || !saved) && !draft.text.trim());
      if (!mode || mode === draft.mode || !fresh || this.toldOf(id)) continue;
      draft.mode = mode;
      // The next start of the window reads what is saved.
      if (saved) this.save(id, draft);
    }
    this.change.markForCheck();
  }
  /** The project of a ticket, or the one that the person opened it from when it fits there. */
  private projectFor(ticket: string) {
    return resolveProject(
      this.known(ticket),
      this.state?.projects ?? [],
      this.state?.folders ?? {},
      { saved: this.state?.assignments[ticket], preferred: this.origins.get(ticket), usual: this.usualFor(ticket) },
    );
  }
  /** Where the last run on a ticket of the same tracker project worked. */
  readonly usualProject: UsualProject = ({ source, scope }) => {
    const { runs = [], projects = [] } = this.state ?? {};
    const last = runs.filter((run) => {
      const issue = run.project && this.known(run.ticket);
      return issue && issue.source === source && issue.scope === scope && projects.some((p) => p.id === run.project);
    });
    return last.at(-1)?.project ?? '';
  };
  private usualFor(ticket: string) {
    const issue = this.known(ticket);
    return issue ? this.usualProject(issue) : '';
  }
  /** An unsent run follows the project of its ticket until the person picks one. */
  private followTicket() {
    const id = this.draftID;
    if (!this.state || !id.startsWith(TASK) || this.chosen.has(id) || !this.issue) return;
    const project = this.projectFor(this.draft.ticket);
    if (project === this.draft.project) return;
    this.draft.project = project;
    void this.loadBranches();
    this.change.markForCheck();
  }
  /** The unsent message of a run, of a new run on a task or of a new chat, wherever the person is. */
  private draftOf(id: string) {
    const known = this.drafts.get(id);
    if (known) return known;
    const task = id.startsWith(TASK) ? id.slice(TASK.length) : '';
    const saved = this.state?.drafts[id];
    if (!saved && this.state?.runs.length) this.inherited.add(id);
    if (task && saved && saved.project !== UNDECIDED) this.chosen.add(id);
    const draft = id === 'launch' ? this.launch(saved) : (saved ?? (task ? this.prepared(task) : blank()));
    this.drafts.set(id, draft);
    return draft;
  }
  useDraft(id: string) {
    this.draftID = id;
    this.draft = this.draftOf(id);
    this.matchRun();
    this.files = this.attachments.get(id) ?? [];
    this.attachments.set(id, this.files);
    this.branchEpoch++;
    this.selections = [];
    this.branches = undefined;
    if (this.messaging) void this.loadBranches();
  }
  /** The unsent chat of the last session, never with a task. It begins in the first project, as the last run did. */
  private launch(saved: Draft = { ...blank(), ...this.settingsOf(this.lastOwn) }): Draft {
    const { text, ticket, project } = saved;
    const settled = project !== UNDECIDED && (!!text || (!!project && !ticket));
    return { ...saved, ticket: '', project: settled ? project : (this.state?.projects[0]?.id ?? '') };
  }
  /** The unsent chat takes a task, which can change its project. */
  private take(ticket: string, project: string) {
    const { draft, draftID: id } = this;
    if (!draft.ticket) this.before = { project: draft.project, picked: this.chosen.has(id), setup: this.setups.get(id) };
    Object.assign(draft, { ticket, project });
  }
  /**
   * A task belongs to the page where the person chose it. The next page gets the rest of the unsent chat as it was
   * before that choice.
   */
  private leaveTask() {
    const id = 'launch';
    const draft = this.drafts.get(id);
    if (!draft?.ticket) return;
    const { project, picked, setup } = this.before;
    Object.assign(draft, { ticket: '', project });
    if (!picked) this.chosen.delete(id);
    if (setup) this.setups.set(id, setup);
    else this.setups.delete(id);
    this.save(id, draft);
  }
  /** The next message of a run goes out with the settings that the run has now. */
  private matchRun() {
    const { run } = this;
    if (!run || run.id !== this.draftID || run.id === this.configuring) return;
    const { project, mode } = run;
    const { agent, model, effort, fast = false, ultra = false } = run.next ?? run;
    Object.assign(this.draft, { agent, project, mode, model, effort, fast, ultra });
  }
  edited() {
    if (!this.draft.text.trim()) this.choosing = false;
    this.save(this.draftID, this.draft);
  }
  /** The core stores the whole workspace with each change, so it gets what the person types once they pause. */
  typed() {
    if (!this.draft.text.trim()) this.choosing = false;
    this.save(this.draftID, this.draft, TYPING_MS);
  }
  /** Stores a text that still waits for a pause. */
  private stored(id: string) {
    this.pauses.get(id)?.store();
  }
  /** The version of the unsent text that the core has. The next text of the same conversation takes its place. */
  private versionOf(id: string) {
    return this.versions.get(id) ?? this.drafts.get(id)?.revision ?? 0;
  }
  /** Nothing of this draft goes to the core any more. */
  private unsaved(id: string) {
    window.clearTimeout(this.pauses.get(id)?.timer);
    this.pauses.delete(id);
    this.dirtyDrafts.set(id, (this.dirtyDrafts.get(id) ?? 0) + 1);
  }
  private save(id: string, d: Draft, pause = 0) {
    window.clearTimeout(this.pauses.get(id)?.timer);
    this.pauses.delete(id);
    if (id.startsWith(STARTING)) return;
    if (pause) {
      const store = () => this.save(id, d);
      this.pauses.set(id, { timer: window.setTimeout(store, pause), store });
      return;
    }
    const version = (this.dirtyDrafts.get(id) ?? 0) + 1;
    this.dirtyDrafts.set(id, version);
    this.inOrder
      .run(id, async () => {
        if (this.dirtyDrafts.get(id) !== version) return;
        const draft = { ...d, revision: this.versionOf(id) };
        this.versions.set(id, (d.revision = await request<number>('draft.save', { id, draft })));
        this.failedWrites.delete(id);
      })
      .catch((e) => {
        this.failedWrites.add(id);
        this.error =
          e.code === 'LIMIT' && id.startsWith(TASK)
            ? 'Too many unsent task drafts. Send or clear one before saving another.'
            : e.message;
        this.change.markForCheck();
      });
  }
  focus() {
    window.setTimeout(() => document.querySelector<HTMLTextAreaElement>('#prompt')?.focus());
  }
  /** The keyboard goes on from the page that has just opened, or from the tab chosen on it. */
  private land(within: boolean) {
    const target =
      within && ['settings', 'usage', 'tasks'].includes(this.page) ? '#main [role=tab][aria-selected=true]' : '#main';
    afterNextRender(() => document.querySelector<HTMLElement>(target)?.focus({ preventScroll: true }), {
      injector: this.injector,
    });
    this.change.markForCheck();
  }
  /** Leads to a part of a run, also when its page is open already. The link opens any other page. */
  private leadTo({ run, part }: { readonly run: Pick<Run, 'id' | 'ticket'>; readonly part: Part }) {
    this.arrival.to.set(undefined);
    if (part === 'question') this.toAnswer = run.id;
    else this.toWork = { run: run.id, part };
    if (location.hash === '#' + runPath(run)) this.route();
  }
  /** The changes open, or the main button gets the focus, once the work of the run has been read. */
  private toChanges() {
    const { run, toWork } = this;
    if (!run || toWork?.run !== run.id || (finished(run) && !this.reviews.ready(run))) return;
    this.toWork = undefined;
    afterNextRender(
      () => {
        if (toWork.part === 'changes' && this.changed) this.show({ kind: 'changes' });
        else document.querySelector<HTMLElement>('#next-step .gw-btn--primary')?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
    this.change.markForCheck();
  }
  /** The question gets the focus once its conversation is there, unless the person has gone on to something else. */
  private toQuestion() {
    const { run, thread } = this;
    if (!run || this.toAnswer !== run.id) return;
    // The conversation kept from the last visit can be from before the question.
    if (run.waits && thread?.run.waits?.since !== run.waits.since) return;
    this.toAnswer = '';
    // On a narrow window the browser covers the conversation.
    if (!wide()) this.uncover(run.id);
    afterNextRender(
      () => {
        if (document.activeElement?.closest('main *')) return;
        document.getElementById('agent-question')?.focus({ preventScroll: true });
        this.showEnd();
      },
      { injector: this.injector },
    );
    this.change.markForCheck();
  }
  /** The row with the focus can move or go away with the next list. The keyboard goes on close by. */
  private holdWaiting() {
    const link = document.activeElement?.closest<HTMLElement>('.studio-waiting a');
    if (!link) return;
    afterNextRender(
      () => {
        if (document.activeElement !== document.body) return;
        const next = link.isConnected ? link : document.querySelector<HTMLElement>('dialog[open] [autofocus]');
        (next ?? document.getElementById('prompt'))?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
  private stepsHeld = false;
  /** While the agent tests, it can need the person. What it asks then takes the place of the card and of its focus. */
  private holdSteps() {
    if (!document.activeElement?.closest('#review-check, #next-step')) return;
    this.stepsHeld = true;
    afterNextRender(() => this.goOn(), { injector: this.injector });
  }
  /** The keyboard goes on with what is there now. The card of a request or a test loads a moment later, and calls again. */
  goOn() {
    if (!this.stepsHeld) return;
    const next = document.querySelector<HTMLElement>(
      '#agent-question, #agent-request, #review-check .gw-btn, #next-step .gw-btn--primary',
    );
    const begins = this.run?.test?.state === 'running' && !document.querySelector('gw-run-check');
    if (!next && (this.approval || begins)) return;
    this.stepsHeld = false;
    if (document.activeElement !== document.body) return;
    (next ?? document.getElementById('prompt'))?.focus({ preventScroll: true });
  }
  /** The tabs scroll sideways in a narrow window. */
  private showTab() {
    const tab = '.studio-settings [aria-selected=true]';
    afterNextRender(() => document.querySelector(tab)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }), {
      injector: this.injector,
    });
  }
  append(str: string) {
    this.draft.text += (this.draft.text ? '\n' : '') + str;
    // A browser that covers the conversation gives it back.
    const chat = document.querySelector('.studio-chat');
    if (this.run && chat && getComputedStyle(chat).display === 'none') this.uncover(this.run.id);
    this.edited();
    this.focus();
  }
  /** Reads the workspace and the conversation again. It ends with answers from after the call. */
  poll(): Promise<void> {
    if (!this.polling) {
      this.polling = this.read().finally(() => (this.polling = undefined));
      return this.polling;
    }
    this.queued ??= this.polling.then(() => {
      this.queued = undefined;
      return this.poll();
    });
    return this.queued;
  }
  private async read() {
    const { id } = this.run ?? {};
    // The state on screen. Another action can have read a newer one already.
    const { status, agent: worker, test } = (this.thread?.run.id === id && this.thread?.run) || { status: '', agent: '' };
    // An agent can have finished before its first reading, and the page has shown it at work since the press.
    const words = this.outbox.of(id ?? '').find(({ queued }) => !queued);
    const before = words ? 'Running' : status;
    try {
      await this.reload();
      if (this.unread && this.error === this.unread) this.error = '';
      this.unread = '';
      const run = this.run;
      if (id && run?.id === id) {
        // Some providers price a conversation only after the turn.
        const used = sharesOf(run).filter((s) => s.agent === worker).at(-1);
        if (before === 'Running' && run.status !== before && used?.tokens &&
            (!used.cost || used.cost.partial || (worker === 'codex' && used.cost.estimated)))
          void this.refreshUsage(worker);
        if (this.thread?.run.revision !== run.revision) {
          const t = await request<Thread>('run.items', { id });
          this.keepThread(t);
          if (id === this.run?.id) {
            const end = !this.thread || this.atEnd;
            this.holdSteps();
            this.thread = t;
            this.outbox.settle(this.told, t);
            this.showSubagents();
            this.threadFailed = '';
            if (end) this.toEnd();
          }
        }
        this.toQuestion();
        // Each part of an answer raises the revision, so both wait for the end of the turn.
        const over = run.status !== 'Running';
        // A test changes nothing, so its work can be read as well. Once is enough.
        const readable = over || (run.test?.state === 'running' && !this.reviews.ready(run));
        const review = readable && run.checkouts?.length ? this.reviews.load(run) : undefined;
        if (review) {
          void review.then((fresh) => {
            if (id !== this.run?.id) return;
            if (fresh) this.follow();
            this.toChanges();
          });
          void this.reviews.readPulls(run);
        }
        if (over && before === 'Running') void this.tell(run, review, (words?.test ?? test)?.state === 'running');
      }
      await this.leaveRequest();
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Unavailable. Try again.';
      if (id && id === this.run?.id && !this.thread) this.threadFailed = message;
      else this.error = this.unread = message;
    } finally {
      this.change.markForCheck();
    }
  }
  /** What a person hears who does not see that the agent has stopped working. */
  private async tell(run: Run, review?: Promise<unknown>, tested = false) {
    await review;
    if (run.id !== this.run?.id) return;
    if (tested && run.test && run.test.state !== 'running') return this.announcer.announce(testEnd(run.test) + '.');
    const done = finished(run);
    const changed = done && this.reviews.repos(run).some((r) => r.files.length);
    const asks = run.waits?.request && !run.waits.question ? 'needs your decision in GRAI.' : 'needs your answer.';
    const news = run.status === 'Needs you' ? asks : done ? 'has finished.' : 'has stopped.';
    this.announcer.announce(`${agentName(run.agent)} ${news}${changed ? ' Changes are ready for review.' : ''}`);
  }
  private keepThread(t: Thread) {
    this.threads.delete(t.run.id);
    this.threads.set(t.run.id, t);
    for (const id of this.threads.keys()) {
      if (this.threads.size <= THREADS) break;
      this.threads.delete(id);
    }
  }
  settingsTab(path: string) {
    return 'tab-' + (path.split('/')[1] ?? 'tickets');
  }
  title() {
    if (this.page === 'task') return this.taskKey || 'Task';
    if (this.requested) return 'Review request';
    if (this.project && this.memoryEntry !== undefined) return 'Memory';
    if (this.page === 'release') {
      const release = this.assist.view()?.releases.find(({ project }) => project === this.id);
      if (release) return 'Release ' + releaseName(release);
    }
    return this.run?.title ?? this.project?.name ?? titles[this.page] ?? '';
  }
  private entitle() {
    document.title = [this.title(), 'GateRook'].filter(Boolean).join(' · ');
  }
  /** A run keeps the key it started with, even without access to its ticket. */
  get taskKey() {
    return this.known(this.id)?.key || splitTitle(this.ticketRuns[0]?.title ?? '').key;
  }
  open(name: string) {
    // The button of a menu gets the focus back first, so that the window can return it there.
    this.menus.close(this.menus.holds(document.activeElement));
    // The window shows what goes wrong in it, and nothing from before.
    if (name !== SEARCH) this.error = '';
    this.dialog = name;
    this.query = '';
    this.index = 0;
    this.pointer = '';
    this.change.detectChanges();
    const el = this.sheet().nativeElement;
    if (!el.open) el.showModal();
    el.querySelector<HTMLElement>('[autofocus],input,textarea')?.focus();
  }
  close() {
    if (this.dialog && this.dialog !== SEARCH) this.error = '';
    this.sheet()?.nativeElement.close();
    this.dialog = '';
    this.repair = '';
    this.editing = undefined;
    this.successor = undefined;
  }
  /** A click beside the window closes it, as it does for every other window without a form. */
  beside(e: MouseEvent) {
    if (besideDialog(e, this.sheet().nativeElement)) this.close();
  }
  get dialogTitle() {
    if (this.dialog === 'Account') return this.person.name;
    if (this.dialog === 'New chat') return `Start a new chat${this.project ? ' in ' + this.project.name : ''}?`;
    if (this.dialog === 'Disconnect app') return `Disconnect ${this.leaving?.name}?`;
    return this.dialog;
  }
  /** Everything that the search can open: pages, projects, chats and tasks. */
  private get places() {
    const { state } = this;
    const issues = this.tickets.issues();
    const bindings = this.tickets.bindings();
    const assist = this.assist.view();
    return this.placesOnce([state, issues, bindings, this.tickets.seen(), assist], () => {
      const projects = state?.projects ?? [];
      const last = new Map<string, Run>();
      for (const run of state?.runs ?? []) if (run.ticket) last.set(run.ticket, run);
      const known = new Set(issues.map((i) => i.id));
      const row = (path: string, name: string, icon: string, hint = '') => [path, name, icon, hint] as const;
      // What is in work comes before the pages, with its stage. The lists below leave it out.
      const begun = workOf(state?.runs ?? []).flatMap(({ run }) => {
        const issue = this.known(run.ticket);
        if (run.ticket && !issue && this.tickets.reading() && !active(run)) return [];
        if (!inWork(stageOf(run, issue))) return [];
        const [icon, , sign] = signOf(run, issue);
        const { key, title } = run.ticket ? (issue ?? splitTitle(run.title)) : { key: '', title: run.title };
        const path = run.ticket ? TASK + encodeURIComponent(run.ticket) : runPath(run);
        return [row(path, (key && key + '  ') + title, icon, sign)];
      });
      const rest = [
        ...navigation.map(([path, name, icon]) => row(path, name, icon)),
        ...(assist?.releases ?? []).map((release) => row(releasePath(release), 'Release ' + releaseName(release), 'rocket', 'Release')),
        ...(bindings.length ? [row(NEW_TICKET, 'New ticket', 'ticket-plus', 'Create a task')] : []),
        row('settings/general', 'Settings', 'settings-2'),
        row('settings', 'Ticket systems', 'blocks', 'Jira · GitHub'),
        row('settings/assist', 'Assist', 'radar', 'Autopilot · Tests · Releases'),
        row('settings/apps', 'AI apps', 'bot', 'Connect · Disconnect'),
        row('settings/folders', 'Folders', 'folder-git-2', 'Trusted folders'),
        row('settings/browser', 'Browser', 'globe', 'Import cookies · Computer access'),
        row('grai', 'GRAI', 'database', 'Connections · Approvals · Sharing'),
        row('usage', 'Usage & limits', 'chart-no-axes-column', 'Tokens · Costs · Quotas'),
        ...(bindings.length ? [] : [row('welcome', 'Workspace setup', 'list-checks')]),
        ...projects.map((p) => row('project/' + p.id, p.name, 'folder', plural(p.folders.length, 'repo'))),
        ...this.list
          .filter((run) => !run.ticket)
          .map((run) => row(runPath(run), run.title, 'message-square', run.repository)),
        ...issues.map((i) =>
          row(TASK + encodeURIComponent(i.id), i.key + '  ' + i.title, 'square-check', this.repositoryOf(i, last)),
        ),
        // The ticket is not among the loaded ones, but its runs are here.
        ...[...last.values()]
          .filter((run) => !known.has(run.ticket))
          .map((run) => {
            const { key, title } = splitTitle(run.title);
            return row(
              TASK + encodeURIComponent(run.ticket),
              (key && key + '  ') + title,
              'square-check',
              run.repository,
            );
          }),
      ];
      const first = new Set(begun.map(([path]) => path));
      return [...begun, ...rest.filter(([path]) => !first.has(path))];
    });
  }
  /** The repository of the last run on a ticket, or else the one that the next run will most likely use. */
  private repositoryOf(issue: Issue, last: ReadonlyMap<string, Run>) {
    const used = last.get(issue.id)?.repository;
    if (used) return used;
    const { projects = [], folders = {}, assignments = {} } = this.state ?? {};
    const id = resolveProject(issue, projects, folders, { saved: assignments[issue.id] });
    const project = projects.find((p) => p.id === id);
    if (project) return folders[project.folders[0]] ?? '';
    return issue.source === 'github' ? (issue.scope.split('/').at(-1) ?? '') : this.scopeName(issue);
  }
  /** The tickets that the search names with a key or an address. */
  readonly named = new NamedTickets(() => {
    const words = this.words();
    return this.dialog === SEARCH ? words : '';
  });
  /** What the person sees of a place is what the search looks at. A ticket that it names comes first. */
  get results() {
    const query = this.query.trim().toLowerCase();
    const { places, named } = this;
    if (!query) return places;
    const first = named.all().map(({ issue, place, key, url, account, scope, source, error }) => {
      if (!place) return [LOOKUP + url, key, error ? 'triangle-alert' : '', error ?? `Looking in ${source}…`] as const;
      const path = TASK + encodeURIComponent(place.id);
      const names = this.tickets.bindings().find((b) => b.id === account)?.scopeNames;
      const hint = issue ? this.repositoryOf(issue, new Map()) : (names?.[scope] ?? scope.split('/').at(-1)!);
      return (
        places.find((p) => p[0] === path) ?? ([path, place.key + '  ' + place.title, 'square-check', hint] as const)
      );
    });
    const found = places.filter(
      ([path, name, , hint]) =>
        `${name} ${hint}`.replace(/\s+/g, ' ').toLowerCase().includes(query) && !first.some((p) => p[0] === path),
    );
    if (first.length || found.length || named.names().length || !this.tickets.bindings().length)
      return [...first, ...found];
    // What nobody has written down yet can become a ticket at once.
    return [[TICKET_OF_WORDS, `Create ticket “${this.query.trim()}”`, 'ticket-plus', 'New ticket'] as const];
  }
  async choose(path: string) {
    const { query } = this;
    if (path.startsWith(LOOKUP)) {
      // Enter can come before the answer.
      const url = path.slice(LOOKUP.length);
      await this.named.locate();
      const place = this.named.all().find((name) => name.url === url)?.place;
      if (!place || this.dialog !== SEARCH || this.query !== query) return;
      path = TASK + encodeURIComponent(place.id);
    }
    this.close();
    if (path === NEW_TICKET) this.quickTicket();
    else if (path === TICKET_OF_WORDS) this.quickTicket(query.trim());
    else this.go(path);
  }
  /** The pointer chooses a result only when it moves. A list that scrolls under it does not. */
  point(e: MouseEvent, index: number) {
    const at = e.clientX + ',' + e.clientY;
    if (at === this.pointer) return;
    this.pointer = at;
    this.index = index;
  }
  paletteKey(e: KeyboardEvent) {
    if (e.isComposing) return;
    // A search field would spend the first Escape on its text.
    if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
    }
    if (['Home', 'End', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      this.index = nextMatch(e.key, this.index, this.results.length);
      setTimeout(() => document.getElementById('result-' + this.index)?.scrollIntoView({ block: 'nearest' }));
    }
    if (e.key === 'Enter' && this.results[this.index]) {
      e.preventDefault();
      void this.choose(this.results[this.index][0]);
    }
  }
  key(e: KeyboardEvent) {
    if (e.defaultPrevented || e.isComposing || e.repeat) return;
    const mod = e.ctrlKey || e.metaKey;
    const search = mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k';
    if (search && this.dialog === SEARCH) {
      e.preventDefault();
      this.close();
      return;
    }
    if (document.querySelector('dialog[open]')) return;
    const tab = (e.target as Element)?.closest<HTMLElement>('[role=tab]');
    if (tab && ['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) {
      const tabs = Array.from(tab.closest('[role=tablist]')!.querySelectorAll<HTMLElement>('[role=tab]'));
      const item = tabs[nextMatch(e.key === 'ArrowLeft' ? 'ArrowUp' : e.key, tabs.indexOf(tab), tabs.length)];
      e.preventDefault();
      item.focus();
      item.click();
      return;
    }
    if (search) {
      e.preventDefault();
      this.open(SEARCH);
    }
    // With Option, the key itself types another character.
    if (mod && e.altKey && (e.code === 'KeyN' || e.key.toLowerCase() === 'n')) {
      e.preventDefault();
      this.newChat();
    }
    if (mod && e.altKey && (e.code === 'KeyT' || e.key.toLowerCase() === 't') && this.page !== 'welcome') {
      e.preventDefault();
      this.quickTicket();
    }
    if (this.choosing) this.choiceKey(e);
    if (e.key === '/' && !(e.target as Element)?.closest('input,textarea,select,[contenteditable]')) {
      // The search of the page comes before the one above the list of tasks, which the other pages hide.
      const search =
        document.querySelector<HTMLInputElement>('main input[type=search]') ??
        document.querySelector<HTMLInputElement>('#task-list:not([hidden]) #find-task');
      if (search) {
        e.preventDefault();
        search.focus();
      }
    }
  }
  /**
   * Asks whether the work gets a ticket. Another Enter goes on without one. The question shows at once, so the rest of a
   * double click does not answer it.
   */
  private askForTicket() {
    this.choosing = true;
    this.change.detectChanges();
    document.getElementById('continue')?.focus();
  }
  /** Back to the message, which stays as it is. */
  reconsider() {
    this.choosing = false;
    this.focus();
  }
  /** Left and Right go around the answers, and Escape goes back to the message. */
  private choiceKey(e: KeyboardEvent) {
    if (e.key === 'Escape') this.reconsider();
    const answers = Array.from(document.querySelectorAll<HTMLElement>('#launch-choice button:enabled'));
    const at = answers.indexOf(e.target as HTMLElement);
    if (at < 0 || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    answers[nextMatch(e.key === 'ArrowLeft' ? 'ArrowUp' : 'ArrowDown', at, answers.length)].focus();
  }
  addProject(picker: 'workspace' | 'repo') {
    this.edit();
    this.picker = picker;
  }
  edit(project?: Project) {
    this.picker = '';
    this.editing = { project };
  }
  /** A new project goes to the picker that asked for it. Otherwise the person sees the project next. */
  projectSaved(saved: Project) {
    const { picker } = this;
    const existing = !!this.editing?.project;
    void this.attempt(async () => {
      await this.reload();
      if (picker === 'repo') this.selectProject(saved.id);
      else if (picker) this.assign(this.id, saved.id);
      else if (existing) {
        // An unsent message works in the folders that the project has now.
        if (this.messaging && this.draft.project === saved.id) await this.loadBranches();
      } else if (this.adopt(saved.id)) this.focus();
      else this.go('project/' + saved.id);
    });
  }
  /** Its tasks and chats stay. An unsent message in it needs another project. */
  projectDeleted({ id, name }: Project) {
    void this.attempt(async () => {
      for (const [key, draft] of this.drafts) {
        if (draft.project !== id) continue;
        draft.project = UNDECIDED;
        this.chosen.delete(key);
        this.setups.delete(key);
      }
      await this.reload();
      const chat = this.drafts.get('launch');
      if (chat?.project === UNDECIDED) chat.project = this.state?.projects[0]?.id ?? '';
      this.toasts.report('Deleted ' + name);
      if (this.page === 'project' && this.id === id) this.go('home');
      else if (this.messaging) await this.loadBranches();
    });
  }
  /** The page of a deleted run leads to what is left: the other runs of its ticket, or the chats. */
  runDeleted(run: Run) {
    const open = this.run?.id === run.id;
    this.told = this.told.filter(({ id }) => id !== run.id);
    this.showSent();
    for (const kept of [this.threads, this.drafts, this.versions, this.dirtyDrafts, this.attachments, this.setups])
      kept.delete(run.id);
    if (open) {
      // Nothing is at its address anymore, so the way back does not lead there.
      history.replaceState(history.state, '', run.ticket ? '#' + TASK + encodeURIComponent(run.ticket) : '#chats');
      this.route();
    } else this.land(false);
    this.toasts.report(run.ticket ? 'Run deleted' : 'Chat deleted');
    void this.attempt(() => this.reload());
  }
  /** A message on a ticket may have a project now that suggests it. */
  sourcesSaved() {
    void this.attempt(async () => {
      await this.reload();
      const { draft, issue } = this;
      if (issue && !this.chosen.has(this.draftID)) draft.project = this.projectFor(issue.id);
    });
  }
  /** The unsent chat takes the first project there is. It says whether the person is looking at that chat. */
  private adopt(project: string) {
    const launch = this.drafts.get('launch');
    if (this.state?.projects.length !== 1 || !launch || launch.ticket || launch.project) return false;
    launch.project = project;
    if (launch.text) this.save('launch', launch);
    if (!['home', 'new'].includes(this.page)) return false;
    void this.loadBranches();
    return true;
  }
  /** The person picked a project for the unsent message. An empty value works without folders. */
  selectProject(id: string) {
    this.draft.project = id;
    this.setups.delete(this.draftID);
    this.chosen.add(this.draftID);
    this.edited();
    void this.loadBranches();
  }
  /** The repositories for an unsent run that is not on screen. */
  private async rowsOf(id: string, { project }: Draft): Promise<readonly Selection[]> {
    const place = this.state?.projects.find((p) => p.id === project);
    if (!place) return [];
    const { rows, lost } = await repositoriesOf(place, this.state?.folders ?? {}, this.setups.get(id)?.rows ?? []);
    if (lost.length) throw Error(`${lost.join(', ')} could not be opened.`);
    return rows;
  }
  loadBranches() {
    const epoch = ++this.branchEpoch;
    this.selections = [];
    this.branches = undefined;
    const project = this.selected;
    if (!project || this.run) return Promise.resolve([]);
    const setup = this.setups.get(this.draftID);
    const kept = setup?.project === project.id ? setup.rows : [];
    let read: readonly Selection[] = [];
    const reading = this.attempt(async () => {
      const { rows, lost } = await repositoriesOf(project, this.state?.folders ?? {}, kept);
      read = rows;
      if (this.branchEpoch !== epoch || this.selected?.id !== project.id) return;
      this.selections = rows;
      if (lost.length) throw Error(`${lost.join(', ')} could not be opened. This run goes on without it.`);
    }).finally(() => {
      if (this.branchEpoch === epoch) this.branches = undefined;
      this.change.markForCheck();
    }).then(() => read);
    this.branches = reading;
    return reading;
  }
  get selectedRows() {
    return this.selections.filter((row) => row.included);
  }
  setRepos(rows: Selection[]) {
    this.selections = rows;
    this.setups.set(this.draftID, { project: this.draft.project, rows });
  }
  /** The run being prepared works in at least one worktree of its own. */
  get isolated() {
    return this.selectedRows.some((row) => !row.direct);
  }
  /** The branch that the start creates in every worktree. Without a known ticket the core names it. */
  get workBranch() {
    const issue = this.issue;
    return this.workBranchOnce([issue?.key, issue?.title, this.selections], () => {
      const repos = this.selectedRows.filter((row) => !row.direct).map((row) => row.repo);
      return issue && repos.length ? workBranch(issue, repos) : '';
    });
  }
  manageRepos(wanted: readonly string[] = []) {
    this.repos()?.open(undefined, wanted);
  }
  /** Projects whose task sources match the ticket of the unsent run. */
  get matchingProjects() {
    const issue = this.issue;
    return issue ? (this.state?.projects.filter((p) => relevant(issue, p)) ?? []) : [];
  }
  scopeName(i: Issue) {
    return this.tickets.scopeName(i);
  }
  repoNames(p: Project) {
    return p.folders.map((id) => this.state?.folders[id]).filter(Boolean).join(', ');
  }
  queue(action: string, queuedID: string, text = '') {
    const run = this.run;
    if (!run || this.busy) return;
    const waiting = run.queued?.find(({ id }) => id === queuedID);
    if (action === 'send' && waiting) {
      if (this.isAnswered(run)) return;
      const ask = ({ revision }: Run) => request<Run>('run.send', { id: run.id, revision, action, queuedID, text });
      void this.say(run, this.outbox.add(run.id, waiting.text), ask);
      return;
    }
    this.busy = true;
    void this.attempt(async () => {
      await request('run.send', { id: run.id, revision: run.revision, action, queuedID, text });
      this.close();
      await this.poll();
    }).finally(() => {
      this.busy = false;
      this.change.markForCheck();
    });
  }
  /**
   * Merged work stays as it is, so what a check of Production has found is the first request of a new run on the
   * task, or of a new chat with the settings of this one. It stays a draft that the person reads and sends. An unsent
   * chat gives way when they agree.
   */
  startOver(request: string, replace = false) {
    const { run } = this;
    if (!run) return;
    const id = run.ticket ? TASK + run.ticket : 'launch';
    const draft = this.draftOf(id);
    // An earlier press has brought it there already.
    const there = draft.text.includes(request);
    if (run.ticket) draft.text += there ? '' : (draft.text ? '\n' : '') + request;
    else if (!there) {
      if (!replace && (draft.text || this.attachments.get(id)?.length)) {
        this.open('New chat');
        this.repair = request;
        return;
      }
      const { mode, project } = run;
      const { agent, model, effort, fast = false, ultra = false } = run.next ?? run;
      const known = this.state?.projects.some((p) => p.id === project);
      const how = { agent, mode, model, effort, fast, ultra };
      Object.assign(draft, { ticket: '', project: known ? project : '', ...how, text: request });
      this.attachments.delete(id);
      this.setups.delete(id);
      this.chosen.add(id);
    }
    this.save(id, draft);
    if (!run.ticket) return this.go('new');
    this.arriving = 'new';
    this.openTab('new');
  }
  /** On the page of a project the chat works there. An unsent chat from elsewhere gives way when the person agrees. */
  newChat(replace = false) {
    if (replace && this.repair) return this.run ? this.startOver(this.repair, true) : this.repairRelease(this.repair, true);
    const { project, draft } = this;
    if (project) {
      if (draft.project !== project.id || draft.ticket) {
        if (!replace && (draft.text || draft.ticket || this.files.length)) {
          this.open('New chat');
          return;
        }
        Object.assign(draft, { project: project.id, ticket: '', text: '' });
        this.files.length = 0;
        this.setups.delete('launch');
        this.edited();
      }
      this.chosen.add('launch');
    }
    if (this.page === 'new') this.focus();
    else this.go('new');
  }
  /** Moves a ticket to a work project. The choice shows at once, and a refusal brings the old one back. */
  assign(ticket: string, project: string, report = true) {
    const { state } = this;
    const name = state?.projects.find((p) => p.id === project)?.name;
    const key = this.known(ticket)?.key || splitTitle(state?.runs.find((r) => r.ticket === ticket)?.title ?? '').key;
    const saved = state?.assignments[ticket] ?? '';
    const show = (id: string) => {
      if (state) state.assignments = { ...state.assignments, [ticket]: id };
    };
    show(project);
    void this.attempt(async () => {
      try {
        await request('issue.workProject.set', { ticket, project });
      } catch (e) {
        show(saved);
        throw e;
      }
      if (report) this.toasts.report((key || 'Task') + (name ? ' added to ' + name : ' removed from the project'));
      await this.reload();
      // A run that has not started moves along with its ticket.
      const id = TASK + ticket;
      const draft = this.drafts.get(id) ?? this.state?.drafts[id];
      this.chosen.delete(id);
      if (!draft) return;
      draft.project = this.projectFor(ticket);
      this.drafts.set(id, draft);
      this.save(id, draft);
      if (id === this.draftID) void this.loadBranches();
    });
  }
  selectIssue(i: Issue) {
    this.close();
    this.choosing = false;
    if (this.run) return void this.linkChat(i, this.run);
    this.idea = undefined;
    const project = resolveProject(i, this.state?.projects ?? [], this.state?.folders ?? {}, {
      saved: this.state?.assignments[i.id],
      preferred: this.chosen.has(this.draftID) ? this.draft.project : '',
      usual: this.usualProject(i),
    });
    this.take(i.id, project);
    this.edited();
    const next = project === UNDECIDED ? '' : ' Press Enter to start with the task or add instructions.';
    this.announcer.announce(i.key + ' selected.' + next);
    void this.loadBranches();
    this.focus();
    void this.readTicket(i.id);
  }
  private async linkChat(i: Issue, run: Run, notice = 0) {
    await this.attempt(async () => {
      const { revision } = this.toldOf(run.id) ?? run;
      await request('chat.link', { id: run.id, revision, ticket: i.id });
      this.toasts.finish(notice, 'Chat linked to ' + i.key);
      await this.poll();
    });
  }
  /** The description of the ticket of a draft. Its title is enough to go on without it. */
  private async readTicket(id: string) {
    if (this.tickets.detail(id)) return;
    try {
      this.tickets.keep(await this.tickets.load(id));
      this.change.markForCheck();
    } catch {
      // The page of the ticket says what went wrong.
    }
  }
  /** Keeps the unsent text without its ticket. */
  /** The idea in the message box of Home. It stays there until the person sends it or removes it. */
  idea?: Idea;
  readonly ideasPath = ideasPath;
  /** The idea that the unsent message on screen is about. */
  get aboutIdea() {
    return !this.run && !this.departure && this.draftID === 'launch' ? this.idea : undefined;
  }
  /** Puts an idea into the message box. Nothing starts before the person sends it. */
  takeIdea(idea: Idea) {
    if (this.page !== 'home') {
      this.go('home');
      this.route();
    }
    this.choosing = false;
    if (this.draft.ticket) this.draft.ticket = '';
    this.idea = idea;
    if (this.state?.projects.some(({ id }) => id === idea.project)) this.selectProject(idea.project);
    else this.edited();
    const does = this.canTrack ? 'create its ticket and start' : 'start with the idea';
    this.announcer.announce(`${idea.title} selected. Press Enter to ${does} or add instructions.`);
    this.focus();
  }
  /** The app that writes a ticket: the one that the person has picked for that, or else the one that works on it. */
  private writerOf(app: Agent) {
    return this.available.find(({ id }) => id === this.tickets.drafter()) ?? app;
  }
  /**
   * The press on an idea in the message box. An AI app writes its ticket with what the person has added, and the work
   * starts on the ticket. The page of the run is there from the press on.
   */
  private async startIdea(idea: Idea, d: Draft) {
    const { app, visits } = this;
    if (!app) return;
    const rows = this.branches ?? Promise.resolve(this.selections);
    const page = STARTING + ++this.departed;
    const away = { title: idea.title, visits, notice: 0, page };
    const words = { ...this.outbox.words(page), text: [requestOf(idea), d.text.trim()].filter(Boolean).join('\n\n') };
    this.error = '';
    this.idea = undefined;
    this.useDraft(page);
    this.setOff = this.departing(words, { agent: app.id, project: d.project, title: idea.title }, 'Creating the ticket…');
    this.change.markForCheck();
    try {
      const issue = await this.assist.file(idea, this.writerOf(app).id, d.text.trim());
      this.tickets.saved(issue);
      const setup = { project: d.project, rows: await rows, files: [], agent: app.id, model: d.model, accountId: this.modelAccount(app) };
      const typed = this.landAgain(away);
      const here = visits === this.visits && !document.querySelector('dialog[open]');
      if (!here) this.toasts.report('Created ' + issue.key, issue.title, 'success', { href: '#' + TASK + encodeURIComponent(issue.id), label: 'Open' });
      // What the person has added is in the ticket, and the agent hears it from them as well.
      const text = d.text;
      d.text = '';
      this.save('launch', d);
      await this.startOn(issue.id, setup, { here, attached: true, typed, text });
    } catch (e) {
      this.landAgain(away);
      this.notFiled(idea, e, visits === this.visits);
    }
  }
  /** Says yes to an idea in its list. The person stays there, and the ticket and the run come by themselves. */
  async approveIdea(idea: Idea) {
    const { agent, model = '' } = this.settingsOf(this.lastOwn);
    const app = this.available.find(({ id }) => id === agent) ?? this.app ?? this.available.at(0);
    if (!app || !this.canTrack) return this.takeIdea(idea);
    const { visits } = this;
    const notice = this.toasts.work('Creating the ticket…', idea.title);
    try {
      const issue = await this.assist.file(idea, this.writerOf(app).id);
      this.tickets.saved(issue);
      this.toasts.finish(notice, 'Started ' + issue.key, issue.title, 'success', { href: '#' + TASK + encodeURIComponent(issue.id), label: 'Open' });
      const setup = { project: idea.project, rows: [], files: [], agent: app.id, model: app.id === agent ? model : '', accountId: this.modelAccount(app) };
      await this.startOn(issue.id, setup, { here: false, attached: false, typed: '' });
    } catch (e) {
      this.toasts.dismiss(notice);
      this.notFiled(idea, e, visits === this.visits);
    }
  }
  /** There is no ticket. The idea is back, and the person can say where the ticket goes. */
  private notFiled(idea: Idea, e: unknown, here: boolean) {
    if (!here) return this.toasts.report(`“${idea.title}” did not start`, failure(e), 'warning');
    this.takeIdea(idea);
    if (codeOf(e) === 'NO_PLACE') return this.askForTicket();
    this.report(e, 'home', true);
  }
  removeIdea() {
    this.idea = undefined;
    this.choosing = false;
    this.focus();
  }
  /** Something that a test has noticed beside its task. The agent of the task can do it as well, unless its work is merged. */
  alsoDo(idea: Idea) {
    if (!this.run || this.run.status === 'Merged') return this.takeIdea(idea);
    this.append(`${idea.title}. ${idea.fact}. ${idea.why}`);
  }
  detach() {
    this.draft.ticket = '';
    if (this.draft.project === UNDECIDED) this.draft.project = '';
    this.edited();
    void this.loadBranches();
    this.focus();
  }
  /**
   * Opens the window for a new ticket about what the person has written here: the unsent message, or the first one of
   * a chat.
   */
  newTicket(command?: string) {
    const { run, draft } = this;
    if (run) return this.createTicket('link', command || this.thread?.messages.find((m) => m.role === 'You')?.text);
    if (!['home', 'new'].includes(this.page)) return this.quickTicket();
    const setup = { project: draft.project, picked: this.chosen.has(this.draftID), rows: this.selections };
    const idea = this.aboutIdea;
    if (!idea) return this.createTicket('attach', command ?? draft.text, draft.project, setup);
    const words = [requestOf(idea), draft.text.trim()].filter(Boolean).join('\n\n');
    this.createTicket('attach', words, draft.project, setup, idea);
  }
  /** Opens an empty window from anywhere. The person stays where they are, unless the work starts at once. */
  quickTicket(text = '') {
    const project = this.page === 'project' ? this.id : '';
    this.createTicket('list', text, project, project ? { project, picked: true, rows: [] } : undefined);
  }
  private createTicket(purpose: TicketOrigin['purpose'], text = '', project = '', setup?: TicketOrigin['setup'], idea?: Idea) {
    const list = purpose === 'list';
    const { agent, model = '', mode = 'manual' } = list ? { ...blank(), ...this.settingsOf(this.lastOwn) } : this.draft;
    const worker = this.available.find((a) => a.id === agent) ?? this.app ?? this.available.at(0);
    const recent = this.state?.runs.filter((r) => this.known(r.ticket)).at(-1);
    if (recent) this.tickets.suggest(recent.ticket);
    this.creating = {
      purpose,
      text,
      files: list ? [] : [...this.files],
      apps: this.available.map((a) => ({ id: a.id, label: this.accountLabel(a), accountId: this.modelAccount(a) })),
      preferred: worker?.id ?? '',
      // The app of the message box gets the words that it would have got anyway.
      drafted: !list && !!this.app && !idea,
      written: !!idea,
      idea: idea?.id,
      picture: idea?.picture ? this.assist.pictureOf(idea).catch(() => undefined) : undefined,
      sources: this.state?.projects.find((p) => p.id === (project || this.run?.project))?.sources ?? [],
      setup,
      worker: worker && { agent: worker.id, model: agent === worker.id ? model : '', mode: this.modeName(mode) },
    };
  }
  /** The windows for new tickets. The one in front comes first, so that its labels find its own fields. */
  get ticketWindows() {
    const { creating, sentTickets } = this;
    return this.ticketWindowsOnce([sentTickets.size, creating, ...sentTickets.keys()], () => [
      ...(creating && !sentTickets.has(creating) ? [creating] : []),
      ...sentTickets.keys(),
    ]);
  }
  /**
   * The window has closed. The page says that its ticket is on its way: the page of the run that starts on it, the
   * message that gets it, or else a notice.
   */
  ticketSent(origin: TicketOrigin, { title, start, next }: SentTicket) {
    const { visits, run, draftID: id, draft } = this;
    const own = origin.purpose === 'attach' && id === 'launch';
    const away = {
      ...{ title, visits, notice: 0 },
      ...(origin.purpose === 'link' ? { chat: run } : {}),
      ...(own ? { draft: { id, text: draft.text } } : {}),
    };
    this.creating = next;
    if (start) {
      const page = STARTING + ++this.departed;
      this.sentTickets.set(origin, { ...away, page });
      this.useDraft(page);
      const settings = { agent: start.agent, project: start.project, title };
      this.setOff = this.departing(this.outbox.words(page), settings, 'Creating the ticket…');
    } else if (own) {
      let settle!: (made: boolean) => void;
      const done = new Promise<boolean>((resolve) => (settle = resolve));
      this.making = { id, title, done };
      this.sentTickets.set(origin, { ...away, settle });
    } else this.sentTickets.set(origin, { ...away, notice: this.toasts.work('Creating the ticket…', title) });
    this.change.markForCheck();
  }
  /** There is no ticket, and the window comes back with everything that was in it. */
  ticketRefused(origin: TicketOrigin, reason: string) {
    const away = this.sentTickets.get(origin);
    if (!away) return;
    away.settle?.(false);
    if (away.settle) this.making = undefined;
    if (away.page) this.landAgain(away);
    const busy = this.creating || document.querySelector('dialog[open]');
    if (away.notice && !busy) this.toasts.dismiss(away.notice);
    else if (busy) this.toasts.finish(away.notice, `“${away.title}” was not created`, reason, 'warning');
    this.sentTickets.set(origin, { ...away, notice: 0, refused: true });
    this.reopenTicket();
  }
  /** The page from before is back, unless the person has gone on to another one. */
  private landAgain({ page, visits }: SentAway) {
    const text = this.drafts.get(page!)?.text ?? '';
    this.drafts.delete(page!);
    this.outbox.recall(page!);
    if (visits !== this.visits) return text;
    this.setOff = undefined;
    this.useDraft(this.run?.id ?? (this.tab === 'new' ? TASK + this.id : 'launch'));
    return text;
  }
  /** One window at a time. The next one waits until the one in front is closed. */
  private reopenTicket() {
    if (this.creating || document.querySelector('dialog[open]')) return;
    const [origin] = [...this.sentTickets].find(([, { refused }]) => refused) ?? [];
    if (!origin) return;
    this.creating = origin;
    this.sentTickets.delete(origin);
    this.newTickets()
      .find((window) => window.origin() === origin)
      ?.reopen();
    this.change.markForCheck();
  }
  created({ issue, another, start, files }: CreatedTicket, origin = this.creating) {
    const purpose = origin?.purpose;
    const away = origin && this.sentTickets.get(origin);
    if (origin) this.sentTickets.delete(origin);
    // Another window can be open by now, and its words must not get lost.
    const here = !away || (away.visits === this.visits && !document.querySelector('dialog[open]'));
    // Before a run, whose first message takes them along.
    if (files.length && issue.source === 'jira') void this.tickets.attach(issue, files);
    if (this.page === 'project' && here) this.assign(issue.id, this.id, false);
    if (!another && this.creating === origin) this.creating = undefined;
    // The words of the message, or of a command in a chat, are in the ticket now.
    const { id, text } = away?.draft ?? { id: this.draftID, text: this.draft.text };
    const box = this.drafts.get(id);
    if (!another && box && box.text === text && (purpose === 'attach' || (this.declined && text === this.declined))) {
      box.text = '';
      this.save(id, box);
    }
    this.making = undefined;
    if (origin?.idea) {
      this.beginIdea(origin.idea);
      // GitHub takes no files, so the picture goes to the agent with the message that gets the ticket.
      if (issue.source !== 'jira' && !start && here) {
        const kept = this.attachments.get(id) ?? [];
        kept.push(...files.filter((file) => !kept.some((one) => one.id === file.id)));
        this.attachments.set(id, kept);
      }
    }
    const link = { href: '#' + TASK + encodeURIComponent(issue.id), label: 'Open' };
    if (start) {
      const typed = away?.page ? this.landAgain(away) : '';
      if (!here) this.toasts.report('Created ' + issue.key, issue.title, 'success', link);
      void this.startOn(issue.id, { ...start, files }, { here, attached: purpose === 'attach', typed });
    } else if (!another && purpose === 'link' && away?.chat) void this.linkChat(issue, away.chat, away.notice);
    else if (!another && purpose !== 'list' && here) this.selectIssue(issue);
    else {
      const [title, words, to] = ['Created ' + issue.key, issue.title, another ? undefined : link] as const;
      if (away?.notice) this.toasts.finish(away.notice, title, words, 'success', to);
      else this.toasts.report(title, words, 'success', to);
    }
    away?.settle?.(here);
    this.change.markForCheck();
  }
  /**
   * Starts the work on a new ticket. Its page opens, and the ticket keeps what the person has set up, so a failed start
   * never creates another one. Somebody who has gone on to another page stays there.
   */
  private async startOn(
    ticket: string,
    { project, rows, files, agent, model, accountId }: NonNullable<CreatedTicket['start']> & Pick<CreatedTicket, 'files'>,
    { here, attached, typed, text = '' }: { readonly here: boolean; readonly attached: boolean; readonly typed: string; readonly text?: string },
  ) {
    const id = TASK + ticket;
    const chat = this.drafts.get('launch');
    // The files of the message go along, and so does how the agent of the message box was set up.
    const own = attached ? (this.attachments.get('launch')?.splice(0) ?? []) : [];
    const settings = attached && chat ? { mode: chat.mode, effort: chat.effort, fast: chat.fast, ultra: chat.ultra } : {};
    const draft = Object.assign(this.draftOf(id), settings, { project }, text ? { text } : {});
    if (draft.agent !== agent || draft.model !== model) {
      Object.assign(draft, { agent, model, effort: '', fast: false, ultra: false });
      this.inherited.delete(id);
    }
    this.chosen.add(id);
    this.setups.set(id, { project, rows });
    const all = forMessage([...own, ...files.filter((f) => !own.some((o) => o.id === f.id))]);
    this.attachments.set(id, all.slice(0, MOST_FILES));
    if (here) {
      this.arriving = 'new';
      this.go(TASK + encodeURIComponent(ticket) + '/new');
      this.route();
      // A pending sign-in must not switch the app after the person chose who gets the ticket.
      this.selection++;
      this.pickerTarget = '';
    }
    this.save(id, draft);
    const app = this.available.find((a) => a.id === agent);
    if (!app || this.modelAccount(app) !== accountId) {
      const lost = Error('The selected account is no longer available. Choose an app to start this ticket.');
      this.report(lost, TASK + encodeURIComponent(ticket) + '/new', here);
      return;
    }
    // The branch gets its name from the ticket.
    const started = this.start(draft, this.path, { id, app, ready: this.readTicket(ticket) });
    if (typed) {
      const box = this.draftOf(id);
      box.text = typed;
    }
    await started;
  }
  paste(e: ClipboardEvent) {
    // The desktop has kept the copied files out of the text.
    if (e.defaultPrevented) {
      if (!this.busy) this.pasteFiles();
      return;
    }
    if (this.run || this.draftID !== 'launch') return;
    const value = e.clipboardData?.getData('text/plain').trim() ?? '';
    const names = this.tickets.names(value);
    const known = names.flatMap((name) => this.tickets.at(name) ?? []);
    if (known.length === 1) {
      e.preventDefault();
      this.selectIssue(known[0]);
    } else if (!known.length && names.length === 1) void this.takeNamed(names[0], value);
  }
  /** Finds a ticket that no list has. Until then, and if there is none, its name is a part of the message. */
  private async takeNamed(name: TicketName, pasted: string) {
    const { path } = this;
    const place = await this.tickets.locate(name).catch(() => undefined);
    if (place) await this.readTicket(place.id);
    const issue = this.tickets.known(place?.id ?? '');
    const { draft } = this;
    // A message has its ticket only on the page where the person chose it.
    if (!issue || this.path !== path || this.busy || draft.ticket || !draft.text.includes(pasted)) return;
    if (draft.text.trim() === pasted) draft.text = '';
    this.selectIssue(issue);
    this.change.markForCheck();
  }
  /** The pasted files that are on their way into a message, and whether they got there. */
  private readonly pasting = new Map<string, Promise<boolean>>();
  /** The draft whose pasted files take a while. */
  slowPaste = '';
  /** The desktop hands the files over only while it is still the same event. */
  private pasteFiles() {
    const { draftID: id, files } = this;
    const added = this.addPasted(id, files, takeFiles('context.paste', files));
    this.pasting.set(id, added);
    void added.then(() => {
      if (this.pasting.get(id) === added) this.pasting.delete(id);
    });
  }
  private async addPasted(id: string, files: Attachment[], taken: ReturnType<typeof takeFiles>) {
    const sent = files.map((file) => file.id);
    const timer = window.setTimeout(() => {
      this.slowPaste = id;
      this.change.markForCheck();
    }, 300);
    const before = (await this.pasting.get(id)) ?? true;
    const answer = await taken;
    window.clearTimeout(timer);
    if (this.slowPaste === id) this.slowPaste = '';
    // The person can have changed the list in the meantime.
    const known = files.map((file) => answer.files.find((f) => f.id === file.id) ?? file);
    const fresh = answer.files.filter((file) => !sent.includes(file.id));
    const full = known.length + fresh.length > MOST_FILES;
    const error = full ? TOO_MANY : answer.error;
    if (!full) files.splice(0, files.length, ...known, ...fresh);
    if (this.draftID === id) this.error = error;
    this.change.markForCheck();
    return before && !error;
  }
  /** A picture of the message in full size. */
  viewing?: Viewing;
  viewPicture(file: Attachment) {
    const shown = this.files.filter((f) => f.picture);
    this.viewing = {
      pictures: shown.map((f) => ({ name: f.name, file: this.pictures.of(f.id) })),
      start: shown.indexOf(file),
    };
  }
  /** Whether there are tasks to start with. Until the ticket systems are known, the page counts on one. */
  get canTrack() {
    return !this.tickets.ready() || this.tickets.bindings().length > 0;
  }
  /** The window for files can also open the one for a task, where a message can still get one. */
  get contextLink() {
    if (this.run || this.page === 'task' || this.choosing || !this.tickets.bindings().length) return '';
    if (this.draft.ticket) return 'Change linked task';
    const systems = new Set(this.tickets.bindings().map((b) => systemName(b.provider)));
    return `Link a ${[...systems].join(' or ')} issue`;
  }
  attach(files: readonly Attachment[]) {
    this.files.splice(0, this.files.length, ...files);
    this.focus();
  }
  enter(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!e.repeat) void this.send();
    }
  }
  /** The button of the message box sends or stops. A double click never does both, and it stops once. */
  press({ detail }: MouseEvent) {
    const { stops } = this;
    if (detail > 1 && (stops || this.stopped)) return;
    this.stopped = stops;
    if (stops) this.stop();
    else void this.send();
  }
  private held = false;
  /**
   * `from` is the page where the person sent the message. A run that starts from it opens only there. The words of a
   * `plain` message are no request for a ticket.
   */
  async send(from = this.path, plain = false) {
    if (this.held) return;
    const pasted = this.pasting.get(this.draftID) ?? (this.making?.id === this.draftID ? this.making.done : undefined);
    if (pasted) {
      // The message goes with the files that were pasted right before, and with a ticket that is on its way.
      const id = this.draftID;
      this.held = true;
      const added = await pasted;
      this.held = false;
      if (!added || id !== this.draftID) return;
    }
    const d = this.draft;
    const id = this.draftID;
    const r = this.run;
    if (!this.app || (this.busy && !r)) return;
    if (d.project === UNDECIDED) {
      const picker = document.querySelector<HTMLElement>('[aria-controls="pick-repo"]');
      picker?.focus();
      if (picker?.getAttribute('aria-expanded') === 'false') picker.click();
      return;
    }
    const idea = this.aboutIdea;
    if (!d.ticket && !d.text.trim() && !this.continues && !idea) {
      this.focus();
      return;
    }
    if (this.answering) {
      const question = this.question;
      if (!question || this.files.length) {
        document.querySelector<HTMLElement>('#questions button, #questions input, #app-access button')?.focus();
        return;
      }
      if (await this.underway(id, () => this.answer({ [question.id]: d.text }))) {
        d.text = '';
        this.save(id, d);
        this.focus();
      }
      return;
    }
    if (this.departure) return this.sendAfterStart(d);
    const asked = plain || d.text === this.declined;
    const wanted = r?.ticket || r?.linked || d.ticket || asked || idea ? undefined : ticketCommand(d.text);
    if (wanted !== undefined) {
      // Closing the window leaves a way to send these words as they are.
      if (!r && this.canTrack) this.askForTicket();
      this.newTicket(wanted);
      this.declined = d.text;
      // The question has just used up the check that this press asks for.
      this.change.markForCheck();
      return;
    }
    if (!r && !d.ticket && !this.choosing && this.canTrack) {
      if (idea) await this.startIdea(idea, d);
      else this.askForTicket();
      return;
    }
    if (r) await this.sendTo(r, d);
    else await this.start(d, from);
  }
  /** The message box is empty again as soon as its message is sent. What the person writes next is a draft of its own. */
  private emptied(id: string, d: Draft, rest: Partial<Draft> = {}) {
    const box = { ...d, text: '', ...rest };
    const files: Attachment[] = [];
    // Words that came right before the press, as from dictation, have not been drawn yet. The box forgets only what it
    // has seen.
    if (id === this.draftID && !this.owner.destroyed) this.change.detectChanges();
    this.drafts.set(id, box);
    this.attachments.set(id, files);
    if (id === this.draftID) [this.draft, this.files] = [box, files];
    this.declined = '';
    this.change.markForCheck();
    return box;
  }
  /** Sends a message to a run. */
  private async sendTo(run: Run, d: Draft) {
    const { id } = run;
    const { files, queues } = this;
    const text = this.continues ? 'Continue' : d.text;
    this.stored(id);
    const words = this.outbox.add(id, text, { typed: d.text, files, queued: queues });
    this.emptied(id, d);
    await this.say(run, words, async ({ revision }) => {
      if (this.failedWrites.has(id)) throw Error('Draft not saved. Review your changes before sending.');
      const saved = await request<Run>('run.send', {
        ...{ id, revision, draftID: id, draftRevision: this.versionOf(id), text, files: files.map((f) => f.id), queue: queues },
        // The core has its own record of these.
        ...{ agent: run.agent, project: d.project, projectRevision: 0, ticket: d.ticket, checkouts: [] },
        ...{ mode: d.mode, model: run.model, effort: d.effort, fast: !!d.fast, ultra: !!d.ultra },
      });
      // The draft has gone with its message.
      this.versions.set(id, 0);
      // What the person has asked for as well is no idea any more.
      for (const idea of this.assist.besideOf(run)) if (text.includes(idea.title)) this.beginIdea(idea.id);
      return saved;
    });
  }
  /** Somebody works on an idea now, so it leaves the lists. */
  private beginIdea(id: string) {
    if (this.idea?.id === id) this.idea = undefined;
    void this.assist.actOnIdea('begin', id).catch(() => undefined);
  }
  /** What did not go out is unsent again, in front of what the person has written since. */
  private giveBack(id: string, back: readonly Outgoing[], rest: Partial<Draft> = {}) {
    const [texts, files] = [back.map(({ typed }) => typed), back.flatMap((words) => words.files)];
    if (!texts.join('').trim() && !files.length && !Object.keys(rest).length) return;
    const box = this.draftOf(id);
    Object.assign(box, rest, { text: [...texts, box.text].filter((text) => text.trim()).join('\n') });
    const kept = this.attachments.get(id);
    if (kept) kept.unshift(...files);
    else this.attachments.set(id, files);
    this.save(id, box);
    this.change.markForCheck();
  }

  /** The run that starts on this page, before the core has it. */
  get departure() {
    return (this.page === 'task' && this.tab === 'new' && this.departures.get(TASK + this.id)) || this.setOff;
  }
  /** The run that starts on the page of its task. */
  get taskDeparture() {
    return this.page === 'task' && this.departure !== this.setOff ? this.departure : undefined;
  }
  private depart(id: string, departure: Departure | undefined) {
    if (id.startsWith(TASK) && departure) this.departures.set(id, departure);
    else if (id.startsWith(TASK)) this.departures.delete(id);
    else this.setOff = departure;
    this.change.markForCheck();
  }
  /** What the page of a run shows from the press on, with the words of its first message. */
  private departing(words: Outgoing, settings: Partial<Run>, phase: string, issue?: Issue, about = ''): Departure {
    const title = issue ? issue.key + ' · ' + issue.title : settings.title || words.text.trim().slice(0, 90);
    const run = {
      ...{ id: '', linked: '', branch: '', base: '', repository: '', revision: 0, messages: 1 },
      ...{ ticket: '', project: '', agent: '', mode: '', model: '', effort: '' },
      ...settings,
      title,
      status: 'Running',
      updated: words.time,
    } as Run;
    const context = issue && title + '\n' + about;
    return { run, thread: { run, messages: [{ ...messageOf(words), context }], questions: null }, phase };
  }
  private stopDeparture(departure: Departure) {
    const stopped = { ...departure, stopped: true, phase: 'Stopping…' };
    if (this.setOff === departure) this.setOff = stopped;
    for (const [id, other] of this.departures) if (other === departure) this.departures.set(id, stopped);
  }
  /** The next message waits until the run is there. */
  private sendAfterStart(d: Draft) {
    if (!d.text.trim()) return;
    this.outbox.add(this.draftID, d.text, { typed: d.text, files: this.files, queued: true });
    this.emptied(this.draftID, d);
  }

  /**
   * Starts a run. Its page is there at once, while the core checks the account and the ticket and prepares the folders.
   * The person can go on to another page. A refusal brings the message back with everything that they chose for it.
   */
  private async start(
    d: Draft,
    from: string,
    { id = this.draftID, app: agent = this.app, ready }: { id?: string; app?: Agent; ready?: Promise<unknown> } = {},
  ) {
    const { choosing, visits } = this;
    if (!agent || this.outbox.of(id).length) return;
    const setup = this.setups.get(id);
    const files = this.attachments.get(id) ?? [];
    const effort = d.effort || this.lastEffort(agent, d.model);
    const rows = id === this.draftID ? (this.branches ?? Promise.resolve(this.selections)) : this.rowsOf(id, d);
    this.stored(id);
    const idea = id === 'launch' && !d.ticket ? this.idea : undefined;
    const said = idea ? [requestOf(idea), d.text.trim()].filter(Boolean).join('\n\n') : d.text;
    const words = this.outbox.add(id, said, { typed: d.text, files });
    const settings = { agent: agent.id, project: d.project, mode: d.mode, model: d.model, effort, ticket: d.ticket, title: idea?.title };
    const show = () => {
      const issue = this.known(d.ticket);
      const about = this.tickets.detail(d.ticket)?.description;
      if (visits !== this.visits && !id.startsWith(TASK)) return;
      this.depart(id, this.departing(words, settings, `Starting ${agentName(agent.id)}…`, issue, about));
    };
    show();
    this.error = '';
    this.choosing = false;
    if (idea) this.idea = undefined;
    this.emptied(id, d, id === 'launch' ? { ticket: '' } : {});
    try {
      const run = await this.inOrder.run(id, async () => {
        await ready;
        if (ready) show();
        const command = await this.commandOf(d, agent.id, effort, await rows);
        // A new ticket starts only in all of its repositories.
        if (ready && this.error) throw Error(this.error);
        if (this.failedWrites.has(id)) throw Error('Draft not saved. Review your changes before sending.');
        const about = idea ? { idea: idea.id } : {};
        const input = { ...command, ...about, draftID: id, draftRevision: this.versionOf(id), files: files.map((f) => f.id) };
        const saved = await request<Run>('run.start', input).catch(async (e) => {
          if (codeOf(e) !== 'STALE') throw e;
          await this.assist.read().catch(() => undefined);
          if (idea && !this.assist.ideas().some((one) => one.id === idea.id))
            throw Error('Somebody works on this idea already, or it is no longer true. Remove it to send your own words.');
          // Someone committed to a base branch or took the name of the new one. The next press uses what is there now.
          await this.reload();
          if (id === this.draftID) void this.loadBranches();
          throw Error('The project or its repositories changed. Check where this run works, then send it again.');
        });
        this.versions.set(id, 0);
        // What the person has written meanwhile goes to the run, and no draft of this one stays behind.
        if (id !== 'launch' || visits === this.visits) this.unsaved(id);
        return saved;
      });
      await this.arrive(run, id, from, d, visits);
    } catch (e) {
      this.depart(id, undefined);
      const { text: _text, revision: _version, ...rest } = d;
      this.giveBack(id, this.outbox.recall(id), rest);
      if (idea) this.idea ??= idea;
      if (setup) this.setups.set(id, setup);
      const here = id === this.draftID;
      if (here) [this.choosing, this.draft] = [choosing, this.draftOf(id)];
      if (here && !this.branches && !this.selections.length) void this.loadBranches();
      this.report(e, id === 'launch' ? 'new' : TASK + encodeURIComponent(d.ticket) + '/new', here);
      if (here) this.focus();
    }
  }
  /** What the core needs to know about a new run. */
  private async commandOf(d: Draft, id: string, effort: string, rows: readonly Selection[]) {
    const { ticket, project, mode } = d;
    const worker = () => this.available.find((a) => a.id === id);
    // A list of models gets old while the app is open. Only a new one tells whether the choice still holds.
    const old = () => (d.model || effort) && modelAge(worker()!) >= MODEL_TTL_MS;
    if (worker() && old()) await this.refreshModels(id);
    const agent = worker();
    if (!agent) throw Error('This app is no longer connected. Choose another one.');
    if (old()) throw Error('The model list expired. Open the model picker to refresh your selection.');
    const chosen = rows.filter((row) => row.included);
    const place = this.state?.projects.find((p) => p.id === project);
    if (project && (!chosen.length || !place)) throw Error('Check the repository and selected branch.');
    let model = this.offeredModel(agent, d.model);
    let modes = { fast: !!d.fast, ultra: !!d.ultra };
    if ((model && !agent.models?.includes(model)) || (effort && !this.effortsOf(agent, model).includes(effort))) {
      if (!this.inherited.has(d.ticket ? TASK + d.ticket : 'launch'))
        throw Error('This app no longer offers the selected model or effort. Review your selection.');
      // An earlier run used what the app has replaced since. The new one starts with the default of the app.
      [model, effort, modes] = ['', '', { fast: false, ultra: false }];
    }
    const used = model || agent.defaultModel || '';
    const issue = this.known(ticket);
    const worktrees = chosen.filter((row) => !row.direct).map((row) => row.repo);
    return {
      id: '',
      revision: 0,
      agent: id,
      mode,
      model,
      effort,
      fast: modes.fast && !!agent.fastModels?.includes(used),
      ultra: modes.ultra && !!agent.ultraModels?.includes(used),
      project,
      projectRevision: place?.revision ?? 0,
      ticket,
      text: d.text,
      checkouts: chosen.map(({ id, base, direct, repo }) => ({ id, base, direct, head: repo.heads[base] ?? '' })),
      branch: issue && worktrees.length ? workBranch(issue, worktrees) : '',
    };
  }
  /** The run is there. Its own page takes the place of the one that has shown it so far. */
  private async arrive(run: Run, id: string, from: string, d: Draft, visits: number) {
    const box = this.draftOf(id);
    if (run.ticket) void this.tickets.begin(run.ticket);
    this.chosen.delete(id);
    this.setups.delete(id);
    // The next chat begins with the settings of this one, wherever the person is by now.
    const { project, mode, model, effort, fast, ultra } = d;
    const settings = { agent: run.agent || d.agent, mode, model, effort, fast, ultra };
    const chat = this.drafts.get('launch');
    // What the person has written meanwhile is for the run.
    const [next, text] = [this.outbox.of(id).filter(({ queued }) => queued), box.text];
    const here = id.startsWith(TASK) ? id === this.draftID : visits === this.visits;
    if (id !== 'launch') this.drafts.delete(id);
    else if (here) Object.assign(box, { ...blank(), project, ...settings });
    if (id === 'launch') this.inherited.add(id);
    else if (chat && !chat.text && this.inherited.has('launch')) Object.assign(chat, settings);
    await this.reload();
    const started = this.toldOf(run.id) ?? run;
    const read = await request<Thread>('run.items', { id: run.id }).catch(() => undefined);
    if (read) this.keepThread(read);
    const mine = text.trim() && (here || id !== 'launch') ? this.draftOf(run.id) : undefined;
    if (mine) mine.text = text;
    const stopped = (id.startsWith(TASK) ? this.departures.get(id) : this.setOff)?.stopped;
    // The person can have gone on to something else, or have a window open.
    if (here && from === this.path && !document.querySelector('dialog[open]')) {
      this.arriving = run.id;
      this.go(runPath(started));
      this.route();
    } else if (here) this.useDraft(id);
    this.depart(id, undefined);
    for (const words of this.outbox.of(id)) this.outbox.drop(words);
    if (stopped)
      await this.attempt(async () => {
        await request('run.stop', { id: run.id, revision: started.revision });
        await this.poll();
      });
    for (const { text, files } of next) {
      const ask = ({ id, revision }: Run) =>
        request<Run>('run.send', { id, revision, text, files: files.map((f) => f.id), queue: !stopped });
      void this.say(started, this.outbox.add(run.id, text, { typed: text, files, queued: true }), ask);
    }
    // The core takes no other message while it has a draft, so the unsent words come after them.
    if (mine) this.save(run.id, mine);
  }
  /** The message box shows that its own answer is on its way. Other work only keeps it from sending. */
  private async underway<T>(id: string, work: () => Promise<T>) {
    this.outgoing = id;
    const timer = window.setTimeout(() => {
      this.slow = true;
      this.change.markForCheck();
    }, 300);
    try {
      return await work();
    } finally {
      window.clearTimeout(timer);
      this.outgoing = '';
      this.slow = false;
      this.change.markForCheck();
    }
  }
  get sending() {
    return this.slow && this.outgoing === this.draftID;
  }
  /** Something else works, such as new settings or a message from another conversation. */
  get occupied() {
    return this.busy && this.outgoing !== this.draftID;
  }
  /** Sends what the agent has offered, or lets it go on. The text in the message box stays. */
  goOnWith(label = 'Continue') {
    const { run } = this;
    if (!run || this.isAnswered(run) || !this.canWork()) return;
    const ask = ({ revision }: Run) => request<Run>('run.next', { id: run.id, revision, label });
    void this.say(run, this.outbox.add(run.id, label), ask);
  }
  /** An agent works on what it was told last. A second press of the same button says nothing new. */
  private isAnswered(run: Run) {
    return this.outbox.of(run.id).some(({ queued }) => !queued);
  }
  /**
   * The words stand in the conversation at once. The core takes them after everything that was sent to this run before,
   * and it still checks the account and the ticket first. What it refuses is in the message box again, with everything
   * that was sent after it.
   */
  private async say(run: Run, words: Outgoing, ask: (now: Run) => Promise<Run | undefined>) {
    const { id } = run;
    let back: readonly Outgoing[] = [];
    this.error = '';
    this.showSent();
    if (id === this.run?.id) this.toEnd();
    try {
      await this.inOrder.run(id, async () => {
        if (!this.outbox.has(words)) return;
        try {
          const saved = await ask(this.toldOf(id) ?? run);
          this.outbox.taken(words, saved);
          const before = this.toldOf(id);
          if (before && saved?.revision) this.replaceRun({ ...before, waits: undefined, ...saved });
        } catch (e) {
          back = this.outbox.recall(id);
          throw e;
        }
      });
    } catch (e) {
      this.giveBack(id, back);
      this.report(e, runPath(run), id === this.run?.id);
    }
    await this.poll();
    if (id === this.run?.id) this.toEnd();
  }
  /** Says why something was not sent: above the message box, or in a notice once the person is on another page. */
  private report(e: unknown, path: string, here: boolean) {
    const [message, code] = [e instanceof Error ? e.message : 'Unavailable. Try again.', codeOf(e)];
    if (code === 'CANCELLED') return;
    if (here) {
      this.error = message;
      this.refused = { text: message, code };
    } else this.toasts.report('Not sent', message, 'warning', { href: '#' + path, label: 'Open' });
    this.change.markForCheck();
  }
  /** Another connected app for a run whose own one has used up its plan. */
  get substitute() {
    const { run } = this;
    if (run?.status !== 'Failed' || run.next) return undefined;
    return this.substituteOnce([this.apps, run], () => {
      const app = this.available.find((a) => a.id !== run.agent);
      return app && { id: app.id, name: agentName(app.id) };
    });
  }
  /** The next message goes to that app. It reads the conversation first, so the person sends it. */
  useInstead(agent: string) {
    this.handOver(agent);
    this.focus();
  }
  /** Pushing is a request to the agent like any other, and the person sends it. */
  /** What a release has made worse gets a chat of its own. An unsent one gives way when the person agrees. */
  repairRelease(request: string, replace = false) {
    const project = this.id;
    const draft = this.draftOf('launch');
    if (!replace && !draft.text.includes(request) && (draft.text.trim() || draft.ticket || this.attachments.get('launch')?.length)) {
      this.open('New chat');
      this.repair = request;
      return;
    }
    this.close();
    // An idea that nobody has started stays in its lists.
    this.idea = undefined;
    this.attachments.delete('launch');
    this.setups.delete('launch');
    this.go('new');
    Object.assign(draft, { project, ticket: '', text: request, mode: 'assist' });
    this.chosen.add('launch');
    this.save('launch', draft);
    void this.loadBranches();
    this.focus();
  }
  askPush(branches: readonly string[]) {
    this.append(`Push ${new Intl.ListFormat('en').format(branches)} to GitHub.`);
  }
  /** The next work that waits for a test or a review, for somebody who has just finished with this one. */
  get following() {
    const { run } = this;
    const runs = this.state?.runs;
    return this.followingOnce([runs, run?.id, this.tickets.issues(), this.tickets.seen()], () => {
      const task = run?.ticket || run?.id;
      const next = workOf(runs ?? [], this.lastRun).find(({ id, run: other }) => {
        const issue = this.known(other.ticket);
        if (id === task || !unmerged(other) || stuck(other)) return false;
        return inWork(stageOf(other, issue));
      })?.run;
      return next && { path: runPath(next), name: this.nameOf(next) };
    });
  }
  /** Nothing is lost, and the next message goes on from there. A message on its way arrives first. */
  stop() {
    const { run, departure } = this;
    if (departure) return this.stopDeparture(departure);
    if (!run) return;
    void this.attempt(() =>
      this.inOrder.run(run.id, async () => {
        const now = this.toldOf(run.id) ?? run;
        if (now.test?.state === 'running') await this.reviews.stopTest(now);
        else await request('run.stop', { id: now.id, revision: now.revision });
        await this.poll();
      }),
    );
  }
  /**
   * Whether the agent of this conversation can work now. Otherwise the keyboard goes to what its AI app lacks. The
   * message box knows nothing about it when the next message goes to another agent, so the core answers then.
   */
  readonly canWork = () => {
    if (this.app || this.run?.agent !== this.draft.agent) return true;
    document.querySelector<HTMLElement>('#app-needed :is(a, button), #prompt')?.focus();
    return false;
  };
  readonly refresh = () => this.poll();
  /** Answers belong to the questions on screen, so the core refuses them once the run has moved on. */
  async answer(answers: Record<string, string>) {
    const run = this.thread?.run;
    if (!run || this.busy) return false;
    let sent = false;
    this.busy = true;
    await this.attempt(async () => {
      await request('run.answer', { id: run.id, revision: run.revision, answers });
      sent = true;
      await this.poll();
      this.toEnd();
    });
    this.busy = false;
    this.change.markForCheck();
    return sent;
  }
  get questions() {
    return (this.run?.status === 'Needs you' && this.thread?.questions) || [];
  }
  /** What waits for the person in GRAI. A question of the agent comes first. */
  get approval() {
    return (this.run?.status === 'Needs you' && !this.questions.length && this.thread?.request) || undefined;
  }
  /** The question that the message box can answer. A decision, apps or several questions need their own card. */
  get question() {
    const [question, ...more] = this.answering ? this.questions : [];
    return question && !more.length && !question.id.startsWith('consent-') && !question.apps ? question : undefined;
  }
  /**
   * The agent waits for an answer. It has finished when GateRook asks what to do about an expired request, so any
   * other text goes on with the conversation.
   */
  private get answering() {
    return this.run?.status === 'Needs you' && !this.queues && !this.questions[0]?.id.startsWith('again-');
  }
  /** A message waits for the agent, which works or waits for a decision in GRAI. */
  get queues() {
    const { status, waits } = this.run ?? {};
    return !!this.departure || status === 'Running' || (status === 'Needs you' && !!waits?.request && !waits.question);
  }
  /**
   * The agent has stopped, so a message without text tells it to go on. While it works or asks something, an empty
   * message box sends nothing.
   */
  get continues() {
    return this.rests && !this.draft.text.trim();
  }
  /** The agent does nothing now, so a message that waited for the end of a turn waits for the person. */
  get rests() {
    return !!this.run && !active(this.run);
  }
  /** The agent works and there is no text to send, so the button of the message box stops the agent. */
  get stops() {
    if (this.departure) return !this.departure.stopped && !this.draft.text.trim();
    return this.run?.status === 'Running' && !this.draft.text.trim() && this.outgoing !== this.draftID;
  }
  /** Words to send have taken the place of Stop in the message box, so it stands beside the working agent. */
  get overtaken() {
    return !!this.draft.text.trim() && this.outgoing !== this.draftID;
  }
  /** The conversation has a main button of its own, so Send is not another one. */
  get leads() {
    const [question, ...more] = this.questions;
    const decides = more.length > 0 || !!question?.multiple || !!question?.apps || !!question?.id.startsWith('consent-');
    const ended = ['Stopped', 'Failed', 'Interrupted'].includes(this.run?.status ?? '');
    return !!this.approval || decides || ended || this.goesOn;
  }
  /** The work of the run on screen has a next step here. */
  private get goesOn() {
    if (!this.run || !this.reviewable) return false;
    const test = testOf(this.run, this.thread, this.reviews) ?? undefined;
    if (test?.state === 'failed') return true;
    const next = nextStep(this.run, this.reviews);
    const { first, settled } = fitting(this.run, next, test, this.reviews);
    if (first || settled) return true;
    return (next.stage === 'merged' || (next.stage === 'none' && !this.changed)) && !!this.closing;
  }
  /** The agent tests the finished work, or repairs what the test has found. */
  get testing() {
    const { test } = this.run ?? {};
    return test?.state === 'running' || !!test?.fixing;
  }
  /** What the ticket of the run on screen asks for. */
  get criteria() {
    return this.page === 'task' ? this.taskPage()?.brief().criteria : undefined;
  }
  /** What the ticket of the run on screen says once it is closed. */
  get closedTicket() {
    return this.page === 'task' ? this.taskPage()?.closedTicket() : undefined;
  }
  /** The next status that the work of the run on screen suggests for its ticket. */
  get moving() {
    return this.page === 'task' ? this.taskPage()?.moving() : undefined;
  }
  /** What finishes the ticket of the run on screen. */
  get closing() {
    return this.page === 'task' ? this.taskPage()?.closing() : undefined;
  }
  /** The release that takes the merged work of the run on screen to Production. */
  get releaseOfRun() {
    const release = this.assist.releaseOf(this.run);
    return this.releaseOnce([release], () => release && { name: releaseName(release), path: releasePath(release) });
  }
  private readonly releaseOnce = remembered<{ name: string; path: string } | undefined>();
  /** The page has a message box in sight. An error shows above it instead of moving the page. */
  get composing() {
    return !this.covered && this.messaging;
  }
  private get messaging() {
    return ['home', 'new'].includes(this.page) || (this.page === 'chat' && !!this.run) || (this.page === 'task' && this.tab !== 'issue');
  }
  /** The first message of a run on a ticket. */
  get starting() {
    return !this.run && !this.departure && (!!this.draft.ticket || !!this.aboutIdea);
  }
  /** The chat on screen, also before the core has it. */
  get talk() {
    return this.setOff?.run ?? (this.page === 'chat' ? this.run : undefined);
  }
  /** The run on screen waits for its ticket, which has no key yet. */
  get creatingTicket() {
    return this.draftID.startsWith(STARTING);
  }
  /** The title and the key of a run on a ticket stand apart, as in the heading of its page. */
  titleOf(run: Run) {
    return run.ticket ? splitTitle(run.title).title : run.title;
  }
  keyOf(run: Run) {
    return splitTitle(run.title).key;
  }
  projectOf(run: Run) {
    return this.state?.projects.find((p) => p.id === run.project)?.name || 'No project';
  }
  /** What waits for the end of the turn. A message that goes out now has left the queue. */
  queuedOf(run: Run) {
    const sent = this.outbox.of(run.id).filter(({ queued }) => !queued).map(({ text }) => text);
    return run.queued?.filter(({ text }) => !sent.includes(text)) ?? [];
  }
  /** The conversation on screen, with the words that are on their way to its agent. */
  get shown() {
    const { thread } = this;
    return this.shownOnce([this.outbox.all(), thread], () => thread && this.outbox.shown(thread));
  }
  /** What waits for the end of the turn, also when the core does not know about it yet. */
  get waitingWords() {
    const id = this.run?.id ?? this.draftID;
    return this.outbox.of(id).filter(({ queued, taken }) => queued && !(taken && (this.run?.revision ?? 0) >= taken));
  }
  protected readonly namesOf = (files: readonly Attachment[]) => files.map(({ name }) => name);
  get sendLabel() {
    if (this.queues) return 'Queue message';
    if (this.answering) return this.question ? 'Send answer' : 'Go to the question';
    if (this.run) return this.continues ? 'Continue' : 'Send message';
    if (this.draft.project === UNDECIDED) return 'Choose project';
    if (this.aboutIdea && this.canTrack && !this.choosing) return 'Create ticket and start';
    if (this.draft.ticket || this.aboutIdea) return 'Start agent';
    return this.canTrack && !this.choosing ? 'Choose how to start' : 'Send message';
  }
  get sendHint() {
    if (this.draft.project === UNDECIDED) return 'Choose a project before starting the agent.';
    if (this.aboutIdea && this.canTrack && !this.choosing) return 'Enter creates the ticket and starts the agent. Additional instructions are optional.';
    if (this.starting) return 'Enter starts the agent with this task. Additional instructions are optional.';
    if (this.choosing) return 'Enter continues without a ticket. Escape returns to your draft.';
    return this.canTrack
      ? 'Enter shows ticket options. Shift+Enter adds a new line.'
      : 'Enter sends. Shift+Enter adds a new line.';
  }
  /** The app that gets the next message has not seen the conversation yet. */
  private get joins() {
    const agents = this.thread?.messages.filter(({ role }) => role !== 'You' && role !== 'Status') ?? [];
    return !!agents.length && agents.at(-1)!.role !== this.draft.agent;
  }
  get placeholder() {
    if (this.departure) return `Message ${agentName(this.departure.run.agent)}…`;
    // An answer goes to the agent that asked, any other message to the one that is next.
    if (this.run) {
      const name = agentName(this.question ? this.run.agent : this.draft.agent);
      if (!this.question && this.joins)
        return `Message ${name}. It reads this conversation first${this.attachedBefore ? ', without its files' : ''}…`;
      return `Message ${name}${this.continues ? ' or press Enter to continue' : ''}…`;
    }
    if (this.starting) return 'Add instructions (optional) or start with the task as written…';
    return this.canTrack
      ? 'Ask a question, describe a task, or paste an issue link…'
      : 'Ask a question or describe a task…';
  }
  /** Fills the message box with a prompt that names the project of the draft. */
  suggest(index: number) {
    const [row] = this.selectedRows;
    const repo = row?.name || this.selected?.name;
    const work = row?.repo.plain ? repo : `${row?.base || 'the current branch'} in ${repo}`;
    this.append(
      [
        `Explain how ${repo} is structured. Where should I start reading?`,
        `Review ${work} for regressions and missing tests.`,
        `Which paths in ${repo} have the biggest gaps in test coverage?`,
      ][index],
    );
  }
  suggestInstructions(index: number) {
    const repo = this.repositories[index];
    if (!repo) return;
    this.append(
      `Draft shared instructions for workspace root ${index} (repository label ${JSON.stringify(repo.name)}). ` +
        'Inspect the repository and write a short guide covering verified setup, build and test commands, ' +
        'and important conventions. Use the existing guide or create AGENTS.md. Preserve existing guidance ' +
        'and leave out secrets and personal preferences.',
    );
  }
  continueWith(action: string) {
    this.append(action + ' based on our discussion.');
  }
  show(step: ReviewStep) {
    this.dialogs()?.open(step);
  }
  /** The window with the branches has closed. The main button shows that the agent is asked. */
  mergeInto(targets: Readonly<Record<string, string>>) {
    void this.nextSteps()?.merge(targets);
  }
  get changed() {
    return this.reviews.repos(this.run).length > 0;
  }
  /** The agent has finished, and its work can go on. A run on a ticket can be checked without changes too. */
  get reviewable() {
    const { run, reviews } = this;
    return (
      !!run && finished(run) && (this.changed || reviews.unread(run).length > 0 || (!!run.ticket && reviews.ready(run)))
    );
  }
  /** What a review is about: the task and the exact revisions. */
  private get subject() {
    const name = this.page === 'task' ? this.taskKey || 'this task' : 'this chat';
    const revisions = revisionsOf(this.reviews.repos(this.run));
    return revisions ? `${name} (${revisions})` : name;
  }
  askReview() {
    this.append(
      `Review ${this.subject} against the acceptance criteria. Start with the highest-risk change, ` +
        'cite files and lines, and flag missing tests. Keep the review read-only.',
    );
  }
  /** The text of a new pull request: the task and the last answer of the agent. */
  readonly pullBody = () => {
    const answers = (this.thread?.messages ?? []).filter((m) => !['You', 'Status'].includes(m.role) && m.text);
    const last = answers.at(-1)?.text;
    return [this.page === 'task' ? this.taskKey : '', last].filter(Boolean).join('\n\n').slice(0, 32000);
  };
  showChanges() {
    this.showDetails(true);
    afterNextRender(() => document.getElementById('studio-changes')?.scrollIntoView?.({ block: 'start' }), {
      injector: this.injector,
    });
  }
  /** The details of a chat are few. They come into sight once its agent has sent off subagents. */
  private showSubagents() {
    if (this.thread?.subagents?.length && !this.panelAsked && wide()) this.panel = true;
  }
  /** How many subagents work out of sight. */
  get hiddenSubagents() {
    if (!this.run || !active(this.run) || (this.panel && !this.covers)) return 0;
    return this.thread?.subagents?.filter((a) => a.state === 'working').length ?? 0;
  }
  /** Details, the browser and the window of an app share one place beside the conversation. */
  showDetails(open: boolean) {
    this.panel = open;
    this.panelAsked = true;
    if (this.run) this.uncover(this.run.id);
    afterNextRender(
      () =>
        document
          .querySelector<HTMLElement>(open ? '#details [aria-label="Close details"]' : '#details-toggle')
          ?.focus(),
      { injector: this.injector },
    );
    this.change.markForCheck();
  }
  /** Every run keeps its own browser open or closed. */
  get browser() {
    return !!this.run && this.browsing.has(this.run.id);
  }
  /** The window of the app that the agent uses is open beside the conversation. It closes with its last window. */
  get appBeside() {
    return !!this.run && !this.browser && this.computer.beside(this.run.id);
  }
  /** Something else lies where Details would be. */
  get covers() {
    return this.browser || this.appBeside;
  }
  private uncover(run: string) {
    this.browsing.delete(run);
    this.computer.place(run, false);
  }
  showApp(open: boolean) {
    if (!this.run) return;
    this.uncover(this.run.id);
    this.computer.place(this.run.id, open);
    const next = open ? '#web-pane' : '#app-window [aria-label="Show beside the chat"]';
    afterNextRender(() => document.querySelector<HTMLElement>(next)?.focus(), { injector: this.injector });
    this.change.markForCheck();
  }
  /** Closing the browser brings back what was open before it. */
  showBrowser(open: boolean) {
    if (!this.run) return;
    this.browserAsked = open;
    this.uncover(this.run.id);
    if (open) this.browsing.add(this.run.id);
    afterNextRender(() => document.getElementById(open ? 'web-pane' : 'browser-toggle')?.focus(), {
      injector: this.injector,
    });
    this.change.markForCheck();
  }
  browserOff() {
    if (this.run) this.browsing.delete(this.run.id);
    this.change.detectChanges();
    if (!this.browserAsked) return;
    document.getElementById('browser-toggle')?.focus();
    this.open('Task browsers are off');
  }
  briefOf(text = '') {
    return briefOf(text);
  }
}
