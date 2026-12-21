import { DatePipe } from '@angular/common';
import { Component, inject, input, output, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { Binding, Provider, TicketsStore, failure, providers } from './tickets-store';

@Component({
  selector: 'gw-ticket-settings',
  host: { style: 'display:contents' },
  imports: [DatePipe, FormsModule, GwDialog, GwIcon],
  templateUrl: './ticket-settings.html',
})
export class TicketSettings {
  readonly store = inject(TicketsStore);
  readonly compact = input(false);
  readonly simulated = input(false);
  readonly browserAuth = input(false);
  readonly unavailable = 'Browser sign-in is unavailable. Use a token instead.';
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
    if (!this.browserAuth() || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await this.store.configure('integration.begin', { provider, method: 'signin' });
      const pending = this.proposal(provider);
      if (!pending) throw new Error('Sign-in expired. Sign in again.');
      this.open(provider, 'review', pending);
    } catch (error) {
      this.open(provider, 'choose');
      this.error.set(failure(error));
    } finally {
      this.busy.set(false);
    }
  }
  readonly browse = output<void>();
  readonly settings = output<void>();
  readonly providers = providers;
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
    if (!this.store.ready()) void this.store.refresh();
  }

  find(provider: Provider) {
    return this.store.bindings().find((b) => b.provider === provider);
  }
  proposal(provider: Provider) {
    return this.store.pending().find((b) => b.provider === provider);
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
    this.selectedScopes = binding?.scopes.slice() ?? [];
    this.dialog().open();
  }

  toggle(scope: string) {
    this.selectedScopes = this.selectedScopes.includes(scope)
      ? this.selectedScopes.filter((s) => s !== scope)
      : [...this.selectedScopes, scope];
  }

  async confirm() {
    if (this.busy()) return;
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
        this.current = this.proposal(provider);
        if (!this.current) throw new Error('Sign-in expired. Enter your token again.');
        this.selectedScopes = this.current.scopes.slice();
        this.mode = 'review';
      } else if (this.current) {
        if (this.mode === 'disconnect')
          await this.store.configure('integration.disconnect', { id: this.current.id });
        else
          await this.store.configure('integration.result', {
            id: this.current.id,
            scopes: this.selectedScopes,
          });
        this.current = undefined;
        this.dialog().close();
      }
    } catch (e) {
      this.error.set(failure(e));
    } finally {
      this.busy.set(false);
    }
  }

  cancel() {
    if (this.current?.pending)
      void this.store
        .configure('integration.disconnect', { id: this.current.id })
        .catch((e) => this.store.error.set(failure(e)));
    this.current = undefined;
  }
}
