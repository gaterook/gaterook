import { ChangeDetectionStrategy, ChangeDetectorRef, Component, booleanAttribute, effect, inject, input, linkedSignal, signal, viewChild } from '@angular/core';
import type { RunPreviewImage } from '../../core/api/development.api';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';

const PICTURES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** A preview address for supported raster images with plain base64 data. */
export function pictureSrc(image: Pick<RunPreviewImage, 'mimeType' | 'data'>): string | null {
  return PICTURES.has(image.mimeType) && /^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
    ? `data:${image.mimeType};base64,${image.data}`
    : null;
}

/** An attachment thumbnail and its modal preview. Callers can project a separate remove button. */
@Component({
  selector: 'gw-attachment-image',
  imports: [GwDialog, GwDialogClose, GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <span [class]="state() === 'failed' ? 'gw-tag' : 'tile'" [class.picture]="picture()">
      @if (state() === 'failed') {
        <svg lucideIcon="file-text" class="gw-icon"></svg><span class="gw-tag__label">{{ name() }}</span>
      } @else {
        <button #opener type="button" class="thumbnail" [attr.aria-label]="'Preview ' + name()"
          [title]="name()" aria-haspopup="dialog" (click)="open(opener)">
          <img [src]="src()" alt="" loading="lazy" decoding="async" (error)="failed()" />
        </button>
      }
      <span class="actions"><ng-content /></span>
    </span>
    @if (state() === 'open') {
      <dialog class="gw-dialog image-viewer" gwDialog #viewer="gwDialog" [attr.aria-label]="name()" (closed)="closed()"
        (click)="backdrop($event, canvas, viewer)">
        <header class="viewer-toolbar">
          <h2 class="image-name gw-text-small gw-truncate" [title]="name()">{{ name() }}</h2>
          <div class="size-controls" role="group" aria-label="Image size">
            <button type="button" class="gw-btn gw-btn--ghost gw-btn--sm" aria-label="Fit image to window"
              [attr.aria-pressed]="!actualSize()" (click)="actualSize.set(false)">Fit</button>
            <button type="button" class="gw-btn gw-btn--ghost gw-btn--sm" aria-label="View image at 100%"
              [attr.aria-pressed]="actualSize()" (click)="actualSize.set(true)">100%</button>
          </div>
          <button class="gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm" type="button"
            aria-label="Close preview" gwDialogClose autofocus><svg lucideIcon="x" class="gw-icon"></svg></button>
        </header>
        <div class="image-stage" [class.actual-size]="actualSize()" [attr.tabindex]="actualSize() ? 0 : null"
          role="region" aria-label="Image preview">
          <div #canvas data-image-stage class="image-canvas">
            <img class="full-image" [src]="src()" [alt]="name()" [style.zoom]="actualSize() ? pixelScale() : null" (error)="failed()" />
          </div>
        </div>
      </dialog>
    }
  `,
  styles: `
    :host { display: inline-flex; max-width: 100%; }
    :host([picture]) { display: flex; margin-block: var(--gw-space-2); }
    .tile { display: inline-flex; position: relative; max-width: 100%; }
    .thumbnail { display: block; width: 6.5rem; max-width: 100%; aspect-ratio: 1; padding: 0; overflow: hidden;
      border: var(--gw-border-width-default) solid var(--gw-color-border-default); border-radius: var(--gw-radius-md);
      background: var(--gw-color-bg-raised); cursor: zoom-in; }
    .thumbnail:focus-visible { outline: var(--gw-focus-width) solid var(--gw-color-border-focus); outline-offset: var(--gw-focus-offset); }
    .thumbnail img { display: block; width: 100%; height: 100%; object-fit: cover; }
    .picture .thumbnail { width: auto; aspect-ratio: auto; }
    .picture .thumbnail img { width: auto; height: auto; max-width: 100%; max-height: 16rem; object-fit: contain; }
    .actions:empty { display: none; }
    .tile > .actions:not(:empty) { position: absolute; inset-block-start: var(--gw-space-1); inset-inline-end: var(--gw-space-1);
      display: grid; place-items: center; width: var(--gw-size-target-min); height: var(--gw-size-target-min);
      background: var(--gw-color-bg-overlay); border: var(--gw-border-width-default) solid var(--gw-color-border-default);
      border-radius: var(--gw-radius-sm); }
    .image-viewer[open] { position: fixed; inset: 0; display: grid; grid-template-rows: auto minmax(0, 1fr);
      gap: var(--gw-space-3); padding: clamp(var(--gw-space-2), 2vmin, var(--gw-space-6)); margin: 0;
      width: 100%; height: 100dvh; max-width: none; max-height: none; border: 0; border-radius: 0;
      background: transparent; box-shadow: none; overscroll-behavior: contain; }
    .image-viewer::backdrop { background: var(--gw-color-bg-backdrop); backdrop-filter: blur(10px); }
    .viewer-toolbar { justify-self: center; display: flex; align-items: center; gap: var(--gw-space-2);
      min-width: 0; max-width: 100%; padding: var(--gw-space-1) var(--gw-space-1) var(--gw-space-1) var(--gw-space-3);
      color: var(--gw-color-text-primary); background: var(--gw-color-bg-overlay);
      border: var(--gw-border-width-default) solid var(--gw-color-border-default); border-radius: var(--gw-radius-lg);
      box-shadow: var(--gw-shadow-md); }
    .image-name { margin: 0; min-width: 0; max-width: 55vw; }
    .size-controls { display: flex; flex: none; gap: var(--gw-space-0-5); padding-inline-start: var(--gw-space-2);
      border-inline-start: var(--gw-border-width-default) solid var(--gw-color-border-default); }
    .image-stage { min-width: 0; min-height: 0; overflow: auto; overscroll-behavior: contain; }
    .image-canvas { display: grid; place-items: center; grid-template: minmax(0, 1fr) / minmax(0, 1fr); width: 100%; height: 100%; }
    .full-image { display: block; width: auto; height: auto; max-width: 100%; max-height: 100%; object-fit: contain; }
    .actual-size .image-canvas { grid-template: auto / auto; width: max-content; height: max-content; min-width: 100%; min-height: 100%; }
    .actual-size .full-image { max-width: none; max-height: none; }
  `,
})
export class GwAttachmentImage {
  readonly src = input.required<string>();
  readonly name = input.required<string>();
  /** A picture in a message: shown whole, up to 16rem high, instead of as a square thumbnail. */
  readonly picture = input(false, { transform: booleanAttribute });
  protected readonly actualSize = signal(false);
  protected readonly pixelScale = signal(1);
  protected readonly state = linkedSignal({
    source: () => [this.src(), this.name()],
    computation: (): 'thumbnail' | 'open' | 'failed' => 'thumbnail',
  });
  private readonly dialog = viewChild(GwDialog);
  private readonly cdr = inject(ChangeDetectorRef);

  constructor() {
    effect(onCleanup => {
      if (this.state() !== 'open' || !this.actualSize()) return;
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

  protected open(opener: HTMLButtonElement): void {
    this.actualSize.set(false);
    this.state.set('open');
    this.cdr.detectChanges();
    this.dialog()?.open(opener);
  }

  protected failed(): void {
    this.dialog()?.close();
    this.state.set('failed');
  }

  protected backdrop(event: MouseEvent, canvas: HTMLElement, dialog: GwDialog): void {
    if (event.target === canvas || event.target === dialog.element) dialog.close();
  }

  protected closed(): void {
    if (this.state() === 'open') this.state.set('thumbnail');
  }
}
