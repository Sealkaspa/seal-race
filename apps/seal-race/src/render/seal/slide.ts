/**
 * The racing seal: the dedicated belly-slide model
 * (Seal_Slide_3D_FINAL, built by scripts/build-seal.mjs into
 * public/models/seal-slide.glb, ~16k tris, and seal-slide-lod1.glb, ~5k).
 * Lying on its belly, nose +Z, origin on the ground under the body, in
 * metres (about 1.7 m nose to tail fan, flippers out to the sides).
 *
 * No skeleton: every racing motion is a transform of the whole seal
 * (slideMatrix below) plus a flipper paddle in the vertex shader (the GLB
 * carries a per-vertex flipper weight). It shares the standing seal's skin
 * shader: the body tint (teal only; face and belly keep their paint) and the
 * determined boost face, with this model's own eye positions.
 *
 * The standing seal (rig.ts) is still used for the pods, the podium, the
 * victory poses and the crowds; Seals.tsx swaps between the two.
 */
import { Color, Euler, Float32BufferAttribute, Group, Matrix4, Mesh, Quaternion, Sphere, Vector2, Vector3, Vector4 } from 'three';
import type { BufferGeometry, ColorRepresentation, Material, MeshPhysicalMaterial, WebGLRenderer } from 'three';
import type { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import availableGlbs from 'virtual:model-manifest';
import { GALAXY_HEX, makeSkin, sealMaterial } from './rig';
import { assetUrl, gltfLoader } from '../assets';
import { fitOf, toGameSpace } from './cosmetics';
import { texturesOf } from '../warm';

/**
 * Where the slide seal's painted eyes are (metres, model space; measured with
 * the seal lab's labEyes('slide')): x = centre |x|, y = centre y, z = rx, w = ry.
 */
export const SLIDE_EYE = { value: new Vector4(0.085, 0.495, 0.05, 0.044) };
export const SLIDE_EYE_Z = { value: 0.55 };
/** The slide seal's own (bluer) teal, for the boost face's lids. */
export const SLIDE_LID = { value: new Color('#67c9dd') };

export interface SlideAsset {
  hero: BufferGeometry;
  lod: BufferGeometry | null;
  material: MeshPhysicalMaterial;
  /** left shoulder pivot of the flipper paddle (metres) */
  flipPivot: Vector3;
}

async function loadMesh(loader: GLTFLoader, name: string): Promise<{ geometry: BufferGeometry; material: Material; pivot: number[] | null }> {
  const gltf = await loader.loadAsync(assetUrl(`models/${name}.glb`));
  let mesh: Mesh | null = null;
  gltf.scene.traverse((o) => { if (!mesh && (o as Mesh).isMesh) mesh = o as Mesh; });
  if (!mesh) throw new Error(`${name}.glb has no mesh`);
  const m = mesh as Mesh;
  m.updateWorldMatrix(true, false);
  // bake the dequantisation into float positions: model space = metres
  const src = m.geometry;
  const p = src.getAttribute('position');
  const pos = new Float32Array(p.count * 3);
  const v = new Vector3();
  for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld); v.toArray(pos, i * 3); }
  const g = src.clone();
  const pa = new Float32BufferAttribute(pos, 3);
  g.setAttribute('position', pa);
  g.setAttribute('aSealRest', pa);
  const flip = g.getAttribute('_flip');
  if (flip) { g.setAttribute('aSealFlip', flip); g.deleteAttribute('_flip'); }
  g.computeBoundingSphere();
  return { geometry: g, material: Array.isArray(m.material) ? m.material[0]! : m.material, pivot: (m.userData.flipPivot as number[] | undefined) ?? null };
}

let pending: Promise<SlideAsset | null> | null = null;
let asset: SlideAsset | null | undefined;

/** Loads seal-slide.glb (+ its far LOD); null if missing or failing (racers then use the standing seal tipped over). */
export function loadSlideAsset(): Promise<SlideAsset | null> {
  pending ??= (async () => {
    if (!availableGlbs.includes('seal-slide')) return null;
    try {
      const loader = gltfLoader();
      const hero = await loadMesh(loader, 'seal-slide');
      let lod: BufferGeometry | null = null;
      if (availableGlbs.includes('seal-slide-lod1')) {
        try { lod = (await loadMesh(loader, 'seal-slide-lod1')).geometry; } catch (e) { console.warn('seal-slide-lod1.glb failed to load', e); }
      }
      return { hero: hero.geometry, lod, material: makeSkin(hero.material), flipPivot: new Vector3(...(hero.pivot ?? [0.32, 0.29, 0.2])) };
    } catch (e) {
      console.warn('seal-slide.glb failed to load; racers use the standing seal', e);
      return null;
    }
  })().then((a) => (asset = a));
  return pending;
}

