import { Component, booleanAttribute, computed, input } from '@angular/core';
import { levelOf } from './usage';

/** How much of a context window or of a plan is left. */
@Component({
  selector: 'span[gwQuota]',
  template: `@if (left() === undefined) {
      @if (compact()) {
        <span class="gw-fg-muted" title="Not reported">—</span>
      } @else {
        <span class="gw-text-small gw-fg-muted">{{ gwQuota() }} · Not reported</span>
      }
    } @else {
      <span
        class="gw-meter"
        role="meter"
        aria-valuemin="0"
        aria-valuemax="100"
        [attr.aria-label]="gwQuota() + ' remaining'"
        [attr.aria-valuenow]="left()"
        [attr.data-level]="level()"
        [style.--gw-meter]="left()! / 100"
        ><span class="gw-meter__label">{{ gwQuota() }}</span
        ><span class="gw-meter__value">{{ left() }}%{{ compact() ? '' : ' left' }}</span
        ><span class="gw-meter__track"><span class="gw-meter__fill"></span></span></span
      ><span class="gw-text-caption gw-fg-muted">{{ note() }}</span>
    }`,
  host: { class: 'studio-quota' },
})
export class Quota {
  /** What the bar measures. */
  readonly gwQuota = input.required<string>();
  /** The percentage that is left. */
  readonly left = input<number>();
  readonly note = input('');
  /** A cell of a table has its label above. */
  readonly compact = input(false, { transform: booleanAttribute });
  protected readonly level = computed(() => levelOf(this.left() ?? 100));
}
