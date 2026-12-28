import { ticketIcons, initials, personTone } from './ticket-icons';
import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GwIcon } from '../../kit/icons';
import type { Project } from '../model';
import { AssistStore, type Idea } from '../assist/assist-store';
import { IdeaList, LookAround } from '../assist/ideas';
import { BusyButton } from '../parts';
import { runPath } from '../run-view';
import { placeOf } from '../work/work';
import { Finishing } from '../work/finish-window';
import { RowAction } from '../work/row-action';
import { nothing, unclosed } from '../work/stages';
import { WorkRow } from '../work/work-row';
import { NamedTickets } from './named-tickets';
import { SavedFilters } from './saved-filters';
import { SourceNotes } from './source-notes';
import { TaskFilter } from './task-filter';
import { RECENT, TicketsStore, limitText, providers } from './tickets-store';
import {
  TaskRun,
  TaskView,
  Field,
  type Names,
  empty,
  facets,
  groupTasks,
  nameOf,
  plansOf,
  projectNames,
  taskPage,
  signature,
  sprintName,
  tabs,
  toggle,
} from './task-view';

@Component({
  selector: 'gw-tasks',
  providers: [ticketIcons],
  templateUrl: './tasks.html',
  imports: [
    BusyButton,
    FormsModule,
    GwIcon,
    IdeaList,
    LookAround,
    NgTemplateOutlet,
    RowAction,
    SavedFilters,
    SourceNotes,
    TaskFilter,
    WorkRow,
  ],
  host: { '(window:keydown)': 'shortcut($event)' },
})
export class Tasks {
  readonly initials = initials;
  readonly personTone = personTone;
  readonly nameOf = nameOf;
  private readonly dates = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  dateRange(start: string, end: string) {
    if (!Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(end)))
      return 'Dates unavailable';
    return this.dates.formatRange(new Date(start), new Date(end));
  }
  readonly store = inject(TicketsStore);
  readonly view = inject(TaskView);
  readonly runs = input<readonly TaskRun[]>([]);
  /** The run that the person opened last for each ticket. */
  readonly opened = input<ReadonlyMap<string, string>>(new Map());
  readonly projects = input<readonly Project[]>([]);
  readonly assignments = input<Readonly<Record<string, string>>>({});
  readonly locations = computed(() => {
    const projects = this.projects();
    const assignments = this.assignments();
    return new Map(
      this.groups()
        .flatMap((group) => group.rows)
        .map(({ issue }) => [issue.id, placeOf(issue, projects, assignments[issue.id])]),
    );
  });
  readonly settings = output<void>();
  readonly openTicket = output<string>();
  readonly openRun = output<string>();
  /** The tab of the ideas is open. It is a page of its own, because no ticket system has them. */
  readonly showsIdeas = input(false);
  readonly openIdeas = output<boolean>();
  readonly takeIdea = output<Idea>();
  readonly startIdea = output<Idea>();
  protected readonly assist = inject(AssistStore);
  /** The tabs, with the ideas at the end while Assist looks for some. */
  protected readonly allTabs = computed<readonly string[]>(() => (this.withIdeas() ? [...tabs, 'Ideas'] : tabs));
  protected readonly withIdeas = computed(() => this.showsIdeas() || (this.assist.on() && !!this.assist.view()?.kinds.length));
  /** Ideas have no sprint, no status and nobody who works on them, so the filters of the tasks step aside for them. */
  protected readonly total = computed(() => (this.showsIdeas() ? this.assist.ideas().length : this.results().total));
  protected readonly counts = computed<Readonly<Record<string, number>>>(() => this.results().counts);
  protected nounOf(name: string, count: number) {
    return (name === 'Ideas' ? 'idea' : 'task') + (count === 1 ? '' : 's');
  }
  protected readonly tab = computed<string>(() => (this.showsIdeas() ? 'Ideas' : this.filter().tab));
  readonly search = viewChild<ElementRef<HTMLInputElement>>('query');
  readonly work = viewChild<ElementRef<HTMLElement>>('work');
  protected readonly filters = viewChild<ElementRef<HTMLButtonElement>>('filters');
  /** The window over the list. */
  readonly window = signal<'' | 'filter' | 'saved'>('');
  readonly providers = providers;
  readonly limitText = limitText;
  readonly tabs = tabs;
  readonly nothing = nothing;
  protected readonly finishing = inject(Finishing);
  readonly runPath = runPath;
  readonly filter = this.view.current;
  /** The tickets that the search names. They are in the results, also when no list has them. */
  readonly named = new NamedTickets(() => this.filter().query);
  readonly results = computed(() => {
    const listed = this.store.issues();
    const named = this.named.issues();
    const issues = [...listed, ...named.filter((i) => !listed.includes(i))];
    return groupTasks(issues, this.runs(), this.filter(), this.opened(), named);
  });
  readonly page = computed(() => taskPage(this.results(), this.view.page(), this.view.pageSize()));
  readonly groups = computed(() => this.page().groups);
  readonly more = computed(() =>
    this.store.more().filter((b) => !this.filter().source || this.filter().source === b.provider),
  );
  readonly loadingMore = signal('');
  readonly activeSource = computed(() => this.filter().source);
  readonly quick = computed(() => {
    const counts = new Map<string, number>();
    const source = this.activeSource();
    for (const issue of this.store.issues()) {
      if (source && issue.source !== source) continue;
      for (const name of issue.assignees ?? []) {
        if (name && name !== 'You') counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    const people = [...counts.keys()].sort(
      (a, b) => counts.get(b)! - counts.get(a)! || a.localeCompare(b),
    );
    const names = ['You', ...people.slice(0, 4), 'Unassigned'];
    return {
      names,
      extra: Math.max(0, people.length - 4),
    };
  });
  /** The sprints of all tickets, and what stands in none. */
  readonly plans = computed(() => plansOf(this.store.issues()).all);
  /** What the filter's codes are called, for its tags and for the saved filters. */
  readonly names = computed<Names>(() => ({
    projects: projectNames(this.store.bindings(), this.store.issues()),
    sprints: new Map(this.plans().map((g) => [g.id, g.title])),
  }));
  readonly sprintOptions = computed(() => {
    const groups = this.plans();
    const { sprint } = this.filter();
    // A chosen sprint stays in the list after its last task has left it.
    const gone = sprint && !groups.some((g) => g.id === sprint);
    const other = groups.filter((g) => !g.sprint).map(({ id, title }) => ({ id, title }));
    if (gone) other.push({ id: sprint, title: sprintName(this.names(), sprint) });
    return [
      { label: 'Active', options: groups.filter((g) => g.sprint?.state === 'active') },
      { label: 'Upcoming', options: groups.filter((g) => g.sprint?.state === 'future') },
      { label: 'Other tasks', options: other },
    ].filter((group) => group.options.length);
  });
  readonly collapsed = linkedSignal({
    source: computed(() =>
      JSON.stringify(this.groups().map((g) => [g.id, ...g.rows.map((r) => r.issue.id)])),
    ),
    computation: () => new Set<string>(),
  });
  /** The open tickets of merged work in each group, whatever page they are on. */
  readonly merged = computed(
    () => new Map(this.results().groups.map(({ id, rows }) => [id, unclosed(rows)] as const)),
  );
  readonly filtered = computed(() => signature(this.filter()) !== signature(empty()));
  /** A search has its own button, and each status tab leads back to All. */
  readonly clearable = computed(() => {
    const { query, source, sprint, tab, choices } = this.filter();
    return !!(source || sprint || Object.keys(choices).length || (query.trim() && tab !== 'All'));
  });
  readonly onlyMine = computed(
    () => signature(this.filter()) === signature({ ...empty(), choices: { assignees: ['You'] } }),
  );
  readonly chips = computed(() =>
    facets.flatMap(
      ([key, name]) => this.filter().choices[key]?.map((value) => ({ key, name, value })) ?? [],
    ),
  );
  readonly visibleChips = computed(() =>
    this.chips().filter((c) => c.key !== 'assignees' || !this.quick().names.includes(c.value)),
  );

  ngOnInit() {
    void this.view.load();
    void this.store.renew(RECENT);
  }
  available(source: string) {
    return this.store.bindings().some((b) => b.provider === source);
  }
  clear() {
    this.view.current.set(empty());
    this.search()?.nativeElement.focus();
  }
  async loadMore(id: string) {
    if (this.store.busy()) return;
    this.loadingMore.set(id);
    try {
      await this.store.loadMore(id);
    } finally {
      this.loadingMore.set('');
    }
  }
  goTo(page: number, bottom: boolean) {
    this.view.page.set(page);
    if (bottom) {
      const work = this.work()?.nativeElement;
      work?.focus({ preventScroll: true });
      work?.scrollIntoView?.({ block: 'start' });
    }
  }
  selectSource(select: HTMLSelectElement) {
    if (select.value === 'settings') {
      select.value = this.filter().source;
      this.settings.emit();
    } else
      this.view.update({
        source: select.value === 'jira' ? 'jira' : select.value === 'github' ? 'github' : '',
      });
  }
  toggleChoice(field: Field, value: string) {
    this.view.update({ choices: toggle(this.filter().choices, field, value) });
  }
  fold(id: string) {
    this.collapsed.update((old) => {
      const current = new Set(old);
      if (current.has(id)) current.delete(id);
      else current.add(id);
      return current;
    });
  }
  foldAll() {
    this.collapsed.set(
      new Set(this.collapsed().size === this.groups().length ? [] : this.groups().map((g) => g.id)),
    );
  }
  shortcut(e: KeyboardEvent) {
    if (
      e.key !== '/' ||
      e.ctrlKey ||
      e.metaKey ||
      e.altKey ||
      document.querySelector('dialog[open]') ||
      (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]'))
    )
      return;
    e.preventDefault();
    this.search()?.nativeElement.focus();
  }
  protected choose(name: string) {
    if ((name === 'Ideas') !== this.showsIdeas()) this.openIdeas.emit(name === 'Ideas');
    const tab = tabs.find((one) => one === name);
    if (tab) this.view.update({ tab });
  }
  navigate(e: KeyboardEvent, i: number) {
    const all = this.allTabs();
    const n = all.length;
    const target = (
      { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 } as Record<
        string,
        number
      >
    )[e.key];
    if (target === undefined) return;
    e.preventDefault();
    this.choose(all[target]);
    (e.currentTarget as HTMLElement).parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role=tab]')
      [target]?.focus();
  }
}
