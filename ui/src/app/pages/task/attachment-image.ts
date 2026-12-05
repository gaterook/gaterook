import { ChangeDetectionStrategy, Component, booleanAttribute, computed, input } from '@angular/core';
import type { RunPreviewImage } from '../../core/api/development.api';
import { GwImageGallery } from './image-gallery';

const PICTURES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** A preview address for supported raster images with plain base64 data. */
export function pictureSrc(image: Pick<RunPreviewImage, 'mimeType' | 'data'>): string | null {
  return PICTURES.has(image.mimeType) && /^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
    ? `data:${image.mimeType};base64,${image.data}`
    : null;
}

/** A single attachment or inline picture, optionally with a projected remove button. */
@Component({
  selector: 'gw-attachment-image',
  imports: [GwImageGallery],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<gw-image-gallery [images]="images()" [layout]="picture() ? 'picture' : 'attachment'"><ng-content /></gw-image-gallery>`,
  styles: `
    :host { display: inline-flex; max-width: 100%; }
    :host([picture]) { display: flex; margin-block: var(--gw-space-2); }
  `,
})
export class GwAttachmentImage {
  readonly src = input.required<string>();
  readonly name = input.required<string>();
  readonly picture = input(false, { transform: booleanAttribute });
  protected readonly images = computed(() => [{ src: this.src(), name: this.name() }]);
}
