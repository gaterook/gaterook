import { DecimalPipe } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, effect, inject, input,
  output, signal, untracked, viewChild,
} from '@angular/core';
import { DevelopmentApi, RepositoryPull, Run, RunActions, RunItem } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { GwCopy } from '../../kit/copy';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { problem } from '../tasks/trackers.data';
import { RunMessageDrafts } from './run-message-drafts';
import { pullRequestTarget, type ReviewBranches } from './review-branch-action';
import { phaseOf } from './task.data';

const modes = [
  { id: 'regular', label: 'Create PR' },
  { id: 'draft', label: 'Create draft PR' },
  { id: 'manual', label: 'Manually create PR' },
] as const;

type Confirmation = { readonly kind: 'merge' | 'draft'; readonly pr: RepositoryPull };

/** Inspect only incoming items. A completed message or tool result can prompt a lookup, never supply PR data. */
export function pullActivity(previous: ReadonlyMap<string, number>, items: readonly RunItem[]): ReadonlyMap<string, number> {
  let latest: Map<string, number> | undefined;
  for (const item of items) {
    if (!item.done || (item.kind !== 'text' && item.kind !== 'tool')) continue;
    const text = item.payload[item.kind === 'text' ? 'text' : 'output'];
    if (typeof text !== 'string') continue;
    for (const match of text.matchAll(/https:\/\/([a-z0-9.-]+\/[a-z0-9._-]+\/[a-z0-9._-]+)\/pull\/[1-9]\d*\b/gi)) {
      const key = match[1].toLowerCase();
      if (item.seq <= ((latest ?? previous).get(key) ?? 0)) continue;
      latest ??= new Map(previous);
      latest.set(key, item.seq);
    }
  }
  return latest ?? previous;
}

/** One instance per run, agent generation and repository. Only GitHub can supply a mergeable PR. */
@Component({
  selector: 'gw-repository-pr',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [DecimalPipe, GwCopy, GwDialog, GwDialogClose, GwIcon, GwMenu, GwMenuTrigger],
  host: { class: 'gw-stack gw-stack--sm', '(window:focus)': 'returned()' },
  templateUrl: './repository-pr.html',
})
export class GwRepositoryPr {
  readonly run = input.required<Run>();
  readonly repo = input.required<NonNullable<Run['repositories']>[number]>();
  readonly hasFiles = input.required<boolean>();
  readonly name = input.required<string>();
  readonly plan = input.required<RunActions | null>();
  readonly activity = input.required<ReadonlyMap<string, number>>();
  readonly unavailable = input.required<string | null>();
  readonly publish = input.required<(request: ReviewBranches) => Promise<boolean>>();
  readonly focusOutside = output<void>();

  private readonly api = inject(DevelopmentApi);
  private readonly host: HTMLElement = inject(ElementRef).nativeElement;
  private readonly drafts = inject(RunMessageDrafts);
  private readonly desktop = inject(DesktopBridge);
  private readonly owner = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly primary = viewChild<ElementRef<HTMLButtonElement>>('primary');
  private readonly firstMenu = viewChild<ElementRef<HTMLButtonElement>>('opener');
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
  private readonly reviewedOrigin = computed(() => this.target()?.pr?.repository);
  private readonly discoveredOrigin = signal<string | null>(null);
  protected readonly origin = computed(() => this.reviewedOrigin() === undefined ? this.discoveredOrigin() : this.reviewedOrigin());
  private readonly branch = computed(() => {
    const target = this.target();
    return target ? pullRequestTarget(target) : null;
  });
  private readonly hint = computed(() => {
    // The first read discovers the origin if the user opened this task before review.
    // Apply it to subsequent messages without requesting the same snapshot again.
    const origin = this.reviewedOrigin() ?? untracked(this.discoveredOrigin);
    const hints = this.activity();
    return origin ? hints.get(origin.toLowerCase()) ?? 0 : 0;
  });
  private readonly beforeReview = computed(() => phaseOf(this.run()) === 'work');
  protected readonly idle = computed(() => ['idle', 'ready'].includes(this.run().state));
  protected readonly sending = signal(false);
  protected readonly checking = signal(false);
  protected readonly error = signal('');
  private readonly session = computed(() => this.drafts.for(this.run()));
  private readonly pulls = signal<readonly RepositoryPull[]>([]);
  private readonly relevant = computed(() => this.hasFiles() ? this.pulls() : this.pulls().filter(pr => pr.state === 'open'));
  readonly visible = computed(() => {
    const hidden = this.session().dismissedPulls();
    return this.relevant().filter(pr => !hidden.has(this.repo().id + ':' + pr.url));
  });
  protected readonly hasHidden = computed(() => this.visible().length < this.relevant().length);
  protected readonly hasTargetPull = computed(() =>
    this.pulls().some(pr => pr.state === 'open' && pr.base === this.branch()));
  private awaitingForm = false;
  protected readonly changing = signal(false);
  protected readonly busy = computed(() => this.sending() || this.checking() || this.changing());
  protected readonly disabled = computed(() => this.busy() || !!this.unavailable() || !this.idle() || !this.reviewedOrigin());
  protected readonly blocked = computed(() => {
    if (!this.hasFiles()) return 'Make changes in this repository first.';
    if (this.unavailable()) return this.unavailable();
    if (!this.idle()) return 'Wait for the agent to finish its turn.';
    if (this.busy()) return this.checking() ? 'Checking pull requests…' : 'Wait for the current GitHub action to finish.';
    if (!this.plan()) return 'Checking the repository and target branch…';
    const review = this.target()?.pr;
    if (!review) return 'Reopen the task to refresh the repository review.';
    if (review.problem) return review.problem;
    if (!review.repository) return 'Set a GitHub origin with a matching push destination.';
    if (!this.branch()) return 'Fetch main or master from origin to create a PR.';
    return this.hasTargetPull() ? 'Show the existing PR for this branch.' : null;
  });
  protected readonly hintText = computed(() => this.blocked() ??
    this.mode().label + ' for ' + (this.origin() ?? this.name()) + ' into ' + this.branch());
  private read = 0;
  private visitedGitHub = false;

