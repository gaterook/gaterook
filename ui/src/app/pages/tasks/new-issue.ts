import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  output,
  resource,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationStart, Router } from '@angular/router';
import {
  CreateMeta,
  CreatedIssue,
  DevelopmentApi,
  TrackerScope,
} from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TicketFieldCache } from '../../core/stores/ticket-field-cache';
import { isApiError } from '../../core/api/api-error';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger, MenuPick } from '../../kit/menu';
import { MenuService } from '../../kit/menu.service';
import { GwTabs } from '../../kit/tabs';
import { ToastService } from '../../kit/toast.service';
import { DraftAttachment, GwDraftAttachments, draftImages, filesForRun, taskFileHint } from '../task/draft-attachments';
import { GwTaskComposer } from '../task/task-composer';
import { GwTaskDraft } from '../task/task-draft';
import { TaskDraftInput, TaskDraftStore, TaskPreparation } from '../task/task-draft.store';
import { TaskStartAttachments } from '../task/task-start-attachments';
import { GwIssueDescription, IssueEditorDraft } from './issue-description';
import { base64Bytes, issueImageLimit } from './issue-image-limits';
import { issueTitleLimit, preferredTaskType, priorityMark } from './issues.data';
import { NewTicket } from './new-ticket';
import { problem, trackerChoices } from './trackers.data';

interface ScopeList {
  readonly scopes: readonly TrackerScope[];
  readonly error?: { readonly title: string; readonly detail: string };
}

export interface AgentIssueDraft {
  readonly scope: string;
  readonly summary: string;
  readonly description: string;
  readonly editor?: IssueEditorDraft | null;
  readonly files: readonly DraftAttachment[];
}

export interface IssueReviewFields extends AgentIssueDraft {
  readonly connection: string;
  readonly projectLabel: string | null;
  readonly typeId: string;
  readonly picks: Readonly<Record<string, string>>;
  readonly checked: Readonly<Record<string, readonly string[]>>;
  readonly editor: IssueEditorDraft | null;
}

export function issueCreationError(error: unknown) {
  if (isApiError(error) && error.kind !== 'network' && error.kind !== 'server') {
    return problem(error, 'The ticket wasn’t created');
  }
  const detail = isApiError(error) ? error.detail + ' ' : '';
  return { title: 'Couldn’t confirm issue creation',
    detail: detail + 'Check the ticket system for this issue before trying again.' };
}

/** One of a tracker's pickers under the text: one value (a listbox) or several (checkboxes in a menu). */
interface Picker {
  readonly id: string;
  /** Its name in the request's `fields`. */
  readonly field: string;
  readonly label: string;
  readonly icon: string;
  readonly multi: boolean;
  readonly options: readonly {
    readonly value: string;
    readonly label: string;
    readonly hint?: string;
    /** Priority's mark, after the check (no tone in a listbox). */
    readonly icon?: string;
  }[];
  readonly note?: string;
  /** The value it has before anything is picked (Assignee: Automatic); none: its button shows its name. */
  readonly initial?: string;
}

/** Creates an issue in one tracker project or repository, using the fields available at that destination. */
@Component({
  selector: 'gw-new-issue',
  imports: [GwIcon, GwDialog, GwDialogClose, GwMenu, GwMenuTrigger, GwTabs, GwTaskComposer, GwTaskDraft, GwIssueDescription, GwDraftAttachments],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './new-issue.html',
})
export class GwNewIssue {
  private readonly api = inject(DevelopmentApi);
  private readonly fields = inject(TicketFieldCache);
  private readonly store = inject(DevelopmentStore);
  private readonly toasts = inject(ToastService);
  private readonly host: HTMLElement = inject(ElementRef<HTMLElement>).nativeElement;
  private readonly injector = inject(Injector);
  private readonly handoff = inject(TaskStartAttachments);
  private readonly router = inject(Router);
  private readonly drafts = inject(TaskDraftStore);
  protected readonly saved = this.drafts.progress;
  protected readonly active = signal<TaskPreparation | null>(null);
  protected readonly preparing = computed(() => this.agentDraft() ? null : this.active());

