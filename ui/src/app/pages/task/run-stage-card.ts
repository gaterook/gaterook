import { reviewerLabel } from './work-profile';
import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, TemplateRef, computed, inject, input, output, signal, viewChild } from '@angular/core';
import {
  CheckReport, CloseMergeReport, CloseProblem, CloseRetroReport, FindingSource, HandOffDone, HandOffReport, Run, RunPipeline, RunStage,
  RunStageId, RunStagePart, RunStageWait, TestPlanReport,
} from '../../core/api/development.api';
import { ApprovalItem } from '../../core/api/approvals.api';
import { TimeService } from '../../core/time/time.service';
import { GwApprovalRequestCompact } from '../../kit/elements/approval-request/approval-request-compact';
import { GwIcon } from '../../kit/icons';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import {
  closeHeading, closeMerge, closePart, closeRows, environmentCases, mergedSentence, withStop,
} from './close-stage';
import { backAt, endedText, stageLabel, today } from './run-stages';
import { CHECKS, FOUND_BY, GwStageReport, checkCell, count, findingsOf, planOf, reviewOf, workOf } from './stage-report';
import {
  CloseWait, OwnChecks, PlanStep, closeWait, handOffSteps, mergedHere, mergedHereLine, mergedHereSteps,
  modeLabel, movedStatus, pullNumber, pullRequestLeftOut, pullRequests, stageWait,
} from './task.data';

const capital = (text: string): string => `${text[0].toUpperCase()}${text.slice(1)}`;

/** The person's choice to implement the stored plan, before its review or revision finishes. */
function reviewToSkip(run: Run) {
  const p = run.pipeline;
  if (!p || (run.state !== 'working' && run.state !== 'idle')) return null;
  const stage = p.stages.find(s => s.id === 'plan');
  const reviewStage = p.stages.find(s => s.id === 'plan-review');
  if (stage?.state === 'skipped' || reviewStage?.state === 'skipped') return null;
  const review = reviewOf(reviewStage);
  const revision = p.stage === 'plan' && (p.waiting === null || p.waiting === 'plan') && review?.verdict === 'blockers';
  if (!revision && !(p.stage === 'plan-review' && (p.waiting === null || p.waiting === 'limit'))) return null;
  if (revision && stage?.endedAt && reviewStage?.endedAt && Date.parse(reviewStage.endedAt) < Date.parse(stage.endedAt)) return null;
  const plan = planOf(stage);
  const round = stage?.rounds ?? 0;
  const complete = stage && plan?.steps?.length && plan.now && plan.threats && plan.rollback && round > 0;
  return {
    runId: run.id, planRound: round, stage: complete ? stage : null, revision,
    mode: modeLabel(p.workMode ?? run.mode), blockers: revision ? review?.blockers ?? [] : [],
  };
}

/**
 * What answers an alert: the approval, a report asked for, another try, a decision after the rounds, the hand-off; on
 * Close the merge the person marks, Send back to Implementation or Close anyway after a failure, the check on the test
 * environment, the retrospective again or the close without it, and the rule added or skipped.
 */
export type AskAnswer =
  | 'approve' | 'ask' | 'retry' | 'send-back' | 'allow-round' | 'hand-off'
  | 'mark-merged' | 'close-back' | 'close-anyway' | 'check-environment' | 'retry-retro' | 'close-without-rule'
  | 'add-rule' | 'skip-rule' | 'open-rules';

/** A page of the hand-off the desktop opens: a repository's pull request, or its compare page to open one. */
export interface HandOffLink {
  readonly folderId: string;
  readonly kind: 'pull-request' | 'compare';
  readonly label: string;
}

/**
 * What is asked of the person (kit task.html, DESIGN.md "Agent runs"): one alert while it is their turn on the run's
 * stages, with one sentence on what the run waits for and the one action that answers it. A message answers too.
 */
