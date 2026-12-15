import { Injectable, signal } from '@angular/core';
import { Issue, IssueSprint } from '../../core/api/development.api';
import { compareSprints, statusGroup } from './issues.data';

/**
 * The Tasks list's sections, top to bottom: what is in work, what waits for a review, what is up next in a current
 * sprint and what comes later. Done tasks show only under their own view.
 */
export type TaskSection = 'work' | 'review' | 'next' | 'later' | 'done';
/** A view of the list: every section but Done (All, where Tasks opens), or one section. */
export type SectionView = 'open' | TaskSection;

export interface SectionMeta {
  readonly id: SectionView;
  readonly label: string;
  readonly icon: string;
  /** The tone of the section's icon. */
  readonly tone: string;
  readonly empty: string;
  readonly hint: string;
  /** Picked from More views; the others are toggles while they fit its line. */
  readonly menu: boolean;
}

/** In display order: the toggles In work, In review and Up next, then All, Later and Done under More views. */
export const SECTION_VIEWS: readonly SectionMeta[] = [
  { id: 'work', label: 'In work', icon: 'circle-play', tone: 'gw-fg-info', empty: 'No tasks in work',
    hint: 'Tasks show here once you or an agent start them.', menu: false },
  { id: 'review', label: 'In review', icon: 'eye', tone: 'gw-fg-brand', empty: 'No tasks in review',
    hint: 'Tasks show here when their status asks for a review.', menu: false },
  { id: 'next', label: 'Up next', icon: 'list-ordered', tone: 'gw-fg-muted', empty: 'Nothing up next',
    hint: 'Tasks to do in a current sprint show here, in the ticket system’s order.', menu: false },
  { id: 'open', label: 'All', icon: 'list', tone: 'gw-fg-muted', empty: 'No open tasks', hint: '', menu: true },
  { id: 'later', label: 'Later', icon: 'calendar-clock', tone: 'gw-fg-muted', empty: 'Nothing planned for later',
    hint: 'Tasks of later sprints and the backlog show here.', menu: true },
  { id: 'done', label: 'Done', icon: 'circle-check', tone: 'gw-fg-success', empty: 'No tasks done',
    hint: 'Tasks move here when their status changes to done.', menu: true },
];

/** The sections All shows, in order. */
export const OPEN_SECTIONS: readonly TaskSection[] = ['work', 'review', 'next', 'later'];

export function sectionMeta(id: SectionView): SectionMeta {
  return SECTION_VIEWS.find(view => view.id === id)!;
}

/** The view a `status` query names. Links from before the sections: To do is up next and In progress is in work. */
export function sectionView(status: string | null | undefined): SectionView {
  const id = status === 'todo' ? 'next' : status === 'progress' ? 'work' : status;
  return SECTION_VIEWS.find(view => view.id === id)?.id ?? 'open';
}

/** The issue's open sprint: the one running now, else the next to start. A closed sprint is history. */
export function openSprint(issue: Pick<Issue, 'sprints'>): IssueSprint | null {
  return (issue.sprints ?? []).filter(sprint => sprint.state !== 'closed').sort(compareSprints)[0] ?? null;
}

/** A project of a ticket system: Jira's key prefix or GitHub's repository, on its connection. */
export function projectOf(issue: Pick<Issue, 'connectionId' | 'key' | 'projectKey'>): string {
  return JSON.stringify([issue.connectionId, issue.projectKey || issue.key.replace(/-\d+$/, '')]);
}

/** A sprint of a ticket system: sprint ids are a site's own. */
export function sprintId(connectionId: string, sprint: Pick<IssueSprint, 'id'>): string {
  return JSON.stringify([connectionId, sprint.id]);
}

/** The projects that plan in sprints: one of their listed tasks is in an open sprint. */
export function sprintProjects(issues: Iterable<Issue>): ReadonlySet<string> {
  const planned = new Set<string>();
  for (const issue of issues) if (openSprint(issue)) planned.add(projectOf(issue));
  return planned;
}