/**
 * CLOSE tier (seal-slide-close.glb, 30k tris, 2048 colour + 1024 normal map): only the player's
 * own seal near the camera uses it. Loaded lazily on the first request (during a race, after the
 * race's own files); until it arrives the 16k hero is drawn.
 */
interface SlideClose { geometry: BufferGeometry; material: MeshPhysicalMaterial; flipPivot: Vector3 }
let closePending: Promise<SlideClose | null> | null = null;
let closeAsset: SlideClose | null = null;
function requestSlideClose(): void {
  closePending ??= (async () => {
    if (!availableGlbs.includes('seal-slide-close')) return null;
    const m = await loadMesh(gltfLoader(), 'seal-slide-close');
    closeAsset = { geometry: m.geometry, material: makeSkin(m.material, { normal: true }), flipPivot: new Vector3(...(m.pivot ?? [0.32, 0.29, 0.2])) };
    return closeAsset;
  })().catch((e) => { console.warn('seal-slide-close.glb failed to load; the 16k seal is used', e); return null; });
}

/**
 * The belly-slide snowball THROW: seal-pose-throw-slide.glb (16k) +
 * -lod1 (5k) + -close (30k, the player up close), all in the slide seal's space. A racer swaps to
 * it for a moment on the sim's 'throw' event (`throwFor`). Loaded lazily after the slide seal; until
 * it is in, a throw shows no swap. `hand` is the snowball in the raised flipper (model space, metres).
 */
interface ThrowAsset { hero: BufferGeometry; lod: BufferGeometry | null; material: MeshPhysicalMaterial; hand: Vector3; close: { geometry: BufferGeometry; material: MeshPhysicalMaterial } | null }
let throwPending: Promise<ThrowAsset | null> | null = null;
let throwAsset: ThrowAsset | null = null;
function requestThrow(): void {
  throwPending ??= (async () => {
    if (!availableGlbs.includes('seal-pose-throw-slide')) return null;
    const loader = gltfLoader();
    // Slide2, the pose seal with sockets, is in the slide reference space: map it onto the slide seal
    const slide = await loadSlideAsset();
    if (!slide) return null;
    const fit = fitOf(slide.hero, 'slide');
    const h = await loadMesh(loader, 'seal-pose-throw-slide');
    toGameSpace(h.geometry, fit);
    const lod = availableGlbs.includes('seal-pose-throw-slide-lod1') ? toGameSpace((await loadMesh(loader, 'seal-pose-throw-slide-lod1')).geometry, fit) : null;
    throwAsset = { hero: h.geometry, lod, material: makeSkin(h.material, { normal: true }), hand: measureHand(h.geometry), close: null };
    if (availableGlbs.includes('seal-pose-throw-slide-close')) {
      const c = await loadMesh(loader, 'seal-pose-throw-slide-close');
      toGameSpace(c.geometry, fit);
      throwAsset.close = { geometry: c.geometry, material: makeSkin(c.material, { normal: true }) };
    }
    return throwAsset;
  })().catch((e) => { console.warn('seal-pose-throw-slide.glb failed to load; throws show no pose', e); return null; });
}
/**
 * Loads the close tier and the throw pose ahead of the race and uploads their textures, one per frame: the
 * player's first close-up after GO used to upload the 2048 colour map (and its shadow pass the same map) in a
 * race frame, and one texture cannot be split. Call where a frame or two of work is hidden (the lobby's race
 * prep, the race's loading screen); safe to call often.
 */
export function prepareSlideClose(gl: WebGLRenderer): Promise<void> {
  requestSlideClose();
  requestThrow();
  return Promise.all([closePending, throwPending]).then(([c, t]) => new Promise<void>((done) => {
    const mats: Material[] = [];
    if (c) mats.push(c.material);
    if (t) { mats.push(t.material); if (t.close) mats.push(t.close.material); }
    const list = [...texturesOf(mats)];
    const next = () => {
      const tex = list.shift();
      if (!tex) { done(); return; }
      gl.initTexture(tex);
      requestAnimationFrame(next);
    };
    next();
  }));
}

