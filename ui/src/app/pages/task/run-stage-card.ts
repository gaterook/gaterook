import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { Run, RunStage } from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { GwIcon } from '../../kit/icons';
import { backAt, endedText, stageLabel, today } from './run-stages';
import { GwStageReport, count, planOf, reviewOf } from './stage-report';
import { stageWait } from './task.data';

const capital = (text: string): string => `${text[0].toUpperCase()}${text.slice(1)}`;

/**
 * What is asked of the person (kit task.html, DESIGN.md "Agent runs"): one alert while it is their turn on the run's
 * stages, with one sentence on what the run waits for and the one action that answers it. A message answers too.
 */
export interface StageAsk {
  /** What answers it: the approval, a report asked for, or another try of a stage's own session. */
  readonly wait: 'approval' | 'brief' | 'plan' | 'limit' | 'test-plan';
  /** Stopped by the account's usage limit: another account can take the run over. */
  readonly limited: boolean;
  readonly icon: string;
  readonly title: string;
  readonly body: string;
  /** The primary action: Approve plan, Ask for the brief, Ask for the plan, Try again. */
  readonly action: string;
  readonly actionIcon: string;
  /** Where else the person can answer: the message box; empty when only the action answers. */
  readonly caption: string;
}

/** The alert for a run whose stages wait for the person between turns, else null. `time` says when a limit resets. */
export function stageAsk(run: Run | null, agent: string, time: TimeService | null = null): StageAsk | null {
  const wait = run ? stageWait(run) : null;
  const p = run?.pipeline;
  if (!wait || !p) return null;
  const review = p.stages.find((s) => s.id === 'plan-review');
  const r = reviewOf(review);
  if (wait === 'limit') {
    // The page puts Switch agent beside Try again when another account can take the run.
    const back = backAt(review, time);
    return {
      wait,
      limited: true,
      icon: 'gauge',
      title: `The plan review stopped at ${agent}’s usage limit`,
      body: `${back ? `Usage resets ${back}. ` : ''}The work can’t start until the plan is reviewed.`,
      action: 'Try again',
      actionIcon: 'rotate-cw',
      caption: 'or write what to change below',
    };
  }
  if (wait !== 'approval') {
    // A plan reported before was sent back, by the review's blockers or by the person's message.
    const revised = wait === 'plan' && (p.stages.find((s) => s.id === 'plan')?.rounds ?? 0) > 0;
    const what = revised ? 'revised plan' : wait;
    let body = wait === 'brief'
      ? 'Its turn ended without one, so the run can’t go on to the plan.'
      : 'Its turn ended without one, so the work can’t start.';
    if (revised && r?.verdict === 'blockers') {
      const blockers = count(Math.max(r.blockers?.length ?? 0, 1), 'blocker');
      body = `The review sent the plan back with ${blockers}, and the work can’t start until a revised one is through.`;
    }
    return {
      wait,
      limited: false,
      icon: 'triangle-alert',
      title: `${agent} didn’t report the ${what}`,
      body,
      action: `Ask for the ${what}`,
      actionIcon: 'message-square',
      caption: `or write to ${agent} below`,
    };
  }
  const hold = 'Nothing changes in a file until you approve.';
  let body: string;
  if (r?.verdict === 'blockers') {
    const blockers = count(Math.max(r.blockers?.length ?? 0, 1), 'blocker');
    body = `The review still found ${blockers} after ${count(review?.rounds ?? 1, 'round')}. ${hold}`;
  } else if (r) {
    const notes = r.notes?.length ?? 0;
    const risk = p.risk ? `${capital(p.risk)} risk, so nothing changes in a file until you approve.` : hold;
    body = `${risk} The review found no blockers${notes ? ` and left ${count(notes, 'note')}` : ''}.`;
  } else if (review?.outcome === 'ended') {
    body = `The review ended without a verdict. ${hold}`;
  } else {
    body = `The plan couldn’t be reviewed. ${hold}`;
  }
  return {
    wait,
    limited: false,
    icon: 'user-check',
    title: 'Approve the plan',
    body,
    action: 'Approve plan',
    actionIcon: 'check',
    caption: 'or write what to change below',
  };
}

