import {
  Component,
  ElementRef,
  booleanAttribute,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { RunState } from '../parts';
import { plural, splitTitle } from '../run-view';
import { peopleOf, type TaskRun, type taskUsage } from '../tickets/task-view';
import { initials, personTone } from '../tickets/ticket-icons';
import { TicketsStore, type Issue } from '../tickets/tickets-store';
import { age, type Place } from './work';

const sources = {
  jira: { name: 'Jira', icon: 'layers', tone: 'info' },
  github: { name: 'GitHub', icon: 'circle-dot', tone: 'primary' },
  chat: { name: 'Quick chat', icon: 'message-square', tone: 'muted' },
  // The ticket system is not connected any more.
  task: { name: 'Task', icon: 'square-check', tone: 'muted' },
} as const;

/** A ticket or a chat in a list of work: where it comes from, who takes part and how its run stands. */
@Component({
  selector: 'a[gwWorkRow]',
  imports: [GwIcon, RunState],
  templateUrl: './work-row.html',
  host: {
    class: 'studio-row',
    '[attr.aria-describedby]': "issue() ? 'people-' + issue()!.id : null",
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
  readonly run = input<TaskRun>();
  readonly status = input.required<string>();
  readonly place = input.required<Place>();
  /** The status in the ticket system goes along. */
  readonly detailed = input(false, { transform: booleanAttribute });
  readonly usage = input<ReturnType<typeof taskUsage>>(null);

  protected readonly store = inject(TicketsStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  /** Escape puts the names away until the person comes back to the row. */
  protected readonly hidden = signal(false);
  /** The names go under the row where there is no room above it. */
  protected readonly below = signal(false);
  protected readonly peopleOf = peopleOf;
  protected readonly initials = initials;
  protected readonly personTone = personTone;
  protected readonly plural = plural;
  protected readonly age = age;
  protected readonly source = computed(() => {
    const issue = this.issue();
    if (issue) return sources[issue.source];
    const ticket = this.run()?.ticket;
    if (!ticket) return sources.chat;
    return sources[this.store.binding(ticket)?.provider ?? 'task'];
  });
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