/** The ball in the raised flipper: around the highest point of the flipper out on the seal's right (-x, beyond the body). */
function measureHand(g: BufferGeometry): Vector3 {
  const p = g.getAttribute('position');
  let top = -1, ti = 0;
  for (let i = 0; i < p.count; i++) if (p.getX(i) < -0.36 && p.getY(i) > top) { top = p.getY(i); ti = i; }
  const c = new Vector3(), v = new Vector3(), t = new Vector3().fromBufferAttribute(p, ti);
  let n = 0;
  for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i); if (v.distanceTo(t) < 0.12) { c.add(v); n++; } }
  return n ? c.divideScalar(n).setY(c.y - 0.03) : t;
}

/** Swap length around a throw (s) and its cross-fade (s). */
export const THROW_SWAP = 0.35;
const THROW_FADE = 0.08;

/** Seat -> slide seal, so the snowball visuals can start at the thrower's flipper (Seals registers them). */
let seatSlides: readonly SlideInstance[] = [];
export function registerSlideSeats(list: readonly SlideInstance[] | null): void { seatSlides = list ?? []; }
/** World position of the snowball in a seat's raised flipper while it is throwing; false otherwise. */
export function slideHandWorld(seat: number, out: Vector3): boolean {
  return seatSlides[seat]?.handWorld(out) ?? false;
}

/** Suspense read: throws until loaded; then the asset or null. */
export function useSlideAsset(): SlideAsset | null {
  if (asset !== undefined) return asset;
  throw loadSlideAsset();
}

export interface SlideInstance {
  group: Group;
  hero: Mesh;
  lod: Mesh | null;
  tint: Vector4;
  face: Vector4;
  /** x = left flipper angle, y = right (radians, + = up) */
  flap: Vector4;
  setTint(color: ColorRepresentation | null, amount?: number): void;
  setFace(amount: number): void;
  /**
   * Which mesh draws: the far LOD, the 16k hero, or (close = true, once loaded; the first call
   * starts loading it) the 30k close tier. Returns the mesh that draws (for shadows).
   */
  setDetail(far: boolean, close: boolean): Mesh;
  /** Swap to the snowball-throw pose for `seconds` (cross-faded in and out), then back. */
  throwFor(seconds?: number): void;
  /** The ball in the raised flipper, in world space, while the throw pose shows; false otherwise. */
  handWorld(out: Vector3): boolean;
  /** Free this seal's own (cloned) materials; the loaded geometry and textures are shared and stay. */
  dispose(): void;
  /** Cosmetics: which model shows (the throw once its cross-fade passes half) and the shapes to measure sockets on. */
  readonly modelKey: 'slide' | 'throw';
  readonly slideGeometry: BufferGeometry;
  readonly throwGeometry: BufferGeometry | null;
  readonly throwMaterial: Material | null;
}

const _tmpColor = new Color();

