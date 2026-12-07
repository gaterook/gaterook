import {
  CloseCi, CloseEnvironmentReport, CloseMergeReport, ClosePull, CloseProblem, CloseReport, CloseRetroReport, Run,
  RunPipeline, RunStagePart, TestPlanReport,
} from '../../core/api/development.api';
import { CloseWait, closeWait, movedStatus, pullNumber, pullRequests } from './task.data';

/**
 * Close after the hand-off (kit task.html, DESIGN.md "Agent runs"): what each of its parts left in the run's round, the
 * rows of its card, the line of its card and of the Stages card, and what Tasks says while it waits for the person.
 */

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const capital = (text: string): string => `${text[0].toUpperCase()}${text.slice(1)}`;

/** A sentence ends with its stop: "Refunds round down." */
export const withStop = (text: string): string => {
  const t = text.trim();
  return !t || /[.!?…”]$/.test(t) ? t : `${t}.`;
};

/** A sentence that leads into what follows a colon loses its full stop: "Refunds round down: …". */
const leading = (text: string): string => text.trim().replace(/\.+$/, '');

/** A part of Close in the run's round: the merge, the check on the test environment, the retrospective, the close. */
export function closePart(p: RunPipeline, part: 'merge' | 'environment' | 'retro' | 'main'): RunStagePart | null {
  const close = p.stages.find((s) => s.id === 'close');
  return close?.parts?.find((x) => x.round === p.round && x.part === part) ?? null;
}

/** What Close read of the pull requests, or how the person merged the work, in the run's round. */
export const closeMerge = (p: RunPipeline): CloseMergeReport | null =>
  (closePart(p, 'merge')?.report as CloseMergeReport | null | undefined) ?? null;

/** The test plan's cases that need the test environment; null when Test plan is off for the run. */
export function environmentCases(p: RunPipeline): number | null {
  const s = p.stages.find((x) => x.id === 'test-plan');
  if (!s || s.state === 'skipped') return null;
  return ((s.report as TestPlanReport | null | undefined)?.cases ?? []).filter((c) => c.where === 'test-environment').length;
}

/** "Pull request #42 is merged", "2 pull requests are merged", or "The work is merged" for a merge marked or made here. */
export function mergedSentence(merge: CloseMergeReport | null): string {
  const merged = (merge?.pulls ?? []).filter((x) => x.state === 'merged' && x.number);
  if (!merged.length || merge?.via === 'marked' || merge?.via === 'local') return 'The work is merged';
  return merged.length > 1 ? `${merged.length} pull requests are merged` : `Pull request #${merged[0].number} is merged`;
}

/** When the work was merged: the latest pull request's merge, else when Close counted it merged. */
function mergedAt(part: RunStagePart): string | null {
  const times = ((part.report as CloseMergeReport | null | undefined)?.pulls ?? [])
    .map((x) => x.mergedAt).filter((t): t is string => !!t).sort();
  return times.at(-1) ?? part.endedAt ?? null;
}

/**
 * A row of the Close card: its key, an icon in its tone, the text with a branch in code after it, a time, and lines
 * under it (a failed case with what showed it).
 */
export interface CloseRow {
  readonly key: string;
  readonly icon: string | null;
  /** `gw-fg-<tone>` of the icon. */
  readonly tone: 'success' | 'warning' | 'danger' | 'brand' | 'muted' | null;
  readonly text: string;
  readonly code?: string;
  /** Before the time: " · " unless given. */
  readonly sep?: string;
  readonly at?: string | null;
  /** After the time. */
  readonly rest?: string;
  readonly lines?: readonly string[];
}

