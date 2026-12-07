/**
 * DAG boost trail (C4b, structure from DAG_Trail_Structure_Diagram): while a
 * seal boosts it releases glassy teal blocks with glowing gold edges at 10
 * blocks per second (Kaspa's 10 BPS), in rows behind the tail. Each block links
 * only to 2–3 blocks of the row behind it with a glowing beam (a pulse runs
 * child -> parent), so paths split and merge into a braided DAG. Nothing links
 * to the seal. The newest row is bright and tight; older blocks spread wider,
 * dim, shrink and finally dissolve into sparkles.
 *
 * Two looks, chosen per seat by the caller (Effects) through a `DagTier`:
 *  - rivals AHEAD of the player (the star): a long, bright braid of 30–50
 *    blocks over 12–20 m, floating just above the snow, as C4b seen from behind;
 *  - the player's own trail: blocks hover 0.3–0.6 m up and stream back past
 *    BOTH sides of the lower screen (links stay on their side, the centre-bottom
 *    stays clear) and vanish before they come within ~2.5 m of the camera;
 *  - rivals behind: short (or none on Medium).
 *
 * Blocks live in track space (distance behind the seal + lateral offset), so the
 * braid follows the track. Row sizes, slots and parents come from a seeded
 * generator keyed by race seed, seat, boost start tick and row, so a replay
 * draws the same trail; the boost length comes from the sim.
 *
 * Two draws: one InstancedMesh for every block (material 'look/dag-block') and
 * one quad mesh for every beam (material 'look/dag-strand'). Spawn sparks and
 * dissolve sparkles go through the shared particle pool (callbacks).
 */
import {
  BufferAttribute, CustomBlending, DoubleSide, OneFactor, OneMinusSrcAlphaFactor, BufferGeometry, Color, DynamicDrawUsage, InstancedBufferAttribute, InstancedMesh,
  Matrix4, Mesh, MeshStandardMaterial, Quaternion, ShaderMaterial, Vector3,
} from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { frameAt, halfWidthAt, makeFrame } from '../trackPath';
import type { TrackPath } from '../trackPath';
import { SEATS } from '../../game/sim';

/** Kaspa's 10 blocks per second: rows every ROW_DT seconds, ROW_AVG blocks per row on average. */
const BPS = 10;
const ROW_DT = 0.2;
/** Live blocks per boosting seal at most. */
export const DAG_MAX_PER_SEAT = 60;
/** Live cap per seat (≤ DAG_MAX_PER_SEAT): the quality profile's dagPerSeat. */
let maxPerSeat = DAG_MAX_PER_SEAT;
export function setDagMaxPerSeat(n: number): void { maxPerSeat = Math.max(0, Math.min(DAG_MAX_PER_SEAT, Math.round(n))); }
/**
 * Final sprint DAG storm, 0..1 eased by the caller (render/StormFx.tsx): every
 * trail burns brighter (x STORM_BRIGHT at 1) and lasts longer (life and fade distances x STORM_LONG
 * for rows spawned in the storm). Still capped by the live cap per seat (DAG_MAX_PER_SEAT / dagPerSeat).
 */
const STORM_BRIGHT = 1.8;
const STORM_LONG = 2;
const STORM_U = { value: 1 };
let storm = 0;
export function setDagStorm(level: number): void {
  storm = Math.max(0, Math.min(1, level));
  STORM_U.value = 1 + (STORM_BRIGHT - 1) * storm;
}
const MAX_BLOCKS = 720;
const MAX_LINKS = MAX_BLOCKS * 3;
/** Distance behind the seal's origin of the first row (behind the tail fan; never veils the seal). */
export const DAG_FIRST_ROW_BACK = 0.95;
/** Blocks shrink and vanish as they come within this range of the camera (metres, gone..full). */
const CAM_FADE_NEAR = 2.3;
const CAM_FADE_FAR = 3.6;

