import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ViewContainerRef, computed, effect, inject, linkedSignal, signal, untracked, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRouteSnapshot, NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter, map } from 'rxjs';
import { GwRouteData } from './app.routes';
import { isApiError } from './core/api/api-error';
import { DesktopBridge } from './core/desktop/desktop-bridge';
import { EndpointShareFiles } from './core/desktop/endpoint-share';
import { EventStream } from './core/events/event-stream';
import { ApprovalsStore } from './core/stores/approvals.store';
import { ConsentStore } from './core/stores/consent.store';
import { ConnectionImportsStore } from './core/stores/connection-imports.store';
import { BANNER_REFRESH_MS, CoreStore } from './core/stores/core.store';
import { DevelopmentStore } from './core/stores/development.store';
import { TicketFieldCache } from './core/stores/ticket-field-cache';
import { SettingsStore } from './core/stores/settings.store';
import { TeamsStore } from './core/stores/teams.store';
import { UpdatesStore } from './core/stores/updates.store';
import { TimeService } from './core/time/time.service';
import { ActivationGuard } from './kit/activation-guard';
import { GwOAuthConsent } from './kit/elements/client-card/oauth-consent';
import { GwCommandPalette } from './kit/elements/command-palette/command-palette';
import { GwIcon } from './kit/icons';
import { GwMenu, GwMenuTrigger } from './kit/menu';
import { GwSidebarToggle } from './kit/sidebar';
import { GwFragmentTabs } from './kit/tabs';
import { GwThemeControl } from './kit/theme';
import { GwToastRegion } from './kit/toast-region';
import { ToastService } from './kit/toast.service';
import { CoreStartingPage } from './pages/core-starting/core-starting.page';
import { NewTicket } from './pages/tasks/new-ticket';
import { GwAccountMenu } from './shell/account-menu';
import { deepLinkUrl, uiOpenUrl } from './shell/deep-links';
import { DesktopNoticeToasts } from './shell/desktop-notice-toasts';
import { NavigationHistory } from './shell/navigation-history';
import { GwTitleStrategy } from './shell/title.strategy';

/** One row of the sidebar (navigation): label, route and section icon. */
interface NavLink {
  readonly label: string;
  readonly route: string;
  readonly icon: string;
  /** Current only on its own route, when a route under it is another row's page. */
  readonly exact?: boolean;
  /** More routes this row is current on. */
  readonly also?: readonly string[];
  /** The section's own pages, listed under its row while it or one of them is current (kit gw-nav__list--section). */
  readonly pages?: readonly NavLink[];
}

interface NavGroup {
  readonly end?: boolean;
  readonly links: readonly NavLink[];
}

/**
 * The app's information architecture, exactly as the kit's `<nav data-gw-nav>`: eight rows for the jobs GateRook is
 * for, each section's own pages under its row. Request map, which the kit doesn't have, is one of Activity's pages.
 */
const NAV: readonly NavGroup[] = [
  {
    links: [
      { label: 'Overview', route: '/overview', icon: 'layout-dashboard' },
      { label: 'Approvals', route: '/approvals', icon: 'user-check' },
    ],
  },
  {
    links: [
      {
        label: 'Tasks', route: '/tasks', icon: 'list-todo', exact: true, also: ['/tasks/task'], pages: [
          { label: 'Ticket systems', route: '/tasks/trackers', icon: 'plug-zap' },
          { label: 'Skill sets', route: '/agents/skills', icon: 'library' },
        ],
      },
      {
        label: 'Connections', route: '/connections', icon: 'database', pages: [
          { label: 'Connectors', route: '/connectors', icon: 'puzzle' },
          { label: 'Secrets', route: '/secrets', icon: 'key-round' },
        ],
      },
      {
        label: 'AI apps', route: '/clients', icon: 'app-window', pages: [
          { label: 'Endpoints', route: '/endpoints', icon: 'waypoints', also: ['/endpoint-import'] },
          { label: 'Policies', route: '/policies', icon: 'shield' },
          { label: 'Playground', route: '/playground', icon: 'flask-conical' },
        ],
      },
      // Its pages are the companies of GateRook Teams (app.html).
      { label: 'Sharing', route: '/teams', icon: 'share-2' },
    ],
  },
  {
    end: true,
    links: [
      {
        label: 'Activity', route: '/activity', icon: 'activity', pages: [
          { label: 'Insights', route: '/insights', icon: 'chart-column' },
          { label: 'Request map', route: '/request-map', icon: 'network' },
        ],
      },
      { label: 'Settings', route: '/settings', icon: 'settings' },
    ],
  },
];

