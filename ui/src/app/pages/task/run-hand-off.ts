import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';
import { DevelopmentApi, HandOffPlan, HandedOff, Run } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { handOffText } from './task.data';

/**
 * Hand off (kit task.html): exactly what GateRook does with a reviewed run (commit and push its branch, the pull
 * request, the comment, the issue's new status and its work log), as the core planned it. The plan's head and tree go
 * back with it, so a worktree that changed since is refused (409) instead of pushed unseen.
 */
@Component({
  selector: 'form[gwRunHandOff]',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'gw-card',
    method: 'dialog',
    'aria-labelledby': 'tk-handoff-t',
    '(submit)': 'submit($event)',
  },
  templateUrl: './run-hand-off.html',
})
export class GwRunHandOff {
  private readonly api = inject(DevelopmentApi);
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);

  readonly run = input.required<Run>();
  readonly plan = input.required<HandOffPlan>();
  /** The agent's name: the description is made from its summary. */
  readonly agent = input('');
  readonly handedOff = output<HandedOff>();
  /** The worktree changed since the plan was read: the page reads it again. */
  readonly stale = output<void>();

  protected readonly github = computed(() => this.run().trackerKind === 'github');
  /** GateRook opens the pull request (or the compare page for it); none when one is open already or none can be. */
  protected readonly prStep = computed(() => {
    const p = this.plan();
    return (
      !!p.repository &&
      (p.pullRequestVia === 'connection' ||
        p.pullRequestVia === 'cli' ||
        p.pullRequestVia === 'page')
    );
  });
  /** The moves to a status: leaving the issue as it is is the unchecked box. GitHub's issue closes with the pull request. */
  protected readonly moves = computed(() =>
    this.github() ? [] : this.plan().moves.filter((m) => m.id !== 'leave'),
  );
  /** `Fixes #412` in the suggested description: merged, the pull request closes the issue. */
  protected readonly fixes = computed(
    () => /^Fixes (\S+)$/m.exec(this.plan().pullRequestBody)?.[1] ?? null,
  );

  protected readonly commitMessage = linkedSignal(() => this.plan().commitMessage);
  protected readonly body = linkedSignal(() => this.plan().pullRequestBody);
  protected readonly pullRequest = linkedSignal(() => this.prStep());
  /** The comment links the pull request open already, or the one GateRook opens; the compare page opens none yet. */
  protected readonly commentLinks = computed(
    () =>
      this.plan().pullRequestVia === 'open' ||
      (this.prStep() && this.pullRequest() && this.plan().pullRequestVia !== 'page'),
  );
  protected readonly draft = signal(false);
  protected readonly comment = linkedSignal(
    () => this.plan().comment && !!this.plan().summary?.trim(),
  );
  protected readonly move = linkedSignal(() => this.moves().some((m) => m.preferred));
  protected readonly moveId = linkedSignal(
    () => (this.moves().find((m) => m.preferred) ?? this.moves()[0])?.id ?? '',
  );
  protected readonly worklog = linkedSignal(() => this.plan().worklog ?? false);
  protected readonly sending = signal(false);
  protected readonly blocked = computed(
    () => this.sending() || this.plan().problems.length > 0 || !this.commitMessage().trim(),
  );

  protected async submit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.blocked()) return;
    this.sending.set(true);
    const run = this.run();
    const plan = this.plan();
    const move = this.move() ? this.moves().find((m) => m.id === this.moveId()) : undefined;
    const pullRequest = this.prStep() && this.pullRequest();
    const body = this.github() && pullRequest ? this.body() : null;
    try {
      const done = await this.api.handOff(run.id, {
        headSha: plan.headSha,
        treeSha: plan.treeSha,
        commitMessage: this.commitMessage().trim(),
        pullRequest,
        draft: pullRequest && this.draft(),
        ...(body !== null ? { pullRequestBody: body } : {}),
        ...(this.comment() && plan.summary?.trim() ? { comment: plan.summary } : {}),
        ...(move ? { moveId: move.id } : {}),
        ...(plan.worklog !== null ? { worklog: this.worklog() } : {}),
      });
      const h = done.handoff;
      const fixes = body !== null ? (/^Fixes (\S+)$/m.exec(body)?.[1] ?? null) : null;
      const masked = done.masked
        ? ` GateRook masked ${done.masked} ${done.masked === 1 ? 'value' : 'values'} that looked like a card number, password or key.`
        : '';
      this.toasts.show({
        tone: 'success',
        title: `${run.key} handed off`,
        body: `${handOffText(run.key, h, move ? (move.status ?? move.label) : null, fixes)}${masked}`,
        // No pull request from GateRook: the person opens it on the compare page of the run's branch.
        ...(!h.pullRequestUrl && h.compareUrl
          ? { actions: [{ label: 'Open the compare page', onClick: () => this.compare(run.id) }] }
          : {}),
      });
      if (h.warnings.length)
        this.toasts.show({
          tone: 'warning',
          title: `${run.key}: not everything was done`,
          body: h.warnings.join(' '),
        });
      this.handedOff.emit(done);
    } catch (err) {
      const p = problem(err, `${run.key} wasn’t handed off`);
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
      if ((err as { kind?: string }).kind === 'conflict') this.stale.emit();
    } finally {
      this.sending.set(false);
    }
  }

  /** Straight from the click: the desktop opens the page only for a window that has the focus. */
  private compare(runId: string): void {
    this.desktop.openCompareUrl(runId).catch((e: unknown) =>
      this.toasts.show({
        tone: 'danger',
        title: 'The page didn’t open',
        body: e instanceof Error ? e.message : String(e),
      }),
    );
  }
}