export interface DagTier {
  /** Speed at which blocks fall back from the seal, m/s (rows settle relV * 0.2 s apart). */
  relV: number;
  /** Blocks dissolve as they pass this far behind the seal (metres, from..to). */
  fadeFrom: number;
  fadeTo: number;
  /** Block lifetime cap in seconds. */
  life: number;
  /** Largest row (blocks). */
  maxRow: number;
  /** Block edge length, metres. */
  size: number;
  /** Height of the block centre above the snow (plus a seeded 0..hoverVar), metres. */
  hover: number;
  hoverVar: number;
  /** Cone widening: lateral slot offset grows by this fraction per metre fallen back. */
  spread: number;
  /** How much the oldest blocks dim (0 = all equally bright). */
  dim: number;
  /** Player style: blocks only beside the seal (|offset| >= sideGap), links stay on their side. */
  sideGap: number;
}
/** Rivals ahead of the player, in view: the long bright braid (C4b from behind). */
export const DAG_TIER_AHEAD_HIGH: DagTier = { relV: 2.3, fadeFrom: 15, fadeTo: 20, life: 10, maxRow: 3, size: 0.3, hover: 0.12, hoverVar: 0.1, spread: 0.4, dim: 0.35, sideGap: 0 };
export const DAG_TIER_AHEAD_MEDIUM: DagTier = { relV: 2.6, fadeFrom: 9, fadeTo: 12, life: 6, maxRow: 2, size: 0.3, hover: 0.12, hoverVar: 0.08, spread: 0.5, dim: 0.4, sideGap: 0 };
/** Rivals behind the player: short. */
export const DAG_TIER_BEHIND: DagTier = { relV: 2.6, fadeFrom: 3, fadeTo: 4.5, life: 3, maxRow: 2, size: 0.26, hover: 0.12, hoverVar: 0.05, spread: 0.4, dim: 0.3, sideGap: 0 };
/** The player: lifted, streaming back past both sides of the lower screen, gone before the camera. */
export const DAG_TIER_PLAYER: DagTier = { relV: 4.2, fadeFrom: 5.5, fadeTo: 7, life: 4, maxRow: 3, size: 0.24, hover: 0.3, hoverVar: 0.3, spread: 0.12, dim: 0.45, sideGap: 0.75 };

function hash32(a: number, b: number, c: number, d: number): number {
  let h = 0x811c9dc5 ^ a;
  for (const v of [b, c, d]) { h = Math.imul(h ^ (v | 0), 0x01000193); h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); h ^= h >>> 15; }
  return h >>> 0;
}
function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SeatState {
  boosting: boolean;
  startTick: number;
  row: number;
  /** Pool indices (and generations) of the last spawned row. */
  prev: number[];
  prevGen: number[];
  live: number;
}

const BLOCK_VERT_HEAD = /* glsl */ `
attribute vec2 aDag; // brightness 0..1, gold 0/1
varying vec2 vDag;
varying vec3 vBox;
`;
const BLOCK_FRAG_HEAD = /* glsl */ `
uniform float uDagStorm;
varying vec2 vDag;
varying vec3 vBox;
`;

