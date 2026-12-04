import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { DevelopmentAgent, DevelopmentApi, Issue, Run, TrackerScope, trackerHost } from '../../core/api/development.api';
import { ApprovalsStore } from '../../core/stores/approvals.store';
import { ConnectionsStore } from '../../core/stores/connections.store';
import { DevelopmentStore } from '../../core/stores/development.store';
import { EndpointsStore } from '../../core/stores/endpoints.store';
import { TimeService } from '../../core/time/time.service';
import { GwAgentLogo } from '../../kit/elements/shared/agent-logo';
import { GwClientMark } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { GwSearchClearButton } from '../../kit/search';
import { GwTabs } from '../../kit/tabs';
import { ToastService } from '../../kit/toast.service';
import { agentName } from '../agents/agents.data';
import { byUrgency, inProgress, needsYou, runOfIssue, startChoices } from '../task/task.data';
import { RunCard, planLine, runCard } from '../tasks/agents-at-work';
import { inTaskList, issueKind } from '../tasks/issues.data';
import { problem } from '../tasks/trackers.data';

export type TabId = 'you' | 'todo' | 'work' | 'done';

/** A task as a row of Overview: an issue, with the run its task page opens with if an agent ever started on it. */
export interface TaskRow {
  readonly id: string;
  readonly key: string;
  readonly title: string;
  readonly link: { readonly connection: string; readonly key: string };
  readonly run: RunCard | null;
  /** What an issue without a run is: its project, type and priority. */
  readonly caption: string;
}

/** Rows a list shows at once, so the page keeps its height however many tasks there are. */
export const PAGE = 5;
/** The project or repository the box last filed an issue in. */
export const DESTINATION_STORAGE_KEY = 'gw-overview-destination';
/** The longest summary both Jira and GitHub take. */
const SUMMARY_MAX = 255;

const taskId = (connectionId: string, key: string) => `${connectionId} ${key}`;
const ended = (run: Run) => run.endedAt ?? run.updatedAt;

/**
 * Every task in exactly one list, by whose turn it is. An issue's opening run decides: it waits for the person, its
 * agent works, or it was handed off; a run that ended any other way leaves the task to do, as does an open issue no
 * agent has started.
 */
export function taskLists(
  runs: readonly Run[],
  issues: readonly Issue[],
  agents: readonly DevelopmentAgent[] | null,
): Readonly<Record<TabId, readonly TaskRow[]>> {
  const lists: Record<TabId, TaskRow[]> = { you: [], todo: [], work: [], done: [] };
  const latest = new Map<string, Run>();
  for (const r of runs) {
    const id = taskId(r.connectionId, r.key);
    const run = latest.has(id) ? null : runOfIssue(runs, r.connectionId, r.key);
    if (run) latest.set(id, run);
  }
  for (const run of [...latest.values()].sort(byUrgency)) {
    const tab = needsYou(run) ? 'you' : inProgress(run) ? 'work' : run.state === 'handed-off' ? 'done' : 'todo';
    lists[tab].push({
      id: taskId(run.connectionId, run.key),
      key: run.key,
      title: run.title,
      link: { connection: run.connectionId, key: run.key },
      run: runCard(run, agents, runs),
      caption: '',
    });
  }
  lists.done.sort((a, b) => ended(b.run!.run).localeCompare(ended(a.run!.run)));
  for (const issue of issues) {
    const id = taskId(issue.connectionId, issue.key);
    if (latest.has(id) || issue.statusCategory === 'done' || !inTaskList(issue, 'mine')) continue;
    lists.todo.push({
      id,
      key: issue.key,
      title: issue.title,
      link: { connection: issue.connectionId, key: issue.key },
      run: null,
      caption: [issueKind(issue), issue.priority].filter(Boolean).join(' · '),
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
    why: 'A task comes back here when its agent asks something, waits for an approval or finishes.',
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
    label: 'Handed off',
    list: 'Tasks handed off',
    icon: 'git-pull-request',
    none: 'Nothing handed off yet',
    why: 'A task moves here when you hand off its changes.',
  },
];

/** The vendor marks the first run shows for the kinds of service a connection can reach. */
const SERVICE_MARKS = ['PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'OpenSearch', 'Kubernetes', 'AWS'].map((name) => ({
  name,
  src: `assets/integrations/${name.toLowerCase()}.svg`,
}));

