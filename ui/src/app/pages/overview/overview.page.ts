import { NgTemplateOutlet } from '@angular/common';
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
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { GwCodeBlock } from '../../code/code-block';
import { isApiError } from '../../core/api/api-error';
import { ConnectionsApi } from '../../core/api/connections.api';
import { EndpointSummary } from '../../core/api/endpoints.api';
import { CoreStore } from '../../core/stores/core.store';
import { TimeService } from '../../core/time/time.service';
import { GwAccessSwitch } from '../../kit/access-switch';
import { Announcer } from '../../kit/announcer';
import { GwCopy } from '../../kit/copy';
import { GwDialog, GwDialogClose, GwDialogOpen } from '../../kit/dialog';
import { GwToggle } from '../../kit/disclosure';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { GwSearchClear, GwSearchClearButton } from '../../kit/search';
import { safeStorage } from '../../kit/storage';
import { ToastService } from '../../kit/toast.service';
import { OverviewData } from './overview.data';
import { OverviewConnectionTools } from './overview-connection-tools';
import { activityQuery } from '../../kit/elements/client-card/client-view';
import { activityLine, retestToast, RetestResult } from './overview-view';
import { MapApp, MapConnection, SharedHealth, endpointUnreachable, mapApps, mapConnections } from './overview-map-view';
import { GwOverviewSetup } from './overview-setup';
import { OverviewPromotions } from './overview-promotions';
import { GwOverviewJobs } from './overview-jobs';
import { GwAgentsAtWork } from '../tasks/agents-at-work';
import { GwOverviewSummary } from './overview-summary';
import { GwOverviewWires, OverviewWireTrace } from './overview-wires';
import { OverviewRequestPath } from './overview-request-path';
import { GwEndpointCreate } from '../endpoints/endpoint-create';

export const SKELETON_DELAY_MS = 300;
/** The notice above the map: unavailable data, or a paused or blocked endpoint. */
interface MapNotice {
  readonly title: string;
  readonly body: string;
  readonly retry: boolean;
}

/** The endpoint last chosen on Overview, which the page opens on the next visit. */
export const ENDPOINT_STORAGE_KEY = 'gw-overview-endpoint';
/** Services the map lists before Show all: two full rows of the widest, three-column grid. */
export const VISIBLE_SERVICES = 6;

/** Live connection map for Overview, with the last 30 days under it (GwOverviewSummary). */
@Component({
  selector: 'gw-overview-page',
  imports: [
    NgTemplateOutlet,
    RouterLink,
    GwIcon,
    GwMenu,
    GwMenuTrigger,
    GwAccessSwitch,
    GwCopy,
    GwToggle,
    GwCodeBlock,
    GwDialog,
    GwDialogOpen,
    GwDialogClose,
    GwSearchClearButton,
    GwSearchClear,
    GwOverviewSetup,
    GwOverviewSummary,
    OverviewPromotions,
    GwOverviewJobs,
    GwAgentsAtWork,
    GwOverviewWires,
    OverviewConnectionTools,
    OverviewRequestPath,
    GwEndpointCreate,
  ],
  providers: [OverviewData],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page' },
  templateUrl: './overview.page.html',
})
export class OverviewPage {
  protected readonly data = inject(OverviewData);
  private readonly core = inject(CoreStore);
  private readonly connectionsApi = inject(ConnectionsApi);
  private readonly time = inject(TimeService);
  private readonly announcer = inject(Announcer);
  private readonly toasts = inject(ToastService);
  private readonly injector = inject(Injector);
  private readonly host: HTMLElement = inject(ElementRef<HTMLElement>).nativeElement;
  private readonly route = inject(ActivatedRoute);
  private readonly mapTitle = viewChild<ElementRef<HTMLElement>>('mapTitle');
  protected readonly setup = viewChild.required(GwOverviewSetup);
  private readonly router = inject(Router);
  protected readonly endpointCreate = viewChild.required(GwEndpointCreate);
  protected readonly slow = signal(false);
  protected readonly overview = this.data.overview;
  protected readonly loading = computed(() => !this.overview() && !this.data.error());
  protected readonly pending = computed(() =>
    Math.max(this.overview()?.stats.pending ?? 0, this.overview()?.waiting.length ?? 0),
  );
  protected readonly activity = computed(() =>
    activityLine(this.overview()?.stats ?? { calls24h: 0, denied24h: 0 }),
  );
  // An `?endpoint=` link wins over the remembered endpoint; a slug that no longer exists falls back to the first.
  protected readonly selectedSlug = signal<string | null>(
    this.route.snapshot.queryParamMap.get('endpoint') ??
      (safeStorage.get(ENDPOINT_STORAGE_KEY) || null),
  );
  protected readonly endpoint = computed(
    () =>
      this.data.endpoints()?.find((e) => e.slug === this.selectedSlug()) ??
      this.data.endpoints()?.[0] ??
      null,
  );
  protected readonly query = signal('');
  protected readonly problemsOnly = signal(false);
  protected readonly expanded = signal(false);
  protected readonly selectedNode = signal<string | null>(null);
  protected readonly hoverNode = signal<string | null>(null);
  protected readonly activeNode = computed(() => this.hoverNode() ?? this.selectedNode());
  protected readonly trace = signal<OverviewWireTrace | null>(null);
  /** The map's scope: it enters again when the person selects another endpoint and when its data comes back. */
  protected readonly scope = signal(0);
  protected readonly testing = signal<readonly string[]>([]);
  private traceSequence = 0;

