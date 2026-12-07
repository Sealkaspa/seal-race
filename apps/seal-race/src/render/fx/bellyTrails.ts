/**
 * Belly-slide trails: a groove ribbon pressed into the snow behind every sliding seal, fading out over a few
 * seconds. One mesh, one draw: per seat a ring of points (one every SPACING metres while the seal is on the
 * snow), each with its birth time; a point fades with its age. A seal in the air, swimming or
 * diving leaves no trail (the ribbon breaks there). Visual only.
 *
 * Across the ribbon: a cool blue trough in the middle, softening to nothing at the edges. The ribbon MULTIPLIES
 * what is under it (vertex colours toward white as it fades, written on the CPU each frame), so it only ever
 * darkens and tints the snow or ice: never a pale strip of its own.
 */
import { BufferAttribute, BufferGeometry, CustomBlending, DoubleSide, DynamicDrawUsage, Mesh, MeshBasicMaterial, SrcColorFactor, ZeroFactor } from 'three';
import type { Vector3 } from 'three';

const SEATS = 16;
/** Points per seat. */
const N = 72;
/** Metres between points. */
const SPACING = 0.75;
/** Seconds a point takes to fade away. */
export const TRAIL_LIFE = 3.2;
/** Half width of the groove (m): about the seal's belly. */
const HALF = 0.34;

export class BellyTrails {
  readonly mesh: Mesh<BufferGeometry, MeshBasicMaterial>;
  /** Ring of points per seat: three positions across (lip, trough, lip) and the birth time. */
  private ring = new Float32Array(SEATS * N * 9);
  private ringBirth = new Float32Array(SEATS * N).fill(-1);
  private cut = new Uint8Array(SEATS * N).fill(1);
  private head = new Int32Array(SEATS).fill(-1);
  private last = new Float32Array(SEATS * 3);
  private broken = new Uint8Array(SEATS).fill(1);
  /** Drawn triangles (non-indexed: 6 vertices per segment). */
  private pos: Float32Array;
  private col: Float32Array;
  private strength = 1;
  private attrs: BufferAttribute[];
  private dirty = false;

  constructor() {
    const verts = SEATS * N * 12;
    this.pos = new Float32Array(verts * 3);
    this.col = new Float32Array(verts * 3);
    const g = new BufferGeometry();
    const a = new BufferAttribute(this.pos, 3).setUsage(DynamicDrawUsage);
    const c = new BufferAttribute(this.col, 3).setUsage(DynamicDrawUsage);
    this.attrs = [a, c];
    g.setAttribute('position', a);
    g.setAttribute('color', c);
    g.setDrawRange(0, 0);
    const m = new MeshBasicMaterial({
      vertexColors: true, transparent: true, depthWrite: false, side: DoubleSide, fog: false, toneMapped: false,
      blending: CustomBlending, blendSrc: ZeroFactor, blendDst: SrcColorFactor,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
      // one pass: a multiplying blend does not depend on draw order, so three's back-then-front passes for a
      // transparent double-sided material drew the same image and flipped the program twice per frame
      forceSinglePass: true,
    });
    m.name = 'belly-trails';
    this.mesh = new Mesh(g, m);
    this.mesh.name = 'belly-trails';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
  }

  /**
   * One seal this frame: `p` on the snow surface, `r` its right and `u` its up direction. `on` false (in the
   * air, swimming) breaks the ribbon.
   */
  feed(seat: number, time: number, p: Vector3, r: Vector3, u: Vector3, on: boolean): void {
    if (seat >= SEATS) return;
    if (!on) { this.broken[seat] = 1; return; }
    const l = seat * 3;
    const dx = p.x - this.last[l]!, dy = p.y - this.last[l + 1]!, dz = p.z - this.last[l + 2]!;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (!this.broken[seat] && d2 < SPACING * SPACING) return;
    // a jump of more than a few metres (respawn, a branch switch) starts a new ribbon
    const gap = this.broken[seat] === 1 || d2 > 16;
    this.last[l] = p.x; this.last[l + 1] = p.y; this.last[l + 2] = p.z;
    const h = (this.head[seat]! + 1) % N;
    this.head[seat] = h;
    const k = seat * N + h;
    for (let e = 0; e < 3; e++) {
      const s = (e - 1) * HALF;
      const o = k * 9 + e * 3;
      this.ring[o] = p.x + r.x * s + u.x * 0.12;
      this.ring[o + 1] = p.y + r.y * s + u.y * 0.12;
      this.ring[o + 2] = p.z + r.z * s + u.z * 0.12;
    }
    this.ringBirth[k] = time;
    this.cut[k] = gap ? 1 : 0;
    this.broken[seat] = 0;
    this.dirty = true;
  }

  /** One vertex: edge e (0 = left lip, 1 = trough, 2 = right lip) of ring point k, faded by its age. */
  private put(v: number, k: number, e: number, time: number): void {
    const o = k * 9 + e * 3;
    this.pos[v * 3] = this.ring[o]!;
    this.pos[v * 3 + 1] = this.ring[o + 1]!;
    this.pos[v * 3 + 2] = this.ring[o + 2]!;
    const f = Math.max(0, 1 - (time - this.ringBirth[k]!) / TRAIL_LIFE);
    const fade = f * f * (3 - 2 * f) * this.strength;
    const c = v * 3;
    // the trough's tint at full strength; the edges stay white (multiplying by white changes nothing)
    const t = e === 1 ? fade : 0;
    this.col[c] = 1 - 0.3 * t;
    this.col[c + 1] = 1 - 0.2 * t;
    this.col[c + 2] = 1 - 0.06 * t;
  }

  /** After every feed of the frame: rebuild the triangles (segments between consecutive live points), faded by age. */
  update(time: number, strength = 1): void {
    this.strength = strength;
    let v = 0;
    for (let seat = 0; seat < SEATS; seat++) {
      const h = this.head[seat]!;
      if (h < 0) continue;
      for (let j = 0; j < N - 1; j++) {
        const b = seat * N + ((h - j + N) % N); // newer
        const a = seat * N + ((h - j - 1 + N) % N); // older
        if (this.cut[b]) continue;
        const ab = this.ringBirth[a]!;
        if (ab < 0 || time - ab > TRAIL_LIFE) break;
        for (let e = 0; e < 2; e++) {
          this.put(v++, a, e, time); this.put(v++, b, e, time); this.put(v++, a, e + 1, time);
          this.put(v++, a, e + 1, time); this.put(v++, b, e, time); this.put(v++, b, e + 1, time);
        }
      }
    }
    this.mesh.geometry.setDrawRange(0, v);
    if (v === 0 && !this.dirty) return;
    this.dirty = v > 0;
    for (const at of this.attrs) {
      at.clearUpdateRanges();
      at.addUpdateRange(0, Math.max(1, v) * at.itemSize);
      at.needsUpdate = true;
    }
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
