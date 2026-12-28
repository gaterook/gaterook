import { Component, computed, inject, input } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { AssistStore } from '../assist/assist-store';
import type { Run } from '../model';
import { agentName } from '../parts';
import { DiffStats } from '../run-review';
import { typeIcons } from '../tickets/ticket-icons';
import { systemName, type Issue } from '../tickets/tickets-store';
import { atWork, reasonOf, type Reason } from './stages';

const phases = { todo: 'neutral', active: 'info', done: 'success' } as const;
const types: Readonly<Record<string, string>> = { Bug: 'danger', Story: 'success' };

/**
 * A task or a chat in the list beside a conversation. The first line has its title and what it waits for, the second one
 * its ticket and how far the plan of its agent is.
 */
@Component({
  selector: 'a[gwTaskCard]',
  imports: [DiffStats, GwIcon],
  templateUrl: './task-card.html',
  host: { class: 'studio-task' },
})
export class TaskCard {
  readonly name = input.required<string>();
  /** The key of its ticket. A chat has none. */
  readonly key = input('');
  readonly run = input<Run>();
  /** The ticket, once it is loaded. */
  readonly issue = input<Issue>();

  private readonly assist = inject(AssistStore);
  protected readonly reason = computed<Reason | undefined>(() => {
    const [run, issue] = [this.run(), this.issue()];
    const turn = run || !issue ? undefined : this.assist.turnOf(issue.id);
    if (turn === undefined) return reasonOf(run, issue);
    return { text: turn ? `Autopilot, after ${turn} ${turn === 1 ? 'other' : 'others'}` : 'Next for Autopilot' };
  });
  /** The agent at work, and what it does. */
  protected readonly working = computed(() => {
    const run = this.run();
    if (!run || !atWork(run)) return '';
    const [agent, what] = [agentName(run.agent), this.reason()?.text];
    return `${agent} · ${!what || what === agent ? 'Working' : what}`;
  });
  protected readonly kind = computed(() => {
    const issue = this.issue();
    if (issue) {
      const { type, source } = issue;
      return {
        name: type,
        icon: typeIcons[type] ?? (source === 'github' ? 'circle-dot' : 'square-check'),
        tone: types[type] ?? 'muted',
      };
    }
    if (this.run()?.ticket) return undefined;
    return { name: 'Chat', icon: 'message-square', tone: 'muted' };
  });
  protected readonly status = computed(() => {
    const issue = this.issue();
    return (
      issue && {
        name: issue.status,
        tone: phases[issue.phase],
        tip: `${systemName(issue.source)}: ${issue.status}`,
      }
    );
  });
  protected readonly plan = computed(() => {
    const steps = this.run()?.steps;
    return steps && { ...steps, words: `${steps.done} of ${steps.total} steps done` };
  });
}
