/**
 * Cheap planar reflection for the frozen river and lakes (High only).
 *
 * The reflective material's onBeforeRender renders the scene once per frame
 * from a camera mirrored in a horizontal plane at the ice height nearest the
 * camera, into a small HDR target (about a third of the screen). The ice
 * shader reads it through `REFL.matrix` (world -> reflection texture), with
 * the ice normal map wobbling the lookup, so seals, walls and sky show in the
 * ice. Nothing to mount: it runs whenever a reflective surface is drawn, and
 * costs nothing when none is on screen. Medium falls back to the environment
 * map (sky only).
 *
 * the mirror pass draws a reduced set (`mirrorSkip`):
 * nothing under the ice plane (the dive tube, jellyfish, the lake bed), no
 * particles or additive glows, no small props (fence posts, curb crystals,
 * rocks, icicles, frozen surprises; seals stay) and nothing past MIRROR_FAR_M.
 * It is skipped (environment map instead) while the surface covers less than
 * about 5 % of the screen.
 */
import {
  DataTexture, HalfFloatType, LinearFilter, Matrix4, PerspectiveCamera, Plane, RGBAFormat, UnsignedByteType, Vector2, Vector3, Vector4,
  WebGLRenderTarget,
} from 'three';
import { Box3, Sphere } from 'three';
import type { BufferGeometry, Camera, IUniform, InstancedMesh, Material, Mesh, Object3D, Scene, Texture, WebGLRenderer } from 'three';
import { LOOK_TIME } from './core.ts';

const black = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, RGBAFormat, UnsignedByteType);
black.needsUpdate = true;

/** Shared uniforms the ice shader reads. */
export const REFL: { tex: IUniform<Texture>; matrix: IUniform<Matrix4>; on: IUniform<number> } = {
  tex: { value: black },
  matrix: { value: new Matrix4() },
  on: { value: 0 },
};

/** Fraction of the drawing-buffer size used for the reflection target. */
const RES_SCALE = 0.38;

let enabled = true;
let target: WebGLRenderTarget | null = null;
let busy = false;
let lastKey = -1;
let frameNo = 0;
/** Re-render the reflection every Nth frame (LOOK performance pass). */
const REFRESH_EVERY = 2;
const seen = new Map<Object3D, number>();
const mirrorCam = new PerspectiveCamera();
const size = new Vector2();
const tmpV = new Vector3();
const camPos = new Vector3();
const planePt = new Vector3();
const normal = new Vector3(0, 1, 0);
const view = new Vector3();
const lookAt = new Vector3();
const tgt = new Vector3();
const rot = new Matrix4();
const plane = new Plane();
const clip = new Vector4();
const q = new Vector4();

// ---- the reduced mirror set ----------------------------------------------------------------------
/** Props smaller than this (world bounding radius, m) are left out of the mirror (seals excepted). */
const MIRROR_SMALL_R = 2.5;
/** Nothing farther than this (m, to its bounding sphere) is drawn in the mirror. */
const MIRROR_FAR_M = 220;
/** Kept whatever their size: the seals (the reason the ice reflects at all). */
const MIRROR_KEEP = /^(?!frozen\/).*(seal|slide)/;
/** Screen share of the reflective surface: the pass stops below OFF and starts again above ON. */
const COVER_ON = 0.06, COVER_OFF = 0.04;
/** Test switches: `full` = the old pass (whole scene, any coverage); the counters are the last pass's. */
export const reflDebug = { full: false, hidden: 0, skippedSmall: 0, coverage: 0 };
if (typeof window !== 'undefined') (window as unknown as { __sealRefl: typeof reflDebug }).__sealRefl = reflDebug;

const sph = new Sphere();
const box = new Box3();
const ndc = new Vector3();
/** Static reasons an object never goes in the mirror (kind, blending, size), cached per object. */
const staticSkip = new WeakMap<Object3D, boolean>();
let candidates: Object3D[] = [];
let candidatesAge = Infinity;
const small = new WeakMap<Object3D, boolean>();

function matsOf(o: Object3D): Material[] {
  const m = (o as Mesh).material;
  return !m ? [] : Array.isArray(m) ? m : [m];
}

/** World radius of one piece: geometry radius × the object's scale × (instanced) the largest of the first instances' scales. */
function pieceRadius(o: Object3D): number {
  const g = (o as Mesh).geometry;
  if (!g) return Infinity;
  if (!g.boundingSphere) g.computeBoundingSphere();
  let s = o.matrixWorld.getMaxScaleOnAxis();
  const im = o as InstancedMesh;
  if (im.isInstancedMesh) {
    let k = 0;
    const a = im.instanceMatrix.array as Float32Array;
    for (let i = 0; i < Math.min(im.count, 16); i++) {
      const sx = Math.hypot(a[i * 16]!, a[i * 16 + 1]!, a[i * 16 + 2]!), sy = Math.hypot(a[i * 16 + 4]!, a[i * 16 + 5]!, a[i * 16 + 6]!);
      k = Math.max(k, sx, sy);
    }
    s *= k || 1;
  }
  return (g.boundingSphere?.radius ?? Infinity) * s;
}

