import { execFile } from 'node:child_process';
import { ToolError } from './run-browser-cdp.ts';
import { ComputerApps, runningApps } from './computer-apps.ts';
import { captureRunScreen, manageRunWindow, windowAction } from './run-window.ts';
import type { SafeStorageLike } from './safe-storage.ts';

type Status = 'on' | 'off' | 'needs-access';
type Permission = 'screen' | 'control';
type Panel = '--enable' | '--review' | '--task-screen' | '--task-control';

/** Main owns the preference. macOS permissions and chat approval for the selected app are independent. */
export class ComputerUse {
  readonly apps: ComputerApps;
  private readonly helper: string;
  private readonly enabled: () => boolean | undefined;
  private readonly save: (on: boolean) => void;
  private readonly changed: (runId: string) => void;
  /** Each chat shows its most recent missing permission first. The other one stays independent. */
  private readonly declined = new Map<string, Permission[]>();
  private setup?: { controller: AbortController; runId?: string };
  private active = new AbortController();

  constructor(helper: string, enabled: () => boolean | undefined, save: (on: boolean) => void,
              changed: (runId: string) => void = () => {}, storage?: { home: string; safe: SafeStorageLike }) {
    this.apps = new ComputerApps(changed, storage);
    this.helper = helper;
    this.enabled = enabled;
    this.save = save;
    this.changed = changed;
  }

  cancel(): void {
    this.apps.clear();
    this.setup?.controller.abort();
    this.active.abort();
    this.active = new AbortController();
  }

  pending(runId: string): Permission | null {
    return this.declined.get(runId)?.[0] ?? null;
  }

  private resolved(runId: string, permission: Permission): void {
    const requests = this.declined.get(runId);
    if (!requests?.includes(permission)) return;
    if (requests.length === 1) this.declined.delete(runId);
    else this.declined.set(runId, requests.filter(p => p !== permission));
    this.changed(runId);
  }

  forget(runId: string): void {
    this.apps.release(runId);
    if (this.setup?.runId === runId) this.setup.controller.abort();
    if (this.declined.delete(runId)) this.changed(runId);
  }

  clear(): void {
    this.apps.clear();
    for (const id of this.declined.keys()) this.forget(id);
  }

  /** Only a live desktop request can start automatic setup. A refusal leaves a user action in that chat. */
  async prepare(runId: string, permission: Permission, lease: AbortSignal): Promise<void> {
    if (this.setup) throw new ToolError('busy', 'Finish setting up Computer Use first.');
    const signal = AbortSignal.any([lease, this.active.signal]);
    const check = permission === 'screen' ? '--screen-access' : '--control-access';
    if (this.enabled() !== false && await this.native(check, signal)) {
      this.resolved(runId, permission);
      return;
    }
    if (signal.aborted) throw new ToolError('cancelled', 'The task request ended.');
    // Missing configuration means first use. An explicit off must never raise an automatic panel.
    const requests = this.declined.get(runId) ?? [];
    if (!requests.length && this.enabled() !== false && await this.taskPanel(runId, permission, signal)) return;
    if (requests[0] !== permission) {
      this.declined.set(runId, [permission, ...requests.filter(p => p !== permission)]);
      this.changed(runId);
    }
    throw new ToolError('not_granted', 'The person can choose Grant access in this task chat. Wait for them to retry.');
  }

  /** A click may reopen setup. It never replays the operation that asked for access. */
  async retry(runId: string): Promise<void> {
    const permission = this.pending(runId);
    if (!permission) throw new Error('This task has no pending access request.');
    if (await this.taskPanel(runId, permission, this.active.signal)) this.resolved(runId, permission);
  }

  private async taskPanel(runId: string, permission: Permission, signal: AbortSignal): Promise<boolean> {
    const panel = permission === 'screen' ? '--task-screen' : '--task-control';
    const done = await this.open(panel, signal, runId);
    if (signal.aborted) throw new ToolError('cancelled', 'The task request ended.');
    if (done && !this.enabled()) this.save(true);
    return done;
  }

