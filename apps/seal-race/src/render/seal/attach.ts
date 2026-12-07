/**
 * Attachment points for cosmetics on both seal models: named anchor
 * transforms ('head' for a beanie or crown, 'neck' for a scarf, 'face' for
 * goggles) and a small API to hang a model on them.
 *
 *   const anchors = sealAnchors(seal);          // standing seal (rig.ts): follows the bones
 *   const anchors = slideAnchors(slide);        // slide seal (slide.ts): fixed on the model
 *   attachTo(anchors, 'head', beanieObject);    // returns a detach function
 *
 * Anchor frames: origin on the seal's surface at that spot, +Y out of the
 * surface (up from the top of the head; out of the chest for the neck), +Z
 * the way the seal looks (face and neck: +Y forward out of the surface, +Z down). A model authored with its base at the origin and
 * its front toward +Z sits right without extra offsets. The anchors are
 * measured once per model from its own geometry (rest pose), so they follow
 * a rebuilt GLB.
 */
import { Object3D, Vector3 } from 'three';
import type { BufferGeometry } from 'three';
import type { SealInstance } from './rig';
import type { SlideInstance } from './slide';

export type AnchorName = 'head' | 'neck' | 'face';
export const ANCHOR_NAMES: readonly AnchorName[] = ['head', 'neck', 'face'];
export type SealAnchors = Record<AnchorName, Object3D>;

interface Spots { head: Vector3; neck: Vector3; face: Vector3; headPitch: number }

const measured = new WeakMap<BufferGeometry, Spots>();

/**
 * Head top, neck front and face front from the rest-space positions
 * (aSealRest, metres). `upright` = the standing seal (head at the top);
 * otherwise the slide seal (head at the front, +Z).
 */
function measure(g: BufferGeometry, upright: boolean): Spots {
  const hit = measured.get(g);
  if (hit) return hit;
  const p = g.getAttribute('aSealRest') ?? g.getAttribute('position');
  let minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i), z = p.getZ(i);
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const head = new Vector3(), neck = new Vector3(), face = new Vector3();
  // highest point near the centre line (head top); front-most point in a height band (face, neck)
  const top = (zLo: number) => {
    let best = -Infinity, bz = 0;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      if (Math.abs(x) < 0.08 && z >= zLo && y > best) { best = y; bz = z; }
    }
    return { y: best, z: bz };
  };
  const front = (yLo: number, yHi: number, zLo = -Infinity) => {
    let best = -Infinity, by = (yLo + yHi) / 2;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      if (Math.abs(x) < 0.06 && y >= yLo && y <= yHi && z >= zLo && z > best) { best = z; by = y; }
    }
    return { y: by, z: best };
  };
  let headPitch = 0;
  if (upright) {
    const h = maxY - minY;
    const t = top(-Infinity);
    head.set(0, t.y, t.z);
    // eyes sit at ~83 % of the height on the standing seal; goggles go there
    const f = front(minY + h * 0.78, minY + h * 0.88);
    face.set(0, f.y, f.z);
    const n = front(minY + h * 0.6, minY + h * 0.68);
    neck.set(0, n.y, n.z);
  } else {
    const len = maxZ - minZ;
    const t = top(minZ + len * 0.62);
    head.set(0, t.y, t.z);
    const f = front(minY, maxY, minZ + len * 0.75);
    face.set(0, f.y + (t.y - f.y) * 0.35, f.z);
    const n = top(minZ + len * 0.45);
    // the neck: just behind the head, on top of the body
    neck.set(0, n.y, minZ + len * 0.6);
    headPitch = 0.25;
  }
  const s = { head, neck, face, headPitch };
  measured.set(g, s);
  return s;
}

function makeAnchor(name: AnchorName): Object3D {
  const o = new Object3D();
  o.name = `anchor.${name}`;
  return o;
}

/**
 * Anchors on a standing seal: head and face ride the head bone, neck the
 * chest bone, so they follow every pose. Created once per seal.
 */
export function sealAnchors(seal: SealInstance): SealAnchors {
  const cached = seal.group.userData.anchors as SealAnchors | undefined;
  if (cached) return cached;
  const s = measure(seal.hero.geometry, true);
  const worldRest = (bone: Object3D) => {
    // bones have identity rest rotations: the rest position is the sum along the chain
    const v = new Vector3();
    for (let b: Object3D | null = bone; b && b.type === 'Bone'; b = b.parent) v.add((b.userData.rest as Vector3 | undefined) ?? b.position);
    return v;
  };
  const headRest = worldRest(seal.bones.head);
  const chestRest = worldRest(seal.bones.chest);
  const a: SealAnchors = { head: makeAnchor('head'), neck: makeAnchor('neck'), face: makeAnchor('face') };
  a.head.position.copy(s.head).sub(headRest);
  a.face.position.copy(s.face).sub(headRest);
  a.face.rotation.x = Math.PI / 2; // +Y out of the face (forward)
  a.neck.position.copy(s.neck).sub(chestRest);
  a.neck.rotation.x = Math.PI / 2;
  seal.bones.head.add(a.head, a.face);
  seal.bones.chest.add(a.neck);
  seal.group.userData.anchors = a;
  return a;
}

/** Anchors on a slide seal (no skeleton: fixed on the model, they follow the whole-seal motion). */
export function slideAnchors(slide: SlideInstance): SealAnchors {
  const cached = slide.group.userData.anchors as SealAnchors | undefined;
  if (cached) return cached;
  const s = measure(slide.hero.geometry, false);
  const a: SealAnchors = { head: makeAnchor('head'), neck: makeAnchor('neck'), face: makeAnchor('face') };
  a.head.position.copy(s.head);
  a.head.rotation.x = s.headPitch;
  a.face.position.copy(s.face);
  a.face.rotation.x = Math.PI / 2;
  a.neck.position.copy(s.neck);
  slide.group.add(a.head, a.neck, a.face);
  slide.group.userData.anchors = a;
  return a;
}

/** Hang `model` on an anchor (replacing what was there); returns a detach function. */
export function attachTo(anchors: SealAnchors, slot: AnchorName, model: Object3D): () => void {
  const a = anchors[slot];
  for (const c of [...a.children]) a.remove(c);
  a.add(model);
  return () => { if (model.parent === a) a.remove(model); };
}

/** Remove whatever hangs on an anchor. */
export function clearAnchor(anchors: SealAnchors, slot: AnchorName): void {
  const a = anchors[slot];
  for (const c of [...a.children]) a.remove(c);
}
