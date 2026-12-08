import { ChangeDetectionStrategy, Component, computed, inject, input, viewChild } from '@angular/core';
import {
  BriefReport, CheckFinding, CheckReport, FindingSource, FindingsReport, HandOffDone, HandOffReport, PlanReport,
  PlanReviewReport, Run, RunPipeline, RunStage, RunStageId, RunStagePart, TestPlanCase, TestPlanReport, WorkReport,
} from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { endedText, endedWithout, inFile, stageLabel, today } from './run-stages';
import { handOffSteps, mergedHere, mergedHereLine, mergedHereSteps, movedStatus } from './task.data';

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

/** The latest result of a stage that keeps one per round that has its report: the work, or a round's findings. */
function latestDone(stage: RunStage | null | undefined): RunStagePart | null {
  const done = (stage?.parts ?? []).filter((x) => x.outcome === 'done' && !!x.report);
  return done.length ? done.reduce((a, b) => (b.round >= a.round ? b : a)) : null;
}

/** The work as the agent last reported it: the round it reported it in, when that round's work started and ended. */
export interface Work {
  readonly report: WorkReport;
  readonly round: number;
  readonly from: string | null;
  readonly at: string | null;
}

export function workOf(stage: RunStage | null | undefined): Work | null {
  if (stage?.id !== 'implementation') return null;
  const last = latestDone(stage);
  if (last) return { report: last.report as WorkReport, round: last.round, from: last.startedAt ?? null, at: last.endedAt ?? null };
  return stage.report ? { report: stage.report as WorkReport, round: 1, from: null, at: stage.endedAt ?? null } : null;
}

/** The findings of the round the run is on, or of the last round that had some. */
export function findingsOf(stage: RunStage | null | undefined): FindingsReport | null {
  return stage?.id === 'findings' ? ((stage.report as FindingsReport | null | undefined) ?? null) : null;
}

/** The three checks in their order, as the page names them. */
export const CHECKS: readonly { readonly part: 'tests' | 'code-review' | 'security'; readonly label: string }[] = [
  { part: 'tests', label: 'Tests, by the test plan' },
  { part: 'code-review', label: 'Code review' },
  { part: 'security', label: 'Security' },
];

/** Who found a finding: a check, or GateRook when files changed while the checks ran. */
export const FOUND_BY: Readonly<Record<FindingSource, string>> = {
  tests: 'Tests',
  'code-review': 'Code review',
  security: 'Security review',
  gaterook: 'GateRook',
};

/** What caused a finding, in the findings table's words (kit task.html). */
export const CAUSE: Readonly<Record<CheckFinding['cause'], string>> = {
  brief: 'The brief',
  plan: 'The plan',
  'test-plan': 'The test plan',
  implementation: 'The code',
};

/** The rounds of checks a stage has results of, in order. */
export function roundsOf(stage: RunStage | null | undefined): readonly number[] {
  return [...new Set((stage?.parts ?? []).map((x) => x.round))].sort((a, b) => a - b);
}

/** A check's result in a round: a badge (or a spinner while it works) and one line of what it found. */
export interface CheckCell {
  readonly tone: 'success' | 'warning' | 'danger' | 'neutral' | 'info';
  readonly icon: string | null;
  readonly label: string;
  readonly spinner: boolean;
  readonly text: string;
}

/** `part`, a check's result in a round, or none yet; `time` says when a usage limit resets. */
export function checkCell(part: RunStagePart | undefined, time: TimeService | null): CheckCell {
  const report = part?.report as CheckReport | null | undefined;
  switch (part?.outcome) {
    case 'done': {
      // In a run that asks before a command, the tests check reads the tests and runs none.
      if (report?.read) return {tone: 'neutral', icon: 'eye', label: 'Reviewed by reading', spinner: false,
        text: report.verdict === 'passed' ? report.evidence?.[0] ?? '' : (report.findings ?? []).map(f => f.finding).join(' ')};

      if (report?.verdict === 'passed') {
        return { tone: 'success', icon: 'check', label: 'Passed', spinner: false, text: report.evidence?.[0] ?? '' };
      }
      const found = report?.findings ?? [];
      // A failing test is a failure; a review's finding is something to change.
      return part.part === 'tests'
        ? { tone: 'danger', icon: 'x', label: 'Failed', spinner: false, text: found.map((f) => f.finding).join(' ') }
        : { tone: 'warning', icon: 'triangle-alert', label: count(Math.max(found.length, 1), 'finding'), spinner: false,
            text: found.map((f) => f.finding).join(' ') };
    }
    case 'limited': {
      const at = part.endedAt;
      const back = at && time ? `Back ${today(time, at) ? 'at' : 'on'} ${endedText(time, at)}` : '';
      return { tone: 'warning', icon: 'gauge', label: 'Usage limit', spinner: false, text: back };
    }
    case 'ended':
      return { tone: 'warning', icon: 'triangle-alert', label: 'No verdict', spinner: false, text: 'Ended without one' };
    case 'stopped':
      return { tone: 'neutral', icon: 'circle-stop', label: 'Stopped', spinner: false, text: 'For your message' };
    case 'skipped':
      return { tone: 'neutral', icon: 'skip-forward', label: 'Skipped', spinner: false, text: '' };
    case 'queued':
      return { tone: 'neutral', icon: 'clock', label: 'Queued', spinner: false, text: 'This account already runs 3 sessions' };
    case 'working':
      return { tone: 'info', icon: null, label: 'Checking', spinner: true, text: '' };
    default:
      return { tone: 'neutral', icon: null, label: 'Not started', spinner: false, text: '' };
  }
}