/** One racing seal: hero + far mesh sharing its own material copy (one shader program for all seals). */
export function createSlideSeal(a: SlideAsset): SlideInstance {
  const group = new Group();
  const tint = new Vector4(0, 0, 0, 0), face = new Vector4(0, 0, 0, 0), flap = new Vector4(0, 0, 0, 0);
  // screen-door swap to the throw pose: the slide meshes draw where the noise >= amt, the throw meshes where < amt
  const fadeSlide = new Vector2(0, 1), fadeThrow = new Vector2(0, 0);
  const material = sealMaterial(a.material, tint, face, { eye: SLIDE_EYE, eyeZ: SLIDE_EYE_Z, lid: SLIDE_LID, flap, flapPivot: a.flipPivot, fade: fadeSlide });
  requestThrow();
  let thr: { hero: Mesh; lod: Mesh | null; close: Mesh | null } | null = null;
  let throwUntil = 0, amt = 0, last = 0;
  const throwOpts = { eye: SLIDE_EYE, eyeZ: SLIDE_EYE_Z, lid: SLIDE_LID, fade: fadeThrow };
  const mk = (g: BufferGeometry) => {
    const m = new Mesh(g, material);
    // holds every motion (spin, stretch, hop); fixed so it is never recomputed
    m.geometry.boundingSphere ??= new Sphere(new Vector3(0, 0.3, 0), 1.2);
    m.frustumCulled = true;
    group.add(m);
    return m;
  };
  const hero = mk(a.hero);
  hero.castShadow = false;
  const lod = a.lod ? mk(a.lod) : null;
  if (lod) lod.visible = false;
  let close: Mesh | null = null;
  return {
    group, hero, lod, tint, face, flap,
    setDetail(far, wantClose) {
      if (wantClose && !close) {
        requestSlideClose();
        if (closeAsset) {
          close = new Mesh(closeAsset.geometry, sealMaterial(closeAsset.material, tint, face, { eye: SLIDE_EYE, eyeZ: SLIDE_EYE_Z, lid: SLIDE_LID, flap, flapPivot: closeAsset.flipPivot, fade: fadeSlide }));
          close.geometry.boundingSphere ??= new Sphere(new Vector3(0, 0.3, 0), 1.2);
          close.frustumCulled = true;
          group.add(close);
        }
      }
      // the throw swap: amt eases toward 1 while throwing, back to 0 after
      const now = performance.now() / 1000;
      const dt = last ? Math.min(0.1, now - last) : 0;
      last = now;
      const to = now < throwUntil && thr ? 1 : 0;
      amt = to > amt ? Math.min(1, amt + dt / THROW_FADE) : to < amt ? Math.max(0, amt - dt / THROW_FADE) : amt;
      fadeSlide.set(amt, 1);
      fadeThrow.set(amt, 0);
      const useClose = wantClose && !far && !!close;
      const useLod = far && !!lod;
      hero.visible = amt < 1 && !useClose && !useLod;
      if (lod) lod.visible = amt < 1 && useLod;
      if (close) close.visible = amt < 1 && useClose;
      let shown = useClose ? close! : useLod ? lod! : hero;
      let tShown: Mesh | null = null;
      if (thr) {
        const tc = wantClose && !far && thr.close ? thr.close : null;
        if (wantClose && !far && !thr.close && throwAsset?.close) {
          thr.close = new Mesh(throwAsset.close.geometry, sealMaterial(throwAsset.close.material, tint, face, throwOpts));
          thr.close.frustumCulled = false;
          thr.close.visible = false;
          group.add(thr.close);
        }
        tShown = tc ?? (far && thr.lod ? thr.lod : thr.hero);
        for (const m of [thr.hero, thr.lod, thr.close]) if (m) m.visible = amt > 0 && m === tShown;
        if (amt >= 0.5) shown = tShown;
      }
      for (const m of [hero, lod, close, thr?.hero, thr?.lod, thr?.close]) if (m && m !== shown) m.castShadow = false;
      return shown;
    },
    throwFor(seconds = THROW_SWAP) {
      if (!throwAsset) { requestThrow(); return; }
      if (!thr) {
        const mat = sealMaterial(throwAsset.material, tint, face, throwOpts);
        const mk2 = (g: BufferGeometry) => { const m = new Mesh(g, mat); m.frustumCulled = true; m.geometry.boundingSphere ??= new Sphere(new Vector3(0, 0.3, 0), 1.2); m.visible = false; group.add(m); return m; };
        thr = { hero: mk2(throwAsset.hero), lod: throwAsset.lod ? mk2(throwAsset.lod) : null, close: null };
      }
      throwUntil = performance.now() / 1000 + seconds;
    },
    handWorld(out) {
      if (!throwAsset || amt <= 0) return false;
      group.updateWorldMatrix(true, false);
      out.copy(throwAsset.hand).applyMatrix4(group.matrixWorld);
      return true;
    },
    setTint(color, amount = 1) {
      if (color === null) { tint.set(0, 0, 0, 0); return; }
      const c = _tmpColor.set(color);
      tint.set(c.r, c.g, c.b, typeof color === 'string' && color.toLowerCase() === GALAXY_HEX ? 2 : amount);
    },
    setFace(amount) { face.x = amount < 0.002 ? 0 : Math.min(1, amount); },
    get modelKey() { return amt >= 0.5 ? 'throw' as const : 'slide' as const; },
    get slideGeometry() { return a.hero; },
    get throwGeometry() { return throwAsset?.hero ?? null; },
    get throwMaterial() { return throwAsset?.material ?? null; },
    dispose() {
      material.dispose();
      (close?.material as Material | undefined)?.dispose();
      (thr?.hero.material as Material | undefined)?.dispose();
      (thr?.close?.material as Material | undefined)?.dispose();
    },
  };
}