/**
 * Overview, the start page (kit overview-workspace.html): one box that files a task and opens its page, the tasks by
 * whose turn it is, a line while approvals wait, and one row for the connections agents can use. Without a ticket
 * system the stage offers Jira and GitHub in the box's place; with nothing connected at all two cards follow, for
 * the agents found on this computer and the kinds of service to connect. Nothing here starts a run: the box and
 * Start agent open the task's page, where the run starts.
 */
@Component({
  selector: 'gw-overview-page',
  imports: [RouterLink, GwIcon, GwClientMark, GwAgentLogo, GwMenu, GwMenuTrigger, GwSearchClearButton, GwTabs],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page gw-page--narrow' },
  templateUrl: './overview.page.html',
})
export class OverviewPage {
  private readonly api = inject(DevelopmentApi);
  private readonly store = inject(DevelopmentStore);
  private readonly approvals = inject(ApprovalsStore);
  private readonly connections = inject(ConnectionsStore);
  private readonly endpoints = inject(EndpointsStore);
  private readonly router = inject(Router);
  private readonly toasts = inject(ToastService);
  protected readonly time = inject(TimeService);

  protected readonly plan = planLine;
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
  /** Nothing connected at all: no ticket system and no connection. */
  protected readonly firstRun = computed(() => this.noTracker() && this.connections.list()?.total === 0);

  protected readonly pending = this.approvals.pendingCount;

  // The box.
  protected readonly text = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<{ readonly title: string; readonly detail: string } | null>(null);
  private readonly scopes = signal<Readonly<Record<string, readonly TrackerScope[]>>>({});
  /** Where an issue can go: every project or repository, under its ticket system. */
  protected readonly destinations = computed(() =>
    (this.trackers() ?? []).map((c) => ({
      note: `${c.kind === 'github' ? 'GitHub' : 'Jira'} · ${trackerHost(c.baseUrl)}`,
      items: (this.scopes()[c.id] ?? []).map((scope) => ({
        value: JSON.stringify([c.id, scope.key]),
        connection: c.id,
        scope,
        label: c.kind === 'github' || scope.key === scope.name ? scope.key : `${scope.key} · ${scope.name}`,
      })),
    })),
  );
  private readonly chosenDestination = signal(remembered());
  protected readonly destination = computed(() => {
    const all = this.destinations().flatMap((d) => d.items);
    return all.find((d) => d.value === this.chosenDestination()) ?? all.at(0) ?? null;
  });
  protected readonly choices = computed(() =>
    startChoices(this.store.agents(), this.store.runs(), (iso) => this.time.clock(iso), this.time.minute()),
  );
  private readonly chosenAgent = signal('');
  /** The account the task's page opens with: the one picked here, else the project's default. */
  protected readonly agent = computed(() => {
    const scope = this.destination()?.scope;
    const usable = this.choices().filter((c) => !c.unavailable);
    return (
      usable.find((c) => `${c.agent}:${c.accountId}` === this.chosenAgent()) ??
      usable.find((c) => c.agent === scope?.defaultAgent && c.accountId === scope?.defaultAccountId) ??
      null
    );
  });
  protected readonly ready = computed(() => !!this.text().trim() && !!this.destination() && !this.busy());

  // Tasks.
  private readonly issues = signal<readonly Issue[]>([]);
  protected readonly issuesError = signal<{ readonly title: string; readonly detail: string } | null>(null);
  protected readonly query = signal('');
  protected readonly tab = signal<TabId>('you');
  private readonly pages = signal<Readonly<Partial<Record<TabId, number>>>>({});
  private readonly lists = computed(() => taskLists(this.store.runs() ?? [], this.issues(), this.store.agents()));
  protected readonly tabs = computed(() => {
    const q = this.query().trim().toLowerCase();
    const lists = this.lists();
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
    if (!this.query().trim()) return '';
    const n = this.tabs().reduce((sum, t) => sum + t.hits, 0);
    return n === 1 ? '1 task matches' : `${n} tasks match`;
  });
  protected readonly working = computed(() => this.lists().work.length);

