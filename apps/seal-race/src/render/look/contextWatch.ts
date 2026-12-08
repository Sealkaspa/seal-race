/**
 * WebGL context loss: the browser can drop the GPU context (driver reset, GPU memory pressure, another tab).
 * Until it comes back the canvas is black. three already calls preventDefault on the loss (so the browser may
 * restore it) and rebuilds its GL state on restore; this adds a log line for each, a count for tests and
 * reports (`window.__sealContext`), and the time the canvas was black.
 */
import type { WebGLRenderer } from 'three';

export const contextWatch = { lost: 0, restored: 0, lostAt: 0, blackMs: 0 };

const watched = new WeakSet<HTMLCanvasElement>();

export function watchContext(gl: WebGLRenderer): void {
  const canvas = gl.domElement;
  if (watched.has(canvas)) return;
  watched.add(canvas);
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault(); // without this the browser never restores the context
    contextWatch.lost++;
    contextWatch.lostAt = performance.now();
    console.warn(`[seal-race] WebGL context lost (${contextWatch.lost} this page); waiting for the browser to restore it`);
  }, false);
  canvas.addEventListener('webglcontextrestored', () => {
    contextWatch.restored++;
    const ms = contextWatch.lostAt ? Math.round(performance.now() - contextWatch.lostAt) : 0;
    contextWatch.blackMs += ms;
    console.warn(`[seal-race] WebGL context restored after ${ms} ms`);
  }, false);
  if (typeof window !== 'undefined') (window as unknown as { __sealContext?: typeof contextWatch }).__sealContext = contextWatch;
}
