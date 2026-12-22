import { Component, computed, input, viewChild } from '@angular/core';
import { GwDialog } from '../kit/dialog';
import { GwIcon } from '../kit/icons';
import type { Run } from './model';
import { AgentMark } from './parts';
import { contextLeft, count, short } from './run-view';

/** How much of the context window a run has left, with the tokens it reported. */
@Component({
  selector: 'gw-run-usage',
  imports: [AgentMark, GwDialog, GwIcon],
  templateUrl: './run-usage.html',
})
export class RunUsage {
  readonly run = input.required<Run>();
  /** Its place among the runs of the ticket, from 1. A chat has none. */
  readonly number = input(0);
  readonly account = input('');
  readonly model = input('');
  private readonly dialog = viewChild.required(GwDialog);
  /** The core starts the title of a ticket's run with the key of the ticket. */
  protected readonly title = computed(() => {
    const { title } = this.run();
    return this.number() ? title.replace(' · ', () => ` · Run ${this.number()} · `) : title;
  });
  protected readonly count = count;
  protected readonly short = short;
  protected readonly left = computed(() => contextLeft(this.run()));
  protected readonly tone = computed(() => {
    const left = this.left() ?? 100;
    return left <= 10 ? 'danger' : left <= 20 ? 'warning' : 'brand';
  });
  protected readonly level = computed(
    () => ({ danger: 'critical', warning: 'warn', brand: '' })[this.tone()],
  );
  protected readonly context = computed(() => {
    const usage = this.run().usage;
    return usage?.contextSize
      ? `${count(usage.contextLeft)} of ${count(usage.contextSize)} tokens`
      : '';
  });
  protected readonly label = computed(() => {
    const context = this.context()
      ? `${this.left()}% context left (${this.context()})`
      : 'Context not reported';
    const { tokens } = this.run();
    return `Run usage · ${context}` + (tokens ? ` · ${count(tokens)} tokens` : '');
  });
  protected readonly parts = computed(() => {
    const { counts } = this.run();
    return [
      ['Input', counts?.input],
      ['Output', counts?.output],
      ['Cache reads', counts?.cacheReads],
      ['Cache writes', counts?.cacheWrites],
    ] as const;
  });
  protected open() {
    this.dialog().open();
  }
  protected close() {
    this.dialog().close();
  }
}
