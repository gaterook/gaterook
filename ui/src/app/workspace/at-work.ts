import { Component, computed, input, output } from '@angular/core';
import { GwIcon } from '../kit/icons';
import type { Run } from './model';
import { agentName } from './parts';
import { plural } from './run-view';

/**
 * The end of a conversation while something is at work: the agent with the step that its plan has reached, and the
 * subagents that nothing else on the page shows.
 */
@Component({
  selector: 'div[gwAtWork]',
  imports: [GwIcon],
  template: `@if (working()) {
      <span class="gw-spinner gw-spinner--sm gw-fg-info" aria-hidden="true"></span>
      <p id="agent-working" role="status"
        ><strong>{{ phase() || agent() + ' is working' }}</strong>
        @if (!phase() && run().steps; as steps) {
          @if (steps.now) {
            <span class="gw-fg-muted">· step {{ steps.done + 1 }} of {{ steps.total }}</span>
            <span class="studio-working-step">{{ steps.now }}</span>
          }
        }</p
      >
      @if (stoppable()) {
        <button type="button" class="gw-btn gw-btn--ghost gw-btn--sm" id="agent-stop" (click)="stop.emit()"
          ><svg class="gw-icon gw-icon--sm" lucideIcon="square"></svg>Stop</button
        >
      }
    }
    @if (helpers(); as count) {
      <button type="button" class="gw-btn gw-btn--ghost gw-btn--sm" id="subagents-working" (click)="details.emit()"
        >{{ plural(count, 'subagent') }} working</button
      >
    }`,
  host: { class: 'studio-working', '[style.display]': "working() || helpers() ? null : 'none'" },
})
export class AtWork {
  readonly run = input.required<Run>();
  /** What the person waits for before the agent can begin. */
  readonly phase = input('');
  /** How many subagents work out of sight. */
  readonly helpers = input(0);
  /** The message box has Stop only while it is empty. */
  readonly stoppable = input(false);
  readonly stop = output<void>();
  readonly details = output<void>();
  protected readonly plural = plural;
  /** Between two turns Assist decides what comes next. */
  protected readonly agent = computed(() => (this.run().assist?.going ? 'Assist' : agentName(this.run().agent)));
  /** A test shows its own progress in its card. */
  protected readonly working = computed(() => {
    const { status, test } = this.run();
    return status === 'Running' && test?.state !== 'running';
  });
}
