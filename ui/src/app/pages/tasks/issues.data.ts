import { Issue } from '../../core/api/development.api';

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