/** "Round 2 · 13:58 to 14:01": when a round's checks started and, once all ended, when the last ended. */
export function roundHeading(stage: RunStage, round: number, time: TimeService, total = CHECKS.length): string {
  const parts = (stage.parts ?? []).filter((x) => x.round === round);
  const starts = parts.map((x) => x.startedAt).filter((at): at is string => !!at).sort();
  const over = parts.length >= total && parts.every((x) => x.outcome === 'done' || x.outcome === 'skipped');
  const ends = over ? parts.map((x) => x.endedAt).filter((at): at is string => !!at).sort() : [];
  const from = starts.length ? endedText(time, starts[0]) : '';
  const to = ends.length ? endedText(time, ends[ends.length - 1]) : '';
  return `Round ${round}${from ? ` · ${from}${to ? ` to ${to}` : ''}` : ''}`;
}

/** A finding of a round as the findings table lists it: what it went back to, or that it is still open. */
export interface FindingRow {
  readonly round: number;
  readonly finding: CheckFinding;
  readonly back: string;
}

/** Every round's findings, in order. A round without a stage to go back to is still open: it waits for the person. */
export function findingRows(stage: RunStage | null | undefined): readonly FindingRow[] {
  return [...(stage?.parts ?? [])].filter((x) => !!x.report).sort((a, b) => a.round - b.round).flatMap((x) => {
    const r = x.report as FindingsReport;
    const back = r.back ? stageLabel(r.back) : 'Still open';
    return [...(r.findings ?? []).map((finding) => ({round: x.round, finding, back})),
      ...(r.advisory ?? []).map(finding => ({round: x.round, finding, back: 'Advisory'}))];
  });
}

const WHERE: Record<TestPlanCase['where'], string> = { local: 'Local', 'test-environment': 'Test environment' };
const KIND: Record<TestPlanCase['kind'], string> = { main: 'Main', edge: 'Edge', negative: 'Negative' };

/**
 * Who let a reviewed plan through, before the time of the person's approval: why it waited for them and that they
 * approved it, or that a low risk went on without them. A plan with the brief off has an unknown risk, which waits as
 * a medium one does. Empty for another stage, or a plan nobody approved yet.
 */
