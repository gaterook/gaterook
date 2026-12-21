import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { request } from '../client';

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
}
interface SourceState {
  binding: Binding;
  page?: Page;
  checked?: Date;
  error?: string;
  denied?: boolean;
}
interface Draft {
  comment: string;
  editing?: { comment: Comment; text: string };
  issue?: { original: Issue; title: string; description: string };
}

export function hasError(e: unknown, ...codes: string[]) {
  return e instanceof Error && 'code' in e && typeof e.code === 'string' && codes.includes(e.code);
}
export function failure(e: unknown) {
  return e instanceof Error ? e.message : 'Check your connection and try again.';
}

/** No issues, account details or drafts go to browser storage. The backend owns the binding. */
@Injectable({ providedIn: 'root' })
export class TicketsStore {
  private readonly sources = signal<SourceState[]>([]);
  readonly bindings = signal<Binding[]>([]);
  readonly preferred = signal<Provider>('jira');
  readonly pending = signal<Binding[]>([]);
  readonly issues = computed(() => this.sources().flatMap((s) => s.page?.issues ?? []));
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
    if (JSON.stringify(this.bindings()) !== JSON.stringify(active)) this.bindings.set(active);
    this.pending.set(bindings.filter((b) => b.pending));
    this.sources.update((rows) =>
      active.map(
        (binding) =>
          rows.find(
            (s) => s.binding.id === binding.id && s.binding.checked === binding.checked,
          ) ?? { binding },
      ),
    );
    for (const id of this.drafts.keys()) {
      if (!active.some((b) => id.startsWith(b.id + '.'))) this.drafts.delete(id);
    }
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

  async refresh(only?: string) {
    if (this.busy()) return;
    const epoch = ++this.epoch;
    this.busy.set(true);
    this.error.set('');
    try {
      const current = await request<Binding[]>('integration.status');
      if (epoch !== this.epoch) return;
      this.accept(current);
      for (const { binding } of this.sources()) {
        if (only && only !== binding.id) continue;
        let result: SourceState;
        try {
          const page = await request<Page>('issue.list', { id: binding.id });
          result = { binding, page, checked: new Date() };
        } catch (e) {
          if (epoch !== this.epoch) return;
          // Keep summaries only for a transient failure while the profile remains unlocked.
          const old = this.sources().find((s) => s.binding.id === binding.id);
          const retryable =
            hasError(e, 'UNAVAILABLE', 'RATE_LIMITED') &&
            !!old?.checked &&
            Date.now() - old.checked.getTime() < 120_000;
          const denied = hasError(e, 'DENIED', 'AUTH_REQUIRED', 'INTEGRITY');
          if (denied) {
            for (const id of this.drafts.keys()) {
              if (id.startsWith(binding.id + '.')) this.drafts.delete(id);
            }
          }
          result = { ...(retryable ? old : {}), binding, error: failure(e), denied };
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

  async load(id: string) {
    const issue = await request<Issue>('issue.get', { id });
    if (!this.visible(issue)) throw new Error('This ticket is no longer available.');
    return issue;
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
    return this.bindings().find((b) => issue.id.startsWith(b.id + '.'));
  }
  scopeName(issue: Issue) {
    return issue.project || this.source(issue)?.scopeNames?.[issue.scope] || issue.scope;
  }
  person(issue: Issue, name: string) {
    return name === 'You' ? this.source(issue)?.account || name : name;
  }

  draft(id: string) {
    if (!this.drafts.has(id)) this.drafts.set(id, { comment: '' });
    return this.drafts.get(id)!;
  }
}
