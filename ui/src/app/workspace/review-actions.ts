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
import { NextBar } from './next-bar';
import { lag, nextStep, waitsFor, type Stage } from './next-step';
import { BusyButton, agentName, meantFor } from './parts';
import { RemedyButton } from './remedy';
import { DiffStats, changedPull, problem, type Problem, type ReviewStep } from './run-review';
import { RunReviews, type Pull } from './run-reviews';
import { joined, plural, workTitle } from './run-view';
import { environments, repairOf, testOf, testSignal } from './test-state';

/** The change that finishes the ticket of a run. The person makes it, and no merge does. */
export interface Closing {
  readonly label: string;
  /** What the ticket system still says, such as "Jira still says In Progress". */
  readonly still: string;
  /** Another change of the ticket is on its way. */
  readonly busy: boolean;
  readonly run: () => Promise<void>;
}
/** The next status that the work suggests for its ticket. The person moves it there, and neither a test nor a merge does. */
export interface Moving {
  readonly label: string;
  /** The ticket was there before. */
  readonly back?: boolean;
  /** What the ticket system says now, such as "Jira says In Progress". */
  readonly says: string;
  /** Another change of the ticket is on its way. */
  readonly busy: boolean;
  readonly run: () => Promise<void>;
}
/** A ticket that is closed although no merge has the work of its run. */
export interface ClosedTicket {
  /** It was closed with this work. Otherwise the agent has changed something since. */
  readonly over: boolean;
  /** The same in words, such as "Jira says Done". */
  readonly says: string;
}
/** The next work that waits for a test or a review. */
export interface Following {
  readonly path: string;
  readonly name: string;
}
type Action = 'main' | 'rerun' | 'move';
interface Main {
  readonly label: string;
  readonly icon: string;
  /** A window opens first. */
  readonly opens?: boolean;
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
/** What a pull request waits for, after its number. */
function stateOfPull(pull: Pull) {
  const waits = waitsFor(pull);
  return `PR #${pull.number} ` + (pull.draft ? 'is a draft' : waits ? 'waits: ' + waits : 'is open on GitHub');
}
/** How soon to ask GitHub again: whether it can merge takes seconds, and its checks take minutes. */
const [SOON, LATER, TRIES] = [4_000, 30_000, 5];

/**
 * The bar of a finished run: where its work stands, one main button that takes it to the next stage, and the rest in a menu.
 * Below stands what else is useful right now, first the next status of the ticket. Details has the changes, so the bar does
 * not repeat them. After a failed test the person can ask for a fix or rerun the same checks.
 * While the agent tests, its card has all there is to do.
 */
@Component({
  selector: 'gw-review-actions',
  imports: [BusyButton, DiffStats, GwIcon, GwMenu, GwMenuTrigger, NextBar, RemedyButton],
  templateUrl: './review-actions.html',
  host: { id: 'review-actions', '[style.display]': "atWork() ? 'none' : 'block'" },
})
export class ReviewActions {
  readonly run = input.required<Run>();
  /** The conversation, which has the results of the tests. */
  readonly thread = input<Thread>();
  readonly closing = input<Closing>();
  readonly moving = input<Moving>();
  readonly closedTicket = input<ClosedTicket>();
  /** Whether the AI app of the run can work. The page shows what it lacks. */
  readonly allowed = input<() => boolean>(() => true);
  /** Reads the run again. */
  readonly refresh = input<() => Promise<void>>(async () => undefined);
  readonly following = input<Following>();
  /** The person sends what the agent has offered. */
  readonly offered = output<string>();
  /** Merged work stays as it is, so its fix begins with this request in a run or a chat of its own. */
  readonly startOver = output<string>();
  /** Draft a request to push the branches that have the work. */
  readonly push = output<readonly string[]>();
  readonly show = output<ReviewStep>();
  /** Draft a request for a code review. */
  readonly inspect = output<void>();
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
  readonly test = testSignal(this.run, this.thread, this.reviews);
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
  /** The run whose agent is asked to do something at this moment. */
  private readonly asking = signal<{ id: string; action: Action } | undefined>(undefined);
  /** The core offers only fixed test follow-ups once it confirms the merge. */
  protected readonly offers = computed(() => {
    const thread = this.thread();
    if (this.broken() || thread?.run.id !== this.run().id || thread.run.revision !== this.run().revision) return null;
    return this.lead() === 'merged' && thread.run.status !== 'Merged' ? null : thread.next;
  });
  /** What the last test found, while it is about the present work. */
  protected readonly broken = computed(() => {
    const test = this.test();
    if (test?.state !== 'failed') return undefined;
    const found = test.last?.checks.filter((c) => c.result === 'failed') ?? [];
    return { ...test, found };
  });
  /** The branches that a merge on this computer goes to. */
  protected readonly targets = computed(() => joined(this.next().merges.map((repo) => repo.base)));
  /** The branches here that have the work, and GitHub does not. */
  protected readonly unpushed = computed(() => {
    const repos = this.repos();
    const { unpushed, into = [] } = this.run().standing ?? {};
    // No changes are left once the branch of the run has moved on with the merge.
    if (!repos.length) return unpushed ? into : [];
    return [...new Set(repos.flatMap((r) => (r.unpushed ? (r.into ?? r.base) : [])))];
  });
  /** A new pull request is one more way on, before a merge on this computer and after it. */
  protected readonly pullable = computed(
    () =>
      (this.next().stage === 'create' && this.lead() !== 'create') ||
      (this.lead() === 'merged' && this.repos().some((r) => this.reviews.lacks(this.run(), r))),
  );
  /** Open pull requests of work that a merge on this computer has already. They go on beside the ticket. */
  protected readonly opened = computed(() =>
    this.lead() !== 'merged'
      ? []
      : this.repos().flatMap((repo) => {
          const pull = this.reviews.pull(this.run(), repo.id);
          return pull?.state === 'open' ? { id: repo.id, pull } : [];
        }),
  );
  protected readonly main = computed<Main | undefined>(() => {
    if (this.atWork()) return undefined;
    const broken = this.broken();
    // Merged work is finished. Its fix needs a branch and a pull request of its own.
    if (broken)
      return broken.environment === 'Dev'
        ? { label: `Ask ${this.agent()} to fix it`, icon: 'wrench' }
        : { label: 'Fix in a new ' + (this.run().ticket ? 'run' : 'chat'), icon: 'git-branch-plus' };
    const stage = this.lead();
    if (stage === 'merged' || (stage === 'none' && !this.files().length)) {
      const label = this.closing()?.label;
      return label ? { label, icon: 'ticket-check' } : undefined;
    }
    const [text, icon] = buttons[stage] ?? [];
    if (!text || !icon) return undefined;
    if (stage === 'local') return { label: `${text} ${this.targets()}`, icon };
    const { work } = this.next();
    const label = text + (work ? ' #' + work.number : '') + (stage === 'reading' ? '…' : '');
    return { label, icon, opens: stage !== 'several' };
  });
  /** What the bar says: its icon with a tone, the title, and the facts apart from the size of the change. */
  protected readonly view = computed(() => {
    const [repos, run, { work, note, into }] = [this.repos(), this.run(), this.next()];
    const facts: string[] = [];
    const say = (icon: string, tone: string, heading: string) => ({ icon, tone, heading, facts: facts.filter(Boolean) });
    const broken = this.broken();
    if (broken) {
      const { last, found, environment } = broken;
      const checks = last?.checks ?? [];
      const passed = checks.filter((c) => c.result === 'passed').length;
      facts.push(`${passed} of ${plural(checks.length, 'check')} passed`, found[0]?.finding ?? '');
      return say('circle-alert', 'danger', environments[environment].name + ' failed');
    }
    const stage = this.lead();
    if (stage === 'merged') {
      const branches = joined(into.length ? into : (run.standing?.into ?? []));
      // The title says already that the work is merged and where.
      const pulls = note.replace(/ (is|are) merged.*$/, '');
      const open = this.opened().map(({ pull }) => stateOfPull(pull));
      facts.push(
        ...open,
        this.pushable() ? 'GitHub does not have it yet' : open.length ? '' : pulls,
        this.closing()?.still ?? '',
      );
      return say('git-merge', 'success', branches ? 'Merged into ' + branches : 'Merged');
    }
    if (stage === 'none') {
      facts.push(repos.length ? '' : 'No files changed', note);
      return repos.length
        ? say('git-pull-request', 'brand', this.ready())
        : say('circle-check', 'success', `${this.agent()} has finished`);
    }
    const named = work ? `PR #${work.number} ` : '';
    // Work that somebody has committed waits only for its merge.
    const committed = stage === 'local' && this.next().merges.every((r) => !r.dirty && !r.merged);
    const { over = false, says = '' } = this.closedTicket() ?? {};
    if (stage === 'local') facts.push(committed ? `Committed, but not in ${this.targets()}` : over ? '' : this.tested());
    // A part of the work is merged, or all of it into another branch.
    if (into.length && stage !== 'several') facts.push('in ' + joined(into));
    facts.push(note, says);
    const headings: Readonly<Partial<Record<Stage, string>>> = {
      away: 'A repository is missing',
      several: 'Pull requests are open',
      reading: `Reading ${named}`.trim(),
      merge: named + 'is ready to merge',
      update: named + 'is out of date',
      view: named + (work?.pull?.draft ? 'is a draft' : 'has to wait'),
    };
    return say(
      stage === 'away' ? 'folder-plus' : 'git-pull-request',
      committed || over ? 'warning' : 'brand',
      headings[stage] ?? (over ? 'Not merged' : committed ? 'Not merged yet' : this.ready()),
    );
  });
  /** Work waits for its test first, and again after each change. */
  private ready() {
    return ['idle', 'outdated'].includes(this.test()?.state ?? 'idle') ? 'Ready to test' : 'Ready for review';
  }
  private tested() {
    const state = this.test()?.state;
    return state === 'passed' ? 'Dev test passed' : state === 'outdated' ? 'Dev test is out of date' : '';
  }
  private readonly meant = meantFor(computed(() => this.run().id + '/' + this.main()?.label));
  private readonly moveMeant = meantFor(computed(() => this.run().id + '/' + this.moving()?.label));
  protected readonly busy = computed<Action | undefined>(() => {
    const request = this.asking();
    if (request?.id === this.run().id) return request.action;
    const { stage, work } = this.next();
    const pending = stage === 'merged' ? this.closing()?.busy : work && this.reviews.doing(this.run(), work.repo.id);
    return pending ? 'main' : undefined;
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
  /** The agent can review the code while no branch has it. */
  protected readonly inspectable = computed(() => this.files().length > 0 && this.lead() !== 'merged');
  /** GitHub does not have what a merge on this computer brought here. An open pull request takes it there in its own way. */
  protected readonly pushable = computed(
    () => this.lead() === 'merged' && this.unpushed().length > 0 && (!this.opened().length || this.pullable()),
  );
  /** A test failed, so its fix comes before everything else. Merged work has offers only then. */
  protected readonly failing = computed(() => !!this.broken() || (this.lead() === 'merged' && !!this.offers()?.length));
  /** The menu has something to offer. */
  protected readonly more = computed(
    () =>
      this.files().length > 0 || this.pullable() || this.opened().length > 0 || this.mergeable() || this.unconnected(),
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
      [!!this.main(), this.pullable(), !!this.files().length, this.lead()].join(),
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
    if (this.busy() || !this.meant()) return;
    const broken = this.broken();
    if (broken) return broken.environment === 'Dev' ? void this.repair() : this.startOver.emit(repairOf(broken.found));
    if (stage === 'reading') return;
    switch (stage) {
      case 'create':
        return this.show.emit({ kind: 'pull' });
      case 'local':
        return this.mergeHome();
      case 'away':
        return this.manage.emit(back);
      case 'several':
        return this.pulls.emit();
      case 'merged':
      case 'none':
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
    await this.ask(this.run(), (run) => this.reviews.merge(run, targets));
  }
  /** Into the branches that the run started from. */
  protected mergeHome() {
    void this.merge(Object.fromEntries(this.next().merges.map(({ id, base }) => [id, base])));
  }
  protected async rerun() {
    const run = this.run();
    const test = testOf(run, this.thread(), this.reviews);
    if (!this.meant() || test?.state !== 'failed' || !test.last) return;
    // The core adds the build check. Repeat the other checks even if the ticket has changed.
    const [first, ...checks] = test.last.checks.map((check) => check.title);
    await this.ask(
      run,
      async () => {
        await this.reviews.test(run, test.environment, checks, first);
        this.announcer.announce(`${this.agent()} ${environments[test.environment].busy}.`);
      },
      'rerun',
    );
  }
  /** Moves the ticket on. The button is gone afterwards, and a second press must not merge anything. */
  protected async moveTicket() {
    const [run, move] = [this.run(), this.moving()];
    if (!move || move.busy || this.busy() || !this.moveMeant()) return;
    this.asking.set({ id: run.id, action: 'move' });
    await this.act(run, move.run, ['.studio-offer', '.studio-next-actions [aria-haspopup="menu"]']);
    if (this.asking()?.id === run.id) this.asking.set(undefined);
  }
  private async repair() {
    const { last } = testOf(this.run(), this.thread(), this.reviews) ?? {};
    await this.ask(this.run(), async (run) => {
      await this.reviews.repair(run, last);
      this.announcer.announce(`${this.agent()} is fixing the problem.`);
    });
  }
  private async ask(run: Run, turn: (run: Run) => Promise<void>, action: Action = 'main') {
    if (this.busy() || !this.allowed()()) return;
    this.asking.set({ id: run.id, action });
    await this.act(run, async () => {
      await turn(run);
      await this.refresh()();
    });
    if (this.asking()?.id === run.id) this.asking.set(undefined);
  }
  private async act(run: Run, action: () => Promise<void> | undefined, next?: readonly string[]) {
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
      this.settle(next);
    }
  }
  /** A step can be gone after the next render. The focus then goes on with the other ones. */
  private settle(places: readonly string[] = ['.gw-btn--primary, .studio-offer']) {
    afterNextRender(
      () => {
        if (document.activeElement !== document.body) return;
        const next = places.map((place) => this.host.querySelector<HTMLElement>(place)).find((found) => found);
        (next ?? document.getElementById('prompt'))?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
}
