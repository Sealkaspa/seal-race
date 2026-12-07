/**
 * Light shafts as cheap volumetric cards (no screen-space pass): open cones
 * with an additive, view-angle-faded shader (MAT.shaftCold / MAT.shaftWarm),
 * merged into one draw call per material, plus (High only) dust motes that
 * drift slowly through the light.
 *
 * `TunnelShafts` fills sections of the track with slanted shafts falling
 * from above toward the road (the ice tunnel, the canyon overview canyon light).
 * `TrackShafts` picks the right layout for a track (glacier or canyon).
 * `LightShafts` places arbitrary shafts for anyone who needs them.
 */
import { useEffect, useMemo } from 'react';
import {
  AdditiveBlending, Color, CylinderGeometry, Group, InstancedBufferAttribute, InstancedBufferGeometry, Matrix4, Mesh,
  PlaneGeometry, Quaternion, ShaderMaterial, Vector3,
} from 'three';
import type { BufferGeometry } from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { SectionKind } from '../../game/sim';
import { frameAt, makeFrame, spansOf } from '../trackPath';
import type { TrackPath } from '../trackPath';
import { hash01 } from '../trackGeometry';
import { LOOK_TIME, MAT } from './materials';
import { useLookQuality } from './quality';
import type { LookTrack } from './Lighting';

export interface ShaftSpec {
  /** Where the light enters (top of the shaft). */
  from: Vector3;
  /** Where it lands. */
  to: Vector3;
  /** Radius at the source / at the far end, metres. */
  r0?: number;
  r1?: number;
  warm?: boolean;
  /** Brightness multiplier (default 1). */
  strength?: number;
}

let shaftGeo: CylinderGeometry | null = null;
function unitShaft(): CylinderGeometry {
  if (shaftGeo) return shaftGeo;
  // unit-height open tube, UV v = 0 at the top (scaled and tapered per shaft)
  const g = new CylinderGeometry(1, 1, 1, 18, 1, true);
  g.translate(0, -0.5, 0);
  const uv = g.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
  shaftGeo = g;
  return g;
}

const strengthMats = new Map<string, ShaderMaterial>();
function shaftMat(warm: boolean, strength: number): ShaderMaterial {
  const key = `${warm ? 'w' : 'c'}${strength.toFixed(2)}`;
  let m = strengthMats.get(key);
  if (!m) {
    m = (warm ? MAT.shaftWarm : MAT.shaftCold).clone();
    m.uniforms.uTime = (warm ? MAT.shaftWarm : MAT.shaftCold).uniforms.uTime!;
    m.uniforms.uStrength!.value = 0.4 * strength;
    strengthMats.set(key, m);
  }
  return m;
}

const tmpM = new Matrix4();
const tmpQ = new Quaternion();
const DOWN = new Vector3(0, -1, 0);

/** One shaft's geometry in world space (strength baked into a vertex-free scale of the material key). */
function shaftGeometry(s: ShaftSpec): BufferGeometry {
  const dir = new Vector3().subVectors(s.to, s.from);
  const len = dir.length();
  dir.normalize();
  const g = unitShaft().clone();
  const p = g.getAttribute('position');
  const r0 = s.r0 ?? 0.6, r1 = s.r1 ?? 2.2;
  for (let i = 0; i < p.count; i++) {
    const t = -p.getY(i); // 0 top .. 1 bottom
    const r = r0 + (r1 - r0) * t;
    p.setXYZ(i, p.getX(i) * r, -t * len, p.getZ(i) * r);
  }
  g.computeVertexNormals();
  tmpQ.setFromUnitVectors(DOWN, dir);
  tmpM.compose(s.from, tmpQ, new Vector3(1, 1, 1));
  g.applyMatrix4(tmpM);
  return g;
}

// ---- dust motes drifting in the light (High) --------------------------------

