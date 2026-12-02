import { Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { isApiError } from '../api/api-error';
import { Org, TeamInbox, TeamSignIn, TeamsApi, TeamsStatus, teamRevalidationPending, teamRevalidationRequired } from '../api/teams.api';
import { DesktopBridge } from '../desktop/desktop-bridge';
import { EventStream } from '../events/event-stream';
import { CoreStore } from './core.store';

/**
 * How often the store looks again while the person is signed in: at who is signed in (the Team Service can end a
 * session) and at what waits for them (requests come from others).
 */
export const INBOX_REFRESH_MS = 120_000;
/** Local status and browser flow reads while verification is underway. They do not contact the provider. */
export const SIGN_IN_REFRESH_MS = 5_000;

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  google: 'Google',
  entra: 'Microsoft',
  email: 'email',
  test: 'the test provider',
};

/** An identity provider's name as buttons and labels write it ("Continue with email" for an emailed code). */
export function providerName(provider: string | null | undefined): string {
  return provider ? (PROVIDER_NAMES[provider] ?? provider) : 'your identity provider';
}

/**
 * Whether only a code GateRook emailed vouches for an account's address (the owner's decisions of 2026-11-21): such a
 * person is external in every company, and wherever they are shown, "Email code" says who vouched.
 */
export function emailCode(provider: string | null | undefined): boolean {
  return provider === 'email';
}

/**
 * GateRook Teams on this computer (docs/teams.md §3, §6): who is signed in, the sign-in in progress, and what waits
 * for the person's decision. Signing in opens Google's or Microsoft's page in the person's browser through the
 * desktop; the core's `team.sign-in` event says when it ended. The sidebar's account row, the Teams counter and the
 * Teams page share this store.
 */
@Injectable({ providedIn: 'root' })
export class TeamsStore {
  private readonly api = inject(TeamsApi);
  private readonly desktop = inject(DesktopBridge);
  private readonly events = inject(EventStream);
  private readonly core = inject(CoreStore);

  readonly status = signal<TeamsStatus | null>(null);
  readonly signIn = signal<TeamSignIn | null>(null);
  /** The sign-in under way in the browser (Google, Microsoft), which the page waits for. */
  readonly browserSignIn = computed(() => {
    const s = this.signIn();
    return s && !emailCode(s.provider) ? s : null;
  });
  /** The sign-in by emailed code under way: its code is typed in the page, never in the browser. */
  readonly emailSignIn = computed(() => {
    const s = this.signIn();
    return s && emailCode(s.provider) ? s : null;
  });
  readonly error = signal<string | null>(null);
  /**
   * A confirmation under way in the browser: the signed-in person confirms who they are for one action (accepting a
   * share). Apart from a sign-in: nobody is signed in or out by it.
   */
  readonly confirmation = signal<TeamSignIn | null>(null);
  /** What the confirmation under way is for: the share and who offers it, as the page showed them. */
  readonly confirmationFor = signal<{ readonly title: string; readonly host: string } | null>(null);
  /** How the last confirmation ended, for whoever started it: `confirmed`, `failed`, `cancelled` or `expired`. */
  readonly confirmationEnded = signal<{ readonly id: string; readonly state: string; readonly message: string | null;
    readonly about: { readonly title: string; readonly host: string } | null } | null>(null);
  /** Counts the changes of what this computer received from teammates: whoever shows it reads it again. */
  readonly receivedChanges = signal(0);
  private readonly directory = signal<{ account: string; companies: readonly Pick<Org, 'id' | 'name'>[] } | null>(null);
  private directoryRead = 0;
  readonly companies = computed(() => {
    const directory = this.directory();
    return this.signedIn() && directory?.account === this.account()?.id ? directory?.companies ?? [] : [];
  });

  rememberCompanies(account: string, orgs: readonly Org[]): void {
    if (this.signedIn() && account === this.account()?.id) {
      ++this.directoryRead;
      this.directory.set({ account, companies: orgs.filter(o => o.role !== null).map(({ id, name }) => ({ id, name })) });
    }
  }

