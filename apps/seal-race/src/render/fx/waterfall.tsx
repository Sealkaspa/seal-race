/**
 * Frozen-waterfall shimmer: a reusable overlay that makes a frozen
 * waterfall read as alive ice instead of a still mesh.
 *
 *  - shimmer sheet: a curved additive sheet in front of the ice: slow light
 *    bands sliding down the frozen columns, vertical flow streaks, a fresnel
 *    sheen at grazing angles and twinkling glints (HDR, they bloom);
 *  - base mist: soft billboards rolling and rising at the foot of the falls.
 *
 * One draw call each, all animation in the shaders on LOOK_TIME (no per-frame
 * CPU work). It takes fog. Medium draws fewer mist puffs and no glints.
 *
 * Model space: origin at the foot of the falls, centred; the sheet spans
 * x = -width/2..width/2, y = 0..height and bulges toward +Z by `bulge`. Put it
 * just in front of the waterfall mesh (about 0.3 m) with +Z facing the track.
 *
 * Usage (R3F):
 *   <WaterfallShimmer position={[x, y, z]} rotationY={yaw} width={16} height={14} />
 * Or without React: `const g = createWaterfallShimmer({ width, height }); scene.add(g)`.
 *
 * Material route (for a waterfall mesh you already draw, e.g. the 'falls' part
 * of PROPS' `frozen-waterfall`): `waterfallShimmerMaterial(part.material)`
 * returns a cached copy of that material with the same shimmer (sliding light
 * bands + glints, in the emissive term, model-space so instances differ by
 * position). Use it instead of the part's material; the original is untouched.
 */
import { useEffect, useMemo } from 'react';
import {
  AdditiveBlending, Color, CustomBlending, DoubleSide, Group, InstancedBufferAttribute, InstancedBufferGeometry, Mesh,
  OneFactor, OneMinusSrcAlphaFactor, PlaneGeometry, ShaderMaterial, UniformsLib, UniformsUtils,
} from 'three';
import type { Material, MeshStandardMaterial } from 'three';
import { LOOK_TIME } from '../look/materials';
import { useLookQuality } from '../look/quality';

export interface WaterfallShimmerOptions {
  /** Sheet width, metres (default 14). */
  width?: number;
  /** Sheet height, metres (default 12). */
  height?: number;
  /** How far the middle bulges toward +Z, metres (default 1.2). */
  bulge?: number;
  /** Overall brightness (default 1). */
  strength?: number;
  /** Mist at the foot (default true). */
  mist?: boolean;
  /** Mist spread across, metres (default width * 1.1). */
  mistWidth?: number;
  /** Mist puffs (default 18; Medium uses half). */
  mistCount?: number;
  /** Glints on the ice (default true; off on Medium). */
  glints?: boolean;
  /** Tint of the ice light (default pale cyan). */
  color?: string;
}

const NOISE = /* glsl */ `
float wfHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float wfNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(wfHash(i), wfHash(i + vec2(1.0, 0.0)), u.x), mix(wfHash(i + vec2(0.0, 1.0)), wfHash(i + vec2(1.0, 1.0)), u.x), u.y);
}`;

const SHEET_VERT = /* glsl */ `
#include <fog_pars_vertex>
uniform float uBulge;
uniform float uHalfW;
varying vec2 vUv;
varying float vFres;
void main() {
  vUv = uv;
  vec3 p = position;
  float xn = p.x / uHalfW;
  p.z += uBulge * (1.0 - xn * xn);
  // normal of the bulge, for the sheen
  vec3 n = normalize(vec3(2.0 * uBulge * xn / uHalfW, 0.0, 1.0));
  vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
  vec3 vn = normalize(normalMatrix * n);
  vFres = pow(clamp(1.0 - abs(dot(vn, normalize(-mvPosition.xyz))), 0.0, 1.0), 2.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const SHEET_FRAG = /* glsl */ `
