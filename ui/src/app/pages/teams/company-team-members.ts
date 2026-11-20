import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { GwIcon } from '../../kit/icons';
import { initials } from '../../core/stores/teams.store';
import { intendedTeamIds, Org, OrgTeam, OrgWaiting } from '../../core/api/teams.api';
import { TimeService } from '../../core/time/time.service';

@Component({
  selector: 'gw-company-team-members',
  imports: [GwIcon, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (team(); as t) {
      <section class="gw-card gw-card--flush" aria-labelledby="team-members-heading">
        <header class="gw-card__header">
          <div class="gw-card__heading">
            <h2 class="gw-card__title" id="team-members-heading">Company directory</h2>
            <p class="gw-card__description">Add people to {{ t.name }} to include them in its shared endpoints. They keep their company membership and their other teams.</p>
          </div>
          <div class="gw-search">
            <svg lucideIcon="search" class="gw-icon gw-search__icon"></svg>
            <input type="search" class="gw-search__input" placeholder="Search name or email" aria-label="Search company members and invitations"
              autocomplete="off" spellcheck="false" [value]="search()" (input)="search.set(query.value)" #query>
            @if (search()) {<button class="gw-search__clear" type="button" aria-label="Clear search" (click)="search.set(''); query.focus()"><svg lucideIcon="x" class="gw-icon gw-icon--sm"></svg></button>}
          </div>
        </header>
        <div class="gw-card__body">
          @if (rows().length) {
            <div class="gw-table-wrap" role="region" aria-labelledby="team-members-heading" tabindex="0"><table class="gw-table">
              <caption class="gw-sr-only">Company people and their membership in {{ t.name }}</caption>
              <thead><tr><th scope="col">Person</th><th scope="col" class="gw-table__cell--optional">Teams</th><th scope="col" class="gw-table__cell--actions">Membership</th></tr></thead>
              <tbody>@for (row of rows(); track row.key) {
                <tr>
                  <th scope="row" class="gw-table__cell--wrap">
                    <div class="gw-toolbar"><span class="gw-avatar" aria-hidden="true">@if (row.member) {{{ initials(row.name || row.email) }}} @else {<svg lucideIcon="mail" class="gw-icon gw-icon--sm"></svg>}</span>
                      <div>
                        <div class="gw-toolbar"><strong>{{ row.name || row.email }}</strong>@if (row.member && row.member === me()) {&ngsp;<span class="gw-badge gw-badge--sm gw-badge--info">You</span>}@if (!row.member) {&ngsp;<span class="gw-badge gw-badge--sm">Invited</span>}</div>
                        @if (row.name && row.name !== row.email) {<span class="gw-text-caption gw-fg-muted">{{ row.email }}</span>}
                      </div>
                    </div>
                  </th>
                  <td class="gw-table__cell--optional gw-table__cell--wrap">@if (row.teams) {{{ row.teams }}} @else {<span class="gw-fg-muted">None</span>}</td>
                  <td class="gw-table__cell--actions">
                    @if (row.member && company().role === 'admin') {
                      <button class="gw-btn gw-btn--sm" [class.gw-btn--ghost]="row.inTeam" type="button"
                        [disabled]="blocked() || !company().key?.signsHere || !!company().key?.problem || (!row.inTeam && !canConfirm())"
                        (click)="membershipChange.emit({ team: t, member: row.member, add: !row.inTeam })">
                        <svg [lucideIcon]="row.inTeam ? 'minus' : 'plus'" class="gw-icon gw-icon--sm"></svg>{{ row.inTeam ? 'Remove' : 'Add' }}<span class="gw-sr-only"> {{ row.name || row.email }} {{ row.inTeam ? 'from' : 'to' }} {{ t.name }}</span></button>
                    } @else if (row.invitation; as invitation) {
                      @if (invitation.teams && canEditInvitations() && company().role === 'admin') {
                        <button class="gw-btn gw-btn--sm" [class.gw-btn--ghost]="row.inTeam" type="button"
                          [disabled]="blocked() || !canConfirm() || !company().key?.signsHere || !!company().key?.problem || (!row.inTeam && invitation.teams.length >= 64)"
                          (click)="toggleInvitation(t, invitation)"><svg [lucideIcon]="row.inTeam ? 'minus' : 'plus'" class="gw-icon gw-icon--sm"></svg>{{ row.inTeam ? 'Remove' : 'Add' }}<span class="gw-sr-only"> {{ row.email }} {{ row.inTeam ? 'from' : 'to' }} {{ t.name }}</span></button>
                      } @else {<span class="gw-text-caption gw-fg-muted">{{ row.inTeam ? 'Invited to this team' : 'Pending company admission' }}</span>}
                    }
                    @else {<span class="gw-text-caption gw-fg-muted">{{ row.inTeam ? 'Member' : 'Outside this team' }}</span>}
                  </td>
                </tr>
              }</tbody>
            </table></div>
          } @else {
            <div class="gw-empty gw-empty--compact">
              <span class="gw-empty__icon"><svg lucideIcon="search" class="gw-icon"></svg></span>
              <p class="gw-empty__title">No matching people</p>
              <p class="gw-empty__text">Search by another name or email.</p>
              @if (search()) {<div class="gw-empty__actions"><button class="gw-btn gw-btn--sm" type="button" (click)="search.set(''); query.focus()">Clear search</button></div>}
            </div>
          }
        </div>
      </section>
    } @else {
      <section class="gw-card">
        <div class="gw-empty">
          <span class="gw-empty__icon"><svg lucideIcon="users" class="gw-icon"></svg></span>
          <h2 class="gw-empty__title">Team unavailable</h2>
          <p class="gw-empty__text">This team may have been removed from {{ company().name }}.</p>
          <div class="gw-empty__actions"><a class="gw-btn" [routerLink]="['/companies', company().id, 'people']"><svg lucideIcon="arrow-left" class="gw-icon"></svg>Back to Team</a></div>
        </div>
      </section>
    }`
})
export class CompanyTeamMembers {
  readonly company = input.required<Org>();
  readonly teamId = input.required<string>();
  readonly canConfirm = input(false);
  readonly canEditInvitations = input(false);
  readonly blocked = input(false);
  /** The person's own member id: their row says You. */
  readonly me = input<string | null>(null);
  protected readonly initials = initials;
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