/** CI as a row: "Passed on pull request #42", "Running on main", "None ran on main", "Didn’t finish on main within 2 hours". */
function ciRow(ci: CloseCi | undefined, on: string, branch?: string): CloseRow {
  const base = { key: 'CI', code: branch };
  switch (ci) {
    case 'passed':
      return { ...base, icon: 'circle-check', tone: 'success', text: `Passed on${on}` };
    case 'failed':
      return { ...base, icon: 'circle-x', tone: 'danger', text: `Failed on${on}` };
    case 'pending':
      return { ...base, icon: 'clock', tone: 'muted', text: `Running on${on}` };
    case 'none':
      return { ...base, icon: null, tone: null, text: `None ran on${on}` };
    case 'unfinished':
      // Still running on a merge 2 hours after it: Close stopped waiting for it.
      return branch
        ? { ...base, icon: 'clock', tone: 'warning', text: 'Didn’t finish on', rest: ' within 2 hours' }
        : { ...base, icon: 'clock', tone: 'warning', text: `Didn’t finish on${on} within 2 hours` };
    default:
      return { ...base, icon: null, tone: null, text: `GateRook couldn’t read it on${on}` };
  }
}

/** One of several pull requests, in a row of its own: where it is, and CI under it. */
function pullRow(x: ClosePull): CloseRow {
  const key = x.folder ?? x.branch;
  const n = x.number ? `#${x.number}` : 'The pull request';
  switch (x.state) {
    case 'merged': {
      const ci = ciRow(x.mainCi, x.base ? ` ${x.base}` : ' the merge');
      return { key, icon: 'circle-check', tone: 'success', text: `${n} merged${x.base ? ' into' : ''}`, code: x.base, at: x.mergedAt ?? null, lines: [`CI: ${ci.text}`] };
    }
    case 'closed':
      return { key, icon: 'circle-x', tone: 'danger', text: `${n} was closed without a merge` };
    case 'open':
      return { key, icon: 'git-pull-request', tone: 'muted', text: `${n} is open`, lines: [`CI: ${ciRow(x.ci, ` ${n}`).text}`] };
    default:
      return { key, icon: null, tone: null, text: x.number ? `${n} not read yet` : 'Not opened yet' };
  }
}

/** What Close knows of the merge: the pull request and CI on it, or the merge the person marked or made here. */
function mergeRows(p: RunPipeline): CloseRow[] {
  const part = closePart(p, 'merge');
  const merge = closeMerge(p);
  if (!part || !merge) return [];
  if (merge.via === 'marked')
    return [{ key: 'Merge', icon: 'circle-check', tone: 'success', text: 'Marked merged by you', at: part.endedAt ?? null }];
  if (merge.via === 'local') {
    const m = merge.merges ?? [];
    return [m.length === 1
      ? { key: 'Merge', icon: 'circle-check', tone: 'success', text: 'Merged on this computer into', code: m[0].target, at: part.endedAt ?? null }
      : {
        key: 'Merge', icon: 'circle-check', tone: 'success', text: `Merged on this computer into ${count(m.length, 'branch', 'branches')}`,
        at: part.endedAt ?? null, lines: m.map((x) => `${x.folder ?? x.branch ?? 'A repository'} into ${x.target}`),
      }];
  }
  const rows: CloseRow[] = merge.pulls.length > 1 ? merge.pulls.map(pullRow) : [];
  const x = merge.pulls.length === 1 ? merge.pulls[0] : null;
  if (x?.state === 'merged') {
    rows.push({ key: 'Pull request', icon: 'circle-check', tone: 'success', text: `#${x.number} merged${x.base ? ' into' : ''}`, code: x.base, at: x.mergedAt ?? null });
    rows.push(ciRow(x.mainCi, x.base ? '' : ' the merge', x.base));
  } else if (x?.state === 'closed') {
    rows.push({ key: 'Pull request', icon: 'circle-x', tone: 'danger', text: `#${x.number} was closed without a merge` });
  } else if (x?.state === 'open') {
    rows.push(ciRow(x.ci, ` pull request #${x.number}`));
  }
  // A read that failed while Close still follows: why, until it reads again. A merge to mark says it in its alert.
  if (merge.problem && part.outcome !== 'done' && p.waiting !== 'merge')
    rows.push({ key: 'Last read', icon: 'triangle-alert', tone: 'warning', text: withStop(merge.problem) });
  return rows;
}

