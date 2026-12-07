/**
 * The emotes on a seal: Fish Snack and Kaspa Coin Flip, and on the race's podium the
 * Heart throw too (the lobby throws its hearts itself, lobby/LobbyScene + heartFx).
 *
 *   - Each emote file is in the seal's socket_face space: its whole scene is added as a child of socket_face at
 *     identity (no position, rotation or scale of ours), its one clip ("FishSnack" 1.73 s, "CoinFlip" 2.27 s) plays
 *     once, then the copy is removed. The materials are the file's own (gold fish, gold coin with the teal K face,
 *     the see-through teal burp bubble).
 *   - socket_face is the socket of the model on screen (the standing seal, riding its head bone, or a posed
 *     model: wave / victory / clap), built the way the cosmetics build theirs (cosmetics.ts buildSockets). A pose swap
 *     moves the emote onto the new model's socket in the same frame.
 *   - Helper nodes, applied to the SEAL every frame while the clip plays (the scenes set the seal's transform afresh
 *     each frame, so it is back as soon as the clip ends): Fish Snack's "SealSquash" multiplies the seal's scale
 *     (pivot at its feet); Coin Flip's "SealBob" adds its local translation (a small up / down) to the seal's
 *     position. Both are in the reference units: mapped onto the game seal by the cosmetics fit (one uniform
 *     scale). The helper nodes are hidden.
 *   - Added here: Fish Snack: a small sparkle as the fish pops up (0.0 s), "gulp" at 0.8 s, a burp and a "pop" as the
 *     bubble pops (1.7 s). Coin Flip: "ting" at 0.0 s, a gold sparkle trail while it flies, "ting" as it lands on the
 *     nose (1.3 s), a teal + gold sparkle burst as it disappears (2.2 s).
 *   - Back to back: a new emote on a seal ends the one it plays at once (its copy removed, the helper's
 *     squash / bob gone from the next frame, its cues not yet fired never fire) and starts; the newest one wins.
 *   - Cost: an emote copy is ~2k triangles; the sparkles are one instanced mesh (one draw call) for every seal.
 */
import {
  AdditiveBlending, AnimationMixer, CanvasTexture, Color, DoubleSide, InstancedMesh, LoopOnce, Matrix4, MeshBasicMaterial, Object3D,
  PlaneGeometry, Quaternion, SRGBColorSpace, Vector3,
} from 'three';
import type { AnimationAction, AnimationClip, BufferGeometry, Camera, Group, Mesh } from 'three';
import { EMOTE_COIN, EMOTE_FISH, EMOTE_HEART, EMOTE_MS } from '@kasseal/seal-race-net';
import type { EmoteId } from '@kasseal/seal-race-net';
import { loadGltf } from '../assets';
import { buildSockets, fitOf } from './cosmetics';
import type { CosPose } from './cosmetics';
import type { SealInstance } from './rig';
import data from './fit/cosmetics.json';
import { HeartFx, LOVE_SECONDS } from '../../lobby/heartFx';
import { playSound } from '../../audio';
import type { SoundId } from '../../audio/sounds';

const FILES = (data as unknown as { emotes: { fish: string; coin: string } }).emotes;
const D = data as unknown as { sockets: Record<string, unknown> };

/** Each emote's file, clip and helper node (as named in the files). */
const SPEC = {
  [EMOTE_FISH]: { file: FILES.fish, clip: 'FishSnack', helper: 'SealSquash', prop: 'SnackFish' },
  [EMOTE_COIN]: { file: FILES.coin, clip: 'CoinFlip', helper: 'SealBob', prop: 'FlipCoin' },
} as const;
type GlbEmote = typeof EMOTE_FISH | typeof EMOTE_COIN;

/** The cue times (s). */
export const CUES = {
  fish: { sparkle: 0, gulp: 0.8, pop: 1.7 },
  coin: { ting: 0, land: 1.3, burst: 2.2 },
} as const;

interface Template { scene: Group; clip: AnimationClip | null }
const templates = new Map<GlbEmote, Promise<Template | null>>();
const loaded = new Map<GlbEmote, Template>();
const failed = new Set<GlbEmote>();

