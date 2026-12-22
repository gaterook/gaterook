import { AgentAccount, ChangedFile, DevelopmentAgent, QueuedMessage, Run, RunDiff, RunItem, RunMode, RunPlan } from '../../core/api/development.api';
import { agentName } from '../agents/agents.data';
import { clientName } from '../../kit/elements/shared/client-mark';
import { cursorModelLabel } from './cursor-model';

/** The modes in the kit's order: the label, the start review's hint, and the Run card's sentence. */
export const MODES: readonly {
  readonly id: RunMode;
  readonly label: string;
  readonly hint: string;
  readonly sentence: string;
}[] = [
  {
    id: 'ask',
    label: 'Ask me',
    hint: 'Asks before each command and each file it changes.',
    sentence: 'Ask me. Review commands, file changes and ticket comments here.',
  },
  {
    id: 'edit',
    label: 'Edit in its worktree',
    hint: 'Edits files in its worktree. Git writes to protected metadata can ask for approval.',
    sentence: 'Edit in its worktree. The agent can also post ticket comments.',
  },
  {
    id: 'bypass',
    label: 'Bypass permissions',
    hint: 'Runs ordinary commands without asking, including outside its worktree.',
    sentence: 'Bypass permissions. The agent can run commands outside its worktree.',
  },
];

export const EFFORTS: readonly { readonly id: string; readonly label: string }[] = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra high' },
  { id: 'max', label: 'Max' },
];

/** The levels a task offers for every model. */
export const TASK_LEVELS: readonly string[] = EFFORTS.map(effort => effort.id);

export function modeLabel(mode: string): string {
  return MODES.find((m) => m.id === mode)?.label ?? mode;
}

export function effortLabel(effort: string | null): string {
  if (!effort) return 'Default';
  return EFFORTS.find((e) => e.id === effort)?.label ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}

