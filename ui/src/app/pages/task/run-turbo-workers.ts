import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { Run, RunItem } from '../../core/api/development.api';

const states = {
  queued: 'Queued', running: 'Running', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', processed: 'Processed',
} as const;

const dispositions = { integrated: 'Integrated', discarded: 'Discarded', reviewed: 'Reviewed' } as const;

interface Worker {
  id: string;
  seq: number;
  title: string;
  repository: string;
  model: string;
  status: keyof typeof states;
  disposition: string;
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
      disposition: Object.hasOwn(dispositions, disposition) ? dispositions[disposition as keyof typeof dispositions] : '',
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
          @if (workers().length) { {{ finished() }} of {{ workers().length }} finished · }
          Up to {{ run().turboConcurrency ?? 25 }} in parallel
        </p>
      </div>
    </header>
    @if (workers().length) {
      <ul class="gw-card__body gw-stack" aria-label="Worker tasks" tabindex="0">
        @for (worker of workers(); track worker.id) {
          <li class="gw-stack gw-stack--sm">
            <div class="worker-heading">
              <h3 class="gw-text-body">{{ worker.title }}</h3>
              <span class="gw-badge" [class.gw-badge--info]="worker.status === 'running'"
                [class.gw-badge--danger]="worker.status === 'failed'"
                [class.gw-badge--success]="worker.status === 'completed' || worker.status === 'processed'">
                {{ states[worker.status] }}
              </span>
            </div>
            @if (worker.repository || worker.model || worker.disposition) {
              <p class="gw-text-caption gw-fg-secondary">
                {{ worker.repository }}@if (worker.model) { {{ worker.repository ? ' · ' : '' }}Model {{ worker.model }} }
                @if (worker.disposition) { {{ worker.repository || worker.model ? ' · ' : '' }}{{ worker.disposition }} }
              </p>
            }
            @if (worker.result) { <p class="gw-text-small worker-result">{{ worker.result }}</p> }
          </li>
        }
      </ul>
    }
  `,
  styles: `
    .worker-heading { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--gw-space-2); }
    ul { max-block-size: 60vh; overflow-y: auto; }
    li { min-width: 0; overflow-wrap: anywhere; }
    .worker-result { white-space: pre-wrap; }
  `,
})
export class GwTurboWorkers {
  readonly run = input.required<Run>();
  readonly items = input.required<readonly RunItem[]>();
  protected readonly states = states;
  protected readonly workers = computed(() => workersOf(this.items()));
  protected readonly finished = computed(() => this.workers().filter(w => w.status !== 'queued' && w.status !== 'running').length);
}
