import { Component, computed, inject, input } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { keepsFocus } from '../parts';
import { AssistStore } from './assist-store';
import { Saving } from './saving';

/** Where a task without a run stands for Autopilot, above its message box, and who does it. */
@Component({
  selector: 'gw-queue-bar',
  imports: [GwIcon],
  template: `@if (shown(); as shown) {
    <section class="gw-card studio-next" role="group" aria-label="Autopilot">
      <div class="studio-next-row">
        <svg [class]="'gw-icon ' + (shown.kept ? 'gw-fg-muted' : 'gw-fg-brand')" lucideIcon="infinity"></svg>
        <div class="studio-next-text">
          <p class="gw-text-h3" role="status">{{ shown.title }}</p>
          @if (shown.text) {
            <p class="gw-text-small gw-fg-secondary">{{ shown.text }}</p>
          }
          @if (saving.error()) {
            <p class="gw-field__error" role="alert">{{ saving.error() }}</p>
          }
        </div>
        <div class="gw-toolbar studio-next-actions">
          @for (action of shown.actions; track action.place) {
            <button
              type="button"
              class="gw-btn gw-btn--sm"
              [attr.aria-disabled]="saving.busy() || null"
              (click)="place(action.place)"
            >
              {{ action.label }}
            </button>
          }
        </div>
      </div>
    </section>
  }`,
  host: { '[style.display]': "shown() ? 'block' : 'none'" },
})
export class QueueBar {
  readonly ticket = input.required<string>();
  private readonly store = inject(AssistStore);
  protected readonly saving = new Saving();

  protected readonly shown = computed(() => {
    const view = this.store.view();
    const ticket = view?.queue.find(({ id }) => id === this.ticket());
    if (!view || !ticket || !this.store.takes()) return undefined;
    if (ticket.kept)
      return {
        kept: true,
        title: 'Autopilot leaves this to you',
        text: '',
        actions: [{ place: 'let', label: 'Let Autopilot take it' }],
      } as const;
    const at = this.store.turnOf(ticket.id);
    return {
      kept: false,
      title: at ? `Autopilot takes this after ${at} ${at === 1 ? 'other' : 'others'}` : 'Autopilot takes this next',
      text: ticket.why || view.held || '',
      actions: [
        ...(at ? [{ place: 'first', label: 'Take it first' } as const] : []),
        { place: 'keep', label: 'Keep it for me' } as const,
      ],
    };
  });
  constructor() {
    keepsFocus(this.shown, '.gw-btn');
  }
  protected place(place: 'first' | 'keep' | 'let') {
    void this.saving.run(() => this.store.place(this.ticket(), place));
  }
}
