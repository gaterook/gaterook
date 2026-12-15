import { ChangeDetectionStrategy, Component, DestroyRef, WritableSignal, computed, inject, input, linkedSignal, output, untracked } from '@angular/core';
import { ClipboardPng, IssueImage } from '../../core/api/development.api';
import { DesktopBridge, PastedAgentFile, desktopErrorText } from '../../core/desktop/desktop-bridge';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { base64Bytes } from '../tasks/issue-image-limits';
import { GwAttachmentImage, pictureSrc } from './attachment-image';

export interface DraftAttachment {
  readonly attachment: string | ClipboardPng;
  readonly display: string;
  readonly folder: boolean;
  readonly preview: { readonly image: IssueImage; readonly src: string } | null;
  readonly diskPreviewBytes?: number;
}

function previewOf(image: IssueImage): DraftAttachment['preview'] {
  const src = pictureSrc(image);
  return src ? { image, src } : null;
}

export function draftImages(files: readonly DraftAttachment[]): IssueImage[] {
  return files.flatMap(file => file.preview ? [file.preview.image] : []);
}

export function filesForRun(
  files: readonly DraftAttachment[], publishImages: boolean, unconfirmedImageIndexes: readonly number[] = [],
  firstImageIndex = 0,
): readonly DraftAttachment[] {
  if (!publishImages) return files;
  let imageIndex = firstImageIndex;
  return files.filter(file => {
    if (!file.preview) return true;
    const unconfirmed = unconfirmedImageIndexes.includes(imageIndex);
    imageIndex++;
    return unconfirmed;
  });
}

export function taskFileHint(files: readonly DraftAttachment[], publishImages: boolean, drafting: boolean): string {
  const pictures = files.some(file => file.preview);
  const hints: string[] = [];
  if (pictures && drafting) hints.push('The agent uses the images shown here to draft the issue.');
  if (pictures) hints.push(publishImages ? 'These images will be attached to the issue.'
    : 'This ticket system does not accept image uploads.');
  if (!publishImages || files.some(file => !file.preview)) {
    hints.push(pictures && publishImages ? 'Other files go to the agent when you start the task.'
      : 'These files go to the agent when you start the task.');
  }
  return hints.join(' ');
}

export const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const ATTACHMENT_LIMIT = 'A message takes at most 10 files. Remove an attachment or paste fewer files.';

