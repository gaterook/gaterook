import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { intendedTeamIds, Org, OrgTeam, OrgWaiting } from '../../core/api/teams.api';
import { TimeService } from '../../core/time/time.service';

@Component({
  selector: 'gw-company-team-members',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (team(); as t) {
      <section class="gw-card gw-card--flush" aria-labelledby="team-members-heading">
        <header class="gw-card__header"><div class="gw-card__heading">
          <h2 class="gw-card__title" id="team-members-heading">Company directory</h2>
          <p class="gw-card__description">Add or remove people from {{ t.name }}. They keep their company membership and their other teams.</p>
        </div></header>
        <div class="gw-card__body gw-stack">
          <input type="search" class="gw-input" placeholder="Search by name or email" aria-label="Search company directory"
            [value]="search()" (input)="search.set(query.value)" #query>
          @if (rows().length) {
            <div class="gw-table-wrap" role="region" aria-label="Company directory" tabindex="0"><table class="gw-table">
              <thead><tr><th scope="col">Person</th><th scope="col">Teams</th><th scope="col">Membership</th></tr></thead>
              <tbody>@for (row of rows(); track row.key) {
                <tr><th scope="row"><div>{{ row.name || row.email }}</div>@if (row.name) {<span class="gw-text-caption gw-fg-muted">{{ row.email }}</span>}
                  @if (!row.member) { <span class="gw-badge gw-badge--outline">Invited</span>}</th>
                  <td>{{ row.teams || 'None' }}</td><td>
                    @if (row.member && company().role === 'admin') {
                      <button class="gw-btn gw-btn--sm" type="button"
                        [disabled]="blocked() || !company().key?.signsHere || !!company().key?.problem || (!row.inTeam && !canConfirm())"
                        (click)="membershipChange.emit({ team: t, member: row.member, add: !row.inTeam })">
                        {{ row.inTeam ? 'Remove' : 'Add' }}<span class="gw-sr-only"> {{ row.name || row.email }} {{ row.inTeam ? 'from' : 'to' }} {{ t.name }}</span></button>
                    } @else if (row.invitation; as invitation) {
                      @if (invitation.teams && canEditInvitations() && company().role === 'admin') {
                        <button class="gw-btn gw-btn--sm" type="button"
                          [disabled]="blocked() || !canConfirm() || !company().key?.signsHere || !!company().key?.problem || (!row.inTeam && invitation.teams.length >= 64)"
                          (click)="toggleInvitation(t, invitation)">{{ row.inTeam ? 'Remove' : 'Add' }}<span class="gw-sr-only"> {{ row.email }} {{ row.inTeam ? 'from' : 'to' }} {{ t.name }}</span></button>
                      } @else { {{ row.inTeam ? 'Invited to this team' : 'Pending company admission' }} }
                    }
                    @else { {{ row.inTeam ? 'Member' : 'Outside this team' }} }
                  </td></tr>
              }</tbody>
            </table></div>
          } @else {<div class="gw-empty"><p class="gw-empty__title">No matching people</p>
            @if (search()) {<button class="gw-btn gw-btn--sm" type="button" (click)="search.set(''); query.focus()">Clear search</button>}</div>}
        </div>
      </section>
    } @else {
      <section class="gw-empty"><h2 class="gw-empty__title">Team unavailable</h2><p class="gw-empty__text">This team may have been removed from {{ company().name }}.</p>
        <a class="gw-btn" [routerLink]="['/companies', company().id, 'people']">Back to Team</a></section>
    }`
})
export class CompanyTeamMembers {
  readonly company = input.required<Org>();
  readonly teamId = input.required<string>();
  readonly canConfirm = input(false);
  readonly canEditInvitations = input(false);
  readonly blocked = input(false);
  readonly membershipChange = output<{ team: OrgTeam; member: string; add: boolean }>();
  readonly invitationChange = output<{ invitation: OrgWaiting; teams: readonly string[]; version: string }>();
  private readonly time = inject(TimeService);
  protected readonly team = computed(() => this.company().teams.find(t => t.id === this.teamId()));
  private readonly directory = computed(() => [this.company().id, this.teamId()].join('/'));
  protected readonly search = linkedSignal({ source: this.directory, computation: () => '' });
  protected readonly rows = computed(() => {
    const org = this.company(), team = this.team(), query = this.search().trim().toLowerCase();
    const joined = org.members.map(({ person }) => {
      const teams = org.teams.filter(t => t.members.some(m => m.person.id === person.id));
      return { key: person.id, member: person.id, invitation: null, name: person.name, email: person.email, teams: teams.map(t => t.name).join(', '),
        inTeam: teams.some(t => t.id === team?.id) };
    });
    const members = new Set(joined.map(row => row.email.toLowerCase()));
    const now = this.time.minute();
    const invited = org.invitations.filter(i => Date.parse(i.until) > now && !members.has(i.address.toLowerCase())).map(i => {
      const ids = intendedTeamIds(i);
      return { key: i.id, member: '', invitation: i, name: '', email: i.address, teams: org.teams.filter(t => ids.includes(t.id)).map(t => t.name).join(', '),
        inTeam: !!team && ids.includes(team.id) };
    });
    return [...joined, ...invited].filter(row => [row.name, row.email].some(v => v?.toLowerCase().includes(query)));
  });

  protected toggleInvitation(team: OrgTeam, invitation: OrgWaiting): void {
    const ids = invitation.teams;
    if (!ids) return;
    this.invitationChange.emit({ invitation, teams: ids.includes(team.id) ? ids.filter(id => id !== team.id) : [...ids, team.id],
      version: this.company().version });
  }
}
