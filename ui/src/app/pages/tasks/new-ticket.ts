import { DestroyRef, Injectable, ViewContainerRef, inject } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { DevelopmentStore } from '../../core/stores/development.store';
import { DialogStack } from '../../kit/dialog';
import { ToastService } from '../../kit/toast.service';
import type { GwNewIssue } from './new-issue';

/** The palette uses the current page's dialog (and list refresh) or loads one for the duration of this opening. */
@Injectable({ providedIn: 'root' })
export class NewTicket {
  private readonly store = inject(DevelopmentStore);
  private readonly toasts = inject(ToastService);
  private readonly dialogs = inject(DialogStack);
  private readonly router = inject(Router);
  private current?: GwNewIssue;

  register(dialog: GwNewIssue, owner: DestroyRef): void {
    this.current = dialog;
    owner.onDestroy(() => {
      if (this.current === dialog) this.current = undefined;
    });
  }

  async open(host: ViewContainerRef): Promise<void> {
    const page = this.router.lastSuccessfulNavigation();
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    try {
      if (!this.store.connections()) await this.store.load();
      if (page !== this.router.lastSuccessfulNavigation() || this.dialogs.top()) return;
      if (!this.store.connections()?.length) {
        const failed = this.store.trackersError();
        this.toasts.show({
          tone: failed ? 'danger' : 'info',
          title: failed ? 'Ticket systems didn’t load' : 'Connect a ticket system first',
          actions: [{ label: 'Ticket systems', route: this.router.createUrlTree(['/tasks/trackers']) }],
        });
        return;
      }
      if (!this.store.runs()) void this.store.loadRuns();
      if (this.current) {
        this.current.open(opener);
        return;
      }
      const { GwNewIssue } = await import('./new-issue');
      if (page !== this.router.lastSuccessfulNavigation() || this.dialogs.top() || this.current) return;
      const ref = host.createComponent(GwNewIssue);
      const navigation = this.router.events.subscribe(event => {
        if (event instanceof NavigationEnd) ref.destroy();
      });
      ref.onDestroy(() => navigation.unsubscribe());
      ref.instance.closed.subscribe(() => ref.destroy());
      ref.changeDetectorRef.detectChanges();
      if (!ref.instance.open(opener)) ref.destroy();
    } catch {
      this.toasts.show({ tone: 'danger', title: 'New ticket didn’t open', body: 'Try again.' });
    }
  }
}
