/**
 * Mid-distance glacier set pieces: the ice plateau
 * (glacier-cliff-a), stepped cliff (-b) and mesa (-c) fill the empty band
 * between the track's valley and the painted mountain rings, roughly 80–260 m
 * from the road.
 *
 * Placement is seeded and read from the track data:
 *  - along the downhill, obstacle and fish stretches, only on open sides (the
 *    ledge, river and inside terrain; an ice-wall side would hide them);
 *  - and behind the finish arch, off the axis so the view through the arch
 *    stays open.
 * The track runs on raised snow tables 30-100 m above the valley floor, so
 * each piece stands on the floor (base sunk 2 m) and is stretched up (at most
 * 2.2x) and grown (at most 3.2x the suggested size) until its top sits about
 * road height (far ones higher); deep spots get the tall mesa or stepped cliff.
 * It stands to the
 * side of the road, never in its way, and pieces that would rise into the low
 * sun's bearing are skipped. Its good +Z face turns toward the
 * track, give or take 20 degrees. Nothing comes within ~28 m of any part of the
 * track (the course loops back on itself).
 *
 * Drawing: one LodInstances per model (hero near, the -lod1 far, frustum
 * culled, re-sorted every 3 frames), no shadows (they are far). Materials:
 * PROPS' `iceLook` without transmission: pale blue-white ice with a soft rim
 * and faint cracks, sparkly snow on the tops.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { freezeStatic } from './freezeStatic';
import { Group, Matrix4, Quaternion, Vector3 } from 'three';
import type { Material } from 'three';
import { getModel } from '../models/ModelLibrary';
import { frameAt, makeFrame, spansOf } from '../trackPath';
import type { SideTerrain, TrackPath } from '../trackPath';
import { LodInstances, lodParts } from './lodInstances';
import type { LodPart } from './lodInstances';
import { iceLook } from './iceLook';
import { softCliffLook } from './softMap';

type Kind = 'a' | 'b' | 'c';
/** Model height and depth per unit of width, and the suggested width (m). */
const KINDS: Record<Kind, { h: number; d: number; w: number }> = {
  a: { h: 0.251, d: 0.456, w: 30 },
  b: { h: 0.788, d: 1.009, w: 22 },
  c: { h: 1.396, d: 1.047, w: 15 },
};

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface CliffPlacement { kind: Kind; m: Matrix4 }

