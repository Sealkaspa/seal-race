/**
 * Weak-hardware emulation for tests and calibration. Every switch is a URL
 * flag; with none of them the module does nothing (one boolean check per frame).
 *
 *  - `?gpuballast=K`  a full-screen ALU pass costing about K ms per megapixel on this GPU, drawn after
 *                     the post chain at the post chain's (scaled) size, so dynamic resolution and the
 *                     lobby probe react to it the way they would to a slower GPU. K = 4 ~ a mid
 *                     integrated GPU, K = 10 ~ an Intel UHD-class one at our pixel counts.
 *                     `__perfsim.gpu(K)` changes it live.
 *  - `?rafhz=30`      animation frames are delivered at most 30 times a second (a 30 Hz display:
 *                     Energy Saver, Safari Low Power Mode). Installed before anything else runs.
 *  - `?gpu=<string>`  the renderer string the startup prior sees (render/quality/device.ts).
 *  - `?frametime=1`   GPU-synchronised timing of each race frame (a 1-pixel read before and after);
 *                     costs a pipeline stall, so only for calibration runs (`__perfsim.frames()`).
 *
 * Slow CPUs (CDP CPU throttling), software rendering (Chromium flags), deviceMemory/cores (init
 * scripts) and big screens (viewport) are set from the Playwright side: apps/seal-race/scripts/perf/.
 */
import { Mesh, OrthographicCamera, PlaneGeometry, RGBAFormat, Scene, ShaderMaterial, UnsignedByteType, WebGLRenderTarget } from 'three';
import type { Texture, WebGLRenderer } from 'three';

const params = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
const num = (k: string): number | null => {
  const v = params.get(k);
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

export const perfsim = {
  /** Ballast cost, ms per megapixel (0 = off). */
  ballast: num('gpuballast') ?? 0,
  /** Emulated display rate (0 = the real one). */
  rafHz: num('rafhz') ?? 0,
  /** Renderer string override for the prior (tests). */
  gpu: params.get('gpu'),
  /** GPU-synchronised frame timing (calibration). */
  frameTime: params.get('frametime') === '1',
  /** ALU iterations per pixel that cost 1 ms per megapixel here (measured on first use). */
  itersPerMsMp: 0,
  /** Synchronised frame times (ms) and the render size (MP) of each, newest last. */
  frames: [] as { ms: number; mp: number }[],
};

export const perfsimActive = (): boolean => perfsim.ballast > 0 || perfsim.frameTime;

// ---- ?rafhz: a slower display --------------------------------------------------------------------

/**
 * Replaces requestAnimationFrame so callbacks run on every Nth real vsync only (N from the measured
 * display rate), like a display running at `hz`. Counts vsyncs, never milliseconds, so the spacing
 * stays even.
 */
export function installRafShim(hz: number): void {
  if (typeof window === 'undefined' || !(hz > 0)) return;
  const real = window.requestAnimationFrame.bind(window);
  const cancelReal = window.cancelAnimationFrame.bind(window);
  let pending = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  let last = 0;
  let realId = 0;
  const minGap = 1000 / hz - 2;
  const pump = (ts: number) => {
    realId = 0;
    if (ts - last < minGap) { realId = real(pump); return; }
    last = ts;
    const run = pending;
    pending = new Map();
    for (const cb of run.values()) {
      try { cb(ts); } catch (e) { console.error(e); }
    }
    if (pending.size && !realId) realId = real(pump);
  };
  window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = nextId++;
    pending.set(id, cb);
    if (!realId) realId = real(pump);
    return id;
  };
  window.cancelAnimationFrame = (id: number): void => {
    pending.delete(id);
    if (!pending.size && realId) { cancelReal(realId); realId = 0; }
  };
}

// ---- ?gpuballast: a slower GPU -------------------------------------------------------------------

let ballastMat: ShaderMaterial | null = null;
let ballastScene: Scene | null = null;
const ballastCam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
/** One target per size (a resize every call would add a fixed cost of its own). */
const ballastTargets = new Map<string, WebGLRenderTarget>();

