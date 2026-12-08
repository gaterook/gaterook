import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { CheckReport, HandOffReport, Run, RunPipeline, RunStage, RunStageId, WorkPolicy } from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { closeLook } from './close-stage';
import { canContinueStage, canStopRun, taskClosed, handedOffLine, mergedHere, mergedHereLine, pullRequestLeftOut, pullRequests } from './task.data';

/** The nine stages of a run, in their order, with what each does as Stages of this run says (DESIGN.md "Agent runs"). */
export const STAGES: readonly { readonly id: RunStageId; readonly label: string; readonly hint: string }[] = [
  {
    id: 'brief',
    label: 'Brief',
    hint: 'Criteria, scope, risk class, questions for you. Off: the risk is unknown, so the reviewed plan waits for you.',
  },
  { id: 'plan', label: 'Plan', hint: 'Steps, threats, rollback' },
  {
    id: 'plan-review',
    label: 'Plan review',
    hint: 'A separate session checks the plan. Off: a medium or high risk no longer waits for you.',
  },
  { id: 'test-plan', label: 'Test plan', hint: 'Written from the criteria, alongside the work' },
  { id: 'implementation', label: 'Implementation', hint: 'The work itself. It can’t be skipped.' },
  { id: 'checks', label: 'Checks', hint: 'Three independent checks, at the same time' },
  { id: 'findings', label: 'Findings', hint: 'Back to the stage that caused them, up to 3 rounds' },
  {
    id: 'hand-off',
    label: 'Hand off',
    hint: 'What was done and how it was checked. Sending it is your decision, so it can’t be skipped.',
  },
  { id: 'close', label: 'Close', hint: 'CI, the test environment, a rule for next time' },
];

/** The stages a run always goes through: the work, and the person's decision to hand it off. */
export const ALWAYS: readonly RunStageId[] = ['implementation', 'hand-off'];

/** A stage that works on another goes off with it: Plan review with Plan, Findings with Checks. */
export const FOLLOWS: Readonly<Partial<Record<RunStageId, RunStageId>>> = { 'plan-review': 'plan', findings: 'checks' };

export const stageLabel = (id: RunStageId): string => STAGES.find((s) => s.id === id)?.label ?? id;

/** A stage the task file has: a finished one that left a result (a report, or that it ended without one). */
export const filed = (s: RunStage): boolean => s.state === 'done' && (!!s.report || s.outcome === 'ended' || hasRoundResult(s));

/** A completed report or a recorded decision to skip checks or findings. */
const hasRoundResult = (s: RunStage): boolean => (s.parts ?? []).some(x =>
  (x.outcome === 'done' && !!x.report) || (x.outcome === 'skipped' && (s.id === 'checks' || s.id === 'findings')));

/**
 * What the task file has: every finished stage with a result, and the earlier rounds of a stage the run is on again,
 * such as the checks and findings of round 1 while the work goes on in round 2.
 */
export const inFile = (s: RunStage): boolean => filed(s) || (s.state !== 'skipped' && hasRoundResult(s));

/** What a stage's round left when it ended without its report: "Ended without a verdict". */
export const endedWithout = (id: RunStageId): string =>
  id === 'plan-review' ? 'Ended without a verdict' : id === 'test-plan' ? 'Ended without a test plan' : 'Ended without a report';

/** `at` is today on the core's clock. */
export const today = (time: TimeService, at: string | null | undefined): boolean => !!at && time.date(at) === 'Today';

/** When a stage ended: "14:07" today, "Sep 25" on another day. */
export const endedText = (time: TimeService, at: string | null | undefined): string =>
  !at ? '' : today(time, at) ? time.clock(at) : time.date(at);

/** When the usage limit that stopped a stage resets: "at 16:00", "on Sep 25", or null when unknown. */
export function backAt(stage: RunStage | null | undefined, time: TimeService | null): string | null {
  const at = stage?.endedAt;
  return at && time ? `${today(time, at) ? 'at' : 'on'} ${endedText(time, at)}` : null;
}

