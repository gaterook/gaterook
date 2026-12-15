import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, effect, inject, input,
  signal, untracked, viewChild,
} from '@angular/core';
import { DevelopmentApi, RepositoryPull, Run, RunActions, RunItem } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { GwCopy } from '../../kit/copy';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { problem } from '../tasks/trackers.data';
import { GwBranchBadge } from './branch-badge';
import { RunMessageDrafts } from './run-message-drafts';
import type { ReviewBranches } from './review-branch-action';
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
  imports: [GwBranchBadge, GwCopy, GwDialog, GwDialogClose, GwIcon, GwMenu, GwMenuTrigger],
  host: { class: 'gw-stack gw-stack--sm', '(window:focus)': 'returned()' },
  templateUrl: './repository-pr.html',
})
export class GwRepositoryPr {
  readonly run = input.required<Run>();
  readonly repo = input.required<NonNullable<Run['repositories']>[number]>();
  readonly name = input.required<string>();
  readonly plan = input.required<RunActions | null>();
  readonly activity = input.required<ReadonlyMap<string, number>>();
  readonly enabled = input.required<boolean>();
  readonly publish = input.required<(request: ReviewBranches) => Promise<boolean>>();

  private readonly api = inject(DevelopmentApi);
  private readonly drafts = inject(RunMessageDrafts);
  private readonly desktop = inject(DesktopBridge);
  private readonly owner = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly refreshButton = viewChild<ElementRef<HTMLButtonElement>>('refreshButton');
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
  protected readonly repositoryName = computed(() => {
    const origin = this.origin();
    return origin?.startsWith('github.com/') ? origin.slice('github.com/'.length) : origin ?? this.name();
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
  readonly hasPull = computed(() => this.pulls().length > 0);
  protected readonly visible = computed(() => {
    const hidden = this.session().dismissedPulls();
    return this.pulls().filter(pr => !hidden.has(this.repo().id + ':' + pr.url));
  });
  protected readonly hasBasePull = computed(() =>
    this.pulls().some(pr => pr.state === 'open' && pr.base === this.repo().baseBranch));
  protected readonly compare = signal<string | null>(null);
  protected readonly changing = signal(false);
  protected readonly busy = computed(() => this.sending() || this.checking() || this.changing());
  protected readonly disabled = computed(() => this.busy() || !this.enabled() || !this.idle() || !this.reviewedOrigin());
  protected readonly blocked = computed(() => {
    const target = this.target();
    return this.disabled() || !target?.pr || !!target.pr.problem || !target.targetBranches[target.baseBranch]
      || this.hasBasePull();
  });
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
    const requests = this.session().pendingPulls;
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
          this.compare.set(null);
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
    if (this.compare() && !this.busy()) void this.refresh();
  }

  protected dismiss(pr: RepositoryPull): void {
    this.session().dismissedPulls.update(hidden => new Set([...hidden, this.repo().id + ':' + pr.url]));
    this.focusActions();
  }

  private focusActions(): void {
    afterNextRender(() => (this.refreshButton() ?? this.firstMenu())?.nativeElement.focus(), { injector: this.injector });
  }

  protected async refresh(restore = false): Promise<void> {
    if (this.sending() || this.changing()) return;
    const reviewed = this.reviewedOrigin();
    const repo = this.repo();
    const tree = this.tree();
    const read = ++this.read;
    const current = () => !this.owner.destroyed && read === this.read && this.reviewedOrigin() === reviewed
      && this.tree() === tree;
    const session = this.session();
    // Never consume a publication request from an in-progress turn.
    const request = this.idle() && tree && reviewed ? session.pendingPulls.get(repo.id) : undefined;
    this.checking.set(true);
    this.error.set('');
    try {
      const manual = request?.mode === 'manual' && request.tree === tree ? tree : undefined;
      const status = await this.api.repositoryPull(this.run().id, repo.id, manual);
      if (!current()) return;
      const { pull, otherPulls = [], compareUrl } = status;
      const origin = status.repository ?? reviewed;
      const root = 'https://' + origin;
      const rows = pull ? [pull, ...otherPulls] : otherPulls;
      if (!origin || !/^[a-z0-9.-]+\/[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(origin)
          || (reviewed !== undefined && reviewed !== origin)
          || rows.some(pr => !Number.isSafeInteger(pr.number) || pr.number < 1 || pr.url !== root + '/pull/' + pr.number)
          || (compareUrl && (!manual || compareUrl !== root + '/compare/' + repo.baseBranch + '...' + repo.branch + '?expand=1'))) {
        this.pulls.set([]);
        this.compare.set(null);
        this.error.set('The repository or target changed. Refresh the branches before continuing.');
        return;
      }
      if (request) session.pendingPulls.delete(repo.id);
      this.discoveredOrigin.set(origin);
      this.pulls.set(rows);
      if (restore) {
        session.dismissedPulls.update(hidden => new Set([...hidden].filter(key => !key.startsWith(repo.id + ':'))));
        if (this.refreshButton() && rows.length) this.focusActions();
      }
      if (this.hasBasePull() || manual) this.compare.set(compareUrl);
      if (manual && compareUrl) void this.open(compareUrl);
      else if (request && request.tree === tree && !this.hasBasePull()) {
        this.error.set('No open PR found. Check the agent’s reply or refresh this repository.');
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
        this.error.set('The pull request changed. Refresh it to check its status.');
        return;
      }
      this.pulls.update(pulls => pulls.map(item => item === pr ? result : item));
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
