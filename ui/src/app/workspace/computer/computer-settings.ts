import { Component, DestroyRef, inject, signal } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { AgentMark, agentName } from '../parts';
import { computer, levelWords, type ComputerState, type Permissions } from './computer';

/** The use of apps on a Mac: whether agents may ask, what macOS allows, and which apps are allowed for good. */
@Component({
  selector: 'gw-computer-settings',
  imports: [AgentMark, GwIcon],
  templateUrl: './computer-settings.html',
  host: { '[style.display]': '"contents"', '(window:focus)': 'read()' },
})
export class ComputerSettings {
  protected readonly state = signal<ComputerState | null>(null);
  protected readonly busy = signal(false);
  protected readonly problem = signal('');
  protected readonly levels = levelWords;
  protected readonly name = agentName;
  private alive = true;

  constructor() {
    inject(DestroyRef).onDestroy(() => (this.alive = false));
    void this.read();
  }
  /** What macOS allows can change in System Settings, and another window can answer a question. */
  protected async read() {
    if (this.busy()) return;
    try {
      const state = await computer<ComputerState | null>('settings');
      if (this.alive && !this.busy()) this.state.set(state);
    } catch {
      // Other systems have no use of apps, and the page has nothing to say about it.
    }
  }
  protected act(action: 'toggle' | 'forget', data: object) {
    return this.work(async () => this.state.set(await computer<ComputerState>(action, data)));
  }
  protected review() {
    return this.work(async () => {
      const permissions = await computer<Permissions>('permissions');
      this.state.update((s) => s && { ...s, permissions });
    });
  }
  private async work(change: () => Promise<void>) {
    if (this.busy()) return;
    this.busy.set(true);
    this.problem.set('');
    try {
      await change();
    } catch (e) {
      // Closing a window of the system is an answer, not a problem.
      const code = (e as { code?: string }).code ?? '';
      if (!['CANCELLED', 'BUSY'].includes(code)) this.problem.set('Could not change this. Try again.');
    } finally {
      if (this.alive) this.busy.set(false);
    }
  }
}
