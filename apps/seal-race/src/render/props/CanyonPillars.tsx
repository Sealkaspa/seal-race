/**
 * The canyon ice pillar (`canyon-ice-pillar`, 1 unit wide, 1.367 tall,
 * best face +Z) wherever Ice Canyon stands a pillar: the rule props (the icicle chamber,
 * the lake, the finish cavern) and the stacked column in the middle of the zigzag
 * spiral. One LodInstances (hero near, -lod1 far, frustum culled, re-sorted
 * every 3 frames); only the nearest few cast a shadow. Material: PROPS'
 * `iceLook` (no transmission, glowing teal cracks, fresnel rim).
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { AdditiveBlending, BufferGeometry, CanvasTexture, Color, Float32BufferAttribute, Group, Points, PointsMaterial, Quaternion, Vector3 } from 'three';
import type { Matrix4 } from 'three';
import { getModel } from '../models/ModelLibrary';
import { LodInstances, lodParts } from './lodInstances';
import type { LodPart } from './lodInstances';
import { iceLook } from './iceLook';

/** A soft additive teal glow texture (radial). */
function glowTexture(): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const gr = g.createRadialGradient(32, 32, 1, 32, 32, 32);
  gr.addColorStop(0, 'rgba(160,255,245,0.9)');
  gr.addColorStop(0.35, 'rgba(70,230,220,0.35)');
  gr.addColorStop(1, 'rgba(40,200,210,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 64, 64);
  return new CanvasTexture(c);
}

/** `glow`: a soft teal light round each column's foot and shaft (the ice cathedral), one Points draw. */
export function CanyonPillars({ matrices, glow = false }: { matrices: Matrix4[]; glow?: boolean }) {
  const camera = useThree((s) => s.camera);
  const setup = useMemo(() => {
    const g = new Group();
    g.name = 'canyon-pillars';
    const near: LodPart[] = getModel('canyon-ice-pillar').parts.map((p) => ({
      geometry: p.geometry,
      material: iceLook(p.material, { key: 'canyon-pillar', transmission: 0, cracks: 0.5, rim: 0.6 }),
    }));
    const far = lodParts(near, getModel('canyon-ice-pillar-lod1'));
    // ranges are divided by sqrt(scale): ~5 m pillars keep the hero to ~65 m, shadows to ~30 m
    const lod = new LodInstances(g, matrices, near, far, { near: 30, far: 260, shadow: 14 });
    if (glow && matrices.length) {
      const pos: number[] = [];
      const p = new Vector3(), q = new Quaternion(), sc = new Vector3(), up = new Vector3();
      for (const m of matrices) {
        m.decompose(p, q, sc);
        up.set(0, 1, 0).applyQuaternion(q);
        const h = 1.367 * sc.y;
        for (const k of [0.12, 0.45, 0.8]) pos.push(p.x + up.x * h * k, p.y + up.y * h * k, p.z + up.z * h * k);
      }
      const geo = new BufferGeometry();
      geo.setAttribute('position', new Float32BufferAttribute(pos, 3));
      const pts = new Points(geo, new PointsMaterial({ map: glowTexture(), size: 14, sizeAttenuation: true, transparent: true, depthWrite: false, blending: AdditiveBlending, color: new Color('#5ff0e6').multiplyScalar(1.4), toneMapped: false }));
      pts.name = 'pillar-glow';
      pts.renderOrder = 3;
      g.add(pts);
    }
    return { g, lod };
  }, [matrices, glow]);
  useEffect(() => () => setup.lod.dispose(), [setup]);
  const tick = useMemo(() => ({ n: 0 }), []);
  useFrame(() => { if (tick.n++ % 3 === 0) setup.lod.update(camera.position); });
  return <primitive object={setup.g} />;
}