  private readonly owner = inject(DestroyRef);
  readonly created = output<CreatedIssue>();
  readonly closed = output<void>();

  private readonly dialog = viewChild.required<GwDialog>('dlg');
  protected readonly composer = viewChild(GwTaskComposer);
  private readonly editor = viewChild<GwIssueDescription>('descriptionEditor');

  protected readonly shown = signal(false);
  protected readonly ai = signal(false);
  // Mount the rich editor on first use and keep its document and inline pictures across tab changes.
  protected readonly manualStarted = signal(false);
  protected readonly scopeLists = signal<Readonly<Record<string, ScopeList | null>>>({});
  protected readonly destinationValue = signal('');
  protected readonly initialTracker = signal('');
  protected readonly agentDraft = signal<AgentIssueDraft | null>(null);
  protected readonly initialReview = signal<IssueReviewFields | null>(null);
  protected readonly initialEditor = computed(() => this.initialReview()?.editor ?? this.agentDraft()?.editor ?? null);
  protected readonly meta = signal<CreateMeta | null>(null);
  protected readonly loadError = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly typeId = signal('');
  protected readonly title = signal('');
  /** The pickers' values: one per single picker, a list per multi one. */
  protected readonly picks = signal<Readonly<Record<string, string>>>({});
  protected readonly checked = signal<Readonly<Record<string, readonly string[]>>>({});
  protected readonly another = signal(false);
  protected readonly busy = signal(false);
  protected readonly locked = computed(() => !!this.agentDraft() && this.busy());
  protected readonly error = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  private scopeRead = 0;
  private metaRead = 0;

  protected readonly trackers = computed(() => trackerChoices(this.store.connections() ?? []));
  protected readonly destinations = computed(() =>
    this.trackers().flatMap((tracker) =>
      (this.scopeLists()[tracker.c.id]?.scopes ?? []).map((scope) => ({
        tracker,
        scope,
        value: JSON.stringify([tracker.c.id, scope.key]),
        label:
          tracker.label +
          ' — ' +
          (tracker.github || scope.key === scope.name ? scope.key : `${scope.key} · ${scope.name}`),
      })),
    ),
  );
  private readonly destination = computed(() =>
    this.destinations().find((d) => d.value === this.destinationValue()),
  );
  protected readonly where = computed(() => this.destination()?.tracker);
  protected readonly scopeKey = computed(() => this.destination()?.scope.key ?? '');
  protected readonly readingScopes = computed(() =>
    Object.values(this.scopeLists()).includes(null),
  );
  protected readonly github = computed(() => !!this.where()?.github);
  protected readonly titleLimit = computed(() => issueTitleLimit(this.github()));
  private readonly caps = computed(
    () => this.store.kinds()?.find((k) => k.kind === this.where()?.c.kind)?.capabilities ?? null,
  );
  // Sprints change during a session. A new destination drops the previous list and any late response.
  protected readonly sprints = resource({
    params: computed(
      () => this.shown() && this.manualStarted() && this.caps()?.sprints ? this.destination() : undefined,
      { equal: (a, b) => a?.value === b?.value && a?.tracker.c.version === b?.tracker.c.version },
    ),
    loader: ({ params }) => this.api.createSprints(params.tracker.c.id, params.scope.key),
  });
  protected readonly sprintError = computed(() => {
    const error = this.sprints.error();
    return error ? problem(error, 'Couldn’t load sprints').detail : null;
  });
  protected readonly withImages = computed(() => !!this.caps()?.attachments);
  protected readonly draftDestination = computed(() => {
    const target = this.destination();
    return target ? { connection: target.tracker.c.id, scope: target.scope, label: target.label,
      publishImages: this.withImages() } : null;
  });
  protected readonly fileHint = computed(() => taskFileHint(this.agentDraft()?.files ?? [], this.withImages(), false));
  protected readonly type = computed(
    () => this.meta()?.types.find((t) => t.id === this.typeId()) ?? null,
  );

