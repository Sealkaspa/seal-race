/**
 * Dash panels: glowing Kaspa-teal chevron strips on the road, one instanced draw for the whole track.
 * The chevrons scroll forward (a texture offset), so the panel reads as "go faster" from far away. No model.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import { CanvasTexture, DoubleSide, InstancedMesh, Matrix4, MeshBasicMaterial, PlaneGeometry, RepeatWrapping, SRGBColorSpace } from 'three';
import { LANE_W } from '../trackPath';

function chevronTexture(): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128; c.height = 256;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, 128, 256);
  // a solid Kaspa-teal panel (it must read on white snow), darker edges, bright chevrons pointing up (forward)
  const grd = g.createLinearGradient(0, 0, 128, 0);
  grd.addColorStop(0, 'rgba(8,120,118,0.0)'); grd.addColorStop(0.08, 'rgba(10,150,145,0.92)'); grd.addColorStop(0.5, 'rgba(24,200,188,0.95)'); grd.addColorStop(0.92, 'rgba(10,150,145,0.92)'); grd.addColorStop(1, 'rgba(8,120,118,0.0)');
  g.fillStyle = grd; g.fillRect(0, 0, 128, 256);
  g.strokeStyle = 'rgba(255,255,255,1)'; g.lineWidth = 20; g.lineCap = 'round'; g.lineJoin = 'round';
  g.shadowColor = 'rgba(160,255,245,0.9)'; g.shadowBlur = 10;
  for (const y of [70, 198]) { g.beginPath(); g.moveTo(24, y + 32); g.lineTo(64, y - 16); g.lineTo(104, y + 32); g.stroke(); }
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.wrapT = RepeatWrapping;
  t.repeat.set(1, 1.5);
  return t;
}

/** `matrices`: each panel's base frame on the road (from Items.tsx baseMatrix: x = -right, y = up, z = forward). */
export function DashPanels({ matrices }: { matrices: Matrix4[] }) {
  const setup = useMemo(() => {
    const geo = new PlaneGeometry(LANE_W * 0.82, 3.2);
    geo.rotateX(-Math.PI / 2); // flat on the road; the texture's up now points backward...
    geo.rotateY(Math.PI); // ...so turn it to point forward
    geo.translate(0, 0.04, 0);
    const tex = chevronTexture();
    // one pass (forceSinglePass): flat on the road, the panels never overlap themselves, and three's back-then-front
    // passes for a transparent double-sided material flipped the program twice per draw
    const mat = new MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, forceSinglePass: true });
    mat.toneMapped = false;
    const mesh = new InstancedMesh(geo, mat, matrices.length);
    matrices.forEach((m, i) => mesh.setMatrixAt(i, m));
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    mesh.name = 'dash-panels';
    return { mesh, tex, geo, mat };
  }, [matrices]);
  useEffect(() => () => { setup.geo.dispose(); setup.mat.dispose(); setup.tex.dispose(); setup.mesh.dispose(); }, [setup]);
  useFrame((st) => { setup.tex.offset.y = -((st.clock.elapsedTime * 1.6) % 1); });
  return matrices.length ? <primitive object={setup.mesh} /> : null;
}
