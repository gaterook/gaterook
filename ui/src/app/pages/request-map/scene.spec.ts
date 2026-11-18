import { ROW, VIEW, WALL, layout, project, rookOutline } from './scene';

/** The gateway scene's geometry: the mark stands upright in the middle, and every fibre runs in request direction. */
describe('request map scene', () => {
  const many = (count: number, prefix = 's') => Array.from({ length: count }, (_, i) => ({ key: `${prefix}${i}` }));
  const ends = (d: string): [number[], number[]] => {
    const numbers = (d.match(/-?[\d.]+/g) ?? []).map(Number);
    return [numbers.slice(0, 2), numbers.slice(-2)];
  };

  it('gives the mark two units of height on the computer, centred', () => {
    const outline = rookOutline();
    const xs = outline.map((p) => p[0]);
    const ys = outline.map((p) => p[1]);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([-1, 1, 0, 2]);
  });

  it('draws what is nearer lower and larger', () => {
    const far = project([1, 0, -5]);
    const near = project([1, 0, 4]);
    expect(near[1]).toBeGreaterThan(far[1]);
    expect(near[2]).toBeGreaterThan(far[2]);
  });

  it('runs a caller\'s fibre into the gate and a destination\'s out of it', () => {
    const scene = layout({ callers: [{ key: 'a', group: 'app' }, { key: 'b', group: 'peer' }], services: many(1), remotes: many(1, 'r') });
    expect(ends(scene.callers[0].fibre)[1][0]).toBe(VIEW.width / 2);
    expect(ends(scene.services[0].fibre)[0][0]).toBe(VIEW.width / 2);
    expect(scene.services[0].x).toBeLessThan(50);
    expect(scene.remotes[0].x).toBeGreaterThan(50);
    expect(scene.callers[0].x).toBeLessThan(scene.callers[1].x);
    expect(scene.captions.first).not.toBeNull();
    expect(scene.captions.second).not.toBeNull();
    // The gateway shows faces lit from above and faces in shade, far ones first.
    expect(new Set(scene.rook.faces.map((face) => face.tone))).toEqual(new Set(['lit', 'slope', 'shade']));
  });

  it('names a wall until it is crowded, and shows no more tiles than it holds', () => {
    const wall = (count: number) => layout({ callers: [{ key: 'a', group: 'app' }], services: many(count), remotes: [] });
    expect(wall(WALL.named).named.services).toBe(true);
    expect(wall(WALL.named + 1).named.services).toBe(false);
    expect(wall(WALL.most + 4).services.length).toBe(WALL.most);
    expect(wall(WALL.most + 4).hidden.services).toBe(4);
  });

  it('keeps every tile and caller inside the picture', () => {
    const scene = layout({ callers: [...many(4, 'a').map((c) => ({ ...c, group: 'app' })), ...many(3, 'p').map((c) => ({ ...c, group: 'peer' }))], services: many(WALL.most), remotes: many(6, 'r') });
    for (const place of [...scene.services, ...scene.remotes, ...scene.callers]) {
      expect(place.x).toBeGreaterThan(0);
      expect(place.x).toBeLessThan(100);
      expect(place.y).toBeGreaterThan(0);
      expect(place.y).toBeLessThan(100);
    }
    expect(scene.callers.length).toBe(ROW.most);
    expect(scene.captions.second).not.toBeNull();
  });

  it('gives one group of callers one caption', () => {
    const scene = layout({ callers: many(2, 'a').map((c) => ({ ...c, group: 'app' })), services: many(2), remotes: [] });
    expect(scene.captions.first).not.toBeNull();
    expect(scene.captions.second).toBeNull();
    expect(layout({ callers: [], services: many(1), remotes: [] }).captions.first).toBeNull();
  });
});
