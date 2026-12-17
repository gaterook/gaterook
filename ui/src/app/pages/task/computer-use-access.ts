import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal } from '@angular/core';
import { ComputerAppDecision, ComputerAppRequest, ComputerAppState } from '../../core/desktop/computer-apps';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { ActivationGuard } from '../../kit/activation-guard';

/** A local action supplied by the desktop. Chat text and agent replies cannot create a grant. */
@Component({
  selector: 'gw-computer-use-access',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-stack gw-stack--sm' },
  templateUrl: './computer-use-access.html',
})
export class GwComputerUseAccess {
  readonly runId = input.required<string>();
  private readonly desktop = inject(DesktopBridge);
  protected readonly permission = signal<'screen' | 'control' | null>(null);
  protected readonly busy = signal(false);
  protected readonly failed = signal(false);
  protected readonly granted = signal(false);
  private revision = 0;
  private readonly arm = inject(ActivationGuard).arm();
  private appRevision = 0;
  protected readonly apps = signal<ComputerAppState>({ pending: null, active: [] });
  protected readonly appBusy = signal(false);
  protected readonly appError = signal('');
  private readonly selected = signal('');
  protected readonly choice = computed(() => {
    const choices = this.apps().pending?.choices;
    return choices?.length === 1 ? choices[0] : choices?.find(app => app.id === this.selected());
  });

  constructor() {
    effect(cleanup => {
      if (!this.desktop.computerUseAvailable && !this.desktop.computerAppsAvailable) return;
      const runId = this.runId();
      this.permission.set(null);
      this.granted.set(false);
      this.busy.set(false);
      this.apps.set({ pending: null, active: [] });
      this.appError.set('');
      this.selected.set('');
      const off = this.desktop.onComputerUseAccess(id => {
        if (id !== runId) return;
        if (this.desktop.computerUseAvailable && !this.busy()) void this.request('pending');
        void this.refreshApps();
      });
      if (this.desktop.computerUseAvailable) void this.request('pending');
      void this.refreshApps();
      cleanup(() => { this.revision++; this.appRevision++; off(); });
    });
  }

  protected choose(id: string): void {
    this.selected.set(id);
    this.arm.reset();
  }

  protected decide(request: ComputerAppRequest, action: 'allow' | 'always' | 'deny'): void {
    if (this.appBusy() || !this.arm.ready() || request !== this.apps().pending) return;
    if (action === 'deny') {
      void this.refreshApps(['deny', this.runId(), request.token]);
      return;
    }
    const app = this.choice();
    if (app && (action !== 'always' || app.canRemember)) {
      void this.refreshApps([action, this.runId(), request.token, app.id]);
    }
  }

  protected stop(token: string): void {
    if (!this.appBusy()) void this.refreshApps(['stop', this.runId(), token]);
  }

  /** A replacement request, task change or desktop notification supersedes any earlier read. */
  protected async refreshApps(decision?: ComputerAppDecision): Promise<void> {
    if (!this.desktop.computerAppsAvailable) return;
    const revision = ++this.appRevision;
    this.appBusy.set(true);
    this.appError.set('');
    if (decision) {
      try {
        await this.desktop.computerAppDecision(...decision);
      } catch {
        if (revision === this.appRevision) this.appError.set('Couldn’t change app access. Try again.');
      }
      if (revision !== this.appRevision) return;
    }
    try {
      const state = await this.desktop.computerAppState(this.runId());
      if (revision !== this.appRevision) return;
      if (state.pending?.token !== this.apps().pending?.token) this.choose('');
      this.apps.set(state);
    } catch {
      if (revision !== this.appRevision) return;
      this.apps.update(state => ({ ...state, pending: null }));
      this.appError.set('Couldn’t check app access.');
    } finally {
      if (revision === this.appRevision) this.appBusy.set(false);
    }
  }

  protected async request(action: 'pending' | 'grant'): Promise<void> {
    const revision = ++this.revision;
    this.busy.set(action === 'grant');
    this.failed.set(false);
    try {
      const permission = await this.desktop.computerUseAccess(this.runId(), action);
      if (revision !== this.revision) return;
      this.permission.set(permission);
      this.granted.set(action === 'grant' && permission === null);
    } catch {
      if (revision !== this.revision || action !== 'grant') return;
      // Closing a run can revoke the pending request while the native window is open.
      const remaining = await this.desktop.computerUseAccess(this.runId(), 'pending').catch(() => null);
      if (revision === this.revision) {
        this.permission.set(remaining);
        this.failed.set(!!remaining);
      }
    } finally {
      if (revision === this.revision) this.busy.set(false);
    }
  }
}
