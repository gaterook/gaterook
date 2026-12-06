import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, TemplateRef, computed, inject, input } from '@angular/core';
import {
  CheckReport, FindingSource, Run, RunPipeline, RunStage, RunStageId, RunStagePart, RunStageWait, TestPlanReport,
} from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { GwIcon } from '../../kit/icons';
import { backAt, endedText, stageLabel, today } from './run-stages';
import { CHECKS, FOUND_BY, GwStageReport, checkCell, count, findingsOf, planOf, reviewOf, workOf } from './stage-report';
import { stageWait } from './task.data';

const capital = (text: string): string => `${text[0].toUpperCase()}${text.slice(1)}`;

/** What answers an alert: the approval, a report asked for, another try, a decision after the rounds, the hand-off. */
export type AskAnswer = 'approve' | 'ask' | 'retry' | 'send-back' | 'allow-round' | 'hand-off';

/**
 * What is asked of the person (kit task.html, DESIGN.md "Agent runs"): one alert while it is their turn on the run's
 * stages, with one sentence on what the run waits for and the one action that answers it. A message answers too.
 */
export interface StageAsk {
  /** What the run waits for: a stage's wait, a test plan whose session stopped, or the hand-off. */
  readonly wait: RunStageWait | 'test-plan' | 'hand-off';
  /** Warning when the run can't go on, success for work ready to review, info for a step that can wait. */
  readonly tone: 'warning' | 'success' | 'info';
  /** Stopped by the account's usage limit: another account can take the run over. */
  readonly limited: boolean;
  readonly icon: string;
  readonly title: string;
  readonly body: string;
  /** The primary action: Approve plan, Ask for the brief, Try again, Send back to Plan, Hand off. */
  readonly action: string;
  readonly actionIcon: string;
  readonly answer: AskAnswer;
  /** A second answer beside the primary one: Allow one more round. */
  readonly other: { readonly label: string; readonly icon: string; readonly answer: AskAnswer } | null;
  /** What Try again starts again, for its toast: "the plan review", "the security check"; empty for another answer. */
  readonly subject: string;
  /** Where else the person can answer: the message box; empty when only the action answers. */
  readonly caption: string;
}

const between = (run: Pick<Run, 'state'>): boolean => run.state === 'idle' || run.state === 'ready';

/** When a usage limit resets: "at 16:00", "on Sep 25", or null when unknown. */
const resets = (at: string | null | undefined, time: TimeService | null): string | null =>
  at && time ? `${today(time, at) ? 'at' : 'on'} ${endedText(time, at)}` : null;

/** The checks of the round the run is on, as far as they got. */
function roundChecks(p: RunPipeline): readonly RunStagePart[] {
  return (p.stages.find((s) => s.id === 'checks')?.parts ?? []).filter((x) => x.round === p.round);
}

/** "Tests", "Code review and Security": the checks of `parts` by name. */
const checkNames = (parts: readonly RunStagePart[]): string =>
  listed(CHECKS.filter((c) => parts.some((x) => x.part === c.part)).map((c) => c.label.replace(', by the test plan', '')));

const listed = (names: readonly string[]): string =>
  names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join('');

/** One check as a sentence names it. */
const CHECK_NOUN: Readonly<Record<string, string>> = {
  tests: 'the tests', 'code-review': 'the code review', security: 'the security check',
};

/** What Try again starts again: the one check by name, else "the checks", which then means each of those stopped. */
const checkSubject = (parts: readonly RunStagePart[]): string =>
  (parts.length === 1 && CHECK_NOUN[parts[0].part]) || 'the checks';

/** "None of the 3 checks is in", "1 of 3 checks is in", "2 of 3 checks are in". */
const inText = (done: number): string =>
  done === 0 ? 'None of the 3 checks is in' : `${done} of 3 checks ${done === 1 ? 'is' : 'are'} in`;

