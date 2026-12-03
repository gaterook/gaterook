import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { Issue } from '../../core/api/development.api';
import { initials } from '../../core/stores/teams.store';
import { GwIcon } from '../../kit/icons';

@Component({
  selector: 'gw-issue-assignee',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-tooltip' },
  template: `
    <span tabindex="0" role="img" [attr.aria-labelledby]="tipId()">
      <span class="gw-avatar" aria-hidden="true">
        @if (portrait(); as photo) {
          <img class="gw-avatar__img" alt="" loading="lazy" [src]="photo" (error)="failed.set(photo)">
        } @else if (name(); as assignee) {
          {{ initials(assignee) }}
        } @else {
          <svg lucideIcon="user-round" class="gw-icon gw-icon--sm"></svg>
        }
      </span>
    </span>
    <span class="gw-tooltip__bubble" role="tooltip" [id]="tipId()">{{ name() || 'Unassigned' }}</span>
  `,
})
export class GwIssueAssignee {
  readonly issue = input.required<Issue>();
  readonly tipId = input.required<string>();
  protected readonly initials = initials;
  protected readonly name = computed(() => this.issue().assignee?.trim());
  protected readonly failed = signal<string | null>(null);
  protected readonly portrait = computed(() => {
    const { assigneeAvatar, connectionId } = this.issue();
    const prefix = '/api/development/connections/' + encodeURIComponent(connectionId) + '/avatars/';
    return this.name() && assigneeAvatar && assigneeAvatar !== this.failed() &&
      assigneeAvatar.startsWith(prefix) && /^[a-f0-9]{64}$/.test(assigneeAvatar.slice(prefix.length))
      ? assigneeAvatar : null;
  });
}