/** Load an emote file (once; the first emote seen starts it, and the lobby preloads both). */
export function loadEmote(e: GlbEmote): Promise<Template | null> {
  let p = templates.get(e);
  if (!p) {
    const s = SPEC[e];
    p = loadGltf(s.file).then((g) => {
      g.scene.traverse((o) => {
        if (!(o as Mesh).isMesh) return;
        o.frustumCulled = false; // it starts at scale 0; its bounds are not worth keeping current
        o.castShadow = false;
      });
      const t: Template = { scene: g.scene, clip: g.animations.find((c) => c.name === s.clip) ?? g.animations[0] ?? null };
      loaded.set(e, t);
      return t;
    }).catch(() => { failed.add(e); return null; });
    templates.set(e, p);
  }
  return p;
}
export function preloadEmotes(): void {
  void loadEmote(EMOTE_FISH);
  void loadEmote(EMOTE_COIN);
}

// ------------------------------------------------------------------ socket_face on a seal

const faceSockets = new WeakMap<SealInstance, Map<CosPose, Object3D>>();
function boneRest(b: Object3D): Vector3 {
  const v = new Vector3();
  for (let o: Object3D | null = b; o && o.type === 'Bone'; o = o.parent) v.add((o.userData.rest as Vector3 | undefined) ?? o.position);
  return v;
}
/** The socket_face of the model this seal shows (the standing seal or a posed model), built on first use. */
function faceSocket(seal: SealInstance): Object3D | null {
  const posed = seal.pose && seal.poseAmount >= 0.5 ? seal.pose : null;
  const pose: CosPose = posed ?? 'stand';
  if (!D.sockets[pose]) return null;
  let m = faceSockets.get(seal);
  if (!m) { m = new Map(); faceSockets.set(seal, m); }
  let s = m.get(pose);
  if (!s) {
    const fit = fitOf(seal.hero.geometry, 'stand');
    const built = pose === 'stand'
      ? buildSockets(seal.group, 'stand', fit, (n) => {
        const bone = n === 'socket_neck' ? seal.bones.chest : seal.bones.head;
        return { bone, rest: boneRest(bone) };
      })
      : buildSockets(seal.group, pose, fit);
    built.root.name = `emotes.${pose}`;
    s = built.sockets.socket_face;
    m.set(pose, s);
  }
  return s;
}

/** The seal's feet (pivot of the squash) and the top of its head, model space. */
const shapes = new WeakMap<BufferGeometry, { feet: Vector3; top: number }>();
function shapeOf(g: BufferGeometry): { feet: Vector3; top: number } {
  let s = shapes.get(g);
  if (!s) {
    const p = g.getAttribute('aSealRest') ?? g.getAttribute('position');
    let minY = Infinity, maxY = -Infinity, minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    s = { feet: new Vector3((minX + maxX) / 2, minY, (minZ + maxZ) / 2), top: maxY };
    shapes.set(g, s);
  }
  return s;
}

// ------------------------------------------------------------------ the picker's anchor

/**
 * Where your own seal's head is on screen (normalised device coordinates), for the picker (ui/emotes): written by the
 * scene each frame, `at` = performance.now() of that frame (a stale anchor means your seal is not drawn).
 */
export const emoteAnchor = { x: 0, y: 0, at: -1, on: false };

// ------------------------------------------------------------------ sparkles

function starTexture(): CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 64;
  const g = cv.getContext('2d')!;
  const gr = g.createRadialGradient(32, 32, 0, 32, 32, 30);
  gr.addColorStop(0, 'rgba(255,255,255,1)');
  gr.addColorStop(0.18, 'rgba(255,255,255,0.85)');
  gr.addColorStop(0.45, 'rgba(255,255,255,0.18)');
  gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 64, 64);
  // a four-point twinkle
  g.fillStyle = '#ffffff';
  g.beginPath();
  g.moveTo(32, 2); g.quadraticCurveTo(35, 29, 62, 32); g.quadraticCurveTo(35, 35, 32, 62); g.quadraticCurveTo(29, 35, 2, 32); g.quadraticCurveTo(29, 29, 32, 2);
  g.fill();
  const t = new CanvasTexture(cv);
  t.colorSpace = SRGBColorSpace;
  return t;
}

const GOLD = new Color('#ffd36b');
const TEAL = new Color('#49eacb');
const WHITE = new Color('#fff6dc');
const SPARKS = 160;
interface Spark { t: number; life: number; p: Vector3; v: Vector3; s: number; spin: number }

class Sparkles {
  readonly mesh: InstancedMesh;
  private list: Spark[] = [];
  private m = new Matrix4();
  private q = new Quaternion();
  private spin = new Quaternion();
  private sc = new Vector3();
  private z = new Vector3(0, 0, 1);
  private zero = new Matrix4().makeScale(0, 0, 0);

