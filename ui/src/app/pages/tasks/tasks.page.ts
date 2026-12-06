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
  StartChoice,
  inProgress,
  needsYou,
  runOfIssue,
  startChoices,
} from '../task/task.data';
import { GwAgentsAtWork, RunCard, planLine, runCard } from './agents-at-work';
import { groupIssues, inTaskList, issueKind, priorityMark } from './issues.data';
import { GwNewIssue } from './new-issue';
import { GwIssueAssignee } from './issue-assignee';
import { GwIssueStatus } from './issue-status';
import { KIT_KINDS, kitKind, kitKindInfo, listOf, openTrackerPage, problem } from './trackers.data';
import { appAnchor } from '../clients/clients-view';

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

const plural = (n: number) => `${n} ${n === 1 ? 'ticket' : 'tickets'}`;

/** Tasks groups current work by sprint and lists released tickets in tracker search order. */
@Component({
  selector: 'gw-tasks-page',
  imports: [NgTemplateOutlet, RouterLink, GwIcon, GwMenu, GwMenuTrigger, GwClientMark, GwSearchClearButton, GwNewIssue, GwIssueAssignee, GwIssueStatus, GwAgentsAtWork],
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
    /* "1 of 2 runs" wraps as one, after its dot, in the narrow Agent column. */
    .run-of { white-space: nowrap; }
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
  /** Where a working run is, on its issue's row: "Writing the brief". */
  protected readonly plan = planLine;
  /** An agent's row on AI apps, where its accounts are. */
  protected readonly appAnchor = appAnchor;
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
  /** Filter the visible rows as the person types. The other lists also search the tracker's full text. */
  protected readonly query = signal('');
  private readonly pageSearch = signal('');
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
  /** A changed connection or saved filter must discard the previous list, even in the merged view. */
  private readonly view = computed(() => {
    const id = this.connectionId();
    const connections = this.connections().filter(c => !id || c.id === id);
    return JSON.stringify([this.scope(), this.sort(), connections.map(c => [c.id, c.version, c.state])]);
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
    const input = this.query().trim().toLowerCase();
    // A tracker can match text outside the title, including a description absent from list rows.
    const text = this.scope() === 'mine' || this.pageSearch() !== input ? input : '';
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
  /** Count the tickets in the local preview. A live page with a cursor has no known total. */
  protected readonly counter = computed(() =>
    this.page() && !this.page()!.next ? this.total() : null,
  );
  protected readonly countText = computed(() => {
    if (!this.page()) return '';
    const shown = this.rows().length;
    if (this.scope() === 'mine')
      return this.query().trim() ? `${shown} of ${plural(this.total())}` : plural(this.total());
    return this.query().trim() ? `${shown} found` : plural(shown);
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
  /** The header counts the runs shown in Agents at work. */
  protected readonly working = computed(() => (this.store.runs() ?? []).filter(inProgress));
  protected readonly needYou = computed(() => this.working().filter(needsYou).length);
  /** "3 runs, 2 need you". */
  protected readonly runsText = computed(() => {
    const n = this.working().length;
    const need = this.needYou();
    return `${n} ${n === 1 ? 'run' : 'runs'}${need ? `, ${need} ${need === 1 ? 'needs' : 'need'} you` : ''}`;
  });

  protected readonly agentTiles = computed(() =>
    (this.store.agents() ?? []).map((agent) => ({
      agent,
      name: agentName(agent),
      status: agentStatus(agent),
    })),
  );

  constructor() {
    this.destroy.onDestroy(() => {
      clearTimeout(this.typing);
      ++this.reads;
    });
    void this.store.load();
    void this.store.loadRuns();
    let lastView: string | undefined;
    effect(() => {
      const view = this.view();
      const request = this.request();
      const connected = this.inUse();
      untracked(() => {
        if (lastView !== view) {
          this.page.set(null);
          this.syncedAt.set(null);
          ++this.reads;
          lastView = view;
        }
        if (connected) void this.load(request, true);
      });
    });
    // Queue the ticket list first. Project defaults for the Start agent buttons require tracker calls.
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
    void this.load(this.request());
  }

  protected async onStatusChanged(change: Promise<Issue | null>, row: HTMLTableRowElement): Promise<void> {
    const updated = await change;
    if (!updated || this.destroy.destroyed) return;
    if (!row.isConnected) {
      // The write finished after the user switched lists or collapsed the originating sprint.
      if (this.inUse()) await this.load(this.request());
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
      await this.load(this.request());
    }
    if (hadFocus && this.host.isConnected) {
      afterNextRender(() => {
        if (!row.isConnected && doc.activeElement === doc.body) {
          this.host.querySelector<HTMLInputElement>('input[name="tk-scope"]:checked')?.focus();
        }
      }, { injector: this.injector });
    }
  }

  private runCard(run: Run): RunCard {
    return runCard(run, this.store.agents(), this.store.runs());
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

  private async readCached(request: IssueQuery, read: number, previous?: IssuePage): Promise<void> {
    const cached = await this.api.cachedIssues(request).catch(() => null);
    if (read !== this.reads) return;
    // A second view may have refreshed this list. Retry a cursor only after the same rows.
    const sameRows = previous && cached && previous.items.length === cached.items.length &&
      cached.items.every((issue, i) => issue.key === previous.items[i].key && issue.connectionId === previous.items[i].connectionId);
    const next = sameRows ? previous.next : null;
    this.page.set(cached?.syncedAt ? { items: cached.items, next, failed: [] } : null);
    this.pageSearch.set(request.q?.toLowerCase() ?? '');
    this.syncedAt.set(cached?.syncedAt ?? null);
  }

  private async load(request: IssueQuery, preview = false): Promise<IssuePage | null> {
    const read = ++this.reads;
    this.loading.set(true);
    this.loadingMore.set(false);
    this.error.set(null);
    if (preview) {
      await this.readCached(request, read);
      if (read !== this.reads) return null;
    }
    try {
      const page = await this.api.issues(request);
      if (read !== this.reads) return null;
      this.page.set(page);
      this.pageSearch.set(request.q?.toLowerCase() ?? '');
      if (!page.failed.length) this.syncedAt.set(new Date(this.time.now()).toISOString());
      return page;
    } catch (e) {
      if (read !== this.reads) return null;
      // A rejected credential or removed connection invalidates its snapshot in the core.
      await this.readCached(request, read);
      if (read === this.reads) this.error.set(problem(e, 'The tickets didn’t load'));
      return null;
    } finally {
      if (read === this.reads) this.loading.set(false);
    }
  }

  protected setScope(scope: Scope): void {
    clearTimeout(this.typing);
    this.asked.set(this.query().trim());
    this.scope.set(scope);
  }

  protected onSearch(value: string): void {
    this.query.set(value);
    clearTimeout(this.typing);
    if (this.scope() !== 'mine') {
      this.typing = setTimeout(() => this.asked.set(value.trim()), SEARCH_DELAY_MS);
    }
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
    await this.load(this.request());
  }

  protected async more(): Promise<void> {
    const page = this.page();
    if (!page?.next || this.loading() || this.loadingMore()) return;
    const read = this.reads;
    const request = this.request();
    this.loadingMore.set(true);
    try {
      const next = await this.api.issues({ ...request, cursor: page.next });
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
      if (read !== this.reads) return;
      await this.readCached(request, read, page);
      if (read === this.reads) {
        const p = problem(e, 'More tickets didn’t load');
        if (this.page()) this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
        else this.error.set(p);
      }
    } finally {
      if (read === this.reads) this.loadingMore.set(false);
    }
  }

  protected async sync(): Promise<void> {
    if (this.syncing() || this.loading()) return;
    this.syncing.set(true);
    const read = this.reads;
    const view = this.view();
    const before = new Set(this.listItems().map((i) => `${i.connectionId} ${i.key}`));
    const since = this.syncedAt();
    try {
      await this.store.refreshTrackers();
      if (read !== this.reads || view !== this.view()) return;
      const page = await this.load(this.request());
      if (!page || page.failed.length) return;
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
