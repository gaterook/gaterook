import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { initials, personTone } from './ticket-icons';
import { TaskRun } from './task-view';
import { DatePipe } from '@angular/common';
import {
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { request } from '../client';
import { Comment, Issue, TicketsStore, failure, hasError } from './tickets-store';

@Component({
  selector: 'gw-ticket',
  imports: [FormsModule, DatePipe, GwMenu, GwMenuTrigger, GwIcon],
  templateUrl: './ticket.html',
})
export class Ticket {
  readonly store = inject(TicketsStore);
  readonly runs = input<readonly TaskRun[]>([]);
  readonly projects = input<readonly { id: string; name: string }[]>([]);
  readonly projectID = input('');
  readonly assign = output<{ issue: Issue; id: string }>();
  readonly initials = initials;
  readonly personTone = personTone;
  get project() {
    return this.projects().find((p) => p.id === this.projectID());
  }
  get statuses() {
    const issue = this.issue();
    if (!issue) return [];
    const names =
      issue.source === 'jira' ? ['to do', 'in progress', 'in review', 'done'] : ['open', 'closed'];
    const index = (s: string) => {
      const i = names.indexOf(s.toLowerCase());
      return i === -1 ? 99 : i;
    };
    return [
      { name: issue.status, id: '' },
      ...(issue.transitions ?? []).filter((t) => t.name !== issue.status),
    ].sort((a, b) => index(a.name) - index(b.name));
  }
  readonly marks = new Map([
    ['Claude Desktop', 'claude-desktop.png'],
    ['Codex', 'codex.png'],
    ['GitHub Copilot', 'github-copilot.svg'],
    ['Cursor', 'cursor.png'],
    ['Antigravity', 'antigravity.png'],
  ]);
  agent(value: string) {
    const key = value.split(' · ')[0];
    return (
      [...this.marks.keys()].find(
        (n) =>
          n.toLowerCase().replaceAll(' ', '-') === key ||
          (n === 'GitHub Copilot' && key === 'copilot'),
      ) ?? key
    );
  }
  today(value: string) {
    return new Date(value).toDateString() === new Date().toDateString();
  }
  facts(i: Issue) {
    const owners = i.assignees?.map((n) => this.store.person(i, n)).join(', ') || 'Unassigned';
    if (i.source === 'github')
      return [
        ['Repository', i.scope],
        ['Assignees', owners],
        ['Labels', i.labels?.join(', ') || 'None'],
        ['Milestone', i.milestone || 'None'],
      ];
    const sprint =
      i.sprints?.find((s) => s.state === 'active') ?? i.sprints?.find((s) => s.state === 'future');
    return [
      ['Project', this.store.scopeName(i)],
      ['Type', i.type],
      ['Assignee', owners],
      ['Priority', i.priority],
      ['Sprint', sprint?.name || 'Backlog'],
      ['Reporter', i.reporter ? this.store.person(i, i.reporter) : ''],
      ['Points', i.points],
      ['Due', i.due],
      ['Labels', i.labels?.join(', ')],
      ['Components', i.components?.join(', ')],
      ['Fix versions', i.fixVersions?.join(', ')],
    ].filter(([, v]) => !!v);
  }
  readonly brief = computed(() => {
    const text = this.issue()?.description ?? '';
    const lines = text.split(/\r?\n/);
    const heading = lines.findIndex((line) =>
      /^#{0,6}\s*acceptance criteria:?$/i.test(line.trim()),
    );
    const criteria = lines.slice(heading + 1).filter((line) => line.trim());
    if (heading < 0 || !criteria.length || criteria.some((line) => !/^[-*•]\s+/.test(line)))
      return { text, criteria: [] };
    return {
      text: lines.slice(0, heading).join('\n').trimEnd(),
      criteria: criteria.map((line) => line.slice(1).trim()),
    };
  });
  readonly ticketId = input.required<string>();
  readonly simulated = input(false);
  readonly start = output<Issue>();
  readonly issue = signal<Issue | undefined>(undefined);
  readonly error = signal('');
  readonly busy = signal(false);
  readonly pending = signal('');
  readonly unknown = signal(false);
  private revision = 0;
  constructor() {
    effect(() => {
      const id = this.ticketId();
      const binding = this.store.bindings().find((b) => id.startsWith(b.id + '.'));
      if (
        (!binding && this.store.ready()) ||
        (binding && this.store.denied().includes(binding.id))
      ) {
        this.revision++;
        this.issue.set(undefined);
        this.error.set('This ticket is no longer available.');
        return;
      }
      if (binding) untracked(() => void this.reload());
    });
  }
  ngOnInit() {
    if (!this.store.ready()) void this.store.refresh();
  }
  async reload() {
    const rev = ++this.revision;
    this.error.set('');
    this.issue.set(undefined);
    this.unknown.set(false);
    this.pending.set('');
    this.busy.set(false);
    try {
      const issue = await this.store.load(this.ticketId());
      if (this.revision === rev) this.issue.set(issue);
    } catch (e) {
      if (this.revision === rev) this.error.set(failure(e));
    }
  }
  edit(i: Issue) {
    this.store.draft(i.id).issue = {
      original: i,
      title: i.title,
      description: i.description ?? '',
    };
  }
  editComment(i: Issue, c: Comment) {
    if (c.own) this.store.draft(i.id).editing = { comment: c, text: c.body };
  }
  async save(i: Issue) {
    const draft = this.store.draft(i.id);
    if (!draft.issue) return;
    const { original, title, description } = draft.issue;
    if (
      await this.write(original, 'issue.edit', {
        title,
        ...(description === (original.description ?? '') ? {} : { description }),
      })
    )
      delete draft.issue;
  }
  keydown(e: KeyboardEvent, i: Issue) {
    if (e.key === 'Escape') delete this.store.draft(i.id).editing;
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault();
      void this.comment(i);
    }
  }
  async comment(i: Issue) {
    const draft = this.store.draft(i.id);
    const editing = draft.editing;
    const body = editing?.text ?? draft.comment;
    if (!body.trim()) return;
    if (editing) {
      if (
        await this.write(i, 'comment.edit', {
          comment: editing.comment.id,
          commentRevision: editing.comment.revision,
          body,
        })
      )
        delete draft.editing;
    } else if (await this.write(i, 'comment.create', { body })) draft.comment = '';
  }
  async transition(i: Issue, status: string) {
    if (!status) return;
    this.pending.set(i.transitions?.find((t) => t.id === status)?.name ?? '');
    await this.write(i, 'issue.transition', { status });
    this.pending.set('');
  }
  private async write(i: Issue, method: string, input: object) {
    if (this.busy() || this.unknown()) return false;
    const rev = this.revision;
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await request<Issue>(method, { id: i.id, revision: i.revision, ...input });
      if (this.revision !== rev || !this.store.visible(result)) return false;
      this.issue.set(result);
      this.store.changed();
      return true;
    } catch (e) {
      if (this.revision === rev) {
        const message = failure(e);
        this.error.set(message);
        if (hasError(e, 'OUTCOME_UNKNOWN')) this.unknown.set(true);
        if (hasError(e, 'DENIED', 'AUTH_REQUIRED')) this.issue.set(undefined);
      }
      return false;
    } finally {
      if (this.revision === rev) this.busy.set(false);
    }
  }
}
