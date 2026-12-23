import { formatDate } from '@angular/common';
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
} from '@angular/core';
import { Announcer } from '../kit/announcer';
import { GwIcon } from '../kit/icons';
import { codeOf } from './client';
import type { Check, Environment, Run } from './model';
import { BusyButton, agentName } from './parts';
import { RunReviews } from './run-reviews';
import { environments, type TestNow, type TestState } from './test-state';

type Action = 'start' | 'stop' | 'fix' | 'anew';
interface Button {
  readonly action: Action;
  readonly label: string;
  readonly icon: string;
  readonly primary?: boolean;
}
interface View {
  readonly tone: string;
  readonly icon: string;
  readonly title: string;
  readonly text: string;
  /** The first one stays the same element in every state, so it keeps the focus. */
  readonly buttons: readonly Button[];
  /** What the agent is about to check, or what it has reported. */
  readonly list?: 'plan' | 'rows';
}

/** What has to be true when no ticket says it. Production is only read, so its list is always this one. */
const general: Readonly<Record<Environment, readonly string[]>> = {
  Dev: [
    'The changed behavior works as expected',
    'Edge cases work without duplicate effects or regressions',
  ],
  Production: [
    'Existing records show the expected outcome',
    'Errors and duplicate events stay at the level before the release',
  ],
};
/** The core takes one check less than forty from the page and adds the first one. */
const MOST = 39;
/** A press sooner than this after a button has changed was meant for what it said before. */
const MEANT_MS = 500;

const changed =
  'This run changed in the meantime, so nothing was started. Look at its changes, then try again.';
/** Why the agent did not start. */
const refusals: Readonly<Record<string, string>> = {
  STALE: changed,
  CONFLICT: changed,
  DENIED:
    'The agent cannot work in this run now. Check that its AI app is connected and its folders are still there, then try again.',
};

/** The time of today, or the day as well. */
function moment(time: string) {
  const today = new Date(time).toDateString() === new Date().toDateString();
  return formatDate(time, today ? "'at' HH:mm" : "'on' MMM d 'at' HH:mm", 'en-US');
}

/** The request that repairs what a check of Production has found. */
function repairOf(found: readonly Check[]) {
  const lines = found.map(({ title, finding }) => `- ${title}: ${finding}`);
  return lines.length > 1
    ? ['Fix the problems from the Production check:', ...lines].join('\n')
    : 'Fix the problem from the Production check: ' + found[0]?.finding;
}

/**
 * Lets the agent of a run test its finished work with one press, and shows what it reports. A report
 * is no proof, so the card always says whose word it is.
 */
@Component({
  selector: 'gw-run-check',
  imports: [BusyButton, GwIcon],
  templateUrl: './run-check.html',
  host: {
    class: 'gw-card studio-check',
    role: 'region',
    'aria-labelledby': 'check-title',
  },
})
export class RunCheck {
  readonly run = input.required<Run>();
  readonly test = input.required<TestNow>();
  /** The acceptance criteria of the ticket. */
  readonly criteria = input<readonly string[]>();
  /** Whether the AI app of the run can work. The page shows what it lacks. */
  readonly allowed = input<() => boolean>(() => true);
  /** Reads the run again. */
  readonly refresh = input.required<() => Promise<void>>();
  /** Merged work stays as it is, so its fix begins with this request in a run or a chat of its own. */
  readonly startOver = output<string>();
  /** An action failed after the person had gone to another run. */
  readonly failed = output<string>();
  /** The card is on the page. */
  readonly ready = output<void>();
  private readonly reviews = inject(RunReviews);
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host: HTMLElement = inject(ElementRef).nativeElement;

  private readonly stands = computed(() => this.run().id + '/' + this.test().state);
  /** What the person asked for, until the card shows what came of it. */
  protected readonly busy = linkedSignal<string, Action | undefined>({
    source: this.stands,
    computation: () => undefined,
  });
  /** Why nothing was started. It stays until something is. */
  protected readonly error = linkedSignal<string, string>({
    source: computed(() => this.run().id + '/' + ['running', 'fixing'].includes(this.test().state)),
    computation: () => '',
  });
  private turned = 0;