  constructor() {
    // one pass (forceSinglePass): additive and camera-facing, so three's back-then-front passes drew the same image
    // and flipped the program twice per draw
    const mat = new MeshBasicMaterial({ map: starTexture(), transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide, toneMapped: false, forceSinglePass: true });
    this.mesh = new InstancedMesh(new PlaneGeometry(1, 1), mat, SPARKS);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 6;
    this.mesh.name = 'emote-sparkles';
    for (let i = 0; i < SPARKS; i++) this.mesh.setColorAt(i, GOLD);
  }

  emit(p: Vector3, n: number, o: { unit: number; speed: number; up: number; size: number; life: number; colors: readonly Color[] }): void {
    for (let i = 0; i < n; i++) {
      let k = this.list.findIndex((x) => x.t < 0);
      if (k < 0) {
        if (this.list.length >= SPARKS) break;
        k = this.list.push({ t: -1, life: 1, p: new Vector3(), v: new Vector3(), s: 0, spin: 0 }) - 1;
      }
      const s = this.list[k]!;
      const a = Math.random() * Math.PI * 2;
      const r = 0.4 + Math.random() * 0.6;
      s.t = 0;
      s.life = o.life * (0.7 + Math.random() * 0.5);
      s.p.copy(p);
      s.v.set(Math.cos(a) * o.speed * r, o.up * (0.5 + Math.random()), Math.sin(a) * o.speed * r).multiplyScalar(o.unit);
      s.s = o.size * o.unit * (0.6 + Math.random() * 0.6);
      s.spin = (Math.random() - 0.5) * 6;
      this.mesh.setColorAt(k, o.colors[i % o.colors.length]!);
    }
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  update(dt: number, camera: Camera): void {
    let live = 0;
    for (let i = 0; i < this.list.length; i++) {
      const s = this.list[i]!;
      if (s.t < 0) { this.mesh.setMatrixAt(i, this.zero); continue; }
      s.t += dt;
      if (s.t > s.life) { s.t = -1; this.mesh.setMatrixAt(i, this.zero); continue; }
      live++;
      s.p.addScaledVector(s.v, dt);
      s.v.multiplyScalar(Math.exp(-dt * 2.5));
      const k = s.t / s.life;
      // twinkle in, shrink away, turning a little
      const size = s.s * Math.min(1, k * 8) * (1 - k * k);
      this.q.copy(camera.quaternion).multiply(this.spin.setFromAxisAngle(this.z, s.spin * s.t));
      this.m.compose(s.p, this.q, this.sc.setScalar(size));
      this.mesh.setMatrixAt(i, this.m);
    }
    const was = this.mesh.count;
    this.mesh.count = live ? this.list.length : 0;
    if (live || was) this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    const mat = this.mesh.material as MeshBasicMaterial;
    mat.map?.dispose();
    mat.dispose();
    this.mesh.dispose();
  }
}

// ------------------------------------------------------------------ the player

interface Play {
  e: EmoteId;
  t: number;
  /** The file's copy (Fish Snack, Coin Flip), its mixer and nodes; null for the Heart or while loading. */
  obj: Object3D | null;
  mixer: AnimationMixer | null;
  action: AnimationAction | null;
  helper: Object3D | null;
  prop: Object3D | null;
  /** Cues already fired (bit per cue) and the trail timer. */
  fired: number;
  trail: number;
  /** The Heart: thrown yet. */
  thrown: boolean;
  /** Its seal is yours (full-level sounds). */
  you: boolean;
}

const tmpV = new Vector3();
const tmpV2 = new Vector3();
const tmpM = new Matrix4();
const tmpS = new Vector3();

export interface SealEmotesOpts {
  /** Play the Heart here too (the race's podium); the lobby throws its own. */
  hearts?: boolean;
}

/**
 * The emotes of one scene's seals, keyed by a slot (a lobby pedestal, a race seat). Each frame: `update` once, then
 * `apply` for every seal after the scene has set its transform and pose.
 */
export class SealEmotes {
  readonly group = new Object3D();
  private plays = new Map<number, Play>();
  private sparkles = new Sparkles();
  private hearts: HeartFx | null;
  private camera: Camera | null = null;

  constructor(opts: SealEmotesOpts = {}) {
    this.group.name = 'seal-emotes';
    this.group.add(this.sparkles.mesh);
    this.hearts = opts.hearts ? new HeartFx(() => playSound('knock-pop', { gain: 0.45, rate: 1.5 })) : null;
    if (this.hearts) this.group.add(this.hearts.group);
    preloadEmotes();
  }

