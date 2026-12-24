import {
  Component,
  DestroyRef,
  ElementRef,
  Injectable,
  afterNextRender,
  booleanAttribute,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { GwDialog } from '../kit/dialog';
import { GwIcon } from '../kit/icons';
import { request } from './client';

/** A part of a picture, as the core sends it: `data` is Base64, and `size` counts all bytes. */
interface Part {
  readonly type: string;
  readonly size: number;
  readonly data: string;
}

/** The contents of a picture. They come once it is about to be seen. */
export class PictureFile {
  private readonly address = signal<string | null | undefined>(undefined);
  /** The contents as an address, or null when they can't be shown. */
  readonly src = this.address.asReadonly();
  private reading?: Promise<void>;
  /** As long as this image exists, another one with the same address has its size at once. */
  private image?: HTMLImageElement;

  constructor(
    private readonly method: 'context.picture' | 'run.picture' | 'issue.picture',
    private readonly input: object,
  ) {}

  load() {
    // Another place where the picture shows is a reason to try again.
    if (untracked(this.src) === null) this.reading = undefined;
    return (this.reading ??= this.read());
  }
  private async read() {
    try {
      const parts: string[] = [];
      let first: Part | undefined;
      let from = 0;
      do {
        const part = await request<Part>(this.method, { ...this.input, from });
        first ??= part;
        if (!part.data || part.type !== first.type || part.size !== first.size)
          throw new Error('The picture has changed.');
        parts.push(part.data);
        from += (part.data.length / 4) * 3;
      } while (from < first.size);
      const src = `data:${first.type};base64,${parts.join('')}`;
      const image = new Image();
      image.src = src;
      await image.decode?.();
      this.image = image;
      this.address.set(src);
    } catch {
      this.address.set(null);
    }
  }
}

export interface Picture {
  readonly name: string;
  readonly file: PictureFile;
}
/** The pictures of one message, and the one that the person opens. */
export interface Viewing {
  readonly pictures: readonly Picture[];
  readonly start: number;
}

/** The pictures of messages and tickets. One that is on the page is not read again when its message is sent. */
@Injectable({ providedIn: 'root' })
export class Pictures {
  private readonly files = new Map<string, WeakRef<PictureFile>>();

  of(id: string) {
    return this.file(id, () => new PictureFile('context.picture', { id }));
  }
  ofTicket(ticket: string, id: string) {
    return this.file(ticket + '/' + id, () => new PictureFile('issue.picture', { id: ticket, file: id }));
  }
  private file(key: string, read: () => PictureFile) {
    let file = this.files.get(key)?.deref();
    if (!file) {
      file = read();
      this.files.set(key, new WeakRef(file));
    }
    return file;
  }
}

/**
 * A picture in its place: a tile, or `inline` the whole picture. It holds a button that takes the
 * picture out of a message, and the words that stand in for an inline picture.
 */
@Component({
  selector: 'gw-picture',
  imports: [GwIcon],
  preserveWhitespaces: false,
  host: { class: 'gw-picture', '[class.gw-picture--inline]': 'inline()' },
  template: `@if (file().src() || (file().src() === undefined && !inline())) {
      <button
        type="button"
        class="gw-picture__open"
        aria-haspopup="dialog"
        [attr.aria-label]="'View ' + name()"
        [title]="name()"
        [disabled]="!file().src()"
        (click)="view.emit()"
      >
        @if (file().src(); as src) {
          <img [src]="src" alt="" />
        }
      </button>
    } @else if (inline()) {
      <ng-content />
    } @else {
      <span class="gw-tag"
        ><svg class="gw-icon gw-icon--sm" lucideIcon="image"></svg
        ><bdi class="gw-tag__label">{{ name() }}</bdi></span
      >
    }
    <ng-content select="button" />`,
})
export class PictureTile {
  readonly name = input.required<string>();
  readonly file = input.required<PictureFile>();
  readonly inline = input(false, { transform: booleanAttribute });
  readonly view = output<void>();
  /** The picture takes its room with the next rendering. */
  readonly grown = output<void>();

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    effect((onCleanup) => {
      const file = this.file();
      if (untracked(file.src)) return;
      let gone = false;
      const load = async () => {
        await file.load();
        if (!gone && this.inline()) this.grown.emit();
      };
      if (typeof IntersectionObserver === 'undefined') void load();
      else {
        const near = new IntersectionObserver(
          (entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            near.disconnect();
            void load();
          },
          { rootMargin: '600px', scrollMargin: '600px' },
        );
        near.observe(host);
        onCleanup(() => near.disconnect());
      }
      onCleanup(() => (gone = true));
    });
  }
}

