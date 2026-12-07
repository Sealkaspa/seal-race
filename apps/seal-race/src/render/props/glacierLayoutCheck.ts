/**
 * Clearance checks for the Glacier Run landmark layout (glacierLayout.ts): pure maths on the TrackPath, used while
 * the layout is built (a candidate that fails is moved or dropped), by the unit test and by the debug view.
 *  - roadClearance: a prop's footprint must stay off the road (and so out of the five lanes) by ROAD_MARGIN; an
 *    overhead box (an arch's crown) must clear the road surface by OVERHEAD_MIN;
 *  - sightlines: segments from every position the chase camera can take (Camera.tsx: 3.9 m back + boost 0.8 m,
 *    1.6 m up + bend lift 1.1 + boost lift 0.6, anywhere across the road) to the lane edges and centre 6-42 m
 *    ahead, plus the countdown view over the grid; no prop box may cut one.
 */
import type { TrackPath } from '../trackPath';
import type { GlacierLayout, GlacierPropKind, OrcaJump, Placement, Vec3 } from './glacierLayout';
import { ARCH_OPEN_HALF, ARCH_UNDERSIDE, MODEL_BOX, ROAD_MARGIN, boostPickups, orcaMinClear } from './glacierLayout';

/** Minimum height of anything over the road (arch crowns, the orca's arc), m. */
export const OVERHEAD_MIN = 6;

/** A yawed box: base centre c, half extents hx (model X) and hz (model Z), from y0 to y1. */
export interface Box {
  c: Vec3;
  rotY: number;
  hx: number;
  hz: number;
  y0: number;
  y1: number;
  /** Stands over the road (an arch crown): checked for height, not footprint. */
  overhead?: boolean;
}

export interface Sightline { a: Vec3; b: Vec3; s: number }

/** The boxes a placement occupies (an arch: two pillars and the crown). */
export function placementBoxes(kind: Exclude<GlacierPropKind, 'orcaPool' | 'orca'> | 'orca', p: Placement): Box[] {
  const [bw, bh, bd0] = MODEL_BOX[kind];
  const bd = bd0 * (p.depthScale ?? 1);
  const k = p.scale;
  if (kind === 'finishArch' || kind === 'straightArches') {
    const half = (bw * k) / 2, inner = ARCH_OPEN_HALF * k;
    const c = Math.cos(p.rotY), s = Math.sin(p.rotY);
    const out: Box[] = [];
    for (const side of [-1, 1]) {
      const lx = (side * (inner + half)) / 2;
      out.push({ c: [p.pos[0] + c * lx, p.pos[1], p.pos[2] - s * lx], rotY: p.rotY, hx: (half - inner) / 2, hz: (bd * k) / 2, y0: p.pos[1], y1: p.pos[1] + bh * k });
    }
    out.push({ c: p.pos, rotY: p.rotY, hx: inner, hz: (bd * k) / 2, y0: p.pos[1] + ARCH_UNDERSIDE * k, y1: p.pos[1] + bh * k, overhead: true });
    return out;
  }
  return [{ c: p.pos, rotY: p.rotY, hx: (bw * k) / 2, hz: (bd * k) / 2, y0: p.pos[1], y1: p.pos[1] + bh * k }];
}

// ------------------------------------------------------------------ track coordinates

