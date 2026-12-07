/**
 * Clearance checks for the Ice Canyon landmark layout (canyonLayout.ts), on top of Glacier Run's
 * (glacierLayoutCheck.ts: the road footprint and overhead rules, the chase camera's sightlines along the course):
 *  - the boxes of the canyon pieces: the crystal arch (two pillars and an overhead crown), the rope bridge (two
 *    towers and an overhead deck), the penguins on a deck (overhead), the shipwreck and the reused Glacier props;
 *  - the camera's sightlines along the waterfall shortcut too (the branch route behind the frozen falls), and no
 *    prop on the shortcut's causeway or within its margin, so the shortcut stays readable from the split;
 *  - the zigzags and the spiral are part of the main course: their sightlines (and those across the spiral's
 *    bends, where the view cuts over the pit) are in the main set.
 */
import { frameAt, makeFrame, routeS } from '../trackPath';
import type { TrackPath } from '../trackPath';
import { cameraSightlines, roadClearance, segmentHitsBox, trackCoords } from './glacierLayoutCheck';
import type { Box, Sightline } from './glacierLayoutCheck';
import type { CanyonLayout, CanyonPropKind, Placement, Vec3 } from './canyonLayout';
import { ARCH_DEPTH, ARCH_OPEN_HALF, ARCH_OVERHANG, BRIDGE_TOWER_X, BRIDGE_UNDER, MODEL_BOX, narwhalBoxes, pickupGroups, roadHalf, terrainType } from './canyonLayout';
import type { NarwhalLeap } from './canyonLayout';

export { OVERHEAD_MIN } from './glacierLayoutCheck';

/** Half width of the waterfall shortcut's causeway (CanyonEnv.tsx buildShortcut) plus its berms. */
export const SHORTCUT_HALF = 2.5 + 1.6;
/** Kept clear beyond the shortcut's causeway (m). */
export const SHORTCUT_MARGIN = 0.8;

const isOverhead = (k: CanyonPropKind) => k === 'finishArch' || k === 'straightArches' || k === 'bridges' || k === 'penguins';
export { isOverhead };

/** The boxes a placement occupies. */
export function canyonBoxes(kind: CanyonPropKind, p: Placement): Box[] {
  const [bw, bh, bd0] = MODEL_BOX[kind];
  const k = p.scale;
  const c = Math.cos(p.rotY), s = Math.sin(p.rotY);
  const at = (lx: number): Vec3 => [p.pos[0] + c * lx, p.pos[1], p.pos[2] - s * lx];
  if (kind === 'finishArch' || kind === 'straightArches') {
    const hz = (bd0 * ARCH_DEPTH * k) / 2;
    const half = (bw * k) / 2, inner = ARCH_OPEN_HALF * k;
    const out: Box[] = [];
    for (const side of [-1, 1]) out.push({ c: at((side * (inner + half)) / 2), rotY: p.rotY, hx: (half - inner) / 2, hz, y0: p.pos[1], y1: p.pos[1] + ARCH_OVERHANG * k });
    out.push({ c: p.pos, rotY: p.rotY, hx: half, hz, y0: p.pos[1] + ARCH_OVERHANG * k, y1: p.pos[1] + bh * k, overhead: true });
    return out;
  }
  if (kind === 'bridges') {
    const hz = (bd0 * k) / 2, half = (bw * k) / 2, inner = BRIDGE_TOWER_X * k;
    const out: Box[] = [];
    for (const side of [-1, 1]) out.push({ c: at((side * (inner + half)) / 2), rotY: p.rotY, hx: (half - inner) / 2, hz, y0: p.pos[1], y1: p.pos[1] + bh * k });
    // the deck, its rails and the icicles under it (the rails' top is under the towers' top)
    out.push({ c: p.pos, rotY: p.rotY, hx: inner, hz, y0: p.pos[1] + BRIDGE_UNDER * k, y1: p.pos[1] + 0.33 * k, overhead: true });
    return out;
  }
  const bd = bd0 * (p.depthScale ?? 1);
  const box: Box = { c: p.pos, rotY: p.rotY, hx: (bw * k) / 2, hz: (bd * k) / 2, y0: p.pos[1], y1: p.pos[1] + bh * k };
  if (isOverhead(kind)) box.overhead = true;
  return [box];
}

// ------------------------------------------------------------------ sightlines (main course + the waterfall shortcut)

const CELL = 16;
export interface CanyonSightlines { lines: Sightline[]; grid: Map<string, number[]> }
const linesOf = new WeakMap<TrackPath, CanyonSightlines>();

