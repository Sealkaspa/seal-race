/**
 * <RockScatter>: the snowy rock (public/models/snowy-rock.glb, 4k
 * tris, 1 unit wide, origin at the ground centre) scattered along a track:
 * single rocks and piles of 3-5, each with a random yaw, a 0.4-2.5 scale and
 * a slight tilt, sitting on the shoulder beyond the berms (never on the road
 * or the berm) and following the road's slope and roll.
 *
 * Deterministic: everything comes from `seed` (no Math.random), so every
 * client sees the same rocks. Drawn as two instanced meshes in total
 * (LodInstances): the full rock within `near` (65 m; shadows within 40 m) and
 * a 1.4k-tri LOD (snowy-rock-lod1.glb, same UVs and textured material, no
 * shadow) up to `far` (220 m); beyond that, culled. Frustum culled. The split
 * is redone every 3 frames. Medium: 60 % of the rocks, full model only for
 * rocks of scale 0.8+ within 30 m (shadows 20 m), far 70 %.
 *
 * The snow cap gets the soft blue-violet snow shading and glitter of the log
 * (snowCapped in logGlb.ts): texels that are bright, unsaturated and face up.
 *
 * Kept out of props/index.ts on purpose: it reads the ModelLibrary and
 * Track.tsx's terrain, which themselves import the props index.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Group, Matrix4, Quaternion, Vector3 } from 'three';
import type { BufferGeometry, Material } from 'three';
import { getModel } from '../models/ModelLibrary';
import { frameAt, halfWidthAt, makeFrame } from '../trackPath';
import type { TrackPath } from '../trackPath';
import { BERM_OUT, sideTerrainAt } from '../terrain/glacier';
import { snowCapped } from './logGlb';
import { propProfile } from './materials';
import { LodInstances } from './lodInstances';
import { farMul, lodRange, lodRangeFor } from './lodRanges';

/** The GLB in its own units: 1 wide, 0.78 tall, 0.87 deep, base on y = 0. */
export const ROCK_GLB = { width: 1, height: 0.78, depth: 0.87 } as const;
export const ROCK_SCALE_MIN = 0.4;
export const ROCK_SCALE_MAX = 2.5;

