import { ChangeDetectionStrategy, Component, computed, inject, input, viewChild } from '@angular/core';
import {
  BriefReport, PlanReport, PlanReviewReport, Run, RunPipeline, RunStage, RunStageId, TestPlanCase, TestPlanReport,
} from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { endedText, endedWithout, filed, stageLabel, today } from './run-stages';

const capital = (text: string): string => (text ? `${text[0].toUpperCase()}${text.slice(1)}` : text);

/** "1 blocker", "2 notes". */
export const count = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;

/** A stage's report, as its stage reported it: the brief, the plan or the review, else null. */
export function briefOf(stage: RunStage | null | undefined): BriefReport | null {
  return stage?.id === 'brief' ? ((stage.report as BriefReport | null | undefined) ?? null) : null;
}

export function planOf(stage: RunStage | null | undefined): PlanReport | null {
  return stage?.id === 'plan' ? ((stage.report as PlanReport | null | undefined) ?? null) : null;
}

export function reviewOf(stage: RunStage | null | undefined): PlanReviewReport | null {
  return stage?.id === 'plan-review' ? ((stage.report as PlanReviewReport | null | undefined) ?? null) : null;
}

export function testPlanOf(stage: RunStage | null | undefined): TestPlanReport | null {
  return stage?.id === 'test-plan' ? ((stage.report as TestPlanReport | null | undefined) ?? null) : null;
}

const WHERE: Record<TestPlanCase['where'], string> = { local: 'Local', 'test-environment': 'Test environment' };
const KIND: Record<TestPlanCase['kind'], string> = { main: 'Main', edge: 'Edge', negative: 'Negative' };

/**
 * Who let a reviewed plan through, before the time of the person's approval: why it waited for them and that they
 * approved it, or that a low risk went on without them. Empty for another stage, or a plan nobody approved yet.
 */
export function approvalText(stage: RunStage, risk: RunPipeline['risk'], time: TimeService): string {
  if (stage.id !== 'plan-review') return '';
  const r = reviewOf(stage);
  if (stage.approvedAt) {
    const by = `approved by you ${today(time, stage.approvedAt) ? 'at' : 'on'}`;
    const why = r?.verdict === 'blockers' ? `After ${count(stage.rounds ?? 1, 'round')}` : risk ? `${capital(risk)} risk` : '';
    return why ? `${why}, so it waited for you: ${by}` : capital(by);
  }
  return stage.state === 'done' && r?.verdict === 'no-blockers' && risk === 'low' ? 'Low risk, so it was approved without you' : '';
}

/**
 * What a stage left, in the agent's own words (kit task.html): the brief's goal, criteria, scope, risk class and
 * questions; the plan's steps, how it works now, the alternatives, threats and rollback; the review's verdict, blockers
 * and notes; the test plan's cases, each with the criteria it checks, where it runs and its kind. The stage card and
 * the task file put their own heading and caption above it.
 */
