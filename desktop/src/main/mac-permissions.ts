// The two permissions of macOS that the use of apps needs. A window of the helper leads the person to them, and only the
// person gives them in System Settings. They let no agent use anything.
import { execFile } from 'node:child_process';

export interface Permissions {
  /** Accessibility, which newer systems call Window control. */
  readonly control: boolean;
  readonly screen: boolean;
}

export class MacPermissions {
  private readonly helper: string;
  private review?: AbortController;
  private known?: { at: number; state: Promise<Permissions> };

  constructor(helper: string) {
    this.helper = helper;
  }

  /** A program can keep the answer from before a change, so every check starts a new one. */
  state(fresh = false): Promise<Permissions> {
    if (this.known && !fresh && performance.now() - this.known.at < 1500) return this.known.state;
    const state = this.digit().then((digit) => ({ screen: (digit & 1) !== 0, control: (digit & 2) !== 0 }));
    this.known = { at: performance.now(), state };
    return state;
  }

  private digit(signal?: AbortSignal): Promise<number> {
    return new Promise((resolve) => {
      execFile(this.helper, ['--permissions', String(process.pid)], { signal, timeout: 5000, maxBuffer: 1024 }, (error, stdout) =>
        resolve(!error && /^[0-3]$/.test(stdout) ? Number(stdout) : 0),
      );
    });
  }

  /** Opens the window that leads to System Settings, and tells what macOS allows afterwards. */
  async open(): Promise<Permissions> {
    if (this.review) throw new Error('BUSY');
    const review = (this.review = new AbortController());
    try {
      await new Promise<void>((resolve, reject) => {
        const child = execFile(
          this.helper,
          ['--review', String(process.pid)],
          { signal: review.signal, timeout: 600_000, maxBuffer: 1024 },
          // Closing it is an answer too. What counts is what macOS says then.
          (error) => (error && error.code !== 1 ? reject(new Error('UNAVAILABLE')) : resolve()),
        );
        const closed = new AbortController();
        child.once('close', () => closed.abort());
        child.stdin!.on('error', () => closed.abort());
        void this.tell(child.stdin!, AbortSignal.any([review.signal, closed.signal]));
      });
    } finally {
      this.review = undefined;
    }
    return this.state(true);
  }

  /** The open window can't see a change by itself. */
  private async tell(input: NodeJS.WritableStream, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await new Promise((done) => setTimeout(done, 1000));
      const digit = await this.digit(signal);
      if (!signal.aborted) input.write(String(digit));
    }
  }

  cancel(): void {
    this.review?.abort();
  }
}
