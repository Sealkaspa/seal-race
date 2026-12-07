/**
 * Chunked track rendering (90 s tracks, ~1.7 km): the course is cut into
 * fixed chunks along the spline and each chunk's objects (road, terrain,
 * rule props) are built only when the player comes near:
 *  - built ahead up to `prebuild` metres, a few chunks per frame within a
 *    time budget (more during the countdown), so the race never stutters;
 *  - drawn from `behind` metres back to `ahead` metres forward;
 *  - disposed (geometry freed) once `dispose` metres behind (a race only moves
 *    forward, so it is not built again).
 * The window follows the main-track distance (a seal on a branch counts at its
 * main-track equivalent). Materials are shared and created at mount, so a new
 * chunk never compiles a program (PERF-CLIENT's warm-up sees one hidden
 * stand-in per material; see `standIns`).
 */
import { Group, InstancedMesh, Material as MaterialBase, Mesh } from 'three';
import { profile } from './look/quality';
import type { Texture } from 'three';
import { isLibraryGeometry } from './models/ModelLibrary';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { BufferGeometry, Material, Object3D } from 'three';

export interface ChunkOpts {
  /** Stats name (`window.__sealChunks()`). */
  name?: string;
  from: number;
  to: number;
  size: number;
  /** Build one chunk's objects for [a, b) on the main thread (mount-time prime, and the fallback). */
  build: (a: number, b: number) => Object3D[];
  /**
   * Off-main-thread build: resolves with the chunk's data (a worker's typed arrays);
   * `make` turns it into objects on a later frame (cheap: no geometry work). A rejection builds that
   * chunk with `build` instead.
   */
  request?: (a: number, b: number) => Promise<unknown>;
  make?: (data: unknown, a: number, b: number) => Object3D[];
  /** Requests in flight at once (default 2). */
  maxPending?: number;
  /**
   * Draw-window step (m, from `from`): a chunk whose geometry carries draw-order rows
   * (`geometry.userData.rows`, terrain/batch.ts) is drawn only over the window rounded out to this step,
   * so long batches show exactly what chunks of this length showed (VIEW_STEP_M).
   */
  viewStep?: number;
  /** Metres ahead kept built (hidden beyond `ahead`). */
  prebuild: number;
  /** Metres ahead drawn. */
  ahead: number;
  /** Metres behind drawn. */
  behind: number;
  /** Metres behind after which a chunk is disposed. */
  dispose: number;
}

interface Chunk { a: number; b: number; objs: Object3D[] | null; gone: boolean; pending?: boolean; syncOnly?: boolean }

/**
 * Draw-distance multiplier on every streamer's `ahead` (never past `prebuild`): the quality profile's
 * chunkAhead (Low draws a shorter window; the fog hides the edge). Read every frame.
 */
export const chunkView = { aheadScale: 1 };

/** The draw window's step (m): the length of the old chunks, kept for the long batches (no visual change). */
export const VIEW_STEP_M = 30;

/** The draw window [lo, hi) around s, rounded out to `step` from `from` (what chunks of that length showed). */
export function viewWindow(s: number, from: number, behind: number, ahead: number, step: number): [number, number] {
  return [from + Math.floor((s - behind - from) / step) * step, from + Math.ceil((s + ahead - from) / step) * step];
}

interface RowsLike { kind: 'span' | 'point'; s: Float32Array; start: Uint32Array }

/** Draw only the rows of a batch inside [lo, hi) (setDrawRange); hides it when none are. */
function clipRows(o: Object3D, lo: number, hi: number): void {
  const g = (o as Mesh).geometry as BufferGeometry | undefined;
  const rows = g?.userData.rows as RowsLike | undefined;
  if (!g || !rows) return;
  const eps = 1e-2;
  const n = rows.s.length;
  let i0 = 0, i1 = 0;
  if (rows.kind === 'span') {
    // row i covers s[i] .. s[i+1]: the first boundary at or past lo, the last at or before hi
    while (i0 < n - 1 && rows.s[i0]! < lo - eps) i0++;
    i1 = n - 1;
    while (i1 > i0 && rows.s[i1]! > hi + eps) i1--;
  } else {
    while (i0 < n && rows.s[i0]! < lo - eps) i0++;
    i1 = i0;
    while (i1 < n && rows.s[i1]! < hi - eps) i1++;
  }
  const start = rows.start[i0]!, count = rows.start[i1]! - start;
  if (g.drawRange.start !== start || g.drawRange.count !== count) g.setDrawRange(start, count);
  if (count <= 0) o.visible = false;
}

