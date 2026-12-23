import { DatePipe } from '@angular/common';
import { Component, booleanAttribute, inject, input } from '@angular/core';
import { TicketsStore, accountName, limitText, sharesLimit, type Binding } from './tickets-store';

/** Why a person can meet a limit without having done much. */
export const SHARED =
  'Everybody who signs in with Atlassian shares this limit. An API token has no hourly limit.';

/** Says why the lists are not complete or not up to date, and offers what helps. */
@Component({
  selector: 'gw-source-notes',
  imports: [DatePipe],
  template: `@for (source of store.warnings(); track source.binding.id) {
    <div class="gw-toolbar" role="status">
      <span class="gw-text-small"
        >{{ place(source.binding) }} · {{ text(source) }}
        @if (source.checked) {
          Last sync {{ source.checked | date: 'short' }}
        }
      </span>
      @if (source.refused) {
        @if (!short()) {
          <a class="gw-btn gw-btn--sm" href="#settings">Replace token</a>
        }
      } @else if (!source.binding.limited) {
        <button
          type="button"
          class="gw-btn gw-btn--sm"
          [disabled]="store.busy()"
          (click)="store.retry(source.binding.id)"
        >
          Retry
        </button>
      } @else if (sharesLimit(source.binding) && !short()) {
        <a class="gw-btn gw-btn--sm" href="#settings">Use an API token</a>
      }
    </div>
  }`,
  host: { '[style.display]': '"contents"' },
})
export class SourceNotes {
  /** In a window, where a link to the settings would lead away from it. */
  readonly short = input(false, { transform: booleanAttribute });
  protected readonly store = inject(TicketsStore);
  protected readonly sharesLimit = sharesLimit;

  /** Two accounts can be at the same address, as all of GitHub is. */
  protected place(binding: Binding) {
    const { id, host } = binding;
    const shared = this.store.bindings().some((b) => b.host === host && b.id !== id);
    return shared ? host + ' · ' + accountName(binding) : host;
  }
  protected text({ binding, error }: { binding: Binding; error?: string }) {
    if (!binding.limited) return error || 'Some results are missing.';
    const shared = sharesLimit(binding) ? ' ' + SHARED : '';
    return limitText(binding) + ' The list then updates by itself.' + shared;
  }
}
