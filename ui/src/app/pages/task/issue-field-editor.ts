import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, OnInit, afterNextRender, computed, inject, input, output,
  signal, viewChild,
} from '@angular/core';
import {
  DevelopmentApi, Issue, IssueField, IssueFieldEdit, IssueFieldEdited, IssueFieldOption, IssueFieldValue,
  issueFieldChanged,
} from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { GwIcon } from '../../kit/icons';
import { GwSearchSelect, SearchOption } from '../../kit/search-select';
import { ToastService } from '../../kit/toast.service';
import { keptMarkup } from '../tasks/issue-adf';
import { GwIssueDescription, IssueEditorDraft, IssueEditorEdit, IssueEditorPicture } from '../tasks/issue-description';
import { problem } from '../tasks/trackers.data';
import { fieldValue, instantOf, labelText, labelsOf, localInput, sameValue, shownValue, textual } from './issue-fields';
import { wikiDoc } from './jira-wiki-doc';

/** How long typing in a person field waits before the tracker is searched. */
const SEARCH_DELAY_MS = 250;

/**
 * Changes one field of an issue where it is read, as Jira's inline edit does: the field's own control, then Save and
 * Cancel (Enter saves a line, ⌘ or Ctrl+Enter a text, Escape cancels). A formatted text opens in the visual editor of
 * New issue: formatting it can't hold stays as Jira wrote it, and the blocks the person leaves alone go back unchanged.
 * The core checks the value the person saw against the field as the tracker has it now and refuses one that changed in
 * between: the draft stays, the issue tab reads the field again and the editor shows the newer value, which Save over
 * it then replaces knowingly.
 */
@Component({
  selector: 'gw-issue-field-editor',
  imports: [GwIcon, GwSearchSelect, GwIssueDescription],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-stack gw-stack--sm', '(keydown.escape)': 'cancel($event)' },
  templateUrl: './issue-field-editor.html',
})
export class GwIssueFieldEditor implements OnInit {
  readonly field = input.required<IssueField>();
  readonly issue = input.required<Issue>();
  /** `Jira`: names the tracker in the hint and in what failed. */
  readonly tracker = input.required<string>();
  /** The tracker takes pictures pasted into a formatted text. */
  readonly pictures = input(false);
  /** The issue's own pictures, by attachment name, for those a formatted text shows. */
  readonly picture = input<IssueEditorPicture | undefined>(undefined);
  readonly saved = output<IssueFieldEdited>();
  readonly closed = output<void>();
  /** The field changed in the tracker after it was read: the issue tab reads it again. */
  readonly conflicted = output<void>();

  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  private readonly host: HTMLElement = inject(ElementRef).nativeElement;
  private readonly destroy = inject(DestroyRef);
  private readonly time = inject(TimeService);

  protected readonly control = computed(() => 'tk-edit-' + this.field().id);
  private readonly visual = viewChild<GwIssueDescription>('visual');
  /**
   * A formatted text as the visual editor opened it: the document, and the markup of each of its top-level blocks,
   * which a block left alone is written back as. Set once: a later read of the field leaves the draft as typed.
   */
  protected rich: { readonly draft: IssueEditorDraft; readonly sources: readonly string[]; readonly kept: boolean } | null
    = null;
  protected readonly saving = signal(false);
  protected readonly error = signal('');
  /** The draft of a textual field, or of labels as one line. */
  protected readonly text = signal('');
  /** The draft of a field of choices: option, sprint or person ids. */
  protected readonly chosen = signal<readonly string[]>([]);
  /** People the tracker found for a person field, with those already chosen so their names show. */
  private readonly people = signal<readonly IssueFieldOption[]>([]);
  protected readonly searching = signal(false);
  /** The value the person saw: what a change asks the core to find before it writes (`from`). */
  private readonly seen = signal<IssueFieldValue>(null);
  /** The draft as it opened, so a Save of nothing typed writes nothing. */
  private opened: { readonly text: string; readonly chosen: readonly string[] } = { text: '', chosen: [] };
  /** The tracker refused the last Save: the field changed there after the person read it. */
  protected readonly conflict = signal(false);
  /** The newer value the tracker has, once read again, as the issue tab shows it; long text cut. */
  protected readonly newer = computed(() => {
    const field = this.field();
    if (!this.conflict() || sameValue(field, this.seen(), fieldValue(field))) return null;
    const shown = shownValue(field, iso => this.time.absolute(iso));
    return shown.length > 300 ? shown.slice(0, 300) + '…' : shown;
  });
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  private searches = 0;

  protected readonly choices = computed<readonly SearchOption[]>(() => {
    const field = this.field();
    const people = field.kind === 'user' || field.kind === 'users';
    const known = new Map<string, string>();
    // One person field that may be empty offers that first: Unassigned, or None.
    if (field.kind === 'user' && !field.required) known.set('', field.id === 'assignee' ? 'Unassigned' : 'None');
    // People: those chosen, then those found. Options: the tracker's order, then a value it no longer offers.
    for (const option of people ? [...field.values, ...this.people()] : [...field.options, ...field.values]) {
      if (!known.has(option.id)) known.set(option.id, option.name);
    }
    return [...known].map(([value, label]) => ({ value, label }));
  });

