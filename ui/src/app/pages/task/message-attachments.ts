import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { ApiClient } from '../../core/api/api-client';
import { GwIcon } from '../../kit/icons';
import { GwImageGallery, type GalleryImage } from './image-gallery';
import type { Attachment } from './task.data';

@Component({
  selector: 'ul[gwMessageAttachments]',
  imports: [GwIcon, GwImageGallery],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-tag-list', 'aria-label': 'Added to your message' },
  template: `
    @for (a of groups(); track $index) {
      @if ('kind' in a) {
        <li class="gw-tag">
          @if (a.kind === 'folder') {
            <svg lucideIcon="folder" class="gw-icon"></svg>
            <span class="gw-tag__label"><span class="gw-mono">{{ a.name }}</span> · read only</span>
          } @else {
            <svg lucideIcon="file-text" class="gw-icon"></svg>
            <span class="gw-tag__label">{{ a.name }}</span>
          }
        </li>
      } @else {
        <li class="pictures"><gw-image-gallery [images]="a" [layout]="a.length === 1 ? 'attachment' : 'gallery'" /></li>
      }
    }
  `,
  styles: `.pictures { min-width: 0; max-width: 100%; }`,
})
export class GwMessageAttachments {
  readonly attachments = input.required<readonly Attachment[]>();
  readonly runId = input.required<string>();
  readonly itemId = input.required<string>();

  protected readonly groups = computed(() => {
    const groups: (Attachment | GalleryImage[])[] = [];
    for (const attachment of this.attachments()) {
      const src = attachment.previewIndex === undefined ? null : this.imageUrl(attachment.previewIndex);
      if (src) {
        const image = { name: attachment.name, src };
        const previous = groups.at(-1);
        if (Array.isArray(previous)) previous.push(image);
        else groups.push([image]);
      } else {
        groups.push(attachment);
      }
    }
    return groups;
  });

  private imageUrl(index: number): string | null {
    const run = this.runId();
    const item = this.itemId();
    if (!/^[A-Za-z0-9_-]+$/.test(run) || !/^[A-Za-z0-9_-]+$/.test(item)) return null;
    return ApiClient.path`/api/development/runs/${run}/items/${item}/attachments/${index}/image`;
  }
}
