import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  CSP_NONCE,
  DestroyRef,
  ElementRef,
  inject,
  input,
  output,
  signal,
  viewChild,
  ViewEncapsulation,
} from '@angular/core';
import { Fragment, Slice, type Node as EditorNode } from '@atlaskit/editor-prosemirror/model';
import type { EditorView } from '@atlaskit/editor-prosemirror/view';
import { setBlockType } from '@atlaskit/editor-prosemirror/commands';
import { Selection } from '@atlaskit/editor-prosemirror/state';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, Root } from 'react-dom/client';
import type { IssueDescriptionNode, IssueImage } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { IssueAdfNode, readIssueAdf } from './issue-adf';
import { IssueEditor } from './issue-description-model';
import { issueImageLimit } from './issue-image-limits';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** Nodes that hold Jira markup kept as it was written. */
const KEPT = new Set(['jiraRaw', 'jiraRawBlock']);
/** The longest markup a block kept as written may have. */
const MAX_KEPT = 32_000;

function leafText(node: EditorNode): string {
  return node.type.name === 'hardBreak' ? '\n' : node.type.spec.leafText?.(node) ?? '';
}

interface Screenshot {
  readonly url: string;
  readonly mimeType: string;
  readonly size: number;
  readonly alt: string;
}

export interface IssueEditorDraft {
  readonly document: IssueAdfNode;
  readonly images: ReadonlyMap<string, Screenshot>;
  readonly text: string;
}

/** A changed text as the core takes it, and whether the person left every block as it opened. */
export interface IssueEditorEdit {
  readonly document: IssueDescriptionNode;
  readonly images: readonly IssueImage[];
  readonly unchanged: boolean;
}

/** A picture shown in the text: its address (a data URL) and the text read in its place. */
export type IssueEditorPicture = (name: string) => { readonly url: string; readonly alt: string } | undefined;
function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

@Component({
  selector: 'gw-issue-description',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [GwIcon],
  templateUrl: './issue-description.html',
  styleUrl: './issue-description.scss',
  encapsulation: ViewEncapsulation.None,
})
export class GwIssueDescription {
  readonly allowImages = input(false);
  readonly initialText = input('');
  readonly initialDraft = input<IssueEditorDraft | null>(null);
  /** The field's name: the label, and what screen readers call the text box. */
  readonly label = input('Description');
  /** The label is said, not shown, where a heading above already names the field. */
  readonly hideLabel = input(false);
  /** Starts the ids of the text box, its label and its hints. */
  readonly idPrefix = input('tk-new');
  /** The issue's own pictures, by attachment name, for those its text shows. */
  readonly picture = input<IssueEditorPicture | undefined>(undefined);
  /** Puts the cursor in the text once the editor is ready. */
  readonly autofocus = input(false);
  /**
   * A field's inline editor: ⌘ or Ctrl+Enter submits (`submitted`) and Escape cancels (`cancelled`) before the editor's
   * own keymap takes them, except in a code block, which ⌘ or Ctrl+Enter leaves, and in the editor's own menu.
   */
  readonly fieldShortcuts = input(false);
  readonly submitted = output<void>();
  readonly cancelled = output<void>();
  private readonly mount = viewChild.required<ElementRef<HTMLElement>>('mount');
  private readonly nonce = inject(CSP_NONCE, { optional: true });
  private readonly images = new Map<string, Screenshot>();
  private readonly attached = signal<readonly Screenshot[]>([]);
  readonly unsupportedImages = computed(() => !this.allowImages() && this.attached().length > 0);
  readonly pendingImages = signal(0);
  protected readonly imageError = signal('');
  readonly initialized = signal(false);
  private root?: Root;
  private view?: EditorView;
  /** The document as the editor opened it, to tell the blocks the person left alone. */
  private baseline?: EditorNode;
  /** The last copy that held kept markup, by its text: pasting that text puts the same nodes back. */
  private clip?: { readonly text: string; readonly slice: Slice };
  private draft = 0;
  private readonly image = (id: string) => this.images.get(id);
  private readonly existing = (name: string) => this.picture()?.(name);
  private readonly viewChanged = (view: EditorView) => {
    if (!this.baseline) {
      this.baseline = view.state.doc;
      if (this.autofocus()) setTimeout(() => view.dom.isConnected && view.focus());
    }
    this.view = view;
    const id = this.idPrefix() + '-desc';
    view.dom.id = id;
    view.dom.setAttribute('role', 'textbox');
    view.dom.setAttribute('aria-multiline', 'true');
    view.dom.setAttribute('aria-labelledby', id + '-l');
    view.dom.setAttribute('aria-describedby', id + '-hint');
    const attached: Screenshot[] = [];
    view.state.doc.descendants((node) => {
      if (node.type.name === 'localScreenshot') {
        const file = this.images.get(node.attrs['id']);
        if (file) attached.push(file);
      }
    });
    this.attached.set(attached);
    this.initialized.set(true);
  };

