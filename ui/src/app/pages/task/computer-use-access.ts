import { ChangeDetectionStrategy, Component, effect, inject, input, signal } from '@angular/core';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';

/** A local action supplied by the desktop. Chat text and agent replies cannot create a grant. */
@Component({
  selector: 'gw-computer-use-access',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (permission(); as access) {
      <div class="gw-alert gw-alert--info gw-alert--compact" role="status">
        <div class="gw-alert__content">
          <p class="gw-alert__title">Computer Use needs access</p>
          <p class="gw-alert__body">
            @if (access === 'screen') {
              Allow Screen Recording in macOS to share a screenshot. You approve each image separately.
            } @else {
              Allow window control in macOS to let the agent work with a window you choose.
            }
          </p>
          @if (failed()) { <p class="gw-alert__body">Couldn’t open permissions. Try again.</p> }
          <div class="gw-alert__actions">
            <button type="button" class="gw-btn gw-btn--sm" [disabled]="busy()"
              [attr.aria-busy]="busy() ? 'true' : null" (click)="request('grant')">Grant access</button>
          </div>
        </div>
      </div>
    } @else if (granted()) {
      <p class="gw-text-small gw-fg-muted" role="status">Access granted. Ask the agent to try again.</p>
    }
  `,
})
export class GwComputerUseAccess {
  readonly runId = input.required<string>();
  private readonly desktop = inject(DesktopBridge);
  protected readonly permission = signal<'screen' | 'control' | null>(null);
  protected readonly busy = signal(false);
  protected readonly failed = signal(false);
  protected readonly granted = signal(false);
  private revision = 0;

  constructor() {
    effect(cleanup => {
      if (!this.desktop.computerUseAvailable) return;
      const runId = this.runId();
      this.permission.set(null);
      this.granted.set(false);
      this.busy.set(false);
      const off = this.desktop.onComputerUseAccess(id => {
        if (id === runId && !this.busy()) void this.request('pending');
      });
      void this.request('pending');
      cleanup(() => { this.revision++; off(); });
    });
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