/** A stage stopped by its account's usage limit: "Usage limit, back at 16:00", or without the time when unknown. */
export function limitText(stage: RunStage | undefined, time: TimeService | null): string {
  const back = backAt(stage, time);
  return back ? `Usage limit, back ${back}` : 'Usage limit reached';
}

/** A stage as the Stages card shows it: its marker's tone and icon, what a screen reader hears, and one line. */
export interface StageRow {
  readonly id: RunStageId;
  readonly label: string;
  readonly state: 'done' | 'current' | 'pending' | 'skipped';
  /** `gw-timeline__marker--<tone>`; empty for the neutral marker. */
  readonly tone: '' | 'brand' | 'success' | 'info' | 'warning' | 'danger';
  readonly icon: string | null;
  readonly sr: string;
  readonly meta: string | null;
  readonly changeable: boolean;
  /** A finished stage that left a result: its name opens the task file at it. */
  readonly link: boolean;
  /** When a finished stage ended. */
  readonly at: string | null;
}

type Look = Pick<StageRow, 'tone' | 'icon' | 'sr' | 'meta'>;

const active = (run: Pick<Run, 'state'>): boolean => run.state === 'starting' || run.state === 'working';

/** A stage's own session waits until one of its account's 3 sessions ends. */
const QUEUED: Look = { tone: '', icon: 'clock', sr: ', queued', meta: 'Queued: this account already runs 3 sessions' };

/** What the agent does on the stage it is on, in the page's words. */
function working(stage: RunStageId, agent: string, run: Pick<Run, 'plan' | 'pipeline'>): string {
  switch (stage) {
    case 'brief':
      return `${agent} is writing it`;
    case 'plan':
      return `${agent} is making it`;
    case 'plan-review':
      return 'A separate session is checking it';
    case 'test-plan':
      return run.pipeline?.workPolicy?.workProfile === 'tdd' ? 'Before implementing the feature' : 'Alongside the work';
    case 'implementation': {
      const plan = run.plan;
      return plan?.total ? `Step ${Math.min(plan.done + 1, plan.total)} of ${plan.total}` : `${agent} is working on it`;
    }
    case 'checks':
      return run.pipeline?.workPolicy ? 'Independent reviews in progress' : 'Three checks at the same time';
    case 'findings':
      return `${agent} is fixing what was found`;
    case 'hand-off':
      // The agent's turn on Hand off is the one the person asked to open the pull request or merge the branch.
      return `${agent} is handing off the work`;
    case 'close':
      return 'Waits for the merge';
  }
}

/**
 * A handed-off run's stage before Close (kit task.html): Hand off while the branch went out without a pull request,
 * which waits for the person; else what waits for the merge, or for the pull request to be opened from its compare page.
 */
function handedOffNow(stage: RunStageId, run: Run): Look {
  if (stage === 'hand-off' && run.handoff && pullRequestLeftOut(run.handoff))
    return { tone: 'info', icon: 'git-merge', sr: ', waits for you', meta: handedOffLine(run.handoff) };
  const opened = pullRequests(run.handoff) > 0;
  return { tone: '', icon: 'clock', sr: ', waiting', meta: opened ? 'Waits for the merge' : 'Waits for the pull request to be opened' };
}

const capital = (text: string): string => `${text[0].toUpperCase()}${text.slice(1)}`;

/** "No blockers, 1 note" from the review, or why there is no verdict. */
function verdict(review: RunStage | undefined): string {
  if (review?.summary) return review.summary;
  return review?.outcome === 'ended' ? 'No verdict' : 'Not reviewed';
}

/**
 * Checks between the agent's turns, while their own sessions work: how far the round got, the usage limit or a check
 * without a verdict that stops it, the test plan they wait for, or the moment before their sessions start.
 */
