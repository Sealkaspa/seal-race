/**
 * The lobby probe: times the warm race copy's scene pass, GPU-synchronised
 * (a 1-pixel read that depends on the target just drawn, before and after: a read of the default
 * framebuffer alone does not wait for off-screen work on every driver), at two sizes interleaved so thermal drift hits both alike:
 * 3 warm frames, then up to 10 samples per size, one per animation frame, capped at 2.5 s. Any
 * 640x360 sample over 60 ms ends it early (LOW). A CPU probe (300 sim ticks, 10 seats) scales the
 * main thread's share. probeModel.ts turns the numbers into a tier.
 */
import { HalfFloatType, WebGLRenderTarget } from 'three';
import type { Camera, PerspectiveCamera, Scene, WebGLRenderer } from 'three';
import { COUNTDOWN_TICKS, SEATS, botInputs, createRace, step, tracks } from '../../game/sim';
import type { InputEvent } from '../../game/sim';
import { burnBallast, gpuSync } from '../fx/perfsim';
import { ABORT_MS, PROBE_SIZES, ballastShare, fitProbe } from './probeModel.ts';
import type { ProbeFit, ProbeSample } from './probeModel.ts';
import type { QualityTier } from '../look/profile.ts';

const nextFrame = () => new Promise<number>((r) => requestAnimationFrame(r));

/** Scene draws per sample, and frames that only warm the GPU up. */
const REPS = 3;
const WARM = 6;

export interface ProbeRun {
  fit: ProbeFit;
  samples: ProbeSample[];
  aborted: boolean;
  ms: number;
  calls: number;
  /** The synchronisation's own time (ms), taken off each sample. */
  overhead: number;
}

/** Scene-pass probe of the current tier (`msaa` = its scene buffer's samples). */
export async function probeScene(
  gl: WebGLRenderer, scene: Scene, camera: Camera, tier: QualityTier, msaa: number, stopped: () => boolean, track?: string,
): Promise<ProbeRun | null> {
  const t0 = performance.now();
  const targets = PROBE_SIZES.map(({ w, h }) => new WebGLRenderTarget(w, h, { type: HalfFloatType, samples: msaa }));
  const cam = camera as PerspectiveCamera;
  const samples: ProbeSample[] = [];
  const prev = gl.getRenderTarget();
  const aspect = cam.aspect;
  // the ballast (?gpuballast) stands for a slower GPU: in the scene pass it is that pass's share of a frame
  const share = ballastShare(tier, track);
  let aborted = false;
  let calls = 0;
  // the synchronisation's own round trip (a few ms on some drivers) is not the scene's cost
  const over: number[] = [];
  for (let i = 0; i < 5; i++) {
    gpuSync(gl, targets[1]!.texture);
    const t = performance.now();
    gpuSync(gl, targets[1]!.texture);
    over.push(performance.now() - t);
  }
  over.sort((a, b) => a - b);
  const overhead = over[2]!;
  try {
    // each sample draws the scene REPS times back to back: a 3 ms burst on a fast GPU is mostly clock
    // ramp-up and noise (an idle GPU runs at low clocks), a ~10 ms one is the GPU at work; the first
    // WARM frames ramp it up and are not kept. A slow GPU drops to one draw per sample.
    let reps = REPS;
    for (let i = 0; i < WARM + 32; i++) {
      await nextFrame();
      if (stopped() || document.visibilityState !== 'visible') return null;
      const k = i % 2;
      const rt = targets[k]!;
      const size = PROBE_SIZES[k]!;
      cam.aspect = size.w / size.h;
      cam.updateProjectionMatrix();
      gpuSync(gl, targets[1 - k]!.texture);
      const s0 = performance.now();
      gl.setRenderTarget(rt);
      for (let r = 0; r < reps; r++) {
        gl.render(scene, cam);
        burnBallast(gl, size.w, size.h, share);
      }
      gpuSync(gl, rt.texture);
      const ms = Math.max(0.01, (performance.now() - s0 - overhead) / reps);
      if (i === 0 && ms > 12) reps = 1;
      if (i === 2) calls = gl.info.render.calls;
      if (i >= WARM) {
        samples.push({ mp: (size.w * size.h) / 1e6, ms });
        if (k === 1 && ms > ABORT_MS) { aborted = true; break; }
      }
      if (performance.now() - t0 > 2500 && samples.length >= 4) break;
    }
  } finally {
    gl.setRenderTarget(prev);
    cam.aspect = aspect;
    cam.updateProjectionMatrix();
    for (const t of targets) t.dispose();
  }
  return { fit: fitProbe(samples), samples, aborted, ms: Math.round(performance.now() - t0), calls, overhead: +overhead.toFixed(2) };
}

/** Main-thread probe: 300 ticks of a 10-seat race with bots (ms). Runs in two slices to stay short per frame. */
export async function probeCpu(stopped: () => boolean): Promise<number | null> {
  const st = createRace({ track: tracks['glacier-run'], seats: SEATS, seed: 7, humans: [] });
  // past the countdown first (cheap ticks), so the timed ones are racing ticks
  for (let i = 0; i < COUNTDOWN_TICKS + 30; i++) step(st, []);
  let total = 0;
  for (let slice = 0; slice < 3; slice++) {
    await nextFrame();
    if (stopped()) return null;
    const t0 = performance.now();
    for (let i = 0; i < 100; i++) {
      const inputs: InputEvent[] = [];
      for (let seat = 0; seat < SEATS; seat++) for (const e of botInputs(st, seat)) inputs.push(e);
      step(st, inputs);
    }
    total += performance.now() - t0;
  }
  return +total.toFixed(2);
}