const going = (run: Run): boolean => ['starting', 'working', 'idle', 'ready'].includes(run.state);

/**
 * The alert for a test plan whose own session stopped while the work goes on: at the usage limit, or without one.
 * Try again starts it once more; the work doesn't wait for it, but the checks test by it.
 */
export function testPlanAsk(run: Run | null, agent: string, time: TimeService | null = null): StageAsk | null {
  const p = run?.pipeline;
  if (!run || !p || p.stage !== 'implementation' || !going(run)) return null;
  const s = p.stages.find((x) => x.id === 'test-plan');
  if (s?.state !== 'current' || (s.outcome !== 'limited' && s.outcome !== 'ended')) return null;
  const limited = s.outcome === 'limited';
  const back = limited ? backAt(s, time) : null;
  return {
    wait: 'test-plan',
    limited,
    icon: limited ? 'gauge' : 'triangle-alert',
    title: limited ? `The test plan stopped at ${agent}’s usage limit` : 'The test plan’s session ended without one',
    body: `${back ? `Usage resets ${back}. ` : ''}The work goes on meanwhile, but the checks test by the test plan.`,
    action: 'Try again',
    actionIcon: 'rotate-cw',
    caption: '',
  };
}

/**
 * The card of the stage the run is on, while it plans (kit task.html): named as the stage, with what it has. Brief
 * and Plan say what shows there once the agent reports it; Plan, when sent back, the review's blockers and the plan
 * before them; Plan review the critic's verdict and the plan it checked.
 */
@Component({
  selector: 'section[gwRunStageCard]',
  imports: [GwIcon, GwStageReport],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-card', 'aria-labelledby': 'tk-stage-t' },
  template: `
    <header class="gw-card__header">
      <div class="gw-card__heading">
        <h2 class="gw-card__title" id="tk-stage-t">{{ title() }}</h2>
        <p class="gw-card__description">{{ description() }}@if (at(); as t) { <time [attr.datetime]="time.iso(t)" [attr.title]="time.absolute(t)">{{ atText() }}</time>}{{ after() }}</p>
      </div>
    </header>
    <div class="gw-card__body gw-stack">
      @switch (stage()) {
        @case ('brief') {
          <p class="gw-text-small gw-fg-muted">The brief shows here when it is done: what is asked, the acceptance criteria, what is out of scope, the risk class and its questions for you. No file changes before the plan is through.</p>
        }
        @case ('plan') {
          @if (sentBack(); as r) {
            <p class="gw-text-small"><span class="gw-badge gw-badge--sm gw-badge--warning"><svg lucideIcon="triangle-alert" class="gw-icon gw-badge__icon"></svg>{{ blockers() }}</span> {{ r.blockers?.join(' ') }}</p>
          }
          @if (previous(); as s) {
            <section class="gw-stack gw-stack--sm" aria-labelledby="tk-stage-plan-t">
              <h3 class="gw-text-h3" id="tk-stage-plan-t">The plan before · {{ steps(s) }}</h3>
              <gw-stage-report [stage]="s" />
            </section>
          } @else {
            <p class="gw-text-small gw-fg-muted">The plan shows here when it is done: how it works now, the steps, the alternatives left out, the threats and the rollback. No file changes before the plan is through.</p>
          }
        }
        @case ('plan-review') {
          @if (verdict(); as r) {
            <p class="gw-text-small">
              @if (r.verdict === 'blockers') {
                <span class="gw-badge gw-badge--sm gw-badge--warning"><svg lucideIcon="triangle-alert" class="gw-icon gw-badge__icon"></svg>{{ blockers() }}</span> {{ r.blockers?.join(' ') }}
              } @else {
                <span class="gw-badge gw-badge--sm gw-badge--success"><svg lucideIcon="check" class="gw-icon gw-badge__icon"></svg>No blockers</span>
                @if (r.notes?.length) { {{ notes() }}: {{ r.notes.join(' ') }}}
              }
            </p>
          }
          @if (planStage(); as s) {
            <section class="gw-stack gw-stack--sm" aria-labelledby="tk-stage-plan-t">
              <h3 class="gw-text-h3" id="tk-stage-plan-t">The plan · {{ steps(s) }}</h3>
              <gw-stage-report [stage]="s" />
            </section>
          }
        }
      }
    </div>
  `,
})
export class GwRunStageCard {
  protected readonly time = inject(TimeService);
  readonly run = input.required<Run>();
  readonly agent = input('');

