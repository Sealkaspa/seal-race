/**
 * <EdgeKit path>: the track-edge kit along the road edges.
 *  - snow-bank-curb: the curbs on both road edges, both tracks (replaces the
 *    smooth berm wedges); the lumpy face toward the road.
 *  - ice-wall-segment (Glacier Run): the ice walls on every 'icewall' side,
 *    stacked in tiers to the wall height.
 *  - rock-cliff-segment (Glacier Run): the valley cliffs below every 'ledge'
 *    side, in tiers stepping down and out, face toward the valley.
 *
 * Segments are bent along the spline in the vertex shader (edgeMaterials.ts),
 * so curves and the hairpin have no gaps, and they overlap 10-20 %. Each
 * segment gets a seeded scale (0.9-1.2), a small skew and a sink into the
 * snow. Every kind is two draws: the full model near the camera (sun shadow)
 * and a ~1k-tri LOD (public/models/<name>-lod1.glb, built by
 * scripts/build-edge-lod.mjs) up to the far distance; the split and a
 * frustum cull run every 3 frames on the CPU (a few hundred instances).
 * High: full model within 110 m (walls, rock) / 60 m (curbs). Medium: 45 % of
 * that, and 75 % of the far distance. The LODs keep the UVs and draw with
 * the hero's material, so they carry the textures too.
 *
 * Main track only (the canyon's dive and shortcut branches keep their own
 * edges); no curbs within 10 m of a branch's ends.
 */
import { useEffect, useMemo, useState } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import {
  DynamicDrawUsage, Float32BufferAttribute, Frustum, Group, InstancedBufferAttribute, InstancedBufferGeometry, Matrix4, Mesh, Sphere, Vector3,
} from 'three';
import type { BufferGeometry, MeshStandardMaterial } from 'three';
import { frameAt, halfWidthAt, makeFrame } from '../trackPath';
import type { SideTerrain, TrackPath } from '../trackPath';
import { surfaceQuality } from '../look/surfaces';
import { EDGE_FRAMES, EDGE_S, edgeLook, frameTexture } from './edgeMaterials';
import type { EdgeKind, EdgeLook } from './edgeMaterials';
import { assetUrl, gltfLoader } from '../assets';
import { freezeStatic } from '../props/freezeStatic';

/** Ice Canyon walls from the wall segment (CanyonEnv then builds its walls unfluted, as backing). */
export const CANYON_KIT = true;
/** Canyon segment length (m) before the random scale, and depth (m). Runs overlap 10-20 %, which hides the model's 1.4 % end gap. */
const CANYON_SEG_LEN = 16;
const CANYON_WALL_DEPTH = 2.6;
/** Canyon sections without kit walls: the icicle chamber is PROPS' ice tube. */
const CANYON_WALL_SKIP = ['obstacles'];

/** Berm band outward from the road edge (Track.tsx BERM_OUT). */
const BERM_OUT = 1.9;

// ------------------------------------------------------------------ models

/** Model sizes in their own units (x length, y height, z depth), origin at the ground centre. */
export const EDGE_MODELS: Record<EdgeKind, { file: string; size: [number, number, number] }> = {
  ice: { file: 'ice-wall-segment', size: [1, 0.34, 0.236] },
  rock: { file: 'rock-cliff-segment', size: [1, 0.589, 0.454] },
  snow: { file: 'snow-bank-curb', size: [1, 0.108, 0.295] },
  canyon: { file: 'canyon-ice-wall-segment', size: [1, 0.688, 0.246] },
};

/**
 * Which model face is the front: +1 = the face at -z (the lumpy curb side,
 * the ice wall's cracked face), -1 = +z. Rock cliffs face the valley.
 */
export const EDGE_FRONT: Record<EdgeKind, number> = { ice: 1, rock: -1, snow: 1, canyon: -1 };

interface Loaded { geometry: BufferGeometry; material: MeshStandardMaterial }
const loads = new Map<string, Promise<Loaded>>();