@Component({
  selector: 'gw-stage-report',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-stack gw-stack--sm' },
  template: `
    @if (brief(); as b) {
      <dl class="gw-kv gw-kv--dense">
        <div class="gw-kv__row"><dt class="gw-kv__key">Goal</dt><dd class="gw-kv__value">{{ b.goal }}</dd></div>
        <div class="gw-kv__row"><dt class="gw-kv__key">Acceptance criteria</dt><dd class="gw-kv__value">@for (c of b.criteria; track $index) {@if (!$first) {<br>}{{ $index + 1 }}. {{ c }}} @empty {None}</dd></div>
        <div class="gw-kv__row"><dt class="gw-kv__key">Out of scope</dt><dd class="gw-kv__value">@for (o of b.outOfScope ?? []; track $index) {@if (!$first) {<br>}{{ o }}} @empty {Nothing named}</dd></div>
        <div class="gw-kv__row"><dt class="gw-kv__key">Risk class</dt><dd class="gw-kv__value">{{ riskClass(b) }}</dd></div>
        <div class="gw-kv__row"><dt class="gw-kv__key">Questions for you</dt><dd class="gw-kv__value">@for (q of b.questions ?? []; track $index) {@if (!$first) {<br>}{{ $index + 1 }}. {{ q }}} @empty {None}</dd></div>
      </dl>
    } @else if (plan(); as p) {
      <ol class="gw-stack gw-stack--sm" aria-label="Steps of the plan">
        @for (s of p.steps; track $index) {
          <li class="gw-text-small"><span class="gw-fg-muted gw-tabular">{{ $index + 1 }}.</span> {{ s }}</li>
        }
      </ol>
      <dl class="gw-kv gw-kv--dense">
        <div class="gw-kv__row"><dt class="gw-kv__key">How it works now</dt><dd class="gw-kv__value">{{ p.now }}</dd></div>
        @if (p.alternatives) {
          <div class="gw-kv__row"><dt class="gw-kv__key">Alternatives</dt><dd class="gw-kv__value">{{ p.alternatives }}</dd></div>
        }
        <div class="gw-kv__row"><dt class="gw-kv__key">Threats</dt><dd class="gw-kv__value">{{ p.threats }}</dd></div>
        <div class="gw-kv__row"><dt class="gw-kv__key">Rollback</dt><dd class="gw-kv__value">{{ p.rollback }}</dd></div>
      </dl>
    } @else if (review(); as r) {
      <dl class="gw-kv gw-kv--dense">
        <div class="gw-kv__row"><dt class="gw-kv__key">Verdict</dt><dd class="gw-kv__value">
          @if (r.verdict === 'blockers') {
            <span class="gw-badge gw-badge--sm gw-badge--warning"><svg lucideIcon="triangle-alert" class="gw-icon gw-badge__icon"></svg>{{ blockers() }}</span>
          } @else {
            <span class="gw-badge gw-badge--sm gw-badge--success"><svg lucideIcon="check" class="gw-icon gw-badge__icon"></svg>No blockers</span>
          }
          @if (decision(); as d) { {{ d }}@if (stage().approvedAt; as at) { <time [attr.datetime]="time.iso(at)" [attr.title]="time.absolute(at)">{{ ended(at) }}</time>}}
        </dd></div>
        @if (r.blockers?.length) {
          <div class="gw-kv__row"><dt class="gw-kv__key">Blockers</dt><dd class="gw-kv__value">@for (x of r.blockers; track $index) {@if (!$first) {<br>}{{ $index + 1 }}. {{ x }}}</dd></div>
        }
        <div class="gw-kv__row"><dt class="gw-kv__key">Notes</dt><dd class="gw-kv__value">@for (n of r.notes ?? []; track $index) {@if (!$first) {<br>}{{ n }}} @empty {None}</dd></div>
      </dl>
    } @else if (tests(); as t) {
      <div class="gw-table-wrap" role="region" aria-label="Cases of the test plan" tabindex="0">
        <table class="gw-table gw-table--dense">
          <caption class="gw-sr-only">Cases of the test plan</caption>
          <thead><tr><th scope="col">Case</th><th scope="col">Criterion</th><th scope="col">Where</th><th scope="col">Kind</th></tr></thead>
          <tbody>
            @for (c of t.cases; track $index) {
              <tr><th class="gw-table__cell--wrap" scope="row">{{ c.case }}</th><td class="gw-tabular">{{ c.criteria?.join(', ') || '–' }}</td><td>{{ where[c.where] }}</td><td>{{ kind[c.kind] }}</td></tr>
            }
          </tbody>
        </table>
      </div>
    }
  `,
})
export class GwStageReport {
  protected readonly time = inject(TimeService);
  readonly stage = input.required<RunStage>();
  /** The run's risk class, which says why a plan waited for the person after its review. */
  readonly risk = input<RunPipeline['risk']>(null);

  protected readonly brief = computed(() => briefOf(this.stage()));
  protected readonly plan = computed(() => planOf(this.stage()));
  protected readonly review = computed(() => reviewOf(this.stage()));
  protected readonly tests = computed(() => testPlanOf(this.stage()));
  protected readonly where = WHERE;
  protected readonly kind = KIND;
  protected readonly blockers = computed(() => count(Math.max(this.review()?.blockers?.length ?? 0, 1), 'blocker'));
  /** After the verdict, who let the plan through (kit task.html): "Medium risk, so it waited for you: approved by you at". */
  protected readonly decision = computed(() => approvalText(this.stage(), this.risk(), this.time));
  protected ended(at: string): string {
    return endedText(this.time, at);
  }