  readonly account = computed(() => this.status()?.account ?? null);
  /**
   * Whether team features are on for this computer. An account whose identity provider refused to vouch again
   * (`revalidation-failed`) still shares until its deadline, so its shares and every way to stop them stay in reach.
   */
  readonly signedIn = computed(() => {
    const state = this.account()?.state;
    return state === 'signed-in' || state === 'revalidation-failed';
  });
  private readonly signedInAccount = computed(() => this.signedIn() ? this.account()?.id ?? null : null);
  readonly signInRevision = signal(0);
  private readonly revalidationRequired = linkedSignal({ source: this.signedInAccount, computation: () => false });
  readonly verifyingSignIn = linkedSignal({ source: this.signedInAccount, computation: () => false });
  /** Clear decisions as soon as the account changes, including while the next inbox loads. */
  readonly inbox = linkedSignal<string | null, TeamInbox | null>({ source: this.signedInAccount, computation: () => null });
  private inboxRead = 0;
  private statusRead = 0;
  private verificationChange = 0;
  private deadlineBeforeVerification: string | null = null;
  /** When the session ends unless the person signs in again; null while nothing is asked of them. */
  readonly signInAgainBy = computed(() => {
    const a = this.account();
    return a?.state === 'revalidation-failed' ? (a.revalidateBy ?? '') : this.revalidationRequired() ? '' : null;
  });
  /** A service read can require revalidation before the local account state changes. */
  handleRevalidation(error: unknown): boolean {
    if (!this.signedIn()) return false;
    if (teamRevalidationPending(error)) {
      if (this.signInAgainBy() === null) {
        ++this.verificationChange;
        if (!this.verifyingSignIn()) this.deadlineBeforeVerification = this.account()?.revalidateBy ?? null;
        this.verifyingSignIn.set(true);
      }
      return true;
    }
    if (!teamRevalidationRequired(error)) return false;
    ++this.verificationChange;
    this.verifyingSignIn.set(false);
    this.revalidationRequired.set(true);
    return true;
  }
  readonly providers = computed(() => this.status()?.providers ?? []);
  /** The address of the account this computer's key serves, offered as "Sign in again as …" while signed out. */
  readonly previous = computed(() => this.signedIn() ? null : this.status()?.device?.accountLabel ?? null);
  /** The provider that account signed in with, when this build still offers it. */
  readonly previousProvider = computed(() => {
    const provider = this.signedIn() ? this.account()?.provider : this.status()?.device?.provider ?? this.account()?.provider;
    return provider && this.providers().includes(provider) ? provider : null;
  });
  readonly displayName = computed(() => {
    const a = this.account();
    return a ? (a.name || a.email || 'Signed in') : null;
  });
  readonly initials = computed(() => initials(this.displayName() ?? ''));
  /** How many things wait for the person's decision. */
  readonly waiting = computed(() => this.inbox()?.count ?? 0);

  constructor() {
    effect(() => {
      const account = this.signedInAccount();
      this.inbox();
      const read = ++this.directoryRead;
      if (!account) { this.directory.set(null); return; }
      void this.readCompanies(account, read);
    });
    this.events.on('team.sign-in', (e) => {
      if (e.id === this.signIn()?.id) void this.follow(e.id);
      else if (e.id === this.confirmation()?.id) void this.followConfirmation(e.id);
    });
    this.events.on('team.window-request', () => void this.refreshInbox(true));
    // The Team Service said something changed: the core already dropped the answer it kept.
    this.events.on('team.inbox', () => void this.refreshInbox());
    this.events.on('team.received', () => {
      this.receivedChanges.update((n) => n + 1);
      void this.refreshInbox();
    });
    effect(() => {
      if (this.core.running()) untracked(() => void this.refresh());
    });
    effect((onCleanup) => {
      if (!this.signedInAccount()) return;
      untracked(() => void this.refreshInbox());
      // The status too: a session the Team Service ended shows as signed out here, not only after a restart.
      const timer = setInterval(() => void this.refresh().then(() => this.refreshInbox()), INBOX_REFRESH_MS);
      onCleanup(() => {
        ++this.inboxRead;
        clearInterval(timer);
      });
    });
    effect(onCleanup => {
      if (!this.core.running()) return;
      const flow = this.signIn()?.id;
      if (!flow && !this.verifyingSignIn()) return;
      let active = true;
      let timer: ReturnType<typeof setTimeout>;
      const poll = async (): Promise<void> => {
        // The sign-in event normally finishes the flow. Polling also covers a disconnected event stream.
        if (flow) await this.follow(flow);
        else await this.refresh();
        if (active) timer = setTimeout(poll, SIGN_IN_REFRESH_MS);
      };
      timer = setTimeout(poll, SIGN_IN_REFRESH_MS);
      onCleanup(() => { active = false; clearTimeout(timer); });
    });
  }

