import type { Run } from '../model';
import { agentName } from '../parts';
import { roleOf } from '../tickets/jira-stages';
import type { Issue, Option } from '../tickets/tickets-store';

/**
 * Where a task stands. The list beside a task, the other lists and the heading of a task all use this scale. A ticket says it,
 * so a task never stands anywhere else than its ticket. A question, a test and a merge are no stages.
 */
export const stages = ['To do', 'In progress', 'In review', 'Done'] as const;
export type Stage = (typeof stages)[number];
/** The stages in the order of a list: work, then what nobody has begun. */
export const groups: readonly Stage[] = ['In progress', 'In review', 'To do', 'Done'];
/** Work that has begun and is not over. */
export const inWork = (stage: Stage) => stage === 'In progress' || stage === 'In review';

/** The icon and the tone of each stage. */
const looks: Readonly<Record<Stage, readonly [icon: string, tone: string]>> = {
  'In progress': ['circle-dot-dashed', 'info'],
  'In review': ['git-pull-request', 'brand'],
  'To do': ['circle-dashed', 'muted'],
  Done: ['circle-check', 'success'],
};

/** An empty stage says what brings work there. */
export const nothing: Readonly<Record<string, string>> = {
  'In progress': 'Nothing in progress',
  'In review': 'Nothing to review',
  'To do': 'Nothing left to do',
  Done: 'Nothing done yet',
};

/** What the stage of a run depends on. */
export type Worked = Pick<Run, 'status' | 'agent' | 'ticket'> &
  Partial<Pick<Run, 'id' | 'test' | 'waits' | 'standing' | 'steps' | 'checkouts' | 'updated' | 'fits' | 'assist'>>;
export type Tracked = Pick<Issue, 'source' | 'phase' | 'status' | 'moved' | 'workflow'>;

export const atWork = (run?: Pick<Worked, 'status'>) => run?.status === 'Running';
/** The agent is in the middle of a turn. */
export const busy = (run?: Pick<Worked, 'status'>) => atWork(run) || run?.status === 'Needs you';
const testing = ({ status, test }: Worked) =>
  status === 'Running' && test?.state === 'running' ? test.environment : undefined;
/** Finished work that no branch has yet. */
const leaves = ({ standing }: Worked) =>
  !!standing && (standing.files > 0 || !!standing.committed || !!standing.unread);

const finished = ['In review', 'Merged'];
/** Finished work that is in no branch that counts, so a merge is still to come. */
export const unmerged = (run?: Worked) => run?.status === 'In review' && leaves(run);
/** The tickets of merged work that are still open. */
export const unclosed = (rows: readonly { readonly run?: Worked; readonly issue?: Issue }[]) =>
  rows.flatMap(({ run, issue }) => (run?.status === 'Merged' && issue && issue.phase !== 'done' ? issue : []));

/** The agent says that something is left to do before anybody tests, reviews or merges its work. */
const unfinished = (run: Worked) => unmerged(run) && run.fits?.length === 0;
/** The agent has said what fits the work now, and a test on Dev is not among it. It can have made one already. */
const untested = ({ fits = [] }: Worked) =>
  !fits.includes('test_on_dev') && fits.some((name) => name !== 'push' && name !== 'check_production');

const time = (text?: string) => Date.parse(text ?? '');
/** Somebody has begun to test or to review the work as it is now. Later changes have to be tested again. */
const begun = ({ test, standing, checkouts }: Worked) =>
  (test?.environment === 'Dev' && !(time(test.ended) < time(standing?.since))) || !!checkouts?.some(({ pull }) => pull);

const DAY = 86_400_000;
const ended = ['Failed', 'Interrupted', 'Stopped'];
/** Nobody closes a chat, so one that ended without an answer is over after a day. */
const forgotten = ({ ticket, status, updated }: Worked) =>
  !ticket && ended.includes(status) && Date.now() - time(updated) > DAY;

/** The run asks, it has ended without a result, its test failed, or Assist has left it to the person. */
export const stuck = ({ status, standing, assist }: Worked) =>
  status === 'Needs you' ||
  // Assist goes on with it by itself.
  (!assist?.going &&
    (['Failed', 'Interrupted'].includes(status) || (status === 'In review' && !!(standing?.failed || assist?.held))));

/**
 * The stage of a task. A ticket in Jira says it alone: what an agent does, a test, a pull request and a merge change nothing about it.
 * An issue on GitHub is only open or closed, and a chat has no ticket. There the work says the rest.
 */
export function stageOf(run?: Worked, issue?: Tracked): Stage {
  if (issue?.phase === 'done') return 'Done';
  if (issue?.phase === 'active') return roleOf(issue.status, issue.workflow) === 'work' ? 'In progress' : 'In review';
  if (!run) return 'To do';
  const { status, ticket } = run;
  // Jira learns a moment later that an agent has begun on its ticket.
  if (issue?.source === 'jira') return ticket && busy(run) ? 'In progress' : 'To do';
  const environment = testing(run);
  if (status === 'Merged' || environment === 'Production') return ticket || issue ? 'In review' : 'Done';
  // A chat that only answered says nothing about the issue that it is linked to.
  if (forgotten(run) || (!ticket && status === 'In review' && !leaves(run))) return issue ? 'To do' : 'Done';
  // An agent at work is no review.
  return environment || (begun(run) && !busy(run)) ? 'In review' : 'In progress';
}

/** Somebody has put the ticket back since the agent has ended. */
const putBack = (run: Worked, issue?: Tracked) =>
  issue?.phase === 'todo' && time(issue.moved) > time(run.updated);
