import {
  AgentAccount,
  ChangedFile,
  DevelopmentAgent,
  HandOffDone,
  HandOffLocalReport,
  PlanReviewReport,
  QueuedMessage,
  Run,
  RunDiff,
  RunItem,
  RunMode,
  RunPipeline,
  RunStage,
  RunStageId,
  RunStagePart,
  RunStageWait,
} from '../../core/api/development.api';
import { agentName } from '../agents/agents.data';
import { clientName } from '../../kit/elements/shared/client-mark';
import { listOf } from '../tasks/trackers.data';

/** The modes in the kit's order: the label, the start review's hint, and the Run card's sentence. */
export const MODES: readonly {
  readonly id: RunMode;
  readonly label: string;
  readonly hint: string;
  readonly sentence: string;
}[] = [
  {
    id: 'plan',
    label: 'Plan only',
    hint: 'Reads and plans; changes nothing until you switch the mode.',
    sentence: 'Plan only; it changes nothing until you switch the mode',
  },
  {
    id: 'ask',
    label: 'Ask me',
    hint: 'Asks before each command and each file it changes.',
    sentence: 'Ask me. Review commands, file changes and ticket comments here.',
  },
  {
    id: 'edit',
    label: 'Edit in its worktree',
    hint: 'Recommended. Edits files and runs commands in its worktree without asking.',
    sentence: 'Edit in its worktree. The agent can also post ticket comments.',
  },
  {
    id: 'bypass',
    label: 'Bypass permissions',
    hint: 'Never asks, outside its worktree too. Your services keep their approvals.',
    sentence: 'Bypass permissions; it never asks',
  },
];

export const EFFORTS: readonly { readonly id: string; readonly label: string }[] = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'max', label: 'Max' },
];

export function modeLabel(mode: string): string {
  return MODES.find((m) => m.id === mode)?.label ?? mode;
}

export function effortLabel(effort: string | null): string {
  if (!effort) return 'Default';
  return (
    EFFORTS.find((e) => e.id === effort)?.label ?? (effort === 'xhigh' ? 'Extra high' : effort)
  );
}

/** "Opus · Max effort", "Default model". */
export function modelLine(run: Pick<Run, 'model' | 'effort'>): string {
  const model = run.model || 'Default model';
  return run.effort ? `${model} · ${effortLabel(run.effort)} effort` : model;
}

export function trackerName(kind: string): 'Jira' | 'GitHub' {
  return kind === 'github' ? 'GitHub' : 'Jira';
}

/** "in Jira", "on GitHub". */
export function trackerWhere(kind: string): string {
  return kind === 'github' ? 'on GitHub' : 'in Jira';
}

/** The project or repository of an issue key, as the core finds it: `PAY` for PAY-311, `acme/web` for acme/web#412. */
export function scopeOf(key: string): string {
  const hash = key.lastIndexOf('#');
  return hash > 0 ? key.slice(0, hash) : key.slice(0, Math.max(0, key.lastIndexOf('-')));
}

/** A text as lines, with one empty line between paragraphs: rendered with interpolation, never as markup. */
export function lines(text: string | null | undefined): readonly string[] {
  return (text ?? '')
    .trim()
    .replace(/\n\s*\n+/g, '\n\n')
    .split('\n');
}

export function accountOf(
  agents: readonly DevelopmentAgent[] | null,
  agent: string,
  accountId: string,
): AgentAccount | null {
  return agents?.find((a) => a.id === agent)?.accounts.find((a) => a.id === accountId) ?? null;
}

const UNFINISHED = new Set(['starting', 'working', 'idle']);

/** Whether a run still has its agent's program: it can be answered, messaged, interrupted or stopped. */
export function active(run: Pick<Run, 'state'>): boolean {
  return UNFINISHED.has(run.state);
}

/** Includes a handed-off or ready run while GateRook is still watching its pull request. */
export function canStopRun(run: Run): boolean {
  return active(run) || ((run.state === 'ready' || run.state === 'handed-off') && !!run.watchingPullRequest);
}

/** Continue run picks up the stage after either the person or an application shutdown stopped it. */
export function canContinueStage(run: Run): boolean {
  return !!run.pipeline && (run.state === 'stopped' || run.state === 'interrupted');
}

/** Some saved sessions have a ready agent and an unfinished profiled stage after restart. */
export function pausedProfile(run: Pick<Run, 'state' | 'pipeline'>): boolean {
  return run.state === 'ready' && !!run.pipeline?.workPolicy && !['hand-off', 'close'].includes(run.pipeline.stage);
}

/** Runs shown under Tasks while the agent works or the result awaits review. */
export function inProgress(run: Pick<Run, 'state'>): boolean {
  return active(run) || run.state === 'ready';
}

const RESUMABLE = new Set(['ready', 'stopped', 'interrupted', 'failed', 'handed-off']);

/** Whether Continue run starts a run's agent again on its conversation. */
export function resumable(run: Pick<Run, 'state'>): boolean {
  return RESUMABLE.has(run.state);
}

/** Read the latest explicit limit report of this turn, even when the provider updated an older usage item. */
export function usageLimit(items: readonly RunItem[], now: number): 'account' | 'turn' | 'unknown' | null {
  let latest = 0;
  let signal: RunItem | null = null;
  for (const item of items) {
    if (item.seq <= latest) continue;
    if (item.kind === 'user' || item.kind === 'agent-switch') {
      latest = item.seq;
      signal = null;
    } else if (item.kind === 'usage' && typeof item.payload['limitReached'] === 'boolean') {
      latest = item.seq;
      signal = item.payload['limitReached'] ? item : null;
    }
  }
  if (!signal) return null;
  const reset = signal.payload['limitResetsAt'];
  if (typeof reset === 'number' && reset * 1000 <= now) return null;
  const scope = signal.payload['limitScope'];
  return scope === 'turn' || scope === 'account' ? scope : 'unknown';
}

/** What a run's status depends on; `approvals` counts its endpoint calls that wait in Approvals. */
type RunState = Pick<Run, 'state' | 'waiting' | 'needsContext' | 'pipeline'> & { readonly approvals?: number };

/** What Close waits for from the person: see `RunPipeline`. */
export type CloseWait = Extract<RunStageWait, 'merge' | 'failed' | 'environment' | 'rule' | 'retro'>;

const CLOSE_WAITS: readonly RunStageWait[] = ['merge', 'failed', 'environment', 'rule', 'retro'];

export const closeWait = (wait: RunStageWait | null): wait is CloseWait => !!wait && CLOSE_WAITS.includes(wait);

/**
 * What a run's stages wait for from the person between turns: the plan to approve, a brief, plan or report of the work
 * the agent ended its turn without, a session stopped at its usage limit, a check without a verdict, a decision after
 * the last round of checks, or on Close one of its decisions, which a handed-off run waits for too. Null while it
 * works, and for a run the person stopped.
 */
export function stageWait(run: Pick<Run, 'state' | 'pipeline'>): Exclude<RunStageWait, 'publish'> | null {
  const p = run.pipeline;
  const between = run.state === 'idle' || run.state === 'ready';
  // Close goes on after the hand-off: GateRook resumes the run for each turn it asks of the agent.
  const waiting = between ? (p?.waiting ?? null)
    : run.state === 'handed-off' && p?.stage === 'close' && closeWait(p.waiting) ? p.waiting : null;
  // The agent's turn the person asked to open the pull request is on its way: nothing for the person to answer.
  return waiting === 'publish' ? null : waiting;
}

/** The task closed: Close's own result is in, after the merge or the person's decision. Its run takes nothing more. */
export function taskClosed(run: Pick<Run, 'pipeline'> | null | undefined): boolean {
  const close = run?.pipeline?.stage === 'close' ? run.pipeline.stages.find((s) => s.id === 'close') : null;
  return close?.state === 'done';
}

/** The stages before the work: the brief, the plan and its review. */
export const planning = (stage: RunStageId): boolean =>
  stage === 'brief' || stage === 'plan' || stage === 'plan-review';

/**
 * Between turns while separate sessions work on the run, the review of its plan or the checks of its work: the run
 * waits for them, not the person.
 */
export const reviewing = (run: Pick<Run, 'pipeline'>): boolean =>
  !!run.pipeline && !run.pipeline.waiting && (run.pipeline.stage === 'plan-review' || run.pipeline.stage === 'checks');

/** What a stage's usage limit stopped: the plan's review, the checks, or the test plan the checks wait for. */
function limitLabel(p: RunPipeline): string {
  if (p.stage !== 'checks') return 'Plan review at the usage limit';
  return p.stages.some((s) => s.id === 'test-plan' && s.state === 'current')
    ? 'Test plan at the usage limit' : 'Checks at the usage limit';
}

/** What the agent ended its turn without reporting. */
const NOT_REPORTED: Readonly<Record<'brief' | 'plan' | 'work', string>> = {
  brief: 'Brief not reported',
  plan: 'Plan not reported',
  work: 'Work not reported',
};

/**
 * A run that waits for the person: a question, a request, a call in Approvals, or a turn that ended: its result to
 * review, a stage's wait (the plan to approve, a brief or plan to ask for) or the message it needs.
 */
export function needsYou(run: RunState): boolean {
  // The agent's pull request the person asked for: GateRook looks for it, as it follows a merge.
  const between = (run.state === 'idle' || run.state === 'ready') && !reviewing(run) && !following(run)
    && !['publish', 'verification', 'red'].includes(run.pipeline?.waiting ?? '');
  // Close's decisions wait for the person after the hand-off too.
  return pausedProfile(run) || between || closeWait(stageWait(run)) || (active(run) && (run.waiting !== null || !!run.approvals));
}

