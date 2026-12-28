import { signal } from '@angular/core';
import { request } from '../client';
import type { Attachment } from '../model';
import { CRITERION, briefOf } from '../run-view';
import { failure, type Issue, type Option, type Provider, type Sprint } from './tickets-store';

/** What a tracker offers for a new ticket, or for one that exists together with its values now. */
export interface Metadata {
  types?: Option[];
  priorities?: Option[];
  assignees?: Option[];
  labels?: Option[];
  /** A ticket also takes a label that nobody has used yet. */
  newLabels?: boolean;
  milestones?: Option[];
  versions?: Option[];
  components?: Option[];
  /** Null when the account cannot use sprints here. */
  sprints?: Pick<Sprint, 'id' | 'name' | 'state'>[] | null;
  /** The signed-in account among the assignees. */
  me?: string;
  current?: Picks;
  revision?: string;
}

/** The ids of the chosen options. */
export interface Picks {
  type: string;
  priority: string;
  milestone: string;
  sprint: string;
  labels: string[];
  assignees: string[];
  components: string[];
  versions: string[];
}
export const noPicks = (): Picks => ({
  type: '',
  priority: '',
  milestone: '',
  sprint: '',
  labels: [],
  assignees: [],
  components: [],
  versions: [],
});

/** The form of a ticket. Its acceptance criteria take one line each. */
export interface TicketValues extends Picks {
  title: string;
  text: string;
  criteria: string;
}
type Key = keyof TicketValues;

/** How a clash is named to the person. */
const names: Record<Key, string> = {
  title: 'title',
  text: 'description',
  criteria: 'acceptance criteria',
  type: 'type',
  priority: 'priority',
  milestone: 'milestone',
  sprint: 'sprint',
  labels: 'labels',
  assignees: 'assignee',
  components: 'components',
  versions: 'fix versions',
};

/** The order of a list has no meaning. */
function same(a: string | string[], b: string | string[]) {
  return typeof a === 'string' || typeof b === 'string'
    ? a === b
    : a.length === b.length && a.every((id) => b.includes(id));
}

const listed = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** Puts an edited description together. A part that did not change keeps the exact text it had. */
export function described(source: Provider, original: string, text: string, criteria: string) {
  const whole = original.replaceAll('\r\n', '\n');
  const before = briefOf(whole);
  const section = whole.slice(before.text.length);
  const rows = listed(criteria);
  const github = source === 'github';
  const below = (part: string) => {
    if (!text || !part) return text + part.trimStart();
    return text + (part.startsWith('\n') ? '' : github ? '\n\n' : '\n') + part;
  };
  if (rows.join('\n') === before.criteria.join('\n')) return below(section);
  if (!rows.length) return text;
  const first = section.match(CRITERION);
  const heading = first?.input?.slice(0, first.index);
  const mark = first?.[0].trim() ?? '-';
  const line = (row: string, n: number) => (/\d/.test(mark) ? n + 1 + '. ' : mark + ' ') + row;
  return below(
    (heading ?? (github ? '## Acceptance criteria\n\n' : 'Acceptance criteria\n')) +
      rows.map(line).join('\n'),
  );
}

/**
 * An edit of a ticket that is not saved yet. It outlives its form, so the person can look at a run in the
 * meantime. When somebody else changes the ticket, only the values that both of them changed need a decision.
 */
export class TicketEdit {
  /** The version of the ticket that the edit is based on. */
  readonly original;
  readonly values;
  readonly metadata = signal<Metadata | undefined>(undefined);
  readonly failed = signal('');
  readonly clashes = signal<readonly Key[]>([]);
  /** What the ticket gets in addition. Files that it has already stay out of the edit. */
  readonly files = signal<readonly Attachment[]>([]);
  private before: TicketValues;
  private reads = 0;

  constructor(issue: Issue) {
    this.original = signal(issue);
    this.before = { ...noPicks(), ...this.texts(issue) };
    this.values = signal(this.before);
  }

  private texts(issue: Issue) {
    const raw = (issue.editable ?? issue.description ?? '').replaceAll('\r\n', '\n');
    const { text, criteria } = briefOf(raw);
    return { title: issue.title, text, criteria: criteria.join('\n') };
  }

  set(change: Partial<TicketValues>) {
    this.values.update((values) => ({ ...values, ...change }));
  }

