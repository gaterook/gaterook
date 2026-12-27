import type { Run } from '../model';
import { agentName } from '../parts';
import type { Issue } from '../tickets/tickets-store';

/** Where a task stands. The sidebar, the lists and the heading of a task all use this scale. */
export const stages = ['To do', 'In progress', 'In review', 'Merged', 'Done'] as const;
export type Stage = (typeof stages)[number];
/** The groups of a list. What waits for the person stands above every stage. */
export const groups = ['Needs you', 'In progress', 'In review', 'Merged', 'To do', 'Done'] as const;
export type Group = (typeof groups)[number];

/** The icon and the tone of each group. */
export const looks: Readonly<Record<Group, readonly [icon: string, tone: string]>> = {
  'Needs you': ['circle-help', 'warning'],
  'In progress': ['circle-dot-dashed', 'info'],
  'In review': ['git-pull-request', 'brand'],
  Merged: ['git-merge', 'success'],
  'To do': ['circle-dashed', 'muted'],
  Done: ['circle-check', 'success'],
};

/** An empty group says what brings work there. */
export const nothing: Readonly<Record<string, string>> = {
  'Needs you': 'Nothing waits for you',
  'In progress': 'No agent is at work',
  'In review': 'Nothing to review',
  Merged: 'No merged work with an open ticket',
  'To do': 'Nothing left to do',
  Done: 'Nothing done yet',
};

/** Ticket systems have words of their own for work that somebody looks at or tests. */
export const inReview = /review|\bqa\b/i;

/** What the stage of a run depends on. */
export type Worked = Pick<Run, 'status' | 'agent' | 'ticket'> &
  Partial<Pick<Run, 'id' | 'test' | 'waits' | 'standing' | 'steps' | 'checkouts' | 'updated'>>;
type Tracked = Pick<Issue, 'phase' | 'status'>;

export const atWork = (run?: Pick<Worked, 'status'>) => run?.status === 'Running';
const testing = ({ status, test }: Worked) =>
  status === 'Running' && test?.state === 'running' ? test.environment : undefined;
/** Finished work that no branch has yet. */
const leaves = ({ standing }: Worked) =>
  !!standing && (standing.files > 0 || !!standing.committed || !!standing.unread);

const DAY = 86_400_000;
const ended = ['Failed', 'Interrupted', 'Stopped'];
/** Nobody closes a chat, so one that ended without an answer is over after a day. */
const forgotten = ({ ticket, status, updated }: Worked) =>
  !ticket && ended.includes(status) && Date.now() - Date.parse(updated ?? '') > DAY;

/** The run cannot go on without the person: it asks, it has ended without a result, or its test failed. */
export const needsYou = (run?: Worked) =>
  !!run &&
  (['Needs you', 'Failed', 'Interrupted'].includes(run.status) ||
    (run.status === 'In review' && !!run.standing?.failed));

/**
 * The stage of a task by its run, or by its ticket while there is none. A person who stops an agent knows about it, so
 * that work stays in progress.
 */
export function stageOf(run?: Worked, issue?: Tracked): Stage {
  const closed = issue?.phase === 'done';
  if (!run) {
    if (closed) return 'Done';
    if (issue?.phase !== 'active') return 'To do';
    return inReview.test(issue.status) ? 'In review' : 'In progress';
  }
  // A test asks for no new work, so its task keeps the stage that it had.
  const environment = testing(run);
  const status = environment ? (environment === 'Production' ? 'Merged' : 'In review') : run.status;
  const chat = !run.ticket;
  if (status === 'Merged') return closed || (chat && !issue) ? 'Done' : 'Merged';
  if (status === 'In review') {
    if (environment || leaves(run)) return 'In review';
    // A chat that only answered says nothing about the ticket that it is linked to.
    if (chat) return issue ? stageOf(undefined, issue) : 'Done';
    return closed ? 'Done' : 'In review';
  }
  return (closed && ended.includes(status)) || forgotten(run) ? 'Done' : 'In progress';
}
export function groupOf(run?: Worked, issue?: Tracked): Group {
  const stage = stageOf(run, issue);
  return stage !== 'Done' && needsYou(run) ? 'Needs you' : stage;
}

const finished = ['In review', 'Merged'];
/**
 * The run that says how its task stands: one that asks something, then one at work, then the latest with a result. An
 * attempt that failed says nothing about a task that another run has finished. Of equal ones the person sees the one
 * opened last. A linked chat stands in while the ticket has no run of its own.
 */
export function present<T extends Worked>(runs: readonly T[], opened = '') {
  const own = runs.filter((run) => run.ticket);
  const list = own.length ? own : runs;
  const last = list.filter(({ status }) => finished.includes(status)).at(-1) ?? list.at(-1);
  return (
    runs.find(({ status }) => status === 'Needs you') ??
    runs.find(atWork) ??
    list.find((run) => run.id === opened && (run.status === last?.status || !finished.includes(last!.status))) ??
    last
  );
}

/** Why a task stands where it stands, in a few words. */
export interface Reason {
  readonly text: string;
  /** The person should look at it. */
  readonly warns?: boolean;
  /** The size of the change, in place of the words. */
  readonly change?: { readonly added: number; readonly removed: number };
  /** What still has room beside a title. */
  readonly short?: string;
}
const branches = (names: readonly string[]) => new Intl.ListFormat('en').format(names);

export function reasonOf(run?: Worked, issue?: Tracked): Reason | undefined {
  const group = groupOf(run, issue);
  if (!run) {
    // The word of the ticket system says more only when it is another one.
    const word = issue?.status ?? '';
    const same = word.toLowerCase() === group.toLowerCase();
    return !word || same || group === 'To do' || group === 'Done' ? undefined : { text: word };
  }
  const { status, waits, standing, steps } = run;
  if (group === 'Needs you') {
    const request = waits?.request;
    const text =
      status !== 'Needs you'
        ? status === 'In review'
          ? 'Dev test failed'
          : status
        : waits?.question ||
          (request ? `Change ${request.connection}` : 'Waiting for your answer');
    return { text, warns: true };
  }
  if (atWork(run)) {
    if (testing(run)) return { text: 'Testing' };
    if (!steps) return { text: agentName(run.agent) };
    const at = Math.min(steps.done + 1, steps.total);
    return { text: `Step ${at} of ${steps.total}`, short: `${at}/${steps.total}` };
  }
  if (status === 'Stopped') return group === 'Done' ? undefined : { text: 'Stopped', warns: true };
  if (group === 'In review') {
    // A run without folders can have no list at all.
    const pull = run.checkouts?.find((checkout) => checkout.pull)?.pull;
    if (pull) return { text: `PR #${pull}`, short: `#${pull}` };
    if (standing?.unread) return { text: 'Changes not readable', warns: true };
    if (standing?.committed) return { text: 'Not merged yet', warns: true };
    const { added = 0, removed = 0, files = 0 } = standing ?? {};
    if (files) return { text: '', change: { added, removed } };
    // Work without changes stands here for a reason of the team, such as "Ready for QA".
    const word = issue?.status ?? '';
    return inReview.test(word) && word.toLowerCase() !== 'in review' ? { text: word } : undefined;
  }
  if (group === 'Merged') return { text: standing?.into?.length ? 'in ' + branches(standing.into) : '' };
  return undefined;
}