  /** All that the agent is about to check. The core sets the first line by the same rule. */
  protected readonly plan = computed<readonly string[]>(() => {
    const run = this.run();
    const { environment } = this.test();
    if (environment === 'Production')
      return ['The release contains the merged commits', ...general.Production];
    const loose =
      this.reviews.repos(run).some((r) => r.dirty) || run.checkouts?.some((c) => !c.base);
    const criteria = (this.criteria() ?? [])
      .map((text) => text.replace(/\.$/, ''))
      .filter(Boolean)
      .slice(0, MOST);
    return [
      `Dev runs the reviewed ${loose ? 'changes' : 'commits'}`,
      ...(criteria.length ? criteria : general.Dev),
    ];
  });
  protected readonly agent = computed(() => agentName(this.run().agent));
  private readonly checks = computed<readonly Check[]>(() => this.test().last?.checks ?? []);
  protected readonly rows = computed(() => {
    const running = this.test().state === 'running';
    const next = this.checks().findIndex((c) => !c.result);
    return this.checks().map(({ title, result, finding }, i) => {
      if (result === 'failed')
        return { title, finding, label: 'Failed', icon: 'circle-x', tone: 'danger' };
      if (result) return { title, finding, label: 'Passed', icon: 'circle-check', tone: 'success' };
      if (running && i === next) return { title, label: 'Checking' };
      return { title, label: running ? 'Waiting' : 'Did not run', icon: 'circle', tone: 'muted' };
    });
  });
  protected readonly view = computed<View>(() => {
    const { environment, state, last } = this.test();
    const { title, name, noun, icon, tone, plan, busy, blocked } = environments[environment];
    const worker = agentName(last?.agent ?? this.run().agent);
    const checks = this.checks();
    const reported = checks.filter((c) => c.result);
    const problems = checks.filter((c) => c.result === 'failed');
    const of = (n: number) => `${n} of ${checks.length} checks`;
    const good = reported.length - problems.length;
    const when = last?.ended ? ' ' + moment(last.ended) : '';
    const told = `${worker} reported ${of(good)} passed${when}.`;
    const again: Button = {
      action: 'start',
      label: environment === 'Dev' ? 'Test again' : 'Check again',
      icon: 'rotate-cw',
    };
    // Merged work is finished. Its fix needs a branch and a pull request of its own.
    const repair: Button =
      environment === 'Dev'
        ? { action: 'fix', label: `Ask ${this.agent()} to fix it`, icon: 'wrench', primary: true }
        : {
            action: 'anew',
            label: 'Fix in a new ' + (this.run().ticket ? 'run' : 'chat'),
            icon: 'git-branch-plus',
            primary: true,
          };
    const views: Readonly<Record<TestState, View>> = {
      idle: {
        tone,
        icon,
        title,
        text: `${this.agent()} runs ${this.plan().length} checks ${plan}.`,
        buttons: [{ action: 'start', label: 'Start ' + noun, icon: 'play' }],
        list: 'plan',
      },
      running: {
        tone,
        icon,
        title: `${worker} ${busy}`,
        text: of(reported.length) + ' done',
        buttons: [{ action: 'stop', label: 'Stop ' + noun, icon: 'square' }],
        list: 'rows',
      },
      passed: {
        tone: 'success',
        icon: 'check',
        title: name + ' passed',
        text: told,
        buttons: [again],
        list: 'rows',
      },
      failed: {
        tone: 'danger',
        icon: 'x',
        title: name + ' failed',
        text: told,
        buttons: [repair, again],
        list: 'rows',
      },
      fixing: {
        tone: 'neutral',
        icon: 'wrench',
        title: `${this.agent()} is fixing the problem`,
        text: problems.length > 1 ? of(problems.length) + ' failed.' : (problems[0]?.finding ?? ''),
        buttons: [],
      },
      outdated: {
        tone: 'neutral',
        icon: 'history',
        title: name + ' is out of date',
        text: `The code changed after the last ${noun}.`,
        buttons: [again],
        list: 'plan',
      },
      blocked: {
        tone: 'warning',
        icon: 'triangle-alert',
        title: blocked,
        text: last?.why ?? '',
        buttons: [{ ...again, label: 'Try again' }],
        // Without a result there is nothing to list.
        list: good ? 'rows' : undefined,
      },
      stopped: {
        tone: 'neutral',
        icon: 'circle-stop',
        title: name + ' stopped',
        text: of(reported.length) + ' finished. The rest did not run.',
        buttons: [again],
        list: 'rows',
      },
    };
    return views[state];
  });

  constructor() {
    afterNextRender(() => this.ready.emit());
    effect(() => {
      this.stands();
      this.turned = performance.now();
    });
  }

  protected async press(action: Action) {
    const run = this.run();
    const { environment, last } = this.test();
    if (this.busy() || performance.now() - this.turned < MEANT_MS) return;
    if (action === 'anew') {
      const found = last?.checks.filter((c) => c.result === 'failed') ?? [];
      return this.startOver.emit(repairOf(found));
    }
    if (action !== 'stop' && !this.allowed()()) return;
    this.error.set('');
    this.busy.set(action);
    // The agent takes a moment to stop. The card shows it as soon as it has.
    let stops = false;
    let refused = '';
    try {
      if (action === 'start') await this.reviews.test(run, environment, this.plan().slice(1));
      else if (action === 'fix') await this.reviews.repair(run);
      else stops = await this.reviews.stopTest(run);
    } catch (e) {
      const text = e instanceof Error ? e.message : 'Unavailable. Try again.';
      refused = (action !== 'stop' && refusals[codeOf(e)]) || text;
    }
    await this.refresh()();
    if (this.destroyRef.destroyed) return;
    if (this.run().id !== run.id) {
      if (refused) this.failed.emit(`${run.title}: ${refused}`);
      return;
    }
    if (refused) this.error.set(refused);
    else if (action !== 'stop')
      this.announcer.announce(
        `${this.agent()} ${action === 'fix' ? 'is fixing the problem' : environments[environment].busy}.`,
      );
    if (!stops) this.busy.set(undefined);
    this.settle();
  }
  /** The button can be gone now. The focus then stays close to it. */
  private settle() {
    afterNextRender(
      () => {
        if (document.activeElement !== document.body) return;
        const next =
          this.host.querySelector<HTMLElement>('.gw-card__actions .gw-btn') ??
          document.querySelector<HTMLElement>('#review-actions .gw-btn, #prompt');
        next?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
}
