import { ChangeDetectionStrategy, Component, DestroyRef, ViewContainerRef, computed, effect, inject, linkedSignal, signal, untracked, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { CreatedIssue, DevelopmentAgent, Issue, Run, TrackerConnection } from '../../core/api/development.api';
import { ApprovalsStore } from '../../core/stores/approvals.store';
import { ConnectionsStore } from '../../core/stores/connections.store';
import { DevelopmentStore } from '../../core/stores/development.store';
import { EndpointsStore } from '../../core/stores/endpoints.store';
import { KnownIssues } from '../../core/stores/known-issues.store';
import { TimeService } from '../../core/time/time.service';
import { GwAgentLogo } from '../../kit/elements/shared/agent-logo';
import { GwClientMark } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { GwSearchClearButton } from '../../kit/search';
import { GwTabs } from '../../kit/tabs';
import { agentName } from '../agents/agents.data';
import { AttachmentDraft, GwDraftAttachments, taskFileHint } from '../task/draft-attachments';
import { TaskDraftStore } from '../task/task-draft.store';
import { StartChoice, atWork, awaitsReview, byUrgency, inProgress, openingRun, runsOfIssue, startChoices, waitsForYou } from '../task/task.data';
import { EventStream } from '../../core/events/event-stream';
import { RunCard, planLine, runCard, runMoment } from '../tasks/agents-at-work';
import { inTaskList, issueFieldsFromPrompt, issueKind } from '../tasks/issues.data';
import { problem, trackerChoices } from '../tasks/trackers.data';
import { OverviewIssues } from './overview-issues';
import { connectionBadges } from './overview-view';

export type TabId = 'you' | 'todo' | 'work' | 'done';

/** A task as a row of Overview: an issue, with the run it shows if an agent ever started on it. */
export interface TaskRow {
  readonly id: string;
  readonly key: string;
  readonly title: string;
  /** Its task page, on the run the row shows when the page would open with another. */
  readonly link: { readonly connection: string; readonly key: string; readonly run?: string };
  readonly run: RunCard | null;
  /** Whether the row shows its run's state. A done task's finished work waits for no review, so its row doesn't. */
  readonly showsState: boolean;
  /** What an issue without a run is: its project, type and priority. */
  readonly caption: string;
}

/** Rows a list shows at once, so the page keeps its height however many tasks there are. */
export const PAGE = 5;
const CONNECTION_PREVIEW_SIZE = 3;
/** The project or repository the box last filed an issue in. */
export const DESTINATION_STORAGE_KEY = 'gw-overview-destination';

const taskId = (connectionId: string, key: string) => `${connectionId} ${key}`;
const ended = (run: Run) => run.endedAt ?? run.updatedAt;

/**
 * Every task in one list by whose turn it is, with the run its page opens with. While its ticket isn't done, finished
 * work that waits for a review isn't shown, since its ticket keeps track of the review: the task shows another of its
 * runs that still works, or no list has it.
 */
export function taskLists(
  runs: readonly Run[],
  issues: readonly Issue[],
  agents: readonly DevelopmentAgent[] | null,
): Readonly<Record<TabId, readonly TaskRow[]>> {
  const lists: Record<TabId, TaskRow[]> = { you: [], todo: [], work: [], done: [] };
  const byIssue = new Map(issues.map(i => [taskId(i.connectionId, i.key), i]));
  const shown = new Map<string, { readonly run: Run; readonly opening: Run }>();
  const inReview = new Set<string>();
  for (const r of runs) {
    const id = taskId(r.connectionId, r.key);
    if (shown.has(id) || inReview.has(id)) continue;
    const all = runsOfIssue(runs, r.connectionId, r.key);
    const opening = openingRun(all);
    if (!opening) continue;
    if (byIssue.get(id)?.statusCategory === 'done' || !awaitsReview(opening)) {
      shown.set(id, { run: opening, opening });
      continue;
    }
    // The run its page opens with finished and waits for a review. Another of its runs may still work.
    const other = openingRun(all.filter((x) => !awaitsReview(x)));
    if (other && atWork(other)) shown.set(id, { run: other, opening });
    else inReview.add(id);
  }
  for (const { run, opening } of [...shown.values()].sort((a, b) => byUrgency(a.run, b.run))) {
    const issue = byIssue.get(taskId(run.connectionId, run.key));
    const done = issue?.statusCategory === 'done';
    const tab = done ? 'done' : waitsForYou(run) ? 'you' : inProgress(run) ? 'work' : 'todo';
    const card = runCard(run, agents, runs);
    // A done task's finished work waits for no review: the row says neither Ready for review nor Review changes.
    const settled = done && awaitsReview(run);
    lists[tab].push({
      id: taskId(run.connectionId, run.key),
      key: run.key,
      title: run.title,
      link: run === opening ? { connection: run.connectionId, key: run.key } : { connection: run.connectionId, key: run.key, run: run.id },
      run: settled ? { ...card, action: null } : card,
      showsState: !settled,
      caption: issue?.status ?? '',
    });
  }
  lists.done.sort((a, b) => ended(b.run!.run).localeCompare(ended(a.run!.run)));
  for (const issue of issues) {
    const id = taskId(issue.connectionId, issue.key);
    if (shown.has(id) || inReview.has(id) || !inTaskList(issue, 'mine')) continue;
    lists[issue.statusCategory === 'done' ? 'done' : 'todo'].push({
      id,
      key: issue.key,
      title: issue.title,
      link: { connection: issue.connectionId, key: issue.key },
      run: null,
      showsState: false,
      caption: [issue.status, issueKind(issue), issue.priority].filter(Boolean).join(' · '),
    });
  }
  return lists;
}

const TABS: readonly {
  readonly id: TabId;
  readonly label: string;
  readonly list: string;
  readonly icon: string;
  readonly none: string;
  readonly why: string;
}[] = [
  {
    id: 'you',
    label: 'Needs you',
    list: 'Tasks that need you',
    icon: 'circle-check',
    none: 'No task needs you',
    why: 'A task comes back here when its agent asks something or waits for an approval.',
  },
  {
    id: 'todo',
    label: 'To do',
    list: 'Tasks to do',
    icon: 'list-todo',
    none: 'Nothing to do',
    why: 'Your open issues that no agent has started show up here.',
  },
  {
    id: 'work',
    label: 'Working',
    list: 'Tasks agents are working on',
    icon: 'bot',
    none: 'No agent is working',
    why: 'Start an agent on a task and it shows up here until it needs you.',
  },
  {
    id: 'done',
    label: 'Done',
    list: 'Completed tasks',
    icon: 'git-pull-request',
    none: 'No completed tasks',
    why: 'Tasks with a completed status in your ticket system appear here.',
  },
];

/** The vendor marks the first run shows for the kinds of service a connection can reach. */
const SERVICE_MARKS = ['PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'OpenSearch', 'Kubernetes', 'AWS'].map((name) => ({
  name,
  src: `assets/integrations/${name.toLowerCase()}.svg`,
}));

