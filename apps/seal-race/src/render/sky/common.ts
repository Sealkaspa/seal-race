/**
 * Shared bits for the sky and weather layers: one clock, the track's extent,
 * the live fog uniforms and GLSL noise.
 */
import { Color, Vector3 } from 'three';
import type { Fog, Scene } from 'three';
import type { TrackPath } from '../trackPath';

/** One clock for every sky/weather shader (seconds, advanced by the Backdrop). */
export const skyTime = { value: 0 };


/** Scene fog mirrored into uniforms each frame (the look rig changes it in tunnels). */
export const skyFog = { color: { value: new Color('#cfdcf2') }, near: { value: 180 }, far: { value: 1200 } };

export function syncFog(scene: Scene): void {
  const f = scene.fog as Fog | null;
  if (!f || !('near' in f)) return;
  skyFog.color.value.copy(f.color);
  skyFog.near.value = f.near;
  skyFog.far.value = f.far;
}

export interface TrackExtent {
  center: Vector3;
  /** Valley floor height (the data's floorY). */
  floor: number;
  /** Highest and mean track height. */
  top: number;
  mean: number;
  /** Horizontal radius that holds the whole track. */
  radius: number;
}

export function trackExtent(path: TrackPath): TrackExtent {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, sumY = 0, cnt = 0, top = -Infinity;
  for (let i = 0; i < path.n; i += 10) {
    const x = path.pos[i * 3]!, y = path.pos[i * 3 + 1]!, z = path.pos[i * 3 + 2]!;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    top = Math.max(top, y);
    sumY += y; cnt++;
  }
  const mean = sumY / Math.max(1, cnt);
  const floor = Number.isFinite(path.data.floorY) ? path.data.floorY : mean - 60;
  return {
    center: new Vector3((minX + maxX) / 2, mean, (minZ + maxZ) / 2),
    floor,
    top,
    mean,
    radius: Math.hypot(maxX - minX, maxZ - minZ) / 2,
  };
}

/** Value noise + fbm (2-D), cheap enough for full-screen sky passes. */
export const NOISE_GLSL = /* glsl */ `
  float skyHash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
  float skyNoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(skyHash(i), skyHash(i + vec2(1.0, 0.0)), u.x), mix(skyHash(i + vec2(0.0, 1.0)), skyHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  float skyFbm(vec2 p, int oct) {
    float s = 0.0, a = 0.5;
    mat2 r = mat2(1.6, 1.2, -1.2, 1.6);
    for (int i = 0; i < 6; i++) {
      if (i >= oct) break;
      s += a * skyNoise(p);
      p = r * p;
      a *= 0.5;
    }
    return s;
  }
`;

/** Linear fog factor matching three's Fog, for shaders that run their own fog. */
export const FOG_GLSL = /* glsl */ `
  uniform vec3 uFogColor; uniform float uFogNear; uniform float uFogFar;
  float skyFogAmt(float d) { return clamp((d - uFogNear) / max(1.0, uFogFar - uFogNear), 0.0, 1.0); }
`;

export function fogUniforms() {
  return { uFogColor: skyFog.color, uFogNear: skyFog.near, uFogFar: skyFog.far };
}
