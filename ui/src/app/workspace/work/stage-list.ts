import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import type { Project, Run } from '../model';
import { runPath, splitTitle } from '../run-view';
import { NamedTickets } from '../tickets/named-tickets';
import { TicketsStore, hasError, type Issue } from '../tickets/tickets-store';
import { busy, groups, inWork, needsFirst, needsYou, nothing, stageOf, unclosed, type Stage } from './stages';
import { TaskCard } from './task-card';
import { found, placeOf, placeOfRun, wordsOf, workOf } from './work';

/** A stage begins with all that needs the person and with its newest other rows. */
const NEWEST = 5;
/**
 * What nobody has begun waits behind the work. A finished task is here only while its agent works or asks. A filter and a
 * search lead to the others.
 */
const open = groups.slice(0, 3);
/** One stage of the list, or all open work. */
type View = Stage | '';
/** The quick filters on their line, and what stands in the menu at its end. */
const quick: readonly Stage[] = ['In progress', 'In review', 'To do'];
const others: readonly View[] = ['', 'Done'];
/** Tickets of runs that the loaded lists leave out come one by one, and not all of them. */
const EXTRA = 30;

interface Row {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly key: string;
  readonly tip: string;
  readonly run?: Run;
  readonly issue?: Issue;
  readonly group: Stage;
  /** When the person last asked for something, or the ticket last changed. */
  readonly time: number;
}

/**
 * The work of the person by stage, beside a task and a chat. The search above it looks through everything, and the quick
 * filters show one stage alone.
 */
@Component({
  selector: 'nav[gwStageList]',
  imports: [GwIcon, GwMenu, GwMenuTrigger, TaskCard],
  templateUrl: './stage-list.html',
  host: { class: 'studio-list', id: 'task-list', 'aria-label': 'Tasks by stage' },
})
export class StageList {
  readonly runs = input.required<readonly Run[]>();
  /** The run opened last for each ticket. */
  readonly opened = input<ReadonlyMap<string, string>>(new Map());
  readonly projects = input<readonly Project[]>([]);
  readonly assignments = input<Readonly<Record<string, string>>>({});
  /** The ticket or the chat on screen. */
  readonly current = input('');
  /** These tickets are merged, and the person closes them. */
  readonly finish = output<readonly Issue[]>();

  private readonly store = inject(TicketsStore);
  private readonly injector = inject(Injector);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  private readonly list = viewChild.required<ElementRef<HTMLElement>>('list');
  protected readonly query = signal('');
  protected readonly searching = computed(() => !!this.query().trim());
  protected readonly named = new NamedTickets(() => this.query());
  private readonly folded = signal<ReadonlySet<Stage>>(new Set(['To do']));
  private readonly unfolded = signal<ReadonlySet<Stage>>(new Set());

  protected readonly quick = quick;
  protected readonly view = signal<View>('');
  private readonly line = viewChild.required<ElementRef<HTMLElement>>('line');
  private readonly more = viewChild.required<ElementRef<HTMLElement>>('more');
  /** So many quick filters fit on the line. The others stand at the top of the menu. */
  protected readonly fitting = signal(quick.length);
  protected readonly choices = computed(() => [...quick.slice(this.fitting()), ...others]);
  /** The filter that only the menu shows. */
  protected readonly inMenu = computed(() => {
    const view = this.view();
    return quick.slice(0, this.fitting()).includes(view as Stage) ? '' : view;
  });