  protected readonly pickers = computed<readonly Picker[]>(() => {
    const caps = this.caps();
    const meta = this.meta();
    const type = this.type();
    const where = this.where();
    if (!caps || !meta || !type || !where) return [];
    const field = (id: string) => type.fields.find((f) => f.id === id && f.options.length) ?? null;
    const options = (id: string) =>
      (field(id)?.options ?? []).map((o) => ({ value: o.id, label: o.name }));
    const out: Picker[] = [];
    if (where.github) {
      if (caps.labels && field('labels'))
        out.push({
          id: 'labels',
          field: 'labels',
          label: 'Labels',
          icon: 'tags',
          multi: true,
          options: options('labels'),
          note: `Labels of ${this.scopeKey()}`,
        });
      if (caps.assignee && meta.assignees.length)
        out.push({
          id: 'assignees',
          field: 'assignees',
          label: 'Assignees',
          icon: 'users-round',
          multi: true,
          options: meta.assignees.map((a) => ({
            value: a.id,
            label: a.name,
            ...(a.id === where.c.login ? { hint: 'You' } : {}),
          })),
        });
      if (caps.milestone && field('milestone'))
        out.push({
          id: 'milestone',
          field: 'milestone',
          label: 'Milestone',
          icon: 'milestone',
          multi: false,
          options: [...options('milestone'), { value: '', label: 'No milestone' }],
        });
      return out;
    }
    if (caps.sprints) {
      const sprints = this.sprints.hasValue() ? this.sprints.value() : [];
      out.push({
        id: 'sprint',
        field: 'sprint',
        label: 'Sprint',
        icon: 'iteration-cw',
        multi: false,
        options: [
          ...sprints.map((s) => ({ value: s.id, label: s.name })),
          { value: '', label: 'Backlog' },
        ],
        note: this.sprints.isLoading() ? 'Loading sprints…'
          : this.sprints.error() ? 'Couldn’t load sprints'
          : sprints.length ? `${this.scopeKey()}'s sprints` : 'No active or future sprints available',
      });
    }
    if (caps.assignee) {
      const me = meta.assignees.find((a) => a.name === where.c.accountName);
      out.push({
        id: 'assignee',
        field: 'assignee',
        label: 'Assignee',
        icon: 'user-round',
        multi: false,
        initial: '',
        options: [
          { value: '', label: 'Automatic' },
          ...(me ? [{ value: me.id, label: 'Assign to me' }] : []),
          ...meta.assignees.filter((a) => a !== me).map((a) => ({ value: a.id, label: a.name })),
        ],
      });
    }
    if (caps.priority && field('priority')) {
      const chosen = field('priority')!.options.find((o) => o.id === this.picks()['priority']);
      out.push({
        id: 'priority',
        field: 'priority',
        label: 'Priority',
        icon: (chosen && priorityMark(chosen.name)?.icon) || 'equal',
        multi: false,
        options: field('priority')!.options.map((o) => ({
          value: o.id,
          label: o.name,
          icon: priorityMark(o.name)?.icon,
        })),
      });
    }
    if (caps.components && field('components'))
      out.push({
        id: 'components',
        field: 'components',
        label: 'Components',
        icon: 'component',
        multi: true,
        options: options('components'),
      });
    if (caps.fixVersions && field('fixVersions'))
      out.push({
        id: 'versions',
        field: 'fixVersions',
        label: 'Fix versions',
        icon: 'tag',
        multi: true,
        options: options('fixVersions'),
      });
    return out;
  });

  protected readonly ready = computed(() => {
    const editor = this.editor();
    const title = this.title().trim();
    return (
      !!editor?.initialized() &&
      !editor.pendingImages() &&
      !editor.unsupportedImages() &&
      !!title &&
      title.length <= this.titleLimit() &&
      !!this.destination() &&
      !!this.type() &&
      !(this.picks()['sprint'] && this.sprints.isLoading()) &&
      !this.busy()
    );
  });

  constructor() {
    const menus = inject(MenuService);
    inject(NewTicket).register(this, this.owner);
    // Snapshot before the rich editor and its local images are torn down by navigation.
    this.router.events.pipe(takeUntilDestroyed()).subscribe(event => {
      if (event instanceof NavigationStart) this.saveReview();
    });
    // The menu can already be open when the sprint list grows beyond the space under the button.
    afterRenderEffect(() => {
      if (menus.current?.panel.id === 'tk-new-sprint' && !this.sprints.isLoading()) menus.place();
    });
  }

