import { CreateMeta, Issue, IssueQuery, IssueSprint } from '../../core/api/development.api';

export function issueTitleLimit(github: boolean): number {
  return github ? 256 : 255;
}

/** Use the first line as the title. Keep the complete text in the body when a title needs shortening. */
export function issueFieldsFromPrompt(prompt: string, github: boolean): { summary: string; description: string } {
  const text = prompt.trim();
  const [firstLine, ...body] = text.split('\n');
  const limit = issueTitleLimit(github);
  if (firstLine.length <= limit) return { summary: firstLine, description: body.join('\n') };

  const prefix = firstLine.slice(0, limit - 1);
  // Prefer a whole word and retain complete surrogate pairs even in an unbroken identifier.
  const summary = prefix.replace(/\s+\S*$/u, '').replace(/[\uD800-\uDBFF]$/u, '') + '…';
  return { summary, description: text };
}

/** Pick a standard issue for a task draft. Without hierarchy metadata, custom types need an explicit choice. */
export function preferredTaskType(meta: CreateMeta): CreateMeta['types'][number] | undefined {
  const candidates = meta.types.filter(type => type.hierarchyLevel == null || type.hierarchyLevel === 0);
  const named = (name: string) => candidates.find(type => type.name.trim().toLowerCase() === name);
  return named('task') ?? named('issue') ?? candidates.find(type => type.hierarchyLevel === 0)
    ?? candidates.find(type => /^(story|bug|improvement|feature)$/i.test(type.name.trim()));
}

/** A status's badge tone, as the kit colours them. */
export type IssueTone = 'neutral' | 'info' | 'success';

const BY_CATEGORY: Readonly<Record<string, IssueTone>> = { new: 'neutral', indeterminate: 'info', done: 'success' };

/** By the tracker's category of the status; by its usual names when there is none. */
export function statusTone(issue: Pick<Issue, 'status' | 'statusCategory'>): IssueTone {
  const byCategory = issue.statusCategory ? BY_CATEGORY[issue.statusCategory] : undefined;
  if (byCategory) return byCategory;
  const s = issue.status.trim().toLowerCase();
  if (/^(done|closed|resolved|completed?)$/.test(s)) return 'success';
  if (/^(to ?do|open|backlog|new|reopened)$/.test(s) || s.startsWith('closed as')) return 'neutral';
  return 'info';
}

/** The Tasks list's views: every issue that isn't done (All), or one group of statuses. */
export type StatusView = 'open' | 'todo' | 'progress' | 'review' | 'done';
/** In display order; `menu` views are picked from More views, the others are toggles while they fit its line. */
export const STATUS_VIEWS: readonly { readonly id: StatusView; readonly label: string; readonly empty: string; readonly menu: boolean }[] = [
  { id: 'todo', label: 'To do', empty: 'No tasks to do', menu: false },
  { id: 'progress', label: 'In progress', empty: 'No tasks in progress', menu: false },
  { id: 'review', label: 'In review', empty: 'No tasks in review', menu: false },
  { id: 'open', label: 'All', empty: 'No open tasks', menu: true },
  { id: 'done', label: 'Done', empty: 'No done tasks', menu: true },
];

/**
 * The group of an issue's status, by its tracker's category: To Do is to do, Done is done, and an In Progress status
 * that names a review or QA (In review, Code review, Ready for QA) is in review.
 */
export function statusGroup(issue: Pick<Issue, 'status' | 'statusCategory'>): Exclude<StatusView, 'open'> {
  const tone = statusTone(issue);
  if (tone === 'success') return 'done';
  if (tone === 'neutral') return 'todo';
  return /review|\bqa\b/i.test(issue.status) ? 'review' : 'progress';
}

/** "Payments · Bug": the issue's project or repository and its type. */
export function issueKind(issue: Pick<Issue, 'projectKey' | 'projectName' | 'type'>): string {
  return [issue.projectName || issue.projectKey, issue.type].filter(Boolean).join(' · ');
}

export function priorityMark(name: string): { readonly icon: string; readonly tone: string } | null {
  const p = name.trim().toLowerCase();
  if (/^(highest|critical|blocker)$/.test(p)) return { icon: 'chevrons-up', tone: 'gw-fg-danger' };
  if (/^(high|urgent)$/.test(p)) return { icon: 'chevron-up', tone: 'gw-fg-danger' };
  if (/^(medium|normal)$/.test(p)) return { icon: 'equal', tone: 'gw-fg-warning' };
  if (/^(low|minor)$/.test(p)) return { icon: 'chevron-down', tone: 'gw-fg-info' };
  if (/^(lowest|trivial)$/.test(p)) return { icon: 'chevrons-down', tone: 'gw-fg-info' };
  return null;
}

export function inTaskList(issue: Issue, scope: IssueQuery['scope']): boolean {
  const released = issue.status.trim().toLowerCase() === 'released';
  if (scope === 'released') return released;
  const closedSprint = issue.sprints?.length && issue.sprints.every(s => s.state === 'closed');
  return !released && !(closedSprint && statusTone(issue) === 'success');
}

function compareSprints(a: IssueSprint, b: IssueSprint): number {
  if (a.state !== b.state) return a.state === 'active' ? -1 : 1;
  const first = a.startDate;
  const second = b.startDate;
  if (first && second) {
    const date = Date.parse(first) - Date.parse(second);
    if (date) return date;
  } else if (first || second) {
    return first ? -1 : 1;
  }
  return a.name.localeCompare(b.name, undefined, { numeric: true }) || a.id.localeCompare(b.id);
}

interface SprintGroup<T> {
  readonly id: string;
  readonly sprint: IssueSprint | null;
  readonly label: string;
  readonly rows: T[];
}

/** An open issue carried out of a closed sprint belongs in the backlog until it joins another sprint. */
export function groupIssues<T extends { issue: Issue }>(rows: readonly T[]): SprintGroup<T>[] {
  const groups = new Map<string, SprintGroup<T>>();
  for (const row of rows) {
    const issue = row.issue;
    const sprint = (issue.sprints ?? [])
      .filter((s) => s.state !== 'closed')
      .sort(compareSprints)[0] ?? null;
    const id = sprint ? JSON.stringify([issue.connectionId, sprint.id]) : 'backlog';
    let group = groups.get(id);
    if (!group) {
      group = { id, sprint, label: sprint?.name ?? 'Backlog', rows: [] };
      groups.set(id, group);
    }
    group.rows.push(row);
  }
  return [...groups.values()].sort((a, b) => {
    if (a.sprint && b.sprint) return compareSprints(a.sprint, b.sprint);
    if (a.sprint || b.sprint) return a.sprint ? -1 : 1;
    return 0;
  });
}