/**
 * On Close with no decision of the person's: the run waits for the merge, or for the agent's check on the test
 * environment or its retrospective, not for the person.
 */
const following = (run: Pick<Run, 'pipeline'>): boolean =>
  run.pipeline?.stage === 'close' && !closeWait(run.pipeline.waiting);

/** What Close waits for from the person, as Tasks says it, with the task page's alert in its tone and icon. */
const CLOSE_STATUS: Readonly<Record<CloseWait, Pick<RunStatus, 'label' | 'tone' | 'icon'>>> = {
  failed: { label: 'Close failed', tone: 'warning', icon: 'triangle-alert' },
  merge: { label: 'Mark the merge', tone: 'info', icon: 'git-merge' },
  environment: { label: 'Merged · test environment next', tone: 'info', icon: 'flask-conical' },
  rule: { label: '1 rule suggested', tone: 'brand', icon: 'lightbulb' },
  retro: { label: 'Retrospective didn’t finish', tone: 'warning', icon: 'triangle-alert' },
};

/** The runs on an account now: the ones whose agent still runs. */
export function runsOn(runs: readonly Run[] | null, accountId: string): readonly Run[] {
  return (runs ?? []).filter((r) => r.accountId === accountId && active(r));
}

/** "Free now", "1 run now", "2 runs now". */
export function runsNow(n: number): string {
  return n === 0 ? 'Free now' : `${n} ${n === 1 ? 'run' : 'runs'} now`;
}

export interface RunStatus {
  readonly label: string;
  /** Brand for a suggestion that waits for the person: the rule the retrospective suggests. */
  readonly tone: 'warning' | 'success' | 'danger' | 'neutral' | 'info' | 'brand';
  readonly icon: string | null;
  /** A badge for what waits for the person; a status dot for the rest. */
  readonly badge: boolean;
  /** Where its task page takes the person first: the request, the answer, what a stage asks, the review. */
  readonly fragment: 'tk-waiting' | 'tk-reply' | 'tk-asked' | 'tk-review' | 'tk-evidence-title' | null;
  readonly rank: number;
}

export function runStatus(run: RunState): RunStatus {
  if (active(run) && (run.waiting === 'permission' || (!run.waiting && !!run.approvals)))
    return {
      label: 'Waiting for approval',
      tone: 'warning',
      icon: 'hourglass',
      badge: true,
      fragment: 'tk-waiting',
      rank: 0,
    };
  if (active(run) && run.waiting === 'question')
    return {
      label: 'Asked a question',
      tone: 'warning',
      icon: 'message-circle-question',
      badge: true,
      fragment: 'tk-reply',
      rank: 1,
    };
  if (pausedProfile(run)) return {label: 'Run paused', tone: 'warning', icon: 'hourglass', badge: true,
    fragment: null, rank: 1};
  const waits = stageWait(run);
  if (waits === 'red' || waits === 'verification') return {
    label: waits === 'red' ? 'Reproducing the failure' : 'Verifying changes',
    tone: 'info', icon: null, badge: false, fragment: null, rank: 3,
  };
  if (waits === 'permissions' || waits === 'profile' || waits === 'test-plan') {
    return {label: waits === 'permissions' ? 'Waiting for editing permissions' : waits === 'profile' ? 'Work profile needs review'
      : 'Waiting for the executable test plan', tone: 'warning', icon: 'hourglass', badge: true, fragment: 'tk-evidence-title', rank: 1};
  }
  if (waits === 'approval')
    return {
      label: 'Plan waits for your approval',
      tone: 'warning',
      icon: 'user-check',
      badge: true,
      fragment: 'tk-asked',
      rank: 1,
    };
  if (waits === 'limit')
    return {
      label: limitLabel(run.pipeline!),
      tone: 'warning',
      icon: 'gauge',
      badge: true,
      fragment: 'tk-asked',
      rank: 1,
    };
  if (waits === 'check' || waits === 'rounds')
    return {
      label: waits === 'check' ? 'A check ended without a verdict' : `Stopped after ${run.pipeline!.round} rounds`,
      tone: 'warning',
      icon: 'triangle-alert',
      badge: true,
      fragment: 'tk-asked',
      rank: 1,
    };
  if (closeWait(waits))
    // A merge to mark can wait for the person's merge; the rest are decisions that close the task.
    return { ...CLOSE_STATUS[waits], badge: true, fragment: 'tk-asked', rank: waits === 'merge' ? 2 : 1 };
  if (waits === 'brief' || waits === 'plan' || waits === 'work')
    return {
      label: NOT_REPORTED[waits],
      tone: 'warning',
      icon: 'triangle-alert',
      badge: true,
      fragment: 'tk-asked',
      rank: 1,
    };
  const between = run.state === 'idle' || run.state === 'ready';
  const p = run.pipeline;
  // After the hand-off the run waits for the merge, then for the agent's own turns on the test environment and the
  // retrospective: none is the person's. A closed task's run is over.
  if (p?.stage === 'close' && run.state !== 'discarded' && run.state !== 'changed') {
    if (taskClosed(run)) return { label: 'Closed', tone: 'success', icon: null, badge: false, fragment: null, rank: 5 };
    if (between) return { label: 'Waits for the merge', tone: 'neutral', icon: null, badge: false, fragment: null, rank: 4 };
  }
  // The person asked the agent to open the pull request: GateRook looks for it on the run's branch.
  if (between && p?.stage === 'hand-off' && p.waiting === 'publish')
    return { label: 'Waits for the pull request', tone: 'neutral', icon: null, badge: false, fragment: null, rank: 4 };
  // The work went through its checks: the hand-off is the person's, in the alert of the task page.
  if (between && p?.stage === 'hand-off')
    return { label: 'Ready for review', tone: 'success', icon: 'circle-check', badge: true, fragment: 'tk-asked', rank: 2 };
  // Between turns before the hand-off, separate sessions review the plan or check the work, or the turn ended another
  // way (interrupted).
  if (between && p && p.stage !== 'close' && !run.needsContext)
    return reviewing(run)
      ? { label: 'Working', tone: 'success', icon: null, badge: false, fragment: null, rank: 3 }
      : { label: 'Ready for your message', tone: 'info', icon: 'message-square', badge: true, fragment: 'tk-reply', rank: 1 };
  if ((run.state === 'idle' || run.state === 'ready') && run.needsContext)
    return {
      label: 'Ready for your message',
      tone: 'info',
      icon: 'message-square',
      badge: true,
      fragment: 'tk-reply',
      rank: 1,
    };
  switch (run.state) {
    case 'idle':
    case 'ready':
      return {
        label: 'Ready for review',
        tone: 'success',
        icon: 'circle-check',
        badge: true,
        fragment: 'tk-review',
        rank: 2,
      };
    case 'starting':
      return { label: 'Starting', tone: 'info', icon: null, badge: false, fragment: null, rank: 3 };
    case 'working':
      return {
        label: 'Working',
        tone: 'success',
        icon: null,
        badge: false,
        fragment: null,
        rank: 3,
      };
    case 'failed':
      return {
        label: 'Failed',
        tone: 'danger',
        icon: 'circle-x',
        badge: true,
        fragment: null,
        rank: 4,
      };
    case 'interrupted':
      return {
        label: 'Session ended',
        tone: 'neutral',
        icon: null,
        badge: false,
        fragment: null,
        rank: 5,
      };
    case 'changed':
      return {
        label: 'Changed outside GateRook',
        tone: 'danger',
        icon: null,
        badge: false,
        fragment: null,
        rank: 5,
      };
    case 'handed-off':
      return {
        label: 'Handed off',
        tone: 'success',
        icon: null,
        badge: false,
        fragment: null,
        rank: 5,
      };
    case 'discarded':
      return {
        label: 'Discarded',
        tone: 'neutral',
        icon: null,
        badge: false,
        fragment: null,
        rank: 5,
      };
    default:
      return {
        label: 'Stopped',
        tone: 'neutral',
        icon: null,
        badge: false,
        fragment: null,
        rank: 5,
      };
  }
}

/** Those that wait for the person first (a request, a question, a review), then the newest. */
export function byUrgency(a: Run, b: Run): number {
  return runStatus(a).rank - runStatus(b).rank || b.createdAt.localeCompare(a.createdAt);
}

