import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { ApiClient } from '../../core/api/api-client';
import { GwIcon } from '../../kit/icons';
import { GwAttachmentImage } from './attachment-image';
import type { Attachment } from './task.data';

@Component({
  selector: 'ul[gwMessageAttachments]',
  imports: [GwIcon, GwAttachmentImage],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-tag-list', 'aria-label': 'Added to your message' },
  template: `
    @for (a of attachments(); track $index) {
      @if (a.previewIndex !== undefined && imageUrl(a.previewIndex); as src) {
        <li><gw-attachment-image [src]="src" [name]="a.name" /></li>
      } @else {
        <li class="gw-tag">
          @if (a.kind === 'folder') {
            <svg lucideIcon="folder" class="gw-icon"></svg>
            <span class="gw-tag__label"><span class="gw-mono">{{ a.name }}</span> · read only</span>
          } @else {
            <svg lucideIcon="file-text" class="gw-icon"></svg>
            <span class="gw-tag__label">{{ a.name }}</span>
          }
        </li>
      }
    }
  `,
})
export class GwMessageAttachments {
  readonly attachments = input.required<readonly Attachment[]>();
  readonly runId = input.required<string>();
  readonly itemId = input.required<string>();

  protected imageUrl(index: number): string | null {
    const run = this.runId();
    const item = this.itemId();
    if (!/^[A-Za-z0-9_-]+$/.test(run) || !/^[A-Za-z0-9_-]+$/.test(item)) return null;
    return ApiClient.path`/api/development/runs/${run}/items/${item}/attachments/${index}/image`;
  }
}