function checksNow(p: RunPipeline, time: TimeService | null): Look {
  const checks = p.stages.find((s) => s.id === 'checks');
  const round = (checks?.parts ?? []).filter((x) => x.round === p.round);
  const going: Look = { tone: 'brand', icon: 'loader-circle', sr: ', in progress', meta: checks?.summary ?? (p.workPolicy ? 'Independent reviews in progress' : 'Three checks at the same time') };
  if (!round.length) {
    if (p.waiting === 'limit')
      return { tone: 'warning', icon: 'gauge', sr: ', waits for the test plan', meta: 'Waits for the test plan · waits for you' };
    const writing = p.stages.find((s) => s.id === 'test-plan')?.state === 'current';
    return { ...going, meta: writing ? 'Waits for the test plan' : p.workPolicy ? 'Preparing verification' : 'Starting the three checks' };
  }
  if (p.waiting === 'limit') {
    const at = round.find((x) => x.outcome === 'limited')?.endedAt;
    const back = at && time ? `Usage limit, back ${today(time, at) ? 'at' : 'on'} ${endedText(time, at)}` : 'Usage limit reached';
    const done = round.filter((x) => x.outcome === 'done').length;
    return { tone: 'warning', icon: 'gauge', sr: ', stopped at the usage limit', meta: `${back} · ${done} of ${p.workPolicy?.reviewers.length ?? 3} in · waits for you` };
  }
  if (p.waiting === 'check')
    return { tone: 'warning', icon: 'triangle-alert', sr: ', a check ended without a verdict', meta: `${checks?.summary ?? 'A check ended without a verdict'} · waits for you` };
  return round.every((x) => x.outcome === 'queued') ? QUEUED : going;
}

/** A finished round of checks that found something: tests that failed, or a review's findings, else null. */
function checksFound(stage: RunStage | undefined): Look | null {
  const parts = stage?.parts ?? [];
  const round = Math.max(0, ...parts.map((x) => x.round));
  const found = parts.filter((x) => x.round === round && (x.report as CheckReport | null)?.verdict === 'findings');
  if (!found.length) return null;
  return found.some((x) => x.part === 'tests')
    ? { tone: 'danger', icon: 'x', sr: ', tests failed', meta: stage?.summary ?? null }
    : { tone: 'warning', icon: 'triangle-alert', sr: ', with findings', meta: stage?.summary ?? null };
}