  private readonly work = computed(() => workOf(this.runs(), this.opened()));
  /** Everything that has a place on the scale, the latest first. */
  private readonly rows = computed(() => {
    const listed = new Map(this.store.issues().map((issue) => [issue.id, issue]));
    for (const issue of this.named.issues()) listed.set(issue.id, issue);
    const rows: Row[] = [];
    const begun = new Set<string>();
    for (const { id, run, asked } of this.work()) {
      const issue = run.ticket ? (listed.get(id) ?? this.store.known(id)) : undefined;
      begun.add(id);
      const group = stageOf(run, issue);
      // Only the ticket tells whether merged work is over. It can still be on its way.
      const sure = run.status !== 'Merged' || !run.ticket || !!issue;
      if (sure || this.current() === id) rows.push(this.row(id, group, asked, run, issue));
    }
    const latest = [...listed.values()]
      .filter((issue) => !begun.has(issue.id))
      .map((issue) => this.row(issue.id, stageOf(undefined, issue), 0, undefined, issue));
    return [...rows, ...latest.sort((a, b) => b.time - a.time)];
  });
  private row(id: string, group: Stage, asked: number, run?: Run, issue?: Issue): Row {
    const { key, title } = issue ?? (run?.ticket ? splitTitle(run.title) : { key: '', title: run!.title });
    return {
      id,
      path: '#' + (run ? runPath(run) : 'task/' + encodeURIComponent(id)),
      title,
      key,
      tip: [key, title].filter(Boolean).join(' · '),
      run,
      issue,
      group,
      time: asked || Date.parse(issue?.revision ?? '') || 0,
    };
  }
  private words({ run, id }: Row) {
    const issue = this.store.known(id);
    const [projects, assignments] = [this.projects(), this.assignments()];
    const place = run ? placeOfRun(run, issue, projects, assignments) : placeOf(issue!, projects, assignments[id]);
    return wordsOf(run, issue, place.text);
  }
  /** What the list is about without a search: work, the tickets of the person, and whatever is on screen. */
  private readonly own = computed(() => {
    const current = this.current();
    const mine = (id: string) => !!this.store.known(id)?.assignees?.includes('You');
    // A chat stands here only while it is in work.
    return this.rows().filter(
      ({ id, group, run }) =>
        id === current || (inWork(group) ? !!run : !!run?.ticket) || mine(id),
    );
  });
  protected readonly counts = computed(() => {
    const count = (group: Stage) => this.own().filter((row) => row.group === group).length;
    const each = Object.fromEntries(groups.map((group) => [group, count(group)])) as Record<Stage, number>;
    return { ...each, '': open.reduce((sum, group) => sum + each[group], 0) } as Record<View, number>;
  });
  private readonly found = computed(() => {
    if (!this.searching()) return this.own();
    const names = this.named.names().length ? this.named.issues().map(({ id }) => id) : undefined;
    return this.rows().filter((row) => (names ? names.includes(row.id) : found(this.query(), this.words(row))));
  });
  private readonly shown = computed(() => {
    const [view, current] = [this.view(), this.current()];
    if (view) return this.found().filter(({ group }) => group === view);
    if (this.searching()) return this.found();
    return this.found().filter(({ id, group, run }) => id === current || open.includes(group) || busy(run));
  });
  protected readonly sections = computed(() => {
    const [current, searching] = [this.current(), this.searching()];
    // A search and a filter show all that they find. Then a name folds nothing.
    const whole = searching || !!this.view();
    return groups.flatMap((group) => {
      const all = needsFirst(this.shown().filter((row) => row.group === group));
      if (!all.length) return [];
      const waiting = all.filter(({ run, issue }) => needsYou(run, issue)).length;
      const most = waiting + NEWEST;
      const shut = !whole && this.folded().has(group);
      const every = whole || this.unfolded().has(group);
      const rows = all.filter((row, at) => row.id === current || (!shut && (every || at < most)));
      const quiet = whole || !open.includes(group);
      return {
        group,
        rows,
        total: all.length,
        shut,
        quiet,
        /** Beside the open work a finished task stands alone, and its number would say too little. */
        counted: !searching && (whole || !quiet),
        left: shut ? 0 : all.length - rows.length,
        fewer: !whole && !shut && every && all.length > most,
        /** So many of its rows are folded away although they need the person. */
        waiting: shut ? waiting : 0,
        /** The conversation of a single one closes its ticket. */
        merged: searching ? [] : unclosed(all),
      };
    });
  });
  /** Why nothing is listed. */
  protected readonly why = computed(() => {
    const [name] = this.named.open();
    const [failed] = this.named.failed();
    const view = this.view();
    if (name) return `Looking for ${name.key}…`;
    if (failed) return `${failed.key}: ${failed.error}`;
    if (this.searching()) return 'No matches' + (view && this.elsewhere() ? ` in “${view}”` : '');
    return nothing[view] || 'No work in progress';
  });
  /** A filter can hide what a search has found. */
  protected readonly elsewhere = computed(() => (this.searching() && this.view() ? this.found().length : 0));

