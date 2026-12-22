import type { WebContents } from 'electron';

/** The result of the tab's main navigation. Chromium also finishes loading its blank network error page. */
export class RunBrowserLoad {
  private readonly contents: WebContents;
  private pending?: { url: string };
  private readonly imports: Array<(url: URL) => boolean> = [];
  error?: number;
  /** The name of a failure without any answer, such as ERR_CONNECTION_REFUSED. */
  reason = '';

  constructor(contents: WebContents) {
    this.contents = contents;
    // did-navigate covers the main frame only, including HTTP errors with an empty body.
    contents.on('did-navigate', (_event, _url, status) => {
      this.pending = undefined;
      this.error = status >= 400 && status < 600 ? status : undefined;
      this.reason = '';
    });
    contents.on('did-fail-load', (_event, code, description, _url, main) => {
      // ERR_ABORTED is normal when a second navigation supersedes the first.
      if (!main || code === -3) return;
      this.error = code;
      this.reason = /^ERR_\w{1,60}$/.test(description) ? description : 'ERR_FAILED';
    });
    contents.on('did-stop-loading', () => this.refreshIfReady());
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
    if (this.contents.isDestroyed()) return undefined;
    // The document comes a moment after the response. Until then a new tab has no address of its own.
    if (this.pending && this.contents.isLoadingMainFrame()) return this.pending.url;
    // Keep a working document visible while a link opens. Replace a previous error with progress on retry.
    if (this.error === undefined || !this.contents.isWaitingForResponse()) return undefined;
    return this.contents.getURL();
  }

  /** Never interrupt a navigation or refresh the page it is leaving. Check the final address and current access. */
  refreshAfterImport(allowed: (url: URL) => boolean): void {
    this.imports.push(allowed);
    this.refreshIfReady();
  }

  private refreshIfReady(): void {
    if (!this.imports.length || this.contents.isDestroyed() || this.contents.isLoadingMainFrame()) return;
    const imports = this.imports.splice(0);
    const url = URL.parse(this.contents.getURL());
    if (url && (url.protocol === 'http:' || url.protocol === 'https:') && imports.some(allowed => allowed(url))) {
      this.contents.reloadIgnoringCache();
    }
  }

  reload(): void {
    const waiting = this.waitingUrl;
    const retry = waiting && this.pending;
    // Chromium can ignore a duplicate navigation while the first one is pending.
    if (waiting) this.contents.stop();
    // Before the first document, reload() would load the previous one (often about:blank).
    // Only retry an address opened explicitly by GateRook. Leave form submissions to Chromium.
    if (retry) void this.open(retry.url).catch(() => undefined);
    else this.contents.reload();
  }
}
