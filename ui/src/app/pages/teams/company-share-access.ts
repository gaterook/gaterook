import { ChangeDetectionStrategy, Component, ElementRef, afterNextRender, computed, inject, input, linkedSignal, output, resource, viewChild } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { DirectoryShare, ManagedShare, Org, OrgPolicy, ReceivedShare, Share, ShareGrant, ShareParticipant, ShareRoleRequest, TeamsApi } from '../../core/api/teams.api';
import { initials } from '../../core/stores/teams.store';
import { TimeService } from '../../core/time/time.service';
import { MODES } from '../../kit/elements/shared/dictionaries';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { valueAt } from './org-policy';
import { audienceRoster } from './share-audience';

type Role = ShareParticipant['role'];

interface AccessRow {
  address: string;
  name: string;
  teams: readonly string[];
  role: Role | null;
  invited: boolean;
  self: boolean;
  grants: ShareGrant[];
  endedGrant: boolean;
}

@Component({
  selector: 'gw-company-share-access',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, GwIcon, GwMenu, GwMenuTrigger],
  templateUrl: './company-share-access.html',
  styles: [':host { display: contents; }'],
})
export class CompanyShareAccess {
  readonly company = input.required<Org>();
  readonly shareId = input.required<string>();
  readonly direction = input.required<'incoming' | 'outgoing' | 'directory'>();
  readonly hosted = input<Share | null>(null);
  readonly received = input<readonly ReceivedShare[]>([]);
  readonly directory = input<readonly DirectoryShare[]>([]);
  readonly managed = input<ManagedShare | null>(null);
  readonly requests = input<readonly ShareRoleRequest[]>([]);
  readonly policy = input<OrgPolicy | null>(null);
  readonly localName = input('');
  readonly canEdit = input(false);
  readonly pending = input<string | null>(null);
  readonly busy = input(false);
  readonly canResume = input(false);
  readonly status = input<{ text: string; tone: string } | null>(null);
  readonly roleChange = output<ShareParticipant>();
  readonly pauseShare = output<Share>();
  readonly resumeShare = output<Share>();
  readonly stopShare = output<{ share: Share; event: Event }>();
  readonly revokeGrant = output<{ share: Share; grant: ShareGrant; event: Event }>();

