import {
  ChangeDetectionStrategy,
  Component,
  DOCUMENT,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import {
  CreateMeta,
  CreatedIssue,
  DevelopmentApi,
  IssueImage,
  TrackerScope,
  trackerHost,
} from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger, MenuPick } from '../../kit/menu';
import { ToastService } from '../../kit/toast.service';
import { priorityMark } from './issues.data';
import { kitKind, kitKindInfo, problem } from './trackers.data';

/** What the core takes: at most 5 pictures of these types, 5 MiB each and 15 MiB together. */
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MIB = 1024 * 1024;
const MAX_IMAGES = 5;

interface Pasted {
  readonly mimeType: string;
  readonly data: string;
  readonly size: number;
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

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * New issue (kit tasks.html `#tk-new`): where first (the connection, then its project or repository, and Jira's
 * type), then the tracker's own quick create. Jira: Summary, a description that takes pasted or dropped screenshots,
 * and the pickers its capabilities allow (sprint, assignee, priority, components, fix versions). GitHub: Title, a
 * Markdown description without screenshots, labels, assignees and milestone. Create another keeps where it goes and
 * its fields for the next one.
 *
 * The description editor takes plain text and pictures only: a paste or drop never inserts HTML, and the text is
 * read back from text nodes. The core masks what looks like a secret and says how many it masked.
 */
@Component({
  selector: 'gw-new-issue',
  imports: [GwIcon, GwDialog, GwDialogClose, GwMenu, GwMenuTrigger],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './new-issue.html',
})
export class GwNewIssue {
  private readonly api = inject(DevelopmentApi);
  private readonly store = inject(DevelopmentStore);
  private readonly toasts = inject(ToastService);
  private readonly doc = inject(DOCUMENT);
  private readonly host: HTMLElement = inject(ElementRef<HTMLElement>).nativeElement;
  private readonly injector = inject(Injector);

  readonly created = output<CreatedIssue>();

  private readonly dialog = viewChild.required<GwDialog>('dlg');
  private readonly editor = viewChild<ElementRef<HTMLElement>>('editor');

  protected readonly shown = signal(false);
  protected readonly connectionId = signal('');
  protected readonly scopes = signal<readonly TrackerScope[] | null>(null);
  protected readonly scopeKey = signal('');
  protected readonly meta = signal<CreateMeta | null>(null);
  protected readonly loadError = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly typeId = signal('');
  protected readonly summary = signal('');
  protected readonly markdown = signal('');
  /** The pickers' values: one per single picker, a list per multi one. */
  protected readonly picks = signal<Readonly<Record<string, string>>>({});
  protected readonly checked = signal<Readonly<Record<string, readonly string[]>>>({});
  protected readonly another = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly imagesNote = signal<string | null>(null);
  private readonly pasted = new WeakMap<HTMLImageElement, Pasted>();
  private reads = 0;

