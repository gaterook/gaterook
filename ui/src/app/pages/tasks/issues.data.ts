import { Issue, IssueSprint } from '../../core/api/development.api';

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

const SPRINT_ORDER = { active: 0, future: 1, closed: 2 };

function compareSprints(a: IssueSprint, b: IssueSprint): number {
  const state = SPRINT_ORDER[a.state] - SPRINT_ORDER[b.state];
  if (state) return state;
  const closed = a.state === 'closed';
  const first = closed ? a.endDate : a.startDate;
  const second = closed ? b.endDate : b.startDate;
  if (first && second) {
    const date = Date.parse(first) - Date.parse(second);
    if (date) return closed ? -date : date;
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
export function groupIssues<T extends { issue: Issue }>(
  rows: readonly T[], github: ReadonlySet<string>,
): SprintGroup<T>[] {
  const groups = new Map<string, SprintGroup<T>>();
  for (const row of rows) {
    const issue = row.issue;
    const sprint = (issue.sprints ?? [])
      .filter((s) => s.state !== 'closed' || issue.statusCategory === 'done')
      .sort(compareSprints)[0] ?? null;
    const githubIssue = github.has(issue.connectionId);
    const id = sprint ? JSON.stringify([issue.connectionId, sprint.id]) : githubIssue ? 'github' : 'backlog';
    let group = groups.get(id);
    if (!group) {
      group = { id, sprint, label: sprint?.name ?? (githubIssue ? 'GitHub issues' : 'Backlog'), rows: [] };
      groups.set(id, group);
    }
    group.rows.push(row);
  }
  if (![...groups.values()].some((g) => g.sprint)) {
    return [{ id: 'issues', sprint: null, label: '', rows: [...rows] }];
  }
  return [...groups.values()].sort((a, b) => {
    if (a.sprint && b.sprint) return compareSprints(a.sprint, b.sprint);
    if (a.sprint || b.sprint) return a.sprint ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
}
