/**
 * Render targets only a race needs, freed when the race scene unmounts so
 * the lobby does not carry them.
 *
 * - three's transmission targets (glass and ice with `transmission`): one per
 *   scene, camera and render depth (the mirror camera of the planar
 *   reflection has its own), full-size 4x MSAA half float. three keeps them
 *   in the scene's render state for as long as the scene lives, and the
 *   canvas's scene lives for the page, so the race's targets stayed in the
 *   lobby (85–170 MB on High). three r170 has no public handle on them; they
 *   are the only targets it binds with `resolveDepthBuffer: false`, so a
 *   watch on `setRenderTarget` (three binds them through the public method)
 *   collects them. Disposing one only frees its GL objects: three allocates
 *   it again, at the size of the moment, the next time a transmissive
 *   material draws.
 * - the planar reflection's target (look/surfaces/reflection.ts).
 */
import type { WebGLRenderTarget, WebGLRenderer } from 'three';
import { freeReflectionTarget } from './look/surfaces/reflection';

const watched = new WeakSet<object>();
const transmission = new Set<WebGLRenderTarget>();

function isTransmissionTarget(rt: WebGLRenderTarget): boolean {
  return rt.resolveDepthBuffer === false && rt.texture.generateMipmaps === true && rt.samples === 4;
}

/** Collect the transmission targets this renderer makes (idempotent per renderer). */
export function watchTransmissionTargets(gl: WebGLRenderer): void {
  if (watched.has(gl)) return;
  watched.add(gl);
  const set = gl.setRenderTarget;
  gl.setRenderTarget = function (this: WebGLRenderer, rt, ...rest) {
    if (rt && !transmission.has(rt as WebGLRenderTarget) && isTransmissionTarget(rt as WebGLRenderTarget)) transmission.add(rt as WebGLRenderTarget);
    return set.call(this, rt, ...rest);
  } as WebGLRenderer['setRenderTarget'];
}

/** The race is over: free its transmission and reflection targets (made again when something needs them). */
export function freeRaceTargets(): void {
  for (const rt of transmission) rt.dispose();
  transmission.clear();
  freeReflectionTarget();
}

if (typeof window !== 'undefined') {
  // test hook: how many transmission targets are held right now
  (window as unknown as Record<string, unknown>).__sealRaceTargets = () => ({ transmission: transmission.size });
}
