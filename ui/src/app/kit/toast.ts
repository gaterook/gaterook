import {
  Component,
  DOCUMENT,
  DestroyRef,
  Directive,
  ElementRef,
  Injectable,
  afterNextRender,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { GwIcon } from './icons';
import { topLayer } from './top-layer';

interface Toast {
  readonly id: number;
  readonly title: string;
}
/** A fourth toast takes the place of the oldest. */
const MOST = 3;
const SHOWN_MS = 10_000;

/** Short confirmations of what the person has just changed. A problem needs a place that stays. */
@Injectable({ providedIn: 'root' })
export class Toasts {
  private readonly list = signal<readonly Toast[]>([]);
  readonly all = this.list.asReadonly();
  private last = 0;

  report(title: string) {
    this.list.update((all) => [...all.slice(1 - MOST), { id: ++this.last, title }]);
  }
  dismiss(id: number) {
    this.list.update((all) => all.filter((toast) => toast.id !== id));
  }
}

/** Takes a toast away after a while. Its time stands still under the pointer and the focus. */
@Directive({
  selector: '[gwToast]',
  host: {
    class: 'gw-toast gw-toast--success',
    '(mouseenter)': 'pause()',
    '(focusin)': 'pause()',
    '(mouseleave)': 'resume()',
    '(focusout)': 'resume()',
  },
})
export class GwToast {
  /** The id of the toast. */
  readonly gwToast = input.required<number>();
  private readonly toasts = inject(Toasts);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private left = SHOWN_MS;
  private since = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor() {
    afterNextRender(() => this.resume());
    inject(DestroyRef).onDestroy(() => clearTimeout(this.timer));
  }
  protected pause() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.left -= Date.now() - this.since;
  }
  protected resume() {
    if (this.timer || this.host.matches(':hover, :focus-within')) return;
    this.since = Date.now();
    this.timer = setTimeout(() => this.toasts.dismiss(this.gwToast()), this.left);
  }
}

/** The toasts of the window. They move into an open dialog, because everything around it is out of reach. */
@Component({
  selector: 'section[gwToasts]',
  imports: [GwIcon, GwToast],
  template: `
    @for (toast of toasts.all(); track toast.id) {
      <div [gwToast]="toast.id">
        <svg class="gw-icon gw-toast__icon" lucideIcon="circle-check"></svg>
        <div class="gw-toast__content">
          <p class="gw-toast__title">{{ toast.title }}</p>
        </div>
        <button
          type="button"
          class="gw-btn gw-btn--ghost gw-btn--sm gw-btn--icon gw-toast__close"
          aria-label="Dismiss notification"
          (click)="toasts.dismiss(toast.id)"
        >
          <svg class="gw-icon gw-icon--sm" lucideIcon="x"></svg>
        </button>
      </div>
    }
  `,
  host: {
    class: 'gw-toast-region',
    'aria-label': 'Notifications',
    'aria-live': 'polite',
    'aria-relevant': 'additions',
  },
})
export class GwToasts {
  protected readonly toasts = inject(Toasts);
  private readonly doc = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  constructor() {
    effect(() => {
      if (this.toasts.all().length) this.place();
    });
    inject(DestroyRef).onDestroy(() => this.host.remove());
  }
  private place() {
    const top = topLayer(this.doc);
    if (this.host.parentElement === top) return;
    top.append(this.host);
    top.addEventListener('close', () => this.place(), { once: true });
  }
}