/** The test plan's cases on the test environment: whether they run, are under way, passed, failed or didn't finish. */
function environmentRow(p: RunPipeline, agent: string, stopped: boolean): CloseRow {
  const key = 'Test environment';
  const part = closePart(p, 'environment');
  const cases = environmentCases(p);
  switch (part?.outcome) {
    case 'working':
      if (stopped) return { key, icon: 'circle-stop', tone: 'muted', text: 'Stopped by you' };
      return { key, icon: 'loader-circle', tone: 'brand', text: `${agent} is checking ${cases ? count(cases, 'case') : 'it'}`, sep: ' · started ', at: part.startedAt ?? null };
    case 'done': {
      const failed = ((part.report as CloseEnvironmentReport | null | undefined)?.cases ?? []).filter((c) => c.result === 'failed');
      return failed.length
        ? { key, icon: 'circle-x', tone: 'danger', text: part.summary ?? `${count(failed.length, 'case')} failed`, at: part.endedAt ?? null, lines: failed.map((c) => `${leading(c.case)}: ${withStop(c.evidence)}`) }
        : { key, icon: 'circle-check', tone: 'success', text: part.summary ?? 'All cases passed', at: part.endedAt ?? null };
    }
    case 'ended':
    case 'stopped': {
      const problem = (part.report as CloseProblem | null | undefined)?.problem;
      return { key, icon: 'triangle-alert', tone: 'warning', text: problem ? withStop(problem) : 'Ended without a report', at: part.endedAt ?? null };
    }
  }
  if (cases === null) return { key, icon: null, tone: null, text: 'Nothing runs there: Test plan is off for this run' };
  if (!cases) return { key, icon: null, tone: null, text: 'Nothing runs there: no case of the test plan needs it' };
  if (p.waiting === 'environment')
    return { key, icon: null, tone: null, text: `${capital(count(cases, 'case'))} of the test plan ${cases === 1 ? 'waits' : 'wait'} for your start` };
  const closed = p.stages.find((s) => s.id === 'close')?.state === 'done';
  const ci = ciAfterMerge(p);
  const when = ci ? `Starts once CI passes on ${ci.base ?? 'the branch it went into'}` : 'Starts after the merge';
  return { key, icon: null, tone: null, text: closed ? 'Not run' : `${when}: ${cases === 1 ? '1 case of the test plan runs' : `${cases} cases of the test plan run`} there` };
}

/** The pull request whose CI Close waits for after every one was merged, else undefined. */
function ciAfterMerge(p: RunPipeline): ClosePull | undefined {
  const part = closePart(p, 'merge');
  const pulls = part?.outcome === 'done' ? [] : closeMerge(p)?.pulls ?? [];
  return pulls.length && pulls.every((x) => x.state === 'merged') ? pulls.find((x) => x.mainCi === 'pending') : undefined;
}

/** The retrospective: under way, its rule (or none), why it didn't finish, and what the person did with the rule. */
function retroRow(p: RunPipeline, agent: string, stopped: boolean): CloseRow {
  const key = 'Retrospective';
  const part = closePart(p, 'retro');
  const retro = part?.outcome === 'done' ? (part.report as CloseRetroReport | null | undefined) ?? null : null;
  const close = (closePart(p, 'main')?.report as CloseReport | null | undefined) ?? null;
  const rule = close?.rule ?? retro?.rule;
  if (close?.outcome === 'added' && rule)
    return close.already
      ? { key, icon: 'circle-check', tone: 'success', text: `The project had its rule already: “${withStop(rule)}”` }
      : { key, icon: 'circle-check', tone: 'success', text: `Added to the project’s rules: “${withStop(rule)}”` };
  if (close?.outcome === 'skipped' && rule) return { key, icon: null, tone: null, text: `You skipped its rule: “${withStop(rule)}”` };
  switch (part?.outcome) {
    case 'working':
      if (stopped) return { key, icon: 'circle-stop', tone: 'muted', text: 'Stopped by you' };
      return { key, icon: 'loader-circle', tone: 'brand', text: `${agent} is looking back at the task`, sep: ' · started ', at: part.startedAt ?? null };
    case 'done':
      return retro?.rule
        ? { key, icon: 'lightbulb', tone: 'brand', text: '1 rule suggested', sep: ' at ', at: part.endedAt ?? null, rest: p.waiting === 'rule' ? ', waits for you' : '' }
        : { key, icon: 'circle-check', tone: 'success', text: 'No rule suggested', at: part.endedAt ?? null, lines: retro?.why ? [withStop(retro.why)] : [] };
    case 'ended':
    case 'stopped': {
      const problem = (part.report as CloseProblem | null | undefined)?.problem;
      return { key, icon: 'triangle-alert', tone: 'warning', text: problem ? withStop(problem) : 'Ended without a report', at: part.endedAt ?? null };
    }
  }
  return { key, icon: null, tone: null, text: close?.outcome === 'anyway' ? 'Not run: you closed the task after the failure' : 'After that: what this task adds to the project’s rules' };
}