/**
 * The task cannot go on without the person. That is no stage of its own: the task stays where its ticket is. A question waits for its
 * answer in any case. What went wrong no longer matters once somebody has closed the ticket or put it back, so old work asks
 * for nothing as long as nobody knows its ticket.
 */
export const needsYou = (run?: Worked, issue?: Tracked) =>
  !!run &&
  stuck(run) &&
  (run.status === 'Needs you' ||
    ((!run.ticket || !!issue) && stageOf(run, issue) !== 'Done' && !putBack(run, issue)));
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
const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const warning = (text: string, icon: string, badge?: string): Reason => ({ text, tone: 'warning', icon, badge });
const success = (text: string, icon: string, badge?: string): Reason => ({ text, tone: 'success', icon, badge });
const branches = (names: readonly string[]) => new Intl.ListFormat('en').format(names);

export function reasonOf(run?: Worked, issue?: Tracked): Reason | undefined {
  const stage = stageOf(run, issue);
  if (!run) {
    // The word of the ticket system says more only when it is another one.
    const word = issue?.status ?? '';
    const same = word.toLowerCase() === stage.toLowerCase();
    return !word || same || stage === 'To do' || stage === 'Done' ? undefined : { text: word };
  }
  const { status, waits, standing, steps, assist } = run;
  if (needsYou(run, issue)) {
    if (assist?.held && status !== 'Needs you')
      return assist.yours ? success(assist.held, 'circle-check', 'Tested') : warning(assist.held, 'circle-pause', 'Needs you');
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
  if (assist?.going && assist.after) return { text: 'Goes on at ' + clock.format(new Date(assist.after)) };
  if (status === 'Stopped') return stage === 'Done' ? undefined : warning('Stopped', 'circle-pause');
  if (status === 'Merged' && stage !== 'Done') {
    const into = standing?.into ?? [];
    return success('Merged' + (into.length ? ' into ' + branches(into) : ''), 'git-merge', 'Merged');
  }
  // The ticket is closed or put back, and nobody should learn later that no branch has the work.
  if (stage === 'Done' || putBack(run, issue)) return unmerged(run) ? warning('Not merged', 'git-pull-request') : undefined;
  if (status === 'In review') {
    const looked = stage === 'In review';
    // A run without folders can have no list at all.
    const pull = run.checkouts?.find((checkout) => checkout.pull)?.pull;
    if (pull) return looked ? { text: `PR #${pull}` } : success(`PR #${pull}`, 'git-pull-request', 'Ready for review');
    if (standing?.unread) return warning('Changes not readable', 'circle-alert');
    if (unfinished(run)) return warning('Not finished yet', 'list-checks', 'Not finished');
    // The person tests in a review as well, so only new changes ask for another test there.
    if (leaves(run) && !begun(run) && !untested(run) && (!looked || run.test?.environment === 'Dev'))
      return success('Ready to test', 'flask-conical');
    if (standing?.committed) return warning('Not merged yet', 'git-pull-request');
    if (!looked && leaves(run)) return success('Ready for review', 'git-pull-request');
    const { added = 0, removed = 0, files = 0 } = standing ?? {};
    if (files) return { text: '', change: { added, removed } };
    // Git answers a moment after the end of a turn. A run without folders has nothing to compare.
    if (!looked) return standing || !run.checkouts?.length ? { text: 'No changes' } : undefined;
    // Work without changes stands here for a reason of the team, such as "Ready for QA".
    const word = issue?.status ?? '';
    return word && word.toLowerCase() !== 'in review' ? { text: word } : undefined;
  }
  return undefined;
}

/** The agent has changed the work since the ticket got as it is. Of a closed one Jira says when that was. */
export const changedSince = (run: Worked, { phase, moved, revision }: Issue) =>
  run.status !== 'Merged' && time(run.standing?.since) > time((phase === 'done' && moved) || revision);

/** A status that finished work suggests for its ticket. */
export interface Suggestion extends Option {
  /** The ticket was there before. */
  readonly back?: boolean;
}
/**
 * GateRook moves a ticket by itself only when work on it starts. The person makes every later move, and this is the one that
 * the work suggests. The end of a ticket is no part of it, because merged work has a button for that.
 */
export function suggested(run: Worked, issue: Issue): Suggestion | undefined {
  const { source, phase, status, transitions = [] } = issue;
  if (source !== 'jira' || !finished.includes(run.status) || !(run.status === 'Merged' || leaves(run))) return undefined;
  const steps = transitions.filter((step) => !step.phase || step.phase === 'active');
  const role = (name: string) => roleOf(name, issue.workflow);
  const working = steps.filter(({ name }) => role(name) === 'work');
  const reviews = steps.filter(({ name }) => role(name) === 'review');
  const work = working.find(({ name }) => name.trim().toLowerCase() === 'in progress') ??
    (working.length === 1 ? working[0] : undefined);
  const looked = reviews.find(({ name }) => name.trim().toLowerCase() === 'in review') ??
    reviews.find(({ name }) => /\breview\b/i.test(name)) ?? reviews[0];
  // Nobody reviews what the agent has not finished.
  const review = unfinished(run) ? undefined : looked;
  if (phase === 'todo') return run.status === 'Merged' ? review : (work ?? review);
  if (phase === 'active' && role(status) === 'work') return review;
  // It has to be tested again, so its review begins anew.
  const next = begun(run) ? phase === 'done' && review : work;
  return next && changedSince(run, issue) ? { ...next, back: true } : undefined;
}