  /** A task filter or deep link can supply the initial tracker connection. */
  open(opener: HTMLElement | null = null, where: string | null = null, draft: AgentIssueDraft | null = null): boolean {
    if (this.shown() || this.busy() || !this.trackers().length) return false;
    this.shown.set(true);
    this.loadForm(where, draft, null);
    this.dialog().openAfterRender(opener);
    return true;
  }

  protected prepare(input: TaskDraftInput): void {
    if (this.active() || !this.ai()) return;
    this.drafts.current.set(input);
    this.resume(this.drafts.progress()!);
  }

  protected resume(draft: TaskPreparation): void {
    if (draft.phase() === 'creating') return;
    // Ignore any project and field reads from the initial form while the agent drafts.
    this.scopeRead++;
    this.metaRead++;
    this.manualStarted.set(false);
    this.active.set(draft);
  }

  protected review(draft: TaskPreparation): void {
    if (draft !== this.preparing() || !this.dialog().element.open) return;
    const edits = draft.reviewFields();
    this.loadForm(edits?.connection ?? draft.input.connection, edits ?? {
      scope: draft.input.scope, summary: draft.summary(), description: draft.generated()?.text ?? '',
      editor: draft.generated(), files: draft.files(),
    }, edits);
    afterNextRender(() => this.host.querySelector<HTMLElement>('#tk-new-title')?.focus(), { injector: this.injector });
  }

  private loadForm(where: string | null, draft: AgentIssueDraft | null, review: IssueReviewFields | null): void {
    const trackers = this.trackers();
    const preferred = trackers.find((t) => t.c.id === where) ?? trackers.find((t) => t.c.kind === where);
    this.initialTracker.set(draft ? where ?? '' : preferred?.c.id ?? '');
    this.agentDraft.set(draft);
    // An AI-generated draft opens directly in the review form.
    this.ai.set(!draft);
    this.manualStarted.set(!!draft);
    this.initialReview.set(review);
    this.title.set(draft?.summary ?? '');
    this.typeId.set(review?.typeId ?? '');
    this.picks.set(review?.picks ?? {});
    this.checked.set(review?.checked ?? {});
    this.another.set(false);
    this.error.set(null);
    this.destinationValue.set('');
    this.meta.set(null);
    this.loadError.set(null);
    const read = ++this.scopeRead;
    this.metaRead++;
    this.scopeLists.set(Object.fromEntries(trackers.map((t) => [t.c.id, null])));
    for (const t of trackers) void this.loadScopes(t.c.id, read);
  }

  private saveReview(): void {
    const active = this.active();
    const draft = this.agentDraft();
    if (!active || !draft || active.phase() === 'creating') return;
    const destination = this.destination();
    const editor = this.editor()?.snapshot() ?? this.initialEditor();
    active.reviewFields.set({
      connection: destination?.tracker.c.id ?? this.initialTracker(), scope: destination?.scope.key ?? draft.scope,
      projectLabel: destination?.label ?? this.initialReview()?.projectLabel ?? null,
      summary: this.title(), description: editor?.text ?? draft.description, files: draft.files, editor,
      typeId: this.typeId(), picks: this.picks(), checked: this.checked(),
    });
  }

  protected onCancel(event: Event): void {
    if (this.locked()) event.preventDefault();
  }

  protected selectMode(tab: string): void {
    this.ai.set(tab === 'tk-new-ai-tab');
    if (!this.ai() && !this.manualStarted()) {
      this.manualStarted.set(true);
      void this.loadFields();
    }
  }

  protected onClosed(result: string): void {
    if (result !== 'created') this.saveReview();
    this.active.set(null);
    this.scopeRead++;
    this.metaRead++;
    this.shown.set(false);
    this.agentDraft.set(null);
    this.initialReview.set(null);
    this.closed.emit();
  }

