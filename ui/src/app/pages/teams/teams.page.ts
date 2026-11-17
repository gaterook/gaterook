import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { isApiError } from '../../core/api/api-error';
import { EndpointSummary, EndpointsApi, ToolGroup } from '../../core/api/endpoints.api';
import {
  JoinRequest,
  Org,
  OrgInvitation,
  OrgProxy,
  ProxyRole,
  RelayedSession,
  Share,
  ShareRequest,
  TeamDevice,
  TeamsApi,
  WindowRequest,
} from '../../core/api/teams.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { TeamsStore, initials } from '../../core/stores/teams.store';
import { GwIcon } from '../../kit/icons';

export type TeamsTab = 'orgs' | 'shares' | 'account';

/** Where people ask for more members until organizations can subscribe (docs/teams.md §6). */
export const SUPPORT = 'support@gaterook.com';

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  google: 'Continue with Google',
  entra: 'Continue with Microsoft',
  test: 'Continue with the test provider',
};

/** One tool a share can offer: a connection's tool and the most a teammate's call of it may run in. */
interface Offerable {
  readonly connection: string;
  readonly tool: string;
  readonly mode: string;
  selected: boolean;
  ceiling: string;
}

/**
 * GateRook Teams (docs/teams.md): signing in, the companies and groups the person belongs to and administers (members
 * and roles, invitations up to the organization's member limit, teams, domains, external members, join requests), the
 * endpoints shared from this computer (requests verified here, approvals after the person verifies themself, access
 * windows, pause, revoke), and the account's devices.
 */
@Component({
  selector: 'gw-teams-page',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page' },
  templateUrl: './teams.page.html',
})
export class TeamsPage {
  /** Route parameter `tab`: `orgs` (default), `shares` or `account`. */
  readonly tab = input<string | null>(null);
  /** Route parameter `org`: the organization open on the Organizations tab. */
  readonly org = input<string | null>(null);

  protected readonly teams = inject(TeamsStore);
  private readonly api = inject(TeamsApi);
  private readonly endpointsApi = inject(EndpointsApi);
  private readonly desktop = inject(DesktopBridge);
  private readonly router = inject(Router);
  private readonly events = inject(EventStream);

  protected readonly support = SUPPORT;
  protected readonly current = computed<TeamsTab>(() => {
    const t = this.tab();
    return t === 'shares' || t === 'account' ? t : 'orgs';
  });

  protected readonly orgs = signal<Org[]>([]);
  protected readonly invitations = signal<OrgInvitation[]>([]);
  protected readonly selected = signal<Org | null>(null);
  protected readonly joinRequests = signal<JoinRequest[]>([]);
  protected readonly shares = signal<Share[]>([]);
  protected readonly requests = signal<Record<string, ShareRequest[]>>({});
  protected readonly windowRequests = signal<WindowRequest[]>([]);
  protected readonly devices = signal<TeamDevice[]>([]);
  protected readonly proxies = signal<OrgProxy[]>([]);
  protected readonly proxyRoles = signal<ProxyRole[]>([]);
  protected readonly relayed = signal<RelayedSession[]>([]);
  protected readonly proxyMember = signal('');
  protected readonly proxyKind = signal<'relay' | 'serve' | 'both'>('relay');
  protected readonly endpoints = signal<EndpointSummary[]>([]);
  protected readonly offerable = signal<Offerable[]>([]);
  protected readonly busy = signal(false);
  protected readonly problem = signal<string | null>(null);
  protected readonly notice = signal<string | null>(null);

  // New organization.
  protected readonly newOrgName = signal('');
  protected readonly newOrgKind = signal<'company' | 'group'>('company');
  // Invitations and teams of the open organization.
  protected readonly inviteAddresses = signal('');
  protected readonly inviteRole = signal<'member' | 'admin'>('member');
  protected readonly newTeamName = signal('');
  // New share.
  protected readonly sharing = signal(false);
  protected readonly shareOrg = signal('');
  protected readonly shareTeam = signal('');
  protected readonly shareEndpoint = signal('');
  protected readonly shareTitle = signal('');
  protected readonly shareMode = signal<'remote' | 'copy'>('remote');
  protected readonly shareAccess = signal<'anytime' | 'ask'>('anytime');
  protected readonly shareUpdates = signal<'auto' | 'confirm'>('auto');
  protected readonly shareInvitees = signal('');
  protected readonly shareExternal = signal('');

