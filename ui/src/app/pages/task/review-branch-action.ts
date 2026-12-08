import {
  ChangeDetectionStrategy, Component, computed, input, linkedSignal, output, signal,
} from '@angular/core';
import { AgentPublicationRequest, RunActions, Run } from '../../core/api/development.api';
import { GwSearchSelect } from '../../kit/search-select';

export type ReviewBranches = Omit<AgentPublicationRequest, 'agentGeneration'>;

/** Targets for the current agent's local merge or pull request. */
@Component({
  selector: 'gw-review-branch-action',
  imports: [GwSearchSelect],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-stack' },
  templateUrl: './review-branch-action.html',
})
export class GwReviewBranchAction {
  readonly kind = input.required<ReviewBranches['action']>();
  readonly plan = input<RunActions | null>(null);
  readonly run = input.required<Run>();
  readonly agent = input.required<string>();
  readonly sending = input(false);
  readonly publish = output<ReviewBranches>();

  readonly id = computed(() => 'tk-review-' + this.kind() + '-targets');
  protected readonly choices = computed(() => (this.plan()?.repositories ?? [])
    .filter(repo => this.kind() === 'merge' ? repo.localMergeChanged : repo.changed)
    .map(repo => {
      const local = this.kind() === 'merge';
      const tips = (local ? repo.localTargetBranches : repo.targetBranches) ?? {};
      const order = (local ? repo.localTargetBranchOrder : repo.targetBranchOrder) ?? [];
      const branches = new Set(order.filter(branch => Object.hasOwn(tips, branch)));
      for (const branch of Object.keys(tips)) branches.add(branch);
      return { repo, tips, branches: [...branches], options: [...branches].map(value => ({ value, label: value })) };
    }));
  protected readonly actionLabel = computed(() => {
    if (this.kind() === 'pr') return 'Create pull request';
    const targets = [...new Set(Object.values(this.selected()).filter(Boolean))];
    return targets.length === 1 ? 'Merge into ' + targets[0] : 'Merge into local branches';
  });
  protected readonly multiple = computed(() => this.choices().length > 1);
  protected readonly selected = linkedSignal({
    source: () => ({ id: this.run().id, choices: this.choices() }),
    computation: ({ id, choices }, previous): Record<string, string> => {
      const saved = previous?.source.id === id ? previous.value as Record<string, string> : {};
      return Object.fromEntries(choices.map(({ repo, branches }) => [
        repo.id, [saved[repo.id], repo.baseBranch, repo.defaultTarget].find(b => !!b && branches.includes(b)) ?? branches[0] ?? '',
      ]));
    },
  });
  private readonly searching = signal<ReadonlySet<string>>(new Set());
  protected search(id: string, unresolved: boolean): void {
    this.searching.update(current => {
      const next = new Set(current);
      if (unresolved) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  protected readonly ready = computed(() => this.choices().every(c => c.branches.includes(this.selected()[c.repo.id])));
  readonly unavailable = computed(() => {
    const plan = this.plan();
    if (this.sending()) return 'Sending the request to the agent.';
    if (!plan) return 'Loading available branches.';
    const run = this.run();

    if (run.state !== 'idle' && run.state !== 'ready') return 'Wait for the agent to finish its turn.';
    if (plan.runId !== run.id) return 'Loading available branches.';
    if (this.kind() === 'merge' && (!plan.localMergeHeadSha || !plan.localMergeProblems)) {
      return 'Refresh the local branches.';
    }
    const problems = this.kind() === 'merge' ? plan.localMergeProblems : plan.problems;
    if (problems.length) return problems[0];
    if (!this.choices().length) return 'No changed repositories.';
    if (this.kind() === 'pr' && this.choices().some(c => c.repo.pushDestinations?.length !== 1)) {
      return 'Each changed repository needs one origin push destination.';
    }
    const missing = this.choices().find(c => !c.branches.length);
    return missing ? 'No target branches are available for ' + missing.repo.folderDisplay + '.' : null;
  });

  protected choose(id: string, branch: string): void {
    this.selected.update(current => ({ ...current, [id]: branch }));
  }

  readonly blocked = computed(() => this.unavailable()
    ?? (this.choices().some(c => this.searching().has(c.repo.id)) ? 'Select a branch from the list.' : this.ready() ? null : 'Choose a branch for each repository.'));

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