/** The stage the run is on: why it stands when it waits for the person, else that it is under way. */
function now(stage: RunStageId, run: Run | null, agent: string, p: RunPipeline | null, time: TimeService | null): Look {
  const going: Look = { tone: 'brand', icon: 'loader-circle', sr: ', in progress', meta: null };
  if (!run) return going;
  // Close follows the merge after the hand-off, whatever the agent's session does: what it waits for, the decision it
  // needs, or the agent's turn it asked for on the test environment or for the retrospective.
  if (stage === 'close' && p && run.state !== 'stopped' && run.state !== 'discarded' && run.state !== 'changed') return closeLook(run, p);
  if (run.state === 'handed-off') return handedOffNow(stage, run);
  const between = run.state === 'idle' || run.state === 'ready';
  // A hand-off that stopped part way waits for the person to finish it.
  if (between && stage === 'hand-off' && run.handoff?.partial)
    return { tone: 'warning', icon: 'triangle-alert', sr: ', hand-off incomplete', meta: 'Hand-off incomplete · waits for you' };
  // The agent's turn that opens the pull request is over: GateRook looks for it on the run's branch.
  if (between && stage === 'hand-off' && p?.waiting === 'publish')
    return { tone: '', icon: 'clock', sr: ', waits for the agent’s pull request', meta: `Waits for ${agent}’s pull request` };
  // The checks and the decision after their last round wait between the agent's turns, on sessions of their own.
  if (between && p && stage === 'checks') return checksNow(p, time);
  if (between && p?.waiting === 'rounds') {
    const findings = p.stages.find((s) => s.id === 'findings');
    return { tone: 'warning', icon: 'triangle-alert', sr: ', stopped after its rounds of checks', meta: `${findings?.summary ?? `Stopped after ${p.round} rounds`} · waits for you` };
  }
  // A plan reported before is being revised: after the review's blockers or the person's message.
  const revising = stage === 'plan' && (p?.stages.find((s) => s.id === 'plan')?.rounds ?? 0) > 0;
  const review = p?.stages.find((s) => s.id === 'plan-review');
  // Between turns the stages wait for the person: their approval of the plan, the review stopped at the usage limit,
  // or the brief or the plan not reported.
  if (between && p?.waiting === 'approval')
    return {
      tone: 'warning',
      icon: 'user-check',
      sr: ', waits for your approval',
      meta: `${verdict(review)} · waits for your approval`,
    };
  if (between && p?.waiting === 'limit')
    return { tone: 'warning', icon: 'gauge', sr: ', stopped at the usage limit', meta: `${limitText(review, time)} · waits for you` };
  // A later round of the work fixes what the checks found, or what the person asked for after them: it comes first.
  const again = stage === 'implementation' && (p?.round ?? 1) > 1 ? `Round ${p!.round} · ` : '';
  // The agent's turn the person asked to open the pull request waits for nothing of theirs.
  if (between && p?.waiting && p.waiting !== 'publish') {
    const what = revising ? 'revision not reported' : 'not reported';
    return { tone: 'warning', icon: 'triangle-alert', sr: `, ${what}`, meta: `${again}${capital(what)} · waits for you` };
  }
  // The review's own session works while the agent's turn is over, or waits for a place.
  if (between && stage === 'plan-review') return review?.outcome === 'queued' ? QUEUED : { ...going, meta: working(stage, agent, run) };
  const plan = stage === 'implementation' ? run.plan : null;
  const step = plan?.total ? `step ${Math.min(plan.done + 1, plan.total)} of ${plan.total}` : null;
  // On Implementation the step comes next: "Round 2 · Step 3 of 4 · asked you a question".
  const at = (why: string): string => `${again}${step ? `${capital(step)} · ${why}` : capital(why)}`;
  // The test plan is written by a session of its own: the main session's questions and requests aren't its.
  const own = stage !== 'test-plan';
  if (own && active(run) && (run.waiting === 'permission' || (!run.waiting && run.approvals > 0))) {
    const calls = run.approvals;
    return {
      tone: 'warning',
      icon: 'hourglass',
      sr: ', waits for your approval',
      meta: at(calls > 1 ? `${calls} calls wait for your approval` : 'waits for your approval'),
    };
  }
  if (own && active(run) && run.waiting === 'question')
    return { tone: 'warning', icon: 'message-circle-question', sr: ', waits for your answer', meta: at('asked you a question') };
  switch (run.state) {
    case 'starting':
    case 'working':
      return { ...going, meta: revising ? `${agent} is revising it` : `${again}${working(stage, agent, run)}` };
    case 'idle':
    case 'ready':
      return stage === 'hand-off'
        ? { tone: 'success', icon: 'git-pull-request', sr: ', ready for your review', meta: 'Ready for your review' }
        : { tone: '', icon: 'clock', sr: ', waits for your message', meta: at('waits for your message') };
    case 'stopped':
      return { tone: '', icon: 'circle-stop', sr: ', stopped', meta: step ? `Stopped by you at ${step}` : 'Stopped by you' };
    case 'interrupted':
      return { tone: '', icon: 'circle-stop', sr: ', stopped', meta: 'Stopped when GateRook closed' };
    case 'failed':
      return { tone: 'danger', icon: 'x', sr: ', stopped with an error', meta: `${agent} stopped with an error` };
    case 'discarded':
      return { tone: '', icon: 'circle-stop', sr: ', discarded', meta: 'The run was discarded' };
    default:
      // Changed outside GateRook: the run can't go on from here.
      return { tone: 'danger', icon: 'triangle-alert', sr: ', changed outside GateRook', meta: 'Changed outside GateRook' };
  }
}

