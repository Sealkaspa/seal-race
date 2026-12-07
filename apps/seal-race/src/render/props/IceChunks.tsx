/**
 * Ice chunks (the `ice-chunk-{boulder,shard,slab,cluster}`, each 1 unit wide on X, base at y = 0)
 * scattered on Ice Canyon, seeded and fixed per track. Decoration only: never on the racing lanes, always
 * beyond the curb (at least 1 m past the road edge plus the curb band).
 *  - Lake edges: mostly Slabs, tilted and half sunk into the frozen water's edge as if the ice
 *    broke up, mixed with Clusters, in groups of 3-6.
 *  - Canyon floor: Boulders and Shards at the wall foot, in groups of 2-4 (more on the widest floors), only
 *    where the floor between the curb and the wall is at least 1.5 m wide (start pads, the finish cavern).
 * Sizes relative to the Boulder (Shard 0.67, Slab 1.22, Cluster 0.79), the Boulder 0.6-1.5 m; each piece
 * gets a random yaw, +-25 % scale, +-8 deg tilt and is sunk 5-10 % (slabs much more at the water).
 * Look: the baked texture with a pale-aqua fresnel rim (iceLook, no transmission); faint teal crack glow
 * on Shards and Clusters. One LodInstances per type, nothing drawn beyond ~60 m.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Euler, Group, Matrix4, Quaternion, Vector3 } from 'three';
import { getModel } from '../models/ModelLibrary';
import { frameAt, halfWidthAt, makeFrame } from '../trackPath';
import type { SideTerrain, TrackPath } from '../trackPath';
import { LodInstances } from './lodInstances';
import type { LodPart } from './lodInstances';
import { iceLook } from './iceLook';

type Chunk = 'boulder' | 'shard' | 'slab' | 'cluster';
const REL: Record<Chunk, number> = { boulder: 1.0, shard: 0.67, slab: 1.22, cluster: 0.79 };
/** Model heights (units) at width 1. */
const HEIGHT: Record<Chunk, number> = { boulder: 0.726, shard: 1.38, slab: 0.21, cluster: 0.762 };
const BERM_OUT = 1.9;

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

export function iceChunkLayout(path: TrackPath, seed = 61): Record<Chunk, Matrix4[]> {
  const r = rng(seed);
  const out: Record<Chunk, Matrix4[]> = { boulder: [], shard: [], slab: [], cluster: [] };
  const f = makeFrame();
  const q = new Quaternion(), e = new Euler();
  const put = (kind: Chunk, s: number, lat: number, h: number, sink: number, tilt: number) => {
    frameAt(path, s, f);
    const size = (0.6 + r() * 0.5) * REL[kind] * (0.75 + r() * 0.5);
    q.setFromRotationMatrix(new Matrix4().makeBasis(f.r.clone().negate(), f.u, f.t));
    q.multiply(new Quaternion().setFromEuler(e.set((r() - 0.5) * 2 * tilt, r() * Math.PI * 2, (r() - 0.5) * 2 * tilt)));
    const p = f.p.clone().addScaledVector(f.r, lat).addScaledVector(f.u, h - HEIGHT[kind] * size * sink);
    out[kind].push(new Matrix4().compose(p, q.clone(), new Vector3(size, size, size)));
  };
  const deg = Math.PI / 180;
  for (const sp of path.spans) {
    const t = path.data.terrain[sp.kind] as { left?: SideTerrain; right?: SideTerrain } | undefined;
    if (!t || sp.kind === 'obstacles') continue; // the icicle chamber is PROPS' ice tube
    for (const side of [-1, 1]) {
      const st = side < 0 ? t.left : t.right;
      if (!st) continue;
      const lake = st.type === 'lake' || st.type === 'pool';
      const wall = st.type === 'wall' || st.type === 'cavern';
      if (!lake && !wall) continue;
      for (let s = sp.from + 4 + r() * 10; s < sp.to - 3; s += (lake ? 14 : 11) + r() * 12) {
        const hw = halfWidthAt(s);
        const edge = hw + BERM_OUT + 1.0;
        if (lake) {
          // ice broken up at the water's edge: slabs (tilted, half sunk) with a few clusters
          const n = 3 + Math.floor(r() * 4);
          for (let k = 0; k < n; k++) {
            const slab = r() < 0.72;
            put(slab ? 'slab' : 'cluster', s + (r() - 0.5) * 6, side * (edge + 0.3 + r() * 3.2), -0.55, slab ? 0.45 + r() * 0.15 : 0.08, slab ? 22 * deg : 8 * deg);
          }
        } else {
          // the wall foot: boulders and shards, denser on tight curves
          const shoulderEnd = hw + BERM_OUT + (st.shoulder ?? 2);
          const space = shoulderEnd - edge;
          // only where the floor is wide enough to be seen (start pads, the cavern, wide corners); the thin strip
          // between the curb and a canyon wall hides them
          if (space < 1.5) continue;
          const n = 2 + Math.floor(r() * 3) + (space > 6 ? 2 : 0);
          for (let k = 0; k < n; k++) {
            const kind: Chunk = r() < 0.6 ? 'boulder' : 'shard';
            put(kind, s + (r() - 0.5) * 4, side * (edge + r() * space), -0.3, 0.05 + r() * 0.05, 8 * deg);
          }
        }
      }
    }
  }
  return out;
}

const NAMES: Record<Chunk, string> = { boulder: 'ice-chunk-boulder', shard: 'ice-chunk-shard', slab: 'ice-chunk-slab', cluster: 'ice-chunk-cluster' };

export function IceChunks({ path, seed = 61 }: { path: TrackPath; seed?: number }) {
  const camera = useThree((s) => s.camera);
  const setup = useMemo(() => {
    const g = new Group();
    g.name = 'ice-chunks';
    const layout = iceChunkLayout(path, seed);
    const sets: LodInstances[] = [];
    for (const kind of Object.keys(NAMES) as Chunk[]) {
      if (!layout[kind].length) continue;
      const glow = kind === 'shard' || kind === 'cluster';
      const near: LodPart[] = getModel(NAMES[kind]).parts.map((p) => ({
        geometry: p.geometry,
        material: iceLook(p.material, { key: `ice-chunk${glow ? '-glow' : ''}`, transmission: 0, cracks: glow ? 0.35 : 0, rim: 0.4 }),
      }));
      // full model to 60 m, nothing beyond (they are small; no far copy needed)
      sets.push(new LodInstances(g, layout[kind], near, near, { near: 60, far: 60, shadow: 20 }));
    }
    return { g, sets };
  }, [path, seed]);
  useEffect(() => () => { for (const s of setup.sets) s.dispose(); }, [setup]);
  const tick = useMemo(() => ({ n: 0 }), []);
  useFrame(() => { if (tick.n++ % 3 === 0) for (const s of setup.sets) s.update(camera.position); });
  return <primitive object={setup.g} />;
}
