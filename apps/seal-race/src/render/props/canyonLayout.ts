/**
 * Ice Canyon: WHERE the landmark props go (layout data only; props/CanyonLandmarks.tsx draws the models).
 * The canyon counterpart of glacierLayout.ts, with the same placement convention and the same clearance rules.
 *
 * Usage
 *   const layout = canyonLayout(path);            // path = the race's TrackPath (buildTrackPath(iceCanyon, data))
 *   for (const p of layout.bridges) { ...instance at p.pos, yaw p.rotY, uniform scale p.scale }
 * Memoised per path and fully deterministic (seeded; no Math.random, no time).
 *
 * Placement (as glacierLayout.ts): pos = the model's base centre in world metres, rotY = yaw about world +Y (the
 * model's +Z faces (sin rotY, 0, cos rotY)), scale = metres of the model's largest side (the slimmed GLBs are 1 unit
 * there), depthScale = an extra scale on the model's Z only. Penguins: scale is the plain matrix scale of the code
 * penguin (about 0.88 m tall at 1).
 *
 * Kinds
 *   finishArch      the ice crystal arch (canyon-crystal-arch) over the finish line, its front face on it
 *   straightArches  the same arch over the final straight (clear of the mega ramp's air)
 *   bridges         the snowy rope bridge high over the road, wall to wall across the gorge: one down the
 *                   slope from the grid (in the countdown view), one at the gateway to the zigzags
 *   penguins        cheering penguins standing on the bridges' decks
 *   shipwreck       the frozen shipwreck locked in the lake ice beside the road (one, 23 m long)
 *   sealStatues     the Glacier seal statue: one at the start, a pair past the finish arch
 *   signposts       Glacier signposts: ZIGZAGS, DIVE HOLE, WATERFALL SHORTCUT, FINISH 1 km / 500 m / 250 m
 *   chevrons        Glacier arrow signs on the outside of the lake bend (the spiral has its own chevron rule)
 *   fishBarrels     Glacier fish barrels, one or two beside every group of main-route boost pickups
 *   crystals        Glacier crystal clusters, a few sparse clumps where the canyon opens up
 *   puffins         Glacier puffins on some of the fence posts (sparse)
 *   narwhal         the narwhal leaping out of an ice hole in the lake beside the road, once per race (NarwhalLeap)
 *   iceHoles        the narwhal's two ice holes in the lake ice
 *   platforms       the ice platform as spectator perches: on the lake ice and as ledges in the gorge walls
 *   perchPenguins   penguins standing on the platforms
 *
 * Rules (test/canyonLayout.test.ts, checks in canyonLayoutCheck.ts)
 *   - nothing on the road or in the lanes: every ground footprint stays beyond the road edge plus a margin; the
 *     arches, the bridges' decks and their penguins only overhead, at least 6 m over the road;
 *   - nothing cuts the chase camera's view of the road ahead (main course, the zigzags and the spiral included) nor
 *     of the waterfall shortcut, and nothing stands on the shortcut or in its pool;
 *   - render data only: no collision, no sim reads at run time, the pickups are where the sim puts them.
 */
import { Vector3 } from 'three';
import { frameAt, makeFrame, routeS, spansOf } from '../trackPath';
import type { Frame, TrackPath } from '../trackPath';
import { BERM_OUT, sideTerrainAt } from '../terrain/glacier';
import { terrainAt } from '../terrain/canyon';
import { RULES, TICK_HZ } from '../../game/sim';
import type { SectionKind } from '../../game/sim';
import { CURB_OUT, MODEL_BOX as GLACIER_BOX, ROAD_MARGIN, roadHalf } from './glacierLayout';
import type { Placement, Vec3 } from './glacierLayout';
import { blockedCanyon, canyonBoxes, canyonSightlines, nearBranch } from './canyonLayoutCheck';
import { roadClearance } from './glacierLayoutCheck';
import type { CanyonSightlines } from './canyonLayoutCheck';

export type { Placement, Vec3 };
export { roadHalf };

export type CanyonPropKind =
  | 'finishArch' | 'straightArches' | 'bridges' | 'penguins' | 'shipwreck' | 'sealStatues' | 'signposts' | 'chevrons'
  | 'fishBarrels' | 'crystals' | 'puffins' | 'platforms' | 'perchPenguins' | 'iceHoles';

/** The narwhal's leap beside the road (one): out of an ice hole in the lake, along the road, into a second hole. */
export interface NarwhalLeap extends Placement {
  /** Where it leaves the water and where it dives back in (world metres, on the lake ice). */
  launch: Vec3;
  land: Vec3;
  /** The arc's top (world metres) and its height over the lake ice (m). */
  apex: Vec3;
  apexH: number;
  /** The lake ice's height under the arc (m, world). */
  water: number;
  /** Track distance of the apex; the tease starts at `teaseS`, the leap at `triggerS` (the player's distance, m). */
  crossS: number;
  teaseS: number;
  triggerS: number;
  /** At top speed the apex comes when the player is `leadM` metres short of it. */
  leadM: number;
  /** Duration of the leap, launch to splash-down (s). */
  flightS: number;
}

export type CanyonLayout = Record<CanyonPropKind, Placement[]> & { narwhal: NarwhalLeap[] };

