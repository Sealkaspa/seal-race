/**
 * Prop materials, keyed by role. The plain roles (snow, ice, gold, wood,
 * glacier, teal glow) are vertex-coloured variants of the shared library in
 * src/render/look/materials.ts; the roles that need a prop-specific shader
 * (carved stone joints, cracked ice cells, cloth wind, the cheering crowd,
 * fish shadows under river ice, fish, crystals) are built here on the same
 * clock. Every prop asks through propMaterial(key); one instance per key.
 *
 * Shader extras are added with onBeforeCompile and driven by one shared time
 * uniform (LOOK_TIME, advanced by the lighting rig):
 *  - cells: Voronoi crack lines in object space (stone joints, ice facets,
 *    glowing teal cracks with a gentle per-instance pulse)
 *  - rim: fresnel rim light for ice
 *  - sparkle: tiny glints on snow
 *  - wind: cloth sway from the `aSway` vertex attribute (bunting, banners)
 *  - crowd: bob and flipper wave from the `aArm` attribute (cheering seals)
 *  - river: fish shadows drifting under the ice, in world space so tiles join
 *  - pulse: breathing emissive for glow parts
 */
import {
  AdditiveBlending, Color, DoubleSide, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial,
} from 'three';
import { Vector2 } from 'three';
import type { Material, WebGLProgramParametersWithUniforms } from 'three';
import { LOOK_TIME, MAT, variant } from '../look/materials';
import { PROFILES } from '../look/profile';
import type { QualityProfile } from '../look/profile';

/** Crowd seal shoulder pivot (x on the +x side, y), set by the crowd mesh builder. */
export const CROWD_SHOULDER = new Vector2(0.27, 0.52);

/** One clock for every animated prop: LOOK's shared time (Lighting.tsx advances it). */
export const propUniforms = { uTime: LOOK_TIME };

const GLSL_COMMON = /* glsl */ `
uniform float uTime;
varying vec3 vPropObj;
varying vec3 vPropWorld;
varying float vPropSeed;
`;

const GLSL_FRAG_LIB = /* glsl */ `
vec3 propHash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
// distance to the nearest Voronoi cell border
float propCellEdge(vec3 p) {
  p += 0.22 * sin(p.yzx * 2.3 + 1.7);
  vec3 i = floor(p); vec3 f = fract(p);
  float d1 = 8.0, d2 = 8.0;
  for (int z = -1; z <= 1; z++) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec3 g = vec3(float(x), float(y), float(z));
    vec3 r = g + propHash33(i + g) - f;
    float d = dot(r, r);
    if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) { d2 = d; }
  }
  return sqrt(d2) - sqrt(d1);
}
float propLine(float e, float w) {
  float aa = fwidth(e) * 1.2;
  return 1.0 - smoothstep(w, w + aa + 1e-4, e);
}
`;

interface PatchOpts {
  key: string;
  uniforms?: Record<string, { value: unknown }>;
  /** GLSL injected into the vertex shader after begin_vertex (may edit `transformed`). */
  vertex?: string | undefined;
  vertexHead?: string;
  /** GLSL after color_fragment (may edit diffuseColor). */
  color?: string | undefined;
  /** GLSL after emissivemap_fragment (may edit totalEmissiveRadiance; `normal` is ready). */
  emissive?: string | undefined;
  fragHead?: string;
  animated?: boolean;
}

