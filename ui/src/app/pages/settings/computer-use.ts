import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { ComputerUseAction, ComputerUseStatus, DesktopBridge, desktopErrorText } from '../../core/desktop/desktop-bridge';

/** The switch reflects the saved preference even when macOS has since withdrawn screen access. */
@Component({
  selector: 'gw-computer-use',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-stack gw-stack--sm', '(window:focus)': "request('status')" },
  template: `
    <div class="gw-switch">
      <input #toggle class="gw-switch__input" type="checkbox" role="switch" id="st-computer-use"
        [checked]="enabled()" [attr.aria-disabled]="disabled() ? 'true' : null"
        [attr.aria-busy]="pending() ? 'true' : null" aria-describedby="st-computer-use-hint"
        (change)="toggle.checked = enabled(); request(enabled() ? 'disable' : 'enable')">
      <span class="gw-switch__control" aria-hidden="true"></span>
      <label class="gw-switch__label" for="st-computer-use">Computer Use</label>
      <p class="gw-switch__hint" id="st-computer-use-hint">
        You choose one display and approve each screenshot before GateRook shares it with the task agent and its model provider.
        <span role="status">
          @if (failure()) {
            <span class="gw-fg-warning">{{ failure() }}</span>
          } @else if (changing()) {
            @if (pending() === 'disable') { Turning off Computer Use… } @else { Waiting for macOS permissions… }
          } @else if (!status()) {
            Checking permissions…
          } @else if (!browserEnabled()) {
            Turn on Browser for task agents to use this feature.
          } @else if (status() === 'needs-access') {
            <span class="gw-fg-warning">Allow Screen Recording in macOS to share screenshots.</span>
          }
        </span>
      </p>
    </div>
    @if (failure() || (enabled() && browserEnabled())) {
      <div class="gw-settings-layout__inline">
        @if (failure()) {
          <button class="gw-btn gw-btn--sm" type="button" (click)="request('status')">Try again</button>
        } @else {
          <button class="gw-btn gw-btn--sm" type="button" [attr.aria-disabled]="changing() ? 'true' : null"
            (click)="request('review')">Review permissions…</button>
        }
      </div>
    }
  `,
})
export class GwComputerUse {
  readonly browserEnabled = input.required<boolean>();
  private readonly desktop = inject(DesktopBridge);
  protected readonly status = signal<ComputerUseStatus | null>(null);
  protected readonly pending = signal<ComputerUseAction | null>(null);
  protected readonly failure = signal('');
  protected readonly enabled = computed(() => this.status() === 'on' || this.status() === 'needs-access');
  protected readonly changing = computed(() => !!this.pending() && this.pending() !== 'status');
  protected readonly disabled = computed(() => !this.status() || this.changing() || (!this.enabled() && !this.browserEnabled()));
  private revision = 0;

  constructor() {
    void this.request('status');
  }

  protected async request(action: ComputerUseAction): Promise<void> {
    if (this.changing() || (action === 'status' && this.pending())) return;
    if ((action === 'enable' || action === 'review') && !this.browserEnabled()) return;
    // Returning from System Settings may start a check just before the person changes the switch.
    const revision = ++this.revision;
    this.pending.set(action);
    this.failure.set('');
    try {
      const state = await this.desktop.computerUse(action);
      if (revision === this.revision) this.status.set(state);
    } catch (error) {
      if (revision === this.revision) this.failure.set(desktopErrorText(error, 'GateRook could not check Computer Use permissions.'));
    } finally {
      if (revision === this.revision) this.pending.set(null);
    }
  }
}