/** Model bounding boxes as fractions of `scale` (measured from the slimmed GLBs): [x width, y height, z depth]. */
export const MODEL_BOX: Record<CanyonPropKind, Vec3> = {
  finishArch: [1, 0.477, 0.47],
  straightArches: [1, 0.477, 0.47],
  bridges: [1, 0.406, 0.29],
  penguins: [0.56, 0.88, 0.46],
  shipwreck: [1, 0.759, 0.549],
  sealStatues: GLACIER_BOX.sealStatues,
  signposts: GLACIER_BOX.signposts,
  chevrons: GLACIER_BOX.chevrons,
  fishBarrels: GLACIER_BOX.fishBarrels,
  crystals: GLACIER_BOX.crystals,
  puffins: GLACIER_BOX.puffins,
  // the ice platform: a snowy slab (top at PLATFORM_TOP) with icicles hanging to its base
  platforms: [0.86, 1, 0.88],
  perchPenguins: [0.56, 0.88, 0.46],
  // the narwhal's ice holes: flat discs on the lake ice (scale = diameter)
  iceHoles: [1, 0.05, 1],
};
/** The narwhal model (tusk to tail along x, nose and tusk at -X, back +Y), metres per unit and its box fractions. */
export const NARWHAL_LEN = 5.6;
export const NARWHAL_BOX: Vec3 = [1, 0.335, 0.43];
/** The ice platform's slab top (model units). */
export const PLATFORM_TOP = 0.94;

/**
 * The crystal arch (model units, measured on canyon-crystal-arch.glb): its opening is at least ARCH_OPEN_HALF either
 * side of the centre from the ground up to ARCH_OVERHANG (higher up the rock and the icicles reach over the road),
 * and its crown's front face at ARCH_FACE_Z, flat round the keystone at ARCH_LOGO_Y (the logo's spot).
 */
export const ARCH_OPEN_HALF = 0.167;
export const ARCH_OVERHANG = 0.185;
export const ARCH_LOGO_Y = 0.367;
export const ARCH_FACE_Z = 0.125;
/** The arch's depth squashed (the model is nearly half as deep as wide: a tunnel at 34 m). */
export const ARCH_DEPTH = 0.45;
/**
 * The rope bridge (model units): the towers stand beyond |x| BRIDGE_TOWER_X, the icicles under the deck hang down to
 * BRIDGE_UNDER, and the deck's top along x (centre to the towers) for the penguins.
 */
export const BRIDGE_TOWER_X = 0.355;
export const BRIDGE_UNDER = 0.09;
export const BRIDGE_DECK: [number, number][] = [[0, 0.139], [0.08, 0.142], [0.16, 0.154], [0.24, 0.162], [0.32, 0.176], [0.36, 0.184]];
/** Deck top (model units) at model x. */
export function bridgeDeckY(x: number): number {
  const a = Math.abs(x);
  for (let i = 1; i < BRIDGE_DECK.length; i++) {
    const [x1, y1] = BRIDGE_DECK[i]!, [x0, y0] = BRIDGE_DECK[i - 1]!;
    if (a <= x1) return y0 + ((y1 - y0) * (a - x0)) / (x1 - x0);
  }
  return BRIDGE_DECK[BRIDGE_DECK.length - 1]![1];
}

// ------------------------------------------------------------------ helpers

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

function at(path: TrackPath, s: number, lat: number, h = 0): Vec3 {
  frameAt(path, s, F);
  V.copy(F.p).addScaledVector(F.r, lat).addScaledVector(F.u, h);
  return [V.x, V.y, V.z];
}
/** World point beside the road at (s, lat), `h` metres straight up from the road plane there (not along a banked up). */
function atLevel(path: TrackPath, s: number, lat: number, h: number): Vec3 {
  frameAt(path, s, F);
  V.copy(F.p).addScaledVector(F.r, lat);
  return [V.x, V.y + h, V.z];
}
const yawOf = (dx: number, dz: number): number => Math.atan2(dx, dz);
function faceOncoming(path: TrackPath, s: number, side: number, toward = 0.35): number {
  frameAt(path, s, F);
  return yawOf(-F.t.x - side * F.r.x * toward, -F.t.z - side * F.r.z * toward);
}
function faceRoad(path: TrackPath, s: number, side: number, back = 0.25): number {
  frameAt(path, s, F);
  return yawOf(-side * F.r.x - F.t.x * back, -side * F.r.z - F.t.z * back);
}
function place(path: TrackPath, s: number, lat: number, rotY: number, scale: number, extra: Partial<Placement> = {}, h = 0): Placement {
  return { pos: at(path, s, lat, h), rotY, scale, s, lat, ...extra };
}

/** The canyon terrain type on a side at s (the data's zones first, as terrain/canyon.ts draws it). */
export function terrainType(path: TrackPath, s: number, side: -1 | 1): string {
  return terrainAt(path, s, side)?.t?.type ?? sideTerrainAt(path, s, side)?.type ?? 'wall';
}
function shoulder(path: TrackPath, s: number, side: -1 | 1): number {
  return terrainAt(path, s, side)?.t?.shoulder ?? sideTerrainAt(path, s, side)?.shoulder ?? 2;
}
/** The flat snow band on a side at s: [inner, outer] |lat| (m), beyond the curb, to the shoulder's end (the wall's foot). */
export function band(path: TrackPath, s: number, side: -1 | 1): [number, number] {
  const w = roadHalf(path, s);
  return [w + CURB_OUT + 0.15, w + BERM_OUT + shoulder(path, s, side)];
}
/** The frozen lake's ice on a side at s (lake terrain only): [inner, outer] |lat| and its height on the road frame. */
function lakeIce(path: TrackPath, s: number, side: -1 | 1): { inner: number; outer: number; h: number } | null {
  if (terrainType(path, s, side) !== 'lake') return null;
  const w = roadHalf(path, s);
  const e = BERM_OUT + shoulder(path, s, side);
  return { inner: w + e + 0.6, outer: w + e + 26, h: -0.55 };
}

