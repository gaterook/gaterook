import { Component, computed, inject, input, signal } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { Project, Run } from '../model';
import { DeleteRunButton } from '../run-delete';
import { active, runPath } from '../run-view';
import { TicketsStore } from '../tickets/tickets-store';
import { placeOfRun, workOf } from './work';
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
  protected readonly tabs = ['All', 'Running', 'In review'];
  protected readonly tab = signal('All');
  protected readonly active = active;
  protected readonly path = runPath;
  protected readonly rows = computed(() => {
    const work = workOf(this.runs(), this.opened(), this.tab(), this.waiting());
    return (this.tab() === 'All' ? work.slice(0, RECENT) : work).map(({ id, run }) => {
      const issue = this.store.known(run.ticket);
      return { id, run, issue, place: placeOfRun(run, issue, this.projects(), this.assignments()) };
    });
  });
}
