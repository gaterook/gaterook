import { ClientsView } from '../../core/api/clients.api';
import { EndpointDetail } from '../../core/api/endpoints.api';
import { RouteCalls } from '../../core/api/request-map.api';
import { ReceivedShare, Share } from '../../core/api/teams.api';
import { clientName } from '../../kit/elements/shared/client-mark';
import { connectorMark } from '../../kit/elements/shared/connector-categories';
import { connectorIcon } from '../../kit/elements/shared/connector-icons';

/**
 * What the Request map shows, built from what the core already tells the other pages (endpoints with their
 * connections, AI apps, shares) and the calls of a period by route. Pure functions: the page only draws the result.
 */

export type PeriodKey = 'hour' | 'day' | 'week';

/** `range`: the same period in Activity's address (null: Activity's own default). */
export const PERIODS: readonly { readonly key: PeriodKey; readonly label: string; readonly words: string; readonly ms: number; readonly range: string | null }[] = [
  { key: 'hour', label: 'Last hour', words: 'the last hour', ms: 3_600_000, range: '1h' },
  { key: 'day', label: '24 hours', words: 'the last 24 hours', ms: 86_400_000, range: null },
  { key: 'week', label: '7 days', words: 'the last 7 days', ms: 604_800_000, range: '7d' },
];

export type NodeKind = 'app' | 'peer' | 'service' | 'remote';

export interface MapNode {
  /** `app:<client>`, `peer:<grant>`, `service:<connection>`, `remote:<grant>`. */
  readonly key: string;
  readonly kind: NodeKind;
  readonly name: string;
  /** What it is, in a few words: "AI app", "PostgreSQL", "Teammate". */
  readonly title: string;
  /** Endpoints it belongs to: a service's, an AI app's connections, a teammate's share. */
  readonly endpoints: readonly string[];
  /** An AI app's client id, for its mark. */
  readonly client?: string;
  /** A person's initials, for an avatar. */
  readonly initials?: string;
  /** A service's vendor mark (an asset path) and the icon that stands in for a missing one. */
  readonly mark?: string | null;
  readonly icon?: string;
  /** An AI app that is set up for an endpoint on this computer; without it, an app known only by its requests. */
  readonly linked?: boolean;
  /** A teammate: the address their identity provider vouched for, whether they are external, their share. */
  readonly email?: string | null;
  readonly external?: boolean;
  readonly share?: string;
  /** A teammate: the label their calls carry in the audit, for Activity. */
  readonly label?: string;
  /** An endpoint a teammate shares with this computer: the connection that brings its tools, and who shares it. */
  readonly connection?: string;
  readonly person?: string;
  /** A teammate with a session open right now. */
  readonly live?: boolean;
  /** The way is closed: a paused or ended share, a connection turned off. */
  readonly off?: boolean;
}

export interface MapRoute {
  readonly from: string;
  /** A destination's key, or null for the gateway's own tools. */
  readonly to: string | null;
  readonly endpoint: string;
  readonly calls: number;
  readonly held: number;
  readonly refused: number;
  readonly failed: number;
  readonly lastAt: string | null;
}

export interface MapModel {
  readonly callers: readonly MapNode[];
  readonly services: readonly MapNode[];
  readonly remotes: readonly MapNode[];
  readonly routes: readonly MapRoute[];
  readonly endpoints: readonly string[];
}

export interface MapSources {
  readonly endpoints: readonly EndpointDetail[];
  readonly clients: ClientsView | null;
  readonly shares: readonly Share[];
  /** What teammates share with this computer. */
  readonly received: readonly ReceivedShare[];
  readonly routes: readonly RouteCalls[];
}

/** The connection type that brings a teammate's shared tools into an endpoint here. */
const PEER = 'peer-endpoint';

/** Callers whose credential names no client stand as one app. */
const OTHER = 'other';
const appKey = (client: string | null | undefined): string => `app:${client || OTHER}`;
const appName = (client: string): string => (client === OTHER ? 'Other apps' : client === 'playground' ? 'Playground' : clientName(client));

/** The label the core gives a teammate's calls: the name, else the address, at most 64 characters. */
/**
 * The label a teammate's calls carry in this computer's audit, as the core makes it: the address their identity
 * provider vouched for, and the name they chose only when there is no address.
 */
const peerLabel = (person: string | null, email: string | null): string => ((email?.trim() ? email : person?.trim() ? person : null) ?? 'teammate').slice(0, 64);