/** Streamers alive in the scene (debug: `window.__sealChunks()` lists their build stats). */
const LIVE = new Set<ChunkStreamer>();
if (typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).__sealChunks = () => [...LIVE].map((c) => c.stats());
  // debug: build one chunk on the main thread and in the worker and compare them value by value
  (window as unknown as Record<string, unknown>).__sealChunkVerify = (name: string, a: number, b: number) =>
    [...LIVE].find((c) => c.stats().name === name)?.verify(a, b) ?? Promise.resolve('no such streamer');
}

export class ChunkStreamer {
  readonly group = new Group();
  private readonly chunks: Chunk[] = [];
  private readonly o: ChunkOpts;
  /** Build time spent, ms (stats). */
  buildMs = 0;
  built = 0;
  /** Longest single build, ms (stats). */
  maxMs = 0;
  /** Requests answered (worker builds) and the longest main-thread attach of one, ms (stats). */
  requested = 0;
  attachMaxMs = 0;
  private pending = 0;
  private readonly ready: { c: Chunk; data: unknown }[] = [];
  private dead = false;

  constructor(o: ChunkOpts) {
    this.o = o;
    this.group.name = 'track-chunks';
    LIVE.add(this);
    for (let a = o.from; a < o.to; a += o.size) this.chunks.push({ a, b: Math.min(a + o.size, o.to), objs: null, gone: false });
  }

  /** Build everything a player at `s` needs right away (mount: the start's window), synchronously. */
  prime(s: number): void {
    for (const c of this.chunks) if (!c.objs && !c.gone && c.b > s - this.o.behind && c.a < s + this.o.prebuild) this.buildChunk(c);
    this.show(s);
  }

  /**
   * Per frame: build what the window needs, nearest first, within `budgetMs`;
   * show/hide; dispose what is far behind.
   */
  update(s: number, budgetMs: number): void {
    const t0 = performance.now();
    // worker results first: wrap them (no geometry work) and add them
    while (this.ready.length) {
      const { c, data } = this.ready.shift()!;
      if (c.objs || c.b < s - this.o.dispose) continue; // built meanwhile, or already left behind
      const ta = performance.now();
      c.objs = this.o.make!(data, c.a, c.b);
      for (const o of c.objs) this.group.add(o);
      this.attachMaxMs = Math.max(this.attachMaxMs, performance.now() - ta);
    }
    const maxPending = this.o.maxPending ?? 2;
    let syncBuilt = false;
    for (const c of this.chunks) {
      if (c.gone || c.objs || c.pending) continue;
      if (c.b <= s - this.o.behind || c.a >= s + this.o.prebuild) continue;
      if (this.o.request && this.o.make && !c.syncOnly) {
        if (this.pending >= maxPending) continue;
        this.requestChunk(c);
        continue;
      }
      // main thread: one chunk per frame at most once over the budget
      if (syncBuilt && performance.now() - t0 > budgetMs) break;
      this.buildChunk(c);
      syncBuilt = true;
    }
    for (const c of this.chunks) {
      if (c.objs && !c.gone && c.b < s - this.o.dispose) this.disposeChunk(c);
    }
    this.show(s);
  }

  /** Chunks currently holding objects. */
  liveCount(): number {
    return this.chunks.reduce((n, c) => n + (c.objs ? 1 : 0), 0);
  }

  private show(s: number): void {
    const ahead = Math.min(this.o.prebuild, this.o.ahead * chunkView.aheadScale);
    const step = this.o.viewStep;
    const [lo, hi] = step ? viewWindow(s, this.o.from, this.o.behind, ahead, step) : [-Infinity, Infinity];
    for (const c of this.chunks) {
      if (!c.objs) continue;
      const vis = c.b > s - this.o.behind && c.a < s + ahead;
      for (const o of c.objs) {
        o.visible = vis;
        if (vis && step) clipRows(o, lo, hi);
      }
    }
  }

  private requestChunk(c: Chunk): void {
    c.pending = true;
    this.pending++;
    this.o.request!(c.a, c.b).then(
      (data) => { if (!this.dead) this.ready.push({ c, data }); this.requested++; },
      () => { c.syncOnly = true; },
    ).finally(() => { c.pending = false; this.pending--; });
  }