  protected readonly admin = computed(() => {
    const role = this.selected()?.role;
    return role === 'owner' || role === 'admin';
  });
  protected readonly atLimit = computed(() => {
    const o = this.selected();
    return !!o && o.memberCount >= o.memberLimit;
  });
  protected readonly limitPercent = computed(() => {
    const o = this.selected();
    return o ? Math.min(100, Math.round((o.memberCount / Math.max(1, o.memberLimit)) * 100)) : 0;
  });
  protected readonly myOrgs = computed(() => this.orgs().filter((o) => o.role !== null));
  /** A proxy role an admin asked this person for in the open organization, waiting for them. */
  protected readonly myDesignation = computed(() => {
    const me = this.teams.account()?.id;
    return this.proxies().find((p) => p.account === me && p.state === 'designated') ?? null;
  });
  protected readonly joinable = computed(() => this.orgs().filter((o) => o.role === null));
  protected readonly shareEnv = computed(() => this.endpoints().find((e) => e.slug === this.shareEndpoint())?.env ?? null);

  constructor() {
    effect(() => {
      const signedIn = this.teams.signedIn();
      const tab = this.current();
      untracked(() => {
        if (signedIn) void this.load(tab);
      });
    });
    effect(() => {
      const id = this.org();
      const list = this.orgs();
      untracked(() => {
        const open = id ? list.find((o) => o.id === id) : null;
        if (open && open.role !== null) void this.open(open.id);
        else if (!id) this.selected.set(null);
      });
    });
    this.events.on('team.window-request', () => void this.loadShares());
  }

  protected label(provider: string): string {
    return PROVIDER_LABELS[provider] ?? 'Continue with ' + provider;
  }

  protected initialsOf(name: string, email: string): string {
    return initials(name || email);
  }

  protected go(tab: TeamsTab, org: string | null = null): void {
    void this.router.navigate(['/teams'], { queryParams: { tab: tab === 'orgs' ? null : tab, org } });
  }

  // ── Loading ──────────────────────────────────────────────────────────────────────────────────────────────────

  private async load(tab: TeamsTab): Promise<void> {
    if (tab === 'orgs') await this.loadOrgs();
    else if (tab === 'shares') await Promise.all([this.loadShares(), this.loadOrgs(), this.loadEndpoints()]);
    else await this.run(async () => {
      const [devices, roles, relayed] = await Promise.all([this.api.devices(), this.api.proxyRoles(),
        this.api.relays()]);
      this.devices.set(devices);
      this.proxyRoles.set(roles);
      this.relayed.set(relayed);
    });
  }

  private async loadOrgs(): Promise<void> {
    await this.run(async () => {
      const [orgs, invitations] = await Promise.all([this.api.orgs(), this.api.invitations()]);
      this.orgs.set(orgs);
      this.invitations.set(invitations);
    });
  }

  private async open(id: string): Promise<void> {
    await this.run(async () => {
      const org = await this.api.org(id);
      this.selected.set(org);
      this.joinRequests.set(org.role === 'owner' || org.role === 'admin' ? await this.api.joinRequests(id) : []);
      try {
        this.proxies.set(await this.api.proxies(id));
      } catch {
        // A Team Service without proxies yet: the section stays empty.
        this.proxies.set([]);
      }
    });
  }

  // ── Proxies ──────────────────────────────────────────────────────────────────────────────────────────────────

  protected async designate(): Promise<void> {
    const o = this.selected();
    const account = this.proxyMember();
    if (!o || !account) return;
    const kind = this.proxyKind();
    const roles = kind === 'both' ? ['relay', 'serve'] : [kind];
    await this.run(async () => {
      await this.api.designate(o.id, account, roles);
      this.notice.set('Designated. The member accepts the role on their computer.');
      await this.open(o.id);
    });
  }

