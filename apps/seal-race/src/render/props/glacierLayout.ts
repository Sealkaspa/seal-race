/**
 * Glacier Run: WHERE the landmark props go (layout data only; the components that draw the models import it).
 *
 * Usage
 *   const layout = glacierLayout(path);          // path = the race's TrackPath (buildTrackPath / trackPath('glacier-run'))
 *   for (const p of layout.crystals) { ...instance at p.pos, yaw p.rotY, uniform scale p.scale, model by p.variant }
 * The result is memoised per path and is fully deterministic (seeded; no Math.random, no time).
 *
 * Export shape
 *   interface Placement {
 *     pos: [x, y, z];   // world metres: the model's base centre (its origin: centred in x/z, on the ground in y)
 *     rotY: number;     // yaw about world +Y, radians: the model's front (+Z) faces (sin rotY, 0, cos rotY)
 *     scale: number;    // metres of the model's LARGEST bounding-box side (the slimmed GLBs are normalised to 1 unit
 *                       // there), so the world matrix is compose(pos, yaw(rotY), (scale, scale, scale))
 *     variant?: number; // crystals: 0 = glacier-crystal-a, 1 = glacier-crystal-b
 *     mirror?: boolean; // chevrons: true = flip the model's X (the arrows point to the road's LEFT); the plain model
 *                       // faced at the racers points to the road's right
 *     text?: string;    // signposts: the board text ("FINISH 1 km", "ICE TUNNEL →", ...)
 *     depthScale?: number; // waterfall: an extra scale on the model's Z only (set flat into the bank)
 *     onPost?: boolean; // puffins: perched on a fence post's top (pos is the post top, on the post's own tilt)
 *     s: number;        // track distance (m, sim metres) the placement belongs to, for streaming / LOD
 *     lat: number;      // lateral offset from the centre line there (m, + = right of travel)
 *   }
 *   glacierLayout(path): Record<GlacierPropKind, Placement[]> plus the typed extras:
 *     orca:     OrcaJump[]     (one): launch / land points in the water either side of the road, apex, trigger
 *     orcaPool: PoolPlacement[] open-water pools for a side that has no river (empty on Glacier Run: the fish S-curve
 *                              has the frozen river on both banks)
 *   Kinds: finishArch, straightArches, grandstands, crystals, sealStatues, signposts, chevrons, fishBarrels,
 *   lighthouse, orca, orcaPool, puffins (on fence-post tops along the course plus small groups on the finish banks),
 *   waterfall (big frozen falls set into the ice wall beside the middle straights; replaces the procedural one).
 *   MODEL_BOX[kind]: the model's bounding box as fractions of `scale` ([width x, height y, depth z]).
 *
 * Rules (tested in test/glacierLayout.test.ts with the checks in glacierLayoutCheck.ts)
 *   - nothing on the road surface or in the five lanes: every footprint stays beyond the road edge plus a margin,
 *     except the arches, whose pillars stand off the road and whose crown clears the road by at least 6 m;
 *   - nothing in the chase camera's near view: no prop box cuts a sightline from the camera path (every lateral
 *     the camera can take, with the bend and boost lift) to the road 6-42 m ahead, nor the countdown view;
 *   - render data only: no collision, no sim reads at run time, the pickups are where the sim puts them (the
 *     barrel groups are placed FROM the sim's fish, never the other way round).
 */
import { Vector3 } from 'three';
import { frameAt, makeFrame, spansOf, START_HALF_W } from '../trackPath';
import type { Frame, TrackPath } from '../trackPath';
import { BERM_OUT, sideTerrainAt } from '../terrain/glacier';
import { RULES, TICK_HZ } from '../../game/sim';
import type { SectionKind } from '../../game/sim';
import { blockedSightline, cameraSightlines, placementBoxes, roadClearance } from './glacierLayoutCheck';
import type { Sightline } from './glacierLayoutCheck';

export type Vec3 = [number, number, number];

export interface Placement {
  pos: Vec3;
  rotY: number;
  scale: number;
  variant?: number;
  mirror?: boolean;
  text?: string;
  depthScale?: number;
  onPost?: boolean;
  s: number;
  lat: number;
}

/** The orca's jump over the road: out of the river on one bank, over the road, into the river on the other. */
export interface OrcaJump extends Placement {
  /** Where it leaves the water (side A) and where it dives back in (side B), world metres, on the water surface. */
  launch: Vec3;
  land: Vec3;
  /** The arc's top, world metres (over the road's centre line). */
  apex: Vec3;
  /** Apex height above the road surface under it (m). */
  apexH: number;
  /** Track distance where the arc crosses the centre line. */
  crossS: number;
  /** Start the jump when the player reaches this distance (m): at top speed the orca is over the road when the player is `leadM` metres short of it. */
  triggerS: number;
  leadM: number;
  /** Duration of the jump, launch to splash-down (s). */
  flightS: number;
  /** Lowest clearance of the arc's centre over the road corridor (m, tested >= 6). */
  minClear: number;
}

/** A small open-water pool on a bank without a river (radius in metres; pos on the ground). */
export interface PoolPlacement extends Placement {
  radius: number;
}

