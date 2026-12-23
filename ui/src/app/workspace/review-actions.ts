import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  untracked,
} from '@angular/core';
import { Announcer } from '../kit/announcer';
import { GwIcon } from '../kit/icons';
import { GwMenu, GwMenuTrigger } from '../kit/menu';
import type { Run, Thread } from './model';
import { lag, nextStep, type Stage } from './next-step';
import { BusyButton, agentName } from './parts';
import { RemedyButton } from './remedy';
import { DiffStats, changedPull, problem, type Problem, type ReviewStep } from './run-review';
import { RunReviews } from './run-reviews';
import { testOf, type TestNow } from './test-state';

/** The change that finishes the ticket of a run. The person makes it, and no merge does. */
export interface Closing {
  readonly label: string;
  /** Another change of the ticket is on its way. */
  readonly busy: boolean;
  readonly run: () => Promise<void>;
}
/** The label and the icon of the main button in each stage. */
const buttons: Readonly<Partial<Record<Stage, readonly [label: string, icon: string]>>> = {
  create: ['Create PR', 'git-pull-request'],
  away: ['Manage repos', 'folder-plus'],
  reading: ['Checking PR', 'git-pull-request'],
  merge: ['Merge PR', 'git-merge'],
  update: ['Update PR', 'git-pull-request'],
  view: ['View PR', 'git-pull-request'],
  several: ['Pull requests', 'git-pull-request'],
  local: ['Merge to…', 'git-merge'],
};
/** How soon to ask GitHub again: whether it can merge takes seconds, and its checks take minutes. */
const [SOON, LATER, TRIES] = [4_000, 30_000, 5];

/**
 * What the person can do with a finished run. One main button takes its work to the next stage, and
 * the test of this work goes inside, below it. While the agent tests or repairs, that is all there is
 * to do.
 */
@Component({
  selector: 'gw-review-actions',
  imports: [BusyButton, DiffStats, GwIcon, GwMenu, GwMenuTrigger, RemedyButton],
  templateUrl: './review-actions.html',
  host: { class: 'gw-stack', id: 'review-actions', role: 'group', 'aria-label': 'Next steps' },
})
export class ReviewActions {
  readonly run = input.required<Run>();
  /** The conversation, which has the results of the tests. */
  readonly thread = input<Thread>();
  readonly closing = input<Closing>();
  readonly show = output<ReviewStep>();
  /** Draft a request for a code review. */
  readonly ask = output<void>();
  /** Open the list of pull requests in Details. */
  readonly pulls = output<void>();
  /** Open the repositories of the run. The named ones left it and have to come back. */
  readonly manage = output<readonly string[]>();
  /** GitHub has all of the work, so the run is over. */
  readonly changed = output<void>();
  /** An action failed after the person had gone to another run. */
  readonly failed = output<string>();
  protected readonly reviews = inject(RunReviews);
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host: HTMLElement = inject(ElementRef).nativeElement;
  protected readonly agent = computed(() => agentName(this.run().agent));
  /** While something is being read again the test stays as it was, and a new page waits for it. */
  readonly test = linkedSignal<{ run: string; now?: TestNow }, TestNow | undefined>({
    source: () => ({
      run: this.run().id,
      now: testOf(this.run(), this.thread(), this.reviews),
    }),
    computation: ({ run, now }, before) =>
      now ?? (before?.source.run === run ? before.value : undefined),
  });
  protected readonly atWork = computed(() =>
    ['running', 'fixing'].includes(this.test()?.state ?? ''),
  );
  private readonly repos = computed(() => this.reviews.repos(this.run()));
  protected readonly files = computed(() => this.repos().flatMap((r) => r.files));
  protected readonly next = computed(() => nextStep(this.run(), this.reviews));
  /** The code review stands alone when there is nothing else to do with the work. A menu has it otherwise. */
  protected readonly extra = computed(() => {
    const { stage, mergeable } = this.next();
    if (this.atWork()) return undefined;
    if (stage === 'none') return 'review';
    return stage !== 'merged' || mergeable ? 'menu' : undefined;
  });
  protected readonly main = computed(() => {
    if (this.atWork()) return undefined;
    const { stage, work } = this.next();
    if (stage === 'merged') {
      const label = this.closing()?.label;
      return label ? { label, icon: 'ticket-check', opens: false } : undefined;
    }
    const [text, icon] = buttons[stage] ?? [];
    if (!text || !icon) return undefined;
    const label = text + (work ? ' #' + work.number : '') + (stage === 'reading' ? '…' : '');
    return { label, icon, opens: stage !== 'several' };
  });
  protected readonly busy = computed(() => {
    const { stage, work } = this.next();
    if (stage === 'merged') return !!this.closing()?.busy;
    return !!work && !!this.reviews.doing(this.run(), work.repo.id);
  });
  /** What the main button could not do. Another stage says itself what is in the way. */
  protected readonly error = linkedSignal<string, Problem | undefined>({
    source: computed(() => this.run().id + '/' + this.next().stage),
    computation: () => undefined,
  });
  protected readonly mergeable = computed(() => {
    const { mergeable, stage } = this.next();
    return mergeable && stage !== 'local' && stage !== 'away';
  });
  /** A repository comes from GitHub, and nobody is signed in who can open its pull requests. */
  protected readonly unconnected = computed(() =>
    this.repos().some((r) => !r.direct && !r.github && this.reviews.hosted(r.id)),
  );
  protected readonly merged = computed(() =>
    this.repos()
      .filter((r) => r.merged)
      .map((r) => r.name + ' → ' + (r.into ?? r.base))
      .join(' · '),
  );

