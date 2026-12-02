import { ChangeDetectionStrategy, Component, ElementRef, afterNextRender, computed, inject, input, linkedSignal, output, resource, signal, viewChild } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { DirectoryShare, ManagedShare, Org, OrgPolicy, ReceivedShare, Share, ShareAudience, ShareCeiling, ShareGrant, ShareInvitation, ShareParticipant, ShareRoleRequest, ShareToolChange, ShareToolChoice, TeamsApi } from '../../core/api/teams.api';
import { initials } from '../../core/stores/teams.store';
import { TimeService } from '../../core/time/time.service';
import { connectorMark } from '../../kit/elements/shared/connector-categories';
import { connectorIcon, connectorName } from '../../kit/elements/shared/connector-icons';
import { MODES } from '../../kit/elements/shared/dictionaries';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { valueAt } from './org-policy';
import { audienceRoster } from './share-audience';
import { ShareAudienceSelect } from './share-audience-select';

type Role = ShareParticipant['role'];

/** One tool of the share in the owner's editor: its choice, the ceiling the editor shows, and whether that is a change. */
interface ToolRow {
  key: string;
  choice: ShareToolChoice;
  ceiling: ShareCeiling;
  changed: boolean;
}

/**
 * How much a ceiling lets run without a person, as the gate ranks the modes: Off nothing, Approval nothing unasked,
 * Read only the reads, Bypass everything (not their declaration order). A higher one gives teammates more.
 */
const RANK: Readonly<Record<ShareCeiling, number>> = { OFF: 0, APPROVAL: 1, READ_ONLY: 2, BYPASS: 3 };

