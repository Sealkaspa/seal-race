/**
 * Distance-LOD instancing shared by the scattered props: one instanced mesh
 * per part for the full model (near) and one for its far LOD, the instances
 * re-sorted between them every few frames by distance to the camera.
 *  - near: within `near` m (scaled per instance by `nearScale`, so big pieces
 *    keep their detail a little farther), optionally only for instances the
 *    caller allows (e.g. big rocks only);
 *  - shadow: only the near mesh casts, and only instances within `shadow` m
 *    go into it when `shadow` < `near` (the rest of the near set goes to a
 *    second near mesh that does not cast);
 *  - far: the LOD up to `far` m, nothing beyond.
 * Every mesh is frustum culled with a bounding sphere refreshed at each sort.
 */
import { InstancedMesh, Matrix4, Vector3 } from 'three';
import type { BufferGeometry, Group, Material } from 'three';

export interface LodPart { geometry: BufferGeometry; material: Material }
export interface LodOpts { near: number; far: number; shadow?: number; nearAllowed?: (i: number) => boolean; allowAll?: boolean }

export class LodInstances {
  readonly n: number;
  private mats: Float32Array;
  private centre: Float32Array;
  private nearCast: InstancedMesh[];
  private nearFlat: InstancedMesh[];
  private farMeshes: InstancedMesh[];
  private allowed: Uint8Array;
  private o: LodOpts;
  constructor(group: Group, matrices: Matrix4[], near: LodPart[], far: LodPart[], o: LodOpts) {
    this.o = { ...o };
    this.n = matrices.length;
    const cap = Math.max(1, this.n);
    this.mats = new Float32Array(cap * 16);
    this.centre = new Float32Array(cap * 4);
    this.allowed = new Uint8Array(cap);
    const v = new Vector3();
    matrices.forEach((m, i) => {
      m.toArray(this.mats, i * 16);
      v.setFromMatrixPosition(m);
      this.centre[i * 4] = v.x; this.centre[i * 4 + 1] = v.y; this.centre[i * 4 + 2] = v.z;
      this.centre[i * 4 + 3] = Math.max(0.3, v.setFromMatrixScale(m).x);
      this.allowed[i] = o.nearAllowed ? (o.nearAllowed(i) ? 1 : 0) : 1;
    });
    const mk = (parts: LodPart[], shadow: boolean) => parts.map((p) => {
      const m = new InstancedMesh(p.geometry, p.material, cap);
      m.count = 0;
      m.castShadow = shadow;
      m.receiveShadow = true;
      m.frustumCulled = true;
      group.add(m);
      return m;
    });
    this.nearCast = mk(near, true);
    this.nearFlat = o.shadow !== undefined && o.shadow < o.near ? mk(near, false) : [];
    this.farMeshes = mk(far, false);
  }

  setRanges(near: number, far: number, shadow?: number, allowAll?: boolean): void {
    this.o.near = near; this.o.far = far;
    if (shadow !== undefined) this.o.shadow = shadow;
    if (allowAll !== undefined) this.o.allowAll = allowAll;
  }

  /** Re-sort the instances for a camera position (call every few frames). */
  update(cam: Vector3): void {
    const { near, far } = this.o;
    const sh = this.nearFlat.length ? (this.o.shadow ?? near) : near;
    const a = this.nearCast[0]?.instanceMatrix.array as Float32Array;
    const b = this.nearFlat[0]?.instanceMatrix.array as Float32Array | undefined;
    const c = this.farMeshes[0]?.instanceMatrix.array as Float32Array;
    let na = 0, nb = 0, nc = 0;
    for (let i = 0; i < this.n; i++) {
      const dx = this.centre[i * 4]! - cam.x, dy = this.centre[i * 4 + 1]! - cam.y, dz = this.centre[i * 4 + 2]! - cam.z;
      // bigger pieces keep detail a little farther
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) / Math.sqrt(Math.max(1, this.centre[i * 4 + 3]!));
      const src = this.mats.subarray(i * 16, i * 16 + 16);
      if ((this.o.allowAll || this.allowed[i]) && d < near) {
        if (b && d >= sh) b.set(src, (nb++) * 16);
        else a.set(src, (na++) * 16);
      } else if (d < far) c.set(src, (nc++) * 16);
    }
    sync(this.nearCast, a, na);
    if (b) sync(this.nearFlat, b, nb);
    sync(this.farMeshes, c, nc);
  }

  dispose(): void {
    for (const m of [...this.nearCast, ...this.nearFlat, ...this.farMeshes]) m.dispose();
  }
}

function sync(meshes: InstancedMesh[], arr: Float32Array, count: number): void {
  for (const m of meshes) {
    if (m.instanceMatrix.array !== arr) (m.instanceMatrix.array as Float32Array).set(arr.subarray(0, count * 16));
    m.count = count;
    m.instanceMatrix.needsUpdate = true;
    m.computeBoundingSphere();
  }
}

/** The far LOD's parts drawn with the full model's material (same UV layout), or the near parts when it is missing. */
export function lodParts(near: LodPart[], lodModel: { source: string; parts: LodPart[] }): LodPart[] {
  if (lodModel.source !== 'glb') return near;
  return lodModel.parts.map((p, i) => ({ geometry: p.geometry, material: (near[i] ?? near[0]!).material }));
}