function neverInMirror(o: Object3D): boolean {
  let v = staticSkip.get(o);
  if (v !== undefined) return v;
  const ms = matsOf(o);
  const isDrawable = (o as Mesh).isMesh || (o as { isPoints?: boolean }).isPoints || (o as { isLine?: boolean }).isLine || (o as { isSprite?: boolean }).isSprite;
  if (!isDrawable || !ms.length) v = false;
  else if (!(o as Mesh).isMesh) v = true; // particles, lines, sprites
  else if (ms.every((m) => m.blending === 2)) v = true; // additive glows, shafts, sparks
  else if (ms.some((m) => MIRROR_KEEP.test(m.name))) v = false;
  else {
    // an instanced layer with no instances yet (LOD sorts fill it later) cannot be sized: decide next time
    if ((o as InstancedMesh).isInstancedMesh && (o as InstancedMesh).count === 0) return false;
    v = pieceRadius(o) < MIRROR_SMALL_R;
  }
  staticSkip.set(o, v);
  return v;
}

/** Objects hidden for this mirror render: the static set, anything wholly under the ice plane, anything far. */
function mirrorSkip(scene: Scene, cam: Vector3, h: number, out: Object3D[]): void {
  if (candidatesAge++ > 60) {
    candidatesAge = 0;
    candidates = [];
    scene.traverse((o) => { if ((o as Mesh).isMesh || (o as { isPoints?: boolean }).isPoints || (o as { isSprite?: boolean }).isSprite || (o as { isLine?: boolean }).isLine) candidates.push(o); });
  }
  let nSmall = 0;
  for (const o of candidates) {
    if (!o.visible || !o.parent) continue;
    if (neverInMirror(o)) { o.visible = false; out.push(o); nSmall++; continue; }
    const g = (o as Mesh).geometry;
    if (!g || !o.frustumCulled) continue;
    const bs = (o as InstancedMesh).isInstancedMesh ? (o as InstancedMesh).boundingSphere : g.boundingSphere;
    if (!bs) continue;
    sph.copy(bs).applyMatrix4(o.matrixWorld);
    if (sph.center.y + sph.radius < h - 0.05 || sph.distanceToPoint(cam) > MIRROR_FAR_M) { o.visible = false; out.push(o); }
  }
  reflDebug.skippedSmall = nSmall;
}

/** Share of the screen inside the surface's projected bounding box (1 when a corner is behind the camera). */
function screenCover(object: Object3D, geometry: BufferGeometry, camera: Camera): number {
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  if (!geometry.boundingBox) return 1;
  box.copy(geometry.boundingBox).applyMatrix4(object.matrixWorld);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < 8; i++) {
    ndc.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).applyMatrix4(camera.matrixWorldInverse);
    if (ndc.z > -(camera as PerspectiveCamera).near) return 1;
    ndc.applyMatrix4(camera.projectionMatrix);
    x0 = Math.min(x0, ndc.x); x1 = Math.max(x1, ndc.x); y0 = Math.min(y0, ndc.y); y1 = Math.max(y1, ndc.y);
  }
  const w = Math.max(0, Math.min(1, x1) - Math.max(-1, x0)), hh = Math.max(0, Math.min(1, y1) - Math.max(-1, y0));
  return (w * hh) / 4;
}

/** High: planar reflections on; Medium: off (env map only). */
export function setReflectionsEnabled(on: boolean): void {
  enabled = on;
  if (!on) {
    REFL.on.value = 0;
    target?.dispose();
    target = null;
    REFL.tex.value = black;
  }
}

/**
 * The race is over: free the reflection target (it is made again, at the current size, the next time a
 * reflective surface draws) and forget the race's surfaces.
 */
export function freeReflectionTarget(): void {
  REFL.on.value = 0;
  REFL.tex.value = black;
  target?.dispose();
  target = null;
  seen.clear();
  lastKey = -1;
  candidates = [];
  candidatesAge = Infinity;
}

/** Ice height under / nearest the camera in xz (samples the geometry, so sloped rivers work too). */
function heightNear(obj: Object3D, geometry: BufferGeometry, cam: Vector3): number | null {
  const pos = geometry.getAttribute('position');
  if (!pos) return null;
  const n = pos.count;
  const step = Math.max(1, Math.floor(n / 700));
  let best = Infinity;
  let y = 0;
  for (let i = 0; i < n; i += step) {
    tmpV.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
    const dx = tmpV.x - cam.x;
    const dz = tmpV.z - cam.z;
    const d = dx * dx + dz * dz;
    if (d < best) { best = d; y = tmpV.y; }
  }
  return best < 400 * 400 ? y : null;
}

