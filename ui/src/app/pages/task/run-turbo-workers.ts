import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { Run, RunItem } from '../../core/api/development.api';

const states = {
  queued: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Running', tone: 'info' },
  completed: { label: 'Completed', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  processed: { label: 'Processed', tone: 'neutral' },
} as const;

const dispositions = {
  integrated: { label: 'Integrated', tone: 'success' },
  discarded: { label: 'Discarded', tone: 'neutral' },
  reviewed: { label: 'Reviewed', tone: 'info' },
} as const;

interface Worker {
  id: string;
  seq: number;
  title: string;
  repository: string;
  model: string;
  status: keyof typeof states;
  badge: { label: string; tone: string };
  result: string;
}

function value(payload: RunItem['payload'], key: string): string {
  return typeof payload[key] === 'string' ? payload[key].trim() : '';
}

export function workersOf(items: readonly RunItem[]): Worker[] {
  const workers = new Map<string, Worker>();
  for (const item of items) {
    if (item.kind !== 'turbo_worker') continue;
    const data = item.payload;
    const id = value(data, 'jobId');
    const status = value(data, 'status');
    const previous = workers.get(id);
    if (!id || !Object.hasOwn(states, status) || (previous && previous.seq >= item.seq)) continue;
    const disposition = value(data, 'disposition');
    workers.set(id, {
      id, seq: item.seq, status: status as Worker['status'],
      title: value(data, 'title') || id, repository: value(data, 'repository'),
      model: value(data, 'model') || previous?.model || '',
      result: value(data, 'result') || previous?.result || '',
      badge: status === 'processed' && Object.hasOwn(dispositions, disposition)
        ? dispositions[disposition as keyof typeof dispositions] : states[status as Worker['status']],
    });
  }
  return [...workers.values()];
}

@Component({
  selector: 'section[gwTurboWorkers]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-card', 'aria-labelledby': 'tk-turbo-workers-heading' },
  template: `
    <header class="gw-card__header">
      <div class="gw-card__heading">
        <h2 class="gw-card__title" id="tk-turbo-workers-heading">TurboCode workers</h2>
        <p class="gw-card__description" role="status">
          @if (workers().length) { <span class="worker-count">{{ finished() }} of {{ workers().length }} finished</span> · }
          <span>Up to {{ run().turboConcurrency ?? 25 }} in parallel</span>
        </p>
      </div>
    </header>
    @if (workers().length) {
      <div class="gw-card__body">
        <ul class="gw-stack worker-list" aria-label="Worker tasks" tabindex="0">
          @for (worker of workers(); track worker.id) {
            <li class="gw-stack gw-stack--sm">
              <div class="worker-heading">
                <h3 class="gw-text-body">{{ worker.title }}</h3>
                <span class="gw-badge gw-badge--{{ worker.badge.tone }}">{{ worker.badge.label }}</span>
              </div>
              @if (worker.repository || worker.model) {
                <p class="gw-text-caption gw-fg-secondary">
                  {{ worker.repository }}@if (worker.model) { {{ worker.repository ? ' · ' : '' }}Model {{ worker.model }} }
                </p>
              }
              @if (worker.result) { <p class="gw-text-small worker-result">{{ worker.result }}</p> }
            </li>
          }
        </ul>
      </div>
    }
  `,
  styles: `
    .worker-count { white-space: nowrap; }
    .worker-list { max-block-size: 60vh; overflow-y: auto; }
    .worker-list li { min-inline-size: 0; overflow-wrap: anywhere; }
    .worker-list li + li {
      border-block-start: var(--gw-border-width-default) solid var(--gw-color-border-subtle);
      padding-block-start: var(--gw-space-3);
    }
    .worker-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--gw-space-1) var(--gw-space-2); }
    .worker-heading h3 { flex: 1 1 12rem; min-inline-size: 0; font-weight: var(--gw-font-weight-medium); }
    .worker-result { white-space: pre-wrap; }
  `,
})
export class GwTurboWorkers {
  readonly run = input.required<Run>();
  readonly items = input.required<readonly RunItem[]>();
  protected readonly workers = computed(() => workersOf(this.items()));
  protected readonly finished = computed(() => this.workers().filter(w => w.status !== 'queued' && w.status !== 'running').length);
}
