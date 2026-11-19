import { connectorIcon } from '../../kit/elements/shared/connector-icons';
import { MapModel, MapNode } from './request-map-view';

interface Card {
  readonly id: string;
  readonly name: string;
  readonly detail: string;
  readonly icon: string;
  readonly x: number;
  readonly y: number;
  readonly node?: MapNode;
}

interface Edge {
  readonly from: string;
  readonly to: string;
  readonly path: string;
  readonly route?: string;
}

const STEP = 78;
const WIDTH = 172;
const GAP = 38;
const MARGIN = 16;
const TOP = 58;

export function layout(model: MapModel) {
  const hasHosts = model.remotes.some(s => !s.copy);
  const hasShares = model.hosted.length > 0 || model.remotes.length > 0;
  const headings = [...(model.callers.length ? ['Callers'] : []), 'This computer',
    ...(hasHosts ? ['Hosts'] : []), ...(hasShares ? ['Shares'] : []), 'Services'];
  const column = (name: string) => MARGIN + headings.indexOf(name) * (WIDTH + GAP);
  const cards: Card[] = [];
  const edges: Edge[] = [];
  const motions = new Map<string, string>();
  function card(id: string, name: string, detail: string, icon: string, lane: string, row: number, node?: MapNode): Card {
    const placed = { id, name, detail, icon, x: column(lane), y: TOP + STEP * row, node };
    cards.push(placed);
    return placed;
  }
  function connect(from: Card, to: Card, route?: string) {
    const start = from.x + WIDTH;
    const middle = (start + to.x) / 2;
    const path = `M ${start} ${from.y} C ${middle} ${from.y} ${middle} ${to.y} ${to.x} ${to.y}`;
    edges.push({ from: from.id, to: to.id, path, route });
    if (route) motions.set(route, path);
    return path;
  }

  const groups = new Map<string, MapNode[]>();
  for (const share of model.remotes.filter(s => !s.copy)) {
    const id = share.hostDevice || share.email || share.key;
    const group = groups.get(id) ?? [];
    group.push(share);
    groups.set(id, group);
  }
  const span = (items?: readonly unknown[] | null) => Math.max(1, items?.length ?? 0);
  const copies = model.remotes.filter(s => s.copy);
  const localRows = Math.max(model.services.length, model.hosted.length + copies.length);
  const count = localRows + [...groups.values()].flat().reduce((n, s) => n + span(s.catalog), 0);
  const rows = Math.max(1, count, model.callers.length);
  const gate = card('gate', 'GateRook', 'Local gateway', 'network', 'This computer', (rows - 1) / 2);
  model.callers.forEach((node, i) => {
    const c = card(node.key, node.name, node.title, node.kind === 'app' ? 'monitor' : 'users', 'Callers', (rows - model.callers.length) / 2 + i, node);
    connect(c, gate, node.key);
  });

  let row = (rows - count) / 2;
  const local = new Map<string, Card>();
  model.services.forEach((node, i) => {
    local.set(node.name, card(node.key, node.name, node.title, node.icon ?? 'plug', 'Services', row + i, node));
  });
  const published = new Set<string>();
  function attachServices(parent: Card, names: readonly string[]) {
    for (const name of names) {
      const service = local.get(name);
      if (service) {
        const path = connect(parent, service);
        published.add(name);
        if (!motions.has(service.id)) motions.set(service.id, path);
      }
    }
  }
  const shareCount = model.hosted.length + copies.length;
  const shareRow = (i: number) => row + (i + 0.5) * localRows / shareCount - 0.5;
  model.hosted.forEach((share, i) => {
    const detail = share.state === 'paused' ? 'Sharing paused' : share.mode === 'copy' ? 'Shared copy' : 'Shared by you';
    const parent = card(`hosted:${share.id}`, share.title, detail, 'send', 'Shares', shareRow(i));
    connect(gate, parent);
    attachServices(parent, share.services ?? []);
  });
  copies.forEach((copy, i) => {
    const tile = card(copy.key, copy.name, 'Copy from ' + copy.person, 'copy', 'Shares', shareRow(model.hosted.length + i), copy);
    connect(gate, tile, copy.key);
    attachServices(tile, model.services.filter(s => s.endpoints.some(ep => copy.endpoints.includes(ep))).map(s => s.name));
  });
  for (const [name, service] of local) {
    if (!published.has(name) && service.node?.endpoints.length) connect(gate, service, service.id);
  }
  row += localRows;
  const hostLabels = [...groups.values()].map(shares => shares[0].email || shares[0].person);
  for (const [id, shares] of groups) {
    const size = shares.reduce((n, s) => n + span(s.catalog), 0);
    const first = shares[0];
    const label = first.email || first.person;
    const hostDetail = first.hostDevice && hostLabels.filter(value => value === label).length > 1
      ? 'Device ' + first.hostDevice.slice(-8) : first.email || 'Remote host';
    const host = card(`host:${id}`, first.person ?? 'Teammate', hostDetail, 'monitor', 'Hosts', row + (size - 1) / 2);
    const upstream = connect(gate, host);
    for (const share of shares) {
      const n = span(share.catalog);
      const subtitle = share.catalog == null ? 'Awaiting service catalog'
        : share.catalog.length === 0 ? 'No published services' : share.endpoints.join(', ') || 'Shared with you';
      const tile = card(share.key, share.name, subtitle, 'send', 'Shares', row + (n - 1) / 2, share);
      const branch = connect(host, tile, share.key);
      motions.set(share.key, upstream + ' ' + branch);
      share.catalog?.forEach((service, i) => {
        const detail = `${service.tools} ${service.tools === 1 ? 'tool' : 'tools'}`;
        connect(tile, card(JSON.stringify([share.key, service.name]), service.name, detail, connectorIcon(service.type), 'Services', row + i));
      });
      row += n;
    }
  }
  return { cards, edges, motions, headings: headings.map(label => ({ label, x: column(label) })),
    width: MARGIN * 2 + WIDTH * headings.length + GAP * (headings.length - 1), height: TOP + STEP * rows - 26, cardWidth: WIDTH };
}
