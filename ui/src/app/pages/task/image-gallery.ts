import { ChangeDetectionStrategy, ChangeDetectorRef, Component, computed, effect, inject, input, linkedSignal, signal, viewChild } from '@angular/core';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';

export interface GalleryImage {
  readonly src: string;
  readonly name: string;
}

@Component({
  selector: 'gw-image-gallery',
  imports: [GwDialog, GwDialogClose, GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.gallery]': 'layout() === "gallery"' },
  templateUrl: './image-gallery.html',
  styleUrl: './image-gallery.css',
})
export class GwImageGallery {
  readonly images = input.required<readonly GalleryImage[]>();
  readonly layout = input<'gallery' | 'picture' | 'attachment'>('gallery');
  protected readonly actualSize = signal(false);
  protected readonly pixelScale = signal(1);
  protected readonly failed = linkedSignal<readonly GalleryImage[], ReadonlySet<string>>({
    source: this.images,
    computation: (images, previous) => new Set(images.filter(image => previous?.value.has(image.src)).map(image => image.src)),
  });
  private readonly available = computed(() => this.images().map((_, index) => index)
    .filter(index => !this.failed().has(this.images()[index].src)));
  protected readonly canNavigate = computed(() => this.available().length > 1);
  // A streamed message can append more pictures or replace its contents with a different run.
  protected readonly selected = linkedSignal<readonly GalleryImage[], number | null>({
    source: this.images,
    computation: (images, previous) => {
      if (!previous || previous.value === null) return null;
      const index = previous.value;
      const before = previous.source[index];
      return images[index]?.src === before.src && images[index].name === before.name ? index : null;
    },
  });
  protected readonly current = computed(() => {
    const index = this.selected();
    return index === null ? null : this.images()[index];
  });
  private readonly dialog = viewChild(GwDialog);
  private readonly cdr = inject(ChangeDetectorRef);

  constructor() {
    effect(onCleanup => {
      if (!this.current() || !this.actualSize()) return;
      let resolution: MediaQueryList;
      const updateScale = () => {
        // At 100%, one image pixel occupies one screen pixel, including when the window changes displays.
        const ratio = window.devicePixelRatio;
        this.pixelScale.set(1 / ratio);
        resolution = window.matchMedia(`(resolution: ${ratio}dppx)`);
        resolution.addEventListener('change', updateScale, { once: true });
      };
      updateScale();
      onCleanup(() => resolution.removeEventListener('change', updateScale));
    });
  }

  protected open(index: number, opener: HTMLButtonElement): void {
    this.actualSize.set(false);
    this.selected.set(index);
    this.cdr.detectChanges();
    this.dialog()?.open(opener);
  }

  protected move(direction: number): void {
    const index = this.selected();
    const available = this.available();
    if (index === null || available.length < 2) return;
    const next = (available.indexOf(index) + direction + available.length) % available.length;
    this.actualSize.set(false);
    this.selected.set(available[next]);
  }

  protected onKey(event: KeyboardEvent): void {
    if (!this.canNavigate() || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    this.move(event.key === 'ArrowLeft' ? -1 : 1);
  }

  protected markFailed(image: GalleryImage): void {
    this.failed.update(sources => new Set(sources).add(image.src));
    const index = this.selected();
    if (index === null || this.images()[index].src !== image.src) return;
    const remaining = this.available();
    if (!remaining.length) {
      this.dialog()?.close();
      return;
    }
    this.actualSize.set(false);
    this.selected.set(remaining.find(next => next > index) ?? remaining[0]);
  }

  protected backdrop(event: MouseEvent, canvas: HTMLElement, dialog: GwDialog): void {
    if (event.target === canvas || event.target === dialog.element) dialog.close();
  }
}
