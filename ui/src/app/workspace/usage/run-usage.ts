import { Component, computed, input, output } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { Account, Run } from '../model';
import { contextLeft, count, short } from '../run-view';
import { clock, fullPrice, priceOf, toneOf, usedBy, windowsOf } from './usage';

/** What the account that answers next has used in a run and what it has left, under the message field. */
@Component({
  selector: 'gw-run-usage',
  imports: [GwIcon],
  templateUrl: './run-usage.html',
})
export class RunUsage {
  readonly run = input.required<Run>();
  readonly limits = input<Account['limits']>({});
  /** The person asks for the details. */
  readonly open = output<void>();

  private readonly now = clock();
  protected readonly short = short;
  protected readonly toneOf = toneOf;
  protected readonly left = computed(() => contextLeft(this.run()));
  protected readonly used = computed(() => usedBy(this.run()).current);
  protected readonly price = computed(() => priceOf(this.used().cost));
  protected readonly windows = computed(() =>
    windowsOf(this.limits(), this.now()).flatMap(({ label, short, left }) =>
      left === undefined ? [] : { label, short, left },
    ),
  );
  protected readonly label = computed(() => {
    const { usage } = this.run();
    const { tokens, cost } = this.used();
    const left = this.left();
    return [
      'Run usage',
      usage && left !== undefined
        ? `${left}% context left (${count(usage.contextLeft)} of ${count(usage.contextSize)} tokens)`
        : 'Context not reported',
      ...this.windows().map((w) => `${w.left}% of ${w.label.toLowerCase()} quota left`),
      tokens ? count(tokens) + ' tokens' : '',
      fullPrice(cost),
    ]
      .filter(Boolean)
      .join(' · ');
  });
}
