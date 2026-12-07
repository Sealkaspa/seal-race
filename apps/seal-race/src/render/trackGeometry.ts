/**
 * Geometry helpers for the track: extrude a cross-section profile along the
 * spline. A profile is a list of (lateral, height) points in the track frame
 * at a given s, so the same helper makes the snow surface, snowbanks, ice
 * cliffs, the tunnel shell and the arches.
 */
import { BufferGeometry, CanvasTexture, Color, Float32BufferAttribute, RepeatWrapping, SRGBColorSpace } from 'three';
import { frameAt, makeFrame } from './trackPath';
import type { Frame, TrackPath } from './trackPath';

export interface ProfilePoint {
  lat: number;
  h: number;
  c: Color;
}

export type ProfileFn = (sM: number, frame: Frame) => ProfilePoint[];

/**
 * Sweep `profile` from sFrom to sTo every `ds` metres. UVs: u = lateral / 4,
 * v = s / 4, so a tiling texture keeps world scale (speed cues on the snow).
 */
export function extrude(path: TrackPath, sFrom: number, sTo: number, profile: ProfileFn, ds = 1): BufferGeometry {
  const f = makeFrame();
  const rows = Math.max(2, Math.ceil((sTo - sFrom) / ds) + 1);
  const first = profile(sFrom, frameAt(path, sFrom, makeFrame()));
  const cols = first.length;
  const pos = new Float32Array(rows * cols * 3);
  const col = new Float32Array(rows * cols * 3);
  const uv = new Float32Array(rows * cols * 2);
  for (let r = 0; r < rows; r++) {
    const s = Math.min(sTo, sFrom + r * ds);
    frameAt(path, s, f);
    const prof = r === 0 ? first : profile(s, f);
    for (let c = 0; c < cols; c++) {
      const p = prof[c]!;
      const i = r * cols + c;
      pos[i * 3] = f.p.x + f.r.x * p.lat + f.u.x * p.h;
      pos[i * 3 + 1] = f.p.y + f.r.y * p.lat + f.u.y * p.h;
      pos[i * 3 + 2] = f.p.z + f.r.z * p.lat + f.u.z * p.h;
      col[i * 3] = p.c.r; col[i * 3 + 1] = p.c.g; col[i * 3 + 2] = p.c.b;
      uv[i * 2] = p.lat / 4;
      uv[i * 2 + 1] = s / 4;
    }
  }
  const idx: number[] = [];
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      const b = a + 1;
      const d = a + cols;
      const e = d + 1;
      // wound so that a profile listed left -> right faces up (+U)
      idx.push(a, b, d, b, e, d);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new Float32BufferAttribute(col, 3));
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

/** Deterministic 0..1 hash noise (cosmetic only). */
export function hash01(a: number, b = 0): number {
  const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
  return x - Math.floor(x);
}

/** Soft snow grain: faint speckles and slide streaks, so speed reads on screen. */
export function snowTexture(): CanvasTexture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, size, size);
  for (let i = 0; i < 1400; i++) {
    const x = hash01(i, 1) * size;
    const y = hash01(i, 2) * size;
    const r = 0.6 + hash01(i, 3) * 1.6;
    const v = 222 + Math.floor(hash01(i, 4) * 26);
    g.fillStyle = `rgba(${v - 14},${v - 6},${v + 6 > 255 ? 255 : v + 6},0.55)`;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  }
  // long faint streaks along the slide direction (v axis)
  for (let i = 0; i < 40; i++) {
    const x = hash01(i, 7) * size;
    const y = hash01(i, 8) * size;
    const len = 30 + hash01(i, 9) * 90;
    g.strokeStyle = 'rgba(200,214,236,0.35)';
    g.lineWidth = 0.8 + hash01(i, 10) * 1.2;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + (hash01(i, 11) - 0.5) * 4, y + len);
    g.stroke();
  }
  const t = new CanvasTexture(c);
  t.userData.trackOwned = true;
  t.wrapS = t.wrapT = RepeatWrapping;
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

export function checkerTexture(cols: number, rows: number, a: string, b: string): CanvasTexture {
  const cell = 32;
  const c = document.createElement('canvas');
  c.width = cols * cell;
  c.height = rows * cell;
  const g = c.getContext('2d')!;
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    g.fillStyle = (x + y) % 2 ? a : b;
    g.fillRect(x * cell, y * cell, cell, cell);
  }
  const t = new CanvasTexture(c);
  t.userData.trackOwned = true;
  t.colorSpace = SRGBColorSpace;
  t.userData.trackOwned = true;
  return t;
}

/** Mark a texture as created by a track builder (freed when the scene unmounts, chunks.ts disposeTrackObjects). */
export function ownedTexture<T extends { userData: Record<string, unknown> }>(t: T): T {
  t.userData.trackOwned = true;
  return t;
}
