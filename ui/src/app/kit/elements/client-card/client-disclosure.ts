import { ChangeDetectionStrategy, Component, computed, input, model } from '@angular/core';
import { GwToggle } from '../../disclosure';
import { GwIcon } from '../../icons';
import { GwClientMark } from '../shared/client-mark';

/**
 * The compact header shared by AI app cards; the entire row toggles the existing details. The caption says what the
 * app has ("2 accounts · 1 endpoint"); a status is there only when something needs a look (kit: a calm row).
 */
@Component({
  selector: 'header[gwClientDisclosure]',
  imports: [GwToggle, GwIcon, GwClientMark],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h3 class="gw-card__title" [id]="headingId()" tabindex="-1">
      <button class="gw-client-card__row" type="button" gwToggle [(expanded)]="expanded"
        [attr.aria-controls]="panelId()" [attr.aria-labelledby]="headingId() + '-name'" [attr.aria-describedby]="describedBy()">
        <span [gwClientMark]="client()" [letter]="name().slice(0, 1).toUpperCase()"></span>
        <span class="gw-client-card__main"><span class="gw-text-ui gw-wrap-anywhere" [id]="headingId() + '-name'">{{ name() }}</span>@if (caption(); as text) {<span class="gw-text-caption gw-fg-muted" [id]="headingId() + '-caption'">{{ text }}</span>}</span>
        @if (status(); as text) {
          <span class="gw-status gw-status--{{ tone() }} gw-client-card__status" [id]="headingId() + '-status'">
            <span class="gw-status__dot" aria-hidden="true"></span><span class="gw-status__label">{{ text }}</span>
          </span>
        }
        <svg lucideIcon="chevron-down" class="gw-icon gw-icon--sm gw-btn__chevron"></svg>
      </button>
    </h3>
  `,
})
export class GwClientDisclosure {
  readonly client = input.required<string>();
  readonly name = input.required<string>();
  readonly caption = input<string | null>(null);
  readonly tone = input<string | null>(null);
  readonly status = input<string | null>(null);
  readonly headingId = input.required<string>();
  readonly panelId = input.required<string>();
  readonly expanded = model(false);
  protected readonly describedBy = computed(
    () => [this.caption() ? `${this.headingId()}-caption` : null, this.status() ? `${this.headingId()}-status` : null].filter(Boolean).join(' ') || null,
  );
}