/**
 * The test plan, which a session of its own writes next to the work: where that session is while the run goes on, else
 * where the run stands.
 */
function testPlanNow(stage: RunStage | undefined, run: Run | null, agent: string, p: RunPipeline | null, time: TimeService | null): Look {
  if (!run || !(active(run) || run.state === 'idle' || run.state === 'ready')) return now('test-plan', run, agent, p, time);
  switch (stage?.outcome) {
    case 'queued':
      return QUEUED;
    case 'limited':
      return { tone: 'warning', icon: 'gauge', sr: ', stopped at the usage limit', meta: limitText(stage, time) };
    case 'ended':
      return { tone: 'warning', icon: 'triangle-alert', sr: ', ended without a test plan', meta: endedWithout('test-plan') };
    default:
      // With the checks off, the work can reach Hand off before its test plan is in.
      return {
        tone: 'brand', icon: 'loader-circle', sr: ', in progress',
        meta: p?.stage === 'hand-off' ? 'Still being written' : working('test-plan', agent, run),
      };
  }
}

/**
 * What a finished Hand off did: the merge on this computer that finished it, else the run's record of the hand-off,
 * else the stage's report of it; null without any.
 */
function handedOff(stage: RunStage | undefined, run: Run | null, agent: string): string | null {
  const local = mergedHere(stage);
  if (local) return mergedHereLine(local, agent);
  const done = run?.handoff && !run.handoff.partial ? run.handoff : (stage?.report as HandOffReport | null | undefined);
  return done ? handedOffLine(done) : null;
}

/**
 * The nine rows of the Stages card: from where the run is, or before the start from the stages the person turned
 * off. A stage that is off says so; one ahead has an empty marker. `time` says when a usage limit resets.
 */
export function stageRows(
  pipeline: RunPipeline | null,
  off: readonly RunStageId[],
  run: Run | null = null,
  agent = '',
  time: TimeService | null = null,
): readonly StageRow[] {
  return STAGES.map(({ id, label }): StageRow => {
    const stage = pipeline?.stages.find((s) => s.id === id);
    const state = pipeline ? stage?.state ?? 'pending' : off.includes(id) ? 'skipped' : 'pending';
    const changeable = pipeline ? !!stage?.changeable : !ALWAYS.includes(id);
    const base = { id, label, state, changeable, link: false, at: null };
    switch (state) {
      case 'done': {
        if (id === 'plan-review' && stage?.outcome === 'skipped') {
          return {
            ...base, tone: '', icon: 'skip-forward', sr: ', review skipped', meta: 'Skipped by you',
            link: hasRoundResult(stage), at: stage.endedAt ?? null,
          };
        }
        if ((id === 'checks' || id === 'findings') && stage?.outcome === 'skipped') {
          return {
            ...base, tone: 'warning', icon: 'skip-forward', sr: ', skipped by you',
            meta: stage.summary ?? 'Skipped by you', link: filed(stage), at: stage.endedAt ?? null,
          };
        }
        // Hand off from the run's record first: it counts the pull requests of every repository.
        const meta = id === 'hand-off'
          ? handedOff(stage, run, agent) ?? stage?.summary ?? null
          : stage?.summary ?? (stage?.outcome === 'ended' ? endedWithout(id) : null);
        const link = !!stage && filed(stage);
        // Checks that still found something in their last round (Findings off) didn't pass: they say so.
        const found = id === 'checks' ? checksFound(stage) : null;
        return {
          ...base,
          tone: found?.tone ?? 'success',
          icon: found?.icon ?? 'check',
          sr: `, done${found?.sr ?? ''}${link ? ': open its result' : ''}`,
          meta: found?.meta ?? meta,
          link,
          at: stage?.endedAt ?? null,
        };
      }
      case 'skipped':
        return { ...base, tone: '', icon: 'skip-forward', sr: ', skipped', meta: 'Skipped by you' };
      case 'current':
        return {
          ...base,
          ...(id === 'test-plan' ? testPlanNow(stage, run, agent, pipeline, time) : now(id, run, agent, pipeline, time)),
          // Handed off without a pull request: when the branch went out.
          at: id === 'hand-off' && run?.state === 'handed-off' ? (run.handoff?.at ?? stage?.endedAt ?? null) : null,
        };
      default: {
        // Ahead again in a later round, a stage keeps what its earlier rounds left: its name opens them.
        const link = !!stage && inFile(stage);
        return { ...base, tone: '', icon: null, sr: link ? ', not started in this round: open its earlier rounds' : ', not started', meta: null, link };
      }
    }
  });
}