/**
 * Overview opens an AI task draft, shows connection statuses under the prompt, and groups the tasks by
 * whose turn it is. An alert appears while approvals wait. Without a ticket
 * system the stage offers Jira and GitHub. On first run it also offers a service connection and shows local agents.
 */
@Component({
  selector: 'gw-overview-page',
  imports: [RouterLink, GwIcon, GwClientMark, GwAgentLogo, GwMenu, GwMenuTrigger, GwSearchClearButton, GwTabs, GwDraftAttachments],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page gw-page--narrow' },
  templateUrl: './overview.page.html',
  styles: `
    #ov-new-text {
      --prompt-min-height: calc(2lh + 2 * var(--gw-space-1-5));
      min-height: var(--prompt-min-height);
      max-height: calc(10lh + 2 * var(--gw-space-1-5));
    }
    #ov-new-text:placeholder-shown { height: var(--prompt-min-height); }
    .gw-composer__row > button { flex-shrink: 0; }
    .gw-composer__options .gw-menu-host,
    .gw-composer__options [aria-haspopup="listbox"] {
      min-width: 0;
      max-width: 100%;
    }
  `,
})
export class OverviewPage {
  private readonly store = inject(DevelopmentStore);
  /** What Overview read from the ticket systems. It outlives the page and is read again in the background. */
  private readonly overview = inject(OverviewIssues);
  /** Issues of work in progress that neither list has, read one by one. Tasks shares them. */
  private readonly known = inject(KnownIssues);
  private readonly approvals = inject(ApprovalsStore);
  protected readonly connections = inject(ConnectionsStore);
  private readonly endpoints = inject(EndpointsStore);
  private readonly router = inject(Router);
  private readonly draft = inject(TaskDraftStore);
  protected readonly time = inject(TimeService);

