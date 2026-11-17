import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { isApiError } from '../api/api-error';
import { TeamSignIn, TeamsApi, TeamsStatus } from '../api/teams.api';
import { DesktopBridge } from '../desktop/desktop-bridge';
import { EventStream } from '../events/event-stream';
import { CoreStore } from './core.store';

/**
 * GateRook Teams on this computer (docs/teams.md §3): who is signed in, and the sign-in in progress. Signing in opens
 * Google's or Microsoft's page in the person's browser through the desktop; the core's `team.sign-in` event says when
 * it ended. The sidebar's account block and the GateRook Teams page share this store.
 */
@Injectable({ providedIn: 'root' })
export class TeamsStore {
  private readonly api = inject(TeamsApi);
  private readonly desktop = inject(DesktopBridge);
  private readonly events = inject(EventStream);
  private readonly core = inject(CoreStore);

  readonly status = signal<TeamsStatus | null>(null);
  readonly signIn = signal<TeamSignIn | null>(null);
  readonly error = signal<string | null>(null);

  readonly account = computed(() => this.status()?.account ?? null);
  readonly signedIn = computed(() => this.account()?.state === 'signed-in');
  readonly providers = computed(() => this.status()?.providers ?? []);
  /** The address of the account this computer's key serves, offered as "Sign in again as …". */
  readonly previous = computed(() => this.account() ? null : this.status()?.device?.accountLabel ?? null);
  readonly displayName = computed(() => {
    const a = this.account();
    return a ? (a.name || a.email || 'Signed in') : null;
  });
  readonly initials = computed(() => initials(this.displayName() ?? ''));

  constructor() {
    this.events.on('team.sign-in', (e) => {
      if (e.id === this.signIn()?.id) void this.follow(e.id);
    });
    effect(() => {
      if (this.core.running()) untracked(() => void this.refresh());
    });
  }

  async refresh(): Promise<void> {
    try {
      this.status.set(await this.api.status());
    } catch (e) {
      // A core without team features (an older build) answers 404: the account block stays hidden.
      if (!isApiError(e) || e.status !== 404) this.error.set(message(e));
    }
  }

  /** Starts a sign-in with `provider` and opens its page; `same` signs in again as the account this computer serves. */
  async start(provider: string, account: 'same' | 'new' = 'new'): Promise<void> {
    this.error.set(null);
    try {
      const s = await this.api.startSignIn(provider, account);
      this.signIn.set(s);
      await this.desktop.openTeamSignIn(s.id);
    } catch (e) {
      this.error.set(message(e));
      this.signIn.set(null);
    }
  }

  async cancel(): Promise<void> {
    const s = this.signIn();
    this.signIn.set(null);
    if (s && s.state === 'waiting') {
      try {
        await this.api.cancelSignIn(s.id);
      } catch {
        // Gone already.
      }
    }
  }

  async signOut(removeDevice = false): Promise<void> {
    this.error.set(null);
    try {
      await this.api.signOut(removeDevice);
    } catch (e) {
      this.error.set(message(e));
    }
    await this.refresh();
  }

  private async follow(id: string): Promise<void> {
    try {
      const s = await this.api.signIn(id);
      this.signIn.set(s.state === 'signed-in' ? null : s);
      if (s.state === 'failed') this.error.set(s.message ?? 'The sign-in failed.');
      await this.refresh();
    } catch (e) {
      this.error.set(message(e));
    }
  }
}

/** Up to two initials of a name or an address. */
export function initials(name: string): string {
  const base = name.includes('@') ? name.split('@')[0] : name;
  const parts = base.split(/[\s._-]+/).filter((p) => p.length > 0);
  const letters = parts.length >= 2 ? parts[0][0] + parts[1][0] : (parts[0] ?? '?').slice(0, 2);
  return letters.toUpperCase();
}

function message(e: unknown): string {
  return isApiError(e) ? (e.detail || e.message) : e instanceof Error ? e.message : String(e);
}
