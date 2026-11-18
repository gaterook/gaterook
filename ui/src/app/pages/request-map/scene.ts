/**
 * The gateway scene of the Request map (ARCHITECTURE.md §8.6 "Request map"; the kit's gw-scene): a small projection of a
 * world drawn as SVG. The gateway stands at the origin on the computer it runs on and is two units tall; the camera
 * looks along -z from in front of it, level, from above the gateway's height, so verticals stay vertical. Callers
 * stand in a row in front of the computer, destinations on two walls behind it, and every one of them has one fibre
 * to the gate, drawn in request direction.
 *
 * Pure geometry: no DOM, no data of the application. The page turns a layout into markup.
 */

export type Vec3 = readonly [number, number, number];

/** The picture's own coordinates; the element scales them to its width. */
export const VIEW = { width: 1200, height: 600 } as const;
const CAMERA = { height: 3.2, distance: 15, focal: 1425, x: VIEW.width / 2, horizon: 96 } as const;
const ROOK_HALF_DEPTH = 0.42;
const LANE = 0.42;
const DECK = { halfWidth: 1.45, back: -0.62, front: 1.95, thickness: 0.08, radius: 0.17 } as const;
const FLOOR = -DECK.thickness;
const ENTRANCE: Vec3 = [0, LANE, ROOK_HALF_DEPTH];
const EXIT: Vec3 = [0, LANE, -ROOK_HALF_DEPTH];
/** Where each wall stands, how far it turns toward the gateway, how many tiles it names and how many it shows. */
export const WALL = { x: 5.35, y: 1.55, z: -5.4, yaw: 0.5, named: 12, most: 30 } as const;
/** Callers stand in a row in front of the computer; where the group changes, the row leaves a gap. */
export const ROW = { z: 4.1, y: 0.05, span: 3.95, step: 1.3, gap: 0.5, most: 7 } as const;

/** A world point on the picture: x, y and the scale at its depth. */
export function project(point: Vec3): [number, number, number] {
  const scale = CAMERA.focal / (CAMERA.distance - point[2]);
  return [CAMERA.x + point[0] * scale, CAMERA.horizon - (point[1] - CAMERA.height) * scale, scale];
}

const round = (n: number): number => Math.round(n * 10) / 10;
const points = (list: readonly (readonly number[])[]): string => list.map((p) => `${round(p[0])},${round(p[1])}`).join(' ');

/**
 * The rook of the GateRook mark (assets/logo-mark.svg) in the mark's own 64-unit grid. "A" is the gateway arch: a
 * half circle around the given centre.
 */
const ROOK_PATH: readonly (readonly [string, ...number[]])[] = [
  ['M', 13.5, 12], ['H', 18.5], ['Q', 20, 12, 20, 13.5], ['V', 20], ['H', 28], ['V', 13.5], ['Q', 28, 12, 29.5, 12],
  ['H', 34.5], ['Q', 36, 12, 36, 13.5], ['V', 20], ['H', 44], ['V', 13.5], ['Q', 44, 12, 45.5, 12], ['H', 50.5],
  ['Q', 52, 12, 52, 13.5], ['V', 26], ['Q', 52, 28, 50, 28], ['H', 48], ['L', 44, 44], ['H', 50], ['Q', 52, 44, 52, 46],
  ['V', 50.5], ['Q', 52, 52, 50.5, 52], ['H', 40], ['V', 38], ['A', 32, 38, 8], ['V', 52], ['H', 13.5],
  ['Q', 12, 52, 12, 50.5], ['V', 46], ['Q', 12, 44, 14, 44], ['H', 20], ['L', 16, 28], ['H', 14], ['Q', 12, 28, 12, 26],
  ['V', 13.5], ['Q', 12, 12, 13.5, 12],
];

/** The mark's outline as world points (x right, y up): two units tall, standing on y = 0. */
export function rookOutline(): [number, number][] {
  const outline: [number, number][] = [];
  let x = 0;
  let y = 0;
  const add = (px: number, py: number): void => {
    outline.push([(px - 32) * 0.05, (52 - py) * 0.05]);
    x = px;
    y = py;
  };
  for (const [command, ...a] of ROOK_PATH) {
    if (command === 'M' || command === 'L') add(a[0], a[1]);
    else if (command === 'H') add(a[0], y);
    else if (command === 'V') add(x, a[0]);
    else if (command === 'Q') {
      const sx = x;
      const sy = y;
      for (let i = 1; i <= 4; i++) {
        const t = i / 4;
        const u = 1 - t;
        add(u * u * sx + 2 * u * t * a[0] + t * t * a[2], u * u * sy + 2 * u * t * a[1] + t * t * a[3]);
      }
    } else {
      // From the arch's right foot over its top to its left foot.
      for (let i = 1; i <= 14; i++) add(a[0] + a[2] * Math.cos((i / 14) * Math.PI), a[1] - a[2] * Math.sin((i / 14) * Math.PI));
    }
  }
  const first = outline[0];
  const last = outline[outline.length - 1];
  if (Math.abs(first[0] - last[0]) < 1e-6 && Math.abs(first[1] - last[1]) < 1e-6) outline.pop();
  return outline;
}

