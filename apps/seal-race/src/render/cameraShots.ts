/**
 * Cinematic camera shots for the chase camera (Camera.tsx blends them in and out):
 *  - the start flyover: over the countdown the camera swings from high in front of the grid, round its side
 *    and down to behind your seal, settling into the countdown framing before GO (any key or click skips it);
 *  - the finish shot when YOU cross: a low trackside camera 30 m past the line looking back up the road at the
 *    arch, the stands and the statues as your seal crosses, then panning with it down the run-out (clear of every
 *    seal on its way to a pad); a photo finish (another seal within a third of a second) is a long lens
 *    across the line instead, following the pair.
 * Never while you race: the flyover is over before GO, the finish shot starts at your own finish. Both stay above
 * the road (the lateral offset is capped at the road edge), so they never pass through banks, cliffs or stands.
 * Presentation only; nothing here reads input or touches the simulation.
 */
import { Vector3 } from 'three';
import { frameAt, halfWidthAt, mainSOf } from './trackPath';
import type { TrackPath, makeFrame } from './trackPath';
import { frameShared } from './shared';
import type { RaceRunner } from '../game/loop';

type Frame = ReturnType<typeof makeFrame>;

export const CINE = {
  /** Flyover: seconds of countdown it lasts, and when it starts handing over to the chase view. */
  FLY_END: 2.3,
  FLY_BLEND: 1.4,
  FLY_FOV: 52,
  /** Finish shot: seconds held, then the blend back to the chase view (spectating starts after both). */
  FIN_HOLD: 2.0,
  FIN_BLEND: 0.6,
  FIN_FOV: 38,
  PHOTO_FOV: 30,
  /** A photo finish: another seal within this many seconds of you at the line. */
  PHOTO_GAP_S: 0.35,
};

/** Smoothstep on 0..1 (clamped). */
export function smooth01(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
}

/** Closest the finish camera comes to any seal (m). */
const FIN_MIN_DIST = 4.2;
/** The finish shot waits this far past the line (m), and looks this high over the line while your seal is far (m). */
const FIN_BACK = 30;
const FIN_ARCH_LOOK = 6.5;
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const grid = new Vector3();
const seal = new Vector3();

/** Centre of the field (all seals' drawn positions). */
function fieldCentre(runner: RaceRunner, out: Vector3): Vector3 {
  out.set(0, 0, 0);
  const n = runner.seats;
  for (let i = 0; i < n; i++) out.x += frameShared.pos[i * 3]!, out.y += frameShared.pos[i * 3 + 1]!, out.z += frameShared.pos[i * 3 + 2]!;
  return out.multiplyScalar(1 / Math.max(1, n));
}

/**
 * The flyover at progress u (0..1): an orbit round the grid from in front (high, looking back at the seals' faces
 * and the start) over the side of your pod to behind it. Along the track spline, so it follows the slope and bends.
 */
export function flyoverPose(path: TrackPath, runner: RaceRunner, s: number, lat: number, u: number, anchor: Vector3, pos: Vector3, look: Vector3, f: Frame): void {
  const e = smooth01(u);
  const th = lerp(0.1 * Math.PI, Math.PI, e);
  const R = lerp(21, 10, e);
  const H = lerp(8.5, 5.8, e);
  const side = lat >= 0 ? 1 : -1;
  const ps = s + R * Math.cos(th);
  frameAt(path, ps, f);
  const hw = halfWidthAt(mainSOf(path, ps));
  const l = side * Math.sin(th) * Math.max(0, hw - 0.8);
  pos.copy(f.p).addScaledVector(f.r, l).addScaledVector(f.u, H);
  fieldCentre(runner, grid);
  grid.y += 0.8;
  seal.copy(anchor);
  seal.y += 0.6;
  look.copy(grid).lerp(seal, e * e);
}

/** The finish shot at t seconds after your finish (see the file comment). */
export function finishCam(path: TrackPath, runner: RaceRunner, photo: boolean, side: number, rival: number, sealS: number, anchor: Vector3, t: number, pos: Vector3, look: Vector3, f: Frame): void {
  const L = runner.config.track.length / 1000;
  // trackside: it waits well past the line (on the line for a photo finish), low, looking back up the road at the
  // arch, its emblem, the stands and the statues as your seal crosses; then it dollies along beside the
  // seal(s) down the run-out, a side-on tracking shot, so they do not shrink away toward their pads
  const s0 = photo ? L + 1.2 : L + FIN_BACK;
  const lead = photo ? -1.5 : 1.0;
  const camS = Math.max(s0, sealS + lead);
  frameAt(path, camS, f);
  const hw = halfWidthAt(mainSOf(path, camS));
  const h = photo ? 1.15 : 1.5 + Math.min(1, t) * 0.2;
  pos.copy(f.p).addScaledVector(f.r, side * Math.max(0, hw - (photo ? 0.4 : 1.2))).addScaledVector(f.u, h);
  // the lineup pads spread across the run-out: no seal (yours or another on its way to a pad) may fill the frame,
  // so the camera keeps FIN_MIN_DIST from every one (stepping back along the line of sight, then inside the road)
  const lim = hw - 0.3;
  for (let i = 0; i < runner.seats; i++) {
    seal.set(frameShared.pos[i * 3]!, frameShared.pos[i * 3 + 1]!, frameShared.pos[i * 3 + 2]!);
    seal.subVectors(pos, seal);
    const d = seal.length();
    if (d >= FIN_MIN_DIST || d < 1e-3) continue;
    pos.addScaledVector(seal, (FIN_MIN_DIST - d) / d);
    seal.copy(pos).sub(f.p);
    const l = seal.dot(f.r);
    if (Math.abs(l) > lim) pos.addScaledVector(f.r, Math.sign(l) * lim - l);
    pos.y = Math.max(pos.y, f.p.y + 1.1);
  }
  look.copy(anchor);
  look.y += 0.55;
  if (photo && rival >= 0) {
    seal.set(frameShared.pos[rival * 3]!, frameShared.pos[rival * 3 + 1]!, frameShared.pos[rival * 3 + 2]!);
    look.lerp(seal, 0.5);
  } else if (!photo) {
    // while your seal is still far up the road, frame the arch (its emblem high in the shot) over it; as it
    // comes close the shot settles on the seal
    frameAt(path, L, f);
    grid.copy(f.p).addScaledVector(f.u, FIN_ARCH_LOOK);
    const far = smooth01((pos.distanceTo(anchor) - 8) / 16);
    look.lerp(grid, far * 0.75);
  }
}
