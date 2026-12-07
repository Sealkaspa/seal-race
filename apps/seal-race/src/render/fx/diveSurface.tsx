/**
 * the underwater tube: the bright rippled water surface seen from INSIDE the underwater tube. One strip per dive branch at
 * the lake's surface above it (just under the lake ice there), drawn only when the
 * camera is below it: a bright sheet with moving caustic ripples, brightest straight above. It is also the bright
 * underside the seal surfaces through at the exit (the lake ice and road undersides read as a dark navy
 * slab). Two draws per branch, no
 * textures; on LOW a single sine layer.
 */
import { useEffect, useMemo } from 'react';
import { BufferGeometry, DoubleSide, Float32BufferAttribute, Group, Mesh, ShaderMaterial } from 'three';
import { frameAt, makeFrame, ROUTE_BASE } from '../trackPath';
import type { TrackPath } from '../trackPath';
import { LOOK_TIME } from '../look/materials';
import { profile } from '../look/quality';

/**
 * One sheet per dive branch and level: 'lake' just under the lake ice (CanyonEnv lays it 0.55 m below the road),
 * wide and centred on the tube; 'road' just under the snow road, road-wide and centred on the MAIN track, so the
 * road's dark underside the seal surfaces through at the exit hole is covered too while the camera climbs past
 * the lake ice level.
 */
const LEVELS = [{ dy: -0.6, half: 24, onMain: false }, { dy: -0.05, half: 7, onMain: true }] as const;

function strip(path: TrackPath, id: number, len: number, fromS: number, toS: number, lv: (typeof LEVELS)[number]): BufferGeometry {
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  const f = makeFrame(), m = makeFrame();
  let n = 0;
  for (let l = 0; l <= len; l += 3) {
    frameAt(path, id * ROUTE_BASE + l, f);
    frameAt(path, fromS + ((toS - fromS) * l) / len, m);
    const y = m.p.y + lv.dy;
    const c = lv.onMain ? m : f;
    for (const side of [-1, 1]) {
      pos.push(c.p.x + c.r.x * side * lv.half, y, c.p.z + c.r.z * side * lv.half);
      uv.push(side, l);
    }
    if (n > 0) { const a = (n - 1) * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
    n++;
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

function surfaceMaterial(lite: boolean, keep: number): ShaderMaterial {
  return new ShaderMaterial({
    name: 'dive-surface',
    uniforms: { uTime: LOOK_TIME },
    vertexShader: /* glsl */ `
      varying vec2 vUv; varying vec3 vW;
      void main() { vUv = uv; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: /* glsl */ `
      uniform float uTime; varying vec2 vUv; varying vec3 vW;
      void main() {
        // both levels draw until the camera is out at road height
        if (cameraPosition.y > vW.y + ${keep.toFixed(2)}) discard;
        vec2 p = vec2(vUv.x * 7.0, vUv.y * 0.55);
        float r = sin(p.x * 1.7 + sin(p.y * 1.3 + uTime * 0.9) * 1.8) * sin(p.y * 2.1 - uTime * 0.7 + sin(p.x * 0.9) * 1.4);
        ${lite ? '' : 'r = r * 0.65 + 0.35 * sin(p.x * 3.3 - uTime * 1.1 + p.y * 0.7) * sin(p.y * 3.9 + uTime * 0.8);'}
        float c = smoothstep(0.45, 0.95, abs(r));
        float edge = 1.0 - smoothstep(0.55, 1.0, abs(vUv.x));
        // an opaque-ish sheet, not additive: from below it must hide the snow road's dark underside, which the
        // seal surfaces through at the exit hole (additive, the road read as a navy band through it)
        vec3 col = vec3(0.42, 0.82, 0.78) + vec3(0.5, 0.55, 0.45) * c;
        gl_FragColor = vec4(col, 0.94 * edge);
      }`,
    transparent: true, depthWrite: false, side: DoubleSide,
  });
}

export function DiveSurface({ path }: { path: TrackPath }) {
  const g = useMemo(() => {
    const grp = new Group();
    grp.name = 'dive-surface';
    const lite = profile().tier === 'low';
    for (const lv of LEVELS) {
      // the road sheet stays until the camera is well above the road (hidden under the road from above, and the
      // camera never sees the road's underside on the frame it crosses)
      const mat = surfaceMaterial(lite, lv.onMain ? 0.6 : -lv.dy);
      for (const b of path.branches) {
        if (b.kind !== 'dive') continue;
        const mesh = new Mesh(strip(path, b.id, b.length, b.fromS, b.toS, lv), mat);
        mesh.renderOrder = 2;
        grp.add(mesh);
      }
    }
    return grp;
  }, [path]);
  useEffect(() => () => { g.traverse((o) => { const m = o as Mesh; if (m.isMesh) { m.geometry.dispose(); (m.material as ShaderMaterial).dispose(); } }); }, [g]);
  return <primitive object={g} />;
}
