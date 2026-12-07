/**
 * <ObstacleItems>: the snowball and ice-block obstacles from the
 * models (public/models/snowball.glb, origin at its centre, 1 unit across;
 * public/models/ice-block.glb, origin at the ground centre, about 1 unit),
 * with their hit effects. The sim decides everything (positions, movers,
 * hits); this only draws and reacts to its 'hit' events.
 *
 *  - Snowball (SNOWBALL_SIZE 1.7 m across): rolls with the sim's mover, the
 *    spin matching its lateral speed (angle = distance / radius about the
 *    track's forward axis), a slight wobble from its lumpy shape and a low
 *    snow trail. On a hit: a big snow burst, a squash-and-recover; it keeps
 *    rolling (the sim keeps it). The seal's spin-out is the sim's 'spin'
 *    anim, which every obstacle hit already plays.
 *  - Ice block (ICE_BLOCK_SIZE 1.35 m): the ice rule (translucent on
 *    High, fresnel rim, faint cracks) plus its teal crack glowing and
 *    pulsing. On a hit: it shatters into pooled ice chunks with sparkles,
 *    then regrows ICE_RESPAWN_S seconds later. The sim keeps the block (it is
 *    never removed, and later seals can still hit it), so the shatter is
 *    visual only.
 *  - Ice chunk (sim kind 'ice-chunk', ICE_CHUNK_SIZE 1.4 m): the
 *    ice-chunk-boulder / -shard / -cluster (picked by item id) with the same
 *    ice rule, shatter and regrow as the ice block.
 *  - obstacleFx: 'snowburst' and 'shatter' events for sound (UI) and others.
 *
 * Kept out of props/index.ts on purpose: it reads the ModelLibrary.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Group, IcosahedronGeometry, InstancedMesh, Matrix4, MeshStandardMaterial, Quaternion, Vector3 } from 'three';
import type { Material } from 'three';
import { getModel } from '../models/ModelLibrary';
import { LANE_W, frameAt, lateralOfLane, makeFrame, routeS } from '../trackPath';
import type { TrackPath } from '../trackPath';
import { PLAYER_SEAT } from '../../game/loop';
import type { RaceRunner } from '../../game/loop';
import type { TrackItem } from '../../game/sim';
import { propQuality } from './materials';
import { rng } from './RockScatter';
import { PuffPool } from './SnowPuffs';
import { iceLook } from './iceLook';
import { lodParts } from './lodInstances';
import type { PropPart } from './types';

/** Snowball diameter on the track (m). */
export const SNOWBALL_SIZE = 1.7;
/** Ice block width on the track (m). */
export const ICE_BLOCK_SIZE = 1.35;
/** Seconds a shattered ice block stays gone before it regrows. */
export const ICE_RESPAWN_S = 3.2;
/** Ice-chunk obstacles (sim kind 'ice-chunk'): the chunk models, 1 unit wide, sized to the lane footprint. */
export const ICE_CHUNK_SIZE = 1.4;
// graphics pass: the lying shard read as a collapsed seal on the canyon ice; the upright crystal spikes take its
// place (same lane footprint: the matrix keeps the width, Items.tsx stands it taller)
const CHUNK_VARIANTS = ['ice-chunk-boulder', 'ice-crystal-spikes', 'ice-chunk-cluster'] as const;
/** The model an ice-block / ice-chunk item is drawn with (chunks vary by item id). */
function blockModelOf(item: TrackItem): string {
  return item.kind === 'ice-chunk' ? CHUNK_VARIANTS[item.id % CHUNK_VARIANTS.length]! : item.kind;
}
/** An ice-chunk model's parts with the ice rule (translucent on High, rim, its own crack glow if painted). */
function chunkModelParts(name: string): PropPart[] {
  const m = getModel(name);
  if (m.source !== 'glb') return m.parts;
  return m.parts.map((p) => ({ ...p, material: iceBlockMaterial(p.material) }));
}

// ------------------------------------------------------------------ events

