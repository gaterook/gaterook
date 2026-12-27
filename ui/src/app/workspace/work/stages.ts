import type { Run } from '../model';
import { agentName } from '../parts';
import type { Issue } from '../tickets/tickets-store';

/** Where a task stands. The list beside a task, the other lists and the heading of a task all use this scale. */
export const stages = ['To do', 'In progress', 'In review', 'Merged', 'Done'] as const;
export type Stage = (typeof stages)[number];
/** The stages in the order of a list: work, then what nobody has begun. */
export const groups: readonly Stage[] = ['In progress', 'In review', 'Merged', 'To do', 'Done'];

/** The icon and the tone of each stage. */
const looks: Readonly<Record<Stage, readonly [icon: string, tone: string]>> = {
  'In progress': ['circle-dot-dashed', 'info'],
  'In review': ['git-pull-request', 'brand'],
  Merged: ['git-merge', 'success'],
  'To do': ['circle-dashed', 'muted'],
  Done: ['circle-check', 'success'],
};

/** An empty stage says what brings work there. */
export const nothing: Readonly<Record<string, string>> = {
  'In progress': 'Nothing in progress',
  'In review': 'Nothing to review',
  Merged: 'No merged work with an open ticket',
  'To do': 'Nothing left to do',
  Done: 'Nothing done yet',
};

/** Ticket systems have words of their own for work that somebody looks at or tests. */
export const inReview = /review|\bqa\b|\btest|\bverif/i;

/** What the stage of a run depends on. */
export type Worked = Pick<Run, 'status' | 'agent' | 'ticket'> &
  Partial<Pick<Run, 'id' | 'test' | 'waits' | 'standing' | 'steps' | 'checkouts' | 'updated'>>;
type Tracked = Pick<Issue, 'phase' | 'status' | 'moved'>;

export const atWork = (run?: Pick<Worked, 'status'>) => run?.status === 'Running';
const testing = ({ status, test }: Worked) =>
  status === 'Running' && test?.state === 'running' ? test.environment : undefined;
/** Finished work that no branch has yet. */
const leaves = ({ standing }: Worked) =>
  !!standing && (standing.files > 0 || !!standing.committed || !!standing.unread);

const finished = ['In review', 'Merged'];
/** Finished work that is in no branch that counts, so a merge is still to come. */
export const unmerged = (run?: Worked) => run?.status === 'In review' && leaves(run);

const time = (text?: string) => Date.parse(text ?? '');
/** When the work of a run got as it is now. The core does not know that for every run. */
const worked = (run: Worked) =>
  time(finished.includes(run.status) || testing(run) ? run.standing?.since : run.updated);
/** Somebody has begun to test or to review the work as it is now. Later changes have to be tested again. */
const begun = ({ test, standing, checkouts }: Worked) =>
  (test?.environment === 'Dev' && !(time(test.ended) < time(standing?.since))) || !!checkouts?.some(({ pull }) => pull);

/**
 * The stage that the ticket gives a task whose agent rests, where the ticket has the last word: somebody has closed it, put it
 * back or opened it again after the agent last changed something. GateRook does none of that by itself.
 */
function decided(run: Worked, issue?: Tracked): Stage | undefined {
  if (!issue || run.status === 'Needs you' || (atWork(run) && !testing(run))) return undefined;
  const [work, moved] = [worked(run), time(issue.moved)];
  // The end of a ticket counts unless something is known to have come after it.
  if (issue.phase === 'done') return moved < work ? undefined : 'Done';
  if (!run.ticket || !(moved > work)) return undefined;
  if (issue.phase === 'todo') return 'To do';
  return run.status === 'Merged' ? stageOf(undefined, issue) : undefined;
}

const DAY = 86_400_000;
const ended = ['Failed', 'Interrupted', 'Stopped'];
/** Nobody closes a chat, so one that ended without an answer is over after a day. */
const forgotten = ({ ticket, status, updated }: Worked) =>
  !ticket && ended.includes(status) && Date.now() - time(updated) > DAY;

/** The run asks, it has ended without a result, or its test failed. */
const stuck = ({ status, standing }: Worked) =>
  ['Needs you', 'Failed', 'Interrupted'].includes(status) || (status === 'In review' && !!standing?.failed);

/**
 * The stage of a task by its ticket and its run. Work is in progress until somebody begins to test or to review it. Jira has a status
 * for that, and GateRook moves the ticket there, so both say the same. Without such a status the run knows it alone.
 */