export type FaceTone = 'lit' | 'slope' | 'shade';

export interface SceneRook {
  /** The faces a viewer sees, far ones first. */
  readonly faces: readonly { readonly tone: FaceTone; readonly points: string }[];
  readonly front: string;
}

/** The gateway: the mark given depth. */
function rook(): SceneRook {
  const outline = rookOutline();
  const count = outline.length;
  let area = 0;
  for (let i = 0; i < count; i++) area += outline[i][0] * outline[(i + 1) % count][1] - outline[(i + 1) % count][0] * outline[i][1];
  const turn = area > 0 ? 1 : -1;
  const faces: { tone: FaceTone; far: number; points: string }[] = [];
  for (let i = 0; i < count; i++) {
    const a = outline[i];
    const b = outline[(i + 1) % count];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const length = Math.hypot(dx, dy) || 1;
    const nx = (turn * dy) / length;
    const ny = (-turn * dx) / length;
    const mx = (a[0] + b[0]) / 2;
    const my = (a[1] + b[1]) / 2;
    // Only faces that look toward the camera, which stands in the middle and above.
    if (nx * -mx + ny * (CAMERA.height - my) <= 0) continue;
    faces.push({
      tone: ny > 0.5 ? 'lit' : ny > 0.1 ? 'slope' : 'shade',
      far: Math.hypot(mx, my - CAMERA.height),
      points: points(
        ([[a[0], a[1], ROOK_HALF_DEPTH], [b[0], b[1], ROOK_HALF_DEPTH], [b[0], b[1], -ROOK_HALF_DEPTH], [a[0], a[1], -ROOK_HALF_DEPTH]] as Vec3[]).map(project),
      ),
    });
  }
  faces.sort((a, b) => b.far - a.far);
  return {
    faces: faces.map(({ tone, points: p }) => ({ tone, points: p })),
    front: points(outline.map((p) => project([p[0], p[1], ROOK_HALF_DEPTH]))),
  };
}

export interface SceneDeck {
  readonly top: string;
  readonly side: string;
  readonly keys: readonly string[];
  readonly pad: string;
}

/** The computer the gateway runs on: the lower half of a laptop, keyboard toward the viewer. */
function deck(): SceneDeck {
  const { halfWidth, back, front, radius } = DECK;
  const corner = (cx: number, cz: number, from: number): [number, number][] =>
    Array.from({ length: 5 }, (_, i) => {
      const angle = from + (i / 4) * (Math.PI / 2);
      return [cx + radius * Math.cos(angle), cz + radius * Math.sin(angle)] as [number, number];
    });
  const outline = [
    ...corner(halfWidth - radius, front - radius, 0),
    ...corner(-halfWidth + radius, front - radius, Math.PI / 2),
    ...corner(-halfWidth + radius, back + radius, Math.PI),
    ...corner(halfWidth - radius, back + radius, Math.PI * 1.5),
  ];
  const edge = outline.slice(0, 10);
  const keys: string[] = [];
  const rows = 5;
  const columns = 13;
  const left = -1.18;
  const far = 0.62;
  const width = 2.36 / columns;
  const depth = 0.8 / rows;
  const inset = 0.022;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
      const x0 = left + c * width + inset;
      const x1 = left + (c + 1) * width - inset;
      const z0 = far + r * depth + inset;
      const z1 = far + (r + 1) * depth - inset;
      keys.push(points(([[x0, 0, z0], [x1, 0, z0], [x1, 0, z1], [x0, 0, z1]] as Vec3[]).map(project)));
    }
  }
  return {
    top: points(outline.map((p) => project([p[0], 0, p[1]]))),
    side: points([...edge.map((p) => project([p[0], 0, p[1]])), ...edge.slice().reverse().map((p) => project([p[0], FLOOR, p[1]]))]),
    keys,
    pad: points(([[-0.42, 0, 1.52], [0.42, 0, 1.52], [0.42, 0, 1.86], [-0.42, 0, 1.86]] as Vec3[]).map(project)),
  };
}