/** Seeded layout for Glacier Run (see the file comment). */
export function glacierCliffLayout(path: TrackPath, seed = 41): CliffPlacement[] {
  const r = rng(seed);
  const floor = path.data.floorY;
  const out: CliffPlacement[] = [];
  const placed: { x: number; z: number; rad: number }[] = [];
  // horizontal track samples for the clearance test
  const track: number[] = [];
  const f = makeFrame();
  for (let s = path.s0; s < path.s0 + path.length; s += 4) { frameAt(path, s, f); track.push(f.p.x, f.p.z); }
  const clear = (x: number, z: number, rad: number) => {
    for (let i = 0; i < track.length; i += 2) {
      const dx = track[i]! - x, dz = track[i + 1]! - z;
      if (dx * dx + dz * dz < (28 + rad) ** 2) return false;
    }
    for (const p of placed) if ((p.x - x) ** 2 + (p.z - z) ** 2 < ((p.rad + rad) * 0.7) ** 2) return false;
    return true;
  };
  // deep valley below: the tall mesa and stepped cliff; the long low plateau only where it can reach
  // the stepped cliff (b) is used sparingly: rows of its tiers read as a blocky staircase
  const pickKind = (need: number): Kind => { const v = r(); return need > 50 ? (v < 0.8 ? 'c' : 'b') : v < 0.55 ? 'a' : v < 0.7 ? 'b' : 'c'; };
  const q = new Quaternion();
  const up = new Vector3(0, 1, 0);
  // the glacier sun's bearing (sky/presets GLACIER_SUN, x/z only): nothing tall may stand in front of it
  const sun = new Vector3(0.42, 0, -1).normalize();
  const add = (kind: Kind, x: number, z: number, topY0: number, faceX: number, faceZ: number, far: number) => {
    const k = KINDS[kind];
    let topY = topY0;
    const sc0 = k.w * (0.8 + r() * 0.5) * far;
    // on the valley floor (the track runs on raised snow tables 30-100 m above it): the suggested size,
    // grown (at most 3.2x) where the valley is too deep for a 1.8x stretch, so the top reaches the height asked
    const base = floor - 2;
    const need = topY - base;
    if (need < 6) return;
    const sc = need / (k.h * sc0) > 1.8 ? Math.min(need / (k.h * 1.8), sc0 * 3.2) : sc0;
    const sy = Math.min(2.2, Math.max(0.7, need / (k.h * sc)));
    topY = base + k.h * sc * sy;
    const rad = sc * Math.max(1, k.d) * 0.6;
    if (!clear(x, z, rad)) return;
    // seen from the track sample it belongs to: skip it if it rises into the low sun
    const dx = x - faceX, dz = z - faceZ, dist = Math.hypot(dx, dz);
    if ((dx * sun.x + dz * sun.z) / dist > 0.94 && topY > trackY + dist * 0.03) return;
    const yaw = Math.atan2(faceX - x, faceZ - z) + (r() - 0.5) * 0.7;
    q.setFromAxisAngle(up, yaw);
    out.push({ kind, m: new Matrix4().compose(new Vector3(x, base, z), q, new Vector3(sc, sc * sy, sc)) });
    placed.push({ x, z, rad });
  };
  let trackY = 0;

  // the open sides of the downhill, obstacle and fish stretches
  const open = (t: SideTerrain | undefined) => !!t && t.type !== 'icewall';
  for (const kind of ['downhill', 'obstacles', 'fish'] as const) {
    const terr = path.data.terrain[kind] as { left?: SideTerrain; right?: SideTerrain } | undefined;
    for (const sp of spansOf(path, kind)) {
      for (let s = sp.from + 6; s < sp.to; s += 24) {
        frameAt(path, s, f);
        const rh = new Vector3(f.r.x, 0, f.r.z).normalize();
        for (const side of [-1, 1]) {
          if (!open(side < 0 ? terr?.left : terr?.right)) continue;
          for (let n = 0; n < 2; n++) {
            const d = 80 + r() * 180;
            // ahead of this point as well as out to the side, so they sit 25-55 degrees off the view axis
            const along = d * (0.7 + r() * 0.9);
            const x = f.p.x + rh.x * side * d + f.t.x * along;
            const z = f.p.z + rh.z * side * d + f.t.z * along;
            // tops a little over the road (the snow table, its pines and the lip hide anything lower), the far
            // ones higher so they rise over the valley; they stand off to the side, never in the road's way
            trackY = f.p.y;
            const top = f.p.y + 4 + r() * 16 + (d > 150 ? 12 + r() * 18 : 0);
            add(pickKind(top - floor), x, z, top, f.p.x, f.p.z, d > 150 ? 1.35 : 1);
          }
        }
      }
    }
  }

  // the finish: behind the finish arch, on both sides of the view through it
  const end = path.s0 + path.length - 1;
  frameAt(path, end, f);
  const th = new Vector3(f.t.x, 0, f.t.z).normalize();
  const rh = new Vector3(f.r.x, 0, f.r.z).normalize();
  for (let n = 0; n < 12; n++) {
    const a = 70 + r() * 170;
    const side = n % 2 ? 1 : -1;
    const lat = side * (38 + r() * 110);
    const x = f.p.x + th.x * a + rh.x * lat, z = f.p.z + th.z * a + rh.z * lat;
    trackY = f.p.y;
    const top = f.p.y + 4 + r() * 18;
    add(pickKind(top - floor), x, z, top, f.p.x, f.p.z, a > 150 ? 1.3 : 1);
  }
  return out;
}

const KIND_NAMES: Record<Kind, string> = { a: 'glacier-cliff-a', b: 'glacier-cliff-b', c: 'glacier-cliff-c' };

function cliffMaterial(src: Material): Material {
  return softCliffLook(src);
}

export function GlacierCliffs({ path, seed = 41 }: { path: TrackPath; seed?: number }) {
  const camera = useThree((s) => s.camera);
  const g = useMemo(() => { const gr = new Group(); gr.name = 'glacier-cliffs'; return gr; }, []);
  const st = useMemo(() => ({ n: 0, sets: [] as LodInstances[], built: false }), []);
  useEffect(() => () => { for (const s of st.sets) s.dispose(); st.sets = []; st.built = false; }, [st, path, seed]);
  useFrame(() => {
    st.n++;
    // built after a few frames, off the first (busy) frame of the scene
    if (!st.built && st.n > 4) {
      st.built = true;
      st.sets = buildCliffs(g, glacierCliffLayout(path, seed));
      freezeStatic(g);
    }
    if (st.built && st.n % 3 === 0) for (const s of st.sets) s.update(camera.position);
  });
  return <primitive object={g} />;
}

function buildCliffs(g: Group, layout: CliffPlacement[]): LodInstances[] {
  const sets: LodInstances[] = [];
  for (const kind of ['a', 'b', 'c'] as const) {
    const mats = layout.filter((p) => p.kind === kind).map((p) => p.m);
    if (!mats.length) continue;
    const hero = getModel(KIND_NAMES[kind]);
    const near: LodPart[] = hero.parts.map((p) => ({ geometry: p.geometry, material: cliffMaterial(p.material) }));
    const far = lodParts(near, getModel(`${KIND_NAMES[kind]}-lod1`));
    // ranges are divided by sqrt(scale) inside LodInstances: ~25 m wide pieces keep the hero to ~150 m
    sets.push(new LodInstances(g, mats, near, far, { near: 30, far: 450, shadow: 0 }));
  }
  return sets;
}