/** An issue's runs that aren't discarded, oldest first: its task page's tabs. */
export function runsOfIssue(runs: readonly Run[] | null, connectionId: string, key: string): readonly Run[] {
  return (runs ?? [])
    .filter((r) => r.connectionId === connectionId && r.key === key && r.state !== 'discarded')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** The run a task opens with: one that waits for the person (the most urgent first), else one that works, else the newest. */
export function openingRun(runs: readonly Run[]): Run | null {
  // Ranks 0 to 2 wait for the person and 3 works; past that only how recent a run is counts.
  const group = (r: Run): number => Math.min(runStatus(r).rank, 4);
  return [...runs].sort((a, b) => group(a) - group(b) || b.createdAt.localeCompare(a.createdAt))[0] ?? null;
}

/**
 * The run as the list has it, with what its stages left from the run's own read (`full`): the list carries the stages'
 * states, not their results or their parts (the work and each check of each round), nor the project's rules for agents
 * its retrospective's alert needs. A read of another run adds nothing.
 */
export function withResults(run: Run, full: Run | null): Run {
  if (!run.pipeline || !full?.pipeline || full.id !== run.id) return run;
  const left = new Map(full.pipeline.stages.map((s) => [s.id, s]));
  const sameRoundAndStage = full.pipeline.round === run.pipeline.round && full.pipeline.stage === run.pipeline.stage;
  let done = run.pipeline.done;
  const stages = run.pipeline.stages.map((s) => {
    const f = left.get(s.id);
    if (!f) return s;
    // Only the full read knows when the test plan finished or is still being written after skipping checks.
    const testPlan = s.id === 'test-plan' && sameRoundAndStage;
    let state = s.state;
    if ((testPlan || s.id === 'close') && state === 'current' && f.state === 'done') {
      state = 'done';
      done++;
    } else if (testPlan && state === 'done' && f.state === 'current') {
      state = 'current';
      done--;
    }
    return {
      ...s, state, summary: f.summary, rounds: f.rounds, outcome: f.outcome,
      endedAt: f.endedAt, report: f.report, approvedAt: f.approvedAt, parts: f.parts,
    };
  });
  return { ...run, projectRules: full.projectRules ?? null,
    watchingPullRequest: full.version === run.version ? full.watchingPullRequest : run.watchingPullRequest,
    pipeline: { ...run.pipeline, done, stages } };
}

/** The run an issue's task page opens with. */
export function runOfIssue(runs: readonly Run[] | null, connectionId: string, key: string): Run | null {
  return openingRun(runsOfIssue(runs, connectionId, key));
}

/** "1 of 2 runs": where a run is among its issue's runs, oldest first; null while the issue has only this one. */
export function runPosition(runs: readonly Run[] | null, run: Run): string | null {
  const all = runsOfIssue(runs, run.connectionId, run.key);
  const n = all.findIndex((r) => r.id === run.id);
  return all.length > 1 && n >= 0 ? `${n + 1} of ${all.length} runs` : null;
}

/** What a dialog about one run says of the issue's others, named by their agents. */
export function othersStay(key: string, agents: readonly string[]): string {
  if (agents.length === 1) return `${agents[0]}'s run on ${key} stays as it is.`;
  return agents.length ? `The other ${agents.length} runs on ${key} stay as they are.` : '';
}

/** An account a run can start on: its agent, and why it can't now (a usage limit, signed out), if so. */
export interface StartChoice {
  readonly agent: string;
  readonly agentName: string;
  readonly accountId: string;
  readonly accountName: string;
  readonly note: string;
  readonly unavailable: boolean;
  /** At its usage limit until this time ("16:00"). */
  readonly back: string | null;
}

/** The accounts runs can start on now: the agents GateRook runs, each of their accounts it checked. */
export function startChoices(
  agents: readonly DevelopmentAgent[] | null,
  runs: readonly Run[] | null,
  clock: (iso: string) => string,
  now: number,
): readonly StartChoice[] {
  return (agents ?? [])
    .filter((a) => a.state === 'ready')
    .flatMap((a) =>
      a.accounts
        .filter((acc) => acc.verified)
        .map((acc) => {
          const limited = !!acc.limitedUntil && Date.parse(acc.limitedUntil) > now;
          const signedOut = acc.signIn === 'notSignedIn';
          const busy = runsOn(runs, acc.id);
          return {
            agent: a.id,
            agentName: agentName(a),
            accountId: acc.id,
            accountName: acc.name,
            unavailable: limited || signedOut,
            back: limited ? clock(acc.limitedUntil!) : null,
            note: signedOut
              ? 'Sign-in needed'
              : limited
                ? `Usage limit reached, back at ${clock(acc.limitedUntil!)}`
                : busy.length === 1
                  ? `1 run now, on ${busy[0].key}`
                  : runsNow(busy.length),
          };
        }),
    );
}

/** "18 min", "1 h 5 min". */
export function took(from: string, to: string): string {
  return spent((Date.parse(to) - Date.parse(from)) / 1000);
}

/** "18 min", "1 h 5 min" of `seconds`, at least a minute. */
export function spent(seconds: number): string {
  const min = Math.max(1, Math.round(seconds / 60));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

/**
 * What a hand-off did, one step each: "Pushed x", "opened pull request #215", "commented on ORD-482", "moved it to In
 * review". The move is named only by `movedTo`, the status chosen; `fixes` is the issue the description fixes.
 */
export function handOffSteps(
  key: string,
  done: HandOffDone,
  movedTo: string | null,
  fixes: string | null,
): string[] {
  if (done.partial || (done.repositories?.length ?? 0) > 1) {
    const pushed = done.repositories?.filter((repo) => repo.pushed).length ?? 0;
    const prs = done.repositories?.filter((repo) => repo.pullRequestUrl).length ?? 0;
    return [
      `Pushed ${pushed} ${pushed === 1 ? 'repository' : 'repositories'}`,
      ...(prs ? [`linked ${prs} pull ${prs === 1 ? 'request' : 'requests'}`] : []),
      ...(done.commented ? [`commented on ${key}`] : []),
      ...(done.moved ? [`moved it to ${movedTo ?? done.moved}`] : []),
      ...(done.loggedSeconds ? [`logged ${spent(done.loggedSeconds)} of work`] : []),
    ];
  }
  const number = pullNumber(done.pullRequestUrl);
  const opened = number ? `opened pull request #${number}` : 'opened the pull request';
  return [
    `Pushed ${done.branch}`,
    // A pull request open already gets the push; only a new one is news.
    ...(done.pullRequestUrl && done.via !== 'open' ? [`${opened}${fixes ? ` that fixes ${fixes}` : ''}`] : []),
    ...(done.commented ? [`commented on ${key}`] : []),
    ...(done.moved && movedTo ? [`moved it to ${movedTo}`] : []),
    ...(done.loggedSeconds ? [`logged ${spent(done.loggedSeconds)} of work`] : []),
  ];
}

/** The same in one sentence, as the kit's toast says it: "Pushed x, opened pull request #215 and commented on ORD-482." */
export function handOffText(
  key: string,
  done: HandOffDone,
  movedTo: string | null,
  fixes: string | null,
): string {
  const message = listOf(handOffSteps(key, done, movedTo, fixes));
  return done.partial ? `${message}. Review the remaining steps and retry the hand-off.` : `${message}.`;
}

/** A hand-off that pushed and left the pull request out: it can still be opened, or the branch merged by the agent. */
export function pullRequestLeftOut(done: HandOffDone | null | undefined): boolean {
  return !!done && !done.partial && !done.pullRequestUrl && !done.compareUrl;
}

/** "214" of a pull request's address, or null when it has no number. */
export const pullNumber = (url: string | null | undefined): string | null =>
  (url && /\/pull\/(\d+)\/?$/.exec(url)?.[1]) || null;

/** What a hand-off left in its repositories: the run's record, or the Hand off stage's report of it. */
type HandedOff = Pick<HandOffDone, 'pullRequestUrl'> & Partial<Pick<HandOffDone, 'repositories'>>;

/** How many pull requests a hand-off opened or pushed to, in all its repositories. */
export function pullRequests(done: HandedOff | null | undefined): number {
  const repos = (done?.repositories ?? []).filter((x) => x.pullRequestUrl).length;
  return Math.max(repos, done?.pullRequestUrl ? 1 : 0);
}

/**
 * A finished hand-off in one line, as the Stages card says it (kit task.html): "By you · pull request #214", "By you ·
 * 2 pull requests", or "Pushed by you · no pull request yet" when the branch went out without one.
 */
export function handedOffLine(done: HandedOff): string {
  const pulls = pullRequests(done);
  if (pulls > 1) return `By you · ${pulls} pull requests`;
  if (!done.pullRequestUrl) return 'Pushed by you · no pull request yet';
  const n = pullNumber(done.pullRequestUrl);
  return `By you · ${n ? `pull request #${n}` : 'its pull request'}`;
}

/** Hand off's record of the work merged on this computer instead of handed off; null for any other hand-off. */
export function mergedHere(stage: RunStage | null | undefined): HandOffLocalReport | null {
  const report = stage?.report as Partial<HandOffLocalReport> | null | undefined;
  return report?.via === 'local' ? (report as HandOffLocalReport) : null;
}

/** "Merged by you on this computer", or by the agent that merged it with its merge tool. */
export function mergedHereLine(local: HandOffLocalReport, agent: string): string {
  return `Merged by ${local.by === 'agent' ? agent || 'the agent' : 'you'} on this computer`;
}

/** One step for each repository: "Merged pay-318-retry-webhooks into main", and where with several. */
export function mergedHereSteps(local: HandOffLocalReport): string[] {
  const several = local.merges.length > 1;
  return local.merges.map((m) =>
    `Merged ${m.branch || local.branch} into ${m.target}${several && m.folder ? ` in ${m.folder}` : ''}`);
}

/** The status a hand-off moved a Jira issue to, from its move's label ("Move to In Review"); null for any other. */
export function movedStatus(moved: string | null | undefined): string | null {
  return moved?.startsWith('Move to ') ? moved.slice('Move to '.length) || null : null;
}

export type Phase = 'start' | 'work' | 'review' | 'ended';

/**
 * Where a task is: not started, the agent at work, its turn ended (review), or the run ended. A run with stages is in
 * review only once its work is ready to hand off: before that, its stages go on between the agent's turns.
 */
export function phaseOf(run: Pick<Run, 'state' | 'pipeline'> | null): Phase {
  if (!run) return 'start';
  if (run.state === 'starting' || run.state === 'working') return 'work';
  if (run.state !== 'idle' && run.state !== 'ready') return 'ended';
  const stage = run.pipeline?.stage;
  return !stage || stage === 'hand-off' || stage === 'close' ? 'review' : 'work';
}

export interface Step {
  readonly label: string;
  readonly state: 'complete' | 'current' | 'upcoming' | 'error';
}

/**
 * The stepper: Prepare, Work, Review, Hand off, and the step the run is on. It says no more: the conversation and the
 * cards beside it say whose turn it is. A run that waits for a message is on Work.
 */
export function stepsOf(run: Run | null, awaitingMessage = false): readonly Step[] {
  const phase = awaitingMessage ? 'work' : phaseOf(run);
  // An ended run stays on Work; a handed-off one is past the last step, so every step is complete.
  const at = { start: 0, work: 1, review: 2, ended: run?.state === 'handed-off' ? 4 : 1 }[phase];
  const failed = phase === 'ended' && (run?.state === 'failed' || run?.state === 'changed');
  return ['Prepare', 'Work', 'Review', 'Hand off'].map((label, i): Step => ({
    label,
    state: i < at ? 'complete' : i > at ? 'upcoming' : failed ? 'error' : 'current',
  }));
}

// ── The conversation ─────────────────────────────────────────────────────────────────────────────────────────

const str = (p: Readonly<Record<string, unknown>>, k: string): string =>
  typeof p[k] === 'string' ? (p[k] as string) : '';
const strs = (p: Readonly<Record<string, unknown>>, k: string): readonly string[] =>
  Array.isArray(p[k]) ? (p[k] as unknown[]).filter((v): v is string => typeof v === 'string') : [];
const num = (p: Readonly<Record<string, unknown>>, k: string): number =>
  typeof p[k] === 'number' && Number.isInteger(p[k]) ? (p[k] as number) : 0;

export const fileName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export interface PermissionOption {
  readonly id: string;
  readonly label: string;
  readonly kind: string;
}

/** An answer the agent suggests, with what it means when the agent says. */
export interface QuestionOption {
  readonly label: string;
  readonly description: string;
}

/** "Checks · Question 2 of 3": a question's header and its place among those asked at once, either alone, or ''. */
export function questionMeta(q: {
  readonly header: string;
  readonly position: number;
  readonly count: number;
}): string {
  return [q.header, q.count > 1 ? `Question ${q.position} of ${q.count}` : '']
    .filter(Boolean)
    .join(' · ');
}

interface Base {
  readonly id: string;
  readonly at: string;
  readonly author?: { readonly agent: string; readonly account: string };
}

/** What went with a message: a file, a folder the agent may read, or a picture of the issue. */
export interface Attachment {
  readonly kind: 'file' | 'folder' | 'image';
  readonly name: string;
  readonly previewIndex?: number;
}

const attachmentsOf = (attachments: unknown): readonly Attachment[] =>
  Array.isArray(attachments)
    ? (attachments as Record<string, unknown>[])
        .flatMap((a, index): Attachment[] => {
          if (!a || typeof a !== 'object' || !str(a, 'name')) return [];
          const kind = str(a, 'kind');
          return [{
            kind: kind === 'folder' || kind === 'image' ? kind : 'file',
            name: str(a, 'name'),
            ...(kind === 'image' && a['preview'] === true && { previewIndex: index }),
          }];
        })
    : [];

/** A step as a phrase: what it does, and the command or the file it does it to ("Running", "npm test"). */
export interface Activity {
  readonly text: string;
  readonly code: string;
  readonly isCommand?: boolean;
}

export const going = (p: Readonly<Record<string, unknown>>): boolean =>
  str(p, 'status') === 'pending' || str(p, 'status') === 'in_progress';

/** A tool call as a phrase, in the tense of its status: "Running npm test", "Read refunds.ts". */
function stepOf(p: Readonly<Record<string, unknown>>): Activity {
  const now = going(p);
  const paths = strs(p, 'paths').map(fileName);
  const files = paths.length > 1 ? `${paths[0]} and ${paths.length - 1} more` : (paths[0] ?? '');
  const title = str(p, 'title');
  const command = str(p, 'command');
  switch (str(p, 'kind')) {
    case 'execute':
      if (command || title)
        return { text: now ? 'Running' : 'Ran', code: command || title, isCommand: true };
      break;
    case 'read':
      if (files) return { text: now ? 'Reading' : 'Read', code: files };
      break;
    case 'edit':
      if (files) return { text: now ? 'Changing' : 'Changed', code: files };
      break;
    case 'delete':
      if (files) return { text: now ? 'Deleting' : 'Deleted', code: files };
      break;
    case 'move':
      if (files) return { text: now ? 'Moving' : 'Moved', code: files };
      break;
    case 'agent':
      return { text: `${now ? 'Waiting for' : 'Heard from'} its subagent: ${title || 'a task'}`, code: '' };
  }
  return { text: title || 'A tool call', code: command, isCommand: !!command };
}

/** A subagent that works now: what it was asked to do and its latest step. */
export interface WorkingAgent {
  readonly id: string;
  readonly title: string;
  readonly now: Activity | null;
}

/** What a working agent does now: the conversation's last line while it works. */
export interface Working {
  /** The agent's program is starting: no turn yet. */
  readonly starting: boolean;
  readonly now: Activity | null;
  readonly agents: readonly WorkingAgent[];
}

/**
 * What a working agent does now, from the items of its turn in progress: its latest step (a tool call in the tense of
 * its status, or that it thinks or writes), and each subagent that still works with its own latest step.
 */
export function workingOf(items: readonly RunItem[]): Omit<Working, 'starting'> {
  const turnStart = items.reduce((start, item) =>
    item.kind === 'user' && item.payload['steered'] !== true ? item.position : start, 0);
  const agents = new Map<string, { title: string; now: Activity | null; going: boolean; reported: boolean }>();
  let now: Activity | null = null;
  for (const item of items) {
    const p = item.payload;
    if (item.kind === 'tool') {
      const of = agents.get(str(p, 'parent'));
      if (of) {
        // A subagent may keep its original call ID when it works again in a later turn.
        if (item.seq > turnStart) {
          of.now = stepOf(p);
          of.reported = true;
        }
      } else if (str(p, 'kind') === 'agent') {
        agents.set(item.itemId, {
          title: str(p, 'title') || 'A task', now: null, going: going(p), reported: item.seq > turnStart,
        });
        // While it works its own line says what happens; once it finished, the agent heard from it.
        if (item.position > turnStart) now = going(p) ? null : stepOf(p);
      } else if (item.position > turnStart) now = stepOf(p);
    } else if (item.position > turnStart && !item.done) {
      if (item.kind === 'thinking') now = { text: 'Thinking', code: '' };
      if (item.kind === 'text') now = { text: 'Writing a message', code: '' };
    }
  }
  return {
    now,
    agents: [...agents].filter(([, a]) => a.going && a.reported).map(([id, a]) => ({ id, title: a.title, now: a.now })),
  };
}

/** A subagent of the run, as its agent reported it: its task, its status, its own steps and what it answered. */
export interface Subagent {
  readonly id: string;
  readonly title: string;
  /** `pending`, `in_progress`, `completed`, `failed` or `stopped`. */
  readonly status: string;
  /** Its call's latest change: while it works, about when it started. */
  readonly at: string;
  readonly steps: readonly Activity[];
  readonly output: string;
}

/** The run's subagents in the order they started, each with the steps its agent reported under it. */
export function subagentsOf(items: readonly RunItem[]): readonly Subagent[] {
  const all = new Map<string, Subagent & { steps: Activity[] }>();
  for (const item of items) {
    if (item.kind !== 'tool') continue;
    const p = item.payload;
    const of = all.get(str(p, 'parent'));
    if (of) of.steps.push(stepOf(p));
    else if (str(p, 'kind') === 'agent')
      all.set(item.itemId, {
        id: item.itemId,
        title: str(p, 'title') || 'A task',
        status: str(p, 'status'),
        at: item.at,
        steps: [],
        output: str(p, 'output'),
      });
  }
  return [...all.values()];
}

/** One entry of the conversation, as the kit draws it; steps are what Messages only leaves out. */
export type Entry =
  | (Base & { readonly kind: 'start'; readonly text: string; readonly attachments: readonly Attachment[] })
  | (Base & {
      readonly kind: 'you';
      readonly text: string;
      readonly attachments: readonly Attachment[];
      /** While it waits: `later` waits for the end of the turn in progress. */
      readonly delivery?: 'queued' | 'later' | 'sending';
      /** A waiting message's text is only its start, from the run list, until the run's own read gives the rest. */
      readonly truncated?: boolean;
    })
  | (Base & { readonly kind: 'agent'; readonly text: string })
  | (Base & { readonly kind: 'read' | 'changed'; readonly files: readonly string[] })
  | (Base & { readonly kind: 'command'; readonly command: string; readonly status: string })
  | (Base & {
      readonly kind: 'tool';
      readonly title: string;
      readonly command: string;
      readonly status: string;
    })
  | (Base & {
      readonly kind: 'subagent';
      /** What the agent asked it to do. */
      readonly title: string;
      readonly status: string;
      /** How many steps it took, and the latest one. */
      readonly steps: number;
      readonly last: Activity | null;
    })
  | (Base & {
      readonly kind: 'permission';
      readonly itemId: string;
      /** What the request does, as the core names it: `edit`, `execute`, `switch_mode` (a plan to approve)… */
      readonly action: string;
      readonly title: string;
      readonly mcpAction: string;
      readonly command: string;
      readonly paths: readonly string[];
      /** What a file change would write, numbered from the change, not the file; null when the agent didn't say. */
      readonly change: FileDiff | null;
      readonly options: readonly PermissionOption[];
      readonly state: string;
      readonly by: string;
      readonly answer: string;
      readonly reason: string;
      /** The note the person gave the agent with a refusal, or ''. */
      readonly message: string;
      /** A request of the run's browser: the person can look at the page it is about. */
      readonly browser?: boolean;
    })
  | (Base & {
      readonly kind: 'question';
      readonly itemId: string;
      readonly text: string;
      /** The agent's short label for the question, or ''. */
      readonly header: string;
      readonly options: readonly QuestionOption[];
      /** Several options may go together: the answer names one per line. */
      readonly multiple: boolean;
      /** Its place among the questions asked at once (`position` of `count`); 0 when it was asked alone. */
      readonly position: number;
      readonly count: number;
      readonly state: string;
      /** As shown: the options picked together are comma-separated. */
      readonly answer: string;
      /** The agent asks the person to take over its browser. */
      readonly browser?: boolean;
    })
  | (Base & {
      /** A page the agent opened in its browser. */
      readonly kind: 'browser';
      readonly url: string;
      readonly title: string;
      readonly tabId: string;
    })
  | (Base & {
      readonly kind: 'notice';
      readonly level: string;
      readonly text: string;
      readonly detail?: string;
      /** On the notice of a new mode: whether it may offer to apply the mode at once. */
      readonly apply?: boolean;
    })
  | (Base & { readonly kind: 'agent-switch'; readonly text: string })
  | (Base & {
      /** A stage's event as GateRook recorded it ("Brief written"), one line of what it left, and its marker's tone. */
      readonly kind: 'stage';
      readonly text: string;
      readonly summary: string;
      readonly tone: 'success' | 'warning' | 'info';
      /** Only on a completed plan review. Older events recorded its summary without the round. */
      readonly reviewRound?: number | null;
      /** A check report's identity. Older check events recorded only the check name and count in their text. */
      readonly checkPart?: string | null;
      readonly checkRound?: number | null;
      /** Only on a reported brief. Older events omitted the questions themselves. */
      readonly briefQuestions?: readonly string[] | null;
    })
  | (Base & {
      /** GateRook's own message to the agent: what a stage's result means for it and what comes next. */
      readonly kind: 'gaterook';
      readonly text: string;
      /** While it waits for the end of the turn in progress. */
      readonly delivery?: 'later' | 'sending';
    })
  | (Base & { readonly kind: 'finished'; readonly summary?: string });

interface ReviewedPlan {
  readonly round: number;
  readonly report: PlanReviewReport;
}

type StageEvent = Extract<Entry, { kind: 'stage' }>;

function completedParts(stage: RunStage | undefined): RunStagePart[] {
  const parts = (stage?.parts ?? []).filter(p => p.part === 'main' && p.outcome === 'done').sort((a, b) => a.round - b.round);
  return parts.every((p, i) => p.round > 0 && (!i || p.round !== parts[i - 1].round)) ? parts : [];
}

/** Older events have only the summary. Pair them in order after reading the whole history, when every completion
 * fits its report, precedes the next completed round and agrees with any round explicitly recorded in the event. */
function matchesReportHistory(events: readonly StageEvent[], parts: readonly RunStagePart[]): boolean {
  return events.length === parts.length && events.every((event, i) => {
    const part = parts[i];
    const at = Date.parse(event.at);
    return (event.reviewRound == null || event.reviewRound === part.round) && part.summary === event.summary &&
      at >= Date.parse(part.endedAt ?? '') && (i + 1 === parts.length || at < Date.parse(parts[i + 1].endedAt ?? ''));
  });
}

export function legacyBriefQuestions(entries: readonly Entry[], stage: RunStage | undefined, historyLoaded: boolean): ReadonlyMap<string, readonly string[]> {
  const questions = new Map<string, readonly string[]>();
  if (!historyLoaded || stage?.id !== 'brief') return questions;
  const events = entries.filter((e): e is StageEvent => e.kind === 'stage' && e.briefQuestions !== undefined);
  if (!events.some(e => e.briefQuestions === null)) return questions;
  const parts = completedParts(stage);
  // A core without per-round brief parts still identifies the sole report of an unrevised brief.
  if (!stage.parts?.length && stage.rounds === 1 && stage.outcome === 'done' && stage.report && 'goal' in stage.report) {
    parts.push({ round: 1, part: 'main', outcome: 'done', summary: stage.summary, endedAt: stage.endedAt, report: stage.report });
  }
  if (stage.rounds !== parts.length || !matchesReportHistory(events, parts)) return questions;
  events.forEach((event, i) => {
    const report = parts[i].report;
    if (event.briefQuestions !== null || !report || !('goal' in report)) return;
    const qs = report.questions;
    if (Array.isArray(qs) && qs.every(q => typeof q === 'string' && q.trim())) questions.set(event.id, qs);
  });
  return questions;
}

/** Match a conversation event to its own verified report, including older events whose round was not recorded. */
export function planReviewReports(entries: readonly Entry[], stage: RunStage | undefined, historyLoaded: boolean): ReadonlyMap<string, ReviewedPlan> {
  const reports = new Map<string, ReviewedPlan>();
  const parts = completedParts(stage);
  if (!parts.length) return reports;
  const reviews = entries.filter((e): e is StageEvent => e.kind === 'stage' && e.reviewRound !== undefined);
  const aligned = historyLoaded && matchesReportHistory(reviews, parts);
  reviews.forEach((e, i) => {
    const part = e.reviewRound === null && aligned ? parts[i] : parts.find(p => p.round === e.reviewRound);
    const r = part?.report;
    if (!part || part.round < 1 || part.summary !== e.summary || !r || !('verdict' in r) ||
        (r.verdict !== 'blockers' && r.verdict !== 'no-blockers')) return;
    const strings = (v: unknown) => v === undefined || (Array.isArray(v) && v.every(s => typeof s === 'string'));
    if (!strings(r.blockers) || !strings(r.notes) || (r.verdict === 'blockers') !== !!r.blockers?.length) return;
    reports.set(e.id, { round: part.round, report: r });
  });
  return reports;
}

export function isStep(e: Entry): boolean {
  return (
    e.kind === 'read' ||
    e.kind === 'changed' ||
    e.kind === 'command' ||
    e.kind === 'tool' ||
    e.kind === 'subagent' ||
    // GateRook's word to the agent: the stage's own entry says what happened.
    e.kind === 'gaterook' ||
    (e.kind === 'permission' && e.by === 'mode')
  );
}

/** The agent's tool calls: what it read, changed and ran, and the other tools it used. */
export type ToolEntry = Extract<Entry, { readonly kind: 'read' | 'changed' | 'command' | 'tool' }>;

const isTool = (e: Entry): e is ToolEntry =>
  e.kind === 'read' || e.kind === 'changed' || e.kind === 'command' || e.kind === 'tool';

/** Tool calls in a row as one line of the conversation, "Read 3 files and ran 2 commands", that opens to them. */
export interface ToolRun extends Base {
  readonly kind: 'tools';
  readonly title: string;
  readonly failed: number;
  readonly steps: readonly ToolEntry[];
}

const counted = (n: number, verb: string, noun: string): string | null =>
  n === 0 ? null : n === 1 ? `${verb} a ${noun}` : `${verb} ${n} ${noun}s`;

function toolRun(steps: readonly ToolEntry[]): ToolRun {
  const files = (kind: 'read' | 'changed') =>
    new Set(steps.flatMap((s) => (s.kind === kind ? s.files : []))).size;
  const calls = (kind: 'command' | 'tool') => steps.filter((s) => s.kind === kind).length;
  const parts = [
    counted(files('read'), 'read', 'file'),
    counted(files('changed'), 'changed', 'file'),
    counted(calls('command'), 'ran', 'command'),
    counted(calls('tool'), 'used', 'tool'),
  ].filter((p) => p !== null);
  const said =
    parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? 'used a tool');
  return {
    kind: 'tools',
    id: `tools-${steps[0].id}`,
    at: steps[steps.length - 1].at,
    title: said[0].toUpperCase() + said.slice(1),
    failed: steps.filter((s) => (s.kind === 'command' || s.kind === 'tool') && s.status === 'failed')
      .length,
    steps,
  };
}

/** The conversation as it shows: the agent's tool calls in a row fold into one line that opens to them. */
export function folded(entries: readonly Entry[]): readonly (Entry | ToolRun)[] {
  const out: (Entry | ToolRun)[] = [];
  let calls: ToolEntry[] = [];
  for (const e of entries) {
    if (isTool(e)) {
      calls.push(e);
      continue;
    }
    if (calls.length) out.push(toolRun(calls));
    calls = [];
    out.push(e);
  }
  if (calls.length) out.push(toolRun(calls));
  return out;
}

/** Names that keep their capital at the start of the folded conversation's line. */
const PROPER = new Set(['GateRook', 'GitHub', 'Jira', 'Claude', 'Codex', 'Cursor', 'Antigravity', 'Copilot']);

/** "Brief written" as it reads after "Latest: ", "brief written"; a name, a key or an acronym keeps its capitals. */
function inLine(text: string, agent: string): string {
  const first = /^([A-Z][a-z]+)\b/.exec(text)?.[1];
  return !first || PROPER.has(first) || (agent && text.startsWith(agent)) ? text : text[0].toLowerCase() + text.slice(1);
}

/** What the folded conversation's line says of an entry, after "Latest: ". */
function latestText(e: Entry | ToolRun, agent: string): string {
  switch (e.kind) {
    case 'read':
    case 'changed':
    case 'command':
    case 'tool':
      return latestText(toolRun([e]), agent);
    case 'tools':
      return e.title[0].toLowerCase() + e.title.slice(1);
    case 'start':
      return 'you started the run';
    case 'you':
      return e.delivery ? 'your message waits to be sent' : `you wrote to ${agent}`;
    case 'agent':
      return `${agent} wrote`;
    case 'subagent':
      return `${agent} used a subagent`;
    case 'permission': {
      if (e.state === 'waiting') return `${agent} asked for your approval`;
      // "run a command", "change files": what it was for, when GateRook knows the kind.
      const what = ASKS[e.action];
      if (e.by === 'mode') return what ? `the mode didn’t let ${agent} ${what}` : 'the mode denied a request';
      if (e.state === 'allowed') return what ? `you let ${agent} ${what}` : `you allowed a request of ${agent}`;
      if (e.state === 'ended') return 'a request ended unanswered';
      return what ? `you didn’t let ${agent} ${what}` : `you denied a request of ${agent}`;
    }
    case 'question':
      if (e.state === 'waiting') return `${agent} asked you a question`;
      return e.state === 'answered' ? `you answered ${agent}` : 'a question ended unanswered';
    case 'browser':
      return `${agent} opened a page`;
    case 'notice':
      return inLine(lines(e.text)[0] ?? '', agent);
    case 'agent-switch':
    case 'stage':
      return inLine(e.text, agent);
    case 'gaterook':
      return `GateRook wrote to ${agent}`;
    case 'finished':
      return e.summary ? `${agent} finished, with its summary` : `${agent} finished`;
  }
}

/**
 * The folded conversation's one line (kit task.html): what its latest entry was and when, "Claude Code asked you a
 * question", "read 3 files"; while calls of the run wait in Approvals since after it, that. Null before any entry.
 */
export function latestOf(
  entries: readonly Entry[],
  agent: string,
  callsAt: string | null,
): { readonly text: string; readonly at: string } | null {
  const last = folded(entries).at(-1);
  if (callsAt && (!last || callsAt >= last.at)) return { text: 'waiting for your approval', at: callsAt };
  return last ? { text: latestText(last, agent), at: last.at } : null;
}

/** The last exchange between the person and the agent in conversation order. */
export function latestMessageOf(entries: readonly Entry[], agent: string): { author: string; text: string; at: string } | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    let author = entry.author?.agent ?? agent;
    let text: string | undefined;
    switch (entry.kind) {
      case 'you':
        if (entry.delivery) continue;
        author = 'You';
        text = entry.text;
        break;
      case 'agent':
        text = entry.text;
        break;
      case 'finished':
        text = entry.summary;
        break;
      case 'question':
        if (entry.state === 'answered' && entry.answer.trim()) {
          author = 'You';
          text = entry.answer;
        } else {
          text = entry.text;
        }
        break;
      default:
        continue;
    }
    if (text?.trim()) return { author, text: text.trim(), at: entry.at };
  }
  return null;
}

