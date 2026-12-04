import {
  ChangeDetectionStrategy, Component, computed, input, linkedSignal, output, signal,
} from '@angular/core';
import { HandOffPlan, LocalMergeRequest, Run } from '../../core/api/development.api';
import { GwSearchSelect } from '../../kit/search-select';

/** A local merge GateRook makes, or the pull request the agent opens. */
export type ReviewBranches = LocalMergeRequest & { readonly action: 'merge' | 'pr' };

/**
 * The branch GateRook merges into locally or the current agent opens its pull request into, one per changed
 * repository, in the hand-off dialog. Recent targets come first; the dialog's button sends it through `submit()`.
 */
@Component({
  selector: 'gw-review-branch-action',
  imports: [GwSearchSelect],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-stack' },
  templateUrl: './review-branch-action.html',
})
export class GwReviewBranchAction {
  readonly kind = input.required<ReviewBranches['action']>();
  readonly plan = input<HandOffPlan | null>(null);
  readonly run = input.required<Run>();
  readonly agent = input.required<string>();
  readonly sending = input(false);
  readonly publish = output<ReviewBranches>();

  readonly id = computed(() => 'tk-review-' + this.kind() + '-targets');
  protected readonly choices = computed(() => (this.plan()?.repositories ?? [])
    .filter(repo => this.kind() === 'merge' ? repo.localMergeChanged : repo.changed || repo.pullRequestPending)
    .map(repo => {
      const local = this.kind() === 'merge';
      const tips = (local ? repo.localTargetBranches : repo.targetBranches) ?? {};
      const order = (local ? repo.localTargetBranchOrder : repo.targetBranchOrder) ?? [];
      const branches = new Set(order.filter(branch => Object.hasOwn(tips, branch)));
      for (const branch of Object.keys(tips)) branches.add(branch);
      return { repo, tips, branches: [...branches], options: [...branches].map(value => ({ value, label: value })) };
    }));
  protected readonly multiple = computed(() => this.choices().length > 1);
  // The most recent target of each repository until the person picks another.
  protected readonly selected = linkedSignal({
    source: this.choices,
    computation: (choices): Record<string, string> => Object.fromEntries(choices.map(c => [c.repo.id, c.branches[0] ?? ''])),
  });
  /** The field shows typed text that names no branch yet. */
  protected readonly searching = signal(false);
  protected readonly ready = computed(() => this.choices().every(c => c.branches.includes(this.selected()[c.repo.id])));
  readonly unavailable = computed(() => {
    const plan = this.plan();
    if (this.sending()) return this.kind() === 'merge' ? 'Merging.' : 'Sending the request to the agent.';
    // The dialog's button reads this as soon as the field is created, before its run and plan are bound.
    if (!plan) return 'Waiting for the hand-off plan.';
    const run = this.run();
    // The person's own merge needs no agent; Plan only keeps the agent from changing branches.
    if (run.mode === 'plan' && this.kind() === 'pr') return 'Plan only mode cannot change branches.';
    // A handed-off run's agent stopped; the request resumes it.
    if (run.state !== 'idle' && run.state !== 'ready' && run.state !== 'handed-off') return 'Wait for the agent to finish its turn.';
    if (run.handoff?.partial) return 'Finish the pending hand-off first.';
    if (plan.runId !== run.id) return 'Waiting for the hand-off plan.';
    if (this.kind() === 'merge' && (!plan.localMergeHeadSha || !plan.localMergeProblems)) {
      return 'Refresh Review to load the local branches.';
    }
    const problems = this.kind() === 'merge' ? plan.localMergeProblems : plan.problems;
    if (problems.length) return problems[0];
    if (!this.choices().length) return 'No changed repositories.';
    if (this.kind() === 'pr' && this.choices().some(c => c.repo.pushDestinations?.length !== 1)) {
      return 'Each changed repository needs one origin push destination.';
    }
    if (this.kind() === 'pr' && this.choices().some(c => !c.repo.repository)) {
      return 'Each changed repository needs a hosted Git remote to open a pull request.';
    }
    const missing = this.choices().find(c => !c.branches.length);
    return missing ? 'No target branches are available for ' + missing.repo.folderDisplay + '.' : null;
  });

  protected choose(id: string, branch: string): void {
    this.selected.update(current => ({ ...current, [id]: branch }));
  }

  /** Why the dialog can't send the request yet, or null. */
  readonly blocked = computed(() => this.unavailable()
    ?? (this.searching() ? 'Select a branch from the list.' : this.ready() ? null : 'Choose a branch for each repository.'));

  submit(): void {
    if (!this.blocked()) this.send(this.selected());
  }

  private send(selection: Readonly<Record<string, string>>): void {
    const plan = this.plan();
    if (!plan || this.unavailable()) return;
    const targets: Record<string, { branch: string; sha: string }> = Object.create(null);
    for (const { repo, tips } of this.choices()) {
      const branch = selection[repo.id];
      if (!Object.hasOwn(selection, repo.id) || !Object.hasOwn(tips, branch)) return;
      const sha = tips[branch];
      if (!sha) return;
      targets[repo.id] = { branch, sha };
    }
    const headSha = this.kind() === 'merge' ? plan.localMergeHeadSha : plan.headSha;
    this.publish.emit({ action: this.kind(), headSha, treeSha: plan.treeSha, targets });
  }
}