#include <fog_pars_fragment>
uniform float uTime;
uniform vec3 uColor;
uniform float uStrength;
uniform float uGlints;
uniform vec2 uSize;
varying vec2 vUv;
varying float vFres;
${NOISE}
void main() {
  vec2 uv = vUv;
  vec2 m = uv * uSize; // metres
  // frozen columns: wavy vertical structure
  float col = wfNoise(vec2(m.x * 0.9, m.y * 0.08));
  float colFine = wfNoise(vec2(m.x * 3.1, m.y * 0.25 + 3.0));
  // light bands sliding slowly down the columns
  float band = sin((m.y * 0.55 + uTime * 0.9) + col * 7.0 + colFine * 2.0);
  band = smoothstep(0.55, 1.0, band);
  // fine flow streaks (the "almost moving" water under the ice)
  float flow = wfNoise(vec2(m.x * 5.5, m.y * 0.35 + uTime * 0.6));
  flow = smoothstep(0.62, 0.95, flow) * 0.6;
  float sheen = 0.18 + vFres * 0.9;
  float light = (band * 0.75 + flow) * (0.55 + col * 0.6) + sheen * 0.35;
  // glints: one candidate per 0.45 m cell, twinkling at its own rate
  vec2 cell = floor(m / 0.45);
  vec2 f = fract(m / 0.45) - 0.5;
  float h = wfHash(cell);
  vec2 off = vec2(wfHash(cell + 7.1), wfHash(cell + 3.3)) - 0.5;
  float d = length(f - off * 0.6);
  float tw = pow(max(0.0, sin(uTime * (1.5 + h * 3.0) + h * 40.0)), 18.0);
  float star = ((1.0 - smoothstep(0.0, 0.09, d)) + (1.0 - smoothstep(0.0, 0.03, abs(f.x - off.x * 0.6))) * (1.0 - smoothstep(0.0, 0.22, abs(f.y - off.y * 0.6))) * 0.4
    + (1.0 - smoothstep(0.0, 0.03, abs(f.y - off.y * 0.6))) * (1.0 - smoothstep(0.0, 0.22, abs(f.x - off.x * 0.6))) * 0.4);
  float glint = star * tw * step(0.55, h) * uGlints;
  // soft edges: sides, top, and the foot (into the mist)
  float edge = smoothstep(0.0, 0.12, uv.x) * (1.0 - smoothstep(0.88, 1.0, uv.x)) * (1.0 - smoothstep(0.82, 1.0, uv.y)) * smoothstep(0.0, 0.1, uv.y);
  vec3 c = uColor * light * 0.55 + vec3(1.0, 1.0, 1.0) * glint * 3.2;
  c *= edge * uStrength;
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogF = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      float fogF = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    c *= 1.0 - fogF;
  #endif
  gl_FragColor = vec4(c, 1.0);
}`;

const MIST_VERT = /* glsl */ `
#include <fog_pars_vertex>
attribute vec4 aM; // x, z, phase, size
uniform float uTime;
uniform float uRise;
varying vec2 vUv;
varying float vA;
varying float vSeed;
void main() {
  vUv = uv;
  vSeed = aM.z;
  float life = fract(aM.z + uTime * 0.07);
  vec3 c = vec3(aM.x + sin(uTime * 0.3 + aM.z * 20.0) * 0.6, 0.4 + life * uRise, aM.y + life * 1.2);
  float size = aM.w * (0.7 + life * 0.8);
  vA = smoothstep(0.0, 0.2, life) * (1.0 - smoothstep(0.55, 1.0, life));
  vec4 mvPosition = modelViewMatrix * vec4(c, 1.0);
  mvPosition.xy += (uv - 0.5) * size;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const MIST_FRAG = /* glsl */ `
#include <fog_pars_fragment>
uniform float uTime;
uniform vec3 uMist;
uniform float uOpacity;
varying vec2 vUv;
varying float vA;
varying float vSeed;
${NOISE}
void main() {
  vec2 p = vUv - 0.5;
  float r = length(p) * 2.0;
  float n = wfNoise(p * 3.0 + vec2(vSeed * 17.0, uTime * 0.15)) * 0.6 + wfNoise(p * 7.0 - vec2(uTime * 0.2, vSeed * 9.0)) * 0.4;
  float a = (1.0 - smoothstep(0.2, 1.0, r)) * (0.45 + n * 0.75) * vA * uOpacity;
  vec3 c = uMist;
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogF = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      float fogF = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    c = mix(c, fogColor, fogF);
  #endif
  gl_FragColor = vec4(c * a, a);
}`;

/** Build the shimmer group (no React). Dispose with `disposeWaterfallShimmer(group)`. */
export function createWaterfallShimmer(o: WaterfallShimmerOptions = {}, medium = false): Group {
  const width = o.width ?? 14, height = o.height ?? 12;
  const g = new Group();
  g.name = 'waterfall-shimmer';

  const sheetGeo = new PlaneGeometry(width, height, 24, 12);
  sheetGeo.translate(0, height / 2, 0);
  const su = UniformsUtils.merge([UniformsLib.fog, {
    uColor: { value: new Color(o.color ?? '#bff3ff').multiplyScalar(1.4) },
    uStrength: { value: o.strength ?? 1 },
    uGlints: { value: (o.glints ?? true) && !medium ? 1 : 0 },
    uSize: { value: [width, height] },
    uBulge: { value: o.bulge ?? 1.2 },
    uHalfW: { value: width / 2 },
  }]);
  su.uTime = LOOK_TIME;
  const sheet = new Mesh(sheetGeo, new ShaderMaterial({
    vertexShader: SHEET_VERT, fragmentShader: SHEET_FRAG, uniforms: su, fog: true,
    transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide,
  }));
  sheet.name = 'waterfall-sheet';
  sheet.renderOrder = 17;
  g.add(sheet);

  if (o.mist ?? true) {
    const count = Math.max(4, Math.round((o.mistCount ?? 18) * (medium ? 0.5 : 1)));
    const mw = o.mistWidth ?? width * 1.1;
    const base = new PlaneGeometry(1, 1);
    const mg = new InstancedBufferGeometry();
    mg.index = base.index;
    mg.setAttribute('position', base.getAttribute('position'));
    mg.setAttribute('uv', base.getAttribute('uv'));
    const a = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      a[i * 4] = ((i + 0.5) / count - 0.5) * mw + (Math.random() - 0.5) * 1.2;
      a[i * 4 + 1] = (o.bulge ?? 1.2) + 0.4 + Math.random() * 1.6;
      a[i * 4 + 2] = Math.random();
      a[i * 4 + 3] = 3.2 + Math.random() * 3.0;
    }
    mg.setAttribute('aM', new InstancedBufferAttribute(a, 4));
    mg.instanceCount = count;
    const mu = UniformsUtils.merge([UniformsLib.fog, {
      uMist: { value: new Color('#eaf8ff') },
      uOpacity: { value: 0.42 },
      uRise: { value: Math.min(4, height * 0.3) },
    }]);
    mu.uTime = LOOK_TIME;
    const mist = new Mesh(mg, new ShaderMaterial({
      vertexShader: MIST_VERT, fragmentShader: MIST_FRAG, uniforms: mu, fog: true, transparent: true, depthWrite: false,
      blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
    }));
    mist.name = 'waterfall-mist';
    mist.frustumCulled = false;
    mist.renderOrder = 18;
    g.add(mist);
  }
  return g;
}