  private buildChunk(c: Chunk): void {
    const t0 = performance.now();
    c.objs = this.o.build(c.a, c.b);
    for (const o of c.objs) this.group.add(o);
    const ms = performance.now() - t0;
    this.buildMs += ms;
    this.maxMs = Math.max(this.maxMs, ms);
    this.built++;
  }

  private disposeChunk(c: Chunk): void {
    for (const o of c.objs ?? []) {
      this.group.remove(o);
      o.traverse((x) => {
        const g = (x as Mesh).geometry as BufferGeometry | undefined;
        // shared model geometry (instanced props) is not ours to free; chunk-built geometry is
        if (g && x.userData.ownGeometry) g.dispose();
        if ((x as InstancedMesh).isInstancedMesh) (x as InstancedMesh).dispose();
      });
    }
    c.objs = null;
    // rebuilt only if the camera comes back (debug views); a race only moves forward
    c.gone = false;
  }

  /** Free everything (unmount). */
  disposeAll(): void {
    for (const c of this.chunks) if (c.objs) this.disposeChunk(c);
    this.ready.length = 0;
    this.dead = true;
    LIVE.delete(this);
  }

  /** Debug: the main-thread build and the worker build of [a, b) must be the same, value for value. */
  async verify(a: number, b: number): Promise<string> {
    if (!this.o.request || !this.o.make) return 'no worker path';
    const geos = (objs: Object3D[]) => {
      const out: BufferGeometry[] = [];
      for (const o of objs) o.traverse((x) => { const g = (x as Mesh).geometry as BufferGeometry | undefined; if (g && x.userData.ownGeometry) out.push(g); });
      return out;
    };
    const A = geos(this.o.build(a, b));
    const B = geos(this.o.make(await this.o.request(a, b), a, b));
    let res = A.length === B.length ? 'same' : `mesh count ${A.length} vs ${B.length}`;
    let values = 0;
    for (let i = 0; i < A.length && res === 'same'; i++) {
      const ga = A[i]!, gb = B[i]!;
      const names = Object.keys(ga.attributes);
      if (names.sort().join() !== Object.keys(gb.attributes).sort().join()) { res = `attributes differ in mesh ${i}`; break; }
      const pairs: [ArrayLike<number>, ArrayLike<number>, string][] = names.map((n) => [ga.getAttribute(n).array, gb.getAttribute(n).array, n]);
      if (ga.index || gb.index) pairs.push([ga.index?.array ?? [], gb.index?.array ?? [], 'index']);
      for (const [x, y, n] of pairs) {
        if (x.length !== y.length) { res = `${n} length ${x.length} vs ${y.length} (mesh ${i})`; break; }
        for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) { res = `${n}[${k}] ${x[k]} vs ${y[k]} (mesh ${i})`; break; }
        values += x.length;
        if (res !== 'same') break;
      }
    }
    for (const g of [...A, ...B]) g.dispose();
    return res === 'same' ? `same (${A.length} meshes, ${values} values)` : res;
  }

  /** Stats for tests. */
  stats(): { name: string; built: number; buildMs: number; maxMs: number; requested: number; attachMaxMs: number; live: number } {
    return { name: this.o.name ?? 'chunks', built: this.built, buildMs: +this.buildMs.toFixed(1), maxMs: +this.maxMs.toFixed(1), requested: this.requested, attachMaxMs: +this.attachMaxMs.toFixed(2), live: this.liveCount() };
  }
}

/**
 * Hidden stand-ins so the shader warm-up (PERF-CLIENT's warmScene / compileAll)
 * compiles every program the chunks will need before any chunk exists: one
 * tiny mesh per material with the same attribute set as the real chunks, or
 * one empty InstancedMesh per instanced part.
 */
export function standIns(entries: { geometry: BufferGeometry; material: Material; instanced?: boolean }[]): Group {
  const g = new Group();
  g.name = 'chunk-stand-ins';
  for (const e of entries) {
    const m = e.instanced ? new InstancedMesh(e.geometry, e.material, 1) : new Mesh(e.geometry, e.material);
    if (e.instanced) (m as InstancedMesh).count = 0;
    m.visible = false;
    m.frustumCulled = false;
    g.add(m);
  }
  return g;
}