  // Connections for your agents.
  protected readonly connectionCount = computed(() => this.connections.list()?.total ?? null);
  protected readonly endpointCount = computed(() => this.endpoints.list()?.length ?? null);
  protected readonly unreachable = computed(() => this.connections.list()?.facets.health['unreachable'] ?? 0);

  /** The agents found on this computer, for the first run's card. */
  protected readonly foundAgents = computed(() =>
    (this.store.agents() ?? []).filter((a) => a.state !== 'missing').map((a) => ({ id: a.id, name: agentName(a) })),
  );
  /** "Claude Code, Codex and Cursor are". */
  protected readonly foundNames = computed(() => {
    const names = this.foundAgents().map((a) => a.name);
    return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are` : `${names[0]} is`;
  });

  private reads = 0;

  constructor() {
    void this.store.load();
    void this.store.loadRuns();
    void this.connections.load();
    void this.endpoints.load();
    effect(() => {
      const ids = (this.trackers() ?? []).map((c) => c.id);
      untracked(() => {
        if (!ids.length) return;
        void this.loadIssues();
        for (const id of ids.filter((x) => !(x in this.scopes())))
          this.api.scopes(id).then(
            (items) => this.scopes.update((s) => ({ ...s, [id]: items })),
            () => undefined,
          );
      });
    });
  }

  protected retry(): void {
    void this.store.load();
  }

  /** The person's open issues: the saved list at once, then the ticket systems' own answer. */
  protected async loadIssues(): Promise<void> {
    const read = ++this.reads;
    this.issuesError.set(null);
    const cached = await this.api.cachedIssues({ scope: 'mine' }).catch(() => null);
    if (read !== this.reads) return;
    if (cached?.syncedAt) this.issues.set(cached.items);
    try {
      // shortcut: the first page of the person's issues only, read further pages when To do must hold them all
      const page = await this.api.issues({ scope: 'mine' });
      if (read === this.reads) this.issues.set(page.items);
    } catch (e) {
      if (read === this.reads) this.issuesError.set(problem(e, 'Your issues didn’t load'));
    }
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

  /** Files the issue (the first line is its summary, the rest its description) and opens its page with the agent. */
  protected async create(e: Event): Promise<void> {
    e.preventDefault();
    const where = this.destination();
    if (!this.ready() || !where) return;
    const [first, ...rest] = this.text().trim().split('\n');
    const summary = first.trim();
    if (summary.length > SUMMARY_MAX) {
      this.error.set({
        title: 'The first line is too long for a summary',
        detail: `Keep it under ${SUMMARY_MAX} characters and put the rest on the next lines.`,
      });
      return;
    }
    const agent = this.agent();
    this.busy.set(true);
    this.error.set(null);
    try {
      const type = (await this.api.createMeta(where.connection, where.scope.key)).types[0];
      const required = type?.fields.filter((f) => f.required).map((f) => f.name) ?? [];
      if (!type || required.length) {
        this.error.set({
          title: `${where.label} needs more than a description`,
          detail: required.length
            ? `Use More fields to set ${required.join(', ')}.`
            : 'Use More fields to choose what kind of issue it is.',
        });
        return;
      }
      const made = await this.api.createIssue({
        connection: where.connection,
        scope: where.scope.key,
        type: type.id,
        summary,
        description: rest.join('\n').trim(),
        images: [],
        fields: {},
      });
      if (made.masked)
        this.toasts.show({
          tone: 'success',
          title: `${made.ref.key} created`,
          body: `GateRook masked ${made.masked} ${made.masked === 1 ? 'value' : 'values'} that looked like a card number, password or key.`,
        });
      if (made.warnings.length)
        this.toasts.show({
          tone: 'warning',
          title: `${made.ref.key}: not everything was set`,
          body: made.warnings.join(' '),
        });
      this.text.set('');
      await this.router.navigate(['/tasks/task'], {
        queryParams: {
          connection: made.ref.connectionId,
          key: made.ref.key,
          ...(agent ? { agent: agent.agent, account: agent.accountId } : {}),
        },
      });
    } catch (err) {
      this.error.set(problem(err, 'The issue wasn’t created'));
    } finally {
      this.busy.set(false);
    }
  }
}

function remembered(): string {
  try {
    return localStorage.getItem(DESTINATION_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}