/** The chase camera along the waterfall shortcut (its frames: route-virtual s, the causeway centred on latC). */
function shortcutSightlines(path: TrackPath): Sightline[] {
  const out: Sightline[] = [];
  const f = makeFrame(), g = makeFrame();
  const pt = (fr: typeof f, lat: number, h: number): Vec3 => [fr.p.x + fr.r.x * lat + fr.u.x * h, fr.p.y + fr.r.y * lat + fr.u.y * h, fr.p.z + fr.r.z * lat + fr.u.z * h];
  for (const b of path.branches) {
    if (b.kind !== 'waterfall') continue;
    for (let l = 0; l <= b.length; l += 2) {
      frameAt(path, routeS(b.id, l - 4.7), f);
      for (const lc of [-1, 0, 1]) {
        for (const hgt of [1.6, 2.7]) {
          const cam = pt(f, b.latC + lc, hgt);
          for (let d = 6; d <= 42 && l + d <= b.length + 8; d += 4) {
            frameAt(path, routeS(b.id, l + d), g);
            for (const lt of [-1.7, 0, 1.7]) out.push({ a: cam, b: pt(g, b.latC + lt, 0.3), s: b.fromS + (l / b.length) * (b.toS - b.fromS) });
          }
        }
      }
    }
  }
  return out;
}

/** Every chase-camera sightline that must stay clear on Ice Canyon (cached per path), with a lookup grid. */
export function canyonSightlines(path: TrackPath): CanyonSightlines {
  const hit = linesOf.get(path);
  if (hit) return hit;
  const lines = [...cameraSightlines(path, roadHalf), ...shortcutSightlines(path)];
  const grid = new Map<string, number[]>();
  lines.forEach((l, i) => {
    const x0 = Math.floor(Math.min(l.a[0], l.b[0]) / CELL), x1 = Math.floor(Math.max(l.a[0], l.b[0]) / CELL);
    const z0 = Math.floor(Math.min(l.a[2], l.b[2]) / CELL), z1 = Math.floor(Math.max(l.a[2], l.b[2]) / CELL);
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const k = `${x},${z}`;
      let arr = grid.get(k);
      if (!arr) grid.set(k, (arr = []));
      arr.push(i);
    }
  });
  const out = { lines, grid };
  linesOf.set(path, out);
  return out;
}

/** The camera s of the first sightline any of the boxes blocks, or null. */
export function blockedCanyon(set: CanyonSightlines, boxes: Box[]): number | null {
  for (const b of boxes) {
    const r = Math.hypot(b.hx, b.hz);
    const seen = new Set<number>();
    for (let x = Math.floor((b.c[0] - r) / CELL); x <= Math.floor((b.c[0] + r) / CELL); x++) {
      for (let z = Math.floor((b.c[2] - r) / CELL); z <= Math.floor((b.c[2] + r) / CELL); z++) {
        for (const i of set.grid.get(`${x},${z}`) ?? []) {
          if (seen.has(i)) continue;
          seen.add(i);
          const l = set.lines[i]!;
          if (segmentHitsBox(l.a, l.b, b)) return l.s;
        }
      }
    }
  }
  return null;
}

/** Does any box stand on the waterfall shortcut's causeway or within its margin (at its level)? */
export function nearBranch(path: TrackPath, boxes: Box[]): boolean {
  const f = makeFrame();
  for (const br of path.branches) {
    if (br.kind !== 'waterfall') continue;
    for (let l = -6; l <= br.length + 6; l += 1.5) {
      frameAt(path, routeS(br.id, l), f);
      const cx = f.p.x + f.r.x * br.latC, cz = f.p.z + f.r.z * br.latC, cy = f.p.y;
      const rn = Math.hypot(f.r.x, f.r.z) || 1;
      for (const b of boxes) {
        if (b.y1 < cy - 3 || b.y0 > cy + 12) continue;
        // nearest point of the yawed box footprint to the causeway's centre, measured across the causeway
        const c = Math.cos(b.rotY), s = Math.sin(b.rotY);
        const dx = cx - b.c[0], dz = cz - b.c[2];
        const lx = Math.max(-b.hx, Math.min(b.hx, c * dx - s * dz)), lz = Math.max(-b.hz, Math.min(b.hz, s * dx + c * dz));
        const px = b.c[0] + c * lx + s * lz, pz = b.c[2] - s * lx + c * lz;
        const across = Math.abs(((px - cx) * f.r.x + (pz - cz) * f.r.z) / rn);
        const along = Math.abs((px - cx) * f.t.x + (pz - cz) * f.t.z) / (Math.hypot(f.t.x, f.t.z) || 1);
        if (across < SHORTCUT_HALF + SHORTCUT_MARGIN && along < 1.5) return true;
      }
    }
  }
  return false;
}