/** Hooked as the reflective material's onBeforeRender. */
export function reflectBeforeRender(renderer: WebGLRenderer, scene: Scene, camera: Camera, geometry: BufferGeometry, object: Object3D): void {
  const key = LOOK_TIME.value;
  seen.set(object, key);
  if (busy || !enabled || key === lastKey) return;
  if (!(camera as PerspectiveCamera).isPerspectiveCamera) return;
  // a surface under ~5 % of the screen does not pay for a whole scene pass (env map for it, with hysteresis);
  // another, bigger surface this frame may still render the mirror
  if (!reflDebug.full) {
    const cover = screenCover(object, geometry, camera);
    reflDebug.coverage = cover;
    const wasSmall = small.get(object) ?? false;
    const isSmall = wasSmall ? cover < COVER_ON : cover < COVER_OFF;
    small.set(object, isSmall);
    if (isSmall) { REFL.on.value = 0; return; }
  }
  lastKey = key;
  // performance (LOOK): the mirror pass redraws the whole scene (~1.6 M triangles on the Glacier
  // river), so it refreshes every other frame; the ice normal wobble hides the one-frame lag
  if (++frameNo % REFRESH_EVERY !== 0 && REFL.on.value === 1) return;
  // forget surfaces that were not drawn for a while
  for (const [o, k] of seen) if (Math.abs(key - k) > 2) seen.delete(o);

  camPos.setFromMatrixPosition(camera.matrixWorld);
  const h = heightNear(object, geometry, camPos);
  if (h === null || camPos.y < h + 0.05) { REFL.on.value = 0; return; }
  planePt.set(camPos.x, h, camPos.z);

  renderer.getDrawingBufferSize(size);
  const w = Math.max(64, Math.round(size.x * RES_SCALE));
  const hh = Math.max(64, Math.round(size.y * RES_SCALE));
  if (!target) {
    target = new WebGLRenderTarget(w, hh, { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: true });
    target.texture.name = 'surface-reflection';
    target.texture.generateMipmaps = false;
  } else if (target.width !== w || target.height !== hh) {
    target.setSize(w, hh);
  }

  // mirror the camera in the plane y = h (as three's Reflector)
  view.subVectors(planePt, camPos).reflect(normal).negate().add(planePt);
  rot.extractRotation(camera.matrixWorld);
  lookAt.set(0, 0, -1).applyMatrix4(rot).add(camPos);
  tgt.subVectors(planePt, lookAt).reflect(normal).negate().add(planePt);
  const cam = camera as PerspectiveCamera;
  mirrorCam.position.copy(view);
  mirrorCam.up.set(0, 1, 0).applyMatrix4(rot).reflect(normal);
  mirrorCam.lookAt(tgt);
  mirrorCam.near = cam.near;
  mirrorCam.far = cam.far;
  mirrorCam.layers.mask = cam.layers.mask;
  mirrorCam.updateMatrixWorld();
  mirrorCam.projectionMatrix.copy(cam.projectionMatrix);
  mirrorCam.projectionMatrixInverse.copy(cam.projectionMatrixInverse);

  REFL.matrix.value.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
    .multiply(mirrorCam.projectionMatrix).multiply(mirrorCam.matrixWorldInverse);

  // oblique near plane: nothing below the ice is drawn into the reflection
  plane.setFromNormalAndCoplanarPoint(normal, planePt).applyMatrix4(mirrorCam.matrixWorldInverse);
  clip.set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
  const e = mirrorCam.projectionMatrix.elements;
  q.x = (Math.sign(clip.x) + e[8]!) / e[0]!;
  q.y = (Math.sign(clip.y) + e[9]!) / e[5]!;
  q.z = -1;
  q.w = (1 + e[10]!) / e[14]!;
  clip.multiplyScalar(2 / clip.dot(q));
  e[2] = clip.x; e[6] = clip.y; e[10] = clip.z + 1 - 0.003; e[14] = clip.w;

  busy = true;
  const hidden: Object3D[] = [];
  for (const o of seen.keys()) if (o.visible) { o.visible = false; hidden.push(o); }
  if (!reflDebug.full) mirrorSkip(scene, camPos, h, hidden);
  reflDebug.hidden = hidden.length;
  const prevTarget = renderer.getRenderTarget();
  const prevShadow = renderer.shadowMap.autoUpdate;
  const prevXr = renderer.xr.enabled;
  renderer.xr.enabled = false;
  renderer.shadowMap.autoUpdate = false;
  // a reflective surface the mirror camera still draws (one not drawn by the main camera lately, e.g. the dive
  // floor under the lake) must not sample the target being drawn: a feedback loop, undefined pixels (Chrome drops
  // the draw with GL_INVALID_OPERATION). In the mirror pass every reflective surface uses the environment map.
  REFL.on.value = 0;
  REFL.tex.value = black;
  try {
    renderer.setRenderTarget(target);
    renderer.state.buffers.depth.setMask(true);
    if (renderer.autoClear === false) renderer.clear();
    renderer.render(scene, mirrorCam);
  } finally {
    renderer.xr.enabled = prevXr;
    renderer.shadowMap.autoUpdate = prevShadow;
    renderer.setRenderTarget(prevTarget);
    for (const o of hidden) o.visible = true;
    busy = false;
  }
  REFL.tex.value = target.texture;
  REFL.on.value = 1;
}
