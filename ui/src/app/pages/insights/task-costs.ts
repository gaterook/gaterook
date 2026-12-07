import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, resource, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { InsightsApi, TaskUsageTotals } from '../../core/api/insights.api';
import { EventStream } from '../../core/events/event-stream';
import { CoreStore } from '../../core/stores/core.store';
import { formatCount } from '../../core/time/time-format';
import { TimeService } from '../../core/time/time.service';
import { GwToggle } from '../../kit/disclosure';
import { clientName } from '../../kit/elements/shared/client-mark';
import { InsightsRangeKey, rangeQuery, rangeWords } from './insights-view';

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });

function usd(value: number): string {
  return value > 0 && value < 0.000001 ? '<$0.000001' : dollars.format(value);
}

@Component({
  selector: 'gw-task-costs',
  imports: [GwToggle, NgTemplateOutlet, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './task-costs.html',
})
export class TaskCosts {
  readonly range = input.required<InsightsRangeKey>();
  readonly activityFiltered = input(false);
  protected readonly group = signal<'task' | 'model'>('task');
  private readonly api = inject(InsightsApi);
  private readonly core = inject(CoreStore);
  private readonly time = inject(TimeService);
  protected readonly costs = resource({
    params: () => this.core.running() ? { key: this.range(), instance: this.core.instanceChanges() } : undefined,
    loader: ({ params }) => this.api.taskCosts(rangeQuery(params.key, this.time.now())),
  });
  protected readonly hasEstimates = computed(() =>
    this.costs.hasValue() && this.costs.value().tasks.some(task => task.totals.estimatedUsd !== null));
  protected readonly rangeWords = rangeWords;
  protected readonly clientName = clientName;

  constructor() {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = inject(EventStream).on('development.run', () => {
      if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          this.costs.reload();
        }, 15_000);
      }
    });
    inject(DestroyRef).onDestroy(() => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    });
  }

  protected count(value: number | null): string {
    return value === null ? '—' : formatCount(value);
  }

  protected cost(totals: TaskUsageTotals): string {
    const { reportedUsd, estimatedUsd } = totals;
    return reportedUsd === null && estimatedUsd === null ? 'Unavailable' : usd((reportedUsd ?? 0) + (estimatedUsd ?? 0));
  }

  protected priceBasis({ reportedUsd, estimatedUsd, unpricedSamples }: TaskUsageTotals): string {
    if (reportedUsd === null && estimatedUsd === null) return '';
    const basis = reportedUsd === null ? 'Estimated' : estimatedUsd === null ? 'Reported'
      : `${usd(reportedUsd)} reported + ${usd(estimatedUsd)} estimated`;
    if (unpricedSamples === 0) return basis;
    const reports = unpricedSamples === 1 ? 'report' : 'reports';
    return `${basis} · ${formatCount(unpricedSamples)} usage ${reports} without a separate price`;
  }
}