/**
 * A suggested answer as it shows. An agent marks its own pick by ending it with "(Recommended)": that becomes a
 * badge. The answer sent stays the agent's text.
 */
export function choiceOf(choice: string): { readonly label: string; readonly recommended: boolean } {
  const label = choice.replace(/\s*\(recommended\)\s*$/i, '');
  return label && label !== choice ? { label, recommended: true } : { label: choice, recommended: false };
}

const ASKS: Readonly<Record<string, string>> = {
  execute: 'run a command',
  edit: 'change files',
  delete: 'delete files',
  move: 'move files',
  read: 'read files',
  search: 'search files',
  fetch: 'fetch a page',
};

/** "Asks to run a command outside its worktree" while it waits, "Asked to …" once decided. */
export function permissionTitle(kind: string, waiting: boolean, mode: string): string {
  if (kind === 'switch_mode')
    return waiting ? 'Asks you to approve its plan' : 'Asked you to approve its plan';
  const what = ASKS[kind];
  if (!what) return waiting ? 'Asks for your permission' : 'Asked for your permission';
  return `${waiting ? 'Asks' : 'Asked'} to ${what}${mode === 'edit' ? ' outside its worktree' : ''}`;
}

const DECIDED: Readonly<Record<string, string>> = {
  allow_once: 'Allowed once',
  allow_always: 'Always allowed',
  reject_once: 'Denied',
  reject_always: 'Always denied',
};

