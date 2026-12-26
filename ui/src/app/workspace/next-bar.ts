import { Component, input, output } from '@angular/core';
import { GwIcon } from '../kit/icons';
import type { NextOffer } from './model';

/**
 * Where the work stands and the one way on, on top of the message box. The buttons go into the `next` slot, the facts
 * inside. What the agent offers stands below as messages that one press sends.
 */
@Component({
  selector: 'section[gwNextBar]',
  imports: [GwIcon],
  template: `<div class="studio-next-row">
      @if (icon()) {
        <svg class="gw-icon" [class]="'gw-fg-' + tone()" [lucideIcon]="icon()"></svg>
      } @else {
        <span class="gw-spinner gw-spinner--sm gw-fg-info" aria-hidden="true"></span>
      }
      <div class="studio-next-text">
        <p class="gw-text-h3" role="status">{{ heading() }}</p>
        <div class="gw-text-small gw-fg-secondary"><ng-content /></div>
      </div>
      <div class="gw-toolbar studio-next-actions"><ng-content select="[next]" /></div>
    </div>
    <ng-content select="[below]" />
    @if (offers()?.length) {
      <div class="gw-toolbar studio-offers" role="group" aria-label="What the agent offers">
        <span class="gw-text-caption gw-fg-muted">{{ agent() }} left open</span>
        @for (offer of offers(); track offer.label) {
          <button
            type="button"
            class="gw-btn gw-btn--sm studio-offer"
            [title]="offer.detail || offer.label"
            (click)="chosen.emit(offer.label)"
          >
            <span class="gw-truncate">{{ offer.label }}</span>
          </button>
        }
      </div>
    }`,
  host: { class: 'gw-card studio-next', role: 'group', 'aria-label': 'Next step' },
})
export class NextBar {
  /** Without an icon a spinner shows that something is at work. */
  readonly icon = input('');
  readonly tone = input('muted');
  readonly heading = input.required<string>();
  readonly agent = input('');
  readonly offers = input<readonly NextOffer[] | null>();
  readonly chosen = output<string>();
}