  /** Start an emote on a slot, `offsetS` into it (network delay), ending the one it plays (the newest wins). */
  start(slot: number, e: EmoteId, offsetS = 0, you = false): void {
    this.stop(slot);
    if (e === EMOTE_HEART && !this.hearts) return;
    this.plays.set(slot, { e, t: offsetS, obj: null, mixer: null, action: null, helper: null, prop: null, fired: offsetS > 0.05 ? 1 : 0, trail: 0, thrown: false, you });
  }

  /** The slot plays the Heart (the seal holds its Wave pose for it). */
  heartOn(slot: number): boolean {
    return this.plays.get(slot)?.e === EMOTE_HEART;
  }

  playing(slot: number): boolean {
    return this.plays.has(slot);
  }

  /** Once per frame, before `apply`. */
  update(dt: number, camera: Camera): void {
    this.camera = camera;
    this.sparkles.update(dt, camera);
    this.hearts?.update(dt, camera);
  }

  /**
   * A seal after the scene set its transform and pose this frame. `mode`: how the scene places it: 'trs' (position /
   * rotation / scale, the lobby) or 'matrix' (its matrix set by hand, the race). `you`: your own seal (the picker's
   * anchor). Pass `seal` null when the slot's seal is not drawn (the emote ends).
   */
  apply(slot: number, seal: SealInstance | null, dt: number, mode: 'trs' | 'matrix', you = false): void {
    if (you && seal) this.anchor(seal, mode);
    const p = this.plays.get(slot);
    if (!p) return;
    // (a file still loading holds its emote at the start: the first one ever seen waits for it)
    if (p.e === EMOTE_HEART || loaded.has(p.e as GlbEmote)) p.t += dt;
    const dur = EMOTE_MS[p.e] / 1000;
    if (!seal || p.t >= (p.e === EMOTE_HEART ? LOVE_SECONDS : dur)) { this.end(slot, p); return; }
    if (p.e === EMOTE_HEART) {
      if (!p.thrown && this.hearts) {
        p.thrown = true;
        seal.group.updateMatrixWorld(true);
        this.hearts.spawn(seal.group.matrixWorld, fitOf(seal.hero.geometry, 'stand'));
      }
      return;
    }
    const e = p.e as GlbEmote;
    if (!p.obj) {
      const tpl = loaded.get(e);
      if (!tpl) { if (failed.has(e)) this.end(slot, p); else void loadEmote(e); return; } // the first one: it starts when the file is in
      const obj = tpl.scene.clone(true);
      obj.name = `emote.${SPEC[e].clip}`;
      p.obj = obj;
      p.helper = obj.getObjectByName(SPEC[e].helper) ?? null;
      if (p.helper) p.helper.visible = false;
      p.prop = obj.getObjectByName(SPEC[e].prop) ?? null;
      if (tpl.clip) {
        p.mixer = new AnimationMixer(obj);
        p.action = p.mixer.clipAction(tpl.clip);
        p.action.setLoop(LoopOnce, 1);
        p.action.clampWhenFinished = true;
        p.action.play();
      }
    }
    // on the socket_face of the model on screen, at identity
    const sock = faceSocket(seal);
    if (!sock) { p.obj.visible = false; return; }
    if (p.obj.parent !== sock) {
      sock.add(p.obj);
      p.obj.position.set(0, 0, 0);
      p.obj.quaternion.identity();
      p.obj.scale.set(1, 1, 1);
    }
    p.obj.visible = true;
    if (p.mixer) p.mixer.setTime(Math.min(p.t, dur - 1e-3));
    // the helper node moves the seal (reference units -> this seal: the cosmetics fit's scale)
    if (p.helper) this.moveSeal(seal, p.e === EMOTE_FISH ? p.helper.scale : null, p.e === EMOTE_COIN ? p.helper.position : null, mode);
    this.cues(p, seal);
  }

  /** End the slot's emote now (a Heart thrown by the lobby replaces it). */
  stop(slot: number): void {
    const p = this.plays.get(slot);
    if (p) this.end(slot, p);
  }

  /** Every playing emote ends now (a scene change). */
  clear(): void {
    for (const [slot, p] of this.plays) this.end(slot, p);
  }

  dispose(): void {
    this.clear();
    this.sparkles.dispose();
    this.hearts?.dispose();
  }

