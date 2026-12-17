import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, effect, inject, input, linkedSignal, signal, untracked, viewChild, viewChildren } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Issue, IssueSprint, Run, trackerHost } from '../../core/api/development.api';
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
import { StatusGroup, compareSprints, inTaskList, statusGroup, statusTone } from './issues.data';
import { GwNewIssue } from './new-issue';
import { TasksPage } from './tasks.page';
import { OPEN_SECTIONS, SECTION_VIEWS, SectionView, TaskSection, TaskSectionFolds, openSprint, sectionMeta, sectionOf, sectionView,
  sprintGroups, sprintId, sprintProjects, sprintWhen } from './task-sections';
import { problem } from './trackers.data';
import { issueId, onJiraRefresh } from './issue-refresh';
import { DoneWorkspaceIssues, WorkspaceIssues } from './workspace-issues';

type Pane = 'list' | 'chat' | 'details';
type IssueRef = Pick<Issue, 'connectionId' | 'key'>;

/**
 * An issue in review or done: its run's finished work no longer waits for the person, who handed it on. A question or
 * an approval still stops the run until it is answered.
 */
function settledGroup(group: StatusGroup): boolean {
  return group === 'review' || group === 'done';
}

/** Whether an issue is in the sprints a Sprint filter keeps: `current`, `none` or one sprint's id. */
function inSprint(issue: Issue, filter: string): boolean {
  const sprint = openSprint(issue);
  if (filter === 'current') return sprint?.state === 'active';
  if (filter === 'none') return !sprint;
  return !!sprint && sprintId(issue.connectionId, sprint) === filter;
}

