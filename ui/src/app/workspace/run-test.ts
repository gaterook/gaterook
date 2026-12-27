import { Component, computed, inject, input, output } from '@angular/core';
import type { Run, Thread } from './model';
import { RunCheck } from './run-check';
import { RunReviews } from './run-reviews';
import { begun, testSignal } from './test-state';

/** The test of the finished work at the end of its conversation, once it has begun. Until then the bar offers it. */
@Component({
  selector: 'gw-run-test',
  imports: [RunCheck],
  template: `@defer (on immediate) {
    @if (shown(); as now) {
      <gw-run-check
        [run]="run()"
        [test]="now"
        [criteria]="criteria()"
        [allowed]="allowed()"
        [refresh]="refresh()"
        (failed)="failed.emit($event)"
        (ready)="ready.emit()"
      />
    }
  }`,
  host: { id: 'review-check' },
})
export class RunTest {
  readonly run = input.required<Run>();
  readonly thread = input<Thread>();
  readonly criteria = input<readonly string[]>();
  readonly allowed = input<() => boolean>(() => true);
  readonly refresh = input.required<() => Promise<void>>();
  readonly failed = output<string>();
  readonly ready = output<void>();
  private readonly test = testSignal(this.run, this.thread, inject(RunReviews));
  protected readonly shown = computed(() => {
    const test = this.test();
    return test && begun(test) ? test : undefined;
  });
}