  constructor() {
    afterNextRender(() => {
      const mount = this.mount().nativeElement;
      const doc = mount.ownerDocument;
      if (!doc.head.querySelector('link[data-gw-issue-editor]')) {
        const styles = doc.createElement('link');
        styles.rel = 'stylesheet';
        styles.href = 'assets/issue-editor.css';
        styles.dataset['gwIssueEditor'] = '';
        doc.head.append(styles);
      }
      // Capture before the editor's HTML clipboard and any native image or drop action.
      mount.addEventListener(
        'paste',
        (event) => {
          if (!this.view?.dom.contains(event.target as Node)) return;
          event.preventDefault();
          event.stopPropagation();
          this.take(event.clipboardData);
        },
        true,
      );
      mount.addEventListener(
        'drop',
        (event) => {
          const view = this.view;
          // A drag inside the text moves its own nodes, kept markup too, as the editor does.
          if (!view?.dom.contains(event.target as Node) || view.dragging) return;
          event.preventDefault();
          event.stopPropagation();
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
          if (at)
            view.dispatch(
              view.state.tr.setSelection(Selection.near(view.state.doc.resolve(at.pos))),
            );
          this.take(event.dataTransfer);
        },
        true,
      );
      // Checked before the editor's own keymap, which takes ⌘ or Ctrl+Enter and Escape everywhere.
      mount.addEventListener(
        'keydown',
        (event) => {
          const view = this.view;
          if (!this.fieldShortcuts() || !view?.dom.contains(event.target as Node) || event.isComposing) return;
          const submit = event.key === 'Enter' && (event.metaKey || event.ctrlKey)
            && !view.state.selection.$from.parent.type.spec.code;
          // The type-ahead menu, open while its query is typed, closes first.
          const cancel = event.key === 'Escape' && !doc.getElementById('typeahaed_decoration_element_id');
          if (!submit && !cancel) return;
          event.preventDefault();
          event.stopPropagation();
          (submit ? this.submitted : this.cancelled).emit();
        },
        true,
      );
      for (const kind of ['cut', 'copy'] as const)
        mount.addEventListener(kind, (event) => this.copy(event, kind === 'cut'), true);
      this.root = createRoot(mount);
      for (const [id, image] of this.initialDraft()?.images ?? []) this.images.set(id, image);
      this.render();
    });
    inject(DestroyRef).onDestroy(() => {
      this.draft++;
      this.root?.unmount();
      this.images.clear();
    });
  }

  private render(): void {
    flushSync(() =>
      this.root?.render(
        createElement(IssueEditor, {
          key: this.draft,
          initialText: this.draft === 0 ? this.initialText() : '',
          savedDocument: this.draft === 0 ? this.initialDraft()?.document : undefined,
          nonce: this.nonce,
          label: this.label(),
          image: this.image,
          picture: this.existing,
          viewChanged: this.viewChanged,
          codeBlock: () => {
            const view = this.view;
            if (!view) return;
            const nodes = view.state.schema.nodes;
            const type =
              view.state.selection.$from.parent.type === nodes['codeBlock']
                ? nodes['paragraph']
                : nodes['codeBlock'];
            setBlockType(type)(view.state, view.dispatch);
            view.focus();
          },
        }),
      ),
    );
  }

  read(attachedImages: readonly IssueImage[] = []) {
    const doc = this.view?.state.doc.toJSON() ?? { type: 'doc', content: [{ type: 'paragraph' }] };
    return readIssueAdf(doc, this.localImage, attachedImages);
  }

  /**
   * The text as the core writes it back to the tracker. `sources` are the markup of each top-level block of the
   * document the editor opened with: a block the person left as it was goes back as that markup, unchanged, so only
   * the blocks they changed are written anew. Empty blocks don't count as changes.
   */
  readEdited(sources: readonly string[]): IssueEditorEdit {
    const doc = this.view?.state.doc;
    const base = doc && this.baseline?.childCount === sources.length ? this.baseline : undefined;
    const used = new Set<number>();
    // The opening block a block is, unchanged: the one after the last found first, as most blocks stay in place.
    const opening = (child: EditorNode, after: number): number => {
      const fits = (i: number) => !!base && i < base.childCount && !used.has(i) && base.child(i).eq(child);
      if (fits(after + 1)) return after + 1;
      for (let i = 0; i < (base?.childCount ?? 0); i++) if (fits(i)) return i;
      return -1;
    };
    const content: IssueAdfNode[] = [];
    let previous = -1;
    let same = !!base;
    doc?.forEach((child) => {
      const match = opening(child, previous);
      if (match >= 0) {
        used.add(match);
        same &&= match > previous;
        previous = match;
      } else if (child.content.size > 0) same = false;
      // Control characters, which the core refuses, are left out; a block too long to keep goes as the editor has it.
      const kept = match >= 0 ? sources[match].replace(/[\u0000-\u0008\u000b-\u001f]/g, '') : '';
      const source = kept.length <= MAX_KEPT ? kept : '';
      content.push(source.trim() ? { type: 'jiraRawBlock', attrs: { wiki: source } } : (child.toJSON() as IssueAdfNode));
    });
    const unchanged = same && sources.every((source, i) => used.has(i) || !source.trim());
    const read = readIssueAdf({ type: 'doc', content }, this.localImage);
    return { document: read.descriptionDoc, images: read.images, unchanged };
  }