/** The modes a shared tool may run in, in the order the kit shows them. */
const SHARED_MODES = ['READ_ONLY', 'APPROVAL', 'BYPASS'] as const;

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
  imports: [RouterLink, GwIcon, GwMenu, GwMenuTrigger, ShareAudienceSelect],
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
  readonly canEditAudience = input(false);
  readonly audienceChange = output<ShareAudience>();
  readonly pending = input<string | null>(null);
  readonly busy = input(false);
  readonly canResume = input(false);
  readonly status = input<{ text: string; tone: string } | null>(null);
  readonly roleChange = output<ShareParticipant>();
  readonly pauseShare = output<Share>();
  readonly resumeShare = output<Share>();
  readonly stopShare = output<{ share: Share; event: Event }>();
  readonly revokeGrant = output<{ share: Share; grant: ShareGrant; event: Event }>();
  /** Whether the person changes this share's tools and how it runs here: its owner's computer, not a route it serves. */
  readonly toolsEditable = input(false);
  /** Whether the desktop app can confirm a change that widens access. */
  readonly canConfirm = input(false);
  /** The invitations of this computer's shares that wait for their people. */
  readonly invitations = input<readonly ShareInvitation[]>([]);
  readonly toolsChange = output<{ share: Share; changes: ShareToolChange[]; widens: boolean }>();
  readonly settingChange = output<{ share: Share; setting: 'approvals' | 'access' | 'updates'; on: boolean; input: HTMLInputElement }>();
  readonly withdrawInvitation = output<{ share: Share; invitation: ShareInvitation }>();
  readonly addPeople = output<{ share: Share; invitees: { address: string; external: boolean }[] }>();

  private readonly participants = viewChild.required<ElementRef<HTMLElement>>('participants');
  private readonly time = inject(TimeService);
  private readonly api = inject(TeamsApi);
  protected readonly initials = initials;
  protected readonly connectorMark = connectorMark;
  protected readonly connectorIcon = connectorIcon;
  protected readonly connectorName = connectorName;
  protected readonly ceilingWords: Readonly<Record<ShareCeiling, string>> = { OFF: 'Off', READ_ONLY: 'Read only', APPROVAL: 'Approval', BYPASS: 'Bypass' };
  /** The owner's unsaved tool choices by connection and tool, dropped when the share changes. */
  protected readonly toolDraft = linkedSignal<string, ReadonlyMap<string, ShareCeiling>>({
    source: () => JSON.stringify([this.hosted()?.id, this.hosted()?.version]),
    computation: () => new Map(),
  });
  /** A share that follows its endpoint takes in new tools Read only, as the gate does; others leave them off. */
  private readonly follows = computed(() => this.hosted()?.updates === 'auto' && this.hosted()?.env !== 'prod');
  protected readonly toolRows = computed<ToolRow[]>(() => {
    const draft = this.toolDraft();
    return (this.hosted()?.toolChoices ?? []).map(choice => {
      const key = choice.connection + '/' + choice.tool;
      const now = this.runsAs(choice);
      const ceiling = draft.get(key) ?? now;
      return { key, choice, ceiling, changed: ceiling !== now };
    });
  });
  protected readonly sharedCount = computed(() => this.toolRows().filter(t => t.ceiling !== 'OFF').length);
  protected readonly toolChanges = computed(() => this.toolRows().filter(t => t.changed));
  protected readonly wideningCount = computed(() => this.toolChanges().filter(t => this.widens(t)).length);
  protected readonly toolsWiden = computed(() => this.wideningCount() > 0);
  protected readonly allModes = SHARED_MODES;
  /** The tools grouped by the service they run on, as the kit's tool-policy list shows them. */
  protected readonly toolGroups = computed(() => {
    const groups = new Map<string, { connection: string; type: string; rows: ToolRow[]; shared: number; added: number }>();
    for (const row of this.toolRows()) {
      const g = groups.get(row.choice.connection) ?? { connection: row.choice.connection, type: row.choice.type, rows: [], shared: 0, added: 0 };
      g.rows.push(row);
      if (row.ceiling !== 'OFF') g.shared++;
      if (row.choice.added && row.ceiling === 'OFF') g.added++;
      groups.set(row.choice.connection, g);
    }
    return [...groups.values()];
  });
  protected readonly newToolCount = computed(() => this.toolRows().filter(t => t.choice.added && t.ceiling === 'OFF').length);
  /** People of the share's team (or company) not invited yet, whom its owner may add to a share without roles. */
  protected readonly addable = computed(() => {
    const s = this.hosted();
    if (!s || !this.activeSource() || s.participants?.length) return [];
    const taken = new Set(this.rows().map(r => r.address.toLowerCase()));
    const team = s.team ? this.company().teams.find(t => t.id === s.team) : null;
    const people = team ? team.members.map(m => m.person) : this.company().members.map(m => m.person);
    return people.filter(p => p.email && !taken.has(p.email.toLowerCase()) && p.email.toLowerCase() !== this.localName().toLowerCase())
      .map(p => ({ value: p.email, label: p.name || p.email, detail: p.email }));
  });
  /** Whether this share takes people added on its page: one of this computer's own, active, without roles. */
  protected readonly canAddPeople = computed(() => !!this.activeSource() && !this.hosted()?.participants?.length);
  protected readonly teamName = computed(() => {
    const s = this.hosted();
    return (s?.team && this.company().teams.find(t => t.id === s.team)?.name) || this.company().name;
  });
  protected readonly toAdd = linkedSignal<string, readonly string[]>({ source: () => JSON.stringify([this.hosted()?.id, this.hosted()?.version]), computation: () => [] });
  /** Invitations of this share that wait, by address: a plain share's owner withdraws them here. */
  private readonly waiting = computed(() => new Map(this.invitations()
    .filter(i => i.share === this.hosted()?.id && Date.parse(i.expiresAt) > this.time.minute())
    .map(i => [i.address.toLowerCase(), i])));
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
  protected readonly env = computed(() => this.hosted()?.env ?? this.managed()?.env ?? this.directoryRoot()?.env ?? this.received()[0]?.env);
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
    for (const invitation of this.waiting().values()) ensure(invitation.address).invited = true;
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
  protected readonly hasGrants = computed(() => !!this.activeSource() && this.rows().some(row => this.canRevoke(row) || this.invitationOf(row)));
  protected readonly hostCount = computed(() => this.rows().filter(p => p.role === 'host').length);

  protected readonly audienceEditable = computed(() => this.canEditAudience() && this.editable() && !!this.activeSource() && !this.hosted()?.team && !!this.audience());
  protected readonly audiences = [{ kind: 'organization', label: 'Whole company' }, { kind: 'teams', label: 'Teams' },
    { kind: 'people', label: 'People' }] as const;
  protected readonly audienceDraft = linkedSignal<string, ShareAudience | null>({
    source: () => JSON.stringify([this.shareId(), this.company().version, this.hosted()?.revision, this.audienceEditable(), this.audience()]),
    computation: () => null,
  });
  protected readonly selectedAudience = computed(() => this.audienceDraft() ?? this.audience());
  private readonly directoryPeople = computed(() => audienceRoster(this.company(), null, [], this.time.minute()));
  private readonly pickerReset = signal(0);
  protected readonly audiencePickers = computed(() => [JSON.stringify([this.company().id, this.company().version, this.shareId(),
    this.direction(), this.hosted()?.revision, this.selectedAudience()?.kind, this.pickerReset()])]);
  protected readonly unresolvedAudience = linkedSignal(() => { this.audiencePickers(); return false; });
  protected readonly visibleRows = computed<AccessRow[]>(() => {
    const audience = this.audienceDraft();
    if (!audience) return this.rows();
    const saved = new Map(this.rows().map(row => [row.address.toLowerCase(), row]));
    const company = this.company();
    const self = this.localName().toLowerCase();
    return this.directoryPeople().filter(p => p.address === self || audience.kind === 'organization'
      || (audience.kind === 'people' ? audience.addresses.includes(p.address) : audience.teams.some(id => p.teams.has(id))))
      .map(p => saved.get(p.address) ?? { address: p.address, name: p.name, self: p.address === self, invited: p.pending,
        role: 'client', teams: company.teams.filter(t => p.teams.has(t.id)).map(t => t.name), grants: [], endedGrant: false });
  });
  protected readonly peopleOptions = computed(() => this.directoryPeople().filter(p => p.address !== this.localName().toLowerCase())
    .map(p => ({ value: p.address, label: p.name, detail: p.address })));
  protected readonly teamOptions = computed(() => this.company().teams.map(t => ({ value: t.id, label: t.name })));
  protected readonly audienceValid = computed(() => {
    const audience = this.audienceDraft();
    if (!audience || !this.audienceEditable() || (audience.kind === 'teams' && audience.teams.length < 2)) return false;
    return !this.unresolvedAudience() && this.visibleRows().some(row => row.role === 'host');
  });

  protected chooseAudience(kind: ShareAudience['kind']): void {
    if (!this.audienceEditable() || this.draft() || this.busy() || this.pending() || this.selectedAudience()?.kind === kind) return;
    this.unresolvedAudience.set(false);
    const saved = this.audience();
    if (saved?.kind === kind) {
      this.audienceDraft.set(null);
      return;
    }
    const self = this.localName().toLowerCase();
    this.audienceDraft.set({ kind, teams: [], addresses: kind === 'people'
      ? this.rows().filter(p => p.role && p.address.toLowerCase() !== self).map(p => p.address.toLowerCase()) : [] });
  }

  protected cancelDraft(): void {
    this.draft.set(null);
    this.audienceDraft.set(null);
    this.pickerReset.update(n => n + 1);
  }

  protected selectAudienceValues(values: readonly string[]): void {
    const kind = this.selectedAudience()?.kind;
    if (!this.audienceEditable() || !kind || kind === 'organization') return;
    const selected = [...values].sort();
    const saved = this.audience();
    const previous = (kind === 'teams' ? saved?.teams : saved?.addresses)?.slice().sort();
    this.audienceDraft.set(saved?.kind === kind && previous && previous.length === selected.length
      && previous.every((value, i) => value === selected[i]) ? null
      : { kind, teams: kind === 'teams' ? selected : [], addresses: kind === 'people' ? selected : [] });
  }

  protected canRemovePerson(row: AccessRow): boolean {
    return !!row.role && !row.self && !this.unresolvedAudience() && this.audienceEditable() && this.selectedAudience()?.kind === 'people'
      && !(row.role === 'host' && this.hostCount() <= 1)
      && !!this.selectedAudience()?.addresses.some(a => a.toLowerCase() === row.address.toLowerCase());
  }

  protected removePerson(row: AccessRow): void {
    const previous = this.selectedAudience();
    if (!previous || !this.canRemovePerson(row) || this.draft() || this.busy() || this.pending()) return;
    const change = { ...previous, addresses: previous.addresses.filter(a => a.toLowerCase() !== row.address.toLowerCase()) };
    if (this.audienceDraft()) this.audienceDraft.set(change);
    else this.submitAudience(change);
  }

  private submitAudience(audience: ShareAudience): void {
    // The original source is always in the roster. A People share can retain just that source.
    this.audienceChange.emit(audience.kind === 'people' && !audience.addresses.length
      ? { ...audience, addresses: [this.localName().toLowerCase()] } : audience);
  }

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

  /** What a tool runs as for teammates now: its decision, or for a tool that came later what the share does with it. */
  protected runsAs(choice: ShareToolChoice): ShareCeiling {
    return choice.added ? (this.follows() ? 'READ_ONLY' : 'OFF') : choice.ceiling;
  }

  /** The modes a shared tool may run in: Read only only where the tool allows it, no Bypass in production. */

  /** A tool switched on starts as reads run, changes wait: Bypass is only ever chosen on purpose. */
  protected defaultMode(choice: ShareToolChoice): ShareCeiling {
    return this.modeAllowed(choice, 'READ_ONLY') ? 'READ_ONLY' : 'APPROVAL';
  }

  /** The mode a row shows: its ceiling, or while it isn't shared the mode it would start in. */
  protected shownMode(row: ToolRow): ShareCeiling {
    return row.ceiling !== 'OFF' ? row.ceiling : this.defaultMode(row.choice);
  }

  /**
   * A share is never looser than its endpoint: a tool offers at most its own mode there, Read only only when the tool
   * can run that way, and production never shares Bypass.
   */
  protected modeAllowed(choice: ShareToolChoice, mode: ShareCeiling): boolean {
    if (mode === 'BYPASS' && this.hosted()?.env === 'prod') return false;
    if (mode === 'READ_ONLY' && !choice.readOnlyAllowed) return false;
    return choice.endpointMode === 'OFF' || RANK[mode] <= RANK[choice.endpointMode];
  }

  protected widens(row: ToolRow): boolean {
    return RANK[row.ceiling] > RANK[this.runsAs(row.choice)];
  }

  protected changeWord(row: ToolRow): string | null {
    return row.changed ? (this.widens(row) ? 'Widens access' : 'Narrows access') : null;
  }

  protected toggleTool(row: ToolRow, on: boolean): void {
    this.setTool(row, on ? this.defaultMode(row.choice) : 'OFF');
  }

  protected submitPeople(): void {
    const share = this.activeSource();
    const chosen = this.toAdd();
    if (!share || chosen.length === 0 || this.busy() || !this.canConfirm()) return;
    this.addPeople.emit({ share, invitees: chosen.map(address => ({ address, external: false })) });
  }

  protected setTool(row: ToolRow, ceiling: ShareCeiling): void {
    const next = new Map(this.toolDraft());
    if (ceiling === this.runsAs(row.choice)) next.delete(row.key);
    else next.set(row.key, ceiling);
    this.toolDraft.set(next);
  }

  protected discardTools(): void {
    this.toolDraft.set(new Map());
  }

  protected saveTools(): void {
    const share = this.hosted();
    const changes = this.toolChanges();
    if (!share || changes.length === 0 || this.busy() || (this.toolsWiden() && !this.canConfirm())) return;
    this.toolsChange.emit({ share, widens: this.toolsWiden(),
      changes: changes.map(t => ({ connection: t.choice.connection, tool: t.choice.tool, ceiling: t.ceiling })) });
  }

  protected checked(event: Event): boolean {
    return (event.target as HTMLInputElement).checked;
  }

  /** The invitation of a plain share that waits for this person, which its owner may withdraw here. */
  protected invitationOf(row: AccessRow): ShareInvitation | undefined {
    return this.activeSource() && !this.hosted()?.participants?.length ? this.waiting().get(row.address.toLowerCase()) : undefined;
  }

  protected canRevoke(row: AccessRow): boolean {
    return !!this.activeSource() && row.grants.length > 0 && !row.self && !(row.role === 'host' && this.hostCount() === 1);
  }

  protected disabled(row: AccessRow, role: Role): boolean {
    const waiting = this.pendingByAddress().get(row.address.toLowerCase());
    const draft = this.draft();
    return this.busy() || !!this.audienceDraft() || !!this.pending() || !this.editable() || !row.role || (!!draft && draft.address !== row.address)
      || (!!waiting && !(waiting.role === 'host' && this.exchange() && role === 'host'))
      || (role === 'client' && row.role === 'host' && this.hostCount() === 1)
      || (role === 'host' && row.role !== 'host' && this.originalOnly());
  }

  protected choose(row: AccessRow, role: Role): void {
    if (!this.disabled(row, role)) this.draft.set(role === row.role ? null : { address: row.address, role });
  }

  protected save(): void {
    const audience = this.audienceDraft();
    if (audience) {
      if (this.audienceValid() && !this.busy() && !this.pending()) this.submitAudience(audience);
      return;
    }
    const change = this.draft();
    const row = this.rows().find(p => p.address === change?.address);
    if (!change || !row || this.disabled(row, change.role)) return;
    this.draft.set(null);
    this.roleChange.emit(change);
  }
}
