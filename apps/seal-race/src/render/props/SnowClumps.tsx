/**
 * Small snow clumps along the road's edges (outside the outer lanes, never on a racing line): lumps of
 * packed snow and loose crumbs so the floor near the berms is not one flat sheet. One instanced draw,
 * scaled by the tier's prop density. Visual only (the sim knows nothing of them).
 */
import { useEffect, useMemo } from 'react';
import { IcosahedronGeometry, InstancedMesh, Matrix4, Quaternion, Vector3 } from 'three';
import { MAT, variant } from '../look/materials';
import { profile } from '../look/quality';
import { frameAt, halfWidthAt, makeFrame } from '../trackPath';
import type { TrackPath } from '../trackPath';
import { hash01 } from '../trackGeometry';

/** Lumpy, slightly flattened ball (one shared geometry). */
function clumpGeometry(): IcosahedronGeometry {
  const g = new IcosahedronGeometry(1, 2);
  const p = g.getAttribute('position');
  const v = new Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const n = 1 + 0.16 * Math.sin(v.x * 5.1 + v.z * 3.3) * Math.cos(v.y * 4.2 - v.x * 2.0);
    v.multiplyScalar(n);
    v.y = v.y * 0.55 - 0.18;
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g.computeVertexNormals();
  return g;
}

export function SnowClumps({ path, from = 20, every = 4.2 }: { path: TrackPath; from?: number; every?: number }) {
  const mesh = useMemo(() => {
    const density = profile().propDensity;
    const f = makeFrame();
    const mats: Matrix4[] = [];
    const q = new Quaternion(), qy = new Quaternion(), m = new Matrix4(), pos = new Vector3(), sc = new Vector3(), basis = new Matrix4();
    const up = new Vector3(0, 1, 0);
    let i = 0;
    for (let s = from; s < path.length - 40; s += every * (0.6 + 0.8 * hash01(i * 3.1 + 1)) / density, i++) {
      for (const side of [-1, 1] as const) {
        if (hash01(i * 7.7 + side * 1.3) < 0.35) continue;
        frameAt(path, s, f);
        const half = halfWidthAt(s);
        const lat = side * (half - 0.25 - 0.55 * hash01(i * 2.3 + side));
        pos.copy(f.p).addScaledVector(f.r, lat).addScaledVector(f.u, 0.02);
        basis.makeBasis(f.r, f.u, f.t.clone().negate());
        q.setFromRotationMatrix(basis);
        qy.setFromAxisAngle(up, hash01(i * 5.3 + side) * Math.PI * 2);
        q.multiply(qy);
        // mostly crumbs, now and then a bigger lump; a few come in pairs
        const big = hash01(i * 1.9 + side * 4.4);
        const r = big > 0.85 ? 0.28 + 0.14 * big : 0.08 + 0.12 * big;
        sc.set(r * (1 + 0.4 * hash01(i + side)), r, r * (1 + 0.3 * hash01(i * 4 + side)));
        mats.push(m.compose(pos, q, sc).clone());
        if (big > 0.6) {
          pos.addScaledVector(f.t, 0.35 + r).addScaledVector(f.r, -side * 0.18);
          sc.multiplyScalar(0.55);
          mats.push(m.compose(pos, q, sc).clone());
        }
      }
    }
    const im = new InstancedMesh(clumpGeometry(), variant(MAT.snow, {}), mats.length);
    mats.forEach((mm, k) => im.setMatrixAt(k, mm));
    im.instanceMatrix.needsUpdate = true;
    im.computeBoundingSphere();
    im.receiveShadow = true;
    im.name = 'snow-clumps';
    return im;
  }, [path, from, every]);
  useEffect(() => () => { mesh.geometry.dispose(); mesh.dispose(); }, [mesh]);
  return <primitive object={mesh} />;
}