  protected removeAgentFile(file: DraftAttachment): void {
    if (this.busy()) return;
    this.agentDraft.update(draft => draft && { ...draft, files: draft.files.filter(other => other !== file) });
    this.host.querySelector<HTMLInputElement>('#tk-new-title')?.focus();
  }

  protected chooseDestination(value: string, review: IssueReviewFields | null = null): void {
    if (this.busy()) return;
    if (!this.destinations().some((d) => d.value === value)) return;
    this.destinationValue.set(value);
    this.composer()?.projectChanged();
    this.error.set(null);
    this.picks.set(review?.picks ?? {});
    this.checked.set(review?.checked ?? {});
    this.typeId.set(review?.typeId ?? '');
    if (this.manualStarted()) void this.loadFields();
  }

  protected pickType(e: MenuPick): void {
    this.typeId.set(e.value);
  }

  protected pick(p: Picker, e: MenuPick): void {
    if (!p.multi) {
      this.picks.update((v) => ({ ...v, [p.id]: e.value }));
      return;
    }
    const on = e.item.getAttribute('aria-checked') === 'true';
    this.checked.update((v) => {
      const rest = (v[p.id] ?? []).filter((x) => x !== e.value);
      return { ...v, [p.id]: on ? [...rest, e.value] : rest };
    });
  }

  /** What a picker's button shows: its value or values, else its name. */
  protected shows(p: Picker): string {
    if (p.multi) {
      const on = this.checked()[p.id] ?? [];
      const labels = p.options.filter((o) => on.includes(o.value)).map((o) => o.label);
      return labels.length ? labels.join(', ') : p.label;
    }
    const value = this.picks()[p.id] ?? p.initial;
    return p.options.find((o) => o.value === value)?.label ?? p.label;
  }

  protected selected(p: Picker, value: string): boolean {
    return p.multi
      ? (this.checked()[p.id] ?? []).includes(value)
      : (this.picks()[p.id] ?? p.initial) === value;
  }

  protected async loadScopes(id: string, read = this.scopeRead): Promise<void> {
    this.scopeLists.update((lists) => ({ ...lists, [id]: null }));
    let result: ScopeList;
    try {
      result = { scopes: await this.api.scopes(id) };
    } catch (e) {
      result = { scopes: [], error: problem(e, 'The projects and repositories didn’t load') };
    }
    if (read !== this.scopeRead) return;
    this.scopeLists.update((lists) => ({ ...lists, [id]: result }));
    if (this.destinationValue()) return;
    const choices = this.destinations();
    const draft = this.agentDraft();
    const preferred = choices.find((d) => d.tracker.c.id === this.initialTracker()
      && (!draft || d.scope.key === draft.scope));
    if (preferred) this.chooseDestination(preferred.value, this.initialReview());
    else if (
      !draft && !this.initialTracker() &&
      choices.length === 1 &&
      Object.values(this.scopeLists()).every((list) => list && !list.error)
    ) {
      this.chooseDestination(choices[0].value);
    }
  }

  /** Issue types and users come from the startup cache. `refresh` is Try again after that read failed. */
  protected async loadFields(refresh = false): Promise<void> {
    const target = this.destination();
    if (!target) return;
    const connection = target.tracker.c.id;
    const scope = target.scope.key;
    // A list that arrives for the previous project must not replace the one now chosen.
    const read = ++this.metaRead;
    if (!refresh) {
      const cached = this.fields.peek(connection, scope);
      if (cached && 'meta' in cached) {
        this.applyMeta(cached.meta);
        return;
      }
      if (cached && 'error' in cached) {
        this.meta.set(null);
        this.loadError.set(problem(cached.error, 'The fields didn’t load'));
        return;
      }
    }
    this.meta.set(null);
    this.loadError.set(null);
    try {
      const meta = await this.fields.meta(connection, scope, refresh);
      if (read !== this.metaRead) return;
      this.applyMeta(meta);
    } catch (e) {
      if (read === this.metaRead) this.loadError.set(problem(e, 'The fields didn’t load'));
    }
  }

  private applyMeta(meta: CreateMeta): void {
    this.meta.set(meta);
    this.loadError.set(null);
    if (!meta.types.some(type => type.id === this.typeId())) {
      this.typeId.set((this.agentDraft() ? preferredTaskType(meta) : meta.types[0])?.id ?? '');
    }
  }