  /** What the tracker now has. A value that the person did not touch follows it. */
  private rebase(now: Partial<TicketValues>) {
    const mine = this.values();
    const change: Partial<Record<Key, string | string[]>> = {};
    const clashes = new Set(this.clashes());
    for (const key of Object.keys(now) as Key[]) {
      const theirs = now[key] ?? '';
      if (same(mine[key], this.before[key])) change[key] = theirs;
      if (same(mine[key], this.before[key]) || same(mine[key], theirs)) clashes.delete(key);
      else if (!same(theirs, this.before[key])) clashes.add(key);
    }
    this.before = { ...this.before, ...now };
    this.set(change as Partial<TicketValues>);
    this.clashes.set([...clashes]);
  }

  /** Moves the edit onto a newer version of the ticket. The options need to be read again after that. */
  follow(issue: Issue) {
    if (issue.revision === this.original().revision) return false;
    this.original.set(issue);
    this.rebase(this.texts(issue));
    return true;
  }

  /** Reads the options and the chosen ones. They may already belong to a newer version of the ticket. */
  async load() {
    const read = ++this.reads;
    this.failed.set('');
    try {
      const metadata = await request<Metadata>('issue.fields', { id: this.original().id });
      if (read !== this.reads) return;
      this.rebase({ ...noPicks(), ...metadata.current });
      this.metadata.set(metadata);
    } catch (e) {
      if (read === this.reads) this.failed.set(failure(e));
    }
  }

  clash() {
    return new Intl.ListFormat('en').format(this.clashes().map((key) => names[key]));
  }
  /** What the tracker has for the values that both changed. */
  theirs(): Partial<TicketValues> {
    return Object.fromEntries(this.clashes().map((key) => [key, this.before[key]]));
  }
  useTheirs() {
    this.set(this.theirs());
    this.clashes.set([]);
  }

  /** What the ticket says with the edit, in the words of its page. */
  preview(): Partial<Issue> {
    const change = this.changes();
    if (!change) return {};
    const { title, description, ...picks } = change;
    const { types, priorities, milestones, sprints, labels, assignees, components, versions } =
      this.metadata() ?? {};
    const all = <T extends { id: string | number }>(
      options: readonly T[] | null | undefined,
      ids: readonly string[],
    ) => (options ?? []).filter((option) => ids.includes(String(option.id)));
    const sprint = all(sprints, [picks.sprint ?? '']).map((s) => ({
      ...s,
      startDate: '',
      endDate: '',
    }));
    const one = (options: readonly Option[] | undefined, id: string) => all(options, [id])[0]?.name;
    const names = (options: readonly Option[] | undefined, ids: readonly string[]) =>
      all(options, ids).map(({ name }) => name);
    return {
      title,
      ...(description === undefined ? {} : { description, editable: undefined, rich: undefined }),
      ...(picks.type ? { type: one(types, picks.type) } : {}),
      ...(picks.priority === undefined ? {} : { priority: one(priorities, picks.priority) }),
      ...(picks.milestone === undefined ? {} : { milestone: one(milestones, picks.milestone) }),
      ...(picks.sprint === undefined ? {} : { sprints: sprint }),
      ...(picks.labels ? { labels: picks.labels.map((id) => one(labels, id) ?? id) } : {}),
      ...(picks.assignees ? { assignees: names(assignees, picks.assignees) } : {}),
      ...(picks.components ? { components: names(components, picks.components) } : {}),
      ...(picks.versions ? { fixVersions: names(versions, picks.versions) } : {}),
    };
  }
  /** Only what the person changed. The title always goes along, because the core requires one. */
  changes(): (Partial<Picks> & { title: string; description?: string }) | undefined {
    const { title, text, criteria, ...picks } = this.values();
    const { source, editable, description = '' } = this.original();
    const change: Partial<Picks> & { description?: string } = Object.fromEntries(
      Object.entries(picks).filter(([key, value]) => !same(value, this.before[key as Key])),
    );
    if (text !== this.before.text || criteria !== this.before.criteria)
      change.description = described(source, editable ?? description, text, criteria);
    if (title.trim() === this.before.title && !Object.keys(change).length) return undefined;
    return { title: title.trim(), ...change };
  }
}
