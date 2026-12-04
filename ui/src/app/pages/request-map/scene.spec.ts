import { MapModel, MapNode } from './request-map-view';
import { layout } from './scene';

describe('request map topology', () => {
  const share = (key: string, hostDevice: string, count: number): MapNode => ({
    key, hostDevice, name: 'default', kind: 'remote', title: 'Shared with you', person: 'Alex', endpoints: [],
    catalog: Array.from({ length: count }, (_, i) => ({ name: 'db-' + i, type: 'mysql', tools: 2 })),
  });
  it('connects every published service to its own share and groups shares by host device', () => {
    const remotes = [share('remote:a', 'one', 40), share('remote:b', 'one', 3), share('remote:c', 'two', 0)];
    const model: MapModel = { remotes, routes: [], callers: [], services: [], hosted: [], endpoints: [] };
    const { cards, edges } = layout(model);
    expect(new Set(cards.map(c => c.id)).size).toBe(49);
    expect(edges.filter(e => e.from === 'host:one').map(e => e.to)).toEqual(['remote:a', 'remote:b']);
    expect(edges.filter(e => e.from === 'remote:a')).toHaveLength(40);
    expect(edges.filter(e => e.from === 'remote:b')).toHaveLength(3);
    expect(edges.some(e => e.from === 'host:two' && e.to === 'remote:c')).toBe(true);
    expect(new Set(cards.map(c => c.x + '/' + c.y)).size).toBe(cards.length);
  });
});
