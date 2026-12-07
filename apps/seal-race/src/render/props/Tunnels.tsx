/**
 * <Tunnels>: every tunnel on a track, rebuilt as "a road through a hill":
 *
 *  - Spans (`tunnelSpans`): Glacier Run's 'tunnel' section; on Ice Canyon
 *    every roofed stretch in canyon.roofs except caverns (the icicle chamber). The underwater route is not a tunnel here (its ends are dive
 *    holes in the lake; UnderwaterTube draws it).
 *  - Portals: the portal model per track (`glacier-tunnel-portal`;
 *    `canyon-tunnel-portal` once delivered, the old `tunnel-entrance-canyon`
 *    mouth until then), one at each end, aligned to the track tangent, the
 *    decorated face outward on both (the entry turned round). Scaled so the
 *    clear opening is the road plus about 1 m each side; each portal's back
 *    sits flush against the hill's face.
 *  - Inside: a tube swept along the spline between the portals, a ring every
 *    1.5 m with 24 points round the portal's own opening shape (straight
 *    walls, rounded shoulders, flat or arched top), 3 % OUTSIDE the opening
 *    and reaching into the portal frames, so the frames hide the join. UV
 *    u = round, v = along. Glacier: `MAT.glacier` (the ice tunnel's pale glowing blue
 *    ice); Canyon: `MAT.canyonIce` (teal veins). Icicle clusters on the
 *    ceiling every 6-10 m, POLISH's glowing crystals along both floor edges,
 *    a soft daylight glow at the exit (a camera-facing additive sprite, never
 *    geometry across the road) that only shows from inside.
 *  - The hill: the tube's cross-section pushed outward into a rounded snowy
 *    ridge along the whole tunnel (`MAT.snowGround`: snow, rock on steep
 *    faces), a face at each end against the portals, side wings that slope
 *    down into the terrain beside the road (never over it), and skirts down
 *    into the ground. Dressed with the set pieces: Glacier cliffs,
 *    pines, snowy rocks and ice chunks; Canyon wall segments, pillars and
 *    ice chunks.
 *  - Chunked: the tube, hill, faces and wings are built per 24 m chunk around
 *    the player with TRACK's ChunkStreamer (prebuilt 320 m ahead, disposed
 *    behind); the dressing, icicles and crystals use distance LOD.
 *  - tunnelSignal: whether the player is inside a tunnel (0..1, eased over
 *    the first and last 6 m), for the tunnel wind sound and anyone else.
 *
 * Kept out of props/index.ts on purpose: it reads the ModelLibrary and
 * Track.tsx's terrain.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import {
  AdditiveBlending, BufferGeometry, CanvasTexture, Float32BufferAttribute, Group, InstancedMesh, Matrix4, Mesh, Quaternion, Sprite,
  SpriteMaterial, Vector3,
} from 'three';
import type { BufferAttribute, InterleavedBufferAttribute, Material } from 'three';
import { MAT, variant } from '../look/materials';
import { getModel, modelSources } from '../models/ModelLibrary';
import { frameAt, halfWidthAt, mainSOf, makeFrame, spansOf } from '../trackPath';
import type { Frame, TrackPath } from '../trackPath';
import { frameShared, tunnelSignal } from '../shared';
import { ChunkStreamer, standIns, tinyLike } from '../chunks';
import { PLAYER_SEAT } from '../../game/loop';
import { icicleParts } from './CanyonIce';
import { propProfile, propQuality } from './materials';
import { rng } from './RockScatter';
import { RockScatter } from './RockScatter';
import type { RockSpot } from './RockScatter';
import { PuffPool } from './SnowPuffs';
import { iceLook } from './iceLook';
import { softCliffLook } from './softMap';
import { logoDecals } from './GlacierLandmarks';
import { GlowCrystals, crystalRow } from './GlowCrystals';
import { LodInstances, lodParts } from './lodInstances';
import { LodProp } from './LodProp';
import { PineForest } from './PineForest';
import { fbm } from './geo';
import { lodRange, lodRangeFor } from './lodRanges';
import type { PropPart } from './types';
import { freezeStatic } from './freezeStatic';

export type TunnelStyle = 'glacier' | 'canyon';

/**
 * Each portal's opening in its own units (ASSETS' contracts): half the clear
 * width at the ground, the top of the straight walls, the radius of the
 * rounded shoulders (as wide as `half` = a full arch), the clear top at the
 * centre, and the half depth of the frame (its back face is at -backZ).
 */
