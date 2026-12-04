import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, ElementRef, OnDestroy, afterRenderEffect, computed, effect, inject,
  input, linkedSignal, output, untracked, viewChild,
} from '@angular/core';
import { AgentPublicationRequest, HandOffPlan, Run } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { MenuService } from '../../kit/menu.service';

export type ReviewBranches = Omit<AgentPublicationRequest, 'agentGeneration'>;

/** A branch pick asks the current agent to merge locally or open a pull request. */
@Component({
  selector: 'gw-review-branch-action',
  imports: [GwIcon, GwMenu, GwMenuTrigger, NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-menu-host' },
  templateUrl: './review-branch-action.html',
  styles: [`
    .branch-panel { min-width: 0; max-height: min(60dvh, 22rem); }
    .gw-menu.branch-panel { width: 18rem; }
    .gw-popover.branch-panel { overflow-y: auto; overscroll-behavior: contain; }
    .gw-popover__body .gw-btn { height: auto; white-space: normal; overflow-wrap: anywhere; }
    .gw-search { flex: none; }
    .branch-results { overflow-y: auto; overscroll-behavior: contain; }
  `],
})
export class GwReviewBranchAction implements OnDestroy {
  readonly kind = input.required<AgentPublicationRequest['action']>();
  readonly plan = input<HandOffPlan | null>(null);
  readonly run = input.required<Run>();
  readonly agent = input.required<string>();
  readonly sending = input(false);
  readonly publish = output<ReviewBranches>();

  private readonly menus = inject(MenuService);
  private readonly menu = viewChild(GwMenu);
  private readonly list = viewChild<ElementRef<HTMLElement>>('branchList');
  private readonly recipient = computed(() => this.run().id + '/' + (this.run().agentGeneration ?? 0));

  constructor() {
    effect(() => {
      this.plan();
      this.recipient();
      untracked(() => this.menu()?.close());
    });
    afterRenderEffect(() => {
      if (!this.menu()?.open) return;
      this.visibleBranches();
      this.menus.place();
      const list = this.list()?.nativeElement;
      if (!list) return;
      const option = list.children.item(this.active());
      if (option) option.scrollIntoView?.({ block: 'nearest' });
      else if (list.parentElement) list.parentElement.scrollTop = 0;
    });
  }

  ngOnDestroy(): void {
    this.menu()?.close(false);
  }

  protected readonly id = computed(() => 'tk-review-' + this.kind() + '-targets');
  protected readonly label = computed(() => this.kind() === 'merge' ? 'Merge into local branch' : 'Create PR into');
  protected readonly operation = computed(() => this.kind() === 'merge' ? 'merge locally' : 'push the task branch and create a PR');
  protected readonly instruction = computed(() => `Ask ${this.agent()} to ${this.operation()}`);
  protected readonly choices = computed(() => (this.plan()?.repositories ?? [])
    .filter(repo => this.kind() === 'merge' ? repo.localMergeChanged : repo.changed)
    .map(repo => {
      const local = this.kind() === 'merge';
      const tips = (local ? repo.localTargetBranches : repo.targetBranches) ?? {};
      const order = (local ? repo.localTargetBranchOrder : repo.targetBranchOrder) ?? [];
      const branches = new Set(order.filter(branch => Object.hasOwn(tips, branch)));
      for (const branch of Object.keys(tips)) branches.add(branch);
      return { repo, tips, branches: [...branches] };
    }));
  protected readonly multiple = computed(() => this.choices().length > 1);
  protected readonly query = linkedSignal({ source: () => this.menu()?.open, computation: () => '' });
  protected readonly visibleBranches = computed(() => {
    const branches = this.choices()[0]?.branches ?? [];
    const query = this.query().trim().toLowerCase();
    return query ? branches.filter(branch => branch.toLowerCase().includes(query)) : branches;
  });
  protected readonly active = linkedSignal<number>(() => this.menu()?.open && this.query().trim() && this.visibleBranches().length ? 0 : -1);
  protected readonly selected = linkedSignal({
    source: this.choices, computation: (): Record<string, string> => ({}),
  });
  protected readonly ready = computed(() => this.choices().every(c => c.branches.includes(this.selected()[c.repo.id])));
  protected readonly unavailable = computed(() => {
    const plan = this.plan();
    if (this.sending()) return 'Sending the request to the agent.';
    const run = this.run();
    if (run.mode === 'plan') return 'Plan only mode cannot change branches.';
    if (run.state !== 'idle' && run.state !== 'ready') return 'Wait for the agent to finish its turn.';
    if (run.handoff?.partial) return 'Finish the pending hand-off first.';
    if (!plan || plan.runId !== run.id) return 'Waiting for the hand-off plan.';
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

  protected searchKey(event: KeyboardEvent): void {
    // Keep the editing keys and focus in the search field while navigating the list.
    if (event.key !== 'Tab' && event.key !== 'Escape') event.stopPropagation();
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
    const branches = this.visibleBranches();
    if (event.key === 'Enter') {
      event.preventDefault();
      const branch = branches[this.active()];
      if (branch) this.sendOne(branch);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!branches.length) return;
      const index = this.active();
      this.active.set(event.key === 'ArrowDown' ? (index + 1) % branches.length : (index <= 0 ? branches.length : index) - 1);
    }
  }

  protected sendOne(branch: string): void {
    const choice = this.choices()[0];
    if (!choice || this.multiple()) return;
    this.send({ [choice.repo.id]: branch });
    this.menu()?.close();
  }

  protected send(selection: Readonly<Record<string, string>>): void {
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
