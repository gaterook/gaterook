import { NgTemplateOutlet } from '@angular/common';
import { Component, Injectable, computed, inject, input, signal } from '@angular/core';
import { GwIcon } from '../kit/icons';
import type { PlanStep, Run } from './model';
import { active } from './run-view';

/** The plans that the person has opened or folded, by run. */
@Injectable({ providedIn: 'root' })
export class PlanFolds {
  readonly open = signal<ReadonlyMap<string, boolean>>(new Map());
}

/** Work on files begins with a plan. A chat without folders needs none, and a test makes none. */
export const awaitsPlan = (run: Run) => active(run) && run.test?.state !== 'running' && !!run.checkouts?.length;

/** The plan of the agent: how far the work is, and which step is at hand. It is the first part of Details. */
@Component({
  selector: 'section[gwRunPlan]',
  imports: [GwIcon, NgTemplateOutlet],
  templateUrl: './run-plan.html',
  host: { class: 'gw-section', 'aria-labelledby': 'plan-title' },
})
export class RunPlan {
  readonly run = input.required<Run>();
  readonly steps = input<readonly PlanStep[]>([]);
  private readonly folds = inject(PlanFolds).open;

  protected readonly done = computed(() => this.steps().filter(({ state }) => state === 'done').length);
  protected readonly at = computed(() => this.steps().findIndex(({ state }) => state === 'current'));
  /** The steps are open while something is left to do, until the person decides otherwise for this run. */
  protected readonly open = computed(
    () => this.folds().get(this.run().id) ?? this.done() < this.steps().length,
  );
  /** The step at hand says by its mark what holds it. */
  protected readonly look = computed(() => {
    const { status, waits } = this.run();
    if (status === 'Running') return { icon: '', tone: 'info', words: 'in progress' };
    if (status === 'Needs you')
      return {
        ...{ tone: 'warning', words: 'waiting for you' },
        icon: waits?.request ? 'hourglass' : 'message-circle-question',
      };
    return { icon: 'circle-dot', tone: 'brand', words: 'in progress' };
  });

  protected toggle() {
    this.folds.update((folds) => new Map(folds).set(this.run().id, !this.open()));
  }
}