  protected readonly plan = planLine;
  protected readonly moment = runMoment;
  protected readonly serviceMarks = SERVICE_MARKS;

  /** `null` until the ticket systems are read. */
  protected readonly trackers = this.store.connections;
  protected readonly loadError = computed(() =>
    this.trackers() === null && this.store.trackersError()
      ? problem(this.store.trackersError(), 'The ticket systems didn’t load')
      : null,
  );
  protected readonly inUse = computed(() => !!this.trackers()?.length);
  protected readonly noTracker = computed(() => this.trackers()?.length === 0);
  protected readonly showConnectionSetup = computed(() => this.noTracker() && !this.connectionCount());
  protected readonly firstRun = computed(() => this.noTracker() && this.connectionCount() === 0);

  protected readonly pending = this.approvals.pendingCount;

  // The box.
  protected readonly text = signal('');
  protected readonly files = new AttachmentDraft();
  protected readonly fileHint = computed(() =>
    taskFileHint(this.files.items(), !!this.destination()?.publishImages, !!this.agent()));
  private readonly dialogHost = viewChild.required('issueDialog', { read: ViewContainerRef });
  private readonly owner = inject(DestroyRef);
  protected readonly creating = signal(false);
  protected readonly busy = computed(() => this.creating() || this.files.pending());
  protected readonly error = signal<{ readonly title: string; readonly detail: string } | null>(null);
  private readonly scopes = this.overview.scopes;
  /** Where an issue can go: every project or repository, under its ticket system. */
  protected readonly destinations = computed(() =>
    trackerChoices(this.trackers() ?? []).map(({ c, label, github }) => {
      const list = this.scopes().get(c.id);
      const current = list?.version === c.version ? list : undefined;
      return {
        tracker: c,
        note: label,
        loading: !current?.items && !current?.failure,
        failure: current?.failure,
        items: (current?.items ?? []).map((scope) => ({
          value: JSON.stringify([c.id, scope.key]),
          connection: c.id,
          publishImages: !!this.store.kinds()?.find(kind => kind.kind === c.kind)?.capabilities.attachments,
          scope,
          label: github || scope.key === scope.name ? scope.key : `${scope.key} · ${scope.name}`,
        })),
      };
    }),
  );
  protected readonly availableGroups = computed(() => this.destinations().filter(group => group.items.length));
  protected readonly projectNotices = computed(() => this.destinations().filter(group => !group.loading && !group.items.length));
  protected readonly projectPlaceholder = computed(() => {
    if (this.availableGroups().length) return 'Choose a project';
    if (this.destinations().some(group => group.loading)) return 'Reading projects…';
    return this.destinations().some(group => group.failure) ? 'Projects unavailable' : 'No projects available';
  });
  private readonly savedDestination = remembered();
  private readonly chosenDestination = linkedSignal({
    source: this.destinations,
    computation: (groups, previous): string | null => {
      // A refresh can temporarily remove the chosen item. Only the person may redirect an existing draft.
      if (previous?.value) return previous.value;
      const items = groups.flatMap(group => group.items);
      // Wait for the remembered tracker before choosing a default. Other trackers may already be picked manually.
      if (groups.some(group => group.loading && group.tracker.id === this.savedDestination?.connection)) return null;
      return items.find(item => item.value === this.savedDestination?.value)?.value ?? items.at(0)?.value ?? null;
    },
  });
  protected readonly destination = computed(() => this.availableGroups().flatMap(group => group.items)
    .find(item => item.value === this.chosenDestination()) ?? null);
  protected readonly choices = computed(() =>
    startChoices(this.store.agents(), this.store.runs(), (iso) => this.time.clock(iso), this.time.minute())
      .filter(c => c.agent === 'claude-code' || c.agent === 'codex'),
  );
  private readonly chosenAgent = signal('');
  /** No project is chosen while projects are read: its default account isn't known, so none is guessed meanwhile. */
  protected readonly agentPending = computed(() => !this.destination() && this.destinations().some(group => group.loading) &&
    !this.choices().some(c => !c.unavailable && `${c.agent}:${c.accountId}` === this.chosenAgent()));
  /** The drafting account carries into the task, so use the same defaults as the start form. */
  protected readonly agent = computed(() => {
    const scope = this.destination()?.scope;
    const usable = this.choices().filter((c) => !c.unavailable);
    const chosen = usable.find((c) => `${c.agent}:${c.accountId}` === this.chosenAgent());
    if (chosen || this.agentPending()) return chosen ?? null;
    return (
      usable.find((c) => c.agent === scope?.defaultAgent && c.accountId === scope?.defaultAccountId) ??
      usable.find((c) => c.lastUsed) ??
      usable.at(0) ?? null
    );
  });
  protected readonly needsDraftingAccount = computed(() => this.store.agents() !== null && !this.agent() && !this.agentPending());
  protected readonly ready = computed(() => !!this.text().trim() && !!this.agent() && !!this.destination() && !this.busy() && !this.files.tooMany());

