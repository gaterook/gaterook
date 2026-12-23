import { DatePipe } from '@angular/common';
import {
  ChangeDetectorRef,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  booleanAttribute,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Announcer } from '../../kit/announcer';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { ProjectChoice } from './project-choice';
import {
  Binding,
  Provider,
  TicketsStore,
  accountName,
  failure,
  hasError,
  providers,
} from './tickets-store';

/**
 * The systems that GateRook signs in to through the browser. Everybody who does that with Jira shares one hourly limit
 * of Atlassian, so a new Jira account takes an API token, which has none. To offer that sign-in again, put it back here.
 */
const SIGN_INS: readonly Provider[] = [
  // 'jira',
  'github',
];

/** People paste the address of their Jira, or type only the name of their site. */
function siteOf(text: string) {
  const host = text
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .split(/[/?#]/)[0];
  return !host || host.includes('.') ? host : host + '.atlassian.net';
}

@Component({
  selector: 'gw-ticket-settings',
  imports: [DatePipe, FormsModule, GwDialog, GwIcon, ProjectChoice],
  templateUrl: './ticket-settings.html',
  host: { '[style.display]': "bare() ? 'contents' : null" },
})
export class TicketSettings {
  readonly store = inject(TicketsStore);
  readonly compact = input(false);
  /** Only the window. The page that it belongs to opens it. */
  readonly bare = input(false, { transform: booleanAttribute });
  readonly simulated = input(false);
  readonly browserAuth = input(false);
  readonly unavailable = 'Browser sign-in is unavailable. Use a token instead.';
  signIns = SIGN_INS;
  readonly permissions = {
    jira: 'Atlassian grants offline access to read and update Jira work and read users, projects, boards and sprints.',
    github:
      'GitHub grants profile access and full access to public and private repositories (repo). For narrower access, use a fine-grained token.',
  };
  /** What a connection lets GateRook do in a system. */
  access(provider: Provider) {
    return this.signIns.includes(provider)
      ? this.permissions[provider]
      : 'An API token can do what your Atlassian account can. GateRook uses it only for the projects that you select.';
  }
  readonly waiting = signal(false);
  private readonly lifetime = inject(DestroyRef);
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly change = inject(ChangeDetectorRef);
  private attempt = 0;
  checked(date: string) {
    const minutes = Math.floor((Date.now() - Date.parse(date)) / 60000);
    if (!Number.isFinite(minutes)) return 'at an unknown time';
    return minutes < 1
      ? 'just now'
      : (minutes < 60
          ? minutes + 'm'
          : minutes < 1440
            ? Math.floor(minutes / 60) + 'h'
            : Math.floor(minutes / 1440) + 'd') + ' ago';
  }
  /** Adds an account, or signs in again to a connected one. */
  async signIn(provider: Provider, account?: Binding) {
    if (!this.browserAuth() || this.busy() || this.waiting()) return;
    const id = ++this.attempt;
    const valid = () => id === this.attempt && !this.lifetime.destroyed;
    this.waiting.set(true);
    try {
      const login = this.store.configure(
        'integration.begin',
        { provider, method: 'signin', ...(account && { id: account.id }) },
        valid,
      );
      this.open(provider, 'choose', account);
      await login;
      if (!valid()) return;
      const pending = this.sites(provider)[0];
      if (!pending)
        throw new Error(
          'No accessible projects or repositories found. Check your permissions and try again.',
        );
      this.open(provider, 'review', pending);
    } catch (error) {
      if (!valid()) return;
      this.error.set(
        hasError(error, 'EXPIRED', 'STALE')
          ? 'Browser sign-in timed out. Sign in again.'
          : hasError(error, 'CANCELLED')
            ? 'Browser sign-in was cancelled. Sign in again to continue.'
            : failure(error),
      );
    } finally {
      if (valid()) this.waiting.set(false);
    }
  }
  readonly browse = output<void>();
  readonly settings = output<void>();
  /** The window has closed, with or without a change. */
  readonly closed = output<void>();
  readonly providers = providers;
  protected readonly accountName = accountName;
  readonly busy = signal(false);
  readonly error = signal('');
  readonly dialog = viewChild.required(GwDialog);
  selected = providers[0] as (typeof providers)[number];
  mode: 'choose' | 'connect' | 'review' | 'disconnect' = 'connect';
  /** The connected account that gets a new token or sign-in. Without one, the person adds an account. */
  renewed?: Binding;
  host = '';
  email = '';
  /** The page holds the token only until the core has it. */
  token = '';
  /** The GitHub repositories as the person enters them. */
  scope = '';
  current?: Binding;
  selectedScopes: string[] = [];

  ngOnInit() {
    // A page that only borrows the window reads the store itself.
    if (!this.bare() && !this.store.ready()) void this.store.refresh();
  }

  ngOnDestroy() {
    // A history navigation can destroy the dialog before its close event.
    if (
      this.waiting() ||
      (!this.busy() && this.current?.pending && this.current.method === 'signin')
    )
      void this.cancel();
  }

  accounts(provider: Provider) {
    return this.store.bindings().filter((b) => b.provider === provider);
  }
  sites(provider: Provider) {
    return this.store.pending().filter((b) => b.provider === provider && b.method === 'signin');
  }

  chooseSite(id: string) {
    const site = this.sites('jira').find((s) => s.id === id);
    if (site && !this.busy()) this.open('jira', 'review', site);
  }

  /** Lets the person choose how to connect, where there is a choice. */
  connect(provider: Provider) {
    const choice = this.browserAuth() && this.signIns.includes(provider);
    this.open(provider, choice ? 'choose' : 'connect');
  }
  open(
    provider: Provider,
    mode: 'choose' | 'connect' | 'review' | 'disconnect',
    binding?: Binding,
  ) {
    this.error.set('');
    this.mode = mode;
    this.selected = this.providers.find((p) => p.id === provider)!;
    this.host = binding?.host ?? (provider === 'github' ? 'github.com' : '');
    this.scope = binding?.scopes.join(', ') ?? '';
    this.email = '';
    this.token = '';
    this.current = binding;
    if (mode !== 'review') this.renewed = binding;
    this.selectedScopes = this.preselected(binding);
    // The page around it can open the window too.
    this.change.markForCheck();
    // The first field of the new content gets the focus, so the content has to be there.
    this.dialog().openAfterRender();
  }

  /** From the choice of how to connect to the form. Its first field gets the focus, because the pressed button goes away. */
  protected useToken() {
    this.mode = 'connect';
    this.error.set('');
    afterNextRender(
      () => this.element.nativeElement.querySelector<HTMLElement>('dialog [autofocus]')?.focus(),
      { injector: this.injector },
    );
  }

  /** A Jira token lists its projects, so the person chooses from them instead of entering keys. */
  choosesProjects({ provider, method }: Binding) {
    return provider === 'jira' && method === 'token';
  }
  /** What is ticked at first. A new token keeps the connected projects, and a single one needs no choice. */
  private preselected(account?: Binding): string[] {
    if (!account) return [];
    const { scopes, pending, truncated, method } = account;
    if (!pending) return scopes.slice();
    if (this.choosesProjects(account) && scopes.length > 1)
      return this.replaced(account)?.scopes.filter((s) => truncated || scopes.includes(s)) ?? [];
    if (method === 'signin' && !this.simulated()) return [];
    const taken = this.store.taken(account);
    return scopes.filter((s) => !taken.has(s));
  }
  /** The connected account that a new token or sign-in belongs to. */
  private replaced({ replaces }: Binding) {
    return this.store.bindings().find((b) => b.id === replaces);
  }
  /** The connection of somebody who adds an account that is there already. */
  protected known(account: Binding) {
    return !!this.replaced(account) && account.replaces !== this.renewed?.id;
  }

  toggle(scope: string) {
    if (this.busy() || !this.current?.scopes.includes(scope)) return;
    if (this.store.taken(this.current).has(scope)) return;
    if (this.selectedScopes.length >= 20 && !this.selectedScopes.includes(scope)) return;
    this.selectedScopes = this.selectedScopes.includes(scope)
      ? this.selectedScopes.filter((s) => s !== scope)
      : [...this.selectedScopes, scope];
  }

  async confirm() {
    if (this.busy() || this.waiting() || this.mode === 'choose') return;
    if (this.mode === 'review' && (!this.selectedScopes.length || this.selectedScopes.length > 20))
      return;
    this.busy.set(true);
    this.error.set('');
    try {
      if (this.mode === 'connect') {
        const provider = this.selected.id;
        const jira = provider === 'jira';
        await this.store.configure('integration.begin', {
          ...(this.renewed && { id: this.renewed.id }),
          provider,
          host: jira ? siteOf(this.host) : this.host.trim().toLowerCase(),
          scope: jira ? '' : this.scope.trim(),
          email: this.email.trim(),
          token: this.token.trim(),
        });
        this.token = '';
        this.current = this.store
          .pending()
          .find((b) => b.provider === provider && b.method !== 'signin');
        if (!this.current) throw new Error('Sign-in expired. Enter your token again.');
        this.selectedScopes = this.preselected(this.current);
        this.mode = 'review';
      } else if (this.current) {
        const news = this.news(this.current);
        if (this.mode === 'disconnect')
          await this.store.configure('integration.disconnect', { id: this.current.id });
        else
          await this.store.configure('integration.result', {
            id: this.current.id,
            scopes: this.choosesProjects(this.current)
              ? this.selectedScopes
              : this.current.scopes.filter((scope) => this.selectedScopes.includes(scope)),
          });
        this.current = undefined;
        if (this.lifetime.destroyed) return;
        this.dialog().close();
        this.announcer.announce(news);
      }
    } catch (e) {
      this.error.set(this.problem(e));
      if (this.dropped(e)) this.mode = 'connect';
    } finally {
      this.busy.set(false);
    }
  }

  /** The person took so long to confirm that the core does not use the new token any more. */
  private dropped(e: unknown) {
    const { pending, method } = this.current ?? {};
    return this.mode === 'review' && pending && method !== 'signin' && hasError(e, 'EXPIRED');
  }

  /** The general messages send a person with a refused token to this very window. */
  private problem(e: unknown) {
    if (this.dropped(e))
      return 'GateRook keeps an unconfirmed token for only five minutes. Enter it again.';
    if (this.mode === 'review' && this.choosesProjects(this.current!) && hasError(e, 'DENIED'))
      return 'Access denied. Check that your account can open every selected project.';
    if (this.mode !== 'connect') return failure(e);
    const jira = this.selected.id === 'jira';
    if (hasError(e, 'INVALID_INPUT'))
      return 'This is not a token. Copy the whole token, without anything else.';
    if (hasError(e, 'AUTH_REQUIRED'))
      return jira
        ? 'Atlassian did not accept this email and token. Enter the email of the account that has the token, and use a token without scopes.'
        : 'GitHub did not accept this token. Check that it is complete and has not expired.';
    if (jira && hasError(e, 'DENIED'))
      return 'Access denied. Check the site, and that your account can open a project there.';
    return failure(e);
  }

  /** What a person hears when the window closes. The page behind it shows the same. */
  private news(account: Binding) {
    const { pending, method } = account;
    const { label, name, noun } = this.selected;
    if (this.mode === 'disconnect') return label + ' disconnected';
    if (!pending) return `${name} ${noun} updated`;
    const before = this.replaced(account);
    const replaced = method !== 'signin' && before && before.method !== 'signin';
    return replaced ? name + ' token replaced' : label + ' connected';
  }

  dismiss() {
    void this.cancel();
    this.dialog().close();
  }

  async cancel() {
    const account = this.current;
    this.current = undefined;
    this.token = '';
    if (this.waiting() || (account?.pending && account.method === 'signin')) {
      ++this.attempt;
      this.waiting.set(false);
      this.busy.set(true);
      try {
        await this.store.configure(
          'integration.cancel',
          { provider: this.selected.id },
          () => !this.lifetime.destroyed,
        );
      } catch (e) {
        this.store.error.set(failure(e));
      } finally {
        this.busy.set(false);
      }
    } else if (account?.pending) {
      void this.store
        .configure('integration.disconnect', { id: account.id })
        .catch((e) => this.store.error.set(failure(e)));
    }
  }
}