export interface StageAsk {
  /** What the run waits for: a stage's wait, a test plan whose session stopped, or the hand-off. */
  readonly wait: RunStageWait | 'test-plan' | 'hand-off';
  /**
   * Warning when the run can't go on, success for work ready to review, info for a step that can wait, brand for a
   * suggestion: the rule the retrospective suggests.
   */
  readonly tone: 'warning' | 'success' | 'info' | 'brand';
  /** Stopped by the account's usage limit: another account can take the run over. */
  readonly limited: boolean;
  readonly icon: string;
  readonly title: string;
  readonly body: string;
  /** The alert's action: Approve plan, Ask for the brief, Try again, Send back to Plan, Hand off. */
  readonly action: string;
  readonly actionIcon: string;
  readonly answer: AskAnswer;
  /**
   * The action is the page's primary one, and Send is then a default button. A step that can wait, such as the pull
   * request a hand-off left out, leaves the primary action to Send.
   */
  readonly primary: boolean;
  /**
   * A second answer beside the primary one: Allow one more round, Close anyway, Skip. One that sets the step aside has
   * no icon.
   */
  readonly other: { readonly label: string; readonly icon: string | null; readonly answer: AskAnswer } | null;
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
const inText = (done: number, total: number): string =>
  total === 1 ? (done ? 'The review is in' : 'The review is pending')
  : done === 0 ? `None of the ${total} checks is in` : `${done} of ${total} checks ${done === 1 ? 'is' : 'are'} in`;

/**
 * The alert for a run whose stages wait for the person between turns, else null. `time` says when a limit resets;
 * `project` is the project's name as the issue gives it, else the alert names the project by its key.
 */
export function stageAsk(
  run: Run | null, agent: string, time: TimeService | null = null, project: string | null = null,
): StageAsk | null {
  const p = run?.pipeline;
  if (!run || !p) return null;
  const wait = stageWait(run);
  if (!wait) {
    if (p.stage !== 'hand-off') return null;
    // Handed off with the pull request left out, the run stays on Hand off until one is open.
    if (run.state === 'handed-off') return pullRequestLeftOut(run.handoff) ? leftOutAsk(run, p, time) : null;
    if (!between(run)) return null;
    // The agent's turn that opens the pull request is over: GateRook looks for it on the run's branch.
    return p.waiting === 'publish' ? agentPullAsk(run, p, agent) : handOffAsk(run, p);
  }
  if (wait === 'profile' || wait === 'verification' || wait === 'permissions' || wait === 'red') return null;
  if (wait === 'test-plan') {
    return {wait, limited: false, other: null, subject: 'the test plan', primary: true, tone: 'warning',
      icon: 'hourglass', title: 'The executable test plan is pending', body: 'Implementation begins after the test plan is ready.',
      action: 'Retry test plan', actionIcon: 'rotate-cw', answer: 'retry', caption: ''};
  }
  if (closeWait(wait)) return closeAsk(run, p, wait, agent, project);
  const find = (id: RunStageId): RunStage | undefined => p.stages.find((s) => s.id === id);
  const plain = { tone: 'warning', limited: false, other: null, subject: '', primary: true } as const;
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
      body: `${back ? `Usage resets ${back}. ` : ''}${inText(done, p.workPolicy?.reviewers.length ?? 3)}: ${checkNames(stopped)} can’t run until then.`,
      action: 'Try again', actionIcon: 'rotate-cw', answer: 'retry', subject: checkSubject(stopped),
      caption: 'or write what to change below',
    };
  }
  if (wait === 'limit') {
    const back = backAt(review, time);
    return {
      ...plain, wait, limited: true, icon: 'gauge',
      title: `The plan review stopped at ${agent}’s usage limit`,
      body: `${back ? `Usage resets ${back}. ` : ''}Try the review again or use the saved plan to start work.`,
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
      body: `${inText(done, p.workPolicy?.reviewers.length ?? 3)}, so the round can’t end. Try ${ended.length > 1 || subject === 'the tests' ? 'them' : 'it'} again.`,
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
      body = `The review sent the plan back with ${blockers}. Ask for a revision or use the saved plan to start work.`;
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
    // With the brief off nobody judged the risk, so the plan waits as a medium or high one does.
    const risk = p.risk
      ? `${capital(p.risk)} risk, so nothing changes in a file until you approve.`
      : 'The brief is off, so the risk is unknown and nothing changes in a file until you approve.';
    body = `${risk} The review found no blockers${notes ? ` and left ${count(notes, 'note')}` : ''}.`;
  } else if (review?.outcome === 'ended') {
    body = `The review ended without a verdict. ${hold}`;
  } else if (review?.outcome === 'done') {
    // The list says the review ended; what it found comes with the run's own read.
    body = `Loading the plan and its review. ${hold}`;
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

/** Findings carried into hand-off, including GateRook's own finding if the files changed during verification. */
function handOffFindings(p: RunPipeline): readonly string[] {
  const stage = p.stages.find(s => s.id === 'findings');
  const report = findingsOf(stage);
  if (stage?.outcome === 'skipped' && report?.round === p.round) {
    return report.findings.map(f => f.from ? `${FOUND_BY[f.from]}: ${f.finding}` : f.finding);
  }
  if (stage?.state !== 'skipped') return [];
  return roundChecks(p).flatMap(part => ((part.report as CheckReport | null)?.findings ?? [])
    .map(f => `${FOUND_BY[(f.from ?? part.part) as FindingSource]}: ${f.finding}`));
}

/** The current round's verdicts and remaining findings at hand-off. */
function checkedText(p: RunPipeline): { readonly tone: 'success' | 'warning' | 'neutral'; readonly text: string } {
  const checks = p.stages.find((s) => s.id === 'checks');
  if (!checks || checks.state === 'skipped') return { tone: 'neutral', text: 'Checks is off for this run, so nobody checked the work' };
  const parts = roundChecks(p);
  const n = handOffFindings(p).length;
  const open = `${count(n, 'finding')} ${n === 1 ? 'is' : 'are'} still open`;
  if (checks.outcome === 'skipped') {
    const skipped = parts.filter(x => x.outcome === 'skipped').length;
    const text = skipped ? `You skipped ${count(skipped, 'check')}` : 'You skipped the remaining checks';
    return { tone: 'warning', text: n ? `${text}. ${capital(open)}` : text };
  }
  if (n) {
    if (p.stages.find(s => s.id === 'findings')?.outcome === 'skipped') return { tone: 'warning', text: capital(open) };
    return { tone: 'warning', text: `Findings is off for this run, so ${count(n, 'finding')} from the checks ${n === 1 ? 'is' : 'are'} still open` };
  }
  const reviewers = p.workPolicy ? CHECKS.filter(c => p.workPolicy!.reviewers.includes(c.part)) : CHECKS;
  if (!reviewers.every(c => parts.some(x => x.part === c.part && (x.report as CheckReport | null)?.verdict === 'passed'))) {
    return { tone: 'neutral', text: 'Full check results are unavailable' };
  }
  if (p.workPolicy) return {tone: 'neutral', text: reviewers.length ? `${count(reviewers.length, 'independent review')} complete` : 'Verification results are recorded in Verification'};
  if (parts.some(x => (x.report as CheckReport | null)?.read)) return {tone: 'neutral', text: 'Reviews complete. The test reviewer inspected the tests by reading'};
  return { tone: 'success', text: `All 3 checks passed${p.round > 1 ? ` in round ${p.round}` : ''}` };
}

/**
 * What a hand-off now adds to an earlier one, whose work came back with the person's message: the changes go to the
 * pull request it opened, or to the branch it pushed. Null for a first hand-off, when nothing has left this computer.
 */
function handedBefore(done: HandOffDone | null | undefined): string | null {
  if (!done || done.partial) return null;
  const pulls = pullRequests(done);
  if (pulls > 1) return `Handing off again adds the changes to its ${pulls} pull requests`;
  const n = pullNumber(done.pullRequestUrl);
  if (done.pullRequestUrl) return `Handing off again adds the changes to ${n ? `pull request #${n}` : 'the pull request'}`;
  return `Handing off again pushes the changes to ${done.branch}`;
}

/**
 * The hand-off's alert: the work is ready for the person's review, and Hand off is the one action (kit task.html). What
 * the checks found and nobody fixed (Findings off) keeps it a warning.
 */
function handOffAsk(run: Run, p: RunPipeline): StageAsk {
  const partial = !!run.handoff?.partial;
  const checked = checkedText(p);
  const warning = partial || checked.tone === 'warning';
  return {
    wait: 'hand-off',
    tone: warning ? 'warning' : 'success',
    limited: false,
    icon: warning ? 'triangle-alert' : 'circle-check',
    title: partial ? 'Hand-off incomplete'
      : p.workPolicy ? (warning ? 'Hand off with exceptions' : 'Ready to hand off')
      : handOffFindings(p).length ? 'Ready for review, with open findings' : 'Ready for review',
    body: partial
      ? 'Part of the hand-off is done already. Review what is left and finish it.'
      : `${checked.text}. ${handedBefore(run.handoff) ?? 'Nothing has left this computer'}.`,
    action: partial ? 'Finish the hand-off' : `Hand off ${run.key}`,
    actionIcon: 'git-pull-request',
    answer: 'hand-off',
    primary: true,
    other: null,
    subject: '',
    caption: 'or write what to change below',
  };
}

/**
 * What Hand off can't do itself while it waits for a pull request: GateRook has no way to read one on the branch's
 * host, or its reads keep failing (the GitHub CLI signed out, say), and the person marks the merge. `null`: it reads.
 */
function unreadableHandOff(p: RunPipeline): { readonly why: string | null; readonly after: string } | null {
  const report = p.stages.find((s) => s.id === 'hand-off')?.report as HandOffReport | null | undefined;
  if (!report?.unreadable) return null;
  const close = p.stages.find((s) => s.id === 'close')?.state !== 'skipped';
  return { why: report.problem ? withStop(report.problem) : null, after: close ? 'Close starts' : 'the hand-off is done' };
}

const MARK_MERGED = { label: 'Mark as merged', icon: 'check', answer: 'mark-merged' } as const;

/**
 * A hand-off that pushed the branch and left the pull request out (kit task.html): nothing is open yet, and the one
 * action opens the ways that are left, GateRook's pull request or the agent's. It can wait, so Send stays primary.
 */
function leftOutAsk(run: Run, p: RunPipeline, time: TimeService | null): StageAsk {
  const at = run.handoff?.at;
  const when = at && time ? ` ${today(time, at) ? 'at' : 'on'} ${endedText(time, at)}` : '';
  const close = p.stages.find((s) => s.id === 'close')?.state !== 'skipped';
  const unreadable = unreadableHandOff(p);
  return {
    wait: 'hand-off',
    tone: 'info',
    limited: false,
    icon: 'git-merge',
    title: 'No pull request is open yet',
    body: `GateRook pushed the branch${when}. ` + (!unreadable
      ? `${close ? 'Close starts' : 'The hand-off is done'} once the work is merged or a pull request is open.`
      : unreadable.why ? `${unreadable.why} Mark the work merged once it is, and ${unreadable.after}.`
        : `It can’t read pull requests there: mark the work merged once it is, and ${unreadable.after}.`),
    action: 'Merge or open a pull request',
    actionIcon: 'git-merge',
    answer: 'hand-off',
    primary: false,
    other: unreadable ? MARK_MERGED : null,
    subject: '',
    caption: '',
  };
}

/**
 * The agent was asked to open the pull request and its turn is over: GateRook looks for it on the run's branch, and
 * Close starts once it is open. The person can still hand the work off, so Send stays primary; when GateRook can't
 * read the pull request, they mark the work merged instead.
 */
function agentPullAsk(run: Run, p: RunPipeline, agent: string): StageAsk {
  const unreadable = unreadableHandOff(p);
  return {
    wait: 'hand-off',
    tone: 'info',
    limited: false,
    icon: 'git-pull-request',
    title: `Waits for ${agent}’s pull request`,
    body: !unreadable ? `GateRook looks for it on ${run.branch}, and Close starts once it is open.`
      : `${unreadable.why ?? 'GateRook can’t read pull requests there.'} Mark the work merged once it is, and ${unreadable.after}.`,
    action: `Hand off ${run.key}`,
    actionIcon: 'git-pull-request',
    answer: 'hand-off',
    primary: false,
    other: unreadable ? MARK_MERGED : null,
    subject: '',
    caption: `or write to ${agent} below`,
  };
}

/**
 * Close's alert (kit task.html): the decision it waits for, with the action that answers it in one click. A merge to
 * mark can wait for the person's merge; a failure goes back to Implementation or closes as it is; the merged work
 * starts its check on the test environment; a retrospective that didn't finish runs again or the task closes without
 * it; the rule it suggests is added to the project's rules or skipped, with no message box. A project that has the
 * rule already closes the task in one click; one with as many rules as it keeps opens its settings to remove one.
 */
function closeAsk(run: Run, p: RunPipeline, wait: CloseWait, agent: string, projectName: string | null): StageAsk {
  const merge = closeMerge(p);
  const base = { wait, limited: false, other: null, subject: '', caption: '', primary: true } as const;
  switch (wait) {
    case 'merge':
      return {
        ...base, tone: 'info', icon: 'git-merge', primary: false,
        title: 'GateRook can’t read the pull request',
        body: `${merge?.problem ? `${withStop(merge.problem)} ` : ''}Mark the work merged once it is, and Close goes on.`,
        action: 'Mark as merged', actionIcon: 'check', answer: 'mark-merged',
      };
    case 'failed': {
      // Cases that failed on the test environment, else the pull request's failure: what the agent gets to fix.
      const environment = closePart(p, 'environment');
      const onEnvironment = environment?.outcome === 'done' && !!environment.summary;
      const what = (onEnvironment && environment.summary) || merge?.failure || 'Close failed';
      const checks = p.stages.find((s) => s.id === 'checks')?.state !== 'skipped';
      return {
        ...base, tone: 'warning', icon: 'triangle-alert',
        title: what.replace(/\.$/, ''),
        body: `Back on Implementation, ${agent} gets what failed and fixes it${checks ? (p.workPolicy ? ', and the affected checks run again' : ', and all three checks run again') : ''}.`
          + (onEnvironment ? '' : byItself(merge)),
        action: 'Send back to Implementation', actionIcon: 'undo-2', answer: 'close-back',
        other: { label: 'Close anyway', icon: null, answer: 'close-anyway' },
      };
    }
    case 'environment': {
      const part = closePart(p, 'environment');
      if (part && part.outcome !== 'working') {
        const problem = (part.report as CloseProblem | null | undefined)?.problem;
        return {
          ...base, tone: 'warning', icon: 'triangle-alert',
          title: 'The check on the test environment didn’t finish',
          body: problem ? withStop(problem) : `${agent} ended its turn without the report.`,
          action: 'Check again', actionIcon: 'rotate-cw', answer: 'check-environment',
        };
      }
      const n = environmentCases(p) ?? 0;
      const cases = n
        ? `${capital(count(n, 'case'))} of the test plan ${n === 1 ? 'needs' : 'need'} the test environment: ${agent} runs ${n === 1 ? 'it' : 'them'}`
        : `${agent} checks it on the test environment`;
      return {
        ...base, tone: 'info', icon: 'flask-conical',
        title: 'Ready for the test environment',
        body: `${mergedSentence(merge)}. ${cases} through the run’s endpoints, and a call that changes a service waits for your approval.`,
        action: 'Check on the test environment', actionIcon: 'flask-conical', answer: 'check-environment',
      };
    }
    case 'retro': {
      const problem = (closePart(p, 'retro')?.report as CloseProblem | null | undefined)?.problem;
      return {
        ...base, tone: 'warning', icon: 'triangle-alert',
        title: 'The retrospective didn’t finish',
        body: problem ? withStop(problem) : `${agent} ended its turn without it.`,
        action: 'Try again', actionIcon: 'rotate-cw', answer: 'retry-retro',
        other: { label: 'Close without a rule', icon: null, answer: 'close-without-rule' },
      };
    }
    default: {
      const r = closePart(p, 'retro')?.report as CloseRetroReport | null | undefined;
      const rule = `“${withStop(r?.rule ?? '')}”`;
      const why = r?.why ? ` From this task: ${withStop(r.why)}` : '';
      const room = run.projectRules;
      // The project by its name, as the kit says it ("Orders gives it…"), else by its key.
      const project = projectName || run.scope || 'The project';
      // The same words are among the project's rules: adding them adds nothing, so the one answer closes the task.
      if (room?.has)
        return {
          ...base, tone: 'brand', icon: 'lightbulb',
          title: 'The project has this rule already',
          body: `${rule} ${project} gives it to every new run, so there is nothing to add.`,
          action: 'Close task', actionIcon: 'check', answer: 'add-rule',
        };
      // As many rules as a project keeps: one goes in Ticket systems first, and Skip still closes the task.
      if (room && room.count >= room.max)
        return {
          ...base, tone: 'brand', icon: 'lightbulb',
          title: '1 rule suggested for the project',
          body: `${rule}${why} ${project} has ${room.max} rules for agents, as many as a project keeps. Remove one in Ticket systems to add this one.`,
          action: 'Open Ticket systems', actionIcon: 'plug-zap', answer: 'open-rules',
          other: { label: 'Skip', icon: null, answer: 'skip-rule' },
        };
      return {
        ...base, tone: 'brand', icon: 'lightbulb',
        title: '1 rule suggested for the project',
        body: `${rule}${why}`,
        action: 'Add to project rules', actionIcon: 'plus', answer: 'add-rule',
        other: { label: 'Skip', icon: null, answer: 'skip-rule' },
      };
    }
  }
}

/**
 * What a pull request's failure needs to clear on its own, as Close reads on while it waits for the decision: the
 * pull request reopened, or CI that passes when it runs again. Empty for any other failure.
 */
function byItself(merge: CloseMergeReport | null): string {
  const pulls = merge?.pulls ?? [];
  // The title names the pull request that was closed.
  if (pulls.some((x) => x.state === 'closed')) return ' Reopen the pull request, and Close goes on by itself.';
  if (pulls.some((x) => x.ci === 'failed' || x.mainCi === 'failed')) return ' If CI passes when it runs again, Close goes on by itself.';
  return '';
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
    primary: true,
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
 * The card of the stage the run is on (kit task.html): named as the stage, with what it has, after the rows of the
 * run's calls that wait in Approvals, whatever the stage. Brief and Plan say what shows there once the agent reports
 * it; Plan, when sent back, the review's blockers and the plan before them; Plan review the critic's verdict and the
 * plan it checked; Implementation the agent's steps with a progress bar, the changes so far and its own checks, as
 * GateRook saw them run; Checks the three checks of the round; Findings, after the last round, what is still open and
 * in which rounds it failed; Hand off the package to read before the person's decision, and after it what GateRook did
 * when the pull request was left out (or when Close is off); Close what it waits for or the decision it needs, with the
 * pull request's link, and part by part what it read and did: the pull request and CI, the test environment, the
 * retrospective, and what stays or closes it.
 */
@Component({
  selector: 'section[gwRunStageCard]',
  imports: [NgTemplateOutlet, GwIcon, GwStageReport, GwApprovalRequestCompact, GwDialog, GwDialogClose],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-card', 'aria-labelledby': 'tk-stage-t' },
  template: `
    <header class="gw-card__header">
      <div class="gw-card__heading">
        <h2 class="gw-card__title" id="tk-stage-t" tabindex="-1">{{ title() }}</h2>
        <p class="gw-card__description">{{ description() }}@if (at(); as t) { <time [attr.datetime]="time.iso(t)" [attr.title]="time.absolute(t)">{{ atText() }}</time>}{{ after() }}</p>
      </div>
      @if ((stage() === 'close' || handedOff()) && links().length === 1) {
        @let l = links()[0];
        <div class="gw-card__actions">
          <button class="gw-btn gw-btn--sm" type="button" (click)="openLink.emit(l)"><svg lucideIcon="git-pull-request" class="gw-icon gw-icon--sm"></svg> {{ l.label }}<span class="gw-sr-only"> (opens in your browser)</span></button>
        </div>
      }
    </header>
    <div class="gw-card__body gw-stack">
      @if (calls().length) {
        <!-- The run's calls of its services that wait in Approvals, each with Review there; the page's alert says how
             many wait. -->
        <ul class="gw-stack gw-stack--sm" role="list" [attr.aria-label]="'Requests of this run in Approvals, ' + calls().length">
          @for (c of calls(); track c.id) {
            <li><article gwApprovalRequestCompact hideFrom [item]="c" [review]="['/approvals', c.id]"></article></li>
          }
        </ul>
      }
      @if (shownVerdict(); as r) {
        <!-- The review's verdict: one blocker or note reads in the badge's line, several are a numbered list. -->
        <div class="gw-stack gw-stack--sm">
          <p class="gw-text-small" id="tk-stage-verdict">
            @if (r.verdict === 'blockers') {
              <span class="gw-badge gw-badge--sm gw-badge--warning"><svg lucideIcon="triangle-alert" class="gw-icon gw-badge__icon"></svg>{{ blockers() }}</span>
            } @else {
              <span class="gw-badge gw-badge--sm gw-badge--success"><svg lucideIcon="check" class="gw-icon gw-badge__icon"></svg>No blockers</span>
              @if (found().length) { {{ notes() }}:}
            }
            @if (found().length === 1) { {{ found()[0] }}}
          </p>
          @if (found().length > 1) {
            <ol class="gw-stack gw-stack--sm" [attr.aria-label]="r.verdict === 'blockers' ? 'Blockers the review found' : 'Notes of the review'">
              @for (x of found(); track $index) {
                <li class="gw-text-small"><span class="gw-fg-muted gw-tabular">{{ $index + 1 }}.</span> {{ x }}</li>
              }
            </ol>
          }
        </div>
      }
      @if (override(); as o) {
        <div class="gw-btn-group">
          <button class="gw-btn gw-btn--sm" type="button" aria-haspopup="dialog" aria-controls="tk-skip-review"
            [attr.aria-disabled]="actionBusy() || !o.stage || !planDetailsCurrent() ? 'true' : null" (click)="openOverride($any($event.currentTarget))">
            <svg lucideIcon="skip-forward" class="gw-icon gw-icon--sm"></svg> Skip review and start work
          </button>
          @if (!o.stage || !planDetailsCurrent()) {
            <span class="gw-text-caption gw-fg-muted">The saved plan is required.</span>
            <button class="gw-btn gw-btn--link gw-btn--sm" type="button" (click)="reloadPlan.emit()">Reload plan</button>
          }
        </div>
      }
      @switch (stage()) {
        @case ('brief') {
          <p class="gw-text-small gw-fg-muted">The brief shows here when it is done: what is asked, the acceptance criteria, what is out of scope, the risk class and its questions for you. No file changes before the plan is through.</p>
        }
        @case ('plan') {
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
          @if (planStage(); as s) {
            <section class="gw-stack gw-stack--sm" aria-labelledby="tk-stage-plan-t">
              <h3 class="gw-text-h3" id="tk-stage-plan-t">The plan · {{ steps(s) }}</h3>
              <gw-stage-report [stage]="s" />
            </section>
          }
        }
        @case ('implementation') {
          @if (planned(); as pl) {
            <div class="gw-stack gw-stack--sm">
              <p class="gw-text-small" id="tk-stage-steps-n">{{ stepsDone() }}</p>
              <div class="gw-progress gw-progress--sm" [class.gw-progress--success]="pl.done === pl.steps.length" role="progressbar" aria-labelledby="tk-stage-steps-n" aria-valuemin="0" [attr.aria-valuemax]="pl.steps.length" [attr.aria-valuenow]="pl.done" [style.--gw-progress]="pl.done / pl.steps.length"><div class="gw-progress__bar"></div></div>
              <ol class="gw-stack gw-stack--sm" [attr.aria-label]="'Steps of ' + agent() + '’s plan'">
                @for (st of pl.steps; track $index) {
                  @if (st.status === 'done') {
                    <li class="gw-text-small"><svg lucideIcon="circle-check" class="gw-icon gw-icon--sm gw-fg-success"></svg> {{ st.text }}<span class="gw-sr-only">, done</span></li>
                  } @else if (st.status === 'current') {
                    @let now = stepNow();
                    <li class="gw-text-small" aria-current="step">@if (now.icon; as icon) {<svg [lucideIcon]="icon" [class]="'gw-icon gw-icon--sm ' + now.tone"></svg>} @else {<span [class]="'gw-spinner gw-spinner--sm ' + now.tone" aria-hidden="true"></span>}&ngsp;<strong>{{ st.text }}</strong><span class="gw-sr-only">{{ now.sr }}</span></li>
                  } @else {
                    <li class="gw-text-small gw-fg-muted"><svg lucideIcon="circle-dashed" class="gw-icon gw-icon--sm"></svg> {{ st.text }}<span class="gw-sr-only">, not done yet</span></li>
                  }
                }
              </ol>
            </div>
          } @else {
            <p class="gw-text-small gw-fg-muted">{{ noSteps() }}</p>
          }
          @if (changes(); as t) {
            <ng-container [ngTemplateOutlet]="t" [ngTemplateOutletContext]="{ $implicit: run(), heading: 'h3', soFar: true }" />
          }
          <section class="gw-stack gw-stack--sm" aria-labelledby="tk-stage-own-t">
            <h3 class="gw-text-h3" id="tk-stage-own-t">Its own checks</h3>
            @if (ownChecks().length) {
              <dl class="gw-kv gw-kv--dense">
                @for (c of ownChecks(); track c.kind) {
                  <div class="gw-kv__row"><dt class="gw-kv__key">{{ c.label }}</dt><dd class="gw-kv__value">@for (x of c.runs; track x.command) {@if (!$first) {<br>}@if (x.result === 'running') {<span class="gw-spinner gw-spinner--sm" aria-hidden="true"></span>} @else {<svg [lucideIcon]="x.result === 'passed' ? 'circle-check' : 'circle-x'" [class]="'gw-icon gw-icon--sm ' + (x.result === 'passed' ? 'gw-fg-success' : 'gw-fg-danger')"></svg>}&ngsp;<code class="gw-code">{{ x.command }}</code>&ngsp;@if (x.result === 'running') {running since <time [attr.datetime]="time.iso(x.at)" [attr.title]="time.absolute(x.at)">{{ ended(x.at) }}</time>} @else {@if (x.failedAt; as f) {failed {{ on(f) }} <time [attr.datetime]="time.iso(f)" [attr.title]="time.absolute(f)">{{ ended(f) }}</time>, then }{{ x.result }} {{ on(x.at) }} <time [attr.datetime]="time.iso(x.at)" [attr.title]="time.absolute(x.at)">{{ ended(x.at) }}</time>}}@if (c.more) {<br><span class="gw-fg-muted">and {{ c.more }} more in the conversation</span>}</dd></div>
                }
              </dl>
              <p class="gw-text-caption gw-fg-muted">Results of the commands {{ agent() }} ran in its worktree, as GateRook saw them run.</p>
            } @else {
              <p class="gw-text-small gw-fg-muted">{{ noOwnChecks() }}</p>
            }
          </section>
        }
        @case ('checks') {
          @if (checksStage(); as c) {
            @if (roundStarted()) {
              <gw-stage-report [stage]="c" [latest]="true" [reviewers]="pipeline().workPolicy?.reviewers" />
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
          <p class="gw-text-caption gw-fg-muted">A finding goes back to the stage that caused it, and after a fix the affected checks run again.</p>
        }
        @case ('hand-off') {
          @if (handedOff() || local()) {
            <ul class="gw-stack gw-stack--sm" aria-label="What GateRook did">
              @for (step of didSteps(); track $index) {
                <li class="gw-text-small"><svg lucideIcon="circle-check" class="gw-icon gw-icon--sm gw-fg-success"></svg> {{ step }}<span class="gw-sr-only">, done</span></li>
              }
            </ul>
            @if (links().length > 1) {
              <p class="gw-text-small">@for (l of links(); track l.folderId) {@if (!$first) {<br>}<button class="gw-btn gw-btn--link gw-btn--sm" type="button" (click)="openLink.emit(l)">{{ l.label }}<span class="gw-sr-only"> (opens in your browser)</span></button>}</p>
            }
            <p class="gw-text-caption gw-fg-muted">The worktree stays until you discard the run.</p>
          } @else {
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
        @case ('close') {
          <!-- What Close read and did, part by part: the pull request and CI, the test environment, the
               retrospective, and what stays or closes it. -->
          <dl class="gw-kv gw-kv--dense">
            @if (links().length > 1) {
              <div class="gw-kv__row"><dt class="gw-kv__key">Pull requests</dt><dd class="gw-kv__value">@for (l of links(); track l.folderId) {@if (!$first) {<br>}<button class="gw-btn gw-btn--link gw-btn--sm" type="button" (click)="openLink.emit(l)">{{ l.label }}<span class="gw-sr-only"> (opens in your browser)</span></button>}</dd></div>
            }
            @for (row of closeRows(); track $index) {
              <div class="gw-kv__row"><dt class="gw-kv__key">{{ row.key }}</dt><dd class="gw-kv__value">@if (row.icon; as icon) {<svg [lucideIcon]="icon" [class]="'gw-icon gw-icon--sm' + (row.tone ? ' gw-fg-' + row.tone : '')"></svg>} {{ row.text }}{{ row.code ? ' ' : '' }}@if (row.code; as c) {<span class="gw-mono">{{ c }}</span>}@if (row.at; as t) {{{ row.sep ?? ' · ' }}<time [attr.datetime]="time.iso(t)" [attr.title]="time.absolute(t)">{{ ended(t) }}</time>}{{ row.rest ?? '' }}@for (l of row.lines ?? []; track $index) {<br><span class="gw-fg-secondary">{{ l }}</span>}</dd></div>
            }
          </dl>
        }
      }
    </div>
    <dialog class="gw-dialog gw-dialog--warning" gwDialog #skipDialog="gwDialog" id="tk-skip-review"
      aria-labelledby="tk-skip-review-t" aria-describedby="tk-skip-review-d" (closed)="selected.set(null)">
      @if (selected(); as choice) {
        <header class="gw-dialog__header">
          <h2 class="gw-dialog__title" id="tk-skip-review-t">Start implementation with this plan?</h2>
          <p class="gw-dialog__description" id="tk-skip-review-d">@if (choice.revision) {The review found blockers. Starting now uses the plan below and ends its revision.} @else {Starting now skips the remaining plan review.} {{ agent() }} will use {{ choice.mode }} for implementation.</p>
        </header>
        <div class="gw-dialog__body gw-stack">
          @if (choice.blockers.length) {
            <section class="gw-stack gw-stack--sm" aria-label="Unresolved blockers">
              <h3 class="gw-text-h3">Unresolved blockers</h3>
              <ul>@for (blocker of choice.blockers; track $index) {<li>{{ blocker }}</li>}</ul>
            </section>
          }
          <section class="gw-stack gw-stack--sm" aria-label="Saved plan">
            <h3 class="gw-text-h3">Plan · version {{ choice.planRound }}</h3>
            <gw-stage-report [stage]="choice.stage!" />
          </section>
          @if (!stillCurrent()) {<p class="gw-status gw-status--warning" role="status">The plan or its review changed. Close this dialog to see the latest version.</p>}
        </div>
        <footer class="gw-dialog__footer">
          <button class="gw-btn" type="button" gwDialogClose autofocus>Cancel</button>
          <button class="gw-btn gw-btn--primary" type="button" [attr.aria-disabled]="actionBusy() || !stillCurrent() ? 'true' : null" (click)="confirmOverride()">Start implementation</button>
        </footer>
      }
    </dialog>
  `,
})
export class GwRunStageCard {
  protected readonly time = inject(TimeService);
  readonly run = input.required<Run>();
  readonly agent = input('');
  /** The page's list of the changed files with View diff: the changes so far on Implementation, the hand-off's package. */
  readonly changes = input<TemplateRef<unknown> | null>(null);
  /** The agent's latest steps on Implementation, as it marks them with its own plan or to-do tool (unverified). */
  readonly planned = input<{ readonly steps: readonly PlanStep[]; readonly done: number } | null>(null);
  /** The agent works on its step now, neither waiting for the person nor starting: the step's spinner. */
  readonly stepping = input(false);
  /** The commands of its tests, lint, types and build it ran in its worktree this round, as GateRook saw them run. */
  readonly ownChecks = input<readonly OwnChecks[]>([]);
  /** Where the read of the conversation stands, which the steps and its own checks come from. */
  readonly itemsState = input<'loading' | 'error' | 'ready'>('ready');
  /** Since when the agent waits for the person's answer or approval on Implementation; null when it doesn't. */
  readonly waitingSince = input<string | null>(null);
  /** The run's calls of its endpoints that wait in Approvals: their rows come first, with Review. */
  readonly calls = input<readonly ApprovalItem[]>([]);
  readonly actionBusy = input(false);
  readonly planDetailsCurrent = input(true);
  readonly skipReview = output<{ runId: string; planRound: number; afterBlockers: boolean }>();
  readonly reloadPlan = output<void>();
  protected readonly override = computed(() => reviewToSkip(this.run()));
  protected readonly selected = signal<ReturnType<typeof reviewToSkip>>(null);
  private readonly skipDialog = viewChild.required<GwDialog>('skipDialog');
  protected readonly stillCurrent = computed(() => {
    const saved = this.selected();
    const current = this.override();
    return this.planDetailsCurrent() && !!saved && !!current?.stage && saved.runId === current.runId && saved.planRound === current.planRound
      && saved.revision === current.revision && saved.mode === current.mode;
  });

  protected openOverride(opener: HTMLElement): void {
    const choice = this.override();
    if (!choice?.stage || !this.planDetailsCurrent() || this.actionBusy()) return;
    this.selected.set(choice);
    this.skipDialog().openAfterRender(opener);
  }

  protected confirmOverride(): void {
    const saved = this.selected();
    if (!saved || !this.stillCurrent() || this.actionBusy()) return;
    this.skipDialog().close();
    this.skipReview.emit({ runId: saved.runId, planRound: saved.planRound, afterBlockers: saved.revision });
  }

  /** A pull request or compare page of the hand-off: the page asks the desktop to open it. */
  readonly openLink = output<HandOffLink>();

  private readonly pipeline = computed(() => this.run().pipeline!);
  /** The stage the card is named as: Hand off still once it is done, when Close is off and nothing follows it. */
  protected readonly stage = computed(() => {
    const p = this.pipeline();
    return p.stage === 'close' && this.find('close')?.state === 'skipped' ? 'hand-off' : p.stage;
  });
  protected readonly title = computed(() => stageLabel(this.stage()));
  private find(id: RunStage['id']): RunStage | null {
    return this.pipeline().stages.find((s) => s.id === id) ?? null;
  }

  /** What GateRook's hand-off did, once the run was handed off. */
  protected readonly handedOff = computed(() => (this.run().state === 'handed-off' ? (this.run().handoff ?? null) : null));
  /** The merge on this computer that finished Hand off, by the person or the agent; null for any other hand-off. */
  protected readonly local = computed(() => mergedHere(this.find('hand-off')));
  /**
   * "Pushed gaterook/pay-311-ab12", "Commented on PAY-311", "Moved it to In Review"; then the merges on this computer
   * that finished the hand-off, "Merged pay-311-ab12 into main".
   */
  protected readonly didSteps = computed(() => {
    const h = this.handedOff();
    const local = this.local();
    const pushed = h ? handOffSteps(this.run().key, h, movedStatus(h.moved), null) : [];
    return [...pushed, ...(local ? mergedHereSteps(local) : [])].map(capital);
  });
  /**
   * The hand-off's pull requests, or compare pages to open them, one a repository. One opened since from the compare
   * page is the pull request Close found; once the work is merged, a compare page has nothing left to open.
   */
  protected readonly links = computed((): readonly HandOffLink[] => {
    const p = this.pipeline();
    const found = closeMerge(p)?.pulls ?? [];
    const merged = closePart(p, 'merge')?.outcome === 'done';
    const repos = (this.run().handoff?.repositories ?? []).flatMap((x) => {
      const pull = x.pullRequestUrl ? null : found.find((y) => y.id === x.id && y.url && y.number);
      const n = x.pullRequestUrl ? pullNumber(x.pullRequestUrl) : (pull?.number ?? null);
      return x.pullRequestUrl || pull || (x.compareUrl && !merged) ? [{ x, opened: !!(x.pullRequestUrl || pull), n }] : [];
    });
    return repos.map(({ x, opened, n }) => {
      const label = opened ? `Open pull request${n ? ` #${n}` : ''}` : 'Open the compare page';
      return {
        folderId: x.id,
        kind: opened ? 'pull-request' : 'compare',
        label: repos.length > 1 ? `${label} · ${x.folderDisplay}` : label,
      };
    });
  });
  /** Close's rows: the pull request and CI, the test environment, the retrospective, and what stays or closes it. */
  protected readonly closeRows = computed(() => (this.stage() === 'close' ? closeRows(this.run(), this.agent()) : []));
  /** What Close does now, for the card's description: waits for the merge, the decision it needs, or closed. */
  private readonly closeHead = computed(() => closeHeading(this.run(), this.agent()));
  protected readonly ended = (at: string): string => endedText(this.time, at);
  protected readonly planStage = computed(() => (planOf(this.find('plan')) ? this.find('plan') : null));
  private readonly reviewStage = computed(() => this.find('plan-review'));
  protected readonly verdict = computed(() => reviewOf(this.reviewStage()));
  /** On Plan again after the review found blockers: what it found. */
  protected readonly sentBack = computed(() => (this.verdict()?.verdict === 'blockers' ? this.verdict() : null));
  /** The verdict the card shows: on Plan review, and on Plan again when the review sent the plan back. */
  protected readonly shownVerdict = computed(() => {
    const stage = this.stage();
    return stage === 'plan-review' ? this.verdict() : stage === 'plan' ? this.sentBack() : null;
  });
  /** What that verdict found: its blockers, else its notes. */
  protected readonly found = computed(() => {
    const r = this.shownVerdict();
    return (r?.verdict === 'blockers' ? r.blockers : r?.notes) ?? [];
  });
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
  protected readonly openFindings = computed(() => handOffFindings(this.pipeline()));

  /**
   * The test plan's cases that only the test environment runs, after the merge at Close, for the package's Still open:
   * nobody has run them before the hand-off. With the checks off, the test plan may still be written: a hand-off now
   * ends it.
   */
  protected readonly stagedCases = computed(() => {
    const p = this.pipeline();
    const closeOff = p.stages.find((s) => s.id === 'close')?.state === 'skipped';
    const testPlan = this.find('test-plan');
    if (testPlan?.state === 'current' && (testPlan.outcome === 'limited' || testPlan.outcome === 'queued')) {
      const status = testPlan.outcome === 'limited' ? 'The test plan stopped at the usage limit' : 'The test plan is queued';
      return `${status}. ${closeOff ? 'The plan is unfinished' : 'Handing off now leaves Close without cases for the test environment'}`;
    }
    if (this.testPlanWriting())
      return closeOff
        ? 'The test plan is still being written: a hand-off now ends it without one'
        : 'The test plan is still being written: hand off after it, or Close has no cases to run on the test environment';
    const report = testPlan?.report as TestPlanReport | null | undefined;
    const n = (report?.cases ?? []).filter((c) => c.where === 'test-environment').length;
    if (!n) return null;
    const cases = n === 1 ? '1 case of the test plan needs' : `${n} cases of the test plan need`;
    return closeOff
      ? `${cases} the test environment, and Close, which runs ${n === 1 ? 'it' : 'them'} after the merge, is off`
      : `${cases} the test environment: ${n === 1 ? 'it runs' : 'they run'} after the merge, at Close`;
  });
  /** Whether a separate session still writes the test plan: the checks of the round wait for it. */
  private readonly testPlanWriting = computed(() =>
    this.pipeline().stages.find((s) => s.id === 'test-plan')?.state === 'current');
  /**
   * What starts before the round's sessions do: the tests check the test plan's cases, when there is one, and only read
   * them where the run's mode lets no command run without the person.
   */
  protected readonly checksStart = computed(() => {
    const policy = this.pipeline().workPolicy;
    if (policy) return policy.reviewers.length
      ? `Independent reviews · ${policy.reviewers.map(reviewerLabel).join(', ')}. Execution evidence appears in Verification.`
      : 'Review the focused check in Verification.';
    // The core goes by the mode the work runs in, which a reviewed plan sets.
    const read = ['ask', 'plan'].includes(this.pipeline().workMode ?? this.run().mode)
      ? ' In this run’s mode no command runs without you, so the tests check reads the tests and runs none.'
      : '';
    if (this.testPlanWriting())
      return `Tests by the test plan, a code review and a security review start once the test plan is written: the tests check its cases.${read}`;
    return this.pipeline().stages.find((s) => s.id === 'test-plan')?.state === 'skipped'
      ? `Tests, a code review and a security review start now.${read}`
      : `Tests by the test plan, a code review and a security review start now: the tests check its cases.${read}`;
  });

  private readonly going = computed(() => this.run().state === 'starting' || this.run().state === 'working');
  private readonly waiting = computed(() => stageWait(this.run()));
  /** The run stopped on Implementation: by the person, by a failure, or with the agent's session. */
  private readonly halted = computed(() => ['stopped', 'failed', 'interrupted'].includes(this.run().state));

  /** What the agent waits for on its step: the person's answer, their approval, or nothing. */
  private readonly asks = computed((): 'answer' | 'approval' | null => {
    const r = this.run();
    if (!this.going()) return null;
    if (r.waiting === 'question') return 'answer';
    return r.waiting === 'permission' || r.approvals > 0 ? 'approval' : null;
  });
  /** The step the agent is on, counted from one: the current one, else the next not done; null when all are. */
  private readonly stepAt = computed(() => {
    const steps = this.planned()?.steps ?? [];
    const i = steps.findIndex((s) => s.status === 'current');
    const at = i >= 0 ? i : steps.findIndex((s) => s.status !== 'done');
    return at >= 0 ? at + 1 : null;
  });
  /** "step 3 of 4", "all 4 steps done", or empty before the agent lists its steps. */
  private readonly stepText = computed(() => {
    const n = this.planned()?.steps.length ?? 0;
    const at = this.stepAt();
    return !n ? '' : at ? `step ${at} of ${n}` : `all ${n} steps done`;
  });
  /** "2 of 4 steps done", "All 4 steps done", "1 of 4 steps done, stopped in step 2". */
  protected readonly stepsDone = computed(() => {
    const pl = this.planned();
    if (!pl) return '';
    const n = pl.steps.length;
    if (pl.done === n) return `All ${n} steps done`;
    const at = this.stepAt();
    return `${pl.done} of ${n} steps done${this.halted() && at ? `, stopped in step ${at}` : ''}`;
  });
  /** The current step's marker, in the words a screen reader says after it. */
  protected readonly stepNow = computed((): { readonly icon: string | null; readonly tone: string; readonly sr: string } => {
    if (this.halted()) return { icon: 'circle-stop', tone: 'gw-fg-muted', sr: ', stopped here' };
    const asks = this.asks();
    if (asks === 'answer') return { icon: 'message-circle-question', tone: 'gw-fg-warning', sr: ', waiting for your answer' };
    if (asks === 'approval') return { icon: 'hourglass', tone: 'gw-fg-warning', sr: ', waiting for your approval' };
    if (this.stepping()) return { icon: null, tone: 'gw-fg-info', sr: ', in progress' };
    return { icon: 'circle-dot', tone: 'gw-fg-info', sr: this.going() ? ', in progress' : ', not finished' };
  });
  /** Before the agent lists its steps: where they show, or that it didn't; while the conversation loads, or that it didn't. */
  protected readonly noSteps = computed(() => {
    const agent = this.agent();
    const read = this.itemsState();
    if (read !== 'ready') return read === 'loading' ? 'Loading the steps…' : 'Couldn’t read the steps: the conversation didn’t load.';
    return this.going()
      ? `${agent} hasn’t listed its steps yet. They show here as it marks them with its plan or to-do tool.`
      : `${agent} didn’t list its steps.`;
  });
  /** Before the agent runs its tests, lint, types or build: where they show; while the conversation loads, or that it didn't. */
  protected readonly noOwnChecks = computed(() => {
    const read = this.itemsState();
    if (read !== 'ready') return read === 'loading' ? 'Loading the checks…' : 'Couldn’t read them: the conversation didn’t load.';
    return `None yet. The tests, lint, types and build ${this.agent()} runs in its worktree show here as GateRook sees them run.`;
  });
  /** "at" a time of today, "on" another day. */
  protected on(at: string): string {
    return today(this.time, at) ? 'at' : 'on';
  }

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
      case 'implementation': {
        const r = this.run();
        const step = this.stepText();
        // A later round fixes what the checks found.
        const lead = [agent, p.round > 1 ? `fixes of round ${p.round}` : ''].filter(Boolean).join(' · ');
        if (r.state === 'stopped') return `${lead} · stopped by you${step ? ` at ${step}` : ''}`;
        if (r.state === 'failed') return `${lead} · the run failed${step ? ` at ${step}` : ''}`;
        if (r.state === 'interrupted') return `${lead} · its session ended${step ? ` at ${step}` : ''}`;
        const asks = this.asks();
        const now = r.state === 'starting' ? 'starting'
          : asks ? `waiting for your ${asks}${this.waitingSince() ? ' since' : ''}`
          : this.going() ? (step ? '' : 'working')
          : this.waiting() === 'work' ? 'ended its turn without the report' : 'waits for your message';
        return [lead, step, now].filter(Boolean).join(' · ');
      }
      case 'checks':
        if (!this.roundStarted())
          return `Round ${p.round}${this.ofRounds()} · ${this.testPlanWriting() ? 'waits for the test plan' : 'starting'}`;
        return p.workPolicy ? `${count(p.workPolicy.reviewers.length, 'independent review')} · round ${p.round}`
          : `Three separate sessions of ${agent}, at the same time · round ${p.round}${this.ofRounds()}`;
      case 'findings': {
        const f = findingsOf(this.findingsStage());
        const stopped = this.stoppedAt();
        return `Round ${f?.round ?? p.round}${this.ofRounds()} · ${count(f?.findings.length ?? 0, 'finding')} left`
          + (stopped ? ` · stopped ${today(this.time, stopped) ? 'at' : 'on'}` : '');
      }
      case 'hand-off': {
        const at = this.at();
        const when = at ? ` ${today(this.time, at) ? 'at' : 'on'}` : '';
        const local = this.local();
        if (local) return `${mergedHereLine(local, agent)}${when}`;
        return this.handedOff() ? `Handed off by you${when}` : `Prepared by ${agent}${when}`;
      }
      case 'close': {
        const h = this.closeHead();
        return h.at ? `${h.text} ${today(this.time, h.at) ? 'at' : 'on'}` : h.text;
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
  /** When the hand-off was ready: the latest end of a stage before it, its rounds included, so after the last check. */
  private readonly preparedAt = computed(() => {
    let at: string | null = null;
    for (const s of this.pipeline().stages) {
      if (s.id === 'hand-off') break;
      for (const t of [s.endedAt, ...(s.parts ?? []).map((x) => x.endedAt)]) {
        if (t && (at === null || Date.parse(t) > Date.parse(at))) at = t;
      }
    }
    return at;
  });
  /** The time in the description: when the brief started, the review ended, the run stopped, the hand-off was ready. */
  protected readonly at = computed(() => {
    switch (this.stage()) {
      case 'brief':
        return this.going() && !this.waiting() ? this.run().createdAt : null;
      case 'findings':
        return this.stoppedAt();
      case 'implementation':
        return this.asks() ? this.waitingSince() : null;
      case 'hand-off':
        if (this.local()) return this.find('hand-off')?.endedAt ?? null;
        return this.handedOff()?.at ?? this.preparedAt();
      case 'plan-review':
        return this.waiting() && this.verdict() ? (this.reviewStage()?.endedAt ?? null) : null;
      case 'close':
        return this.closeHead().at;
      default:
        return null;
    }
  });
  protected readonly atText = computed(() =>
    this.stage() === 'brief' ? this.time.relative(this.at()) : endedText(this.time, this.at()),
  );
  protected readonly after = computed(() => {
    if (this.stage() === 'plan-review' && this.waiting() === 'approval') return ' · waits for your approval';
    if (this.stage() === 'close') return this.closeHead().after;
    if (this.stage() !== 'hand-off' || this.local()) return '';
    const h = this.handedOff();
    if (!h) return ' · your decision';
    if (pullRequestLeftOut(h)) return ' · the pull request was left out';
    const pulls = pullRequests(h);
    if (pulls > 1) return ` · ${pulls} pull requests`;
    const n = pullNumber(h.pullRequestUrl);
    return n ? ` · pull request #${n}` : '';
  });

  /** "4 steps". */
  protected steps(s: RunStage): string {
    return count(planOf(s)?.steps.length ?? 0, 'step');
  }
}
