/**
 * The final seal's skeleton and automatic skin weights, shared by
 * build-seal.mjs (game seals) and build-crowd-seal.mjs (crowd flippers).
 *
 * Source model (Seal_3D_FINAL.glb): upright sitting pose, nose toward +Z,
 * origin on the ground under the body, flippers hanging along the sides,
 * tail lying straight behind on the ground. All landmarks below are in the
 * source's own units (the model is SRC_HEIGHT units tall); the build scripts
 * scale them to metres.
 *
 * Bones (all rest rotations identity, so pose angles are in model axes):
 *   root ── spine ─┬─ chest ─┬─ head
 *                  │         ├─ flipper.L   (+X, the seal's left)
 *                  │         └─ flipper.R
 *                  └─ tail ── tailTip
 */

/** Height of the source model in its own units. */
export const SRC_HEIGHT = 1.521;
/** Upright height in the game, metres (lying, the seal is about 1.6 m long). */
export const SEAL_HEIGHT = 1.25;

export const BONE_NAMES = ['root', 'spine', 'chest', 'head', 'flipper.L', 'flipper.R', 'tail', 'tailTip'];
export const BONE_PARENT = { root: null, spine: 'root', chest: 'spine', head: 'chest', 'flipper.L': 'chest', 'flipper.R': 'chest', tail: 'spine', tailTip: 'tail' };
/** Rest positions, source units. */
export const BONE_REST = {
  root: [0, 0, 0],
  spine: [0, 0.32, 0.11],
  chest: [0, 0.62, 0.11],
  head: [0, 0.93, 0.1],
  'flipper.L': [0.4, 0.84, 0.14],
  'flipper.R': [-0.4, 0.84, 0.14],
  tail: [0, 0.1, -0.2],
  tailTip: [0, 0.08, -0.4],
};

const BI = Object.fromEntries(BONE_NAMES.map((n, i) => [n, i]));

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Flipper weight (0..1) of a point in source units; positive x = left flipper. */
export function flipperWeight(x, y, z) {
  // the flippers hang along the sides between y 0.35 and 0.9, outside the torso (|x| > ~0.37)
  void z;
  return smooth(0.355, 0.41, Math.abs(x)) * smooth(0.3, 0.42, y) * (1 - smooth(0.86, 0.96, y));
}

/** Raw bone weights of a point in source units, written into w (length BONE_NAMES). */
export function boneWeights(x, y, z, w) {
  w.fill(0);
  // spine chain by height: spine -> chest -> head (the neck blend lets the head lift when lying)
  if (y < 0.3) w[BI.spine] = 1;
  else if (y < 0.6) { const k = smooth(0.3, 0.6, y); w[BI.spine] = 1 - k; w[BI.chest] = k; }
  else if (y < 0.78) w[BI.chest] = 1;
  else if (y < 1.02) { const k = smooth(0.78, 1.02, y); w[BI.chest] = 1 - k; w[BI.head] = k; }
  else w[BI.head] = 1;
  // tail: behind the body, low
  const tail = smooth(-0.17, -0.27, z) * (1 - smooth(0.2, 0.32, y));
  const tip = smooth(-0.33, -0.43, z);
  const flip = flipperWeight(x, y, z) * (1 - tail);
  const keep = (1 - tail) * (1 - flip);
  for (let i = 0; i < w.length; i++) w[i] *= keep;
  if (flip > 0) w[x > 0 ? BI['flipper.L'] : BI['flipper.R']] = flip;
  if (tail > 0) { w[BI.tail] = tail * (1 - tip); w[BI.tailTip] = tail * tip; }
}

/**
 * Top-4 joints and normalised weights for n points (positions in metres,
 * `scale` = metres per source unit).
 */
export function skinArrays(pos, scale) {
  const n = pos.length / 3;
  const joints = new Uint8Array(n * 4);
  const weights = new Float32Array(n * 4);
  const w = new Float64Array(BONE_NAMES.length);
  const order = BONE_NAMES.map((_, i) => i);
  for (let i = 0; i < n; i++) {
    boneWeights(pos[i * 3] / scale, pos[i * 3 + 1] / scale, pos[i * 3 + 2] / scale, w);
    order.sort((a, b) => w[b] - w[a]);
    let sum = 0;
    for (let k = 0; k < 4; k++) sum += w[order[k]];
    for (let k = 0; k < 4; k++) {
      joints[i * 4 + k] = order[k];
      weights[i * 4 + k] = sum > 0 ? w[order[k]] / sum : k === 0 ? 1 : 0;
    }
  }
  return { joints, weights };
}
