/**
 * Seal poses (C-sheets) as bone rotations, blended by weight.
 *
 * Rest pose = the final model as delivered: sitting upright, nose +Z,
 * flippers hanging along the sides, tail lying straight behind. That rest
 * pose is 'sit' (start screen, lobby, podium, crowds). Angles are Euler XYZ in
 * model axes (every bone's rest rotation is identity). Handy facts:
 *  - root X = +PI/2 lays the seal on its belly, nose forward (+Z); the
 *    racing poses tip it about 80 degrees;
 *  - once lying, a NEGATIVE X rotation on chest/head lifts the head;
 *  - the tail's X undoes the root's tip (tail X = -root X keeps the tail
 *    flat and straight behind): every racing pose keeps the tail flat and
 *    straight, never curled up (the dive keeps it in line with the body);
 *  - flipper.L sits at +X: upright, +Z raises it out to the side; lying,
 *    +Z swings it out to the side, a negative X brings it forward.
 *
 * `rootPos` (metres) is filled in by fitPoses() so each pose rests on the
 * ground (and the lying poses are centred on the origin); `face` is the
 * determined boost face (0..1: narrowed eyes, see rig.ts).
 */
import { Vector3 } from 'three';
import type { Bone } from 'three';
import type { BoneName, SealInstance } from './rig';

export type PoseName = 'sit' | 'ready' | 'lie' | 'boost' | 'bump' | 'dive' | 'spin' | 'victory' | 'celebrate' | 'train';
export interface Pose {
  rootPos: [number, number, number];
  rot: Partial<Record<BoneName, [number, number, number]>>;
  /** Boost face amount (narrowed, determined eyes). */
  face?: number;
  /** How fitPoses() places it: 'lying' = ground + centred along Z, 'upright' = ground only, 'free' = as given. */
  fit: 'lying' | 'upright' | 'free';
}

/** Forward tip of the racing poses (about 80 degrees). */
const TIP = 1.4;

export const POSES: Record<PoseName, Pose> = {
  // the model's own sitting pose: start screen, lobby, podium, crowds
  sit: { fit: 'upright', rootPos: [0, 0, 0], rot: {} },
  // ready to race: chest up on the front flippers, head up and forward, tail flat behind
  ready: {
    fit: 'lying',
    rootPos: [0, 0, 0],
    rot: {
      root: [1.15, 0, 0],
      chest: [0.05, 0, 0],
      head: [-0.6, 0, 0],
      'flipper.L': [-1.25, 0, 0.3],
      'flipper.R': [-1.25, 0, -0.3],
      tail: [-1.25, 0, 0],
    },
  },
  // belly slide: flat on the belly, head up looking ahead, flippers out to the sides
  lie: {
    fit: 'lying',
    rootPos: [0, 0, 0],
    rot: {
      root: [TIP, 0, 0],
      chest: [-0.25, 0, 0],
      head: [-0.85, 0, 0],
      'flipper.L': [-0.45, 0, 1.1],
      'flipper.R': [-0.45, 0, -1.1],
      tail: [-TIP - 0.1, 0, 0],
      tailTip: [0, 0, 0],
    },
  },
  // boost: stretched flat, head low and forward, flippers swept back, determined face
  boost: {
    fit: 'lying',
    face: 1,
    rootPos: [0, 0, 0],
    rot: {
      root: [TIP + 0.12, 0, 0],
      chest: [-0.2, 0, 0],
      head: [-0.8, 0, 0],
      'flipper.L': [0.1, 0, 0.18],
      'flipper.R': [0.1, 0, -0.18],
      tail: [-TIP - 0.22, 0, 0],
    },
  },
  // belly bump: lying, body curled toward the hit side, that flipper up (sign mirrored at runtime)
  bump: {
    fit: 'lying',
    rootPos: [0, 0, 0],
    rot: {
      root: [TIP, 0, 0],
      chest: [-0.55, 0.3, 0.35],
      head: [-0.6, 0.35, 0.15],
      'flipper.L': [-2.3, 0, 0.8],
      'flipper.R': [-0.3, 0, -0.6],
      tail: [-TIP - 0.1, 0, 0],
    },
  },
  // the cave lake dive: nose down into the hole, back arched, flippers tucked
  dive: {
    fit: 'lying',
    rootPos: [0, 0, 0],
    rot: {
      root: [TIP + 0.55, 0, 0],
      chest: [-0.1, 0, 0],
      head: [-0.2, 0, 0],
      'flipper.L': [0.1, 0, 0.25],
      'flipper.R': [0.1, 0, -0.25],
      tail: [-TIP, 0, 0],
    },
  },
  // spin out: flippers flung out (the barrel roll itself is applied at runtime)
  spin: {
    fit: 'lying',
    rootPos: [0, 0, 0],
    rot: {
      root: [TIP, 0.55, 0],
      chest: [-0.15, 0, 0],
      head: [-0.6, 0, 0.2],
      'flipper.L': [-0.5, 0, 1.6],
      'flipper.R': [-0.5, 0, -1.6],
      tail: [-TIP - 0.1, 0, 0],
    },
  },
  // the trophy shot victory: upright, both flippers thrown up overhead, head tipped back a little
  victory: {
    fit: 'upright',
    rootPos: [0, 0, 0],
    rot: {
      root: [-0.05, 0, 0],
      head: [-0.15, 0, 0],
      'flipper.L': [0, 0, 2.85],
      'flipper.R': [0, 0, -2.85],
    },
  },
  // celebrating: upright, flippers together in front of the chest (clap)
  celebrate: {
    fit: 'upright',
    rootPos: [0, 0, 0],
    rot: {
      root: [0.05, 0, 0],
      head: [-0.1, 0, 0],
      'flipper.L': [-1.95, 0, -0.6],
      'flipper.R': [-1.95, 0, 0.6],
    },
  },
  // Seal Train: lying, head up, both flippers reaching forward to hold the seal ahead
  train: {
    fit: 'lying',
    rootPos: [0, 0, 0],
    rot: {
      root: [TIP - 0.1, 0, 0],
      chest: [-0.2, 0, 0],
      head: [-0.75, 0, 0],
      'flipper.L': [-2.0, 0, 0.7],
      'flipper.R': [-2.0, 0, -0.7],
      tail: [-TIP, 0, 0],
    },
  },
};