  protected async submit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.ai()) {
      this.composer()?.prepare(e);
      return;
    }
    const where = this.where();
    const type = this.type();
    const editor = this.editor();
    if (!this.ready() || !where || !type || !editor) return;
    const opening = this.scopeRead;
    const agentFiles = this.agentDraft()?.files;
    const publishImages = this.withImages();
    const taskImages = agentFiles && publishImages ? draftImages(agentFiles) : [];
    let body: ReturnType<GwIssueDescription['read']>;
    try {
      body = editor.read(taskImages);
    } catch {
      this.error.set({
        title: 'Review the description',
        detail: 'Remove unsupported formatting or attachments and try again.',
      });
      return;
    }
    const limit = issueImageLimit(body.images.map(image => base64Bytes(image.data)));
    if (limit) {
      this.error.set({ title: 'Review the task attachments', detail: limit + ' Remove an image and try again.' });
      return;
    }
    const fields: Record<string, string | string[]> = {};
    for (const p of this.pickers()) {
      if (p.multi) {
        const on = this.checked()[p.id] ?? [];
        const values = p.options.filter((o) => on.includes(o.value)).map((o) => o.value);
        if (values.length) fields[p.field] = values;
      } else if (p.options.some(option => option.value && option.value === this.picks()[p.id])) {
        fields[p.field] = this.picks()[p.id];
      }
    }
    const draft = this.active();
    this.saveReview();
    draft?.phase.set('creating');
    this.busy.set(true);
    this.error.set(null);
    try {
      const made = await this.api.createIssue({
        connection: where.c.id,
        scope: this.scopeKey(),
        type: type.id,
        summary: this.title().trim(),
        ...body,
        fields,
      });
      if (draft && draft === this.saved()) this.drafts.clear();
      if (agentFiles?.length && made.ref.connectionId === where.c.id) {
        const firstTaskImage = body.images.length - taskImages.length;
        const files = filesForRun(agentFiles, publishImages, made.unconfirmedImageIndexes, firstTaskImage);
        this.handoff.set(made.ref.connectionId, made.ref.key, files);
      }
      const another = !agentFiles && opening === this.scopeRead && this.another();
      const masked = made.masked
        ? ` GateRook masked ${made.masked} ${made.masked === 1 ? 'value' : 'values'} that looked like a card number, password or key.`
        : '';
      const route = this.router.createUrlTree(['/tasks/task'], {
        queryParams: {
          connection: made.ref.connectionId, key: made.ref.key,
          ...(draft && { agent: draft.input.agent, account: draft.input.accountId }),
        },
      });
      this.toasts.show({
        tone: 'success',
        title: `${made.ref.key} created ${where.github ? 'on GitHub' : 'in Jira'}`,
        body: `${another ? 'The form is ready for the next one.' : 'Your ticket list will refresh.'}${masked}`,
        actions: [{
          label: 'Open task', route,
          onClick: another ? () => {
            if (!this.owner.destroyed && opening === this.scopeRead) this.dialog().close();
          } : undefined,
        }],
      });
      if (made.warnings.length)
        this.toasts.show({
          tone: 'warning',
          title: `${made.ref.key}: not everything was set`,
          body: made.warnings.join(' '),
        });
      if (this.owner.destroyed) return;
      this.created.emit(made);
      if (opening !== this.scopeRead) return;
      if (!another) {
        this.dialog().close('created');
        return;
      }
      // Create another: where it goes and its fields stay; the text goes.
      this.title.set('');
      editor.clear();
      afterNextRender(() => this.host.querySelector<HTMLElement>('#tk-new-title')?.focus(), {
        injector: this.injector,
      });
    } catch (err) {
      draft?.phase.set('generated');
      const failure = issueCreationError(err);
      if (!this.owner.destroyed && opening === this.scopeRead) this.error.set(failure);
      else this.toasts.show({ tone: 'danger', title: failure.title, body: failure.detail });
    } finally {
      this.busy.set(false);
    }
  }
}
