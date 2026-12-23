import { Component, computed, inject, input, output } from '@angular/core';
import type { Run } from '../model';
import { SourceMark } from '../parts';
import { requestPath, runPath, splitTitle } from '../run-view';
import { TicketsStore } from '../tickets/tickets-store';
import { TimeLeft } from '../time-left';
import { sourceOf } from './work';

/**
 * What each run needs from the person and the way to it. Nothing is answered here, so a click by
 * mistake decides nothing.
 */
@Component({
  selector: 'ul[gwWaitingRows]',
  imports: [SourceMark, TimeLeft],
  templateUrl: './waiting-rows.html',
  host: { class: 'studio-waiting' },
})
export class WaitingRows {
  readonly runs = input.required<readonly Run[]>();
  /** The person follows a link of the list, which can lead to the page on screen. */
  readonly leave = output<void>();
  /** The person wants to answer the question of a run. Its page opens through the link. */
  readonly answer = output<Run>();

  private readonly store = inject(TicketsStore);
  protected readonly requestPath = requestPath;
  protected readonly rows = computed(() =>
    this.runs().map((run) => {
      const { ticket } = run;
      const issue = this.store.known(ticket);
      const { key, title } =
        issue ?? (ticket ? splitTitle(run.title) : { key: '', title: run.title });
      const source = issue?.source ?? sourceOf(ticket, this.store);
      return { run, key, title, source, href: '#' + runPath(run) };
    }),
  );
}