/** Horizontal half extent of a placement's box across the road at its s. */
function lateralHalf(path: TrackPath, kind: CanyonPropKind, p: Placement): number {
  const [bw, , bd0] = MODEL_BOX[kind];
  const bd = bd0 * (p.depthScale ?? 1);
  frameAt(path, p.s, F);
  const n = Math.hypot(F.r.x, F.r.z) || 1;
  const c = Math.cos(p.rotY), sn = Math.sin(p.rotY);
  const ax = Math.abs((c * F.r.x - sn * F.r.z) / n), az = Math.abs((sn * F.r.x + c * F.r.z) / n);
  return (bw * p.scale * ax + bd * p.scale * az) / 2;
}

// ------------------------------------------------------------------ the layout

interface Ctx {
  path: TrackPath;
  lines: CanyonSightlines;
  taken: { s: number; lat: number; r: number }[];
}

/** True when a placement fits: off the road (overhead parts high enough), clear of the camera's views, the shortcut and earlier placements. */
function fits(ctx: Ctx, kind: CanyonPropKind, p: Placement, gap: number | null = 0.4): boolean {
  const { path } = ctx;
  const overhead = kind === 'finishArch' || kind === 'straightArches' || kind === 'bridges' || kind === 'penguins';
  if (!overhead && Math.abs(p.lat) - lateralHalf(path, kind, p) < roadHalf(path, p.s) + ROAD_MARGIN) return false;
  const r = (Math.hypot(MODEL_BOX[kind][0], MODEL_BOX[kind][2]) * p.scale) / 2;
  for (const t of gap === null ? [] : ctx.taken) {
    if (Math.sign(t.lat) !== Math.sign(p.lat)) continue;
    if (Math.hypot(t.s - p.s, t.lat - p.lat) < t.r + r + (gap ?? 0)) return false;
  }
  const boxes = canyonBoxes(kind, p);
  if (roadClearance(path, boxes, roadHalf).length) return false;
  if (blockedCanyon(ctx.lines, boxes) !== null) return false;
  if (nearBranch(path, boxes)) return false;
  return true;
}
function take(ctx: Ctx, kind: CanyonPropKind, p: Placement): Placement {
  const w = MODEL_BOX[kind][0] * p.scale, d = MODEL_BOX[kind][2] * (p.depthScale ?? 1) * p.scale;
  ctx.taken.push({ s: p.s, lat: p.lat, r: Math.hypot(w, d) / 2 });
  return p;
}

const cache = new WeakMap<TrackPath, CanyonLayout>();

/** Every landmark placement for Ice Canyon on `path` (memoised per path). */
export function canyonLayout(path: TrackPath): CanyonLayout {
  const hit = cache.get(path);
  if (hit) return hit;
  const ctx: Ctx = { path, lines: canyonSightlines(path), taken: [] };
  const out = {} as CanyonLayout;
  // the finish stands (Track.tsx FinishArea: `finishStands`, 25 m wide, centred 1.9 m past the curb band): keep clear
  for (const off of (path.data as { finishStands?: number[] }).finishStands ?? []) {
    for (const side of [-1, 1]) for (let k = -12; k <= 12; k += 4) ctx.taken.push({ s: path.length + off + k, lat: side * (roadHalf(path, path.length) + BERM_OUT + 1.9), r: 3.4 });
  }
  // ---- the big pieces first
  out.finishArch = [finishArch(ctx)];
  out.straightArches = straightArches(ctx);
  for (const a of [...out.finishArch, ...out.straightArches]) {
    const half = a.scale / 2, inner = a.scale * ARCH_OPEN_HALF, depth = a.scale * MODEL_BOX.finishArch[2] * ARCH_DEPTH;
    for (const side of [-1, 1]) for (const ds of [-depth / 2, 0, depth / 2]) ctx.taken.push({ s: a.s + ds, lat: side * (inner + half) / 2, r: (half - inner) / 2 + 0.6 });
  }
  out.bridges = bridges(ctx);
  out.penguins = out.bridges.flatMap((b, i) => bridgePenguins(path, b, i));
  out.shipwreck = shipwreck(ctx);
  // the narwhal's leap and its ice holes, then the ice platforms (one beside the holes) and their penguins
  out.narwhal = narwhal(ctx);
  out.iceHoles = out.narwhal.flatMap((n) => [n.launch, n.land].map((q, i) => ({ pos: q, rotY: 0, scale: HOLE_D, s: n.crossS + (i ? -1 : 1) * NARWHAL_RUN / 2, lat: n.lat })));
  out.platforms = platforms(ctx, out.narwhal[0]);
  out.perchPenguins = out.platforms.flatMap((p, i) => perchPenguins(p, i));
  // ---- statues, signs, barrels, crystals, puffins
  out.sealStatues = sealStatues(ctx);
  out.signposts = signposts(ctx);
  out.chevrons = chevrons(ctx);
  out.fishBarrels = fishBarrels(ctx);
  out.crystals = crystals(ctx);
  out.puffins = puffins(ctx);
  cache.set(path, out);
  return out;
}

