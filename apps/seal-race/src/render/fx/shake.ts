/**
 * Camera shake, applied on top of whatever the chase camera decided.
 *
 * Trauma model: `frameShared.shake` holds the trauma (0..~1.5; set it with
 * `kickShake(amount)` or by writing a bigger value). The visible shake is
 * trauma², so small knocks stay subtle and a real hit is short and punchy.
 * Trauma decays in about a third of a second.
 *
 * The offset is additive and undone at the start of the next frame, so the
 * camera's own follow springs never see it:
 *
 *   useFrame(() => {
 *     undoCameraShake(camera);   // first thing
 *     ...follow, lookAt...
 *     applyCameraShake(camera, dt, boostRumble);  // last thing
 *   })
 */
import { Vector3 } from 'three';
import type { Camera } from 'three';
import { frameShared } from '../shared';
import { lookZone } from '../look/Lighting';
import { cameraMotionFull } from '../cameraPrefs';
import { PLAYER_SEAT } from '../../game/loop';
import { boostAim } from './boostAim';

const MAX_OFFSET = 0.16; // metres at full trauma
const MAX_ROLL = 0.045; // radians at full trauma
const MAX_PITCH = 0.018;
const DECAY = 7.5; // 1/s

const state = { t: Math.random() * 100, offset: new Vector3(), applied: false, right: new Vector3(), up: new Vector3() };

/** Test-only camera offset for reference screenshots (metres back / up, extra pitch down in radians). */
/**
 * Boost framing, additive. The chase camera (Camera.tsx) now does the small C4b pull-back itself
 * (+0.8 m back, +0.6 m up, look point lowered), so this layer only adds a slight tip toward the
 * seal. amount 0 turns it off.
 */
export const BOOST_FRAMING = { amount: 1, back: 0, up: 0, tilt: 0.12 };
const aim = new Vector3();
const shakeOff = new Vector3();

export const cameraTest = { back: 0, up: 0, pitch: 0, /** > 0: place the camera this far straight behind the player (C4b-style reference view) */ follow: 0, height: 3.4, ahead: 3 };
const tgt = new Vector3();
const fwd = new Vector3();

/** Add trauma (0..1 is a normal range; it is capped at 1.5). */
export function kickShake(amount: number): void {
  frameShared.shake = Math.min(1.5, Math.max(frameShared.shake, amount));
}

/** Smooth pseudo noise in -1..1 from a few incommensurate sines (no allocations). */
function wobble(t: number, seed: number): number {
  return (Math.sin(t * 1.0 + seed) * 0.5 + Math.sin(t * 2.31 + seed * 1.7) * 0.3 + Math.sin(t * 4.79 + seed * 2.9) * 0.2);
}

/** Remove last frame's offset (call before the camera follow runs). */
export function undoCameraShake(camera: Camera): void {
  if (!state.applied) return;
  camera.position.sub(state.offset);
  state.offset.set(0, 0, 0);
  state.applied = false;
}

/**
 * Apply this frame's shake after the camera has been placed and aimed.
 * `rumble` (0..1) adds a faint high-frequency buzz while boosting.
 */
export function applyCameraShake(camera: Camera, dt: number, rumble = 0): void {
  if (cameraTest.follow > 0) {
    const fs = frameShared;
    const i = PLAYER_SEAT * 3;
    const px = fs.pos[i]!, py = fs.pos[i + 1]!, pz = fs.pos[i + 2]!;
    state.offset.set(px - fs.fwd[i]! * cameraTest.follow, py + cameraTest.height, pz - fs.fwd[i + 2]! * cameraTest.follow).sub(camera.position);
    camera.position.add(state.offset);
    state.applied = true;
    tgt.set(px + fs.fwd[i]! * cameraTest.ahead, py + fs.fwd[i + 1]! * cameraTest.ahead, pz + fs.fwd[i + 2]! * cameraTest.ahead);
    camera.lookAt(tgt);
    camera.updateMatrixWorld();
    return;
  }
  if (cameraTest.back || cameraTest.up || cameraTest.pitch) {
    camera.updateMatrixWorld();
    fwd.setFromMatrixColumn(camera.matrixWorld, 2); // +Z = backwards
    state.offset.copy(fwd).multiplyScalar(cameraTest.back);
    state.offset.y += cameraTest.up;
    camera.position.add(state.offset);
    state.applied = true;
    camera.rotateX(-cameraTest.pitch);
    camera.updateMatrixWorld();
    return;
  }
  // boost framing (C4b): while the player boosts, ease the camera back and up and tip it toward
  // the seal so the DAG trail behind it is in view. `rumble` is the camera's own smoothed boost
  // level (~0.3 s blend). Damped inside tunnels and caverns so it never pokes through a roof.
  state.offset.set(0, 0, 0);
  const pull = rumble * BOOST_FRAMING.amount * (1 - lookZone.inside * 0.85);
  if (pull > 0.002) {
    camera.updateMatrixWorld();
    fwd.setFromMatrixColumn(camera.matrixWorld, 2);
    fwd.y = 0;
    if (fwd.lengthSq() > 1e-6) fwd.normalize();
    // where the live camera is looking now
    tgt.setFromMatrixColumn(camera.matrixWorld, 2).multiplyScalar(-15).add(camera.position);
    state.offset.copy(fwd).multiplyScalar(BOOST_FRAMING.back * pull);
    state.offset.y += BOOST_FRAMING.up * pull;
    camera.position.add(state.offset);
    state.applied = true;
    // tip toward the local player's own seal (online the player is rarely seat 0)
    // a far or non-finite aim (no frame for the seat yet, a correction snap) never turns the view
    if (boostAim(frameShared.pos, frameShared.fwd, PLAYER_SEAT, camera.position, aim)) tgt.lerp(aim, BOOST_FRAMING.tilt * pull);
    camera.lookAt(tgt);
  }
  const trauma = Math.min(1, frameShared.shake);
  frameShared.shake = frameShared.shake > 0.002 ? frameShared.shake * Math.exp(-DECAY * dt) : 0;
  // camera motion Reduced (Settings, or the system's reduced-motion request): no shake, no boost buzz
  const motion = cameraMotionFull() ? 1 : 0;
  const k = trauma * trauma * motion;
  const r = rumble * 0.012 * motion;
  if (k < 1e-5 && r < 1e-5) return;
  state.t += dt * 38;
  const t = state.t;
  camera.updateMatrixWorld();
  state.right.setFromMatrixColumn(camera.matrixWorld, 0);
  state.up.setFromMatrixColumn(camera.matrixWorld, 1);
  const ox = wobble(t, 1.3) * (k * MAX_OFFSET) + wobble(t * 2.7, 4.1) * r;
  const oy = wobble(t, 7.9) * (k * MAX_OFFSET * 0.8) + wobble(t * 2.3, 9.2) * r;
  shakeOff.copy(state.right).multiplyScalar(ox).addScaledVector(state.up, oy);
  state.offset.add(shakeOff);
  camera.position.add(shakeOff);
  state.applied = true;
  // rotation is rebuilt by lookAt every frame, so roll and pitch need no undo
  camera.rotateZ(wobble(t * 0.8, 3.3) * k * MAX_ROLL);
  camera.rotateX(wobble(t * 1.1, 5.6) * k * MAX_PITCH);
  camera.updateMatrixWorld();
}