  private readonly sharedHealth = signal<SharedHealth>(new Map());
  private readonly healthRefresh = signal(0);
  // A stable key keeps a page refresh from starting another round for the same connections.
  private readonly sharedScope = computed(() => {
    const ep = this.endpoint();
    if (ep?.status !== 'running' || ep.blockedReason) return [];
    return (this.data.connections() ?? []).filter((row) => row.verified && row.enabled !== false
      && row.sharedServices?.length && row.usedBy.includes(ep.slug)).map(({ name, version }) => ({ name, version }));
  }, { equal: (a, b) => a.length === b.length && a.every((row, i) => row.name === b[i].name && row.version === b[i].version) });

  protected readonly connections = computed(() =>
    mapConnections(this.data.connections(), this.overview()?.health ?? [], this.endpoint(), this.sharedHealth()),
  );
  protected readonly apps = computed(() =>
    mapApps(this.data.clients()?.clients ?? null, this.endpoint()),
  );
  /**
   * The AI apps in two lists, each under its heading: those connected to the selected endpoint, then the rest, where a
   * setup that is only prepared leads the apps without one, so its dashed line stays short. A list with no app is left
   * out; while endpoint data is unknown the apps can't be told apart and keep one list without a heading.
   */
  protected readonly appGroups = computed<{ key: string; title: string | null; apps: MapApp[] }[]>(() => {
    const apps = this.apps() ?? [];
    if (this.data.endpoints() === null) return apps.length ? [{ key: 'all', title: null, apps }] : [];
    return [
      { key: 'connected', title: 'Connected', apps: apps.filter((a) => a.connected) },
      { key: 'not-connected', title: 'Not connected',
        apps: [...apps.filter((a) => a.assigned && !a.connected), ...apps.filter((a) => !a.assigned)] },
    ].filter((group) => group.apps.length);
  });
  protected readonly requestPath = computed(() => {
    const trace = this.trace();
    const endpoint = this.endpoint();
    const app = this.apps()?.find((app) => app.client === trace?.app);
    const service = this.connections()?.find((service) => service.nodeId === trace?.service);
    return trace && endpoint && app && service ? { app, service, endpoint, sequence: trace.sequence } : null;
  });
  protected readonly assigned = computed(() => this.connections()?.filter((c) => c.assigned) ?? []);
  protected readonly filtered = computed(() =>
    this.assigned().filter((c) => this.matches(c) && (!this.problemsOnly() || c.unreachable)),
  );
  protected readonly unassignedMcp = computed(() =>
    this.problemsOnly() || this.data.endpoints() === null
      ? []
      : (this.connections()?.filter((c) => c.mcp && !c.assigned && this.matches(c)) ?? []),
  );
  /** One list: the endpoint's services, built-in and MCP alike, then installed MCP servers no endpoint uses yet. */
  protected readonly listed = computed(() => [...this.filtered(), ...this.unassignedMcp()]);
  protected readonly compact = computed(
    () => !this.expanded() && !this.query().trim() && !this.problemsOnly(),
  );
  protected readonly shown = computed(() =>
    this.compact() ? this.listed().slice(0, VISIBLE_SERVICES) : this.listed(),
  );
  protected readonly foldable = computed(
    () => !this.query().trim() && !this.problemsOnly() && this.listed().length > VISIBLE_SERVICES,
  );
  /** The empty state names what is missing; installed MCP servers may still follow it when nothing is searched. */
  protected readonly empty = computed(
    () =>
      this.connections() !== null &&
      !this.filtered().length &&
      (!this.query().trim() || !this.unassignedMcp().length),
  );
  protected readonly detailConnection = computed(
    () => this.connections()?.find((c) => `service:${c.nodeId}` === this.selectedNode()) ?? null,
  );
  protected readonly detailApp = computed(
    () => this.apps()?.find((a) => `app:${a.client}` === this.selectedNode()) ?? null,
  );
  protected readonly mutationBlocked = computed(() =>
    !this.core.running()
      ? 'The local gateway is unavailable. Reconnect before changing access.'
      : this.data.stale()
        ? 'This view may be out of date. Refresh before changing access.'
        : this.data.connections() === null || this.data.endpoints() === null
          ? 'Connection or endpoint data is unavailable. Retry before changing access.'
          : null,
  );
  protected readonly endpointOn = computed(
    () => this.endpoint()?.status === 'running' && !this.endpoint()?.blockedReason,
  );
  protected readonly protection = computed(() =>
    this.mutationBlocked()
      ? 'Status unavailable'
      : this.endpoint() && !this.endpointOn()
        ? 'Access paused'
        : 'Protected access',
  );
  /** Map nodes with a line to the endpoint: the listed services it uses, not the installed servers after them. */
  protected readonly visibleConnections = computed(() => this.shown().filter((c) => c.assigned));
  protected readonly wireServices = computed(() =>
    this.visibleConnections().map((c) => ({
      id: c.nodeId,
      enabled: c.effectiveOn,
      pending: !c.effectiveOn,
    })),
  );
  protected readonly wireApps = computed(() =>
    (this.apps() ?? [])
      .filter((a) => a.assigned)
      .map((a) => ({ id: a.client, enabled: this.endpointOn(), pending: !a.connected })),
  );
  /**
   * The band that holds the next thing to do while setup is incomplete (Start here on the endpoints or the services,
   * Next step on the AI apps until one is connected to the endpoint: a setup that is only prepared connects nothing).
   * A map in use marks none; neither does unknown data or a paused endpoint, which the notice above the map explains.
   */
  protected readonly next = computed<'endpoints' | 'services' | 'apps' | null>(() => {
    if (this.connections() === null || this.data.endpoints() === null) return null;
    if (!this.endpoint()) return 'endpoints';
    if (!this.endpointOn()) return null;
    if (!this.assigned().length) return 'services';
    const apps = this.apps();
    return apps !== null && !apps.some((a) => a.connected) ? 'apps' : null;
  });
  /**
   * The note in the AI apps while no AI app is connected to the selected endpoint (it is on, and its services and apps
   * are known): until one connects, nothing reaches the endpoint's services, and each app's Connect is primary. A
   * compact line that leads the apps while none is set up for the endpoint and follows them while an app's setup is
   * only prepared, so the dashed line to that app never runs under it; that app is named, with what is left to do.
   */
  protected readonly connectApp = computed(() => {
    const ep = this.endpoint();
    const apps = this.apps();
    if (!ep || !this.endpointOn() || apps === null || this.connections() === null || apps.some((a) => a.connected)) return null;
    const services = this.assigned().length;
    const waiting = apps.filter((a) => a.assigned).map((a) => a.name);
    const text = waiting.length
      ? `${waiting.join(' and ')} ${waiting.length === 1 ? 'isn’t' : 'aren’t'} connected yet: finish ${waiting.length === 1 ? 'its' : 'their'} setup in AI apps, or connect another app.`
      : services
        ? `${services} ${services === 1 ? 'service waits' : 'services wait'} for an app: connect one below and review the access it gets.`
        : 'Connect an app below, and add a service so it has something to use.';
    return { slug: ep.slug, text, lead: !waiting.length };
  });
  /**
   * Saved services the selected endpoint doesn't use yet, which join it from Connections. An installed MCP server that
   * no endpoint uses is left out: the list offers it with its own Connect.
   */
  protected readonly existingCount = computed(() => {
    const slug = this.endpoint()?.slug;
    const rows = this.data.connections();
    if (!slug || !rows) return 0;
    return rows.filter(
      (row) => !row.usedBy.includes(slug) && !(row.type === 'mcp-server' && row.usedBy.length === 0),
    ).length;
  });
  /**
   * What the bands can't say: part of the map didn't load, or the selected endpoint is paused or blocked. An overview
   * that may be out of date has its own alert above the map.
   */
  protected readonly notice = computed<MapNotice | null>(() => {
    if (this.data.stale()) return null;
    const missing = [
      this.data.connections() === null ? 'Connections' : null,
      this.data.endpoints() === null ? 'Endpoints' : null,
    ].filter((part): part is string => part !== null);
    if (missing.length)
      return {
        title: 'Part of the map didn’t load',
        body: `${missing.join(' and ')} couldn’t be loaded. Your saved settings are unchanged; try again before changing access.`,
        retry: true,
      };
    const ep = this.endpoint();
    if (ep?.blockedReason)
      return { title: 'Access through this endpoint is blocked', body: ep.blockedReason, retry: false };
    if (ep?.status === 'disabled')
      return {
        title: 'This endpoint is paused',
        body: 'Its configured lines are dashed. Turn on its Access switch to use these services.',
        retry: false,
      };
    return null;
  });
  /** The inspected object's own calls in Activity: the service's, the app's, or the selected endpoint's. */
  protected readonly detailActivity = computed<{ readonly q: string } | null>(() => {
    const connection = this.detailConnection();
    if (connection) return { q: `connection:${connection.row.name}` };
    const app = this.detailApp();
    if (app) return activityQuery(app.client);
    const ep = this.endpoint();
    return ep ? { q: `endpoint:${ep.slug}` } : null;
  });
  protected readonly detailTitle = computed(
    () =>
      this.detailConnection()?.name ??
      this.detailApp()?.name ??
      (this.data.endpoints() === null
        ? 'Endpoint status unavailable'
        : this.endpoint()
          ? `Access through ${this.endpoint()!.slug}`
          : 'Create your first endpoint'),
  );
  protected readonly detailDescription = computed(() => {
    const c = this.detailConnection();
    if (c)
      return `${c.typeLabel} · ${c.state.label}. ${c.assigned ? `Configured on endpoint ${this.endpoint()?.slug}.` : 'Not connected to this endpoint.'}`;
    const app = this.detailApp();
    if (app)
      return `${app.state.label}${this.endpoint() ? ` on ${this.endpoint()!.slug}` : ''}. ${app.actionReason ?? 'Inspect or manage this app’s endpoint access.'}`;
    const services =
      this.connections() === null
        ? 'Service status unavailable'
        : `${this.assigned().length} services`;
    const apps =
      this.apps() === null
        ? 'AI app status unavailable'
        : `${this.apps()!.filter((a) => a.assigned).length} configured AI apps`;
    if (this.data.endpoints() === null)
      return 'Retry the connection to load endpoints and inspect access.';
    return this.endpoint()
      ? `${services} · ${apps}. ${this.endpoint()!.description ?? 'Select a connection or app to inspect its access.'}`
      : 'An endpoint groups the services and permissions your AI app can use.';
  });
  protected readonly detailRules = computed(
    () =>
      this.mutationBlocked() ??
      this.endpoint()?.blockedReason ??
      (!this.endpointOn() && this.endpoint()
        ? 'All tools are off on this endpoint. Saved settings are kept; other endpoints keep their own access.'
        : this.endpoint()?.access === 'read-only'
          ? 'This endpoint permits read-only tools. Calls are recorded in Activity.'
          : 'GateRook checks saved tool modes, approval rules and limits on every call. Service credentials stay in GateRook.'),
  );
  protected readonly traceReason = computed(() => {
    if (this.mutationBlocked()) return this.mutationBlocked();
    if (!this.endpointOn()) return 'Enable an endpoint first.';
    if (this.detailConnection() && !this.detailConnection()!.effectiveOn)
      return 'Enable this connection before showing its request path.';
    if (this.detailApp() && !this.detailApp()!.connected)
      return 'This app is not connected to the selected endpoint.';
    if (!this.visibleConnections().some((c) => c.effectiveOn))
      return 'Show an enabled connection to see its request path.';
    if (!this.apps()?.some((a) => a.connected))
      return 'A connected AI app is needed to show a request path.';
    return null;
  });