export type PhaseId = 'prepare' | 'work' | 'verify' | 'ship';

/** The four phases the Stages card shows the nine stages in, so nine similar rows never stand in a column. */
export const PHASES: readonly { readonly id: PhaseId; readonly label: string; readonly stages: readonly RunStageId[] }[] = [
  { id: 'prepare', label: 'Prepare', stages: ['brief', 'plan', 'plan-review'] },
  { id: 'work', label: 'Work', stages: ['test-plan', 'implementation'] },
  { id: 'verify', label: 'Verify', stages: ['checks', 'findings'] },
  { id: 'ship', label: 'Ship', stages: ['hand-off', 'close'] },
];

/**
 * A phase as the Stages card shows it. The one the run is on is open: its stages are rows of their own. Every other
 * phase is one row with its stages' names: done once each of them finished or is off, skipped when all are off.
 */
export interface PhaseRow {
  readonly id: PhaseId;
  readonly label: string;
  readonly state: 'done' | 'current' | 'pending' | 'skipped';
  readonly tone: StageRow['tone'];
  readonly icon: string | null;
  readonly sr: string;
  readonly stages: readonly StageRow[];
  /** When a finished phase ended: the end of its last stage. */
  readonly at: string | null;
}

export function phaseRows(rows: readonly StageRow[]): readonly PhaseRow[] {
  return PHASES.map(({ id, label, stages }): PhaseRow => {
    const own = stages.map((stage) => rows.find((r) => r.id === stage)!);
    const base = { id, label, stages: own, at: null };
    const now = own.filter((r) => r.state === 'current');
    if (now.length) {
      // A dot in the tone of the stage that waits for the person, else of the last one under way (the work, not its
      // test plan, which is written beside it).
      const lead = now.find((r) => r.tone === 'warning' || r.tone === 'danger') ?? now[now.length - 1];
      return { ...base, state: 'current', tone: lead.tone, icon: null, sr: lead.sr };
    }
    if (own.every((r) => r.state === 'skipped'))
      return { ...base, state: 'skipped', tone: '', icon: 'skip-forward', sr: ', skipped' };
    if (own.every((r) => r.state === 'done' || r.state === 'skipped')) {
      const ends = own.map((r) => r.at).filter((at): at is string => !!at).sort();
      // A phase is no better than its stages: checks that found something mark Verify too.
      const worst = own.find((r) => r.tone === 'danger') ?? own.find((r) => r.tone === 'warning');
      return worst
        ? { ...base, state: 'done', tone: worst.tone, icon: worst.icon, sr: worst.icon === 'skip-forward' ? ', verification skipped'
            : worst.id === 'checks' ? ', done: the checks found something' : ', done', at: ends.at(-1) ?? null }
        : { ...base, state: 'done', tone: 'success', icon: 'check', sr: ', done', at: ends.at(-1) ?? null };
    }
    return { ...base, state: 'pending', tone: '', icon: null, sr: ', not started' };
  });
}