/** Small seeded generator (mulberry32). */
export function rng(seed: number): () => number {
  let a = (seed * 2654435761) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A place for rocks: ground point, ground up (default +Y), optional size and pile choice. */
export interface RockSpot {
  pos: Vector3;
  up?: Vector3;
  /** Forward direction along the ground (any; default +Z). */
  fwd?: Vector3;
  /** Rock scale (single) or the pile's main rock scale; random 0.4-2.5 when omitted. */
  scale?: number;
  /** true: a pile of 3-5; false: one rock; omitted: 35 % piles. */
  pile?: boolean;
}

const Y = new Vector3(0, 1, 0);
const tmpQ = new Quaternion();
const tmpE = new Quaternion();

function drawScale(r: () => number, max: number): number {
  // mostly small and medium rocks, now and then a big one
  return Math.min(max, ROCK_SCALE_MIN + (ROCK_SCALE_MAX - ROCK_SCALE_MIN) * Math.pow(r(), 1.8));
}

/** One rock: yaw, a slight tilt, sunk a little into the snow. `base` is a ground frame (position + orientation). */
function rockMatrix(basePos: Vector3, baseQ: Quaternion, x: number, z: number, scale: number, r: () => number, lean = 0, leanDir = 0): Matrix4 {
  const q = baseQ.clone();
  // tilt: random slight tilt plus an optional lean toward a pile centre
  const tx = (r() - 0.5) * 0.24 + Math.cos(leanDir) * lean;
  const tz = (r() - 0.5) * 0.24 + Math.sin(leanDir) * lean;
  q.multiply(tmpE.setFromAxisAngle(new Vector3(1, 0, 0), tx));
  q.multiply(tmpQ.setFromAxisAngle(new Vector3(0, 0, 1), -tz));
  q.multiply(tmpQ.setFromAxisAngle(Y, r() * Math.PI * 2));
  const sink = ROCK_GLB.height * scale * (0.08 + r() * 0.1);
  const p = new Vector3(x, -sink, z).applyQuaternion(baseQ).add(basePos);
  const sy = scale * (0.85 + r() * 0.3);
  return new Matrix4().compose(p, q, new Vector3(scale, sy, scale));
}

/** A single rock or a pile of 3-5 at a ground frame. */
export function rockGroup(basePos: Vector3, baseQ: Quaternion, scale: number, pile: boolean, r: () => number): Matrix4[] {
  if (!pile) return [rockMatrix(basePos, baseQ, 0, 0, scale, r)];
  const out = [rockMatrix(basePos, baseQ, 0, 0, scale, r)];
  const n = 2 + Math.floor(r() * 3); // 2-4 around the main rock: piles of 3-5
  const a0 = r() * Math.PI * 2;
  for (let k = 0; k < n; k++) {
    const a = a0 + (k / n) * Math.PI * 2 + (r() - 0.5) * 0.8;
    const s = Math.max(ROCK_SCALE_MIN * 0.8, scale * (0.32 + r() * 0.4));
    const d = scale * 0.42 + s * 0.38;
    // lean in toward the main rock
    out.push(rockMatrix(basePos, baseQ, Math.cos(a) * d, Math.sin(a) * d, s, r, 0.12 + r() * 0.15, a + Math.PI));
  }
  return out;
}

/** Footprint radius of a single rock (scale) or a pile (main rock scale). */
const footprint = (scale: number, pile: boolean) => scale * (pile ? 0.95 : 0.5);

export interface RockScatterOpts {
  seed?: number;
  /** 1 = default spacing (one try per ~8 m per side). */
  density?: number;
  /** Keep clear of the start pad / finish area (metres from each end). */
  startClear?: number;
  finishClear?: number;
  /** Section kinds with no rocks. */
  skipKinds?: string[];
}

/**
 * Rock matrices along a track: on the shoulder of each side (between the
 * berm's back and the end of the shoulder, from the track data), sized to fit
 * the shoulder, in the track frame so they hug its slope and roll.
 */
export function rockScatterLayout(path: TrackPath, o: RockScatterOpts = {}): Matrix4[] {
  const r = rng(o.seed ?? 1);
  const dens = o.density ?? 1;
  const skip = new Set(o.skipKinds ?? ['tunnel', 'lake', 'fish', 'dive', 'waterfall']);
  const out: Matrix4[] = [];
  const f = makeFrame();
  const basis = new Matrix4();
  const from = o.startClear ?? 32, to = path.length - (o.finishClear ?? 34);
  const step = 8 / Math.max(0.05, dens);
  for (let s0 = from; s0 < to; s0 += step) {
    for (const sgn of [-1, 1]) {
      const s = s0 + (r() - 0.5) * step * 0.8;
      const pick = r();
      const kind = path.spans.find((sp) => s < sp.to)?.kind ?? '';
      if (pick > 0.5 || skip.has(kind)) continue;
      const t = sideTerrainAt(path, s, sgn);
      if (!t) continue;
      // usable shoulder beyond the berm's back
      const avail = t.shoulder - 0.15;
      if (avail < 2 * footprint(ROCK_SCALE_MIN, false)) continue;
      const pile = avail > 1.6 && r() < 0.35;
      const maxScale = Math.min(ROCK_SCALE_MAX, avail / (pile ? 1.9 : 1.0));
      if (maxScale < ROCK_SCALE_MIN) continue;
      const scale = drawScale(r, maxScale);
      const rad = footprint(scale, pile);
      const d = BERM_OUT + 0.1 + rad + r() * Math.max(0, avail - 2 * rad);
      frameAt(path, s, f);
      const lat = sgn * (halfWidthAt(s) + d);
      const pos = f.p.clone().addScaledVector(f.r, lat).addScaledVector(f.u, 0.04);
      const q = new Quaternion().setFromRotationMatrix(basis.makeBasis(f.r.clone().negate(), f.u, f.t));
      out.push(...rockGroup(pos, q, scale, pile, r));
    }
  }
  return out;
}

/** Rock matrices at given ground spots (single or pile each). */
export function rockSpotsLayout(spots: RockSpot[], seed = 1): Matrix4[] {
  const r = rng(seed);
  const out: Matrix4[] = [];
  const basis = new Matrix4();
  for (const sp of spots) {
    const up = (sp.up ?? Y).clone().normalize();
    const fwd = (sp.fwd ?? new Vector3(0, 0, 1)).clone().projectOnPlane(up).normalize();
    if (fwd.lengthSq() < 1e-6) fwd.set(1, 0, 0).projectOnPlane(up).normalize();
    const right = new Vector3().crossVectors(up, fwd);
    const q = new Quaternion().setFromRotationMatrix(basis.makeBasis(right, up, fwd));
    const pile = sp.pile ?? r() < 0.35;
    out.push(...rockGroup(sp.pos, q, sp.scale ?? drawScale(r, ROCK_SCALE_MAX), pile, r));
  }
  return out;
}

/** The rock's near and far parts with the snow-cap material (the LOD shares the near material). */
export function snowyRockParts(): { near: { geometry: BufferGeometry; material: Material }[]; far: { geometry: BufferGeometry; material: Material }[] } {
  const hero = getModel('snowy-rock');
  const near = hero.parts.map((p) => ({ geometry: p.geometry, material: hero.source === 'glb' ? snowCapped(p.material, { key: 'rock-glb', base: [0.92, 0.92, 0.95], glitter: 1.1 }) : p.material }));
  const lod = getModel('snowy-rock-lod1');
  const far = lod.source === 'glb' && hero.source === 'glb'
    ? lod.parts.map((p) => ({ geometry: p.geometry, material: near[0]!.material }))
    : near;
  return { near, far };
}

export interface RockScatterProps extends RockScatterOpts {
  /** Scatter along this track's shoulders (rockScatterLayout). */
  path?: TrackPath;
  /** And/or at these ground spots (rockSpotsLayout). */
  points?: RockSpot[];
  /** Extra ready-made matrices (e.g. from rockGroup). */
  matrices?: Matrix4[];
  /** Full rock within `near` metres of the camera, the LOD up to `far`, none beyond. */
  near?: number;
  far?: number;
}

export function RockScatter({ path, points, matrices, near, far, ...opts }: RockScatterProps) {
  const camera = useThree((s) => s.camera);
  const setup = useMemo(() => {
    // quality profile: share of rocks placed (High 1, Medium 0.6, Low 0.45)
    const dens = propProfile().propDensity;
    let all: Matrix4[] = [];
    if (path) all.push(...rockScatterLayout(path, { ...opts, density: (opts.density ?? 1) * dens }));
    if (points) {
      const spots = dens >= 1 ? points : dens >= 0.6 ? points.filter((_, i) => i % 5 !== 4) : points.filter((_, i) => i % 5 < 3);
      all.push(...rockSpotsLayout(spots, (opts.seed ?? 1) + 77));
    }
    if (matrices) all = all.concat(matrices);
    const { near: nearParts, far: farParts } = snowyRockParts();
    const g = new Group();
    // only rocks of scale 0.8+ get the full mesh (and so a shadow); small ones are always the LOD
    const scales = all.map((m) => Math.hypot(m.elements[0]!, m.elements[1]!, m.elements[2]!));
    const r0 = lodRange('snowy-rock', 'high');
    const lod = new LodInstances(g, all, nearParts, farParts, { near: near ?? r0.near, far: far ?? r0.far, shadow: r0.shadow, nearAllowed: (i) => scales[i]! >= 0.8 });
    return { g, lod, tick: 0 };
  }, [path, points, matrices, opts.seed, opts.density, opts.startClear, opts.finishClear]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => setup.lod.dispose(), [setup]);

  useFrame(() => {
    const P = propProfile();
    if (setup.tick++ % P.lodResortEvery !== 0) return;
    const high = P.lodTable === 'high' && P.lodScale >= 1;
    // ranges from lodRanges.ts ('snowy-rock') × the profile; High lets every rock use the hero, others only rocks of scale 0.8+
    const r = lodRangeFor('snowy-rock', P);
    setup.lod.setRanges(near !== undefined ? near * Math.min(1, P.lodScale) : r.near, far !== undefined ? far * farMul(P) : r.far, r.shadow, high);
    setup.lod.update(camera.position);
  });

  return <primitive object={setup.g} />;
}