function patch<M extends Material>(m: M, o: PatchOpts): M {
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = propUniforms.uTime;
    for (const [k, v] of Object.entries(o.uniforms ?? {})) sh.uniforms[k] = v;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\n${GLSL_COMMON}\n${o.vertexHead ?? ''}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vPropObj = position;
        #ifdef USE_INSTANCING
          vec3 propIP = instanceMatrix[3].xyz;
        #else
          vec3 propIP = vec3(0.0);
        #endif
        propIP += modelMatrix[3].xyz;
        vPropSeed = fract(sin(dot(propIP, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
        ${o.vertex ?? ''}`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        vec4 propW = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          propW = instanceMatrix * propW;
        #endif
        vPropWorld = (modelMatrix * propW).xyz;`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\n${GLSL_COMMON}\n${GLSL_FRAG_LIB}\n${o.fragHead ?? ''}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${o.color ?? ''}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${o.emissive ?? ''}`);
  };
  m.customProgramCacheKey = () => `prop-${o.key}`;
  return m;
}

// ------------------------------------------------------------------ snippets

const VIEW_DIR = 'normalize(vViewPosition)';

const RIM = (col: string, power: number, amt: number) => /* glsl */ `{
  float propF = pow(1.0 - clamp(abs(dot(normal, ${VIEW_DIR})), 0.0, 1.0), ${power.toFixed(2)});
  totalEmissiveRadiance += vec3(${col}) * propF * ${amt.toFixed(3)};
}`;

const SPARKLE = /* glsl */ `{
  vec3 sc = floor(vPropWorld * 38.0);
  float h = fract(sin(dot(sc, vec3(17.13, 31.7, 11.9))) * 43758.5);
  float tw = 0.5 + 0.5 * sin(uTime * 3.0 + h * 40.0);
  float facing = clamp(dot(normal, ${VIEW_DIR}), 0.0, 1.0);
  totalEmissiveRadiance += vec3(0.85, 0.95, 1.0) * step(0.9965, h) * tw * facing * 1.6;
}`;

const glsl3 = (c: string) => { const k = new Color(c); return `${k.r.toFixed(3)}, ${k.g.toFixed(3)}, ${k.b.toFixed(3)}`; };

interface CellOpts { scale: number; width: number; color: string; mode: 'darken' | 'lighten' | 'glow'; amount: number; pulse?: boolean }

function cells(o: CellOpts): { color?: string | undefined; emissive?: string | undefined } {
  const body = `float propE = propCellEdge(vPropObj * ${o.scale.toFixed(3)});
    float propL = propLine(propE, ${o.width.toFixed(3)});`;
  if (o.mode === 'glow') {
    const pulse = o.pulse ? `(0.72 + 0.28 * sin(uTime * 1.6 + vPropSeed * 6.283))` : '1.0';
    return {
      // the crack itself is teal in the albedo too, so it reads teal before bloom
      color: `{ ${body} diffuseColor.rgb = mix(diffuseColor.rgb, vec3(${glsl3(o.color)}) * 0.55, propL); }`,
      emissive: `{ ${body}
      float halo = 1.0 - smoothstep(0.0, ${(o.width * 4).toFixed(3)}, propE);
      totalEmissiveRadiance += vec3(${glsl3(o.color)}) * (propL + halo * 0.35) * ${o.amount.toFixed(3)} * ${pulse};
    }` };
  }
  const op = o.mode === 'darken'
    ? `diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(${glsl3(o.color)}), propL * ${o.amount.toFixed(3)});`
    : `diffuseColor.rgb = mix(diffuseColor.rgb, vec3(${glsl3(o.color)}), propL * ${o.amount.toFixed(3)});`;
  return { color: `{ ${body} ${op} }` };
}

// ------------------------------------------------------------------ library

export type PropMaterialKey =
  | 'snow' | 'ice' | 'iceClear' | 'iceFrost' | 'iceCells' | 'iceGlow' | 'iceDeep' | 'riverIce' | 'mirrorIce'
  | 'stone' | 'stoneSand' | 'gold' | 'wood' | 'bark' | 'rock' | 'metal' | 'pod'
  | 'glowTeal' | 'glowSoft' | 'cloth' | 'clothBanner' | 'crowd' | 'fishGold' | 'fishTeal' | 'water' | 'pine' | 'plain'
  | 'crystal' | 'crackSheet' | 'fishTealSolid' | 'waterHole';

const cache = new Map<PropMaterialKey, Material>();

function build(key: PropMaterialKey): Material {
  switch (key) {
    case 'snow':
      return variant(MAT.snow, { vertexColors: true });
    case 'pine':
      return patch(new MeshStandardMaterial({ vertexColors: true, roughness: 0.88 }), {
        key, animated: true,
        // gentle sway: the trunk base stays put, the crown leans with slow gusts,
        // branch tips flutter a little (model space; trees are ~5.2 m tall)
        vertex: /* glsl */ `{
          float h = clamp(position.y / 5.2, 0.0, 1.0);
          float ph = vPropSeed * 6.283;
          float gust = 0.55 + 0.45 * sin(uTime * 0.37 + ph * 0.7);
          float lean = (sin(uTime * 1.05 + ph) * 0.7 + sin(uTime * 1.9 + ph * 2.1) * 0.3) * gust;
          vec2 dir = vec2(0.8, 0.6);
          transformed.xz += dir * lean * h * h * 0.11;
          float r = length(position.xz);
          transformed.y += sin(uTime * 3.3 + ph + position.y * 2.0 + r * 3.0) * 0.012 * r * gust;
        }`,
        // the sparkle only where the snow is (bright vertex colours)
        emissive: SPARKLE.replace('* 1.6;', '* 1.6 * smoothstep(0.6, 0.85, vColor.g);'),
      });
    case 'ice':
      return variant(MAT.ice, { vertexColors: true });
    case 'iceClear':
      return variant(MAT.ice, { vertexColors: true, color: '#e4f7fd' });
    case 'iceFrost': {
      const c = cells({ scale: 2.0, width: 0.012, color: '#f2feff', mode: 'lighten', amount: 0.2 });
      return patch(new MeshPhysicalMaterial({
        vertexColors: true, color: '#c4ebf6', roughness: 0.28, transmission: 0.45, thickness: 1.0, ior: 1.31,
        attenuationColor: new Color('#5fb3da'), attenuationDistance: 1.6, clearcoat: 0.7, clearcoatRoughness: 0.2,
        emissive: '#2c86ad', emissiveIntensity: 0.2,
      }), { key, color: c.color, emissive: RIM(glsl3('#e6fdff'), 2.4, 0.5) });
    }
    case 'iceCells': {
      // opaque glacier ice with pale facet lines (boulder, rail, panels)
      const c = cells({ scale: 1.15, width: 0.022, color: '#cfeefa', mode: 'lighten', amount: 0.32 });
      return patch(new MeshPhysicalMaterial({
        vertexColors: true, color: '#ffffff', roughness: 0.22, clearcoat: 0.8, clearcoatRoughness: 0.15,
        emissive: '#1f7fae', emissiveIntensity: 0.15, sheen: 0.2, sheenColor: new Color('#cdf6ff'),
      }), { key, color: c.color, emissive: RIM(glsl3('#d9fbff'), 2.8, 0.3) });
    }
    case 'iceGlow': {
      // glacier ice with emissive teal cracks that breathe
      const c = cells({ scale: 1.3, width: 0.02, color: '#08c4ad', mode: 'glow', amount: 1.6, pulse: true });
      return patch(new MeshPhysicalMaterial({
        vertexColors: true, color: '#ffffff', roughness: 0.18, clearcoat: 0.9, clearcoatRoughness: 0.12,
        emissive: '#1a78a8', emissiveIntensity: 0.25,
      }), { key, animated: true, color: c.color, emissive: c.emissive + RIM(glsl3('#c8f8ff'), 2.8, 0.25) });
    }
    case 'iceDeep':
      return variant(MAT.glacier, { vertexColors: true });
    case 'riverIce':
      return patch(new MeshPhysicalMaterial({
        vertexColors: true, color: '#ffffff', roughness: 0.05, clearcoat: 1, clearcoatRoughness: 0.03, metalness: 0.05,
        emissive: '#0c6c86', emissiveIntensity: 0.35,
      }), {
        key, animated: true,
        color: /* glsl */ `{
          // fish shadows swimming under the ice, in world space so tiles join
          vec2 q = vPropWorld.xz;
          float sh = 0.0;
          for (int k = 0; k < 3; k++) {
            float fk = float(k);
            vec2 cell = floor(q / 7.0 + fk * 0.37);
            float h = fract(sin(dot(cell, vec2(41.3, 289.1)) + fk * 7.0) * 43758.5);
            vec2 c0 = (cell + 0.5 - fk * 0.37) * 7.0;
            float ang = h * 6.283 + uTime * 0.05;
            vec2 dir = vec2(cos(ang), sin(ang));
            vec2 pc = c0 + dir * sin(uTime * 0.35 + h * 9.0) * 1.8 + vec2(-dir.y, dir.x) * 0.6 * sin(uTime * 0.6 + h * 4.0);
            vec2 lp = q - pc;
            vec2 ax = vec2(dot(lp, dir), dot(lp, vec2(-dir.y, dir.x)));
            float wig = sin(ax.x * 3.0 + uTime * 6.0 + h * 9.0) * 0.06 * smoothstep(0.1, -0.6, ax.x);
            float body = length(vec2(ax.x / 0.75, (ax.y + wig) / 0.26)) - 1.0;
            vec2 tq = vec2(ax.x + 0.95, ax.y + wig * 2.0);
            float tail = max(abs(tq.y) - (0.05 + max(0.0, -tq.x) * 0.55), abs(tq.x + 0.2) - 0.22);
            float d = min(body * 0.3, tail);
            sh = max(sh, (1.0 - smoothstep(-0.05, 0.12, d)) * step(0.35, h));
          }
          // pale crack lines on top of the clear ice
          float e = propCellEdge(vec3(q * 0.55, 0.0));
          float l = propLine(e, 0.015);
          diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.25, 0.45, 0.55), sh * 0.55);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.86, 0.97, 1.0), l * 0.45);
        }`,
        emissive: RIM(glsl3('#bdf3ff'), 3.0, 0.35),
      });
    case 'mirrorIce':
      return patch(new MeshPhysicalMaterial({
        vertexColors: true, color: '#7fc4ee', roughness: 0.03, metalness: 0.15, clearcoat: 1, clearcoatRoughness: 0.02,
        emissive: '#2f86c2', emissiveIntensity: 0.3, transparent: true, opacity: 0.94,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
      }), { key, emissive: RIM(glsl3('#e9fcff'), 2.0, 0.7) });
    case 'stone': {
      // pale carved stone with fine cracks
      const c = cells({ scale: 1.6, width: 0.012, color: '#b8a98f', mode: 'darken', amount: 0.55 });
      return patch(new MeshStandardMaterial({ vertexColors: true, roughness: 0.82 }), { key, color: c.color });
    }
    case 'stoneSand': {
      const c = cells({ scale: 1.25, width: 0.018, color: '#a88f69', mode: 'darken', amount: 0.75 });
      return patch(new MeshStandardMaterial({ vertexColors: true, roughness: 0.78 }), { key, color: c.color });
    }
    case 'gold':
      return variant(MAT.gold, { vertexColors: true, color: '#ffffff' });
    case 'wood':
      return variant(MAT.wood, { vertexColors: true, color: '#ffffff' });
    case 'bark':
      return new MeshStandardMaterial({ vertexColors: true, roughness: 0.92 });
    case 'rock':
      return new MeshStandardMaterial({ vertexColors: true, roughness: 0.86, flatShading: true });
    case 'metal':
      return new MeshStandardMaterial({ vertexColors: true, color: '#ffffff', metalness: 0.7, roughness: 0.32 });
    case 'pod':
      return new MeshPhysicalMaterial({
        vertexColors: true, color: '#ffffff', roughness: 0.38, clearcoat: 0.7, clearcoatRoughness: 0.25,
        sheen: 0.15, sheenColor: new Color('#d9fff6'), emissive: '#1c7a6c', emissiveIntensity: 0.1,
      });
    case 'glowTeal':
      return MAT.glowTeal;
    case 'glowSoft':
      return new MeshBasicMaterial({ color: '#5ff0dc', toneMapped: false, transparent: true, opacity: 0.25, depthWrite: false });
    case 'crystal':
      return patch(new MeshPhysicalMaterial({
        vertexColors: true, color: '#ffffff', roughness: 0.08, flatShading: true, transmission: 0.35, thickness: 0.6,
        clearcoat: 1, emissive: '#109d8e', emissiveIntensity: 0.7,
      }), {
        key, animated: true,
        emissive: `totalEmissiveRadiance *= 0.8 + 0.3 * sin(uTime * 1.7 + vPropSeed * 6.283);` + RIM(glsl3('#bafff4'), 2.4, 0.5),
      });
    case 'cloth':
      return patch(new MeshStandardMaterial({ vertexColors: true, roughness: 0.7, side: DoubleSide, emissive: '#3a6f6a', emissiveIntensity: 0.12 }), {
        key, animated: true,
        vertexHead: 'attribute float aSway;',
        vertex: /* glsl */ `{
          float ph = uTime * 3.1 + position.x * 1.7 + vPropSeed * 6.283;
          float gust = 0.6 + 0.4 * sin(uTime * 0.7 + vPropSeed * 3.0);
          transformed.z += aSway * (sin(ph) * 0.16 + sin(ph * 2.3 + 1.0) * 0.05) * gust;
          transformed.x += aSway * sin(ph * 0.8) * 0.03;
        }`,
      });
    case 'clothBanner':
      return patch(new MeshPhysicalMaterial({ vertexColors: true, roughness: 0.55, sheen: 0.8, sheenColor: new Color('#bffff4'), side: DoubleSide }), {
        key, animated: true,
        vertexHead: 'attribute float aSway;',
        vertex: /* glsl */ `{
          float ph = uTime * 2.4 - position.y * 2.2 + vPropSeed * 6.283;
          transformed.z += aSway * (sin(ph) * 0.09 + sin(ph * 1.9 + position.x * 3.0) * 0.04);
        }`,
      });
    case 'crowd':
      return patch(new MeshStandardMaterial({ vertexColors: true, roughness: 0.45, envMapIntensity: 0.8 }), {
        key, animated: true,
        uniforms: { uShoulder: { value: CROWD_SHOULDER } },
        vertexHead: 'attribute float aArm;\nuniform vec2 uShoulder;',
        vertex: /* glsl */ `{
          float ph = vPropSeed * 6.283;
          float speed = 3.2 + vPropSeed * 2.4;
          float t = uTime * speed + ph;
          // cheering: both flippers raised overhead, waving; some seals wave in turn, some clap together
          float alt = step(0.5, fract(vPropSeed * 5.3));
          if (abs(aArm) > 0.001) {
            float side = sign(aArm);
            float w = abs(aArm);
            vec2 sh = vec2(uShoulder.x * side, uShoulder.y);
            float wave = sin(t * 1.5 + side * alt * 1.57);
            float ang = side * w * (2.35 + 0.5 * wave);
            vec2 d = transformed.xy - sh;
            float c = cos(ang), s = sin(ang);
            transformed.xy = sh + vec2(c * d.x - s * d.y, s * d.x + c * d.y);
          }
          // hop and sway; now and then a big excited jump
          float hop = abs(sin(t)) * 0.07;
          float burst = smoothstep(0.82, 1.0, sin(uTime * 0.45 + ph * 3.0));
          hop += burst * abs(sin(t * 1.4)) * 0.16;
          float sway = sin(t * 0.5) * 0.07;
          float cs = cos(sway), sn = sin(sway);
          transformed.xy = vec2(cs * transformed.x - sn * transformed.y, sn * transformed.x + cs * transformed.y);
          // some seals sit lower, some stand
          transformed.y *= mix(1.0, 0.84, step(0.62, fract(vPropSeed * 3.7)));
          transformed.y += hop;
        }`,
        color: /* glsl */ `{
          // a little variety: grey, pale, cream and soft teal seals
          float t = fract(vPropSeed * 7.13);
          vec3 tintC = t < 0.4 ? vec3(0.8, 0.84, 0.88) : (t < 0.62 ? vec3(1.0) : (t < 0.8 ? vec3(0.98, 0.93, 0.84) : vec3(0.78, 0.95, 0.92)));
          diffuseColor.rgb *= tintC;
        }`,
      });
    case 'fishGold':
      return patch(new MeshPhysicalMaterial({
        vertexColors: true, color: '#ffffff', metalness: 0.35, roughness: 0.2, clearcoat: 1, clearcoatRoughness: 0.06,
        emissive: '#ff9d1a', emissiveIntensity: 0.4, sheen: 0.5, sheenColor: new Color('#fff0b0'),
      }), { key, emissive: RIM(glsl3('#ffe9a6'), 2.2, 0.8) });
    case 'fishTeal':
      return patch(new MeshPhysicalMaterial({
        vertexColors: true, color: '#ffffff', roughness: 0.06, flatShading: true, transmission: 0.45, thickness: 0.4,
        clearcoat: 1, emissive: '#18c7b2', emissiveIntensity: 0.7,
      }), { key, emissive: RIM(glsl3('#ffd97a'), 2.6, 1.1) });
    case 'fishTealSolid':
      // the rare fish on the textured GLB: translucent teal crystal with a gold rim (no vertex colours)
      return patch(new MeshPhysicalMaterial({
        color: '#70c7ba', roughness: 0.08, metalness: 0.05, transmission: 0.5, thickness: 0.5, ior: 1.4,
        attenuationColor: new Color('#2aa89a'), attenuationDistance: 0.8, clearcoat: 1, clearcoatRoughness: 0.05,
        emissive: '#1fc4ae', emissiveIntensity: 0.75,
      }), { key, emissive: RIM(glsl3('#ffc56b'), 2.4, 1.4) });
    case 'crackSheet':
      // thin bright fracture sheets seen inside clear ice
      return new MeshBasicMaterial({ color: '#e9fdff', transparent: true, opacity: 0.22, depthWrite: false, side: DoubleSide, blending: AdditiveBlending });
    case 'waterHole':
      return new MeshPhysicalMaterial({ vertexColors: true, color: '#ffffff', roughness: 0.04, clearcoat: 1, clearcoatRoughness: 0.02, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    case 'water':
      return new MeshPhysicalMaterial({ color: '#0b3d58', roughness: 0.05, clearcoat: 1, emissive: '#06324a', emissiveIntensity: 0.6 });
    case 'plain':
    default:
      return new MeshStandardMaterial({ vertexColors: true, roughness: 0.7 });
  }
}

/** Shared material for a role (built once). */
export function propMaterial(key: PropMaterialKey): Material {
  let m = cache.get(key);
  if (!m) {
    m = build(key);
    // keep LOOK's names on its variants (its quality switch finds them by name)
    if (!m.name.startsWith('look/')) { m.name = `prop-${key}`; applyTier(m); }
    cache.set(key, m);
  }
  return m;
}

/**
 * Transmission (the extra refraction pass) off, plain transparency instead.
 * These props (frosted ice, crystals, teal fish) are small on screen, and any
 * transmissive object in view makes three.js redraw the whole opaque scene
 * into a 4x MSAA half-float target every frame, so they use the
 * no-transmission look on every tier (set PROPS_TRANSMISSION_ON_HIGH to bring
 * it back on High). Safe to call at any time.
 */
const PROPS_TRANSMISSION_ON_HIGH = false;
const TRANSMISSION_HIGH = new Map<Material, number>();
let tierNow: 'high' | 'medium' = 'high';
function applyTier(m: Material): void {
  if (!(m instanceof MeshPhysicalMaterial) || m.name.startsWith('look/')) return;
  if (!TRANSMISSION_HIGH.has(m)) TRANSMISSION_HIGH.set(m, m.transmission);
  const hi = TRANSMISSION_HIGH.get(m)!;
  if (hi <= 0) return;
  const high = profNow.transmission && PROPS_TRANSMISSION_ON_HIGH;
  if ((m.transmission > 0) === high && m.transparent === !high) return;
  m.transmission = high ? hi : 0;
  m.transparent = !high;
  m.opacity = high ? 1 : 0.86;
  m.needsUpdate = true;
}
/** The tier set by setPropQuality (props with their own budgets read it). */
export function propQuality(): 'high' | 'medium' { return tierNow; }
const tierListeners = new Set<(q: 'high' | 'medium') => void>();
/** Run `fn` now and on every quality change (materials built outside the cache: the GLB looks). */
export function onPropQuality(fn: (q: 'high' | 'medium') => void): void {
  tierListeners.add(fn);
  fn(tierNow);
}
let profNow: Readonly<QualityProfile> = PROFILES.high;
/** The whole quality profile (LOW / ULTRA budgets: density, LOD multipliers). Set with setPropQuality. */
export function propProfile(): Readonly<QualityProfile> { return profNow; }
/** True only on tiers with real refraction (the profile's `transmission`: ULTRA only). */
export function propTransmission(): boolean { return profNow.transmission; }
/**
 * Takes the tier's profile (or the old 'high' | 'medium'). propQuality() stays two-valued for the props'
 * budgets: 'high' on HIGH and ULTRA, 'medium' on MEDIUM and LOW. Transmission is separate (propTransmission).
 */
export function setPropQuality(p: Readonly<QualityProfile> | 'high' | 'medium'): void {
  if (typeof p === 'string') p = PROFILES[p];
  profNow = p;
  const q: 'high' | 'medium' = p.surfaces === 'high' ? 'high' : 'medium';
  tierNow = q;
  for (const m of cache.values()) applyTier(m);
  for (const fn of tierListeners) fn(q);
}
