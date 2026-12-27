import { Component, computed, input, output } from '@angular/core';
import { GwIcon } from '../kit/icons';
import type { Account, Run, Thread } from './model';
import { NextBar } from './next-bar';
import { agentName } from './parts';
import { finished } from './run-view';

/** When a plan window ends, in the words of a sentence. */
function renewal(reset: string) {
  const at = new Date(reset);
  if (Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const today = at.toDateString() === new Date().toDateString();
  return today ? `at ${time}` : `on ${at.toLocaleDateString('en-US', { weekday: 'long' })} at ${time}`;
}

interface View {
  readonly icon: string;
  readonly tone: string;
  readonly heading: string;
  readonly text: string;
  readonly ended?: boolean;
  /** Another app can go on where this one has used up its plan. */
  readonly spent?: boolean;
}

/** The bar of a run that has no finished work: its agent ended without a result, or answered and offers something. */
@Component({
  selector: 'gw-run-bar',
  imports: [GwIcon, NextBar],
  template: `@if (view(); as shown) {
    <section
      gwNextBar
      id="run-ended"
      [icon]="shown.icon"
      [tone]="shown.tone"
      [heading]="shown.heading"
      [agent]="agent()"
      [offers]="shown.ended ? null : thread()?.next"
      (chosen)="offered.emit($event)"
    >
      {{ shown.text }}
      <ng-container next>
        @if (shown.ended) {
          @if (shown.spent && other(); as app) {
            <button type="button" class="gw-btn gw-btn--sm" (click)="goOn.emit()">Try again</button>
            <button type="button" class="gw-btn gw-btn--sm gw-btn--primary" (click)="switch.emit(app.id)">
              Switch to {{ app.name }}
            </button>
          } @else {
            @if (run().ticket) {
              <button type="button" class="gw-btn gw-btn--sm" (click)="startOver.emit()">Start over</button>
            }
            <button type="button" class="gw-btn gw-btn--sm gw-btn--primary" (click)="goOn.emit()">
              <svg class="gw-icon gw-icon--sm" lucideIcon="play"></svg>Continue
            </button>
          }
        }
      </ng-container>
    </section>
  }`,
  host: { '[style.display]': "view() ? 'block' : 'none'" },
})
export class RunBar {
  readonly run = input.required<Run>();
  readonly thread = input<Thread>();
  /** The account of the run, with what is left of its plan. */
  readonly account = input<Account>();
  /** Another connected app, for a plan that is used up. */
  readonly other = input<{ readonly id: string; readonly name: string }>();
  /** The agent goes on, as after a message without words. */
  readonly goOn = output<void>();
  readonly startOver = output<void>();
  /** The next message goes to this app. */
  readonly switch = output<string>();
  /** The person sends what the agent has offered. */
  readonly offered = output<string>();

  protected readonly agent = computed(() => agentName(this.run().agent));
  /** What the last line of GateRook says about the end, when the agent did not end by itself. */
  private readonly why = computed(() => {
    const last = this.thread()?.messages.at(-1);
    return last?.role === 'Status' && !last.note ? last.text.trim().split('\n')[0] : '';
  });
  /** When Assist goes on by itself, and what it waits for. */
  private readonly later = computed(() => {
    const { going, after, waits } = this.run().assist ?? {};
    const again = going && after ? renewal(after) : '';
    return again ? `${waits ? waits + ' ' : ''}Assist goes on ${again}.` : '';
  });
  private readonly spent = computed(() => {
    const { fiveHour, weekly } = this.account()?.limits ?? {};
    const gone = [
      ['weekly', weekly],
      ['5-hour', fiveHour],
    ] as const;
    return gone.find(([, limit]) => limit?.left === 0);
  });
  protected readonly view = computed<View | undefined>(() => {
    const { status, steps } = this.run();
    const agent = this.agent();
    const place = steps ? ` at step ${Math.min(steps.done + 1, steps.total)} of ${steps.total}` : '';
    const safe = 'The messages and the changes are still here.';
    const spent = status === 'Failed' ? this.spent() : undefined;
    if (spent) {
      const [name, limit] = spent;
      const again = limit?.reset ? renewal(limit.reset) : '';
      return {
        icon: 'gauge',
        tone: 'warning',
        heading: `${agent} reached its ${name} limit`,
        text: again ? `It renews ${again}. ${safe}` : safe,
        ended: true,
        spent: true,
      };
    }
    const assist = this.later();
    const ends: Readonly<Record<string, View>> = {
      Stopped: { icon: 'circle-pause', tone: 'warning', heading: `${agent} stopped${place}`, text: safe, ended: true },
      Interrupted: {
        icon: 'circle-pause',
        tone: 'warning',
        heading: `${agent} was interrupted${place}`,
        text: assist || 'GateRook closed while it worked. ' + safe,
        ended: true,
      },
      Failed: {
        icon: 'circle-alert',
        tone: 'danger',
        heading: `${agent} could not go on${place}`,
        text: assist || this.why() || safe,
        ended: true,
      },
    };
    if (ends[status]) return ends[status];
    // An answer without changes needs no bar, unless the agent offers something.
    const thread = this.thread();
    const current = thread?.run.id === this.run().id && thread.run.revision === this.run().revision;
    return current && finished(this.run()) && thread.next?.length
      ? { icon: 'circle-check', tone: 'success', heading: `${agent} has finished`, text: '' }
      : undefined;
  });
}
