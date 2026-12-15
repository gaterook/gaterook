import {
  ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal, untracked, viewChild,
} from '@angular/core';
import { DevelopmentApi, RepositoryPull, Run, RunActions } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { problem } from '../tasks/trackers.data';
import { GwBranchBadge } from './branch-badge';
import { RunMessageDrafts } from './run-message-drafts';
import type { ReviewBranches } from './review-branch-action';

const modes = [
  { id: 'regular', label: 'Create PR' },
  { id: 'draft', label: 'Create draft PR' },
  { id: 'manual', label: 'Manually create PR' },
] as const;

/** One instance per run, agent generation and repository. Only GitHub can supply a mergeable PR. */
@Component({
  selector: 'gw-repository-pr',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [GwBranchBadge, GwDialog, GwDialogClose, GwIcon, GwMenu, GwMenuTrigger],
  host: { class: 'gw-stack gw-stack--sm', '(window:focus)': 'returned()' },
  templateUrl: './repository-pr.html',
})
export class GwRepositoryPr {
  readonly run = input.required<Run>();
  readonly repo = input.required<NonNullable<Run['repositories']>[number]>();
  readonly name = input.required<string>();
  readonly plan = input.required<RunActions | null>();
  readonly enabled = input.required<boolean>();
  readonly publish = input.required<(request: ReviewBranches) => Promise<boolean>>();

  private readonly api = inject(DevelopmentApi);
  private readonly desktop = inject(DesktopBridge);
  private readonly owner = inject(DestroyRef);
  protected readonly modes = modes;
  protected readonly mode = signal<(typeof modes)[number]>(modes[0]);
  protected readonly id = computed(() => 'tk-pr-' + this.repo().id);
  protected readonly target = computed(() => {
    const plan = this.plan();
    const repo = this.repo();
    return plan?.runId === this.run().id
      ? plan.repositories.find(p => p.id === repo.id && p.branch === repo.branch && p.baseBranch === repo.baseBranch)
      : undefined;
  });
  protected readonly origin = computed(() => this.target()?.pr?.repository);
  protected readonly idle = computed(() => ['idle', 'ready'].includes(this.run().state));
  protected readonly sending = signal(false);
  protected readonly checking = signal(false);
  protected readonly error = signal('');
  protected readonly pull = signal<RepositoryPull | null>(null);
  protected readonly compare = signal<string | null>(null);
  protected readonly merging = signal(false);
  protected readonly disabled = computed(() => !this.enabled() || !this.idle() || this.sending() ||
    this.checking() || this.merging() || !this.origin());
  protected readonly blocked = computed(() => {
    const target = this.target();
    return this.disabled() || !target?.pr || !!target.pr.problem || !target.targetBranches[target.baseBranch]
      || this.pull()?.state === 'open';
  });
  private readonly drafts = inject(RunMessageDrafts);
  private read = 0;

  protected choose(value: string): void {
    const choice = modes.find(option => option.id === value);
    if (choice) this.mode.set(choice);
  }

  protected async create(): Promise<void> {
    const target = this.target();
    if (!target?.pr || this.blocked()) return;
    const { headSha, treeSha } = target.pr;
    const branch = target.baseBranch;
    const prMode = this.mode().id;
    const requests = this.drafts.for(this.run()).pendingPulls;
    this.sending.set(true);
    this.error.set('');
    this.compare.set(null);
    try {
      const sent = await this.publish()({
        action: 'pr', prMode, headSha, treeSha,
        targets: { [target.id]: { branch, sha: target.targetBranches[branch] } },
      });
      if (sent) requests.set(target.id, { mode: prMode, tree: treeSha });
    } finally {
      this.sending.set(false);
    }
  }

  private readonly confirmation = viewChild.required<GwDialog>('confirmation');
  protected readonly confirming = signal<RepositoryPull | null>(null);
  private readonly tree = computed(() => this.target()?.pr?.treeSha);