  constructor() {
    const asked = new Set<string>();
    effect(() => {
      if (!this.store.ready() || this.store.busy()) return;
      // A chat names the ticket that it is linked to in its heading.
      const missing = this.work().flatMap(({ run: { ticket, linked } }) => {
        const id = ticket || linked;
        return id && !asked.has(id) && !this.store.known(id) && this.store.binding(id) ? id : [];
      });
      untracked(() => void this.read(missing.slice(0, EXTRA - asked.size), asked));
    });
    const destroy = inject(DestroyRef);
    afterNextRender(() => {
      const { nativeElement: line } = this.line();
      this.fit();
      if (typeof ResizeObserver === 'undefined') return;
      // A number that gains a digit can push a filter out of the line as well.
      const observer = new ResizeObserver(() => this.fit());
      for (const part of [line, ...this.toggles]) observer.observe(part);
      destroy.onDestroy(() => observer.disconnect());
    });
    let shown = '';
    afterRenderEffect(() => {
      const current = this.current();
      const section = this.sections().find(({ rows }) => rows.some(({ id }) => id === current));
      // Somebody who moves the open task to another stage sees where it went.
      const place = `${current}/${section?.group}`;
      if (place === shown) return;
      if (this.reveal()) shown = place;
    });
  }
  /** One after the other, because a ticket system limits how much it answers. */
  private async read(ids: readonly string[], asked: Set<string>) {
    for (const id of ids) asked.add(id);
    for (const id of ids) {
      try {
        this.store.keep(await this.store.load(id));
      } catch (e) {
        // Its own page says what went wrong. After a limit the ticket comes with a later list.
        if (hasError(e, 'RATE_LIMITED')) return ids.slice(ids.indexOf(id)).forEach((left) => asked.delete(left));
      }
    }
  }
  private get toggles() {
    return this.line().nativeElement.querySelectorAll(':scope > [data-view]');
  }
  /** A filter that does not fit stays laid out of sight, so its width tells when it fits again. */
  private fit() {
    const line = this.line().nativeElement;
    const { width } = line.getBoundingClientRect();
    if (!width) return;
    const gap = parseFloat(getComputedStyle(line).columnGap) || 0;
    let used = this.more().nativeElement.getBoundingClientRect().width;
    let count = 0;
    for (const toggle of this.toggles) {
      used += gap + toggle.getBoundingClientRect().width;
      // Measured widths can be a fraction too wide.
      if (used > width + 0.5) break;
      count++;
    }
    this.fitting.set(count);
  }
  protected show(view: View) {
    this.view.set(view);
    this.list().nativeElement.scrollTop = 0;
  }

  /** Scrolls the list alone, so that nothing else moves when somebody opens a task. */
  private reveal() {
    const box = this.list().nativeElement;
    const row = box.querySelector('[aria-current]');
    if (!row) return false;
    const { top, bottom } = this.room(row.closest('.studio-stage')!);
    const line = row.getBoundingClientRect();
    if (line.top < top) box.scrollTop -= top - line.top;
    else if (line.bottom > bottom) box.scrollTop += line.bottom - bottom;
    return true;
  }
  /**
   * Where the rows of a stage can be seen: below the names above them, and above the names that follow. All names stay
   * in sight at the edges of the list.
   */
  private room(stage: Element) {
    const box = this.list().nativeElement;
    const names = [...box.querySelectorAll('.studio-stage-head')];
    const at = names.indexOf(stage.querySelector('.studio-stage-head')!);
    const size = names[at].getBoundingClientRect().height;
    const { top, bottom } = box.getBoundingClientRect();
    return { top: top + (at + 1) * size, bottom: bottom - (names.length - 1 - at) * size };
  }
  /** Brings the rows of a stage into sight, and tells whether they were out of it. */
  private lead(stage: Element) {
    const rows = stage.querySelector('ul')!.getBoundingClientRect();
    const { top, bottom } = this.room(stage);
    if (!rows.height || (rows.top < bottom && rows.bottom > top)) return false;
    this.list().nativeElement.scrollTop += rows.top - top;
    return true;
  }

  /** A name at the edge of the list leads to its rows. One beside its rows folds them. */
  protected press(group: Stage, name: HTMLElement) {
    const stage = name.closest('.studio-stage')!;
    const shut = this.folded().has(group);
    if (!shut && this.lead(stage)) return;
    this.folded.update((set) => without(set, group));
    if (shut) afterNextRender(() => void this.lead(stage), { injector: this.injector });
  }
  protected unfold(group: Stage) {
    this.unfolded.update((set) => without(set, group));
  }
  protected clear() {
    const { nativeElement } = this.field();
    nativeElement.value = '';
    this.query.set('');
    nativeElement.focus();
  }
  private get links() {
    return [...this.list().nativeElement.querySelectorAll<HTMLElement>('.studio-task')];
  }
  protected key(event: KeyboardEvent) {
    const [first] = this.links;
    if (event.key === 'Escape' && this.query()) this.clear();
    else if (event.key === 'ArrowDown' && first) first.focus();
    else if (event.key === 'Enter' && !event.isComposing && this.searching() && first) first.click();
    else return;
    event.preventDefault();
  }
  protected move(event: KeyboardEvent) {
    const { links } = this;
    const at = links.indexOf(event.target as HTMLElement);
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (at < 0 || !step) return;
    event.preventDefault();
    (links[at + step] ?? (step < 0 ? this.field().nativeElement : links[at])).focus();
  }
}

/** The set with the value, or without it when it was there. */
function without<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(set);
  if (!next.delete(value)) next.add(value);
  return next;
}
