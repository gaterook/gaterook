import { Component, Injectable, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { TicketsStore, type Issue } from '../tickets/tickets-store';

/** Closing the tickets of merged work. The team sees it at once, so several of them are named before. */
@Injectable({ providedIn: 'root' })
export class Finishing {
  private readonly store = inject(TicketsStore);
  /** What the window asks about. */
  readonly asked = signal<readonly Issue[]>([]);
  /** The button beside a single ticket says all there is to know. */
  finish(issues: readonly Issue[]) {
    if (issues.length > 1) this.asked.set(issues);
    else void this.store.finish(issues);
  }
}

/** Asks before several tickets are closed with one press. One window does it for every page. */
@Component({
  selector: 'gw-finish-window',
  imports: [GwDialog, GwIcon],
  template: `<dialog
    gwDialog
    class="gw-dialog gw-dialog--md"
    id="finish-window"
    aria-labelledby="finish-title"
    aria-describedby="finish-text"
    (closed)="finishing.asked.set([])"
  >
    <header class="gw-dialog__header">
      <h2 class="gw-dialog__title" id="finish-title">Move {{ finishing.asked().length }} tickets to Done?</h2>
      <p class="gw-dialog__description" id="finish-text">Their work is merged, and their tickets are still open.</p>
      <button
        type="button"
        class="gw-btn gw-btn--ghost gw-btn--icon gw-dialog__close"
        aria-label="Close"
        (click)="dialog().close()"
      >
        <svg class="gw-icon" lucideIcon="x"></svg>
      </button>
    </header>
    <div class="gw-dialog__body">
      <div class="studio-form">
        <ul class="studio-bullets gw-text-small">
          @for (issue of finishing.asked(); track issue.id) {
            <li>
              <span class="gw-text-code-sm">{{ issue.key }}</span> {{ issue.title }}
            </li>
          }
        </ul>
      </div>
    </div>
    <footer class="gw-dialog__footer">
      <button type="button" class="gw-btn" autofocus (click)="dialog().close()">Cancel</button
      ><button type="button" class="gw-btn gw-btn--primary" (click)="confirm($event)">Move to Done</button>
    </footer>
  </dialog>`,
})
export class FinishWindow {
  protected readonly finishing = inject(Finishing);
  private readonly store = inject(TicketsStore);
  protected readonly dialog = viewChild.required(GwDialog);

  constructor() {
    effect(() => {
      if (this.finishing.asked().length) untracked(() => this.dialog().openAfterRender());
    });
  }
  protected confirm(event: MouseEvent) {
    // The second click of a double click still belongs to what opened the window.
    if (event.detail > 1) return;
    const issues = this.finishing.asked();
    this.dialog().close();
    void this.store.finish(issues);
  }
}