/** "Allowed once", "Always denied": the decision on a request, by the kind of the option chosen. */
export function decisionLabel(e: {
  readonly action?: string;
  readonly options: readonly PermissionOption[];
  readonly answer: string;
  readonly state: string;
}): string {
  if (e.action === 'switch_mode') return e.state === 'allowed' ? 'Approved' : 'Sent back';
  const kind = e.options.find((o) => o.label === e.answer)?.kind;
  return (kind && DECIDED[kind]) || e.answer || (e.state === 'allowed' ? 'Allowed' : 'Denied');
}

type ConversationItem = Pick<RunItem, 'itemId' | 'kind' | 'at' | 'payload'>;

/** Keep a follow-up where it was submitted, including when its delivery overlaps the next history refresh. */
function conversationItems(items: readonly RunItem[], queue: readonly QueuedMessage[]): readonly ConversationItem[] {
  const followups: { afterSeq: number; item: ConversationItem }[] = [];
  const history: RunItem[] = [];
  for (const item of items) {
    const afterSeq = item.payload['afterSeq'];
    if (item.kind === 'user' && typeof afterSeq === 'number') {
      followups.push({ afterSeq, item: { ...item, at: str(item.payload, 'submittedAt') || item.at } });
    } else {
      history.push(item);
    }
  }
  if (queue.length) {
    const stored = new Set(items.map(item => item.itemId));
    for (const message of queue) {
      if (!stored.has(message.id)) {
        followups.push({
          afterSeq: message.afterSeq ?? Infinity,
          item: { itemId: message.id, kind: 'followup', at: message.at, payload: { ...message } },
        });
      }
    }
  }
  if (!followups.length) return items;
  followups.sort((a, b) => a.afterSeq - b.afterSeq || Date.parse(a.item.at) - Date.parse(b.item.at));
  const ordered: ConversationItem[] = [];
  let next = 0;
  for (const item of history) {
    // A streamed row keeps its position even when a later delta changes its timestamp.
    while (next < followups.length && followups[next].afterSeq < item.position) ordered.push(followups[next++].item);
    ordered.push(item);
  }
  return ordered.concat(followups.slice(next).map(f => f.item));
}

