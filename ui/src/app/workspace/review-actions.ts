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
  signal,
  untracked,
} from '@angular/core';
import { Announcer } from '../kit/announcer';
import { GwIcon } from '../kit/icons';
import { GwMenu, GwMenuTrigger } from '../kit/menu';
import { Toasts } from '../kit/toast';
import type { Run, Thread } from './model';
import { lag, nextStep, type Stage } from './next-step';
import { BusyButton, agentName, meantFor } from './parts';
import { RemedyButton } from './remedy';
import { DiffStats, changedPull, problem, type Problem, type ReviewStep } from './run-review';
import { RunReviews } from './run-reviews';
import { joined, workTitle } from './run-view';
import { testOf, type TestNow } from './test-state';

/** The change that finishes the ticket of a run. The person makes it, and no merge does. */
export interface Closing {
  readonly label: string;
  /** Another change of the ticket is on its way. */
  readonly busy: boolean;
  readonly run: () => Promise<void>;
}
/** The label and the icon of the main button in each stage. A merge names its branches as well. */
const buttons: Readonly<Partial<Record<Stage, readonly [label: string, icon: string]>>> = {
  create: ['Create PR', 'git-pull-request'],
  away: ['Manage repos', 'folder-plus'],
  reading: ['Checking PR', 'git-pull-request'],
  merge: ['Merge PR', 'git-merge'],
  update: ['Update PR', 'git-pull-request'],
  view: ['View PR', 'git-pull-request'],
  several: ['Pull requests', 'git-pull-request'],
  local: ['Merge to', 'git-merge'],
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
  /** Whether the AI app of the run can work. The page shows what it lacks. */
  readonly allowed = input<() => boolean>(() => true);
  /** Reads the run again. */
  readonly refresh = input<() => Promise<void>>(async () => undefined);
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
  private readonly toasts = inject(Toasts);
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
  /** A merge on this computer is the quickest way on, so it comes before a new pull request. */
  protected readonly lead = computed<Stage>(() => {
    const { stage, merges } = this.next();
    return stage === 'create' && merges.length ? 'local' : stage;
  });
  /** The run whose agent is asked to merge at this moment. */
  private readonly merging = signal('');
  /** The pull request then stands beside it. */
  protected readonly pullable = computed(() => !this.atWork() && this.lead() !== this.next().stage);
  /** The code review stands alone when there is nothing else to do with the work. A menu has it otherwise. */
  protected readonly extra = computed(() => {
    const { stage, merges } = this.next();
    if (this.atWork()) return undefined;
    if (stage === 'none') return 'review';
    return stage !== 'merged' || merges.length ? 'menu' : undefined;
  });
  protected readonly main = computed(() => {
    if (this.atWork()) return undefined;
    const stage = this.lead();
    if (stage === 'merged') {
      const label = this.closing()?.label;
      return label ? { label, icon: 'ticket-check', opens: false } : undefined;
    }
    const [text, icon] = buttons[stage] ?? [];
    if (!text || !icon) return undefined;
    const { work, merges } = this.next();
    if (stage === 'local')
      return { label: `${text} ${joined(merges.map((repo) => repo.base))}`, icon, opens: false };
    const label = text + (work ? ' #' + work.number : '') + (stage === 'reading' ? '…' : '');
    return { label, icon, opens: stage !== 'several' };
  });
  /** The menu has the changes too, unless it would stand alone then. */
  protected readonly tucked = computed(() => this.extra() === 'menu' && !!this.main());
  private readonly meant = meantFor(computed(() => this.run().id + '/' + this.main()?.label));
  protected readonly busy = computed(() => {
    const { stage, work } = this.next();
    if (this.merging() === this.run().id) return true;
    if (stage === 'merged') return !!this.closing()?.busy;
    return !!work && !!this.reviews.doing(this.run(), work.repo.id);
  });
  /** What the main button could not do. Another stage says itself what is in the way. */
  protected readonly error = linkedSignal<string, Problem | undefined>({
    source: computed(() => this.run().id + '/' + this.next().stage),
    computation: () => undefined,
  });
  /** The menu has the window for a merge into any other branch on this computer. */
  protected readonly mergeable = computed(
    () => this.next().merges.length > 0 && this.lead() !== 'away',
  );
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
    const steps = computed(() =>
      [!!this.main(), this.pullable(), !!this.files().length, this.extra()].join(),
    );
    effect(() => {
      steps();
      // The one with the focus can go away with what has just been read.
      if (this.host.contains(document.activeElement)) this.settle();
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
    const { work, back } = this.next();
    const stage = this.lead();
    if (this.busy() || stage === 'reading' || !this.meant()) return;
    switch (stage) {
      case 'create':
        return this.show.emit({ kind: 'pull' });
      case 'local':
        return void this.merge(
          Object.fromEntries(this.next().merges.map(({ id, base }) => [id, base])),
        );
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
  /**
   * Asks the agent to merge into these branches, by folder. It goes on in the conversation like after
   * a message, so the person can write, look elsewhere or stop it meanwhile.
   */
  async merge(targets: Readonly<Record<string, string>>) {
    const run = this.run();
    if (this.busy() || !this.allowed()()) return;
    this.merging.set(run.id);
    await this.act(run, async () => {
      await this.reviews.merge(run, targets);
      await this.refresh()();
    });
    this.merging.set('');
  }
  private async act(run: Run, action: () => Promise<void> | undefined) {
    this.error.set(undefined);
    let found: Problem | undefined;
    try {
      await action();
    } catch (e) {
      found = problem(e, () => {
        if (this.run().id === run.id && !this.busy()) void this.act(run, action);
      });
    }
    if (this.destroyRef.destroyed) {
      // The person has gone to a page that has no place for the reason.
      if (found) this.toasts.report(workTitle(run), found.text, 'warning');
    } else if (this.run().id !== run.id) {
      if (found) this.failed.emit(`${run.title}: ${found.text}`);
    } else {
      this.error.set(found);
      this.settle();
    }
  }
  /** A step can be gone after the next render. The focus then goes on with the other ones. */
  private settle() {
    afterNextRender(
      () => {
        if (document.activeElement !== document.body) return;
        const next = this.host.querySelector<HTMLElement>('.gw-btn');
        (next ?? document.getElementById('prompt'))?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
}
