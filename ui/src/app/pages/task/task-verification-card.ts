import { ChangeDetectionStrategy, Component, computed, effect, inject, input, linkedSignal, output, resource, signal } from '@angular/core';
import {
  DevelopmentApi, ObservedCheck, Run, WorkProfile,
} from '../../core/api/development.api';
import { problem } from '../tasks/trackers.data';

@Component({
  selector: 'section[gwTaskVerification]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {class: 'gw-card', 'aria-labelledby': 'tk-evidence-title'},
  templateUrl: './task-verification-card.html',
})
export class GwTaskVerification {
  private readonly api = inject(DevelopmentApi);
  readonly run = input.required<Run>();
  readonly changed = output<Run>();
  readonly refresh = output<void>();

  protected readonly errorMessage = (error: unknown) => problem(error, 'Verification unavailable').detail;
  private readonly runId = computed(() => this.run().id);
  protected readonly state = resource({
    params: () => this.run().pipeline?.workPolicy ? JSON.stringify([
      this.runId(), this.run().pipeline?.stage, this.run().pipeline?.round, this.run().pipeline?.waiting, this.run().state]) : undefined,
    loader: ({params}) => this.api.verificationRecord((JSON.parse(params) as string[])[0]),
  });
  protected readonly record = computed(() => this.state.hasValue() ? this.state.value() : null);
  constructor() {
    effect(onCleanup => {
      const run = this.run();
      if (!run.pipeline?.workPolicy || !['working', 'idle'].includes(run.state) ||
          !['implementation', 'checks'].includes(run.pipeline.stage)) return;
      const timer = setInterval(() => { if (!this.state.isLoading()) this.state.reload(); }, 5000);
      onCleanup(() => clearInterval(timer));
    });
  }

  protected readonly latest = computed(() => this.record()?.checks.filter(c =>
    !['awaiting-approval', 'revoked', 'superseded'].includes(c.outcome)).at(-1));
  protected readonly busy = signal('');
  protected readonly fault = signal('');
  protected readonly changes = linkedSignal({source: this.runId, computation: () => ''});
  protected readonly showChangeRequest = computed(() => {
    const r = this.run();
    return r.pipeline?.stage === 'hand-off' && ['idle', 'ready'].includes(r.state);
  });

  protected summary(c: ObservedCheck): string {
    switch (c.outcome) {
      case 'baseline-captured': return 'The starting revision is saved.';
      case 'expected-red': return 'The test reproduced the expected failure before the fix.';
      case 'passed':
        if (c.phase === 'green') return 'The same test passed after the fix.';
        if (c.recipe === 'markdown-links') return 'The document links resolve.';
        return c.passed === 1 ? '1 test passed.' : c.passed + ' tests passed.';
      case 'build-passed': return 'The affected project built successfully.';
      case 'agent-reviewed': return 'The agent inspected the changed document.';
      case 'manual-passed': return 'The document inspection was recorded.';
      case 'running': return 'GateRook is running the check on the task changes.';
      case 'environment-blocked': return 'The check needs a local prerequisite. ' + c.diagnostic;
      case 'product-failure': return 'The check found a failure in the changes.';
      case 'interrupted': return 'The check was interrupted.';
      default: return 'The check has yet to establish a result.';
    }
  }

  private async act(name: string, action: () => Promise<void>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(name);
    this.fault.set('');
    const id = this.run().id;
    try {
      await action();
      if (this.run().id === id) this.refresh.emit();
    } catch (e) {
      if (this.run().id === id) this.fault.set(problem(e, 'Verification could not continue').detail);
    } finally {
      if (this.run().id === id) this.state.reload();
      this.busy.set('');
    }
  }

  protected escalate(profile: WorkProfile): void {
    const run = this.run(), p = run.pipeline;
    if (p?.waiting !== 'profile') return;
    void this.act('profile', async () => this.changed.emit(await this.api.changeWorkProfile(run.id, profile, p.round)));
  }

  protected requestChanges(): void {
    const run = this.run(), p = run.pipeline, text = this.changes().trim();
    if (!p || !text || !this.showChangeRequest()) return;
    void this.act('changes', async () => {
      this.changed.emit(await this.api.requestWorkChanges(run.id, text, p.stage, p.round));
      this.changes.set('');
    });
  }
}
