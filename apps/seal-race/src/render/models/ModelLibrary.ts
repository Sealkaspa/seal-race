/**
 * ModelLibrary: every model (seal, each prop, the arches) is fetched BY NAME.
 *
 * If `public/models/<name>.glb` exists, that GLB is loaded (render/assets.ts:
 * meshopt geometry, KTX2 textures, a content-hashed URL in builds); otherwise the code placeholder
 * from placeholders.ts is built. Dropping a GLB with the same name into
 * public/models/ swaps the model with no code change: the list of available
 * GLBs comes from a build-time manifest (vite.config.ts scans the folder, and
 * the dev server reloads when a file is added or removed), so missing models
 * cost no failed requests.
 *
 * A GLB is flattened into parts (one geometry + material per mesh, node
 * transforms baked in) so every model can be drawn with instancing.
 * Convention for GLBs: +Y up, +Z forward, origin on the ground, metres.
 *
 * Scenes load only their own models (`useModelsReady(LOBBY_MODELS)`, the
 * race `useModelsReady(TRACK_MODELS[track])`, lists in manifest.ts); review
 * pages still load everything with `loadEveryModel()`.
 */
import { Float32BufferAttribute, Mesh } from 'three';
import type { BufferGeometry, Material } from 'three';
import type { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import availableGlbs from 'virtual:model-manifest';
import { MODEL_NAMES, PLACEHOLDERS } from './placeholders';
import type { ModelPart } from './placeholders';
import { assetUrl, gltfLoader } from '../assets';

export type { ModelPart };

export interface LoadedModel {
  name: string;
  parts: ModelPart[];
  source: 'glb' | 'placeholder';
}

const cache = new Map<string, LoadedModel>();

/**
 * Geometries owned by the library (shared by every race): scene teardown must
 * never dispose them. `isLibraryGeometry(g)` answers for any geometry.
 */
export function isLibraryGeometry(g: unknown): boolean {
  for (const m of cache.values()) for (const p of m.parts) if (p.geometry === g) return true;
  return false;
}

/**
 * A copy with float32 attributes: quantised GLBs store positions/normals as
 * normalised int16/int8, and baking a node transform into those wraps any
 * value past +-1 (tall models came out broken).
 */
function floatCopy(src: BufferGeometry): BufferGeometry {
  const g = src.clone();
  for (const name of Object.keys(g.attributes)) {
    const a = g.getAttribute(name);
    if (a.array instanceof Float32Array && !(a as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute) continue;
    const out = new Float32Array(a.count * a.itemSize);
    for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) out[i * a.itemSize + k] = a.getComponent(i, k);
    g.setAttribute(name, new Float32BufferAttribute(out, a.itemSize));
  }
  return g;
}

async function loadGlb(name: string): Promise<ModelPart[]> {
  const loader = gltfLoader();
  const gltf = await loader.loadAsync(assetUrl(`models/${name}.glb`));
  gltf.scene.updateMatrixWorld(true);
  const parts: ModelPart[] = [];
  gltf.scene.traverse((o) => {
    if (!(o instanceof Mesh)) return;
    const g = floatCopy(o.geometry as BufferGeometry).applyMatrix4(o.matrixWorld);
    const mats = Array.isArray(o.material) ? (o.material as Material[]) : [o.material as Material];
    parts.push({ name: o.name || undefined, geometry: g, material: mats[0]! } as ModelPart);
  });
  if (!parts.length) throw new Error(`${name}.glb has no meshes`);
  return parts;
}

async function loadOne(name: string): Promise<void> {
  if (cache.has(name)) return;
  if (availableGlbs.includes(name)) {
    try {
      const parts = await loadGlb(name);
      if (!cache.has(name)) cache.set(name, { name, parts, source: 'glb' });
      return;
    } catch (e) {
      // a broken file must not take the race down: fall back to the placeholder
      console.warn(`model ${name}: GLB failed to load, using placeholder`, e);
    }
  }
  if (!cache.has(name)) cache.set(name, { name, parts: (PLACEHOLDERS[name] ?? PLACEHOLDERS['rock']!)(), source: 'placeholder' });
}

const inflight = new Map<string, Promise<void>>();
/** Load (or build) these models once; resolves when they are all ready. */
export function loadModels(names: readonly string[]): Promise<void> {
  return Promise.all(names.map((n) => {
    let p = inflight.get(n);
    if (!p) { p = loadOne(n); inflight.set(n, p); }
    return p;
  })).then(() => undefined);
}

/** Load (or build) every model once (review pages; the game loads per scene, see manifest.ts). */
export function loadEveryModel(): Promise<void> {
  return loadModels(MODEL_NAMES);
}

/** Every name asked for in this page (`window.__sealModelsUsed`, for checking manifest.ts). */
export const modelsUsed = new Set<string>();
if (typeof window !== 'undefined') (window as unknown as { __sealModelsUsed: Set<string> }).__sealModelsUsed = modelsUsed;

export function getModel(name: string): LoadedModel {
  modelsUsed.add(name);
  const m = cache.get(name);
  if (m) return m;
  if (import.meta.env.DEV && availableGlbs.includes(name)) console.warn(`[models] ${name} was used before it was loaded (its code placeholder is drawn): add it to src/render/models/manifest.ts`);
  // not preloaded (should not happen): build the placeholder synchronously
  const built: LoadedModel = { name, parts: (PLACEHOLDERS[name] ?? PLACEHOLDERS['rock']!)(), source: 'placeholder' };
  cache.set(name, built);
  return built;
}

export function modelSources(): Record<string, 'glb' | 'placeholder'> {
  return Object.fromEntries([...cache.values()].map((m) => [m.name, m.source]));
}

const ready = new Map<string, { p: Promise<void>; done: boolean }>();
/**
 * Suspense-style read: throws the loading promise until these models are ready
 * (all of them when no list is given).
 */
export function useModelsReady(names: readonly string[] = MODEL_NAMES): void {
  const key = names.join('|');
  let r = ready.get(key);
  if (!r) {
    const entry = { p: loadModels(names), done: false };
    entry.p = entry.p.then(() => { entry.done = true; });
    ready.set(key, entry);
    r = entry;
  }
  if (!r.done) throw r.p;
}