  private readonly localImage = (node: IssueAdfNode): IssueImage | undefined => {
    const image = this.allowImages() && this.images.get(String(node.attrs?.['id']));
    return image
      ? { mimeType: image.mimeType, data: image.url.slice(image.url.indexOf(',') + 1) }
      : undefined;
  };

  snapshot(): IssueEditorDraft | null {
    const doc = this.view?.state.doc;
    if (!doc) return this.initialDraft();
    doc.check();
    const images = new Map<string, Screenshot>();
    doc.descendants(node => {
      if (node.type.name !== 'localScreenshot') return;
      const id = String(node.attrs['id']);
      const image = this.images.get(id);
      if (image) images.set(id, image);
    });
    return { document: doc.toJSON(), text: doc.textBetween(0, doc.content.size, '\n', leafText), images };
  }

  clear(): void {
    this.draft++;
    this.baseline = undefined;
    this.clip = undefined;
    this.images.clear();
    this.attached.set([]);
    this.pendingImages.set(0);
    this.imageError.set('');
    this.view = undefined;
    this.initialized.set(false);
    this.render();
  }

  private copy(event: ClipboardEvent, cut: boolean): void {
    const view = this.view;
    if (!view || !view.dom.contains(event.target as Node) || !event.clipboardData) return;
    event.preventDefault();
    event.stopPropagation();
    const { from, to } = view.state.selection;
    const text = view.state.doc.textBetween(from, to, '\n', leafText);
    event.clipboardData.setData('text/plain', text);
    // Kept Jira markup would come back as text, and be written as text: its copy is remembered to paste as it was.
    const slice = view.state.selection.content();
    let kept = false;
    slice.content.descendants((node) => {
      kept ||= KEPT.has(node.type.name);
    });
    this.clip = kept ? { text, slice } : undefined;
    if (cut) view.dispatch(view.state.tr.deleteSelection());
  }

  private take(data: DataTransfer | null): void {
    if (!data) return;
    if (data.files?.length) {
      void this.addImages(Array.from(data.files));
      return;
    }
    const text = data.getData('text/plain').replace(/\r\n?/g, '\n');
    const view = this.view;
    if (!text || !view) return;
    if (this.clip && text === this.clip.text.replace(/\r\n?/g, '\n')) {
      view.dispatch(view.state.tr.replaceSelection(this.clip.slice).scrollIntoView());
      return;
    }
    if (!text.includes('\n') || view.state.selection.$from.parent.type.spec.code) {
      view.dispatch(view.state.tr.insertText(text));
      return;
    }
    const { schema, selection, storedMarks } = view.state;
    const marks = storedMarks ?? selection.$from.marks();
    const paragraphs = text
      .split('\n')
      .map((line) =>
        schema.nodes['paragraph'].create(null, line ? schema.text(line, marks) : null),
      );
    view.dispatch(view.state.tr.replaceSelection(Slice.maxOpen(Fragment.fromArray(paragraphs))));
  }

  protected onFiles(input: HTMLInputElement): void {
    void this.addImages(Array.from(input.files ?? []));
    input.value = '';
  }

  protected removeImages(): void {
    const view = this.view;
    if (!view) return;
    const tr = view.state.tr;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'localScreenshot') {
        const from = tr.mapping.map(pos);
        tr.delete(from, from + node.nodeSize);
      }
    });
    view.dispatch(tr);
    view.focus();
  }

  private async addImages(files: readonly File[]): Promise<void> {
    const draft = this.draft;
    this.imageError.set('');
    if (!this.allowImages()) {
      this.imageError.set('This ticket system does not accept image uploads.');
      return;
    }
    this.pendingImages.update((count) => count + 1);
    try {
      for (const file of files) {
        const refused = this.imageProblem(file);
        if (refused) {
          this.imageError.set(refused);
          continue;
        }
        const url = await readFile(file);
        const view = this.view;
        if (draft !== this.draft || !view) return;
        const nowRefused = this.imageProblem(file);
        if (nowRefused) {
          this.imageError.set(nowRefused);
          continue;
        }
        const id = crypto.randomUUID();
        this.images.set(id, {
          url,
          mimeType: file.type,
          size: file.size,
          alt: 'Screenshot ' + (this.attached().length + 1),
        });
        view.dispatch(
          view.state.tr.replaceSelectionWith(
            view.state.schema.nodes['localScreenshot'].create({ id }),
          ),
        );
      }
    } catch {
      if (draft === this.draft)
        this.imageError.set('The screenshot could not be read. Choose the file again.');
    } finally {
      if (draft === this.draft) this.pendingImages.update((count) => count - 1);
    }
  }

  private imageProblem(file: File): string | null {
    if (!IMAGE_TYPES.includes(file.type)) return 'Only PNG, JPEG, GIF and WebP pictures can go in.';
    return issueImageLimit([...this.attached().map(image => image.size), file.size]);
  }
}