// ---- arches

/** Arch width (m): its opening clears the 10.2 m road plus margins up to 6.5 m (6.2 m at the uphill face on the final straight). */
export const ARCH_W = 35;

function archAt(path: TrackPath, s: number, W: number): Placement {
  frameAt(path, s, F);
  // front (+Z) toward the oncoming racers; level (world up), on the road's centre
  return { pos: atLevel(path, s, 0, -0.1), rotY: yawOf(-F.t.x, -F.t.z), scale: W, s, lat: 0, depthScale: ARCH_DEPTH };
}

function finishArch(ctx: Ctx): Placement {
  const { path } = ctx;
  // the front face on the finish line (the checkered strip shows in the opening)
  return archAt(path, path.length + (ARCH_W * MODEL_BOX.finishArch[2] * ARCH_DEPTH) / 2, ARCH_W);
}

/** One more over the final straight, after its first dash panel and before the mega ramp's run-up (no seal airborne). */
function straightArches(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const st = spansOf(path, 'straight')[0];
  if (!st) return [];
  for (const ds of [52, 48, 56, 44, 60]) {
    const p = archAt(path, st.from + ds, ARCH_W);
    if (fits(ctx, 'straightArches', p, null)) return [take(ctx, 'straightArches', p)];
  }
  return [];
}

// ---- bridges

/** Bridge span (m): the gorge is about 17 m wall to wall at deck height; the towers sit in the walls. */
const GORGE_W = 26;

/**
 * A bridge across the road at s, its towers set into the walls (or the spiral's pillar), the deck `deck` m over
 * the road at the centre (raised in steps until no chase-camera sightline touches it).
 */
function bridgeAt(ctx: Ctx, s: number, W: number, lat: number, deck: number): Placement | null {
  const { path } = ctx;
  frameAt(path, s, F);
  for (let d = deck; d <= deck + 6; d += 0.5) {
    const h = d - bridgeDeckY(0) * W;
    const p: Placement = { pos: atLevel(path, s, lat, h), rotY: yawOf(-F.t.x, -F.t.z), scale: W, s, lat };
    if (fits(ctx, 'bridges', p, null)) return p;
  }
  return null;
}

function bridges(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const out: Placement[] = [];
  const canyon = spansOf(path, 'canyon');
  // [stretch, metres from its start (negative: from its end)]: the first gorge, seen down the slope from the grid
  // (the countdown view looks straight at it), and the gateway to the zigzags at the end of the last gorge. Not in
  // the spiral itself: there the chase camera looks down at the outer wall and the downhill sightlines keep a deck
  // above 8.8 m, out of view.
  const sites: [typeof canyon[number] | undefined, number[]][] = [
    [canyon[0], [32, 28, 36, 24, 40]],
    [canyon[canyon.length - 1], [-24, -20, -28, -16, -32]],
  ];
  for (const [sp, offs] of sites) {
    if (!sp) continue;
    for (const ds of offs) {
      const p = bridgeAt(ctx, ds >= 0 ? sp.from + ds : sp.to + ds, GORGE_W, 0, 7.2);
      if (p) { out.push(take(ctx, 'bridges', p)); break; }
    }
  }
  return out;
}

/** Penguins along a bridge's deck (both edges, a few gaps), facing the oncoming racers below, 1.3-1.6 m tall. */
function bridgePenguins(path: TrackPath, b: Placement, bi: number): Placement[] {
  const R = rng(`ice-canyon/bridge-penguins/${bi}`);
  const out: Placement[] = [];
  const c = Math.cos(b.rotY), sn = Math.sin(b.rotY);
  for (let x = -0.3; x <= 0.3; x += 0.055) {
    if (R() < 0.3) continue;
    const zLocal = R() < 0.65 ? 0.05 : -0.04;
    const lx = (x + (R() - 0.5) * 0.02) * b.scale, lz = zLocal * b.scale;
    const pos: Vec3 = [b.pos[0] + c * lx + sn * lz, b.pos[1] + bridgeDeckY(x) * b.scale, b.pos[2] - sn * lx + c * lz];
    out.push({ pos, rotY: b.rotY + (R() - 0.5) * 0.7, scale: 1.45 + R() * 0.35, s: b.s, lat: b.lat + lx });
  }
  void path;
  return out;
}

// ---- the shipwreck

const SHIP_L = 23;

/**
 * Locked in the frozen lake on the outside of the lake bend (the left bank), its stern in an iceberg and its bow
 * toward the road; sunk 1.6 m into the ice. Seen broadside from the chase camera through the bend.
 */
