/**
 * The mega ramps, bent to the road (a straight 12 m box drifted up to 0.46 m sideways
 * and sank or floated ~0.2 m on curved road). Each ramp is its own copy of the model with every vertex placed along the
 * track: model z (-1 run-up start .. 0 lip) becomes distance along the road ending at the item's s, model x the
 * lateral offset from the ramp's centre, model y the height over the road. So the ramp follows curves, slopes and
 * banking exactly, and the seal's ride (Seals.tsx rampUnder, the same s) matches it.
 */
import { useEffect, useMemo } from 'react';
import { BufferAttribute, BufferGeometry, Float32BufferAttribute, Group, Mesh, Vector3 } from 'three';
import type { TrackItem } from '@kasseal/seal-race-sim';
import { getModel } from '../models/ModelLibrary';
import { frameAt, makeFrame } from '../trackPath';
import type { TrackPath } from '../trackPath';
import { MEGA_RAMP, megaRampWidth } from './megaRamp';
import { LANE_W } from '../trackPath';

function bend(src: BufferGeometry, path: TrackPath, lipS: number, lat: number, width: number): BufferGeometry {
  const g = src.clone();
  const p = src.getAttribute('position');
  const n = src.getAttribute('normal');
  const sx = width / MEGA_RAMP.unitW, sy = MEGA_RAMP.lip / MEGA_RAMP.unitH, sz = MEGA_RAMP.len;
  const pos = new Float32Array(p.count * 3);
  const nor = n ? new Float32Array(n.count * 3) : null;
  const f = makeFrame();
  const v = new Vector3(), w = new Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    frameAt(path, lipS + v.z * sz, f);
    // the model's +x is the road's left (-r), as in the straight placement it replaces
    w.copy(f.p).addScaledVector(f.r, lat - v.x * sx).addScaledVector(f.u, v.y * sy);
    w.toArray(pos, i * 3);
    if (n && nor) {
      v.fromBufferAttribute(n, i);
      w.set(0, 0, 0).addScaledVector(f.r, -v.x / sx).addScaledVector(f.u, v.y / sy).addScaledVector(f.t, v.z / sz).normalize();
      w.toArray(nor, i * 3);
    }
  }
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  if (nor) g.setAttribute('normal', new BufferAttribute(nor, 3));
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

export function MegaRamps({ path, ramps, at }: { path: TrackPath; ramps: TrackItem[]; at: (item: TrackItem) => { s: number; lat: number } }) {
  const group = useMemo(() => {
    const gr = new Group();
    gr.name = 'mega-ramps';
    if (ramps.length === 0) return gr;
    const model = getModel('mega-ramp');
    for (const r of ramps) {
      const { s, lat } = at(r);
      for (const part of model.parts) {
        const m = new Mesh(bend(part.geometry, path, s, lat, megaRampWidth(r.lanes.length, LANE_W)), part.material);
        m.castShadow = false;
        m.receiveShadow = true;
        m.name = 'mega-ramp';
        gr.add(m);
      }
    }
    return gr;
  }, [path, ramps, at]);
  // the bent geometries are this race's own (the materials are the library's)
  useEffect(() => () => { group.traverse((o) => { if ((o as Mesh).isMesh) (o as Mesh).geometry.dispose(); }); }, [group]);
  return <primitive object={group} />;
}