  protected async withdrawProxy(account: string): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => {
      await this.api.withdrawProxy(o.id, account);
      await this.open(o.id);
    });
  }

  protected async acceptProxy(): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => {
      await this.desktop.acceptProxyRole(o.id, o.name);
      this.notice.set(`This computer is now a proxy of ${o.name}. Stop any time on the Account tab.`);
      await this.open(o.id);
    });
  }

  protected async stopProxy(org: string): Promise<void> {
    await this.run(async () => {
      await this.api.stopProxy(org);
      this.proxyRoles.set(await this.api.proxyRoles());
      this.relayed.set(await this.api.relays());
    });
  }

  protected orgName(id: string): string {
    return this.orgs().find((o) => o.id === id)?.name ?? id;
  }

  protected roleWords(roles: readonly string[]): string {
    return roles.map((r) => r === 'relay' ? 'relay' : 'serving proxy').join(' and ');
  }

  private async loadShares(): Promise<void> {
    await this.run(async () => {
      const [shares, windows] = await Promise.all([this.api.shares(), this.api.windowRequests()]);
      this.shares.set(shares);
      this.windowRequests.set(windows);
    });
  }

  private async loadEndpoints(): Promise<void> {
    await this.run(async () => this.endpoints.set(await this.endpointsApi.list()));
  }

  // ── Organizations ────────────────────────────────────────────────────────────────────────────────────────────

  protected async createOrg(): Promise<void> {
    await this.run(async () => {
      const org = await this.api.createOrg(this.newOrgName().trim(), this.newOrgKind());
      this.newOrgName.set('');
      await this.loadOrgs();
      this.go('orgs', org.id);
    });
  }

  protected async accept(i: OrgInvitation): Promise<void> {
    await this.run(async () => {
      const org = await this.api.acceptInvitation(i.id);
      await this.loadOrgs();
      this.go('orgs', org.id);
    });
  }

  protected async decline(i: OrgInvitation): Promise<void> {
    await this.run(async () => {
      await this.api.declineInvitation(i.id);
      await this.loadOrgs();
    });
  }

  protected async askToJoin(o: Org): Promise<void> {
    await this.run(async () => {
      await this.api.askToJoin(o.id);
      this.notice.set(`You asked to join ${o.name}. Its admins decide.`);
    });
  }

  protected async invite(): Promise<void> {
    const o = this.selected();
    if (!o) return;
    const addresses = this.inviteAddresses().split(/[\s,;]+/).map((a) => a.trim()).filter((a) => a.length > 0);
    await this.run(async () => {
      await this.api.invite(o.id, addresses, this.inviteRole());
      this.inviteAddresses.set('');
      this.notice.set(addresses.length === 1 ? `Invited ${addresses[0]}.` : `Invited ${addresses.length} people.`);
      await this.open(o.id);
    });
  }

  protected async setRole(account: string, role: string): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => {
      await this.api.setRole(o.id, account, role);
      await this.open(o.id);
    });
  }

  protected async removeMember(account: string): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => {
      await this.api.removeMember(o.id, account);
      await this.open(o.id);
    });
  }

  protected async setExternal(allow: boolean): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => this.selected.set(await this.api.setExternal(o, allow)));
  }

  protected async bindSource(): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => {
      await this.api.bindSource(o.id);
      await this.open(o.id);
    });
  }

  protected async decide(request: JoinRequest, approve: boolean): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => {
      await this.api.decide(request.id, approve);
      await this.open(o.id);
    });
  }

  protected async createTeam(): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => {
      await this.api.createTeam(o.id, this.newTeamName().trim());
      this.newTeamName.set('');
      await this.open(o.id);
    });
  }

  protected async deleteTeam(team: string): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => {
      await this.api.deleteTeam(o.id, team);
      await this.open(o.id);
    });
  }

  protected async addToTeam(team: string, account: string): Promise<void> {
    const o = this.selected();
    if (!o || !account) return;
    await this.run(async () => {
      await this.api.setTeamMember(o.id, team, account, 'member');
      await this.open(o.id);
    });
  }

  protected async removeFromTeam(team: string, account: string): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => {
      await this.api.removeTeamMember(o.id, team, account);
      await this.open(o.id);
    });
  }

  protected async leave(): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => {
      await this.api.leave(o.id);
      this.go('orgs');
      await this.loadOrgs();
    });
  }

  protected async deleteOrg(): Promise<void> {
    const o = this.selected();
    if (!o) return;
    await this.run(async () => {
      await this.api.deleteOrg(o.id);
      this.go('orgs');
      await this.loadOrgs();
    });
  }

  // ── Shares ───────────────────────────────────────────────────────────────────────────────────────────────────

  protected async pickEndpoint(slug: string): Promise<void> {
    this.shareEndpoint.set(slug);
    this.offerable.set([]);
    if (!slug) return;
    const env = this.endpoints().find((e) => e.slug === slug)?.env;
    if (env === 'prod') {
      this.shareMode.set('remote');
      this.shareAccess.set('ask');
      this.shareUpdates.set('confirm');
    }
    await this.run(async () => {
      const groups: ToolGroup[] = await this.endpointsApi.tools(slug);
      const rows: Offerable[] = [];
      for (const g of groups) {
        if (!g.connection) continue;
        for (const t of g.tools) {
          if (t.mode === 'OFF') continue;
          rows.push({ connection: g.connection, tool: t.name, mode: t.mode, selected: t.mode === 'READ_ONLY',
            ceiling: t.mode === 'READ_ONLY' ? 'READ_ONLY' : 'APPROVAL' });
        }
      }
      this.offerable.set(rows);
      if (!this.shareTitle()) this.shareTitle.set(slug);
    });
  }

  protected toggleTool(row: Offerable, selected: boolean): void {
    this.offerable.update((rows) => rows.map((r) => r === row ? { ...r, selected } : r));
  }

  protected setCeiling(row: Offerable, ceiling: string): void {
    this.offerable.update((rows) => rows.map((r) => r === row ? { ...r, ceiling } : r));
  }

  protected teamsOf(orgId: string): Org['teams'] {
    return this.orgs().find((o) => o.id === orgId)?.teams ?? [];
  }

  protected async createShare(): Promise<void> {
    const internal = this.shareInvitees().split(/[\s,;]+/).filter((a) => a.trim().length > 0)
      .map((address) => ({ address: address.trim(), external: false }));
    const external = this.shareExternal().split(/[\s,;]+/).filter((a) => a.trim().length > 0)
      .map((address) => ({ address: address.trim(), external: true }));
    const tools = this.offerable().filter((r) => r.selected)
      .map((r) => ({ connection: r.connection, tool: r.tool, ceiling: r.ceiling }));
    await this.run(async () => {
      await this.api.createShare({
        endpoint: this.shareEndpoint(), org: this.shareOrg(), team: this.shareTeam() || null,
        title: this.shareTitle().trim(), mode: this.shareMode(), invitees: [...internal, ...external], tools,
        access: this.shareAccess(), updates: this.shareUpdates(), expiresAt: null,
      });
      this.sharing.set(false);
      this.shareInvitees.set('');
      this.shareExternal.set('');
      this.notice.set('Shared. The people you invited get an email; you approve each request here.');
      await this.loadShares();
    });
  }

  protected async loadRequests(share: Share): Promise<void> {
    await this.run(async () => {
      const list = await this.api.requests(share.id);
      this.requests.update((r) => ({ ...r, [share.id]: list }));
    });
  }

  protected canApprove(): boolean {
    return this.desktop.approvesTeamRequests;
  }

  protected async approve(share: Share, request: ShareRequest): Promise<void> {
    await this.run(async () => {
      await this.desktop.approveTeamRequest(share.id, request.id, request.email ?? request.name ?? 'this person',
        share.title);
      this.notice.set(`${request.email ?? 'They'} can use “${share.title}” now.`);
      await Promise.all([this.loadShares(), this.loadRequests(share)]);
    });
  }

  protected async deny(share: Share, request: ShareRequest): Promise<void> {
    await this.run(async () => {
      await this.api.deny(request.id);
      await this.loadRequests(share);
    });
  }

  protected async pause(share: Share, paused: boolean): Promise<void> {
    await this.run(async () => {
      await this.api.pause(share.id, paused);
      await this.loadShares();
    });
  }

  protected async revoke(share: Share): Promise<void> {
    await this.run(async () => {
      await this.api.revoke(share.id);
      await this.loadShares();
    });
  }

  protected async revokeGrant(grant: string): Promise<void> {
    await this.run(async () => {
      await this.api.revokeGrant(grant);
      await this.loadShares();
    });
  }

  protected async allow(grant: string, duration: '1h' | '8h' | 'forever'): Promise<void> {
    await this.run(async () => {
      await this.api.allowWindow(grant, duration);
      await this.loadShares();
    });
  }

  protected async closeWindow(grant: string): Promise<void> {
    await this.run(async () => {
      await this.api.closeWindow(grant);
      await this.loadShares();
    });
  }

  // ── Account ──────────────────────────────────────────────────────────────────────────────────────────────────

  protected async signOut(removeDevice: boolean): Promise<void> {
    await this.teams.signOut(removeDevice);
  }

  /** Runs an action, showing the core's problem when it fails. */
  private async run(action: () => Promise<void>): Promise<void> {
    this.busy.set(true);
    this.problem.set(null);
    try {
      await action();
    } catch (e) {
      this.problem.set(isApiError(e) ? (e.detail || e.title) : e instanceof Error ? e.message : String(e));
    } finally {
      this.busy.set(false);
    }
  }
}
