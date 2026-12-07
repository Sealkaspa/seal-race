/**
 * Painterly softening for textured rock/ice models seen up close (the concept art shows soft masses, not cobbles
 * or crack cells): the base colour map is read from a blurrier mip (a texture bias), mixed with the sharp
 * read so the masses keep a little grain, and the normal map is turned down. Chains the material's own
 * onBeforeCompile; one extra map read on HIGH/MEDIUM only (`lite` skips it, LOW keeps the plain read).
 */
import type { Material, MeshStandardMaterial, WebGLProgramParametersWithUniforms, WebGLRenderer } from 'three';
import { iceLook } from './iceLook';
import { profile } from '../look/quality';

const done = new WeakSet<Material>();
export function softenMap(m: Material, o: { bias?: number; keep?: number; normal?: number; lite?: boolean } = {}): Material {
  if (done.has(m)) return m;
  done.add(m);
  const sm = m as MeshStandardMaterial;
  if (o.normal !== undefined && sm.normalScale) sm.normalScale.multiplyScalar(o.normal);
  if (o.lite) return m;
  const bias = (o.bias ?? 3).toFixed(2), keep = (o.keep ?? 0.3).toFixed(2);
  const prev = m.onBeforeCompile;
  const prevKey = m.customProgramCacheKey?.bind(m);
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms, r: WebGLRenderer) => {
    prev.call(m, sh, r);
    sh.fragmentShader = sh.fragmentShader.replace('#include <map_fragment>', `
      #ifdef USE_MAP
        vec4 sampledDiffuseColor = mix(texture2D(map, vMapUv, ${bias}), texture2D(map, vMapUv), ${keep});
        diffuseColor *= sampledDiffuseColor;
      #endif`);
  };
  m.customProgramCacheKey = () => `${prevKey ? prevKey() : ''}+soft${bias}`;
  m.needsUpdate = true;
  return m;
}

/** The glacier cliffs' look everywhere they are placed: no procedural crack cells, a soft painterly read. */
export function softCliffLook(m: Material): Material {
  return softenMap(iceLook(m, { key: 'soft-glacier-cliff', transmission: 0, cracks: 0, rim: 0.42 }), { bias: 3.2, keep: 0.25, normal: 0.35, lite: profile().tier === 'low' });
}