/** "Opus · Max effort", "Default model". */
export function modelLine(run: Pick<Run, 'model' | 'effort'> & { agent?: string }): string {
  const model = (run.agent === 'cursor' && run.model ? cursorModelLabel(run.model) : run.model) || 'Default model';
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


export function canStopRun(run: Run): boolean {
  return active(run);
}

/** Runs shown under Tasks while the agent works or the result awaits review. */
export function inProgress(run: Pick<Run, 'state'>): boolean {
  return active(run) || run.state === 'ready';
}

const RESUMABLE = new Set(['ready', 'stopped', 'interrupted', 'failed']);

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
type RunState = Pick<Run, 'state' | 'waiting' | 'needsContext' | 'plan' | 'background' | 'replySolved' | 'mergeQueue'> & { readonly approvals?: number };

/**
 * Whether the agent's turn ended while work it left running in the background goes on: its program goes on by itself
 * when that work ends, so the run waits for the work, not for the person. A ready run's program has ended, and that
 * work with it.
 */
export function inBackground(run: Pick<Run, 'state' | 'background'>): boolean {
  return run.state === 'idle' && (run.background ?? 0) > 0;
}

/**
 * Whether one step of the person's is pending on this run: an answer, an approval, or finished work to hand off.
 * A question or an approval stops the run until it is answered, whatever the issue's status. Finished work waits for a
 * hand-off only while the issue isn't done, and a new agent that waits for its first message waits for nothing in
 * particular.
 */
export function needsYou(run: RunState): boolean {
  return needsYouOn(run, false);
}

/** {@link needsYou} for a run whose issue's status is known: done or not. */
export function needsYouOn(run: RunState, issueDone: boolean): boolean {
  if (active(run) && (run.waiting !== null || !!run.approvals)) return true;
  // The queue and background work continue without another decision.
  if (run.mergeQueue || inBackground(run)) return false;
  return (run.state === 'idle' || run.state === 'ready') && !run.needsContext && !run.replySolved && !issueDone;
}

/** Whether the agent finished and its work waits for a review: Ready for review. */
export function awaitsReview(run: RunState): boolean {
  return runStatus(run).fragment === 'tk-review';
}

/** The ticket tracks finished work and replies the person has already dealt with. */
export function settled(run: RunState): boolean {
  return !!runStatus(run).settled;
}

/**
 * Whether the run stops until the person answers it: an approval, a question, or the reply its agent waits for with
 * steps of its plan left. Finished work waiting for a review doesn't count, since its ticket keeps track of it.
 */
export function waitsForYou(run: RunState): boolean {
  return needsYou(run) && !awaitsReview(run);
}

/** Whether the run waits for the person or its agent works: the runs Agents at work lists. */
export function atWork(run: RunState): boolean {
  return inProgress(run) && !settled(run);
}

/** The runs keeping this account busy. An idle chat can stay open after its work ends. */
export function runsOn(runs: readonly Run[] | null, accountId: string): readonly Run[] {
  return (runs ?? []).filter((r) => {
    if (r.accountId !== accountId || !active(r)) return false;
    if (r.state !== 'idle') return true;
    return r.pendingWork ?? (!!r.waiting || !!r.approvals || !!r.queue?.length || inBackground(r));
  });
}

/** "Free now", "1 run now", "2 runs now". */
export function runsNow(n: number): string {
  return n === 0 ? 'Free now' : `${n} ${n === 1 ? 'run' : 'runs'} now`;
}

export interface RunStatus {
  readonly label: string;
  /** This turn no longer belongs in Agents at work. */
  readonly settled?: boolean;
  readonly tone: 'warning' | 'success' | 'danger' | 'neutral' | 'info' | 'brand';
  readonly icon: string | null;
  /** A badge for what waits for the person; a status dot for the rest. */
  readonly badge: boolean;
  /** Where its task page takes the person first: the request, the reply or the completed work. */
  readonly fragment: 'tk-waiting' | 'tk-reply' | 'tk-review' | null;
  readonly rank: number;
}

export function runStatus(run: RunState, issueDone = false): RunStatus {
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
  if (run.mergeQueue && (run.state === 'idle' || run.state === 'ready'))
    return { label: 'In merge queue', tone: 'info', icon: 'git-merge', badge: false, fragment: null, rank: 3 };
  if (inBackground(run))
    return { label: 'Working in the background', tone: 'success', icon: null, badge: false, fragment: null, rank: 3 };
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
      if (run.replySolved)
        return { label: 'Solved', tone: 'success', icon: 'circle-check', badge: false, fragment: null, rank: 4, settled: true };
      if (phaseOf(run) === 'work')
        return { label: 'Waiting for your reply', tone: 'info', icon: 'message-square', badge: true, fragment: 'tk-reply', rank: 1 };
      if (issueDone)
        return { label: 'Completed', tone: 'success', icon: 'circle-check', badge: false, fragment: null, rank: 4, settled: true };
      return {
        label: 'Ready for review',
        settled: true,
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
  readonly lastUsed?: boolean;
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
            lastUsed: acc.lastUsed,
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

/** "214" of a pull request's address, or null when it has no number. */
export const pullNumber = (url: string | null | undefined): string | null =>
  (url && /\/pull\/(\d+)\/?$/.exec(url)?.[1]) || null;

export type Phase = 'start' | 'work' | 'review' | 'ended';


export function phaseOf(run: Pick<Run, 'state' | 'needsContext' | 'plan' | 'background'> | null,
  progress: Pick<RunPlan, 'done' | 'total'> | null | undefined = run?.plan): Phase {
  if (!run) return 'start';
  if (run.state === 'starting' || run.state === 'working' || inBackground(run)) return 'work';
  if (run.state !== 'idle' && run.state !== 'ready') return 'ended';
  return run.needsContext || (progress && progress.done < progress.total) ? 'work' : 'review';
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
  if (title === 'gaterook_tickets: wait_for_merge' || title === 'mcp__gaterook_tickets__wait_for_merge')
    return { text: now ? 'Waiting for a merge update' : 'Received a merge update', code: '' };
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
      readonly action: string;
      readonly title: string;
      readonly mcpAction: string;
      readonly command: string;
      /** Cursor can describe an action in the permission title alone, even for "other" tools. */
      readonly fallbackTitle: string;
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
      /** Whether the provider accepts a written alternative to its choices. Older questions omit the flag. */
      readonly allowOther?: boolean;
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
      /** An instruction sent to the agent by GateRook. */
      readonly kind: 'gaterook';
      readonly text: string;
      /** While it waits for the end of the turn in progress. */
      readonly delivery?: 'later' | 'sending';
    })
  | (Base & {
      readonly kind: 'finished';
      readonly summary?: string;
      /** The turn ended with its plan unfinished, at this step ('' when none is current): it waits for a reply. */
      readonly open?: string;
      /** The turn ended while work the agent left running in the background goes on: it goes on by itself. */
      readonly background?: true;
    });

export function isStep(e: Entry): boolean {
  return (
    e.kind === 'read' ||
    e.kind === 'changed' ||
    e.kind === 'command' ||
    e.kind === 'tool' ||
    e.kind === 'subagent' ||
    // Internal instructions can be folded with the other activity.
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
  const kind = e.options.find((o) => o.label === e.answer)?.kind;
  return (kind && DECIDED[kind]) || e.answer || (e.state === 'allowed' ? 'Allowed' : 'Denied');
}

type ConversationItem = Pick<RunItem, 'itemId' | 'kind' | 'at' | 'payload'> & { readonly done?: boolean };

/** Only the first task in a merge group gets an agent turn. Every participant records the approval. */
function mergeApproved(item: ConversationItem): boolean {
  return item.kind === 'notice' && item.itemId.startsWith('merge-queue-approved-');
}

export interface ChatQuestion {
  readonly title: string;
  readonly options: readonly string[];
}

export interface ChatQuestions {
  readonly itemId: string;
  readonly questions: readonly ChatQuestion[];
  readonly body: string;
}

/** A refresh can rebuild the prompt, or replace the questions on the same conversation item. */
export function sameChatQuestions(a: ChatQuestions, b: ChatQuestions | null): boolean {
  return a === b || (a.itemId === b?.itemId && a.body === b.body && a.questions.length === b.questions.length &&
    a.questions.every((q, i) => q.title === b.questions[i].title && q.options.length === b.questions[i].options.length &&
      q.options.every((option, j) => option === b.questions[i].options[j])));
}

export function quotedQuestion(title: string): string {
  return title.split(/\r?\n/).map(line => '> ' + line).join('\n') + '\n\n';
}

/**
 * A nonblocking question is answered by an ordinary message. Codex and Cursor offer suggested answers in chat;
 * Claude Code uses AskUserQuestion, which pauses for a dedicated answer form. Stop offering once the person replies.
 */
export function chatQuestions(items: readonly RunItem[], queue: readonly QueuedMessage[], run: Run,
  structuredOnly = false): ChatQuestions | null {
  if (run.agent !== 'codex' && run.agent !== 'cursor') return null;
  const ordered = conversationItems(items, queue);
  for (let i = ordered.length - 1; i >= 0; i--) {
    const item = ordered[i];
    const p = item.payload;
    if (item.kind === 'user' || item.kind === 'followup') {
      if (p['by'] === 'gaterook' || p['gateRook'] === true) continue;
      return null;
    }
    if (item.kind === 'question' || item.kind === 'permission' || item.kind === 'agent-switch' || mergeApproved(item)) return null;
    if (item.kind !== 'text') continue;
    const generation = Number(/^(\d+)@/.exec(item.itemId)?.[1] ?? 0);
    if (generation !== (run.agentGeneration ?? 0)) return null;
    const text = str(p, 'text').trim();
    if ('questions' in p) {
      const raw = p['questions'];
      if (!item.done || !Array.isArray(raw) || !raw.length || raw.length > 8) return null;
      const questions: ChatQuestion[] = [];
      let length = 0;
      for (const q of raw) {
        if (!q || typeof q.title !== 'string' || !q.title.trim() || !Array.isArray(q.options) || q.options.length > 16 ||
            !q.options.every((s: unknown) => typeof s === 'string' && s.trim())) return null;
        length += q.title.length + q.options.join('').length;
        if (length > 10_000) return null;
        questions.push({ title: q.title, options: q.options });
      }
      // Codex may echo all questions or only the first title. Keep the preamble above the current step.
      let body = text.replaceAll('\r\n', '\n');
      for (let i = questions.length - 1; i >= 0; i--) {
        const q = questions[i];
        const title = q.title.replaceAll('\r\n', '\n');
        const list = [title, ...q.options.map(s => '- ' + s)].join('\n').replaceAll('\r\n', '\n');
        const echo = [list, title].find(s => body === s || body.endsWith('\n' + s));
        if (echo) body = body.slice(0, -echo.length).trimEnd();
      }
      return { itemId: item.itemId, questions, body };
    }
    if (structuredOnly || !item.done || text.length > 10_000) continue;
    // Earlier Codex app-servers: a call-ID text item with the title first and plain bullet labels only.
    if (run.agent === 'codex') {
      if (!/^(?:\d+@)?call_[\w-]+$/.test(item.itemId)) continue;
      const [title, ...rest] = text.split(/\r?\n/);
      if (/^[\p{L}\p{N}].*[?？]$/u.test(title) && rest.length >= 2 && rest.length <= 16 &&
          rest.every(line => /^- [\p{L}\p{N}][^\r\n]*$/u.test(line))) {
        return { itemId: item.itemId, questions: [{ title, options: rest.map(line => line.slice(2).trim()) }], body: '' };
      }
      continue;
    }
    // Cursor can include several lists of choices in a single message.
    const parsed = parseChatChoices(text);
    if (parsed) return { itemId: item.itemId, ...parsed };
  }
  return null;
}

/** What a ticket is ready for when its agent offers next steps (`suggest_next_steps`), as the chat names it. */
const NEXT_STAGES: ReadonlyMap<string, string> = new Map([
  ['test', 'Ready for testing'],
  ['review', 'Ready for review'],
  ['stage', 'Ready for staging'],
  ['prod', 'Ready for production'],
  ['done', 'Ready to close'],
]);

/** The most next steps an agent offers at once (`RunService.MAX_NEXT_STEPS`). */
const MAX_NEXT_STEPS = 4;

/** A next step: its label is the message a click sends, the detail says what it does. */
export interface NextStep {
  readonly label: string;
  readonly detail: string;
}

export interface NextSteps {
  readonly itemId: string;
  /** What the ticket is ready for: "Ready for review". */
  readonly stage: string;
  readonly question: string;
  readonly steps: readonly NextStep[];
}

/**
 * The next steps the run's current agent offered at a new stage of its ticket (`suggest_next_steps`), whichever agent
 * it is, until anything is sent after them: the person's message, one GateRook sent for them, or another agent.
 */
export function nextSteps(items: readonly RunItem[], queue: readonly QueuedMessage[], run: Run): NextSteps | null {
  const ordered = conversationItems(items, queue);
  for (let i = ordered.length - 1; i >= 0; i--) {
    const item = ordered[i];
    if (item.kind === 'user' || item.kind === 'followup' || item.kind === 'agent-switch' || mergeApproved(item)) return null;
    if (item.kind !== 'next-steps') continue;
    const p = item.payload;
    const stage = NEXT_STAGES.get(str(p, 'stage'));
    const actions = p['actions'];
    if (!stage || p['agentGeneration'] !== (run.agentGeneration ?? 0) || !Array.isArray(actions) ||
        actions.length > MAX_NEXT_STEPS) return null;
    const steps = (actions as unknown[]).flatMap((a): NextStep[] => {
      if (!a || typeof a !== 'object') return [];
      const fields = a as Readonly<Record<string, unknown>>;
      return str(fields, 'label').trim() ? [{ label: str(fields, 'label'), detail: str(fields, 'detail') }] : [];
    });
    return steps.length ? { itemId: item.itemId, stage, question: str(p, 'title'), steps } : null;
  }
  return null;
}

/** Each question title ends in ? and has two to sixteen bullet or numbered options. */
export function parseChatChoices(text: string): Pick<ChatQuestions, 'questions' | 'body'> | null {
  const lines = text.split(/\r?\n/);
  const questions: ChatQuestion[] = [];
  let body = '';
  for (let i = 0; i < lines.length; i++) {
    const title = lines[i].trim();
    if (!/^[\p{L}\p{N}].*[?？]$/u.test(title)) continue;
    const options: string[] = [];
    let j = i + 1;
    for (; j < lines.length && options.length < 16; j++) {
      const line = lines[j].trim();
      if (!line) {
        if (options.length) break;
        continue;
      }
      const option = /^[-*•]\s+(.+)$/u.exec(line)?.[1]?.trim()
        ?? /^\d+[.)]\s+(.+)$/u.exec(line)?.[1]?.trim();
      // Labels may start with markdown wrappers (`code`, **bold**) before the first letter.
      if (!option || !/^[\p{L}\p{N}`*_]/u.test(option)) break;
      options.push(option);
    }
    if (options.length < 2) continue;
    if (questions.length === 8) return null;
    // Keep only the preamble as body; trailing "Reply with 1 or 2" is replaced by the buttons.
    if (!questions.length) body = lines.slice(0, i).join('\n').trim();
    questions.push({ title, options });
    i = j - 1;
  }
  return questions.length ? { questions, body } : null;
}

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
 * plan). `finished` adds the end of its turn, and `open` the plan step that turn left for the person's reply.
 */
export function conversation(
  items: readonly RunItem[],
  mode: string,
  finished: string | null,
  agents?: readonly DevelopmentAgent[] | null,
  queue: readonly QueuedMessage[] = [],
  acceptsAnswers = true,
  summaryItemId: string | null = null,
  open?: string,
  background = false,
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
        const title = str(p, 'title');
        const command = str(p, 'command');
        const paths = strs(p, 'paths');
        out.push({
          ...base,
          kind: 'permission',
          itemId: item.itemId,
          action,
          title: permissionTitle(action, state === 'waiting', mode),
          mcpAction: action === 'mcp' ? title : '',
          command,
          fallbackTitle: action !== 'mcp' && !command ? title : '',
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
          ...(choices.length && typeof p['allowOther'] === 'boolean' ? { allowOther: p['allowOther'] } : {}),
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
      // plan, thinking and usage: not part of the conversation.
    }
  }
  if (finished) out.push({ id: 'finished', at: finished, kind: 'finished', summary, ...(open !== undefined && { open }),
    ...(background && { background: true as const }) });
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
