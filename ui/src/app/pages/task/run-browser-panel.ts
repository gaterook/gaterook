import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DevelopmentApi, RunBrowserView } from '../../core/api/development.api';
import {
  DesktopBridge,
  PaneRect,
  RunBrowserAction,
  RunBrowserPick,
  RunBrowserState,
} from '../../core/desktop/desktop-bridge';
import { GwIcon } from '../../kit/icons';
import { GwCookieImport } from '../settings/cookie-import.dialog';
import { ToastService } from '../../kit/toast.service';
import { openModal } from '../../kit/top-layer';
import { problem } from '../tasks/trackers.data';

/** The page's elements that `selector` matches; none where this browser doesn't know the selector. */
function all(selector: string): Element[] {
  try {
    return [...document.querySelectorAll(selector)];
  } catch {
    return [];
  }
}

/**
 * Whether main's page can't show over `pane` now, which would cover what this page shows: part of the pane is out of
 * sight, a modal dialog is open, or a menu, a tooltip, a dialog or a toast lies over it.
 */
export function paneCovered(pane: HTMLElement, r: DOMRect): boolean {
  // The native view is above the renderer. Park it until the divider releases the pointer.
  if (pane.closest('.gw-split--workspace[data-inspector-resizing]')) return true;
  const view = pane.closest('main')?.getBoundingClientRect();
  const bottom = Math.min(view?.bottom ?? innerHeight, innerHeight);
  const right = Math.min(view?.right ?? innerWidth, innerWidth);
  if (r.top < (view?.top ?? 0) - 1 || r.left < (view?.left ?? 0) - 1 || r.bottom > bottom + 1 || r.right > right + 1) return true;
  return openModal() !== null || [...all(':popover-open'), ...all('dialog[open]'), ...all('.gw-toast-region > *')].some((e) => {
    const o = e.getBoundingClientRect();
    return o.width > 0 && o.height > 0 && o.left < r.right && o.right > r.left && o.top < r.bottom && o.bottom > r.top;
  });
}

/**
 * A run's browser (docs/coding-agents.md §6.8): a column beside the conversation, which View in browser opens. Main
 * shows the run's page over the pane, scaled to fit; while something of this page lies over the pane, the page waits
 * aside. Collapse folds the column into a card and the agent's browser goes on in the background; Close browser ends
 * it, with its sign-ins and sites. Import cookies opens `GwCookieImport`: sign-ins from the person's own browser, which
 * every run's browser starts with.
 */
@Component({
  selector: 'gw-run-browser',
  imports: [GwIcon, GwCookieImport],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './run-browser-panel.html',
  host: { '[class.is-open]': 'open()', '[hidden]': '!open() && !current()' },
  styles: `
    :host { display: block; }
    :host([hidden]) { display: none; }
    :host(.is-open) { flex: 1 1 auto; min-block-size: 0; display: flex; flex-direction: column; }
    .run-browser { flex: 1 1 auto; min-block-size: 0; }
    .browser-toolbar {
      display: flex;
      align-items: center;
      gap: var(--gw-space-1);
      padding: var(--gw-space-3) var(--gw-space-4) var(--gw-space-2);
    }
    .browser-address { flex: 1 1 auto; min-inline-size: 0; display: flex; }
    .browser-address > input { flex: 1 1 auto; min-inline-size: 0; }
    .browser-tabs { display: flex; flex-wrap: wrap; gap: var(--gw-space-1); padding: 0 var(--gw-space-4) var(--gw-space-2); }
    .browser-tab { display: inline-flex; align-items: center; max-inline-size: 14rem; }
    .browser-tab > button:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .browser-note { padding: 0 var(--gw-space-4) var(--gw-space-2); }
    /* The page goes over this box: it must not scroll with anything. */
    .browser-pane {
      flex: 1 1 auto;
      min-block-size: 10rem;
      margin: 0 var(--gw-space-4) var(--gw-space-3);
      display: grid;
      place-items: center;
      padding: var(--gw-space-4);
      text-align: center;
      border: var(--gw-border-width-default) dashed var(--gw-color-border-subtle);
      border-radius: var(--gw-radius-md);
    }
    .browser-footer { justify-content: space-between; }
    .browser-lists { min-inline-size: 0; }
    .browser-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--gw-space-2); }
    .browser-servers { display: flex; flex-wrap: wrap; gap: var(--gw-space-1) var(--gw-space-3); margin: 0; padding: 0; list-style: none; }
    .browser-servers li { display: flex; align-items: center; gap: var(--gw-space-2); }
    .browser-sites { display: flex; flex-wrap: wrap; align-items: center; gap: var(--gw-space-2); min-inline-size: 0; }
    .browser-page { display: flex; align-items: center; gap: var(--gw-space-1-5); min-inline-size: 0; }
    .browser-page > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  `,
})
export class GwRunBrowser {
  protected readonly desktop = inject(DesktopBridge);
  protected readonly cookieImport = viewChild(GwCookieImport);
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  private readonly injector = inject(Injector);