function blockMaterial(): MeshStandardMaterial {
  // glassy teal: a dark-ish clear body, strong fresnel rim and an inner glow; the gold edges glow
  const m = new MeshStandardMaterial({ color: '#2a9e92', roughness: 0.12, metalness: 0.0, emissive: '#1fe6cf', emissiveIntensity: 1 });
  m.name = 'look/dag-block';
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uDagStorm = STORM_U;
    sh.vertexShader = BLOCK_VERT_HEAD + sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvDag = aDag;\nvBox = position;');
    sh.fragmentShader = BLOCK_FRAG_HEAD + sh.fragmentShader
      .replace('#include <color_fragment>', `#include <color_fragment>
        // gold edge: where the two largest box coordinates are both near the face
        vec3 ab = abs(vBox);
        float mx = max(ab.x, max(ab.y, ab.z));
        float mid = ab.x + ab.y + ab.z - mx - min(ab.x, min(ab.y, ab.z));
        float dagEdge = smoothstep(0.405, 0.46, mid);
        vec3 dagTeal = mix(diffuseColor.rgb, vec3(0.85, 0.6, 0.22), vDag.y * 0.8);
        diffuseColor.rgb = mix(dagTeal, vec3(0.95, 0.62, 0.2), dagEdge);`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        float dagB = vDag.x;
        vec3 dagGlow = mix(vec3(0.1, 0.85, 0.78), vec3(1.0, 0.7, 0.28), vDag.y);
        // glass: bright fresnel rim (white-teal), an inner glow that is strongest face-on (a lit core)
        float dagFace = clamp(abs(dot(normalize(vNormal), normalize(vViewPosition))), 0.0, 1.0);
        float dagFres = pow(1.0 - dagFace, 2.5);
        float dagCore = pow(dagFace, 3.0);
        totalEmissiveRadiance = dagGlow * (0.06 + dagB * (0.35 + 0.55 * dagCore)) + vec3(0.75, 1.0, 0.97) * dagFres * (0.25 + 0.9 * dagB)
          + vec3(1.0, 0.68, 0.25) * dagEdge * (0.35 + 2.2 * dagB);
        totalEmissiveRadiance *= uDagStorm;`);
  };
  m.customProgramCacheKey = () => 'look-dag-block-v3';
  return m;
}

const STRAND_VERT = /* glsl */ `
attribute vec3 aA;
attribute vec3 aB;
attribute vec2 aT;     // end (0 at A, 1 at B), side (-1 / 1)
attribute vec3 aInfo;  // alpha, gold, pulse phase
uniform vec2 uView;    // drawing buffer size, px
uniform float uWidth;  // px
varying float vSide;
varying vec3 vInfo;
varying float vAlong;
void main() {
  vec4 ca = projectionMatrix * viewMatrix * vec4(aA, 1.0);
  vec4 cb = projectionMatrix * viewMatrix * vec4(aB, 1.0);
  vInfo = aInfo;
  vSide = aT.y;
  vAlong = aT.x;
  if (ca.w < 0.6 || cb.w < 0.6) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec2 sa = ca.xy / ca.w * uView, sb = cb.xy / cb.w * uView;
  vec2 d = sb - sa;
  float l = length(d);
  vec2 dir = l > 1e-4 ? d / l : vec2(1.0, 0.0);
  vec2 n = vec2(-dir.y, dir.x);
  vec4 c = mix(ca, cb, aT.x);
  c.xy += n * aT.y * uWidth / uView * c.w;
  gl_Position = c;
}`;

const STRAND_FRAG = /* glsl */ `
uniform vec3 uTeal;
uniform vec3 uGold;
uniform float uTime;
uniform float uDagStorm;
varying float vSide;
varying vec3 vInfo;
varying float vAlong;
void main() {
  float x = abs(vSide);
  // a bright beam: hot core, soft halo (the quad is ~4x the core width)
  float core = 1.0 - smoothstep(0.08, 0.26, x);
  float halo = pow(clamp(1.0 - x, 0.0, 1.0), 2.2);
  // an energy pulse travels from the newer block (A, child) to its parent (B)
  float ph = fract(uTime * 1.1 + vInfo.z);
  float pd = (vAlong - ph) * 6.0;
  float pulse = exp(-pd * pd);
  vec3 c = mix(uTeal, uGold, vInfo.y);
  float a = vInfo.x;
  vec3 light = c * (core * 1.6 + halo * 0.55 + pulse * (core * 3.0 + halo * 0.9)) * a * uDagStorm;
  // premultiplied with a small coverage on the core (reads on white snow); the rest adds light
  gl_FragColor = vec4(light, core * a * 0.45);
}`;

export class DagTrail {
  readonly blocks: InstancedMesh;
  readonly strands: Mesh<BufferGeometry, ShaderMaterial>;
  // block pool (struct of arrays)
  private alive = new Uint8Array(MAX_BLOCKS);
  private gen = new Uint32Array(MAX_BLOCKS);
  private seat = new Int8Array(MAX_BLOCKS);
  private born = new Float32Array(MAX_BLOCKS);
  private life = new Float32Array(MAX_BLOCKS);
  private relV = new Float32Array(MAX_BLOCKS);
  private fadeA = new Float32Array(MAX_BLOCKS);
  private fadeB = new Float32Array(MAX_BLOCKS);
  /** Each seat's current track distance (the trail is kept compact behind it). */
  private seatS = new Float32Array(16);
  private lat0 = new Float32Array(MAX_BLOCKS);
  private spawnLat = new Float32Array(MAX_BLOCKS);
  private latV = new Float32Array(MAX_BLOCKS);
  private size = new Float32Array(MAX_BLOCKS);
  private yaw = new Float32Array(MAX_BLOCKS);
  private gold = new Uint8Array(MAX_BLOCKS);
  private sparkled = new Uint8Array(MAX_BLOCKS);
  private dissolved = new Uint8Array(MAX_BLOCKS);
  private hover = new Float32Array(MAX_BLOCKS);
  private spread = new Float32Array(MAX_BLOCKS);
  private dim = new Float32Array(MAX_BLOCKS);
  private side = new Int8Array(MAX_BLOCKS);
  private parents = new Int16Array(MAX_BLOCKS * 3).fill(-1);
  private parentGen = new Uint32Array(MAX_BLOCKS * 3);
  private pos = new Float32Array(MAX_BLOCKS * 3);
  private bright = new Float32Array(MAX_BLOCKS);
  private next = 0;
  private seats: SeatState[] = Array.from({ length: SEATS }, () => ({ boosting: false, startTick: 0, row: 0, prev: [], prevGen: [], live: 0 }));
  private dag: InstancedBufferAttribute;
  private f = makeFrame();
  private tmp = { m: new Matrix4(), q: new Quaternion(), s: new Vector3(), p: new Vector3(), y: new Vector3(0, 1, 0), basis: new Matrix4(), l: new Vector3(), yq: new Quaternion() };
  private map = new Int16Array(MAX_BLOCKS);
  private sA: Float32Array; private sB: Float32Array; private sT: Float32Array; private sI: Float32Array;
  /** Called once per new block (spawn spark): world position, gold. */
  onSpawn: ((x: number, y: number, z: number, gold: boolean) => void) | null = null;
  /** Called once as a block starts to dissolve (sparkles): world position, gold, size. */
  onDissolve: ((x: number, y: number, z: number, gold: boolean, size: number) => void) | null = null;

  constructor() {
    const g = new RoundedBoxGeometry(1, 1, 1, 2, 0.14);
    this.dag = new InstancedBufferAttribute(new Float32Array(MAX_BLOCKS * 2), 2);
    this.dag.setUsage(DynamicDrawUsage);
    g.setAttribute('aDag', this.dag);
    this.blocks = new InstancedMesh(g, blockMaterial(), MAX_BLOCKS);
    this.blocks.instanceMatrix.setUsage(DynamicDrawUsage);
    this.blocks.count = 0;
    this.blocks.frustumCulled = false;
    this.blocks.castShadow = false;
    this.blocks.name = 'dag-blocks';

    const nv = MAX_LINKS * 4;
    this.sA = new Float32Array(nv * 3); this.sB = new Float32Array(nv * 3); this.sT = new Float32Array(nv * 2); this.sI = new Float32Array(nv * 3);
    const idx = new Uint32Array(MAX_LINKS * 6);
    for (let i = 0; i < MAX_LINKS; i++) {
      const v = i * 4;
      idx.set([v, v + 1, v + 2, v + 2, v + 1, v + 3], i * 6);
      this.sT.set([0, -1, 0, 1, 1, -1, 1, 1], v * 2);
    }
    const sg = new BufferGeometry();
    const mk = (a: Float32Array, n: number) => { const b = new BufferAttribute(a, n); b.setUsage(DynamicDrawUsage); return b; };
    // three needs a 'position' attribute to draw; aA doubles as it
    const pa = mk(this.sA, 3);
    sg.setAttribute('position', pa);
    sg.setAttribute('aA', pa);
    sg.setAttribute('aB', mk(this.sB, 3));
    sg.setAttribute('aT', new BufferAttribute(this.sT, 2));
    sg.setAttribute('aInfo', mk(this.sI, 3));
    sg.setIndex(new BufferAttribute(idx, 1));
    sg.setDrawRange(0, 0);
    this.strands = new Mesh(sg, new ShaderMaterial({
      name: 'look/dag-strand',
      vertexShader: STRAND_VERT, fragmentShader: STRAND_FRAG,
      uniforms: {
        uView: { value: [960, 540] }, uWidth: { value: 1.6 }, uTime: { value: 0 }, uDagStorm: STORM_U,
        uTeal: { value: new Color('#2ee6d2').multiplyScalar(2.2) }, uGold: { value: new Color('#ffc56b').multiplyScalar(2.4) },
      },
      transparent: true, depthWrite: false, side: DoubleSide,
      blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
    }));
    this.strands.frustumCulled = false;
    this.strands.renderOrder = 19;
    this.strands.name = 'dag-strands';
  }

  /**
   * Feed one seal for this frame. `boosting` from the sim; `tick` + `alpha` give the boost clock;
   * `s` / `lat` / `speed` are the seal's track distance (m), lateral offset (m) and speed (m/s).
   * `startTick`: the sim tick the running boost started (from boostTicksTotal - boostTicksLeft),
   * or null to take the first boosting tick seen.
   */
  feed(seat: number, seed: number, tick: number, alpha: number, tickHz: number, now: number,
    boosting: boolean, gold: boolean, s: number, lat: number, speed: number, tier: DagTier | null, startTick: number | null = null): void {
    const st = this.seats[seat]!;
    this.seatS[seat] = s;
    const start = startTick ?? (st.boosting ? st.startTick : tick);
    if (boosting && (!st.boosting || start !== st.startTick)) {
      st.startTick = start;
      // a boost already under way when first seen (rival coming into range) starts at its current row
      st.row = Math.max(0, Math.floor((tick - start) / tickHz / ROW_DT));
      st.prev = []; st.prevGen = [];
    }
    st.boosting = boosting;
    if (!boosting) return;
    if (!tier) {
      // not drawn this frame (out of view / behind on Medium): keep the row clock running
      st.row = Math.max(st.row, Math.floor(((tick - st.startTick + alpha) / tickHz) / ROW_DT) + 1);
      st.prev = []; st.prevGen = [];
      return;
    }
    const elapsed = (tick - st.startTick + alpha) / tickHz;
    while (st.row * ROW_DT <= elapsed) {
      // rows that would already have faded (seal was out of range) are skipped, not spawned late
      if (elapsed - st.row * ROW_DT > tier.life) { st.row++; continue; }
      this.spawnRow(seat, st, seed, now - (elapsed - st.row * ROW_DT), gold, s - DAG_FIRST_ROW_BACK - speed * (elapsed - st.row * ROW_DT), lat, speed, tier);
      st.row++;
    }
  }

  private spawnRow(seat: number, st: SeatState, seed: number, born: number, gold: boolean, s: number, lat: number, speed: number, tier: DagTier): void {
    const rnd = mulberry(hash32(seed, seat, st.startTick, st.row));
    // row sizes 1..maxRow, averaging BPS * ROW_DT (= 2 blocks per 0.2 s row)
    const target = BPS * ROW_DT;
    let n = st.row === 0 ? 3 : Math.max(1, Math.min(tier.maxRow, Math.round(target - 0.9 + rnd() * 1.8)));
    if (st.live + n > maxPerSeat) n = Math.max(0, maxPerSeat - st.live);
    const ids: number[] = [], gens: number[] = [];
    const spacing = 0.3;
    // player style: split the row across both sides of the seal (slots never in the centre)
    const firstSide = rnd() < 0.5 ? -1 : 1;
    for (let k = 0; k < n; k++) {
      const i = this.alloc();
      if (i < 0) break;
      let off: number;
      let side = 0;
      if (tier.sideGap > 0) {
        side = n === 1 ? firstSide : k < n / 2 ? -1 : 1;
        const slot = n === 1 ? 0 : side < 0 ? k : k - Math.ceil(n / 2);
        off = side * (tier.sideGap + slot * 0.32 + rnd() * 0.15);
      } else {
        off = (k - (n - 1) / 2) * spacing + (rnd() - 0.5) * 0.12;
      }
      // the storm makes rows spawned in it live and fade longer (a longer braid)
      const long = 1 + (STORM_LONG - 1) * storm;
      this.alive[i] = 1; this.gen[i] = this.gen[i]! + 1; this.seat[i] = seat; this.born[i] = born; this.life[i] = tier.life * long;
      this.relV[i] = tier.relV * (0.95 + rnd() * 0.1);
      this.fadeA[i] = tier.fadeFrom * long; this.fadeB[i] = tier.fadeTo * long;
      this.lat0[i] = lat + off;
      this.spawnLat[i] = lat;
      this.latV[i] = (rnd() - 0.5) * 0.35;
      this.size[i] = tier.size * (0.92 + rnd() * 0.16);
      this.hover[i] = tier.hover + rnd() * tier.hoverVar;
      this.spread[i] = tier.spread;
      this.dim[i] = tier.dim;
      this.side[i] = side;
      this.yaw[i] = (rnd() - 0.5) * 0.7;
      this.gold[i] = gold ? 1 : 0;
      this.sparkled[i] = 0;
      this.dissolved[i] = 0;
      // 2-3 parents from the row behind (all of it when it is that small); never the seal
      // player style: only parents on the same side, so no beam crosses the centre-bottom
      const pool = tier.sideGap > 0 ? st.prev.map((_, j) => j).filter((j) => this.side[st.prev[j]!] === side) : st.prev.map((_, j) => j);
      const prev = st.prev;
      const want = Math.min(pool.length, 2 + (rnd() < 0.4 ? 1 : 0));
      const order = pool.slice();
      for (let j = order.length - 1; j > 0; j--) { const r = Math.floor(rnd() * (j + 1)); [order[j], order[r]] = [order[r]!, order[j]!]; }
      // prefer the nearest parents so the braid stays readable, then shuffle in one far link
      order.sort((a, b) => Math.abs(a - (k / Math.max(1, n - 1)) * (prev.length - 1)) - Math.abs(b - (k / Math.max(1, n - 1)) * (prev.length - 1)));
      for (let pI = 0; pI < 3; pI++) {
        const o = i * 3 + pI;
        if (pI < want) { this.parents[o] = prev[order[pI]!]!; this.parentGen[o] = st.prevGen[order[pI]!]!; } else this.parents[o] = -1;
      }
      ids.push(i); gens.push(this.gen[i]!);
      st.live++;
    }
    if (ids.length) { st.prev = ids; st.prevGen = gens; }
  }

  private alloc(): number {
    for (let t = 0; t < MAX_BLOCKS; t++) {
      const i = (this.next + t) % MAX_BLOCKS;
      if (!this.alive[i]) { this.next = (i + 1) % MAX_BLOCKS; return i; }
    }
    return -1;
  }

  /** Advance, place and upload. `viewW` / `viewH`: drawing buffer size in px (strand width). */
  update(now: number, path: TrackPath, viewW: number, viewH: number, onSpawnCheck = true, cam: Vector3 | null = null): void {
    const { m, q, s, p, basis, l, yq } = this.tmp;
    let count = 0;
    const map = this.map.fill(-1);
    for (let i = 0; i < MAX_BLOCKS; i++) {
      if (!this.alive[i]) continue;
      const age = now - this.born[i]!;
      const life = this.life[i]!;
      if (age > life) {
        this.alive[i] = 0;
        const st = this.seats[this.seat[i]!]!;
        st.live = Math.max(0, st.live - 1);
        continue;
      }
      if (age < 0) continue;
      // lag behind the seal: a quick settle off the tail, then a steady fall-back
      const lag = DAG_FIRST_ROW_BACK + this.relV[i]! * age + 0.2 * (1 - Math.exp(-5 * age));
      const sM = this.seatS[this.seat[i]!]! - lag;
      // the cone widens with the distance fallen back (DAG diagram: tight at the tail, wide behind),
      // plus a small seeded wander; it never leaves the road (the berms rise beyond it)
      const off = this.lat0[i]! - this.spawnLat[i]!;
      const back = lag - DAG_FIRST_ROW_BACK;
      const hw = Math.max(1, halfWidthAt(sM) - 0.35);
      const latM = Math.max(-hw, Math.min(hw, this.spawnLat[i]! + off * (1 + this.spread[i]! * back) + this.latV[i]! * back * 0.6));
      const f = frameAt(path, sM, this.f);
      const out = smooth(this.fadeA[i]!, this.fadeB[i]!, lag);
      const sz0 = this.size[i]!;
      // old blocks dissolve into sparkles (once, as they start to fade)
      if (out > 0.05 && !this.dissolved[i]) {
        this.dissolved[i] = 1;
        if (this.onDissolve) {
          p.copy(f.p).addScaledVector(f.r, latM).addScaledVector(f.u, this.hover[i]!);
          this.onDissolve(p.x, p.y, p.z, !!this.gold[i], sz0);
        }
      }
      if (out >= 1) { this.alive[i] = 0; const st = this.seats[this.seat[i]!]!; st.live = Math.max(0, st.live - 1); continue; }
      const pop = Math.min(1, age / 0.1);
      // hover above the snow with a gentle bob; shrink with age, while dissolving, and near the camera
      const bob = Math.sin(now * 2.6 + i * 1.7) * 0.05 * (this.hover[i]! > 0.2 ? 1 : 0.4);
      p.copy(f.p).addScaledVector(f.r, latM).addScaledVector(f.u, this.hover[i]! + bob);
      const near = cam ? smooth(CAM_FADE_NEAR, CAM_FADE_FAR, p.distanceTo(cam)) : 1;
      if (near <= 0.001) continue;
      const sz = sz0 * (0.4 + 0.6 * pop) * (1 - 0.35 * smooth(1.0, this.fadeA[i]!, lag)) * (1 - out) * near;
      l.copy(f.r).negate();
      basis.makeBasis(l, f.u, f.t);
      q.setFromRotationMatrix(basis);
      // a slow tumble so the glass catches the light
      yq.setFromAxisAngle(f.u, this.yaw[i]! + age * 0.6 * (this.yaw[i]! > 0 ? 1 : -1));
      q.premultiply(yq);
      m.compose(p, q, s.set(sz, sz, sz));
      this.blocks.setMatrixAt(count, m);
      // newest brightest (a flash on spawn), dimming with distance behind the seal
      const b = (1 - this.dim[i]! * smooth(DAG_FIRST_ROW_BACK, this.fadeA[i]!, lag)) * (1 + 0.6 * (1 - Math.min(1, age / 0.25)));
      this.bright[i] = Math.min(1, b) * (1 - out) * near;
      this.dag.setXY(count, b, this.gold[i]!);
      this.pos[i * 3] = p.x; this.pos[i * 3 + 1] = p.y; this.pos[i * 3 + 2] = p.z;
      map[i] = count;
      if (onSpawnCheck && !this.sparkled[i] && this.onSpawn) { this.sparkled[i] = 1; if (age < 0.2) this.onSpawn(p.x, p.y + sz * 0.5, p.z, !!this.gold[i]); }
      count++;
    }
    this.blocks.count = count;
    this.blocks.instanceMatrix.needsUpdate = true;
    this.dag.needsUpdate = true;

    // strands: block -> each live parent of the same generation
    let li = 0;
    for (let i = 0; i < MAX_BLOCKS && li < MAX_LINKS; i++) {
      if (map[i]! < 0) continue;
      for (let pI = 0; pI < 3; pI++) {
        const pj = this.parents[i * 3 + pI]!;
        if (pj < 0 || !this.alive[pj] || this.gen[pj] !== this.parentGen[i * 3 + pI] || map[pj]! < 0) continue;
        const a = Math.min(this.bright[i]!, this.bright[pj]!);
        const g = this.gold[i]! ? 1 : 0;
        for (let v = 0; v < 4; v++) {
          const o = (li * 4 + v) * 3;
          this.sA[o] = this.pos[i * 3]!; this.sA[o + 1] = this.pos[i * 3 + 1]!; this.sA[o + 2] = this.pos[i * 3 + 2]!;
          this.sB[o] = this.pos[pj * 3]!; this.sB[o + 1] = this.pos[pj * 3 + 1]!; this.sB[o + 2] = this.pos[pj * 3 + 2]!;
          const o3 = (li * 4 + v) * 3;
          this.sI[o3] = a; this.sI[o3 + 1] = g; this.sI[o3 + 2] = ((i * 7 + pI * 3) % 11) / 11;
        }
        li++;
      }
    }
    const sg = this.strands.geometry;
    sg.setDrawRange(0, li * 6);
    for (const n of ['aA', 'aB', 'aInfo']) {
      const at = sg.getAttribute(n) as BufferAttribute;
      at.clearUpdateRanges();
      at.addUpdateRange(0, li * 4 * at.itemSize);
      at.needsUpdate = true;
    }
    const u = this.strands.material.uniforms;
    (u.uView!.value as number[])[0] = viewW / 2;
    (u.uView!.value as number[])[1] = viewH / 2;
    u.uWidth!.value = Math.max(5, viewH / 120);
    u.uTime!.value = now;
  }

  /** Live blocks of a seat (tests). */
  liveOf(seat: number): number { return this.seats[seat]!.live; }

  clearSeat(seat: number): void {
    const st = this.seats[seat]!;
    st.boosting = false;
  }

  dispose(): void {
    this.blocks.geometry.dispose();
    (this.blocks.material as MeshStandardMaterial).dispose();
    this.blocks.dispose();
    this.strands.geometry.dispose();
    this.strands.material.dispose();
  }
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
