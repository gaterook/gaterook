import { ticketIcons, initials, personTone } from './ticket-icons';
import { DatePipe } from '@angular/common';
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
  signature,
  tabs,
  toggle,
  values,
} from './task-view';

@Component({
  selector: 'gw-tasks',
  providers: [ticketIcons],
  templateUrl: './tasks.html',
  imports: [DatePipe, FormsModule, GwIcon, GwDialog],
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
      this.store.issues().map((issue) => {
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
  readonly filters = viewChild.required<GwDialog>('filters');
  readonly saved = viewChild.required<GwDialog>('saved');
  readonly providers = providers;
  readonly tabs = tabs;
  readonly facets = facets;
  readonly filter = this.view.current;
  readonly results = computed(() => groupTasks(this.store.issues(), this.runs(), this.filter()));
  readonly groups = computed(() => this.results().groups);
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
  readonly name = signal('');

  readonly matching = computed(
    () => this.view.saved().find((s) => signature(s.view) === signature(this.filter()))?.name,
  );
  readonly filtered = computed(() => signature(this.filter()) !== signature(empty()));
  readonly allChoices = computed(() =>
    facets.map(([key, name]) => ({
      key,
      name,
      options: [...new Set(this.store.issues().flatMap((i) => values(i, key)))].sort(),
    })),
  );
  readonly chips = computed(() =>
    facets.flatMap(
      ([key, name]) => this.filter().choices[key]?.map((value) => ({ key, name, value })) ?? [],
    ),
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
    this.filters().open();
  }
  choose(field: Field, value: string) {
    this.selected.update((s) => toggle(s, field, value));
  }
  remove(field: Field, value: string) {
    this.view.update({ choices: toggle(this.filter().choices, field, value) });
  }
  apply() {
    this.view.update({ choices: this.selected() });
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