  protected choose(value: string): void {
    const choice = modes.find(option => option.id === value);
    if (!choice) return;
    if (this.error() && !this.busy() && this.mode().id !== choice.id) {
      this.session().pendingPulls.delete(this.repo().id);
    }
    this.mode.set(choice);
  }

  protected async create(): Promise<void> {
    const target = this.target();
    const branch = this.branch();
    if (!target?.pr || !branch || this.blocked()) return;
    const { headSha, treeSha } = target.pr;
    const prMode = this.mode().id;
    const requests = this.session().pendingPulls;
    // A retry must verify the published branch again, even when the first form opened successfully.
    const pending = requests.get(target.id);
    if (pending?.mode === prMode && pending.tree === treeSha) return this.refresh();
    if (prMode === 'manual' && this.awaitingForm) {
      requests.set(target.id, { mode: prMode, tree: treeSha });
      return this.refresh();
    }
    requests.delete(target.id);
    this.sending.set(true);
    this.error.set('');
    this.awaitingForm = false;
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
  protected readonly confirming = signal<Confirmation | null>(null);
  private readonly tree = computed(() => this.target()?.pr?.treeSha);

  constructor() {
    let previousTree: string | undefined;
    effect(() => {
      const origin = this.reviewedOrigin();
      const tree = this.tree();
      const ready = this.idle();
      const sending = this.sending();
      const hint = this.hint();
      const discover = this.beforeReview() && origin === undefined;
      untracked(() => {
        this.read++;
        this.checking.set(false);
        // A turn for a sibling repository leaves the verified form valid for the same review.
        if (tree !== previousTree || (origin !== undefined && origin !== this.discoveredOrigin())) {
          this.awaitingForm = false;
        }
        previousTree = tree;
        if (origin !== undefined && origin !== this.discoveredOrigin()) {
          this.pulls.set([]);
          this.discoveredOrigin.set(null);
        }
        this.error.set('');
        if (this.confirming()) this.confirmation().close();
        if (!sending && origin !== null && (discover || hint || (ready && tree && origin))) void this.refresh();
      });
    });
  }

  protected returned(): void {
    if (this.busy() || this.confirming()) return;
    if (this.awaitingForm || this.error() || this.visitedGitHub) {
      this.visitedGitHub = false;
      void this.refresh();
    }
  }

  protected dismiss(pr: RepositoryPull): void {
    this.session().dismissedPulls.update(hidden => new Set([...hidden, this.repo().id + ':' + pr.url]));
    this.focusActions();
  }

  private focusActions(): void {
    afterNextRender(() => {
      const target = this.primary() ?? this.firstMenu();
      if (target) target.nativeElement.focus();
      else this.focusOutside.emit();
    }, { injector: this.injector });
  }

  protected restore(): void {
    if (!this.busy()) void this.refresh(true);
  }

  private async refresh(restore = false): Promise<void> {
    if (this.sending() || this.changing()) return;
    const reviewed = this.reviewedOrigin();
    const repo = this.repo();
    const tree = this.tree();
    const branch = this.branch();
    const read = ++this.read;
    const current = () => !this.owner.destroyed && read === this.read && this.reviewedOrigin() === reviewed
      && this.tree() === tree && this.branch() === branch;
    const session = this.session();
    // Never consume a publication request from an in-progress turn.
    const request = this.idle() && tree && reviewed ? session.pendingPulls.get(repo.id) : undefined;
    this.checking.set(true);
    this.error.set('');
    try {
      // The core checks the original review against the published tree and the current target history.
      const manual = branch && request?.mode === 'manual' ? request.tree : undefined;
      const status = await this.api.repositoryPull(this.run().id, repo.id, manual);
      if (!current()) return;
      const { pull, otherPulls = [], compareUrl } = status;
      const origin = status.repository ?? reviewed;
      const root = 'https://' + origin;
      const rows = pull ? [pull, ...otherPulls] : otherPulls;
      if (!origin || !/^[a-z0-9.-]+\/[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(origin)
          || (reviewed !== undefined && reviewed !== origin)
          || rows.some(pr => !Number.isSafeInteger(pr.number) || pr.number < 1 || pr.url !== root + '/pull/' + pr.number)
          || (compareUrl && (!manual || compareUrl !== root + '/compare/' + branch + '...' + repo.branch + '?expand=1'))) {
        this.pulls.set([]);
        this.awaitingForm = false;
        this.error.set('The repository or target changed. Reopen the task to check the branches.');
        return;
      }
      if (request) session.pendingPulls.delete(repo.id);
      this.discoveredOrigin.set(origin);
      this.pulls.set(rows);
      if (restore) {
        session.dismissedPulls.update(hidden => new Set([...hidden].filter(key => !key.startsWith(repo.id + ':'))));
        this.focusActions();
      }
      if (this.hasTargetPull() || manual) this.awaitingForm = !!compareUrl;
      if (manual && compareUrl) void this.open(compareUrl);
      else if (request && request.tree === tree && !this.hasTargetPull()) {
        this.error.set('No open PR found. Check the agent’s reply.');
      }
    } catch (e) {
      if (!current()) return;
      this.pulls.set([]);
      this.report(e, 'Could not check the pull request');
    } finally {
      if (current()) this.checking.set(false);
    }
  }

  protected async open(url: string, event?: MouseEvent): Promise<void> {
    if (event?.type === 'auxclick' && event.button !== 1) return;
    event?.preventDefault();
    try {
      this.visitedGitHub = true;
      await this.desktop.openChatLink(url);
    } catch {
      this.error.set('Could not open GitHub. Try the link again.');
    }
  }

  protected ask(pr: RepositoryPull, kind: Confirmation['kind'], opener: HTMLElement): void {
    if (this.disabled() || !this.visible().includes(pr) || pr.draft || pr.state !== 'open') return;
    this.confirming.set({ kind, pr });
    this.confirmation().openAfterRender(opener);
  }

  protected async confirm(selection: Confirmation): Promise<void> {
    const { kind, pr } = selection;
    if (this.disabled() || selection !== this.confirming() || !this.visible().includes(pr)) return;
    this.changing.set(true);
    this.confirmation().close();
    this.error.set('');
    const { number, url, base, headSha } = pr;
    const run = this.run();
    const request = { agentGeneration: run.agentGeneration ?? 0, number, url, base, headSha };
    try {
      const result = kind === 'merge'
        ? await this.api.mergePull(run.id, this.repo().id, request)
        : await this.api.draftPull(run.id, this.repo().id, request);
      if (this.owner.destroyed || !this.pulls().includes(pr)) return;
      if (result.number !== number || result.url !== url || result.base !== base || result.headSha !== headSha) {
        this.error.set('The pull request changed. Reopen the task to check its status.');
        return;
      }
      this.pulls.update(pulls => pulls.map(item => item === pr ? result : item));
      // The user may already have moved on while GitHub was merging.
      if (!this.hasFiles() && result.state !== 'open' && this.host.contains(this.host.ownerDocument.activeElement)) {
        this.focusActions();
      }
    } catch (e) {
      if (!this.owner.destroyed && this.pulls().includes(pr)) {
        this.report(e, kind === 'merge' ? 'Could not merge the pull request' : 'Could not convert to draft');
      }
    } finally {
      this.changing.set(false);
    }
  }

  private report(e: unknown, title: string): void {
    const message = problem(e, title);
    this.error.set([message.title, message.detail].filter(Boolean).join('. '));
  }
}