  constructor() {
    void this.data.start();
    effect((cleanup) => {
      const scope = this.sharedScope();
      this.healthRefresh();
      this.sharedHealth.set(new Map());
      if (!scope.length) return;
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = async () => {
        await Promise.all(scope.map(async ({ name }) => {
          if (document.hidden) return;
          const states = await this.connectionsApi.sharedHealth(name).catch(() => null);
          if (!cancelled) this.sharedHealth.update((previous) => new Map(previous).set(name, states));
        }));
        if (!cancelled) timer = setTimeout(() => void read(), 30_000);
      };
      void read();
      cleanup(() => { cancelled = true; clearTimeout(timer); });
    });
    effect(() => {
      const slug = this.endpoint()?.slug ?? null;
      untracked(() => void this.data.selectEndpoint(slug));
    });
    const timer = setTimeout(() => this.slow.set(true), SKELETON_DELAY_MS);
    inject(DestroyRef).onDestroy(() => clearTimeout(timer));
    effect(() => {
      if (!this.loading()) clearTimeout(timer);
    });
    let running = this.core.running();
    let instance = this.core.instanceChanges();
    effect(() => {
      const nextRunning = this.core.running();
      const nextInstance = this.core.instanceChanges();
      untracked(() => {
        if (nextRunning && (!running || nextInstance !== instance)) void this.data.refresh();
      });
      running = nextRunning;
      instance = nextInstance;
    });
    // SSE refreshes can pause or remove an endpoint while its problem filter is open.
    effect(() => {
      const endpoints = this.data.endpoints();
      const selected = this.selectedSlug();
      if (endpoints && (!selected || !endpoints.some((ep) => ep.slug === selected))) {
        this.selectedSlug.set(endpoints[0]?.slug ?? null);
        this.problemsOnly.set(false);
        this.resetSelection();
      }
      if (!this.endpointOn()) this.problemsOnly.set(false);
    });
    // Services and endpoints that come back after they couldn't be loaded are a new scope for the map's entrance.
    let available = true;
    effect(() => {
      const now = this.connections() !== null && this.data.endpoints() !== null;
      if (now && !available) untracked(() => this.scope.update((n) => n + 1));
      available = now;
    });
    // Removed endpoints and connections cannot leave a stale detail or example route selected.
    effect(() => {
      const selected = this.selectedNode();
      const exists =
        !selected ||
        this.visibleConnections().some((c) => `service:${c.nodeId}` === selected) ||
        this.apps()?.some((a) => `app:${a.client}` === selected);
      if (!exists) {
        this.selectedNode.set(null);
        this.trace.set(null);
      }
      const trace = this.trace();
      if (
        this.mutationBlocked() ||
        !this.endpointOn() ||
        (trace &&
          (!this.visibleConnections().some((c) => c.nodeId === trace.service && c.effectiveOn) ||
            !this.apps()?.some((a) => a.client === trace.app && a.connected)))
      )
        this.trace.set(null);
    });
  }