function shipwreck(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const lake = spansOf(path, 'lake')[0];
  if (!lake) return [];
  const side: -1 | 1 = lake.turnDeg >= 0 ? -1 : 1; // the outside of the bend
  for (const frac of [0.55, 0.5, 0.6, 0.45, 0.65]) {
    const s = lake.from + (lake.to - lake.from) * frac;
    const ice = lakeIce(path, s, side);
    if (!ice) continue;
    frameAt(path, s, F);
    // bow (+X) toward the road, turned 20 degrees toward the oncoming racers: the camera sees its broadside, the
    // portholes and the torn sail, through the bend
    const a = 1.22;
    const dx = -F.t.x * Math.cos(a) - side * F.r.x * Math.sin(a), dz = -F.t.z * Math.cos(a) - side * F.r.z * Math.sin(a);
    const rotY = Math.atan2(-dz, dx);
    for (let lat = ice.inner + 3; lat < ice.outer - 6; lat += 1) {
      const p = place(path, s, side * lat, rotY, SHIP_L, {}, ice.h - 0.07 * SHIP_L);
      if (Math.abs(p.lat) - lateralHalf(path, 'shipwreck', p) < ice.inner) continue;
      if (fits(ctx, 'shipwreck', p)) return [take(ctx, 'shipwreck', p)];
    }
  }
  return [];
}

// ---- the narwhal

/** Run of the leap along the road (m), its apex over the lake ice (m), flight time (s), lead (m). */
export const NARWHAL_RUN = 15;
const NARWHAL_APEX = 4.6;
const NARWHAL_FLIGHT = 2.3;
const NARWHAL_LEAD = 26;
const HOLE_D = 3.6;

/** Point on the narwhal's arc at u (0 = launch, 1 = land): its middle, a parabola from 2.2 m under the ice to the apex. */
export function narwhalArcAt(n: NarwhalLeap, u: number): Vec3 {
  const a = n.launch, b = n.land;
  const depth = 2.2;
  return [a[0] + (b[0] - a[0]) * u, n.water - depth + (n.apexH + depth) * 4 * u * (1 - u), a[2] + (b[2] - a[2]) * u];
}

/** The narwhal's body as boxes along its arc (for the clearance checks), only the parts above the ice. */
export function narwhalBoxes(n: NarwhalLeap): { c: Vec3; rotY: number; hx: number; hz: number; y0: number; y1: number }[] {
  const out = [];
  const rotY = Math.atan2(n.land[0] - n.launch[0], n.land[2] - n.launch[2]) - Math.PI / 2;
  for (let i = 0; i <= 12; i++) {
    const p = narwhalArcAt(n, i / 12);
    const half = (NARWHAL_BOX[1] * NARWHAL_LEN) / 2 + 0.6; // the body's half height, and the pitch as it arcs
    if (p[1] + half < n.water) continue;
    out.push({ c: [p[0], 0, p[2]] as Vec3, rotY, hx: (NARWHAL_LEN / 2) * 1.05, hz: (NARWHAL_BOX[2] * NARWHAL_LEN) / 2, y0: Math.max(n.water - 0.2, p[1] - half), y1: p[1] + half });
  }
  for (const b of out) b.c[1] = b.y0;
  return out;
}

/**
 * Out of an ice hole in the frozen lake on the inside of the lake bend (the bank across from the wreck), a little
 * past the second dive hole: a leap along the road back toward the oncoming player, beside the road and ahead of
 * them, into a second hole.
 * Never over the road: the whole arc stays beyond the shoulder.
 */
function narwhal(ctx: Ctx): NarwhalLeap[] {
  const { path } = ctx;
  const lake = spansOf(path, 'lake')[0];
  if (!lake) return [];
  const side: -1 | 1 = lake.turnDeg >= 0 ? 1 : -1;
  const v = (RULES.MAX_V * TICK_HZ) / 1000;
  for (const ds of [62, 56, 68, 50, 76]) {
    const s0 = lake.from + ds, s1 = s0 + NARWHAL_RUN;
    const ice = lakeIce(path, s0, side);
    if (!ice) continue;
    for (const off of [3.6, 4.2, 5, 6]) {
      const lat = side * (ice.inner + off);
      // it leaps back toward the oncoming racers: out of the far hole, into the near one (the camera sees its face and tusk)
      const launch = at(path, s1, lat, ice.h), land = at(path, s0, lat, ice.h);
      const water = (launch[1] + land[1]) / 2;
      const sm = (s0 + s1) / 2;
      const mid = at(path, sm, lat, ice.h);
      const n: NarwhalLeap = {
        pos: launch, rotY: yawOf(land[0] - launch[0], land[2] - launch[2]), scale: NARWHAL_LEN, s: sm, lat,
        launch, land, apex: [mid[0], water + NARWHAL_APEX, mid[2]], apexH: NARWHAL_APEX, water,
        crossS: sm, triggerS: sm - NARWHAL_LEAD - (v * NARWHAL_FLIGHT) / 2, teaseS: 0, leadM: NARWHAL_LEAD, flightS: NARWHAL_FLIGHT,
      };
      n.teaseS = n.triggerS - 1.4 * v;
      const boxes = narwhalBoxes(n);
      const holes = [launch, land].map((q) => ({ c: q, rotY: 0, hx: HOLE_D / 2, hz: HOLE_D / 2, y0: q[1] - 0.1, y1: q[1] + 0.05 }));
      if (roadClearance(path, [...boxes, ...holes], roadHalf).length) continue;
      if (blockedCanyon(ctx.lines, boxes) !== null || nearBranch(path, boxes)) continue;
      for (let k = 0; k <= 4; k++) ctx.taken.push({ s: s0 + (NARWHAL_RUN * k) / 4, lat, r: 3.2 });
      return [n];
    }
  }
  return [];
}

