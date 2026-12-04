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
  signal,
  viewChild,
  ViewEncapsulation,
} from '@angular/core';
import { Fragment, Slice } from '@atlaskit/editor-prosemirror/model';
import type { EditorView } from '@atlaskit/editor-prosemirror/view';
import { setBlockType } from '@atlaskit/editor-prosemirror/commands';
import { Selection } from '@atlaskit/editor-prosemirror/state';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, Root } from 'react-dom/client';
import type { IssueImage } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { IssueAdfNode, readIssueAdf } from './issue-adf';
import { IssueEditor } from './issue-description-model';
import { issueImageLimit } from './issue-image-limits';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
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
  private draft = 0;
  private readonly image = (id: string) => this.images.get(id);
  private readonly viewChanged = (view: EditorView) => {
    this.view = view;
    view.dom.id = 'tk-new-desc';
    view.dom.setAttribute('role', 'textbox');
    view.dom.setAttribute('aria-multiline', 'true');
    view.dom.setAttribute('aria-labelledby', 'tk-new-desc-l');
    view.dom.setAttribute('aria-describedby', 'tk-new-desc-hint');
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
          if (!view?.dom.contains(event.target as Node)) return;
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
          image: this.image,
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
    return readIssueAdf(doc, (node) => {
      const image = this.allowImages() && this.images.get(String(node.attrs?.['id']));
      return image
        ? { mimeType: image.mimeType, data: image.url.slice(image.url.indexOf(',') + 1) }
        : undefined;
    }, attachedImages);
  }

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
    return { document: doc.toJSON(), text: doc.textBetween(0, doc.content.size, '\n'), images };
  }

  clear(): void {
    this.draft++;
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
    event.clipboardData.setData('text/plain', view.state.doc.textBetween(from, to, '\n'));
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
