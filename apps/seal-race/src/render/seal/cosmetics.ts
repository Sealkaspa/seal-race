/**
 * Cosmetics on the seal: the fitted items.
 *
 *   - The reference seal models (Seal_3D_Sockets_FINAL / Seal_Slide_3D_Sockets_FINAL) carry socket_head,
 *     socket_neck and socket_face; their transforms are in fit/cosmetics.json (read from the
 *     files, unchanged). The game's seal models are the same shapes at another size, so each seal
 *     gets one uniform scale on its cosmetics root (game model height / reference height). That maps the
 *     reference model's space onto the game model's; nothing is added per item.
 *   - Rigid items (beanie, crown, scarf, chain): the item's whole GLB scene is a child of the socket at
 *     position 0, rotation 0, scale 1. The jacket: a child of the cosmetics root at identity, its file chosen
 *     by the model (stand / slide). The "KaspaDecal" meshes are left exactly as loaded.
 *   - Slots: head (beanie | crown | fedora), neck (scarf | chain), face (glasses), body (jacket); one item
 *     per slot. The glasses' lenses keep their own transparent material (drawn after opaque geometry by three).
 *   - Kaspa Ski Goggles: one shop item, loadout face: 'goggles' (the eyewear field, so never with the
 *     glasses), and two fitted files: 'goggles' over the eyes (socket_face) and 'goggles-up' pushed up on the forehead
 *     (socket_head). The rule (wornValue): pushed up on a standing seal outside a race (lobby, Shop, podium), pulled
 *     down once the race starts (`down`), and always pulled down under a hat (the forehead copy and a hat would share
 *     the head). Their lens material 'GogglesLens' (metallic, clearcoat) is kept as made, so it reflects the scene's
 *     environment map.
 *   - Item textures: linear filtering with mipmaps and anisotropy 4 (the goggles' 2048x256 strap keeps its KASPA text
 *     readable at an angle). Nothing else in an item's materials is changed.
 *   - Model swaps: items follow the seal's current model in the same frame. The wave / victory / clap / throw
 *     poses have no socket files yet: equipped items are hidden on them.
 *   - Items load on first use (versioned file names, cached by the browser). Neck items hide past 40 m.
 */
import { LinearFilter, LinearMipmapLinearFilter, Matrix4, Object3D, Vector3 } from 'three';
import type { BufferGeometry, Group, Material, Mesh, Texture } from 'three';
import { loadGltf } from '../assets';
import data from './fit/cosmetics.json';
import type { SealInstance } from './rig';
import type { SlideInstance } from './slide';

export type Slot = 'head' | 'neck' | 'face' | 'body';
/** Every seal model with sockets: the standing and sliding seals and their poses (the throw is the slide's). */
export type CosPose = 'stand' | 'slide' | 'wave' | 'victory' | 'clap' | 'throw';
export type SocketName = 'socket_head' | 'socket_neck' | 'socket_face';

interface RigidItem { slot: 'head' | 'neck' | 'face'; socket: SocketName; file: string }
interface WrapItem { slot: 'body'; files: Partial<Record<CosPose, string>> }
type ItemData = RigidItem | WrapItem;
type SocketData = { t: [number, number, number]; r: [number, number, number, number]; s: [number, number, number] };

const D = data as unknown as {
  items: Record<string, ItemData>;
  sockets: Record<CosPose, Record<SocketName, SocketData>>;
  refHeight: Record<'stand' | 'slide', number>;
  refCenter: Record<'stand' | 'slide', [number, number, number]>;
  refModels: Record<'stand' | 'slide', string>;
};

/** Loadout value -> item. */
export const COSMETIC_ITEMS: Readonly<Record<string, ItemData>> = D.items;
export const REF_MODELS = D.refModels;

const scenes = new Map<string, Promise<Group | null>>();
/** An item file's scene (loaded once, on first use). */
export function itemScene(file: string): Promise<Group | null> {
  let p = scenes.get(file);
  if (!p) {
    p = loadGltf(file).then((g) => {
      g.scene.traverse((o) => {
        if (!(o as Mesh).isMesh) return;
        o.castShadow = true;
        o.frustumCulled = false;
        const m = (o as Mesh).material;
        for (const mm of Array.isArray(m) ? m : [m]) sharpen(mm);
      });
      return g.scene;
    }).catch(() => null);
    scenes.set(file, p);
  }
  return p;
}

/** An item material's textures: linear, mipmapped, anisotropy 4 (sampling only; colours and the material stay as made). */
function sharpen(m: Material): void {
  for (const v of Object.values(m as unknown as Record<string, unknown>)) {
    const t = v as Texture | null;
    if (!t || !(t as { isTexture?: boolean }).isTexture) continue;
    t.generateMipmaps = true;
    t.minFilter = LinearMipmapLinearFilter;
    t.magFilter = LinearFilter;
    t.anisotropy = Math.max(t.anisotropy, 4);
    t.needsUpdate = true;
  }
}

