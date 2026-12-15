import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, inject, input,
  linkedSignal, output, resource,
} from '@angular/core';
import {
  DevelopmentApi, Issue, IssueField, IssueFieldEdited, IssueFields,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { initials } from '../../core/stores/teams.store';
import { TimeService } from '../../core/time/time.service';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwIssueStatus } from '../tasks/issue-status';
import { openTrackerPage, problem } from '../tasks/trackers.data';
import { pictureSrc } from './attachment-image';
import { GwImageGallery } from './image-gallery';
import { GwIssueFieldEditor } from './issue-field-editor';
import { shownValue } from './issue-fields';
import { GwTicketDescription } from './ticket-description';

/** The fields of the tab's top row, in its order; Status sits between Type and Assignee. */
const HEADER = ['issuetype', 'assignee', 'priority'];
const CRITERIA = /^acceptance criteria$/i;

interface IssueRef {
  readonly connection: string;
  readonly key: string;
}

/**
 * The issue as its tracker has it, read independently of the run and its first-message settings. Where the tracker
 * lets a person change fields (`editing`), each one its edit screen offers can be changed in place, one at a time.
 */
@Component({
  selector: 'gw-task-issue-reader',
  imports: [NgTemplateOutlet, GwIcon, GwImageGallery, GwIssueFieldEditor, GwIssueStatus, GwTicketDescription],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'work-reader' },
  templateUrl: './task-issue-reader.html',
})
export class GwTaskIssueReader {
  readonly issue = input.required<Issue>();
  readonly tracker = input.required<string>();
  readonly jira = input.required<boolean>();
  /** The tracker lets a person change the issue's fields here. */
  readonly editing = input(false);
  /** The workspace header shares this reader's Summary and allows only one editor at a time. */
  readonly editingTitle = input(false);
  /** The tracker takes pictures pasted into a formatted text. */
  readonly pictureUploads = input(false);
  /** A status change of the page is under way. */
  readonly statusBusy = input(false);
  /** A field changed in the tracker: the page reads the issue again. */
  readonly edited = output<IssueField>();
  readonly statusChanged = output<Promise<Issue | null>>();
  private readonly api = inject(DevelopmentApi);
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);
  private readonly host: HTMLElement = inject(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  protected readonly time = inject(TimeService);
  protected readonly initials = initials;
  private readonly ref = computed<IssueRef>(() => ({ connection: this.issue().connectionId, key: this.issue().key }),
    { equal: (a, b) => a.connection === b.connection && a.key === b.key });
  protected readonly details = resource({
    params: this.ref,
    loader: ({ params }) => this.api.issueDetails(params.connection, params.key),
  });
  readonly fields = resource<IssueFields, IssueRef | undefined>({
    params: () => this.editing() ? this.ref() : undefined,
    loader: ({ params }) => this.api.issueFields(params.connection, params.key),
  });
  /** The field whose editor is open; another issue opens with none. */
  readonly open = linkedSignal<IssueRef, string | null>({ source: this.ref, computation: () => null });
  /**
   * The fields last read for this issue. A read again that fails keeps them, and an open editor with its draft: the
   * alert above says they couldn't be read again.
   */
  private readonly lastRead = linkedSignal<{ ref: IssueRef; value: IssueFields | undefined }, IssueFields | null>({
    source: () => ({ ref: this.ref(), value: this.fields.hasValue() ? this.fields.value() : undefined }),
    computation: (now, before) => now.value ?? (before && before.source.ref === now.ref ? before.value : null),
  });
  /** The fields as their tracker has them, once read for an issue this tracker lets a person change. */
  protected readonly list = computed(() => this.editing() ? this.lastRead()?.fields ?? null : null);
  protected readonly byId = computed(() => new Map((this.list() ?? []).map(field => [field.id, field])));
  readonly summary = computed(() => this.byId().get('summary') ?? null);
  /** Long texts get a section of their own: the description first. */
  protected readonly texts = computed(() => (this.list() ?? []).filter(field => field.kind === 'markup'));
  protected readonly criteriaField = computed(() => this.texts().some(field => CRITERIA.test(field.name)));
  /** Everything else Jira's edit screen offers, as its details. */
  protected readonly others = computed(() => (this.list() ?? []).filter(field => field.id !== 'summary'
    && !HEADER.includes(field.id) && field.kind !== 'markup'));
  protected readonly fieldsFailure = computed(() => {
    const error = this.editing() ? this.fields.error() : undefined;
    return error ? problem(error, 'The fields to change didn’t load') : null;
  });
  protected readonly pictures = computed(() => {
    if (!this.details.hasValue()) return [];
    return this.details.value().images.flatMap(image => {
      const src = pictureSrc(image);
      return src ? [{ name: image.name, src }] : [];
    });
  });
  /** The issue's pictures by attachment name, for the editor to show those a text has. */
  protected readonly pictureByName = computed(() => {
    const byName = new Map(this.pictures().map(picture => [picture.name, picture.src]));
    return (name: string) => {
      const url = byName.get(name);
      return url ? { url, alt: name } : undefined;
    };
  });
  protected readonly failure = computed(() => {
    const error = this.details.error();
    return error ? problem(error, 'The additional issue details didn’t load') : null;
  });

  constructor() {
    // A change made in another window: read the fields again unless one is being edited here.
    const off = inject(EventStream).on('development.issue-changed', event => {
      const { connection, key } = this.ref();
      if (event.connectionId === connection && event.key === key && this.open() === null && !this.editingTitle()) this.fields.reload();
    });
    inject(DestroyRef).onDestroy(off);
  }

  protected shown(field: IssueField): string {
    return shownValue(field, iso => this.time.absolute(iso));
  }

  protected edit(field: IssueField): void {
    if (field.kind !== 'readonly') this.open.set(field.id);
  }

  /** The editor closed: the field's own button gets the focus back. */
  protected close(field: IssueField): void {
    this.open.set(null);
    afterNextRender(() => this.host.querySelector<HTMLElement>('#tk-field-' + CSS.escape(field.id))?.focus(),
      { injector: this.injector });
  }

  protected saved(field: IssueField, edited: IssueFieldEdited): void {
    this.applyEdit(field, edited);
    this.close(field);
  }

  applyEdit(field: IssueField, edited: IssueFieldEdited): void {
    const fresh = edited.field;
    if (fresh && fresh.id === field.id && this.fields.hasValue()) {
      this.fields.update(value => value && { ...value, fields: value.fields.map(f => f.id === fresh.id ? fresh : f) });
    } else {
      this.fields.reload();
    }
    this.edited.emit(fresh ?? field);
  }

  protected openSource(event: Event): void {
    event.preventDefault();
    const ticket = this.issue();
    void openTrackerPage(this.desktop, this.toasts, ticket.connectionId, ticket.url);
  }
}
