import { Component, computed, inject, input, signal } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { Project, Run } from '../model';
import { DeleteRunButton } from '../run-delete';
import { active, runPath } from '../run-view';
import { empty, groupTasks } from '../tickets/task-view';
import { type Issue, TicketsStore } from '../tickets/tickets-store';
import { RowAction } from './row-action';
import { groups, needsFirst, nothing, stageOf } from './stages';
import { placeOf, placeOfRun, workOf } from './work';
import { WorkRow } from './work-row';

/** The tab for recent work shows this many rows. The others show everything that matches. */
const RECENT = 5;

const assignedToMe = (issue?: Issue) => issue?.assignees?.includes('You');

/** The tickets and chats that the person worked on last, on the start page. */
@Component({
  selector: 'section[gwRecentWork]',
  imports: [DeleteRunButton, GwIcon, RowAction, WorkRow],
  templateUrl: './recent-work.html',
  host: { class: 'studio-work', 'aria-label': 'Recent work' },
})
export class RecentWork {
  readonly runs = input.required<readonly Run[]>();
  /** The work above the list, which waits for the person or is in the hands of Autopilot. The recent work does not repeat it. */
  readonly above = input<readonly Run[]>([]);
  /** The run opened last for each ticket. */
  readonly opened = input<ReadonlyMap<string, string>>(new Map());
  readonly projects = input<readonly Project[]>([]);
  readonly assignments = input<Readonly<Record<string, string>>>({});

  private readonly store = inject(TicketsStore);
  protected readonly tabs = ['All', ...groups];
  protected readonly tab = signal('All');
  protected readonly nothing = nothing;
  private entries(above: readonly Run[] = []) {
    return workOf(this.runs(), this.opened(), above).flatMap((entry) => {
      const issue = this.store.known(entry.run.ticket);
      if (entry.run.ticket && !assignedToMe(issue)) return [];
      return { ...entry, issue, group: stageOf(entry.run, issue) };
    });
  }
  private readonly recent = computed(() => this.entries(this.above()).slice(0, RECENT));
  /** A stage has all of its work, as in every other list. */
  private readonly work = computed(() => this.entries());
  /** The tickets that no run has touched. The work of the person has all others. */
  private readonly idle = computed(() => {
    const begun = new Set(this.runs().map(({ ticket }) => ticket));
    return groupTasks(this.store.issues().filter(assignedToMe), [], empty()).groups.flatMap(({ stage, rows }) =>
      rows.flatMap(({ issue }) => (begun.has(issue.id) ? [] : { issue, group: stage })),
    );
  });
  /** Nobody can say yet that there is nothing, or how much there is. */
  protected readonly reading = this.store.reading;
  protected readonly loading = computed(
    () =>
      this.reading() &&
      (this.tab() !== 'All' || this.runs().some(({ ticket }) => ticket && !this.store.known(ticket))),
  );
  protected readonly counts = computed(() => {
    const counts: Record<string, number> = {};
    if (this.reading()) return counts;
    for (const { group } of [...this.work(), ...this.idle()]) counts[group] = (counts[group] ?? 0) + 1;
    return counts;
  });
  protected readonly rows = computed(() => {
    const tab = this.tab();
    const [projects, assignments] = [this.projects(), this.assignments()];
    const begun = tab === 'All' ? this.recent() : needsFirst(this.work().filter(({ group }) => group === tab));
    return [
      ...begun.map(({ id, run, issue }) => ({
        id,
        run,
        issue,
        path: runPath(run),
        place: placeOfRun(run, issue, projects, assignments),
        deletable: !run.ticket && !active(run) ? run : undefined,
      })),
      ...this.idle()
        .filter(({ group }) => group === tab)
        .map(({ issue }) => ({
          id: issue.id,
          run: undefined,
          issue,
          path: 'task/' + encodeURIComponent(issue.id),
          place: placeOf(issue, projects, assignments[issue.id]),
          deletable: undefined,
        })),
    ];
  });
}
