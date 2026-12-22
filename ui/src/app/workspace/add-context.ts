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
import { request } from './client';
import { fileIcon, fileSize } from './file-view';
import type { Attachment } from './model';

/** The core takes no more in one message. */
const MOST = 10;

/** The files of the message with clear names, and the ones that the core did not take. */
interface Choice {
  readonly files: readonly Attachment[];
  readonly refused: readonly { readonly name: string; readonly problem: string }[];
}

const REFUSALS: Readonly<Record<string, (names: string) => string>> = {
  added: () => 'Files that are already added were skipped.',
  binary: (names) => `Only UTF-8 text files can be added. Skipped ${names}.`,
  large: (names) => `Each file can have up to 64 KB. Skipped ${names}.`,
  link: (names) => `Links can’t be added. Choose the original file instead of ${names}.`,
  unreadable: (names) => `Couldn’t read ${names}.`,
};
const FAILURES: Readonly<Record<string, string>> = {
  CANCELLED: '',
  DENIED: 'Couldn’t read these files. Save them on this computer, then add them again.',
  LIMIT: `Choose fewer files. Each message can include up to ${MOST} files and 96 KB of text.`,
};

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
  protected readonly most = MOST;
  private readonly files = linkedSignal(() => this.attached());
  protected readonly pending = computed(() =>
    this.files().filter((file) => !this.attached().some((known) => known.id === file.id)),
  );
  protected readonly room = computed(() => MOST - this.files().length);
  protected readonly reading = signal(false);
  protected readonly over = signal(false);
  protected readonly error = signal('');
  protected readonly hint = computed(() => {
    const room = this.room();
    if (room === MOST) return `Up to ${MOST} text files per message`;
    return room
      ? `${MOST - room} of ${MOST} files · ${room} more available`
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
    try {
      const known = this.files();
      const choice = await request<Choice>(method, { files: known.map((file) => file.id) });
      const named = new Map(choice.files.map((file) => [file.id, file]));
      const kept = known.map((file) => named.get(file.id) ?? file);
      const fresh = choice.files.filter((file) => !known.some(({ id }) => id === file.id));
      this.files.set([...kept, ...fresh]);
      this.error.set(refusal(choice.refused));
    } catch (e) {
      const code = e instanceof Error && 'code' in e ? String(e.code) : '';
      this.error.set(FAILURES[code] ?? (e instanceof Error ? e.message : ''));
    } finally {
      this.reading.set(false);
    }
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

/** One sentence for each reason. */
function refusal(refused: Choice['refused']) {
  return [...new Set(refused.map((file) => file.problem))]
    .map((problem) => {
      const names = refused.filter((file) => file.problem === problem).map((file) => file.name);
      return (REFUSALS[problem] ?? REFUSALS['unreadable'])(names.join(', '));
    })
    .join(' ');
}
