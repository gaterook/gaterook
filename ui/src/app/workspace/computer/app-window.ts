import {
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { PaneResize } from '../browser/pane-resize';
import { PreviewCard } from '../preview/preview-card';
import { Computer, pointerPlace } from './computer';

/** The live picture of the window, with the pointer of the agent. The desktop sends pictures while this is on screen. */
@Component({
  selector: 'gw-app-picture',
  imports: [GwIcon],
  host: { class: 'studio-app-picture', '(document:visibilitychange)': 'ask()' },
  template: `@if (picture(); as p) {
      <img
        [src]="p.src"
        [attr.width]="p.place.width"
        [attr.height]="p.place.height"
        [alt]="'Window of ' + name() + ' now'"
        decoding="sync"
        draggable="false"
        (load)="grow(p.place.width, p.place.height)"
      />
      @if (pointer(); as at) {
        <span
          class="studio-app-pointer"
          [attr.data-start]="at.start ? '' : null"
          [attr.data-above]="at.above ? '' : null"
          [style.inset-inline-start.%]="at.left"
          [style.inset-block-start.%]="at.top"
          ><svg class="gw-icon" lucideIcon="mouse-pointer-2"></svg
          ><span>{{ at.words }}</span></span
        >
      }
    } @else {
      <span class="gw-skeleton" aria-hidden="true"></span>
      <span class="gw-sr-only" role="status">The picture of {{ name() }} appears in a moment.</span>
    }`,
})
export class AppPicture {
  readonly runId = input.required<string>();
  readonly name = input.required<string>();
  /** The picture has its size, so the conversation can have grown. */
  readonly shown = output<void>();
  private readonly computer = inject(Computer);
  protected readonly picture = this.computer.picture;
  protected readonly pointer = computed(() => pointerPlace(this.computer.pointer(), this.picture()?.place));
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly viewer = Symbol();
  private side = 0;
  private size = '';

  constructor() {
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => this.ask());
    afterNextRender(() => {
      observer?.observe(this.element.parentElement ?? this.element);
      this.ask();
      this.shown.emit();
    });
    effect(() => {
      this.runId();
      untracked(() => {
        this.side = 0;
        this.ask();
      });
    });
    inject(DestroyRef).onDestroy(() => {
      observer?.disconnect();
      this.computer.leave(this.viewer, this.runId());
    });
  }

  /** Most pictures have the size of the one before. */
  protected grow(width: number, height: number) {
    const size = width + 'x' + height;
    if (size === this.size) return;
    this.size = size;
    this.shown.emit();
  }

  /** Asks for as many pixels as the place has, in steps, so that a moving edge does not ask every time. */
  protected ask() {
    const width = document.hidden ? 0 : (this.element.parentElement?.clientWidth ?? 0) * (window.devicePixelRatio || 1);
    const side = width ? Math.min(1600, Math.max(320, Math.ceil(width / 160) * 160)) : 0;
    if (side === this.side) return;
    this.side = side;
    if (side) this.computer.watch(this.viewer, this.runId(), side, 4);
    else this.computer.leave(this.viewer, this.runId());
  }
}

/** How large the card gets the window. It shows it at 128 pixels, and a tall window needs more for the same width. */
const CARD = 480;

/** The window that the agent uses, live in the conversation for as long as its card is in sight. */
@Component({
  selector: 'gw-app-window',
  imports: [GwIcon, PreviewCard],
  templateUrl: './app-window.html',
  host: { '[style.display]': '"contents"', '(window:focus)': 'read()' },
})
export class AppWindow {
  readonly runId = input.required<string>();
  /** The person wants it beside the conversation. */
  readonly beside = output<void>();
  /** A card is about to appear where there was none. */
  readonly ready = output<void>();
  protected readonly computer = inject(Computer);
  protected readonly app = computed(() => (this.computer.beside(this.runId()) ? null : this.computer.card(this.runId())));
  private readonly shown = computed(() => !!this.app());
  private readonly preview = viewChild(PreviewCard);
  private readonly live = computed(() => !!this.preview()?.seen() && this.app()?.closed === false);
  private readonly viewer = Symbol();

  constructor() {
    effect(() => {
      this.runId();
      untracked(() => this.read());
    });
    effect(() => {
      if (this.shown()) untracked(() => this.ready.emit());
    });
    effect((after) => {
      const run = this.runId();
      if (!this.live()) return;
      this.computer.watch(this.viewer, run, CARD, 2);
      after(() => this.computer.leave(this.viewer, run));
    });
    inject(DestroyRef).onDestroy(() => this.computer.forget(this.runId()));
  }
  protected read() {
    void this.computer.follow(this.runId());
  }
}

/** The same window beside the conversation, where it has more room. */
@Component({
  selector: 'gw-app-pane',
  imports: [AppPicture, GwIcon, PaneResize],
  templateUrl: './app-pane.html',
  host: { '[style.display]': '"contents"', '(keydown.escape)': '$event.stopPropagation(); dismiss.emit()' },
})
export class AppPane {
  readonly runId = input.required<string>();
  /** The name of the AI app that uses the window. */
  readonly agent = input.required<string>();
  readonly dismiss = output<void>();
  protected readonly computer = inject(Computer);
  protected readonly app = computed(() => this.computer.app(this.runId()));
}