export type GlacierPropKind =
  | 'finishArch' | 'straightArches' | 'grandstands' | 'crystals' | 'sealStatues' | 'signposts' | 'chevrons'
  | 'fishBarrels' | 'lighthouse' | 'orca' | 'orcaPool' | 'puffins' | 'waterfall';

export interface GlacierLayout extends Record<GlacierPropKind, Placement[]> {
  orca: OrcaJump[];
  orcaPool: PoolPlacement[];
}

/** Model bounding boxes as fractions of `scale` (measured from the slimmed GLBs): [x width, y height, z depth]. */
export const MODEL_BOX: Record<Exclude<GlacierPropKind, 'orcaPool'>, Vec3> = {
  finishArch: [1, 0.681, 0.238],
  straightArches: [1, 0.681, 0.238],
  grandstands: [1, 0.248, 0.468],
  crystals: [0.98, 1, 0.89],
  sealStatues: [0.854, 1, 0.759],
  signposts: [0.828, 0.979, 0.401],
  chevrons: [0.976, 0.486, 0.167],
  fishBarrels: [0.916, 0.992, 0.933],
  lighthouse: [0.649, 0.955, 0.631],
  orca: [1, 0.556, 0.506],
  puffins: [0.81, 1, 1],
  waterfall: [1, 0.853, 0.689],
};

/** The ice arch's opening (fractions of its width): clear half width between the pillars, and the crown's underside. */
export const ARCH_OPEN_HALF = 0.273;
export const ARCH_UNDERSIDE = 0.3;

/** Margin kept between any footprint and the road edge (m). */
export const ROAD_MARGIN = 0.3;
/** The snow-bank curb fills the berm band (EdgeKit: BERM_OUT x 1.1 wide); ground props stand beyond it. */
export const CURB_OUT = BERM_OUT * 1.1;

// ------------------------------------------------------------------ helpers

/** Road half width at s from this path's own data (not the module globals of the race being drawn). */
export function roadHalf(path: TrackPath, s: number): number {
  const hw = path.data.roadHalfWidth;
  if (s <= 12) return START_HALF_W;
  if (s >= 34) return hw;
  const t = (s - 12) / 22;
  return START_HALF_W + (hw - START_HALF_W) * t * t * (3 - 2 * t);
}

function laneLat(path: TrackPath, lane: number): number {
  return (lane - path.laneC) * path.data.laneWidth;
}