/** Keeps local previews and the grants to send together until the person submits the draft. */
export class AttachmentDraft {
  readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);
  private readonly owner = inject(DestroyRef);
  private readonly localItems;
  get items(): WritableSignal<readonly DraftAttachment[]> {
    return this.savedItems?.() ?? this.localItems;
  }
  private readonly reads;
  readonly pending = computed(() => this.reads().length > 0);
  readonly tooMany = computed(() => this.items().length > MAX_ATTACHMENTS);

  constructor(
    recipient: () => string = () => '',
    context: () => string | null = () => null,
    initialItems: () => readonly DraftAttachment[] = () => [],
    private readonly savedItems?: () => WritableSignal<readonly DraftAttachment[]>,
  ) {
    // Refreshing a preview of the same issue must preserve the draft and any reads in flight.
    const recipientId = computed(recipient);
    const replyContext = computed(context);
    this.localItems = linkedSignal({ source: recipientId, computation: () => untracked(initialItems) });
    // A different recipient or a text-only reply invalidates outstanding clipboard and picker requests.
    this.reads = linkedSignal({
      source: () => [recipientId(), replyContext()],
      computation: (): readonly { count: number }[] => [],
    });
  }

  paste(event: ClipboardEvent): void {
    const count = event.clipboardData?.files.length;
    if (!count) return;
    event.preventDefault();
    void this.read(() => this.desktop.pasteAgentFiles(), 'paste', count);
  }

  chooseFiles(): void {
    void this.read(() => this.desktop.chooseAgentFiles(), 'files');
  }

  chooseFolder(): void {
    void this.read(async () => {
      const folder = await this.desktop.chooseAgentFolder();
      return folder ? [folder] : null;
    }, 'folder');
  }

  private async read(
    load: () => Promise<readonly PastedAgentFile[] | null>,
    kind: 'paste' | 'files' | 'folder',
    count = 0,
  ): Promise<void> {
    const batch = { count };
    this.reads.update(reads => [...reads, batch]);
    try {
      if (kind === 'paste' && this.reads().reduce((total, read) => total + read.count, this.items().length) > MAX_ATTACHMENTS) {
        throw new Error(ATTACHMENT_LIMIT);
      }
      const files = await load();
      if (!files || this.owner.destroyed || !this.reads().includes(batch)) return;
      if (kind === 'paste' && files.length + this.items().length > MAX_ATTACHMENTS) throw new Error(ATTACHMENT_LIMIT);
      this.add(files, kind === 'folder');
    } catch (error) {
      if (!this.owner.destroyed && this.reads().includes(batch)) {
        this.toasts.show({
          tone: 'danger',
          title: kind === 'folder' ? 'The folder wasn’t added' : 'The files weren’t added',
          body: desktopErrorText(error, 'Choose the files again or paste them into the composer.'),
        });
      }
    } finally {
      if (!this.owner.destroyed) this.reads.update(reads => reads.filter(read => read !== batch));
    }
  }

  private add(files: readonly PastedAgentFile[], folder: boolean): void {
    const next = [...this.items()];
    let remainingPreviewBytes = MAX_ATTACHMENT_BYTES - next.reduce((size, a) => size + (a.diskPreviewBytes ?? 0), 0);
    for (const file of files) {
      if ('clipboardPng' in file) {
        next.push({ attachment: file, display: 'Screenshot.png', folder: false,
          preview: previewOf({ mimeType: 'image/png', data: file.clipboardPng }) });
      } else if (!next.some(item => item.attachment === file.token)) {
        const bytes = file.preview ? base64Bytes(file.preview.data) : 0;
        const preview = !folder && file.preview && next.length < MAX_ATTACHMENTS && bytes <= remainingPreviewBytes
          ? previewOf(file.preview) : null;
        next.push({ attachment: file.token, display: file.display, folder, preview, diskPreviewBytes: preview ? bytes : 0 });
        if (preview) remainingPreviewBytes -= bytes;
      }
    }
    const bytes = next.reduce((size, { attachment }) =>
      size + (typeof attachment === 'string' ? 0 : base64Bytes(attachment.clipboardPng)), 0);
    if (bytes > MAX_ATTACHMENT_BYTES) {
      throw new Error('A message takes at most 25 MiB of attachments. Remove a screenshot or paste a smaller one.');
    }
    this.items.set(next);
  }

  remove(item: DraftAttachment): void {
    this.items.update(items => items.filter(other => other !== item));
  }
}

@Component({
  selector: 'ul[gwDraftAttachments]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [GwIcon, GwAttachmentImage],
  host: { class: 'gw-tag-list gw-composer__added' },
  template: `
    @for (a of attachments(); track a) {
      <li [class.gw-tag]="!a.preview">
        @if (a.preview; as preview) {
          <gw-attachment-image [src]="preview.src" [name]="a.display">
            <button class="gw-tag__remove image-remove" type="button" [disabled]="locked()" [attr.aria-label]="'Remove ' + a.display" (click)="removed.emit(a)"><svg lucideIcon="x" class="gw-icon"></svg></button>
          </gw-attachment-image>
        } @else {
          <svg [lucideIcon]="a.folder ? 'folder' : 'file-text'" class="gw-icon"></svg>
          <span class="gw-tag__label">@if (a.folder) {<span class="gw-mono">{{ a.display }}</span>@if (readOnlyFolders()) { · read only}} @else {{{ a.display }}}</span>
          <button class="gw-tag__remove" type="button" [disabled]="locked()" [attr.aria-label]="(a.folder ? 'Remove the folder ' : 'Remove ') + a.display" (click)="removed.emit(a)"><svg lucideIcon="x" class="gw-icon"></svg></button>
        }
      </li>
    }
  `,
  styles: '.image-remove { margin: 0; }',
})
export class GwDraftAttachments {
  readonly attachments = input.required<readonly DraftAttachment[]>();
  readonly readOnlyFolders = input(true);
  readonly locked = input(false);
  readonly removed = output<DraftAttachment>();
}
