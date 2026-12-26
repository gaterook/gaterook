import { Component, computed, inject, input, signal } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { Project, Run } from '../model';
import { DeleteRunButton } from '../run-delete';
import { active, runPath } from '../run-view';
import { empty, groupTasks } from '../tickets/task-view';
import { TicketsStore } from '../tickets/tickets-store';
import { placeOf, placeOfRun, workOf } from './work';
import { WorkRow } from './work-row';

/** The tab for recent work shows this many rows. The others show everything that matches. */
const RECENT = 5;

/** The tickets and chats that the person worked on last, on the start page. */
@Component({
  selector: 'section[gwRecentWork]',
  imports: [DeleteRunButton, GwIcon, WorkRow],
  templateUrl: './recent-work.html',
  host: { class: 'studio-work', 'aria-label': 'Recent work' },
})
export class RecentWork {
  readonly runs = input.required<readonly Run[]>();
  /** The work above the list that waits for the person. The list does not repeat it. */
  readonly waiting = input<readonly Run[]>([]);
  /** The run opened last for each ticket. */
  readonly opened = input<ReadonlyMap<string, string>>(new Map());
  readonly projects = input<readonly Project[]>([]);
  readonly assignments = input<Readonly<Record<string, string>>>({});

  private readonly store = inject(TicketsStore);
  protected readonly tabs = ['All', 'To do', 'Running', 'In review', 'Done'];
  protected readonly tab = signal('All');
  protected readonly rows = computed(() => {
    const tab = this.tab();
    if (tab === 'To do' || tab === 'Done') {
      const { groups } = groupTasks(this.store.issues(), this.runs(), { ...empty(), tab }, this.opened());
      return groups.flatMap((group) =>
        group.rows.map(({ issue, run, status }) => ({
          id: issue.id,
          issue,
          run,
          status,
          path: run ? runPath(run) : 'task/' + encodeURIComponent(issue.id),
          place: placeOf(issue, this.projects(), this.assignments()[issue.id]),
          deletable: undefined,
        })),
      );
    }
    const work = workOf(this.runs(), this.opened(), tab, this.waiting());
    return (tab === 'All' ? work.slice(0, RECENT) : work).map(({ id, run }) => {
      const issue = this.store.known(run.ticket);
      return {
        id,
        run,
        issue,
        status: run.status,
        path: runPath(run),
        place: placeOfRun(run, issue, this.projects(), this.assignments()),
        deletable: !run.ticket && !active(run) ? run : undefined,
      };
    });
  });
}