const MOTE_VERT = /* glsl */ `
attribute vec3 aFrom;
attribute vec3 aTo;
attribute vec4 aR; // r0, r1, seed, unused
uniform float uTime;
varying float vA;
varying vec2 vUv;
float h(float n) { return fract(sin(n) * 43758.5453); }
void main() {
  vUv = uv;
  float seed = aR.z;
  // slow fall along the shaft, gentle swirl across it
  float t = fract(h(seed * 13.1) + uTime * (0.012 + h(seed * 3.7) * 0.02));
  vec3 axis = aTo - aFrom;
  vec3 side = normalize(cross(axis, vec3(0.31, 0.0, 0.95)));
  vec3 side2 = normalize(cross(axis, side));
  float r = mix(aR.x, aR.y, t) * sqrt(h(seed * 7.9)) * 0.8;
  float ang = h(seed * 5.3) * 6.2832 + uTime * 0.15;
  vec3 p = aFrom + axis * t + side * cos(ang) * r + side2 * sin(ang) * r;
  float tw = 0.55 + 0.45 * sin(uTime * (1.0 + h(seed) * 2.0) + seed * 40.0);
  vA = smoothstep(0.05, 0.25, t) * (1.0 - smoothstep(0.6, 0.95, t)) * tw;
  vec4 mv = viewMatrix * vec4(p, 1.0);
  float size = 0.035 + h(seed * 11.3) * 0.05;
  mv.xy += (uv - 0.5) * size;
  // fade out close to the camera (no big blurry dots on the lens) and far away
  float d = -mv.z;
  vA *= smoothstep(1.5, 4.0, d) * (1.0 - smoothstep(50.0, 90.0, d));
  gl_Position = projectionMatrix * mv;
}`;

const MOTE_FRAG = /* glsl */ `
uniform vec3 uColor;
varying float vA;
varying vec2 vUv;
void main() {
  float r = length(vUv - 0.5) * 2.0;
  float a = (1.0 - smoothstep(0.0, 1.0, r));
  gl_FragColor = vec4(uColor * a * a * vA, 1.0);
}`;

function buildMotes(shafts: ShaftSpec[], perShaft: number): Mesh | null {
  const n = shafts.length * perShaft;
  if (n === 0) return null;
  const base = new PlaneGeometry(1, 1);
  const g = new InstancedBufferGeometry();
  g.index = base.index;
  g.setAttribute('position', base.getAttribute('position'));
  g.setAttribute('uv', base.getAttribute('uv'));
  const from = new Float32Array(n * 3), to = new Float32Array(n * 3), r = new Float32Array(n * 4);
  let i = 0;
  for (const s of shafts) {
    for (let k = 0; k < perShaft; k++, i++) {
      from.set([s.from.x, s.from.y, s.from.z], i * 3);
      to.set([s.to.x, s.to.y, s.to.z], i * 3);
      r.set([s.r0 ?? 0.6, s.r1 ?? 2.2, i * 1.618 + 0.37, 0], i * 4);
    }
  }
  g.setAttribute('aFrom', new InstancedBufferAttribute(from, 3));
  g.setAttribute('aTo', new InstancedBufferAttribute(to, 3));
  g.setAttribute('aR', new InstancedBufferAttribute(r, 4));
  g.instanceCount = n;
  const m = new Mesh(g, new ShaderMaterial({
    vertexShader: MOTE_VERT, fragmentShader: MOTE_FRAG,
    uniforms: { uTime: LOOK_TIME, uColor: { value: new Color('#eafcff').multiplyScalar(1.6) } },
    transparent: true, depthWrite: false, blending: AdditiveBlending,
  }));
  m.frustumCulled = false;
  m.renderOrder = 19;
  m.name = 'shaft-motes';
  return m;
}

export function LightShafts({ shafts, motes }: { shafts: ShaftSpec[]; motes?: number }) {
  const q = useLookQuality();
  const perShaft = motes ?? (q.shaftMotes ? 14 : 0);
  const group = useMemo(() => {
    const g = new Group();
    g.name = 'light-shafts';
    // merge by material: one draw call per (warmth, strength) bucket
    const buckets = new Map<ShaderMaterial, BufferGeometry[]>();
    // quality profile: Low draws every second card (shaftCards 0.5)
    const keepEvery = q.shaftCards >= 1 ? 1 : Math.max(1, Math.round(1 / Math.max(0.05, q.shaftCards)));
    for (const [i, s] of shafts.entries()) {
      if (i % keepEvery !== 0) continue;
      // quantise strength so shafts share materials
      const st = Math.round((s.strength ?? 1) * 4) / 4;
      const mat = shaftMat(!!s.warm, st);
      const list = buckets.get(mat) ?? [];
      list.push(shaftGeometry(s));
      buckets.set(mat, list);
    }
    for (const [mat, list] of buckets) {
      const merged = mergeGeometries(list, false);
      for (const l of list) l.dispose();
      if (!merged) continue;
      merged.computeBoundingSphere();
      const m = new Mesh(merged, mat);
      m.renderOrder = 18;
      g.add(m);
    }
    const mm = buildMotes(shafts, perShaft);
    if (mm) g.add(mm);
    return g;
  }, [shafts, perShaft, q.shaftCards]);
  useEffect(() => () => {
    group.traverse((o) => {
      const m = o as Mesh;
      if (!m.isMesh) return;
      m.geometry.dispose();
      if (m.name === 'shaft-motes') (m.material as ShaderMaterial).dispose();
    });
  }, [group]);
  return <primitive object={group} />;
}

