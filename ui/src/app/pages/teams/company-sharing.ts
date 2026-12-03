import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { DirectoryShare, Org, OrgPolicy, OrgProxy, ReceivedShare, Share, ShareInvitation } from '../../core/api/teams.api';
import { GwIcon } from '../../kit/icons';
import { GwTabs } from '../../kit/tabs';
import { memberNames } from './org-words';
import { CompanyShareMap } from './company-share-map';
import { sharesIn } from './share-rules';

export type SharingDirection = 'outgoing' | 'incoming' | 'directory';

export interface CompanyEndpoint {
  id: string;
  title: string;
  description: string;
  direction: SharingDirection;
  env: string;
  state: string;
  hosted: Share | null;
  sources: Share[];
  received: ReceivedShare[];
  directory: DirectoryShare[];
}

/** Join the local and directory views by the original share ID, including delegated hosts' offers. */
export function companyEndpoints(company: Org, hosted: readonly Share[], received: readonly ReceivedShare[],
  directory: readonly DirectoryShare[], accountAddresses: readonly string[]): CompanyEndpoint[] {
  type Sources = Pick<CompanyEndpoint, 'sources' | 'received' | 'directory'>;
  const groups = new Map<string, Sources>();
  function group(id: string): Sources {
    let result = groups.get(id);
    if (!result) {
      result = { sources: [], received: [], directory: [] };
      groups.set(id, result);
    }
    return result;
  }
  for (const s of hosted) if (s.org === company.id) group(s.root ?? s.id).sources.push(s);
  for (const r of received) if (r.org === company.id) group(r.assignment?.root ?? r.share ?? r.id).received.push(r);
  for (const d of directory) if (d.org === company.id) group(d.root).directory.push(d);

  const personName = memberNames(company);
  return Array.from(groups, ([id, rows]): CompanyEndpoint => {
    const owner = rows.sources.find(s => s.id === id);
    const entry = rows.directory.find(d => d.id === id);
    const recipient = rows.received.find(r => r.share === id) ?? rows.received.at(0);
    const summary = owner ?? entry ?? recipient ?? rows.sources[0] ?? rows.directory[0];
    const owns = !!owner || (!!entry?.source.email && accountAddresses.includes(entry.source.email.toLowerCase()));
    const direction = owns ? 'outgoing' : recipient || rows.sources.length ? 'incoming' : 'directory';
    const audience = owner?.audience;
    const names = (ids: readonly string[]) => ids.map(t => company.teams.find(team => team.id === t)?.name ?? t).join(', ');
    const from = entry?.source.name || entry?.source.email || recipient?.hostName || recipient?.host;
    let description = from ? 'From ' + from : 'Shared in ' + company.name;
    if (direction === 'outgoing') {
      if (audience?.kind === 'organization') description = 'Whole ' + company.kind;
      else if (audience?.kind === 'teams') description = names(audience.teams);
      else if (audience?.kind === 'people') description = audience.addresses.map(personName).join(', ');
      else if (owner?.team) description = names([owner.team]);
      else description = owner ? 'Shared from this computer' : 'Shared from another computer';
    }
    return { ...rows, id, title: summary.title, env: summary.env, state: summary.state, description, direction,
      hosted: owner ?? rows.sources.at(0) ?? null };
  }).sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

const tabs = [
  { id: 'outgoing', label: 'Shared by you', icon: 'arrow-up-right' },
  { id: 'incoming', label: 'Shared with you', icon: 'arrow-down-left' },
  { id: 'directory', label: 'Other company shares', icon: 'building-complex' },
] as const;

@Component({
  selector: 'gw-company-sharing',
  imports: [CompanyShareMap, GwIcon, GwTabs, RouterLink],
  templateUrl: './company-sharing.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [':host { display: contents; }'],
})
export class CompanySharing {
  readonly company = input.required<Org>();
  readonly endpoints = input.required<readonly CompanyEndpoint[]>();
  readonly localName = input.required<string>();
  readonly invitations = input.required<readonly ShareInvitation[]>();
  readonly proxies = input.required<readonly OrgProxy[]>();
  readonly directoryPending = input(false);
  readonly policy = input<OrgPolicy | null>(null);
  readonly canConfirm = input(false);
  readonly selected = input<string | null>(null);
  readonly direction = input<string | null>(null);

  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly companyId = computed(() => this.company().id);
  private readonly requested = linkedSignal(() => ({
    company: this.companyId(), id: this.selected(), direction: this.direction(),
  }));
  private readonly lastChoices = linkedSignal({
    source: this.companyId,
    computation: () => new Map<SharingDirection, string>(),
  });
  /** Admins and hosts in a team share endpoints (share-rules): a client sees Shared by you only for what they shared before. */
  private readonly shares = computed(() => sharesIn(this.company()));
  protected readonly tabs = computed(() => tabs
    .map(tab => ({ ...tab, choices: this.endpoints().filter(e => e.direction === tab.id) }))
    .filter(tab => tab.choices.length > 0 || tab.id === 'incoming' || (tab.id === 'outgoing' && this.shares())));
  /** The tab asked for, else the first one that lists something: Shared with you when nothing is shared by you. */
  protected readonly activeTab = computed(() => {
    const { id, direction } = this.requested();
    const selected = this.endpoints().find(e => e.id === id);
    return this.tabs().find(tab => tab.id === (selected?.direction ?? direction))
      ?? this.tabs().find(tab => tab.choices.length > 0) ?? this.tabs()[0];
  });
  protected readonly current = computed(() => {
    const tab = this.activeTab();
    return tab.choices.find(e => e.id === this.requested().id)
      ?? tab.choices.find(e => e.id === this.lastChoices().get(tab.id)) ?? tab.choices.at(0);
  });
  protected readonly accessLabel = computed(() => {
    const endpoint = this.current();
    const org = this.company();
    const key = org.key;
    const admin = this.canConfirm() && ['admin', 'owner'].includes(org.role ?? '') && key && !key.problem
      && (key.signsHere || (org.hostApproval !== 'admins' && key.namedHere));
    const managed = admin && endpoint?.directory.some(s => s.id === endpoint.id && s.state === 'active' && s.participants.length);
    return (endpoint?.direction === 'outgoing' && endpoint.hosted) || managed ? 'Manage access' : 'View access';
  });
  protected readonly canAssignHost = computed(() => {
    const source = this.current()?.hosted;
    const org = this.company();
    return this.canConfirm() && !!org.key?.signsHere && !org.key.problem && ['admin', 'owner'].includes(org.role ?? '')
      && !!source && source.id === source.root && source.state === 'active' && source.revision != null
      && !!source.participants?.some(p => p.role === 'client');
  });
  protected readonly currentInvitations = computed(() => {
    const ids = new Set(this.current()?.sources.map(s => s.id));
    return this.invitations().filter(i => ids.has(i.share));
  });

  protected switchTab(tabId: string): void {
    const tab = this.tabs().find(t => 'sharing-tab-' + t.id === tabId);
    if (!tab || tab.id === this.activeTab().id) return;
    const previous = this.current();
    if (previous) this.lastChoices.update(ids => new Map(ids).set(previous.direction, previous.id));
    const remembered = tab.choices.find(e => e.id === this.lastChoices().get(tab.id));
    this.choose(tab.id, remembered?.id ?? tab.choices.at(0)?.id ?? null);
  }

  protected choose(direction: SharingDirection, id: string | null): void {
    this.requested.set({ company: this.company().id, id, direction });
    void this.router.navigate([], { relativeTo: this.route, queryParams: { selected: id, direction }, replaceUrl: true });
  }
}
