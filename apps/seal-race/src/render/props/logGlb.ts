/**
 * The log GLB (public/models/log.glb, from Snowy_Log_3D_FINAL): the
 * the log obstacle. Model space after its node transform: 1.0 long along X,
 * 0.57 tall (base at y = 0), 0.43 deep, origin at the ground centre.
 *
 * - logGlbScale(lanes): the scale that makes it span its lanes plus a little
 *   overhang, with a moderate (not uniform) height so it reads like the concept art next
 *   to the seal.
 * - logGlbParts(parts): keeps the GLB's bark texture and adds a snow look on
 *   the snow cap only (mask: bright texels that face up): soft blue-violet
 *   shading and the same tiny sparkle glints as the track snow.
 */
import { Color, Vector3 } from 'three';
import type { Material, MeshStandardMaterial, WebGLProgramParametersWithUniforms } from 'three';
import { LOOK_TIME } from '../look/materials';
import { LANE_W } from '../trackPath';
import type { PropPart } from './types';

export const LOG_GLB = { length: 1, height: 0.57, depth: 0.43 } as const;
/** Overhang past the two lanes it blocks, metres (total, both ends). */
const OVERHANG = 0.3;
/** Height/depth scale: 0.57 * 1.6 = 0.91 m tall, about the seal's height as in the concept art. */
const THICK = 1.6;

/** Model scale for a log blocking `lanes` lanes. */
export function logGlbScale(lanes: number): Vector3 {
  return new Vector3((Math.max(1, lanes) * LANE_W + OVERHANG) / LOG_GLB.length, THICK, THICK);
}

export interface SnowCapOpts {
  /** Program cache key and material name. */
  key: string;
  /** Colour multiplier for the parts that are not snow (bark, stone). */
  base?: [number, number, number];
  /** Glitter strength. */
  glitter?: number;
}

const mats = new Map<string, WeakMap<Material, Material>>();
/**
 * A copy of a textured GLB material whose snow (bright, unsaturated texels
 * facing up in world space) gets the snow look: blue-violet in shade, soft
 * roughness and a view-dependent glitter that twinkles as the camera passes.
 * Used by the snowy log and the snowy rock. Cached per source and key.
 */
export function snowCapped(src: Material, o: SnowCapOpts): Material {
  let byKey = mats.get(o.key);
  if (!byKey) { byKey = new WeakMap(); mats.set(o.key, byKey); }
  const hit = byKey.get(src);
  if (hit) return hit;
  const s0 = src as MeshStandardMaterial;
  if (!s0.isMeshStandardMaterial) return src;
  const m = s0.clone();
  m.name = o.key;
  const base = (o.base ?? [1, 1, 1]).map((v) => v.toFixed(3)).join(', ');
  const glitter = (o.glitter ?? 1).toFixed(3);
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.uniforms.uSnowShade = { value: new Color('#a9b9e6') };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vLogWorld;')
      .replace('#include <project_vertex>', `#include <project_vertex>
        {
          vec4 lw = vec4(transformed, 1.0);
          #ifdef USE_INSTANCING
            lw = instanceMatrix * lw;
          #endif
          vLogWorld = (modelMatrix * lw).xyz;
        }`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vLogWorld;\nuniform float uTime;\nuniform vec3 uSnowShade;\nfloat logSnow = 0.0;')
      .replace('#include <normal_fragment_begin>', `#include <normal_fragment_begin>
        {
          // snow = bright, low-saturation texels that face up (world space)
          vec3 wn = inverseTransformDirection(normal, viewMatrix);
          vec3 c = diffuseColor.rgb;
          float lum = dot(c, vec3(0.299, 0.587, 0.114));
          float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
          logSnow = smoothstep(0.45, 0.65, lum) * (1.0 - smoothstep(0.12, 0.25, sat)) * smoothstep(-0.1, 0.45, wn.y);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.97, 0.98, 1.0), logSnow * 0.35);
          roughnessFactor = mix(roughnessFactor, 0.92, logSnow);
          // non-snow parts: the per-model tint (e.g. weathered grey-brown bark like the concept art)
          diffuseColor.rgb *= mix(vec3(${base}), vec3(1.0), logSnow);
        }`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        {
          vec3 V = normalize(vViewPosition);
          // soft glitter on the snow cap: two cell sizes, each glint flashes
          // when the view lines up with its own random facet (view dependent,
          // so it twinkles as the camera passes), plus a slow shimmer
          float glit = 0.0;
          for (int k = 0; k < 2; k++) {
            float sc = k == 0 ? 55.0 : 23.0;
            vec3 cell = floor(vLogWorld * sc);
            float h = fract(sin(dot(cell, vec3(17.13, 31.7, 11.9))) * 43758.5);
            vec3 facet = normalize(normal + (vec3(fract(h * 13.1), fract(h * 7.7), fract(h * 3.3)) - 0.5) * 1.2);
            float a = pow(max(dot(V, facet), 0.0), 24.0);
            float tw = 0.6 + 0.4 * sin(uTime * 2.5 + h * 40.0);
            glit += step(k == 0 ? 0.965 : 0.985, h) * a * tw * (k == 0 ? 1.6 : 2.4);
          }
          totalEmissiveRadiance += vec3(0.88, 0.95, 1.0) * glit * logSnow * ${glitter};
        }`)
      .replace('#include <opaque_fragment>', `
        // blue-violet in the snow's shaded side
        outgoingLight = mix(outgoingLight, outgoingLight * mix(vec3(1.0), uSnowShade * 1.25, 0.35), logSnow * (1.0 - clamp(dot(normal, normalize(vec3(0.3, 0.8, 0.4))), 0.0, 1.0)));
        #include <opaque_fragment>`);
  };
  m.customProgramCacheKey = () => `snowcap-${o.key}`;
  byKey.set(src, m);
  return m;
}

/** The GLB's parts with the snow-cap look added (geometry unchanged). */
export function logGlbParts(parts: PropPart[]): PropPart[] {
  return parts.map((p) => ({ ...p, material: snowCapped(p.material, { key: 'log-glb', base: [0.74, 0.7, 0.7] }) }));
}
