import { execFile } from 'node:child_process';
import { ToolError } from './run-browser-cdp.ts';
import { captureRunScreen } from './run-window.ts';

type Status = 'on' | 'off' | 'needs-access';

/** Main owns the preference. Only the native window can grant access or choose a display. */
export class ComputerUse {
  private readonly helper: string;
  private readonly enabled: () => boolean;
  private readonly save: (on: boolean) => void;
  private setup?: AbortController;
  private active = new AbortController();

  constructor(helper: string, enabled: () => boolean, save: (on: boolean) => void) {
    this.helper = helper;
    this.enabled = enabled;
    this.save = save;
  }

  cancel(): void {
    this.setup?.abort();
    this.active.abort();
    this.active = new AbortController();
  }

  async settings(action: unknown): Promise<Status> {
    if (process.platform !== 'darwin') throw new Error('Computer Use requires macOS.');
    if (action === 'disable') {
      this.cancel();
      this.save(false);
      return 'off';
    }
    if (action === 'status') {
      if (!this.enabled()) return 'off';
      const ready = await this.native('--screen-access', this.active.signal);
      return this.enabled() ? (ready ? 'on' : 'needs-access') : 'off';
    }
    if (action !== 'enable' && action !== 'review') throw new Error('Unknown Computer Use action.');
    if (action === 'review' && !this.enabled()) throw new Error('Computer Use is off.');
    if (this.setup) throw new Error('Finish setting up Computer Use first.');
    const setup = this.setup = new AbortController();
    try {
      const done = await this.native(action === 'enable' ? '--enable' : '--review', setup.signal);
      if (setup.signal.aborted) throw new Error('Computer Use setup was cancelled.');
      if (!done) return this.settings('status');
      if (action === 'enable') this.save(true);
      return 'on';
    } finally {
      this.setup = undefined;
    }
  }

  private native(action: '--enable' | '--review' | '--screen-access', signal: AbortSignal): Promise<boolean> {
    const check = action === '--screen-access';
    return new Promise((resolve, reject) => {
      execFile(this.helper, [action, String(process.pid)], {
        signal, timeout: check ? 5_000 : 600_000, maxBuffer: 1024,
      }, (error, stdout) => {
        // These modes never return data. A cancel, missing grant or failure cannot turn the switch on.
        if (!stdout && !signal.aborted && !error) resolve(true);
        else if (!stdout && !signal.aborted && error?.code === (check ? 2 : 1)) resolve(false);
        else reject(new Error('GateRook could not check macOS permissions. Try again.'));
      });
    });
  }

  async capture(runId: string, signal: AbortSignal, taskLabel?: string, expiresAtMs = Date.now() + 115_000) {
    if (!this.enabled()) throw new ToolError('not_granted', 'Turn on Computer Use in GateRook Settings under General.');
    const grant = AbortSignal.any([signal, this.active.signal]);
    const image = await captureRunScreen(this.helper, runId, grant, expiresAtMs, taskLabel);
    if (grant.aborted || !this.enabled()) throw new ToolError('cancelled', 'Screen sharing ended.');
    return { text: 'One screenshot shared by the person.', mime: 'image/jpeg', image };
  }
}
