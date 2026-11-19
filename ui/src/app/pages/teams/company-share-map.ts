import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { DirectoryShare, ManagedShare, Org, PeerPath, ReceivedShare, Share, ShareParticipant, ShareRoleRequest, TeamsApi } from '../../core/api/teams.api';
import { GwIcon } from '../../kit/icons';

interface ShareRoute {
  readonly id: string;
  readonly copy: boolean;
  readonly client: string;
  readonly host: string;
  readonly paths: readonly string[];
  readonly services: readonly string[] | null;
}
const pathLabel = (p: PeerPath) => p.path === 'direct' ? 'Direct P2P' : p.path === 'relay' ? 'TURN relay' : 'Connected · path unknown';

@Component({
  selector: 'gw-company-share-map',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './company-share-map.html',
  styles: [`
    :host { display: block; }
    .route { display: grid; grid-template-columns: minmax(8rem,1fr) auto minmax(8rem,1fr) auto minmax(8rem,1fr);
      align-items: center; gap: var(--gw-space-3); padding-block: var(--gw-space-3); }
    .route + .route { border-top: 1px solid var(--gw-color-border-default); }
    .node { display: grid; gap: var(--gw-space-1); min-width: 0; overflow-wrap: anywhere; }
    .path { display: inline-block; margin-inline-end: var(--gw-space-1); }
    @media(max-width: 700px) { .route { grid-template-columns: 1fr; } .route > svg { transform: rotate(90deg); } }
  `],
})
export class CompanyShareMap {
  readonly company = input.required<Org>();
  readonly hosted = input<Share | null>(null);
  readonly sources = input<readonly Share[]>([]);
  readonly received = input<readonly ReceivedShare[]>([]);
  readonly directory = input<readonly DirectoryShare[]>([]);
  readonly managed = input<ManagedShare | null>(null);
  readonly requests = input<readonly ShareRoleRequest[]>([]);
  readonly localName = input('This computer');
  readonly canEdit = input(false);
  readonly pending = input<string | null>(null);
  readonly roleChange = output<ShareParticipant>();
  private readonly receivedAssignment = computed(() => this.received().flatMap(r => r.assignment ? [r.assignment] : [])
    .sort((a, b) => b.revision - a.revision)[0] ?? null);
  private readonly rootDirectory = computed(() => this.directory().find(s => s.root === s.id) ?? this.directory().at(0));
  protected readonly pendingByAddress = computed(() => new Map(this.requests().map(r => [r.address.toLowerCase(), r])));
  protected readonly exchange = computed(() => this.company().hostApproval === 'admins' && this.managed()?.hostExchange === true);
  protected readonly participants = computed(() => {
    const known = this.managed()?.participants ?? this.hosted()?.participants ?? this.receivedAssignment()?.participants ?? this.rootDirectory()?.participants ?? [];
    return known.map(p => this.pendingByAddress().get(p.address.toLowerCase())?.role === 'client' ? { ...p, role: 'client' as const } : p);
  });
  protected readonly production = computed(() => (this.hosted()?.env ?? this.managed()?.env ?? this.rootDirectory()?.env) === 'prod');
  protected readonly localRoutes = computed(() => this.sources().length > 0 || this.received().length > 0);
  protected readonly hostCount = computed(() => this.participants().filter(p => p.role === 'host').length);

  private readonly api = inject(TeamsApi);
  private readonly readings = signal<readonly PeerPath[] | null>(null);
  private readonly copying = signal<{ id: string; services: readonly string[] }[]>([]);
  private sequence = 0;
  protected readonly refreshing = signal(false);
  protected readonly routes = computed(() => {
    const readings = this.readings();
    const statuses = (grant: string | null, role: PeerPath['role'], connected: number): string[] => {
      const observed = readings?.filter(p => p.grant === grant && p.role === role).map(pathLabel) ?? [];
      if (observed.length) return observed;
      if (readings !== null) return ['Offline · no open session'];
      return [connected > 0 ? 'Connected · path unknown' : 'Connection status unavailable'];
    };
    const rows: ShareRoute[] = [];
    const described = new Set<string>();
    const recipientKey = (share: string, address: string) => share + '/' + address.toLowerCase();
    for (const share of this.sources()) {
      for (const g of share.grants) {
        if (g.email) described.add(recipientKey(share.id, g.email));
        rows.push({ id: g.id, copy: share.mode === 'copy', client: g.person || g.email || 'Teammate', host: this.localName(),
          paths: statuses(g.id, 'host', g.sessions), services: share.services ?? null });
      }
      if (!share.grants.length && !this.directory().some(d => d.id === share.id && d.recipients.length)) rows.push({ id: share.id, copy: share.mode === 'copy', client: 'No connected recipients', host: this.localName(),
        paths: [], services: share.services ?? null });
    }
    for (const r of this.received()) {
      if (r.share) described.add(recipientKey(r.share, this.localName()));
      rows.push({ id: r.id, copy: r.mode === 'copy', client: this.localName(), host: r.hostName || r.host || 'Remote host',
        paths: statuses(r.grant, 'recipient', r.connected ? 1 : 0),
        services: r.services ?? this.copying().find(c => c.id === r.id)?.services ?? null });
    }
    for (const share of this.directory()) {
      const host = share.source.name || share.source.email || 'Remote host';
      const local = this.sources().find(s => s.id === share.id);
      const received = this.received().find(r => r.share === share.id);
      const services = local?.services ?? received?.services ?? null;
      for (const recipient of share.recipients) {
        const key = recipientKey(share.id, recipient.address);
        if (described.has(key)) continue;
        described.add(key);
        const state = recipient.state === 'granted' ? 'Access granted' : recipient.state === 'sent' ? 'Invited'
          : recipient.state.charAt(0).toUpperCase() + recipient.state.slice(1);
        rows.push({ id: key, copy: share.mode === 'copy', client: recipient.address, host,
          paths: [state, 'Path not observed on this computer'], services });
      }
      if (!share.recipients.length && !local && !received) {
        rows.push({ id: share.id, copy: share.mode === 'copy', client: 'No recipients listed', host,
          paths: [], services });
      }
    }
    return rows;
  });

  protected readonly audience = computed(() => {
    const s = this.hosted();
    const audience = s?.audience ?? this.managed()?.audience ?? this.receivedAssignment()?.audience;
    const name = (id: string) => this.company().teams.find(t => t.id === id)?.name ?? id;
    if (audience?.kind === 'organization') return this.company().name + ' · all current members';
    if (audience?.kind === 'teams') return audience.teams.map(name).join(', ') + ' · current team members';
    if (audience?.kind === 'people') return audience.addresses.join(', ');
    return s?.team ? name(s.team) : null;
  });

  constructor() {
    effect(onCleanup => {
      const received = this.received();
      this.hosted();
      this.readings.set(null);
      this.copying.set([]);
      if (!this.localRoutes()) return;
      let current = true;
      void this.refresh();
      const copies = received.filter(r => r.mode === 'copy' && r.grant && r.copy?.hash);
      void Promise.all(copies.map(async r => {
        const preview = await this.api.copyPreview(r.grant!).catch(() => null);
        return preview ? [{ id: r.id, services: preview.connections.map(c => c.name) }] : [];
      })).then(groups => { if (current) this.copying.set(groups.flat()); });
      const timer = setInterval(() => { if (!document.hidden) void this.refresh(); }, 5_000);
      onCleanup(() => { current = false; ++this.sequence; clearInterval(timer); });
    });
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
