import { relevant, type Project, type Run } from '../model';
import { agentName, type Source } from '../parts';
import { peopleOf } from '../tickets/task-view';
import type { Issue, TicketsStore } from '../tickets/tickets-store';
import { atWork, needsYou, present, stuck, type Tracked } from './stages';

/** Where a ticket belongs: its work project, or the projects whose sources it matches. */
export interface Place {
  readonly text: string;
  readonly title: string;
}
export function placeOf(issue: Issue, projects: readonly Project[], assigned = ''): Place {
  const own = projects.find((p) => p.id === assigned);
  const names = (own ? [own] : projects.filter((p) => relevant(issue, p))).map((p) => p.name);
  const text = names.length > 1 ? names.length + ' matching projects' : names[0] || 'No project';
  return { text, title: names.join(', ') || text };
}

/** Where the work of a run belongs. A chat has its repository, a ticket its project. */
export function placeOfRun(
  run: Run,
  issue?: Issue,
  projects: readonly Project[] = [],
  assignments: Readonly<Record<string, string>> = {},
): Place {
  if (!run.ticket) return { text: run.repository || 'No project', title: run.repository };
  if (issue) return placeOf(issue, projects, assignments[run.ticket]);
  const id = assignments[run.ticket] || run.project;
  const name = projects.find((p) => p.id === id)?.name || 'No project';
  return { text: name, title: name };
}

/** Where a run comes from. The ticket system of a task may not be connected any more. */
export const sourceOf = (ticket = '', store: Pick<TicketsStore, 'binding'>): Source =>
  ticket ? (store.binding(ticket)?.provider ?? 'task') : 'chat';

/** The words by which a search finds a ticket or a chat. */
export function wordsOf(run?: Run, issue?: Issue, place = '') {
  const people = issue && peopleOf(issue);
  return [
    issue?.title ?? run?.title,
    issue?.key,
    issue && (issue.source === 'jira' ? 'Jira' : 'GitHub'),
    issue?.scope,
    issue?.project,
    issue?.status,
    ...(issue?.sprints ?? []).map((sprint) => sprint.name),
    ...(people ? [...people.owners, ...people.others] : []),
    place,
    run?.repository,
    ...(run?.checkouts ?? []).map((checkout) => checkout.name),
    run && agentName(run.agent),
  ];
}
export function found(query: string, words: readonly (string | undefined)[]) {
  const text = query.trim().toLowerCase();
  return !text || words.join(' ').toLowerCase().includes(text);
}

/** A ticket or a chat, with the run that its row stands for. */
export interface Work {
  /** The id of the ticket or of the chat. */
  readonly id: string;
  readonly run: Run;
  /** The last activity in any of its runs. */
  readonly updated: number;
  /** When the person last started or continued one of them. */
  readonly asked: number;
}

const latest = (times: readonly string[]) => Math.max(...times.map((t) => Date.parse(t) || 0));
const waitsSince = (run: Run) => Date.parse(run.waits?.since ?? run.updated) || 0;
const waitsUntil = (run: Run) => Date.parse(run.waits?.request?.deadline ?? '') || Infinity;
/** The runs of each ticket, and each chat on its own. */
function tasksOf(runs: readonly Run[]) {
  const tasks = new Map<string, Run[]>();
  for (const run of runs) {
    const id = run.ticket || run.id;
    const task = tasks.get(id);
    if (task) task.push(run);
    else tasks.set(id, [run]);
  }
  return tasks;
}
/**
 * The runs that cannot go on without the person, one for each ticket and chat. What GRAI declines
 * first on its own comes first, then what waits longest. A closed ticket waits for nothing.
 */
export function waitingOf(
  runs: readonly Run[],
  known: (ticket: string) => Tracked | undefined = () => undefined,
) {
  const first = (a: Run, b: Run) => {
    const [one, other] = [waitsUntil(a), waitsUntil(b)];
    return one === other ? waitsSince(a) - waitsSince(b) : one - other;
  };
  return [...tasksOf(runs).values()]
    .flatMap((task) => {
      const run = task.filter(({ status }) => status === 'Needs you').sort(first)[0] ?? present(task);
      return run && needsYou(run, known(run.ticket)) ? run : [];
    })
    .sort(first);
}
/** The tickets that decide whether old work still waits, as far as `known` has nothing about them. */
export function undecided(runs: readonly Run[], known: (ticket: string) => unknown) {
  const open = { source: 'jira', phase: 'active', status: 'In Progress' } as const;
  return waitingOf(runs, () => open).flatMap(({ ticket, status }) =>
    ticket && status !== 'Needs you' && !known(ticket) ? ticket : [],
  );
}

/**
 * One entry for each ticket with a run and for each chat. What the person started or continued last
 * comes first, so an agent at work does not move the rows. Work that stands in a list of its own
 * above is left out, unless another run of the ticket is still in work.
 */
export function workOf(
  runs: readonly Run[],
  opened: ReadonlyMap<string, string> = new Map(),
  above: readonly Run[] = [],
) {
  const list: Work[] = [];
  for (const [id, group] of tasksOf(runs)) {
    let run = present(group, opened.get(id));
    if (above.some((r) => (r.ticket || r.id) === id))
      run = group.find((r) => !above.some(({ id }) => id === r.id) && !stuck(r) && (atWork(r) || r.status === 'In review'));
    if (!run) continue;
    const updated = latest(group.map((r) => r.updated));
    list.push({ id, run, updated, asked: latest(group.map((r) => r.asked || r.updated)) });
  }
  return list.sort((a, b) => b.asked - a.asked);
}

/** How long ago something happened, in the space of a column. */
export function age(time: string) {
  const minutes = Math.floor((Date.now() - Date.parse(time)) / 60000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes >= 1440) return Math.floor(minutes / 1440) + 'd';
  if (minutes >= 60) return Math.floor(minutes / 60) + 'h';
  return minutes > 0 ? minutes + 'm' : 'now';
}
