/**
 * The bunting span's geometry (pure: no materials, no DOM), so the track's
 * chunk worker (terrain/worker.ts) can build it off the main thread.
 * `buildBuntingSpan` (glacier.ts) wraps it with the rope and cloth materials.
 */
import { BufferGeometry, Float32BufferAttribute, PlaneGeometry, Vector3 } from 'three';
import { merge, paint, sag, tube, warp } from './geo';

const FLAG_COLORS = ['#76d3c4', '#ffffff', '#a6e3d9', '#f2e1e4', '#5cc6b8', '#e9f6f3'];

/**
 * One bunting span between two attachment points (world or model space):
 * a sagging rope and triangular flags that sway in the wind (vertex shader,
 * per-span phase from the instance/model position).
 */
export function buntingSpanGeometry(a: Vector3, b: Vector3, opts: { drop?: number; spacing?: number; seed?: number } = {}): { rope: BufferGeometry; flags: BufferGeometry } {
  const drop = opts.drop ?? Math.min(0.6, a.distanceTo(b) * 0.06);
  const spacing = opts.spacing ?? 0.7;
  const seed = opts.seed ?? 0;
  const N = 24;
  const rope: Vector3[] = [];
  for (let i = 0; i <= N; i++) rope.push(sag(a, b, i / N, drop));
  const ropeGeo = paint(tube(rope, () => 0.016, 5), '#6f7b88');
  const dir = new Vector3().subVectors(b, a).setY(0).normalize();
  const len = a.distanceTo(b);
  const n = Math.max(2, Math.floor(len / spacing));
  const flags: BufferGeometry[] = [];
  for (let k = 0; k < n; k++) {
    const t = (k + 0.5) / n;
    const top = sag(a, b, t, drop);
    const w = 0.25, h = 0.5;
    // a small grid collapsed into a triangle so it can bend
    const f = new PlaneGeometry(1, 1, 2, 4);
    warp(f, (p) => {
      const v = 0.5 - p.y; // 0 at the rope, 1 at the tip
      p.x = p.x * 2 * w * (1 - v);
      p.y = -v * h;
    }, false);
    // orient across the rope direction
    const ang = Math.atan2(-dir.z, dir.x);
    f.rotateY(ang);
    f.translate(top.x, top.y, top.z);
    paint(f, FLAG_COLORS[(k + seed) % FLAG_COLORS.length]!);
    f.computeVertexNormals();
    flags.push(f);
  }
  const flagGeo = merge(flags);
  // sway weight: 0 at the rope, 1 at the tip (distance below the local rope height)
  const pos = flagGeo.getAttribute('position');
  const sway = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    const t = Math.min(1, Math.max(0, new Vector3(x - a.x, 0, z - a.z).dot(dir) / Math.max(1e-3, len)));
    const ry = sag(a, b, t, drop).y;
    sway[i] = Math.min(1, Math.max(0, (ry - pos.getY(i)) / 0.5));
  }
  flagGeo.setAttribute('aSway', new Float32BufferAttribute(sway, 1));
  return { rope: ropeGeo, flags: flagGeo };
}
