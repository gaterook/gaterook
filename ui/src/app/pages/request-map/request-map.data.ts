import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { ConnectionsApi } from '../../core/api/connections.api';
import { ClientsApi, ClientsView } from '../../core/api/clients.api';
import { EndpointDetail, EndpointsApi } from '../../core/api/endpoints.api';
import { RequestMapApi, RouteCalls } from '../../core/api/request-map.api';
import { ReceivedShare, Share, TeamsApi } from '../../core/api/teams.api';
import { EventStream } from '../../core/events/event-stream';
import { GatewayEvents } from '../../core/events/gateway-events';
import { TeamsStore } from '../../core/stores/teams.store';
import { TimeService } from '../../core/time/time.service';
import { MapSources, PERIODS, PeriodKey, mapModel } from './request-map-view';

/** How long after a call the period's figures are read again, so a burst of calls costs one request. */
export const ROUTES_DELAY_MS = 2_500;
/** How often the figures and who is connected are read again while nothing else asks for it. */
export const REFRESH_MS = 20_000;

export type CallEvent = GatewayEvents['audit.call'];

/**
 * What the Request map shows and how it stays current (ARCHITECTURE.md §8.6 "Request map"): endpoints with their
 * connections, this computer's AI apps, the shares teammates use, and the calls of the chosen period by route. Every
 * part fails on its own: the map draws what loaded. Every call event is handed to the page as it arrives, and the
 * period's figures follow a moment later.
 */
@Injectable()
export class RequestMapData {
  private readonly endpointsApi = inject(EndpointsApi);
  private readonly connectionsApi = inject(ConnectionsApi);
  private readonly clientsApi = inject(ClientsApi);
  private readonly teamsApi = inject(TeamsApi);
  private readonly mapApi = inject(RequestMapApi);
  private readonly teams = inject(TeamsStore);
  private readonly events = inject(EventStream);
  private readonly time = inject(TimeService);

  private readonly periodSignal = signal<PeriodKey>('hour');
  private readonly sourcesSignal = signal<MapSources>({ endpoints: [], clients: null, shares: [], received: [], routes: [] });
  private readonly loadedSignal = signal(false);
  private readonly errorSignal = signal(false);

  readonly period = this.periodSignal.asReadonly();
  /** True once the first load ended, whatever it brought. */
  readonly loaded = this.loadedSignal.asReadonly();
  /** The endpoints did not load: there is nothing to draw. */
  readonly error = this.errorSignal.asReadonly();
  readonly model = computed(() => mapModel(this.sourcesSignal()));

  private readonly listeners = new Set<(event: CallEvent) => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private readonly unsubscribe: (() => void)[] = [];

  constructor() {
    inject(DestroyRef).onDestroy(() => this.stop());
  }

  /** Loads everything and follows the core's events until the page goes away. */
  start(): Promise<void> {
    this.unsubscribe.push(
      this.events.on('audit.call', (event) => {
        for (const listener of this.listeners) listener(event);
        this.schedule();
      }),
      this.events.on('team.window-request', () => void this.loadShares()),
      this.events.on('team.received', () => void this.loadShares()),
      this.events.on('team.inbox', () => void this.loadShares()),
    );
    this.interval = setInterval(() => void this.refresh(), REFRESH_MS);
    return this.load();
  }

  /** Hands every call event to the page as it arrives, each one: a burst loses none. Returns how to stop. */
  onCall(listener: (event: CallEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setPeriod(period: PeriodKey): Promise<void> {
    if (period === this.periodSignal()) return Promise.resolve();
    this.periodSignal.set(period);
    return this.loadRoutes();
  }

  /** Everything again, after a failure. */
  async load(): Promise<void> {
    this.errorSignal.set(false);
    await Promise.all([this.loadEndpoints(), this.loadClients(), this.loadConnections(), this.loadShares(), this.loadRoutes()]);
    this.loadedSignal.set(true);
  }

  private async refresh(): Promise<void> {
    if (this.stopped || typeof document !== 'undefined' && document.hidden) return;
    await Promise.all([this.loadEndpoints(), this.loadClients(), this.loadConnections(), this.loadShares(), this.loadRoutes()]);
  }

  private schedule(): void {
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.loadRoutes();
    }, ROUTES_DELAY_MS);
  }

  private async loadEndpoints(): Promise<void> {
    try {
      const list = await this.endpointsApi.list();
      const details = await Promise.all(list.map((endpoint) => this.endpointsApi.get(endpoint.slug).catch(() => null)));
      this.errorSignal.set(false);
      this.patch({ endpoints: details.filter((detail): detail is EndpointDetail => detail !== null) });
    } catch {
      this.errorSignal.set(true);
    }
  }

  private async loadConnections(): Promise<void> {
    const list = await this.connectionsApi.list().catch(() => null);
    if (list) this.patch({ connections: list.items });
  }

  private async loadClients(): Promise<void> {
    const clients: ClientsView | null = await this.clientsApi.list().catch(() => null);
    if (clients) this.patch({ clients });
  }

  /**
   * What this computer shares (only for a signed-in account) and what teammates share with it. What it received is
   * kept here and read whatever the account: its connections are in endpoints, signed in or not.
   */
  private async loadShares(): Promise<void> {
    const received: ReceivedShare[] | null = await this.teamsApi.received().catch(() => null);
    if (received) this.patch({ received });
    if (!this.teams.signedIn()) {
      this.patch({ shares: [] });
      return;
    }
    const shares: Share[] | null = await this.teamsApi.shares().catch(() => null);
    if (shares) this.patch({ shares });
  }

  private async loadRoutes(): Promise<void> {
    const period = this.periodSignal();
    const to = this.time.now();
    const from = to - (PERIODS.find((p) => p.key === period)?.ms ?? 3_600_000);
    const routes: RouteCalls[] | null = await this.mapApi
      .routes(new Date(from).toISOString(), new Date(to).toISOString())
      .then((answer) => answer.routes)
      .catch(() => null);
    // An answer for a period that is no longer chosen is dropped.
    if (routes && period === this.periodSignal()) this.patch({ routes });
  }

  private patch(part: Partial<MapSources>): void {
    if (!this.stopped) this.sourcesSignal.update((sources) => ({ ...sources, ...part }));
  }

  private stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.interval) clearInterval(this.interval);
    for (const off of this.unsubscribe) off();
    this.listeners.clear();
  }
}