  private end(slot: number, p: Play): void {
    if (p.obj) p.obj.parent?.remove(p.obj);
    p.mixer?.stopAllAction();
    if (p.mixer && p.obj) p.mixer.uncacheRoot(p.obj);
    this.plays.delete(slot);
  }

  /** SealSquash (scale, pivot at the feet) and SealBob (translation) onto the seal's transform for this frame. */
  private moveSeal(seal: SealInstance, squash: Vector3 | null, bob: Vector3 | null, mode: 'trs' | 'matrix'): void {
    const fit = fitOf(seal.hero.geometry, 'stand');
    const feet = shapeOf(seal.hero.geometry).feet;
    // model-space offset: the squash about the feet, plus the bob
    tmpS.set(1, 1, 1);
    tmpV.set(0, 0, 0);
    if (squash) {
      tmpS.copy(squash);
      tmpV.set(feet.x * (1 - squash.x), feet.y * (1 - squash.y), feet.z * (1 - squash.z));
    }
    if (bob) tmpV.addScaledVector(bob, fit.scale);
    const g = seal.group;
    if (mode === 'trs') {
      g.position.add(tmpV2.copy(tmpV).multiply(g.scale).applyQuaternion(g.quaternion));
      g.scale.multiply(tmpS);
    } else {
      g.matrix.multiply(tmpM.makeScale(tmpS.x, tmpS.y, tmpS.z).setPosition(tmpV));
      g.matrixWorldNeedsUpdate = true;
    }
  }

  private cues(p: Play, seal: SealInstance): void {
    const unit = fitOf(seal.hero.geometry, 'stand').scale * worldScale(seal);
    const gain = p.you ? 1 : 0.55;
    const at = (bit: number, time: number): boolean => {
      if (p.fired & bit || p.t < time) return false;
      p.fired |= bit;
      return true;
    };
    const propPos = (): Vector3 => {
      if (p.prop) { p.prop.updateWorldMatrix(true, false); return tmpV2.setFromMatrixPosition(p.prop.matrixWorld); }
      return tmpV2.setFromMatrixPosition(seal.group.matrixWorld);
    };
    if (p.e === EMOTE_FISH) {
      // the fish pops up: a small gold sparkle round it
      if (at(1, CUES.fish.sparkle)) this.sparkles.emit(propPos(), 8, { unit, speed: 0.6, up: 0.4, size: 0.16, life: 0.55, colors: [GOLD, WHITE] });
      if (at(2, CUES.fish.gulp)) sound('emote-gulp', gain);
      if (at(4, CUES.fish.pop)) { sound('emote-burp', gain); sound('emote-pop', gain * 0.9); }
    } else {
      if (at(1, CUES.coin.ting)) sound('emote-ting', gain);
      // the gold trail while it flies (up to the landing on the nose)
      if (p.t > 0.08 && p.t < CUES.coin.land) {
        p.trail -= 1;
        if (p.trail <= 0) { p.trail = 2; this.sparkles.emit(propPos(), 1, { unit, speed: 0.12, up: -0.05, size: 0.12, life: 0.5, colors: [GOLD, WHITE, GOLD] }); }
      }
      if (at(2, CUES.coin.land)) sound('emote-ting', gain * 0.9, 1.26);
      if (at(4, CUES.coin.burst)) this.sparkles.emit(propPos(), 16, { unit, speed: 1.1, up: 0.5, size: 0.15, life: 0.7, colors: [TEAL, GOLD] });
    }
  }

  /** Your seal's head on screen, for the picker. */
  private anchor(seal: SealInstance, mode: 'trs' | 'matrix'): void {
    const cam = this.camera;
    if (!cam || !seal.group.visible) return;
    if (mode === 'trs') seal.group.updateMatrix();
    seal.group.updateMatrixWorld(false);
    const top = shapeOf(seal.hero.geometry).top;
    tmpV.set(0, top * 1.12 + 0.1, 0).applyMatrix4(seal.group.matrixWorld).project(cam);
    emoteAnchor.on = tmpV.z < 1 && Math.abs(tmpV.x) < 1.2 && Math.abs(tmpV.y) < 1.2;
    emoteAnchor.x = tmpV.x;
    emoteAnchor.y = tmpV.y;
    emoteAnchor.at = performance.now();
  }
}

function worldScale(seal: SealInstance): number {
  const e = seal.group.matrixWorld.elements;
  return Math.hypot(e[4]!, e[5]!, e[6]!) || 1;
}

function sound(id: string, gain: number, rate = 1): void {
  playSound(id as SoundId, { gain, rate });
}