// ------------------------------------------------------------------ motion
/** Everything the racing seal's motion depends on (one seal, one frame). */
export interface SlideMotion {
  /** time (s) and a per-seal phase */
  t: number;
  ph: number;
  /** speed, 0..1 of a fast slide */
  speed: number;
  /** lean into the turn (radians, + = toward the seal's right) */
  bank: number;
  /** lane-change roll (radians, + = right) */
  roll: number;
  /** boost 0..1 (1.3 = super boost) */
  boost: number;
  /** bump squash 0..1 */
  squash: number;
  /** spin-out yaw (radians) and its wobble amount 0..1 */
  spin: number;
  spinW: number;
  /** dive 0..1: nose down and slipping under; below 0 (to -1): nose up, resurfacing */
  dive: number;
  /** Seal Train tow 0..1 */
  train: number;
  /** Ramp landing impact: + squashes flat and wide, - stretches tall (the rebound) */
  land?: number;
}

export function slideMotion(): SlideMotion {
  return { t: 0, ph: 0, speed: 0, bank: 0, roll: 0, boost: 0, squash: 0, spin: 0, spinW: 0, dive: 0, train: 0 };
}

const _e = new Euler(0, 0, 0, 'YXZ');
const _q = new Quaternion();
const _p = new Vector3();
const _s = new Vector3();

/**
 * The racing seal's local transform (on top of its track frame) for one
 * frame, plus its flipper angles. Small bob and speed wobble; bank into turns
 * and roll on lane changes; boost stretches (+8 % Z), lowers and tucks the
 * flippers; a bump squashes it sideways; a spin-out turns it round Y with a
 * wobble; a dive tips the nose down and sinks it; towing tucks it low.
 */
export function slideMatrix(m: SlideMotion, out: Matrix4, flap?: Vector4): Matrix4 {
  const { t, ph } = m;
  const b = Math.min(1.3, m.boost);
  const bob = Math.abs(Math.sin(t * 8 + ph)) * 0.018 * (0.5 + 0.5 * m.speed);
  const wobble = Math.sin(t * 7.3 + ph) * 0.035 * m.speed + Math.sin(t * 2.1 + ph * 2) * 0.015;
  const spinWob = Math.sin(t * 17 + ph) * 0.18 * m.spinW;
  // a negative dive is the nose-up of a resurfacing seal: it pitches, it does not lift
  _p.set(0, bob - 0.025 * b - 0.55 * Math.max(0, m.dive) - 0.02 * m.train, 0);
  _e.set(
    // pitch: nose down for a dive, a hint of nose-up on boost
    m.dive * 0.55 - b * 0.03 + Math.sin(t * 5.1 + ph) * 0.01,
    m.spin,
    // roll: bank + lane-change roll + speed wobble + spin wobble (+ = right side down)
    m.bank + m.roll + wobble + spinWob,
  );
  // three's Z rotation lifts +X (the seal's left); right-side-down = positive Z
  _q.setFromEuler(_e);
  const l = m.land ?? 0;
  _s.set(1 - m.squash * 0.22 - b * 0.03 + l * 0.16, 1 + m.squash * 0.12 - b * 0.05 - l * 0.3, 1 + b * 0.08 - m.squash * 0.05 + l * 0.12);
  out.compose(_p, _q, _s);
  if (flap) {
    // gentle paddle while sliding; tucked back on boost; flung up in a spin; the low side presses down in a lean
    const paddle = Math.sin(t * 6 + ph) * 0.14 * (1 - Math.min(1, b)) * (1 - Math.max(0, m.dive));
    const lean = m.bank + m.roll;
    const base = -0.28 * Math.min(1, b) + 0.55 * m.spinW - 0.2 * m.dive + 0.1 * m.train;
    flap.x = base + paddle + lean * 0.8;
    flap.y = base - paddle - lean * 0.8;
  }
  return out;
}