/** The card's last row: what stays until Close ends, what closes it, or what stays after it. */
function lastRow(run: Run, p: RunPipeline): CloseRow {
  const jira = run.trackerKind === 'jira';
  if (p.stages.find((s) => s.id === 'close')?.state === 'done')
    return { key: 'Worktree', icon: null, tone: null, text: 'Stays until you discard the run' };
  if (p.waiting === 'rule')
    return { key: 'Closes', icon: null, tone: null, text: `When you add or skip the rule.${jira ? ' Its status in Jira stays yours to move.' : ''}` };
  const status = jira ? movedStatus(run.handoff?.moved) : null;
  return { key: 'Until then', icon: null, tone: null, text: `The worktree stays${status ? `, and ${run.key} stays ${status} in Jira` : ''}` };
}

/** The rows of the Close card, from what its parts left in the run's round (kit task.html). */
export function closeRows(run: Run, agent: string): readonly CloseRow[] {
  const p = run.pipeline;
  if (!p) return [];
  const stopped = run.state === 'stopped';
  return [...mergeRows(p), environmentRow(p, agent, stopped), retroRow(p, agent, stopped), lastRow(run, p)];
}

/** The Close card's description: its text, the time after it (" at 11:42") and what follows the time. */
export interface CloseHeading {
  readonly text: string;
  readonly at: string | null;
  readonly after: string;
}