/** A 1-triangle copy of a geometry with the same attribute set (for stand-ins). */
export function tinyLike(src: BufferGeometry): BufferGeometry {
  const g = src.clone();
  g.setIndex(null);
  for (const name of Object.keys(g.attributes)) {
    const a = g.getAttribute(name);
    const arr = (a.array as Float32Array).slice(0, a.itemSize * 3);
    g.setAttribute(name, new (a.constructor as new (arr: ArrayLike<number>, n: number, normalized?: boolean) => typeof a)(arr, a.itemSize, a.normalized));
  }
  g.setDrawRange(0, 3);
  return g;
}

/**
 * Free what a track builder created when its scene unmounts (every race
 * remounts the track, and R3F does not dispose `<primitive>` objects):
 * geometries that are not the ModelLibrary's shared model geometry, instanced
 * meshes' instance buffers, and textures marked `userData.trackOwned`.
 * Materials are shared library/variant instances and are left alone.
 */
export function disposeTrackObjects(...roots: (Object3D | null | undefined)[]): void {
  const seen = new Set<unknown>();
  for (const root of roots) {
    root?.traverse((x) => {
      const mesh = x as Mesh;
      const g = mesh.geometry as BufferGeometry | undefined;
      if (g && !seen.has(g) && !isLibraryGeometry(g)) { seen.add(g); g.dispose(); }
      if ((x as InstancedMesh).isInstancedMesh) (x as InstancedMesh).dispose();
      const mats = mesh.material ? (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) : [];
      for (const m of mats as unknown as Record<string, unknown>[]) {
        for (const v of Object.values(m)) {
          const t = v as Texture | null;
          if (t && (t as { isTexture?: boolean }).isTexture && t.userData?.trackOwned && !seen.has(t)) { seen.add(t); t.dispose(); }
        }
      }
    });
  }
}

/**
 * Merge static world meshes that draw the same way: one mesh per material, render
 * order, shadow flags and attribute set, with each mesh's own transform baked into the copy. The
 * merged draw keeps the input order inside its buffer (give transparent pieces back to front).
 * Meshes that cannot merge (instanced, morphs, groups, a lone member) are returned as they were.
 * The inputs' geometries are disposed once copied.
 */
export function mergeStatic(meshes: Mesh[], name: string): Mesh[] {
  // debug: ?nomerge=1 keeps the pieces apart (A/B checks)
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).has('nomerge')) return meshes;
  const groups = new Map<string, Mesh[]>();
  const out: Mesh[] = [];
  // a material with its own render hook (the planar ice reflection: it picks its plane and decides whether to
  // run from the object it is drawn for) stays per object while that hook is live (tiers with reflections)
  const hooksLive = profile().reflections;
  for (const m of meshes) {
    const g = m.geometry as BufferGeometry;
    const mat = m.material as Material;
    if (hooksLive && !Array.isArray(mat) && mat.onBeforeRender !== MaterialBase.prototype.onBeforeRender) { out.push(m); continue; }
    if ((m as InstancedMesh).isInstancedMesh || Array.isArray(m.material) || g.groups.length || Object.keys(g.morphAttributes).length || m.children.length) { out.push(m); continue; }
    const attrs = Object.keys(g.attributes).sort().map((k) => `${k}${g.getAttribute(k).itemSize}`).join(',');
    const key = `${(m.material as Material).uuid}|${m.renderOrder}|${m.castShadow}|${m.receiveShadow}|${m.frustumCulled}|${g.index ? 'i' : 'n'}|${attrs}`;
    const l = groups.get(key) ?? [];
    l.push(m);
    groups.set(key, l);
  }
  for (const list of groups.values()) {
    if (list.length < 2) { out.push(...list); continue; }
    const geos = list.map((m) => {
      m.updateMatrix();
      const g = (m.geometry as BufferGeometry).clone();
      g.applyMatrix4(m.matrix);
      return g;
    });
    const merged = mergeGeometries(geos);
    for (const g of geos) g.dispose();
    if (!merged) { out.push(...list); continue; }
    merged.computeBoundingSphere();
    const first = list[0]!;
    const mm = new Mesh(merged, first.material);
    mm.name = `${name}:${list.map((m) => m.name || 'mesh').filter((v, i, a) => a.indexOf(v) === i).join('+')}`;
    mm.renderOrder = first.renderOrder;
    mm.castShadow = first.castShadow;
    mm.receiveShadow = first.receiveShadow;
    mm.frustumCulled = first.frustumCulled;
    mm.matrixAutoUpdate = false;
    for (const m of list) if (!isLibraryGeometry(m.geometry as BufferGeometry)) (m.geometry as BufferGeometry).dispose();
    out.push(mm);
  }
  return out;
}
