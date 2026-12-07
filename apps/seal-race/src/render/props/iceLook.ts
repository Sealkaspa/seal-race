/**
 * The material rule for the set-piece models (their textures are baked
 * opaque): one physical material per source material, with masks taken from
 * the texture colours.
 *  - ice (blue / cyan, saturated texels): translucent with transmission on
 *    High for the props that ask for it with `keepTransmission` (per-texel:
 *    only the ice transmits), otherwise a glassy cheap fake (inner glow, no
 *    extra pass), a fresnel rim and faint glowing teal cracks (object-space
 *    Voronoi lines) that breathe slowly;
 *  - gold (warm, saturated): metallic, roughness about 0.25;
 *  - snow (bright, unsaturated, facing up): soft and matte with
 *    view-dependent glitter.
 * `extra` adds model-specific GLSL (vertex after begin_vertex, emissive after
 * the rule's own emissive), so crystals, icicles and logos keep their extras.
 */
import { Color, MeshPhysicalMaterial, ShaderChunk } from 'three';
import type { Material, MeshStandardMaterial, WebGLProgramParametersWithUniforms } from 'three';
import { LOOK_TIME } from '../look/materials';
import { onPropQuality, propQuality, propTransmission } from './materials';

export interface IceLookOpts {
  key: string;
  /** Turn rules on/off (all on by default). */
  ice?: boolean;
  gold?: boolean;
  snow?: boolean;
  /** Transmission on ice texels at High (0..1); used only with `keepTransmission`. */
  transmission?: number;
  /**
   * Real refraction on High. Any transmissive object on screen makes three.js redraw every opaque object
   * into a full-size 4x MSAA half-float target each frame (24-40 % of a High frame), so only the props
   * where it clearly shows keep it: the obstacle ice block and the tunnel portals. The rest use the
   * cheap fake (inner glow) on every tier.
   */
  keepTransmission?: boolean;
  /** Crack glow strength (0 = none). */
  cracks?: number;
  /** Crack cell size in object units (smaller = finer). */
  crackScale?: number;
  /** Rim strength. */
  rim?: number;
  /** Extra GLSL. */
  vertexHead?: string;
  vertex?: string;
  fragHead?: string;
  emissive?: string;
  uniforms?: Record<string, { value: unknown }>;
}

const CRACK_LIB = /* glsl */ `
vec3 tlHash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
float tlCellEdge(vec3 p) {
  vec3 i = floor(p); vec3 f = fract(p);
  float d1 = 8.0, d2 = 8.0;
  for (int z = -1; z <= 1; z++) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec3 g = vec3(float(x), float(y), float(z));
    vec3 r = g + tlHash33(i + g) - f;
    float d = dot(r, r);
    if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) { d2 = d; }
  }
  return sqrt(d2) - sqrt(d1);
}`;

/**
 * Every material this module ever made, with its High transmission and its own "real transmission now"
 * uniform (1 = refracts, 0 = the cheap fake glow). A material reads the current tier when it is created,
 * and the hook below re-applies the tier to all of them on every change.
 */
const all = new Map<MeshPhysicalMaterial, { high: number; real: { value: number } }>();
function applyTransmission(m: MeshPhysicalMaterial, high: number, real: { value: number }, _q: string): void {
  // real refraction only on tiers with the profile's `transmission` (ULTRA); every other tier uses the fake
  const t = propTransmission() ? high : 0;
  if ((m.transmission > 0) !== (t > 0)) m.needsUpdate = true;
  m.transmission = t;
  real.value = t > 0 ? 1 : 0;
}
onPropQuality((q) => {
  for (const [m, e] of all) applyTransmission(m, e.high, e.real, q);
});

const cache = new Map<string, WeakMap<Material, Material>>();

