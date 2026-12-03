import { NgTemplateOutlet } from '@angular/common';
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
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import {
  DevelopmentApi,
  Issue,
  IssuePage,
  IssueQuery,
  IssueSort,
  Run,
  TrackerConnection,
  TrackerScope,
  trackerHost,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { GwClientMark } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { GwSearchClearButton } from '../../kit/search';
import { ToastService } from '../../kit/toast.service';
import { agentName, agentStatus } from '../agents/agents.data';
import {
  RunStatus,
  StartChoice,
  accountOf,
  active,
  byUrgency,
  needsYou,
  runOfIssue,
  runStatus,
  startChoices,
} from '../task/task.data';
import { groupIssues, inTaskList, issueKind, priorityMark } from './issues.data';
import { GwNewIssue } from './new-issue';
import { GwIssueAssignee } from './issue-assignee';
import { GwIssueStatus } from './issue-status';
import { KIT_KINDS, kitKind, kitKindInfo, listOf, openTrackerPage, problem } from './trackers.data';

/** How long a remote search waits for typing to stop. */
const SEARCH_DELAY_MS = 300;

const SEARCH = {
  mine: { placeholder: 'Search key or title', label: 'Search your tickets by key or title' },
  all: { placeholder: 'Search all tickets', label: 'Search all tickets by key, title or text' },
  unassigned: {
    placeholder: 'Search unassigned tickets',
    label: 'Search unassigned tickets by key, title or text',
  },
  released: { placeholder: 'Search released tickets', label: 'Search released tickets by key, title or text' },
} as const;

type Scope = IssueQuery['scope'];

interface IssueRow {
  readonly id: string;
  readonly issue: Issue;
  /** The tracker's mark, when more than one is connected. */
  readonly chip: { readonly icon: string; readonly label: string; readonly host: string } | null;
  /** The ticket's project and type. */
  readonly caption: string;
  readonly priority: NonNullable<ReturnType<typeof priorityMark>>;
  /** "in Jira", "on GitHub". */
  readonly where: string;
  /** Its task page. */
  readonly link: { readonly connection: string; readonly key: string };
  readonly run: RunCard | null;
  /** Without a run: the project's default agent and account, and why it can't start yet; null once it is done. */
  readonly start: {
    readonly preset: StartChoice | null;
    /** Start agent's menu: the default first. */
    readonly menu: readonly StartChoice[];
    readonly project: string;
    readonly why: string | null;
  } | null;
}

/** A run as Tasks shows it: its agent and account by name, its status, and where its next step is. */
interface RunCard {
  readonly run: Run;
  readonly agent: string;
  readonly account: string;
  readonly status: RunStatus;
  readonly link: { readonly connection: string; readonly key: string };
  /** The one action that moves it on: Review requests, Answer, Review changes. */
  readonly action: { readonly label: string; readonly sr: string } | null;
}

const ACTIONS: Readonly<Record<string, (key: string, agent: string) => { label: string; sr: string }>> = {
  'tk-waiting': (key) => ({ label: 'Review requests', sr: ` of ${key}` }),
  'tk-reply': (key, agent) => ({ label: 'Answer', sr: ` ${agent} on ${key}` }),
  'tk-review': (key) => ({ label: 'Review changes', sr: ` of ${key}` }),
};

const plural = (n: number) => `${n} ${n === 1 ? 'ticket' : 'tickets'}`;

/** Tasks groups current work by sprint and lists released tickets in tracker search order. */
@Component({
  selector: 'gw-tasks-page',
  imports: [NgTemplateOutlet, RouterLink, GwIcon, GwMenu, GwMenuTrigger, GwClientMark, GwSearchClearButton, GwNewIssue, GwIssueAssignee, GwIssueStatus],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page' },
  templateUrl: './tasks.page.html',
  styles: `
    .sprint-toggle {
      width: 100%;
      height: auto;
      justify-content: flex-start;
      flex-wrap: wrap;
      padding: var(--gw-space-3) var(--gw-space-4);
      gap: var(--gw-space-2);
      white-space: normal;
      text-align: start;
      overflow-wrap: anywhere;
    }
    .sprint-site { margin-inline-start: auto; }
    th.gw-table__cell--wrap { min-width: 14rem; overflow-wrap: anywhere; }
    @media (min-width: 1280px) {
      .sprint-issues { table-layout: fixed; }
      .col-status { width: 12%; }
      .col-agent { width: 16%; }
      .col-created { width: 7rem; }
      .col-assignee { width: 4.5rem; }
      .sprint-issues th.gw-table__cell--optional { width: 4.5rem; }
      .sprint-issues th.gw-table__cell--actions { width: 9.5rem; }
      .sprint-issues td, .sprint-issues td .gw-badge { white-space: normal; overflow-wrap: anywhere; }
    }
  `,
})
export class TasksPage {
  protected readonly store = inject(DevelopmentStore);
  protected readonly time = inject(TimeService);
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  private readonly desktop = inject(DesktopBridge);
  private readonly host: HTMLElement = inject(ElementRef<HTMLElement>).nativeElement;
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly destroy = inject(DestroyRef);

  /** `?dialog=new-issue` (the palette's New ticket) opens New ticket, `&where=github` on a GitHub connection. */
  readonly dialog = input<string | undefined>();
  readonly where = input<string | undefined>();
  protected readonly newIssue = viewChild.required(GwNewIssue);

  protected readonly kinds = KIT_KINDS;

  protected readonly connections = computed(() => this.store.connections() ?? []);
  protected readonly firstRun = computed(() => this.store.connections()?.length === 0);
  protected readonly inUse = computed(() => this.connections().length > 0);
  /** Nothing to show and why: the connections never loaded. */
  protected readonly loadError = computed(() =>
    this.store.connections() === null && this.store.trackersError()
      ? problem(this.store.trackersError(), 'The ticket systems didn’t load')
      : null,
  );
  /** The Tracker filter and each issue's mark: only with more than one connection. */
  protected readonly multi = computed(() => this.connections().length > 1);
  protected readonly trackerOptions = computed(() =>
    this.connections().map((c) => ({ id: c.id, label: `${c.label} · ${trackerHost(c.baseUrl)}` })),
  );

  private readonly chosenSort = signal<IssueSort>('filter');
  private readonly dateOptions = [
    { value: 'updated', label: 'Recently updated' },
    { value: 'newest', label: 'Newest created' },
    { value: 'oldest', label: 'Oldest created' },
  ] as const;
  protected readonly scope = signal<Scope>('mine');
  protected readonly search = SEARCH;
  /** Mine filters loaded tickets as you type. The other lists search in the trackers. */
  protected readonly query = signal('');
  private readonly asked = signal('');
  private typing: ReturnType<typeof setTimeout> | undefined;
  protected readonly chosen = signal('');
  /** The connection asked for: the one chosen, the only one, or none for all of them merged. */
  private readonly connectionId = computed(() => {
    const all = this.connections();
    if (all.length === 1) return all[0].id;
    return all.some((c) => c.id === this.chosen()) ? this.chosen() : '';
  });
  protected readonly customFilter = computed(() => {
    const id = this.connectionId();
    return this.connections().some((c) => (!id || id === c.id) && c.kind === 'jira' && !!c.settings['issueJql']);
  });
  protected readonly mineLabel = computed(() =>
    this.customFilter() ? this.connectionId() ? 'Custom filter' : 'My filters' : 'Mine',
  );
  private readonly filterOrder = computed(() => this.scope() === 'mine' && this.customFilter() && !!this.connectionId());
  protected readonly sortOptions = computed(() => this.filterOrder()
    ? [{ value: 'filter' as const, label: 'Filter order' }, ...this.dateOptions] : this.dateOptions);
  protected readonly sort = computed(() =>
    this.chosenSort() === 'filter' && !this.filterOrder() ? 'updated' : this.chosenSort(),
  );
  private readonly request = computed<IssueQuery>(() => {
    const q = this.scope() !== 'mine' ? this.asked() : '';
    return {
      ...(this.connectionId() ? { connection: this.connectionId() } : {}),
      scope: this.scope(),
      ...(this.sort() === 'updated' ? {} : { sort: this.sort() }),
      ...(q ? { q } : {}),
    };
  });

  protected readonly page = signal<IssuePage | null>(null);
  protected readonly loading = signal(false);
  protected readonly loadingMore = signal(false);
  protected readonly error = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly syncedAt = signal<string | null>(null);
  protected readonly syncing = signal(false);
  private reads = 0;

  /** The trackers the list covers: the one chosen, else all. */
  protected readonly hosts = computed(() => {
    const id = this.connectionId();
    const shown = this.connections().filter((c) => !this.multi() || !id || c.id === id);
    return [...new Set(shown.map((c) => trackerHost(c.baseUrl)))];
  });

  private readonly listItems = computed(() => (this.page()?.items ?? []).filter(i => inTaskList(i, this.scope())));
  protected readonly rows = computed<readonly IssueRow[]>(() => {
    const byId = new Map(this.connections().map((c) => [c.id, c]));
    const text = this.scope() === 'mine' ? this.query().trim().toLowerCase() : '';
    return this.listItems()
      .filter(
        (i) => !text || i.key.toLowerCase().includes(text) || i.title.toLowerCase().includes(text),
      )
      .map((issue) => this.row(issue, byId.get(issue.connectionId)));
  });
  protected readonly groups = computed(() => this.scope() === 'released'
    ? [{ id: 'released', sprint: null, label: 'Released tickets', rows: this.rows() }]
    : groupIssues(this.rows()));
  protected readonly collapsed = signal<ReadonlySet<string>>(new Set());
  protected toggleGroup(id: string): void {
    const next = new Set(this.collapsed());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.collapsed.set(next);
  }
  protected setSort(value: string): void {
    const match = this.sortOptions().find((option) => option.value === value);
    if (match) this.chosenSort.set(match.value);
  }
  protected readonly total = computed(() => this.listItems().length);
  /** The section's counter: only when the whole list is here. */
  protected readonly counter = computed(() =>
    this.page() && !this.page()!.next && !this.loading() ? this.total() : null,
  );
  protected readonly countText = computed(() => {
    if (!this.page()) return '';
    const shown = this.rows().length;
    if (this.scope() === 'mine')
      return this.query().trim() ? `${shown} of ${plural(this.total())}` : plural(this.total());
    return this.asked() ? `${shown} found` : plural(shown);
  });
  protected readonly filtered = computed(
    () => !!this.query().trim() || !!(this.multi() && this.connectionId()),
  );
  /** The trackers a merged list couldn't read, by host. */
  protected readonly failed = computed(() => {
    const names = this.page()?.failed ?? [];
    return names.map((n) => {
      const c = this.connections().find((x) => x.name === n);
      return c ? trackerHost(c.baseUrl) : n;
    });
  });

  /** Each connection's projects or repositories: their folders and default agents. */
  private readonly scopes = signal<Readonly<Record<string, readonly TrackerScope[]>>>({});
  protected readonly choices = computed(() =>
    startChoices(this.store.agents(), this.store.runs(), (iso) => this.time.clock(iso), this.time.minute()),
  );
  /** Agents at work: the runs whose agent still runs, those that wait for you first. */
  protected readonly working = computed(() =>
    (this.store.runs() ?? [])
      .filter(active)
      .sort(byUrgency)
      .map((r) => this.runCard(r)),
  );
  protected readonly needYou = computed(() => this.working().filter((w) => needsYou(w.run)).length);
  /** "3 runs, 2 need you". */
  protected readonly runsText = computed(() => {
    const n = this.working().length;
    const need = this.needYou();
    return `${n} ${n === 1 ? 'run' : 'runs'}${need ? `, ${need} ${need === 1 ? 'needs' : 'need'} you` : ''}`;
  });
  /** Their calls in Activity: of every agent at work. */
  protected readonly activityQuery = computed(() =>
    [...new Set(this.working().map((w) => `client:${w.run.agent}`))].join(' '),
  );

  protected readonly agentTiles = computed(() =>
    (this.store.agents() ?? []).map((agent) => ({
      agent,
      name: agentName(agent),
      status: agentStatus(agent),
    })),
  );

  constructor() {
    this.destroy.onDestroy(() => clearTimeout(this.typing));
    void this.store.load();
    void this.store.loadRuns();
    // The defaults and folders of each connection's projects, once: Start agent says what it starts with.
    effect(() => {
      const ids = this.connections().map((c) => c.id);
      untracked(() => {
        for (const id of ids.filter((x) => !(x in this.scopes())))
          this.api.scopes(id).then(
            (items) => this.scopes.update((s) => ({ ...s, [id]: items })),
            () => undefined,
          );
      });
    });
    effect(() => {
      const request = this.request();
      if (this.inUse()) untracked(() => void this.load(request, false));
    });
    effect(() => {
      if (this.dialog() !== 'new-issue' || this.store.connections() === null) return;
      const where = this.where() ?? null;
      untracked(() => {
        // Cleared, so the palette's New ticket opens it again from this page.
        void this.router.navigate([], {
          queryParams: { dialog: null, where: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
        if (this.inUse())
          afterNextRender(() => this.newIssue().open(null, where), { injector: this.injector });
      });
    });
  }

  protected onCreated(): void {
    void this.load(this.request(), true);
  }

  protected async onStatusChanged(change: Promise<Issue | null>, row: HTMLTableRowElement): Promise<void> {
    const updated = await change;
    if (!updated || this.destroy.destroyed) return;
    if (!row.isConnected) {
      // The write finished after the user switched lists or collapsed the originating sprint.
      if (this.inUse()) await this.load(this.request(), true);
      return;
    }
    const doc = row.ownerDocument;
    const hadFocus = row.contains(doc.activeElement);
    this.page.update(page => page && ({
      ...page,
      items: page.items.map(issue => issue.connectionId === updated.connectionId && issue.key === updated.key
        ? { ...issue, status: updated.status, statusCategory: updated.statusCategory }
        : issue),
    }));
    const scope = this.scope();
    // The tracker evaluates resolution, assignment, the saved JQL and any side effects of the transition.
    const reevaluate = (scope === 'mine' || scope === 'unassigned') && inTaskList(updated, scope);
    if (this.loading() || reevaluate) {
      await this.load(this.request(), true);
    }
    if (hadFocus && this.host.isConnected) {
      afterNextRender(() => {
        if (!row.isConnected && doc.activeElement === doc.body) {
          this.host.querySelector<HTMLInputElement>('input[name="tk-scope"]:checked')?.focus();
        }
      }, { injector: this.injector });
    }
  }

  private agentName(id: string): string {
    const a = this.store.agents()?.find((x) => x.id === id);
    return agentName(a ?? { id, name: id });
  }

  private runCard(run: Run): RunCard {
    const agent = this.agentName(run.agent);
    const status = runStatus(run);
    return {
      run,
      agent,
      account: accountOf(this.store.agents(), run.agent, run.accountId)?.name ?? '',
      status,
      link: { connection: run.connectionId, key: run.key },
      action: status.fragment && active(run) ? ACTIONS[status.fragment](run.key, agent) : null,
    };
  }

  /** Start agent: the project's default agent and account first; a Jira project without a folder can't start yet. */
  private startOf(issue: Issue, c: TrackerConnection | undefined): IssueRow['start'] {
    if (issue.statusCategory === 'done') return null;
    const scope = this.scopes()[issue.connectionId]?.find((x) => x.key === issue.projectKey);
    const preset = scope?.defaultAgent
      ? (this.choices().find(
          (x) => x.agent === scope.defaultAgent && x.accountId === scope.defaultAccountId,
        ) ?? null)
      : null;
    return {
      preset,
      menu: preset ? [preset, ...this.choices().filter((x) => x !== preset)] : this.choices(),
      project: issue.projectName || issue.projectKey || '',
      why: scope && !scope.folder && c?.kind === 'jira' ? `${scope.key} has no folder` : null,
    };
  }

  private row(issue: Issue, c: TrackerConnection | undefined): IssueRow {
    const kind = c ? kitKindInfo(kitKind(c)) : null;
    const run = runOfIssue(this.store.runs(), issue.connectionId, issue.key);
    return {
      id: `${issue.connectionId} ${issue.key}`,
      issue,
      chip:
        this.multi() && c && kind
          ? {
              icon: kind.icon,
              label: kind.kind === 'jira' ? 'Jira' : 'GitHub',
              host: trackerHost(c.baseUrl),
            }
          : null,
      caption: issueKind(issue),
      priority: priorityMark(issue.priority ?? '') ?? {
        icon: issue.priority ? 'circle-dashed' : 'minus', tone: 'gw-fg-muted',
      },
      where: kind?.kind === 'github' ? 'on GitHub' : 'in Jira',
      link: { connection: issue.connectionId, key: issue.key },
      run: run ? this.runCard(run) : null,
      start: run ? null : this.startOf(issue, c),
    };
  }

  private async load(request: IssueQuery, keep: boolean): Promise<IssuePage | null> {
    const read = ++this.reads;
    this.loading.set(true);
    this.error.set(null);
    if (!keep) this.page.set(null);
    try {
      const page = await this.api.issues(request);
      if (read !== this.reads) return null;
      this.page.set(page);
      this.syncedAt.set(new Date(this.time.now()).toISOString());
      return page;
    } catch (e) {
      if (read === this.reads) this.error.set(problem(e, 'The tickets didn’t load'));
      return null;
    } finally {
      if (read === this.reads) this.loading.set(false);
    }
  }

  protected setScope(scope: Scope): void {
    this.scope.set(scope);
  }

  protected onSearch(value: string): void {
    this.query.set(value);
    clearTimeout(this.typing);
    this.typing = setTimeout(() => this.asked.set(value.trim()), SEARCH_DELAY_MS);
  }

  protected clearFilters(): void {
    clearTimeout(this.typing);
    this.query.set('');
    this.asked.set('');
    this.chosen.set('');
    const q = this.host.querySelector<HTMLInputElement>('#tk-q');
    if (q) {
      q.value = '';
      q.focus();
    }
  }

  protected async retry(): Promise<void> {
    await this.load(this.request(), true);
  }

  protected async more(): Promise<void> {
    const page = this.page();
    if (!page?.next || this.loadingMore()) return;
    const read = this.reads;
    this.loadingMore.set(true);
    try {
      const next = await this.api.issues({ ...this.request(), cursor: page.next });
      if (read !== this.reads) return;
      const items = this.page()!.items;
      const seen = new Set(items.map((i) => `${i.connectionId} ${i.key}`));
      this.page.set({
        items: [
          ...items,
          ...next.items.filter((i) => !seen.has(`${i.connectionId} ${i.key}`)),
        ],
        next: next.next,
        failed: next.failed,
      });
    } catch (e) {
      if (read === this.reads) {
        const p = problem(e, 'More tickets didn’t load');
        this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
      }
    } finally {
      this.loadingMore.set(false);
    }
  }

  protected async sync(): Promise<void> {
    if (this.syncing()) return;
    this.syncing.set(true);
    const before = new Set(this.listItems().map((i) => `${i.connectionId} ${i.key}`));
    const since = this.syncedAt();
    try {
      await this.store.refreshTrackers();
      const page = await this.load(this.request(), true);
      if (!page) return;
      const items = this.listItems();
      const fresh = items.filter((i) => !before.has(`${i.connectionId} ${i.key}`)).length;
      const news = fresh
        ? `${fresh} new`
        : since
          ? `nothing new since ${this.time.clock(since)}`
          : 'nothing new';
      this.toasts.show({
        tone: 'success',
        title: 'Ticket systems synced',
        body: `${plural(items.length)} from ${listOf(this.hosts())}, ${news}.`,
      });
    } finally {
      this.syncing.set(false);
    }
  }

  protected openIssue(e: Event, issue: Issue): void {
    e.preventDefault();
    void openTrackerPage(this.desktop, this.toasts, issue.connectionId, issue.url);
  }
}