  constructor() {
    // Read on arrival, a review change and the end of the agent's turn, never on unrelated list updates.
    let previousTree: string | undefined;
    effect(() => {
      const origin = this.origin();
      const tree = this.tree();
      const ready = this.idle() && !this.sending();
      untracked(() => {
        this.read++;
        this.checking.set(false);
        // A turn for a sibling repository leaves this verified form valid for the same review.
        if (tree !== previousTree) this.compare.set(null);
        previousTree = tree;
        this.error.set('');
        if (this.confirming()) this.confirmation().close();
        const pull = this.pull();
        if (pull && pull.url !== 'https://' + origin + '/pull/' + pull.number) this.pull.set(null);
        if (ready && origin && tree) void this.refresh();
      });
    });
  }

  protected returned(): void {
    if (this.compare() && !this.checking()) void this.refresh();
  }

  protected async refresh(): Promise<void> {
    const origin = this.origin();
    if (!origin || !this.idle() || this.sending() || this.merging()) return;
    const repo = this.repo();
    const tree = this.tree();
    const read = ++this.read;
    const current = () => !this.owner.destroyed && read === this.read && this.idle()
      && this.origin() === origin && this.tree() === tree;
    const requests = this.drafts.for(this.run()).pendingPulls;
    const request = requests.get(repo.id);
    if (request && request.tree !== tree) requests.delete(repo.id);
    this.checking.set(true);
    this.error.set('');
    try {
      const manual = request?.mode === 'manual' && request.tree === tree ? tree : undefined;
      const { pull, compareUrl } = await this.api.repositoryPull(this.run().id, repo.id, manual);
      if (!current()) return;
      const root = 'https://' + origin;
      if ((pull && (pull.url !== root + '/pull/' + pull.number || pull.base !== repo.baseBranch)) ||
          (compareUrl && (!manual || compareUrl !== root + '/compare/' + repo.baseBranch + '...' + repo.branch + '?expand=1'))) {
        this.pull.set(null);
        this.compare.set(null);
        this.error.set('The repository or target changed. Refresh the branches before continuing.');
        return;
      }
      requests.delete(repo.id);
      this.pull.set(pull);
      if (pull || manual) this.compare.set(compareUrl);
      if (manual && compareUrl) void this.open(compareUrl);
      else if (request && request.tree === tree && pull?.state !== 'open') {
        this.error.set('No open PR found. Check the agent’s reply or refresh this repository.');
      }
    } catch (e) {
      if (!current()) return;
      this.pull.set(null);
      this.report(e, 'Could not check the pull request');
    } finally {
      if (current()) this.checking.set(false);
    }
  }

  protected async open(url: string, event?: MouseEvent): Promise<void> {
    if (event?.type === 'auxclick' && event.button !== 1) return;
    event?.preventDefault();
    try {
      await this.desktop.openChatLink(url);
    } catch {
      this.error.set('Could not open GitHub. Try the link again.');
    }
  }

  protected ask(pr: RepositoryPull, opener: HTMLElement): void {
    if (this.disabled() || pr !== this.pull() || pr.draft || pr.state !== 'open') return;
    this.confirming.set(pr);
    this.confirmation().openAfterRender(opener);
  }

  protected async merge(pr: RepositoryPull): Promise<void> {
    if (this.disabled() || pr !== this.confirming() || pr !== this.pull()) return;
    this.merging.set(true);
    this.confirmation().close();
    this.error.set('');
    const { number, url, base, headSha } = pr;
    try {
      const result = await this.api.mergePull(this.run().id, this.repo().id, {
        agentGeneration: this.run().agentGeneration ?? 0, number, url, base, headSha,
      });
      if (!this.owner.destroyed && this.pull() === pr) this.pull.set(result);
    } catch (e) {
      if (!this.owner.destroyed && this.pull() === pr) this.report(e, 'Could not merge the pull request');
    } finally {
      this.merging.set(false);
    }
  }

  private report(e: unknown, title: string): void {
    const message = problem(e, title);
    this.error.set([message.title, message.detail].filter(Boolean).join('. '));
  }
}