  private readonly participants = viewChild.required<ElementRef<HTMLElement>>('participants');
  private readonly time = inject(TimeService);
  private readonly api = inject(TeamsApi);
  protected readonly initials = initials;
  protected readonly modes = MODES;
  protected readonly roles = ['client', 'host'] as const;
  protected readonly incoming = computed(() => this.direction() === 'incoming');
  private readonly directoryRoot = computed(() => this.directory().find(s => s.id === this.shareId()) ?? this.directory()[0]);
  private readonly receivedAssignment = computed(() => this.received().flatMap(r => r.assignment ? [r.assignment] : [])
    .sort((a, b) => b.revision - a.revision)[0]);
  private readonly audience = computed(() => this.managed()?.audience ?? this.hosted()?.audience ?? this.receivedAssignment()?.audience);
  protected readonly audienceLabel = computed(() => {
    const audience = this.audience();
    const teamName = (id: string) => this.company().teams.find(t => t.id === id)?.name ?? id;
    if (audience?.kind === 'organization') return this.company().kind === 'group' ? 'Whole group' : 'Whole company';
    if (audience?.kind === 'teams') return 'Teams · ' + audience.teams.map(teamName).join(', ');
    if (audience?.kind === 'people') return 'People · ' + audience.addresses.join(', ');
    const team = this.hosted()?.team;
    return team ? 'Team · ' + teamName(team) : 'Unavailable on this computer';
  });
  protected readonly title = computed(() => this.hosted()?.title ?? this.directoryRoot()?.title ?? this.received()[0]?.title);
  private readonly preview = resource({
    params: () => this.incoming() ? this.received().find(r => r.mode === 'copy' && r.grant && r.copy?.hash
      && !r.copy.suspended && ['ready', 'added'].includes(r.state) && (!r.expiresAt || Date.parse(r.expiresAt) > this.time.now())) : undefined,
    loader: async ({ params: r }) => {
      const copy = await this.api.copyPreview(r.grant!).catch(() => null);
      if (!copy || copy.version !== r.copy?.version || copy.hash !== r.copy.hash) return null;
      return { endpoint: copy.endpoint.slug, services: copy.connections.map(c => c.name),
        tools: copy.connections.flatMap(c => c.tools.filter(t => t.mode !== 'OFF')
          .map(t => ({ connection: c.name, tool: t.toolKey, mode: t.mode }))) };
    },
  });
  protected readonly slug = computed(() => this.hosted()?.endpoint ?? this.preview.value()?.endpoint);
  protected readonly services = computed(() => this.hosted()?.services ?? this.received().find(r => r.services != null)?.services
    ?? this.preview.value()?.services);
  protected readonly permissions = computed(() => this.hosted()?.toolAccess ?? this.preview.value()?.tools);
  protected readonly receivedFrom = computed(() => {
    const hosts = this.received().map(r => r.hostName || r.host).filter((name): name is string => !!name);
    return [...new Set(hosts)].join(', ');
  });
  protected readonly badge = computed(() => this.status() ?? { text: this.directoryRoot()?.state ?? 'Unavailable', tone: 'neutral' });
  private readonly env = computed(() => this.hosted()?.env ?? this.managed()?.env ?? this.directoryRoot()?.env ?? this.received()[0]?.env);
  protected readonly originalOnly = computed(() => {
    const env = this.env();
    return env === 'prod' || valueAt(this.policy(), 'modes.copy.' + env) === 'not-allowed'
      || valueAt(this.policy(), 'proxies.serve.' + env) === 'not-allowed';
  });
  protected readonly activeSource = computed(() => {
    const s = this.hosted();
    return !this.incoming() && s && (!s.root || s.root === s.id) && ['active', 'paused'].includes(s.state) && Date.parse(s.expiresAt) > this.time.now() ? s : null;
  });
  protected readonly editable = computed(() => {
    if (!this.canEdit()) return false;
    const root = this.hosted()?.id === this.shareId() ? this.hosted() : null;
    const expiresAt = root?.expiresAt ?? this.managed()?.expiresAt;
    return (root?.state ?? this.directoryRoot()?.state) === 'active' && !!expiresAt && Date.parse(expiresAt) > this.time.now();
  });
  protected readonly exchange = computed(() => this.company().hostApproval === 'admins' && !!this.managed()?.hostExchange);
  protected readonly pendingByAddress = computed(() => new Map(this.requests().map(request => [request.address.toLowerCase(), request])));
  protected readonly rows = computed(() => {
    const org = this.company();
    const roster = new Map(audienceRoster(org, null, [], this.time.minute()).map(p => [p.address, p]));
    const rows = new Map<string, AccessRow>();
    const ensure = (address: string, fallbackName?: string | null) => {
      const key = address.toLowerCase();
      const existing = rows.get(key);
      if (existing) return existing;
      const p = roster.get(key);
      const row: AccessRow = { address, name: p?.name || fallbackName || address,
        teams: org.teams.filter(t => p?.teams.has(t.id)).map(t => t.name), role: null,
        invited: p?.pending ?? false, self: key === this.localName().toLowerCase(), grants: [], endedGrant: false };
      rows.set(key, row);
      return row;
    };
    const roles = this.managed()?.participants ?? this.hosted()?.participants ?? this.receivedAssignment()?.participants ?? this.directoryRoot()?.participants ?? [];
    for (const p of roles) {
      ensure(p.address).role = this.pendingByAddress().get(p.address.toLowerCase())?.role === 'client' ? 'client' : p.role;
    }
    const source = this.hosted();
    for (const g of source?.grants ?? []) {
      if (g.share !== source?.id) continue;
      if (g.state === 'live' && Date.parse(g.expiresAt) > this.time.minute()) {
        ensure(g.email || g.id, g.person).grants.push(g);
      } else if (g.email) {
        const assigned = rows.get(g.email.toLowerCase());
        if (assigned) assigned.endedGrant = true;
      }
    }
    for (const s of this.directory()) {
      for (const recipient of s.recipients) {
        if (recipient.state === 'sent') ensure(recipient.address).invited = true;
        if (recipient.state === 'granted') ensure(recipient.address);
      }
    }
    if (this.incoming() && !roles.length) {
      for (const r of this.received()) {
        if (!r.grant || !['ready', 'added', 'standby'].includes(r.state)
          || (r.expiresAt && !(Date.parse(r.expiresAt) > this.time.minute()))) continue;
        const me = ensure(this.localName());
        if (r.mode !== 'copy') {
          me.role = 'client';
          if (r.host || r.hostName) ensure(r.host || r.hostName!, r.hostName).role = 'host';
        } else if (r.copy?.hosted) {
          me.role = 'host';
        }
      }
    }
    return [...rows.values()];
  });
  protected readonly hasGrants = computed(() => !!this.activeSource() && this.rows().some(row => this.canRevoke(row)));
  protected readonly hostCount = computed(() => this.rows().filter(p => p.role === 'host').length);

  // Each native confirmation binds one participant to the reviewed share revision.
  protected readonly draft = linkedSignal<string, ShareParticipant | null>({
    source: () => JSON.stringify([this.company().id, this.company().version, this.localName(), this.shareId(), this.direction(), this.editable(), this.originalOnly(),
      this.hosted()?.revision, this.managed()?.revision, this.requests(), this.rows().map(p => [p.address, p.role])]),
    computation: () => null,
  });

  constructor() {
    const route = inject(ActivatedRoute);
    afterNextRender(() => {
      if (route.snapshot.fragment === 'participants') {
        const target = this.participants().nativeElement;
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: 'start' });
      }
    });
  }

  protected canRevoke(row: AccessRow): boolean {
    return !!this.activeSource() && row.grants.length > 0 && !row.self && !(row.role === 'host' && this.hostCount() === 1);
  }

  protected disabled(row: AccessRow, role: Role): boolean {
    const waiting = this.pendingByAddress().get(row.address.toLowerCase());
    const draft = this.draft();
    return this.busy() || !!this.pending() || !this.editable() || !row.role || (!!draft && draft.address !== row.address)
      || (!!waiting && !(waiting.role === 'host' && this.exchange() && role === 'host'))
      || (role === 'client' && row.role === 'host' && this.hostCount() === 1)
      || (role === 'host' && row.role !== 'host' && this.originalOnly());
  }

  protected choose(row: AccessRow, role: Role): void {
    if (!this.disabled(row, role)) this.draft.set(role === row.role ? null : { address: row.address, role });
  }

  protected save(): void {
    const change = this.draft();
    const row = this.rows().find(p => p.address === change?.address);
    if (!change || !row || this.disabled(row, change.role)) return;
    this.draft.set(null);
    this.roleChange.emit(change);
  }
}