export function disposeWaterfallShimmer(g: Group): void {
  g.traverse((c) => {
    const m = c as Mesh;
    if (!m.isMesh) return;
    m.geometry.dispose();
    (m.material as ShaderMaterial).dispose();
  });
}

export function WaterfallShimmer({ position = [0, 0, 0], rotationY = 0, ...o }: WaterfallShimmerOptions & {
  position?: [number, number, number];
  rotationY?: number;
}) {
  const q = useLookQuality();
  const medium = q.sprayRate < 1; // the lighter VFX tiers (Medium, Low)
  const { width, height, bulge, strength, mist, mistWidth, mistCount, glints, color } = o;
  const group = useMemo(
    () => createWaterfallShimmer({
      ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}), ...(bulge !== undefined ? { bulge } : {}),
      ...(strength !== undefined ? { strength } : {}), ...(mist !== undefined ? { mist } : {}), ...(mistWidth !== undefined ? { mistWidth } : {}),
      ...(mistCount !== undefined ? { mistCount } : {}), ...(glints !== undefined ? { glints } : {}), ...(color !== undefined ? { color } : {}),
    }, medium),
    [width, height, bulge, strength, mist, mistWidth, mistCount, glints, color, medium],
  );
  useEffect(() => () => disposeWaterfallShimmer(group), [group]);
  return <primitive object={group} position={position} rotation={[0, rotationY, 0]} />;
}