/** Icons of the health warnings the frame shows as app-wide banners (`/api/health` `warnings[]`). */
const WARNING_ICONS: Record<string, string> = {
  'new-key-created': 'key-round',
  integrity: 'shield-alert',
  'audit-catching-up': 'hourglass',
  backup: 'database',
};

/**
 * The window (_shell screen, copied 1:1): skip link, titlebar (Back, section name, Search ⌘K, the approvals bell,
 * Report a bug, Appearance), the sidebar with the live approvals counter and core status, and main with the app-wide
 * banners, the page and the command palette. While the core isn't running the status screen is the whole window
 * (core-starting); Welcome uses the no-sidebar variant; the dev gallery has no frame at all.
 *
 * The app also routes what comes from outside, strictly by allowlist (`shell/deep-links.ts`): `gaterook://` deep
 * links from Electron (Review in an OS notification, Copy link in Activity) and the core's `ui.open` ("Open in app"
 * in Slack or Telegram) only navigate, and re-arm the decision buttons' 700 ms activation delay. `#fragment`s select
 * tabs on every navigation, the same-route ones included (GwFragmentTabs).
 *
 * Two things wait for a person on any page, so the window holds them, not a page: a local app sign-in (the
 * OAuth consent dialog, ARCHITECTURE.md §7.3 — the oldest waiting request, Deny focused, "Allow access" after 700 ms
 * and never on Enter) and, while the window is in front, the toast of a desktop notification (§7.4, kit
 * approval-notification "In-app toast"). Until the first navigation is decided (Welcome or a page) no frame is drawn:
 * a sidebar there would lead past Welcome on a first run.
 */