/** Deterministic PRNG (mulberry32) seeded from a string. */
function rng(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const F: Frame = makeFrame();
const V = new Vector3();

/** World point on the (banked) track plane at (s, lat), `h` metres along the frame's up. */
function at(path: TrackPath, s: number, lat: number, h = 0): Vec3 {
  frameAt(path, s, F);
  V.copy(F.p).addScaledVector(F.r, lat).addScaledVector(F.u, h);
  return [V.x, V.y, V.z];
}

/** Yaw that turns the model's +Z toward the horizontal direction (dx, dz). */
function yawOf(dx: number, dz: number): number {
  return Math.atan2(dx, dz);
}

/** Facing the oncoming racers (-t), turned `toward` (0..1) toward the road from side `side`. */
function faceOncoming(path: TrackPath, s: number, side: number, toward = 0.35): number {
  frameAt(path, s, F);
  return yawOf(-F.t.x - side * F.r.x * toward, -F.t.z - side * F.r.z * toward);
}

/** Facing the road from side `side`, turned `back` toward the oncoming racers. */
function faceRoad(path: TrackPath, s: number, side: number, back = 0.25): number {
  frameAt(path, s, F);
  return yawOf(-side * F.r.x - F.t.x * back, -side * F.r.z - F.t.z * back);
}

interface Bank { type: string; shoulder: number }
function bank(path: TrackPath, s: number, side: -1 | 1): Bank {
  const t = sideTerrainAt(path, s, side);
  return { type: t?.type ?? 'ledge', shoulder: t?.shoulder ?? 2 };
}
/** The flat ground band on a side at s: [inner, outer] |lat| (m), beyond the curb, up to the shoulder's end. */
function band(path: TrackPath, s: number, side: -1 | 1): [number, number] {
  const w = roadHalf(path, s);
  const b = bank(path, s, side);
  return [w + CURB_OUT + 0.15, w + BERM_OUT + b.shoulder];
}

function kindAt(path: TrackPath, s: number): SectionKind | undefined {
  return path.spans.find((sp) => s >= sp.from && s < sp.to)?.kind;
}

function place(path: TrackPath, s: number, lat: number, rotY: number, scale: number, extra: Partial<Placement> = {}, h = 0): Placement {
  return { pos: at(path, s, lat, h), rotY, scale, s, lat, ...extra };
}

/** Horizontal half extent of a placement's box toward the road (a yawed box seen across the track at s). */
function lateralHalf(path: TrackPath, kind: keyof typeof MODEL_BOX, p: Placement): number {
  const [bw, , bd0] = MODEL_BOX[kind];
  const bd = bd0 * (p.depthScale ?? 1);
  frameAt(path, p.s, F);
  const rx = F.r.x, rz = F.r.z;
  const n = Math.hypot(rx, rz) || 1;
  const c = Math.cos(p.rotY), sn = Math.sin(p.rotY);
  // model X axis in world = (cos, 0, -sin); model Z axis = (sin, 0, cos)
  const ax = Math.abs((c * rx - sn * rz) / n), az = Math.abs((sn * rx + c * rz) / n);
  return (bw * p.scale * ax + bd * p.scale * az) / 2;
}

// ------------------------------------------------------------------ the layout

interface Ctx {
  path: TrackPath;
  lines: Sightline[];
  /** Accepted ground placements so far (for spacing): s, lat, radius. */
  taken: { s: number; lat: number; r: number }[];
}

/** True when a ground placement fits: off the road, clear of the camera's near view and of earlier placements. */
function fits(ctx: Ctx, kind: keyof typeof MODEL_BOX, p: Placement, gap: number | null = 0.4): boolean {
  const { path } = ctx;
  const lh = lateralHalf(path, kind, p);
  if (Math.abs(p.lat) - lh < roadHalf(path, p.s) + ROAD_MARGIN) return false;
  const r = (Math.hypot(MODEL_BOX[kind][0], MODEL_BOX[kind][2]) * p.scale) / 2;
  for (const t of gap === null ? [] : ctx.taken) {
    if (Math.sign(t.lat) !== Math.sign(p.lat)) continue;
    if (Math.hypot(t.s - p.s, t.lat - p.lat) < t.r + r + (gap ?? 0)) return false;
  }
  if (roadClearance(path, placementBoxes(kind, p), roadHalf).length) return false;
  if (blockedSightline(ctx.lines, placementBoxes(kind, p))) return false;
  return true;
}
function take(ctx: Ctx, kind: keyof typeof MODEL_BOX, p: Placement): Placement {
  const w = MODEL_BOX[kind][0] * p.scale, d = MODEL_BOX[kind][2] * (p.depthScale ?? 1) * p.scale;
  if ((kind === 'waterfall' || kind === 'grandstands') && w > 2 * d) {
    // long along the road (front to the road): a row of circles, so props can still stand in front of it
    const n = Math.ceil(w / d);
    for (let i = 0; i < n; i++) ctx.taken.push({ s: p.s - w / 2 + (w * (i + 0.5)) / n, lat: p.lat, r: Math.hypot(w / n, d) / 2 });
    return p;
  }
  ctx.taken.push({ s: p.s, lat: p.lat, r: Math.hypot(w, d) / 2 });
  return p;
}

const cache = new WeakMap<TrackPath, GlacierLayout>();

/** Every landmark placement for Glacier Run on `path` (memoised per path). */
export function glacierLayout(path: TrackPath): GlacierLayout {
  const hit = cache.get(path);
  if (hit) return hit;
  const ctx: Ctx = { path, lines: cameraSightlines(path, roadHalf), taken: [] };
  const L = path.length;
  const out = {} as GlacierLayout;

  // ---- arches (first: everything else keeps clear of their pillars)
  out.finishArch = [finishArch(ctx)];
  out.straightArches = straightArches(ctx);
  for (const a of [...out.finishArch, ...out.straightArches]) {
    const half = a.scale / 2, inner = a.scale * ARCH_OPEN_HALF;
    const depth = a.scale * MODEL_BOX.finishArch[2];
    for (const side of [-1, 1]) for (const ds of [-depth / 2, 0, depth / 2]) ctx.taken.push({ s: a.s + ds, lat: side * (inner + half) / 2, r: (half - inner) / 2 + 0.6 });
  }
  // ---- the frozen waterfalls (big: before everything that could crowd the wall)
  out.waterfall = waterfalls(ctx);
  // ---- statues (the start, a pair at the finish arch), then the finish grandstands
  out.sealStatues = sealStatues(ctx);
  out.grandstands = grandstands(ctx);
  // ---- signs: chevrons in the bends, then the signposts
  out.chevrons = chevrons(ctx);
  out.signposts = signposts(ctx);
  // ---- barrels beside every boost pickup (from the sim's fish)
  out.fishBarrels = fishBarrels(ctx);
  // ---- crystals on the empty straights
  out.crystals = crystals(ctx);
  // ---- puffins on the fence posts and in small groups by the finish
  out.puffins = puffins(ctx);
  // ---- far landmarks
  out.lighthouse = [lighthouse(ctx)];
  const orca = orcaJump(ctx);
  out.orca = [orca.jump];
  out.orcaPool = orca.pools;
  void L;
  cache.set(path, out);
  return out;
}

// ---- arches

const FINISH_CLEAR = 15;
const STRAIGHT_CLEAR = 14;

function archAt(path: TrackPath, s: number, clear: number): Placement {
  const W = clear / (2 * ARCH_OPEN_HALF);
  frameAt(path, s, F);
  // front (+Z) toward the oncoming racers
  return place(path, s, 0, yawOf(-F.t.x, -F.t.z), W);
}

function finishArch(ctx: Ctx): Placement {
  const { path } = ctx;
  const W = FINISH_CLEAR / (2 * ARCH_OPEN_HALF);
  // the front face stands ON the finish line: the glowing line shows in the opening, the racers cross it as they enter
  return archAt(path, path.length + (W * MODEL_BOX.finishArch[2]) / 2, FINISH_CLEAR);
}

/**
 * One arch over each long straight after the hairpin. Not where the procedural arches stand now (55 % along): on
 * both straights that is inside the mega ramp's air (a boosted mega jump peaks ~5 m over the road and the camera
 * rides up with it), so the arches move to where no seal is airborne.
 */
function straightArches(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const out: Placement[] = [];
  const obs = spansOf(path, 'obstacles')[0];
  if (obs) out.push(archAt(path, obs.from + 105, STRAIGHT_CLEAR)); // past the mega ramp's landing (56 m + air), before the river bend
  const st = spansOf(path, 'straight')[0];
  if (st) out.push(archAt(path, st.from + 79, FINISH_CLEAR)); // between the first dash panel and the mega ramp's run-up
  return out;
}

// ---- statues

const STATUE_H = 3.6;
/** The start's statue is bigger: a monument the grid faces. */
const START_STATUE_H = 4.6;

function sealStatues(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const L = path.length;
  const out: Placement[] = [];
  // the start: a big one on the right bank just ahead of the grid, on the start's wide shoulder, turned toward the
  // pods; the countdown camera behind the grid and the end of the start flyover look straight past it
  const s0 = 25;
  const lat0 = roadHalf(path, s0) + CURB_OUT + 2.6;
  out.push(take(ctx, 'sealStatues', place(path, s0, lat0, faceRoad(path, s0, 1, 0.85), START_STATUE_H)));
  // the finish: a pair just in front of the arch's pillars, either side of the road, facing the arriving seals
  const s1 = L - 3.2;
  for (const side of [-1, 1] as const) {
    const lat = side * (roadHalf(path, s1) + CURB_OUT + 1.9);
    out.push(take(ctx, 'sealStatues', place(path, s1, lat, faceRoad(path, s1, side, 1.0), STATUE_H)));
  }
  return out;
}

// ---- grandstands

const STAND_W = 20;

function grandstands(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const L = path.length;
  const out: Placement[] = [];
  const depth = STAND_W * MODEL_BOX.grandstands[2];
  // the main pair on the flat run-in to the line (the last 25 m are flat), a second pair up the final drop
  for (const off of [-17, -48]) {
    const s = L + off;
    for (const side of [-1, 1] as const) {
      const [inner, outer] = band(path, s, side);
      const lat = side * Math.min(inner + 1.4 + depth / 2, outer - depth / 2);
      const p = place(path, s, lat, faceRoad(path, s, side, 0), STAND_W);
      // a level stand on the slope: rest it on the lower end of its footprint (the upper end sits in the snow)
      const ya = at(path, s - STAND_W / 2, lat)[1], yb = at(path, s + STAND_W / 2, lat)[1];
      p.pos[1] = Math.min(ya, yb, p.pos[1]);
      if (fits(ctx, 'grandstands', p)) out.push(take(ctx, 'grandstands', p));
    }
  }
  return out;
}

// ---- chevrons

const CHEVRON_W = 2;

/** Rows of arrow signs on the OUTSIDE of every bend of 30 degrees or more, centred on the bend's tightest part. */
function chevrons(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const out: Placement[] = [];
  for (const sp of path.spans) {
    if (Math.abs(sp.turnDeg) < 30) continue;
    const turn = Math.sign(sp.turnDeg) as -1 | 1;
    const outer = -turn as -1 | 1;
    const hairpin = Math.abs(sp.turnDeg) >= 120;
    // the tightest part of the bend
    let apex = (sp.from + sp.to) / 2, best = 0;
    for (let s = sp.from; s < sp.to; s += 1) {
      const i = Math.round((s - path.s0) / path.step);
      const c = Math.abs(path.curv[i] ?? 0);
      if (c > best) { best = c; apex = s; }
    }
    const n = hairpin ? 5 : Math.abs(sp.turnDeg) >= 45 ? 4 : 3;
    const step = hairpin ? Math.min(14, (sp.to - sp.from - 24) / (n - 1)) : 11;
    const first = Math.max(sp.from + 6, Math.min(sp.to - 6 - step * (n - 1), apex - (step * (n - 1)) / 2));
    for (let i = 0; i < n; i++) {
      const s = first + i * step;
      const [inner, outerEdge] = band(path, s, outer);
      const scale = Math.min(CHEVRON_W, Math.max(1.4, outerEdge - inner + 0.4));
      const lat = outer * Math.max(inner + 0.2 + (scale * 0.976) / 2 * 0.95, Math.min(outerEdge - 0.2, inner + 1.1));
      const p = place(path, s, lat, faceOncoming(path, s, outer, 0.3), scale, { mirror: turn < 0 }, 0.05);
      // keep the row even if a sign leans past the shoulder's end; never on the road or in the camera's view
      if (fits(ctx, 'chevrons', p, 0)) out.push(take(ctx, 'chevrons', p));
    }
  }
  return out;
}

// ---- signposts

const SIGN_H = 2.3;

function signposts(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const L = path.length;
  const want: { s: number; text: string; prefer?: -1 | 1 }[] = [];
  const first = (k: SectionKind) => spansOf(path, k)[0];
  const hp = first('hairpin');
  if (hp) want.push({ s: hp.from - 45, text: 'HAIRPIN' });
  const fish = first('fish');
  if (fish) want.push({ s: fish.from - 6, text: 'FISH RIVER' });
  const tun = first('tunnel');
  if (tun) want.push({ s: tun.from - 26, text: 'ICE TUNNEL →' });
  const sb = first('sbends');
  if (sb) want.push({ s: sb.from - 14, text: 'S-BENDS' });
  for (const d of [1000, 750, 500, 250]) if (L - d > 60) want.push({ s: L - d, text: d >= 1000 ? `FINISH ${d / 1000} km` : `FINISH ${d} m` });
  const out: Placement[] = [];
  for (const w of want.sort((a, b) => a.s - b.s)) {
    let done = false;
    // the right bank first (the side a reader expects), else the left; a little later if something is in the way
    for (const ds of [0, 4, -4, 8, -8]) {
      for (const side of [w.prefer ?? 1, -(w.prefer ?? 1)] as (-1 | 1)[]) {
        const s = w.s + ds;
        const [inner, outer] = band(path, s, side);
        if (outer - inner < 1.0) continue;
        const lat = side * Math.min(inner + 0.9, (inner + outer) / 2 + 0.3);
        const p = place(path, s, lat, faceOncoming(path, s, side, 0.45), SIGN_H, { text: w.text });
        if (fits(ctx, 'signposts', p)) { out.push(take(ctx, 'signposts', p)); done = true; break; }
      }
      if (done) break;
    }
  }
  return out;
}

// ---- fish barrels

const BARREL = 0.9;
/** Pickups closer than this (m along the track) share one barrel group. */
const GROUP_SPAN = 16;

export interface BoostPickup { s: number; lat: number; kind: 'fish' | 'teal-fish' | 'catchup' }

/** The boost pickups (gold and teal fish, the catch-up gold fish) exactly where the sim puts them, in s order. */
export function boostPickups(path: TrackPath): BoostPickup[] {
  const track = path.source?.track;
  if (!track) return [];
  const out: BoostPickup[] = [];
  for (const it of track.items) {
    if (it.kind !== 'fish' && it.kind !== 'teal-fish') continue;
    const lat = it.lanes.reduce((a, l) => a + laneLat(path, l), 0) / Math.max(1, it.lanes.length);
    out.push({ s: it.s / 1000, lat, kind: it.kind });
  }
  for (const p of track.catchupFish ?? []) if (!(p.route ?? 0)) out.push({ s: p.s / 1000, lat: laneLat(path, p.lane), kind: 'catchup' });
  return out.sort((a, b) => a.s - b.s);
}

function fishBarrels(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const groups: BoostPickup[][] = [];
  for (const p of boostPickups(path)) {
    const g = groups[groups.length - 1];
    if (g && p.s - g[0]!.s <= GROUP_SPAN) g.push(p);
    else groups.push([p]);
  }
  const out: Placement[] = [];
  groups.forEach((g, gi) => {
    const R = rng(`glacier-run/barrels/${gi}`);
    const sMid = (g[0]!.s + g[g.length - 1]!.s) / 2;
    const latMean = g.reduce((a, p) => a + p.lat, 0) / g.length;
    const n = 2 + (R() < 0.5 ? 1 : 0);
    const tunnel = kindAt(path, sMid) === 'tunnel';
    // the bank on the pickups' side first; on the centre line the roomier bank
    const near: -1 | 1 = Math.abs(latMean) > 0.5 ? (Math.sign(latMean) as -1 | 1) : bank(path, sMid, 1).shoulder >= bank(path, sMid, -1).shoulder ? 1 : -1;
    const tries: { ds: number; side: -1 | 1 }[] = [];
    for (const ds of [0, 3, -3, 6, -6, 9]) for (const side of [near, -near as -1 | 1]) tries.push({ ds, side });
    for (const t of tries) {
      const s0 = sMid + t.ds;
      const scale = tunnel ? 0.7 : BARREL;
      let latIn: number, latOut: number;
      if (tunnel) {
        // inside the ice tube there is no shoulder: the barrels stand against the tube wall, just off the road edge
        latIn = roadHalf(path, s0) + ROAD_MARGIN + 0.05 + scale * 0.47;
        latOut = latIn + 0.1;
      } else {
        const [inner, outer] = band(path, s0, t.side);
        if (outer - inner < scale * 1.1) continue;
        latIn = inner + scale * 0.5;
        latOut = Math.min(outer - scale * 0.5, latIn + 0.9);
      }
      const group: Placement[] = [];
      let ok = true;
      for (let i = 0; i < n && ok; i++) {
        const s = s0 + (i - (n - 1) / 2) * scale * 1.15 + (R() - 0.5) * 0.3;
        const lat = t.side * (latIn + R() * (latOut - latIn) * (i === 1 ? 1 : 0.4));
        const p = place(path, s, lat, R() * Math.PI * 2, scale * (0.92 + R() * 0.16));
        if (!fits(ctx, 'fishBarrels', p, i ? -10 : 0.3)) ok = false; // barrels of one group may touch each other
        else group.push(p);
      }
      if (!ok) continue;
      for (const p of group) out.push(take(ctx, 'fishBarrels', p));
      break;
    }
  });
  return out;
}

// ---- crystals

const CRYSTAL_SIZES = [1, 2.5, 5] as const;

/** Clumps of crystals on the shoulders and banks of the empty straights (seeded per track). */
function crystals(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const out: Placement[] = [];
  // [section, metres into it, side]: away from the banners, pines and the frozen waterfall already on those banks
  const sites: [SectionKind, number, -1 | 1][] = [
    ['downhill', 30, -1], ['downhill', 72, -1], ['downhill', 118, 1],
    ['obstacles', 40, 1], ['obstacles', 66, -1], ['obstacles', 88, 1],
    ['straight', 20, 1], ['straight', 48, -1], ['straight', 120, 1], ['straight', 168, -1], ['straight', 205, 1], ['straight', 240, -1],
  ];
  sites.forEach(([kind, at0, side], ci) => {
    const sp = spansOf(path, kind)[0];
    if (!sp) return;
    const R = rng(`glacier-run/crystals/${ci}`);
    const sC = sp.from + at0 + (R() - 0.5) * 6;
    // one big crystal at the back of most clumps, two or three mid ones, two to four small ones in front
    const plan: number[] = [];
    if (R() < 0.75) plan.push(2);
    for (let i = 0, k = 1 + Math.floor(R() * 2.2); i < k; i++) plan.push(1);
    for (let i = 0, k = 2 + Math.floor(R() * 2.5); i < k; i++) plan.push(0);
    const wide = kind === 'straight';
    for (const size of plan) {
      for (let attempt = 0; attempt < 6; attempt++) {
        const scale = CRYSTAL_SIZES[size]! * (0.85 + R() * 0.3);
        const s = sC + (R() - 0.5) * (size === 2 ? 4 : 9);
        const [inner, outer] = band(path, s, side);
        const half = (scale * 0.98) / 2;
        // straights: behind the pines (lat 9.5-14.5); elsewhere: big ones grow out of the wall / over the lip
        let lat: number;
        if (wide) lat = Math.max(inner + half, Math.min(outer - half * 0.4, 15.2 + half * (size === 2 ? 0.6 : 0.4) + R() * 2.2));
        else if (size === 2) lat = outer + half * 0.25;
        else lat = Math.max(inner + half, Math.min(outer - half * 0.3, inner + half + R() * (outer - inner)));
        const p = place(path, s, side * lat, R() * Math.PI * 2, scale, { variant: R() < 0.5 ? 0 : 1 }, -0.08 * scale);
        if (fits(ctx, 'crystals', p, 0.1)) { out.push(take(ctx, 'crystals', p)); break; }
      }
    }
  });
  return out;
}

// ---- frozen waterfalls

const FALLS_W = 20;
/** The falls' depth squashed flat against the wall (the model is 0.69 of its width deep). */
const FALLS_DEPTH = 0.4;

/**
 * Big frozen waterfalls set into the ice wall beside the middle straights, front to the road: on the obstacle
 * straight's left wall (where the procedural one stands, 30 % along) and on the bonus line's left wall, its
 * outside, where the camera looks across at it through the bend.
 */
function waterfalls(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const out: Placement[] = [];
  const spots: [SectionKind, number][] = [['obstacles', 0.3], ['bonus', 0.1]];
  for (const [kind, frac] of spots) {
    const sp = spansOf(path, kind)[0];
    if (!sp) continue;
    for (const ds of [0, 6, -6, 12]) {
      const s = sp.from + (sp.to - sp.from) * frac + ds;
      const side: -1 | 1 = bank(path, s, -1).type === 'icewall' ? -1 : 1;
      const [, outer] = band(path, s, side);
      const depth = FALLS_W * MODEL_BOX.waterfall[2] * FALLS_DEPTH;
      // its front face 0.2 m in front of the wall's foot, the rest in the wall
      const lat = side * (outer - 0.2 + depth / 2);
      const p = place(path, s, lat, faceRoad(path, s, side, 0), FALLS_W, { depthScale: FALLS_DEPTH }, -0.3);
      if (fits(ctx, 'waterfall', p)) { out.push(take(ctx, 'waterfall', p)); break; }
    }
  }
  return out;
}

// ---- puffins

/** Fence-post top above its foot (m per unit of the rule's scale: the post model is 1 unit tall). */
const POST_TOP = 0.998;

/**
 * Puffins perched on the fence posts the track data's rules put along the berms (Track.tsx buildRuleProps: the
 * same s list, side and offset), every 2-4 posts, seeded; and a few groups of 2-4 on the banks near the finish.
 */
function puffins(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const out: Placement[] = [];
  const rules = (path.data.props ?? []).filter((r) => r.model === 'fence-post');
  rules.forEach((rule, ri) => {
    for (const sp of rule.section === 'line' ? [{ from: path.length, to: path.end, turnDeg: 0 }] : spansOf(path, rule.section as SectionKind)) {
      const len = sp.to - sp.from;
      const rel = (x: number) => (x >= 0 ? sp.from + x : sp.to + x);
      const list: number[] = [];
      if (rule.at) list.push(...rule.at.map(rel));
      else if (rule.every) {
        const a = rule.from !== undefined ? rel(rule.from) : sp.from + rule.every / 2;
        const b = rule.to !== undefined ? rel(rule.to) : sp.from + len;
        for (let s = a; s <= b; s += rule.every) list.push(s);
      }
      const turn = Math.sign(sp.turnDeg) || 1;
      const sides: (-1 | 1)[] = rule.side === 'left' ? [-1] : rule.side === 'right' ? [1] : rule.side === 'inside' ? [turn as -1 | 1] : rule.side === 'outside' ? [-turn as -1 | 1] : [-1, 1];
      for (const sgn of sides) {
        const R = rng(`glacier-run/puffins/${ri}/${sp.from}/${sgn}`);
        let i = Math.floor(R() * 3);
        while (i < list.length) {
          const s = list[i]!;
          const lat = sgn * (roadHalf(path, s) + rule.offset);
          const top = (rule.scale ?? 1) * POST_TOP;
          // facing the road mostly, some turned along it; 0.35-0.45 m tall
          const yaw = faceRoad(path, s, sgn, 0) + (R() - 0.5) * 2.2;
          const p = place(path, s, lat, yaw, 0.35 + R() * 0.1, { onPost: true }, top);
          if (fits(ctx, 'puffins', p, null)) out.push(p);
          i += 2 + Math.floor(R() * 3);
        }
      }
    }
  });
  // small groups on the banks near the finish (beside the stands and the arch, never in front of them)
  const L = path.length;
  const groups: [number, -1 | 1][] = [[-62, 1], [-36, -1], [-30, 1], [12, -1]];
  groups.forEach(([off, side], gi) => {
    const R = rng(`glacier-run/puffin-groups/${gi}`);
    const n = 2 + Math.floor(R() * 3);
    const s0 = L + off;
    const [inner] = band(path, s0, side);
    for (let k = 0; k < n; k++) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const s = s0 + (R() - 0.5) * 2.4;
        const lat = side * (inner + 0.4 + R() * 1.4);
        const p = place(path, s, lat, faceRoad(path, s, side, 0.3) + (R() - 0.5) * 1.6, 0.35 + R() * 0.1);
        if (fits(ctx, 'puffins', p, 0.05)) { out.push(take(ctx, 'puffins', p)); break; }
      }
    }
  });
  return out;
}