/** The card's count: "All 9 are on" before the start, then "Medium risk · 4 of 8 done · 1 skipped". */
export function stagesCount(pipeline: RunPipeline | null, off: readonly RunStageId[]): string {
  if (!pipeline) {
    const on = STAGES.length - off.length;
    return off.length ? `${on} of ${STAGES.length} are on` : `All ${STAGES.length} are on`;
  }
  const risk = pipeline.risk ? `${pipeline.risk[0].toUpperCase()}${pipeline.risk.slice(1)} risk · ` : '';
  const skipped = pipeline.skipped ? ` · ${pipeline.skipped} skipped` : '';
  return `${risk}${pipeline.done} of ${pipeline.total} done${skipped}`;
}

/** "Plan review skipped", "Checks and Findings skipped", "3 stages skipped", or empty when none is. */
export function skippedLine(pipeline: Pick<RunPipeline, 'stages'>): string {
  const names = pipeline.stages.filter((s) => s.state === 'skipped').map((s) => stageLabel(s.id));
  if (!names.length) return '';
  return names.length > 2 ? `${names.length} stages skipped` : `${names.join(' and ')} skipped`;
}

/** "Plan", "Plan and Plan review", "Plan, Plan review and Checks". */
const listed = (names: readonly string[]): string =>
  names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join('');

/**
 * What Save says: the stages that are off among those that could still change (on a run, a stage that has started
 * stays as it was and isn't news), or that every stage, or every one still ahead, is on.
 */
export function stagesSaved(off: readonly RunStageId[], pipeline: RunPipeline | null): string {
  const ahead = pipeline ? off.filter((id) => pipeline.stages.find((s) => s.id === id)?.changeable) : off;
  if (ahead.length)
    return `${listed(ahead.map(stageLabel))} ${ahead.length === 1 ? 'is' : 'are'} off for this run.`;
  return off.length ? 'Every stage still ahead is on.' : 'All stages are on for this run.';
}

/** A box of Stages of this run: on unless off, fixed where the stage can't change or follows one that is off. */
export interface StageBox {
  readonly id: RunStageId;
  readonly label: string;
  readonly hint: string;
  readonly on: boolean;
  readonly fixed: boolean;
}

export function stageBoxes(rows: readonly StageRow[], checked: ReadonlySet<RunStageId>): readonly StageBox[] {
  return rows.map((row) => {
    const lead = FOLLOWS[row.id];
    const leadOff = !!lead && !checked.has(lead);
    const hint = STAGES.find((s) => s.id === row.id)!.hint;
    const started = !row.changeable && !ALWAYS.includes(row.id);
    return {
      id: row.id,
      label: row.label,
      hint: started ? `${hint}. It has started, so it stays as it is.` : leadOff ? `${hint}. Off with ${stageLabel(lead)}.` : hint,
      on: checked.has(row.id) && !leadOff,
      fixed: !row.changeable || leadOff,
    };
  });
}

/**
 * The Stages card (kit task.html): a timeline of the four phases that hold the nine stages, the one the run is on
 * open with a marker for each of its stages' state, the risk class and the count, and Change, which opens Stages of
 * this run, a checkbox for each stage. Before the start it shows the stages the run will go through; the page saves a
 * change (with the start, or on the run).
 */
@Component({
  selector: 'section[gwRunStages]',
  imports: [GwIcon, GwDialog, GwDialogClose],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-card', '[attr.aria-labelledby]': 'id() + "-t"' },
  templateUrl: './run-stages.html',
})
export class GwRunStages {
  /** Where the run is; null before the start, when `off` says which stages the person turned off. */
  readonly pipeline = input<RunPipeline | null>(null);
  readonly policy = input<WorkPolicy | null>(null);
  readonly off = input<readonly RunStageId[]>([]);
  readonly run = input<Run | null>(null);
  readonly agent = input('');
  /** The ids' prefix, unique on the page. */
  readonly id = input('tk-stages');
  /** A change is being saved: Change waits. */
  readonly saving = input(false);
  /** A run action is already in flight. */
  readonly busy = input(false);
  readonly showControls = input(true);
  readonly stopRequested = output<HTMLElement>();
  readonly continueRequested = output<void>();
  /** Every stage the person wants off, after Save in Stages of this run. */
  readonly changed = output<readonly RunStageId[]>();
  /** A finished stage's name: the page opens the task file at it. */
  readonly openFile = output<{ readonly stage: RunStageId; readonly opener: HTMLElement }>();

