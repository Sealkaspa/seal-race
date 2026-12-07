/**
 * Glowing ice crystals: they replace the lanterns along the ice tunnel and
 * the underwater tube. The `ice-crystal-spikes` at about knee
 * height to the seal (0.15-0.35x), a cluster every 3-6 m along each edge, set
 * a little into the curb / wall, random yaw, scale and a lean up to 10 deg;
 * every 3rd-4th spot is a group of 2-3.
 *
 * Glow: teal #5FFBF1 rising toward the tips (smoothstep(0.4, 1.0) of the
 * normalised height), bright enough to bloom, with a slow pulse (0.7-1.0, a
 * 2-4 s period) whose phase and period come from each instance's position
 * (hashed in the shader), so the LOD re-sorting never changes it.
 * Draws: LodInstances (hero within ~25 m, the -lod1 to 60 m, nothing beyond),
 * no shadows.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Euler, Group, Matrix4, Quaternion, Vector3 } from 'three';
import type { Material, MeshStandardMaterial, WebGLProgramParametersWithUniforms } from 'three';
import { getModel } from '../models/ModelLibrary';
import { LOOK_TIME } from '../look/materials';
import { LodInstances, lodParts } from './lodInstances';
import type { LodPart } from './lodInstances';
import { lodRange, lodRangeFor } from './lodRanges';
import { propProfile } from './materials';

/** Height of the crystal model in its own units (base at y = 0). */
const CRYSTAL_H = 1.222;

const cache = new WeakMap<Material, Material>();
function glowMaterial(src: Material): Material {
  const hit = cache.get(src);
  if (hit) return hit;
  const m = (src as MeshStandardMaterial).clone();
  m.name = 'crystal/glow';
  m.roughness = Math.min(m.roughness, 0.25);
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vCrH;\nvarying float vCrPh;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vCrH = position.y / ${CRYSTAL_H.toFixed(3)};
        #ifdef USE_INSTANCING
          vCrPh = fract(sin(dot(instanceMatrix[3].xyz, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
        #else
          vCrPh = 0.0;
        #endif`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nvarying float vCrH;\nvarying float vCrPh;')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        {
          float period = 2.0 + 2.0 * fract(vCrPh * 7.31);
          float pulse = 0.7 + 0.3 * (0.5 + 0.5 * sin(uTime * 6.2832 / period + vCrPh * 6.2832));
          totalEmissiveRadiance += vec3(0.373, 0.984, 0.945) * smoothstep(0.4, 1.0, vCrH) * pulse * 2.4;
        }`);
  };
  m.customProgramCacheKey = () => 'crystal-glow';
  cache.set(src, m);
  return m;
}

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

/**
 * Crystal clusters along an edge: `at(d)` gives the base point, up and along vectors at distance d along
 * the edge (or null to skip). Spots every 3-6 m; every 3rd-4th spot gets 2-3 crystals.
 */
export function crystalRow(length: number, at: (d: number) => { p: Vector3; up: Vector3; along: Vector3 } | null, seed: number, scaleMul = 1): Matrix4[] {
  const r = rng(seed);
  const out: Matrix4[] = [];
  const q = new Quaternion(), e = new Euler(), qBase = new Quaternion(), m4 = new Matrix4();
  let spot = 0;
  for (let d = r() * 3; d < length; d += 3 + r() * 3, spot++) {
    const a = at(d);
    if (!a) continue;
    const side = new Vector3().crossVectors(a.up, a.along).normalize();
    qBase.setFromRotationMatrix(m4.makeBasis(side, a.up, a.along));
    const n = spot % (3 + Math.floor(r() * 2)) === 0 ? 2 + Math.floor(r() * 2) : 1;
    for (let k = 0; k < n; k++) {
      e.set((r() - 0.5) * 0.35, r() * Math.PI * 2, (r() - 0.5) * 0.35);
      q.copy(qBase).multiply(new Quaternion().setFromEuler(e));
      const sc = (0.15 + r() * 0.2) * scaleMul;
      // a group spreads a little along the edge; each is sunk a touch into the curb
      const p = a.p.clone().addScaledVector(a.along, k ? (r() - 0.5) * 0.7 : 0).addScaledVector(a.up, -0.04);
      out.push(new Matrix4().compose(p, q, new Vector3(sc, sc, sc)));
    }
  }
  return out;
}

export function GlowCrystals({ matrices }: { matrices: Matrix4[] }) {
  const camera = useThree((s) => s.camera);
  const setup = useMemo(() => {
    const g = new Group();
    g.name = 'glow-crystals';
    const near: LodPart[] = getModel('ice-crystal-spikes').parts.map((p) => ({ geometry: p.geometry, material: glowMaterial(p.material) }));
    const far = lodParts(near, getModel('ice-crystal-spikes-lod1'));
    const r = lodRange('glow-crystals', 'high');
    const lod = new LodInstances(g, matrices, near, far, { near: r.near, far: r.far, shadow: r.shadow });
    return { g, lod };
  }, [matrices]);
  useEffect(() => () => setup.lod.dispose(), [setup]);
  const tick = useMemo(() => ({ n: 0 }), []);
  useFrame(() => {
    const P = propProfile();
    if (tick.n++ % P.lodResortEvery !== 0) return;
    const r = lodRangeFor('glow-crystals', P);
    setup.lod.setRanges(r.near, r.far, r.shadow);
    setup.lod.update(camera.position);
  });
  return <primitive object={setup.g} />;
}