  protected readonly trackers = computed(() =>
    (this.store.connections() ?? []).map((c) => {
      const info = kitKindInfo(kitKind(c));
      return {
        c,
        icon: info.icon,
        github: info.kind === 'github',
        label: `${c.label} · ${trackerHost(c.baseUrl)}`,
      };
    }),
  );
  protected readonly where = computed(
    () => this.trackers().find((t) => t.c.id === this.connectionId()) ?? null,
  );
  protected readonly github = computed(() => !!this.where()?.github);
  private readonly caps = computed(
    () => this.store.kinds()?.find((k) => k.kind === this.where()?.c.kind)?.capabilities ?? null,
  );
  /** Jira takes screenshots with the text; GitHub doesn't from apps. */
  protected readonly withImages = computed(() => !!this.caps()?.attachments);
  protected readonly scopeLabel = computed(() => {
    const s = this.scopes()?.find((x) => x.key === this.scopeKey());
    if (!s) return this.github() ? 'Repository' : 'Project';
    return this.github() || s.name === s.key ? s.key : `${s.key} · ${s.name}`;
  });
  protected readonly type = computed(
    () => this.meta()?.types.find((t) => t.id === this.typeId()) ?? this.meta()?.types[0] ?? null,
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
    if (caps.sprints && meta.sprints.length)
      out.push({
        id: 'sprint',
        field: 'sprint',
        label: 'Sprint',
        icon: 'iteration-cw',
        multi: false,
        options: [
          ...meta.sprints.map((s) => ({ value: s.id, label: s.name })),
          { value: '', label: 'Backlog' },
        ],
        note: `${this.scopeKey()}'s sprints`,
      });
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

  protected readonly ready = computed(
    () => !!this.summary().trim() && !!this.scopeKey() && !!this.type() && !this.busy(),
  );

  /** Opens New issue; `where` (`github` or `jira`) picks the first connection of that kind. */
  open(opener: HTMLElement | null = null, where: string | null = null, summary = ''): void {
    const trackers = this.trackers();
    const first =
      trackers.find((t) => t.c.id === where) ??
      trackers.find((t) => where === t.c.kind) ??
      trackers[0];
    if (!first) return;
    this.summary.set(summary);
    this.markdown.set('');
    this.another.set(false);
    this.error.set(null);
    this.imagesNote.set(null);
    this.shown.set(true);
    this.dialog().openAfterRender(opener);
    void this.chooseTracker(first.c.id);
  }

  protected onClosed(): void {
    this.reads++;
    this.shown.set(false);
    this.editor()?.nativeElement.replaceChildren();
  }

  protected pickTracker(e: MenuPick): void {
    if (e.value !== this.connectionId()) void this.chooseTracker(e.value);
  }

  protected pickScope(e: MenuPick): void {
    if (e.value !== this.scopeKey()) void this.chooseScope(e.value, ++this.reads);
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

  private async chooseTracker(id: string): Promise<void> {
    const read = ++this.reads;
    this.connectionId.set(id);
    this.scopes.set(null);
    this.scopeKey.set('');
    this.meta.set(null);
    this.loadError.set(null);
    try {
      const scopes = await this.api.scopes(id);
      if (read !== this.reads) return;
      this.scopes.set(scopes);
      if (scopes.length) await this.chooseScope(scopes[0].key, read);
    } catch (e) {
      if (read === this.reads)
        this.loadError.set(
          problem(e, this.github() ? 'The repositories didn’t load' : 'The projects didn’t load'),
        );
    }
  }

  /** A project's or repository's own fields: the pickers start over. */
  private async chooseScope(key: string, read: number): Promise<void> {
    this.scopeKey.set(key);
    this.meta.set(null);
    this.picks.set({});
    this.checked.set({});
    this.loadError.set(null);
    try {
      const meta = await this.api.createMeta(this.connectionId(), key);
      if (read !== this.reads) return;
      this.meta.set(meta);
      this.typeId.set(meta.types[0]?.id ?? '');
    } catch (e) {
      if (read === this.reads) this.loadError.set(problem(e, 'The fields didn’t load'));
    }
  }

  protected retry(): void {
    const id = this.connectionId();
    if (this.scopes()?.length) void this.chooseScope(this.scopeKey(), ++this.reads);
    else if (id) void this.chooseTracker(id);
  }

  // ── The description's text and screenshots ─────────────────────────────────────────────────────────────────

  protected onPaste(e: ClipboardEvent): void {
    e.preventDefault();
    this.take(e.clipboardData);
  }

  protected onDrop(e: DragEvent): void {
    e.preventDefault();
    this.take(e.dataTransfer);
  }

  /** Bold, italics and the like: the text goes to the tracker as plain text, so the editor doesn't pretend. */
  protected onBeforeInput(e: InputEvent): void {
    if (e.inputType.startsWith('format')) e.preventDefault();
  }

  protected onFiles(input: HTMLInputElement): void {
    void this.addImages(Array.from(input.files ?? []));
    input.value = '';
  }

  private take(data: Pick<DataTransfer, 'files' | 'getData'> | null): void {
    if (!data) return;
    const files = Array.from(data.files ?? []);
    if (files.length) {
      void this.addImages(files);
      return;
    }
    const text = data.getData('text/plain');
    if (!text) return;
    const nodes: Node[] = [];
    text.split(/\r?\n/).forEach((line, i) => {
      if (i) nodes.push(this.doc.createElement('br'));
      if (line) nodes.push(this.doc.createTextNode(line));
    });
    this.insert(nodes);
  }

  private async addImages(files: readonly File[]): Promise<void> {
    this.imagesNote.set(null);
    for (const file of files) {
      const refused = this.refuse(file);
      if (refused) {
        this.imagesNote.set(refused);
        continue;
      }
      const url = await readDataUrl(file);
      const img = this.doc.createElement('img');
      img.src = url;
      img.alt = `Screenshot ${this.images().length + 1}`;
      this.pasted.set(img, {
        mimeType: file.type,
        data: url.slice(url.indexOf(',') + 1),
        size: file.size,
      });
      this.insert([img]);
    }
  }

  private refuse(file: File): string | null {
    if (!IMAGE_TYPES.includes(file.type)) return 'Only PNG, JPEG, GIF and WebP pictures can go in.';
    if (file.size > 5 * MIB) return 'A screenshot can be at most 5 MiB.';
    const now = this.images();
    if (now.length >= MAX_IMAGES) return 'An issue can have at most 5 screenshots.';
    if (now.reduce((n, p) => n + p.size, 0) + file.size > 15 * MIB)
      return 'The screenshots can be at most 15 MiB together.';
    return null;
  }

  /** The screenshots still in the text, in order. */
  private images(): Pasted[] {
    const root = this.editor()?.nativeElement;
    return root
      ? Array.from(root.querySelectorAll('img')).flatMap((i) => {
          const p = this.pasted.get(i);
          return p ? [p] : [];
        })
      : [];
  }

  /** At the caret, else at the end. */
  private insert(nodes: readonly Node[]): void {
    const root = this.editor()?.nativeElement;
    const last = nodes.at(-1);
    if (!root || !last) return;
    const selection = this.doc.getSelection();
    let range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    if (!range || !root.contains(range.commonAncestorContainer)) {
      range = this.doc.createRange();
      range.selectNodeContents(root);
      range.collapse(false);
    }
    range.deleteContents();
    const fragment = this.doc.createDocumentFragment();
    nodes.forEach((n) => fragment.appendChild(n));
    range.insertNode(fragment);
    range.setStartAfter(last);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  /** The text as the tracker gets it, and the screenshots in it. */
  private readEditor(): { readonly text: string; readonly images: IssueImage[] } {
    let text = '';
    const images: IssueImage[] = [];
    const walk = (node: Node): void => {
      node.childNodes.forEach((c) => {
        if (c.nodeType === Node.TEXT_NODE) text += c.textContent ?? '';
        else if (c.nodeName === 'BR') text += '\n';
        else if (c.nodeName === 'IMG') {
          const p = this.pasted.get(c as HTMLImageElement);
          if (p) images.push({ mimeType: p.mimeType, data: p.data });
        } else if (c.nodeType === Node.ELEMENT_NODE) {
          // A line the editor made a block of (Enter).
          if (text && !text.endsWith('\n')) text += '\n';
          walk(c);
        }
      });
    };
    const root = this.editor()?.nativeElement;
    if (root) walk(root);
    return { text: text.trim(), images };
  }

  // ── Create ───────────────────────────────────────────────────────────────────────────────────────────────

  protected async submit(e: Event): Promise<void> {
    e.preventDefault();
    const where = this.where();
    const type = this.type();
    if (!this.ready() || !where || !type) return;
    const { text, images } = this.withImages()
      ? this.readEditor()
      : { text: this.markdown(), images: [] as IssueImage[] };
    const fields: Record<string, string | string[]> = {};
    for (const p of this.pickers()) {
      if (p.multi) {
        const on = this.checked()[p.id] ?? [];
        const values = p.options.filter((o) => on.includes(o.value)).map((o) => o.value);
        if (values.length) fields[p.field] = values;
      } else if (this.picks()[p.id]) fields[p.field] = this.picks()[p.id];
    }
    this.busy.set(true);
    this.error.set(null);
    try {
      const made = await this.api.createIssue({
        connection: where.c.id,
        scope: this.scopeKey(),
        type: type.id,
        summary: this.summary().trim(),
        description: text,
        images,
        fields,
      });
      const another = this.another();
      const masked = made.masked
        ? ` GateRook masked ${made.masked} ${made.masked === 1 ? 'value' : 'values'} that looked like a card number, password or key.`
        : '';
      this.toasts.show({
        tone: 'success',
        title: `${made.ref.key} created ${where.github ? 'on GitHub' : 'in Jira'}`,
        body: `${another ? 'The form is ready for the next one.' : 'Your issue list will refresh.'}${masked}`,
      });
      if (made.warnings.length)
        this.toasts.show({
          tone: 'warning',
          title: `${made.ref.key}: not everything was set`,
          body: made.warnings.join(' '),
        });
      this.created.emit(made);
      if (!another) {
        this.dialog().close('created');
        return;
      }
      // Create another: where it goes and its fields stay; the text goes.
      this.summary.set('');
      this.markdown.set('');
      this.editor()?.nativeElement.replaceChildren();
      this.imagesNote.set(null);
      afterNextRender(() => this.host.querySelector<HTMLElement>('#tk-new-summary')?.focus(), {
        injector: this.injector,
      });
    } catch (err) {
      this.error.set(problem(err, 'The issue wasn’t created'));
    } finally {
      this.busy.set(false);
    }
  }
}