// ---- ice platforms

/** Platform width (m) and its slab top over the lake ice (m) / over the road for a gorge ledge (m). */
const PLATFORM_W = 4.2;
const LAKE_TOP = 1.1;
const LEDGE_TOP = 4.6;

/**
 * Spectator perches from the ice platform (a snowy slab with icicles under it): on the frozen lake (beside
 * the narwhal's holes, by the lake shore where walruses could go, and in the fish lakes), and as ledges set into
 * the gorge walls above the shoulder. Their icicles sink into the lake ice or hang over the shoulder.
 */
function platforms(ctx: Ctx, leap: NarwhalLeap | undefined): Placement[] {
  const { path } = ctx;
  const out: Placement[] = [];
  const k = PLATFORM_W / MODEL_BOX.platforms[0];
  const lakeAt = (s: number, side: -1 | 1, off: number, seed: number) => {
    for (const ds of [0, 4, -4, 8, -8]) {
      const ice = lakeIce(path, s + ds, side);
      if (!ice) continue;
      const lat = side * (ice.inner + off);
      const p = place(path, s + ds, lat, faceRoad(path, s + ds, side, 0.4) + (seed - 0.5) * 0.6, k, {}, ice.h + LAKE_TOP - PLATFORM_TOP * k);
      if (fits(ctx, 'platforms', p, 0.6)) { out.push(take(ctx, 'platforms', p)); return; }
    }
  };
  // beside the narwhal's launch hole, a little back from it (the penguins there watch it break out)
  if (leap) lakeAt(leap.crossS + NARWHAL_RUN / 2 + 4, (Math.sign(leap.lat) || 1) as -1 | 1, 7.5, 0.3);
  const lake = spansOf(path, 'lake')[0];
  if (lake) lakeAt(lake.from + (lake.to - lake.from) * 0.86, -1, 2.4, 0.7);
  const fish = spansOf(path, 'fish');
  if (fish[1]) lakeAt(fish[1].from + 40, 1, 2.6, 0.5);
  // gorge ledges: half into the wall, the slab LEDGE_TOP over the road
  const canyon = spansOf(path, 'canyon');
  const ledges: [typeof canyon[number] | undefined, number, -1 | 1][] = [[canyon[0], 22, 1], [canyon[1], 30, -1]];
  for (const [sp, ds, side] of ledges) {
    if (!sp) continue;
    for (const dd of [0, 5, -5, 10]) {
      const s = sp.from + ds + dd;
      const [, outer] = band(path, s, side);
      const lat = side * (outer + (PLATFORM_W * 0.88) / 2 - 0.4);
      frameAt(path, s, F);
      const p: Placement = { pos: atLevel(path, s, lat, LEDGE_TOP - PLATFORM_TOP * k), rotY: faceRoad(path, s, side, 0), scale: k, s, lat };
      if (fits(ctx, 'platforms', p, 0.6)) { out.push(take(ctx, 'platforms', p)); break; }
    }
  }
  return out;
}

/** Two to four penguins on a platform's slab, facing the road. */
function perchPenguins(p: Placement, pi: number): Placement[] {
  const R = rng(`ice-canyon/perch-penguins/${pi}`);
  const out: Placement[] = [];
  const n = 2 + Math.floor(R() * 3);
  const c = Math.cos(p.rotY), sn = Math.sin(p.rotY);
  for (let i = 0; i < n; i++) {
    const lx = ((i + 0.5) / n - 0.5) * 0.6 * p.scale + (R() - 0.5) * 0.2, lz = (0.12 + (R() - 0.5) * 0.15) * p.scale;
    const pos: Vec3 = [p.pos[0] + c * lx + sn * lz, p.pos[1] + PLATFORM_TOP * p.scale - 0.05, p.pos[2] - sn * lx + c * lz];
    out.push({ pos, rotY: p.rotY + (R() - 0.5) * 0.8, scale: 1.25 + R() * 0.3, s: p.s, lat: p.lat });
  }
  return out;
}

// ---- statues

const STATUE_H = 3.6;
const START_STATUE_H = 4.6;