  async settings(action: unknown): Promise<Status> {
    if (process.platform !== 'darwin') throw new Error('Computer Use requires macOS.');
    if (action === 'disable') {
      this.cancel();
      this.clear();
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
    const done = await this.open(action === 'enable' ? '--enable' : '--review', this.active.signal);
    if (!done) return this.settings('status');
    if (action === 'enable') this.save(true);
    for (const id of this.declined.keys()) this.resolved(id, 'screen');
    return 'on';
  }

  private async open(panel: Panel, signal: AbortSignal, runId?: string): Promise<boolean> {
    if (this.setup) throw new ToolError('busy', 'Finish setting up Computer Use first.');
    const controller = new AbortController();
    this.setup = { controller, runId };
    const active = AbortSignal.any([signal, controller.signal]);
    try {
      if (!await this.native(panel, active)) return false;
      // Continue expresses intent. Verify the actual capability again before saving it or clearing a refusal.
      return await this.native(panel === '--task-control' ? '--control-access' : '--screen-access', active);
    } finally {
      this.setup = undefined;
    }
  }

  private native(action: Panel | '--screen-access' | '--control-access', signal: AbortSignal): Promise<boolean> {
    const check = action === '--screen-access' || action === '--control-access';
    return new Promise((resolve, reject) => {
      const child = execFile(this.helper, [action, String(process.pid)], {
        signal, timeout: check ? 5_000 : 600_000, maxBuffer: 1024,
      }, (error, stdout) => {
        // These modes never return data. A cancel, missing grant or failure cannot turn the switch on.
        if (signal.aborted) reject(new ToolError('cancelled', 'Computer Use setup was cancelled.'));
        else if (!stdout && !error) resolve(true);
        else if (!stdout && error?.code === (check ? 2 : 1)) resolve(false);
        else reject(new Error('GateRook could not check macOS permissions. Try again.'));
      });
      if (!check && child.stdin) {
        const updates = new AbortController();
        child.once('close', () => updates.abort());
        child.stdin.on('error', () => updates.abort());
        this.refreshPanel(child.stdin, AbortSignal.any([signal, updates.signal]));
      }
    });
  }

  // A running panel can keep the permission state from before the person changed System Settings.
  // Use the same signed helper as the next action, launched directly by the verified desktop.
  private refreshPanel(input: NodeJS.WritableStream, signal: AbortSignal): void {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) return;
      execFile(this.helper, ['--permissions', String(process.pid)], { signal, timeout: 5000, maxBuffer: 1024 },
        (error, stdout) => {
          if (signal.aborted) return;
          input.write(!error && /^[0-3]$/.test(stdout) ? stdout : '0');
          this.refreshPanel(input, signal);
        });
    }, 1000);
    const cancel = () => clearTimeout(timer);
    signal.addEventListener('abort', cancel, { once: true });
  }

  /** A lease ends one operation. The independent session signal ends every app grant for this agent. */
  async perform(runId: string, scope: string, args: Record<string, unknown>, lease: AbortSignal,
                expiresAtMs: number, taskLabel: string, available: () => boolean) {
    const { action, description, app, button } = windowAction(args);
    const signal = AbortSignal.any([lease, this.apps.begin(runId, scope), this.active.signal]);
    const check = (current: AbortSignal) => {
      if (current.aborted || this.enabled() === false || !available() || Date.now() >= expiresAtMs) {
        throw new ToolError('cancelled', 'The task request ended.');
      }
    };
    await this.prepare(runId, action === 'screenshot' ? 'screen' : 'control', signal);
    check(signal);
    const [apps] = await Promise.all([runningApps(this.helper, signal), this.apps.ready]);
    check(signal);
    const grant = await this.apps.authorize(runId, apps, app, description, signal, this.enabled() === true);
    check(grant.signal);
    // If macOS already granted access, the first explicit chat decision also opts in to Computer Use.
    if (this.enabled() === undefined) this.save(true);
    if (action === 'screenshot') {
      const image = await captureRunScreen(this.helper, grant.instance, runId, grant.signal, expiresAtMs, taskLabel);
      check(grant.signal);
      return { text: 'Screenshot of the approved application window.', mime: 'image/jpeg', image };
    }
    const text = await manageRunWindow(this.helper, grant.instance, runId, action, grant.signal, taskLabel, button, expiresAtMs);
    check(grant.signal);
    return { text };
  }
}