export function stageOf(run?: Worked, issue?: Tracked): Stage {
  const closed = issue?.phase === 'done';
  if (!run) {
    if (closed) return 'Done';
    if (issue?.phase !== 'active') return 'To do';
    return inReview.test(issue.status) ? 'In review' : 'In progress';
  }
  const word = decided(run, issue);
  if (word) return word;
  const { status, ticket } = run;
  const environment = testing(run);
  if (status === 'Merged' || environment === 'Production') return closed || (!ticket && !issue) ? 'Done' : 'Merged';
  // The ticket system learns a moment later that a test has begun.
  if (environment) return 'In review';
  if (status === 'In review' && !leaves(run)) {
    // A chat that only answered says nothing about the ticket that it is linked to.
    if (!ticket) return issue ? stageOf(undefined, issue) : 'Done';
    if (closed) return 'Done';
  }
  if ((closed && ended.includes(status)) || forgotten(run)) return 'Done';
  if (issue?.phase === 'active') return inReview.test(issue.status) ? 'In review' : 'In progress';
  // An agent at work is no review.
  return begun(run) && !atWork(run) && status !== 'Needs you' ? 'In review' : 'In progress';
}

/**
 * The task cannot go on without the person. That is no stage of its own: the task stays where its ticket is. A ticket that somebody
 * has closed or put back since then waits for nobody.
 */
export const needsYou = (run?: Worked, issue?: Tracked) =>
  !!run && stuck(run) && stageOf(run, issue) !== 'Done' && !decided(run, issue);
/** What needs the person comes first. Everything else keeps its order. */
export const needsFirst = <T extends { readonly run?: Worked; readonly issue?: Tracked }>(rows: readonly T[]) =>
  [true, false].flatMap((first) => rows.filter(({ run, issue }) => needsYou(run, issue) === first));

/** What a row on its own says about its task: that it needs the person, or its stage. */
export function signOf(run?: Worked, issue?: Tracked): readonly [icon: string, tone: string, name: string] {
  if (needsYou(run, issue)) return ['circle-help', 'warning', 'Needs you'];
  const stage = stageOf(run, issue);
  return [...looks[stage], stage];
}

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
  /** The next step is the person's: something waits or is easy to miss, or finished work can go on. */
  readonly tone?: 'warning' | 'success';
  /** The size of the change, in place of the words. */
  readonly change?: { readonly added: number; readonly removed: number };
  /** The badge of a card has an icon, and a word of its own where the text is long. */
  readonly icon?: string;
  readonly badge?: string;
}
const warning = (text: string, icon: string, badge?: string): Reason => ({ text, tone: 'warning', icon, badge });
const branches = (names: readonly string[]) => new Intl.ListFormat('en').format(names);

export function reasonOf(run?: Worked, issue?: Tracked): Reason | undefined {
  const stage = stageOf(run, issue);
  if (!run) {
    // The word of the ticket system says more only when it is another one.
    const word = issue?.status ?? '';
    const same = word.toLowerCase() === stage.toLowerCase();
    return !word || same || stage === 'To do' || stage === 'Done' ? undefined : { text: word };
  }
  const { status, waits, standing, steps } = run;
  if (needsYou(run, issue)) {
    if (status === 'In review') return warning('Dev test failed', 'flask-conical');
    if (status !== 'Needs you') return warning(status, status === 'Failed' ? 'circle-alert' : 'circle-pause');
    const { question, request } = waits ?? {};
    if (!question && request) return warning(`Change ${request.connection}`, 'hourglass', 'Needs you');
    return warning(question || 'Waiting for your answer', 'message-circle-question', 'Needs you');
  }
  if (atWork(run)) {
    if (testing(run)) return { text: 'Testing' };
    if (!steps?.now) return { text: agentName(run.agent) };
    return { text: `Step ${steps.done + 1} of ${steps.total}` };
  }
  if (status === 'Stopped') return stage === 'Done' ? undefined : warning('Stopped', 'circle-pause');
  if (status === 'Merged' && stage !== 'Merged' && stage !== 'Done') return { text: 'Opened again' };
  if (status === 'In review' && (stage === 'In progress' || stage === 'In review')) {
    // A run without folders can have no list at all.
    const pull = run.checkouts?.find((checkout) => checkout.pull)?.pull;
    if (pull) return { text: `PR #${pull}` };
    if (standing?.unread) return warning('Changes not readable', 'circle-alert');
    if (stage === 'In progress' && leaves(run) && !begun(run))
      return { text: 'Ready to test', tone: 'success', icon: 'flask-conical' };
    if (standing?.committed) return warning('Not merged yet', 'git-pull-request');
    const { added = 0, removed = 0, files = 0 } = standing ?? {};
    if (files) return { text: '', change: { added, removed } };
    // Git answers a moment after the end of a turn. A run without folders has nothing to compare.
    if (stage === 'In progress')
      return standing || !run.checkouts?.length ? { text: 'No changes' } : undefined;
    // Work without changes stands here for a reason of the team, such as "Ready for QA".
    const word = issue?.status ?? '';
    return inReview.test(word) && word.toLowerCase() !== 'in review' ? { text: word } : undefined;
  }
  // The ticket is closed or put back, and nobody should learn later that no branch has the work.
  if ((stage === 'Done' || stage === 'To do') && unmerged(run)) return warning('Not merged', 'git-pull-request');
  if (stage === 'Merged') return { text: standing?.into?.length ? 'in ' + branches(standing.into) : '' };
  return undefined;
}
