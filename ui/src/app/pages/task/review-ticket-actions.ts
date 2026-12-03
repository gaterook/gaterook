import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { HandOffMove, Issue } from '../../core/api/development.api';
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
            [reviewMove]="reviewMove()"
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
  /** Undefined for trackers without a review workflow. */
  readonly reviewStatus = input<string | null>();
  readonly moves = input<readonly HandOffMove[]>([]);
  readonly statusChanged = output<Promise<Issue | null>>();

  protected readonly reviewMove = computed(() => {
    const issue = this.issue();
    const target = this.reviewStatus();
    if (!issue || target === undefined || issue.statusCategory === 'done') return undefined;
    const moves = this.moves();
    const review = (target ?? moves.find(move => move.preferred && move.status)?.status ?? 'In Review').toLowerCase();
    if (issue.status.toLowerCase() === review) return undefined;
    const matches = moves.filter(move => move.status?.toLowerCase() === review);
    return matches.length === 1 ? matches[0] : null;
  });
}
