import { Component, computed, inject, input } from '@angular/core';
import { AssistStore } from '../assist/assist-store';
import { BusyButton } from '../parts';
import { requestPath, runPath } from '../run-view';
import type { TaskRun } from '../tickets/task-view';
import { TicketsStore, type Issue } from '../tickets/tickets-store';
import { Arrival } from './arrival';
import { needsYou, stageOf, unclosed, unmerged } from './stages';

/** What a row offers besides opening the task. Nothing is decided in the list itself, apart from closing a ticket. */
export function actionOf(
  run?: TaskRun,
  issue?: Issue,
  /** Its release closes the ticket. */
  leaves = false,
): 'answer' | 'request' | 'review' | 'finish' | undefined {
  if (!run) return undefined;
  const { waits, standing, assist } = run;
  if (needsYou(run, issue)) {
    if (assist?.yours && standing?.files) return 'review';
    return waits && (waits.question || !waits.request ? 'answer' : 'request');
  }
  if (stageOf(run, issue) !== 'Done' && unmerged(run) && standing?.files) return assist?.going ? undefined : 'review';
  return !leaves && unclosed([{ run, issue }]).length ? 'finish' : undefined;
}

/** The one button of a row, beside its link. */
@Component({
  selector: 'span[gwRowAction]',
  imports: [BusyButton],
  template: `@let name = issue()?.title ?? run()?.title;
    @switch (action()) {
      @case ('request') {
        <a
          class="gw-btn gw-btn--sm"
          [href]="'#' + requestPath(run()!.waits!.request!)"
          [attr.aria-label]="'Review the request: ' + name"
          >Review</a
        >
      }
      @case ('answer') {
        <a class="gw-btn gw-btn--sm" [href]="path()" [attr.aria-label]="'Answer: ' + name" (click)="lead('question')"
          >Answer</a
        >
      }
      @case ('review') {
        <a class="gw-btn gw-btn--sm" [href]="path()" [attr.aria-label]="'Review: ' + name" (click)="lead('changes')"
          >Review</a
        >
      }
      @case ('finish') {
        <button
          type="button"
          class="gw-btn gw-btn--sm"
          [gwBusy]="store.change(issue()!.id).busy"
          [attr.aria-label]="'Move ' + issue()!.key + ' to Done'"
          (click)="store.finish([issue()!])"
        >
          Move to Done
        </button>
      }
    }`,
  host: { class: 'studio-act' },
})
export class RowAction {
  readonly run = input<TaskRun>();
  readonly issue = input<Issue>();
  protected readonly store = inject(TicketsStore);
  private readonly arrival = inject(Arrival);
  private readonly assist = inject(AssistStore);
  protected readonly requestPath = requestPath;
  protected readonly action = computed(() => actionOf(this.run(), this.issue(), !!this.assist.releaseOf(this.run())));
  protected readonly path = computed(() => '#' + runPath(this.run()!));

  protected lead(part: 'question' | 'changes') {
    this.arrival.to.set({ run: this.run()!, part });
  }
}
