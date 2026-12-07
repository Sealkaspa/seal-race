/**
 * Shader patching core shared by the material library (materials.ts) and the
 * textured surfaces (surfaces/index.ts): the shared clock and the
 * onBeforeCompile injector. Kept in its own module so the two never import
 * each other in a cycle.
 */
import { Color, Matrix4, Vector2, Vector3, Vector4 } from 'three';
import type { IUniform, Material, WebGLProgramParametersWithUniforms, WebGLRenderer } from 'three';

/** One clock for every animated material (seconds). Advanced by `tickLook`. */
export const LOOK_TIME: IUniform<number> = { value: 0 };

export interface Patch {
  key: string;
  uniforms?: Record<string, IUniform>;
  /** Fragment declarations (functions, uniforms). */
  fragHead?: string;
  /** After color_fragment: may change `diffuseColor` (map and vertex colours already applied). */
  fragColor?: string;
  /** After roughness map: may change `roughnessFactor`. */
  fragRoughness?: string;
  /** After normal maps: may change the view-space `normal`. */
  fragNormal?: string;
  /** After emissive map: may scale / add to `totalEmissiveRadiance`. */
  fragEmissive?: string;
  /** Before opaque_fragment: may change `outgoingLight` (view-space `normal`, `vViewPosition`, `vLookWorld` exist). */
  fragFinal?: string;
  /** Vertex declarations (attributes, varyings). */
  vertHead?: string;
  /** Vertex code after project_vertex (may write the varyings declared in vertHead). */
  vertMain?: string;
  /** Adds `vLookNormalW` (world-space geometric normal) to the vertex stage. */
  worldNormal?: boolean;
  /** Called with the renderer when a material using this patch compiles. */
  onCompile?: (renderer: WebGLRenderer) => void;
  /** Material hook run before every draw (e.g. the planar reflection). */
  beforeRender?: Material['onBeforeRender'];
  /** Defines added to the material (part of three's program cache key). */
  defines?: () => Record<string, string>;
}

export const patches = new WeakMap<Material, Patch>();

export const NOISE_GLSL = /* glsl */ `
varying vec3 vLookWorld;
uniform float uLookTime;
float lkHash13(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
vec3 lkHash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
float lkNoise(vec3 x) {
  vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(lkHash13(i), lkHash13(i + vec3(1,0,0)), f.x), mix(lkHash13(i + vec3(0,1,0)), lkHash13(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(lkHash13(i + vec3(0,0,1)), lkHash13(i + vec3(1,0,1)), f.x), mix(lkHash13(i + vec3(0,1,1)), lkHash13(i + vec3(1,1,1)), f.x), f.y), f.z);
}
float lkFbm(vec3 x) { return lkNoise(x) * 0.55 + lkNoise(x * 2.03 + 7.1) * 0.3 + lkNoise(x * 4.1 + 3.3) * 0.15; }
`;

function glslType(v: unknown): string {
  if (typeof v === 'number') return 'float';
  if (v instanceof Color || v instanceof Vector3) return 'vec3';
  if (v instanceof Vector2) return 'vec2';
  if (v instanceof Vector4) return 'vec4';
  if (v instanceof Matrix4) return 'mat4';
  if (v && typeof v === 'object' && (v as { isTexture?: boolean }).isTexture) return 'sampler2D';
  return 'vec3';
}

/** Every material that carries a patch with defines (so a quality change can refresh them). */
export const definedMaterials = new Set<Material>();

export function refreshDefines(m: Material): void {
  const p = patches.get(m);
  if (!p?.defines) return;
  const d = (m as Material & { defines?: Record<string, string> }).defines ?? {};
  for (const k of Object.keys(d)) if (k.startsWith('SURF_')) delete d[k];
  Object.assign(d, p.defines());
  (m as Material & { defines?: Record<string, string> }).defines = d;
  m.needsUpdate = true;
}

export function applyPatch(m: Material, p: Patch): void {
  patches.set(m, p);
  m.customProgramCacheKey = () => `look-${p.key}`;
  if (p.defines) { definedMaterials.add(m); refreshDefines(m); }
  if (p.beforeRender) m.onBeforeRender = p.beforeRender;
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms, renderer: WebGLRenderer) => {
    p.onCompile?.(renderer);
    sh.uniforms.uLookTime = LOOK_TIME;
    for (const [k, u] of Object.entries(p.uniforms ?? {})) sh.uniforms[k] = u;
    let vs = sh.vertexShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vLookWorld;${p.worldNormal ? '\nvarying vec3 vLookNormalW;' : ''}`)
      .replace('#include <project_vertex>', /* glsl */ `#include <project_vertex>
        {
          vec4 lw = vec4(transformed, 1.0);
          #ifdef USE_INSTANCING
            lw = instanceMatrix * lw;
          #endif
          #ifdef USE_BATCHING
            lw = batchingMatrix * lw;
          #endif
          vLookWorld = (modelMatrix * lw).xyz;
        }`);
    if (p.worldNormal) {
      vs = vs.replace('#include <project_vertex>', /* glsl */ `#include <project_vertex>
        {
          vec3 ln = objectNormal;
          #ifdef USE_INSTANCING
            ln = mat3(instanceMatrix) * ln;
          #endif
          #ifdef USE_BATCHING
            ln = mat3(batchingMatrix) * ln;
          #endif
          vLookNormalW = mat3(modelMatrix) * ln;
        }`);
    }
    if (p.vertHead) vs = vs.replace('#include <common>', `#include <common>\n${p.vertHead}`);
    if (p.vertMain) vs = vs.replace('#include <project_vertex>', `#include <project_vertex>\n${p.vertMain}`);
    sh.vertexShader = vs;
    const uniformDecls = Object.keys(p.uniforms ?? {})
      .map((k) => `uniform ${glslType(p.uniforms![k]!.value)} ${k};`).join('\n');
    let fs = sh.fragmentShader.replace('#include <common>',
      `#include <common>\n${NOISE_GLSL}\n${p.worldNormal ? 'varying vec3 vLookNormalW;\n' : ''}${uniformDecls}\n${p.fragHead ?? ''}`);
    if (p.fragColor) fs = fs.replace('#include <color_fragment>', `#include <color_fragment>\n${p.fragColor}`);
    if (p.fragRoughness) fs = fs.replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${p.fragRoughness}`);
    if (p.fragNormal) fs = fs.replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n${p.fragNormal}`);
    if (p.fragEmissive) fs = fs.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${p.fragEmissive}`);
    if (p.fragFinal) fs = fs.replace('#include <opaque_fragment>', `${p.fragFinal}\n#include <opaque_fragment>`);
    sh.fragmentShader = fs;
  };
}