  protected readonly time = inject(TimeService);
  protected readonly ended = (at: string | null): string => endedText(this.time, at);

  private readonly dialog = viewChild.required<GwDialog>('dlg');

  protected readonly rows = computed(() => stageRows(this.pipeline(), this.off(), this.run(), this.agent(), this.time));
  protected readonly phases = computed(() => phaseRows(this.rows()));
  protected readonly count = computed(() => stagesCount(this.pipeline(), this.off()));
  /**
   * Change only while a stage can still change, and never on a run that is over or not to be acted on. A handed-off
   * run still can until Close starts: the hand-off that left the pull request out waits on Hand off.
   */
  readonly changeable = computed(() => {
    const r = this.run();
    if (r && (r.state === 'discarded' || r.state === 'changed')) return false;
    return this.boxes().some(box => !box.fixed);
  });
  protected readonly runControl = computed(() => {
    const r = this.run();
    if (!r || taskClosed(r)) return null;
    if (canStopRun(r)) return 'stop';
    return canContinueStage(r) ? 'continue' : null;
  });
  protected controlRun(opener: HTMLElement): void {
    if (this.busy() || this.saving()) return;
    if (this.runControl() === 'stop') this.stopRequested.emit(opener);
    else if (this.runControl() === 'continue') this.continueRequested.emit();
  }
  protected readonly label = computed(() => {
    const r = this.run();
    return r ? `Stages of the run on ${r.key}` : 'Stages the run goes through, in order';
  });

  /** The dialog's boxes that are checked. */
  protected readonly checked = signal<ReadonlySet<RunStageId>>(new Set());
  protected readonly boxes = computed(() => {
    const policy = this.pipeline()?.workPolicy ?? this.policy();
    return stageBoxes(this.rows(), this.checked()).map(box => {
      if (!policy) return box;
      if (policy.requiredStages.includes(box.id)) return {...box, fixed: true, hint: 'Required by this work profile.'};
      if (!policy.stages.includes(box.id) && !(policy.workProfile === 'tdd' && box.id === 'close'))
        return {...box, fixed: true, hint: 'Outside this work profile.'};
      return box;
    });
  });

  private readonly reviewed = signal<RunPipeline | null>(null);
  protected readonly policyChanged = computed(() => {
    const prior = this.reviewed(), current = this.pipeline();
    return !!prior?.workPolicy && (prior.workPolicy.revision !== current?.workPolicy?.revision
      || prior.stage !== current?.stage || prior.round !== current?.round);
  });

  open(opener: HTMLElement): void {
    if (this.saving() || this.busy()) return;
    this.reviewed.set(this.pipeline());
    this.checked.set(new Set(this.rows().filter((r) => r.state !== 'skipped').map((r) => r.id)));
    this.dialog().open(opener);
  }

  protected toggle(id: RunStageId, on: boolean): void {
    this.checked.update((now) => {
      const next = new Set(now);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  protected save(e: Event): void {
    e.preventDefault();
    if (this.policyChanged()) return;
    const off = this.boxes().filter((b) => !b.on).map((b) => b.id);
    const before = this.rows().filter((r) => r.state === 'skipped').map((r) => r.id);
    this.dialog().close('saved');
    if (off.length !== before.length || off.some((id) => !before.includes(id))) this.changed.emit(off);
  }
}