  protected matches(c: MapConnection): boolean {
    return `${c.name} ${c.typeLabel}`
      .toLocaleLowerCase()
      .includes(this.query().trim().toLocaleLowerCase());
  }
  protected refreshHostStatus(): void { this.healthRefresh.update((n) => n + 1); }

  protected retry(): void {
    void this.data.refresh();
  }
  protected problemCount(ep: EndpointSummary): number | null {
    return this.mutationBlocked()
      ? null
      : endpointUnreachable(ep, this.data.connections(), this.overview()?.health ?? [], this.sharedHealth());
  }
  protected serviceCount(ep: EndpointSummary): number {
    const rows = this.data.connections();
    if (!rows) return ep.connections.total;
    return ep.connections.total + rows.filter((r) => r.verified && r.type === 'peer-endpoint' && r.usedBy.includes(ep.slug))
      .reduce((extra, r) => extra + (r.sharedServices ? r.sharedServices.length - 1 : 0), 0);
  }
  protected appCount(ep: EndpointSummary): number | null {
    return (
      mapApps(this.data.clients()?.clients ?? null, ep)?.filter((a) => a.assigned).length ?? null
    );
  }
  protected mark(c: MapConnection): string | null {
    return (
      (
        {
          postgres: 'postgresql',
          mysql: 'mysql',
          mongodb: 'mongodb',
          redis: 'redis',
          opensearch: 'opensearch',
        } as Record<string, string>
      )[c.sharedService?.type ?? c.row.type] ?? null
    );
  }
  /** A service's type, then its tool count on the selected endpoint when that is known. */
  protected typeLine(c: MapConnection): string {
    if (c.row.catalogPending) return 'Shared by a teammate · Waiting for the host’s catalog';
    const tools = c.sharedService?.tools ?? this.data.connectionToolCount(this.endpoint()?.slug ?? null, c.row.name);
    if (c.sharedService) return `${c.typeLabel} · Shared · ${tools} ${tools === 1 ? 'tool' : 'tools'}`;
    return tools === null ? c.typeLabel : `${c.typeLabel} · ${tools} ${tools === 1 ? 'tool' : 'tools'}`;
  }
  protected resetSelection(): void {
    this.selectedNode.set(null);
    this.hoverNode.set(null);
    this.trace.set(null);
  }
  /** The person selected another endpoint: a new scope, which the map enters again. */
  protected pickEndpoint(slug: string): void {
    this.scope.update((n) => n + 1);
    this.chooseEndpoint(slug);
  }
  protected chooseEndpoint(slug: string): void {
    this.select(slug);
    this.problemsOnly.set(false);
    this.expanded.set(false);
    this.resetSelection();
    this.announcer.announce(`Showing access through endpoint ${slug}.`);
  }

