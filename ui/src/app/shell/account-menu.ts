import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { TeamsStore } from '../core/stores/teams.store';
import { GwIcon } from '../kit/icons';
import { GwMenu, GwMenuTrigger } from '../kit/menu';

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  google: 'Continue with Google',
  entra: 'Continue with Microsoft',
  test: 'Continue with the test provider',
};

/**
 * The person's block at the foot of the sidebar (docs/teams.md §3): who is signed in to GateRook Teams, with a menu
 * for the Teams page, account and devices, and signing out; or, signed out, the providers to sign in with. Hidden
 * while the core has no team features to offer.
 */
@Component({
  selector: 'gw-account-menu',
  imports: [RouterLink, GwIcon, GwMenu, GwMenuTrigger],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (teams.status(); as status) {
      @if (teams.account(); as account) {
        <div class="gw-menu-host">
          <button class="gw-btn gw-btn--ghost gw-btn--block gw-nav__item" type="button" aria-haspopup="menu"
            [gwMenuTrigger]="accountMenu" [attr.aria-label]="'Account: ' + (account.email ?? teams.displayName())">
            <span class="gw-avatar gw-avatar--sm" aria-hidden="true">{{ teams.initials() }}</span>
            <span class="gw-nav__label">{{ teams.displayName() }}@if (account.email && account.email !== teams.displayName()) {<br><span class="gw-text-caption gw-fg-muted">{{ account.email }}</span>}</span>
            @if (account.state !== 'signed-in') {<span class="gw-badge gw-badge--warning gw-badge--sm">Sign in again</span>}
            <svg lucideIcon="chevron-up" class="gw-icon gw-icon--sm" aria-hidden="true"></svg>
          </button>
          <div class="gw-menu gw-menu--up gw-menu--wide" gwMenu #accountMenu="gwMenu" id="gw-account-menu" role="menu" hidden>
            <p class="gw-menu__note">{{ account.email }}@if (account.organization) { · {{ account.organization }}}</p>
            <a class="gw-menu__item" role="menuitem" routerLink="/teams"><svg lucideIcon="users" class="gw-icon gw-menu__icon"></svg><span class="gw-menu__label">GateRook Teams</span></a>
            <a class="gw-menu__item" role="menuitem" routerLink="/teams" [queryParams]="{ tab: 'account' }"><svg lucideIcon="key-round" class="gw-icon gw-menu__icon"></svg><span class="gw-menu__label">Account and devices</span></a>
            <div class="gw-menu__divider" role="separator"></div>
            <button class="gw-menu__item" type="button" role="menuitem" (click)="teams.signOut()"><span class="gw-menu__label">Sign out</span></button>
          </div>
        </div>
      } @else if (status.providers.length > 0) {
        <div class="gw-menu-host">
          <button class="gw-btn gw-btn--sm gw-btn--block" type="button" aria-haspopup="menu" [gwMenuTrigger]="signInMenu"
            [attr.aria-busy]="teams.signIn() ? 'true' : null">
            <svg lucideIcon="log-in" class="gw-icon gw-icon--sm" aria-hidden="true"></svg>
            <span class="gw-nav__label">{{ teams.signIn() ? 'Finish signing in in your browser' : 'Sign in to GateRook Teams' }}</span>
          </button>
          <div class="gw-menu gw-menu--up gw-menu--wide" gwMenu #signInMenu="gwMenu" id="gw-sign-in-menu" role="menu" hidden>
            @if (teams.previous(); as previous) {
              <button class="gw-menu__item" type="button" role="menuitem" (click)="again()"><span class="gw-menu__label">Sign in again as {{ previous }}</span></button>
              <div class="gw-menu__divider" role="separator"></div>
            }
            @for (p of status.providers; track p) {
              <button class="gw-menu__item" type="button" role="menuitem" (click)="teams.start(p)"><span class="gw-menu__label">{{ label(p) }}</span></button>
            }
            @if (teams.signIn()) {
              <div class="gw-menu__divider" role="separator"></div>
              <button class="gw-menu__item" type="button" role="menuitem" (click)="teams.cancel()"><span class="gw-menu__label">Cancel the sign-in</span></button>
            }
            <p class="gw-menu__note">Share endpoints with your team without handing over credentials.</p>
          </div>
        </div>
      }
      @if (teams.error(); as error) {
        <p class="gw-text-caption gw-fg-danger" role="status">{{ error }}</p>
      }
    }
  `,
})
export class GwAccountMenu {
  protected readonly teams = inject(TeamsStore);
  private readonly lastProvider = computed(() => this.teams.status()?.device?.provider
    ?? this.teams.status()?.providers[0] ?? null);

  protected label(provider: string): string {
    return PROVIDER_LABELS[provider] ?? 'Continue with ' + provider;
  }

  /** The account this computer's key serves signs in again and keeps the key. */
  protected again(): void {
    const provider = this.lastProvider();
    if (provider) void this.teams.start(provider, 'same');
  }
}