export type ObstacleFxType = 'snowburst' | 'shatter';
export interface ObstacleFxEvent { type: ObstacleFxType; pos: Vector3; item: number; seat: number; player: boolean }
type Listener = (e: ObstacleFxEvent) => void;
const listeners = new Map<ObstacleFxType, Set<Listener>>();
/** Obstacle hit effects as events: obstacleFx.on('shatter', fn) returns an unsubscribe. */
export const obstacleFx = {
  on(type: ObstacleFxType, fn: Listener): () => void {
    let set = listeners.get(type);
    if (!set) { set = new Set(); listeners.set(type, set); }
    set.add(fn);
    return () => { set!.delete(fn); };
  },
  emit(e: ObstacleFxEvent): void {
    for (const fn of listeners.get(e.type) ?? []) fn(e);
  },
};

// ------------------------------------------------------------------ materials

const iceMats = new WeakMap<Material, Material>();
function iceBlockMaterial(src: Material): Material {
  const hit = iceMats.get(src);
  if (hit) return hit;
  const m = iceLook(src, {
    key: 'ice-block', transmission: 0.7, keepTransmission: true, rim: 0.7, cracks: 0.45, crackScale: 0.34,
    emissive: `
      {
        // the painted teal crack glows and pulses (blooms)
        vec3 cc = diffuseColor.rgb;
        float teal = smoothstep(0.1, 0.25, cc.g - cc.r) * smoothstep(0.0, 0.1, cc.g - cc.b + 0.05);
        float pulse = 0.65 + 0.35 * sin(uTime * 1.8 + vTlWorld.x * 0.3 + vTlWorld.z * 0.2);
        totalEmissiveRadiance += vec3(0.2, 1.0, 0.85) * teal * pulse * 1.4;
      }`,
  });
  iceMats.set(src, m);
  return m;
}

function snowballMaterial(src: Material): Material {
  // packed snow: the rule's snow look (matte, glitter) everywhere, no ice
  return iceLook(src, { key: 'snowball', ice: false, gold: false });
}

/** The obstacle's parts with its material (GLB), or the code stand-in. */
export function obstacleParts(name: 'snowball' | 'ice-block'): PropPart[] {
  const m = getModel(name);
  if (m.source !== 'glb') return m.parts;
  return m.parts.map((p) => ({ ...p, material: name === 'snowball' ? snowballMaterial(p.material) : iceBlockMaterial(p.material) }));
}

// ------------------------------------------------------------------ chunks

const CHUNKS_PER = 22;
const CHUNK_POOL = 5;
let chunkMat: Material | null = null;
function iceChunkMaterial(): Material {
  chunkMat ??= iceLook(new MeshStandardMaterial({ color: '#a6dcf2', roughness: 0.2 }), { key: 'ice-chunk', transmission: 0.5, rim: 0.8, cracks: 0 });
  return chunkMat;
}

interface Chunk { p: Vector3; v: Vector3; q: Quaternion; w: Vector3; s: number; t0: number; ground: number }

// ------------------------------------------------------------------ component

interface Ob { item: TrackItem; idx: number; model: string; mover: number; base: Matrix4; s: number; lat: number; up: Vector3; fwd: Vector3; right: Vector3; roll: number; lastLat: number; squashAt: number; goneAt: number; trailAt: number }

const itemS = (item: TrackItem) => routeS(item.route ?? 0, item.s / 1000);
const itemLat = (item: TrackItem) => item.lanes.reduce((a, l) => a + lateralOfLane(l), 0) / Math.max(1, item.lanes.length) + ((item.laneOffset ?? 0) / 1000) * LANE_W;

/** Full model (casts shadows) within OBSTACLE_LOD_DIST (Medium 30 m), the textured far LOD up to OBSTACLE_FAR, nothing beyond. */
export const OBSTACLE_LOD_DIST = 65;
export const OBSTACLE_FAR = 260;
const SLOT_V = new Vector3();
function slot(m: Matrix4, cam: Vector3, near: InstancedMesh[], far: InstancedMesh[], c: [number, number]): void {
  const d2 = cam.distanceToSquared(SLOT_V.setFromMatrixPosition(m));
  const lod = propQuality() === 'high' ? OBSTACLE_LOD_DIST : 30;
  if (d2 < lod * lod) { for (const x of near) x.setMatrixAt(c[0], m); c[0]++; }
  else if (d2 < OBSTACLE_FAR * OBSTACLE_FAR) { for (const x of far) x.setMatrixAt(c[1], m); c[1]++; }
}

