import { NgTemplateOutlet } from '@angular/common';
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
import { AssistStore, kinds, type Idea } from './assist/assist-store';
import { fitting, unpushed } from './fitting';
import type { Environment, Fitting, Run, Thread } from './model';
import { NextBar } from './next-bar';
import { lag, nextStep, waitsFor, type Stage } from './next-step';
import { BusyButton, agentName, meantFor } from './parts';
import { RemedyButton } from './remedy';
import { DiffStats, changedPull, problem, type Problem, type ReviewStep } from './run-review';
import { RunReviews, type Pull } from './run-reviews';
import { joined, plural, workTitle } from './run-view';
import { checksOf, environments, repairOf, testOf, testSignal } from './test-state';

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
type Action = 'main' | 'rerun' | 'move' | 'close' | 'assist' | Fitting;
interface Main {
  readonly label: string;
  readonly icon: string;
  /** What a press does, or why the action is there. */
  readonly hint?: string;
  /** A window opens first. */
  readonly opens?: boolean;
}
interface Quick extends Main {
  readonly name: Action;
  /** Another change of the ticket is on its way. */
  readonly waits?: boolean;
}
/** More quick actions than that are a list to read. */
const MOST = 3;
/** Where the keyboard goes on when a quick action is gone. The main button is no part of it, so a second Enter merges nothing. */
const BELOW = ['.studio-offer', '.studio-next-actions [aria-haspopup="menu"]'];
/** The main button in the stages that have one of their own, whatever else fits. */
const buttons: Readonly<Partial<Record<Stage, readonly [label: string, icon: string]>>> = {
  away: ['Manage repos', 'folder-plus'],
  reading: ['Checking PR', 'git-pull-request'],
  merge: ['Merge PR', 'git-merge'],
  update: ['Update PR', 'git-pull-request'],
  view: ['View PR', 'git-pull-request'],
  several: ['Pull requests', 'git-pull-request'],
};
/** What a pull request waits for, after its number. */
function stateOfPull(pull: Pull) {
  const waits = waitsFor(pull);
  return `PR #${pull.number} ` + (pull.draft ? 'is a draft' : waits ? 'waits: ' + waits : 'is open on GitHub');
}
/** How soon to ask GitHub again: whether it can merge takes seconds, and its checks take minutes. */
const [SOON, LATER, TRIES] = [4_000, 30_000, 5];

/**
 * The bar of a finished run: where its work stands, one main button that takes it on, and the rest in a menu. Below stands
 * what else is useful right now, first the next status of the ticket. The agent says what fits, because it knows what the
 * person asked for and what it has done already. Details has the changes, so the bar does not repeat them. After a failed
 * test the person can ask for a fix or rerun the same checks. While the agent tests, its card has all there is to do.
 */