  private async readCompanies(account: string, read: number): Promise<void> {
    try {
      const orgs = await this.api.orgs();
      if (read === this.directoryRead) {
        this.rememberCompanies(account, orgs);
        this.verifiedByRead();
      }
    } catch (error) {
      if (read === this.directoryRead && account === this.signedInAccount()) this.handleRevalidation(error);
    }
  }

  /**
   * A read the Team Service answered while the page showed verification: the core passes such a read only once the
   * identity provider vouched again, so the status is read now rather than at the next poll.
   */
  private verifiedByRead(): void {
    if (this.verifyingSignIn()) void this.refresh();
  }

  /** Reads who is signed in. True when the core answered; a failed read keeps what was known and says why. */
  async refresh(): Promise<boolean> {
    const read = ++this.statusRead;
    const verification = this.verificationChange;
    try {
      const status = await this.api.status();
      if (read !== this.statusRead) return false;
      const previous = this.signedInAccount();
      this.status.set(status);
      const changedAccount = previous !== this.signedInAccount();
      if (changedAccount) {
        this.confirmation.set(null);
        this.confirmationFor.set(null);
        this.confirmationEnded.set(null);
      }
      const account = status.account;
      if (account?.state !== 'signed-in' || this.revalidationRequired()) {
        this.verifyingSignIn.set(false);
      } else if (changedAccount || verification === this.verificationChange) {
        // Older cores only expose the renewed deadline. A future deadline already present at refusal proves nothing.
        const previousDeadline = this.deadlineBeforeVerification ? Date.parse(this.deadlineBeforeVerification) : 0;
        const renewedDeadline = Date.parse(account.revalidateBy ?? '') > Math.max(previousDeadline, Date.now());
        if (account.verificationPending === true) {
          if (!this.verifyingSignIn()) this.deadlineBeforeVerification = account.revalidateBy;
          this.verifyingSignIn.set(true);
        } else if (this.verifyingSignIn() && (account.verificationPending === false || renewedDeadline)) {
          ++this.inboxRead;
          ++this.directoryRead;
          this.verifyingSignIn.set(false);
          this.signInRevision.update(revision => revision + 1);
          void this.refreshInbox(true);
        }
      }
      return true;
    } catch (e) {
      // A core without team features (an older build) answers 404: the account row stays hidden.
      if (read === this.statusRead && (!isApiError(e) || e.status !== 404)) this.error.set(message(e));
      return false;
    }
  }