function loadPart(name: string): Promise<Loaded> {
  let p = loads.get(name);
  if (!p) {
    const loader = gltfLoader();
    p = loader.loadAsync(assetUrl(`models/${name}.glb`)).then((gltf) => {
      gltf.scene.updateMatrixWorld(true);
      let out: Loaded | null = null;
      gltf.scene.traverse((o) => {
        if (out || !(o instanceof Mesh)) return;
        // float copy, then bake the node transform (int16 positions would wrap)
        const src = o.geometry as BufferGeometry;
        const g = src.clone();
        for (const k of Object.keys(g.attributes)) {
          const a = g.getAttribute(k);
          const arr = new Float32Array(a.count * a.itemSize);
          for (let i = 0; i < a.count; i++) for (let c = 0; c < a.itemSize; c++) arr[i * a.itemSize + c] = a.getComponent(i, c);
          g.setAttribute(k, new Float32BufferAttribute(arr, a.itemSize));
        }
        g.applyMatrix4(o.matrixWorld);
        out = { geometry: g, material: o.material as MeshStandardMaterial };
      });
      if (!out) throw new Error(`${name}.glb has no mesh`);
      return out;
    });
    loads.set(name, p);
  }
  return p;
}

// ------------------------------------------------------------------ layout

/** One segment: bent along the track from s - len/2 to s + len/2. */
export interface EdgeSeg {
  s: number;
  /** Length along the track (m). */
  len: number;
  /** Outward distance of the model's centre from the road edge (m). */
  d: number;
  /** Height of the model's base above the road surface (m). */
  h: number;
  /** Height and depth scales (model units to metres). */
  sy: number;
  sz: number;
  /** -1 left, 1 right. */
  side: number;
  /** Lateral skew (m per model length). */
  skew: number;
}

export interface EdgeLayout { ice: EdgeSeg[]; rock: EdgeSeg[]; snow: EdgeSeg[]; canyon: EdgeSeg[] }