export function ObstacleItems({ path, runner }: { path: TrackPath; runner: RaceRunner }) {
  const { size, gl } = useThree();
  const setup = useMemo(() => {
    const g = new Group();
    const f = makeFrame();
    const basis = new Matrix4();
    const balls: Ob[] = [], blocks: Ob[] = [];
    for (const item of runner.config.track.items) {
      if (item.kind !== 'snowball' && item.kind !== 'ice-block' && item.kind !== 'ice-chunk') continue;
      const s = itemS(item);
      frameAt(path, s, f);
      const mover = runner.moverIndex(item.id);
      const lat = mover >= 0 ? lateralOfLane(runner.moverLane(mover, 1)) : itemLat(item);
      const q = new Quaternion().setFromRotationMatrix(basis.makeBasis(f.r.clone().negate(), f.u, f.t));
      if (item.kind !== 'snowball') q.multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (rng(item.id + 1)() - 0.5) * 0.5));
      const list = item.kind === 'snowball' ? balls : blocks;
      list.push({
        item, idx: list.length, mover, s, lat, model: blockModelOf(item), base: new Matrix4().compose(f.p.clone(), q, new Vector3(1, 1, 1)),
        up: f.u.clone(), fwd: f.t.clone(), right: f.r.clone(), roll: 0, lastLat: lat, squashAt: -99, goneAt: -99, trailAt: 0,
      });
    }
    const mk = (pp: PropPart[], n: number) => pp.map((p) => {
      const m = new InstancedMesh(p.geometry, p.material, Math.max(1, n));
      m.count = 0; m.frustumCulled = true; m.castShadow = true; m.receiveShadow = true;
      g.add(m);
      return m;
    });
    const bp = obstacleParts('snowball'), kp = obstacleParts('ice-block');
    const ballMeshes = mk(bp, balls.length);
    const ballFar = mk(lodParts(bp, getModel('snowball-lod1')), balls.length);
    // one near/far mesh set per block model: the ice block and the ice-chunk variants
    const groups = new Map<string, { near: InstancedMesh[]; far: InstancedMesh[]; c: [number, number] }>();
    for (const o of blocks) {
      if (groups.has(o.model)) continue;
      const n = blocks.filter((b) => b.model === o.model).length;
      const nearP = o.model === 'ice-block' ? kp : chunkModelParts(o.model);
      const farP = o.model === 'ice-block' ? lodParts(kp, getModel('ice-block-lod1')) : nearP;
      const far = mk(farP, n);
      for (const m of far) m.castShadow = false;
      groups.set(o.model, { near: mk(nearP, n), far, c: [0, 0] });
    }
    for (const m of ballFar) m.castShadow = false;
    const chunkGeo = new IcosahedronGeometry(0.13, 0);
    const chunkMesh = new InstancedMesh(chunkGeo, iceChunkMaterial(), CHUNKS_PER * CHUNK_POOL);
    chunkMesh.count = 0; chunkMesh.frustumCulled = true; chunkMesh.castShadow = false;
    g.add(chunkMesh);
    const burst = new PuffPool(8, 56, { color: '#f7fbff', rim: '#b4c6e0', alpha: 0.95 });
    const trail = new PuffPool(40, 4, { color: '#f4f8fd', rim: '#c3d1e6', alpha: 0.7 });
    const sparkle = new PuffPool(6, 24, { fall: new Vector3(0, -1.2, 0), color: '#ffffff', rim: '#bff4ff', alpha: 1 });
    g.add(burst.points, trail.points, sparkle.points);
    const byId = new Map<number, Ob>();
    for (const o of [...balls, ...blocks]) byId.set(o.item.id, o);
    return { g, balls, blocks, ballMeshes, ballFar, groups, chunkMesh, chunks: [] as Chunk[], burst, trail, sparkle, byId, r: rng(17), clock: { now: 0 } };
  }, [path, runner]);

  useEffect(() => () => { setup.burst.dispose(); setup.trail.dispose(); setup.sparkle.dispose(); }, [setup]);

  // hits from the sim
  useEffect(() => runner.onEvents((events) => {
    for (const ev of events) {
      if (ev.type !== 'hit' || ev.item < 0) continue;
      const o = setup.byId.get(ev.item);
      if (!o) continue;
      const now = setup.clock.now;
      const player = ev.seat === PLAYER_SEAT;
      if (o.item.kind === 'snowball') {
        o.squashAt = now;
        const c = centreOf(o, o.lastLat);
        setup.burst.emit(c, { count: 56, speed: [1.5, 4.8], vy: [0.8, 4.2], size: [0.3, 0.85], jitter: SNOWBALL_SIZE * 0.6, spread: Math.PI * 2 });
        obstacleFx.emit({ type: 'snowburst', pos: c, item: o.item.id, seat: ev.seat, player });
      } else {
        const c = centreOf(o, o.lat);
        if (now - o.goneAt > ICE_RESPAWN_S + 0.4) {
          o.goneAt = now;
          shatter(c, o.base.elements[13]!);
        }
        setup.sparkle.emit(c, { count: 24, speed: [0.5, 2.5], vy: [0.5, 3], size: [0.05, 0.12], jitter: ICE_BLOCK_SIZE * 0.6, spread: Math.PI * 2 });
        obstacleFx.emit({ type: 'shatter', pos: c, item: o.item.id, seat: ev.seat, player });
      }
    }
  }), [runner, setup]); // eslint-disable-line react-hooks/exhaustive-deps

  function centreOf(o: Ob, lat: number): Vector3 {
    const h = o.item.kind === 'snowball' ? SNOWBALL_SIZE / 2 : ICE_BLOCK_SIZE * 0.45;
    return new Vector3().setFromMatrixPosition(o.base).addScaledVector(o.right, lat).addScaledVector(o.up, h);
  }

  function shatter(c: Vector3, groundY: number): void {
    const r = setup.r;
    // reuse the oldest chunks when the pool is full
    if (setup.chunks.length + CHUNKS_PER > CHUNKS_PER * CHUNK_POOL) setup.chunks.splice(0, CHUNKS_PER);
    for (let k = 0; k < CHUNKS_PER; k++) {
      const dir = new Vector3(r() - 0.5, r() * 0.6, r() - 0.5).normalize();
      setup.chunks.push({
        p: c.clone().addScaledVector(dir, ICE_BLOCK_SIZE * 0.3 * r()),
        v: dir.clone().multiplyScalar(2 + r() * 4).add(new Vector3(0, 1.5 + r() * 3, 0)),
        q: new Quaternion().setFromAxisAngle(new Vector3(r(), r(), r()).normalize(), r() * 6),
        w: new Vector3(r() - 0.5, r() - 0.5, r() - 0.5).multiplyScalar(14),
        s: 0.6 + r() * 1.6, t0: setup.clock.now, ground: groundY,
      });
    }
  }

  const tmp = useMemo(() => ({ m: new Matrix4(), l: new Matrix4(), q: new Quaternion(), e: new Quaternion(), p: new Vector3(), s: new Vector3(), z: new Vector3(0, 0, 1) }), []);
  useFrame((state, dt) => {
    const now = state.clock.elapsedTime;
    setup.clock.now = now;
    for (const p of [setup.burst, setup.trail, setup.sparkle]) p.setViewport(size.height, gl.getPixelRatio());
    const alpha = runner.alphaHint;
    const R = SNOWBALL_SIZE / 2;
    const counts = { ball: [0, 0] as [number, number] };
    // snowballs: roll with the mover
    for (const o of setup.balls) {
      const lat = o.mover >= 0 ? lateralOfLane(runner.moverLane(o.mover, alpha)) : o.lat;
      const d = lat - o.lastLat;
      o.roll += d / R; // rolling without slipping, about the forward axis
      o.lastLat = lat;
      const k = now - o.squashAt;
      let sy = 1, sxz = 1;
      if (k >= 0 && k < 0.45) { const a = Math.sin((k / 0.45) * Math.PI) * (1 - k / 0.45); sy = 1 - 0.28 * a; sxz = 1 + 0.16 * a; }
      // lumpy wobble: the centre bobs a little as the uneven ball turns
      const wob = Math.sin(o.roll * 3) * 0.025 * SNOWBALL_SIZE + Math.sin(o.roll * 5 + 1) * 0.012 * SNOWBALL_SIZE;
      tmp.p.setFromMatrixPosition(o.base).addScaledVector(o.right, lat).addScaledVector(o.up, R * sy + wob);
      tmp.q.setFromRotationMatrix(o.base).multiply(tmp.e.setFromAxisAngle(tmp.z, o.roll));
      tmp.e.setFromAxisAngle(new Vector3(1, 0, 0), Math.sin(o.roll * 2) * 0.05);
      tmp.q.multiply(tmp.e);
      tmp.m.compose(tmp.p, tmp.q, tmp.s.set(SNOWBALL_SIZE * sxz, SNOWBALL_SIZE * sy, SNOWBALL_SIZE * sxz));
      slot(tmp.m, state.camera.position, setup.ballMeshes, setup.ballFar, counts.ball);
      // snow kicked up behind it, low on the ground
      const speed = Math.abs(d) / Math.max(1e-3, dt);
      if (speed > 0.3 && now > o.trailAt && state.camera.position.distanceToSquared(tmp.p) < 90 * 90) {
        o.trailAt = now + (propQuality() === 'high' ? 0.06 : 0.12);
        const back = tmp.p.clone().addScaledVector(o.right, -Math.sign(d) * R * 0.8).addScaledVector(o.up, -R * 0.85);
        const away = o.right.clone().multiplyScalar(-Math.sign(d));
        setup.trail.emit(back, { count: 4, heading: Math.atan2(away.z, away.x), spread: 1.2, speed: [0.3, 1.2], vy: [0.3, 1.0], size: [0.18, 0.4], jitter: 0.4 });
      }
    }
    // ice blocks: hidden while shattered, then regrow
    for (const gr of setup.groups.values()) gr.c[0] = gr.c[1] = 0;
    for (const o of setup.blocks) {
      const size = o.model === 'ice-block' ? ICE_BLOCK_SIZE : ICE_CHUNK_SIZE;
      const k = now - o.goneAt;
      let sc = size;
      if (k >= 0 && k < ICE_RESPAWN_S) sc = 0.0001;
      else if (k >= ICE_RESPAWN_S && k < ICE_RESPAWN_S + 0.4) { const a = (k - ICE_RESPAWN_S) / 0.4; sc = size * (1 - Math.pow(1 - a, 3)); }
      tmp.p.setFromMatrixPosition(o.base).addScaledVector(o.right, o.lat);
      tmp.q.setFromRotationMatrix(o.base);
      tmp.m.compose(tmp.p, tmp.q, tmp.s.setScalar(sc));
      const gr = setup.groups.get(o.model)!;
      if (sc > 0.001) slot(tmp.m, state.camera.position, gr.near, gr.far, gr.c);
    }
    const all: [InstancedMesh[], number][] = [[setup.ballMeshes, counts.ball[0]], [setup.ballFar, counts.ball[1]]];
    for (const gr of setup.groups.values()) all.push([gr.near, gr.c[0]], [gr.far, gr.c[1]]);
    for (const [ms, k] of all) {
      for (const m of ms) { m.count = k; m.instanceMatrix.needsUpdate = true; m.computeBoundingSphere(); }
    }
    // chunks: ballistic, one damped bounce, then shrink away
    const cm = setup.chunkMesh;
    let n = 0;
    setup.chunks = setup.chunks.filter((c) => now - c.t0 < 1.9);
    for (const c of setup.chunks) {
      const t = now - c.t0;
      c.v.y -= 9.8 * dt;
      c.p.addScaledVector(c.v, dt);
      if (c.p.y < c.ground + 0.08 && c.v.y < 0) { c.p.y = c.ground + 0.08; c.v.y *= -0.3; c.v.x *= 0.6; c.v.z *= 0.6; c.w.multiplyScalar(0.5); }
      tmp.e.setFromAxisAngle(tmp.s.copy(c.w).normalize(), c.w.length() * dt);
      c.q.multiply(tmp.e);
      const fade = t < 1.3 ? 1 : Math.max(0, 1 - (t - 1.3) / 0.6);
      tmp.m.compose(c.p, c.q, tmp.s.setScalar(c.s * fade));
      cm.setMatrixAt(n++, tmp.m);
    }
    cm.count = n;
    cm.instanceMatrix.needsUpdate = true;
    if (n) cm.computeBoundingSphere();
  });

  return <primitive object={setup.g} />;
}