function floor(): string {
  let d = '';
  const line = (a: Vec3, b: Vec3): void => {
    const p = project(a);
    const q = project(b);
    d += `M${round(p[0])} ${round(p[1])}L${round(q[0])} ${round(q[1])}`;
  };
  for (let x = -14; x <= 14.01; x += 1.4) line([x, FLOOR, 5.5], [x, FLOOR, -16]);
  for (let z = 5; z >= -16.01; z -= 1.4) line([-16, FLOOR, z], [16, FLOOR, z]);
  return d;
}

interface WallTile {
  readonly world: Vec3;
  readonly centre: readonly number[];
  readonly matrix: string;
  readonly box: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
}

/** Where the tiles of one wall stand. side: -1 the left wall, 1 the right one. */
function wall(side: -1 | 1, count: number): { tiles: WallTile[]; named: boolean; hidden: number; caption: [number, number] } {
  const shown = Math.min(count, WALL.most);
  const columns = shown <= 4 ? 2 : shown <= 9 ? 3 : shown <= 16 ? 4 : shown <= 25 ? 5 : 6;
  const rows = Math.max(1, Math.ceil(shown / columns));
  const named = shown <= WALL.named;
  const size = Math.min(1.05, (named ? 3.5 : 4.2) / Math.max(columns, rows * 0.98));
  const step = size * (named ? 1.62 : 1.3);
  const yaw = -side * WALL.yaw;
  const centre: Vec3 = [side * WALL.x, WALL.y, WALL.z];
  const at = (u: number, v: number): Vec3 => [centre[0] + u * Math.cos(yaw), centre[1] + v, centre[2] + u * Math.sin(yaw)];
  const tiles: WallTile[] = [];
  for (let i = 0; i < shown; i++) {
    const column = i % columns;
    const row = Math.floor(i / columns);
    // The first tile of a row stands nearest the gateway.
    const across = (side < 0 ? columns - 1 - column : column) - (columns - 1) / 2;
    const u = across * step;
    const v = ((rows - 1) / 2 - row) * step;
    const corners = [at(u - size / 2, v + size / 2), at(u + size / 2, v + size / 2), at(u + size / 2, v - size / 2), at(u - size / 2, v - size / 2)].map(project);
    const origin = corners[0];
    const right = corners[1];
    const down = corners[3];
    // An affine fit of the tile's face: enough for a small square seen at an angle.
    const matrix = [(right[0] - origin[0]) / 100, (right[1] - origin[1]) / 100, (down[0] - origin[0]) / 100, (down[1] - origin[1]) / 100, origin[0], origin[1]].map(
      (value) => Math.round(value * 1e4) / 1e4,
    );
    const xs = corners.map((p) => p[0]);
    const ys = corners.map((p) => p[1]);
    tiles.push({
      world: at(u, v),
      centre: project(at(u, v)),
      matrix: `matrix(${matrix.join(' ')})`,
      box: { left: Math.min(...xs), top: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) },
    });
  }
  const top = project(at(0, (rows * step) / 2 + 0.18));
  return { tiles, named, hidden: count - shown, caption: [top[0], Math.max(18, top[1])] };
}

function curve(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3): string {
  let d = '';
  for (let i = 0; i <= 26; i++) {
    const t = i / 26;
    const u = 1 - t;
    const p = project([0, 1, 2].map((k) => u * u * u * p0[k] + 3 * u * u * t * p1[k] + 3 * u * t * t * p2[k] + t * t * t * p3[k]) as unknown as Vec3);
    d += `${i ? 'L' : 'M'}${round(p[0])} ${round(p[1])}`;
  }
  return d;
}

/** A place on the picture, in percent of its width (x, w, h) and of its height (y). */
export interface ScenePlace {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  /** In request direction: a caller's toward the gateway, a destination's away from it. */
  readonly fibre: string;
}

export interface SceneTile extends ScenePlace {
  /** The tile's box, both in percent of the picture's width. */
  readonly width: number;
  readonly height: number;
  /** Puts a 100 × 100 tile face into the wall's perspective. */
  readonly matrix: string;
}

