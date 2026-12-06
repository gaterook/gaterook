import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { DevelopmentApi, HandOffPlan, HandedOff, Run } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { GwReviewBranchAction, ReviewBranches } from './review-branch-action';
import { handOffText } from './task.data';

/** Who hands the run off: GateRook's own steps, the agent's pull request, or GateRook's local merge. */
export type HandOffWay = 'gaterook' | 'agent-pr' | 'merge';

/**
 * The hand-off dialog's form (kit task.html, `#tk-handoff`). GateRook's way is exactly what GateRook does with a
 * reviewed run (commit and push its branch, the pull request, the comment, the issue's new status and its work log),
 * as the core planned it: the plan's head and tree go back with it, so a worktree that changed since is refused (409)
 * instead of pushed unseen. The agent's way asks it to open the pull request; the merge commits the run's work and
 * merges it into a local branch, also one another folder has checked out.
 */
@Component({
  selector: 'form[gwRunHandOff]',
  imports: [GwDialogClose, GwIcon, GwReviewBranchAction],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { method: 'dialog', '(submit)': 'submit($event)' },
  templateUrl: './run-hand-off.html',
  styles: `.gw-dialog__body { overflow-wrap: anywhere; }`,
})
export class GwRunHandOff {
  private readonly api = inject(DevelopmentApi);
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);

  readonly run = input.required<Run>();
  readonly plan = input.required<HandOffPlan>();
  /** The agent's name: the description is made from its summary. */
  readonly agent = input('');
  /** What the hand-off leaves alone of the issue's other runs: "Codex's run on ORD-482 stays as it is." */
  readonly others = input('');
  /** The agent can take a request: its turn ended and it waits for the next message (Review). */
  readonly askAgent = input(true);
  /** A request to the agent is on its way. */
  readonly agentSending = input(false);
  readonly handedOff = output<HandedOff>();
  /** The worktree changed since the plan was read: the page reads it again. */
  readonly stale = output<void>();
  /** The person asks the agent to open the pull request, or GateRook to merge locally. */
  readonly publish = output<ReviewBranches>();
  /** A branch brought into the run waits for its conflicts: the person may cancel that merge here. */
  protected readonly merging = computed(() => (this.plan().repositories ?? []).filter(r => r.merging));
  protected readonly cancelling = signal(false);

  /**
   * A hand-off pushed the branch and left the pull request out, and nothing changed since: only the pull request is
   * left. GateRook opens it from the pushed branch and writes nothing more to the ticket, or the agent opens or merges.
   */
  protected readonly followUp = computed(() => {
    const repos = this.plan().repositories ?? [];
    return !this.run().handoff?.partial && repos.some(r => r.pullRequestPending) && !repos.some(r => r.changed);
  });
  /** GateRook's way, unless only the agent can still open the pull request. */
  protected readonly firstWay = computed<HandOffWay>(() => this.followUp() && !this.prStep() ? 'agent-pr' : 'gaterook');
  protected readonly how = linkedSignal<HandOffWay>(() => this.firstWay());
  private readonly branches = viewChild(GwReviewBranchAction);
  /** Why the chosen way can't be sent yet, and the id of the text that says so. */
  protected readonly why = computed(() => {
    if (this.how() === 'gaterook') {
      return this.plan().problems.length ? 'tk-ho-problems' : null;
    }
    const branches = this.branches();
    return branches?.blocked() ? branches.id() + '-reason' : null;
  });
  protected readonly unsendable = computed(() =>
    this.how() === 'gaterook' ? this.blocked() : this.agentSending() || !!this.branches()?.blocked());

  protected readonly github = computed(() => this.run().trackerKind === 'github');
  protected readonly multi = computed(() => (this.plan().repositories?.length ?? 0) > 1);
  protected readonly pendingPrs = computed(() => {
    const previous = this.run().handoff;
    return (this.plan().repositories ?? []).filter(repo => repo.repository && (repo.changed || repo.pullRequestPending ||
      previous?.partial && previous.repositories?.some(result => result.id === repo.id)));
  });
  private readonly prRoutes = computed(() => this.multi() ? this.pendingPrs().map(repo => repo.pullRequestVia) :
    this.plan().repository ? [this.plan().pullRequestVia] : []);
  protected readonly prStep = computed(() =>
    this.prRoutes().some((route) => route === 'connection' || route === 'cli' || route === 'page'),
  );
  protected readonly canDraft = computed(() =>
    this.prRoutes().some((route) => route === 'connection' || route === 'cli'),
  );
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
  protected readonly targetChoices = computed(() => this.pendingPrs().filter(r => r.defaultTarget || r.suggestedTargets?.length));
  protected readonly selectedTargets = linkedSignal({
    source: this.plan,
    computation: (): Record<string, string> => ({}),
  });
  protected readonly unavailableTarget = linkedSignal({
    source: this.plan,
    computation: (): string | null => null,
  });

  /** Prepare only targets offered for this run. The person still reviews and submits the form. */
  suggestTarget(target?: string): void {
    this.how.set(this.firstWay());
    this.unavailableTarget.set(null);
    if (!target) return;
    const plan = this.plan();
    const repos = this.pendingPrs().filter(repo => repo.pullRequestVia && repo.pullRequestVia !== 'open');
    const supported = repos.length ? repos.every(r => target === r.baseBranch || target === r.defaultTarget || r.suggestedTargets?.includes(target))
      : !plan.repositories?.length && this.prStep() && target === plan.baseBranch;
    if (!supported) {
      this.unavailableTarget.set(target);
      return;
    }
    this.pullRequest.set(true);
    this.selectedTargets.set(Object.fromEntries(repos.filter(r => r.baseBranch !== target).map(r => [r.id, target])));
  }

  protected chooseTarget(id: string, branch: string): void {
    this.unavailableTarget.set(null);
    this.selectedTargets.update(current => {
      const next = { ...current };
      const repo = this.targetChoices().find(r => r.id === id);
      if (repo && (repo.defaultTarget === branch || repo.suggestedTargets?.includes(branch))) next[id] = branch;
      else delete next[id];
      return next;
    });
  }
  /** The comment links the pull request open already, or the one GateRook opens; the compare page opens none yet. */
  protected readonly commentLinks = computed(
    () =>
      this.prRoutes().includes('open') || (this.pullRequest() && this.canDraft()),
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

  protected async cancelMerge(repository: string): Promise<void> {
    if (this.cancelling()) return;
    this.cancelling.set(true);
    try {
      await this.api.cancelBringIn(this.run().id, repository);
      this.toasts.show({ tone: 'success', title: 'Merge cancelled', body: 'The task is back at its last commit.' });
    } catch (error) {
      const p = problem(error, 'The merge wasn’t cancelled');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.cancelling.set(false);
      this.stale.emit();
    }
  }

  protected async submit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.how() !== 'gaterook') {
      this.branches()?.submit();
      return;
    }
    if (this.blocked()) return;
    this.sending.set(true);
    const run = this.run();
    const plan = this.plan();
    const followUp = this.followUp();
    const move = !followUp && this.move() ? this.moves().find((m) => m.id === this.moveId()) : undefined;
    const pullRequest = this.prStep() && (followUp || this.pullRequest());
    const editedBody = !this.multi() || this.body() !== plan.pullRequestBody;
    const body = this.github() && pullRequest && editedBody ? this.body() : null;
    try {
      const done = await this.api.handOff(run.id, {
        headSha: plan.headSha,
        treeSha: plan.treeSha,
        commitMessage: this.commitMessage().trim(),
        pullRequest,
        draft: pullRequest && this.canDraft() && this.draft(),
        ...(pullRequest && Object.keys(this.selectedTargets()).length ? { pullRequestTargets: this.selectedTargets() } : {}),
        ...(body !== null ? { pullRequestBody: body } : {}),
        ...(!followUp && this.comment() && plan.summary?.trim() ? { comment: plan.summary } : {}),
        ...(move ? { moveId: move.id } : {}),
        ...(plan.worklog !== null ? { worklog: !followUp && this.worklog() } : {}),
      });
      const h = done.handoff;
      const fixes = body !== null ? (/^Fixes (\S+)$/m.exec(body)?.[1] ?? null) : null;
      const masked = done.masked
        ? ` GateRook masked ${done.masked} ${done.masked === 1 ? 'value' : 'values'} that looked like a card number, password or key.`
        : '';
      let tone: 'success' | 'warning' = h.partial ? 'warning' : 'success';
      let title = h.partial ? `Hand-off of ${run.key} is incomplete` : `${run.key} handed off`;
      let text = handOffText(run.key, h, move ? (move.status ?? move.label) : null, fixes);
      if (followUp && !h.partial) {
        const number = /\/pull\/(\d+)\/?$/.exec(h.pullRequestUrl ?? '')?.[1];
        const into = this.multi() ? '' : ` into ${this.selectedTargets()[plan.repositories?.[0]?.id ?? ''] ?? plan.baseBranch}`;
        tone = h.pullRequestUrl ? 'success' : 'warning';
        title = h.pullRequestUrl ? 'Pull request opened' : 'Pull request not opened';
        text = h.pullRequestUrl ? `GateRook opened ${number ? `pull request #${number}` : 'the pull request'} from ${h.branch}${into}.`
          : `GateRook didn’t open the pull request from ${h.branch}.`;
      }
      // A warning already says what went wrong: its reasons join it rather than a second toast about the same.
      const folded = tone === 'warning' && h.warnings.length ? ` ${h.warnings.join(' ')}` : '';
      this.toasts.show({
        tone,
        title,
        body: `${text}${folded}${masked}`,
        // No pull request from GateRook: the person opens it on the compare page of the run's branch.
        ...(!this.multi() && !h.pullRequestUrl && h.compareUrl
          ? { actions: [{ label: 'Open the compare page', onClick: () => this.compare(run.id) }] }
          : {}),
      });
      if (h.warnings.length && !folded)
        this.toasts.show({
          tone: 'warning',
          title: `${run.key}: not everything was done`,
          body: h.warnings.join(' '),
        });
      this.handedOff.emit(done);
      if (h.partial) this.stale.emit();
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
