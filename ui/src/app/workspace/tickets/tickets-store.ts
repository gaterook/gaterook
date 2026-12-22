import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { Token } from 'marked';
import { request } from '../client';
import type { TicketEdit } from './ticket-edit';

export type Provider = 'jira' | 'github';
export const providers = [
  {
    id: 'jira',
    name: 'Jira',
    label: 'Jira Cloud',
    noun: 'projects',
    icon: 'layers',
    token: 'API token',
  },
  {
    id: 'github',
    name: 'GitHub',
    label: 'GitHub Issues',
    noun: 'repositories',
    icon: 'circle-dot',
    token: 'Personal access token',
  },
] as const;
export interface Binding {
  id: string;
  provider: Provider;
  host: string;
  account: string;
  scopes: string[];
  checked: string;
  pending: boolean;
  method?: 'signin' | 'token';
  scopeNames?: Record<string, string>;
  truncated?: boolean;
}
/** An account as its ticket system writes it. */
export const accountName = ({ provider, account }: Pick<Binding, 'provider' | 'account'>) =>
  provider === 'github' ? '@' + account.replace(/^@/, '') : account;
export interface Option {
  id: string;
  name: string;
}
export interface Sprint {
  id: number;
  name: string;
  state: string;
  startDate: string;
  endDate: string;
}
export interface Comment {
  id: string;
  revision: string;
  author: string;
  body: string;
  own: boolean;
  edited: boolean;
  rich?: readonly Token[];
}
export interface Issue {
  id: string;
  key: string;
  revision: string;
  source: Provider;
  scope: string;
  project?: string;
  points?: string;
  due?: string;
  components?: string[];
  fixVersions?: string[];
  milestone?: string;
  title: string;
  description?: string;
  /** A Jira description with its formatting, when its lines do not show it. GitHub has Markdown. */
  rich?: readonly Token[];
  status: string;
  phase: 'todo' | 'active' | 'done';
  type: string;
  priority?: string;
  assignees?: string[];
  reporter?: string;
  labels?: string[];
  sprints?: Sprint[];
  comments?: Comment[];
  transitions?: Option[];
  incomplete?: boolean;
}
interface Page {
  issues: Issue[];
  partial: boolean;
  next?: string;
}
interface SourceState {
  binding: Binding;
  page?: Page;
  batches?: number;
  checked?: Date;
  error?: string;
  denied?: boolean;
}
interface Draft {
  comment: string;
  /** `theirs` is what somebody else has made of the comment in the meantime. */
  editing?: { comment: Comment; text: string; theirs?: string };
  issue?: TicketEdit;
}
/**
 * The last change of a ticket. While it is on its way, `part` says what it is about and `pending`
 * which status the ticket will have.
 */
interface Change {
  busy: boolean;
  part: '' | 'fields' | 'comment' | 'status';
  pending: string;
  error: string;
  unknown: boolean;
}
const settled: Change = { busy: false, part: '', pending: '', error: '', unknown: false };

export function hasError(e: unknown, ...codes: string[]) {
  return e instanceof Error && 'code' in e && typeof e.code === 'string' && codes.includes(e.code);
}
export function failure(e: unknown) {
  return e instanceof Error ? e.message : 'Check your connection and try again.';
}
/** The tracker or the profile no longer lets this account see the ticket. */
export const lostAccess = (e: unknown) => hasError(e, 'DENIED', 'AUTH_REQUIRED', 'INTEGRITY');

/** Enough for a day's work without holding a whole tracker in memory. */
const OPENED_TICKETS = 40;

/** No issues, account details or drafts go to browser storage. The backend owns the binding. */
@Injectable({ providedIn: 'root' })
export class TicketsStore {
  private readonly sources = signal<SourceState[]>([]);
  readonly bindings = signal<Binding[]>([]);
  readonly preferred = signal<Provider>('jira');
  readonly pending = signal<Binding[]>([]);
  readonly issues = computed(() => this.sources().flatMap((s) => s.page?.issues ?? []));
  private readonly listed = computed(() => new Map(this.issues().map((i) => [i.id, i])));
  readonly more = computed(() =>
    this.sources()
      .filter((s) => s.page?.next)
      .map((s) => s.binding),
  );
  readonly warnings = computed(() => this.sources().filter((s) => s.error || s.page?.partial));
  readonly denied = computed(
    () =>
      this.sources()
        .filter((s) => s.denied)
        .map((s) => s.binding.id),
    { equal: (a, b) => a.length === b.length && a.every((id, index) => b[index] === id) },
  );
  readonly busy = signal(false);
  readonly ready = signal(false);
  readonly error = signal('');
  readonly drafts = new Map<string, Draft>();
  /** Tickets opened in this session, most recent last. A return visit starts from them. */
  private readonly opened = signal<ReadonlyMap<string, Issue>>(new Map());
  /** A change goes on while the person looks at something else, so its state is not in the page. */
  private readonly changes = signal<ReadonlyMap<string, Change>>(new Map());
  /** How many changes of a ticket were saved. */
  private readonly versions = new Map<string, number>();
  private epoch = 0;
  private dirty = false;

