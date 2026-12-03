import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DirectoryShare, Org, OrgSource, ReceivedShare, Share, TeamInbox, TeamsApi } from '../../core/api/teams.api';
import { GwIcon } from '../../kit/icons';
import { domainOf } from './address-tags';
import { companyEndpoints } from './company-sharing';

/**
 * A company's domain or tenant as its card names it: a domain as people read it, and a Microsoft tenant by the domain
 * its people sign in with, which says more than its id: the address of the admin whose own tenant it is, or of a
 * member who belongs to it by their certificate. The tenant's id when nobody of it is known.
 */
export function sourceLabel(org: Org, src: OrgSource): string {
  if (!src.tenant) return src.unicode ?? src.domain ?? '';
  const ofTenant = [src.how !== 'trusted' ? src.by : null,
    ...org.members.filter(m => m.person.provider === src.provider && m.person.organization === src.tenant).map(m => m.person.email)];
  return ofTenant.map(domainOf).find(Boolean) ?? src.tenant;
}

@Component({
  selector: 'gw-enterprise-overview',
  imports: [GwIcon, RouterLink],
  templateUrl: './enterprise-overview.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [':host { display: contents; }'],
})
export class EnterpriseOverview {
  readonly companies = input.required<readonly Org[]>();
  readonly shares = input.required<readonly Share[]>();
  readonly received = input.required<readonly ReceivedShare[]>();
  readonly inbox = input<TeamInbox | null>(null);
  readonly account = input.required<string>();
  readonly email = input('');
  readonly canCreateCompany = input(false);
  readonly create = output<HTMLElement>();
  readonly review = output<void>();
  private readonly api = inject(TeamsApi);
  private readonly directory = signal<{ account: string; rows: Map<string, DirectoryShare[]> } | null>(null);
  protected readonly guideOpen = signal(true);
  protected readonly cards = computed(() => this.companies().map(org => {
    const data = this.directory();
    const rows = data?.account === this.account() ? data.rows.get(org.id) : undefined;
    const endpoints = companyEndpoints(org, this.shares(), this.received(), rows ?? [], [this.email().toLowerCase()])
      .filter(e => e.state === 'active' || e.state === 'paused');
    const hosts = new Set<string>();
    const shareIds = new Set<string>();
    for (const e of endpoints) {
      shareIds.add(e.id);
      for (const share of e.sources) shareIds.add(share.id);
      for (const share of e.directory) shareIds.add(share.id);
      const participants = e.directory.find(s => s.id === s.root)?.participants ?? e.hosted?.participants ?? e.received[0]?.assignment?.participants;
      if (participants?.length) {
        for (const p of participants) if (p.role === 'host') hosts.add(p.address.toLowerCase());
      } else {
        const address = e.directory[0]?.source.email ?? (e.hosted ? this.email() : e.received[0]?.host);
        if (address) hosts.add(address.toLowerCase());
      }
    }
    const box = this.inbox();
    const pending = box ? [...box.invitations, ...box.proxies, ...(box.proposals ?? []),
      ...(box.roleRequests ?? [])].filter(r => r.org === org.id).length +
      [...box.requests.filter(r => !r.problem), ...box.windows, ...(box.offers ?? []).filter(r => !r.problem)].filter(r => shareIds.has(r.share)).length : 0;
    const admin = org.role === 'admin' || org.role === 'owner';
    const named = org.sources.map(s => sourceLabel(org, s));
    const tenants = org.sources.filter((s, i) => s.tenant && named[i] !== s.tenant).map(s => s.tenant);
    return { org, identity: [...named.filter(Boolean), admin ? 'You’re an admin' : 'You’re a member'].join(' · '),
      tenants: tenants.length ? `Microsoft ${tenants.length === 1 ? 'tenant' : 'tenants'} ${tenants.join(', ')}` : null,
      admin, waiting: pending, invites: org.invitations.length, shares: endpoints.length, hosts: hosts.size,
      complete: !admin || rows !== undefined };
  }));

  constructor() {
    effect(onCleanup => {
      const companies = this.companies();
      const account = this.account();
      this.inbox();
      let current = true;
      onCleanup(() => current = false);
      void Promise.all(companies.filter(o => (o.role === 'admin' || o.role === 'owner') && o.followed && !o.key?.problem)
        .map(async org => {
          try {
            const rows = await this.api.shareDirectory(org.id);
            return [org.id, rows.filter(row => row.org === org.id)] as const;
          } catch { return null; }
        })).then(results => {
          if (current) this.directory.set({ account, rows: new Map(results.filter(r => r !== null)) });
        });
    });
  }
}
