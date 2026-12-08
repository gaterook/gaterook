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

const roles = {
  analyze: { label: 'Analysis', source: 'Based on' },
  implement: { label: 'Implementation', source: 'Revises' },
  verify: { label: 'Verification', source: 'Checks' },
  review: { label: 'Review', source: 'Checks' },
} as const;
const awaitingChecks = { label: 'Awaiting checks', tone: 'neutral' } as const;
const verdicts = {
  pass: { label: 'Passed', tone: 'success' },
  fail: { label: 'Failed', tone: 'danger' },
  blocked: { label: 'Blocked', tone: 'warning' },
} as const;

interface Worker {
  id: string;
  seq: number;
  title: string;
  repository: string;
  model: string;
  status: keyof typeof states;
  group: string;
  role: string;
  sourceJobId: string;
  sourceRelation: string;
  badge: { label: string; tone: string };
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
    const state = status as Worker['status'];
    const action = value(data, 'disposition');
    const decision = state === 'processed' && Object.hasOwn(dispositions, action)
      ? dispositions[action as keyof typeof dispositions] : null;
    const reported = value(data, 'verdict');
    const verdict = Object.hasOwn(verdicts, reported) ? verdicts[reported as keyof typeof verdicts] : null;
    const roleName = value(data, 'role');
    const role = Object.hasOwn(roles, roleName) ? roles[roleName as keyof typeof roles] : null;
    const statusBadge = roleName === 'implement' && state === 'completed' ? awaitingChecks : states[state];
    workers.set(id, {
      id, seq: item.seq, status: state,
      group: value(data, 'group'), role: role?.label ?? '',
      sourceJobId: value(data, 'sourceJobId'), sourceRelation: role?.source ?? 'Based on',
      title: value(data, 'title') || id, repository: value(data, 'repository'),
      model: value(data, 'model') || previous?.model || '',
      result: value(data, 'result') || previous?.result || '',
      badge: verdict ?? decision ?? statusBadge,
      disposition: verdict && decision ? decision.label : '',
    });
  }
  return [...workers.values()];
}

function byField(workers: readonly Worker[], field: 'group' | 'role'): Map<string, Worker[]> {
  const result = new Map<string, Worker[]>();
  for (const worker of workers) {
    const key = worker[field];
    const existing = result.get(key);
    if (existing) existing.push(worker);
    else result.set(key, [worker]);
  }
  return result;
}

function finished(workers: readonly Worker[]): number {
  return workers.filter(worker => worker.status !== 'queued' && worker.status !== 'running').length;
}

@Component({
  selector: 'section[gwTurboWorkers]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-card', 'aria-labelledby': 'tk-turbo-workers-heading' },
  templateUrl: './run-turbo-workers.html',
  styleUrl: './run-turbo-workers.css',
})
export class GwTurboWorkers {
  readonly run = input.required<Run>();
  readonly items = input.required<readonly RunItem[]>();
  protected readonly workers = computed(() => workersOf(this.items()));
  protected readonly titles = computed(() => new Map(this.workers().map(worker => [worker.id, worker.title])));
  protected readonly finished = computed(() => finished(this.workers()));
  protected readonly groups = computed(() => [...byField(this.workers(), 'group')].map(([name, assignments]) => ({
    name, total: assignments.length, finished: finished(assignments),
    roles: [...byField(assignments, 'role')].map(([role, workers]) => ({ role, workers })),
  })));
}
