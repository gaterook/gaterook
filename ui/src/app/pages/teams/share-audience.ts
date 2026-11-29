import { intendedTeamIds, Org, OrgProxy, ShareAudience, ShareParticipant } from '../../core/api/teams.api';

export interface AudiencePerson {
  readonly address: string;
  readonly name: string;
  readonly pending: boolean;
  readonly self: boolean;
  /**
   * Whether the organization's history marks them External: a member admitted from outside a company's domains and
   * tenants, or an invitation made as one. An admin's share invites each person as this says (Distribution.resolve).
   */
  readonly external: boolean;
  readonly host: boolean;
  readonly teams: ReadonlySet<string>;
}

/** The current organization's members and still-live invitations, indexed once per email, including the creator. */
export function audienceRoster(org: Org | null, creator: string | null, proxies: readonly OrgProxy[], now: number): AudiencePerson[] {
  if (!org?.followed) return [];
  const hosts = new Set(proxies.filter((p) => p.state === 'active' && p.roles.includes('serve')).map((p) => p.account));
  const membership = new Map<string, Set<string>>();
  for (const team of org.teams) {
    for (const m of team.members) {
      const teams = membership.get(m.person.id) ?? new Set<string>();
      membership.set(m.person.id, teams.add(team.id));
    }
  }
  const people = new Map<string, AudiencePerson>();
  for (const member of org.members) {
    const { id, email, name } = member.person;
    if (!email) continue;
    const address = email.toLowerCase();
    people.set(address, { address, name: name || email, pending: false, self: id === creator, external: member.external,
      host: member.access === 'host' || hosts.has(id), teams: membership.get(id) ?? new Set() });
  }
  for (const invitation of org.invitations) {
    if (!(Date.parse(invitation.until) > now)) continue;
    const address = invitation.address.toLowerCase();
    const existing = people.get(address);
    if (existing && !existing.pending) continue;
    const teams = new Set(existing?.teams);
    for (const team of intendedTeamIds(invitation)) teams.add(team);
    people.set(address, { address, name: invitation.address, pending: true, self: false, external: invitation.external,
      host: invitation.role === 'host' || !!existing?.host, teams });
  }
  return [...people.values()];
}

/**
 * The people an admin's share reaches, each in the role the dialog shows: the one the admin chose, else Host for the
 * admin sharing, whose computer already holds the endpoint and its credentials, and for the organization's hosts, else
 * Client. Where only the admin's own computer may host, everyone else is a client.
 */
export function shareParticipants(roster: readonly AudiencePerson[], audience: ShareAudience,
  choices: Readonly<Record<string, ShareParticipant['role']>>, originalHostOnly: boolean): (AudiencePerson & ShareParticipant)[] {
  const addresses = new Set(audience.addresses);
  return roster.filter((p) => p.self || audience.kind === 'organization'
    || (audience.kind === 'teams' ? audience.teams.some((id) => p.teams.has(id)) : addresses.has(p.address)))
    .map((p) => ({ ...p, role: originalHostOnly && !p.self ? 'client' : choices[p.address] ?? (p.self || p.host ? 'host' : 'client') }));
}