// Saved diagnostics may contain terminal hyperlinks (OSC), styling (CSI), and control characters.
const TERMINAL_CONTROL = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * The run's items as the kit's conversation: the first message starts it, reads and changes in a row become one step,
 * a subagent is one step that counts its own, and the plan, its thinking and usage stay out (the Plan card shows the
 * plan). `finished` adds the end of its turn.
 */
export function conversation(
  items: readonly RunItem[],
  mode: string,
  finished: string | null,
  agents?: readonly DevelopmentAgent[] | null,
  queue: readonly QueuedMessage[] = [],
  acceptsAnswers = true,
  summaryItemId: string | null = null,
): readonly Entry[] {
  const out: Entry[] = [];
  let summary: string | undefined;
  /** Where each subagent's entry is in `out`. */
  const subagents = new Map<string, number>();
  let started = false;
  const firstSwitch = items.find(i => i.kind === 'agent-switch')?.payload;
  const authorOf = (agent: string, account: string) => ({
    agent: clientName(agent),
    account: accountOf(agents ?? null, agent, account)?.name ?? account,
  });
  let author = firstSwitch && authorOf(str(firstSwitch, 'fromAgent'), str(firstSwitch, 'fromAccountId'));
  for (const item of conversationItems(items, queue)) {
    const p = item.payload;
    const base = { id: item.itemId, at: item.at, ...(author && { author }) };
    const last = out.at(-1);
    switch (item.kind) {
      case 'agent-switch': {
        author = authorOf(str(p, 'agent'), str(p, 'accountId'));
        out.push({ ...base, kind: 'agent-switch', text: `You switched to ${author.agent} · ${author.account}.` });
        break;
      }
      case 'user':
      case 'followup':
        if (p['by'] === 'gaterook' || p['gateRook'] === true) {
          out.push({
            ...base, kind: 'gaterook', text: str(p, 'text'),
            delivery: item.kind === 'followup' ? (p['sending'] ? 'sending' : 'later') : undefined,
          });
        } else if (item.kind === 'user' && !started) {
          out.push({ ...base, kind: 'start', text: str(p, 'text'), attachments: attachmentsOf(p['attachments']) });
          started = true;
        } else {
          out.push({
            ...base, kind: 'you', text: str(p, 'text'), attachments: attachmentsOf(p['attachments']),
            delivery: item.kind === 'followup' ? (p['sending'] ? 'sending' : p['later'] ? 'later' : 'queued') : undefined,
            truncated: item.kind === 'followup' && p['truncated'] === true || undefined,
          });
        }
        break;
      case 'text':
        if (finished && summaryItemId === item.itemId) summary = str(p, 'text');
        else out.push({ ...base, kind: 'agent', text: str(p, 'text') });
        break;
      case 'tool': {
        const kind = str(p, 'kind');
        const of = out[subagents.get(str(p, 'parent')) ?? -1];
        if (of?.kind === 'subagent') {
          out[subagents.get(str(p, 'parent'))!] = { ...of, steps: of.steps + 1, last: stepOf(p) };
          break;
        }
        if (kind === 'agent') {
          subagents.set(item.itemId, out.length);
          out.push({
            ...base,
            kind: 'subagent',
            title: str(p, 'title') || 'A task',
            status: str(p, 'status'),
            steps: 0,
            last: null,
          });
          break;
        }
        const paths = strs(p, 'paths').map(fileName);
        // A change that failed (a hook or the mode refused it) changed nothing: it shows as a call that failed.
        const changed = ['edit', 'delete', 'move'].includes(kind) && str(p, 'status') !== 'failed';
        const group = kind === 'read' ? 'read' : changed ? 'changed' : null;
        if (group && paths.length) {
          if (last?.kind === group) {
            out[out.length - 1] = {
              ...last,
              at: item.at,
              files: [...new Set([...last.files, ...paths])],
            };
          } else out.push({ ...base, kind: group, files: [...new Set(paths)] });
        } else if (kind === 'execute' && (str(p, 'command') || str(p, 'title'))) {
          out.push({
            ...base,
            kind: 'command',
            command: str(p, 'command') || str(p, 'title'),
            status: str(p, 'status'),
          });
        } else {
          out.push({
            ...base,
            kind: 'tool',
            title: str(p, 'title') || 'A tool call',
            command: str(p, 'command'),
            status: str(p, 'status'),
          });
        }
        break;
      }
      case 'permission': {
        const state = !acceptsAnswers && p['state'] === 'waiting' ? 'ended' : str(p, 'state');
        const action = str(p, 'kind');
        const paths = strs(p, 'paths');
        out.push({
          ...base,
          kind: 'permission',
          itemId: item.itemId,
          action,
          title: permissionTitle(action, state === 'waiting', mode),
          mcpAction: action === 'mcp' ? str(p, 'title') : '',
          command: str(p, 'command'),
          paths,
          change: changeOf(str(p, 'detail'), paths[0] ?? ''),
          options: Array.isArray(p['options'])
            ? (p['options'] as Record<string, unknown>[])
                .filter((o) => o && typeof o === 'object')
                .map((o) => ({ id: str(o, 'id'), label: str(o, 'label'), kind: str(o, 'kind') }))
                .filter((o) => o.id && o.label)
            : [],
          state,
          by: str(p, 'by'),
          answer: str(p, 'answer'),
          reason: str(p, 'reason'),
          message: str(p, 'message'),
          browser: /(^|@)browser-/.test(str(p, 'toolItemId')),
        });
        break;
      }
      case 'browser':
        out.push({ ...base, kind: 'browser', url: str(p, 'url'), title: str(p, 'title'), tabId: str(p, 'tabId') });
        break;
      case 'question': {
        const multiple = p['multiple'] === true;
        const choices = Array.isArray(p['choices']) ? (p['choices'] as unknown[]) : [];
        const descriptions = Array.isArray(p['descriptions']) && p['descriptions'].length === choices.length
          ? (p['descriptions'] as unknown[])
          : [];
        out.push({
          ...base,
          kind: 'question',
          itemId: item.itemId,
          text: str(p, 'text'),
          header: str(p, 'header'),
          // A description belongs to the choice at its index, also when another choice is malformed.
          options: choices.flatMap((label, i) =>
            typeof label === 'string'
              ? [{ label, description: typeof descriptions[i] === 'string' ? descriptions[i] : '' }]
              : [],
          ),
          multiple,
          position: num(p, 'position'),
          count: num(p, 'count'),
          state: !acceptsAnswers && p['state'] === 'waiting' ? 'ended' : str(p, 'state'),
          answer: multiple
            ? str(p, 'answer')
                .split('\n')
                .map((l) => l.trim())
                .filter(Boolean)
                .join(', ')
            : str(p, 'answer'),
          browser: item.itemId.includes('question:browser-takeover-'),
        });
        break;
      }
      case 'notice': {
        const text = str(p, 'text');
        // Older runs stored the last line of stderr inside the exit notice.
        const legacy = /^The agent's program ended(?: with exit code (\d+))?: ([\s\S]+)$/.exec(text);
        let summary = text;
        if (legacy) {
          summary = legacy[1] === '130'
            ? 'The agent was interrupted (exit code 130).'
            : text.slice(0, text.indexOf(':')) + '.';
        }
        const detail = str(p, 'detail') || legacy?.[2] || '';
        out.push({
          ...base,
          kind: 'notice',
          level: str(p, 'level'),
          text: summary,
          detail: detail.replace(TERMINAL_CONTROL, '').trim(),
          apply: typeof p['apply'] === 'boolean' ? p['apply'] : undefined,
        });
        break;
      }
      case 'stage': {
        const tone = str(p, 'tone');
        const text = str(p, 'text');
        out.push({
          ...base, kind: 'stage', text, summary: str(p, 'summary'),
          tone: tone === 'warning' || tone === 'info' ? tone : 'success',
          ...(p['stage'] === 'brief' && text === 'Brief written'
            ? { briefQuestions: 'questions' in p ? strs(p, 'questions').filter(q => q.trim()) : null } : {}),
          ...(p['stage'] === 'plan-review' && text === 'Plan reviewed'
            ? { reviewRound: 'reviewRound' in p ? num(p, 'reviewRound') : null } : {}),
          ...(p['stage'] === 'checks' && tone === 'warning'
            ? { checkPart: 'checkPart' in p ? str(p, 'checkPart') : null,
                checkRound: 'checkRound' in p ? num(p, 'checkRound') : null } : {}),
        });
        break;
      }
      // plan, thinking and usage: not part of the conversation.
    }
  }
  if (finished) out.push({ id: 'finished', at: finished, kind: 'finished', summary });
  return out;
}

