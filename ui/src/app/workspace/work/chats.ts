import { Component, computed, input, output, signal, viewChild } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { Run } from '../model';
import { DeleteRunButton } from '../run-delete';
import { active, runPath } from '../run-view';
import { RowAction } from './row-action';
import { found, placeOfRun, wordsOf } from './work';
import { WorkRow } from './work-row';
import { WorkSearch } from './work-search';

/** Every conversation that does not belong to a ticket. */
@Component({
  selector: 'div[gwChats]',
  imports: [DeleteRunButton, GwIcon, RowAction, WorkRow, WorkSearch],
  templateUrl: './chats.html',
  host: { class: 'gw-page gw-page--narrow studio-catalog' },
})
export class Chats {
  readonly runs = input.required<readonly Run[]>();
  readonly create = output<void>();

  private readonly field = viewChild.required(WorkSearch);
  protected readonly active = active;
  protected readonly path = runPath;
  protected readonly place = (run: Run) => placeOfRun(run);
  protected readonly query = signal('');
  /** New conversations come first. The core lists runs in the order they were started. */
  protected readonly chats = computed(() =>
    this.runs()
      .filter((run) => !run.ticket)
      .reverse(),
  );
  protected readonly rows = computed(() =>
    this.chats().filter((run) => found(this.query(), wordsOf(run))),
  );

  protected clear() {
    this.field().clear();
  }
}