  /** "Medium: touches the payment flow". */
  protected riskClass(b: BriefReport): string {
    return b.riskReason ? `${capital(b.risk)}: ${b.riskReason}` : capital(b.risk);
  }
}

/**
 * The task file (kit task.html): a large drawer with what every finished stage of the run left, in the order the run
 * went through them. A finished stage's name in the Stages card opens it at that stage, which takes the keyboard.
 */
@Component({
  selector: 'gw-run-task-file',
  imports: [GwIcon, GwDialog, GwDialogClose, GwStageReport],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dialog class="gw-drawer gw-drawer--lg" gwDialog #dlg="gwDialog" [id]="id()" [attr.aria-labelledby]="id() + '-t'" [attr.aria-describedby]="id() + '-d'">
      <header class="gw-drawer__header">
        <h2 class="gw-drawer__title" [id]="id() + '-t'">Task file · {{ run().key }}</h2>
        <p class="gw-drawer__description" [id]="id() + '-d'">What each stage of {{ agent() }}’s run left so far, in order. An agent’s own words are unverified.</p>
        <button class="gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm gw-drawer__close" type="button" aria-label="Close" gwDialogClose autofocus><svg lucideIcon="x" class="gw-icon"></svg></button>
      </header>
      <div class="gw-drawer__body gw-stack gw-stack--lg">
        @for (s of parts(); track s.id) {
          <section class="gw-stack gw-stack--sm" [id]="id() + '-' + s.id" [attr.aria-labelledby]="id() + '-' + s.id + '-t'" tabindex="-1">
            <h3 class="gw-text-h3" [id]="id() + '-' + s.id + '-t'">{{ label(s.id) }}</h3>
            <p class="gw-text-caption gw-fg-muted">{{ by(s) }} {{ today(time, s.endedAt) ? 'at' : 'on' }} <time [attr.datetime]="time.iso(s.endedAt)" [attr.title]="time.absolute(s.endedAt)">{{ when(s.endedAt) }}</time>@if (s.id === 'brief') {, from {{ run().key }}} @else if (s.id === 'test-plan' && s.report) { from the acceptance criteria, while the code was being written}</p>
            @if (s.report) {
              <gw-stage-report [stage]="s" [risk]="run().pipeline?.risk ?? null" />
            } @else {
              <p class="gw-text-small gw-fg-muted">No result: the session ended without one.@if (s.approvedAt; as at) { {{ approval(s) }} <time [attr.datetime]="time.iso(at)" [attr.title]="time.absolute(at)">{{ when(at) }}</time>.}</p>
            }
          </section>
        } @empty {
          <p class="gw-text-small gw-fg-muted">No stage has finished yet.</p>
        }
      </div>
    </dialog>
  `,
})
export class GwRunTaskFile {
  protected readonly time = inject(TimeService);
  readonly run = input.required<Run>();
  readonly agent = input('');
  readonly id = input('tk-file');

  private readonly dialog = viewChild.required<GwDialog>('dlg');
  protected readonly parts = computed(() => (this.run().pipeline?.stages ?? []).filter(filed));
  protected readonly label = stageLabel;

  protected readonly today = today;

  /** "Written by Claude Code", "Checked by a separate session of Codex". */
  protected by(s: RunStage): string {
    if (s.outcome === 'ended') return endedWithout(s.id);
    if (s.id === 'plan-review') return `Checked by a separate session of ${this.agent()}`;
    return s.id === 'test-plan' ? `Written by a separate session of ${this.agent()}` : `Written by ${this.agent()}`;
  }

  /** The time it ended, or the day when that was another day. */
  protected when(at: string | null | undefined): string {
    return endedText(this.time, at);
  }

  /** A review that ended without a verdict, which the person let through: "Medium risk, so it waited for you: …". */
  protected approval(s: RunStage): string {
    return approvalText(s, this.run().pipeline?.risk ?? null, this.time);
  }

  /** Opens the file at `stage`, which takes the keyboard; focus goes back to `opener` on close. */
  open(stage: RunStageId, opener: HTMLElement): void {
    this.dialog().open(opener);
    const part = this.dialog().element.querySelector<HTMLElement>(`#${CSS.escape(`${this.id()}-${stage}`)}`);
    if (!part) return;
    part.scrollIntoView?.({ block: 'start' });
    part.focus({ preventScroll: true });
  }
}