  // Tasks.
  protected readonly runsError = computed(() => {
    const error = this.store.runsError();
    return error ? problem(error, 'Task status couldn’t be checked') : null;
  });
  protected readonly retryingRuns = signal(false);
  private readonly issueTrackers = computed(() => this.trackers() ?? [], {
    equal: (a, b) => a.length === b.length && a.every((t, i) =>
      t.id === b[i].id && t.version === b[i].version && t.state === b[i].state),
  });
  private readonly issueData = this.overview.snapshot;
  protected readonly issuesError = this.overview.error;
  /** Work in progress whose issue neither list has. Each is read on its own to tell whether the issue is done. */
  private readonly unlisted = computed(() => {
    const runs = this.store.runs();
    const snapshot = this.issueData();
    if (!runs || !snapshot) return [];
    const seen = new Set([...snapshot.mine, ...snapshot.recent].map(i => taskId(i.connectionId, i.key)));
    return runs.filter(r => {
      const id = taskId(r.connectionId, r.key);
      if (!inProgress(r) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  });
  protected readonly taskStatusUncertain = computed(() => !!(this.runsError() || this.issuesError()));
  protected readonly query = signal('');
  protected readonly tab = signal<TabId>('you');
  private readonly pages = signal<Readonly<Partial<Record<TabId, number>>>>({});
  private readonly lists = computed(() => {
    const runs = this.store.runs();
    const snapshot = this.issueData();
    if (!runs || !snapshot) return null;
    const runKeys = new Set(runs.map(r => taskId(r.connectionId, r.key)));
    const issues = new Map(snapshot.mine.map(i => [taskId(i.connectionId, i.key), i]));
    for (const i of snapshot.recent) {
      const id = taskId(i.connectionId, i.key);
      if (runKeys.has(id) && !issues.has(id)) issues.set(id, i);
    }
    const reading = new Set<string>();
    for (const r of this.unlisted()) {
      const id = taskId(r.connectionId, r.key);
      const issue = this.known.issue(r);
      if (issue) issues.set(id, issue);
      else if (!this.known.failed(r) && this.trackers()?.some(t => t.id === r.connectionId && t.state === 'connected')) reading.add(id);
    }
    // The first lists wait for those reads. Later work waits outside the lists until its issue is read.
    if (reading.size && !this.overview.settled()) return null;
    // A failed tracker may omit a completed issue. Its run alone cannot tell whether it still needs attention.
    const knownRuns = runs.filter(r => {
      const id = taskId(r.connectionId, r.key);
      return !reading.has(id) && (!snapshot.failedConnections.has(r.connectionId) || issues.has(id));
    });
    return taskLists(knownRuns, [...issues.values()], this.store.agents());
  });
  protected readonly tabs = computed(() => {
    const q = this.query().trim().toLowerCase();
    const lists = this.lists();
    if (!lists) return [];
    return TABS.map((tab) => {
      const all = lists[tab.id];
      const hits = q ? all.filter((t) => `${t.key} ${t.title}`.toLowerCase().includes(q)) : all;
      const last = Math.max(0, Math.ceil(hits.length / PAGE) - 1);
      const page = Math.min(this.pages()[tab.id] ?? 0, last);
      return {
        ...tab,
        total: all.length,
        hits: hits.length,
        rows: hits.slice(page * PAGE, page * PAGE + PAGE),
        page,
        last,
        range: `${page * PAGE + 1}–${Math.min(hits.length, page * PAGE + PAGE)} of ${hits.length}`,
      };
    });
  });
  /** "2 tasks match", for the search's live region. */
  protected readonly found = computed(() => {
    if (!this.query().trim() || !this.lists() || this.taskStatusUncertain()) return '';
    const n = this.tabs().reduce((sum, t) => sum + t.hits, 0);
    return n === 1 ? '1 task matches' : `${n} tasks match`;
  });
  protected readonly working = computed(() => this.lists()?.work.length ?? 0);

  // Connections for your agents.
  protected readonly connectionCount = computed(() => this.connections.list()?.total ?? null);
  protected readonly endpointCount = computed(() => this.endpoints.list()?.length ?? null);
  private readonly badges = computed(() => connectionBadges(this.connections.list()?.items ?? [], this.endpoints.list()));
  protected readonly unreachable = computed(() => this.badges().filter(c => c.state.tone === 'danger').length);
  protected readonly connectionsExpanded = signal(false);
  protected readonly moreConnections = computed(() => Math.max(0, this.badges().length - CONNECTION_PREVIEW_SIZE));
  protected readonly visibleConnections = computed(() =>
    this.connectionsExpanded() ? this.badges() : this.badges().slice(0, CONNECTION_PREVIEW_SIZE));

  /** The agents found on this computer, for the first run's card. */
  protected readonly foundAgents = computed(() =>
    (this.store.agents() ?? []).filter((a) => a.state !== 'missing').map((a) => ({ id: a.id, name: agentName(a) })),
  );
  /** "Claude Code, Codex and Cursor are". */
  protected readonly foundNames = computed(() => {
    const names = this.foundAgents().map((a) => a.name);
    return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are` : `${names[0]} is`;
  });

  constructor() {
    this.owner.onDestroy(inject(EventStream).on('development.issue-status', () => void this.loadIssues()));
    this.owner.onDestroy(inject(EventStream).on('development.issue-changed', () => void this.loadIssues()));
    void this.store.load();
    void this.store.loadRuns();
    void this.connections.load();
    void this.endpoints.load();
    // The last snapshot shows at once and is read again in the background. Other trackers start without one.
    effect(() => {
      const trackers = this.issueTrackers();
      untracked(() => this.overview.open(trackers));
    });
    effect(() => {
      for (const run of this.unlisted()) {
        if (this.trackers()?.some(t => t.id === run.connectionId && t.state === 'connected')) {
          untracked(() => void this.known.read(run).catch(() => undefined));
        }
      }
    });
    effect(() => {
      if (this.lists() && !this.overview.settled()) untracked(() => this.overview.settled.set(true));
    });
  }

  protected retry(): void {
    void this.store.load();
  }

  protected loadScopes(tracker: TrackerConnection): Promise<void> {
    return this.overview.loadScopes(tracker);
  }

  protected async retryRuns(): Promise<void> {
    if (this.retryingRuns()) return;
    this.retryingRuns.set(true);
    try {
      await this.store.refreshRuns();
    } finally {
      this.retryingRuns.set(false);
    }
  }

  /** Publish assigned issues and the tracker statuses of recent runs together. */
  protected loadIssues(): Promise<void> {
    return this.overview.load(this.issueTrackers());
  }

  protected onTab(tabId: string): void {
    this.tab.set(tabId.replace('ov-tab-', '') as TabId);
  }

  protected find(value: string): void {
    this.query.set(value);
    this.pages.set({}); // a search starts from the first page
  }

  protected step(tab: { readonly id: TabId; readonly page: number; readonly last: number }, by: number): void {
    const page = tab.page + by;
    if (page >= 0 && page <= tab.last) this.pages.update((p) => ({ ...p, [tab.id]: page }));
  }

  protected pickDestination(value: string): void {
    this.chosenDestination.set(value);
    this.chosenAgent.set('');
    this.error.set(null);
    try {
      localStorage.setItem(DESTINATION_STORAGE_KEY, value);
    } catch {
      // Storage is blocked: the choice lasts while the page is open.
    }
  }

  protected pickAgent(value: string): void {
    this.chosenAgent.set(value);
  }

  protected key(e: KeyboardEvent): void {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    void this.create(e);
  }

  /** Keep the entire request and local file grants in memory as the AI prepares this task. */
  protected async create(event: Event): Promise<void> {
    event.preventDefault();
    const where = this.destination();
    const agent = this.agent();
    if (!this.ready() || !where || !agent) return;
    this.error.set(null);
    this.creating.set(true);
    this.draft.current.set({
      prompt: this.text().trim(),
      connection: where.connection,
      scope: where.scope.key,
      projectLabel: where.label,
      agent: agent.agent,
      accountId: agent.accountId,
      agentLabel: agent.agentName,
      files: this.files.items(),
      publishImages: where.publishImages,
    });
    try {
      if (!(await this.router.navigate(['/tasks/draft']))) {
        this.error.set({ title: 'The task draft didn’t open', detail: 'Try again. Your request and files are still here.' });
      }
    } catch (err) {
      this.error.set(problem(err, 'The task draft didn’t open'));
    } finally {
      this.creating.set(false);
    }
  }

  /** Keep the overview draft available while the person completes the tracker's other fields. */
  protected async moreFields(opener: HTMLElement): Promise<void> {
    const where = this.destination();
    const agent = this.agent();
    if (this.busy() || this.files.tooMany()) return;
    this.creating.set(true);
    this.error.set(null);
    try {
      const { GwNewIssue } = await import('../tasks/new-issue');
      if (this.owner.destroyed) return;
      const dialog = this.dialogHost().createComponent(GwNewIssue);
      dialog.instance.closed.subscribe(() => dialog.destroy());
      dialog.instance.created.subscribe(made => void this.openCreated(made.ref, agent));
      dialog.changeDetectorRef.detectChanges();
      const github = this.trackers()?.find(tracker => tracker.id === where?.connection)?.kind === 'github';
      dialog.instance.open(opener, where?.connection ?? null, {
        scope: where?.scope.key ?? '',
        ...issueFieldsFromPrompt(this.text(), github),
        files: this.files.items(),
      });
    } catch (err) {
      this.error.set(problem(err, 'The ticket form didn’t open'));
    } finally {
      this.creating.set(false);
    }
  }

  private async openCreated(ref: CreatedIssue['ref'], agent: StartChoice | null): Promise<void> {
    this.files.items.set([]);
    this.text.set('');
    const opened = await this.router.navigate(['/tasks/task'], {
      queryParams: {
        connection: ref.connectionId,
        key: ref.key,
        ...(agent ? { agent: agent.agent, account: agent.accountId } : {}),
      },
    }).catch(() => false);
    if (!opened) this.error.set({ title: `${ref.key} was created`, detail: 'Open the issue from Tasks to start the agent.' });
  }
}

function remembered(): { connection: string; value: string } | null {
  try {
    const value = localStorage.getItem(DESTINATION_STORAGE_KEY);
    if (!value) return null;
    const parts: unknown = JSON.parse(value);
    return Array.isArray(parts) && parts.length === 2 && parts.every(part => typeof part === 'string')
      ? { connection: parts[0], value } : null;
  } catch {
    return null;
  }
}