export interface SceneLayout {
  readonly view: typeof VIEW;
  readonly floor: string;
  readonly deck: SceneDeck;
  readonly rook: SceneRook;
  readonly gate: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    /** The light in the gate and the glow under the computer, in the picture's coordinates. */
    readonly light: readonly [number, number];
    readonly ground: readonly [number, number];
  };
  readonly services: readonly SceneTile[];
  readonly remotes: readonly SceneTile[];
  readonly callers: readonly ScenePlace[];
  readonly named: { readonly services: boolean; readonly remotes: boolean };
  /** What a wall or the row could not show. */
  readonly hidden: { readonly services: number; readonly remotes: number; readonly callers: number };
  readonly captions: {
    readonly services: { readonly x: number; readonly y: number };
    readonly remotes: { readonly x: number; readonly y: number };
    /** The middle of each group of callers, on the row's own line; a caption stands under its chips. */
    readonly first: { readonly x: number; readonly y: number } | null;
    readonly second: { readonly x: number; readonly y: number } | null;
  };
}

export interface SceneModel {
  /** In the order they stand; callers of one group stand together (AI apps, then teammates). */
  readonly callers: readonly { readonly key: string; readonly group: string }[];
  readonly services: readonly { readonly key: string }[];
  readonly remotes: readonly { readonly key: string }[];
}

/** The picture for a model. */
export function layout(model: SceneModel): SceneLayout {
  const left = wall(-1, model.services.length);
  const right = wall(1, model.remotes.length);
  const callers = model.callers.slice(0, ROW.most);
  const second = callers.length ? callers.findIndex((item) => item.group !== callers[0].group) : -1;
  const gap = second > 0 ? ROW.gap : 0;
  const width = Math.min(ROW.span * 2, ROW.step * (callers.length - 1) + gap);
  const step = callers.length > 1 ? (width - gap) / (callers.length - 1) : 0;
  const slots = callers.map((_, i) => -width / 2 + i * step + (second > 0 && i >= second ? gap : 0));
  const under = (from: number, to: number): { x: number; y: number } => {
    const middle = project([(slots[from] + slots[to]) / 2, ROW.y, ROW.z]);
    return { x: (middle[0] / VIEW.width) * 100, y: (middle[1] / VIEW.height) * 100 };
  };
  const place = (key: string, tile: WallTile): SceneTile => ({
    key,
    x: (tile.centre[0] / VIEW.width) * 100,
    y: (tile.centre[1] / VIEW.height) * 100,
    width: (tile.box.width / VIEW.width) * 100,
    height: (tile.box.height / VIEW.width) * 100,
    matrix: tile.matrix,
    fibre: curve(EXIT, [0, LANE + 0.2, -2.4], [tile.world[0] * 0.55, tile.world[1] * 0.75 + 0.2, tile.world[2] + 1.6], tile.world),
  });
  const gate = project([0, 1, ROOK_HALF_DEPTH]);
  const light = project(ENTRANCE);
  const ground = project([0, FLOOR, 1.2]);
  return {
    view: VIEW,
    floor: floor(),
    deck: deck(),
    rook: rook(),
    gate: {
      x: (gate[0] / VIEW.width) * 100,
      y: (gate[1] / VIEW.height) * 100,
      width: ((2.1 * gate[2]) / VIEW.width) * 100,
      height: ((2.1 * gate[2]) / VIEW.width) * 100,
      light: [round(light[0]), round(light[1])],
      ground: [round(ground[0]), round(ground[1])],
    },
    services: left.tiles.map((tile, i) => place(model.services[i].key, tile)),
    remotes: right.tiles.map((tile, i) => place(model.remotes[i].key, tile)),
    callers: callers.map((item, i) => {
      const stand = project([slots[i], ROW.y, ROW.z]);
      return {
        key: item.key,
        x: (stand[0] / VIEW.width) * 100,
        y: (stand[1] / VIEW.height) * 100,
        fibre: curve([slots[i], 0.3, ROW.z - 0.15], [slots[i] * 0.8, 0.5, 2.9], [0, LANE + 0.05, 1.9], ENTRANCE),
      };
    }),
    named: { services: left.named, remotes: right.named },
    hidden: { services: left.hidden, remotes: right.hidden, callers: model.callers.length - callers.length },
    captions: {
      services: { x: (left.caption[0] / VIEW.width) * 100, y: (left.caption[1] / VIEW.height) * 100 },
      remotes: { x: (right.caption[0] / VIEW.width) * 100, y: (right.caption[1] / VIEW.height) * 100 },
      first: callers.length ? under(0, second > 0 ? second - 1 : callers.length - 1) : null,
      second: second > 0 ? under(second, callers.length - 1) : null,
    },
  };
}
