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
import { Toasts } from '../kit/toast';
import type { Check, Run } from './model';
import { BusyButton, agentName, meantFor } from './parts';
import { RunReviews } from './run-reviews';
import { workTitle } from './run-view';
import { checksOf, environments, looksAround, wordsFor, type Shown, type TestNow } from './test-state';

type Action = 'start' | 'stop';
interface Button {
  readonly action: Action;
  readonly label: string;
  readonly icon: string;
}
interface View {
  readonly tone: string;
  readonly icon: string;
  readonly title: string;
  readonly text: string;
  /** The first one stays the same element in every state, so it keeps the focus. */
  readonly buttons: readonly Button[];
  /** What the agent has reported. */
  readonly rows?: boolean;
}

/** The time of today, or the day as well. */
function moment(time: string) {
  const today = new Date(time).toDateString() === new Date().toDateString();
  return formatDate(time, today ? "'at' HH:mm" : "'on' MMM d 'at' HH:mm", 'en-US');
}

/**
 * Shows the test of finished work from its start on, and what the agent reports. A report is no proof, so the card always
 * says whose word it is. The bar above the message box starts the first test, because there may be no need for one.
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
  /** An action failed after the person had gone to another run. */
  readonly failed = output<string>();
  /** The card is on the page. */
  readonly ready = output<void>();
  private readonly reviews = inject(RunReviews);
  private readonly announcer = inject(Announcer);
  private readonly toasts = inject(Toasts);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host: HTMLElement = inject(ElementRef).nativeElement;

  private readonly about = computed(() => this.run().id + '/' + this.test().environment);
  private readonly stands = computed(() => this.about() + '/' + this.test().state);
  private readonly meant = meantFor(this.stands);
  /** What the person asked for, until the card shows what came of it. */
  protected readonly busy = linkedSignal<string, Action | undefined>({
    source: this.stands,
    computation: () => undefined,
  });
  /** Why nothing was started. It stays until something is. */
  protected readonly error = linkedSignal<string, string>({
    source: computed(() => this.about() + '/' + ['running', 'fixing'].includes(this.test().state)),
    computation: () => '',
  });

  /** All that another test checks. */
  private readonly plan = computed(() => checksOf(this.run(), this.test().environment, this.criteria(), this.reviews));
  protected readonly agent = computed(() => agentName(this.run().agent));
  private readonly checks = computed<readonly Check[]>(() => this.test().last?.checks ?? []);
  protected readonly rows = computed(() => {
    const running = this.test().state === 'running';
    const next = this.checks().findIndex((c) => !c.result);
    return this.checks().map(({ title, result, finding }, i) => {
      if (result === 'failed' && looksAround(this.run())) return { title, finding, label: 'Not confirmed', icon: 'circle-x', tone: 'muted' };
      if (result === 'failed')
        return { title, finding, label: 'Failed', icon: 'circle-x', tone: 'danger' };
      if (result) return { title, finding, label: 'Passed', icon: 'circle-check', tone: 'success' };
      if (running && i === next) return { title, label: 'Checking' };
      return { title, label: running ? 'Waiting' : 'Did not run', icon: 'circle', tone: 'muted' };
    });
  });
  protected readonly view = computed<View>(() => {
    const { environment, state, last } = this.test();
    const { name, noun, icon, tone, busy, blocked } = wordsFor(this.run(), environment);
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
      label: environment === 'Production' ? 'Check again' : 'Test again',
      icon: 'rotate-cw',
    };
    // Only Assist tests a branch, so it is asked again, as long as the run is in its mode.
    const asks = environment === 'Branch' && this.run().mode !== 'assist' ? [] : [again];
    if (looksAround(this.run()) && ['passed', 'failed'].includes(state))
      return { tone: 'success', icon: 'check', title: 'Findings checked', text: `${worker} confirmed ${good} of ${checks.length}${when}.`, buttons: [], rows: true };
    const views: Readonly<Record<Shown, View>> = {
      running: {
        tone,
        icon,
        title: `${worker} ${busy}`,
        text: of(reported.length) + ' done',
        buttons: [{ action: 'stop', label: 'Stop ' + noun, icon: 'square' }],
        rows: true,
      },
      passed: {
        tone: 'success',
        icon: 'check',
        title: name + ' passed',
        text: told,
        buttons: asks,
        rows: true,
      },
      failed: {
        tone: 'danger',
        icon: 'x',
        title: name + ' failed',
        text: told,
        // The bar above the message box offers both a fix and a rerun.
        buttons: [],
        rows: true,
      },
      fixing: {
        tone: 'neutral',
        icon: 'wrench',
        title: `${this.agent()} is fixing the problem`,
        text: problems.length > 1 ? of(problems.length) + ' failed.' : (problems[0]?.finding ?? ''),
        buttons: [],
      },
      blocked: {
        tone: 'warning',
        icon: 'triangle-alert',
        title: blocked,
        text: last?.why ?? '',
        buttons: asks.map((button) => ({ ...button, label: 'Try again' })),
        // Without a result there is nothing to list.
        rows: good > 0,
      },
      stopped: {
        tone: 'neutral',
        icon: 'circle-stop',
        title: name + ' stopped',
        text: of(reported.length) + ' finished. The rest did not run.',
        buttons: asks,
        rows: true,
      },
    };
    return views[state as Shown];
  });

  constructor() {
    afterNextRender(() => this.ready.emit());
  }

  protected async press(action: Action) {
    const run = this.run();
    const { environment } = this.test();
    if (this.busy() || !this.meant()) return;
    if (action !== 'stop' && !this.allowed()()) return;
    this.error.set('');
    this.busy.set(action);
    // The agent takes a moment to stop. The card shows it as soon as it has.
    let stops = false;
    let refused = '';
    try {
      if (action === 'start' && environment === 'Branch') await this.reviews.letAssist(run, true);
      else if (action === 'start') {
        const [first, ...checks] = this.plan();
        await this.reviews.test(run, environment, checks, first);
        if (this.run().id === run.id && !this.destroyRef.destroyed)
          this.announcer.announce(`${this.agent()} ${environments[environment].busy}.`);
      } else stops = await this.reviews.stopTest(run);
    } catch (e) {
      refused = e instanceof Error ? e.message : 'Unavailable. Try again.';
    }
    await this.refresh()();
    if (this.destroyRef.destroyed) {
      // The person has gone to a page that has no place for the reason.
      if (refused) this.toasts.report(workTitle(run), refused, 'warning');
      return;
    }
    if (this.run().id !== run.id) {
      if (refused) this.failed.emit(`${run.title}: ${refused}`);
      return;
    }
    if (refused) this.error.set(refused);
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
