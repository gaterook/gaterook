import { Injectable, signal } from '@angular/core';
import { Issue, Provider, Sprint, failure } from './tickets-store';
import { request } from '../client';

export interface TaskRun {
  id: string;
  ticket: string;
  linked?: string;
  tokens?: number;
  usage?: { contextLeft?: number; contextSize?: number; cents?: number; estimated?: boolean };
  agent: string;
  status: string;
}
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const count = new Intl.NumberFormat('en-US');
function reported(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Only use reported values. A token total alone does not establish remaining context or cost. */
export function taskUsage(run?: TaskRun) {
  const { contextLeft: left, contextSize: size, cents, estimated } = run?.usage ?? {};
  const tokens = run?.tokens;
  const context = reported(left) && reported(size) && size > 0 && left <= size;
  if (!context && (!reported(tokens) || tokens === 0)) return null;
  const percent = context ? Math.round((left * 100) / size) : null;
  const price = reported(cents)
    ? ' · ' + (estimated ? '≈' : '') + '$' + (cents / 100).toFixed(2)
    : '';
  const label =
    (context ? count.format(left) + ' of ' + count.format(size) + ' tokens left · ' : '') +
    (reported(tokens) ? count.format(tokens) : '—') +
    ' tokens used' +
    price;
  return {
    percent,
    tone:
      percent != null && percent <= 10
        ? 'danger'
        : percent != null && percent <= 20
          ? 'warning'
          : 'brand',
    label,
    text: (context ? compact.format(left) + ' left' : compact.format(tokens!) + ' tokens') + price,
  };
}

export const tabs = ['All', 'Needs you', 'Running', 'In review', 'To do', 'Done'];
export const facets = [
  ['scope', 'Project'],
  ['assignees', 'Assignee'],
  ['priority', 'Priority'],
  ['type', 'Issue type'],
  ['status', 'Tracker status'],
  ['labels', 'Labels'],
] as const;
export type Field = (typeof facets)[number][0];
export type Choices = Partial<Record<Field, string[]>>;
export interface Filter {
  query: string;
  source: Provider | '';
  sprint: string;
  tab: string;
  choices: Choices;
}
export const empty = (): Filter => ({ query: '', source: '', sprint: '', tab: 'All', choices: {} });
export function values(issue: Issue, key: Field) {
  const field = issue[key];
  if (Array.isArray(field) && field.length) return field;
  if (typeof field === 'string' && field) return [field];
  if (key === 'assignees') return ['Unassigned'];
  if (key === 'priority') return ['None'];
  return [];
}
export function toggle(filters: Choices, key: Field, value: string): Choices {
  const choices = { ...filters };
  const selected = choices[key] ?? [];
  choices[key] = selected.includes(value)
    ? selected.filter((x) => x !== value)
    : [...selected, value].sort();
  if (!choices[key]?.length) delete choices[key];
  return choices;
}
export function signature(view: Filter) {
  return JSON.stringify([
    view.query,
    view.source,
    view.sprint,
    view.tab,
    facets.map(([key]) => view.choices[key]),
  ]);
}

interface Saved {
  name: string;
  view: Filter;
}

function validSaved(item: Saved): boolean {
  const view = item?.view;
  return (
    typeof item?.name === 'string' &&
    item.name.trim().length > 0 &&
    item.name.length <= 60 &&
    typeof view?.query === 'string' &&
    ['', 'jira', 'github'].includes(view.source) &&
    typeof view.sprint === 'string' &&
    tabs.includes(view.tab) &&
    !!view.choices &&
    typeof view.choices === 'object' &&
    !Array.isArray(view.choices) &&
    Object.entries(view.choices).every(
      ([field, values]) =>
        facets.some(([key]) => key === field) &&
        Array.isArray(values) &&
        values.every((v) => typeof v === 'string'),
    )
  );
}

@Injectable({ providedIn: 'root' })
export class TaskView {
  readonly current = signal(empty());
  readonly saved = signal<Saved[]>([]);
  readonly loading = signal(false);
  readonly writing = signal(false);
  readonly error = signal('');
  readonly ready = signal(false);

  async load() {
    if (this.ready() || this.loading()) return;
    this.loading.set(true);
    this.error.set('');
    try {
      const value = (await request<unknown>('preferences.get', { id: 'filters' })) ?? [];
      if (!Array.isArray(value) || !value.every(validSaved))
        throw new Error('Saved filters could not be verified.');
      this.saved.set(value);
      this.ready.set(true);
    } catch (e) {
      this.error.set(failure(e));
    } finally {
      this.loading.set(false);
    }
  }

  update(change: Partial<Filter>) {
    this.current.update((v) => ({ ...v, ...change }));
  }

  save(raw: string) {
    const name = raw.trim();
    if (
      !name ||
      name.length > 60 ||
      this.saved().some((s) => s.name.toLowerCase() === name.toLowerCase())
    ) {
      this.error.set('Enter a unique name of 1–60 characters.');
      return false;
    }
    return this.persist([...this.saved(), { name, view: structuredClone(this.current()) }]);
  }
  remove(name: string) {
    return this.persist(this.saved().filter((s) => s.name !== name));
  }

  private async persist(value: Saved[]) {
    if (!this.ready() || this.writing()) return false;
    this.writing.set(true);
    this.error.set('');
    try {
      if (new TextEncoder().encode(JSON.stringify(value)).length > 120 * 1024)
        throw new Error('Remove a saved filter before adding more.');
      await request('preferences.save', { id: 'filters', value });
      this.saved.set(value);
      return true;
    } catch (e) {
      this.error.set(failure(e));
      return false;
    } finally {
      this.writing.set(false);
    }
  }
}

interface Row {
  issue: Issue;
  run?: TaskRun;
  status: string;
  usage: ReturnType<typeof taskUsage>;
  owners: string;
  others: string[];
  reported: string;
  commented: string;
}
interface Group {
  id: string;
  title: string;
  sprint?: Sprint;
  rows: Row[];
  active: number;
  done: number;
}

function sprintOrder(a: Sprint, b: Sprint) {
  return (
    (a.state === b.state ? 0 : a.state === 'active' ? -1 : 1) ||
    a.startDate.localeCompare(b.startDate) ||
    a.id - b.id
  );
}

export function groupTasks(issues: Issue[], runs: readonly TaskRun[], filter: Filter) {
  const planned = new Set<string>();
  const memberships = new Map<string, Sprint>();
  for (const issue of issues) {
    if (issue.source === 'github') continue;
    const sprint = issue.sprints
      ?.filter((s) => s.id > 0 && (s.state === 'active' || s.state === 'future'))
      .sort(sprintOrder)[0];
    if (sprint) {
      planned.add(issue.scope);
      memberships.set(issue.id, sprint);
    }
  }
  const grouped = new Map<string, Group>();
  const query = filter.query.trim().toLowerCase();
  const byTicket = new Map<string, TaskRun[]>();
  for (const run of runs) {
    const id = run.linked || run.ticket;
    if (!id) continue;
    if (!byTicket.has(id)) byTicket.set(id, []);
    byTicket.get(id)!.push(run);
  }
  let needs = 0;
  let total = 0;
  for (const issue of issues) {
    const sprint = memberships.get(issue.id);
    const id = sprint
      ? 'sprint-' + sprint.id
      : planned.has(issue.scope)
        ? 'Backlog'
        : 'Without sprints';
    if (
      (filter.source && issue.source !== filter.source) ||
      (filter.sprint && id !== filter.sprint)
    )
      continue;
    if (
      !facets.every(
        ([field]) =>
          !filter.choices[field]?.length ||
          values(issue, field).some((v) => filter.choices[field]?.includes(v)),
      )
    )
      continue;
    const candidates = byTicket.get(issue.id) ?? [];
    const owners = values(issue, 'assignees').join(', ');
    const commenters =
      issue.comments
        ?.slice()
        .reverse()
        .map((c) => c.author) ?? [];
    const others = [...new Set([...commenters, issue.reporter ?? ''])].filter(
      (v) => v && v !== 'GateRook' && !issue.assignees?.includes(v) && !/\[bot\]$/i.test(v),
    );
    if (
      query &&
      ![
        issue.title,
        issue.key,
        issue.scope,
        issue.source,
        issue.status,
        owners,
        ...others,
        sprint?.name,
        id,
        ...candidates.map((r) => r.agent),
      ]
        .join(' ')
        .toLowerCase()
        .includes(query)
    )
      continue;
    if (candidates.some((r) => r.status === 'Needs you')) needs++;
    const fallback = issue.phase === 'done' ? 'Done' : 'To do';
    const run = candidates.find((r) => filter.tab === 'All' || r.status === filter.tab);
    if (!run && (candidates.length || (filter.tab !== 'All' && filter.tab !== fallback))) continue;
    if (!grouped.has(id))
      grouped.set(id, { id, title: sprint?.name || id, sprint, rows: [], active: 0, done: 0 });
    const group = grouped.get(id)!;
    const reported = others.find((n) => !commenters.includes(n)) ?? '';
    const commented = others.filter((n) => n !== reported).join(', ');
    group.rows.push({
      usage: taskUsage(run),
      issue,
      run,
      status: run?.status ?? fallback,
      owners,
      others,
      reported,
      commented,
    });
    if (issue.phase === 'done') group.done++;
    if (issue.phase === 'active') group.active++;
    total++;
  }
  const groups = [...grouped.values()].sort((a, b) =>
    a.sprint && b.sprint
      ? sprintOrder(a.sprint, b.sprint)
      : a.sprint
        ? -1
        : b.sprint
          ? 1
          : a.id.localeCompare(b.id),
  );
  return { groups, needs, total };
}
