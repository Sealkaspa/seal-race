import type { Vector3 } from 'three';

/** The boost tilt's aim point must lie within this distance of the camera (40 m, squared). */
export const BOOST_AIM_MAX_SQ = 40 * 40;

/**
 * Where the boost framing tips the camera: 5 m ahead of the local player's own seal. Online the player
 * is rarely seat 0, so the seat is always passed in. Returns false (and leaves the view alone) when the
 * seat has no usable frame yet, or the point is far from the camera (a correction snap).
 */
export function boostAim(
  pos: ArrayLike<number>, fwd: ArrayLike<number>, seat: number, camera: Vector3, out: Vector3,
): boolean {
  const i = seat * 3;
  out.set(pos[i]! + fwd[i]! * 5, pos[i + 1]! + fwd[i + 1]! * 5, pos[i + 2]! + fwd[i + 2]! * 5);
  const d2 = out.distanceToSquared(camera);
  return Number.isFinite(d2) && d2 < BOOST_AIM_MAX_SQ;
}