/** Shows pictures of one message over the whole window, one at a time. It opens by itself. */
@Component({
  selector: 'gw-picture-viewer',
  imports: [GwDialog, GwIcon],
  template: `@let picture = current();
    @let several = shown().length > 1;
    <dialog
      class="gw-picture-viewer"
      gwDialog
      [attr.aria-label]="picture.name"
      (closed)="closed.emit()"
      (click)="press($event)"
      (keydown)="key($event)"
    >
      <header class="gw-picture-viewer__bar">
        <h2 class="gw-picture-viewer__name" [title]="picture.name">{{ picture.name }}</h2>
        @if (several) {
          <div class="gw-picture-viewer__group" role="group" aria-label="Pictures">
            <button
              type="button"
              class="gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm"
              aria-label="Previous picture"
              (click)="move(-1)"
            >
              <svg class="gw-icon" lucideIcon="chevron-left"></svg>
            </button>
            <span role="status">{{ shown().indexOf(picture) + 1 }} of {{ shown().length }}</span>
            <button
              type="button"
              class="gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm"
              aria-label="Next picture"
              (click)="move(1)"
            >
              <svg class="gw-icon" lucideIcon="chevron-right"></svg>
            </button>
          </div>
        }
        <div class="gw-picture-viewer__group" role="group" aria-label="Size">
          <button
            type="button"
            class="gw-btn gw-btn--ghost gw-btn--sm"
            [attr.aria-pressed]="!actual()"
            (click)="actual.set(false)"
          >
            Fit
          </button>
          <button
            type="button"
            class="gw-btn gw-btn--ghost gw-btn--sm"
            [attr.aria-pressed]="actual()"
            (click)="actual.set(true)"
          >
            100%
          </button>
        </div>
        <button
          type="button"
          class="gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm"
          aria-label="Close"
          autofocus
          (click)="dialog().close()"
        >
          <svg class="gw-icon" lucideIcon="x"></svg>
        </button>
      </header>
      <div
        class="gw-picture-viewer__stage"
        role="region"
        aria-label="Picture"
        [attr.tabindex]="actual() ? 0 : null"
      >
        <div class="gw-picture-viewer__canvas" [class.gw-picture-viewer__canvas--actual]="actual()">
          @if (picture.file.src(); as src) {
            <img [src]="src" [alt]="picture.name" [style.zoom]="actual() ? 1 / ratio() : null" />
          } @else if (picture.file.src() === null) {
            <p>This picture can’t be shown.</p>
          }
        </div>
      </div>
    </dialog>`,
})
export class PictureViewer {
  readonly pictures = input.required<readonly Picture[]>();
  readonly start = input(0);
  readonly closed = output<void>();

  protected readonly dialog = viewChild.required(GwDialog);
  protected readonly current = linkedSignal(() => this.pictures()[this.start()]);
  /** The others can be missing by now. */
  protected readonly shown = computed(() =>
    this.pictures().filter((p) => p === this.current() || p.file.src() !== null),
  );
  /** A pixel of the picture is a pixel of the screen. */
  protected readonly actual = signal(false);
  protected readonly ratio = signal(window.devicePixelRatio || 1);

  constructor() {
    afterNextRender(() => this.dialog().open());
    effect(() => void this.current().file.load());
    // A window that moves to another screen gets a new size as well.
    const resized = () => this.ratio.set(window.devicePixelRatio || 1);
    window.addEventListener('resize', resized);
    inject(DestroyRef).onDestroy(() => window.removeEventListener('resize', resized));
  }

  protected move(step: number) {
    const list = this.shown();
    this.actual.set(false);
    this.current.set(list[(list.indexOf(this.current()) + step + list.length) % list.length]);
  }
  protected key(e: KeyboardEvent) {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step || this.shown().length < 2 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey)
      return;
    e.preventDefault();
    e.stopPropagation();
    this.move(step);
  }
  /** A click beside the picture leaves the viewer. */
  protected press({ target }: Event) {
    const free = '.gw-picture-viewer, .gw-picture-viewer__stage, .gw-picture-viewer__canvas';
    if ((target as Element).matches(free)) this.dialog().close();
  }
}
