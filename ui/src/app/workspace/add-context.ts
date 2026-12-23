import {
  afterNextRender,
  Component,
  computed,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { GwDialog } from '../kit/dialog';
import { GwIcon } from '../kit/icons';
import { MOST_FILES, takeFiles } from './attachments';
import { fileIcon, fileSize } from './file-view';
import type { Attachment } from './model';

/** Collects files for a message. They join it together, once the person confirms the choice. */
@Component({
  selector: 'gw-add-context',
  imports: [GwDialog, GwIcon],
  templateUrl: './add-context.html',
})
export class AddContext {
  /** The files that the message has already. */
  readonly attached = input<readonly Attachment[]>([]);
  /** What the button for a task says, where the message can have one. */
  readonly link = input('');
  /** All files of the message, the earlier ones first. */
  readonly added = output<readonly Attachment[]>();
  readonly linked = output<void>();
  readonly dismiss = output<void>();

  private readonly dialog = viewChild.required(GwDialog);
  protected readonly fileIcon = fileIcon;
  protected readonly fileSize = fileSize;
  private readonly files = linkedSignal(() => this.attached());
  protected readonly pending = computed(() =>
    this.files().filter((file) => !this.attached().some((known) => known.id === file.id)),
  );
  protected readonly room = computed(() => MOST_FILES - this.files().length);
  protected readonly reading = signal(false);
  protected readonly over = signal(false);
  protected readonly error = signal('');
  protected readonly hint = computed(() => {
    const room = this.room();
    if (room === MOST_FILES) return `Up to ${MOST_FILES} text files or pictures per message`;
    return room
      ? `${MOST_FILES - room} of ${MOST_FILES} files · ${room} more available`
      : 'Limit reached. Remove a file to add another.';
  });
  protected readonly action = computed(() => {
    const count = this.pending().length;
    return !count ? 'Add files' : count === 1 ? 'Add 1 file' : `Add ${count} files`;
  });

  constructor() {
    afterNextRender(() => this.dialog().open());
  }

  /** The desktop shows its own window and registers what the person picks there. */
  protected choose() {
    void this.take('context.pick');
  }
  protected drag(e: DragEvent) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = this.room() ? 'copy' : 'none';
    this.over.set(!!this.room());
  }
  protected leave(e: DragEvent) {
    const zone = e.currentTarget as Element;
    if (!zone.contains(e.relatedTarget as Node | null)) this.over.set(false);
  }
  /** The page only announces a drop. The desktop reads its files from the event itself. */
  protected drop(e: DragEvent) {
    e.preventDefault();
    this.over.set(false);
    const { items, files } = e.dataTransfer ?? {};
    const folder = Array.from(items ?? []).some((item) => item.webkitGetAsEntry()?.isDirectory);
    if (folder || !files?.length) this.error.set('Drop individual files here.');
    else if (this.room()) void this.take('context.drop');
  }
  private async take(method: 'context.pick' | 'context.drop') {
    if (this.reading()) return;
    this.reading.set(true);
    const { files, error } = await takeFiles(method, this.files());
    this.files.set(files);
    this.error.set(error);
    this.reading.set(false);
    this.focus(this.room() ? '#files' : '#context-add');
  }
  protected remove(id: string) {
    const index = this.pending().findIndex((file) => file.id === id);
    this.error.set('');
    this.files.update((files) => files.filter((file) => file.id !== id));
    const next = Math.min(index, this.pending().length - 1);
    this.focus(next < 0 ? '#files' : `#context-files li:nth-child(${next + 1}) button`);
  }
  protected add() {
    this.added.emit(this.files());
    this.close();
  }
  protected openLink() {
    this.close();
    this.linked.emit();
  }
  protected close() {
    this.dialog().close();
  }
  private focus(selector: string) {
    const { element } = this.dialog();
    setTimeout(() => element.querySelector<HTMLElement>(selector)?.focus());
  }
}
