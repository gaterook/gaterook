import {
  Component,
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
import type { Project, Run } from '../model';
import { runPath, splitTitle } from '../run-view';
import { NamedTickets } from '../tickets/named-tickets';
import { TicketsStore, hasError, type Issue } from '../tickets/tickets-store';
import { StageMark, StageReason } from './stage-parts';
import { groupOf, groups, reasonOf, type Group, type Reason } from './stages';
import { found, placeOf, placeOfRun, wordsOf, workOf } from './work';

/** A group begins with its newest rows, and more rows than this take one line each. */
const NEWEST = 5;
const ROOMY = 8;
/** The backlog and finished work stay out of the list until somebody searches. */
const working: readonly Group[] = groups.slice(0, 4);
/** Tickets of runs that the loaded lists leave out come one by one, and not all of them. */
const EXTRA = 30;

interface Row {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly key: string;
  readonly tip: string;
  readonly run?: Run;
  readonly group: Group;
  readonly reason?: Reason;
  /** When the person last asked for something, or the ticket last changed. */
  readonly time: number;
}

/** The work of the person by stage, in the sidebar. The search above it looks through everything. */
@Component({
  selector: 'div[gwStageList]',
  imports: [GwIcon, StageMark, StageReason],
  templateUrl: './stage-list.html',
  host: { class: 'gw-nav__group studio-stages', role: 'group', 'aria-label': 'Work by stage' },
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
  private readonly folded = signal<ReadonlySet<Group>>(new Set(['Merged']));
  private readonly unfolded = signal<ReadonlySet<Group>>(new Set());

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
      const group = groupOf(run, issue);
      // Only the ticket tells whether merged work is over. It can still be on its way.
      const sure = group !== 'Merged' || !!issue;
      if (sure || this.current() === id) rows.push(this.row(id, group, asked, run, issue));
    }
    const latest = [...listed.values()]
      .filter((issue) => !begun.has(issue.id))
      .map((issue) => this.row(issue.id, groupOf(undefined, issue), 0, undefined, issue));
    return [...rows, ...latest.sort((a, b) => b.time - a.time)];
  });
  private row(id: string, group: Group, asked: number, run?: Run, issue?: Issue): Row {
    const { key, title } = issue ?? (run?.ticket ? splitTitle(run.title) : { key: '', title: run!.title });
    return {
      id,
      path: '#' + (run ? runPath(run) : 'task/' + encodeURIComponent(id)),
      title,
      key,
      tip: [key, title].filter(Boolean).join(' · '),
      run,
      group,
      reason: reasonOf(run, issue),
      time: asked || Date.parse(issue?.revision ?? '') || 0,
    };
  }
  private words({ run, id }: Row) {
    const issue = this.store.known(id);
    const [projects, assignments] = [this.projects(), this.assignments()];
    const place = run ? placeOfRun(run, issue, projects, assignments) : placeOf(issue!, projects, assignments[id]);
    return wordsOf(run, issue, place.text);
  }
  /** What the list shows: the results of the search, or the work and whatever is on screen. */
  private readonly shown = computed(() => {
    const current = this.current();
    if (!this.searching())
      return this.rows().filter(
        ({ id, group, run }) =>
          id === current ||
          (working.includes(group) && (run || this.store.known(id)?.assignees?.includes('You'))),
      );
    const names = this.named.names().length ? this.named.issues().map(({ id }) => id) : undefined;
    return this.rows().filter((row) => (names ? names.includes(row.id) : found(this.query(), this.words(row))));
  });
  protected readonly sections = computed(() => {
    const [current, searching] = [this.current(), this.searching()];
    return groups.flatMap((group) => {
      const all = this.shown().filter((row) => row.group === group);
      if (!all.length) return [];
      const shut = !searching && this.folded().has(group);
      const whole = searching || group === 'Needs you' || this.unfolded().has(group);
      const rows = all.filter((row, at) => row.id === current || (!shut && (whole || at < NEWEST)));
      return {
        group,
        rows,
        total: all.length,
        shut,
        /** A name alone, without a number that would say too little. */
        quiet: searching || !working.includes(group),
        left: shut ? 0 : all.length - rows.length,
        fewer: !searching && group !== 'Needs you' && whole && all.length > NEWEST,
        merged: !searching && group === 'Merged' ? all.flatMap(({ id }) => this.store.known(id) ?? []) : [],
      };
    });
  });
  protected readonly dense = computed(
    () => this.sections().reduce((count, { rows }) => count + rows.length, 0) > ROOMY,
  );

  constructor() {
    const asked = new Set<string>();
    effect(() => {
      if (!this.store.ready() || this.store.busy()) return;
      const missing = this.work().flatMap(({ run: { ticket } }) =>
        ticket && !asked.has(ticket) && !this.store.known(ticket) && this.store.binding(ticket) ? ticket : [],
      );
      untracked(() => void this.read(missing.slice(0, EXTRA - asked.size), asked));
    });
    let place = '';
    afterRenderEffect(() => {
      const current = this.current();
      this.sections();
      if (current === place) return;
      if (this.reveal()) place = current;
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
  protected press(group: Group, name: HTMLElement) {
    const stage = name.closest('.studio-stage')!;
    const shut = this.folded().has(group);
    if (!shut && this.lead(stage)) return;
    this.folded.update((set) => without(set, group));
    if (shut) afterNextRender(() => void this.lead(stage), { injector: this.injector });
  }
  protected unfold(group: Group) {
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
