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
  readonly body: string;
  readonly tone: 'success' | 'warning';
  /** Leads to what the toast is about. */
  readonly link?: ToastLink;
}
export interface ToastLink {
  readonly href: string;
  readonly label: string;
}
/** A fourth toast takes the place of the oldest. */
const MOST = 3;
const SHOWN_MS = 15_000;

/**
 * Short confirmations of what the person has just changed, and news about work on another page. A
 * problem needs a place that stays.
 */
@Injectable({ providedIn: 'root' })
export class Toasts {
  private readonly list = signal<readonly Toast[]>([]);
  readonly all = this.list.asReadonly();
  private last = 0;

  report(title: string, body = '', tone: Toast['tone'] = 'success', link?: ToastLink) {
    this.list.update((all) => [...all.slice(1 - MOST), { id: ++this.last, title, body, tone, link }]);
  }
  dismiss(id: number) {
    this.list.update((all) => all.filter((toast) => toast.id !== id));
  }
}

/** Takes a toast away after a while. Its time stands still under the pointer and the focus. */
@Directive({
  selector: '[gwToast]',
  host: {
    class: 'gw-toast',
    '[hidden]': 'waits()',
    '(mouseenter)': 'pause()',
    '(focusin)': 'pause()',
    '(mouseleave)': 'resume()',
    '(focusout)': 'resume()',
  },
})
export class GwToast {
  /** The id of the toast. */
  readonly gwToast = input.required<number>();
  /** Behind a window that opened later. */
  readonly waits = input(false);
  private readonly toasts = inject(Toasts);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private left = SHOWN_MS;
  private since = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor() {
    afterNextRender(() => this.resume());
    effect(() => {
      if (this.waits()) this.resume();
    });
    inject(DestroyRef).onDestroy(() => clearTimeout(this.timer));
  }
  protected pause() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.left -= Date.now() - this.since;
  }
  protected resume() {
    if (this.timer || (!this.waits() && this.host.matches(':hover, :focus-within'))) return;
    this.since = Date.now();
    this.timer = setTimeout(() => this.toasts.dismiss(this.gwToast()), this.left);
  }
}

/**
 * The toasts of the window. They move into an open dialog, because everything around it is out of reach. There they
 * must not cover a new decision: what came before the dialog waits until it closes, and its time goes on.
 */
@Component({
  selector: 'section[gwToasts]',
  imports: [GwIcon, GwToast],
  template: `
    @for (toast of toasts.all(); track toast.id) {
      <div [gwToast]="toast.id" [waits]="toast.id <= before()" [class]="'gw-toast--' + toast.tone">
        <svg
          class="gw-icon gw-toast__icon"
          [lucideIcon]="toast.tone === 'success' ? 'circle-check' : 'triangle-alert'"
        ></svg>
        <div class="gw-toast__content">
          <p class="gw-toast__title">{{ toast.title }}</p>
          @if (toast.body) {
            <p class="gw-toast__body">{{ toast.body }}</p>
          }
          @if (toast.link; as link) {
            <div class="gw-toast__actions">
              <a class="gw-btn gw-btn--sm" [href]="link.href" (click)="toasts.dismiss(toast.id)">{{ link.label }}</a>
            </div>
          }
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

  /** The last toast before the dialog in front opened. */
  protected readonly before = signal(0);
  private readonly openings = new WeakMap<Element, number>();

  constructor() {
    effect(() => {
      if (this.toasts.all().length) this.place();
    });
    const toggle = ({ type, target, newState }: ToggleEvent) => {
      const latest = this.toasts.all().at(-1);
      if (newState !== 'open' || !(target instanceof HTMLDialogElement)) return;
      if (type === 'beforetoggle') this.openings.set(target, latest?.id ?? 0);
      else if (latest) this.place();
    };
    for (const type of ['beforetoggle', 'toggle'] as const)
      this.doc.addEventListener(type, toggle, true);
    inject(DestroyRef).onDestroy(() => {
      for (const type of ['beforetoggle', 'toggle'] as const)
        this.doc.removeEventListener(type, toggle, true);
      this.host.remove();
    });
  }
  private place() {
    const top = topLayer(this.doc);
    this.before.set(this.openings.get(top) ?? 0);
    if (this.host.parentElement === top) return;
    top.append(this.host);
    top.addEventListener('close', () => this.place(), { once: true });
  }
}