/**
 * The section of a task. In work: an agent works on it or waits for you (`active`), or its status is in progress.
 * In review: a review or QA status. To do: Up next in a current sprint or in a project none of whose tasks is in a
 * sprint, Later in a later sprint or in the backlog of a project that plans in sprints. A task GateRook works on but
 * couldn't read (`Unavailable`) is in work.
 */
export function sectionOf(issue: Issue, active: boolean, planned: ReadonlySet<string>): TaskSection {
  const group = issue.status === 'Unavailable' ? 'progress' : statusGroup(issue);
  if (group === 'done') return 'done';
  if (active || group === 'progress') return 'work';
  if (group === 'review') return 'review';
  const sprint = openSprint(issue);
  if (sprint) return sprint.state === 'active' ? 'next' : 'later';
  return planned.has(projectOf(issue)) ? 'later' : 'next';
}

/** Tasks of one sprint, of projects without sprints (Up next) or of a backlog (Later). */
export interface SprintGroup<T> {
  readonly id: string;
  readonly kind: 'sprint' | 'no-sprint' | 'backlog';
  readonly sprint: IssueSprint | null;
  readonly rows: readonly T[];
  /** The projects of its tasks, by name, as the heading says them. */
  readonly projects: readonly string[];
}

/** Up next and Later group their tasks by sprint, sprints by their dates, then the tasks in none. */
export function sprintGroups<T extends { readonly issue: Issue }>(section: 'next' | 'later', rows: readonly T[]): SprintGroup<T>[] {
  const groups = new Map<string, { kind: SprintGroup<T>['kind']; sprint: IssueSprint | null; rows: T[] }>();
  for (const row of rows) {
    const sprint = openSprint(row.issue);
    const id = sprint ? sprintId(row.issue.connectionId, sprint) : section === 'next' ? 'no-sprint' : 'backlog';
    let group = groups.get(id);
    if (!group) {
      group = { kind: sprint ? 'sprint' : section === 'next' ? 'no-sprint' : 'backlog', sprint, rows: [] };
      groups.set(id, group);
    }
    group.rows.push(row);
  }
  return [...groups.entries()]
    .sort(([, a], [, b]) => Number(!a.sprint) - Number(!b.sprint) || (a.sprint && b.sprint ? compareSprints(a.sprint, b.sprint) : 0))
    .map(([id, group]) => ({ id, ...group,
      projects: [...new Set(group.rows.map(row => row.issue.projectName || row.issue.projectKey || row.issue.key.replace(/-\d+$/, '')))] }));
}

const DAY_MS = 86_400_000;
const dayOf = (time: number) => {
  const day = new Date(time);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
};

/** "Ends tomorrow", "Ends in 3 days", "Starts Oct 26": when a sprint ends or starts, by the days of this computer. */
export function sprintWhen(sprint: IssueSprint, now: number, date: (iso: string) => string): string {
  if (sprint.state !== 'active') return sprint.startDate ? `Starts ${date(sprint.startDate)}` : 'Not started';
  if (!sprint.endDate) return 'Running';
  const left = Math.round((dayOf(Date.parse(sprint.endDate)) - dayOf(now)) / DAY_MS);
  if (left < 0) return `Ended ${date(sprint.endDate)}`;
  return left === 0 ? 'Ends today' : left === 1 ? 'Ends tomorrow' : `Ends in ${left} days`;
}

/**
 * The person's own unfolding or folding of each section, for this session of the app: the next one opens on the first
 * section with tasks again.
 */
@Injectable({ providedIn: 'root' })
export class TaskSectionFolds {
  readonly chosen = signal<Readonly<Partial<Record<TaskSection, 'open' | 'folded'>>>>({});

  choose(section: TaskSection, open: boolean): void {
    this.chosen.update(chosen => ({ ...chosen, [section]: open ? 'open' : 'folded' }));
  }
}
