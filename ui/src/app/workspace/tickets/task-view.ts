import { Injectable, computed, linkedSignal, signal } from '@angular/core';
import { Binding, Issue, Provider, Sprint, failure, providers } from './tickets-store';
import { request } from '../client';
import type { Cost } from '../model';
import { toneOf } from '../usage/usage';
import { groups as stageGroups, needsFirst, present, stageOf, type Stage, type Worked } from '../work/stages';

export interface TaskRun extends Worked {
  id: string;
  title?: string;
  linked?: string;
  tokens?: number;
  usage?: { contextLeft?: number; contextSize?: number };
  cost?: Cost;
  updated?: string;
  messages?: number;
}
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const count = new Intl.NumberFormat('en-US');
function reported(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** From this part of the context on a list says how much is left. */
const LITTLE = 20;
/**
 * How much context a run has left, once that is little. The run itself and the page of usage have all numbers. Only a
 * reported value counts.
 */
export function taskUsage(run?: TaskRun) {
  const { contextLeft: left, contextSize: size } = run?.usage ?? {};
  if (!reported(left) || !reported(size) || size <= 0 || left > size) return null;
  const percent = Math.round((left * 100) / size);
  if (percent > LITTLE) return null;
  return {
    percent,
    tone: toneOf(percent),
    label: count.format(left) + ' of ' + count.format(size) + ' tokens left',
    text: compact.format(left) + ' left',
  };
}

export const tabs: readonly string[] = ['All', ...stageGroups];
/** Tabs that are gone, with the one that has their tasks now. Saved filters can still name them. */
const formerly: Readonly<Record<string, string>> = {
  Running: 'In progress',
  'Needs you': 'In progress',
  Merged: 'In review',
};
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

/** What the trackers call the projects and sprints that a filter holds by their codes. */
export interface Names {
  readonly projects: ReadonlyMap<string, string>;
  readonly sprints: ReadonlyMap<string, string>;
}
/** Projects by code. Two projects with the same name keep their codes in front. */
export function projectNames(bindings: readonly Binding[], issues: readonly Issue[]) {
  const names = new Map<string, string>();
  for (const { scopes, scopeNames } of bindings)
    for (const scope of scopes) names.set(scope, scopeNames?.[scope] || scope);
  for (const { scope, project } of issues) if (project) names.set(scope, project);
  const codes = new Map<string, number>();
  for (const name of names.values()) codes.set(name, (codes.get(name) ?? 0) + 1);
  for (const [scope, name] of names)
    if (name !== scope && codes.get(name)! > 1) names.set(scope, scope + ' · ' + name);
  return names;
}
export function nameOf(names: Names, key: Field, value: string) {
  return (key === 'scope' && names.projects.get(value)) || value;
}
export function sprintName(names: Names, id: string) {
  return names.sprints.get(id) ?? 'Unavailable sprint';
}

const priorities = ['Highest', 'High', 'Medium', 'Low', 'Lowest'];
/** Where a value goes in the list of its field. Values with the same place follow the alphabet. */
function place(key: Field, value: string) {
  if (key === 'assignees') return value === 'You' ? 0 : value === 'Unassigned' ? 2 : 1;
  if (key !== 'priority') return 0;
  const known = priorities.indexOf(value);
  return known >= 0 ? known : priorities.length + (value === 'None' ? 1 : 0);
}
/** The values of a field in the issues. A value that the filter already has stays in the list. */
export function options(issues: readonly Issue[], key: Field, filter: Filter, names: Names) {
  const found = new Set(issues.flatMap((issue) => values(issue, key)));
  for (const value of filter.choices[key] ?? []) found.add(value);
  return [...found].sort(
    (a, b) =>
      place(key, a) - place(key, b) || nameOf(names, key, a).localeCompare(nameOf(names, key, b)),
  );
}
/** A filter in words. It is empty when the filter shows everything. */
export function describe({ query, source, tab, sprint, choices }: Filter, names: Names) {
  const text = query.trim();
  return [
    text && '“' + text + '”',
    providers.find((p) => p.id === source)?.name,
    tab !== 'All' && 'Stage · ' + tab,
    sprint && sprintName(names, sprint),
    ...facets.map(([key, label]) => {
      const chosen = choices[key]?.map((value) => nameOf(names, key, value));
      return chosen?.length && label + ' · ' + chosen.join(', ');
    }),
  ]
    .filter(Boolean)
    .join(' / ');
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

export interface Saved {
  name: string;
  view: Filter;
}

/** A saved filter with the present name of its tab. */
function renewed(item: Saved): Saved {
  const tab = formerly[item?.view?.tab];
  return tab ? { ...item, view: { ...item.view, tab } } : item;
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
  private readonly initialAssignees = ['You'];
  readonly current = signal<Filter>({ ...empty(), choices: { assignees: this.initialAssignees } });
  readonly pageSize = signal(50);
  readonly page = linkedSignal({
    source: () => [this.current(), this.pageSize()],
    computation: () => 1,
  });
  readonly mineByDefault = signal(true);
  readonly defaultError = signal('');
  readonly savingDefault = signal(false);
  private defaultLoaded = false;
  readonly saved = signal<Saved[]>([]);
  /** The saved filter that the list shows now. */
  readonly matching = computed(() => {
    const current = signature(this.current());
    return this.saved().find((s) => signature(s.view) === current);
  });
  readonly loading = signal(false);
  readonly writing = signal(false);
  readonly error = signal('');
  readonly ready = signal(false);

  async load() {
    if (this.ready() || this.loading()) return;
    this.loading.set(true);
    this.error.set('');
    try {
      const [saved] = await Promise.all([
        request<unknown>('preferences.get', { id: 'filters' }),
        this.loadDefault(),
      ]);
      const value = Array.isArray(saved) ? saved.map(renewed) : (saved ?? []);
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

  private async loadDefault() {
    if (this.defaultLoaded) return;
    try {
      const mine = (await request<unknown>('preferences.get', { id: 'tasksMine' })) ?? true;
      if (typeof mine !== 'boolean')
        throw new Error('Could not verify the default assignee filter.');
      this.mineByDefault.set(mine);
      this.defaultLoaded = true;
      // A late preference may change the initial selection, never an explicit assignee choice.
      const { choices } = this.current();
      if (!mine && choices.assignees === this.initialAssignees)
        this.update({ choices: toggle(choices, 'assignees', 'You') });
    } catch (e) {
      this.defaultError.set(failure(e));
    }
  }

  async saveDefault(mine: boolean) {
    if (this.savingDefault()) return false;
    this.savingDefault.set(true);
    this.defaultError.set('');
    try {
      await request('preferences.save', { id: 'tasksMine', value: mine });
      this.mineByDefault.set(mine);
      this.defaultLoaded = true;
      return true;
    } catch (e) {
      this.defaultError.set(failure(e));
      return false;
    } finally {
      this.savingDefault.set(false);
    }
  }

  update(change: Partial<Filter>) {
    this.current.update((v) => ({ ...v, ...change }));
  }

  /** Why a filter cannot have this name. */
  nameProblem(raw: string) {
    const name = raw.trim();
    if (!name) return 'Enter a filter name.';
    if (name.length > 60) return 'Use up to 60 characters.';
    return this.saved().some((s) => s.name.toLowerCase() === name.toLowerCase())
      ? 'This name is already in use. Choose another.'
      : '';
  }
  async save(raw: string) {
    if (this.nameProblem(raw)) return false;
    const view = structuredClone(this.current());
    return this.persist([...this.saved(), { name: raw.trim(), view }]);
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

/** Who works on a ticket and who else has taken part in it. The latest comment comes first. */
export function peopleOf(issue: Issue) {
  const owners = issue.assignees ?? [];
  const commenters = [...(issue.comments ?? [])].reverse().map((c) => c.author);
  const others = [...new Set([...commenters, issue.reporter ?? ''])].filter(
    (name) => name && name !== 'GateRook' && !owners.includes(name) && !/\[bot\]$/i.test(name),
  );
  const reported = others.find((name) => !commenters.includes(name)) ?? '';
  const commented = others.filter((name) => name !== reported).join(', ');
  return { owners, others, reported, commented };
}

interface Row {
  issue: Issue;
  run?: TaskRun;
  usage: ReturnType<typeof taskUsage>;
}
interface Group {
  id: string;
  stage: Stage;
  /** Empty where the tab says it already. */
  title: string;
  sprint?: Sprint;
  rows: Row[];
}

/** Slice in display order, retaining the full filtered sprint totals for its header. */
export function taskPage(result: ReturnType<typeof groupTasks>, requested: number, size: number) {
  const pages = Math.max(1, Math.ceil(result.total / size));
  const page = Math.min(pages, Math.max(1, requested));
  const start = (page - 1) * size;
  const end = Math.min(start + size, result.total);
  let offset = 0;
  const groups = [];
  for (const group of result.groups) {
    const total = group.rows.length;
    if (offset + total > start) {
      const rows = group.rows.slice(Math.max(0, start - offset), end - offset);
      groups.push({ ...group, total, rows });
    }
    offset += total;
    if (offset >= end) break;
  }
  const numbers: (number | null)[] = [];
  const first = Math.max(2, Math.min(page - 1, pages - 3));
  const last = Math.min(pages - 1, first + 2);
  numbers.push(1);
  if (first > 2) numbers.push(first === 3 ? 2 : null);
  for (let n = first; n <= last; n++) numbers.push(n);
  if (last < pages - 1) numbers.push(last === pages - 2 ? pages - 1 : null);
  if (pages > 1) numbers.push(pages);
  return { groups, page, pages, numbers, from: result.total ? start + 1 : 0, to: end };
}

function sprintOrder(a: Sprint, b: Sprint) {
  return (
    (a.state === b.state ? 0 : a.state === 'active' ? -1 : 1) ||
    a.startDate.localeCompare(b.startDate) ||
    a.id - b.id
  );
}

/** Where a ticket stands in the plan of its project: a sprint, or what no sprint has. */
export interface Plan {
  readonly id: string;
  readonly title: string;
  readonly sprint?: Sprint;
}
function planOrder(a: Plan, b: Plan) {
  if (a.sprint && b.sprint) return sprintOrder(a.sprint, b.sprint);
  return a.sprint ? -1 : b.sprint ? 1 : a.id.localeCompare(b.id);
}
/** The plan of each ticket. A project without a present sprint does not plan in sprints. */
export function plansOf(issues: readonly Issue[]) {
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
  const of = (issue: Issue): Plan => {
    const sprint = memberships.get(issue.id);
    if (sprint) return { id: 'sprint-' + sprint.id, title: sprint.name, sprint };
    const id = planned.has(issue.scope) ? 'Backlog' : 'Without sprints';
    return { id, title: id };
  };
  const all = new Map(issues.map(of).map((plan) => [plan.id, plan]));
  return { of, all: [...all.values()].sort(planOrder) };
}

/**
 * The tickets by stage. What nobody has begun keeps the order of the sprints. `opened` has the run that the person
 * opened last for each ticket. The tickets in `named` are what the search stands for, so no filter hides them.
 */
export function groupTasks(
  issues: readonly Issue[],
  runs: readonly TaskRun[],
  filter: Filter,
  opened: ReadonlyMap<string, string> = new Map(),
  named: readonly Issue[] = [],
) {
  const plans = plansOf(issues);
  const grouped = new Map<string, Group>();
  const query = filter.query.trim().toLowerCase();
  const byTicket = new Map<string, TaskRun[]>();
  for (const run of runs) {
    const id = run.linked || run.ticket;
    if (!id) continue;
    if (!byTicket.has(id)) byTicket.set(id, []);
    byTicket.get(id)!.push(run);
  }
  const counts: Record<string, number> = { All: 0 };
  let total = 0;
  for (const issue of issues) {
    const exact = named.includes(issue);
    const plan = plans.of(issue);
    if (
      !exact &&
      ((filter.source && issue.source !== filter.source) ||
        (filter.sprint && plan.id !== filter.sprint))
    )
      continue;
    if (
      !exact &&
      !facets.every(
        ([field]) =>
          !filter.choices[field]?.length ||
          values(issue, field).some((v) => filter.choices[field]?.includes(v)),
      )
    )
      continue;
    const candidates = byTicket.get(issue.id) ?? [];
    if (
      query &&
      !exact &&
      ![
        issue.title,
        issue.key,
        issue.scope,
        issue.source,
        issue.status,
        ...values(issue, 'assignees'),
        ...peopleOf(issue).others,
        plan.title,
        ...candidates.map((r) => r.agent),
      ]
        .join(' ')
        .toLowerCase()
        .includes(query)
    )
      continue;
    const run = present(candidates, opened.get(issue.id));
    const stage = stageOf(run, issue);
    counts['All']++;
    counts[stage] = (counts[stage] ?? 0) + 1;
    if (!exact && filter.tab !== 'All' && filter.tab !== stage) continue;
    const waiting = stage === 'To do';
    const id = waiting ? plan.id : stage;
    if (!grouped.has(id)) {
      const title = !waiting ? stage : filter.tab === stage ? plan.title : `${stage} · ${plan.title}`;
      grouped.set(id, { id, stage, title, sprint: waiting ? plan.sprint : undefined, rows: [] });
    }
    grouped.get(id)!.rows.push({ issue, run, usage: taskUsage(run) });
    total++;
  }
  const groups = [...grouped.values()].sort(
    (a, b) => stageGroups.indexOf(a.stage) - stageGroups.indexOf(b.stage) || planOrder(a, b),
  );
  for (const group of groups) group.rows = needsFirst(group.rows);
  // One stage alone needs no heading, because its tab has the name.
  if (groups.length === 1 && groups[0].stage === filter.tab && filter.tab !== 'To do') groups[0].title = '';
  return { groups, counts, total };
}
