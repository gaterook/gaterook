import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  TemplateRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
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
  RunBrowserTab,
} from '../../core/desktop/desktop-bridge';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwCookieImport } from '../settings/cookie-import.dialog';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { TaskWorkspaceResize } from './task-workspace-resize';

/** Both views use the same explanation. Only codes cross the bridge, never server-supplied error text. */
function pageNotice(tab: RunBrowserTab | null): { title: string; detail: string } | null {
  if (!tab || tab.crashed) return null;
  if (tab.waitingForResponse) {
    return { title: 'Waiting for the server…', detail: 'If this takes too long, check the address or try again.' };
  }
  const code = tab.loadError;
  if (code === undefined) return null;
  if (code >= 400) {
    const title = code === 404 ? 'Page not found' : code >= 500 ? 'Server error' : 'Request failed';
    return { title: `${title} · HTTP ${code}`, detail: code === 404
      ? 'Check the address. The page may have moved or been removed.'
      : 'Try again or view the response from the server.' };
  }
  switch (code) {
    case -102: return { title: 'Connection refused', detail: 'Check the address and port, and make sure the server is running.' };
    case -105: return { title: 'Server not found', detail: 'Check the site name and your network connection.' };
    case -7:
    case -118: return { title: 'Connection timed out', detail: 'The server took too long to respond. Try again in a moment.' };
    case -106: return { title: 'No internet connection', detail: 'Check your network connection and try again.' };
    case -20: return { title: 'Page blocked', detail: 'Check that the site is allowed for this run.' };
    default: return { title: 'Page couldn’t load', detail: 'Check the address and your connection, then try again.' };
  }
}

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
 * sight, a second modal is open, or a menu, a tooltip, a dialog or a toast lies over it.
 */
export function paneCovered(pane: HTMLElement, r: DOMRect): boolean {
  // The native view is above the renderer. Park it until the divider releases the pointer.
  const drawer = pane.closest<HTMLDialogElement>('dialog.gw-drawer');
  if (drawer && (!drawer.open || drawer.hasAttribute('data-resizing'))) return true;
  // A modal drawer occupies the viewport even outside the scrolling bounds of main.
  const view = drawer ? null : pane.closest('main')?.getBoundingClientRect();
  const bottom = Math.min(view?.bottom ?? innerHeight, innerHeight);
  const right = Math.min(view?.right ?? innerWidth, innerWidth);
  if (r.top < (view?.top ?? 0) - 1 || r.left < (view?.left ?? 0) - 1 || r.bottom > bottom + 1 || r.right > right + 1) return true;
  if (all('dialog[open]:modal').some((e) => e !== drawer)) return true;
  return [...all(':popover-open'), ...all('dialog[open]'), ...all('.gw-toast-region > *')].some((e) => {
    if (e === drawer) return false;
    if (e.hasAttribute('data-gw-modal')) return true;
    const o = e.getBoundingClientRect();
    return o.width > 0 && o.height > 0 && o.left < r.right && o.right > r.left && o.top < r.bottom && o.bottom > r.top;
  });
}

/**
 * Run details shows a thumbnail. Only the drawer hosts the native page, so it cannot intercept a click on the
 * preview. Collapse leaves the browser running in the background. Close browser ends it along with its sign-ins
 * and sites (docs/coding-agents.md §6.8).
 */
