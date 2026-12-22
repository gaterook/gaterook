import { Component, computed, inject, input, signal } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { Project, Run } from '../model';
import { runPath } from '../run-view';
import { TicketsStore } from '../tickets/tickets-store';
import { placeOfRun, workOf } from './work';
import { WorkRow } from './work-row';

/** The tab for recent work shows this many rows. The others show everything that matches. */
const RECENT = 5;

/** The tickets and chats that the person worked on last, on the start page. */
@Component({
  selector: 'section[gwRecentWork]',
  imports: [GwIcon, WorkRow],
  templateUrl: './recent-work.html',
  host: { class: 'studio-work', 'aria-label': 'Recent work' },
})
export class RecentWork {
  readonly runs = input.required<readonly Run[]>();
  /** The run opened last for each ticket. */
  readonly opened = input<ReadonlyMap<string, string>>(new Map());
  readonly projects = input<readonly Project[]>([]);
  readonly assignments = input<Readonly<Record<string, string>>>({});

  private readonly store = inject(TicketsStore);
  protected readonly tabs = ['All', 'Needs you', 'Running', 'In review'];
  protected readonly tab = signal('All');
  protected readonly path = runPath;
  protected readonly waiting = computed(
    () => workOf(this.runs(), this.opened(), 'Needs you').length,
  );
  protected readonly rows = computed(() => {
    const work = workOf(this.runs(), this.opened(), this.tab());
    return (this.tab() === 'All' ? work.slice(0, RECENT) : work).map(({ id, run }) => {
      const issue = this.store.known(run.ticket);
      return { id, run, issue, place: placeOfRun(run, issue, this.projects(), this.assignments()) };
    });
  });
}
