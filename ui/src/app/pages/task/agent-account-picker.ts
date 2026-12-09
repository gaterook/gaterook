import { ChangeDetectionStrategy, Component, input, output, viewChild } from '@angular/core';
import { GwAgentLogo } from '../../kit/elements/shared/agent-logo';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import type { StartChoice } from './task.data';

export interface AgentAccountPick {
  readonly choice: StartChoice;
  readonly opener: HTMLButtonElement;
}

@Component({
  selector: 'gw-agent-account-picker',
  imports: [GwAgentLogo, GwIcon, GwMenu, GwMenuTrigger],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-menu-host' },
  template: `
    <button #trigger class="gw-btn gw-btn--ghost gw-btn--sm" type="button" aria-haspopup="listbox"
      [gwMenuTrigger]="menu" [attr.aria-disabled]="disabled() ? 'true' : null">
      <gw-agent-logo [agent]="agent()" /><span class="gw-sr-only">Agent and account: </span>
      <span>{{ agentName() }}@if (accountName()) { · {{ accountName() }}}</span>
      <svg lucideIcon="chevron-down" class="gw-icon gw-icon--sm gw-btn__chevron"></svg>
    </button>
    <div class="gw-menu gw-menu--wide" gwMenu #menu="gwMenu" [id]="controlId()" role="listbox" aria-label="Agent and account" hidden>
      @if (note()) {<p class="gw-menu__note">{{ note() }}</p>}
      @for (choice of choices(); track choice.agent + ':' + choice.accountId) {
        <button class="gw-menu__item" type="button" role="option" tabindex="-1"
          [attr.data-value]="choice.agent + ':' + choice.accountId" [attr.aria-selected]="selected(choice)"
          [attr.aria-disabled]="choice.unavailable || choicesDisabled() ? 'true' : null" (click)="pick(choice, trigger)">
          <svg lucideIcon="check" class="gw-icon gw-menu__check"></svg><gw-agent-logo [agent]="choice.agent" class="gw-icon--xl" />
          <span class="gw-menu__label">{{ choice.agentName }} · {{ choice.accountName }}@if (choice.note) {<span class="gw-menu__hint">{{ choice.note }}</span>}</span>
        </button>
      }
    </div>
  `,
})
export class GwAgentAccountPicker {
  readonly controlId = input.required<string>();
  readonly agent = input.required<string>();
  readonly accountId = input.required<string>();
  readonly agentName = input.required<string>();
  readonly accountName = input.required<string>();
  readonly choices = input.required<readonly StartChoice[]>();
  readonly disabled = input(false);
  readonly choicesDisabled = input(false);
  readonly note = input('Each account works on its own subscription. Two runs on one account share its limits.');
  readonly picked = output<AgentAccountPick>();

  private readonly menu = viewChild.required(GwMenu);

  protected selected(choice: StartChoice): boolean {
    return choice.agent === this.agent() && choice.accountId === this.accountId();
  }

  protected pick(choice: StartChoice, opener: HTMLButtonElement): void {
    if (!this.menu().open || this.disabled() || this.choicesDisabled() || choice.unavailable) return;
    // Close before GwMenu handles the click. The page updates the start picker at once, then confirms via preview.
    this.menu().close();
    if (!this.selected(choice)) this.picked.emit({ choice, opener });
  }
}