@Component({
  selector: 'gw-run-browser',
  imports: [GwDialog, GwDialogClose, GwIcon, GwCookieImport, TaskWorkspaceResize],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './run-browser-panel.html',
  styles: `
    :host { display: contents; }
    .browser-preview img {
      display: block;
      inline-size: 100%;
      max-block-size: min(30dvh, calc(4 * var(--gw-space-16)));
      object-fit: contain;
      border-radius: var(--gw-radius-sm);
    }
    .browser-toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-1);
      padding: var(--gw-space-3) var(--gw-space-4) var(--gw-space-2);
    }
    .browser-address { flex: 1 1 calc(2 * var(--gw-space-16)); min-inline-size: 0; display: flex; }
    .browser-address > input { flex: 1 1 auto; min-inline-size: 0; }
    .browser-tabs { display: flex; flex: none; overflow-x: auto; gap: var(--gw-space-1); padding: 0 var(--gw-space-4) var(--gw-space-2); }
    .browser-tab { display: inline-flex; flex: none; align-items: center; max-inline-size: min(14rem, 100%); }
    .browser-tab > button:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .browser-note { padding: 0 var(--gw-space-4) var(--gw-space-2); overflow: auto; max-block-size: 15dvh; overflow-wrap: anywhere; }
    /* The page goes over this box: it must not scroll with anything. */
    .browser-pane {
      flex: 1 1 auto;
      min-block-size: var(--gw-space-16);
      overflow: auto;
      margin: 0 var(--gw-space-4) var(--gw-space-3);
      display: grid;
      place-items: center;
      padding: var(--gw-space-4);
      text-align: center;
    }
    .browser-footer { justify-content: space-between; max-block-size: 25dvh; overflow-y: auto; }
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
  /** The person collapsed the drawer to return to the current conversation. */
  readonly collapsed = output<void>();
  readonly returnToDraft = output<void>();

  readonly preview = viewChild<TemplateRef<unknown>>('preview');
  private readonly opener = viewChild<ElementRef<HTMLButtonElement>>('opener');
  private readonly drawer = viewChild(GwDialog);
  private readonly pane = viewChild<ElementRef<HTMLElement>>('pane');

  readonly open = signal(false);
  protected readonly elementPicked = signal(false);
  protected readonly state = signal<RunBrowserState | null>(null);
  protected readonly view = signal<RunBrowserView | null>(null);
  protected readonly busy = signal<string | null>(null);
  protected readonly current = computed(() => {
    const s = this.state();
    return s?.tabs.find((t) => t.id === s.current) ?? null;
  });
  protected readonly notice = computed(() => pageNotice(this.current()));
  // An HTTP error can carry a useful page of its own. Reveal only that tab's response for this opening.
  protected readonly showingResponse = linkedSignal({
    source: computed(() => {
      const tab = this.current();
      return tab?.loadError ? `${tab.id}:${tab.loadError}:${tab.url}` : null;
    }),
    computation: () => false,
  });
  protected readonly paneNotice = computed(() => this.showingResponse() ? null : this.notice());
  private readonly previewVisible = signal(false);
  private readonly page = computed(() => {
    const tab = this.current();
    return tab && !tab.crashed && !this.notice() ? { run: this.runId(), tab: tab.id, url: tab.url } : null;
  }, { equal: (a, b) => a?.run === b?.run && a?.tab === b?.tab && a?.url === b?.url });
  protected readonly thumbnail = linkedSignal({ source: this.page, computation: (): string | null => null });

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
      // The agent opened its first page while the drawer is open: show it at once.
      if (!this.state()?.current && s.current) this.placed = '';
      this.state.set(s);
      // The agent at work: its sites and dev servers change too, and come at most every 2 seconds.
      if (this.open() && Date.now() - this.viewAt > 2000) void this.loadView(s.runId);
    });
    const offPick = this.desktop.onRunBrowserPick((p) => {
      if (p.runId !== this.runId()) return;
      // Closing the drawer gives the person's tabs back to the agent. Only the person can choose that here.
      if (this.open()) this.elementPicked.set(true);
      this.picked.emit(p);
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
    effect((cleanup) => {
      const opener = this.opener()?.nativeElement;
      if (!opener) return;
      const observer = new IntersectionObserver(([entry]) => this.previewVisible.set(entry.isIntersecting));
      observer.observe(opener);
      cleanup(() => {
        observer.disconnect();
        this.previewVisible.set(false);
      });
    });
    // A tab can change without navigating (scroll, form input, live content). Only sample a visible card.
    effect((cleanup) => {
      const page = this.page();
      if (!page || this.open() || !this.previewVisible()) return;
      let active = true;
      let timer: ReturnType<typeof setTimeout>;
      const capture = async () => {
        const image = await this.desktop.runBrowserPreview(page.run, page.tab);
        if (!active || this.page() !== page || this.open()) return;
        if (image) this.thumbnail.set('data:image/jpeg;base64,' + image);
        timer = setTimeout(capture, 2000);
      };
      void capture();
      cleanup(() => {
        active = false;
        clearTimeout(timer);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      offState();
      offPick();
      this.open.set(false);
      this.stop();
    });
  }

  /**
   * View in browser: the drawer opens at tab `tabId` of the run's browser, or at its current tab. The page at `url`
   * whose tab has closed, after 30 minutes unused or a restart of the app, opens again in a new tab: as an address the
   * person enters, it is theirs to use.
   */
  openAt(tabId = '', url = '', opener?: HTMLElement): void {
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
    afterNextRender(() => this.drawer()?.open(opener), { injector: this.injector });
  }

  /** The native page leaves the window. The agent's browser goes on. */
  collapse(focus = true): void {
    if (!this.open()) return;
    this.open.set(false);
    this.showingResponse.set(false);
    this.stop();
    if (focus) {
      this.collapsed.emit();
      if (this.elementPicked()) this.returnToDraft.emit();
    }
    this.elementPicked.set(false);
    const drawer = this.drawer();
    if (!drawer) return;
    if (!focus) drawer.returnTo = null;
    drawer.close();
  }

  protected cancel(event: Event): void {
    if (!this.state()?.selecting) return;
    event.preventDefault();
    void this.act('select-element');
  }

  /** Each frame: where the pane is and whether anything lies over it; main hears of a change, and again every second. */
  private readonly tick = (): void => {
    this.frame = requestAnimationFrame(this.tick);
    const el = this.pane()?.nativeElement;
    if (!el || this.sending) return;
    const r = el.getBoundingClientRect();
    const rect: PaneRect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    const parked = !!this.paneNotice() || paneCovered(el, r);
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
    // Main can place the page before its response reaches us. Even then, stop() must take it away.
    this.shown = runId;
    try {
      const s = await this.desktop.showRunBrowser(runId, rect, parked);
      if (this.shown !== runId || runId !== this.runId()) return;
      this.failed = false;
      this.state.set(s);
      const tab = this.wantedTab;
      this.wantedTab = '';
      if (tab && s && s.current !== tab && s.tabs.some((t) => t.id === tab)) void this.act('select-tab', tab);
    } catch (e) {
      if (this.shown !== runId) return;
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

  /** Read the current tab for the card without placing a native view over it. */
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
      if (this.runId() !== runId) return;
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
    if (!this.open() || this.runId() !== runId || !v?.enabled || !v.available) return;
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
      // The drawer still shows the page. The sites come with the next open.
    }
  }
}