/** The alert for a run whose stages wait for the person between turns, else null. `time` says when a limit resets. */
export function stageAsk(run: Run | null, agent: string, time: TimeService | null = null): StageAsk | null {
  const p = run?.pipeline;
  if (!run || !p) return null;
  const wait = stageWait(run);
  if (!wait) return p.stage === 'hand-off' && between(run) ? handOffAsk(run, p) : null;
  const find = (id: RunStageId): RunStage | undefined => p.stages.find((s) => s.id === id);
  const plain = { tone: 'warning', limited: false, other: null, subject: '' } as const;
  const review = find('plan-review');
  const r = reviewOf(review);
  if (wait === 'limit' && p.stage === 'checks') {
    // The page puts Switch agent beside Try again when another account can take the run.
    const now = roundChecks(p);
    if (!now.length) {
      const back = backAt(find('test-plan'), time);
      return {
        ...plain, wait, limited: true, icon: 'gauge',
        title: `The test plan stopped at ${agent}’s usage limit`,
        body: `${back ? `Usage resets ${back}. ` : ''}The checks test by the test plan, so they wait for it.`,
        action: 'Try again', actionIcon: 'rotate-cw', answer: 'retry', subject: 'the test plan',
        caption: 'or write what to change below',
      };
    }
    const stopped = now.filter((x) => x.outcome === 'limited');
    const back = resets(stopped[0]?.endedAt, time);
    const done = now.filter((x) => x.outcome === 'done').length;
    return {
      ...plain, wait, limited: true, icon: 'gauge',
      title: `The checks stopped at ${agent}’s usage limit`,
      body: `${back ? `Usage resets ${back}. ` : ''}${inText(done)}: ${checkNames(stopped)} can’t run until then.`,
      action: 'Try again', actionIcon: 'rotate-cw', answer: 'retry', subject: checkSubject(stopped),
      caption: 'or write what to change below',
    };
  }
  if (wait === 'limit') {
    const back = backAt(review, time);
    return {
      ...plain, wait, limited: true, icon: 'gauge',
      title: `The plan review stopped at ${agent}’s usage limit`,
      body: `${back ? `Usage resets ${back}. ` : ''}The work can’t start until the plan is reviewed.`,
      action: 'Try again', actionIcon: 'rotate-cw', answer: 'retry', subject: 'the plan review',
      caption: 'or write what to change below',
    };
  }
  if (wait === 'check') {
    const now = roundChecks(p);
    const ended = now.filter((x) => x.outcome === 'ended');
    const done = now.filter((x) => x.outcome === 'done').length;
    const subject = checkSubject(ended);
    const which = ended.length === 1 ? capital(subject) : ended.length > 1 ? `${ended.length} checks` : 'A check';
    return {
      ...plain, wait, icon: 'triangle-alert',
      title: `${which} ended without a verdict`,
      body: `${inText(done)}, so the round can’t end. Try ${ended.length > 1 || subject === 'the tests' ? 'them' : 'it'} again.`,
      action: 'Try again', actionIcon: 'rotate-cw', answer: 'retry', subject,
      caption: 'or write what to change below',
    };
  }
  if (wait === 'rounds') {
    const f = findingsOf(find('findings'));
    const left = f?.findings.length ?? 0;
    const planOn = find('plan')?.state !== 'skipped';
    const rounds = count(f?.round ?? p.round, 'round');
    const choices = planOn
      ? `Back on Plan, ${agent} rethinks the approach and every later stage runs again; one more round has it fix the code once more.`
      : `Plan is off for this run, so one more round has ${agent} fix the code once more.`;
    return {
      ...plain, wait, icon: 'triangle-alert',
      title: `Stopped after ${rounds}`,
      body: `${capital(count(left, 'finding'))} ${left === 1 ? 'is' : 'are'} still open after ${rounds} of checks. ${choices}`,
      action: planOn ? 'Send back to Plan' : 'Allow one more round',
      actionIcon: planOn ? 'undo-2' : 'rotate-cw',
      answer: planOn ? 'send-back' : 'allow-round',
      other: planOn ? { label: 'Allow one more round', icon: 'rotate-cw', answer: 'allow-round' } : null,
      caption: 'or write what to change below',
    };
  }
  if (wait === 'brief' || wait === 'plan' || wait === 'work') {
    // A plan reported before was sent back, by the review's blockers or by the person's message.
    const revised = wait === 'plan' && (find('plan')?.rounds ?? 0) > 0;
    // A later round of the work fixes what the checks found, which then run again.
    const fixes = wait === 'work' && p.round > 1;
    const what = fixes ? `fixes of round ${p.round}` : wait === 'work' ? 'work' : revised ? 'revised plan' : wait;
    let body = wait === 'brief'
      ? 'Its turn ended without one, so the run can’t go on to the plan.'
      : wait === 'work'
        ? `Its turn ended without the report, so the checks can’t ${fixes ? 'run again' : 'start'}.`
        : 'Its turn ended without one, so the work can’t start.';
    if (revised && r?.verdict === 'blockers') {
      const blockers = count(Math.max(r.blockers?.length ?? 0, 1), 'blocker');
      body = `The review sent the plan back with ${blockers}, and the work can’t start until a revised one is through.`;
    }
    return {
      ...plain, wait, icon: 'triangle-alert',
      title: `${agent} didn’t report the ${what}`,
      body,
      action: wait === 'work' ? 'Ask for the report' : `Ask for the ${what}`,
      actionIcon: 'message-square',
      answer: 'ask',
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
    ...plain, wait: 'approval', icon: 'user-check',
    title: 'Approve the plan',
    body,
    action: 'Approve plan',
    actionIcon: 'check',
    answer: 'approve',
    caption: 'or write what to change below',
  };
}

/** The checks' last round in one sentence for the hand-off: all passed, what they found, or that nobody checked. */
function checkedText(p: RunPipeline): { readonly tone: 'success' | 'warning' | 'neutral'; readonly text: string } {
  const checks = p.stages.find((s) => s.id === 'checks');
  if (!checks || checks.state === 'skipped') return { tone: 'neutral', text: 'Checks is off for this run, so nobody checked the work' };
  const parts = checks.parts ?? [];
  const round = Math.max(0, ...parts.map((x) => x.round));
  const found = parts.filter((x) => x.round === round).flatMap((x) => (x.report as CheckReport | null)?.findings ?? []);
  if (found.length) {
    const n = found.length;
    return { tone: 'warning', text: `Findings is off for this run, so ${count(n, 'finding')} from the checks ${n === 1 ? 'is' : 'are'} still open` };
  }
  return { tone: 'success', text: `All 3 checks passed${round > 1 ? ` in round ${round}` : ''}` };
}

/**
 * The hand-off's alert: the work is ready for the person's review, and Hand off is the one action (kit task.html). What
 * the checks found and nobody fixed (Findings off) keeps it a warning.
 */
function handOffAsk(run: Run, p: RunPipeline): StageAsk {
  const partial = !!run.handoff?.partial;
  const checked = checkedText(p);
  const open = checked.tone === 'warning';
  return {
    wait: 'hand-off',
    tone: partial || open ? 'warning' : 'success',
    limited: false,
    icon: partial || open ? 'triangle-alert' : 'circle-check',
    title: partial ? 'Hand-off incomplete' : open ? 'Ready for review, with open findings' : 'Ready for review',
    body: partial
      ? 'Part of the hand-off is done already. Review what is left and finish it.'
      : `${checked.text}. Nothing has left this computer.`,
    action: partial ? 'Finish the hand-off' : `Hand off ${run.key}`,
    actionIcon: 'git-pull-request',
    answer: 'hand-off',
    other: null,
    subject: '',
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
    tone: 'info',
    limited,
    icon: limited ? 'gauge' : 'triangle-alert',
    title: limited ? `The test plan stopped at ${agent}’s usage limit` : 'The test plan’s session ended without one',
    body: `${back ? `Usage resets ${back}. ` : ''}The work goes on meanwhile, but the checks test by the test plan.`,
    action: 'Try again',
    actionIcon: 'rotate-cw',
    answer: 'retry',
    other: null,
    subject: 'the test plan',
    caption: '',
  };
}

/** What nobody did when a stage was off, for the hand-off package's Still open (kit task.html). */
const UNCHECKED: Readonly<Partial<Record<RunStageId, string>>> = {
  brief: 'no acceptance criteria were written down',
  plan: 'the work started without a plan',
  'plan-review': 'nobody checked the plan before the work',
  'test-plan': 'no cases were written from the criteria for the tests',
  checks: 'nobody checked the work',
  findings: 'what the checks found didn’t go back to be fixed',
};

/** Stages that go off with the one they work on: Plan review with Plan, Findings with Checks. */
const LEAD: Readonly<Partial<Record<RunStageId, RunStageId>>> = { 'plan-review': 'plan', findings: 'checks' };

/** The stages the person turned off, each with what nobody did then: "Plan review, turned off by you: …". */
export function skippedOpen(p: RunPipeline): readonly string[] {
  const off = new Set(p.stages.filter((s) => s.state === 'skipped').map((s) => s.id));
  return p.stages
    .filter((s) => off.has(s.id) && UNCHECKED[s.id] && !(LEAD[s.id] && off.has(LEAD[s.id]!)))
    .map((s) => `${stageLabel(s.id)}, turned off by you: ${UNCHECKED[s.id]}`);
}

/**
 * The card of the stage the run is on (kit task.html): named as the stage, with what it has. Brief and Plan say what
 * shows there once the agent reports it; Plan, when sent back, the review's blockers and the plan before them; Plan
 * review the critic's verdict and the plan it checked; Checks the three checks of the round; Findings, after the last
 * round, what is still open and in which rounds it failed; Hand off the package to read before the person's decision.
 */
@Component({
  selector: 'section[gwRunStageCard]',
  imports: [NgTemplateOutlet, GwIcon, GwStageReport],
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
        @case ('checks') {
          @if (checksStage(); as c) {
            @if (roundStarted()) {
              <gw-stage-report [stage]="c" [latest]="true" />
            } @else {
              <p class="gw-text-small gw-fg-muted">{{ checksStart() }}</p>
            }
          }
          @for (e of earlier(); track e) {
            <p class="gw-text-caption gw-fg-muted">{{ e }}</p>
          }
        }
        @case ('findings') {
          @if (findingsStage(); as f) {
            <gw-stage-report [stage]="f" [latest]="true" [checksStage]="checksStage()" />
          }
          <p class="gw-text-caption gw-fg-muted">A finding goes back to the stage that caused it, and after a fix all three checks run again.</p>
        }
        @case ('hand-off') {
          <section class="gw-stack gw-stack--sm" aria-labelledby="tk-stage-what-t">
            <h3 class="gw-text-h3" id="tk-stage-what-t">What changed</h3>
            @if (work(); as w) {
              <p class="gw-text-body">{{ w.report.summary }}</p>
              <p class="gw-text-caption gw-fg-muted">{{ agent() }}’s summary, unverified</p>
            } @else {
              <p class="gw-text-small gw-fg-muted">{{ agent() }} reported no summary of the work.</p>
            }
          </section>
          @if (changes(); as t) {
            <ng-container [ngTemplateOutlet]="t" [ngTemplateOutletContext]="{ $implicit: run(), heading: 'h3' }" />
          }
          <section class="gw-stack gw-stack--sm" aria-labelledby="tk-stage-checked-t">
            <h3 class="gw-text-h3" id="tk-stage-checked-t">How it was checked</h3>
            <dl class="gw-kv gw-kv--dense">
              @let k = checked();
              <div class="gw-kv__row"><dt class="gw-kv__key">Checks</dt><dd class="gw-kv__value"><svg [lucideIcon]="k.tone === 'success' ? 'circle-check' : k.tone === 'warning' ? 'triangle-alert' : 'skip-forward'" [class]="'gw-icon gw-icon--sm ' + (k.tone === 'neutral' ? 'gw-fg-muted' : 'gw-fg-' + k.tone)"></svg> {{ k.text }}</dd></div>
              @for (c of lastChecks(); track c.label) {
                <div class="gw-kv__row"><dt class="gw-kv__key">{{ c.label }}</dt><dd class="gw-kv__value"><span [class]="'gw-badge gw-badge--sm gw-badge--' + c.cell.tone">@if (c.cell.icon; as icon) {<svg [lucideIcon]="icon" class="gw-icon gw-badge__icon"></svg>}{{ c.cell.label }}</span>@if (c.cell.text) { {{ c.cell.text }}}</dd></div>
              }
              <div class="gw-kv__row"><dt class="gw-kv__key">Its own checks</dt><dd class="gw-kv__value">@for (c of work()?.report?.checks ?? []; track $index) {@if (!$first) {<br>}<svg [lucideIcon]="c.result === 'passed' ? 'circle-check' : 'circle-x'" [class]="c.result === 'passed' ? 'gw-icon gw-icon--sm gw-fg-success' : 'gw-icon gw-icon--sm gw-fg-danger'"></svg> <code class="gw-code">{{ c.command }}</code> {{ c.result }}@if (c.detail) {, {{ c.detail }}}} @empty {None reported}</dd></div>
            </dl>
          </section>
          <section class="gw-stack gw-stack--sm" aria-labelledby="tk-stage-open-t">
            <h3 class="gw-text-h3" id="tk-stage-open-t">Still open</h3>
            <dl class="gw-kv gw-kv--dense">
              @if (skipped().length) {
                <div class="gw-kv__row"><dt class="gw-kv__key">Skipped</dt><dd class="gw-kv__value">@for (x of skipped(); track x) {@if (!$first) {<br>}{{ x }}}</dd></div>
              }
              @if (openFindings().length) {
                <div class="gw-kv__row"><dt class="gw-kv__key">Findings</dt><dd class="gw-kv__value">@for (x of openFindings(); track $index) {@if (!$first) {<br>}{{ x }}}</dd></div>
              }
              @if (stagedCases(); as risk) {
                <div class="gw-kv__row"><dt class="gw-kv__key">Risks</dt><dd class="gw-kv__value">{{ risk }}</dd></div>
              }
              <div class="gw-kv__row"><dt class="gw-kv__key">Its open points</dt><dd class="gw-kv__value">@for (o of work()?.report?.open ?? []; track $index) {@if (!$first) {<br>}{{ o }}} @empty {None named}</dd></div>
              <div class="gw-kv__row"><dt class="gw-kv__key">Rollback</dt><dd class="gw-kv__value">{{ work()?.report?.rollback || 'Not given' }}</dd></div>
              <div class="gw-kv__row"><dt class="gw-kv__key">Documents</dt><dd class="gw-kv__value">@for (d of work()?.report?.documents ?? []; track $index) {@if (!$first) {<br>}{{ d }}} @empty {None to update}</dd></div>
            </dl>
          </section>
        }
      }
    </div>
  `,
})
export class GwRunStageCard {
  protected readonly time = inject(TimeService);
  readonly run = input.required<Run>();
  readonly agent = input('');
  /** The page's list of the changed files with View diff, for the hand-off's package. */
  readonly changes = input<TemplateRef<unknown> | null>(null);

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

  protected readonly checksStage = computed(() => this.find('checks'));
  protected readonly findingsStage = computed(() => this.find('findings'));
  protected readonly work = computed(() => workOf(this.find('implementation')));
  /** The round's checks have started: their table shows. */
  protected readonly roundStarted = computed(() => roundChecks(this.pipeline()).length > 0);
  /** "Round 1: 2 findings went back to Implementation", for each earlier round. */
  protected readonly earlier = computed(() =>
    (this.findingsStage()?.parts ?? [])
      .filter((x) => x.round < this.pipeline().round && x.summary)
      .map((x) => `Round ${x.round}: ${x.summary}.`),
  );
  /** Rounds of checks counted against the limit: none when Findings is off, which sends nothing back. */
  private readonly ofRounds = computed(() => {
    const p = this.pipeline();
    return this.findingsStage()?.state === 'skipped' ? '' : ` of ${Math.max(p.limit ?? 3, p.round)}`;
  });
  protected readonly checked = computed(() => checkedText(this.pipeline()));
  /** Each check of the last round, with its badge and its evidence, for How it was checked. */
  protected readonly lastChecks = computed(() => {
    const parts = this.checksStage()?.parts ?? [];
    const round = Math.max(0, ...parts.map((x) => x.round));
    return CHECKS.flatMap((c) => {
      const part = parts.find((x) => x.part === c.part && x.round === round);
      return part ? [{ label: c.label, cell: checkCell(part, this.time) }] : [];
    });
  });
  protected readonly skipped = computed(() => skippedOpen(this.pipeline()));
  /** With Findings off, what the last round of checks found stays open: "Code review: The order is logged at debug". */
  protected readonly openFindings = computed(() => {
    if (this.findingsStage()?.state !== 'skipped') return [];
    const parts = this.checksStage()?.parts ?? [];
    const round = Math.max(0, ...parts.map((x) => x.round));
    return parts.filter((x) => x.round === round).flatMap((x) =>
      ((x.report as CheckReport | null)?.findings ?? []).map((f) => `${FOUND_BY[(f.from ?? x.part) as FindingSource]}: ${f.finding}`));
  });

  /**
   * The test plan's cases that only the test environment runs, after the merge at Close, for the package's Still open:
   * nobody has run them before the hand-off.
   */
  protected readonly stagedCases = computed(() => {
    const p = this.pipeline();
    const report = p.stages.find((s) => s.id === 'test-plan')?.report as TestPlanReport | null | undefined;
    const n = (report?.cases ?? []).filter((c) => c.where === 'test-environment').length;
    if (!n) return null;
    const cases = n === 1 ? '1 case of the test plan needs' : `${n} cases of the test plan need`;
    return p.stages.find((s) => s.id === 'close')?.state === 'skipped'
      ? `${cases} the test environment, and Close, which runs ${n === 1 ? 'it' : 'them'} after the merge, is off`
      : `${cases} the test environment: ${n === 1 ? 'it runs' : 'they run'} after the merge, at Close`;
  });
  /** Whether the checks of the round wait for the test plan, which a separate session still writes. */
  private readonly testPlanWriting = computed(() =>
    this.pipeline().stages.find((s) => s.id === 'test-plan')?.state === 'current');
  /** What starts before the round's sessions do: the tests check the test plan's cases, when there is one. */
  protected readonly checksStart = computed(() => {
    if (this.testPlanWriting())
      return 'Tests by the test plan, a code review and a security review start once the test plan is written: the tests check its cases.';
    return this.pipeline().stages.find((s) => s.id === 'test-plan')?.state === 'skipped'
      ? 'Tests, a code review and a security review start now.'
      : 'Tests by the test plan, a code review and a security review start now: the tests check its cases.';
  });

  private readonly going = computed(() => this.run().state === 'starting' || this.run().state === 'working');
  private readonly waiting = computed(() => stageWait(this.run()));

  /** What the stage does now, in the card's description, before its time. */
  protected readonly description = computed(() => {
    const agent = this.agent();
    const p = this.pipeline();
    switch (this.stage()) {
      case 'brief':
        if (this.waiting()) return `${agent} ended its turn without it`;
        return this.going() ? `${agent} is writing it, started` : 'Waits for your message';
      case 'plan':
        if (this.waiting()) return `${agent} ended its turn without ${this.previous() ? 'revising it' : 'it'}`;
        if (!this.going()) return 'Waits for your message';
        return this.previous() ? `${agent} is revising it` : `${agent} is making it from the brief`;
      case 'checks':
        if (!this.roundStarted())
          return `Round ${p.round}${this.ofRounds()} · ${this.testPlanWriting() ? 'waits for the test plan' : 'starting'}`;
        return `Three separate sessions of ${agent}, at the same time · round ${p.round}${this.ofRounds()}`;
      case 'findings': {
        const f = findingsOf(this.findingsStage());
        const stopped = this.stoppedAt();
        return `Round ${f?.round ?? p.round}${this.ofRounds()} · ${count(f?.findings.length ?? 0, 'finding')} left`
          + (stopped ? ` · stopped ${today(this.time, stopped) ? 'at' : 'on'}` : '');
      }
      case 'hand-off': {
        const at = this.work()?.at;
        return `Prepared by ${agent}${at ? ` ${today(this.time, at) ? 'at' : 'on'}` : ''}`;
      }
      default: {
        const s = this.reviewStage();
        if (this.waiting() === 'limit') return `The review stopped at ${agent}’s usage limit`;
        if (!this.waiting()) return s?.outcome === 'queued' ? 'Queued: this account already runs 3 sessions' : `A separate session of ${agent} is checking it`;
        if (this.verdict()) return `Checked by a separate session of ${agent} ${today(this.time, s?.endedAt) ? 'at' : 'on'}`;
        return s?.outcome === 'ended' ? 'The review ended without a verdict' : 'The plan wasn’t reviewed';
      }
    }
  });
  /** When the run stopped after its last round: the findings of that round waiting for the person. */
  private readonly stoppedAt = computed(() => {
    const parts = this.findingsStage()?.parts ?? [];
    return parts.find((x) => x.outcome === 'waiting')?.startedAt ?? null;
  });
  /** The time in the description: when the brief started, the review ended, the run stopped, the work was reported. */
  protected readonly at = computed(() => {
    switch (this.stage()) {
      case 'brief':
        return this.going() && !this.waiting() ? this.run().createdAt : null;
      case 'findings':
        return this.stoppedAt();
      case 'hand-off':
        return this.work()?.at ?? null;
      case 'plan-review':
        return this.waiting() && this.verdict() ? (this.reviewStage()?.endedAt ?? null) : null;
      default:
        return null;
    }
  });
  protected readonly atText = computed(() =>
    this.stage() === 'brief' ? this.time.relative(this.at()) : endedText(this.time, this.at()),
  );
  protected readonly after = computed(() =>
    this.stage() === 'plan-review' && this.waiting() === 'approval' ? ' · waits for your approval'
      : this.stage() === 'hand-off' ? ' · your decision' : '',
  );

  /** "4 steps". */
  protected steps(s: RunStage): string {
    return count(planOf(s)?.steps.length ?? 0, 'step');
  }
}
