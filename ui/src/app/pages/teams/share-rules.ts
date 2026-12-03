import { Org, OrgTeam } from '../../core/api/teams.api';

/**
 * Who shares endpoints where (docs/teams.md §6, the owner's decisions of 2026-11-18 and 2026-11-20). The core and the
 * Team Service decide; these only keep the page from offering what they refuse.
 */

/** Whether the person is an admin of `o`, who shares anything there and adds people. */
export function adminOf(o: Pick<Org, 'role'> | null | undefined): boolean {
  return o?.role === 'admin' || o?.role === 'owner';
}

/**
 * The teams of `o` the person shares with: every team for an admin; for a host, the teams they are in, whichever
 * team they host; none for a client.
 */
export function shareTeamsOf(o: Pick<Org, 'role' | 'access' | 'teams'> | null | undefined): readonly OrgTeam[] {
  if (!o) return [];
  if (adminOf(o)) return o.teams;
  return o.access === 'host' ? o.teams.filter((t) => t.role != null) : [];
}

/**
 * Whether the person shares endpoints in `o` at all: an admin, or a host who is in one of its teams. A host never
 * shares with the whole organization, and a client shares nothing.
 */
export function sharesIn(o: Pick<Org, 'role' | 'access' | 'teams'> | null | undefined): boolean {
  return adminOf(o) || shareTeamsOf(o).length > 0;
}