  protected onEndpointCreated(endpoint: EndpointSummary): void {
    this.data.addEndpoint(endpoint);
    this.query.set('');
    this.chooseEndpoint(endpoint.slug);
    void this.data.refresh();
  }
  protected inspectEndpoint(slug: string): void {
    if (this.endpoint()?.slug === slug) this.resetSelection();
  }
  protected search(value: string): void {
    this.query.set(value);
    this.resetSelection();
    this.announcer.announce(
      `${this.filtered().length} matching connections on ${this.endpoint()?.slug ?? 'no endpoint'}.`,
    );
  }
  protected showAll(): void {
    this.expanded.update((v) => !v);
    this.resetSelection();
  }
  protected showProblems(ep: EndpointSummary): void {
    if (!this.problemCount(ep)) return;
    this.select(ep.slug);
    this.query.set('');
    this.problemsOnly.set(true);
    this.expanded.set(true);
    this.resetSelection();
    const first = this.filtered()[0];
    if (first) {
      this.inspect(`service:${first.name}`);
      this.focusNode(first.name);
    }
    this.announcer.announce(
      `Showing ${this.filtered().length} unreachable connections on ${ep.slug}.`,
    );
  }
  protected clearFilters(): void {
    this.problemsOnly.set(false);
    this.query.set('');
    this.expanded.set(true);
    this.resetSelection();
    this.focusMap();
  }
  protected inspect(key: string): void {
    this.selectedNode.set(key);
    this.trace.set(null);
    this.showPath();
  }
  protected connectionChanged(name: string, enabled: boolean): void {
    this.data.patchConnectionEnabled(name, enabled);
    if (!enabled && this.problemsOnly()) {
      this.problemsOnly.set(false);
      this.expanded.set(true);
    }
    this.inspect(`service:${name}`);
    this.focusNode(name, true);
    void this.data.refresh();
  }
  protected endpointChanged(slug: string, enabled: boolean): void {
    this.data.patchEndpointEnabled(slug, enabled);
    this.problemsOnly.set(false);
    this.trace.set(null);
    void this.data.refresh();
  }
  protected added(slug: string): void {
    this.select(slug);
    this.clearFilters();
    void this.data.refresh();
  }
  /**
   * Add service: Add connection, where every kind of service is chosen (connector types and MCP servers), with the
   * selected endpoint chosen first in its last step.
   */
  protected addService(): void {
    if (this.loading() || this.data.error()) return;
    const endpoint = this.endpoint();
    void this.router.navigate(['/connections/new'], { queryParams: endpoint ? { endpoint: endpoint.slug } : {} });
  }
  protected connectService(c: MapConnection, event: Event): void {
    const endpoint = this.endpoint();
    if (endpoint && !this.mutationBlocked())
      this.setup().showConnection(c.row, endpoint, event.currentTarget as HTMLElement);
  }
  protected showPath(): void {
    if (this.traceReason()) return;
    const service =
      this.detailConnection() ?? this.visibleConnections().find((c) => c.effectiveOn)!;
    const app = this.detailApp() ?? this.apps()!.find((a) => a.connected)!;
    this.trace.set({ service: service.nodeId, app: app.client, sequence: ++this.traceSequence });
    this.announcer.announce(
      `Example path: ${app.name} through ${this.endpoint()!.slug} to ${service.name}. No request is sent.`,
    );
  }
  protected clearPath(): void {
    this.trace.set(null);
    afterNextRender(() => this.host.querySelector<HTMLElement>('#ov-show-path')?.focus(), { injector: this.injector });
  }
  protected async testAgain(name: string): Promise<void> {
    if (this.testing().includes(name) || this.mutationBlocked()) return;
    this.testing.update((v) => [...v, name]);
    let result: RetestResult;
    try {
      const answer = await this.connectionsApi.test(name);
      result = {
        name,
        ok: answer.ok,
        latencyMs: answer.ok ? answer.latencyMs : null,
        message: answer.error?.message ?? answer.needsConfirmation?.text ?? null,
      };
    } catch (error) {
      result = {
        name,
        ok: false,
        latencyMs: null,
        message: isApiError(error) ? error.detail : null,
      };
    }
    this.data.patchHealth({
      name,
      state: result.ok ? 'healthy' : 'unreachable',
      latencyMs: result.latencyMs,
      message: result.message,
      checkedAt: new Date(this.time.now()).toISOString(),
    });
    this.testing.update((v) => v.filter((n) => n !== name));
    const toast = retestToast(result);
    this.toasts.show({ tone: toast.tone, title: toast.title, body: toast.body });
    void this.data.refresh();
    this.focusMap();
  }
  protected errorText(error: unknown): string {
    return isApiError(error) ? error.detail : 'Check the local gateway and try again.';
  }
  protected errorDetails(error: unknown): string {
    return isApiError(error)
      ? `${error.status || 'No answer'}: ${error.title}\n${error.detail}`
      : error instanceof Error
        ? error.message
        : String(error);
  }
  /** Shows an endpoint the person chose and remembers it; automatic fallbacks never replace that choice. */
  private select(slug: string): void {
    this.selectedSlug.set(slug);
    safeStorage.set(ENDPOINT_STORAGE_KEY, slug);
  }
  private focusNode(name: string, toggle = false): void {
    afterNextRender(
      () => {
        const row = Array.from(this.host.querySelectorAll<HTMLElement>('[data-map-service]')).find(
          (e) => e.dataset['mapService'] === name,
        );
        row
          ?.querySelector<HTMLElement>(toggle ? 'input[role="switch"]' : 'button')
          ?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
  protected focusMap(): void {
    afterNextRender(() => this.mapTitle()?.nativeElement.focus({ preventScroll: true }), {
      injector: this.injector,
    });
  }
}