export interface PlanStep {
  readonly text: string;
  readonly status: 'done' | 'current' | 'pending';
}

/** The agent's latest plan: its steps, how many are done, and the step it is on. */
export function planOf(
  items: readonly RunItem[],
): { readonly steps: readonly PlanStep[]; readonly done: number } | null {
  const plan = items.filter((i) => i.kind === 'plan').at(-1);
  const raw =
    plan && Array.isArray(plan.payload['steps'])
      ? (plan.payload['steps'] as Record<string, unknown>[])
      : [];
  const steps = raw
    .filter((s) => s && typeof s === 'object' && str(s, 'text'))
    .map((s): PlanStep => {
      const status = str(s, 'status');
      return {
        text: str(s, 'text'),
        status: status === 'completed' ? 'done' : status === 'in_progress' ? 'current' : 'pending',
      };
    });
  return steps.length ? { steps, done: steps.filter((s) => s.status === 'done').length } : null;
}

// ── The agent's own checks ─────────────────────────────────────────────────────────────────────────────────────

/** What a command the agent ran checks: its tests, its lint, its types or its build. */
export type OwnCheckKind = 'tests' | 'lint' | 'types' | 'build';

/** The latest run of one command that checks the work, as GateRook saw the agent run it in its worktree. */
export interface OwnCheck {
  readonly command: string;
  readonly result: 'passed' | 'failed' | 'running';
  readonly at: string;
  /** When the command failed before this pass, as a test written before the change does; null otherwise. */
  readonly failedAt: string | null;
}

/** The commands of one kind, the latest first, and how many more the conversation has. */
export interface OwnChecks {
  readonly kind: OwnCheckKind;
  readonly label: string;
  readonly runs: readonly OwnCheck[];
  readonly more: number;
}

const OWN_CHECKS: readonly { readonly kind: OwnCheckKind; readonly label: string }[] = [
  { kind: 'tests', label: 'Tests' },
  { kind: 'lint', label: 'Lint' },
  { kind: 'types', label: 'Types' },
  { kind: 'build', label: 'Build' },
];

/** Commands of a kind shown in the stage's card; the conversation has the rest. */
const OWN_CHECKS_SHOWN = 3;

const TEST_TOOLS = new Set([
  'jest', 'vitest', 'pytest', 'py.test', 'mocha', 'karma', 'rspec', 'phpunit', 'ctest', 'tox', 'nox', 'ava', 'unittest',
  'pest', 'behave', 'cucumber-js',
]);
const LINT_TOOLS = new Set([
  'eslint', 'flake8', 'pylint', 'golangci-lint', 'ktlint', 'detekt', 'stylelint', 'rubocop', 'shellcheck', 'hadolint',
  'oxlint', 'swiftlint', 'ruff', 'markdownlint', 'yamllint', 'phpstan', 'phpcs', 'credo',
]);
const TYPE_TOOLS = new Set(['mypy', 'pyright', 'vue-tsc', 'pyre', 'flow']);

/** A script's or a target's name as a kind: `test:unit`, `e2e`, `lint`, `typecheck`, `build:prod`. */
function namedKind(name: string): OwnCheckKind | null {
  const has = (words: string): boolean => new RegExp(`(^|[:._-])(${words})([:._-]|$)`).test(name);
  if (has('test|tests|spec|specs|e2e|unit|integration|integrationTest')) return 'tests';
  if (has('typecheck|type-check|types|tsc|check-types')) return 'types';
  if (has('lint|eslint|stylelint|format-check|fmt-check')) return 'lint';
  if (has('build|compile|assemble|bundle')) return 'build';
  return null;
}

/** A program that only tests, lints or checks types. */
const toolKind = (tool: string): OwnCheckKind | null =>
  TEST_TOOLS.has(tool) ? 'tests' : LINT_TOOLS.has(tool) ? 'lint' : TYPE_TOOLS.has(tool) ? 'types' : null;