  /** A successful mutation needs a new page even if an older refresh was in flight. */
  changed() {
    if (this.busy()) this.dirty = true;
    else void this.refresh();
  }

  constructor() {
    const active = () => {
      if (!document.hidden && this.bindings().length) void this.refresh();
    };
    const id = window.setInterval(active, 30_000);
    window.addEventListener('focus', active);
    inject(DestroyRef).onDestroy(() => {
      window.clearInterval(id);
      window.removeEventListener('focus', active);
      this.epoch++;
    });
  }

  private accept(bindings: Binding[]) {
    const active = bindings.filter((b) => !b.pending);
    if (JSON.stringify(this.bindings()) !== JSON.stringify(active)) {
      this.bindings.set(active);
      this.sources.update((rows) =>
        active.map((binding) => {
          const old = rows.find((s) => s.binding.id === binding.id);
          return old && JSON.stringify(old.binding) === JSON.stringify(binding) ? old : { binding };
        }),
      );
    }
    this.pending.set(bindings.filter((b) => b.pending));
    this.forget((id) => !active.some((b) => id.startsWith(b.id + '.')));
    this.ready.set(true);
  }

  async configure(method: string, input: object, current = () => true) {
    const bindings = await request<Binding[]>(method, input);
    if (!current()) return;
    this.epoch++;
    this.busy.set(false);
    this.error.set('');
    this.accept(bindings);
    if (method !== 'integration.begin') void this.refresh();
  }

  refresh(only?: string) {
    return this.sync(only, false);
  }

  async loadMore(id: string) {
    if (this.more().some((b) => b.id === id)) await this.sync(id, true);
  }

  /** Refresh only the batches already requested. Publish them together with their new cursor. */
  private async read(source: SourceState, append: boolean, epoch: number) {
    const { binding } = source;
    const previous = append ? source.page : undefined;
    const issues = new Map(previous?.issues.map((i) => [i.id, i]));
    let partial = previous?.partial ?? false;
    let next = previous?.next;
    let batches = previous ? (source.batches ?? 1) : 0;
    const limit = previous ? batches + 1 : (source.batches ?? 1);
    do {
      const page = await request<Page>('issue.list', {
        id: binding.id,
        ...(next ? { cursor: next } : {}),
      });
      if (epoch !== this.epoch) return;
      for (const issue of page.issues) {
        if (!issues.has(issue.id)) issues.set(issue.id, issue);
      }
      batches++;
      partial ||= page.partial;
      if (next && next === page.next) {
        partial = true;
        next = undefined;
        break;
      }
      next = page.next;
    } while (next && batches < limit);
    return {
      binding,
      page: { issues: [...issues.values()], partial, next },
      batches,
      checked: previous ? source.checked : new Date(),
    };
  }

  private async sync(only: string | undefined, append: boolean) {
    if (this.busy()) return;
    const epoch = ++this.epoch;
    this.busy.set(true);
    this.error.set('');
    try {
      const current = await request<Binding[]>('integration.status');
      if (epoch !== this.epoch) return;
      this.accept(current);
      for (const old of this.sources()) {
        const { binding } = old;
        if (only && only !== binding.id) continue;
        let result: SourceState;
        try {
          const snapshot = await this.read(old, append, epoch);
          if (!snapshot) return;
          result = snapshot;
        } catch (e) {
          if (epoch !== this.epoch) return;
          // Keep summaries only for a transient failure while the profile remains unlocked.
          const retryable =
            hasError(e, 'UNAVAILABLE', 'RATE_LIMITED') &&
            !!old.checked &&
            Date.now() - old.checked.getTime() < 120_000;
          const denied = lostAccess(e);
          if (denied) this.forget((id) => id.startsWith(binding.id + '.'));
          result = { ...(retryable ? old : {}), binding, error: failure(e), denied };
          if (hasError(e, 'STALE')) result.batches = old.batches;
        }
        if (epoch !== this.epoch) return;
        this.sources.update((rows) => rows.map((s) => (s.binding.id === binding.id ? result : s)));
      }
    } catch (e) {
      if (epoch === this.epoch) {
        this.accept([]);
        this.error.set(failure(e));
      }
    } finally {
      if (epoch === this.epoch) {
        this.busy.set(false);
        if (this.dirty) {
          this.dirty = false;
          void this.refresh();
        }
      }
    }
  }

