import { DestroyRef, Directive, ElementRef, afterNextRender, inject, input, signal } from '@angular/core';
import { safeStorage } from '../../kit/storage';

const KEY_STEP = 32;
const PANE_SELECTORS = '.gw-split__list, .gw-split__detail, .work-inspector, .work-list-resize, .work-inspector-resize';

interface Widths {
  min: number;
  max: number;
  current: number;
}

/** The shared stylesheet sets both pane limits and the responsive default. Only an explicit size is saved. */
@Directive({
  selector: '[gwTaskWorkspaceResize]',
  host: {
    role: 'separator',
    tabindex: '0',
    'aria-orientation': 'vertical',
    'aria-keyshortcuts': 'ArrowLeft ArrowRight Home End Enter',
    title: 'Drag or use the arrow keys to resize. Double-click or press Enter to reset.',
    '[attr.aria-valuemin]': 'widths()?.min',
    '[attr.aria-valuemax]': 'widths()?.max',
    '[attr.aria-valuenow]': 'widths()?.current',
    '[attr.aria-valuetext]': "widths() ? widths()!.current + ' pixels' : null",
    '(pointerdown)': 'start($event)',
    '(pointermove)': 'move($event)',
    '(pointerup)': 'finish($event, true)',
    '(pointercancel)': 'finish($event, false)',
    '(lostpointercapture)': 'finish($event, false)',
    '(keydown)': 'key($event)',
    '(dblclick)': 'reset()',
  },
})
export class TaskWorkspaceResize {
  readonly pane = input.required<'list' | 'inspector'>({ alias: 'gwTaskWorkspaceResize' });
  protected readonly widths = signal<Widths | null>(null);
  private readonly handle = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private grid: HTMLElement | null = null;
  private preferred: number | null = null;
  private drag: { id: number; x: number; width: number; next: number | null } | null = null;
  private get property(): string { return `--work-${this.pane()}-width`; }
  private get storageKey(): string { return `gw-task-${this.pane()}-width`; }
  private get direction(): number { return this.pane() === 'list' ? 1 : -1; }

  constructor() {
    const destroy = inject(DestroyRef);
    afterNextRender(() => {
      const grid = this.handle.closest<HTMLElement>('.gw-split--workspace');
      if (!grid) return;
      this.grid = grid;
      const stored = Number(safeStorage.get(this.storageKey));
      this.preferred = Number.isSafeInteger(stored) && stored > 0 ? stored : null;
      this.apply(this.preferred);
      const observer = new ResizeObserver(() => this.measure());
      const observePanes = () => {
        observer.disconnect();
        observer.observe(grid);
        for (const element of grid.querySelectorAll(PANE_SELECTORS)) observer.observe(element);
        this.measure();
      };
      // Choosing the first issue replaces the empty chat with the task page and its inspector.
      const contents = new MutationObserver(observePanes);
      contents.observe(grid, { childList: true });
      observePanes();
      destroy.onDestroy(() => {
        contents.disconnect();
        observer.disconnect();
        this.endDrag(false);
        grid.style.removeProperty(this.property);
      });
    });
  }

  private measure(): void {
    const grid = this.grid;
    if (!grid) return;
    const gutter = this.handle.getBoundingClientRect().width;
    if (!gutter) {
      this.widths.set(null);
      this.endDrag(false);
      return;
    }
    const list = grid.querySelector<HTMLElement>('.gw-split__list');
    const chat = grid.querySelector<HTMLElement>('.gw-split__detail');
    const inspector = grid.querySelector<HTMLElement>('.work-inspector');
    const listHandle = this.pane() === 'list';
    const own = listHandle ? list : inspector;
    const center = chat?.getBoundingClientRect().width ? chat : inspector;
    if (!own || !center) return;
    const otherGutter = grid.querySelector(listHandle ? '.work-inspector-resize' : '.work-list-resize')?.getBoundingClientRect().width ?? 0;
    const opposite = listHandle ? inspector : list;
    const reserved = otherGutter ? opposite?.getBoundingClientRect().width ?? 0 : 0;
    const min = Math.ceil(parseFloat(getComputedStyle(own).minInlineSize));
    const centerMin = parseFloat(getComputedStyle(center).minInlineSize);
    const available = grid.getBoundingClientRect().width - gutter - otherGutter - reserved - centerMin;
    if (!Number.isFinite(min) || !Number.isFinite(available)) return;
    this.widths.set({ min, max: Math.max(min, Math.round(available)), current: Math.round(own.getBoundingClientRect().width) });
  }

  protected start(event: PointerEvent): void {
    this.measure();
    const widths = this.widths();
    if (!widths || this.grid?.hasAttribute('data-inspector-resizing') || event.button !== 0 || !event.isPrimary) return;
    this.handle.setPointerCapture(event.pointerId);
    this.handle.focus({ preventScroll: true });
    this.drag = { id: event.pointerId, x: event.clientX, width: widths.current, next: null };
    this.grid?.setAttribute('data-inspector-resizing', this.pane());
    event.preventDefault();
  }

  protected move(event: PointerEvent): void {
    const drag = this.drag;
    const widths = this.widths();
    if (!drag || drag.id !== event.pointerId || !widths || (drag.next === null && event.clientX === drag.x)) return;
    drag.next = Math.max(widths.min, Math.min(widths.max, Math.round(drag.width + this.direction * (event.clientX - drag.x))));
    this.apply(drag.next);
  }

  protected finish(event: PointerEvent, save: boolean): void {
    if (this.drag?.id !== event.pointerId) return;
    if (save) this.move(event);
    this.endDrag(save);
  }

  private endDrag(save: boolean): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    this.grid?.removeAttribute('data-inspector-resizing');
    if (this.handle.hasPointerCapture(drag.id)) this.handle.releasePointerCapture(drag.id);
    if (save && drag.next !== null && drag.next !== drag.width) this.save(drag.next);
    else this.apply(this.preferred);
  }

  protected key(event: KeyboardEvent): void {
    this.measure();
    const size = this.widths();
    if (!size || this.grid?.hasAttribute('data-inspector-resizing') || event.altKey || event.ctrlKey || event.metaKey) return;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight': {
        const delta = event.key === 'ArrowRight' ? KEY_STEP : -KEY_STEP;
        this.save(Math.max(size.min, Math.min(size.max, size.current + this.direction * delta)));
        break;
      }
      case 'Home': this.save(size.min); break;
      case 'End': this.save(size.max); break;
      case 'Enter': this.reset(); break;
      default: return;
    }
    event.preventDefault();
  }

  protected reset(): void {
    if (this.widths() && !this.grid?.hasAttribute('data-inspector-resizing')) this.save(null);
  }

  private save(width: number | null): void {
    this.preferred = width;
    this.apply(width);
    safeStorage.set(this.storageKey, width === null ? '' : String(width));
    this.measure();
  }

  private apply(width: number | null): void {
    if (width === null) this.grid?.style.removeProperty(this.property);
    else this.grid?.style.setProperty(this.property, width + 'px');
  }
}