@Component({
  selector: 'gw-review-actions',
  imports: [BusyButton, DiffStats, GwIcon, GwMenu, GwMenuTrigger, NextBar, NgTemplateOutlet, RemedyButton],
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
  /** The release that takes the merged work to Production. It closes the ticket as well. */
  readonly release = input<{ readonly name: string; readonly path: string }>();
  /** What the test of Assist has noticed beside this work. */
  readonly noticed = input<readonly Idea[]>([]);
  /** The person wants one of them done as well. */
  readonly also = output<Idea>();
  /** The acceptance criteria of the ticket, which a test checks. */
  readonly criteria = input<readonly string[]>();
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
  private readonly assist = inject(AssistStore);
  protected readonly kinds = kinds;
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
  /** What can be done with the work now, and what of it fits. */
  protected readonly fits = computed(() => fitting(this.run(), this.next(), this.test(), this.reviews));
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
      return broken.environment !== 'Production'
        ? { label: `Ask ${this.agent()} to fix it`, icon: 'wrench' }
        : { label: 'Fix in a new ' + (this.run().ticket ? 'run' : 'chat'), icon: 'git-branch-plus' };
    if (this.leaves()) return { label: 'Open release', icon: 'rocket' };
    const { first } = this.fits();
    if (first) return this.acts()[first];
    if (this.ends()) {
      const label = this.closing()?.label;
      return label ? { label, icon: 'ticket-check' } : undefined;
    }
    const stage = this.lead();
    const [text, icon] = buttons[stage] ?? [];
    if (!text || !icon) return undefined;
    const { work } = this.next();
    const label = text + (work ? ' #' + work.number : '') + (stage === 'reading' ? '…' : '');
    return { label, icon, opens: stage !== 'several' };
  });
  /** The work is merged, and the next step is its release. */
  private readonly leaves = computed(() => (this.lead() === 'merged' ? this.release() : undefined));
  /** Nothing is left but the ticket. */
  private readonly ends = computed(
    () => this.lead() === 'merged' || (this.lead() === 'none' && !this.files().length),
  );
  /** What GateRook can do, in its own words. The agent has only named it. */
  private readonly acts = computed<Readonly<Record<Fitting, Main>>>(() => {
    const [run, agent] = [this.run(), this.agent()];
    const drafts = 'Drafts a request for ' + agent;
    const test = (environment: Environment) => {
      const { title, icon, plan } = environments[environment];
      const { length } = checksOf(run, environment, this.criteria(), this.reviews);
      return { label: title, icon, hint: `${agent} runs ${length} checks ${plan}` };
    };
    return {
      merge: {
        label: `Merge to ${this.targets()}`,
        icon: 'git-merge',
        hint: this.broken() ? 'Although the test failed' : 'Where the run started from',
      },
      pull_request: {
        label: 'Create PR',
        icon: 'git-pull-request',
        hint: this.lead() === 'merged' ? 'For a review on GitHub' : 'Instead of a merge on this computer',
        opens: true,
      },
      test_on_dev: test('Dev'),
      check_production: test('Production'),
      code_review: { label: 'Code review', icon: 'scan-text', hint: drafts },
      push: { label: 'Push ' + unpushed(run, this.repos()).join(' and '), icon: 'upload', hint: drafts },
    };
  });
  private readonly named = (name: Fitting): Quick => ({ name, ...this.acts()[name] });
  /**
   * What stands below the main button. The next status of the ticket comes first and does not depend on the agent, because
   * only the person moves a ticket.
   */
  protected readonly quick = computed<readonly Quick[]>(() => {
    // A failed test comes before everything else.
    if (this.broken()) return [];
    // Assist has left the work to the person, who can send it on.
    const on: Quick[] = this.held() && !this.run().assist?.yours
      ? [{ name: 'assist', label: 'Let Assist go on', icon: 'radar', hint: this.assist.merges(this.run().project) ? 'Tests the work again and merges it' : 'Tests the work again' }]
      : [];
    if (this.followed()) return on;
    const { first, others } = this.fits();
    const [closing, moving] = [first && !this.leaves() && this.ends() ? this.closing() : undefined, this.moving()];
    const ticket: Quick[] = [];
    if (closing)
      ticket.push({ name: 'close', label: closing.label, icon: 'ticket-check', hint: closing.still, waits: closing.busy });
    if (moving)
      ticket.push({
        name: 'move',
        label: moving.label,
        icon: moving.back ? 'arrow-left' : 'arrow-right',
        hint: moving.says,
        waits: moving.busy,
      });
    return [...on, ...ticket, ...others.map(this.named)].slice(0, MOST);
  });
  /** What is possible and does not fit now. The menu has it, so nothing is out of reach. */
  protected readonly rest = computed(() => {
    const { possible, first } = this.fits();
    const shown = new Set<Action | undefined>(this.quick().map(({ name }) => name));
    if (!this.broken() && !this.leaves()) shown.add(first);
    const list = possible.filter((name) => !shown.has(name)).map(this.named);
    const asks = (name: Action) => name === 'code_review' || name === 'push';
    return { ways: list.filter(({ name }) => !asks(name)), asks: list.filter(({ name }) => asks(name)) };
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
      const release = this.leaves();
      if (release) facts.push('Goes out with ' + release.name, ...open);
      else facts.push(
        ...open,
        this.fits().possible.includes('push') ? 'GitHub does not have it yet' : open.length ? '' : pulls,
        this.closing()?.still ?? '',
      );
      return say('git-merge', 'success', branches ? 'Merged into ' + branches : 'Merged');
    }
    const { unfinished } = this.fits();
    if (stage === 'none') {
      facts.push(repos.length ? '' : 'No files changed', note);
      if (!repos.length) return say('circle-check', 'success', `${this.agent()} has finished`);
      return unfinished ? say('list-checks', 'warning', this.ready()) : say('git-pull-request', 'brand', this.ready());
    }
    const named = work ? `PR #${work.number} ` : '';
    // Work that somebody has committed waits only for its merge.
    const committed = stage === 'local' && this.next().merges.every((r) => !r.dirty && !r.merged);
    const { over = false, says = '' } = this.closedTicket() ?? {};
    if (stage === 'local')
      facts.push(committed ? `Committed, but not in ${this.targets()}` : '', over ? '' : this.tested());
    // A part of the work is merged, or all of it into another branch.
    if (into.length && stage !== 'several') facts.push('in ' + joined(into));
    facts.push(note, says, this.held());
    const headings: Readonly<Partial<Record<Stage, string>>> = {
      away: 'A repository is missing',
      several: 'Pull requests are open',
      reading: `Reading ${named}`.trim(),
      merge: named + 'is ready to merge',
      update: named + 'is out of date',
      view: named + (work?.pull?.draft ? 'is a draft' : 'has to wait'),
    };
    const left = unfinished && !headings[stage] && !over;
    return say(
      stage === 'away' ? 'folder-plus' : left ? 'list-checks' : 'git-pull-request',
      committed || over || left ? 'warning' : 'brand',
      headings[stage] ?? (over ? 'Not merged' : committed && !left ? 'Not merged yet' : this.ready()),
    );
  });
  /** Why Assist has left the work to the person. */
  private readonly held = computed(() => {
    const run = this.run();
    return run.status === 'Merged' ? '' : (run.assist?.held ?? '');
  });
  /** Work waits for its test first, and again after each change, unless the agent finds that this needs none. */
  private ready() {
    const { chosen, unfinished, tests } = this.fits();
    if (unfinished) return 'Not finished yet';
    const waits = chosen ? tests : ['idle', 'outdated'].includes(this.test()?.state ?? 'idle');
    return waits ? 'Ready to test' : 'Ready for review';
  }
  private tested() {
    const { state, unread, environment } = this.test() ?? {};
    // Assist says itself what came of its test.
    if (!environment || this.held()) return '';
    const { name } = environments[environment];
    if (state === 'passed') return name + ' passed';
    // That matters only as long as another test fits.
    if (state !== 'outdated' || !this.fits().tests) return '';
    return name + (unread ? ' may be out of date' : ' is out of date');
  }
  private readonly meant = meantFor(computed(() => this.run().id + '/' + this.main()?.label));
  private readonly quickMeant = meantFor(
    computed(() => [this.run().id, ...this.quick().map(({ label }) => label)].join('/')),
  );
  protected readonly busy = computed<Action | undefined>(() => {
    const request = this.asking();
    if (request?.id === this.run().id) return request.action;
    const { stage, work } = this.next();
    if (stage === 'merged') return this.closing()?.busy ? (this.fits().first ? 'close' : 'main') : undefined;
    return work && this.reviews.doing(this.run(), work.repo.id) ? 'main' : undefined;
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
  /** The agent has reported a failed test itself. Merged work has offers only then, and they come before everything else. */
  private readonly followed = computed(() => this.lead() === 'merged' && !!this.offers()?.length);
  /** The menu has something to offer. */
  protected readonly more = computed(() => {
    const { ways, asks } = this.rest();
    return (
      ways.length + asks.length + this.files().length + this.opened().length > 0 || this.mergeable() || this.unconnected()
    );
  });

  constructor() {
    // Somebody can have merged the last of the work on GitHub. The core ends the run with that.
    const over = computed(
      () => this.next().stage === 'merged' && this.run().status === 'In review',
    );
    effect(() => {
      if (over()) untracked(() => this.changed.emit());
    });
    const steps = computed(() =>
      [!!this.main(), ...this.quick().map(({ name }) => name), !!this.files().length, this.lead()].join(),
    );
    effect(() => {
      steps();
      // The one with the focus can go away with what has just been read.
      const at = document.activeElement;
      if (this.host.contains(at)) this.settle(at?.closest('.studio-offers') ? BELOW : undefined);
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
    if (broken) return broken.environment !== 'Production' ? void this.repair() : this.startOver.emit(repairOf(broken.found));
    const release = this.leaves();
    if (release) return void (location.hash = release.path);
    const { first } = this.fits();
    if (first) return this.begin(first, 'main');
    if (this.ends()) return void this.act(run, () => this.closing()?.run());
    if (stage === 'away') return this.manage.emit(back);
    if (stage === 'several') return this.pulls.emit();
    if (stage === 'reading' || !work) return;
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
  protected pick(name: Action) {
    if (this.busy() || !this.quickMeant()) return;
    if (name === 'move') return void this.changeTicket('move', this.moving());
    if (name === 'close') return void this.changeTicket('close', this.closing());
    if (name === 'assist') return void this.ask(this.run(), (run) => this.reviews.letAssist(run), name);
    this.begin(name as Fitting, name);
  }
  /** Carries out an action of GateRook. Whoever has named it, the person pressed it. */
  protected begin(name: Fitting, action: Action = name) {
    if (name === 'merge')
      // Into the branches that the run started from.
      return void this.merge(Object.fromEntries(this.next().merges.map(({ id, base }) => [id, base])), action);
    if (name === 'pull_request') return this.show.emit({ kind: 'pull' });
    if (name === 'code_review') return this.inspect.emit();
    if (name === 'push') return this.push.emit(unpushed(this.run(), this.repos()));
    void this.check(action);
  }
  /**
   * Asks the agent to merge into these branches, by folder. It goes on in the conversation like after
   * a message, so the person can write, look elsewhere or stop it meanwhile.
   */
  async merge(targets: Readonly<Record<string, string>>, action: Action = 'main') {
    await this.ask(this.run(), (run) => this.reviews.merge(run, targets), action);
  }
  /** Gives the work to the agent for its test. A card shows it from then on. */
  private async check(action: Action) {
    const [run, test] = [this.run(), this.test()];
    if (!test || (test.environment !== 'Branch' && !['idle', 'outdated'].includes(test.state))) return;
    const environment = test.environment === 'Branch' ? 'Dev' : test.environment;
    const checks = checksOf(run, environment, this.criteria(), this.reviews);
    await this.ask(run, () => this.start(run, environment, checks), action);
  }
  protected async rerun() {
    const run = this.run();
    const test = testOf(run, this.thread(), this.reviews);
    if (!this.meant() || test?.state !== 'failed' || !test.last) return;
    if (test.environment === 'Branch') return void (await this.ask(run, () => this.reviews.letAssist(run, true), 'rerun'));
    // The core adds the build check. Repeat the other checks even if the ticket has changed.
    const checks = test.last.checks.map((check) => check.title);
    await this.ask(run, () => this.start(run, test.environment, checks), 'rerun');
  }
  /** The page shows all of the checks at once, and the core sets the first one by itself. */
  private async start(run: Run, environment: Environment, [first, ...checks]: readonly string[]) {
    await this.reviews.test(run, environment, checks, first);
    this.announcer.announce(`${agentName(run.agent)} ${environments[environment].busy}.`);
  }
  /** Moves the ticket. The button is gone afterwards, and a second press must not merge anything. */
  private async changeTicket(action: Action, change?: Pick<Moving, 'busy' | 'run'>) {
    if (!change || change.busy) return;
    const run = this.run();
    this.asking.set({ id: run.id, action });
    await this.act(run, change.run, BELOW);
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
        // The card of a test takes the place of the bar, and the page takes the keyboard there.
        if (document.activeElement !== document.body || this.test()?.state === 'running') return;
        const next = places.map((place) => this.host.querySelector<HTMLElement>(place)).find((found) => found);
        (next ?? document.getElementById('prompt'))?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
}