export function approvalText(stage: RunStage, risk: RunPipeline['risk'], time: TimeService): string {
  if (stage.id !== 'plan-review') return '';
  const r = reviewOf(stage);
  if (stage.approvedAt) {
    const by = `approved by you ${today(time, stage.approvedAt) ? 'at' : 'on'}`;
    const why = r?.verdict === 'blockers' ? `After ${count(stage.rounds ?? 1, 'round')}` : `${capital(risk ?? 'unknown')} risk`;
    return `${why}, so it waited for you: ${by}`;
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
    } @else if (work(); as w) {
      <p class="gw-text-body">{{ w.report.summary }}</p>
      <dl class="gw-kv gw-kv--dense">
        <div class="gw-kv__row"><dt class="gw-kv__key">Its own checks</dt><dd class="gw-kv__value">@for (c of w.report.checks ?? []; track $index) {@if (!$first) {<br>}<svg [lucideIcon]="c.result === 'passed' ? 'circle-check' : 'circle-x'" [class]="c.result === 'passed' ? 'gw-icon gw-icon--sm gw-fg-success' : 'gw-icon gw-icon--sm gw-fg-danger'"></svg> <code class="gw-code">{{ c.command }}</code> {{ c.result }}@if (c.detail) {, {{ c.detail }}}} @empty {None reported}</dd></div>
        @if (planned()) {
          <div class="gw-kv__row"><dt class="gw-kv__key">Deviations</dt><dd class="gw-kv__value">@for (d of w.report.deviations ?? []; track $index) {@if (!$first) {<br>}{{ d }}} @empty {None}</dd></div>
        }
        <div class="gw-kv__row"><dt class="gw-kv__key">Rollback</dt><dd class="gw-kv__value">{{ w.report.rollback || 'Not given' }}</dd></div>
        <div class="gw-kv__row"><dt class="gw-kv__key">Documents</dt><dd class="gw-kv__value">@for (d of w.report.documents ?? []; track $index) {@if (!$first) {<br>}{{ d }}} @empty {None to update}</dd></div>
        <div class="gw-kv__row"><dt class="gw-kv__key">Still open</dt><dd class="gw-kv__value">@for (o of w.report.open ?? []; track $index) {@if (!$first) {<br>}{{ o }}} @empty {Nothing named}</dd></div>
      </dl>
    } @else if (stage().id === 'checks') {
      <div class="gw-table-wrap" role="region" [attr.aria-label]="checksCaption()" tabindex="0">
        <table class="gw-table gw-table--dense">
          <caption class="gw-sr-only">{{ checksCaption() }}</caption>
          <thead><tr><th scope="col">Check</th>@for (n of shownRounds(); track n) {<th scope="col">{{ heading(n) }}</th>}</tr></thead>
          <tbody>
            @for (c of checks(); track c.part) {
              <tr>
                <th class="gw-table__cell--wrap" scope="row">{{ c.label }}</th>
                @for (n of shownRounds(); track n) {
                  @let cell = cellOf(c.part, n);
                  <td class="gw-table__cell--wrap">@if (cell.spinner) {<span class="gw-spinner gw-spinner--sm" aria-hidden="true"></span> {{ cell.label }}} @else {<span [class]="'gw-badge gw-badge--sm gw-badge--' + cell.tone">@if (cell.icon; as icon) {<svg [lucideIcon]="icon" class="gw-icon gw-badge__icon"></svg>}{{ cell.label }}</span>}@if (cell.text) { {{ cell.text }}}</td>
                }
              </tr>
            }
          </tbody>
        </table>
      </div>
    } @else if (stage().id === 'findings') {
      <div class="gw-table-wrap" role="region" [attr.aria-label]="open() ? 'Findings that are still open' : 'Findings by round'" tabindex="0">
        <table class="gw-table gw-table--dense">
          <caption class="gw-sr-only">{{ open() ? 'Findings that are still open' : 'Findings by round' }}</caption>
          <thead><tr><th scope="col">Finding</th><th scope="col">From</th><th scope="col">Cause</th>@if (!open() && manyRounds()) {<th scope="col">Round</th>}<th scope="col">{{ open() ? 'Failed in' : 'Went back to' }}</th></tr></thead>
          <tbody>
            @for (f of findingRows(); track $index) {
              <tr><th class="gw-table__cell--wrap" scope="row">{{ f.finding.finding }}
                @if (f.finding.severity) {<span class="gw-text-caption"> · {{ f.finding.severity }}</span>}
                @if (f.finding.location) {<br><code>{{ f.finding.location }}</code>}
                @if (f.finding.resolution) {<br>{{ f.finding.resolution }}}
                @if (f.finding.observations && f.finding.observations.length > 1) {
                  <details><summary>Reviewer observations ({{ f.finding.observations.length }})</summary>
                    <ul>@for (o of f.finding.observations; track $index) {<li>{{ foundBy(o) }} · {{ o.finding }} {{ o.evidence }}</li>}</ul>
                  </details>
                }
                @if (f.finding.evidence) {<br><span class="gw-text-caption gw-fg-muted">{{ f.finding.evidence }}</span>}</th><td>{{ foundBy(f.finding) }}</td><td>{{ cause[f.finding.cause] }}</td>@if (!open() && manyRounds()) {<td class="gw-tabular">{{ f.round }}</td>}<td>{{ f.finding.severity === 'advisory' ? 'Advisory' : open() ? failedIn(f.finding) : f.back }}</td></tr>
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
  /** The run has a plan, so the work says how it deviated from it. */
  readonly planned = input(true);
  /** Checks: only the latest round. Findings: only the latest round's, still open, with the rounds each check failed in. */
  readonly latest = input(false);
  readonly reviewers = input<readonly string[]>();
  /** The run's Checks, which say in which rounds a check found something. */
  readonly checksStage = input<RunStage | null>(null);

  protected readonly brief = computed(() => briefOf(this.stage()));
  protected readonly plan = computed(() => planOf(this.stage()));
  protected readonly review = computed(() => reviewOf(this.stage()));
  protected readonly tests = computed(() => testPlanOf(this.stage()));
  protected readonly work = computed(() => workOf(this.stage()));
  protected readonly checks = computed(() => {
    const reviewers = this.reviewers();
    return reviewers ? CHECKS.filter(c => reviewers.includes(c.part) || this.stage().parts?.some(p => p.part === c.part)) : CHECKS;
  });
  protected readonly cause = CAUSE;
  protected readonly where = WHERE;
  protected readonly kind = KIND;

  private readonly rounds = computed(() => roundsOf(this.stage()));
  protected readonly shownRounds = computed(() => (this.latest() ? this.rounds().slice(-1) : this.rounds()));
  protected readonly checksCaption = computed(() => (this.latest() ? 'Checks of this round' : 'Checks by round'));
  protected heading(round: number): string {
    return roundHeading(this.stage(), round, this.time, this.checks().length);
  }
  protected cellOf(part: string, round: number): CheckCell {
    return checkCell(this.stage().parts?.find((x) => x.part === part && x.round === round), this.time);
  }

  /** Findings that are still open: the latest round's; else every round's. */
  protected readonly open = computed(() => this.latest() && this.stage().id === 'findings');
  protected readonly findingRows = computed(() => {
    const rows = findingRows(this.stage());
    const last = rows.reduce((n, r) => Math.max(n, r.round), 0);
    return this.open() ? rows.filter((r) => r.round === last) : rows;
  });
  protected readonly manyRounds = computed(() => new Set(this.findingRows().map((r) => r.round)).size > 1);
  protected foundBy(f: CheckFinding): string {
    return f.sources?.length ? f.sources.map(source => FOUND_BY[source]).join(', ') : f.from ? FOUND_BY[f.from] : '–';
  }
  /** "Rounds 1, 2 and 3": the rounds in which the check that found it found something. */
  protected failedIn(f: CheckFinding): string {
    const checks = this.checksStage();
    const rounds = (checks?.parts ?? [])
      .filter((x) => x.part === f.from && x.outcome === 'done' && (x.report as CheckReport | null)?.verdict === 'findings')
      .map((x) => x.round).sort((a, b) => a - b);
    if (!rounds.length) return '–';
    if (rounds.length === 1) return `Round ${rounds[0]}`;
    return `Rounds ${rounds.slice(0, -1).join(', ')} and ${rounds[rounds.length - 1]}`;
  }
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

/** A piece of a caption: words, or a time (`at`) shown as the day or the clock. */
interface Piece {
  readonly text: string;
  readonly at?: string;
}

const text = (words: string): Piece => ({ text: words });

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
            <p class="gw-text-caption gw-fg-muted">@for (x of caption(s); track $index) {@if (x.at; as at) {<time [attr.datetime]="time.iso(at)" [attr.title]="time.absolute(at)">{{ when(at) }}</time>} @else {{{ x.text }}}}</p>
            @let did = s.id === 'hand-off' ? handOffDid(s) : [];
            @if (did.length) {
              <!-- GateRook's own record of the hand-off, as its stage card says it. -->
              <ul class="gw-stack gw-stack--sm" aria-label="What GateRook did">
                @for (step of did; track $index) {
                  <li class="gw-text-small"><svg lucideIcon="circle-check" class="gw-icon gw-icon--sm gw-fg-success"></svg> {{ step }}<span class="gw-sr-only">, done</span></li>
                }
              </ul>
            } @else if (s.id === 'plan-review' && !s.report && s.parts?.length) {
              @for (past of previousReviews(); track past.rounds) {
                <h4 class="gw-text-small">Earlier review · Round {{ past.rounds }}</h4>
                <gw-stage-report [stage]="past" />
              }
            } @else if (s.report || s.parts?.length) {
              <gw-stage-report [stage]="s" [reviewers]="run().pipeline?.workPolicy?.reviewers" [risk]="run().pipeline?.risk ?? null" [planned]="planned()" />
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
  protected readonly parts = computed(() => (this.run().pipeline?.stages ?? []).filter(inFile));
  protected readonly previousReviews = computed(() => {
    const review = this.parts().find(s => s.id === 'plan-review');
    return (review?.parts ?? []).flatMap((part): RunStage[] => {
      const report = part.report;
      if (part.part !== 'main' || part.outcome !== 'done' || !report || !('verdict' in report)
          || (report.verdict !== 'blockers' && report.verdict !== 'no-blockers')) return [];
      return [{ id: 'plan-review', state: 'done', changeable: false, rounds: part.round, report }];
    });
  });
  protected readonly planned = computed(() => !this.run().pipeline?.stages.some((s) => s.id === 'plan' && s.state === 'skipped'));
  protected readonly label = stageLabel;

  /**
   * Who left a stage's result and when (kit task.html): "Written by Claude Code at 14:07, from PAY-311", "By Codex,
   * 13:48 to 13:55", "By three separate sessions of Codex, at the same time. 2 rounds of 3.", "Sorted at 13:57 ·
   * nothing left at 14:01".
   */
  protected caption(s: RunStage): readonly Piece[] {
    const agent = this.agent();
    const at = (iso: string | null | undefined): Piece[] =>
      iso ? [text(today(this.time, iso) ? ' at ' : ' on '), { text: '', at: iso }] : [];
    const stages = this.run().pipeline?.stages ?? [];
    switch (s.id) {
      case 'implementation': {
        const w = workOf(s);
        const by = text(`By ${agent}${w && w.round > 1 ? ` in round ${w.round}` : ''}`);
        return w?.from && w.at ? [by, text(', '), { text: '', at: w.from }, text(' to '), { text: '', at: w.at }] : [by, ...at(w?.at)];
      }
      case 'checks': {
        if (s.outcome === 'skipped') return [text('You skipped the remaining checks'), ...at(s.endedAt)];
        const rounds = roundsOf(s).length;
        const limit = this.run().pipeline?.limit;
        // With Findings off nothing goes back, so there is no limit of rounds.
        const counted = limit && !stages.some((x) => x.id === 'findings' && x.state === 'skipped');
        const reviewers = this.run().pipeline?.workPolicy?.reviewers;
        const by = reviewers ? `${count(reviewers.length, 'independent review')} by ${agent}` : `By three separate sessions of ${agent}, at the same time`;
        return [text(`${by}. ${count(rounds, 'round')}${counted ? ` of ${Math.max(limit, rounds)}` : ''}.`)];
      }
      case 'findings': {
        if (s.outcome === 'skipped') return [text('You continued to hand-off'), ...at(s.endedAt)];
        const sorted = (s.parts ?? []).map((x) => x.endedAt ?? x.startedAt).filter((x): x is string => !!x).sort();
        const checks = stages.find((x) => x.id === 'checks');
        // Past Findings, the last round's checks all passed: nothing was left.
        const cleared = s.state === 'done' && checks?.outcome === 'done' ? checks.endedAt : null;
        return [text('Sorted'), ...at(sorted[sorted.length - 1]), ...(cleared ? [text(' · nothing left'), ...at(cleared)] : [])];
      }
      case 'hand-off': {
        const local = mergedHere(s);
        return [text(local ? mergedHereLine(local, agent) : 'Handed off by you'), ...at(s.endedAt)];
      }
    }
    if (s.id === 'plan-review' && s.outcome === 'skipped') return [text('Skipped by you'), ...at(s.endedAt)];
    if (s.outcome === 'ended') return [text(endedWithout(s.id)), ...at(s.endedAt)];
    const by = s.id === 'plan-review' ? `Checked by a separate session of ${agent}`
      : s.id === 'test-plan' ? `Written by a separate session of ${agent}` : `Written by ${agent}`;
    const after = s.id === 'brief' ? `, from ${this.run().key}`
      : s.id === 'test-plan' && s.report ? ' from the acceptance criteria, while the code was being written' : '';
    return [text(by), ...at(s.endedAt), ...(after ? [text(after)] : [])];
  }

  /** The time it ended, or the day when that was another day. */
  protected when(at: string | null | undefined): string {
    return endedText(this.time, at);
  }

  /**
   * What GateRook's hand-off did, one step each ("Pushed gaterook/ord-470", "Opened pull request #214"): from the run's
   * record of it, else from what the Hand off stage kept of an earlier hand-off; then the merges on this computer that
   * finished it ("Merged pay-318-retry-webhooks into main").
   */
  protected handOffDid(s: RunStage): readonly string[] {
    const run = this.run();
    const local = mergedHere(s);
    const report = local ? null : (s.report as HandOffReport | null | undefined);
    const done: HandOffDone | null = run.handoff && !run.handoff.partial
      ? run.handoff
      : report ? { ...report, warnings: [], at: s.endedAt ?? '', loggedSeconds: null } : null;
    const pushed = done ? handOffSteps(run.key, done, movedStatus(done.moved), null) : [];
    return [...pushed, ...(local ? mergedHereSteps(local) : [])].map(capital);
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
