import {
  ChangeDetectionStrategy, Component, computed, effect, input, linkedSignal, output, signal, untracked, viewChild,
} from '@angular/core';
import { AgentPublicationRequest, RunActions, Run } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { GwSearchSelect } from '../../kit/search-select';

export type ReviewBranches = Omit<AgentPublicationRequest, 'agentGeneration'>;

/** Only the reviewed main or master is eligible, including when the task was started on another branch. */
export function pullRequestTarget(repo: RunActions['repositories'][number]): string | null {
  const target = repo.pr ? repo.pr.targetBranch : repo.defaultTarget;
  return (target === 'main' || target === 'master') && Object.hasOwn(repo.targetBranches, target)
    && repo.targetBranches[target] ? target : null;
}

/** Confirm the reviewed PR destinations or choose local branches for a merge. */
@Component({
  selector: 'gw-review-branch-action',
  imports: [GwIcon, GwMenu, GwMenuTrigger, GwSearchSelect],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-stack', '[class.gw-stack--sm]': 'inline()' },
  styles: `
    .gw-popover { width: 24rem; }
    /* The button names the branches, which can be long: it wraps before the agent rather than overflowing. */
    .gw-popover__footer .gw-btn { height: auto; min-height: var(--gw-size-control-md);
      padding-block: var(--gw-space-1-5); white-space: normal; overflow-wrap: anywhere; text-align: center; }
    .agent { white-space: nowrap; }
  `,
  templateUrl: './review-branch-action.html',
})
export class GwReviewBranchAction {
  readonly kind = input.required<ReviewBranches['action']>();
  readonly plan = input<RunActions | null>(null);
  readonly run = input.required<Run>();
  readonly agent = input.required<string>();
  readonly inline = input(false);
  readonly disabledReason = input<string | null>(null);
  readonly publish = output<ReviewBranches>();

  readonly id = computed(() => (this.inline() ? 'tk-chat-' : 'tk-review-') + this.kind());
  protected readonly choices = computed(() => (this.plan()?.repositories ?? [])
    .filter(repo => this.kind() === 'merge' ? repo.localMergeChanged : repo.changed)
    .map(repo => {
      const local = this.kind() === 'merge';
      const tips = (local ? repo.localTargetBranches : repo.targetBranches) ?? {};
      const branches = new Set<string>();
      if (local) {
        for (const branch of repo.localTargetBranchOrder ?? []) {
          if (Object.hasOwn(tips, branch)) branches.add(branch);
        }
        for (const branch of Object.keys(tips)) branches.add(branch);
      } else {
        const target = pullRequestTarget(repo);
        if (target) branches.add(target);
      }
      const options = [...branches].map(value => value === repo.baseBranch
        ? { value, label: value, detail: 'Task base' } : { value, label: value });
      return { repo, tips, branches: [...branches], options };
    }));
  protected readonly opener = computed(() => this.kind() === 'merge' ? 'Merge into…' : 'Create pull request…');
  protected readonly title = computed(() => this.kind() === 'merge' ? 'Merge into' : 'Create pull request');
  /** What the chooser's button does with the branches chosen, such as "Merge into develop and main". */
  protected readonly actionLabel = computed(() => {
    const verb = this.kind() === 'merge' ? 'Merge' : this.multiple() ? 'Create pull requests' : 'Create pull request';
    const targets = [...new Set(this.choices().map(c => this.selected()[c.repo.id]).filter(Boolean))];
    if (!targets.length) return verb;
    return verb + ' into ' + (targets.length > 2 ? targets.length + ' branches' : targets.join(' and '));
  });
  protected readonly multiple = computed(() => this.choices().length > 1);
  protected readonly selected = linkedSignal({
    source: () => ({ id: this.run().id, choices: this.choices() }),
    computation: ({ id, choices }, previous): Record<string, string> => {
      const saved = previous?.source.id === id ? previous.value as Record<string, string> : {};
      return Object.fromEntries(choices.map(({ repo, branches }) => [
        repo.id, [saved[repo.id], repo.baseBranch].find(b => !!b && branches.includes(b)) ?? branches[0] ?? '',
      ]));
    },
  });
  private readonly searching = signal<ReadonlySet<string>>(new Set());
  private readonly chooser = viewChild<GwMenu>('chooser');
  private readonly closings = signal(0);
  /** The chooser's fields, made anew at each closing: it opens on the branches chosen, never on an unfinished search. */
  protected readonly fields = computed(() => {
    const round = this.closings();
    return this.choices().map(choice => ({ ...choice, key: choice.repo.id + ' ' + round }));
  });

  constructor() {
    let wasOpen = false;
    effect(() => {
      const chooser = this.chooser();
      const open = !!chooser?.open;
      const unavailable = !!this.unavailable();
      untracked(() => {
        // The action can't run any more, such as after a refreshed plan reports a problem: its button says why.
        if (open && unavailable) chooser?.close(true);
        if (wasOpen && !open) {
          this.searching.set(new Set());
          this.closings.update(n => n + 1);
        }
        wasOpen = open;
      });
    });
  }

  protected search(id: string, unresolved: boolean): void {
    this.searching.update(current => {
      const next = new Set(current);
      if (unresolved) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  protected readonly ready = computed(() => this.choices().every(c => c.branches.includes(this.selected()[c.repo.id])));
  /** Why the action can't be chosen at all: its button stays unavailable, with this reason under it. */
  readonly unavailable = computed(() => {
    const plan = this.plan();
    const reason = this.disabledReason();
    if (reason) return reason;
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
    if (missing && this.kind() === 'pr') return 'Fetch main or master from origin for ' + missing.repo.folderDisplay + '.';
    return missing ? 'No target branches are available for ' + missing.repo.folderDisplay + '.' : null;
  });

  protected choose(id: string, branch: string): void {
    this.selected.update(current => ({ ...current, [id]: branch }));
  }

  /** Why the chooser's button can't send yet. */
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