/** What one command of a line checks, by its program and its first word after it; null for anything else. */
function commandKind(line: string): OwnCheckKind | null {
  let w = line.trim().split(/\s+/).filter(Boolean);
  // Assignments and wrappers that run the command after them: `CI=1`, `env`, `time`, `timeout 300`, `npx -y`,
  // `pnpm exec`, `uv run`, `poetry run`, `bundle exec`, `python -m`.
  for (;;) {
    const [first = '', second = ''] = w;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first) || ['env', 'time', 'command', 'nice', 'xvfb-run'].includes(first)) {
      w = w.slice(1);
    } else if (first === 'timeout') {
      w = w.slice(/^\d/.test(second) ? 2 : 1);
    } else if (['npx', 'bunx', 'pnpx'].includes(first)) {
      w = w.slice(1);
      while (w[0]?.startsWith('-')) w = w.slice(1);
    } else if ((['npm', 'pnpm', 'yarn'].includes(first) || first === 'bundle') && second === 'exec') {
      w = w.slice(2);
    } else if (['uv', 'poetry', 'pipenv', 'pdm', 'hatch'].includes(first) && second === 'run') {
      w = w.slice(2);
    } else if (/^python(\d(\.\d+)?)?$/.test(first) && second === '-m') {
      w = w.slice(2);
    } else {
      break;
    }
  }
  if (!w.length) return null;
  const tool = w[0].split('/').pop()!.replace(/\.(cmd|bat|exe|sh)$/, '');
  // A script of the project's own: `./scripts/run-tests.sh`, `./build.sh`; never the shell's `test -f`.
  if (/\.sh$/.test(w[0])) return namedKind(tool);
  const raw = w.slice(1);
  const args = raw.filter((a) => !a.startsWith('-'));
  const sub = args[0] ?? '';
  const known = toolKind(tool);
  if (known) return known;
  switch (tool) {
    case 'npm':
      if (sub === 'test' || sub === 't') return 'tests';
      return sub === 'run' || sub === 'run-script' ? namedKind(args[1] ?? '') : null;
    case 'pnpm':
    case 'yarn':
    case 'bun': {
      if (tool === 'bun' && sub === 'test') return 'tests';
      // A script of package.json, or a program of the project's: `yarn test:unit`, `pnpm vitest run`.
      const target = sub === 'run' ? (args[1] ?? '') : sub;
      return toolKind(target) ?? namedKind(target);
    }
    case 'ng':
    case 'nx': {
      // `nx run web:test`: the target after the project.
      const target = sub === 'run' ? (args[1] ?? '').split(':').pop()! : sub;
      return namedKind(target);
    }
    case 'go':
      return sub === 'test' ? 'tests' : sub === 'vet' ? 'lint' : sub === 'build' ? 'build' : null;
    case 'cargo':
      return sub === 'test' || sub === 'nextest' ? 'tests' : sub === 'clippy' ? 'lint' : sub === 'check' ? 'types'
        : sub === 'build' ? 'build' : null;
    case 'dotnet':
    case 'swift':
    case 'bazel':
    case 'mix':
      return sub === 'test' ? 'tests' : sub === 'build' || sub === 'compile' ? 'build' : null;
    case 'deno':
      return sub === 'test' ? 'tests' : sub === 'lint' ? 'lint' : sub === 'check' ? 'types' : null;
    case 'node':
      return raw.includes('--test') ? 'tests' : null;
    case 'playwright':
      return sub === 'test' ? 'tests' : null;
    case 'cypress':
      return sub === 'run' ? 'tests' : null;
    case 'tsc':
      return raw.includes('--noEmit') ? 'types' : 'build';
    case 'biome':
      return ['lint', 'check', 'ci'].includes(sub) ? 'lint' : null;
    case 'prettier':
      return raw.includes('--check') ? 'lint' : null;
    case 'rake':
    case 'rails':
      return sub === 'test' || sub === 'spec' ? 'tests' : null;
    case 'make':
      return sub ? namedKind(sub) : 'build';
    case 'mvn':
    case 'mvnw': {
      const skips = raw.some((a) => /^-D(skipTests|maven\.test\.skip)(=true)?$/.test(a));
      if (!skips && args.some((a) => ['test', 'verify', 'integration-test'].includes(a))) return 'tests';
      if (args.some((a) => /:(check|checkstyle|spotless|pmd)/.test(a))) return 'lint';
      return args.some((a) => ['compile', 'package', 'install', 'verify', 'test-compile'].includes(a)) ? 'build' : null;
    }
    case 'gradle':
    case 'gradlew': {
      // `:payments:test`: the task after its project.
      const tasks = args.map((a) => a.split(':').pop()!);
      if (tasks.some((t) => /^(test|check|integrationTest|[a-z]+Test)$/.test(t))) return 'tests';
      if (tasks.some((t) => /^(lint|ktlintCheck|detekt|spotlessCheck|checkstyle\w*)$/.test(t))) return 'lint';
      return tasks.some((t) => /^(build|assemble\w*|compile\w*|jar)$/.test(t)) ? 'build' : null;
    }
    default:
      return null;
  }
}

/** What a command line checks: its tests before its types, lint or build, as `npm run lint && npm test` tests. */
export function checkKindOf(command: string): OwnCheckKind | null {
  const kinds = command.split(/&&|\|\||;|\|/).map(commandKind);
  return OWN_CHECKS.find((c) => kinds.includes(c.kind))?.kind ?? null;
}

/**
 * The commands that check the work, from the conversation since `since` (the round's start): by kind, each command's
 * latest result, and when it failed first when it passed after failing. GateRook's own record: what it saw run.
 */
export function ownChecksOf(entries: readonly Entry[], since: string | null = null): readonly OwnChecks[] {
  const runs = new Map<string, { kind: OwnCheckKind; runs: { result: OwnCheck['result']; at: string }[] }>();
  for (const e of entries) {
    // A command that waits for the person's permission hasn't run yet.
    if (e.kind !== 'command' || e.status === 'pending' || (since && e.at < since)) continue;
    const kind = checkKindOf(e.command);
    if (!kind) continue;
    const result = e.status === 'failed' ? 'failed' : e.status === 'completed' ? 'passed' : 'running';
    const seen = runs.get(e.command) ?? { kind, runs: [] };
    seen.runs.push({ result, at: e.at });
    runs.set(e.command, seen);
  }
  const latest = [...runs.entries()].map(([command, c]): OwnCheck & { kind: OwnCheckKind } => {
    const last = c.runs[c.runs.length - 1];
    return { kind: c.kind, command, result: last.result, at: last.at, failedAt: failedFirst(c.runs) };
  }).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return OWN_CHECKS.flatMap(({ kind, label }) => {
    const all = latest.filter((x) => x.kind === kind).map(({ kind: _, ...x }) => x);
    return all.length ? [{ kind, label, runs: all.slice(0, OWN_CHECKS_SHOWN), more: Math.max(0, all.length - OWN_CHECKS_SHOWN) }] : [];
  });
}

/** When the failures before a command's latest pass began; null when its latest run didn't pass after a failure. */
function failedFirst(runs: readonly { readonly result: OwnCheck['result']; readonly at: string }[]): string | null {
  if (runs[runs.length - 1]?.result !== 'passed') return null;
  let i = runs.length - 2;
  while (i >= 0 && runs[i].result !== 'failed') i--;
  if (i < 0) return null;
  while (i > 0 && runs[i - 1].result === 'failed') i--;
  return runs[i].at;
}

// ── Diffs ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** A request's change as a file's diff, with the lines it adds and removes. */
function changeOf(detail: string, path: string): FileDiff | null {
  if (!detail) return null;
  const lines = diffLines(detail);
  return {
    path,
    from: null,
    status: 'modified',
    binary: false,
    protectedPlace: false,
    patch: detail,
    insertions: lines.filter((l) => l.kind === 'add').length,
    deletions: lines.filter((l) => l.kind === 'del').length,
  };
}

/** A changed file with its part of the run's unified diff; null when the diff was cut before it. */
export interface FileDiff extends ChangedFile {
  readonly patch: string | null;
}

export function matchingFiles<T extends ChangedFile>(files: readonly T[], query: string): readonly T[] {
  const path = query.toLowerCase();
  return path ? files.filter(file => file.path.toLowerCase().includes(path)) : files;
}

/** The run's unified diff cut into its files, matched to the core's list by path. */
export function filesOf(diff: RunDiff | null): readonly FileDiff[] {
  if (!diff) return [];
  const patches = new Map<string, string>();
  const ranges = diff.repositoryPatches?.length
    ? diff.repositoryPatches
    : [{ prefix: '', offset: 0, length: diff.diff.length }];
  for (const { prefix, offset, length } of ranges) {
    const section = diff.diff.slice(offset, offset + length);
    for (const part of section.split(/^(?=diff --git )/m)) {
      const path = patchPath(part);
      if (path === null) continue;
      const name = prefix ? prefix + '/' + path : path;
      if (!patches.has(name)) patches.set(name, part);
    }
  }
  return diff.files.map((f) => ({ ...f, patch: patches.get(f.path) ?? null }));
}

/** The new path of a file's part: from `+++ b/`, `--- a/` (deleted), a rename or copy, else the header. */
function patchPath(part: string): string | null {
  if (!part.startsWith('diff --git ')) return null;
  const lines = part.split('\n');
  const after = (prefix: string): string | null => {
    const l = lines.find((x) => x.startsWith(prefix));
    return l ? l.slice(prefix.length).replace(/\t$/, '') : null;
  };
  const head = lines[0].slice('diff --git '.length);
  // "a/<path> b/<path>": the same path twice when nothing was renamed, spaces and all.
  const half = (head.length - 5) / 2;
  const same =
    Number.isInteger(half) && half > 0 && head.startsWith('a/') && head.slice(half + 2, half + 5) === ' b/'
      ? head.slice(2, half + 2)
      : null;
  return after('+++ b/') ?? after('--- a/') ?? after('rename to ') ?? after('copy to ') ?? same;
}

export interface DiffLine {
  readonly kind: 'hunk' | 'context' | 'del' | 'add';
  readonly old: number | null;
  readonly new: number | null;
  readonly text: string;
}

/** A unified diff's lines with their numbers; the file headers are left out. */
export function diffLines(patch: string | null | undefined): readonly DiffLine[] {
  const out: DiffLine[] = [];
  const lines = (patch ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  let inHunk = false;
  let oldNo = 0;
  let newNo = 0;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      inHunk = true;
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      out.push({ kind: 'hunk', old: null, new: null, text: line });
    } else if (!inHunk || line.startsWith('\\')) {
      continue;
    } else if (line.startsWith('-'))
      out.push({ kind: 'del', old: oldNo++, new: null, text: line.slice(1) });
    else if (line.startsWith('+'))
      out.push({ kind: 'add', old: null, new: newNo++, text: line.slice(1) });
    else out.push({ kind: 'context', old: oldNo++, new: newNo++, text: line.slice(1) });
  }
  return out;
}
