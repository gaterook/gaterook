import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, effect, inject, input, linkedSignal, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DirectoryShare, Org, OrgPolicy, OrgProxy, PeerPath, ReceivedShare, Share, ShareInvitation, TeamsApi } from '../../core/api/teams.api';
import { EndpointsApi } from '../../core/api/endpoints.api';
import { TimeService } from '../../core/time/time.service';
import { connectorMark } from '../../kit/elements/shared/connector-categories';
import { CONNECTOR_ICONS, CONNECTOR_NAMES, connectorIcon, connectorName } from '../../kit/elements/shared/connector-icons';
import { initials } from '../../core/stores/teams.store';
import { GwIcon } from '../../kit/icons';
import { valueAt } from './org-policy';

interface MapRoute {
  address: string | null;
  name: string;
  key: string;
  status: string;
  live: boolean;
  pending?: boolean;
}

interface HostSource {
  id: string;
  key: string;
  address: string | null;
  name: string;
  device?: string | null;
  standby?: boolean;
  copy: boolean;
  closed?: string;
  services: readonly string[] | null;
  routes: MapRoute[];
}

interface MapHost {
  key: string;
  address: string | null;
  name: string;
  status: string;
  live: boolean;
  services: Set<string>;
}

interface ClientPath {
  host: string;
  status: string;
  live: boolean;
  standby?: boolean;
  pending: boolean;
}

interface MapClient {
  key: string;
  name: string;
  address: string | null;
  paths: ClientPath[];
}

/** A connector type this app names: a host's catalog may name others, which keep the plain service icon. */
const knownType = (type: unknown): type is string => typeof type === 'string'
  && (Object.hasOwn(CONNECTOR_ICONS, type) || Object.hasOwn(CONNECTOR_NAMES, type));

const pathLabel = (p: PeerPath) => p.path === 'direct' ? 'Direct P2P' : p.path === 'relay' ? 'TURN relay' : 'Connected · path unknown';

