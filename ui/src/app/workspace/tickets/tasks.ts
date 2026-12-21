import { ticketIcons, initials, personTone } from './ticket-icons';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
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
import { GwDialog } from '../../kit/dialog';
import { type Project, relevant } from '../model';
import { TicketsStore, providers } from './tickets-store';
import {
  TaskRun,
  TaskView,
  Field,
  Choices,
  empty,
  facets,
  groupTasks,
  taskPage,
  signature,
  tabs,
  toggle,
  values,
} from './task-view';

@Component({
  selector: 'gw-tasks',
  providers: [ticketIcons],
  templateUrl: './tasks.html',
  imports: [DatePipe, FormsModule, GwIcon, GwDialog, NgTemplateOutlet],
  host: { '(window:keydown)': 'shortcut($event)' },
})
export class Tasks {
  readonly initials = initials;
  readonly personTone = personTone;
  readonly states: Record<string, [string, string]> = {
    'Needs you': ['circle-help', 'warning'],
    Running: ['loader', 'info'],
    'In review': ['git-pull-request', 'brand'],
    Done: ['circle-check', 'success'],
    'To do': ['circle-dashed', 'muted'],
    Stopped: ['circle-stop', 'muted'],
    Failed: ['circle-alert', 'danger'],
    Interrupted: ['circle-pause', 'warning'],
    Merged: ['circle-check', 'success'],
  };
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
  summary(active: number, done: number, total: number) {
    if (done === total) return 'All done';
    return (
      [active ? active + ' in progress' : '', done ? done + ' done' : '']
        .filter(Boolean)
        .join(' · ') || 'Not started'
    );
  }
  readonly store = inject(TicketsStore);
  readonly view = inject(TaskView);
  readonly runs = input<readonly TaskRun[]>([]);
  readonly projects = input<readonly Project[]>([]);
  readonly assignments = input<Readonly<Record<string, string>>>({});
  readonly locations = computed(() => {
    const projects = this.projects(),
      assignments = this.assignments();
    const byId = new Map(projects.map((p) => [p.id, p]));
    return new Map(
      this.groups()
        .flatMap((group) => group.rows)
        .map(({ issue }) => {
          const assigned = byId.get(assignments[issue.id]);
          const names = (assigned ? [assigned] : projects.filter((p) => relevant(issue, p))).map(
            (p) => p.name,
          );
          const text =
            names.length > 1 ? names.length + ' matching projects' : names[0] || 'No project';
          return [issue.id, { text, title: names.join(', ') || text }];
        }),
    );
  });
  readonly settings = output<void>();
  readonly newTicket = output<void>();
  readonly openTicket = output<string>();
  readonly openRun = output<string>();
  readonly search = viewChild<ElementRef<HTMLInputElement>>('query');
  readonly work = viewChild<ElementRef<HTMLElement>>('work');
  readonly filters = viewChild.required<GwDialog>('filters');
  readonly saved = viewChild.required<GwDialog>('saved');
  readonly providers = providers;
  readonly tabs = tabs;
  readonly filter = this.view.current;
  readonly results = computed(() => groupTasks(this.store.issues(), this.runs(), this.filter()));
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
    const account = this.store.bindings().find((b) => !source || b.provider === source)?.account;
    const names = ['You', ...people.slice(0, 4), 'Unassigned'];
    return {
      names,
      account: account || 'Me',
      extra: Math.max(0, people.length - 4),
    };
  });
  readonly allGroups = computed(() => groupTasks(this.store.issues(), [], empty()).groups);
  readonly sprintOptions = computed(() => {
    const groups = this.allGroups();
    return [
      { label: 'Active', options: groups.filter((g) => g.sprint?.state === 'active') },
      { label: 'Upcoming', options: groups.filter((g) => g.sprint?.state === 'future') },
      { label: 'Other tasks', options: groups.filter((g) => !g.sprint) },
    ].filter((group) => group.options.length);
  });
  readonly collapsed = linkedSignal({
    source: computed(() =>
      JSON.stringify(this.groups().map((g) => [g.id, ...g.rows.map((r) => r.issue.id)])),
    ),
    computation: () => new Set<string>(),
  });
  readonly hiddenTooltip = signal('');
  readonly selected = signal<Choices>({});
  readonly defaultMine = linkedSignal(this.view.mineByDefault);
  readonly findPerson = signal('');
  readonly name = signal('');

  readonly matching = computed(
    () => this.view.saved().find((s) => signature(s.view) === signature(this.filter()))?.name,
  );
  readonly filtered = computed(() => signature(this.filter()) !== signature(empty()));
  readonly onlyMine = computed(
    () => signature(this.filter()) === signature({ ...empty(), choices: { assignees: ['You'] } }),
  );
  readonly allChoices = computed(() =>
    facets
      .filter(([key]) => key !== 'assignees')
      .map(([key, name]) => ({
        key,
        name,
        options: [...new Set(this.store.issues().flatMap((i) => values(i, key)))].sort(),
      })),
  );
  readonly people = computed(() => {
    const names = new Set(this.store.issues().flatMap((issue) => issue.assignees ?? []));
    names.delete('You');
    return ['You', 'Unassigned', ...[...names].sort()];
  });
  readonly matchingPeople = computed(() => {
    const query = this.findPerson().trim().toLowerCase();
    return this.people().filter((name) => name.toLowerCase().includes(query));
  });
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
    void this.store.refresh();
  }
  available(source: string) {
    return !source || this.store.bindings().some((b) => b.provider === source);
  }
  clear() {
    this.view.current.set(empty());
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
  stage() {
    this.selected.set(this.filter().choices);
    this.defaultMine.set(this.view.mineByDefault());
    this.findPerson.set('');
    this.filters().open();
  }
  changeDefault(mine: boolean) {
    this.defaultMine.set(mine);
    const choices = { ...this.selected() };
    if (mine) choices.assignees = ['You'];
    else if (choices.assignees?.length === 1 && choices.assignees[0] === 'You')
      delete choices.assignees;
    this.selected.set(choices);
  }
  choose(field: Field, value: string) {
    this.selected.update((s) => toggle(s, field, value));
  }
  toggleChoice(field: Field, value: string) {
    this.view.update({ choices: toggle(this.filter().choices, field, value) });
  }
  async apply() {
    const mine = this.defaultMine();
    const choices = this.selected();
    if (mine !== this.view.mineByDefault() && !(await this.view.saveDefault(mine))) return;
    this.view.update({ choices });
    this.filters().close();
  }
  async save() {
    if (await this.view.save(this.name())) this.saved().close();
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
  navigate(e: KeyboardEvent, i: number) {
    const n = tabs.length;
    const target = (
      { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 } as Record<
        string,
        number
      >
    )[e.key];
    if (target === undefined) return;
    e.preventDefault();
    this.view.update({ tab: tabs[target] });
    (e.currentTarget as HTMLElement).parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role=tab]')
      [target]?.focus();
  }
  age(revision: string) {
    const minutes = Math.floor((Date.now() - Date.parse(revision)) / 60000);
    if (!Number.isFinite(minutes)) return '';
    return minutes >= 1440
      ? Math.floor(minutes / 1440) + 'd'
      : minutes >= 60
        ? Math.floor(minutes / 60) + 'h'
        : minutes > 0
          ? minutes + 'm'
          : 'now';
  }
}