// ---- lighthouse

const LIGHTHOUSE_H = 36;

/**
 * On a rocky headland out over the valley ahead of the bonus line, where its right bank is a low ledge with the
 * open valley beyond (everywhere else tall ice walls flank the road and hide anything beside it), standing as high
 * as the road so the camera sees it against the sky. It used to stand on the valley floor ~47 m below the road,
 * under the ledge and below the camera's view, so it never showed. Candidates 150-300 m down the road's heading
 * from every 10 m of the bonus line, 90-170 m toward the open side (the road bends away from it), at least 70 m from any part of the course, are
 * scored by how many chase-camera positions (every 5 m of the bonus line) see it within 18 degrees of straight
 * ahead and 100-330 m away; the best one wins. Its base stands 4 m over the road of the camera that first sees it,
 * on a stack of rock down to the valley floor (the models side draws the stack: pos.y above path.data.floorY).
 */
function lighthouse(ctx: Ctx): Placement {
  const { path } = ctx;
  const first = (k: SectionKind) => spansOf(path, k)[0];
  const bonus = first('bonus') ?? path.spans[path.spans.length - 1]!;
  const open: -1 | 1 = bank(path, bonus.from + 10, 1).type === 'ledge' ? 1 : -1;
  const cams: { x: number; z: number; tx: number; tz: number; y: number }[] = [];
  for (let s = bonus.from; s < bonus.to; s += 5) {
    frameAt(path, s, F);
    const n = Math.hypot(F.t.x, F.t.z) || 1;
    cams.push({ x: F.p.x, z: F.p.z, tx: F.t.x / n, tz: F.t.z / n, y: F.p.y });
  }
  const cosMax = Math.cos((18 * Math.PI) / 180);
  let best: { pos: Vec3; score: number; y: number; s: number; face: [number, number] } | null = null;
  for (let s = bonus.from; s <= bonus.to; s += 10) {
    frameAt(path, s, F);
    const n = Math.hypot(F.t.x, F.t.z) || 1, tx = F.t.x / n, tz = F.t.z / n;
    const rn = Math.hypot(F.r.x, F.r.z) || 1, rx = (open * F.r.x) / rn, rz = (open * F.r.z) / rn;
    for (const d of [150, 200, 250, 300]) {
      for (const off of [90, 130, 170]) {
        const x = F.p.x + tx * d + rx * off, z = F.p.z + tz * d + rz * off;
        let near = Infinity;
        for (let i = 0; i < path.n; i += 4) near = Math.min(near, Math.hypot(path.pos[i * 3]! - x, path.pos[i * 3 + 2]! - z));
        if (near < 70) continue;
        let score = 0, y = Infinity;
        for (const c of cams) {
          const vx = x - c.x, vz = z - c.z;
          const dist = Math.hypot(vx, vz);
          if (dist > 330 || dist < 100) continue;
          if ((vx * c.tx + vz * c.tz) / dist < cosMax) continue;
          score++;
          if (y === Infinity) y = c.y;
        }
        if (score && (!best || score > best.score)) best = { pos: [x, 0, z], score, y, s, face: [-tx, -tz] };
      }
    }
  }
  if (best) {
    best.pos[1] = best.y + 4;
    return { pos: best.pos, rotY: yawOf(best.face[0], best.face[1]), scale: LIGHTHOUSE_H, s: best.s, lat: 0 };
  }
  const sb = (bonus.from + bonus.to) / 2;
  const pos = at(path, sb, open * (roadHalf(path, sb) + 120));
  return { pos: [pos[0], pos[1] + 4, pos[2]], rotY: 0, scale: LIGHTHOUSE_H, s: sb, lat: open * (roadHalf(path, sb) + 120) };
}