  private readonly pipeline = computed(() => this.run().pipeline!);
  protected readonly stage = computed(() => this.pipeline().stage);
  protected readonly title = computed(() => stageLabel(this.stage()));
  private find(id: RunStage['id']): RunStage | null {
    return this.pipeline().stages.find((s) => s.id === id) ?? null;
  }
  protected readonly planStage = computed(() => (planOf(this.find('plan')) ? this.find('plan') : null));
  private readonly reviewStage = computed(() => this.find('plan-review'));
  protected readonly verdict = computed(() => reviewOf(this.reviewStage()));
  /** On Plan again after the review found blockers: what it found. */
  protected readonly sentBack = computed(() => (this.verdict()?.verdict === 'blockers' ? this.verdict() : null));
  /** The plan the agent revises, when it reported one before. */
  protected readonly previous = computed(() => (this.stage() === 'plan' ? this.planStage() : null));
  protected readonly blockers = computed(() => count(Math.max(this.verdict()?.blockers?.length ?? 0, 1), 'blocker'));
  protected readonly notes = computed(() => count(this.verdict()?.notes?.length ?? 0, 'note'));

  private readonly going = computed(() => this.run().state === 'starting' || this.run().state === 'working');
  private readonly waiting = computed(() => stageWait(this.run()));

  /** What the stage does now, in the card's description, before its time. */
  protected readonly description = computed(() => {
    const agent = this.agent();
    switch (this.stage()) {
      case 'brief':
        if (this.waiting()) return `${agent} ended its turn without it`;
        return this.going() ? `${agent} is writing it, started` : 'Waits for your message';
      case 'plan':
        if (this.waiting()) return `${agent} ended its turn without ${this.previous() ? 'revising it' : 'it'}`;
        if (!this.going()) return 'Waits for your message';
        return this.previous() ? `${agent} is revising it` : `${agent} is making it from the brief`;
      default: {
        const s = this.reviewStage();
        if (this.waiting() === 'limit') return `The review stopped at ${agent}’s usage limit`;
        if (!this.waiting()) return s?.outcome === 'queued' ? 'Queued: this account already runs 3 sessions' : `A separate session of ${agent} is checking it`;
        if (this.verdict()) return `Checked by a separate session of ${agent} ${today(this.time, s?.endedAt) ? 'at' : 'on'}`;
        return s?.outcome === 'ended' ? 'The review ended without a verdict' : 'The plan wasn’t reviewed';
      }
    }
  });
  /** The time in the description: when the brief started, when the review ended. */
  protected readonly at = computed(() => {
    if (this.stage() === 'brief') return this.going() && !this.waiting() ? this.run().createdAt : null;
    return this.stage() === 'plan-review' && this.waiting() && this.verdict() ? (this.reviewStage()?.endedAt ?? null) : null;
  });
  protected readonly atText = computed(() =>
    this.stage() === 'brief' ? this.time.relative(this.at()) : endedText(this.time, this.at()),
  );
  protected readonly after = computed(() =>
    this.stage() === 'plan-review' && this.waiting() === 'approval' ? ' · waits for your approval' : '',
  );

  /** "4 steps". */
  protected steps(s: RunStage): string {
    return count(planOf(s)?.steps.length ?? 0, 'step');
  }
}
