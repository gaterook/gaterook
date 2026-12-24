import { Directive, ElementRef, Injectable, afterNextRender, inject, input, output, signal } from '@angular/core';

/** The size of the pane and of its page stay as the person left them. */
@Injectable({ providedIn: 'root' })
export class PaneLayout {
  readonly split = signal(53);
  readonly phones = signal<ReadonlySet<string>>(new Set());
}

/** The edge between the conversation and what lies beside it. */
@Directive({
  selector: '[gwPaneResize]',
  host: {
    class: 'studio-web-resize',
    role: 'separator',
    tabindex: '0',
    'aria-orientation': 'vertical',
    'aria-controls': 'web-pane',
    '[attr.aria-label]': 'label()',
    'aria-valuemin': '35',
    'aria-valuemax': '65',
    '[attr.aria-valuenow]': 'split()',
    title: 'Drag to resize · Double-click to reset',
    '(pointerdown)': 'start($event)',
    '(pointermove)': 'move($event)',
    '(lostpointercapture)': 'stop()',
    '(keydown)': 'key($event)',
    '(dblclick)': 'resize(53)',
  },
})
export class PaneResize {
  readonly label = input.required<string>();
  readonly began = output<void>();
  readonly ended = output<void>();
  readonly split = inject(PaneLayout).split;
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private moving = false;

  constructor() {
    afterNextRender(() => this.resize(this.split()));
  }
  /** The conversation and the pane share this element. */
  private get session() {
    return this.element.closest<HTMLElement>('#web-pane')?.parentElement;
  }
  start(e: PointerEvent) {
    if (e.button !== 0) return;
    this.element.setPointerCapture(e.pointerId);
    this.moving = true;
    this.began.emit();
  }
  move(e: PointerEvent) {
    const bounds = this.moving && this.session?.getBoundingClientRect();
    if (bounds) this.resize(Math.round((100 * (bounds.right - e.clientX)) / bounds.width));
  }
  stop() {
    this.moving = false;
    this.ended.emit();
  }
  key(e: KeyboardEvent) {
    const next: Record<string, number> = {
      ArrowLeft: this.split() + 2,
      ArrowRight: this.split() - 2,
      Home: 35,
      End: 65,
      Enter: 53,
    };
    if (!Object.hasOwn(next, e.key)) return;
    e.preventDefault();
    this.resize(next[e.key]);
  }
  resize(value: number) {
    this.split.set(Math.max(35, Math.min(65, value)));
    this.session?.style.setProperty('--web-width', this.split() + '%');
  }
}
