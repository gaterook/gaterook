import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { Issue } from '../../core/api/development.api';
import { GwCopy } from '../../kit/copy';
import { GwIssueStatus } from '../tasks/issue-status';

@Component({
  selector: 'gw-review-ticket-actions',
  imports: [GwCopy, GwIssueStatus],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="gw-stack gw-stack--sm" aria-labelledby="tk-ticket-actions-t">
      <h3 class="gw-text-h3" id="tk-ticket-actions-t">Ticket actions</h3>
      <div class="gw-card__actions">
        @if (issue(); as ticket) {
          <gw-issue-status [issue]="ticket" menuId="tk-review-ticket-status"
            (changed)="statusChanged.emit($event)" />
        }
        <button type="button" class="gw-btn gw-btn--sm" [gwCopy]="ticketKey()">
          <span class="gw-btn__copy">Copy ticket key</span><span class="gw-btn__copied">Ticket key copied</span>
        </button>
        @if (summary(); as text) {
          <button type="button" class="gw-btn gw-btn--sm" [gwCopy]="text">
            <span class="gw-btn__copy">Copy review summary</span><span class="gw-btn__copied">Summary copied</span>
          </button>
        }
      </div>
    </section>
  `,
})
export class GwReviewTicketActions {
  readonly ticketKey = input.required<string>();
  readonly summary = input.required<string>();
  readonly issue = input.required<Issue | null>();
  readonly statusChanged = output<Promise<Issue | null>>();
}
