import { DatePipe } from '@angular/common';
import {
  ChangeDetectorRef,
  Component,
  DestroyRef,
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
import {
  Binding,
  Provider,
  TicketsStore,
  accountName,
  failure,
  hasError,
  providers,
} from './tickets-store';

@Component({
  selector: 'gw-ticket-settings',
  imports: [DatePipe, FormsModule, GwDialog, GwIcon],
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
  readonly permissions = {
    jira: 'Atlassian grants offline access to read and update Jira work and read users, projects, boards and sprints.',
    github:
      'GitHub grants profile access and full access to public and private repositories (repo). For narrower access, use a fine-grained token.',
  };
  readonly waiting = signal(false);
  private readonly lifetime = inject(DestroyRef);
  private readonly announcer = inject(Announcer);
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
  async signIn(provider: Provider) {
    if (!this.browserAuth() || this.busy() || this.waiting()) return;
    const id = ++this.attempt;
    const valid = () => id === this.attempt && !this.lifetime.destroyed;
    this.waiting.set(true);
    try {
      const login = this.store.configure(
        'integration.begin',
        { provider, method: 'signin' },
        valid,
      );
      this.open(provider, 'choose');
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
  host = '';
  email = '';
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

  find(provider: Provider) {
    return this.store.bindings().find((b) => b.provider === provider);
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
    this.open(provider, this.browserAuth() ? 'choose' : 'connect');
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
    this.current = binding;
    this.selectedScopes =
      binding?.pending && binding.method === 'signin' && !this.simulated()
        ? []
        : (binding?.scopes.slice() ?? []);
    // The page around it can open the window too.
    this.change.markForCheck();
    this.dialog().open();
  }

  toggle(scope: string) {
    if (this.busy() || !this.current?.scopes.includes(scope)) return;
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
        await this.store.configure('integration.begin', {
          provider,
          host: this.host.trim().toLowerCase(),
          scope: this.scope.trim(),
          email: this.email.trim(),
        });
        this.current = this.store
          .pending()
          .find((b) => b.provider === provider && b.method !== 'signin');
        if (!this.current) throw new Error('Sign-in expired. Enter your token again.');
        this.selectedScopes = this.current.scopes.slice();
        this.mode = 'review';
      } else if (this.current) {
        const news = this.news(this.current);
        if (this.mode === 'disconnect')
          await this.store.configure('integration.disconnect', { id: this.current.id });
        else
          await this.store.configure('integration.result', {
            id: this.current.id,
            scopes: this.current.scopes.filter((scope) => this.selectedScopes.includes(scope)),
          });
        this.current = undefined;
        if (this.lifetime.destroyed) return;
        this.dialog().close();
        this.announcer.announce(news);
      }
    } catch (e) {
      this.error.set(failure(e));
    } finally {
      this.busy.set(false);
    }
  }

  /** What a person hears when the window closes. The page behind it shows the same. */
  private news({ provider, pending, method }: Binding) {
    const { label, name, noun } = this.selected;
    if (this.mode === 'disconnect') return label + ' disconnected';
    if (!pending) return `${name} ${noun} updated`;
    const before = this.find(provider);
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