// ---- orca

const ORCA_LEN = 9.5;
/** The arc's top over the road (m), and how far ahead of the player it crosses (m). */
const ORCA_APEX = 8;
const ORCA_LEAD = 58;
const ORCA_FLIGHT = 2.6;

/** Water lateral (m) on a river bank at s: the middle of the frozen river's near half. */
function riverLat(path: TrackPath, s: number, side: -1 | 1): number | null {
  const b = bank(path, s, side);
  if (b.type !== 'river') return null;
  // terrain/glacier.ts river profile: bed from e+1.4 to e+26 (e = berm + shoulder), 1.7 m down; water ~1.25 m down
  return roadHalf(path, s) + BERM_OUT + b.shoulder + 9;
}

/** Point on the orca's arc at u (0 = launch, 1 = land): a parabola through launch, apex, land. */
export function orcaArcAt(o: OrcaJump, u: number): Vec3 {
  const a = o.launch, b = o.land;
  const x = a[0] + (b[0] - a[0]) * u, z = a[2] + (b[2] - a[2]) * u;
  const base = a[1] + (b[1] - a[1]) * u;
  const k = o.apex[1] - (a[1] + b[1]) / 2;
  return [x, base + 4 * u * (1 - u) * k, z];
}

function orcaJump(ctx: Ctx): { jump: OrcaJump; pools: PoolPlacement[] } {
  const { path } = ctx;
  const fish = spansOf(path, 'fish');
  const first = fish[0]!, last = fish[fish.length - 1]!;
  // in the second half of the S-curve: the river is on both banks, and from 60 m back the road ahead is in view
  const crossS = Math.min(last.to - 22, Math.max(first.from + ORCA_LEAD, last.from + 13));
  frameAt(path, crossS, F);
  const pools: PoolPlacement[] = [];
  const end = (side: -1 | 1): Vec3 => {
    const lat = riverLat(path, crossS, side);
    if (lat !== null) return at(path, crossS, side * lat, -1.25);
    // no river on this bank: an open-water pool for the orca (the models side draws its surface)
    const [, outer] = band(path, crossS, side);
    const plat = side * (outer + 4);
    const pos = at(path, crossS, plat, -0.2);
    pools.push({ pos, rotY: 0, scale: 1, s: crossS, lat: plat, radius: 5 });
    return pos;
  };
  // leaves the water on the left bank, lands on the right (seen from the road: it crosses from left to right)
  const launch = end(-1), land = end(1);
  const road = at(path, crossS, 0);
  const apex: Vec3 = [(launch[0] + land[0]) / 2, road[1] + ORCA_APEX, (launch[2] + land[2]) / 2];
  const v = (RULES.MAX_V * TICK_HZ) / 1000; // top speed, m/s
  const jump: OrcaJump = {
    pos: launch, rotY: yawOf(land[0] - launch[0], land[2] - launch[2]), scale: ORCA_LEN, s: crossS, lat: 0,
    launch, land, apex, apexH: ORCA_APEX, crossS, leadM: ORCA_LEAD, flightS: ORCA_FLIGHT,
    triggerS: crossS - ORCA_LEAD - (v * ORCA_FLIGHT) / 2, minClear: 0,
  };
  jump.minClear = orcaMinClear(path, jump);
  return { jump, pools };
}

/** Lowest height of the arc's centre over the road corridor (road plus curbs, m). */
export function orcaMinClear(path: TrackPath, o: OrcaJump): number {
  let min = Infinity;
  const f = makeFrame();
  frameAt(path, o.crossS, f);
  const corridor = roadHalf(path, o.crossS) + CURB_OUT;
  for (let i = 0; i <= 400; i++) {
    const p = orcaArcAt(o, i / 400);
    const dx = p[0] - f.p.x, dz = p[2] - f.p.z;
    const lat = (dx * f.r.x + dz * f.r.z) / Math.hypot(f.r.x, f.r.z);
    if (Math.abs(lat) > corridor) continue;
    const roadY = f.p.y + f.r.y * lat;
    min = Math.min(min, p[1] - roadY);
  }
  return min;
}
