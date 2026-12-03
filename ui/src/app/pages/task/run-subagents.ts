import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { DevelopmentApi, Run } from '../../core/api/development.api';
import { duration } from '../../core/time/time-format';
import { TimeService } from '../../core/time/time.service';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { GwChatMarkdown } from './chat-markdown';
import { Subagent } from './task.data';

/**
 * The run's subagents beside the conversation: the ones that work first, each with how long it has worked and Stop
 * when the agent can stop one alone; then the finished ones under "N finished". A row opens to the subagent's own
 * steps and its answer, as its agent reported them.
 */
@Component({
  selector: 'section[gwRunSubagents]',
  imports: [NgTemplateOutlet, GwIcon, GwChatMarkdown],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-card', 'aria-labelledby': 'tk-agents-t' },
  templateUrl: './run-subagents.html',
  styles: `
    .agents { display: flex; flex-direction: column; gap: var(--gw-space-1); margin: 0; padding: 0; list-style: none; }
    .agents__row { display: flex; align-items: center; gap: var(--gw-space-2); min-width: 0; }
    .agents__open { flex: 1 1 auto; min-width: 0; justify-content: flex-start; }
    .agents__detail { margin: 0 0 var(--gw-space-2) var(--gw-space-6); }
  `,
})
export class GwRunSubagents {
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  private readonly time = inject(TimeService);

  readonly run = input.required<Run>();
  readonly agent = input.required<string>();
  readonly subagents = input.required<readonly Subagent[]>();

  protected readonly working = computed(() => this.subagents().filter((a) => running(a)));
  protected readonly finished = computed(() => this.subagents().filter((a) => !running(a)));
  /** Stop shows only where it works: the agent stops one subagent alone, and the run is active. */
  protected readonly stops = computed(
    () =>
      !!this.run().stopsSubagents && (this.run().state === 'working' || this.run().state === 'idle'),
  );
  protected readonly showFinished = signal(false);
  protected readonly open = signal<ReadonlySet<string>>(new Set());
  /** The subagent being stopped: its button waits. */
  protected readonly stopping = signal<string | null>(null);

  protected readonly running = running;

  /** "4 min" since its call last changed, which is about when it started while it works. */
  protected since(a: Subagent): string {
    return duration(Math.max(0, this.time.now() - Date.parse(a.at)));
  }

  protected toggle(id: string): void {
    this.open.update((now) => {
      const next = new Set(now);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  protected async stop(a: Subagent): Promise<void> {
    if (this.stopping()) return;
    this.stopping.set(a.id);
    try {
      await this.api.stopSubagent(this.run().id, a.id);
      this.toasts.show({ title: 'Subagent stopping', body: `${this.agent()} goes on without it.` });
    } catch (e) {
      const p = problem(e, 'The subagent wasn’t stopped');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.stopping.set(null);
    }
  }
}

function running(a: Subagent): boolean {
  return a.status === 'pending' || a.status === 'in_progress';
}
