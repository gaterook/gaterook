import { DestroyRef, Directive, ElementRef, afterNextRender, computed, inject, input, signal } from '@angular/core';

const sides = {
  /** The list of tasks grows with its right edge. */
  list: { pane: 'task-list', name: '--studio-list', kept: 'gw-list-width', grows: 1, label: 'Resize the list of tasks' },
  /** Details stand on the right, so they grow to the left. */
  details: { pane: 'details', name: '--studio-details', kept: 'gw-details-width', grows: -1, label: 'Resize details' },
} as const;
/** How far an arrow key moves the edge. */
const STEP = 16;

interface Size {
  readonly now: number;
  readonly min: number;
  readonly max: number;
}
const wide = (element?: Element | null) => element?.getBoundingClientRect().width || 0;
const least = (element: Element) => parseFloat(getComputedStyle(element).minInlineSize) || 0;

/**
 * An edge beside the conversation. The part behind it keeps the width that the person gave it, for every task and after
 * a restart. The styles of the kit hold the least width of each part. The conversation keeps its own, so the edge goes
 * only as far as the conversation can give.
 */
@Directive({
  selector: '[gwPaneEdge]',
  host: {
    class: 'studio-edge',
    role: 'separator',
    tabindex: '0',
    'aria-orientation': 'vertical',
    '[attr.data-edge]': 'gwPaneEdge()',
    '[attr.aria-controls]': 'side().pane',
    '[attr.aria-label]': 'side().label',
    '[attr.aria-valuemin]': 'size()?.min',
    '[attr.aria-valuemax]': 'size()?.max',
    '[attr.aria-valuenow]': 'size()?.now',
    '[attr.aria-valuetext]': "size() ? size()!.now + ' pixels' : null",
    title: 'Drag to resize · Double-click to reset',
    '(pointerdown)': 'start($event)',
    '(pointermove)': 'move($event)',
    '(lostpointercapture)': 'stop()',
    '(keydown)': 'key($event)',
    '(dblclick)': 'keep(0)',
  },
})
export class PaneEdge {
  readonly gwPaneEdge = input.required<keyof typeof sides>();
  protected readonly side = computed(() => sides[this.gwPaneEdge()]);
  protected readonly size = signal<Size | undefined>(undefined);
  private readonly edge = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private drag?: Size & { readonly from: number; width: number };

  constructor() {
    const destroy = inject(DestroyRef);
    afterNextRender(() => {
      this.apply(Number(localStorage.getItem(this.side().kept)) || 0);
      this.measure();
      if (typeof ResizeObserver === 'undefined') return;
      // The window, the menu and the edge on the other side change the room as well.
      const observer = new ResizeObserver(() => this.measure());
      for (const part of [this.desk, this.pane]) if (part) observer.observe(part);
      destroy.onDestroy(() => observer.disconnect());
    });
  }
  private get desk() {
    return this.edge.closest<HTMLElement>('.studio-desk');
  }
  private get pane() {
    return document.getElementById(this.side().pane);
  }
  private measure(): Size | undefined {
    const { desk, pane } = this;
    const chat = desk?.querySelector('.studio-chat');
    const now = Math.round(wide(pane));
    if (!pane || !chat || !now) return undefined;
    // In a narrow window Details lie over the conversation.
    const beside = wide(chat) || wide(desk!.querySelector('main'));
    const min = Math.round(least(pane));
    const size = { now, min, max: Math.max(min, now, Math.round(now + beside - least(chat))) };
    this.size.set(size);
    return size;
  }
  /** Without a width of the person the styles choose one that fits the window. */
  private apply(width: number) {
    const style = this.desk?.style;
    if (width) style?.setProperty(this.side().name, width + 'px');
    else style?.removeProperty(this.side().name);
  }
  protected keep(width: number) {
    const { kept } = this.side();
    this.apply(width);
    if (width) localStorage.setItem(kept, String(width));
    else localStorage.removeItem(kept);
    this.measure();
  }

  protected start(e: PointerEvent) {
    const size = e.button === 0 && this.measure();
    if (!size) return;
    e.preventDefault();
    this.edge.focus({ preventScroll: true });
    this.edge.setPointerCapture(e.pointerId);
    this.drag = { ...size, from: e.clientX, width: 0 };
  }
  protected move(e: PointerEvent) {
    const { drag } = this;
    if (!drag) return;
    drag.width = within(drag, drag.now + (e.clientX - drag.from) * this.side().grows);
    this.apply(drag.width);
  }
  protected stop() {
    const { drag } = this;
    this.drag = undefined;
    if (drag?.width) this.keep(drag.width);
  }
  protected key(e: KeyboardEvent) {
    const size = !e.altKey && !e.ctrlKey && !e.metaKey && this.measure();
    if (!size) return;
    const step = STEP * this.side().grows;
    const next: Record<string, number> = {
      ArrowLeft: size.now - step,
      ArrowRight: size.now + step,
      Home: size.min,
      End: size.max,
      Enter: 0,
    };
    if (!Object.hasOwn(next, e.key)) return;
    e.preventDefault();
    this.keep(next[e.key] && within(size, next[e.key]));
  }
}

const within = ({ min, max }: Size, width: number) => Math.round(Math.max(min, Math.min(max, width)));