function sealStatues(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const out: Placement[] = [];
  // the start: on the wide right shoulder (the wall side) just ahead of the grid, turned toward the pods
  const s0 = 25;
  for (const lat0 of [roadHalf(path, s0) + CURB_OUT + 2.6, roadHalf(path, s0) + CURB_OUT + 4]) {
    const p = place(path, s0, lat0, faceRoad(path, s0, 1, 0.85), START_STATUE_H);
    if (fits(ctx, 'sealStatues', p)) { out.push(take(ctx, 'sealStatues', p)); break; }
  }
  // the finish: a pair past the arch, either side of the run-out, facing the arriving seals (seen through the arch)
  const a = path.length + ARCH_W * MODEL_BOX.finishArch[2] * ARCH_DEPTH + 4;
  for (const side of [-1, 1] as const) {
    for (const ds of [0, 3, 6]) {
      const s = a + ds;
      const lat = side * (roadHalf(path, s) + CURB_OUT + 2.2);
      const p = place(path, s, lat, faceRoad(path, s, side, 1.0), STATUE_H);
      if (fits(ctx, 'sealStatues', p)) { out.push(take(ctx, 'sealStatues', p)); break; }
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
  const zig = spansOf(path, 'zigzag')[0];
  if (zig) want.push({ s: zig.from - 22, text: 'ZIGZAGS', prefer: 1 });
  const dive = path.branches.filter((b) => b.kind === 'dive').sort((a, b) => a.fromS - b.fromS)[0];
  if (dive) want.push({ s: dive.fromS - 24, text: 'DIVE HOLE', prefer: -1 });
  const falls = path.branches.find((b) => b.kind === 'waterfall');
  // on the shortcut's side, before the split
  if (falls) want.push({ s: falls.fromS - 26, text: 'WATERFALL SHORTCUT', prefer: (Math.sign(falls.latC) || 1) as -1 | 1 });
  for (const d of [1000, 500, 250]) if (L - d > 60) want.push({ s: L - d, text: d >= 1000 ? `FINISH ${d / 1000} km` : `FINISH ${d} m` });
  const out: Placement[] = [];
  for (const w of want.sort((a, b) => a.s - b.s)) {
    let done = false;
    for (const ds of [0, 4, -4, 8, -8, 12, -12]) {
      for (const side of [w.prefer ?? 1, -(w.prefer ?? 1)] as (-1 | 1)[]) {
        const s = w.s + ds;
        const ice = lakeIce(path, s, side);
        const type = terrainType(path, s, side);
        if (type === 'pit' || type === 'low' || type === 'pool' || type === 'chasm') continue;
        const [inner, outer] = band(path, s, side);
        const lat = ice ? side * (ice.inner + 0.6) : side * Math.min(inner + 0.9, Math.max(inner + 0.6, (inner + outer) / 2 + 0.3));
        const p = place(path, s, lat, faceOncoming(path, s, side, 0.45), SIGN_H, { text: w.text }, ice ? ice.h : 0);
        if (fits(ctx, 'signposts', p)) { out.push(take(ctx, 'signposts', p)); done = true; break; }
      }
      if (done) break;
    }
  }
  return out;
}

// ---- chevrons

const CHEVRON_W = 2;

/** Arrow signs on the outside of the bends of 30 degrees or more, but not in the spiral (its own chevron rule) or round the waterfall pool. */
function chevrons(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const out: Placement[] = [];
  for (const sp of path.spans) {
    if (Math.abs(sp.turnDeg) < 30 || sp.kind === 'zigzag' || sp.kind === 'waterfall') continue;
    const turn = Math.sign(sp.turnDeg) as -1 | 1;
    const outer = -turn as -1 | 1;
    let apex = (sp.from + sp.to) / 2, best = 0;
    for (let s = sp.from; s < sp.to; s += 1) {
      const c = Math.abs(path.curv[Math.round((s - path.s0) / path.step)] ?? 0);
      if (c > best) { best = c; apex = s; }
    }
    const n = 4, step = 12;
    const first = Math.max(sp.from + 6, Math.min(sp.to - 6 - step * (n - 1), apex - (step * (n - 1)) / 2));
    for (let i = 0; i < n; i++) {
      const s = first + i * step;
      const ice = lakeIce(path, s, outer);
      const [inner] = band(path, s, outer);
      const lat = outer * (ice ? ice.inner + 0.5 : inner + 0.2 + (CHEVRON_W * 0.976) / 2 * 0.95);
      const p = place(path, s, lat, faceOncoming(path, s, outer, 0.3), CHEVRON_W, { mirror: turn < 0 }, (ice ? ice.h : 0) + 0.05);
      if (fits(ctx, 'chevrons', p, 0)) out.push(take(ctx, 'chevrons', p));
    }
  }
  return out;
}

// ---- fish barrels

const BARREL = 0.9;
const GROUP_SPAN = 20;

export interface BoostPickup { s: number; lat: number; kind: 'fish' | 'teal-fish' | 'catchup' }

/** The main-route boost pickups (gold and teal fish, the catch-up fish) exactly where the sim puts them, in s order. */
export function mainBoostPickups(path: TrackPath): BoostPickup[] {
  const track = path.source?.track;
  if (!track) return [];
  const laneLat = (l: number) => (l - path.laneC) * path.data.laneWidth;
  const out: BoostPickup[] = [];
  for (const it of track.items) {
    if ((it.kind !== 'fish' && it.kind !== 'teal-fish') || (it.route ?? 0) > 0) continue;
    out.push({ s: it.s / 1000, lat: it.lanes.reduce((a, l) => a + laneLat(l), 0) / Math.max(1, it.lanes.length), kind: it.kind });
  }
  for (const p of track.catchupFish ?? []) if (!(p.route ?? 0)) out.push({ s: p.s / 1000, lat: laneLat(p.lane), kind: 'catchup' });
  return out.sort((a, b) => a.s - b.s);
}

/** Pickups grouped by stretch (a new group starts GROUP_SPAN m after the first of the last one). */
export function pickupGroups(path: TrackPath): BoostPickup[][] {
  const groups: BoostPickup[][] = [];
  for (const p of mainBoostPickups(path)) {
    const g = groups[groups.length - 1];
    if (g && p.s - g[0]!.s <= GROUP_SPAN) g.push(p);
    else groups.push([p]);
  }
  return groups;
}

/** One or two barrels beside each group of pickups, on the pickups' side when there is ground there. */
function fishBarrels(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const out: Placement[] = [];
  pickupGroups(path).forEach((g, gi) => {
    const R = rng(`ice-canyon/barrels/${gi}`);
    const sMid = (g[0]!.s + g[g.length - 1]!.s) / 2;
    const latMean = g.reduce((a, p) => a + p.lat, 0) / g.length;
    const n = R() < 0.45 ? 2 : 1;
    const near: -1 | 1 = Math.abs(latMean) > 0.5 ? (Math.sign(latMean) as -1 | 1) : R() < 0.5 ? 1 : -1;
    for (const ds of [0, 3, -3, 6, -6, 9, -9]) {
      let done = false;
      for (const side of [near, -near as -1 | 1]) {
        const s0 = sMid + ds;
        const type = terrainType(path, s0, side);
        if (type === 'pit' || type === 'low' || type === 'pool' || type === 'chasm') continue;
        const ice = lakeIce(path, s0, side);
        const [inner, outer] = band(path, s0, side);
        if (!ice && outer - inner < BARREL * 0.9) continue;
        const latIn = ice ? ice.inner + 0.2 : inner + BARREL * 0.5;
        const group: Placement[] = [];
        let ok = true;
        for (let i = 0; i < n && ok; i++) {
          const s = s0 + (i - (n - 1) / 2) * BARREL * 1.15 + (R() - 0.5) * 0.3;
          const lat = side * (latIn + R() * (ice ? 0.8 : Math.max(0, Math.min(0.5, outer - inner - BARREL))));
          const p = place(path, s, lat, R() * Math.PI * 2, BARREL * (0.92 + R() * 0.16), {}, ice ? ice.h : 0);
          if (!fits(ctx, 'fishBarrels', p, i ? -10 : 0.3)) ok = false;
          else group.push(p);
        }
        if (!ok) continue;
        for (const p of group) out.push(take(ctx, 'fishBarrels', p));
        done = true;
        break;
      }
      if (done) break;
    }
  });
  return out;
}

// ---- crystals

const CRYSTAL_SIZES = [1, 2.5, 5] as const;

/** A few sparse clumps where the canyon opens up: the lake shores by the wreck, the pillar hall, the final straight. */
function crystals(ctx: Ctx): Placement[] {
  const { path } = ctx;
  const out: Placement[] = [];
  const sites: [SectionKind, number, -1 | 1][] = [
    ['lake', 0.75, -1], ['lake', 0.3, 1], ['pillars', 0.35, -1], ['straight', 0.12, 1], ['straight', 0.62, -1], ['finish', 0.2, 1],
  ];
  sites.forEach(([kind, frac, side], ci) => {
    const sp = spansOf(path, kind)[0];
    if (!sp) return;
    const R = rng(`ice-canyon/crystals/${ci}`);
    const sC = sp.from + (sp.to - sp.from) * frac;
    const plan: number[] = [2, 1];
    for (let i = 0, k = 1 + Math.floor(R() * 2); i < k; i++) plan.push(0);
    for (const size of plan) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const scale = CRYSTAL_SIZES[size]! * (0.85 + R() * 0.3);
        const s = sC + (R() - 0.5) * (size === 2 ? 4 : 8);
        const ice = lakeIce(path, s, side);
        const [inner, outer] = band(path, s, side);
        const half = (scale * 0.98) / 2;
        // big ones against the wall's foot (or out on the ice), small ones in front
        const lat = ice ? ice.inner + half + (size === 2 ? 3 : 0.5) + R() * 2 : size === 2 ? outer + half * 0.3 : Math.max(inner + half, Math.min(outer - half * 0.3, inner + half + R() * (outer - inner)));
        const p = place(path, s, side * lat, R() * Math.PI * 2, scale, { variant: R() < 0.5 ? 0 : 1 }, (ice ? ice.h : 0) - 0.08 * scale);
        if (fits(ctx, 'crystals', p, 0.1)) { out.push(take(ctx, 'crystals', p)); break; }
      }
    }
  });
  return out;
}

// ---- puffins

const POST_TOP = 0.998;

/** Puffins on some of the fence posts (Track.tsx buildRuleProps: the same s list, side and offset), every 4-7 posts. */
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
        const R = rng(`ice-canyon/puffins/${ri}/${sp.from}/${sgn}`);
        let i = 1 + Math.floor(R() * 4);
        while (i < list.length) {
          const s = list[i]!;
          const lat = sgn * (roadHalf(path, s) + rule.offset);
          const top = (rule.scale ?? 1) * POST_TOP;
          const yaw = faceRoad(path, s, sgn, 0) + (R() - 0.5) * 2.2;
          const p = place(path, s, lat, yaw, 0.35 + R() * 0.1, { onPost: true }, top);
          if (fits(ctx, 'puffins', p, null)) out.push(p);
          i += 4 + Math.floor(R() * 4);
        }
      }
    }
  });
  return out;
}

/** The arch opening's clear half width at the base (m), for the tests. */
export const archClearHalf = (a: Placement): number => a.scale * ARCH_OPEN_HALF;
/** Route-virtual s of a branch's local distance (re-exported for the checks). */
export { routeS };