@Component({
  selector: 'gw-task-workspace-page',
  imports: [NgTemplateOutlet, RouterLink, GwIcon, GwDialog, GwDialogClose, GwMenu, GwMenuTrigger, GwSearchClearButton, GwNewIssue, TaskWorkspaceResize, TaskPage, TasksPage],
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
  /**
   * The view: `work`, `review`, `next`, `later` or `done`; All, every section but Done, without it. Links from before
   * the sections name `todo` (Up next) and `progress` (In work).
   */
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
  // Direct task links reuse this workspace. Reveal the new chat even when the list covered the previous one.
  protected readonly pane = linkedSignal({
    source: () => [this.connection(), this.key()], computation: (): Pane => 'chat',
  });
  protected readonly query = signal('');
  protected readonly attentionOnly = signal(false);
  protected readonly siteFilter = linkedSignal({
    source: () => this.store.connections(),
    computation: (connections, previous): string =>
      connections?.some(site => site.id === previous?.value) ? previous!.value : '',
  });
  protected readonly typeFilter = signal('');
  /** `current` (every running sprint), `none` (no open sprint) or one sprint's {@link sprintId}. */
  protected readonly sprintFilter = signal('');
  protected readonly views = SECTION_VIEWS.filter(view => !view.menu);
  /** How many toggles fit on one line before More views; the others move to the top of its menu, in order. */
  protected readonly fitting = signal(this.views.length);
  /** Later is a view while a task can be later: while one of the list's tasks is in a sprint. */
  protected readonly menuViews = computed(() => [...this.views.slice(this.fitting()),
    ...SECTION_VIEWS.filter(view => view.menu && (view.id !== 'later' || this.planned().size > 0))]);
  protected readonly statusView = computed<SectionView>(() => sectionView(this.status()));
  private readonly folds = inject(TaskSectionFolds);
  /** Sections folded during the current search or filtering; every other section with a match is open meanwhile. */
  private readonly searchFolded = linkedSignal<boolean, ReadonlySet<TaskSection>>({
    source: () => this.narrowing(), computation: () => new Set() });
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
  private readonly baseRows = computed(() => {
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
      const state = opening && runStatus(opening, group === 'done');
      // The status is never a reason by itself: finished work on an issue in review or done waits for nothing.
      const attention = opening && needsYouOn(opening, settledGroup(group)) ? state : null;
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
    });
  });
  /** The projects that plan in sprints, as the open list shows them. */
  protected readonly planned = computed(() =>
    sprintProjects(this.baseRows().filter(row => row.group !== 'done').map(row => row.issue)));
  /** Every task with its section and open sprint, in the ticket system's order. */
  protected readonly rows = computed(() => {
    const planned = this.planned();
    return this.baseRows().map(row => ({ ...row, sprint: openSprint(row.issue),
      section: sectionOf(row.issue, !!row.attention || row.working, planned) }));
  });
  protected readonly types = computed(() => [...new Set(this.rows().map(row => row.type))].sort());
  private inView(section: TaskSection, view: SectionView): boolean {
    return view === 'open' ? section !== 'done' : section === view;
  }
  /** A buffered issue's section, as its row will have it. */
  private bufferedSection(issue: Issue): TaskSection {
    const run = openingRun(this.runsByIssue().get(issueId(issue)) ?? []);
    const active = !!run && (needsYouOn(run, settledGroup(statusGroup(issue))) || run.state === 'working' ||
      run.state === 'starting' || inBackground(run));
    return sectionOf(issue, active, this.planned());
  }
  private bufferedInView(view: SectionView): readonly Issue[] {
    const listing = view === 'done' ? this.doneListing : this.listing;
    return listing.bufferedIssues().filter(issue =>
      (view === 'done' || inTaskList(issue, 'mine')) && this.inView(this.bufferedSection(issue), view));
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
    return new Map(SECTION_VIEWS.map(view => {
      if (view.id === 'done' && !this.doneRead()) return [view.id, ''];
      const count = rows.filter(row => this.inView(row.section, view.id)).length;
      const listing = view.id === 'done' ? this.doneListing : this.listing;
      const more = listing.hasCursor() || this.unread() || this.bufferedInView(view.id).some(issue => !shown.has(issueId(issue)));
      return [view.id, `${count}${more ? '+' : ''}`];
    }));
  });
  /**
   * The view's tasks in the order the list shows them: by section; In work leads with the tasks that need you, then
   * those an agent works on; Up next and Later go by sprint. Each keeps the ticket system's order otherwise.
   */
  protected readonly inThisView = computed(() => {
    const view = this.statusView();
    const rows = this.rows().filter(row => this.inView(row.section, view));
    const rank = (row: { readonly attention: unknown; readonly working: boolean }) => row.attention ? 0 : row.working ? 1 : 2;
    return [...OPEN_SECTIONS, 'done' as const].flatMap(section => {
      const members = rows.filter(row => row.section === section);
      if (section === 'work') return members.sort((a, b) => rank(a) - rank(b));
      return (section === 'next' || section === 'later') && this.planned().size
        ? sprintGroups(section, members).flatMap(group => group.rows) : members;
    });
  });
  private readonly matchesFilters = computed(() => {
    const text = this.query().trim().toLowerCase();
    const attentionOnly = this.attentionOnly();
    const site = this.siteFilter();
    const type = this.typeFilter();
    const sprint = this.sprintFilter();
    return (issue: Issue, attention: boolean) => (!attentionOnly || attention) && (!site || issue.connectionId === site) &&
      (!sprint || inSprint(issue, sprint)) && (!type || (issue.type || 'Issue') === type) &&
      (!text || `${issue.key} ${issue.title}`.toLowerCase().includes(text));
  });
  /** The first later sprint of each project is its next one. */
  private readonly nextSprints = computed(() => {
    const first = new Map<string, { id: string; sprint: IssueSprint }>();
    for (const row of this.rows()) {
      if (row.sprint?.state !== 'future') continue;
      const project = JSON.stringify([row.issue.connectionId, row.issue.projectKey]);
      const known = first.get(project);
      if (!known || compareSprints(row.sprint, known.sprint) < 0) {
        first.set(project, { id: sprintId(row.issue.connectionId, row.sprint), sprint: row.sprint });
      }
    }
    return new Set([...first.values()].map(next => next.id));
  });
  /** The open sprints of the open tasks, for the Sprint filter: running ones first, then by their start. */
  protected readonly sprintOptions = computed(() => {
    const seen = new Map<string, IssueSprint>();
    for (const row of this.rows()) if (row.sprint && row.section !== 'done') seen.set(sprintId(row.issue.connectionId, row.sprint), row.sprint);
    return [...seen].sort(([, a], [, b]) => compareSprints(a, b)).map(([id, sprint]) => ({ id, name: sprint.name,
      stage: sprint.state === 'active' ? 'current' : this.nextSprints().has(id) ? 'next' : 'future' }));
  });
  /** How Up next is ordered, said where it is true for every listed ticket system. */
  protected readonly orderNote = computed(() => {
    const sources = this.sources();
    if (sources.length && sources.every(c => c.kind === 'jira' && !c.settings['issueJql'])) return 'In Jira order';
    if (sources.length && sources.every(c => c.kind !== 'jira' && !c.settings['issueJql'])) return 'Recently updated first';
    return '';
  });
  protected readonly filtered = computed(() => {
    const matches = this.matchesFilters();
    return this.inThisView().filter(row => matches(row.issue, !!row.attention));
  });
  /**
   * The sections the list shows, each with its matching tasks. All opens the first section with tasks and the one of
   * the opened task; the person's own unfolding or folding lasts the session; a search or filter opens every section
   * with a match while it lasts. A view of one section shows it whole, under a heading that folds nothing.
   */
  protected readonly sections = computed(() => {
    const view = this.statusView();
    const foldable = view === 'open';
    const ids: readonly TaskSection[] = foldable ? OPEN_SECTIONS : [view as TaskSection];
    const matches = this.matchesFilters();
    const narrowing = this.narrowing();
    const chosen = this.folds.chosen();
    const searchFolded = this.searchFolded();
    const selected = this.selected();
    const opened = selected && this.rows().find(row =>
      row.issue.connectionId === selected.connectionId && row.issue.key === selected.key)?.section;
    const built = ids.map(id => {
      const members = this.inThisView().filter(row => row.section === id);
      return { id, total: members.length, rows: members.filter(row => matches(row.issue, !!row.attention)) };
    }).filter(section => section.rows.length);
    const first = built[0]?.id;
    const date = (iso: string) => this.time.date(iso);
    return built.map(({ id, total, rows }) => {
      const choice = chosen[id];
      const expanded = !foldable || (narrowing ? !searchFolded.has(id) : choice ? choice === 'open' : id === first || id === opened);
      const groups = (id === 'next' || id === 'later') && this.planned().size ? sprintGroups(id, rows).map(group => {
        const sprint = group.sprint;
        if (!sprint) {
          const names = group.projects;
          return { id: group.id, kind: group.kind, rows: group.rows, title: group.kind === 'no-sprint' ? 'Without a sprint' : 'Backlog',
            current: false, badge: null, when: names.join(', '), range: '', why: group.kind === 'no-sprint'
              ? `None of your tasks in ${names.join(' or ')} is in a sprint, so their tasks to do are up next.`
              : `${names.join(' and ')} ${names.length === 1 ? 'plans' : 'plan'} in sprints, and these tasks aren’t in one yet.` };
        }
        const current = sprint.state === 'active';
        return { id: group.id, kind: group.kind, rows: group.rows, title: sprint.name, current,
          badge: current ? 'Current sprint' : this.nextSprints().has(group.id) ? 'Next sprint' : 'Future sprint',
          when: sprintWhen(sprint, this.time.now(), date),
          range: sprint.startDate && sprint.endDate ? `${date(sprint.startDate)} – ${date(sprint.endDate)}` : '', why: '' };
      }) : null;
      return { ...sectionMeta(id), id, total, rows, groups, expanded, foldable,
        waiting: id === 'work' ? rows.filter(row => row.attention).length : 0, note: id === 'next' ? this.orderNote() : '' };
    });
  });
  /** Tasks the search and filters find in other sections while the shown view has none. */
  protected readonly elsewhere = computed(() => {
    const view = this.statusView();
    if (view === 'open' || view === 'done' || this.filtered().length || !this.narrowing()) return 0;
    const matches = this.matchesFilters();
    return this.rows().filter(row => row.section !== 'done' && matches(row.issue, !!row.attention)).length;
  });
  protected readonly more = computed(() => {
    const view = this.statusView();
    const shown = new Set(this.rows().map(row => row.id));
    const matches = this.matchesFilters();
    return this.bufferedInView(view).some(issue => {
      const id = issueId(issue);
      if (shown.has(id)) return false;
      const run = openingRun(this.runsByIssue().get(id) ?? []);
      return matches(issue, !!run && needsYouOn(run, settledGroup(statusGroup(issue))));
    });
  });
  protected readonly filterTags = computed(() => {
    const tags = [];
    if (this.attentionOnly()) tags.push({ key: 'attention', label: 'Needs you',
      removeLabel: 'Remove Needs you filter', clear: () => this.attentionOnly.set(false) });
    const site = this.siteFilter() && this.sources()[0];
    if (site) tags.push({ key: 'site', label: site.name,
      removeLabel: `Remove ticket system filter: ${site.name}`, clear: () => this.siteFilter.set('') });
    const sprint = this.sprintFilter();
    if (sprint) {
      const label = sprint === 'current' ? 'Current sprint' : sprint === 'none' ? 'Not in a sprint'
        : this.sprintOptions().find(option => option.id === sprint)?.name ?? 'Sprint';
      tags.push({ key: 'sprint', label, removeLabel: `Remove sprint filter: ${label}`, clear: () => this.sprintFilter.set('') });
    }
    const type = this.typeFilter();
    if (type) tags.push({ key: 'type', label: type,
      removeLabel: `Remove issue type filter: ${type}`, clear: () => this.typeFilter.set('') });
    return tags;
  });
  private readonly removeButtons = viewChildren<ElementRef<HTMLButtonElement>>('removeFilterButton');
  protected readonly filterLabel = computed(() => this.filterTags().length
    ? 'Filter tasks, ' + this.filterTags().map(tag => tag.label).join(' · ') : 'Filter tasks');
  protected readonly narrowing = computed(() => !!(this.query().trim() || this.filterTags().length));
  protected readonly emptyView = computed(() => sectionMeta(this.statusView()));
  /** The opened issue as the list has it: the task page's header shows it until the issue is read. */
  protected readonly listedIssue = computed(() => {
    const [connection, key] = [this.connection(), this.key()];
    const row = connection && key ? this.rows().find(row => row.issue.connectionId === connection && row.issue.key === key) : null;
    return row && row.issue.status !== 'Unavailable' ? row.issue : null;
  });
  // Creating the first ticket should populate the list without opening its detail.
  private readonly keepUnselected = linkedSignal({ source: this.key, computation: () => false });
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
    if (this.keepUnselected()) return null;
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

  protected onCreated(): void {
    if (!this.selected()) this.keepUnselected.set(true);
    this.listing.refresh();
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
      if (pane === 'chat' && this.host.nativeElement.querySelector('#tk-reply-text:focus, #tk-waiting:focus')) return;
      const target = { list: '#work-search', chat: '#work-title', details: '#work-details-title' }[pane];
      this.host.nativeElement.querySelector<HTMLElement>(target)?.focus();
    }, { injector: this.injector });
  }

  protected showView(view: SectionView): void {
    if (view === this.statusView()) return;
    void this.router.navigate([], { relativeTo: this.route, replaceUrl: true, queryParamsHandling: 'merge',
      queryParams: { status: view === 'open' ? null : view }, preserveFragment: true });
  }

  protected removeFilter(index: number, search: HTMLInputElement): void {
    const buttons = this.removeButtons();
    this.filterTags()[index].clear();
    (buttons[index + 1]?.nativeElement ?? buttons[index - 1]?.nativeElement ?? search).focus();
  }

  /** Unfolds or folds a section: for the session, or for the current search while one narrows the list. */
  protected toggleSection(section: { readonly id: TaskSection; readonly expanded: boolean }): void {
    if (this.narrowing()) {
      this.searchFolded.update(folded => {
        const next = new Set(folded);
        if (section.expanded) next.add(section.id);
        else next.delete(section.id);
        return next;
      });
    } else {
      this.folds.choose(section.id, !section.expanded);
    }
  }

  /** Clear search and filters: back to All, the view Tasks opens on. */
  protected clearFilters(): void {
    this.query.set(''); this.siteFilter.set(''); this.typeFilter.set(''); this.sprintFilter.set('');
    this.attentionOnly.set(false);
    this.showView('open');
    this.host.nativeElement.querySelector<HTMLElement>('#work-search')?.focus();
  }
}