export function closeHeading(run: Run, agent: string): CloseHeading {
  const p = run.pipeline!;
  const close = p.stages.find((s) => s.id === 'close');
  if (close?.state === 'done') {
    const main = closePart(p, 'main');
    const at = main?.endedAt ?? close.endedAt ?? null;
    switch ((main?.report as CloseReport | null | undefined)?.outcome) {
      case 'anyway':
        return { text: 'Closed by you', at, after: ' · after a failure' };
      case 'added':
        return { text: 'Closed', at, after: main?.report && (main.report as CloseReport).already ? ' · the project already had the rule' : ' · 1 rule added to the project' };
      case 'skipped':
        return { text: 'Closed', at, after: ' · the rule was skipped' };
      default:
        return { text: 'Closed', at, after: '' };
    }
  }
  if (run.state === 'stopped') return { text: 'Stopped by you', at: null, after: '' };
  const wait = closeWait(p.waiting) ? p.waiting : null;
  if (wait === 'failed') return { text: 'Close failed · waits for your decision', at: null, after: '' };
  if (wait === 'merge') return { text: 'GateRook can’t read the pull request · waits for you', at: null, after: '' };
  const merge = closePart(p, 'merge');
  if (merge?.outcome === 'done') {
    const environment = closePart(p, 'environment');
    const retro = closePart(p, 'retro');
    let after = '';
    if (wait === 'environment')
      after = environment && environment.outcome !== 'working' ? ' · the check on the test environment didn’t finish' : ' · the next step is yours';
    else if (wait === 'rule') after = ' · the last step is yours';
    else if (wait === 'retro') after = ' · the retrospective didn’t finish';
    else if (retro?.outcome === 'working') after = ` · ${agent} is looking back at the task`;
    else if (environment?.outcome === 'working') after = ` · ${agent} is checking it on the test environment`;
    return { text: 'Merged', at: mergedAt(merge), after };
  }
  // Merged, while CI runs on the branch it went into: Close goes on once it passes.
  const ci = ciAfterMerge(p);
  if (merge && ci) return { text: 'Merged', at: mergedAt(merge), after: ` · waits for CI on ${ci.base ?? 'the branch it went into'}` };
  const h = run.handoff;
  const pulls = pullRequests(h);
  if (pulls > 1) return { text: `Waits for ${pulls} pull requests to be merged`, at: null, after: '' };
  const n = pullNumber(h?.pullRequestUrl);
  if (h?.pullRequestUrl) return { text: `Waits for ${n ? `pull request #${n}` : 'the pull request'} to be merged`, at: null, after: '' };
  return { text: 'Waits for the pull request to be opened and merged', at: null, after: '' };
}

/** Close as the Stages card shows it while it is the stage the run is on: its marker's tone and icon, and its line. */
export interface CloseLook {
  readonly tone: '' | 'brand' | 'success' | 'info' | 'warning' | 'danger';
  readonly icon: string | null;
  readonly sr: string;
  readonly meta: string | null;
}

/** "CI passed · waits for the merge", what Close read last, or what the hand-off left it to wait for. */
function followingLine(run: Pick<Run, 'handoff'>, p: RunPipeline): string {
  const merge = closePart(p, 'merge');
  const pulls = closeMerge(p)?.pulls ?? [];
  const one = pulls.length === 1 && pulls[0].state === 'open' ? pulls[0] : null;
  if (one?.ci === 'passed' || one?.ci === 'pending') return `CI ${one.ci === 'passed' ? 'passed' : 'running'} · waits for the merge`;
  return merge?.summary ?? (pullRequests(run.handoff) > 0 ? 'Waits for the merge' : 'Waits for the pull request to be opened');
}

export function closeLook(run: Pick<Run, 'handoff'>, p: RunPipeline): CloseLook {
  const close = p.stages.find((s) => s.id === 'close');
  switch (closeWait(p.waiting) ? p.waiting : null) {
    case 'failed':
      return { tone: 'warning', icon: 'triangle-alert', sr: ', failed: waits for your decision', meta: `${(close?.summary ?? 'Close failed').replace(/\.$/, '')} · waits for you` };
    case 'merge':
      return { tone: 'info', icon: 'git-merge', sr: ', waits for you to mark the merge', meta: 'Can’t read the pull request · waits for you' };
    case 'environment': {
      const environment = closePart(p, 'environment');
      return environment && environment.outcome !== 'working'
        ? { tone: 'warning', icon: 'triangle-alert', sr: ', the check on the test environment didn’t finish', meta: 'Test environment check didn’t finish · waits for you' }
        : { tone: 'info', icon: 'flask-conical', sr: ', merged: the test environment waits for you', meta: `${closePart(p, 'merge')?.summary ?? 'Merged'} · waits for you` };
    }
    case 'rule':
      return { tone: 'brand', icon: 'lightbulb', sr: ', a rule waits for you', meta: '1 rule suggested · waits for you' };
    case 'retro':
      return { tone: 'warning', icon: 'triangle-alert', sr: ', the retrospective didn’t finish', meta: 'Retrospective didn’t finish · waits for you' };
  }
  if (closePart(p, 'retro')?.outcome === 'working')
    return { tone: 'brand', icon: 'loader-circle', sr: ', in progress', meta: 'Looking back at the task' };
  if (closePart(p, 'environment')?.outcome === 'working')
    return { tone: 'brand', icon: 'loader-circle', sr: ', in progress', meta: 'Checking on the test environment' };
  return { tone: '', icon: 'clock', sr: ', waiting', meta: followingLine(run, p) };
}

/**
 * What Close waits for from the person, as Tasks says it under the badge that names the wait: why, or the choice the
 * task page's alert offers. The list has Close's own result only, not what failed: the alert says that.
 */
export function closeWaitLine(p: RunPipeline, wait: CloseWait): string {
  switch (wait) {
    case 'failed': {
      const failure = p.stages.find((s) => s.id === 'close')?.summary;
      return failure ? failure.replace(/\.$/, '') : 'Send it back to Implementation, or close it as it is';
    }
    case 'merge':
      return 'GateRook can’t read the pull request';
    case 'environment':
      return 'Merged · the check on the test environment waits for your start';
    case 'rule':
      return 'Add it to the project’s rules, or skip it';
    default:
      return 'Try it again, or close the task without a rule';
  }
}