/** Accumulator for blending poses: rotations, root position and face as plain numbers. */
export class PoseMix {
  readonly rootPos = [0, 0, 0];
  readonly rot = new Map<BoneName, [number, number, number]>();
  face = 0;
  private total = 0;

  reset(): this {
    this.rootPos.fill(0);
    for (const v of this.rot.values()) v.fill(0);
    this.face = 0;
    this.total = 0;
    return this;
  }

  add(p: Pose, w: number, mirrorX = false): this {
    if (w <= 0) return this;
    this.total += w;
    for (let i = 0; i < 3; i++) this.rootPos[i]! += p.rootPos[i]! * w;
    for (const [name, r] of Object.entries(p.rot) as [BoneName, [number, number, number]][]) {
      // mirroring across the body plane swaps the flippers and flips Y/Z rotations
      const key = mirrorX ? mirrorName(name) : name;
      let tgt = this.rot.get(key);
      if (!tgt) { tgt = [0, 0, 0]; this.rot.set(key, tgt); }
      tgt[0] += r[0] * w; tgt[1] += (mirrorX ? -r[1] : r[1]) * w; tgt[2] += (mirrorX ? -r[2] : r[2]) * w;
    }
    this.face += (p.face ?? 0) * w;
    return this;
  }

  /** Normalise by total weight and write to the bones. Extra offsets can be added to bone rotations afterwards. */
  apply(bones: Record<BoneName, Bone>): void {
    const k = this.total > 0 ? 1 / this.total : 0;
    for (const [name, b] of Object.entries(bones) as [BoneName, Bone][]) {
      const r = this.rot.get(name);
      if (r) b.rotation.set(r[0] * k, r[1] * k, r[2] * k);
      else b.rotation.set(0, 0, 0);
    }
    const rest = bones.root.userData.rest as Vector3;
    bones.root.position.set(rest.x + this.rootPos[0]! * k, rest.y + this.rootPos[1]! * k, rest.z + this.rootPos[2]! * k);
  }

  /** The blended boost-face amount (after apply's normalisation). */
  faceAmount(): number {
    return this.total > 0 ? this.face / this.total : 0;
  }
}

function mirrorName(n: BoneName): BoneName {
  return n === 'flipper.L' ? 'flipper.R' : n === 'flipper.R' ? 'flipper.L' : n;
}

let fitted = false;
const _v = new Vector3();

/**
 * Sets every pose's rootPos so it rests on the ground (lowest skinned vertex
 * at y = 0) and, lying, is centred along Z on the origin (nose to tail tip).
 * Measured once on the far LOD (or the hero) with three's CPU skinning, on
 * a seal whose group sits at the origin (a freshly created one).
 */
export function fitPoses(seal: SealInstance): void {
  if (fitted) return;
  fitted = true;
  const mesh = seal.lod ?? seal.hero;
  const mix = new PoseMix();
  const n = mesh.geometry.getAttribute('position').count;
  for (const p of Object.values(POSES)) {
    if (p.fit === 'free') continue;
    p.rootPos = [0, 0, 0];
    mix.reset().add(p, 1).apply(seal.bones);
    seal.group.updateMatrixWorld(true);
    mesh.skeleton.update();
    let minY = Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      mesh.getVertexPosition(i, _v);
      if (_v.y < minY) minY = _v.y;
      if (_v.z < minZ) minZ = _v.z;
      if (_v.z > maxZ) maxZ = _v.z;
    }
    p.rootPos = [0, -minY, p.fit === 'lying' ? -(minZ + maxZ) / 2 : 0];
  }
  mix.reset().apply(seal.bones);
}