// ------------------------------------------------------------------ the whole layout

/** Every rule the canyon layout must keep, as a list of problems (empty = clear). */
export function canyonViolations(path: TrackPath, layout: CanyonLayout): string[] {
  const out: string[] = [];
  const set = canyonSightlines(path);
  for (const kind of Object.keys(layout).filter((k) => k !== 'narwhal') as CanyonPropKind[]) {
    layout[kind].forEach((p, i) => {
      const boxes = canyonBoxes(kind, p);
      for (const v of roadClearance(path, boxes, roadHalf)) out.push(`${kind}[${i}]: ${v}`);
      const b = blockedCanyon(set, boxes);
      if (b !== null) out.push(`${kind}[${i}]: blocks the chase camera's view from s ${b.toFixed(0)}`);
      if (nearBranch(path, boxes)) out.push(`${kind}[${i}]: on or beside the waterfall shortcut`);
    });
  }
  // the narwhal's leap: its body never over the road or the shoulder band, never in the camera's view of the road
  for (const n of layout.narwhal) {
    const boxes = narwhalBoxes(n) as Box[];
    for (const v of roadClearance(path, boxes, roadHalf)) out.push(`narwhal: ${v}`);
    const b = blockedCanyon(set, boxes);
    if (b !== null) out.push(`narwhal: blocks the chase camera's view from s ${b.toFixed(0)}`);
    const gap = narwhalRoadGap(path, n);
    if (!(gap >= NARWHAL_GAP_MIN)) out.push(`narwhal: only ${gap.toFixed(2)} m beyond the road edge`);
  }
  // every group of main-route boost pickups has a barrel beside it (same stretch: within 14 m along the course),
  // unless neither side has ground there (the spiral's first loop: the low lip and the pit either side)
  for (const g of pickupGroups(path)) {
    const a = g[0]!.s, z = g[g.length - 1]!.s;
    if (!hasGround(path, (a + z) / 2)) continue;
    if (!layout.fishBarrels.some((b) => b.s >= a - 14 && b.s <= z + 14)) out.push(`pickups at s ${a.toFixed(0)}-${z.toFixed(0)} have no barrel`);
  }
  return out;
}

/** Is there ground for a prop beside the road at s (a wall's shoulder, the lake ice), on either side? */
export function hasGround(path: TrackPath, s: number): boolean {
  return ([-1, 1] as const).some((side) => !NO_GROUND.has(terrainType(path, s, side)));
}
export const NO_GROUND = new Set(['pit', 'low', 'pool', 'chasm']);

/** The narwhal's body stays at least this far (m) beyond the road's edge, all through its leap. */
export const NARWHAL_GAP_MIN = 3;

/** Smallest distance (m) from any corner of the narwhal's body boxes to the road's edge (negative: over the road). */
export function narwhalRoadGap(path: TrackPath, n: NarwhalLeap): number {
  let min = Infinity;
  for (const b of narwhalBoxes(n)) {
    const c = Math.cos(b.rotY), s = Math.sin(b.rotY);
    for (const [lx, lz] of [[-b.hx, -b.hz], [-b.hx, b.hz], [b.hx, -b.hz], [b.hx, b.hz], [0, 0]] as const) {
      const x = b.c[0] + c * lx + s * lz, z = b.c[2] - s * lx + c * lz;
      for (const t of trackCoords(path, x, b.y0, z)) {
        if (b.y1 < t.roadY - 3 || b.y0 > t.roadY + 30) continue;
        min = Math.min(min, Math.abs(t.lat) - roadHalf(path, t.s));
      }
    }
  }
  return min;
}

/** Height (m) of the lowest overhead part over the road under a placement (Infinity when none is over it). */
export function overheadClear(path: TrackPath, kind: CanyonPropKind, p: Placement): number {
  let min = Infinity;
  for (const b of canyonBoxes(kind, p)) {
    if (!b.overhead) continue;
    const c = Math.cos(b.rotY), s = Math.sin(b.rotY);
    for (let i = -1; i <= 1; i += 0.1) for (let j = -1; j <= 1; j += 0.5) {
      const lx = b.hx * i, lz = b.hz * j;
      const x = b.c[0] + c * lx + s * lz, z = b.c[2] - s * lx + c * lz;
      for (const t of trackCoords(path, x, b.y0, z)) {
        if (b.y1 < t.roadY - 3 || b.y0 > t.roadY + 30) continue;
        if (Math.abs(t.lat) <= roadHalf(path, t.s) + 0.3) min = Math.min(min, b.y0 - t.roadY);
      }
    }
  }
  return min;
}
