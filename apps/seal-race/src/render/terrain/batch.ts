/**
 * One streamed terrain batch [a, b) of a track, as plain typed arrays (pure:
 * no DOM, no React). The chunk worker (terrain/worker.ts) runs this off the
 * main thread and posts the arrays back as transferables; the main thread
 * only wraps them in BufferGeometry (`batchGeometry`). The mount-time prime
 * and the no-worker fallback call the same function on the main thread, so
 * the geometry is the same either way, bit for bit.
 *
 * Draw calls: a batch is one mesh per material, so
 *  - Ice Canyon: the snow strip (road + berms + shoulders) and BOTH sides'
 *    fluted canyon walls merged into one geometry (they share the wall
 *    material): 2 draws per batch (was 3 per 30 m chunk);
 *  - Glacier Run: the swept road with its side terrain: 1 draw per batch.
 */
import { BufferAttribute, BufferGeometry, Sphere, Vector3 } from 'three';
import type { TrackPath } from '../trackPath';
import { extrude } from '../trackGeometry';
import type { ProfileFn } from '../trackGeometry';
import { fluteWall } from '../walls/flute';
import { buntingSpanGeometry } from '../props/buntingGeometry';
import type { FluteOptions } from '../walls/flute';
import { stripProfile, terrainProfile } from './canyon';
import { roadProfile } from './glacier';

export type TerrainStyle = 'glacier' | 'canyon';

/**
 * Draw order along the track, so a batch can be drawn only in part (`setDrawRange`): the streamer keeps
 * the old 30 m chunks' draw window exactly, though a batch is 90 m long.
 *  - 'span' rows (swept strips): row i covers s[i] .. s[i + 1] and draws start[i] .. start[i + 1];
 *  - 'point' rows (bunting spans): item i sits at s[i] and draws start[i] .. start[i + 1].
 * start counts indices (vertices for an unindexed geometry).
 */
export interface Rows { kind: 'span' | 'point'; s: Float32Array; start: Uint32Array }

/** One geometry as transferable arrays (attribute name -> array, item size). */
export interface GeoArrays {
  attrs: { name: string; array: Float32Array; itemSize: number }[];
  index: Uint16Array | Uint32Array | null;
  /** Bounding sphere: centre x, y, z and radius. */
  sphere: [number, number, number, number];
  rows?: Rows;
}

export interface TerrainBatch {
  a: number;
  b: number;
  /** The snow road (Glacier: with its side terrain). */
  road: GeoArrays;
  /** Ice Canyon: both sides' fluted walls in one geometry. */
  walls?: GeoArrays;
}

/** Bunting spans of one prop chunk: pole-top pairs and their seeds. */
export interface BuntingJob {
  style: 'bunting';
  a: number;
  b: number;
  /** s: the span's distance (its first pole); kept in s order. */
  spans: { s: number; p0: [number, number, number]; p1: [number, number, number]; seed: number }[];
}

/** One prop chunk's bunting: all ropes in one geometry, all flags in another (one draw per material). */
export interface BuntingBatch { a: number; b: number; rope: GeoArrays | null; flags: GeoArrays | null }

export interface BatchJob {
  style: TerrainStyle;
  a: number;
  b: number;
  /** Ice Canyon wall fluting (depends on the main thread's EdgeKit switch). */
  flute?: FluteOptions;
}

interface Profiles { strip: ProfileFn; left: ProfileFn; right: ProfileFn; road: ProfileFn }
const profiles = new WeakMap<TrackPath, Profiles>();
function profilesOf(path: TrackPath): Profiles {
  let p = profiles.get(path);
  if (!p) {
    p = { strip: stripProfile(path), left: terrainProfile(path, -1), right: terrainProfile(path, 1), road: roadProfile(path) };
    profiles.set(path, p);
  }
  return p;
}

function arraysOf(g: BufferGeometry): GeoArrays {
  const attrs = Object.entries(g.attributes).map(([name, a]) => ({ name, array: a.array as Float32Array, itemSize: a.itemSize }));
  if (!g.boundingSphere) g.computeBoundingSphere();
  const bs = g.boundingSphere!;
  return { attrs, index: (g.index?.array as Uint16Array | Uint32Array | undefined) ?? null, sphere: [bs.center.x, bs.center.y, bs.center.z, bs.radius] };
}

/** Rows of a swept grid (extrude / fluteWall: row-major quads, uv.y × 4 = s). */
function gridRows(g: BufferGeometry): { cols: number; rows: number; s: Float32Array } {
  const cols = g.index!.getX(2);
  const rows = Math.floor(g.getAttribute('position').count / cols);
  const uv = g.getAttribute('uv');
  const s = new Float32Array(rows);
  for (let r = 0; r < rows; r++) s[r] = uv.getY(r * cols) * 4;
  return { cols, rows, s };
}

function withRows(g: BufferGeometry): GeoArrays {
  const out = arraysOf(g);
  const { cols, rows, s } = gridRows(g);
  const start = new Uint32Array(rows);
  for (let r = 0; r < rows; r++) start[r] = r * (cols - 1) * 6;
  out.rows = { kind: 'span', s, start };
  return out;
}

/**
 * Two swept grids with the same rows (both sides' walls) in one geometry, quads interleaved row by row
 * (left row i, then right row i), so one draw range cuts both sides at the same s.
 */