export interface ShaftLayout {
  kinds: SectionKind[];
  /** Spacing along the track, metres. */
  every: number;
  /** Height of the light source above the road, metres. */
  roof: number;
  /** How far ahead (+) the shaft lands, metres. */
  lean: number;
  /** Lateral scatter, metres. */
  spread: number;
  /** Radius at the source / at the road. */
  r0: number;
  r1: number;
  strength: number;
  warm?: boolean;
  /** Push the source sideways (+ right) as if light came over one canyon rim. */
  side?: number;
}

/** Shaft layouts per look track. */
export const SHAFT_LAYOUTS: Record<LookTrack, ShaftLayout[]> = {
  // the ice tunnel: shafts through the tunnel roof, slanting toward the exit light
  glacier: [{ kinds: ['tunnel'], every: 11, roof: 7.2, lean: 5, spread: 7, r0: 0.5, r1: 2.4, strength: 1.1 }],
  // the chasm: pale cyan light falling over the canyon rim
  canyon: [
    { kinds: ['start'], every: 12, roof: 24, lean: 9, spread: 16, r0: 1.0, r1: 4.2, strength: 1.6, side: -6 },
    { kinds: ['canyon', 'obstacles'], every: 14, roof: 22, lean: 8, spread: 10, r0: 0.9, r1: 3.6, strength: 1.5, side: -5 },
    { kinds: ['zigzag'], every: 17, roof: 22, lean: 6, spread: 12, r0: 0.9, r1: 3.6, strength: 1.4, side: -4 },
    { kinds: ['lake', 'fish'], every: 18, roof: 26, lean: 10, spread: 22, r0: 1.4, r1: 5.0, strength: 1.4, side: -8 },
    { kinds: ['waterfall'], every: 15, roof: 22, lean: 6, spread: 14, r0: 1.0, r1: 4.0, strength: 1.5, side: 4 },
    // the finish cavern: strong shafts through holes in the cavern roof
    { kinds: ['finish'], every: 9, roof: 15, lean: 4, spread: 14, r0: 0.9, r1: 3.4, strength: 2.4 },
    // the ice cathedral: tall shafts from the roof skylights down between the columns (dust motes on High)
    { kinds: ['pillars' as never], every: 24, roof: 33, lean: 6, spread: 12, r0: 1.0, r1: 3.8, strength: 1.3 },
  ],
};

/** Shafts falling from above onto each section of the given kinds. */
export function TunnelShafts({ path, kinds = ['tunnel'], every = 11, roof = 7.2, warm = false, layouts }: {
  path: TrackPath; kinds?: SectionKind[]; every?: number; roof?: number; warm?: boolean; layouts?: ShaftLayout[];
}) {
  const shafts = useMemo(() => {
    const list: ShaftLayout[] = layouts ?? [{ kinds, every, roof, lean: 5, spread: 7, r0: 0.5, r1: 2.4, strength: 1.1, warm }];
    const out: ShaftSpec[] = [];
    const f = makeFrame();
    let k = 0;
    for (const L of list) {
      for (const kind of L.kinds) {
        for (const sp of spansOf(path, kind)) {
          for (let s = sp.from + L.every * 0.5; s < sp.to - 2; s += L.every, k++) {
            frameAt(path, s, f);
            const lat = (hash01(k, 41) - 0.5) * L.spread;
            const from = f.p.clone().addScaledVector(f.r, lat + (L.side ?? 0)).addScaledVector(f.u, L.roof * (0.85 + hash01(k, 47) * 0.3));
            const to = f.p.clone()
              .addScaledVector(f.r, lat * 0.6 + (hash01(k, 42) - 0.5) * 2)
              .addScaledVector(f.t, L.lean * (0.7 + hash01(k, 43) * 0.6));
            out.push({
              from, to, r0: L.r0 * (0.8 + hash01(k, 44) * 0.5), r1: L.r1 * (0.75 + hash01(k, 45) * 0.5), warm: !!L.warm,
              strength: L.strength * (0.75 + hash01(k, 46) * 0.5),
            });
          }
        }
      }
    }
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, layouts, every, roof, warm, kinds.join(',')]);
  return <LightShafts shafts={shafts} />;
}

/** The shaft layout for a look track (mounted by Effects). */
export function TrackShafts({ path, track }: { path: TrackPath; track: LookTrack }) {
  return <TunnelShafts path={path} layouts={SHAFT_LAYOUTS[track]} />;
}
