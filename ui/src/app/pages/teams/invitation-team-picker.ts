import { ChangeDetectionStrategy, Component, input, model } from '@angular/core';
import { OrgTeam } from '../../core/api/teams.api';

@Component({
  selector: 'gw-invitation-team-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <fieldset class="gw-field">
      <legend class="gw-field__label">Teams <span class="gw-field__optional">Optional</span></legend>
      @for (team of teams(); track team.id) {
        <label class="gw-checkbox">
          <input class="gw-checkbox__input" type="checkbox" [value]="team.id" [checked]="selected().includes(team.id)"
            [disabled]="!selected().includes(team.id) && selected().length >= limit()" (change)="toggle(team.id, choice.checked)" #choice>
          <span class="gw-checkbox__control" aria-hidden="true"></span><span class="gw-checkbox__label">{{ team.name }}</span>
        </label>
      }
      <span class="gw-field__hint">{{ limit() === 1 ? 'A host invitation can designate one team, or the whole organization when no team is selected.' : 'These teams take effect when the person joins.' }}</span>
    </fieldset>`
})
export class InvitationTeamPicker {
  readonly teams = input.required<readonly OrgTeam[]>();
  readonly selected = model<readonly string[]>([]);
  readonly limit = input(64);

  protected toggle(team: string, checked: boolean): void {
    const selected = this.selected();
    if (!checked) this.selected.set(selected.filter(id => id !== team));
    else if (!selected.includes(team) && selected.length < this.limit()) this.selected.set([...selected, team]);
  }
}
