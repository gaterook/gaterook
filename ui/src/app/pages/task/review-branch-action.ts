import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, effect, input, linkedSignal, output, untracked, viewChild } from '@angular/core';
import { AgentPublicationRequest, HandOffPlan, Run } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';

export type ReviewBranches = Omit<AgentPublicationRequest, 'agentGeneration'>;

/** A branch pick asks the current agent to merge locally or open a pull request. */
@Component({
  selector: 'gw-review-branch-action',
  imports: [GwIcon, GwMenu, GwMenuTrigger, NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-menu-host' },
  template: `
    <ng-template #destinations let-repo>
      <span>Task branch <code class="gw-code">{{ repo.branch }}</code></span>
      @if (kind() === 'pr') {
        <span>Push destination <code class="gw-code">{{ repo.pushDestinations?.[0] }}</code></span>
        <span>PR base repository <code class="gw-code">{{ repo.repository }}</code></span>
      }
    </ng-template>
    <button type="button" class="gw-btn gw-btn--sm" [gwMenuTrigger]="menu"
      [attr.aria-busy]="sending() ? 'true' : null"
      [attr.aria-haspopup]="multiple() ? 'dialog' : 'menu'" [attr.aria-disabled]="unavailable() ? 'true' : null"
      [attr.title]="unavailable()" [attr.aria-describedby]="unavailable() ? id() + '-reason' : null">
      <svg [lucideIcon]="kind() === 'merge' ? 'git-branch' : 'git-pull-request'" class="gw-icon gw-icon--sm"></svg>
      {{ label() }} <svg lucideIcon="chevron-down" class="gw-icon gw-icon--sm"></svg>
    </button>
    @if (unavailable(); as reason) { <span class="gw-sr-only" [id]="id() + '-reason'">{{ reason }}</span> }
    <div gwMenu #menu="gwMenu" [id]="id()" hidden [class]="multiple() ? 'gw-popover' : 'gw-menu'"
      [attr.role]="multiple() ? 'dialog' : 'menu'" [attr.aria-label]="instruction()"
      [attr.aria-describedby]="plan()?.warnings?.length ? id() + '-warnings' : null">
      @if (plan()?.warnings?.length) {
        <div class="gw-alert gw-alert--warning gw-alert--compact" [id]="id() + '-warnings'">
          <div class="gw-alert__content">
            @for (warning of plan()?.warnings; track $index) { <p class="gw-alert__body gw-wrap-anywhere">{{ warning }}</p> }
          </div>
        </div>
      }
      @if (multiple()) {
        <div class="gw-popover__body gw-stack gw-stack--sm">
          @for (choice of choices(); track choice.repo.id) {
            <label class="gw-field">
              <span class="gw-field__label">{{ choice.repo.folderDisplay }}</span>
              <span class="gw-field__hint gw-stack gw-stack--sm gw-wrap-anywhere">
                <ng-container [ngTemplateOutlet]="destinations" [ngTemplateOutletContext]="{ $implicit: choice.repo }" />
              </span>
              <select class="gw-select gw-select--sm" (change)="choose(choice.repo.id, $any($event.target).value)">
                <option value="" [selected]="!selected()[choice.repo.id]">Select target branch</option>
                @for (branch of choice.branches; track branch) {
                  <option [value]="branch" [selected]="selected()[choice.repo.id] === branch">{{ branch }}</option>
                }
              </select>
            </label>
          }
          <button type="button" class="gw-btn gw-btn--sm" [disabled]="!ready()" (click)="send(selected()); menu.close()">
            {{ instruction() }}
          </button>
        </div>
      } @else if (choices()[0]; as choice) {
        <div class="gw-menu__note gw-stack gw-stack--sm gw-wrap-anywhere">
          <span>Select a branch to ask {{ agent() }} to {{ operation() }}.</span>
          <ng-container [ngTemplateOutlet]="destinations" [ngTemplateOutletContext]="{ $implicit: choice.repo }" />
        </div>
        @for (branch of choice.branches; track branch) {
          <button type="button" class="gw-menu__item" role="menuitem" [attr.aria-label]="instruction() + ' into ' + branch"
            (click)="sendOne(choice.repo.id, branch)">
            <span class="gw-menu__label gw-mono">{{ branch }}</span>
          </button>
        }
      }
    </div>
  `,
})
export class GwReviewBranchAction {
  readonly kind = input.required<AgentPublicationRequest['action']>();
  readonly plan = input<HandOffPlan | null>(null);
  readonly run = input.required<Run>();
  readonly agent = input.required<string>();
  readonly sending = input(false);
  readonly publish = output<ReviewBranches>();

  private readonly menu = viewChild.required(GwMenu);
  private readonly recipient = computed(() => this.run().id + '/' + (this.run().agentGeneration ?? 0));

  constructor() {
    effect(() => {
      this.plan();
      this.recipient();
      untracked(() => this.menu().close());
    });
  }

  protected readonly id = computed(() => 'tk-review-' + this.kind() + '-targets');
  protected readonly label = computed(() => this.kind() === 'merge' ? 'Merge into local branch' : 'Create PR into');
  protected readonly operation = computed(() => this.kind() === 'merge' ? 'merge locally' : 'push the task branch and create a PR');
  protected readonly instruction = computed(() => `Ask ${this.agent()} to ${this.operation()}`);
  protected readonly choices = computed(() => (this.plan()?.repositories ?? [])
    .filter(repo => this.kind() === 'merge' ? repo.localMergeChanged : repo.changed)
    .map(repo => {
      const tips = (this.kind() === 'merge' ? repo.localTargetBranches : repo.targetBranches) ?? {};
      return { repo, tips, branches: Object.keys(tips) };
    }));
  protected readonly multiple = computed(() => this.choices().length > 1);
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

  protected sendOne(id: string, branch: string): void {
    this.send({ [id]: branch });
  }

  protected send(selection: Readonly<Record<string, string>>): void {
    const plan = this.plan();
    if (!plan || this.unavailable()) return;
    const targets: Record<string, { branch: string; sha: string }> = {};
    for (const { repo, tips, branches } of this.choices()) {
      const branch = selection[repo.id];
      const sha = tips[branch];
      if (!sha || !branches.includes(branch)) return;
      targets[repo.id] = { branch, sha };
    }
    const headSha = this.kind() === 'merge' ? plan.localMergeHeadSha : plan.headSha;
    this.publish.emit({ action: this.kind(), headSha, treeSha: plan.treeSha, targets });
  }
}
