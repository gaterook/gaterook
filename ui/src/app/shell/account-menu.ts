import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { TeamsStore } from '../core/stores/teams.store';
import { GwIcon } from '../kit/icons';
import { GwMenu, GwMenuTrigger } from '../kit/menu';
import { ToastService } from '../kit/toast.service';

/**
 * The person's row under the sidebar's footer (kit gw-sidebar__account, docs/teams.md §3): who is signed in to
 * GateRook Teams, with a menu that opens above it for Teams, the account and its devices, and signing out. Signed
 * out, the row is a link to Teams, where the person signs in. Nothing is drawn while the core has no team features.
 */
@Component({
  selector: 'gw-account-menu',
  imports: [RouterLink, GwIcon, GwMenu, GwMenuTrigger],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.gw-sidebar__account]': 'visible()',
    '[class.gw-menu-host]': 'teams.signedIn()',
  },
  template: `
    @if (visible()) {
      @if (teams.signedIn() && teams.account(); as account) {
        <button class="gw-sidebar__account-button" type="button" aria-haspopup="menu" aria-expanded="false"
          [gwMenuTrigger]="accountMenu" [attr.aria-label]="label()">
          <span class="gw-avatar" aria-hidden="true">{{ teams.initials() }}</span>
          <span class="gw-sidebar__account-text">
            <span class="gw-sidebar__account-name">{{ teams.displayName() }}</span>
            @if (detail(); as d) {<span class="gw-sidebar__account-detail">{{ d }}</span>}
          </span>
          <svg lucideIcon="chevrons-up-down" class="gw-icon gw-icon--sm gw-sidebar__account-chevron"></svg>
        </button>
        <div class="gw-menu gw-menu--up gw-menu--wide" gwMenu #accountMenu="gwMenu" id="gw-account-menu" role="menu" aria-label="Account" hidden>
          <p class="gw-menu__note">{{ account.email ?? teams.displayName() }}@if (account.organization) { · {{ account.organization }}}@if (account.provider === 'email') { · Email code}</p>
          <a class="gw-menu__item" role="menuitem" tabindex="-1" routerLink="/teams"><svg lucideIcon="house" class="gw-icon gw-menu__icon"></svg><span class="gw-menu__label">GateRook Team@if (teams.waiting() > 0) { <span class="gw-counter gw-counter--attention">{{ teams.waiting() }}<span class="gw-sr-only"> waiting</span></span>}</span></a>
          <a class="gw-menu__item" role="menuitem" tabindex="-1" routerLink="/teams" fragment="account"><svg lucideIcon="monitor-smartphone" class="gw-icon gw-menu__icon"></svg><span class="gw-menu__label">Account and devices</span></a>
          <div class="gw-menu__divider" role="separator"></div>
          <button class="gw-menu__item" type="button" role="menuitem" tabindex="-1" (click)="signOut()"><svg lucideIcon="log-out" class="gw-icon gw-menu__icon"></svg><span class="gw-menu__label">Sign out</span></button>
        </div>
      } @else {
        <a class="gw-sidebar__account-button" routerLink="/teams" [attr.aria-label]="label()">
          <span class="gw-icon-tile gw-icon-tile--sm" aria-hidden="true"><svg lucideIcon="log-in" class="gw-icon gw-icon--sm"></svg></span>
          <span class="gw-sidebar__account-text">
            <span class="gw-sidebar__account-name">{{ teams.previous() ? 'Sign in again' : 'Sign in' }}</span>
            <span class="gw-sidebar__account-detail">{{ detail() }}</span>
          </span>
        </a>
      }
    }
  `,
})
export class GwAccountMenu {
  protected readonly teams = inject(TeamsStore);
  private readonly toasts = inject(ToastService);

  /** Signs out from wherever the person is; a sign-out that didn't happen is said here, since no page may show it. */
  protected async signOut(): Promise<void> {
    if (!(await this.teams.signOut())) {
      this.toasts.show({ tone: 'danger', title: 'You are still signed in', body: this.teams.error() ?? 'Signing out didn’t work. Try again.' });
    }
  }

  /** The row shows once the core answered what it signs in with: a core without team features leaves it out. */
  protected readonly visible = computed(() => {
    const status = this.teams.status();
    return !!status && (this.teams.signedIn() || status.providers.length > 0);
  });

  /** The second line: the person's address, or what signing in is for. */
  protected readonly detail = computed(() => {
    if (this.teams.signedIn()) {
      // An account its identity provider no longer confirms says so here, on every page.
      if (this.teams.signInAgainBy() !== null) return 'Sign in again to keep sharing';
      const account = this.teams.account();
      return account?.email && account.email !== this.teams.displayName() ? account.email : account?.organization ?? null;
    }
    if (this.teams.signIn()) return 'Finish in your browser';
    return this.teams.previous() ?? 'GateRook Teams';
  });

  protected readonly label = computed(() => {
    if (this.teams.signedIn()) {
      const account = this.teams.account();
      const again = this.teams.signInAgainBy() !== null ? '. Sign in again to keep sharing' : '';
      return `Account: ${this.teams.displayName()}${account?.email && account.email !== this.teams.displayName() ? ', ' + account.email : ''}${again}`;
    }
    return this.teams.previous() ? `Sign in to GateRook Teams again as ${this.teams.previous()}` : 'Sign in to GateRook Teams';
  });
}