// ---- material patch ---------------------------------------------------------

const patched = new WeakMap<Material, Material>();

/**
 * A copy of `base` (MeshStandardMaterial / MeshPhysicalMaterial, including
 * look-patched ones) with the waterfall shimmer added to its emissive light.
 * `scale` = metres per model unit (1 for parts already in metres).
 */
export function waterfallShimmerMaterial<T extends Material>(base: T, opts: { strength?: number; scale?: number; color?: string } = {}): T {
  const hit = patched.get(base);
  if (hit) return hit as T;
  const m = base.clone() as T & MeshStandardMaterial;
  const prev = base.onBeforeCompile;
  const prevKey = base.customProgramCacheKey?.bind(base);
  const color = new Color(opts.color ?? '#bff3ff').multiplyScalar(1.3);
  const strength = { value: opts.strength ?? 1 };
  const scale = { value: opts.scale ?? 1 };
  m.onBeforeCompile = (sh, r) => {
    prev.call(m, sh, r);
    sh.uniforms.uWfTime = LOOK_TIME;
    sh.uniforms.uWfColor = { value: color };
    sh.uniforms.uWfStrength = strength;
    sh.uniforms.uWfScale = scale;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWfPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWfPos = position;\n#ifdef USE_INSTANCING\n vWfPos += instanceMatrix[3].xyz;\n#endif');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vWfPos;
uniform float uWfTime; uniform vec3 uWfColor; uniform float uWfStrength; uniform float uWfScale;
${NOISE}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
      {
        vec3 wp = vWfPos * uWfScale;
        float col = wfNoise(vec2((wp.x + wp.z) * 0.9, wp.y * 0.08));
        float band = smoothstep(0.6, 1.0, sin(wp.y * 0.7 + uWfTime * 0.9 + col * 7.0));
        float flow = smoothstep(0.65, 0.95, wfNoise(vec2((wp.x - wp.z) * 5.0, wp.y * 0.35 + uWfTime * 0.6))) * 0.5;
        vec3 vd = normalize(vViewPosition);
        float fres = pow(clamp(1.0 - abs(dot(normalize(normal), vd)), 0.0, 1.0), 2.0);
        vec2 gm = vec2(wp.x + wp.z * 0.7, wp.y) / 0.35;
        vec2 cell = floor(gm);
        float h = wfHash(cell);
        float d = length(fract(gm) - 0.5 - (vec2(wfHash(cell + 7.1), wfHash(cell + 3.3)) - 0.5) * 0.6);
        float tw = pow(max(0.0, sin(uWfTime * (1.5 + h * 3.0) + h * 40.0)), 18.0);
        float glint = (1.0 - smoothstep(0.0, 0.12, d)) * tw * step(0.6, h) * (0.4 + fres);
        totalEmissiveRadiance += uWfColor * ((band * 0.35 + flow) * (0.4 + fres * 0.8) * 0.5 + glint * 3.0) * uWfStrength;
      }`);
  };
  m.customProgramCacheKey = () => `${prevKey ? prevKey() : ''}|wf-shimmer`;
  m.name = `${base.name || 'material'}+wf-shimmer`;
  m.needsUpdate = true;
  patched.set(base, m);
  return m;
}
