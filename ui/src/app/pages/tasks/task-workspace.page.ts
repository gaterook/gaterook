import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, effect, inject, input, linkedSignal, signal, untracked, viewChild, viewChildren } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Issue, Run, trackerHost } from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { KnownIssues } from '../../core/stores/known-issues.store';
import { TimeService } from '../../core/time/time.service';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { clientName } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { GwSearchClearButton } from '../../kit/search';
import { TaskWorkspaceResize } from '../task/task-workspace-resize';
import { inBackground, needsYouOn, openingRun, inProgress, runStatus } from '../task/task.data';
import { TaskPage } from '../task/task.page';
import { STATUS_VIEWS, StatusView, inTaskList, statusGroup, statusTone } from './issues.data';
import { GwNewIssue } from './new-issue';
import { TasksPage } from './tasks.page';
import { problem } from './trackers.data';
import { issueId, onJiraRefresh } from './issue-refresh';
import { DoneWorkspaceIssues, WorkspaceIssues } from './workspace-issues';

type Pane = 'list' | 'chat' | 'details';
type IssueRef = Pick<Issue, 'connectionId' | 'key'>;

@Component({
  selector: 'gw-task-workspace-page',
  imports: [RouterLink, GwIcon, GwDialog, GwDialogClose, GwMenu, GwMenuTrigger, GwSearchClearButton, GwNewIssue, TaskWorkspaceResize, TaskPage, TasksPage],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { style: 'display: contents' },
  templateUrl: './task-workspace.page.html',
})
export class TaskWorkspacePage {
  readonly connection = input<string>();
  readonly key = input<string>();
  readonly run = input<string>();
  readonly agent = input<string>();
  readonly account = input<string>();
  readonly view = input<string>();
  readonly dialog = input<string>();
  readonly where = input<string>();
  /** The status view: `todo`, `progress`, `review` or `done`; All, every issue that isn't done, without it. */
  readonly status = input<string>();