function rng(seed: number): () => number {
  let a = (seed * 2654435761) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Terrain of one side at s (the same rule as Track.tsx sideTerrainAt). */
function terrainAt(path: TrackPath, s: number, sgn: number): SideTerrain | undefined {
  const sp = path.spans.find((x) => s < x.to) ?? path.spans[path.spans.length - 1]!;
  const t = path.data.terrain[s < 0 ? path.spans[0]!.kind : sp.kind];
  if (!t) return undefined;
  if (t.left || t.right) return sgn < 0 ? t.left : t.right;
  const turn = Math.sign(sp.turnDeg) || 1;
  return sgn === turn ? t.inside : t.outside;
}

export interface EdgeKitOpts {
  seed?: number;
  /** Curb length before the random scale (m). */
  curbLen?: number;
  /** Ice wall: total height (m), tiers, segment length (m), depth (m). */
  wallH?: number;
  wallTiers?: number;
  wallLen?: number;
  wallDepth?: number;
  /** Rock cliff: tiers below the ledge, tier height (m), segment length (m). */
  rockTiers?: number;
  rockH?: number;
  rockLen?: number;
  /** Section kinds with no walls or cliffs (curbs everywhere). */
  skipKinds?: string[];
  /** Section kinds whose 'ledge' sides get rock cliffs (default: the hairpin only; the main downhill shows open snow over the ledges). */
  rockKinds?: string[];
}

/** Place a run of segments over [a, b] with 10-20 % overlap. */
function run(a: number, b: number, len0: number, r: () => number, make: (s: number, len: number, k: number) => EdgeSeg | null, out: EdgeSeg[]): void {
  let s = a;
  while (s < b) {
    const k = 0.9 + r() * 0.3;
    const len = len0 * k;
    const seg = make(s + len / 2, len, k);
    if (seg) out.push(seg);
    s += len * (0.8 + r() * 0.1);
  }
}

/** Spans [from, to) of main-track s where `pred` holds for a side, sampled every 2 m. */
function sideSpans(path: TrackPath, sgn: number, pred: (t: SideTerrain | undefined, s: number) => boolean, from: number, to: number): [number, number][] {
  const out: [number, number][] = [];
  let start: number | null = null;
  for (let s = from; s <= to; s += 2) {
    const ok = pred(terrainAt(path, s, sgn), s);
    if (ok && start === null) start = s;
    if (!ok && start !== null) { out.push([start, s]); start = null; }
  }
  if (start !== null) out.push([start, to]);
  return out;
}

export function edgeKitLayout(path: TrackPath, o: EdgeKitOpts = {}): EdgeLayout {
  const glacier = path.data.style !== 'canyon';
  const r = rng(o.seed ?? 7);
  const out: EdgeLayout = { ice: [], rock: [], snow: [], canyon: [] };
  const from = path.s0 + 1, to = path.end - 1;
  const skip = new Set(o.skipKinds ?? ['tunnel']);
  const kindAt = (s: number) => (path.spans.find((sp) => s < sp.to) ?? path.spans[path.spans.length - 1]!).kind;
  // no curbs where a branch leaves or joins the main road
  const ends = path.branches.flatMap((b) => [b.fromS, b.toS]);
  const nearBranch = (s: number) => ends.some((e) => Math.abs(s - e) < 10);

  // ---- curbs: both edges, the whole road ----
  const M = EDGE_MODELS.snow.size;
  for (const side of [-1, 1]) {
    for (const [a, b] of sideSpans(path, side, (_t, s) => !nearBranch(s), from, to)) {
      run(a, b, o.curbLen ?? 5.5, r, (s, len, k) => {
        const t = terrainAt(path, s, side);
        // the zigzag spiral's inner (pit) edge keeps a LOW curb, so the pit and the lower levels read from the road
        const bh = Math.max(t?.type === 'pit' ? 0.3 : 0.5, t?.berm ?? 0.8);
        const sz = (BERM_OUT * 1.1 / M[2]) * (0.95 + 0.1 * k);
        // graphics pass: a slow swell in the bank's height along the road (two incommensurate waves) on top of the
        // per-piece scale, and a wider skew, so the curb pieces never read as one repeated block
        const swell = 0.82 + 0.22 * Math.sin(s * 0.043 + side * 1.7) * Math.sin(s * 0.0117 + 2.1) + 0.12 * Math.sin(s * 0.19 + side);
        const sy = (bh / M[1]) * (0.8 + 0.3 * r()) * swell;
        // the lumpy front just touches the road edge; sunk a little into the snow
        return { s, len, d: 0.08 + (M[2] * sz) / 2, h: -0.06 * bh, sy, sz, side, skew: (r() - 0.5) * 0.55 };
      }, out.snow);
    }
  }
  if (!glacier) {
    // ---- Ice Canyon walls: the canyon ice wall segment on every 'wall' / 'cavern' side, in tiers
    // to the wall height, front just behind the curb, its back buried in CanyonEnv's (unfluted) wall ----
    const W = EDGE_MODELS.canyon.size;
    const cSkip = new Set(o.skipKinds ?? CANYON_WALL_SKIP);
    // CanyonEnv's terrain, zone overrides included (a low zone under the zigzag spiral is NOT a wall there)
    const zones = ((path.data.canyon as { zones?: { from: number; to: number; side: number; terrain: SideTerrain }[] } | undefined)?.zones) ?? [];
    const terrainC = (s: number, side: number): SideTerrain | undefined => {
      const z = zones.find((zz) => zz.side === side && s >= zz.from && s < zz.to);
      return z ? z.terrain : terrainAt(path, s, side);
    };
    const isWall = (t: SideTerrain | undefined) => t?.type === 'wall' || t?.type === 'cavern';
    const keyOf = (t: SideTerrain | undefined) => (isWall(t) ? `${t!.type}|${t!.shoulder ?? 2}|${t!.height ?? ''}` : '');
    for (const side of [-1, 1]) {
      // runs of ONE wall terrain (same type, shoulder and height): a segment never spans a change of the wall
      // line, which is what stood out as a slab at the start and the canyon joints
      const runs: [number, number, SideTerrain][] = [];
      let start = from, key = keyOf(terrainC(from, side));
      for (let s = from + 2; s <= to + 2; s += 2) {
        const k = s > to ? '#end' : keyOf(terrainC(s, side));
        if (k !== key) {
          const t = terrainC(start, side);
          if (key && !cSkip.has(kindAt(start)) && t) runs.push([start, s, t]);
          start = s; key = k;
        }
      }
      for (const [a, b, t] of runs) {
        const height = t.height ?? (t.type === 'cavern' ? 24 : 32);
        const tiers = Math.max(1, Math.ceil(height / 15));
        const tierH = height / tiers;
        const e = BERM_OUT + (t.shoulder ?? 2);
        // ONE line for every tier of the run: same front, depth and height scale, no skew, so the tiers stack
        // flush and the crest reads as one wall; only the joints are staggered between tiers
        const front = Math.max(e - 1.2, BERM_OUT + 0.35);
        const sz = CANYON_WALL_DEPTH / W[2];
        const sy = (tierH * 1.08) / W[1];
        for (let k = 0; k < tiers; k++) {
          // every tier starts and ends with the run (the last segment is cut to fit), so nothing overhangs the
          // next stretch of wall; the random segment lengths keep the joints of the tiers from lining up
          run(a - 1, b + 1, CANYON_SEG_LEN * (1 - k * 0.12), r, (sc, len) => {
            const s0 = sc - len / 2, s1 = Math.min(sc + len / 2, b + 1);
            if (s1 - s0 < 3) return null;
            return { s: (s0 + s1) / 2, len: s1 - s0, d: front + CANYON_WALL_DEPTH / 2, h: -0.6 + k * tierH, sy, sz, side, skew: 0 };
          }, out.canyon);
        }
      }
    }
    return out;
  }

  // ---- ice walls: 'icewall' sides, stacked tiers ----
  const I = EDGE_MODELS.ice.size;
  // one tall segment (the main downhill: one continuous wall of columns); a 2nd tier only for walls over 26 m
  const tiers = Math.max(1, o.wallTiers ?? (o.wallH && o.wallH > 26 ? 2 : 1));
  const wallH = o.wallH ?? 20;
  const tierH = (wallH / tiers) * 1.08;
  const depth = o.wallDepth ?? 4.5;
  for (const side of [-1, 1]) {
    for (const [a, b] of sideSpans(path, side, (t, s) => t?.type === 'icewall' && !skip.has(kindAt(s)), from, to)) {
      for (let k = 0; k < tiers; k++) {
        // stagger the tiers so their ends never line up
        const off = k * (o.wallLen ?? 20) * 0.45;
        run(a - 4 - off, b + 4, o.wallLen ?? 20, r, (s, len, kk) => {
          const t = terrainAt(path, s, side);
          if (t?.type !== 'icewall') return null;
          const e = BERM_OUT + (t.shoulder ?? 2);
          const sz = (depth / I[2]) * (0.9 + 0.2 * r());
          const sy = (tierH / I[1]) * (0.94 + 0.12 * kk - 0.06);
          // upper tiers sit a little back, so the wall leans away like the art's
          const back = k * 0.5 + r() * 0.3;
          return { s, len, d: e + 0.3 + back + (I[2] * sz) / 2, h: -0.8 + k * tierH * 0.92, sy, sz, side, skew: (r() - 0.5) * 0.5 };
        }, out.ice);
      }
    }
  }

  // ---- rock cliffs: below every 'ledge' side, face to the valley ----
  const R = EDGE_MODELS.rock.size;
  const rt = Math.max(1, o.rockTiers ?? 3);
  const rockKinds = new Set(o.rockKinds ?? ['hairpin']);
  const rh = o.rockH ?? 9;
  for (const side of [-1, 1]) {
    for (const [a, b] of sideSpans(path, side, (t, s) => t?.type === 'ledge' && rockKinds.has(kindAt(s)) && !skip.has(kindAt(s)), from, to)) {
      for (let k = 0; k < rt; k++) {
        const off = k * (o.rockLen ?? 14) * 0.4;
        run(a - 3 - off, b + 3, o.rockLen ?? 14, r, (s, len) => {
          const t = terrainAt(path, s, side);
          if (t?.type !== 'ledge') return null;
          const e = BERM_OUT + (t.shoulder ?? 4);
          const sy = (rh / R[1]) * (0.85 + 0.3 * r());
          const sz = (rh * 0.7 / R[2]) * (0.9 + 0.2 * r());
          // the outer (valley) face stands just proud of the cliff and steps out lower down
          const faceD = e + 2.2 + k * 1.1 + r() * 0.6;
          return { s, len, d: faceD - (R[2] * sz) / 2, h: 0.35 - (k + 1) * rh * 0.9, sy, sz, side, skew: (r() - 0.5) * 0.8 };
        }, out.rock);
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ frames

/** Track frames + road half width every 0.5 m, as the bend shader reads them. */
function buildFrames(path: TrackPath): void {
  const ds = 0.5;
  const s0 = path.s0;
  const n = Math.max(2, Math.ceil((path.end - s0) / ds) + 1);
  const data = new Float32Array(n * 3 * 4);
  const f = makeFrame();
  for (let i = 0; i < n; i++) {
    const s = s0 + i * ds;
    frameAt(path, s, f);
    data.set([f.p.x, f.p.y, f.p.z, halfWidthAt(s)], i * 4);
    data.set([f.r.x, f.r.y, f.r.z, 0], (n + i) * 4);
    data.set([f.u.x, f.u.y, f.u.z, 0], (2 * n + i) * 4);
  }
  EDGE_FRAMES.value?.dispose();
  EDGE_FRAMES.value = frameTexture(data, n);
  EDGE_S.value.set(s0, ds, n);
}

// ------------------------------------------------------------------ draw

interface KindDraw {
  kind: EdgeKind;
  segs: EdgeSeg[];
  centres: Float32Array; // x, y, z, radius
  near: Mesh<InstancedBufferGeometry>;
  far: Mesh<InstancedBufferGeometry>;
  look: EdgeLook;
  nearM: number;
  farM: number;
}

function instGeo(src: BufferGeometry, max: number): InstancedBufferGeometry {
  const g = new InstancedBufferGeometry();
  g.index = src.index;
  for (const k of ['position', 'normal', 'uv']) {
    const a = src.getAttribute(k);
    if (a) g.setAttribute(k, a);
  }
  g.setAttribute('edgeA', new InstancedBufferAttribute(new Float32Array(Math.max(1, max) * 4), 4).setUsage(DynamicDrawUsage));
  g.setAttribute('edgeB', new InstancedBufferAttribute(new Float32Array(Math.max(1, max) * 4), 4).setUsage(DynamicDrawUsage));
  g.instanceCount = 0;
  return g;
}

function writeSeg(g: InstancedBufferGeometry, i: number, s: EdgeSeg): void {
  (g.getAttribute('edgeA') as InstancedBufferAttribute).setXYZW(i, s.s, s.len, s.d, s.h);
  (g.getAttribute('edgeB') as InstancedBufferAttribute).setXYZW(i, s.sy, s.sz, s.side, s.skew);
}

/**
 * Main-track range of segments to draw (s of the segment centre). Mutable, read every split, so the
 * track can hide stretches the player can no longer see, e.g. `EDGE_VISIBLE.from = 172` once past 258.
 */
export const EDGE_VISIBLE = { from: -Infinity, to: Infinity };

/** Distances (m) on High: full model within near, LOD up to far (mutable, read every split). */
export const EDGE_DIST: Record<EdgeKind, [number, number]> = { snow: [60, 240], ice: [110, 450], rock: [110, 420], canyon: [90, 420] };

const lookCache = new Map<EdgeKind, EdgeLook>();
/** Each kind's loaded pair: a later mount (the race after the lobby's copy) builds on its first render. */
const loadedSets = new Map<EdgeKind, { hero: Loaded; lod: Loaded }>();
function loadedModels(kinds: EdgeKind[]): Record<string, { hero: Loaded; lod: Loaded }> | null {
  return kinds.every((k) => loadedSets.has(k)) ? Object.fromEntries(kinds.map((k) => [k, loadedSets.get(k)!])) : null;
}

export interface EdgeKitProps extends EdgeKitOpts {
  path: TrackPath;
}

export function EdgeKit({ path, ...opts }: EdgeKitProps) {
  const camera = useThree((s) => s.camera);
  const glacier = path.data.style !== 'canyon';
  const kinds: EdgeKind[] = glacier ? ['snow', 'ice', 'rock'] : CANYON_KIT ? ['snow', 'canyon'] : ['snow'];
  // already loaded (the lobby's copy of the race loaded them): built on the first render, so the race's warm-up
  // compiles the kit's materials with everything else instead of at the first frames after GO
  const [models, setModels] = useState<Record<string, { hero: Loaded; lod: Loaded }> | null>(() => loadedModels(kinds));
  useEffect(() => {
    if (models) return;
    let live = true;
    Promise.all(kinds.map(async (k) => {
      const f = EDGE_MODELS[k].file;
      const [hero, lod] = await Promise.all([loadPart(f), loadPart(`${f}-lod1`).catch(() => loadPart(f))]);
      loadedSets.set(k, { hero, lod });
      return [k, { hero, lod }] as const;
    })).then((list) => { if (live) setModels(Object.fromEntries(list)); }).catch((e) => console.warn('edge kit: models failed to load', e));
    return () => { live = false; };
  }, [glacier]); // eslint-disable-line react-hooks/exhaustive-deps

  const setup = useMemo(() => {
    if (!models) return null;
    buildFrames(path);
    const layout = edgeKitLayout(path, opts);
    const g = new Group();
    g.name = 'edge-kit';
    const f = makeFrame();
    const draws: KindDraw[] = [];
    for (const k of kinds) {
      const m = models[k]!;
      let look = lookCache.get(k);
      if (!look) { look = edgeLook(k, m.hero.material, EDGE_FRONT[k]); lookCache.set(k, look); }
      const segs = layout[k];
      const centres = new Float32Array(segs.length * 4);
      const size = EDGE_MODELS[k].size;
      segs.forEach((sg, i) => {
        frameAt(path, sg.s, f);
        const lat = sg.side * (halfWidthAt(sg.s) + sg.d);
        const hy = sg.h + (size[1] * sg.sy) / 2;
        centres[i * 4] = f.p.x + f.r.x * lat + f.u.x * hy;
        centres[i * 4 + 1] = f.p.y + f.r.y * lat + f.u.y * hy;
        centres[i * 4 + 2] = f.p.z + f.r.z * lat + f.u.z * hy;
        centres[i * 4 + 3] = Math.hypot(sg.len / 2, (size[1] * sg.sy) / 2, (size[2] * sg.sz) / 2);
      });
      const mk = (geo: BufferGeometry, shadow: boolean, name: string) => {
        const mesh = new Mesh(instGeo(geo, segs.length), look!.material);
        mesh.customDepthMaterial = look!.depth;
        mesh.frustumCulled = false;
        mesh.castShadow = shadow;
        mesh.receiveShadow = true;
        mesh.name = name;
        g.add(mesh);
        return mesh;
      };
      draws.push({ kind: k, segs, centres, look, near: mk(m.hero.geometry, true, `edge-${k}`), far: mk(m.lod.geometry, false, `edge-${k}-lod`), nearM: 0, farM: 0 });
    }
    freezeStatic(g);
    return { g, draws, tick: 0, frustum: new Frustum(), pv: new Matrix4(), sphere: new Sphere(), cam: new Vector3() };
  }, [models, path]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    if (!setup) return;
    for (const d of setup.draws) { d.near.geometry.dispose(); d.far.geometry.dispose(); }
  }, [setup]);

  useFrame(() => {
    if (!setup || setup.tick++ % 3 !== 0) return;
    const medium = surfaceQuality() !== 'high';
    setup.pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    setup.frustum.setFromProjectionMatrix(setup.pv);
    const cam = camera.getWorldPosition(setup.cam);
    for (const d of setup.draws) {
      const nearM = EDGE_DIST[d.kind][0] * (medium ? 0.45 : 1), farM = EDGE_DIST[d.kind][1] * (medium ? 0.75 : 1);
      let n = 0, fN = 0;
      const c = d.centres;
      for (let i = 0; i < d.segs.length; i++) {
        const sc = d.segs[i]!.s;
        if (sc < EDGE_VISIBLE.from || sc > EDGE_VISIBLE.to) continue;
        const rad = c[i * 4 + 3]!;
        const dist = Math.hypot(c[i * 4]! - cam.x, c[i * 4 + 1]! - cam.y, c[i * 4 + 2]! - cam.z) - rad;
        if (dist > farM) continue;
        setup.sphere.center.set(c[i * 4]!, c[i * 4 + 1]!, c[i * 4 + 2]!);
        setup.sphere.radius = rad;
        if (!setup.frustum.intersectsSphere(setup.sphere)) continue;
        if (dist < nearM) writeSeg(d.near.geometry, n++, d.segs[i]!);
        else writeSeg(d.far.geometry, fN++, d.segs[i]!);
      }
      for (const [mesh, count] of [[d.near, n], [d.far, fN]] as const) {
        mesh.geometry.instanceCount = count;
        mesh.visible = count > 0;
        (mesh.geometry.getAttribute('edgeA') as InstancedBufferAttribute).needsUpdate = true;
        (mesh.geometry.getAttribute('edgeB') as InstancedBufferAttribute).needsUpdate = true;
      }
    }
  });

  return setup ? <primitive object={setup.g} /> : null;
}