@Component({
  selector: 'gw-root',
  imports: [
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    GwAccountMenu,
    GwIcon,
    GwMenu,
    GwMenuTrigger,
    GwThemeControl,
    GwSidebarToggle,
    GwCommandPalette,
    GwToastRegion,
    GwOAuthConsent,
    CoreStartingPage,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  hostDirectives: [GwFragmentTabs],
  templateUrl: './app.html',
})
export class App {
  private readonly router = inject(Router);
  private readonly doc = inject(DOCUMENT);
  private readonly events = inject(EventStream);
  private readonly settings = inject(SettingsStore);
  private readonly activation = inject(ActivationGuard);
  private readonly consents = inject(ConsentStore);
  private readonly noticeToasts = inject(DesktopNoticeToasts);
  private readonly toasts = inject(ToastService);
  private readonly imports = inject(ConnectionImportsStore);
  private readonly time = inject(TimeService);
  protected readonly core = inject(CoreStore);
  protected readonly approvals = inject(ApprovalsStore);
  protected readonly desktop = inject(DesktopBridge);
  protected readonly history = inject(NavigationHistory);
  protected readonly updates = inject(UpdatesStore);
  protected readonly teams = inject(TeamsStore);
  private readonly development = inject(DevelopmentStore);
  private readonly ticketFields = inject(TicketFieldCache);

  protected readonly nav = NAV;
  protected readonly importTasks = computed(() => this.imports.tasks().map(task => {
    const name = task.repository.split(/[\\/]/).filter(Boolean).at(-1) ?? task.repository;
    const paused = !!task.progress && this.time.now() - Date.parse(task.progress.updatedAt) > 15 * 60_000;
    const status = task.status === 'review' ? 'Ready to review' : paused ? 'Paused' : 'In progress';
    return {
      id: task.id, name, endpoint: task.endpoint, status,
      icon: task.status === 'review' ? 'file-check' : paused ? 'clock' : 'activity',
      label: `Import ${name}, ${status}, endpoint ${task.endpoint}`,
      title: `${task.repository} · ${task.endpoint} · ${status}${task.progress ? '\n' + task.progress.message : ''}`,
    };
  }));
  protected readonly mac = this.desktop.platform === 'darwin';
  /** The current path, without query or fragment: which sidebar row is current. */
  private readonly path = toSignal(
    this.router.events.pipe(
      filter((e): e is NavigationEnd => e instanceof NavigationEnd),
      map(() => this.router.url.split(/[?#]/)[0]),
    ),
    { initialValue: '' },
  );
  protected current(link: NavLink): boolean {
    const path = this.path();
    const on = (route: string) => path === route || path.startsWith(route + '/');
    return (link.exact ? path === link.route : on(link.route)) || !!link.also?.some(on);
  }

  /** The deepest route's data after each navigation: the titlebar title and the frame (null before the first). */
  private readonly currentRoute = toSignal(
    this.router.events.pipe(
      filter((e): e is NavigationEnd => e instanceof NavigationEnd),
      map(() => deepest(this.router.routerState.snapshot.root)),
    ),
    { initialValue: null },
  );
  private readonly routeData = computed(() => this.currentRoute()?.data as Partial<GwRouteData> | undefined);
  protected readonly companyLinks = [
    { label: 'Team', path: 'people', icon: 'users' },
    { label: 'Endpoint sharing', path: 'shares', icon: 'share-2' },
    { label: 'Company settings', path: 'settings', icon: 'settings' },
    { label: 'Logs', path: 'logs', icon: 'scroll-text' },
  ];
  protected readonly expandedCompanies = linkedSignal({
    source: () => ({ route: this.currentRoute(), account: this.teams.account()?.id }),
    computation: (state, previous): Set<string> => {
      const expanded = new Set<string>(previous?.source.account === state.account ? previous?.value : []);
      const selected = state.route?.paramMap.get('company');
      if (selected) expanded.add(selected);
      return expanded;
    },
  });
  protected toggleCompany(id: string): void {
    this.expandedCompanies.update(current => {
      const expanded = new Set(current);
      if (expanded.has(id)) expanded.delete(id);
      else expanded.add(id);
      return expanded;
    });
  }

  protected readonly section = computed(() => this.routeData()?.section ?? '');
  /**
   * `app`, `welcome` or `none`; null until the first navigation ends — on a first run it may still turn out to be
   * Welcome, and a sidebar drawn meanwhile would lead past it.
   */
  protected readonly frame = computed(() => {
    const data = this.routeData();
    return data ? (data.shell ?? 'app') : null;
  });

  /** The sign-in waiting longest, while the core can take an answer (a restart denies every one anyway). */
  protected readonly consent = computed(() => (this.core.running() ? (this.consents.pending().find((c) => c.ingress === 'LOCAL') ?? null) : null));

  /** The frame waits for the core; the frameless gallery never does (it renders demo data only). */
  protected readonly showStatus = computed(() => this.frame() !== 'none' && !this.core.running());

  protected readonly pending = this.approvals.pendingCount;

  /** What waits for the person behind a nav link: approvals, decisions about teammates on Teams, agents' runs. */
  protected waiting(route: string): number {
    if (route === '/approvals') return this.pending();
    if (route === '/teams') return this.teams.waiting();
    if (route === '/tasks') return this.development.attention() ?? 0;
    return 0;
  }

  protected readonly approvalsLabel = computed(() => {
    const n = this.pending();
    return n > 0 ? `Approvals, ${n} waiting` : 'Approvals';
  });
  protected readonly warnings = computed(() =>
    this.core.warnings().map((w) => ({ ...w, icon: WARNING_ICONS[w.kind] ?? 'triangle-alert' })),
  );
  private readonly palette = viewChild(GwCommandPalette);
  protected readonly newTicket = inject(NewTicket);
  protected readonly ticketHost = viewChild.required('ticketOutlet', { read: ViewContainerRef });
  /** Whether the core has run once in this window: from then on the frame stays under the status screen. */
  protected readonly mounted = signal(false);

  constructor() {
    this.core.start();
    effect(() => this.toasts.setDuration(this.settings.section('general')?.values['toastDurationSeconds']));
    // Live data starts once the core answers. start() only subscribes once; every later return to running (the core
    // was away or restarted) reloads what the frame keeps, so the counter and the banner aren't stale until the
    // next event.
    effect(() => {
      if (!this.core.running()) return;
      untracked(() => {
        const again = this.mounted();
        this.mounted.set(true);
        this.events.start();
        this.approvals.start();
        this.consents.start();
        this.noticeToasts.start();
        this.development.followRuns();
        this.ticketFields.start();
        if (again) {
          this.ticketFields.reset();
          this.reload();
        } else {
          this.development.preloadModels();
          void this.settings.load();
        }
      });
    });
    // Another core instance answers: its event ids start over, so the stream starts fresh (no old Last-Event-ID).
    effect(() => {
      if (this.core.instanceChanges() === 0) return;
      untracked(() => {
        this.events.restart();
        this.development.resetModels();
        this.ticketFields.reset();
        this.reload();
      });
    });
    // After a stream outage, check the core and catch up on changes to the sidebar that the stream may have missed.
    effect(() => {
      if (this.events.reopened() === 0) return;
      untracked(() => {
        void this.core.refresh();
        void this.development.refreshSummary();
      });
    });
    // The status screen is the window: its title, as the kit's core-starting page; the page's comes back after.
    const titles = inject(GwTitleStrategy);
    effect(() => titles.cover(this.showStatus() ? 'Startup' : null));
    // The stream can't reconnect: maybe the core is gone (a browser has no Electron main to say so).
    effect(() => {
      if (this.events.failing() === 0) return;
      untracked(() => this.core.noteStreamFailure());
    });

    const destroy = inject(DestroyRef);
    // The banners (changed outside GateRook, audit catching up, backup failed) are what /api/health says: read it again
    // when an integrity alert arrives, and while the window is visible every half minute and when it shows again
    // (the audit backlog and backups send no event).
    destroy.onDestroy(this.events.on('integrity.alert', () => void this.core.refresh()));
    const recheck = () => {
      if (this.core.running() && this.doc.visibilityState !== 'hidden') void this.core.refresh();
    };
    const poll = setInterval(recheck, inject(BANNER_REFRESH_MS));
    this.doc.addEventListener('visibilitychange', recheck);
    destroy.onDestroy(() => {
      clearInterval(poll);
      this.doc.removeEventListener('visibilitychange', recheck);
    });
    destroy.onDestroy(this.desktop.onDeepLink((link) => this.openFromOutside(deepLinkUrl(link))));
    const shareFiles = inject(EndpointShareFiles);
    if (this.desktop.endpointShareAvailable) destroy.onDestroy(this.desktop.onEndpointShareFile((file) => {
      shareFiles.select(file);
      this.openFromOutside('/endpoint-import');
    }));
    // "Open in app" from a chat: in the desktop app main brings the window forward on the path and hands it over as a
    // deep link (the queue as its first waiting request); a browser has no main, so the window opens it itself.
    destroy.onDestroy(
      this.events.on('ui.open', (data) => {
        if (!this.desktop.available) this.openFromOutside(uiOpenUrl(data));
      }),
    );
  }

  private reload(): void {
    void this.approvals.refresh();
    void this.consents.refresh();
    void this.settings.load();
    void this.development.refreshSummary();
    this.development.preloadModels();
  }

  /**
   * The consent dialog's answer (only "Allow access" allows; Esc, close and Deny deny). The dialog has moved on to the
   * next request by now; the toast says when the answer didn't count.
   */
  protected async answerConsent(e: { readonly id: string; readonly decision: 'allow' | 'deny' }): Promise<void> {
    try {
      const outcome = await this.consents.decide(e.id, e.decision);
      if (outcome === 'gone') {
        this.toasts.show({
          tone: 'info',
          title: 'The sign-in request was closed',
          body: 'It expired or was answered elsewhere before your answer arrived.',
        });
      }
    } catch (err) {
      this.toasts.show({
        tone: 'danger',
        title: 'Your answer didn’t reach GateRook',
        body: `${isApiError(err) ? err.detail : 'The core didn’t answer.'} A request still waiting shows again.`,
      });
    }
  }

  /** Navigation only, and only to an allowlisted screen; the decision buttons there wait 700 ms again. */
  private openFromOutside(url: string | null): void {
    if (!url) return;
    this.activation.rearm();
    void this.router.navigateByUrl(url);
  }

  /**
   * The skip link's `href="#main"` would resolve against `<base href="/">` and leave the page; move focus instead
   * (main has `tabindex="-1"`).
   */
  protected skipToMain(e: Event): void {
    e.preventDefault();
    this.doc.getElementById('main')?.focus();
  }

  /** The titlebar's Search button (kit: `data-gw-dialog-open="cmdk"`): focus comes back to it on close. */
  protected openPalette(e: Event): void {
    this.palette()?.open(e.currentTarget instanceof HTMLElement ? e.currentTarget : null);
  }

}

function deepest(route: ActivatedRouteSnapshot): ActivatedRouteSnapshot {
  let r = route;
  while (r.firstChild) r = r.firstChild;
  return r;
}