/** The Kaspa Ski Goggles' loadout value (face field) and the forehead copy's item id (worn on the head socket). */
export const GOGGLES = 'goggles';
export const GOGGLES_UP = 'goggles-up';

/**
 * The item a slot shows for a loadout (the goggles rule). The goggles are one item in the face field:
 * pushed up on the forehead (GOGGLES_UP on the head slot) while not `down` and no hat is worn; otherwise over the eyes
 * (face slot). `down`: the race has started (racing seals are always down).
 */
export function wornValue(v: WearValues, slot: Slot, down: boolean): string | undefined {
  if (v.face !== GOGGLES || (slot !== 'head' && slot !== 'face')) return v[slot];
  const hat = !!v.head && v.head !== GOGGLES_UP && COSMETIC_ITEMS[v.head]?.slot === 'head';
  const up = !down && !hat;
  if (slot === 'head') return up ? GOGGLES_UP : v.head;
  return up ? undefined : GOGGLES;
}

/** The file an item uses on this pose. */
export function itemFile(id: string, pose: CosPose): string | null {
  const it = COSMETIC_ITEMS[id];
  if (!it) return null;
  return 'files' in it ? it.files[pose] ?? null : it.file; // the jacket has files for the stand and slide seals only
}

/**
 * How the reference model's space maps onto a game seal model's: one uniform scale (height ratio) and the
 * offset that puts the reference model's bounding-box centre on the game model's (the game models are the
 * same shapes, centred differently). Nothing per item.
 */
export interface Fit { scale: number; offset: Vector3 }
const fits = new WeakMap<BufferGeometry, Fit>();
export function fitOf(g: BufferGeometry, base: 'stand' | 'slide'): Fit {
  const hit = fits.get(g);
  if (hit) return hit;
  const p = g.getAttribute('aSealRest') ?? g.getAttribute('position');
  const lo = new Vector3(Infinity, Infinity, Infinity), hi = new Vector3(-Infinity, -Infinity, -Infinity), v = new Vector3();
  for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i); lo.min(v); hi.max(v); }
  const scale = (hi.y - lo.y) / D.refHeight[base];
  const offset = lo.add(hi).multiplyScalar(0.5).sub(new Vector3(...D.refCenter[base]).multiplyScalar(scale));
  const f = { scale, offset };
  fits.set(g, f);
  return f;
}
export const IDENTITY_FIT: Fit = { scale: 1, offset: new Vector3() };

/** Move a model made in the reference space (the pose seals with sockets) onto the game seal it replaces. */
export function toGameSpace(g: BufferGeometry, fit: Fit): BufferGeometry {
  g.applyMatrix4(new Matrix4().makeScale(fit.scale, fit.scale, fit.scale).setPosition(fit.offset)); // aSealRest shares the position buffer
  g.computeBoundingSphere();
  return g;
}

export interface Built { root: Object3D; sockets: Record<SocketName, Object3D> }

/**
 * The cosmetics root and sockets of one pose, built under `parent` (the seal model's own space).
 * `boneFor` (standing seal): head/face sockets ride the head bone and the neck socket the chest bone, so they
 * follow its idle motion; the bone's rest offset is taken out so the socket sits exactly where the reference puts it.
 */
export function buildSockets(parent: Object3D, pose: CosPose, fit: Fit, boneFor?: (s: SocketName) => { bone: Object3D; rest: Vector3 } | null): Built {
  const root = new Object3D();
  root.name = `cosmetics.${pose}`;
  const scale = fit.scale;
  root.scale.setScalar(scale);
  root.position.copy(fit.offset);
  parent.add(root);
  const sockets = {} as Record<SocketName, Object3D>;
  for (const [name, m] of Object.entries(D.sockets[pose]) as [SocketName, SocketData][]) {
    const n = new Object3D();
    n.name = name;
    const b = boneFor?.(name) ?? null;
    if (b) {
      // the same transform as root(scale) * socket, expressed under the bone (bones have identity rest rotations)
      n.position.set(...m.t).multiplyScalar(scale).add(fit.offset).sub(b.rest);
      n.quaternion.set(...m.r);
      n.scale.set(...m.s).multiplyScalar(scale);
      b.bone.add(n);
    } else {
      n.position.set(...m.t);
      n.quaternion.set(...m.r);
      n.scale.set(...m.s);
      root.add(n);
    }
    sockets[name] = n;
  }
  return { root, sockets };
}

/** Attach an item clone: rigid items under their socket at identity, the jacket under the root at identity. */
export function attachItem(id: string, scene: Group, built: Built): Object3D {
  const it = COSMETIC_ITEMS[id]!;
  const obj = scene.clone(true);
  obj.position.set(0, 0, 0);
  obj.quaternion.identity();
  obj.scale.set(1, 1, 1);
  ('files' in it ? built.root : built.sockets[it.socket]).add(obj);
  return obj;
}

// ---------------------------------------------------------------- a seal wearing items