  /** Reads what waits for the person; `fresh` asks the Team Service again right now. */
  async refreshInbox(fresh = false): Promise<void> {
    const account = this.signedInAccount();
    if (!account) return;
    const read = ++this.inboxRead;
    try {
      const inbox = await this.api.inbox(fresh);
      if (read === this.inboxRead && account === this.signedInAccount()) {
        this.inbox.set(inbox);
        this.verifiedByRead();
      }
    } catch (error) {
      if (read === this.inboxRead && account === this.signedInAccount()) this.handleRevalidation(error);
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

  /**
   * Starts a sign-in by emailed code for `address`: GateRook's team service mails a code there, and the page asks for
   * it. Rejects with the reason the person reads when no code was sent.
   */
  async startEmail(address: string, account: 'same' | 'new' = 'new'): Promise<TeamSignIn> {
    this.error.set(null);
    const s = await this.api.startSignIn('email', account, address);
    this.signIn.set(s);
    return s;
  }

  /**
   * Sends the code the person typed for the sign-in by emailed code under way. A wrong code leaves it waiting with the
   * tries left in its message; a sign-in it finishes reads who is signed in, as one in the browser does.
   */
  async submitCode(code: string): Promise<TeamSignIn | null> {
    const s = this.emailSignIn();
    if (!s) return null;
    const answer = await this.api.submitCode(s.id, code);
    if (this.signIn()?.id !== s.id) return answer;
    if (answer.state === 'code-sent' || answer.state === 'expired') {
      this.signIn.set(answer);
      return answer;
    }
    this.signIn.set(answer);
    await this.follow(s.id);
    return answer;
  }

  /** Asks for another code for the sign-in by emailed code under way; the earlier one stops working. */
  async resendCode(): Promise<TeamSignIn | null> {
    const s = this.emailSignIn();
    if (!s) return null;
    const answer = await this.api.resendCode(s.id);
    if (this.signIn()?.id === s.id) this.signIn.set(answer);
    return answer;
  }

  /** Opens the page of the sign-in in progress again (the person closed the tab). */
  async reopen(): Promise<void> {
    const s = this.signIn();
    if (!s) return;
    try {
      await this.desktop.openTeamSignIn(s.id);
    } catch (e) {
      this.error.set(message(e));
    }
  }

  async cancel(): Promise<void> {
    const s = this.signIn();
    this.signIn.set(null);
    if (s && (s.state === 'waiting' || s.state === 'code-sent' || s.state === 'expired')) {
      try {
        await this.api.cancelSignIn(s.id);
      } catch {
        // Gone already.
      }
    }
  }

  /**
   * Follows a confirmation the core started and opens its page in the browser, as a sign-in's. Rejects when the
   * page can't be opened (GateRook in a browser tab): the confirmation is cancelled then.
   */
  async confirmInBrowser(flow: TeamSignIn, about: { readonly title: string; readonly host: string } | null = null): Promise<void> {
    this.confirmationEnded.set(null);
    this.confirmation.set(flow);
    this.confirmationFor.set(about);
    try {
      await this.desktop.openTeamSignIn(flow.id);
    } catch (e) {
      if (this.confirmation()?.id === flow.id) await this.cancelConfirmation();
      throw e;
    }
  }

  /** Opens the page of the confirmation in progress again (the person closed the tab). */
  async reopenConfirmation(): Promise<void> {
    const c = this.confirmation();
    if (c) await this.desktop.openTeamSignIn(c.id);
  }

  async cancelConfirmation(): Promise<void> {
    const c = this.confirmation();
    this.confirmation.set(null);
    this.confirmationFor.set(null);
    if (c) {
      try {
        await this.api.cancelSignIn(c.id);
      } catch {
        // Gone already.
      }
    }
  }

  private async followConfirmation(id: string): Promise<void> {
    try {
      const s = await this.api.signIn(id);
      if (s.state === 'waiting' || this.confirmation()?.id !== id) return;
      const about = this.confirmationFor();
      this.confirmation.set(null);
      this.confirmationFor.set(null);
      this.confirmationEnded.set({ id, state: s.state, message: s.message, about });
    } catch (e) {
      if (this.confirmation()?.id !== id) return;
      const about = this.confirmationFor();
      this.confirmation.set(null);
      this.confirmationFor.set(null);
      this.confirmationEnded.set({ id, state: 'failed', message: message(e), about });
    }
  }

  /** Signs out. True when it happened; otherwise `error` says why and the person stays signed in. */
  async signOut(removeDevice = false): Promise<boolean> {
    this.error.set(null);
    let done = true;
    try {
      await this.api.signOut(removeDevice);
    } catch (e) {
      this.error.set(message(e));
      done = false;
    }
    await this.refresh();
    return done;
  }

  private async follow(id: string): Promise<void> {
    try {
      const s = await this.api.signIn(id);
      if (this.signIn()?.id !== id) return;
      if (s.state === 'waiting') return;
      // An emailed code still awaited, or one that ran out, keeps its sign-in open for the next code.
      if (s.state === 'code-sent' || (emailCode(s.provider) && s.state === 'expired')) {
        this.signIn.set(s);
        return;
      }
      this.signIn.set(null);
      if (s.state === 'failed') this.error.set(s.message ?? 'The sign-in failed.');
      else if (s.state === 'expired') this.error.set('The sign-in took too long. Start it again.');
      const verification = ++this.verificationChange;
      if (s.state === 'signed-in') {
        ++this.directoryRead;
        ++this.inboxRead;
        this.verifyingSignIn.set(false);
      }
      const refreshed = await this.refresh();
      if (s.state === 'signed-in' && refreshed && verification === this.verificationChange && this.account()?.state === 'signed-in') {
        this.revalidationRequired.set(false);
        if (this.account()?.verificationPending) {
          this.verifyingSignIn.set(true);
          return;
        }
        this.signInRevision.update(revision => revision + 1);
        await this.refreshInbox(true);
      }
    } catch (e) {
      if (this.signIn()?.id !== id) return;
      if (isApiError(e) && e.status === 404) this.signIn.set(null);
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