const initials = (name: string): string => {
  const parts = name.trim().split(/[\s@._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
};

/** Every caller and destination with the routes between them, whatever period the routes are of. */
export function mapModel(sources: MapSources): MapModel {
  const services = new Map<string, MapNode>();
  // What teammates share with this computer stands on the other wall, by the connection that brings it.
  const remotes = new Map<string, MapNode>();
  for (const share of sources.received) {
    if (share.state !== 'added' && share.state !== 'ready') continue;
    const person = share.hostName?.trim() ? share.hostName : (share.host ?? 'A teammate');
    const key = `remote:${share.connection ?? share.id}`;
    remotes.set(share.connection ?? key, {
      key,
      kind: 'remote',
      name: share.title,
      title: `Shared by ${person}`,
      person,
      initials: initials(person),
      email: share.host,
      external: share.external,
      connection: share.connection ?? undefined,
      endpoints: [...share.endpoints],
      live: share.connected,
      // Approved and in no endpoint yet: no request can take that way.
      off: share.state !== 'added',
    });
  }
  for (const detail of sources.endpoints) {
    for (const wired of detail.connections) {
      if (wired.type === PEER) {
        // A share's connection that the list of shares doesn't know (an older core, say) still stands, by its name.
        const known = remotes.get(wired.name);
        remotes.set(wired.name, known
          ? { ...known, endpoints: [...new Set([...known.endpoints, detail.endpoint.slug])] }
          : { key: `remote:${wired.name}`, kind: 'remote', name: wired.name, title: 'Shared by a teammate', person: 'a teammate', initials: '?', connection: wired.name, endpoints: [detail.endpoint.slug], off: wired.enabled === false });
        continue;
      }
      const known = services.get(wired.name);
      services.set(wired.name, {
        key: `service:${wired.name}`,
        kind: 'service',
        name: wired.name,
        title: wired.typeName,
        endpoints: [...(known?.endpoints ?? []), detail.endpoint.slug],
        mark: connectorMark(wired.type),
        icon: connectorIcon(wired.type),
        off: (known?.off ?? true) && wired.enabled === false,
      });
    }
  }

  const callers = new Map<string, MapNode>();
  for (const card of sources.clients?.clients ?? []) {
    const linked = card.links.filter((link) => link.status === 'connected' || link.status === 'needs-restart' || link.status === 'pending');
    if (!linked.length) continue;
    callers.set(appKey(card.client), {
      key: appKey(card.client),
      kind: 'app',
      name: card.name,
      title: 'AI app',
      client: card.client,
      linked: true,
      endpoints: [...new Set(linked.map((link) => link.endpoint))],
    });
  }

  // A teammate is one grant of a share this computer offers by remote access.
  const peers: { node: MapNode; labels: string[]; endpoint: string | null }[] = [];
  for (const share of sources.shares) {
    if (share.mode !== 'remote') continue;
    for (const grant of share.grants) {
      if (grant.state === 'revoked' || grant.state === 'expired') continue;
      const name = grant.person?.trim() ? grant.person : (grant.email ?? 'Teammate');
      const label = peerLabel(grant.person, grant.email);
      peers.push({
        // Calls are matched by the label alone: a name is no way to tell one teammate from another.
        labels: [label],
        endpoint: share.endpoint,
        node: {
          key: `peer:${grant.id}`,
          kind: 'peer',
          name,
          title: 'Teammate',
          initials: initials(name),
          email: grant.email,
          external: grant.external,
          share: share.title,
          label,
          endpoints: share.endpoint ? [share.endpoint] : [],
          live: grant.sessions > 0,
          off: share.state !== 'active' || grant.state !== 'live',
        },
      });
    }
  }
  for (const peer of peers) callers.set(peer.node.key, peer.node);

  const routes: MapRoute[] = [];
  for (const row of sources.routes) {
    let from: string;
    if (row.caller === 'teammate') {
      // The call's own record names the person; the grant it came through is the one of that person on that endpoint.
      const label = row.person ?? 'teammate';
      const match = peers.find((peer) => peer.endpoint === row.endpoint && peer.labels.includes(label)) ?? peers.find((peer) => peer.labels.includes(label));
      from = match?.node.key ?? `peer:${label}`;
      if (!match) {
        // Someone whose share is gone: the calls stay, the way is closed.
        const known = callers.get(from);
        const name = label === 'teammate' ? 'Teammate' : label;
        callers.set(from, { key: from, kind: 'peer', name, title: 'Teammate', initials: initials(name), label, endpoints: [...new Set([...(known?.endpoints ?? []), row.endpoint])], off: true });
      }
    } else {
      const client = row.client || OTHER;
      from = appKey(client);
      const known = callers.get(from);
      if (!known) {
        callers.set(from, { key: from, kind: 'app', name: appName(client), title: 'AI app', client, endpoints: [row.endpoint] });
      } else if (!known.linked && !known.endpoints.includes(row.endpoint)) {
        callers.set(from, { ...known, endpoints: [...known.endpoints, row.endpoint] });
      }
    }
    let to: string | null = null;
    const remote = row.connection ? remotes.get(row.connection) : undefined;
    if (remote) {
      to = remote.key;
    } else if (row.connection) {
      to = `service:${row.connection}`;
      // A connection that was removed since still has its calls.
      if (!services.has(row.connection)) {
        services.set(row.connection, { key: to, kind: 'service', name: row.connection, title: 'Removed connection', endpoints: [row.endpoint], mark: null, icon: 'plug', off: true });
      }
    }
    routes.push({ from, to, endpoint: row.endpoint, calls: row.calls, held: row.held, refused: row.refused, failed: row.failed, lastAt: row.lastAt });
  }

  const total = (key: string): number => routes.filter((route) => route.from === key || route.to === key).reduce((sum, route) => sum + route.calls, 0);
  const busiest = (a: MapNode, b: MapNode): number => total(b.key) - total(a.key) || a.name.localeCompare(b.name);
  const all = [...callers.values()];
  return {
    // AI apps stand first, then teammates: the scene leaves a gap where the group changes.
    callers: [...all.filter((node) => node.kind === 'app').sort(busiest), ...all.filter((node) => node.kind === 'peer').sort(busiest)],
    services: [...services.values()].sort(busiest),
    remotes: [...remotes.values()].sort(busiest),
    routes,
    endpoints: sources.endpoints.map((detail) => detail.endpoint.slug),
  };
}

/** The model with only what one endpoint carries; `null` keeps everything. */
export function scoped(model: MapModel, endpoint: string | null): MapModel {
  if (!endpoint) return model;
  const routes = model.routes.filter((route) => route.endpoint === endpoint);
  const used = new Set(routes.map((route) => route.from));
  return {
    ...model,
    routes,
    services: model.services.filter((node) => node.endpoints.includes(endpoint)),
    callers: model.callers.filter((node) => node.endpoints.includes(endpoint) || used.has(node.key)),
    remotes: model.remotes.filter((node) => node.endpoints.includes(endpoint)),
  };
}

export interface Figures {
  readonly calls: number;
  readonly held: number;
  readonly refused: number;
  readonly failed: number;
  readonly lastAt: string | null;
}

/** The figures of a node (its routes) or of everything (`null`). */
export function figures(model: MapModel, key: string | null): Figures {
  const mine = key ? model.routes.filter((route) => route.from === key || route.to === key) : model.routes;
  const sum = (pick: (route: MapRoute) => number): number => mine.reduce((all, route) => all + pick(route), 0);
  const last = mine.map((route) => route.lastAt).filter((at): at is string => Boolean(at)).sort();
  return { calls: sum((r) => r.calls), held: sum((r) => r.held), refused: sum((r) => r.refused), failed: sum((r) => r.failed), lastAt: last[last.length - 1] ?? null };
}

/**
 * How much a fibre was used, in three steps against the busiest node, so a line's weight can be told at a glance and
 * is never read as an exact figure. 0: allowed, not used.
 */
export function weights(model: MapModel): ReadonlyMap<string, 0 | 1 | 2 | 3> {
  const nodes = [...model.callers, ...model.services, ...model.remotes];
  const totals = new Map(nodes.map((node) => [node.key, figures(model, node.key).calls]));
  const most = Math.max(1, ...totals.values());
  return new Map([...totals].map(([key, count]) => [key, count <= 0 ? 0 : count >= most * 0.5 ? 3 : count >= most * 0.15 ? 2 : 1]));
}

/** The chosen node with the other end of every route it has; `null` when nothing is chosen. */
export function chosenKeys(model: MapModel, chosen: string | null): ReadonlySet<string> | null {
  if (!chosen || chosen === 'gate') return null;
  const keys = new Set<string>([chosen]);
  for (const route of model.routes) {
    if (route.from === chosen && route.to) keys.add(route.to);
    if (route.to === chosen) keys.add(route.from);
  }
  return keys;
}

export interface RouteRow {
  readonly from: MapNode;
  readonly to: MapNode | null;
  readonly endpoint: string;
  readonly calls: number;
  readonly held: number;
  readonly refused: number;
  readonly failed: number;
}

/** Routes as rows for the table, busiest first; the routes of one node when a key is given. */
export function routeRows(model: MapModel, key: string | null = null): RouteRow[] {
  const nodes = new Map([...model.callers, ...model.services, ...model.remotes].map((node) => [node.key, node]));
  return model.routes
    .filter((route) => !key || key === 'gate' || route.from === key || route.to === key)
    .filter((route) => nodes.has(route.from))
    .map((route) => ({
      from: nodes.get(route.from) as MapNode,
      to: route.to ? (nodes.get(route.to) ?? null) : null,
      endpoint: route.endpoint,
      calls: route.calls,
      held: route.held,
      refused: route.refused,
      failed: route.failed,
    }))
    .sort((a, b) => b.calls - a.calls || a.from.name.localeCompare(b.from.name));
}

const plural = (count: number, one: string, many = `${one}s`): string => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

/** The map in one sentence, for people who do not see it. */
export function summary(model: MapModel, period: PeriodKey, waiting: number): string {
  const words = PERIODS.find((p) => p.key === period)?.words ?? 'the period';
  const asked = (kind: NodeKind): number => model.callers.filter((node) => node.kind === kind && model.routes.some((route) => route.from === node.key && route.calls > 0)).length;
  const apps = asked('app');
  const peers = asked('peer');
  const all = figures(model, null).calls;
  const who = [apps ? plural(apps, 'AI app') : '', peers ? plural(peers, 'teammate') : ''].filter(Boolean).join(' and ');
  // What the requests reached, not what stands on the walls: a service nobody asked is no part of the sentence.
  const reached = (nodes: readonly MapNode[]): number => nodes.filter((node) => model.routes.some((route) => route.to === node.key && route.calls > 0)).length;
  const services = reached(model.services);
  const remotes = reached(model.remotes);
  const where = [services ? plural(services, 'service') : '', remotes ? `${plural(remotes, 'endpoint')} teammates share` : ''].filter(Boolean).join(' and ');
  const sent = all === 0 ? `No requests passed this computer in ${words}.` : `In ${words}, ${who || 'callers'} sent ${plural(all, 'request')} through this computer${where ? ` to ${where}` : ''}.`;
  return `${sent} ${waiting ? `${plural(waiting, 'request')} ${waiting === 1 ? 'waits' : 'wait'} for you.` : 'Nothing waits for you.'}`;
}

/**
 * The callers the picture has places for: the busiest of the period, AI apps still before teammates. With more callers
 * than places, the quiet ones are left to the table, whichever group they are of.
 */
export function pictured(model: MapModel, most: number): readonly MapNode[] {
  if (model.callers.length <= most) return model.callers;
  const sent = (key: string): number => model.routes.filter((route) => route.from === key).reduce((sum, route) => sum + route.calls, 0);
  // Among equally quiet callers, one that can ask right now comes first: a connected teammate, an app that is set up.
  const ready = (node: MapNode): number => Number(Boolean(node.live || node.linked));
  const kept = new Set(
    [...model.callers]
      .sort((a, b) => sent(b.key) - sent(a.key) || ready(b) - ready(a) || a.name.localeCompare(b.name))
      .slice(0, most)
      .map((node) => node.key),
  );
  return model.callers.filter((node) => kept.has(node.key));
}

/** What the picture has no place for, in a sentence; null when everything is in it. */
export function hiddenNote(hidden: { readonly callers: number; readonly services: number; readonly remotes: number }): string | null {
  const parts = [
    hidden.callers ? plural(hidden.callers, 'caller') : '',
    hidden.services ? plural(hidden.services, 'service') : '',
    hidden.remotes ? plural(hidden.remotes, 'shared endpoint') : '',
  ].filter(Boolean);
  if (!parts.length) return null;
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
  return `Not in the picture: ${list} with fewer requests. The table lists every route.`;
}

/** The key of the caller and of the destination of one call event; null when the map has no such node. */
export function eventRoute(model: MapModel, call: { readonly client: string | null; readonly token: string | null; readonly endpoint: string | null; readonly connection: string | null }): { from: string | null; to: string | null } {
  const callers = model.callers;
  let from: MapNode | undefined;
  if (call.client === 'teammate') {
    const named = (node: MapNode): boolean => node.kind === 'peer' && call.token !== null && (node.label === call.token || node.email?.slice(0, 64) === call.token);
    from = callers.find((node) => named(node) && (!call.endpoint || node.endpoints.includes(call.endpoint))) ?? callers.find(named);
  } else {
    from = callers.find((node) => node.key === appKey(call.client));
  }
  const to = call.connection ? (model.remotes.find((node) => node.connection === call.connection) ?? model.services.find((node) => node.name === call.connection)) : undefined;
  return { from: from?.key ?? null, to: to?.key ?? null };
}