  protected readonly store = inject(DevelopmentStore);
  protected readonly listing = inject(WorkspaceIssues);
  protected readonly doneListing = inject(DoneWorkspaceIssues);
  /** Issues of active work that the lists leave out, read one by one, and the one opened. */
  private readonly known = inject(KnownIssues);
  protected readonly time = inject(TimeService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly destroy = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly newIssue = viewChild(GwNewIssue);
  protected readonly pane = signal<Pane>('chat');
  protected readonly query = signal('');
  protected readonly attentionOnly = signal(false);
  protected readonly siteFilter = linkedSignal({
    source: () => this.store.connections(),
    computation: (connections, previous): string =>
      connections?.some(site => site.id === previous?.value) ? previous!.value : '',
  });
  protected readonly typeFilter = signal('');
  protected readonly views = STATUS_VIEWS.filter(view => !view.menu);
  /** How many toggles fit on one line before More views; the others move to the top of its menu, in order. */
  protected readonly fitting = signal(this.views.length);
  protected readonly menuViews = computed(() => [...this.views.slice(this.fitting()), ...STATUS_VIEWS.filter(view => view.menu)]);
  protected readonly statusView = computed<StatusView>(() =>
    STATUS_VIEWS.find(view => view.id === this.status() && view.id !== 'open')?.id ?? 'open');
  /** The shown view if it is under More views, which is then pressed and named after it. */
  protected readonly menuView = computed(() => this.menuViews().find(view => view.id === this.statusView()) ?? null);
  private readonly viewsRow = viewChild<ElementRef<HTMLElement>>('statusViews');
  /** The list whose pages and sync the footer and Load more speak of: the done issues under Done. */
  protected readonly shownListing = computed(() => this.statusView() === 'done' ? this.doneListing : this.listing);
  protected readonly catalog = computed(() => this.view() === 'catalog' ||
    (this.store.connections()?.length === 0 && !this.key()));
  protected readonly connections = computed(() => this.store.connections() ?? []);
  private readonly defaultSites = computed(() => {
    const all = this.connections();
    const jira = all.filter(site => site.kind === 'jira');
    return jira.length ? jira : all;
  });
  protected readonly defaultLabel = computed(() => [...new Set(this.defaultSites().map(c => c.label))].join(' · ') || 'ticket');
  protected readonly sources = computed(() => {
    const chosen = this.connections().find(site => site.id === this.siteFilter());
    return chosen ? [chosen] : this.defaultSites();
  });
  protected readonly sourceLabel = computed(() => {
    const labels = new Set(this.sources().map(c => c.label));
    const pinned = this.connections().find(c => c.id === this.connection() && this.key());
    if (pinned && !this.siteFilter()) labels.add(pinned.label);
    return [...labels].join(' · ') || 'Ticket systems';
  });
  protected readonly listLabel = computed(() => {
    if (this.sources().some(c => c.settings['issueJql'])) return 'Saved filter';
    const assigned = new Set(this.siteIssues().map(issueId));
    return this.rows().some(row => !assigned.has(row.id)) ? 'My workspace' : 'Assigned to me';
  });
  protected readonly hostName = trackerHost;
  protected readonly connectionError = computed(() => this.store.connections() === null && this.store.trackersError()
    ? problem(this.store.trackersError(), 'Ticket systems did not load').detail : null);
  protected readonly sourcesReady = computed(() => this.sources().length > 0 &&
    this.sources().every(c => this.listing.sites().has(c.id) && this.listing.sites().get(c.id)!.pending !== 'sync'));
  protected readonly pending = computed(() => this.store.connections() === null && !this.connectionError() ||
    [...this.shownListing().sites().values()].some(site => site.pending));
  protected readonly errors = computed(() => [...this.shownListing().sites().values()].flatMap(site => site.error ? [site.error] : []));
  protected readonly synced = computed(() => [...this.shownListing().sites().values()].map(site => site.syncedAt)
    .filter((at): at is string => !!at).sort()[0]);
  private readonly siteIssues = computed(() => this.listing.shownIssues().filter(issue => inTaskList(issue, 'mine')));
  /** Read once Done is shown; until then the done issues known are those with runs. */
  private readonly doneIssues = computed(() => this.doneListing.shownIssues().filter(issue => statusGroup(issue) === 'done'));
  private readonly doneRead = computed(() => this.doneListing.sites().size > 0 &&
    [...this.doneListing.sites().values()].every(site => site.pending !== 'sync' && !site.error));
  private readonly runsByIssue = computed(() => {
    const groups = new Map<string, Run[]>();
    for (const run of this.store.runs() ?? []) {
      if (run.state === 'discarded') continue;
      const id = issueId(run);
      const group = groups.get(id) ?? [];
      group.push(run);
      groups.set(id, group);
    }
    return groups;
  });
  /** Active work can be on someone else's ticket or on a later page of the saved Jira search. */
  private readonly active = computed(() => {
    const sourceIds = new Set(this.sources().map(c => c.id));
    return [...this.runsByIssue().values()].filter(runs => sourceIds.has(runs[0].connectionId) && runs.some(inProgress))
      .map(runs => runs[0]);
  });
  protected readonly rows = computed(() => {
    const issues = new Map(this.siteIssues().map(issue => [issueId(issue), issue]));
    for (const issue of this.doneIssues()) {
      const id = issueId(issue);
      if (!issues.has(id)) issues.set(id, issue);
    }
    const opened: IssueRef | null = this.connection() && this.key() ? { connectionId: this.connection()!, key: this.key()! } : null;
    const selected = opened ? issueId(opened) : '';
    for (const ref of opened ? [...this.active(), opened] : this.active()) {
      const id = issueId(ref);
      const issue = issues.has(id) ? null : this.known.issue(ref);
      if (issue) issues.set(id, issue);
    }
    // A locally known running task stays reachable while its remote Jira fields are unavailable. Until its read
    // answers, its row would only guess at the status: the counts say that more may come instead.
    for (const run of this.active()) {
      const id = issueId(run);
      const source = this.connections().find(c => c.id === run.connectionId);
      if (issues.has(id) || (source?.state === 'connected' && !this.known.failed(run))) continue;
      issues.set(id, { connectionId: run.connectionId, key: run.key, title: run.title,
        type: 'Unknown', status: 'Unavailable', priority: null, assignee: null, url: run.url ?? '', updatedAt: run.updatedAt });
    }
    const duplicateKeys = new Set<string>();
    const keys = new Set<string>();
    for (const issue of issues.values()) {
      if (keys.has(issue.key)) duplicateKeys.add(issue.key);
      keys.add(issue.key);
    }
    return [...issues.entries()].map(([id, issue]) => {
      const runs = this.runsByIssue().get(id) ?? [];
      // Activity represents the whole issue. An explicitly selected run still owns the plan readout.
      const opening = openingRun(runs);
      const group = issue.status === 'Unavailable' ? 'progress' : statusGroup(issue);
      const done = group === 'done';
      const state = opening && runStatus(opening, done);
      // The status is never a reason by itself: a done issue's finished work waits for nothing.
      const attention = opening && needsYouOn(opening, done) ? state : null;
      const working = !attention && !!opening && (opening.state === 'working' || opening.state === 'starting'
        || inBackground(opening));
      const activityLabel = opening && state ? `${clientName(opening.agent)} · ${state.label}` : '';
      const run = (id === selected && this.run() ? runs.find(r => r.id === this.run()) : null) ?? opening;
      const plan = run?.plan?.total ? run.plan : null;
      const shortPlan = !this.store.runs() ? (this.store.runsError() ? 'Unknown' : 'Loading') :
        !run ? 'No run' : run.state === 'starting' ? 'Planning' : 'No plan';
      const planText = plan ? `${plan.done}/${plan.total}` : shortPlan;
      const planHint = plan ? `${plan.done} of ${plan.total} AI plan steps complete` : {
        Unknown: 'Runs could not be loaded', Loading: 'Loading runs', 'No run': 'No run yet',
        Planning: 'Starting the agent', 'No plan': 'No plan reported',
      }[shortPlan];
      const site = this.connections().find(c => c.id === issue.connectionId);
      const type = issue.type || 'Issue';
      const typeIcon = type.toLowerCase() === 'bug' ? 'bug' : type.toLowerCase() === 'story' ? 'bookmark' : 'square-check';
      return { id, issue, type, typeIcon, tone: issue.status === 'Unavailable' ? 'neutral' : statusTone(issue), group,
        attention, working, activityLabel, plan, planText, planHint, host: site ? trackerHost(site.baseUrl) : '', duplicate: duplicateKeys.has(issue.key) };
    }).sort((a, b) => Number(!!b.attention) - Number(!!a.attention));
  });
  protected readonly types = computed(() => [...new Set(this.rows().map(row => row.type))].sort());
  private inView(group: StatusView, view: StatusView): boolean {
    return view === 'open' ? group !== 'done' : group === view;
  }
  private bufferedInView(view: StatusView): readonly Issue[] {
    const listing = view === 'done' ? this.doneListing : this.listing;
    return listing.bufferedIssues().filter(issue =>
      (view === 'done' || inTaskList(issue, 'mine')) && this.inView(statusGroup(issue), view));
  }
  /** Active work whose issue is still being read: it has no row yet, and any view may get it. */
  private readonly unread = computed(() => {
    const shown = new Set(this.rows().map(row => row.id));
    return this.active().some(run => !shown.has(issueId(run)));
  });
  /** Each view's count; Done's once read, and a + while its list may still add tasks to the view. */
  protected readonly viewCounts = computed(() => {
    const rows = this.rows();
    const shown = new Set(rows.map(row => row.id));
    return new Map(STATUS_VIEWS.map(view => {
      if (view.id === 'done' && !this.doneRead()) return [view.id, ''];
      const count = rows.filter(row => this.inView(row.group, view.id)).length;
      const listing = view.id === 'done' ? this.doneListing : this.listing;
      const more = listing.hasCursor() || this.unread() || this.bufferedInView(view.id).some(issue => !shown.has(issueId(issue)));
      return [view.id, `${count}${more ? '+' : ''}`];
    }));
  });
  protected readonly inThisView = computed(() => this.rows().filter(row => this.inView(row.group, this.statusView())));
  private readonly matchesFilters = computed(() => {
    const text = this.query().trim().toLowerCase();
    const attentionOnly = this.attentionOnly();
    const site = this.siteFilter();
    const type = this.typeFilter();
    return (issue: Issue, attention: boolean) => (!attentionOnly || attention) && (!site || issue.connectionId === site) &&
      (!type || (issue.type || 'Issue') === type) && (!text || `${issue.key} ${issue.title}`.toLowerCase().includes(text));
  });
  protected readonly filtered = computed(() => {
    const matches = this.matchesFilters();
    return this.inThisView().filter(row => matches(row.issue, !!row.attention));
  });
  protected readonly more = computed(() => {
    const view = this.statusView();
    const shown = new Set(this.rows().map(row => row.id));
    const matches = this.matchesFilters();
    return this.bufferedInView(view).some(issue => {
      const id = issueId(issue);
      if (shown.has(id)) return false;
      const run = openingRun(this.runsByIssue().get(id) ?? []);
      return matches(issue, !!run && needsYouOn(run, view === 'done'));
    });
  });
  protected readonly filterTags = computed(() => {
    const tags = [];
    if (this.attentionOnly()) tags.push({ key: 'attention', label: 'Needs you',
      removeLabel: 'Remove Needs you filter', clear: () => this.attentionOnly.set(false) });
    const site = this.siteFilter() && this.sources()[0];
    if (site) tags.push({ key: 'site', label: site.name,
      removeLabel: `Remove ticket system filter: ${site.name}`, clear: () => this.siteFilter.set('') });
    const type = this.typeFilter();
    if (type) tags.push({ key: 'type', label: type,
      removeLabel: `Remove issue type filter: ${type}`, clear: () => this.typeFilter.set('') });
    return tags;
  });
  private readonly removeButtons = viewChildren<ElementRef<HTMLButtonElement>>('removeFilterButton');
  protected readonly filterLabel = computed(() => this.filterTags().length
    ? 'Filter tasks, ' + this.filterTags().map(tag => tag.label).join(' · ') : 'Filter tasks');
  protected readonly narrowing = computed(() => !!(this.query().trim() || this.filterTags().length));
  protected readonly emptyView = computed(() => STATUS_VIEWS.find(view => view.id === this.statusView())!.empty);
  /** The opened issue as the list has it: the task page's header shows it until the issue is read. */
  protected readonly listedIssue = computed(() => {
    const [connection, key] = [this.connection(), this.key()];
    const row = connection && key ? this.rows().find(row => row.issue.connectionId === connection && row.issue.key === key) : null;
    return row && row.issue.status !== 'Unavailable' ? row.issue : null;
  });
  protected readonly selected = computed<IssueRef | null>(() => {
    const key = this.key();
    const connection = this.connection();
    if (key && connection) {
      // The detail can return before its connection metadata on a cold deep link.
      // Mount it once we can retain its authorized issue under the right connection version.
      return this.store.connections() || this.connectionError() ? { connectionId: connection, key } : null;
    }
    if (!this.sourcesReady()) return null;
    if (key) {
      const matches = this.rows().filter(row => row.issue.key === key);
      if (matches.length === 1) return matches[0].issue;
      return this.sources().length === 1 ? { connectionId: this.sources()[0].id, key } : null;
    }
    const first = (row: { readonly issue: Issue }) => !connection || row.issue.connectionId === connection;
    return (this.inThisView().find(first) ?? this.rows().find(first))?.issue ?? null;
  });

  constructor() {
    void this.store.load();
    void this.store.loadRuns();
    // The lists outlive the page. While it is open, an issue changed through GateRook syncs them at once.
    this.destroy.onDestroy(this.listing.attach());
    this.destroy.onDestroy(this.doneListing.attach());
    onJiraRefresh(() => {
      this.listing.refreshJira();
      this.doneListing.refreshJira();
    });
    effect(() => {
      const sources = this.catalog() ? [] : this.sources();
      untracked(() => this.listing.connect(sources));
    });
    // Done issues are read only while Done is shown: the open list leaves them out.
    effect(() => {
      const sources = this.catalog() || this.statusView() !== 'done' ? [] : this.sources();
      untracked(() => this.doneListing.connect(sources));
    });
    // A tracker cursor can lead to pages with no matches for the current view and filters.
    // Read ahead until a match is buffered, and reveal it automatically if the view is empty.
    effect(() => {
      const listing = this.shownListing();
      if (this.catalog() || this.pending() || this.sources().some(site => !listing.sites().has(site.id))) return;
      if (this.more()) {
        if (!this.filtered().length) untracked(() => listing.reveal());
      } else if (listing.hasCursor()) {
        untracked(() => listing.readAhead());
      }
    });
    // Read each active issue the lists leave out, unless a current read is known. Pages share these reads.
    effect(() => {
      if (!this.sourcesReady()) return;
      const listed = new Set(this.siteIssues().map(issueId));
      const selected = this.selected();
      if (selected) listed.add(issueId(selected)); // The detail pane already reads it.
      for (const run of this.active()) {
        const source = this.sources().find(c => c.id === run.connectionId);
        if (source?.state !== 'connected' || listed.has(issueId(run))) continue;
        untracked(() => void this.known.read(run).catch(() => undefined));
      }
    });
    effect(() => {
      const selected = this.selected();
      if (!this.catalog() && selected && (!this.connection() || !this.key()) && !this.dialog()) {
        void this.router.navigate([], { relativeTo: this.route, replaceUrl: true, queryParamsHandling: 'merge',
          queryParams: { connection: selected.connectionId, key: selected.key }, preserveFragment: true });
      }
    });
    effect(() => {
      if (this.catalog() || this.dialog() !== 'new-issue' || !this.store.connections()?.length) return;
      const where = this.where() ?? this.connection() ?? null;
      untracked(() => {
        void this.router.navigate([], { relativeTo: this.route, replaceUrl: true, queryParamsHandling: 'merge',
          queryParams: { dialog: null, where: null }, preserveFragment: true });
        afterNextRender(() => this.newIssue()?.open(null, where), { injector: this.injector });
      });
    });
    // Watch the toggles as well as the row: a count that gains a digit can push one out of it.
    effect(onCleanup => {
      const row = this.viewsRow()?.nativeElement;
      if (!row) return;
      const observer = new ResizeObserver(() => this.fitViews(row));
      observer.observe(row);
      for (const toggle of row.querySelectorAll(':scope > [data-view]')) observer.observe(toggle);
      onCleanup(() => observer.disconnect());
    });
  }

  private fitViews(row: HTMLElement): void {
    const width = row.getBoundingClientRect().width;
    if (!width) return;
    const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
    let used = row.querySelector('.gw-menu-host')!.getBoundingClientRect().width;
    let fitting = 0;
    for (const toggle of row.querySelectorAll(':scope > [data-view]')) {
      used += gap + toggle.getBoundingClientRect().width;
      // Half a pixel absorbs subpixel rounding of the measured widths.
      if (used > width + 0.5) break;
      fitting++;
    }
    this.fitting.set(fitting);
  }

  /** The task page read its issue: its row shows the same fields, and an off-list issue gets one. */
  protected rememberIssue(issue: Issue): void {
    const source = this.connections().find(c => c.id === issue.connectionId);
    if (!source || source.state !== 'connected') return;
    this.known.remember(issue);
    this.listing.updateIssue(issue);
    this.doneListing.updateIssue(issue);
  }

  protected select(issue: IssueRef): void {
    this.pane.set('chat');
    const current = this.selected();
    if (current?.connectionId !== issue.connectionId || current.key !== issue.key) {
      void this.router.navigate(['/tasks/task'], { queryParamsHandling: 'merge',
        queryParams: { connection: issue.connectionId, key: issue.key, run: null, agent: null, account: null } });
    }
    afterNextRender(() => {
      const queue = this.host.nativeElement.querySelector<HTMLElement>('.gw-split__list');
      if (!queue?.getClientRects().length) this.host.nativeElement.querySelector<HTMLElement>('#work-title')?.focus();
    }, { injector: this.injector });
  }

  protected showPane(pane: Pane): void {
    this.pane.set(pane);
    afterNextRender(() => {
      // The task may already have focused a specific destination, such as Staging.
      if (pane === 'details' && this.host.nativeElement.querySelector('#work-inspector :focus')) return;
      if (pane === 'chat' && this.host.nativeElement.querySelector('#tk-reply-text:focus')) return;
      const target = { list: '#work-search', chat: '#work-title', details: '#work-details-title' }[pane];
      this.host.nativeElement.querySelector<HTMLElement>(target)?.focus();
    }, { injector: this.injector });
  }

  protected showView(view: StatusView): void {
    if (view === this.statusView()) return;
    void this.router.navigate([], { relativeTo: this.route, replaceUrl: true, queryParamsHandling: 'merge',
      queryParams: { status: view === 'open' ? null : view }, preserveFragment: true });
  }

  protected removeFilter(index: number, search: HTMLInputElement): void {
    const buttons = this.removeButtons();
    this.filterTags()[index].clear();
    (buttons[index + 1]?.nativeElement ?? buttons[index - 1]?.nativeElement ?? search).focus();
  }

  /** Clear search and filters: back to All, the view Tasks opens on. */
  protected clearFilters(): void {
    this.query.set(''); this.siteFilter.set(''); this.typeFilter.set('');
    this.attentionOnly.set(false);
    this.showView('open');
    this.host.nativeElement.querySelector<HTMLElement>('#work-search')?.focus();
  }
}