  async load(id: string): Promise<Issue> {
    const version = this.versions.get(id);
    const issue = await request<Issue>('issue.get', { id });
    if (!this.visible(issue))
      throw Object.assign(new Error('This ticket is no longer available.'), { code: 'DENIED' });
    // An answer from before a change that was saved in the meantime is out of date.
    if (version !== this.versions.get(id)) return this.detail(id) ?? this.load(id);
    return issue;
  }
  /** Keeps what a change has made of a ticket. The lists need a new page after it. */
  saved(issue: Issue) {
    this.versions.set(issue.id, (this.versions.get(issue.id) ?? 0) + 1);
    this.keep(issue);
    this.changed();
  }
  change(id: string) {
    return this.changes().get(id) ?? settled;
  }
  mark(id: string, change: Partial<Change>) {
    this.changes.update((all) => new Map(all).set(id, { ...this.change(id), ...change }));
  }

  /** A ticket from the lists, or one that was opened. */
  known(id: string) {
    return this.listed().get(id) ?? this.detail(id);
  }
  /** The last full version of a ticket, while its connection still allows it. */
  detail(id: string) {
    const issue = this.opened().get(id);
    return issue && this.visible(issue) ? issue : undefined;
  }
  keep(issue: Issue) {
    const rows = [...this.opened()].filter(([id]) => id !== issue.id);
    rows.push([issue.id, issue]);
    this.opened.set(new Map(rows.slice(-OPENED_TICKETS)));
  }
  /** Removes private text together with access to it. */
  forget(gone: (id: string) => boolean) {
    for (const id of this.drafts.keys()) if (gone(id)) this.drafts.delete(id);
    const without = <T>(rows: ReadonlyMap<string, T>) =>
      [...rows.keys()].some(gone) ? new Map([...rows].filter(([id]) => !gone(id))) : rows;
    this.opened.update(without);
    this.changes.update(without);
  }

  visible(issue: Issue) {
    return this.bindings().some(
      (b) =>
        !this.denied().includes(b.id) &&
        issue.id.startsWith(b.id + '.') &&
        b.provider === issue.source &&
        b.scopes.includes(issue.scope),
    );
  }

  source(issue: Issue) {
    return this.binding(issue.id);
  }
  /** The connection that a ticket belongs to. */
  binding(ticket: string) {
    return this.bindings().find((b) => ticket.startsWith(b.id + '.'));
  }
  /** Whether this computer may still name a ticket. Nothing is hidden before the connections are known. */
  allows(ticket: string) {
    if (!ticket || !this.ready()) return true;
    const binding = this.binding(ticket);
    return !!binding && !this.denied().includes(binding.id);
  }
  scopeName(issue: Issue) {
    return issue.project || this.source(issue)?.scopeNames?.[issue.scope] || issue.scope;
  }
  /** The name that the ticket system of an issue has for somebody. */
  person(issue: Issue, name: string) {
    return name === 'You' ? this.source(issue)?.account || name : name;
  }
  /** The name of the person at this computer. Jira has the full one, GitHub only a login. */
  readonly me = computed(() => {
    const names = this.bindings()
      .filter((b) => !b.pending && b.account)
      .map((b) => b.account);
    return names.find((name) => name.trim().includes(' ')) ?? names[0] ?? '';
  });
  /** The name that gives an avatar its letters. The person has the same ones everywhere. */
  avatar(name: string) {
    return name === 'You' ? this.me() || name : name;
  }

  draft(id: string) {
    if (!this.drafts.has(id)) this.drafts.set(id, { comment: '' });
    return this.drafts.get(id)!;
  }
}
