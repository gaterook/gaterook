import { DatePipe, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  TemplateRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { request } from '../client';
import type { Project } from '../model';
import { AgentMark, Loading, RunState, SourceMark, agentName } from '../parts';
import { ProjectPicker } from '../project-picker';
import { briefOf, splitTitle } from '../run-view';
import { TaskRun } from './task-view';
import { TicketEdit } from './ticket-edit';
import { TicketForm } from './ticket-form';
import { initials, personTone } from './ticket-icons';
import { Comment, Issue, TicketsStore, failure, hasError, lostAccess } from './tickets-store';

const unavailable = 'This ticket is no longer available.';
const known = {
  jira: ['Project', 'Type', 'Assignee', 'Priority', 'Sprint'],
  github: ['Repository', 'Assignees', 'Labels'],
};

/**
 * A task with its issue and every run on it. The issue has to come from the tracker, but runs, drafts
 * and the project choice are on this computer, so the page opens with whatever is already known.
 */
@Component({
  selector: 'gw-ticket',
  imports: [
    FormsModule,
    DatePipe,
    NgTemplateOutlet,
    GwMenu,
    GwMenuTrigger,
    GwIcon,
    AgentMark,
    Loading,
    ProjectPicker,
    RunState,
    SourceMark,
    TicketForm,
  ],
  templateUrl: './ticket.html',
})
export class Ticket {
  readonly store = inject(TicketsStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);

  readonly ticketId = input.required<string>();
  /** The open tab: the issue, the run being prepared, or the id of a started run. */
  readonly view = input('issue');
  /** Started runs in the order they were created. */
  readonly runs = input<readonly TaskRun[]>([]);
  /** A run is being prepared, so it has its own tab. */
  readonly drafting = input(false);
  readonly projects = input<readonly Project[]>([]);
  readonly folders = input<Readonly<Record<string, string>>>({});
  readonly projectID = input('');
  readonly simulated = input(false);
  /** Run details are closed and can be opened. */
  readonly closed = input(false);
  readonly banner = input<TemplateRef<unknown>>();
  /** Where the run will work. The context says that the ticket which decides it is still unknown. */
  readonly setup = input<TemplateRef<unknown>>();
  readonly thread = input<TemplateRef<unknown>>();
  readonly reply = input<TemplateRef<unknown>>();
  readonly side = input<TemplateRef<unknown>>();
  /** Loads with the first edit, so this file names no class of it. */
  private readonly form = viewChild<{ validate(): boolean }>('form');

  readonly open = output<string>();
  readonly stop = output<void>();
  readonly panel = output<void>();
  /** The work project of the ticket. An empty value removes it from its project. */
  readonly assign = output<string>();
  readonly addProject = output<void>();

  readonly initials = initials;
  readonly personTone = personTone;
  readonly agentName = agentName;

  /** The full ticket: from this visit once `fresh`, otherwise from an earlier one. */
  readonly issue = computed(() => this.store.detail(this.ticketId()));
  readonly fresh = signal(false);
  readonly failed = signal('');
  readonly gone = signal('');
  readonly error = signal('');
  readonly busy = signal(false);
  readonly pending = signal('');
  readonly unknown = signal(false);
  readonly loading = computed(() => !this.fresh() && !this.failed() && !this.gone());

  /** The most recent facts. A task list row is newer than a ticket from an earlier visit. */
  readonly head = computed(() => {
    if (this.gone()) return;
    const full = this.issue();
    if (full && this.fresh()) return full;
    return this.store.issues().find((i) => i.id === this.ticketId()) ?? full;
  });
  readonly run = computed(() => this.runs().find((r) => r.id === this.view()));
  readonly source = computed(
    () =>
      this.head()?.source ??
      this.store.bindings().find((b) => this.ticketId().startsWith(b.id + '.'))?.provider,
  );
  readonly tracker = computed(() => {
    const source = this.source();
    return source === 'jira' ? 'Jira' : source === 'github' ? 'GitHub' : '';
  });
  /** A run keeps the key and title it started with, even without access to its ticket. */
  private readonly started = computed(() =>
    splitTitle((this.run() ?? this.runs()[0])?.title ?? ''),
  );
  readonly key = computed(() => this.head()?.key || this.started().key);
  readonly title = computed(() => this.head()?.title || this.started().title);
  readonly wait = computed(
    () =>
      'Loading ' + (this.key() || 'the task') + (this.tracker() ? ' from ' + this.tracker() : ''),
  );
  readonly brief = computed(() => briefOf(this.issue()?.description ?? ''));
  readonly names = computed(() => known[this.source() ?? 'jira']);
  readonly canEdit = computed(() => this.fresh() && !this.busy() && !this.unknown());

  private current = '';
  private wanted = '';
  /** Only the last read may answer, and none that began before a saved change. */
  private reads = 0;
  /** A change belongs to the ticket that was on screen when it was sent. */
  private visit = 0;

  constructor() {
    effect(() => {
      const id = this.ticketId();
      const binding = this.store.bindings().find((b) => id.startsWith(b.id + '.'));
      const lost = binding ? this.store.denied().includes(binding.id) : this.store.ready();
      untracked(() => {
        if (id !== this.current || lost) {
          this.current = id;
          this.wanted = '';
          this.visit++;
          this.reads++;
          this.reset();
        }
        if (lost) this.gone.set(unavailable);
        else if (binding) void this.read();
      });
    });
    effect(() => {
      const issue = this.issue();
      if (issue && this.fresh()) untracked(() => this.follow(issue));
    });
    effect(() => {
      this.view();
      this.settle();
      afterNextRender(
        () =>
          this.host
            .querySelector('.studio-runs [aria-selected=true]')
            ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }),
        { injector: this.injector },
      );
    });
  }
  ngOnInit() {
    if (!this.store.ready()) void this.store.refresh();
  }

  private reset() {
    this.fresh.set(false);
    this.failed.set('');
    this.gone.set('');
    this.error.set('');
    this.unknown.set(false);
    this.pending.set('');
    this.busy.set(false);
  }
  /** Asks the tracker again, for instance after a failure or an unknown outcome. */
  reload() {
    this.visit++;
    this.reset();
    return this.read();
  }
  private async read() {
    const read = ++this.reads;
    const id = this.ticketId();
    try {
      const issue = await this.store.load(id);
      if (read !== this.reads) return;
      this.store.keep(issue);
      this.failed.set('');
      this.gone.set('');
      this.fresh.set(true);
    } catch (e) {
      if (read !== this.reads) return;
      if (lostAccess(e)) this.lose(e);
      else if (!this.fresh()) this.failed.set(failure(e));
    }
  }
  private lose(e: unknown) {
    this.store.forget((id) => id === this.ticketId());
    this.fresh.set(false);
    this.gone.set(failure(e));
  }

  statuses(i: Issue) {
    const names =
      i.source === 'jira' ? ['to do', 'in progress', 'in review', 'done'] : ['open', 'closed'];
    const index = (s: string) => {
      const at = names.indexOf(s.toLowerCase());
      return at === -1 ? 99 : at;
    };
    return [
      { name: i.status, id: '' },
      ...((this.fresh() && i.transitions) || []).filter((t) => t.name !== i.status),
    ].sort((a, b) => index(a.name) - index(b.name));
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

  /** Focuses a control once it is on the page. Opening another tab can take one more render. */
  private focus(selector: string) {
    this.wanted = selector;
    this.settle();
  }
  private settle() {
    afterNextRender(
      () => {
        const target = this.wanted && this.host.querySelector<HTMLElement>(this.wanted);
        if (!target) return;
        this.wanted = '';
        target.focus();
      },
      { injector: this.injector },
    );
  }
  /** Opens the discussion from a run. */
  showComments() {
    this.open.emit('issue');
    this.focus('#comments-heading');
  }
  /** Continues an edit that is not saved yet, or starts one. */
  edit(i: Issue) {
    const draft = this.store.draft(i.id);
    if (!draft.issue) {
      draft.issue = new TicketEdit(i);
      void this.options(draft.issue);
    }
    if (this.view() !== 'issue') this.open.emit('issue');
    this.focus('#summary');
  }
  cancel() {
    delete this.store.draft(this.ticketId()).issue;
    this.focus('#edit-issue');
  }
  /** Keeps an unsaved edit on the version of the ticket that the page shows. */
  private follow(issue: Issue) {
    const edit = this.store.draft(issue.id).issue;
    if (edit && (edit.follow(issue) || !edit.metadata())) void this.options(edit);
  }
  /** Asks what the form can offer. A ticket that changed since it was opened is read again. */
  private async options(edit: TicketEdit) {
    await edit.load();
    const { id, revision } = edit.original();
    const now = edit.metadata()?.revision;
    if (now && now !== revision && id === this.ticketId()) void this.read();
  }
  editComment(i: Issue, c: Comment) {
    if (!c.own) return;
    this.store.draft(i.id).editing = { comment: c, text: c.body };
    this.focus('#comment');
  }
  closeComment(i: Issue) {
    const draft = this.store.draft(i.id);
    const id = draft.editing?.comment.id;
    delete draft.editing;
    const index = this.issue()?.comments?.findIndex((c) => c.id === id) ?? -1;
    if (index >= 0) this.focus(`[data-edit-comment="${index}"]`);
  }
  async save() {
    const draft = this.store.draft(this.ticketId());
    const edit = draft.issue;
    if (!edit || !this.form()?.validate()) return;
    if (!edit.changes() || (await this.write(() => this.send(edit)))) this.cancel();
  }
  private async send(edit: TicketEdit) {
    const save = () => this.change(edit.original(), 'issue.edit', edit.changes() ?? {});
    const { revision } = edit.original();
    try {
      return await save();
    } catch (e) {
      if (!hasError(e, 'STALE')) throw e;
      // Somebody else changed the ticket. Only a value that both changed needs a decision.
      await this.read();
      const latest = this.issue();
      if (latest) edit.follow(latest);
      if (!latest || latest.revision === revision) throw e;
      await edit.load();
      if (edit.clashes().length) return undefined;
      if (edit.metadata()?.revision !== latest.revision) throw e;
      return edit.changes() ? save() : latest;
    }
  }
  keydown(e: KeyboardEvent, i: Issue) {
    if (e.key === 'Escape' && this.store.draft(i.id).editing) this.closeComment(i);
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
      if (body === editing.comment.body) {
        this.closeComment(i);
        return;
      }
      if (
        await this.write(() =>
          this.change(i, 'comment.edit', {
            comment: editing.comment.id,
            commentRevision: editing.comment.revision,
            body,
          }),
        )
      )
        this.closeComment(i);
    } else if (await this.write(() => this.change(i, 'comment.create', { body }))) {
      draft.comment = '';
      this.focus('#comment');
    }
  }
  async transition(i: Issue, status: string) {
    if (!status) return;
    this.pending.set(i.transitions?.find((t) => t.id === status)?.name ?? '');
    await this.write(() => this.change(i, 'issue.transition', { status }));
    this.pending.set('');
  }
  private change(i: Issue, method: string, input: object) {
    return request<Issue>(method, { id: i.id, revision: i.revision, ...input });
  }
  /** Runs one change at a time. It resolves to true once the tracker has confirmed it. */
  private async write(act: () => Promise<Issue | undefined>) {
    if (this.busy() || this.unknown()) return false;
    const visit = this.visit;
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await act();
      if (!result || visit !== this.visit || !this.store.visible(result)) return false;
      this.reads++;
      this.store.keep(result);
      this.fresh.set(true);
      this.store.changed();
      return true;
    } catch (e) {
      if (visit === this.visit) {
        if (hasError(e, 'OUTCOME_UNKNOWN')) this.unknown.set(true);
        if (hasError(e, 'DENIED', 'AUTH_REQUIRED')) this.lose(e);
        else this.error.set(failure(e));
      }
      return false;
    } finally {
      if (visit === this.visit) this.busy.set(false);
    }
  }
}