@Component({
  selector: 'gw-company-share-map',
  imports: [GwIcon, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './company-share-map.html',
  host: { class: 'gw-section' },
  styles: [`
    .gw-setup-map__network-hub .gw-setup-map__network-brand {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      padding: var(--gw-space-3);
    }
    .gw-setup-map__network-hub li {
      min-height: var(--gw-size-control-lg);
      border-block-start: var(--gw-border-width-default) solid var(--gw-color-border-subtle);
    }
    @media (min-width: 960px) {
      .gw-setup-map.gw-setup-map--wiring {
        grid-template-columns: repeat(3, minmax(0, 1fr));
        grid-template-rows: auto 1fr;
        row-gap: var(--gw-space-3);
        align-items: stretch;
      }
      .gw-setup-map--wiring .gw-setup-map__network-side {
        display: grid;
        grid-row: span 2;
        grid-template-rows: subgrid;
        align-items: center;
      }
      .gw-setup-map--wiring .gw-setup-map__network-wires { display: block; }
    }
    @media (max-width: 959.98px) { [data-map-wire-key] { display: none; } }
  `],
})
export class CompanyShareMap {
  readonly company = input.required<Org>();
  readonly hosted = input<Share | null>(null);
  readonly sources = input<readonly Share[]>([]);
  readonly received = input<readonly ReceivedShare[]>([]);
  readonly directory = input<readonly DirectoryShare[]>([]);
  readonly invitations = input<readonly ShareInvitation[]>([]);
  readonly proxies = input<readonly OrgProxy[]>([]);
  readonly policy = input<OrgPolicy | null>(null);
  readonly canAssignHost = input(false);
  readonly localName = input('This computer');

  private readonly api = inject(TeamsApi);
  private readonly endpoints = inject(EndpointsApi);
  private readonly time = inject(TimeService);
  protected readonly connectorMark = connectorMark;
  protected readonly connectorName = connectorName;
  protected readonly connectorIcon = connectorIcon;
  protected readonly serviceTypes = signal<ReadonlyMap<string, string>>(new Map());
  // The clock wakes the map only when a displayed grant, invitation, or share actually expires.
  private readonly deadlines = computed(() => [
    ...this.sources().flatMap(s => [s.expiresAt, ...s.grants.map(g => g.expiresAt)]),
    ...this.received().map(r => r.expiresAt), ...this.invitations().map(i => i.expiresAt),
    ...this.company().invitations.map(i => i.until), ...this.proxies().map(p => p.until),
  ].flatMap(at => at ? [Date.parse(at)] : []).sort((a, b) => b - a));
  private readonly expiredThrough = computed(() => {
    const now = this.time.now();
    return this.deadlines().find(at => at <= now) ?? 0;
  });
  private readonly readings = signal<readonly PeerPath[] | null>(null);
  private readonly copyServices = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  private sequence = 0;
  protected readonly refreshing = signal(false);
  protected readonly localRoutes = computed(() => !!(this.sources().length || this.received().length));
  private readonly directoryRoot = computed(() => this.directory().find(s => s.root === s.id) ?? this.directory()[0]);
  private readonly assignment = computed(() => this.received().flatMap(r => r.assignment ? [r.assignment] : [])
    .sort((a, b) => b.revision - a.revision)[0]);
  private readonly root = computed(() => this.hosted() ?? this.directoryRoot() ?? this.received()[0]);
  protected readonly title = computed(() => this.root()?.title ?? 'Shared endpoint');
  protected readonly env = computed(() => this.root()?.env);
  protected readonly paused = computed(() => [this.hosted()?.state, this.directoryRoot()?.state].includes('paused'));
  protected readonly stopped = computed(() => [this.hosted()?.state, this.directoryRoot()?.state].includes('revoked')
    || !this.current(this.hosted()?.expiresAt));
  protected readonly expanded = linkedSignal({ source: () => this.root()?.id, computation: () => false });
  protected readonly initials = initials;
  private readonly memberNames = computed(() => new Map(this.company().members.map(m => [m.person.email.toLowerCase(), m.person.name])));
  private readonly participants = computed(() => this.hosted()?.participants
    ?? this.assignment()?.participants ?? this.directoryRoot()?.participants ?? []);
  private readonly mapSources = computed(() => {
    const sources: HostSource[] = [];
    const here = this.localName();
    const mine = here.toLowerCase();
    for (const s of this.sources()) {
      const routes: MapRoute[] = [];
      const copy = s.mode === 'copy';
      for (const g of s.grants) {
        if (g.state !== 'live' || !this.current(g.expiresAt)) continue;
        const key = g.email?.toLowerCase() || g.id;
        const session = copy ? { live: false, status: g.delivered ? 'Copy delivered' : 'Awaiting copy' }
          : this.session(g.id, 'host');
        routes.push({ key, name: g.person || g.email || 'Teammate', address: g.email, ...session });
      }
      for (const i of this.invitations().filter(i => i.share === s.id && this.current(i.expiresAt))) {
        if (!routes.some(r => r.key === i.address.toLowerCase())) {
          routes.push({ key: i.address.toLowerCase(), name: i.address, address: i.address, live: false, pending: true, status: 'Invitation pending' });
        }
      }
      sources.push({ id: s.id, key: 'local', address: here, name: here, copy, services: s.services ?? null, routes,
        closed: !this.current(s.expiresAt) || s.state === 'revoked' ? 'Sharing stopped' : s.state === 'paused' ? 'Sharing paused' : undefined });
    }
    for (const r of this.received()) {
      const copy = r.mode === 'copy';
      const granted = this.current(r.expiresAt) && ['added', 'ready', 'standby', 'delivering'].includes(r.state);
      let session = { live: false, status: !this.current(r.expiresAt) ? 'Grant expired' : r.state === 'waiting' ? 'Awaiting approval' : r.state };
      if (granted) {
        session = copy ? { live: false, status: r.state === 'delivering' ? 'Awaiting copy' : 'Copy delivered' }
          : this.session(r.grant, 'recipient');
      }
      sources.push({ id: r.share || r.id, key: r.hostDevice || r.share || r.id, address: r.host, device: r.hostDevice,
        name: r.hostName || r.host || 'Remote host', standby: r.state === 'standby', copy,
        services: r.services ?? this.copyServices().get(r.id) ?? null,
        routes: [{ key: mine, name: here, address: here, ...session, pending: !granted }] });
    }
    for (const d of this.directory()) {
      let source = sources.find(s => s.id === d.id);
      if (!source) {
        source = { id: d.id, key: d.id, address: d.source.email, name: d.source.name || d.source.email || 'Remote host',
          copy: d.mode === 'copy', closed: d.state === 'paused' ? 'Sharing paused' : d.state === 'revoked' ? 'Sharing stopped' : undefined, services: null, routes: [] };
        sources.push(source);
      }
      const local = this.sources().find(s => s.id === d.id);
      for (const r of d.recipients) {
        const key = r.address.toLowerCase();
        if (source.routes.some(route => route.key === key)) continue;
        if (local?.grants.some(g => g.email?.toLowerCase() === key)) continue;
        const invited = r.state === 'sent';
        source.routes.push({ key, name: r.address, address: r.address, live: false, pending: invited,
          status: invited ? 'Invitation pending' : r.state === 'granted' ? 'Access granted · no session reported' : r.state });
      }
    }
    return sources;
  });

  protected readonly network = computed(() => {
    const hosts = new Map<string, MapHost>();
    const clients = new Map<string, MapClient>();
    const services = new Set<string>();
    const copiedServices = new Map<string, Set<string>>();
    const people = this.participants();
    const assignedHosts = new Set(people.filter(p => p.role === 'host').map(p => p.address.toLowerCase()));
    const invited = new Set(this.company().invitations.filter(i => this.current(i.until)).map(i => i.address.toLowerCase()));
    const nameOf = (address: string | null, name: string) => this.memberNames().get(address?.toLowerCase() ?? '') || name;
    const closed = this.paused() || this.stopped();
    const closedLabel = this.paused() ? 'Sharing paused' : 'Sharing stopped';
    const sources = this.mapSources();
    for (const source of sources) {
      for (const name of source.services ?? []) services.add(name);
      if (source.copy && people.length) {
        for (const route of source.routes) {
          if (!assignedHosts.has(route.key)) continue;
          const names = copiedServices.get(route.key) ?? new Set<string>();
          for (const name of source.services ?? []) names.add(name);
          copiedServices.set(route.key, names);
        }
        // The owner can give another participant the only hosting role and use the endpoint as a client.
        if (!source.address || !assignedHosts.has(source.address.toLowerCase())) continue;
      }
      let host = hosts.get(source.key);
      if (!host) {
        const proxy = source.device && this.proxies().find(p => p.device === source.device && p.state === 'active' && this.current(p.until) && p.roles.includes('serve'));
        const status = proxy ? (proxy.online ? 'Online' : 'Offline') : 'Availability unknown';
        host = { key: source.key, address: source.address, name: nameOf(source.address, source.name), services: new Set(),
          live: !closed && !source.closed && !!proxy && proxy.online, status: closed ? closedLabel : source.closed ?? status };
        hosts.set(source.key, host);
      }
      for (const name of source.services ?? []) host.services.add(name);
      for (const route of source.routes) {
        // A copy sent to an assigned host provisions the host. It is never a client session.
        if (source.copy && assignedHosts.has(route.key)) continue;
        const client = clients.get(route.key) ?? { key: route.key, name: nameOf(route.address, route.name), address: route.address, paths: [] };
        clients.set(route.key, client);
        const live = !closed && !source.closed && route.live;
        const status = closed ? closedLabel : source.closed ?? (source.standby ? 'Standby · ' + route.status : route.status);
        if (!client.paths.some(p => p.host === host.key && p.status === status)) {
          client.paths.push({ host: host.key, status, live, standby: source.standby, pending: closed || !!source.closed || !!route.pending });
        }
        if (live) {
          host.live = true;
          host.status = source.standby ? 'Standby host' : 'Active host';
        }
      }
    }
    for (const p of people) {
      const key = p.address.toLowerCase();
      const name = nameOf(p.address, p.address);
      if (p.role === 'host' && ![...hosts.values()].some(h => h.address?.toLowerCase() === key)) {
        hosts.set(key, { key, name, address: p.address, services: new Set(), live: false,
          status: closed ? closedLabel : invited.has(key) ? 'Invitation pending' : 'Availability unknown' });
      }
      if (p.role === 'client' && !clients.has(key) && ![...hosts.values()].some(h => h.address?.toLowerCase() === key)) {
        clients.set(key, { key, name, address: p.address, paths: [] });
      }
    }
    for (const host of hosts.values()) {
      for (const name of copiedServices.get(host.address?.toLowerCase() ?? '') ?? []) host.services.add(name);
    }
    for (const c of clients.values()) {
      if (c.paths.length) continue;
      const pending = invited.has(c.key);
      const status = closed ? closedLabel : pending ? 'Invitation pending' : 'Assigned · no session reported';
      c.paths = [...hosts.keys()].map(host => ({ host, status, live: false, pending: closed || pending }));
    }
    return { hosts, clients: [...clients.values()], services: [...services], servicesKnown: sources.some(s => s.services !== null),
      copyOnly: sources.length > 0 && sources.every(s => s.copy) && !assignedHosts.size };
  });

  private readonly hostPolicy = computed(() => {
    const copy = valueAt(this.policy(), 'modes.copy.' + this.env());
    const serve = valueAt(this.policy(), 'proxies.serve.' + this.env());
    if (this.env() === 'prod' || copy === 'not-allowed' || serve === 'not-allowed') return 'original-only';
    return copy === 'allowed' && serve === 'allowed' ? 'allowed' : 'unknown';
  });
  protected readonly assignAt = computed(() => {
    const share = this.hosted();
    return share?.state === 'active' && this.canAssignHost() && this.hostPolicy() === 'allowed' && !this.paused() && !this.stopped()
      && this.network().hosts.size <= 1 ? share.root ?? share.id : null;
  });
  protected readonly hostSummary = computed(() => {
    const { hosts } = this.network();
    if (this.stopped()) return 'Sharing stopped';
    if (this.paused()) return 'Sharing paused';
    if (!hosts.size) return 'No host assigned';
    if (this.hostPolicy() === 'original-only') return 'Original host only';
    if (hosts.size === 1) return 'No backup host';
    const incoming = this.received();
    const open = new Set(this.readings()?.filter(p => p.role === 'recipient').map(p => p.grant));
    const ready = incoming.some(primary => primary.state === 'added' && primary.assignment && primary.hostDevice
      && primary.grant && open.has(primary.grant) && this.current(primary.expiresAt)
      && incoming.some(backup => backup.state === 'standby' && backup.hostDevice && backup.hostDevice !== primary.hostDevice
        && backup.grant && open.has(backup.grant) && this.current(backup.expiresAt)
        && primary.assignment?.root === backup.assignment?.root && primary.assignment?.revision === backup.assignment?.revision
        && backup.endpoints.some(endpoint => primary.endpoints.includes(endpoint))));
    return ready ? 'Failover ready' : 'Backup availability unconfirmed';
  });

  protected readonly visibleServices = computed(() => this.expanded() ? this.network().services : this.network().services.slice(0, 3));
  private readonly canvas = viewChild<ElementRef<SVGSVGElement>>('canvas');
  protected readonly wires = signal<{ path: string; active: boolean; pending: boolean }[]>([]);

  constructor() {
    effect(onCleanup => {
      const endpoint = this.hosted()?.endpoint;
      // Shared with you: the types the host's catalog gave each service, so they show the same marks as the host's.
      const received = new Map<string, string>();
      for (const r of this.received()) {
        for (const [name, type] of Object.entries(r.serviceTypes ?? {})) if (knownType(type) && !received.has(name)) received.set(name, type);
      }
      this.serviceTypes.set(received);
      if (!endpoint) return;
      let current = true;
      onCleanup(() => { current = false; });
      void this.endpoints.get(endpoint).then(detail => {
        if (current) this.serviceTypes.set(new Map(detail.connections.map(c => [c.name, c.type])));
      }, () => undefined);
    });
    effect(onCleanup => {
      const sources = this.sources();
      const received = this.received();
      this.readings.set(null);
      this.copyServices.set(new Map());
      if (!sources.length && !received.length) return;
      let current = true;
      void this.refresh();
      const copies = received.filter(r => r.mode === 'copy' && r.grant && r.copy?.hash && !r.services);
      void Promise.all(copies.map(async r => {
        const preview = await this.api.copyPreview(r.grant!).catch(() => null);
        return [r.id, preview?.connections.map(c => c.name)] as const;
      })).then(results => {
        if (current) this.copyServices.set(new Map(results.flatMap(([id, names]) => names ? [[id, names]] : [])));
      });
      const timer = setInterval(() => { if (!document.hidden) void this.refresh(); }, 5_000);
      onCleanup(() => { current = false; ++this.sequence; clearInterval(timer); });
    });
    afterRenderEffect(onCleanup => {
      const canvas = this.canvas()?.nativeElement;
      const stage = canvas?.parentElement;
      if (!canvas || !stage) return;
      const network = this.network();
      this.visibleServices();
      const bounds = (selector: string) => new Map(Array.from(stage.querySelectorAll<HTMLElement>(selector))
        .map(el => [el.dataset['key']!, el.getBoundingClientRect()]));
      const draw = () => {
        const box = canvas.getBoundingClientRect();
        const wires: { path: string; active: boolean; pending: boolean }[] = [];
        if (box.width && box.height) {
          const hosts = bounds('[data-map-host]'), clients = bounds('[data-map-client]'), services = bounds('[data-map-service]');
          const link = (left?: DOMRect, right?: DOMRect, active = false, pending = false) => {
            if (!left || !right || left.right > right.left) return;
            const x1 = left.right - box.left, x2 = right.left - box.left, mid = (x1 + x2) / 2;
            const y1 = left.top + left.height / 2 - box.top, y2 = right.top + right.height / 2 - box.top;
            wires.push({ path: `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`, active, pending });
          };
          for (const c of network.clients) {
            for (const p of c.paths) link(clients.get(c.key), hosts.get(p.host), p.live && !p.standby, p.pending);
          }
          for (const h of network.hosts.values()) {
            for (const service of h.services) link(hosts.get(h.key), services.get(service), false, this.paused() || this.stopped());
          }
        }
        this.wires.set(wires);
      };
      draw();
      if (typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(draw);
        observer.observe(stage);
        stage.querySelectorAll('[data-key]').forEach(el => observer.observe(el));
        onCleanup(() => observer.disconnect());
      }
    });
  }

  private current(deadline?: string | null): boolean {
    return deadline == null || Date.parse(deadline) > this.expiredThrough();
  }

  private session(grant: string | null, role: PeerPath['role']) {
    const readings = this.readings();
    const paths = readings?.filter(p => p.grant === grant && p.role === role) ?? [];
    if (paths.length) return { live: true, status: [...new Set(paths.map(pathLabel))].join(' · ') };
    return { live: false, status: readings === null ? 'Access granted · session unknown' : 'Access granted · no open session' };
  }

  protected async refresh(): Promise<void> {
    const read = ++this.sequence;
    this.refreshing.set(true);
    try {
      const paths = await this.api.peerPaths();
      if (read === this.sequence) this.readings.set(paths);
    } catch {
      if (read === this.sequence) this.readings.set(null);
    } finally {
      if (read === this.sequence) this.refreshing.set(false);
    }
  }
}
