import type { WebContents } from 'electron';

/** The result of the tab's main navigation. Chromium also finishes loading its blank network error page. */
export class RunBrowserLoad {
  private readonly contents: WebContents;
  private pending?: { url: string };
  error?: number;

  constructor(contents: WebContents) {
    this.contents = contents;
    // did-navigate covers the main frame only, including HTTP errors with an empty body.
    contents.on('did-navigate', (_event, _url, status) => {
      this.error = status >= 400 && status < 600 ? status : undefined;
    });
    contents.on('did-fail-load', (_event, code, _description, _url, main) => {
      // ERR_ABORTED is normal when a second navigation supersedes the first.
      if (main && code !== -3) this.error = code;
    });
  }

  async open(url: string): Promise<void> {
    const request = { url };
    this.pending = request;
    try {
      await this.contents.loadURL(url);
    } finally {
      if (this.pending === request) this.pending = undefined;
    }
  }

  get waitingUrl(): string | undefined {
    // Keep a working document visible while a link opens. Replace a previous error with progress on retry.
    if (!this.pending && this.error === undefined) return undefined;
    if (this.contents.isDestroyed() || !this.contents.isWaitingForResponse()) return undefined;
    return this.pending?.url ?? this.contents.getURL();
  }

  reload(): void {
    const waiting = this.waitingUrl;
    const retry = waiting && this.pending;
    // Chromium can ignore a duplicate navigation while the first one is pending.
    if (waiting) this.contents.stop();
    // Before the first response, reload() would load the previous document (often about:blank).
    // Only retry an address opened explicitly by GateRook. Leave form submissions to Chromium.
    if (retry) void this.open(retry.url).catch(() => undefined);
    else this.contents.reload();
  }
}