  /** The run of the conversation, whose browser this is. */
  readonly runId = input.required<string>();
  readonly agent = input.required<string>();
  /** The person picked an element of the page with Select element: it goes into their message. */
  readonly picked = output<RunBrowserPick>();

  private readonly pane = viewChild<ElementRef<HTMLElement>>('pane');
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly reopen = viewChild<ElementRef<HTMLButtonElement>>('reopen');

  /** The column shows beside the conversation; folded, a card stands for it while the run has a page. */
  readonly open = signal(false);
  protected readonly state = signal<RunBrowserState | null>(null);
  protected readonly view = signal<RunBrowserView | null>(null);
  protected readonly busy = signal<string | null>(null);
  protected readonly current = computed(() => {
    const s = this.state();
    return s?.tabs.find((t) => t.id === s.current) ?? null;
  });

  private frame = 0;
  /** The run main shows in the pane, and where: what was sent last, so that an unchanged place isn't sent again. */
  private shown: string | null = null;
  private placed = '';
  private sentAt = 0;
  private sending = false;
  private failed = false;
  /** The tab View in browser asked for, selected once main shows the run. */
  private wantedTab = '';
  private viewAt = 0;

  constructor() {
    const offState = this.desktop.onRunBrowserState((s) => {
      if (s.runId !== this.runId()) return;
      // The agent opened its first page while the column is open: show it at once.
      if (!this.state()?.current && s.current) this.placed = '';
      this.state.set(s);
      // The agent at work: its sites and dev servers change too, and come at most every 2 seconds.
      if (this.open() && Date.now() - this.viewAt > 2000) void this.loadView(s.runId);
    });
    const offPick = this.desktop.onRunBrowserPick((p) => {
      if (p.runId === this.runId()) this.picked.emit(p);
    });
    // Another run's conversation: its browser, folded.
    effect(() => {
      const runId = this.runId();
      untracked(() => {
        this.collapse(false);
        this.state.set(null);
        this.view.set(null);
        void this.refresh(runId);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      offState();
      offPick();
      this.stop();
    });
  }

  /**
   * View in browser: the column opens at tab `tabId` of the run's browser, or at its current tab. The page at `url`
   * whose tab has closed, after 30 minutes unused or a restart of the app, opens again in a new tab: as an address the
   * person enters, it is theirs to use.
   */
  openAt(tabId = '', url = ''): void {
    const runId = this.runId();
    const tabs = this.state()?.tabs ?? [];
    const tab = tabs.find((t) => t.id === tabId) ?? (url ? tabs.find((t) => t.url === url) : undefined);
    this.wantedTab = tab?.id ?? tabId;
    // Only a web page opens again: about:blank or an error page has no address to go back to.
    void (!tab && /^https?:\/\//i.test(url) ? this.openAgain(runId, url) : this.loadView(runId));
    if (this.open()) {
      if (this.wantedTab && this.state()?.current !== this.wantedTab) this.placed = '';
      return;
    }
    this.open.set(true);
    this.frame = requestAnimationFrame(this.tick);
    afterNextRender(() => this.heading()?.nativeElement.focus(), { injector: this.injector });
  }

  /** The column folds into a card: the page leaves the window, the agent's browser goes on. */
  collapse(focus = true): void {
    if (!this.open()) return;
    this.open.set(false);
    this.stop();
    if (focus) afterNextRender(() => this.reopen()?.nativeElement.focus(), { injector: this.injector });
  }

  /** Each frame: where the pane is and whether anything lies over it; main hears of a change, and again every second. */
  private readonly tick = (): void => {
    this.frame = requestAnimationFrame(this.tick);
    const el = this.pane()?.nativeElement;
    if (!el || this.sending) return;
    const r = el.getBoundingClientRect();
    const rect: PaneRect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    const parked = paneCovered(el, r);
    const key = `${rect.x},${rect.y},${rect.width},${rect.height},${parked}`;
    const now = performance.now();
    // Again after a second: main takes the page away while the window shows a decision.
    if (key === this.placed && now - this.sentAt < 1000) return;
    this.placed = key;
    this.sentAt = now;
    void this.send(this.runId(), rect, parked);
  };

  private async send(runId: string, rect: PaneRect, parked: boolean): Promise<void> {
    this.sending = true;
    try {
      const s = await this.desktop.showRunBrowser(runId, rect, parked);
      this.failed = false;
      if (runId !== this.runId() || !this.open()) {
        // The column folded, or another run came, while main placed the page: it leaves again.
        void this.desktop.showRunBrowser(runId, null).catch(() => undefined);
        return;
      }
      this.shown = runId;
      this.state.set(s);
      const tab = this.wantedTab;
      this.wantedTab = '';
      if (tab && s && s.current !== tab && s.tabs.some((t) => t.id === tab)) void this.act('select-tab', tab);
    } catch (e) {
      // Once: the loop tries again every second.
      if (!this.failed) this.toasts.show({ tone: 'danger', title: 'The browser isn’t shown', body: e instanceof Error ? e.message : String(e) });
      this.failed = true;
    } finally {
      this.sending = false;
    }
  }

  private stop(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.placed = '';
    const shown = this.shown;
    this.shown = null;
    if (shown) void this.desktop.showRunBrowser(shown, null).catch(() => undefined);
  }

  /** What main has of the run's browser, without showing it: for the card while the column is folded. */
  private async refresh(runId: string): Promise<void> {
    try {
      const s = await this.desktop.showRunBrowser(runId, null);
      if (this.runId() === runId && !this.open()) this.state.set(s);
    } catch {
      // The card comes with the next change of the run's browser.
    }
  }

  protected async act(action: RunBrowserAction, value?: string): Promise<void> {
    const runId = this.runId();
    if (this.busy()) return;
    this.busy.set(action);
    try {
      const s = await this.desktop.runBrowserAction(runId, action, value);
      if (s && this.runId() === runId) this.state.set(s);
    } catch (e) {
      this.toasts.show({ tone: 'danger', title: 'The browser didn’t do that', body: e instanceof Error ? e.message : String(e) });
    } finally {
      this.busy.set(null);
    }
  }

  /** The address bar: the person opens a page themselves, in a tab of their own. */
  protected go(event: Event, address: string): void {
    event.preventDefault();
    if (address.trim()) void this.act('navigate', address.trim());
  }

  protected async revoke(site: string): Promise<void> {
    const runId = this.runId();
    if (this.busy()) return;
    this.busy.set(`revoke ${site}`);
    try {
      await this.api.revokeBrowserSite(runId, site);
      this.toasts.show({ title: 'Site removed', body: `${this.agent()} asks you again before it opens ${site}.` });
      await this.loadView(runId);
    } catch (e) {
      const p = problem(e, 'The site wasn’t removed');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.busy.set(null);
    }
  }

  protected async stopServer(serverId: string, name: string): Promise<void> {
    const runId = this.runId();
    if (this.busy()) return;
    this.busy.set(`stop ${serverId}`);
    try {
      await this.api.stopBrowserServer(runId, serverId);
      this.toasts.show({ title: 'Dev server stopped', body: `${name} and everything it started have stopped.` });
    } catch (e) {
      const p = problem(e, 'The dev server wasn’t stopped');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.busy.set(null);
      await this.loadView(runId);
    }
  }

  protected async closeBrowser(): Promise<void> {
    const runId = this.runId();
    if (this.busy()) return;
    this.busy.set('close');
    try {
      await this.api.closeBrowser(runId);
      this.collapse(false);
      this.state.set(null);
      this.view.set(null);
      this.toasts.show({ title: 'Browser closed', body: `Its pages, sign-ins and allowed sites are gone. ${this.agent()} can open it again.` });
    } catch (e) {
      const p = problem(e, 'The browser wasn’t closed');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.busy.set(null);
    }
  }

  /** A page whose tab has closed opens again, while Settings has the browser on and the desktop app runs it. */
  private async openAgain(runId: string, url: string): Promise<void> {
    await this.loadView(runId);
    const v = this.view();
    if (this.runId() !== runId || !v?.enabled || !v.available) return;
    await this.act('open', url);
    // A browser that had no page in main had no pane there either: main hears of the pane again at the next frame.
    this.placed = '';
  }

  private async loadView(runId: string): Promise<void> {
    this.viewAt = Date.now();
    try {
      const v = await this.api.runBrowser(runId);
      if (this.runId() === runId) this.view.set(v);
    } catch {
      // The column still shows the page; the sites come with the next open.
    }
  }
}