/** Item scenes that have arrived (so a pose swap can re-attach in the same frame). */
const ready = new Map<string, Group>();
function sceneNow(file: string): Group | null {
  const g = ready.get(file);
  if (g) return g;
  void itemScene(file).then((sc) => { if (sc) ready.set(file, sc); });
  return null;
}

interface Worn { id: string; objs: Map<CosPose, Object3D> }

/**
 * A seal's items over all its models: one copy per model with sockets, attached to that model's sockets on first use
 * (at identity), shown only on the model on screen. A model swap (a pose, the throw) shows the copy on the new
 * model's sockets in the same frame.
 */
class Wearer {
  private sets = new Map<CosPose, Built>();
  private worn: Partial<Record<Slot, Worn>> = {};
  private readonly make: (pose: CosPose) => Built;
  constructor(make: (pose: CosPose) => Built) { this.make = make; }

  set(values: WearValues, down: boolean): void {
    for (const slot of ['head', 'neck', 'face', 'body'] as Slot[]) {
      const v = wornValue(values, slot, down);
      const id = v && COSMETIC_ITEMS[v]?.slot === slot ? v : 'none';
      const cur = this.worn[slot];
      if ((cur?.id ?? 'none') === id) continue;
      if (cur) for (const o of cur.objs.values()) o.parent?.remove(o);
      if (id === 'none') delete this.worn[slot];
      else this.worn[slot] = { id, objs: new Map() };
    }
  }

  /** Show the items on `pose` (the model on screen) or on nothing (null: a model without sockets); neck items hide when `far`. */
  show(pose: CosPose | null, far: boolean): void {
    for (const slot of ['head', 'neck', 'face', 'body'] as Slot[]) {
      const w = this.worn[slot];
      if (!w) continue;
      if (pose && !w.objs.has(pose)) {
        const file = itemFile(w.id, pose);
        const sc = file ? sceneNow(file) : null;
        if (sc) {
          let set = this.sets.get(pose);
          if (!set) { set = this.make(pose); this.sets.set(pose, set); }
          w.objs.set(pose, attachItem(w.id, sc, set));
        }
      }
      for (const [k, o] of w.objs) o.visible = k === pose && !(far && slot === 'neck');
    }
  }
}

const sealWearers = new WeakMap<SealInstance, Wearer>();
const slideWearers = new WeakMap<SlideInstance, Wearer>();

function boneRest(b: Object3D): Vector3 {
  const v = new Vector3();
  for (let o: Object3D | null = b; o && o.type === 'Bone'; o = o.parent) v.add((o.userData.rest as Vector3 | undefined) ?? o.position);
  return v;
}

export interface WearValues { head?: string | undefined; neck?: string | undefined; face?: string | undefined; body?: string | undefined }

/**
 * A standing seal (lobby pedestals, Shop, pods and podium): call every frame. `down`: the race has started (the
 * goggles are pulled down over the eyes; before it, and in the lobby, Shop and podium, they sit on the forehead).
 */
export function wearOnSeal(seal: SealInstance, v: WearValues, far = false, down = false): void {
  let w = sealWearers.get(seal);
  if (!w) {
    const fit = fitOf(seal.hero.geometry, 'stand');
    w = new Wearer((pose) => pose === 'stand'
      // the standing seal: head/face sockets ride the head bone, the neck socket the chest bone (its idle motion)
      ? buildSockets(seal.group, 'stand', fit, (s) => {
        const bone = s === 'socket_neck' ? seal.bones.chest : seal.bones.head;
        return { bone, rest: boneRest(bone) };
      })
      // a pose: a rigid model in the same space (bones at rest while it shows)
      : buildSockets(seal.group, pose, fit));
    sealWearers.set(seal, w);
  }
  w.set(v, down);
  const posed = seal.pose && seal.poseAmount >= 0.5 ? seal.pose : null;
  w.show(posed && D.sockets[posed] ? posed : posed ? null : 'stand', far);
}

/** A racing (sliding) seal: call every frame; `far` = more than 40 m from the camera. */
export function wearOnSlide(slide: SlideInstance, v: WearValues, far: boolean): void {
  let w = slideWearers.get(slide);
  if (!w) {
    const fit = fitOf(slide.slideGeometry, 'slide');
    w = new Wearer((pose) => buildSockets(slide.group, pose, fit));
    slideWearers.set(slide, w);
  }
  w.set(v, true); // racing: goggles down
  const pose: CosPose = slide.modelKey === 'throw' ? 'throw' : 'slide';
  w.show(D.sockets[pose] ? pose : null, far);
}

/** Start loading these items (the local player's loadout in the lobby). */
export function preloadItems(v: WearValues, pose: CosPose = 'stand'): void {
  // the goggles: both copies the seal may show (pushed up before the race, down from GO)
  for (const id of new Set([v.head, v.neck, v.face, v.body, wornValue(v, 'head', false), wornValue(v, 'face', true)])) { const f = id ? itemFile(id, pose) : null; if (f) void itemScene(f).then((sc) => { if (sc) ready.set(f, sc); }); }
}
