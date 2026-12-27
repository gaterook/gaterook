import { Component, ElementRef, computed, inject, input, signal } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { AssistStore } from '../assist/assist-store';
import { sources } from '../parts';
import { plural, splitTitle } from '../run-view';
import { peopleOf, type TaskRun, type taskUsage } from '../tickets/task-view';
import { initials, personTone } from '../tickets/ticket-icons';
import { TicketsStore, type Issue } from '../tickets/tickets-store';
import { actionOf } from './row-action';
import { StageMark, StageReason } from './stage-parts';
import { reasonOf } from './stages';
import { age, sourceOf, type Place } from './work';

/** A ticket or a chat in a list of work: its stage, where it comes from and why it stands there. */
@Component({
  selector: 'a[gwWorkRow]',
  imports: [GwIcon, StageMark, StageReason],
  templateUrl: './work-row.html',
  host: {
    class: 'studio-row',
    '[attr.aria-describedby]': "somebody() ? 'people-' + issue()!.id : null",
    '[attr.data-hide-people]': "hidden() ? '' : null",
    '(keydown.escape)': 'hidden.set(true)',
    '(blur)': 'hidden.set(false)',
    '(mouseleave)': 'hidden.set(false)',
    '(focus)': 'settle()',
    '(pointerenter)': 'settle()',
  },
})
export class WorkRow {
  /** The ticket of the row. A chat has none, nor has work whose ticket this account cannot see. */
  readonly issue = input<Issue>();
  readonly showTrackerStatus = input(false);
  readonly run = input<TaskRun>();
  readonly place = input.required<Place>();
  readonly usage = input<ReturnType<typeof taskUsage>>(null);

  protected readonly store = inject(TicketsStore);
  private readonly assist = inject(AssistStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  /** Escape puts the names away until the person comes back to the row. */
  protected readonly hidden = signal(false);
  /** The names go under the row where there is no room above it. */
  protected readonly below = signal(false);
  protected readonly reason = computed(() => reasonOf(this.run(), this.issue()));
  /** Whose task it is, unless it is the person's own or the row has something to do. */
  protected readonly somebody = computed(() => {
    const issue = this.issue();
    if (!issue || actionOf(this.run(), issue, !!this.assist.releaseOf(this.run()))) return undefined;
    const people = peopleOf(issue);
    return people.owners.length === 1 && people.owners[0] === 'You' ? undefined : people;
  });
  /** A list says how much context is left only once there is little of it. */
  protected readonly low = computed(() => {
    const usage = this.usage();
    return usage?.percent != null && usage.percent <= 20 ? usage : undefined;
  });
  protected readonly initials = initials;
  protected readonly personTone = personTone;
  protected readonly plural = plural;
  protected readonly age = age;
  protected readonly source = computed(
    () => this.issue()?.source ?? sourceOf(this.run()?.ticket, this.store),
  );
  protected readonly from = computed(() => sources[this.source()].name);
  /** A run on a ticket has the name of the ticket, so the row can do without the ticket itself. */
  protected readonly name = computed(() => {
    const run = this.run();
    return (
      this.issue() ??
      (run?.ticket ? splitTitle(run.title ?? '') : { key: '', title: run?.title ?? '' })
    );
  });

  protected settle() {
    const people = this.host.querySelector<HTMLElement>('.studio-people');
    const names = people?.querySelector<HTMLElement>('[role=tooltip]');
    const page = this.host.closest('main');
    if (!people || !names || !page) return;
    const room = people.getBoundingClientRect().top - page.getBoundingClientRect().top;
    this.below.set(room < names.offsetHeight + people.offsetHeight);
  }
}