  constructor() {
    this.destroy.onDestroy(() => {
      clearTimeout(this.searchTimer);
      this.searches++;
    });
    afterNextRender(() => {
      const first = this.host.querySelector<HTMLElement>('input, textarea, select');
      first?.focus();
      if (first instanceof HTMLInputElement && first.type === 'text') first.select();
    });
  }

  ngOnInit(): void {
    // The draft starts from the value read; a later read of the field (after a conflict) leaves it as typed.
    const field = this.field();
    this.text.set(field.kind === 'labels' ? labelText(field) : field.kind === 'datetime' ? localInput(field.text)
      : field.text ?? '');
    this.chosen.set(field.values.map(value => value.id));
    this.people.set(field.values);
    this.seen.set(fieldValue(field));
    this.opened = { text: this.text(), chosen: this.chosen() };
    if (field.kind === 'markup') {
      const { doc, sources } = wikiDoc(field.text ?? '');
      this.rich = { draft: { document: doc, images: new Map(), text: field.text ?? '' }, sources, kept: keptMarkup(doc) };
    }
  }

  /** The draft as the edit sends it: text or null, or the ids chosen. */
  protected value(): IssueFieldValue {
    const field = this.field();
    switch (field.kind) {
      case 'labels':
        return labelsOf(this.text());
      case 'datetime':
        return instantOf(this.text());
      default:
        if (textual(field)) return this.text().trim() ? this.text() : null;
        return this.chosen().filter(Boolean);
    }
  }

  protected choose(id: string): void {
    this.chosen.set(id ? [id] : []);
  }

  /** Searches the tracker's people once typing pauses; the last search wins. */
  protected findPeople(query: string): void {
    clearTimeout(this.searchTimer);
    const search = ++this.searches;
    this.searching.set(true);
    this.searchTimer = setTimeout(async () => {
      const issue = this.issue();
      try {
        const found = await this.api.issueUsers(issue.connectionId, issue.key, this.field().id, query.trim());
        // Those chosen keep their names: from an earlier search, or the field's own.
        const chosen = [...this.people(), ...this.field().values].filter(person => this.chosen().includes(person.id));
        if (search === this.searches) this.people.set([...chosen, ...found]);
      } catch (err) {
        if (search === this.searches) this.error.set(problem(err, 'People didn’t load').detail);
      } finally {
        if (search === this.searches) this.searching.set(false);
      }
    }, query ? SEARCH_DELAY_MS : 0);
  }

  protected async save(event?: Event): Promise<void> {
    event?.preventDefault();
    if (this.saving()) return;
    const field = this.field();
    const issue = this.issue();
    let change: Pick<IssueFieldEdit, 'to' | 'toDoc' | 'images'>;
    if (this.rich) {
      const editor = this.visual();
      if (!editor) return;
      let read: IssueEditorEdit;
      try {
        read = editor.readEdited(this.rich.sources);
      } catch (err) {
        this.error.set(err instanceof Error ? err.message : 'The text can’t be read. Undo the last change and save again.');
        return;
      }
      if (read.unchanged) {
        this.closed.emit();
        return;
      }
      change = { to: null, toDoc: read.document, ...(read.images.length ? { images: read.images } : {}) };
    } else {
      const to = this.value();
      const untouched = this.text() === this.opened.text && sameValue(field, this.chosen(), this.opened.chosen);
      if (untouched || sameValue(field, fieldValue(field), to)) {
        this.closed.emit();
        return;
      }
      change = { to };
    }
    // Save over it: the person has seen the newer value the tracker has now.
    if (this.newer() !== null) this.seen.set(fieldValue(field));
    this.saving.set(true);
    this.error.set('');
    try {
      const edited = await this.api.editIssueField({
        connection: issue.connectionId, key: issue.key, field: field.id, from: this.seen(), ...change,
      });
      const masked = edited.masked
        ? `GateRook masked ${edited.masked} ${edited.masked === 1 ? 'value' : 'values'} that looked like a card number, password or key.`
        : undefined;
      const warnings = edited.warnings ?? [];
      this.toasts.show({
        tone: warnings.length ? 'warning' : 'success', title: `${field.name} changed in ${issue.key}`,
        body: [masked, ...warnings].filter(Boolean).join(' ') || undefined,
      });
      this.saved.emit(edited);
    } catch (err) {
      const failure = problem(err, `${field.name} wasn’t changed`);
      if (this.destroy.destroyed) {
        this.toasts.show({ tone: 'danger', title: failure.title, body: failure.detail });
        return;
      }
      this.error.set(failure.detail);
      this.conflict.set(issueFieldChanged(err));
      if (this.conflict()) this.conflicted.emit();
    } finally {
      this.saving.set(false);
    }
  }

  /** Cancel, and Escape unless it would throw away a changed text: that takes Cancel itself. */
  protected cancel(event?: Event): void {
    if (event?.defaultPrevented) return;
    if (event && this.rich && !this.untouchedText()) return;
    event?.preventDefault();
    event?.stopPropagation();
    if (!this.saving()) this.closed.emit();
  }

  /** Escape in a formatted text closes it, unless that would throw away a change: that takes Cancel itself. */
  protected escaped(): void {
    if (this.untouchedText() && !this.saving()) this.closed.emit();
  }

  /** The formatted text is as it opened (or its editor hasn't loaded yet). */
  private untouchedText(): boolean {
    const editor = this.visual();
    if (!editor || !this.rich) return true;
    try {
      return editor.readEdited(this.rich.sources).unchanged;
    } catch {
      return false;
    }
  }
}