const gridOf = new WeakMap<TrackPath, Map<string, number[]>>();
const CELL = 16;
const key = (x: number, z: number) => `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;

function sampleGrid(path: TrackPath): Map<string, number[]> {
  let g = gridOf.get(path);
  if (g) return g;
  g = new Map();
  for (let i = 0; i < path.n; i++) {
    const k = key(path.pos[i * 3]!, path.pos[i * 3 + 2]!);
    let l = g.get(k);
    if (!l) g.set(k, (l = []));
    l.push(i);
  }
  gridOf.set(path, g);
  return g;
}

/**
 * Track coordinates of the nearest road samples to a world point, one per stretch of course within reach (a point
 * may lie beside two parts of the course): s, lateral and the road's height there.
 */
export function trackCoords(path: TrackPath, x: number, y: number, z: number, reach = 40): { s: number; lat: number; roadY: number; d: number }[] {
  const g = sampleGrid(path);
  const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL), R = Math.ceil(reach / CELL);
  const cand: number[] = [];
  for (let i = -R; i <= R; i++) for (let j = -R; j <= R; j++) for (const n of g.get(`${cx + i},${cz + j}`) ?? []) cand.push(n);
  cand.sort((a, b) => a - b);
  const out: { s: number; lat: number; roadY: number; d: number }[] = [];
  // split the candidates into runs of consecutive samples (one per stretch), nearest in each
  let best = -1, bestD = Infinity, prev = -10;
  const flush = () => {
    if (best < 0) return;
    const i = best;
    const px = path.pos[i * 3]!, py = path.pos[i * 3 + 1]!, pz = path.pos[i * 3 + 2]!;
    const rx = path.right[i * 3]!, ry = path.right[i * 3 + 1]!, rz = path.right[i * 3 + 2]!;
    const rn = Math.hypot(rx, rz) || 1;
    const lat = ((x - px) * rx + (z - pz) * rz) / rn;
    out.push({ s: path.s0 + i * path.step, lat, roadY: py + (ry / rn) * lat, d: bestD });
    best = -1; bestD = Infinity;
  };
  for (const n of cand) {
    if (n - prev > 8) flush();
    prev = n;
    const d = Math.hypot(path.pos[n * 3]! - x, path.pos[n * 3 + 2]! - z);
    if (d < bestD) { bestD = d; best = n; }
  }
  flush();
  void y;
  return out;
}

/** Footprint sample points of a box (world x, z). */
function footprint(b: Box): [number, number][] {
  const c = Math.cos(b.rotY), s = Math.sin(b.rotY);
  const nx = Math.max(2, Math.ceil((b.hx * 2) / 1.5)), nz = Math.max(2, Math.ceil((b.hz * 2) / 1.5));
  const out: [number, number][] = [];
  for (let i = 0; i <= nx; i++) {
    for (let j = 0; j <= nz; j++) {
      const lx = -b.hx + (2 * b.hx * i) / nx, lz = -b.hz + (2 * b.hz * j) / nz;
      out.push([b.c[0] + c * lx + s * lz, b.c[2] - s * lx + c * lz]);
    }
  }
  return out;
}

/**
 * Road clearance problems of a set of boxes: footprint points on the road (or within ROAD_MARGIN of its edge),
 * or an overhead box lower than OVERHEAD_MIN over the road. Empty when clear.
 */
export function roadClearance(path: TrackPath, boxes: Box[], half: (path: TrackPath, s: number) => number): string[] {
  const out: string[] = [];
  for (const b of boxes) {
    for (const [x, z] of footprint(b)) {
      for (const t of trackCoords(path, x, b.y0, z)) {
        if (t.s < path.s0 + 1 || t.s > path.end - 1) continue;
        // another level of the course far above or below (not the road this prop stands beside)
        if (b.y1 < t.roadY - 3 || b.y0 > t.roadY + 12) continue;
        const w = half(path, t.s);
        if (b.overhead) {
          if (Math.abs(t.lat) <= w + ROAD_MARGIN && b.y0 - t.roadY < OVERHEAD_MIN) out.push(`overhead ${(b.y0 - t.roadY).toFixed(1)} m over the road at s ${t.s.toFixed(0)}`);
        } else if (Math.abs(t.lat) < w + ROAD_MARGIN) {
          out.push(`footprint on the road at s ${t.s.toFixed(1)} lat ${t.lat.toFixed(2)} (edge ${w.toFixed(2)})`);
        }
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ the chase camera's sightlines

const lineCache = new WeakMap<TrackPath, Sightline[]>();
const lineGrid = new WeakMap<Sightline[], Map<string, number[]>>();

function frameArr(path: TrackPath, s: number): { p: Vec3; t: Vec3; r: Vec3; u: Vec3 } {
  let x = (s - path.s0) / path.step;
  x = Math.max(0, Math.min(path.n - 1.0001, x));
  const i = Math.floor(x), f = x - i;
  const g = (a: Float32Array): Vec3 => [a[i * 3]! + (a[i * 3 + 3]! - a[i * 3]!) * f, a[i * 3 + 1]! + (a[i * 3 + 4]! - a[i * 3 + 1]!) * f, a[i * 3 + 2]! + (a[i * 3 + 5]! - a[i * 3 + 2]!) * f];
  return { p: g(path.pos), t: g(path.tan), r: g(path.right), u: g(path.up) };
}
const add = (p: Vec3, v: Vec3, k: number): Vec3 => [p[0] + v[0] * k, p[1] + v[1] * k, p[2] + v[2] * k];

/** Camera-to-road sightlines along the whole course (cached per path). */
export function cameraSightlines(path: TrackPath, half: (path: TrackPath, s: number) => number): Sightline[] {
  const hit = lineCache.get(path);
  if (hit) return hit;
  const out: Sightline[] = [];
  const edge = path.data.laneWidth * 2.5; // outer edge of lanes 0 and 4
  const target = (s: number, lat: number): Vec3 => { const f = frameArr(path, s); return add(add(f.p, f.r, lat), f.u, 0.3); };
  for (let s = 0; s <= path.length + 20; s += 2) {
    const ci = Math.round((s - path.s0) / path.step);
    const tight = Math.min(1, Math.abs(path.curv[Math.min(path.n - 1, Math.max(0, ci))] ?? 0) * 12);
    const f = frameArr(path, s - 3.9 - 0.8);
    const hw = (half(path, s) - 0.6) * (1 - 0.1 * tight);
    for (const lc of [-hw, 0, hw]) {
      for (const hgt of [1.6, 1.6 + tight * 1.1 + 0.6]) {
        const cam = add(add(f.p, f.r, lc), f.u, hgt);
        for (let d = 6; d <= 42; d += 4) for (const lt of [-edge, 0, edge]) out.push({ a: cam, b: target(s + d, lt), s });
      }
    }
  }
  // the countdown view: 7 m further back and 4.5 m up, looking over the grid (rows at 3 and 7 m)
  for (const s of [3, 7]) {
    const f = frameArr(path, s - 3.9 - 7);
    for (const lc of [-3, 0, 3]) {
      const cam = add(add(f.p, f.r, lc), f.u, 6.1);
      for (let d = 0; d <= 40; d += 4) for (const lt of [-edge, 0, edge]) out.push({ a: cam, b: target(s + d, lt), s });
    }
  }
  lineCache.set(path, out);
  const grid = new Map<string, number[]>();
  out.forEach((l, i) => {
    const x0 = Math.floor(Math.min(l.a[0], l.b[0]) / CELL), x1 = Math.floor(Math.max(l.a[0], l.b[0]) / CELL);
    const z0 = Math.floor(Math.min(l.a[2], l.b[2]) / CELL), z1 = Math.floor(Math.max(l.a[2], l.b[2]) / CELL);
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const k = `${x},${z}`;
      let arr = grid.get(k);
      if (!arr) grid.set(k, (arr = []));
      arr.push(i);
    }
  });
  lineGrid.set(out, grid);
  return out;
}

/** Does segment a-b pass through box b (slab test in the box's yawed frame)? */
export function segmentHitsBox(a: Vec3, b: Vec3, box: Box): boolean {
  const c = Math.cos(box.rotY), s = Math.sin(box.rotY);
  const loc = (p: Vec3): Vec3 => {
    const dx = p[0] - box.c[0], dz = p[2] - box.c[2];
    return [c * dx - s * dz, p[1], s * dx + c * dz];
  };
  const p = loc(a), q = loc(b);
  let t0 = 0, t1 = 1;
  const lo: Vec3 = [-box.hx, box.y0, -box.hz], hi: Vec3 = [box.hx, box.y1, box.hz];
  for (let k = 0; k < 3; k++) {
    const d = q[k]! - p[k]!;
    if (Math.abs(d) < 1e-9) { if (p[k]! < lo[k]! || p[k]! > hi[k]!) return false; continue; }
    let ta = (lo[k]! - p[k]!) / d, tb = (hi[k]! - p[k]!) / d;
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }
  return true;
}

/** The first sightline (camera s) any of the boxes blocks, or null. */
export function blockedSightline(lines: Sightline[], boxes: Box[]): number | null {
  const grid = lineGrid.get(lines);
  for (const b of boxes) {
    const r = Math.hypot(b.hx, b.hz);
    const seen = new Set<number>();
    for (let x = Math.floor((b.c[0] - r) / CELL); x <= Math.floor((b.c[0] + r) / CELL); x++) {
      for (let z = Math.floor((b.c[2] - r) / CELL); z <= Math.floor((b.c[2] + r) / CELL); z++) {
        for (const i of grid?.get(`${x},${z}`) ?? []) {
          if (seen.has(i)) continue;
          seen.add(i);
          const l = lines[i]!;
          if (segmentHitsBox(l.a, l.b, b)) return l.s;
        }
      }
    }
  }
  return null;
}

// ------------------------------------------------------------------ the whole layout

/** Every rule the layout must keep, as a list of problems (empty = clear). */
export function layoutViolations(path: TrackPath, layout: GlacierLayout, half: (path: TrackPath, s: number) => number): string[] {
  const out: string[] = [];
  const lines = cameraSightlines(path, half);
  for (const kind of Object.keys(layout) as GlacierPropKind[]) {
    if (kind === 'orca' || kind === 'orcaPool') continue;
    layout[kind].forEach((p, i) => {
      const boxes = placementBoxes(kind, p);
      for (const v of roadClearance(path, boxes, half)) out.push(`${kind}[${i}]: ${v}`);
      const b = blockedSightline(lines, boxes);
      if (b !== null) out.push(`${kind}[${i}]: blocks the chase camera's view from s ${b}`);
    });
  }
  layout.orcaPool.forEach((p, i) => {
    for (const v of roadClearance(path, [{ c: p.pos, rotY: 0, hx: p.radius, hz: p.radius, y0: p.pos[1] - 1, y1: p.pos[1] + 0.2 }], half)) out.push(`orcaPool[${i}]: ${v}`);
  });
  for (const o of layout.orca as OrcaJump[]) {
    const m = orcaMinClear(path, o);
    if (!(m >= OVERHEAD_MIN)) out.push(`orca: arc only ${m.toFixed(2)} m over the road`);
  }
  // every boost pickup has a barrel group beside it (same stretch: within 14 m along the course)
  const barrels = layout.fishBarrels;
  for (const p of boostPickups(path)) {
    if (!barrels.some((b) => Math.abs(b.s - p.s) <= 14)) out.push(`boost pickup at s ${p.s} has no barrel group`);
  }
  return out;
}