  constructor() {
    // Somebody can have merged the last of the work on GitHub. The core ends the run with that.
    const over = computed(
      () => this.next().stage === 'merged' && this.run().status === 'In review',
    );
    effect(() => {
      if (over()) untracked(() => this.changed.emit());
    });
    const id = computed(() => this.run().id);
    const open = computed(() =>
      this.repos().flatMap((repo) => {
        const pull = this.reviews.pull(this.run(), repo.id);
        return pull?.state === 'open' && !pull.draft ? pull : [];
      }),
    );
    const unknown = computed(() => open().some((pull) => pull.waits?.includes('unknown')));
    const checking = computed(() => open().some((pull) => pull.running));
    effect((cleanup) => {
      id();
      if (!unknown() && !checking()) return;
      let tries = unknown() ? TRIES : 0;
      let timer: ReturnType<typeof setTimeout>;
      const wait = () => {
        timer = setTimeout(
          () => {
            if (!document.hidden) void this.reviews.readPulls(this.run(), 0);
            wait();
          },
          tries-- > 0 ? SOON : LATER,
        );
      };
      wait();
      cleanup(() => clearTimeout(timer));
    });
  }

  protected press() {
    const run = this.run();
    const { stage, work, back } = this.next();
    if (this.busy() || stage === 'reading') return;
    switch (stage) {
      case 'create':
        return this.show.emit({ kind: 'pull' });
      case 'local':
        return this.show.emit({ kind: 'merge' });
      case 'away':
        return this.manage.emit(back);
      case 'several':
        return this.pulls.emit();
      case 'merged':
        return void this.act(run, () => this.closing()?.run());
    }
    if (!work) return;
    const { repo, number } = work;
    const window = { kind: 'view', folder: repo.id } as const;
    // Changes says why GitHub did not answer, and what helps.
    if (stage === 'view') return work.pull ? this.show.emit(window) : this.pulls.emit();
    if (stage === 'merge')
      return void this.act(run, async () => {
        const pull = await this.reviews.changePull(run, repo.id, 'pull.merge');
        this.announcer.announce(changedPull(pull));
      });
    // Uncommitted work needs a message first.
    if (lag(run, repo, work.pull)?.next === 'commit') return this.show.emit(window);
    return void this.act(run, async () => {
      await this.reviews.update(run, repo);
      this.announcer.announce(`PR #${number} has the latest changes`);
    });
  }
  private async act(run: Run, action: () => Promise<void> | undefined) {
    this.error.set(undefined);
    try {
      await action();
    } catch (e) {
      const found = problem(e, () => {
        if (this.run().id === run.id && !this.busy()) void this.act(run, action);
      });
      if (this.destroyRef.destroyed || !found) return;
      if (this.run().id === run.id) this.error.set(found);
      else this.failed.emit(`${run.title}: ${found.text}`);
    }
    this.settle();
  }
  /** The main button can be gone now. The focus then stays with the other steps. */
  private settle() {
    afterNextRender(
      () => {
        if (document.activeElement !== document.body) return;
        this.host.querySelector<HTMLElement>('.gw-btn')?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
}