function ballastSetup(): void {
  if (ballastMat) return;
  ballastMat = new ShaderMaterial({
    uniforms: { uIters: { value: 1 }, uSeed: { value: 0.5 } },
    vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
    // a data-dependent loop the compiler cannot fold; the result is written so it is never skipped
    fragmentShader: `
      uniform int uIters; uniform float uSeed;
      void main(){
        vec2 p = gl_FragCoord.xy * 0.001 + uSeed;
        float a = 0.0;
        for (int i = 0; i < 100000; i++) {
          if (i >= uIters) break;
          p = fract(p * 1.37 + vec2(a, 0.31));
          a += sin(p.x * 6.28) * cos(p.y * 6.28);
        }
        gl_FragColor = vec4(fract(a), p, 1.0);
      }`,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new Mesh(new PlaneGeometry(2, 2), ballastMat);
  quad.frustumCulled = false;
  ballastScene = new Scene();
  ballastScene.add(quad);
}

function drawBallast(gl: WebGLRenderer, w: number, h: number, iters: number): void {
  ballastSetup();
  const key = `${w}x${h}`;
  let target = ballastTargets.get(key);
  if (!target) {
    target = new WebGLRenderTarget(w, h, { format: RGBAFormat, type: UnsignedByteType, depthBuffer: false });
    ballastTargets.set(key, target);
    if (ballastTargets.size > 8) {
      const [k0, t0] = ballastTargets.entries().next().value as [string, WebGLRenderTarget];
      t0.dispose();
      ballastTargets.delete(k0);
    }
  }
  ballastMat!.uniforms.uIters!.value = Math.max(1, Math.round(iters));
  ballastMat!.uniforms.uSeed!.value = Math.random();
  const prev = gl.getRenderTarget();
  const auto = gl.autoClear;
  gl.autoClear = false;
  gl.setRenderTarget(target);
  gl.render(ballastScene!, ballastCam);
  lastBallastTex = target.texture;
  gl.setRenderTarget(prev);
  gl.autoClear = auto;
}

// ---- GPU synchronisation -------------------------------------------------------------------------
// A 1-pixel read of the DEFAULT framebuffer does not wait for work drawn into other targets on every
// driver (ANGLE on Metal returns at once). Sampling the target just drawn into a 1x1 RGBA8 target and
// reading THAT pixel back makes the read depend on the work, so it waits for it.
let syncMat: ShaderMaterial | null = null;
let syncScene: Scene | null = null;
let syncTarget: WebGLRenderTarget | null = null;
const syncPx = new Uint8Array(4);

/** Wait until the GPU has finished drawing `tex` (or everything submitted, without one). */
export function gpuSync(gl: WebGLRenderer, tex?: Texture | null): void {
  if (!syncMat) {
    syncMat = new ShaderMaterial({
      uniforms: { uTex: { value: null }, uOn: { value: 0 } },
      vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: 'uniform sampler2D uTex; uniform float uOn; void main(){ vec4 c = uOn > 0.5 ? texture2D(uTex, vec2(0.5)) : vec4(0.0); gl_FragColor = vec4(c.rgb * 0.5, 1.0); }',
      depthTest: false,
      depthWrite: false,
    });
    const quad = new Mesh(new PlaneGeometry(2, 2), syncMat);
    quad.frustumCulled = false;
    syncScene = new Scene();
    syncScene.add(quad);
    syncTarget = new WebGLRenderTarget(1, 1, { format: RGBAFormat, type: UnsignedByteType, depthBuffer: false });
  }
  syncMat.uniforms.uTex!.value = tex ?? null;
  syncMat.uniforms.uOn!.value = tex ? 1 : 0;
  const prev = gl.getRenderTarget();
  const auto = gl.autoClear;
  gl.autoClear = false;
  gl.setRenderTarget(syncTarget);
  gl.render(syncScene!, ballastCam);
  gl.readRenderTargetPixels(syncTarget!, 0, 0, 1, 1, syncPx);
  gl.setRenderTarget(prev);
  gl.autoClear = auto;
}

let lastBallastTex: Texture | null = null;
function sync(gl: WebGLRenderer): void {
  gpuSync(gl, lastBallastTex);
}

/**
 * Measures how many loop iterations per pixel cost 1 ms per megapixel on this GPU (once): the slope
 * between a 2 MP and a 0.25 MP draw, so the synchronisation's own fixed cost cancels out.
 */
function calibrate(gl: WebGLRenderer): void {
  if (perfsim.itersPerMsMp > 0) return;
  const iters = 512;
  const time = (w: number, h: number) => {
    drawBallast(gl, w, h, iters);
    sync(gl);
    const t: number[] = [];
    for (let i = 0; i < 7; i++) {
      sync(gl);
      const t0 = performance.now();
      drawBallast(gl, w, h, iters);
      sync(gl);
      t.push(performance.now() - t0);
    }
    t.sort((a, b) => a - b);
    return t[3]!;
  };
  const big = time(2000, 1000);
  const small = time(500, 500);
  const msPerMp = Math.max(0.05, (big - small) / 1.75);
  perfsim.itersPerMsMp = iters / msPerMp;
  console.info(`[perfsim] ballast calibrated: ${perfsim.itersPerMsMp.toFixed(1)} iterations per ms per MP (${msPerMp.toFixed(2)} ms/MP at ${iters})`);
}

/**
 * Draw the ballast for a w x h render (after the frame's own passes). `share` scales it for passes that
 * are only part of a frame (the probe's scene pass), so the probe sees the same slower GPU as the race.
 */
export function burnBallast(gl: WebGLRenderer, w: number, h: number, share = 1): void {
  benchGl = gl;
  if (!(perfsim.ballast > 0)) return;
  calibrate(gl);
  drawBallast(gl, w, h, perfsim.ballast * share * perfsim.itersPerMsMp);
}

let benchGl: WebGLRenderer | null = null;
/** Remember the renderer for `__perfsim.bench` (calibration checks). */
export function perfsimRenderer(gl: WebGLRenderer): void {
  benchGl = gl;
}

/** Synchronised time (ms, median of n) of one ballast draw at w x h with `iters` iterations. */
function bench(w: number, h: number, iters: number, n = 7): number | null {
  const gl = benchGl;
  if (!gl) return null;
  drawBallast(gl, w, h, iters);
  sync(gl);
  const t: number[] = [];
  for (let i = 0; i < n; i++) {
    sync(gl);
    const t0 = performance.now();
    drawBallast(gl, w, h, iters);
    sync(gl);
    t.push(performance.now() - t0);
  }
  t.sort((a, b) => a - b);
  return +t[Math.floor(n / 2)]!.toFixed(3);
}

/** Around a race frame: GPU-synchronised timing with ?frametime=1, and the ballast. */
let frameT0 = 0;
/** Wait for the frame drawn to the canvas (its last pass writes the default framebuffer, so a read of it depends on the whole frame). */
const screenPx = new Uint8Array(4);
function syncScreen(gl: WebGLRenderer): void {
  const ctx = gl.getContext();
  const prev = gl.getRenderTarget();
  gl.setRenderTarget(null);
  ctx.readPixels(0, 0, 1, 1, ctx.RGBA, ctx.UNSIGNED_BYTE, screenPx);
  gl.setRenderTarget(prev);
}

/** The read-back's own round trip (ms), taken off each frame time. */
let screenOverhead = -1;
export function perfFrameBegin(gl: WebGLRenderer): void {
  if (!perfsim.frameTime) return;
  syncScreen(gl);
  if (screenOverhead < 0) {
    const t: number[] = [];
    for (let i = 0; i < 5; i++) { const t0 = performance.now(); syncScreen(gl); t.push(performance.now() - t0); }
    t.sort((a, b) => a - b);
    screenOverhead = t[2]!;
  }
  frameT0 = performance.now();
}

export function perfFrameEnd(gl: WebGLRenderer, w: number, h: number): void {
  burnBallast(gl, w, h);
  if (!perfsim.frameTime) return;
  if (perfsim.ballast > 0) sync(gl);
  syncScreen(gl);
  perfsim.frames.push({ ms: Math.max(0.01, performance.now() - frameT0 - screenOverhead), mp: (w * h) / 1e6 });
  if (perfsim.frames.length > 2000) perfsim.frames.splice(0, 1000);
}

if (typeof window !== 'undefined') {
  (window as unknown as { __perfsim?: unknown }).__perfsim = {
    state: () => ({ ballast: perfsim.ballast, rafHz: perfsim.rafHz, gpu: perfsim.gpu, itersPerMsMp: perfsim.itersPerMsMp }),
    /** Set the ballast live (ms per MP). */
    gpu: (k: number) => { perfsim.ballast = Math.max(0, k); },
    frameTime: (on: boolean) => { perfsim.frameTime = on; },
    frames: () => perfsim.frames.splice(0),
    bench: (w: number, h: number, iters: number) => bench(w, h, iters),
    calibrate: () => { perfsim.itersPerMsMp = 0; if (benchGl) calibrate(benchGl); return perfsim.itersPerMsMp; },
  };
}