interface PortalSpec {
  model: string; half: number; spring: number; shoulder: number; top: number; backZ: number; uniform: boolean;
  /** Open right through (no slab across the arch to cut away), though scaled non-uniformly. */
  open?: boolean;
  /** The official Kaspa logo over the opening on the outer face: centre height and front z (model units), width (m). */
  logo?: { y: number; z: number; size: number };
}
const PORTALS: Record<TunnelStyle, PortalSpec[]> = {
  glacier: [
    // the carved ice entrance: measured clear x +-0.200 to y 0.25, rounding to the crown's
    // underside at 0.375; 1 x 0.70 x 0.85 units, open right through. Scaled like the old mouth (8.5 m clear)
    { model: 'glacier-tunnel-entrance', half: 0.2, spring: 0.25, shoulder: 0.2, top: 0.375, backZ: 0.424, uniform: false, open: true, logo: { y: 0.54, z: 0.43, size: 3.2 } },
    { model: 'glacier-tunnel-portal', half: 0.297, spring: 0.5, shoulder: 0.123, top: 0.623, backZ: 0.128, uniform: true },
    { model: 'tunnel-entrance-glacier', half: 0.225, spring: 0.25, shoulder: 0.225, top: 0.374, backZ: 0.424, uniform: false },
  ],
  canyon: [
    // measured: clear x -0.295..0.310, straight to y 0.52, round arch to the crown at 0.675
    // (icicle tips under it reach down to y 0.53), frame depth +-0.133, back open
    { model: 'canyon-tunnel-portal', half: 0.295, spring: 0.52, shoulder: 0.295, top: 0.675, backZ: 0.133, uniform: true },
    { model: 'tunnel-entrance-canyon', half: 0.225, spring: 0.27, shoulder: 0.225, top: 0.386, backZ: 0.426, uniform: false },
  ],
};
/** Kept for older readers: the old entrance mouths' openings. */
export const TUNNEL_OPENING: Record<TunnelStyle, { half: number; spring: number; top: number; depth: number }> = {
  glacier: { half: 0.225, spring: 0.25, top: 0.374, depth: 0.848 },
  canyon: { half: 0.225, spring: 0.27, top: 0.386, depth: 0.852 },
};
/** Clear height for the old non-uniform mouths (m). */
export const TUNNEL_HEIGHT: Record<TunnelStyle, number> = { glacier: 8.5, canyon: 9 };
/** Clear margin beyond the road edge on each side (m). */
const SIDE_CLEAR = 1.1;
/** Base of the walls below the road (m), so no gap shows at the floor. */
const BASE = -0.9;
/** Hill: how far it spreads beyond the walls and rises above the crown (m); wings: how long they run on past each end. */
/** Hill: soft ends (m), outer flank sink (m), lateral samples. */
const HILL_END = 45, HILL_SINK = 18, HILL_COLS = 61;
const RING_STEP = 1.5;
const AROUND = 24;

/** The portal in use for a style: the first whose GLB loaded, else the last (code fallback). */
function portalOf(style: TunnelStyle): PortalSpec {
  const list = PORTALS[style];
  // read the cache only (getModel on a GLB not loaded yet would cache its code stand-in)
  const src = modelSources();
  return list.find((p) => src[p.model] === 'glb') ?? list[list.length - 1]!;
}

export interface TunnelSpan { id: number; from: number; to: number; style: TunnelStyle }

interface RoofSpec { section: string; from?: number; to?: number; cavern?: boolean }

/** The tunnels of a track, in main-track metres (from/to = the portals' back faces). */
export function tunnelSpans(path: TrackPath): TunnelSpan[] {
  const canyon = path.data.style === 'canyon';
  const out: TunnelSpan[] = [];
  if (!canyon) {
    for (const sp of spansOf(path, 'tunnel')) out.push({ id: out.length, from: sp.from, to: sp.to, style: 'glacier' });
  } else {
    for (const rf of (path.data.canyon?.roofs as RoofSpec[] | undefined) ?? []) {
      if (rf.section === 'finish' || rf.cavern) continue; // the finish cavern and the ice cathedral are caverns, not tunnels (TRACK draws their roofs)
      for (const sp of spansOf(path, rf.section as never)) {
        out.push({ id: out.length, from: sp.from + (rf.from ?? -4), to: rf.to !== undefined ? (rf.to >= 0 ? sp.from + rf.to : sp.to + rf.to) : sp.to + 4, style: 'canyon' });
      }
    }
  }
  return out;
}

/**
 * A tunnel's sizes in metres: portal scales (sx, sy, sz), the tube's inner
 * cross-section (a = wall half width, spring = top of the straight walls,
 * r = shoulder radius, ry = shoulder height, top = crown) and the portals'
 * half frame depth.
 */
export interface TunnelSize { clearHalf: number; height: number; sx: number; sy: number; sz: number; a: number; spring: number; r: number; ry: number; top: number; backZ: number; portal: string }
export function tunnelSize(span: TunnelSpan): TunnelSize {
  let hw = 0;
  for (let s = span.from; s <= span.to; s += 4) hw = Math.max(hw, halfWidthAt(s));
  const p = portalOf(span.style);
  const clearHalf = hw + SIDE_CLEAR;
  const sx = clearHalf / p.half;
  const sy = p.uniform ? sx : TUNNEL_HEIGHT[span.style] / p.top;
  const sz = p.uniform ? sx : 8;
  const k = 1.03; // the tube sits just outside the opening, hidden by the frame
  const a = p.half * sx * k;
  const spring = p.spring * sy;
  const r = Math.min(a, p.shoulder * sx * k);
  const ry = (p.top - p.spring) * sy * k;
  return { clearHalf, height: p.top * sy, sx, sy, sz, a, spring, r, ry, top: spring + ry, backZ: p.backZ * sz, portal: p.model };
}

/** Inner ceiling height of a tube at lateral offset `lat` (m), or 0 outside it. */
export function tunnelCeilingH(z: TunnelSize, lat: number): number {
  const x = Math.abs(lat);
  if (x >= z.a) return 0;
  const flat = z.a - z.r;
  if (x <= flat) return z.top;
  const u = (x - flat) / z.r;
  return z.spring + z.ry * Math.sqrt(Math.max(0, 1 - u * u));
}

/** Player-inside-a-tunnel signal (read it each frame; written by <Tunnels>; kept in shared.ts so the HUD's audio need not load this module). */
export { tunnelSignal };

/** How far inside a tunnel main-track metre s is: 0 outside, 1 more than 6 m in. */
export function insideTunnel(spans: TunnelSpan[], s: number): { id: number; amount: number } {
  for (const sp of spans) if (s > sp.from && s < sp.to) return { id: sp.id, amount: Math.min(1, (s - sp.from) / 6, (sp.to - s) / 6) };
  return { id: -1, amount: 0 };
}

// ------------------------------------------------------------------ cross-sections

