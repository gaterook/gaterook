import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { DevelopmentApi, RunBrowserView } from '../../core/api/development.api';
import { DesktopBridge, RunBrowserAction, RunBrowserState } from '../../core/desktop/desktop-bridge';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';

/**
 * A run's browser on demand (docs/coding-agents.md §6.8): the drawer that View in browser opens from the conversation.
 * Main shows the run's page over the pane, scaled to fit, and hides it while the window shows a decision; the drawer
 * holds the toolbar, who uses the page, and the sites the person allowed. Closing the drawer only hides the page: the
 * agent's browser goes on. Close browser ends it, with its sign-ins and sites.
 */
@Component({
  selector: 'gw-run-browser',
  imports: [GwIcon, GwDialog, GwDialogClose],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './run-browser-panel.html',
  styles: `
    .run-browser { width: min(76rem, 94vw); }
    .browser-toolbar {
      display: flex;
      align-items: center;
      gap: var(--gw-space-1);
      padding: var(--gw-space-2) var(--gw-space-5);
      border-bottom: var(--gw-border-width-default) solid var(--gw-color-border-subtle);
    }
    .browser-address { flex: 1 1 auto; min-inline-size: 0; }
    .browser-tabs { display: flex; flex-wrap: wrap; gap: var(--gw-space-1); padding: var(--gw-space-2) var(--gw-space-5) 0; }
    .browser-tab { display: inline-flex; align-items: center; max-inline-size: 18rem; }
    .browser-tab > button:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .browser-note { padding: var(--gw-space-2) var(--gw-space-5) 0; }
    /* The page goes over this box: it must not scroll with anything. */
    .browser-pane {
      flex: 1 1 auto;
      min-block-size: 0;
      margin: var(--gw-space-3) var(--gw-space-5);
      display: grid;
      place-items: center;
      border: var(--gw-border-width-default) dashed var(--gw-color-border-subtle);
      border-radius: var(--gw-radius-md);
    }
    .browser-footer { justify-content: space-between; }
    .browser-sites { display: flex; flex-wrap: wrap; align-items: center; gap: var(--gw-space-2); min-inline-size: 0; }
  `,
})
export class GwRunBrowser {
  private readonly desktop = inject(DesktopBridge);
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);

  readonly agent = input.required<string>();

  private readonly dialog = viewChild.required<GwDialog>('dlg');
  private readonly pane = viewChild<ElementRef<HTMLElement>>('pane');

  protected readonly runId = signal<string | null>(null);
  protected readonly state = signal<RunBrowserState | null>(null);
  protected readonly view = signal<RunBrowserView | null>(null);
  protected readonly busy = signal<string | null>(null);
  protected readonly current = computed(() => {
    const s = this.state();
    return s?.tabs.find((t) => t.id === s.current) ?? null;
  });

  private observer: ResizeObserver | null = null;
  /** The rectangle main has, so that an unchanged one isn't sent again. */
  private placed: string | null = null;
  private readonly onResize = (): void => void this.place();

  constructor() {
    const off = this.desktop.onRunBrowserState((s) => {
      if (s.runId !== this.runId()) return;
      const had = this.state()?.current;
      this.state.set(s);
      // The agent opened its first page, or opened the browser again, while the drawer is open.
      if (!had && s.current) void this.place(true);
    });
    inject(DestroyRef).onDestroy(() => {
      off();
      this.hide();
    });
  }

  /** Opens the drawer on run `runId`'s browser; `tabId` selects that tab. */
  open(runId: string, tabId = ''): void {
    if (this.runId() !== runId) {
      this.state.set(null);
      this.view.set(null);
    }
    this.runId.set(runId);
    this.dialog().open();
    void this.loadView(runId);
    this.watch();
    requestAnimationFrame(() => {
      void this.place(true).then(() => {
        const s = this.state();
        if (tabId && s && s.current !== tabId && s.tabs.some((t) => t.id === tabId)) void this.act('select-tab', tabId);
      });
    });
  }

  /** Main shows the page over the pane where it is now. */
  protected async place(force = false): Promise<void> {
    const runId = this.runId();
    const el = this.pane()?.nativeElement;
    if (!runId || !el || !this.dialog().isOpen()) return;
    const r = el.getBoundingClientRect();
    const rect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    const key = JSON.stringify(rect);
    if (!force && key === this.placed) return;
    this.placed = key;
    try {
      const s = await this.desktop.showRunBrowser(runId, rect);
      if (this.runId() === runId) this.state.set(s);
    } catch (e) {
      this.toasts.show({ tone: 'danger', title: 'The browser isn’t shown', body: e instanceof Error ? e.message : String(e) });
    }
  }

  /** The drawer closed: the page leaves the window; the agent's browser goes on. */
  protected hide(): void {
    this.observer?.disconnect();
    this.observer = null;
    window.removeEventListener('resize', this.onResize);
    this.placed = null;
    const runId = this.runId();
    if (runId) void this.desktop.showRunBrowser(runId, null).catch(() => undefined);
  }

  protected async act(action: RunBrowserAction, tabId?: string): Promise<void> {
    const runId = this.runId();
    if (!runId || this.busy()) return;
    this.busy.set(action);
    try {
      const s = await this.desktop.runBrowserAction(runId, action, tabId);
      if (s && this.runId() === runId) this.state.set(s);
    } catch (e) {
      this.toasts.show({ tone: 'danger', title: 'The browser didn’t do that', body: e instanceof Error ? e.message : String(e) });
    } finally {
      this.busy.set(null);
    }
  }

  protected async revoke(site: string): Promise<void> {
    const runId = this.runId();
    if (!runId || this.busy()) return;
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

  protected async closeBrowser(): Promise<void> {
    const runId = this.runId();
    if (!runId || this.busy()) return;
    this.busy.set('close');
    try {
      await this.api.closeBrowser(runId);
      this.dialog().close();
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

  private async loadView(runId: string): Promise<void> {
    try {
      const v = await this.api.runBrowser(runId);
      if (this.runId() === runId) this.view.set(v);
    } catch {
      // The drawer still shows the page; the sites come with the next open.
    }
  }

  private watch(): void {
    const el = this.pane()?.nativeElement;
    if (this.observer || !el || typeof ResizeObserver === 'undefined') return;
    this.observer = new ResizeObserver(() => void this.place());
    this.observer.observe(el);
    window.addEventListener('resize', this.onResize);
  }
}
