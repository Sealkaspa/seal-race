/**
 * PLACEHOLDER SEAL: the code-built stand-in used until the seal GLB loads.
 *
 * Built procedurally from Three primitives so the game is playable before the
 * real model exists. It follows the character sheet (REF-01_B5_Turnaround):
 * chubby bean body with a big round head, cream belly and muzzle, dark-teal
 * nose, two darker spots above big glossy eyes, thin whiskers, smooth front
 * flippers and a two-lobe tail fan pointing straight back.
 *
 * Three geometries are shared by all 16 seals (instanced): the rigid body
 * (everything coloured by vertex colour, one draw call), a flipper (32
 * instances) and the tail fan (16). Total about 6k triangles per seal.
 *
 * Local frame: nose toward +Z, +Y up, origin on the ground under the belly.
 */
import {
  BoxGeometry, BufferGeometry, Color, Float32BufferAttribute, LatheGeometry, SphereGeometry, Vector2,
} from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// Sampled from the turnaround sheet.
export const SEAL_TEAL = new Color('#55cfbf');
export const SEAL_CREAM = new Color('#f4e8cf');
export const SEAL_DARK_TEAL = new Color('#2d6f78');
export const SEAL_EYE = new Color('#1d3442');
export const SEAL_WHISKER = new Color('#33505c');

/** Lift so the belly rests on the ground (body axis height). */
const AXIS_Y = 0.33;
/** Flatten the round body so it reads as belly-down on the snow. */
const SQUISH_Y = 0.84;

function colorize(g: BufferGeometry, c: Color): BufferGeometry {
  const n = g.getAttribute('position').count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  g.setAttribute('color', new Float32BufferAttribute(arr, 3));
  // keep attributes identical across parts so they can be merged
  g.deleteAttribute('uv');
  return g;
}

function ellipsoid(r: number, sx: number, sy: number, sz: number, x: number, y: number, z: number, c: Color, seg = 16): BufferGeometry {
  const g = new SphereGeometry(r, seg, Math.max(8, Math.round(seg * 0.75)));
  g.scale(sx, sy, sz);
  g.translate(x, y, z);
  return colorize(g, c);
}

function bodyLathe(): BufferGeometry {
  // (radius, axis position) from tail tip to nose tip; the dip at ~0.05 is the
  // soft "neck" line between the head and the body hump seen in the belly slide.
  const pts: [number, number][] = [
    [0.0, -0.8], [0.1, -0.78], [0.13, -0.72], [0.22, -0.62], [0.33, -0.48], [0.4, -0.28],
    [0.41, -0.12], [0.385, 0.04], [0.4, 0.18], [0.39, 0.32], [0.33, 0.46], [0.2, 0.56], [0.0, 0.6],
  ];
  const v = pts.map(([r, y]) => new Vector2(r, y));
  const g = new LatheGeometry(v, 36);
  g.rotateX(Math.PI / 2);
  return colorize(g, SEAL_TEAL);
}

function whisker(side: number, k: number): BufferGeometry {
  const g = new BoxGeometry(0.3, 0.008, 0.008);
  g.translate(0.15, 0, 0);
  g.rotateZ((k - 1) * 0.16 * side);
  g.rotateY(-0.18 * side);
  if (side < 0) g.rotateY(Math.PI);
  g.translate(0.11 * side, -0.035 + k * 0.025, 0.56);
  return colorize(g, SEAL_WHISKER);
}

/** Head, body, face and belly: one rigid mesh, vertex coloured. */
export function buildSealBody(): BufferGeometry {
  const parts: BufferGeometry[] = [
    bodyLathe(),
    // belly: cream oval along the underside
    ellipsoid(1, 0.35, 0.27, 0.62, 0, -0.12, -0.08, SEAL_CREAM, 20),
    // muzzle: two cheek lobes + chin
    ellipsoid(0.12, 1.05, 0.85, 0.9, 0.075, -0.06, 0.5, SEAL_CREAM),
    ellipsoid(0.12, 1.05, 0.85, 0.9, -0.075, -0.06, 0.5, SEAL_CREAM),
    ellipsoid(0.09, 1.2, 0.7, 0.9, 0, -0.13, 0.47, SEAL_CREAM),
    // nose
    ellipsoid(0.055, 1.25, 0.85, 0.9, 0, 0.0, 0.6, SEAL_DARK_TEAL, 12),
    // spots above the eyes
    ellipsoid(0.045, 1.1, 0.45, 0.7, 0.12, 0.27, 0.37, SEAL_DARK_TEAL, 10),
    ellipsoid(0.045, 1.1, 0.45, 0.7, -0.12, 0.27, 0.37, SEAL_DARK_TEAL, 10),
    // big glossy eyes + highlights
    ellipsoid(0.085, 1, 1.05, 0.7, 0.18, 0.14, 0.45, SEAL_EYE, 14),
    ellipsoid(0.085, 1, 1.05, 0.7, -0.18, 0.14, 0.45, SEAL_EYE, 14),
    ellipsoid(0.026, 1, 1, 1, 0.16, 0.18, 0.5, new Color('#ffffff'), 8),
    ellipsoid(0.026, 1, 1, 1, -0.2, 0.18, 0.5, new Color('#ffffff'), 8),
  ];
  for (const side of [1, -1]) for (let k = 0; k < 3; k++) parts.push(whisker(side, k));
  const merged = mergeGeometries(parts, false);
  if (!merged) throw new Error('seal body merge failed');
  merged.scale(1, SQUISH_Y, 1);
  merged.translate(0, AXIS_Y, 0);
  merged.computeBoundingSphere();
  return merged;
}

/** Shoulder pivots on the body (local, before animation). */
export const FLIPPER_PIVOT_X = 0.33;
export const FLIPPER_PIVOT_Y = AXIS_Y - 0.08;
export const FLIPPER_PIVOT_Z = 0.08;

/** Smooth rounded front flipper, pivot at its root, extending backward (-Z). */
export function buildFlipper(): BufferGeometry {
  const g = new SphereGeometry(1, 14, 10);
  g.scale(0.085, 0.045, 0.27);
  g.translate(0, 0, -0.2);
  return colorize(g, SEAL_TEAL);
}

export const TAIL_PIVOT_Y = AXIS_Y - 0.06;
export const TAIL_PIVOT_Z = -0.7;

/** Two-lobe tail fan, pivot at the tail base, pointing straight back (-Z). */
export function buildTail(): BufferGeometry {
  const parts: BufferGeometry[] = [];
  const stalk = new SphereGeometry(1, 12, 8);
  stalk.scale(0.09, 0.06, 0.12);
  stalk.translate(0, 0, -0.06);
  parts.push(colorize(stalk, SEAL_TEAL));
  for (const side of [1, -1]) {
    const lobe = new SphereGeometry(1, 16, 10);
    lobe.scale(0.14, 0.04, 0.27);
    lobe.translate(0, 0, -0.2);
    lobe.rotateY(0.62 * side);
    lobe.translate(0.0, 0, -0.1);
    parts.push(colorize(lobe, SEAL_TEAL));
  }
  const merged = mergeGeometries(parts, false);
  if (!merged) throw new Error('seal tail merge failed');
  merged.computeBoundingSphere();
  return merged;
}

export function triangleCount(g: BufferGeometry): number {
  return g.index ? g.index.count / 3 : g.getAttribute('position').count / 3;
}