/** The inner outline, left foot -> over the top -> right foot, resampled to AROUND points by length. */
function innerProfile(z: TunnelSize): [number, number][] {
  const dense: [number, number][] = [];
  dense.push([-z.a, BASE], [-z.a, z.spring]);
  const flat = z.a - z.r;
  for (let i = 1; i <= 12; i++) { const t = (Math.PI / 2) * (i / 12); dense.push([-flat - z.r * Math.cos(t), z.spring + z.ry * Math.sin(t)]); }
  if (flat > 0.01) dense.push([flat, z.top]);
  for (let i = 1; i <= 12; i++) { const t = (Math.PI / 2) * (i / 12); dense.push([flat + z.r * Math.sin(t), z.spring + z.ry * Math.cos(t)]); }
  dense.push([z.a, BASE]);
  return resample(dense, AROUND);
}

/**
 * The hill over a tunnel as a heightfield on the track frame: h(s, lat) metres
 * above the road. A broad bell across the track whose width and height wander
 * with low-frequency noise along the length, with bumps and shoulders; the
 * outer flanks sink well below the ground (no edge ever shows); past both ends
 * it fades out over HILL_END m by sinking into the terrain. Outside the tunnel
 * a corridor is kept clear for the road: as wide as the portal frame at the
 * portal (so the hill rises round the frame on both sides) and narrowing to
 * the road and berms further out, with a short rocky cut up to the flank.
 */
interface HillShape { from: number; to: number; a: number; frameHalf: number; frameTop: number; roadHalf: number; seed: number }

function hillShape(sp: TunnelSpan, z: TunnelSize): HillShape {
  const p = PORTALS[sp.style].find((x) => x.model === z.portal)!;
  let hw = 0;
  for (let s = sp.from; s <= sp.to; s += 4) hw = Math.max(hw, halfWidthAt(s));
  return { from: sp.from, to: sp.to, a: z.a, frameHalf: 0.5 * z.sx, frameTop: (p.uniform ? 0.843 : p.top * 2.4) * z.sy, roadHalf: hw, seed: sp.id * 17 + 3 };
}

const sstep = (e0: number, e1: number, x: number) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

/** Clear road corridor half width at distance d (m) outside the tunnel. */
function corridorHalf(hs: HillShape, d: number): number {
  return hs.frameHalf + 1 + (hs.roadHalf + 2.6 - hs.frameHalf - 1) * sstep(0, 25, d);
}

/** Hill height above the road at (s, lat). `inside` forces the tunnel side of an end ring. */
function hillHeight(hs: HillShape, s: number, lat: number, inside?: boolean): number {
  const k = hs.seed;
  const W = hs.a + 30 + 9 * fbm(s * 0.022, k, 0.3, 2);
  const H = hs.frameTop + 9 + 5 * fbm(s * 0.018 + 5, k, 1.7, 2);
  const d = inside ? 0 : Math.max(0, hs.from - s, s - hs.to);
  const end = 1 - sstep(0, HILL_END, d);
  const x = Math.abs(lat) / W;
  // a broad, soft ridge, slightly off-centre, with shoulders and bumps
  const sway = 0.12 * fbm(s * 0.015, k + 9, 2.2, 2);
  const xs = Math.abs(lat / W - sway);
  const bell = xs < 1 ? Math.pow(1 - xs * xs, 1.5) : 0;
  const bumps = (2.8 * fbm(s * 0.06, lat * 0.07, k + 4, 3) + 1.6 * fbm(s * 0.15, lat * 0.16, k + 8, 2)) * Math.sqrt(bell);
  let h = BASE + (H - BASE) * bell + bumps;
  // the flanks keep falling past the foot, so the hill never shows an edge
  if (x > 0.85) h -= HILL_SINK * sstep(0.85, 1.35, x);
  // soft ends: sink into the ground
  h = BASE - HILL_SINK + (h - BASE + HILL_SINK) * end;
  // outside the tunnel: keep the road corridor clear, with a rocky cut up to the flank
  if (d > 0 || (!inside && (s < hs.from || s > hs.to))) {
    const C = corridorHalf(hs, d);
    const m = sstep(C, C + 16, Math.abs(lat));
    h = BASE - 0.6 + (h - BASE + 0.6) * m;
  }
  return h;
}

/** The lateral samples of the hill (denser near the corridor). */
function hillCols(hs: HillShape): number[] {
  const Wm = (hs.a + 39) * 1.4;
  const out: number[] = [];
  for (let i = 0; i < HILL_COLS; i++) {
    const u = (i / (HILL_COLS - 1)) * 2 - 1;
    out.push(Math.sign(u) * Math.pow(Math.abs(u), 1.35) * Wm);
  }
  return out;
}

/** Ring positions along a hill (every RING_STEP, plus the two-ring steps at the portals). */
function hillRings(hs: HillShape): { s: number; inside: boolean }[] {
  const out: { s: number; inside: boolean }[] = [];
  const a = hs.from - HILL_END, b = hs.to + HILL_END;
  for (let s = a; s < hs.from - 0.05; s += RING_STEP) out.push({ s, inside: false });
  out.push({ s: hs.from - 0.04, inside: false }, { s: hs.from, inside: true });
  for (let s = hs.from + RING_STEP; s < hs.to; s += RING_STEP) out.push({ s, inside: true });
  out.push({ s: hs.to, inside: true }, { s: hs.to + 0.04, inside: false });
  for (let s = hs.to + RING_STEP; s <= b; s += RING_STEP) out.push({ s, inside: false });
  return out;
}

/**
 * The hill's mesh over rings [i0, i1]. Between the two rings of a portal step the
 * columns inside the frame corridor are left open (the portal face fills them).
 */
