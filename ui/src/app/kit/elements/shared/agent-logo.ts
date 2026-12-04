import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { GwIcon } from '../../icons';

const AGENTS_WITH_LOGOS = new Set(['claude-code', 'codex', 'cursor', 'copilot', 'antigravity']);

@Component({
  selector: 'gw-agent-logo',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-icon', 'aria-hidden': 'true' },
  styles: ['img, svg { display: block; width: 100%; height: 100%; }'],
  template: `
    @if (src(); as logo) {
      <img [src]="logo" alt="">
    } @else {
      <svg lucideIcon="bot"></svg>
    }
  `,
})
export class GwAgentLogo {
  readonly agent = input.required<string | null | undefined>();
  protected readonly src = computed(() => {
    const id = this.agent();
    return id && AGENTS_WITH_LOGOS.has(id) ? `agent-logos/${id}.svg` : null;
  });
}