export function iceLook(src: Material, o: IceLookOpts): Material {
  let byKey = cache.get(o.key);
  if (!byKey) { byKey = new WeakMap(); cache.set(o.key, byKey); }
  const hit = byKey.get(src);
  if (hit) return hit;
  const s = src as MeshStandardMaterial;
  if (!s.isMeshStandardMaterial) return src;
  const ice = o.ice !== false, gold = o.gold !== false, snow = o.snow !== false;
  const tHigh = ice && o.keepTransmission ? (o.transmission ?? 0.55) : 0;
  const real = { value: 0 };
  const m = new MeshPhysicalMaterial({
    name: `ice-look/${o.key}`,
    map: s.map, normalMap: s.normalMap, roughnessMap: s.roughnessMap, metalnessMap: s.metalnessMap, emissiveMap: s.emissiveMap, aoMap: s.aoMap,
    color: s.color.clone(), roughness: s.roughness, metalness: s.metalness, emissive: s.emissive.clone(), emissiveIntensity: s.emissiveIntensity,
    vertexColors: s.vertexColors, side: s.side, envMapIntensity: 1.2,
    transmission: 0, thickness: 0.6, ior: 1.31, attenuationColor: new Color('#5fb8da'), attenuationDistance: 1.4,
    clearcoat: ice ? 0.6 : 0, clearcoatRoughness: 0.15,
  });
  if (s.normalMap) m.normalScale.copy(s.normalScale);
  // the tier now, not High: a material made after the last tier change must not start with High's pass
  applyTransmission(m, tHigh, real, propQuality());
  all.set(m, { high: tHigh, real });
  const cracks = (o.cracks ?? (ice ? 0.6 : 0)).toFixed(3);
  const crackScale = (1 / (o.crackScale ?? 0.18)).toFixed(3);
  const rim = (o.rim ?? (ice ? 0.6 : 0)).toFixed(3);
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    // 1 while this material really refracts (High + keepTransmission), else 0: the fake glow takes over
    sh.uniforms.uTierHigh = real;
    for (const [k, v] of Object.entries(o.uniforms ?? {})) sh.uniforms[k] = v;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        uniform float uTime;
        varying vec3 vTlObj;
        varying vec3 vTlWorld;
        ${o.vertexHead ?? ''}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vTlObj = position;
        ${o.vertex ?? ''}`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        {
          vec4 w = vec4(transformed, 1.0);
          #ifdef USE_INSTANCING
            w = instanceMatrix * w;
          #endif
          vTlWorld = (modelMatrix * w).xyz;
        }`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uTime;
        uniform float uTierHigh;
        varying vec3 vTlObj;
        varying vec3 vTlWorld;
        float tlIce = 0.0;
        float tlGold = 0.0;
        float tlSnow = 0.0;
        ${CRACK_LIB}
        ${o.fragHead ?? ''}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        {
          vec3 c = diffuseColor.rgb;
          float lum = dot(c, vec3(0.299, 0.587, 0.114));
          float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
          vec3 wn = inverseTransformDirection(normalize(vNormal), viewMatrix);
          ${gold ? 'tlGold = smoothstep(0.08, 0.2, min(c.r, c.g) - c.b) * smoothstep(0.25, 0.45, c.r);' : ''}
          ${ice ? 'tlIce = smoothstep(0.05, 0.14, sat) * smoothstep(0.0, 0.06, c.b - c.r) * (1.0 - tlGold);' : ''}
          ${snow ? 'tlSnow = smoothstep(0.7, 0.85, lum) * (1.0 - smoothstep(0.06, 0.14, sat)) * smoothstep(0.0, 0.5, wn.y) * (1.0 - tlGold);' : ''}
          roughnessFactor = mix(roughnessFactor, 0.25, tlGold);
          roughnessFactor = mix(roughnessFactor, 0.1, tlIce);
          roughnessFactor = mix(roughnessFactor, 0.9, tlSnow);
          diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.08, 0.95, 0.72), tlGold * 0.5);
        }`)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
        metalnessFactor = mix(metalnessFactor, 0.95, tlGold);`)
      // only the ice transmits
      .replace('#include <transmission_fragment>', ShaderChunk.transmission_fragment.replace('material.transmission = transmission;', 'material.transmission = transmission * tlIce;'))
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        {
          vec3 V = normalize(vViewPosition);
          float facing = clamp(abs(dot(normal, V)), 0.0, 1.0);
          // ice: fresnel rim, faint breathing teal cracks; without transmission an inner glow fakes the depth
          float rimF = pow(1.0 - facing, 3.0);
          totalEmissiveRadiance += vec3(0.78, 0.96, 1.0) * rimF * tlIce * ${rim};
          float e = tlCellEdge(vTlObj * ${crackScale});
          float crack = 1.0 - smoothstep(0.0, 0.035 + fwidth(e), e);
          float breathe = 0.7 + 0.3 * sin(uTime * 0.9 + vTlWorld.x * 0.13 + vTlWorld.z * 0.11);
          totalEmissiveRadiance += vec3(0.25, 0.95, 0.85) * crack * tlIce * ${cracks} * breathe;
          totalEmissiveRadiance += vec3(0.16, 0.5, 0.62) * pow(facing, 2.0) * tlIce * (1.0 - uTierHigh) * 0.35;
          // snow: glitter that twinkles as the camera passes
          vec3 cell = floor(vTlWorld * 45.0);
          float h = fract(sin(dot(cell, vec3(17.13, 31.7, 11.9))) * 43758.5);
          vec3 facet = normalize(normal + (vec3(fract(h * 13.1), fract(h * 7.7), fract(h * 3.3)) - 0.5) * 1.2);
          totalEmissiveRadiance += vec3(0.88, 0.95, 1.0) * step(0.97, h) * pow(max(dot(V, facet), 0.0), 24.0) * (0.6 + 0.4 * sin(uTime * 2.5 + h * 40.0)) * tlSnow * 1.6;
          ${o.emissive ?? ''}
        }`);
  };
  m.customProgramCacheKey = () => `ice-look-${o.key}`;
  byKey.set(src, m);
  return m;
}