function hillMesh(path: TrackPath, hs: HillShape, rings: { s: number; inside: boolean }[], i0: number, i1: number): BufferGeometry {
  const cols = hillCols(hs);
  const N = cols.length;
  const f = makeFrame();
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  for (let i = i0; i <= i1; i++) {
    const rg = rings[i]!;
    frameAt(path, rg.s, f);
    for (const lat of cols) { at(f, lat, hillHeight(hs, rg.s, lat, rg.inside), pos); uv.push(lat / 10, rg.s / 10); }
  }
  // snow everywhere; quads that are steep and inside a noise patch go to the rock group
  const C = corridorHalf(hs, 0);
  const rock: number[] = [];
  const hAt = (i: number, j: number) => pos[((i - i0) * N + j) * 3 + 1]!;
  for (let i = i0; i < i1; i++) {
    const step = rings[i]!.inside !== rings[i + 1]!.inside;
    const ds = Math.max(0.04, rings[i + 1]!.s - rings[i]!.s);
    for (let j = 0; j < N - 1; j++) {
      if (step && Math.abs(cols[j]!) < C && Math.abs(cols[j + 1]!) < C) continue;
      const a = (i - i0) * N + j, b = a + 1, c = a + N, d = c + 1;
      // slope from the world heights (the road's own grade is small next to the hill's)
      const sl = Math.max(Math.abs(hAt(i, j + 1) - hAt(i, j)) / (cols[j + 1]! - cols[j]!), Math.abs(hAt(i + 1, j) - hAt(i, j)) / ds);
      const patch = fbm(rings[i]!.s * 0.045, cols[j]! * 0.06, hs.seed + 21, 2);
      (step || (sl > 0.75 && patch > -0.05) ? rock : idx).push(a, c, b, b, c, d);
    }
  }
  const g = finish(pos, uv, [...idx, ...rock]);
  g.addGroup(0, idx.length, 0);
  g.addGroup(idx.length, rock.length, 1);
  return g;
}

/** The rock/ice face round a portal: from the tunnel arch (and the road base beside it) up to the hill, across the frame corridor. */
function portalFace(path: TrackPath, hs: HillShape, inner: [number, number][], s: number): BufferGeometry {
  const C = corridorHalf(hs, 0);
  const cols = hillCols(hs).filter((x) => Math.abs(x) <= C);
  const outer: [number, number][] = [[-C, hillHeight(hs, s, -C, true)], ...cols.map((x): [number, number] => [x, hillHeight(hs, s, x, true)]), [C, hillHeight(hs, s, C, true)]];
  const lower = resample([[-C, BASE], ...inner, [C, BASE]], outer.length);
  const f = frameAt(path, s, makeFrame());
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  for (const ring of [lower, outer]) for (const [lat, h] of ring) { at(f, lat, h, pos); uv.push(lat / 8, h / 8); }
  const M = outer.length;
  for (let j = 0; j < M - 1; j++) { const a = j, b = j + 1, c = M + j, d = M + j + 1; idx.push(a, c, b, b, c, d); }
  return finish(pos, uv, idx);
}

function resample(pts: [number, number][], n: number): [number, number][] {
  const d: number[] = [0];
  for (let i = 1; i < pts.length; i++) d.push(d[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]));
  const L = d[d.length - 1]!;
  const out: [number, number][] = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    const t = (L * i) / (n - 1);
    while (j < d.length - 2 && d[j + 1]! < t) j++;
    const u = (t - d[j]!) / Math.max(1e-6, d[j + 1]! - d[j]!);
    out.push([pts[j]![0] + (pts[j + 1]![0] - pts[j]![0]) * u, pts[j]![1] + (pts[j + 1]![1] - pts[j]![1]) * u]);
  }
  return out;
}

// ------------------------------------------------------------------ swept geometry

const at = (f: Frame, lat: number, h: number, out: number[]) => out.push(f.p.x + f.r.x * lat + f.u.x * h, f.p.y + f.r.y * lat + f.u.y * h, f.p.z + f.r.z * lat + f.u.z * h);