function mergeRows(l: BufferGeometry, r: BufferGeometry): GeoArrays {
  const gl = gridRows(l), gr = gridRows(r);
  if (gl.rows !== gr.rows) return mergeArrays([l, r]);
  const out = mergeArrays([l, r]);
  const li = l.index!.array, ri = r.index!.array;
  const base = l.getAttribute('position').count;
  const ql = (gl.cols - 1) * 6, qr = (gr.cols - 1) * 6;
  const index = out.index!;
  const start = new Uint32Array(gl.rows);
  let o = 0;
  for (let row = 0; row < gl.rows - 1; row++) {
    start[row] = o;
    for (let k = 0; k < ql; k++) index[o++] = li[row * ql + k]!;
    for (let k = 0; k < qr; k++) index[o++] = ri[row * qr + k]! + base;
  }
  start[gl.rows - 1] = o;
  out.rows = { kind: 'span', s: gl.s, start };
  return out;
}

/** Concatenate geometries with the same attribute set into one (indices offset), like three's mergeGeometries. */
function mergeArrays(list: BufferGeometry[]): GeoArrays {
  const first = list[0]!;
  const names = Object.keys(first.attributes);
  const indexed = !!first.index;
  let verts = 0, idx = 0;
  for (const g of list) { verts += g.getAttribute('position').count; idx += g.index?.count ?? 0; }
  const attrs = names.map((name) => {
    const itemSize = first.getAttribute(name).itemSize;
    const array = new Float32Array(verts * itemSize);
    let o = 0;
    for (const g of list) { const src = g.getAttribute(name).array as Float32Array; array.set(src, o); o += src.length; }
    return { name, array, itemSize };
  });
  let index: Uint16Array | Uint32Array | null = null;
  if (indexed) {
    index = verts > 65535 ? new Uint32Array(idx) : new Uint16Array(idx);
    let o = 0, base = 0;
    for (const g of list) {
      const src = g.index!.array;
      for (let i = 0; i < src.length; i++) index[o + i] = src[i]! + base;
      o += src.length;
      base += g.getAttribute('position').count;
    }
  }
  // bounding sphere of the union of the parts' spheres
  const box = { min: new Vector3(Infinity, Infinity, Infinity), max: new Vector3(-Infinity, -Infinity, -Infinity) };
  for (const g of list) {
    if (!g.boundingBox) g.computeBoundingBox();
    box.min.min(g.boundingBox!.min); box.max.max(g.boundingBox!.max);
  }
  const c = box.min.clone().add(box.max).multiplyScalar(0.5);
  let r = 0;
  const p = new Vector3();
  for (const g of list) {
    const pos = g.getAttribute('position');
    for (let i = 0; i < pos.count; i++) r = Math.max(r, p.fromBufferAttribute(pos, i).distanceToSquared(c));
  }
  return { attrs, index, sphere: [c.x, c.y, c.z, Math.sqrt(r)] };
}

/** Build one terrain batch (worker or main thread). */
export function buildTerrainBatch(path: TrackPath, job: BatchJob): TerrainBatch {
  const { a, b } = job;
  const pr = profilesOf(path);
  if (job.style === 'glacier') return { a, b, road: withRows(extrude(path, a, b, pr.road, 1)) };
  const road = withRows(extrude(path, a, b, pr.strip, 1));
  const flute = job.flute ?? {};
  const l = fluteWall(extrude(path, a, b, pr.left, 1), { ...flute, seed: 1 });
  const r = fluteWall(extrude(path, a, b, pr.right, 1), { ...flute, seed: 2 });
  return { a, b, road, walls: mergeRows(l, r) };
}

/** Build one prop chunk's bunting (worker or main thread). */
export function buildBuntingBatch(job: BuntingJob): BuntingBatch {
  const ropes: BufferGeometry[] = [], flags: BufferGeometry[] = [];
  for (const sp of job.spans) {
    const g = buntingSpanGeometry(new Vector3(...sp.p0), new Vector3(...sp.p1), { seed: sp.seed });
    ropes.push(g.rope); flags.push(g.flags);
  }
  // one point row per span (in s order), so the streamer draws exactly the spans of the old 30 m window
  const pointRows = (list: BufferGeometry[]): Rows => {
    const start = new Uint32Array(list.length + 1);
    list.forEach((g, i) => { start[i + 1] = start[i]! + (g.index ? g.index.count : g.getAttribute('position').count); });
    return { kind: 'point', s: Float32Array.from(job.spans.map((sp) => sp.s)), start };
  };
  const pack = (list: BufferGeometry[]) => { if (!list.length) return null; const g = mergeArrays(list); g.rows = pointRows(list); return g; };
  return { a: job.a, b: job.b, rope: pack(ropes), flags: pack(flags) };
}

/** Every transferable buffer of a batch (postMessage transfer list). */
export function batchBuffers(t: TerrainBatch | BuntingBatch): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  const parts = 'road' in t ? [t.road, t.walls] : [t.rope, t.flags];
  for (const g of parts) {
    if (!g) continue;
    for (const at of g.attrs) out.push(at.array.buffer as ArrayBuffer);
    if (g.index) out.push(g.index.buffer as ArrayBuffer);
    if (g.rows && !out.includes(g.rows.s.buffer as ArrayBuffer)) out.push(g.rows.s.buffer as ArrayBuffer, g.rows.start.buffer as ArrayBuffer);
  }
  return out;
}

/** Wrap batch arrays in a BufferGeometry (main thread; no copies, no bounds pass). */
export function batchGeometry(g: GeoArrays): BufferGeometry {
  const geo = new BufferGeometry();
  for (const at of g.attrs) geo.setAttribute(at.name, new BufferAttribute(at.array, at.itemSize));
  if (g.index) geo.setIndex(new BufferAttribute(g.index, 1));
  geo.boundingSphere = new Sphere(new Vector3(g.sphere[0], g.sphere[1], g.sphere[2]), g.sphere[3]);
  if (g.rows) geo.userData.rows = g.rows;
  return geo;
}
