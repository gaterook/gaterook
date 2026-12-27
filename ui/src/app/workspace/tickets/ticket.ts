import { DatePipe, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  DestroyRef,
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
import { Toasts } from '../../kit/toast';
import { isAddress, safeWebHref } from '../address';
import { Address, AddressLink, Linked } from '../address-link';
import { request } from '../client';
import { Files } from '../files';
import { Formatted } from '../formatted';
import type { Project } from '../model';
import { AgentMark, BusyButton, Loading, RunState, SourceMark, agentName } from '../parts';
import { Pictures } from '../pictures';
import { ProjectPicker } from '../project-picker';
import type { ClosedTicket, Closing, Moving } from '../review-actions';
import { DeleteRunButton } from '../run-delete';
import { briefOf, splitTitle } from '../run-view';
import { StageStepper } from '../work/stage-parts';
import { changedSince, present, stageOf, suggested } from '../work/stages';
import { TaskRun } from './task-view';
import { TicketEdit } from './ticket-edit';
import { TicketForm } from './ticket-form';
import { TicketText } from './ticket-text';
import { initials, personTone } from './ticket-icons';
import { issueURL } from './ticket-name';
import { SHARED } from './source-notes';
import {
  Comment,
  Issue,
  TicketsStore,
  ending,
  failure,
  grantOf,
  hasError,
  limitText,
  lostAccess,
  moved,
  refusedText,
  sharesLimit,
} from './tickets-store';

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
    Address,
    AddressLink,
    AgentMark,
    BusyButton,
    DeleteRunButton,
    Files,
    Formatted,
    Linked,
    Loading,
    ProjectPicker,
    RunState,
    SourceMark,
    StageStepper,
    TicketForm,
    TicketText,
  ],
  templateUrl: './ticket.html',
})
export class Ticket {
  readonly store = inject(TicketsStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly toasts = inject(Toasts);
  private readonly owner = inject(DestroyRef);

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
  /** The agent of the run being prepared, once that has been sent off. Its conversation shows already. */
  readonly departing = input('');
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
  readonly encode = encodeURIComponent;
  readonly safeHref = safeWebHref;
  readonly isAddress = isAddress;
  readonly personTone = personTone;
  readonly agentName = agentName;

  /** The full ticket: from this visit once `fresh`, otherwise from an earlier one. */
  readonly issue = computed(() => this.store.detail(this.ticketId()));
  readonly fresh = signal(false);
  readonly failed = signal('');
  readonly gone = signal('');
  readonly change = computed(() => this.store.change(this.ticketId()));
  private readonly binding = computed(() => this.store.binding(this.ticketId()), {
    // Another check of the same account gives no reason to read the ticket again. The end of a limit does.
    equal: (a, b) =>
      a === b || (!!a && !!b && a.limited === b.limited && grantOf(a) === grantOf(b)),
  });
  /** Says until when the ticket system refuses to send the ticket. */
  readonly limit = computed(() => {
    const binding = this.binding();
    return binding && !this.fresh() && !this.gone() ? limitText(binding) : '';
  });
  readonly shared = computed(() => {
    const binding = this.binding();
    return binding && sharesLimit(binding) ? SHARED : '';
  });
  /** The account of this ticket needs a new token. */
  readonly refused = computed(() => this.store.refused().includes(this.binding()?.id ?? ''));
  readonly loading = computed(
    () => !this.fresh() && !this.failed() && !this.gone() && !this.limit(),
  );

  /** The most recent facts. A task list row is newer than a ticket from an earlier visit. */
  readonly head = computed(() => {
    if (this.gone()) return;
    const full = this.issue();
    if (full && this.fresh()) return full;
    return this.store.issues().find((i) => i.id === this.ticketId()) ?? full;
  });
  readonly run = computed(() => this.runs().find((r) => r.id === this.view()));
  /** The run that says how the task stands. */
  private readonly present = computed(() => present(this.runs(), this.view()));
  /** Where the task stands, by all of its runs and by its ticket. */
  readonly stage = computed(() => stageOf(this.present(), this.head()));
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
  /** Where the ticket is in its tracker, for other people. */
  readonly address = computed(() => {
    const issue = this.head();
    return issue ? issueURL(issue, this.store.bindings()) : '';
  });
  readonly title = computed(() => this.head()?.title || this.started().title);
  readonly wait = computed(
    () =>
      'Loading ' + (this.key() || 'the task') + (this.tracker() ? ' from ' + this.tracker() : ''),
  );
  readonly brief = computed(() => briefOf(this.issue()?.description ?? ''));
  /** The core reads only pictures of this kind and size. */
  protected readonly files = computed(() =>
    (this.issue()?.files ?? []).map(({ id, name, size, type = '' }) => ({
      id,
      name,
      picture:
        /^image\/(png|jpeg|gif|webp)$/.test(type) && size <= 5 << 20
          ? this.pictures.ofTicket(this.ticketId(), id)
          : undefined,
    })),
  );
  readonly names = computed(() => known[this.source() ?? 'jira']);
  readonly canEdit = computed(() => this.fresh() && !this.change().busy && !this.change().unknown);

  /**
   * The one change that finishes the ticket, for a person whose work is merged. A choice between
   * several statuses stays in the status menu.
   */
  readonly closing = computed<Closing | undefined>(() => {
    const issue = this.issue();
    const { busy, unknown } = this.change();
    if (!issue || !this.fresh() || unknown || issue.phase === 'done') return undefined;
    const done = ending(issue);
    if (!done) return undefined;
    return {
      label: issue.source === 'github' ? 'Close ' + issue.key : `Move ${issue.key} to ${done.name}`,
      still: `${this.tracker()} still says ${issue.status}`,
      busy,
      run: () => this.transition(issue, done.id),
    };
  });

  /** The next status that the work on screen suggests for the ticket. The person moves it there with a press. */
  readonly moving = computed<Moving | undefined>(() => {
    const [run, issue] = [this.run(), this.issue()];
    const { busy, unknown } = this.change();
    const next = run && issue && this.fresh() && !unknown ? suggested(run, issue) : undefined;
    if (!issue || !next) return undefined;
    return {
      label: `Move ${next.back ? 'back ' : ''}to ${next.name}`,
      back: next.back,
      says: `${this.tracker()} says ${issue.status}`,
      busy,
      run: () => this.transition(issue, next.id),
    };
  });

  /** What the run on screen has to say about its ticket once that is closed. */
  readonly closedTicket = computed<ClosedTicket | undefined>(() => {
    const [run, issue] = [this.run(), this.head()];
    if (!run || issue?.phase !== 'done') return undefined;
    const over = !changedSince(run, issue);
    return {
      over,
      says: over
        ? `${this.tracker()} says ${issue.status}`
        : `changed after ${issue.key} was closed`,
    };
  });

  private readonly pictures = inject(Pictures);
  private current = '';
  private wanted = '';
  /** Only the last read may answer. */
  private reads = 0;
  /** A change may move the focus only while the person is still where it was sent. */
  private visit = 0;

  constructor() {
    effect(() => {
      const id = this.ticketId();
      const binding = this.binding();
      const lost = binding ? this.store.denied().includes(binding.id) : this.store.ready();
      const refused = this.refused();
      untracked(() => {
        if (id !== this.current || lost) {
          this.leave();
          this.current = id;
          this.wanted = '';
          this.reads++;
          this.reset();
        }
        if (lost) this.gone.set(refused && binding ? refusedText(binding) : unavailable);
        // The ticket comes as soon as the limit ends.
        else if (binding && !binding.limited) void this.read();
      });
    });
    effect(() => {
      const issue = this.issue();
      if (issue && this.fresh()) untracked(() => this.follow(issue));
    });
    let seen = { id: '', merged: 0 };
    effect(() => {
      const id = this.ticketId();
      const merged = this.runs().filter((run) => run.status === 'Merged').length;
      const more = id === seen.id && merged > seen.merged;
      seen = { id, merged };
      // A merge can change the ticket too, as when its pull request closes the issue.
      if (more && untracked(this.fresh)) untracked(() => void this.read(true));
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
    inject(DestroyRef).onDestroy(() => this.leave());
  }
  ngOnInit() {
    if (!this.store.ready()) void this.store.refresh();
  }

  private reset() {
    this.fresh.set(false);
    this.failed.set('');
    this.gone.set('');
  }
  /** The person has seen the last error, unless they have to act on it. */
  private leave() {
    this.visit++;
    const { error, unknown } = this.store.change(this.current);
    if (error && !unknown) this.store.mark(this.current, { error: '' });
  }
  /** Asks the tracker again, for instance after a failure or an unknown outcome. */
  reload() {
    this.store.mark(this.ticketId(), { error: '', unknown: false });
    this.reset();
    return this.read();
  }
  private async read(latest = false) {
    const read = ++this.reads;
    const id = this.ticketId();
    this.failed.set('');
    try {
      const issue = await this.store.load(id, latest);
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
  /** Reads a ticket that may have left the screen since its change was sent. */
  private async latest(id: string) {
    const issue = await this.store.load(id, true);
    this.store.keep(issue);
    this.show(id);
    return issue;
  }
  /** The kept version is newer than every read so far. */
  private show(id: string) {
    if (id !== this.ticketId()) return;
    this.reads++;
    this.failed.set('');
    this.gone.set('');
    this.fresh.set(true);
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
  private focus(selector: string, visit = this.visit) {
    if (visit !== this.visit) return;
    this.wanted = selector;
    this.settle();
  }
  private settle() {
    afterNextRender(
      // A form enables its fields just after it was drawn.
      () =>
        queueMicrotask(() => {
          const target = this.wanted && this.host.querySelector<HTMLElement>(this.wanted);
          if (!target) return;
          this.wanted = '';
          target.focus();
        }),
      { injector: this.injector },
    );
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
  /** Keeps unsaved text on the version of the ticket that the page shows. */
  private follow(issue: Issue) {
    const draft = this.store.draft(issue.id);
    const { issue: edit, editing } = draft;
    if (edit && (edit.follow(issue) || !edit.metadata())) void this.options(edit);
    if (!editing) return;
    const { comment, text } = editing;
    const now = issue.comments?.find((c) => c.id === comment.id);
    if (now?.revision === comment.revision) return;
    delete draft.editing;
    const prevText = comment.editable ?? comment.body;
    const nowText = now ? (now.editable ?? now.body) : undefined;
    const mine = text !== prevText && text !== nowText;
    if (now)
      draft.editing = mine
        ? { comment: now, text, theirs: nowText }
        : { comment: now, text: nowText! };
    else if (mine) {
      draft.comment = [draft.comment, text].filter((part) => part.trim()).join('\n\n');
      this.store.mark(issue.id, {
        error: `The comment is no longer in ${this.tracker()}. Your version is now in the box for a new comment.`,
      });
    }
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
    this.store.draft(i.id).editing = { comment: c, text: c.editable ?? c.body };
    this.focus('#comment');
  }
  closeComment(i: Issue, visit = this.visit) {
    const draft = this.store.draft(i.id);
    const id = draft.editing?.comment.id;
    delete draft.editing;
    const index = this.issue()?.comments?.findIndex((c) => c.id === id) ?? -1;
    if (index >= 0) this.focus(`[data-edit-comment="${index}"]`, visit);
  }
  async save() {
    const id = this.ticketId();
    const draft = this.store.draft(id);
    const { visit } = this;
    const edit = draft.issue;
    if (!edit || this.change().busy || !this.form()?.validate()) return;
    // The page shows the ticket with the edit. The form comes back when the ticket system does not take it.
    const change = edit.changes();
    delete draft.issue;
    this.focus(change ? '#issue-panel' : '#edit-issue', visit);
    if (change) {
      if (!(await this.write(id, 'fields', () => this.saveEdit(edit), { shows: edit.preview() }))) {
        draft.issue ??= edit;
        this.focus('#summary', visit);
        return;
      }
      this.toasts.report('Updated ' + edit.original().key);
      // The button waits for the ticket system, so the focus comes to it last, unless the person has gone on.
      if (
        [document.body, this.host.querySelector('#issue-panel')].includes(
          document.activeElement as HTMLElement,
        )
      )
        this.focus('#edit-issue', visit);
    }
    if (edit.files().length) void this.store.attach(edit.original(), edit.files());
  }
  private async saveEdit(edit: TicketEdit) {
    const save = () => {
      const { id, revision } = edit.original();
      return request<Issue>('issue.edit', { id, revision, ...edit.changes() });
    };
    const { id, revision } = edit.original();
    try {
      return await save();
    } catch (e) {
      if (!hasError(e, 'STALE')) throw e;
      // Somebody else changed the ticket. Only a value that both changed needs a decision.
      const latest = await this.latest(id);
      if (latest.revision === revision) throw e;
      edit.follow(latest);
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
    const { visit } = this;
    const { editing } = draft;
    const body = editing?.text ?? draft.comment;
    const { busy, unknown } = this.store.change(i.id);
    if (!body.trim() || busy || unknown) return;
    const comments = i.comments ?? [];
    // The comment stands among the others while it is on its way, and the box is free for the next one.
    if (!editing) {
      const own = {
        id: '',
        revision: '',
        author: 'You',
        body,
        own: true,
        edited: false,
        sending: true,
      };
      const add = () => this.send(i, 'comment.create', { body });
      draft.comment = '';
      this.focus('#comment', visit);
      if (await this.write(i.id, 'comment', add, { shows: { comments: [...comments, own] } }))
        this.toasts.report('Comment added');
      else draft.comment = [body, draft.comment].filter((part) => part.trim()).join('\n\n');
      return;
    }
    const { comment } = editing;
    const { id, revision } = comment;
    this.closeComment(i, visit);
    if (body === (comment.editable ?? comment.body)) return;
    const input = { comment: id, commentRevision: revision, body };
    const same = (now: Issue) => now.comments?.find((c) => c.id === id)?.revision === revision;
    const change = () => this.send(i, 'comment.edit', input, same);
    const now = { ...comment, body, editable: body, rich: undefined, sending: true };
    const shows = { comments: comments.map((c) => (c.id === id ? now : c)) };
    if (await this.write(i.id, 'comment', change, { shows })) this.toasts.report('Comment saved');
    else if (!draft.editing) {
      draft.editing = editing;
      this.focus('#comment', visit);
    }
  }
  async transition(i: Issue, status: string) {
    const to = i.transitions?.find((t) => t.id === status);
    if (!to) return;
    const same = (now: Issue) =>
      now.status === i.status && !!now.transitions?.some((t) => t.id === status);
    const move = () => this.send(i, 'issue.transition', { status }, same);
    if (await this.write(i.id, 'status', move, { pending: to.name, shows: moved(i, to) })) return;
    // The page of the ticket has the reason. Somebody who has gone on hears it here.
    const { error } = this.store.change(i.id);
    if (error && (this.owner.destroyed || this.ticketId() !== i.id))
      this.toasts.report(`${i.key} stays ${i.status}`, error, 'warning');
  }
  /**
   * Sends a change of the version that the person saw. If somebody else has changed the ticket since then, the
   * change goes out again as long as what it is about is the same.
   */
  private async send(i: Issue, method: string, input: object, same = (_now: Issue) => true) {
    const change = (revision: string) => request<Issue>(method, { id: i.id, revision, ...input });
    try {
      return await change(i.revision);
    } catch (e) {
      if (!hasError(e, 'STALE')) throw e;
      const latest = await this.latest(i.id);
      if (!same(latest)) throw e;
      return await change(latest.revision);
    }
  }
  /** Runs one change of a ticket at a time. It resolves to true once the tracker has confirmed it. */
  private async write(
    id: string,
    part: 'fields' | 'comment' | 'status',
    act: () => Promise<Issue | undefined>,
    { pending = '', shows }: { readonly pending?: string; readonly shows?: Partial<Issue> } = {},
  ) {
    const { busy, unknown } = this.store.change(id);
    if (busy || unknown) return false;
    this.store.mark(id, { busy: true, part, error: '', pending, shows });
    try {
      const result = await act();
      if (!result || !this.store.visible(result)) return false;
      this.store.saved(result);
      this.show(id);
      return true;
    } catch (e) {
      if (hasError(e, 'RATE_LIMITED')) await this.store.check();
      const binding = this.store.binding(id);
      const error = hasError(e, 'STALE')
        ? 'This ticket changed while you were working. Review it and try again.'
        : hasError(e, 'RATE_LIMITED') && binding?.limited
          ? limitText(binding) + ' Nothing was changed. Try again then.'
          : failure(e);
      this.store.mark(id, { error, unknown: hasError(e, 'OUTCOME_UNKNOWN') });
      // An account that may not change a ticket can often still read it.
      if (lostAccess(e)) await this.check(id);
      return false;
    } finally {
      this.store.mark(id, { busy: false, part: '', pending: '', shows: undefined });
    }
  }
  private async check(id: string) {
    if (id === this.ticketId()) return this.read(true);
    try {
      this.store.keep(await this.store.load(id, true));
    } catch (e) {
      if (lostAccess(e)) this.store.forget((other) => other === id);
    }
  }
}