/** Sweep a cross-section from s0 to s1 (rings every RING_STEP m, exact ends). `scale(s)` may shrink heights (wings). */
function sweep(path: TrackPath, prof: [number, number][], s0: number, s1: number, uLen: number, height?: (s: number, lat: number, h: number) => number): BufferGeometry {
  const f = makeFrame();
  const steps = Math.max(1, Math.ceil((s1 - s0) / RING_STEP));
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  const M = prof.length;
  for (let k = 0; k <= steps; k++) {
    const s = s0 + ((s1 - s0) * k) / steps;
    frameAt(path, s, f);
    let around = 0;
    for (let j = 0; j < M; j++) {
      const [lat, h0] = prof[j]!;
      if (j > 0) around += Math.hypot(lat - prof[j - 1]![0], h0 - prof[j - 1]![1]);
      at(f, lat, height ? height(s, lat, h0) : h0, pos);
      uv.push(around / uLen, s / uLen);
    }
  }
  for (let k = 0; k < steps; k++) {
    for (let j = 0; j < M - 1; j++) {
      const a = k * M + j, b = a + 1, c = a + M, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  return finish(pos, uv, idx);
}

function finish(pos: number[], uv: number[], idx: number[]): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

// ------------------------------------------------------------------ materials

const tubeMats = new Map<TunnelStyle, Material>();
function tubeMaterial(style: TunnelStyle): Material {
  let m = tubeMats.get(style);
  // Glacier's ice tunnel: the pale glowing blue glacier ice; Ice Canyon: the canyon ice with teal veins
  if (!m) { m = style === 'glacier' ? variant(MAT.glacier, { side: 'double' }) : variant(MAT.canyonIce, { side: 'double' }); tubeMats.set(style, m); }
  return m;
}
let hillMat: Material | null = null;
function hillMaterial(): Material {
  hillMat ??= variant(MAT.snow, { side: 'double' });
  return hillMat;
}
let hillRockMat: Material | undefined;
/** Exposed rock on the hill's steep patches and the faces round the portals (snow stays on its ledges). */
function hillRockMaterial(): Material {
  hillRockMat ??= variant(MAT.rockCliff, { side: 'double' });
  return hillRockMat;
}

/** The portal model's parts: the portal (its back is open), or the old mouth with its closed back opened. */
export function tunnelPortalParts(style: TunnelStyle): PropPart[] {
  const p = portalOf(style);
  const m = getModel(p.model);
  const look = (mat: Material) => iceLook(mat, { key: `tunnel-portal-${style}`, transmission: 0.3, keepTransmission: true, cracks: 0.12, crackScale: 0.22, rim: 0.45 });
  if (m.source !== 'glb') return m.parts;
  return m.parts.map((part) => ({ ...part, geometry: p.uniform || p.open ? part.geometry : openedGeometry(part.geometry, style), material: look(part.material) }));
}

const opened = new WeakMap<BufferGeometry, BufferGeometry>();
/**
 * The OLD entrance mouths have a closed back (an ice slab across the arch, and a
 * sawtooth threshold on the canyon one): drop every face inside the opening's
 * footprint, so nothing stands across the road. The new portals are open.
 */
function openedGeometry(src: BufferGeometry, style: TunnelStyle): BufferGeometry {
  const hit = opened.get(src);
  if (hit) return hit;
  const o = TUNNEL_OPENING[style];
  const half = o.half * 0.97, spring = o.spring, top = o.top * 0.985;
  const pos = src.getAttribute('position');
  const idx = src.index;
  const n = idx ? idx.count : pos.count;
  const keep: number[] = [];
  const c = new Vector3(), v = new Vector3();
  for (let t = 0; t < n; t += 3) {
    c.set(0, 0, 0);
    for (let k = 0; k < 3; k++) c.add(v.fromBufferAttribute(pos, idx ? idx.getX(t + k) : t + k));
    c.multiplyScalar(1 / 3);
    // drop the face if its centre or any corner is inside the opening (rubble and cut
    // faces straddle the outline, so the centre alone misses some)
    const inOpening = (q: Vector3) => {
      const x = Math.abs(q.x) / half;
      return x < 1 && q.y > -0.05 && q.y < spring + (top - spring) * Math.sqrt(1 - x * x);
    };
    let inside = inOpening(c);
    for (let k = 0; k < 3 && !inside; k++) inside = inOpening(v.fromBufferAttribute(pos, idx ? idx.getX(t + k) : t + k));
    if (!inside) for (let k = 0; k < 3; k++) keep.push(idx ? idx.getX(t + k) : t + k);
  }
  // compact: keep only the vertices the remaining faces use (the cut vertices must
  // not linger in the buffers, where bounds and the road check would still see them)
  const remap = new Map<number, number>();
  const order: number[] = [];
  const index = keep.map((i) => { let j = remap.get(i); if (j === undefined) { j = order.length; remap.set(i, j); order.push(i); } return j; });
  const g = new BufferGeometry();
  for (const [name, attr] of Object.entries(src.attributes)) {
    const a = attr as BufferAttribute | InterleavedBufferAttribute;
    const n = a.itemSize;
    const arr = new Float32Array(order.length * n);
    order.forEach((oi, k) => { for (let c2 = 0; c2 < n; c2++) arr[k * n + c2] = a.getComponent(oi, c2); });
    g.setAttribute(name, new Float32BufferAttribute(arr, n)); // getComponent returns denormalised floats
  }
  g.setIndex(index);
  g.computeBoundingBox();
  g.computeBoundingSphere();
  opened.set(src, g);
  return g;
}

let glowTex: CanvasTexture | null = null;
function daylightTexture(): CanvasTexture {
  if (glowTex) return glowTex;
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const gr = g.createRadialGradient(64, 64, 2, 64, 64, 64);
  gr.addColorStop(0, 'rgba(255,250,236,1)');
  gr.addColorStop(0.35, 'rgba(255,244,220,0.55)');
  gr.addColorStop(1, 'rgba(255,240,210,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 128, 128);
  glowTex = new CanvasTexture(c);
  return glowTex;
}

// ------------------------------------------------------------------ layout (portals, icicles, dressing)

interface Layout {
  portals: Map<string, Matrix4[]>;
  icicles: Matrix4[];
  glow: Matrix4[];
  dress: Map<string, Matrix4[]>;
  pines: Matrix4[];
  rocks: RockSpot[];
  exits: { pos: Vector3; w: number; h: number; id: number }[];
}

function layout(path: TrackPath, spans: TunnelSpan[], seed: number): Layout {
  const r = rng(seed);
  const f = makeFrame();
  const basis = new Matrix4();
  const Y = new Vector3(0, 1, 0);
  const qAt = (s: number, yaw = 0) => { frameAt(path, s, f); return new Quaternion().setFromRotationMatrix(basis.makeBasis(f.r.clone().negate(), f.u, f.t)).multiply(new Quaternion().setFromAxisAngle(Y, yaw)); };
  const pos = (s: number, lat: number, h: number) => { frameAt(path, s, f); return f.p.clone().addScaledVector(f.r, lat).addScaledVector(f.u, h); };
  const L: Layout = { portals: new Map(), icicles: [], glow: [], dress: new Map(), pines: [], rocks: [], exits: [] };
  const add = (name: string, m: Matrix4) => { const l = L.dress.get(name) ?? []; l.push(m); L.dress.set(name, l); };
  // the canyon wall segment only when its GLB is loaded for this track (else its code stand-in would show)
  const canyonWalls = modelSources()['canyon-ice-wall-segment'] === 'glb';
  for (const sp of spans) {
    const z = tunnelSize(sp);
    // portals: the entry turned round (decorated face toward the racers), the exit facing out; backs flush on the hill's faces
    const list = L.portals.get(z.portal) ?? [];
    for (const [s, yaw, dir] of [[sp.from, Math.PI, -1], [sp.to, 0, 1]] as const) {
      list.push(new Matrix4().compose(pos(s + dir * z.backZ, 0, -0.05), qAt(s, yaw), new Vector3(z.sx, z.sy, z.sz)));
    }
    L.portals.set(z.portal, list);
    // icicle clusters on the ceiling every 6-10 m
    for (let s = sp.from + 4 + r() * 3; s < sp.to - 4; s += 6 + r() * 4) {
      const n = 2 + Math.floor(r() * 2);
      for (let k = 0; k < n; k++) {
        const lat = (r() * 2 - 1) * z.a * 0.8;
        const sc = 0.9 + r() * 1.3;
        L.icicles.push(new Matrix4().compose(pos(s + (r() - 0.5) * 2, lat, tunnelCeilingH(z, lat) - 0.25), qAt(s, (r() - 0.5) * 0.8 + (r() < 0.5 ? 0 : Math.PI / 2)), new Vector3(sc, sc, sc)));
      }
    }
    // glowing crystals along both floor edges (on the inner top of the curb)
    for (const sg of [-1, 1]) {
      L.glow.push(...crystalRow(sp.to - sp.from - 4, (d) => {
        frameAt(path, sp.from + 2 + d, f);
        return { p: f.p.clone().addScaledVector(f.r, sg * (halfWidthAt(sp.from + 2 + d) + 0.75)).addScaledVector(f.u, 0.6), up: f.u.clone(), along: f.t.clone() };
      }, seed * 13 + sp.id * 7 + (sg > 0 ? 1 : 0), 1.3));
    }
    // daylight at the exit: a soft glow just outside, centred in the opening
    L.exits.push({ pos: pos(sp.to + z.backZ * 2 + 4, 0, z.top * 0.45), w: z.a * 2.6, h: z.top * 1.4, id: sp.id });
    // dressing, always grounded in the hill surface (sunk, never floating)
    const hs = hillShape(sp, z);
    const ground = (s: number, lat: number) => hillHeight(hs, s, lat, s >= sp.from && s <= sp.to);
    const CLIFF_H: Record<string, number> = { 'glacier-cliff-a': 0.25, 'glacier-cliff-b': 0.79, 'glacier-cliff-c': 1.4 };
    // big cliff faces framing each portal on both sides, sunk deep into the face
    for (const end of [sp.from, sp.to]) {
      const out = end === sp.from ? -1 : 1;
      for (const sg of [-1, 1]) {
        for (let k = 0; k < 2; k++) {
          const sc = 11 + r() * 7;
          // just inside the hill beside the frame, where the ground stands full height
          const lat = sg * (hs.frameHalf + 0.5 + sc * 0.4 + k * sc * 0.55);
          const s = end - out * (1.5 + k * 4 + r() * 3);
          if (sp.style === 'glacier') {
            // broad cliff faces (stretched along the face, flattened in depth), half sunk
            // long soft plateau faces only: the stepped cliff (b) stacked here read as a blocky staircase
            const name = 'glacier-cliff-a';
            const sy = sc * (name === 'glacier-cliff-a' ? 2.2 : 1) * (0.8 + r() * 0.3);
            add(name, new Matrix4().compose(pos(s, lat, ground(s, lat) - sy * CLIFF_H[name]! * 0.5), qAt(s, (out > 0 ? 0 : Math.PI) + (r() - 0.5) * 0.4), new Vector3(sc * 1.3, sy, sc * 0.7)));
          } else if (canyonWalls) {
            add('canyon-ice-wall-segment', new Matrix4().compose(pos(s, lat, ground(s, lat) - sc * 0.3), qAt(s, (out > 0 ? 0 : Math.PI) + (r() - 0.5) * 0.4), new Vector3(sc, sc, sc)));
          }
        }
      }
    }
    // ledges and outcrops on the flanks and the ridge, and the ridge's trees, rocks and ice
    for (let s = sp.from - 20; s < sp.to + 20; s += 7 + r() * 6) {
      for (const sg of [-1, 1]) {
        if (r() < 0.2) continue;
        const lat = sg * (hs.a + 4 + r() * 26);
        const gh = ground(s, lat);
        if (gh < 1) continue; // only where the hill stands
        if (sp.style === 'glacier') {
          // ledges and low outcrops; the tall piece only small and deeply sunk
          const name = r() < 0.65 ? 'glacier-cliff-a' : 'glacier-cliff-c';
          const sc = name === 'glacier-cliff-c' ? 4 + r() * 3 : 7 + r() * 8;
          const sy = sc * (0.6 + r() * 0.4);
          add(name, new Matrix4().compose(pos(s, lat, gh - sy * CLIFF_H[name]! * (name === 'glacier-cliff-c' ? 0.65 : 0.55)), qAt(s, (sg > 0 ? -Math.PI / 2 : Math.PI / 2) + (r() - 0.5) * 0.8), new Vector3(sc * 1.2, sy, sc * 0.8)));
        } else if (canyonWalls && r() < 0.6) {
          const sc = 5 + r() * 4;
          add('canyon-ice-wall-segment', new Matrix4().compose(pos(s, lat, gh - sc * 0.4), qAt(s, r() * 6.28), new Vector3(sc, sc, sc)));
        }
        if (r() < 0.6) {
          const cl = sg * (hs.a + 2 + r() * 30);
          const ch = ground(s, cl);
          if (ch > 0.3) {
            const csc = 1.4 + r() * 2.2;
            const kind = ['ice-chunk-boulder', 'ice-chunk-shard', 'ice-chunk-cluster', 'ice-chunk-slab'][Math.floor(r() * 4)]!;
            add(kind, new Matrix4().compose(pos(s + (r() - 0.5) * 6, cl, ch - csc * 0.25), qAt(s, r() * 6.28), new Vector3(csc, csc, csc)));
          }
        }
      }
      if (sp.style === 'glacier') {
        for (let k = 0; k < 3; k++) {
          const lat = (r() * 2 - 1) * (hs.a + 22);
          const gh = ground(s, lat);
          if (gh < 2) continue;
          const sc = 0.7 + r() * 0.9;
          L.pines.push(new Matrix4().compose(pos(s + (r() - 0.5) * 6, lat, gh - 0.4), qAt(s, r() * 6.28), new Vector3(sc, sc, sc)));
        }
        if (r() < 0.7) { const lat = (r() * 2 - 1) * (hs.a + 25); const gh = ground(s, lat); if (gh > 0.5) L.rocks.push({ pos: pos(s, lat, gh - 0.2), up: f.u.clone() }); }
      } else if (r() < 0.45) {
        const lat = (r() * 2 - 1) * (hs.a + 10);
        const gh = ground(s, lat);
        if (gh > 2) {
          const sc = 1.6 + r() * 1.4;
          add('canyon-ice-pillar', new Matrix4().compose(pos(s, lat, gh - 1.2), qAt(s, r() * 6.28), new Vector3(sc, sc * (1.2 + r()), sc)));
        }
      }
    }
  }
  return L;
}

const DRESS_LOOK: Record<string, (m: Material) => Material> = {
  'glacier-cliff-a': softCliffLook,
  'glacier-cliff-b': softCliffLook,
  'glacier-cliff-c': softCliffLook,
  'canyon-ice-wall-segment': (m) => iceLook(m, { key: 'tunnel-hill-canyon-wall', transmission: 0, rim: 0.4 }),
  'canyon-ice-pillar': (m) => iceLook(m, { key: 'tunnel-hill-canyon-pillar', transmission: 0, rim: 0.4 }),
  'ice-chunk-boulder': (m) => iceLook(m, { key: 'rule-ice-chunk', transmission: 0, rim: 0.5 }),
  'ice-chunk-shard': (m) => iceLook(m, { key: 'rule-ice-chunk', transmission: 0, rim: 0.5 }),
  'ice-chunk-slab': (m) => iceLook(m, { key: 'rule-ice-chunk', transmission: 0, rim: 0.5 }),
  'ice-chunk-cluster': (m) => iceLook(m, { key: 'rule-ice-chunk', transmission: 0, rim: 0.5 }),
};

// ------------------------------------------------------------------ component

export function Tunnels({ path, seed = 3 }: { path: TrackPath; seed?: number }) {
  const { camera, size, gl } = useThree();
  const setup = useMemo(() => {
    const spans = tunnelSpans(path);
    const g = new Group();
    g.name = 'tunnels';
    const sizes = spans.map((sp) => tunnelSize(sp));
    const inner = sizes.map((z) => innerProfile(z));
    const shapes = spans.map((sp, i) => hillShape(sp, sizes[i]!));
    const hillRingList = shapes.map((hs) => hillRings(hs));
    // chunked geometry: tube, the hill heightfield and its faces round the portals
    const lo = Math.min(...spans.map((s) => s.from - HILL_END - 2), Infinity);
    const hi = Math.max(...spans.map((s) => s.to + HILL_END + 2), -Infinity);
    const streamer = spans.length ? new ChunkStreamer({
      name: 'tunnels', from: lo, to: hi, size: 24, prebuild: 320, ahead: 300, behind: 40, dispose: 90,
      build: (a, b) => {
        const objs: Mesh[] = [];
        const mesh = (geo: BufferGeometry, mat: Material | Material[], name: string) => {
          const m = new Mesh(geo, mat);
          m.name = name; m.receiveShadow = true; m.userData.ownGeometry = true;
          objs.push(m);
        };
        spans.forEach((sp, i) => {
          const z = sizes[i]!;
          // the tube reaches a little into each portal's opening (hidden by the frame)
          const t0 = Math.max(a, sp.from - z.backZ), t1 = Math.min(b, sp.to + z.backZ);
          if (t1 > t0) mesh(sweep(path, inner[i]!, t0, t1, 6), tubeMaterial(sp.style), `tunnel-tube-${sp.id}`);
          // the hill: rings within [a, b] (plus the one before, so chunks join)
          const hs = shapes[i]!, rings = hillRingList[i]!;
          let i0 = rings.findIndex((r) => r.s >= a), i1 = -1;
          for (let k = rings.length - 1; k >= 0; k--) if (rings[k]!.s <= b) { i1 = k; break; }
          if (i0 > 0) i0--;
          if (i0 >= 0 && i1 > i0) mesh(hillMesh(path, hs, rings, i0, i1), [hillMaterial(), hillRockMaterial()], `tunnel-hill-${sp.id}`);
          if (sp.from >= a && sp.from < b) mesh(portalFace(path, hs, inner[i]!, sp.from), hillRockMaterial(), `tunnel-face-${sp.id}`);
          if (sp.to >= a && sp.to < b) mesh(portalFace(path, hs, inner[i]!, sp.to), hillRockMaterial(), `tunnel-face-${sp.id}`);
        });
        return objs;
      },
    }) : null;
    if (streamer) g.add(streamer.group);
    // hidden stand-ins so the warm-up compiles the chunk programs before any chunk exists
    if (spans.length) {
      const sample = sweep(path, inner[0]!, spans[0]!.from, spans[0]!.from + RING_STEP, 6);
      const entries = [...new Set(spans.map((s) => s.style))].map((st) => ({ geometry: tinyLike(sample), material: tubeMaterial(st) }));
      entries.push({ geometry: tinyLike(sample), material: hillMaterial() }, { geometry: tinyLike(sample), material: hillRockMaterial() });
      g.add(standIns(entries));
      sample.dispose();
    }
    const L = layout(path, spans, seed);
    for (const [name, mats] of L.portals) {
      const style: TunnelStyle = name.includes('canyon') ? 'canyon' : 'glacier';
      // the official Kaspa logo over the opening, on each portal's outer face (kept round: the portal's scale is not)
      const spec = PORTALS[style].find((x) => x.model === name);
      if (spec?.logo) {
        const pos = new Vector3(), q = new Quaternion(), sc = new Vector3();
        const flat = mats.map((m) => {
          m.decompose(pos, q, sc);
          const at = new Vector3(0, spec.logo!.y * sc.y, spec.logo!.z * sc.z).applyQuaternion(q).add(pos);
          return new Matrix4().compose(at, q, new Vector3(1, 1, 1));
        });
        const logos = logoDecals(flat, [0, 0, 0], spec.logo.size, 0.2);
        if (logos) g.add(logos);
      }
      for (const p of tunnelPortalParts(style)) {
        const m = new InstancedMesh(p.geometry, p.material, mats.length);
        mats.forEach((x, i) => m.setMatrixAt(i, x));
        m.castShadow = true; m.receiveShadow = true;
        m.computeBoundingSphere();
        g.add(m);
      }
    }
    const ip = icicleParts();
    const ici = new LodInstances(g, L.icicles, ip, lodParts(ip, getModel('icicle-cluster-lod1')), { near: lodRange('icicle-cluster', 'high').near, far: 170, shadow: 0 });
    const tips = L.icicles.map((m) => new Vector3(0, -0.75, 0).applyMatrix4(m));
    const drips = new PuffPool(40, 2, { fall: new Vector3(0, -7, 0), color: '#f2fdff', rim: '#bdefff', alpha: 1 });
    g.add(drips.points);
    const exits = L.exits.map((e) => {
      const sp = new Sprite(new SpriteMaterial({ map: daylightTexture(), color: '#fff6e4', blending: AdditiveBlending, depthWrite: false, transparent: true, opacity: 0, toneMapped: false, fog: false }));
      sp.position.copy(e.pos);
      sp.scale.set(e.w, e.h, 1);
      sp.renderOrder = 6;
      sp.visible = false;
      g.add(sp);
      return { sprite: sp, id: e.id };
    });
    // portals, icicles, drips and exit glows are placed once (streamed chunks added later keep auto-updating)
    freezeStatic(g);
    return { spans, g, streamer, ici, tips, drips, L, exits, r: rng(seed + 9), next: 0, tick: 0 };
  }, [path, seed]);

  useEffect(() => () => { setup.drips.dispose(); setup.ici.dispose(); setup.streamer?.disposeAll(); }, [setup]);

  useFrame(() => {
    // the signal: player inside a tunnel
    const ps = frameShared.s[PLAYER_SEAT] ?? 0;
    const viewS = Number.isNaN(frameShared.viewS) ? ps : frameShared.viewS;
    const ms = mainSOf(path, viewS);
    const at0 = insideTunnel(setup.spans, mainSOf(path, ps));
    tunnelSignal.inside = at0.id >= 0;
    tunnelSignal.amount = at0.amount;
    tunnelSignal.id = at0.id;
    setup.streamer?.update(ms, 2);
    // daylight at the exit, seen only from inside that tunnel
    const inView = insideTunnel(setup.spans, ms);
    for (const e of setup.exits) {
      const on = inView.id === e.id ? Math.min(1, inView.amount * 1.5) : 0;
      e.sprite.visible = on > 0.01;
      (e.sprite.material as SpriteMaterial).opacity = on * 0.85;
    }
    setup.drips.setViewport(size.height, gl.getPixelRatio());
    const cam = camera.position;
    const P = propProfile();
    if (setup.tick++ % P.lodResortEvery === 0) {
      setup.ici.setRanges(lodRangeFor('icicle-cluster', P).near, P.lodTable === 'medium' ? 110 : 170 * P.farScale, 0);
      setup.ici.update(cam);
    }
    const now = performance.now() / 1000;
    if (now > setup.next && setup.tips.length) {
      setup.next = now + (propQuality() === 'high' ? 0.15 : 0.35);
      for (let t = 0; t < 6; t++) {
        const tip = setup.tips[Math.floor(setup.r() * setup.tips.length)]!;
        if (tip.distanceToSquared(cam) < 35 * 35) { setup.drips.emit(tip, { count: 1, speed: [0, 0.05], vy: [-0.5, -0.1], size: [0.05, 0.08], jitter: 0.3 }); break; }
      }
    }
  });

  return (
    <>
      <primitive object={setup.g} />
      {setup.L.glow.length > 0 && <GlowCrystals matrices={setup.L.glow} />}
      {[...setup.L.dress.entries()].map(([name, mats]) => (
        <LodProp key={name} name={name} matrices={mats} near={name.startsWith('ice-chunk') ? 45 : 110} far={600} shadow={0} look={DRESS_LOOK[name] ?? ((m: Material) => m)} />
      ))}
      {setup.L.pines.length > 0 && <PineForest trees={setup.L.pines} />}
      {setup.L.rocks.length > 0 && <RockScatter points={setup.L.rocks} seed={seed + 31} />}
    </>
  );
}
