import { Directive, ElementRef, afterNextRender, inject, signal } from '@angular/core';

/** The width that the sidebar begins with, and how far its edge goes. */
const [BASE, LEAST, MOST, STEP] = [288, 240, 400, 16];
const KEPT = 'gw-sidebar-width';

/** The edge between the sidebar and the page. More room shows more of the names of the tasks. */
@Directive({
  selector: '[gwSidebarResize]',
  host: {
    class: 'studio-sidebar-resize',
    role: 'separator',
    tabindex: '0',
    'aria-orientation': 'vertical',
    'aria-controls': 'gw-sidebar',
    'aria-label': 'Resize sidebar',
    'aria-valuemin': '240',
    'aria-valuemax': '400',
    '[attr.aria-valuenow]': 'width()',
    title: 'Drag to resize · Double-click to reset',
    '(pointerdown)': 'start($event)',
    '(pointermove)': 'move($event)',
    '(lostpointercapture)': 'moving = false',
    '(keydown)': 'key($event)',
    '(dblclick)': 'widen(288)',
  },
})
export class SidebarResize {
  protected readonly width = signal(BASE);
  protected moving = false;
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  constructor() {
    afterNextRender(() => {
      const kept = Number(localStorage.getItem(KEPT));
      if (kept && kept !== BASE) this.widen(kept);
    });
  }
  protected start(e: PointerEvent) {
    if (e.button !== 0) return;
    this.element.setPointerCapture(e.pointerId);
    this.moving = true;
  }
  protected move(e: PointerEvent) {
    const bar = this.moving && this.element.closest('.gw-sidebar')?.getBoundingClientRect();
    if (bar) this.widen(e.clientX - bar.left);
  }
  protected key(e: KeyboardEvent) {
    const now = this.width();
    const next: Record<string, number> = {
      ArrowLeft: now - STEP,
      ArrowRight: now + STEP,
      Home: LEAST,
      End: MOST,
      Enter: BASE,
    };
    if (!Object.hasOwn(next, e.key)) return;
    e.preventDefault();
    this.widen(next[e.key]);
  }
  /** The width stays as the person left it, also after a restart. */
  protected widen(width: number) {
    this.width.set(Math.max(LEAST, Math.min(MOST, Math.round(width))));
    this.element.closest<HTMLElement>('.gw-shell')?.style.setProperty('--studio-sidebar', this.width() + 'px');
    localStorage.setItem(KEPT, String(this.width()));
  }
}
