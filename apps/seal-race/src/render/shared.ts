/**
 * Per-frame render data shared between scene components (written by the
 * driver and the seal renderer, read by the camera, effects and HUD). Plain
 * typed arrays, no React state: this changes 60+ times a second.
 */
import type { Camera, Scene, WebGLRenderer } from 'three';
import { warmRaceScene } from './warm';
import type { TrackPath } from './trackPath';
import { spawnOrder } from '../game/sim';
import type { TrackDef } from '../game/sim';

const MAX = 16;

/** Player-inside-a-tunnel signal (0..1), written every frame by props/Tunnels.tsx, read by ui/tunnel.ts. */
export const tunnelSignal = { inside: false, amount: 0, id: -1 };

export const frameShared = {
  alpha: 1,
  path: null as TrackPath | null,
  /** World position of each seal (on the surface, before hop). */
  pos: new Float32Array(MAX * 3),
  fwd: new Float32Array(MAX * 3),
  up: new Float32Array(MAX * 3),
  right: new Float32Array(MAX * 3),
  /** Interpolated distance along the track, metres. */
  s: new Float32Array(MAX),
  /** Lateral offset from the centre line, metres. */
  lat: new Float32Array(MAX),
  /** Speed, m/s. */
  speed: new Float32Array(MAX),
  /** Visual height of each seal over the road from a ramp ride / its air arc (m; the camera follows part of it). */
  hop: new Float32Array(MAX),
  /** Camera shake energy (decays). */
  shake: 0,
  /** Route of each seal (0 = main track, k = branch k; Ice Canyon dive tunnels and the waterfall shortcut). */
  route: new Int8Array(MAX),
  /** 0..1: how far the camera is inside an underwater dive tunnel (eased; Ice Canyon). */
  underwater: 0,
  /** Ice Canyon dive: 1 while the CAMERA is under the lake surface, 0 above it, -1 away from any dive (Camera.tsx). */
  diveCam: -1,
  /** 0..1: how far the camera is inside the waterfall shortcut passage (eased). */
  shortcut: 0,
  /** Debug (window.__sealView): a fixed camera distance (route-virtual s) instead of the player, or NaN. */
  viewS: NaN,
  viewLat: 0,
};

if (typeof window !== 'undefined') {
  // debug: __sealView(s, lat?) parks the chase camera at distance s (metres, route-virtual); __sealView() returns to the player
  (window as unknown as Record<string, unknown>).__sealView = (s?: number, lat = 0) => { frameShared.viewS = s ?? NaN; frameShared.viewLat = lat; };
}

/** Spacing between the pods of a start row, metres (about one lane: one pod per lane with 10 seats). */
export const POD_SPACING = 1.75;

/**
 * Pod lateral offset per seat. The sim assigns seat -> spawn slot with
 * spawnOrder(seed); each slot carries its pod index (0..4 with SEATS = 10,
 * left to right), which is presentation only: during the countdown seals
 * sit in their pods, then glide into their sim lane after GO. The row is
 * centred from the slot data, so any pod count works.
 */
export function startLayoutLateral(track: TrackDef, seed: number, seats: number): Float32Array {
  const out = new Float32Array(seats);
  const perm = spawnOrder(seed, track.spawnSlots.length);
  let maxPod = 0;
  for (const slot of track.spawnSlots) if (slot.pod > maxPod) maxPod = slot.pod;
  const centre = maxPod / 2;
  for (let seat = 0; seat < seats; seat++) {
    const slot = track.spawnSlots[perm[seat] ?? seat];
    out[seat] = slot ? (slot.pod - centre) * POD_SPACING : 0;
  }
  return out;
}

/**
 * Compile every program the scene can use, including objects other layers
 * hide by distance, so nothing stalls the first time it comes into view.
 * The work is spread over frames (render/warm.ts): programs compile in
 * parallel against the post chain's HDR target, then every object is drawn
 * once in batches (geometry upload, shadow and transmission programs) and the
 * textures are uploaded. The post chain holds its renders meanwhile; whatever
 * the lobby already prepared costs almost nothing here.
 */
export function compileAll(gl: WebGLRenderer, scene: Scene, camera: Camera): void {
  warmRaceScene(gl, scene, camera);
}
