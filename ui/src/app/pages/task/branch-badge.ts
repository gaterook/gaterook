import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { GwCopy } from '../../kit/copy';
import { GwIcon } from '../../kit/icons';

@Component({
  selector: 'gw-branch-badge',
  imports: [GwCopy, GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-tooltip' },
  template: `
    <button type="button" class="gw-badge gw-badge--outline gw-mono" [gwCopy]="branch()"
      [attr.aria-label]="'Copy branch ' + branch()">
      <svg lucideIcon="git-branch" class="gw-icon gw-badge__icon"></svg>{{ branch() }}
    </button>
    <span class="gw-tooltip__bubble" role="tooltip">Branch copied</span>
  `,
  styles: [`
    :host, button { max-width: 100%; }
    button { cursor: pointer; white-space: normal; overflow-wrap: anywhere; }
    button:not([data-copied]) + [role=tooltip] { display: none; }
    :host(:not([data-dismissed])) button[data-copied] + [role=tooltip] {
      opacity: 1; visibility: visible; transition-delay: 0s;
    }
  `],
})
export class GwBranchBadge {
  readonly branch = input.required<string>();
}
