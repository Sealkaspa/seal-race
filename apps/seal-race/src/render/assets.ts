/**
 * Static asset URLs and the shared loaders for them.
 *
 * - `assetUrl('models/igloo.glb')`: the URL of a file from public/. In a
 *   build, models, textures, the Basis transcoder and images are copied to
 *   content-hashed names under /assets/ (vite.config.ts, `hashedPublicAssets`),
 *   so the server can serve them as immutable; in dev it is the plain path.
 * - `ktx2Loader()`: one KTX2Loader (one transcoder worker pool) for the
 *   surface textures and the GLBs' KHR_texture_basisu images. GPU format
 *   support is probed once on a throwaway WebGL context, so no renderer is
 *   needed to start loading. ETC1S files transcode to a 4 bpp format (BC1 /
 *   ETC), not BC7 (`patchEtc1sOrder`).
 * - `loadGltf(name)`: public/models/<name>.glb with the meshopt decoder and
 *   KTX2 textures. Every loader in the game goes through here.
 * - The LOW set and progressive loading (scripts/build-low.mjs): small images (512² / 1024² heroes, data maps 256²,
 *   normals 64²) in two model sets and one surface set:
 *     models-low/    LOW only: on the -lod1 (or decimated) geometry; never upgraded
 *     models-first/  the hero geometry: the first pass on a slow line (`progressive`)
 *     textures-low/  surfaces: LOW, and the first pass on a slow line
 *   Fast lines on the other tiers fetch the full files directly. On a slow
 *   line the full file is fetched later, when the browser is idle and no race
 *   is on screen (`upgrade queue`), and its images are swapped into the very
 *   same Texture objects one per frame, so every material that shares them
 *   (iceLook, snowCapped, clones) sharpens in place and no shader changes.
 * - Fetch priority (L3): at most MAX_LOADS GLBs in flight; queued loads run by
 *   `setLoadPriority` (the manifest ranks the lobby and the settled track
 *   first, the other track last) and the upgrades run after all of them.
 */
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { installTextureCap } from './look/textureCap';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { LoaderUtils } from 'three';
import hashed from 'virtual:asset-urls';
import { firstModels, lowModels, lowTextures } from 'virtual:model-manifest';
import type { Material, Mesh, Object3D, Texture } from 'three';
import { useUi } from '../store';
import { PROFILES } from './look/profile';

/** Model names loaded so far in this page (for the per-track manifest check: `window.__sealModels`). */
export const modelsLoaded = new Set<string>();
if (typeof window !== 'undefined') (window as unknown as { __sealModels: Set<string> }).__sealModels = modelsLoaded;

/** URL of a file shipped from public/ (path relative to public/, e.g. 'models/igloo.glb'). */
export function assetUrl(path: string): string {
  const p = path.replace(/^\/+/, '');
  const m = p.match(/^models\/(.+)\.glb$/);
  const url = `${import.meta.env.BASE_URL}${hashed[p] ?? p}`;
  if (m) { modelsLoaded.add(m[1]!); modelOfUrl.set(url, m[1]!); }
  return url;
}

const COMPRESSED = [
  'WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc1', 'WEBGL_compressed_texture_etc', 'WEBGL_compressed_texture_s3tc',
  'WEBGL_compressed_texture_s3tc_srgb', 'EXT_texture_compression_bptc', 'WEBGL_compressed_texture_pvrtc', 'WEBKIT_WEBGL_compressed_texture_pvrtc',
];

/** What KTX2Loader.detectSupport reads from a renderer, probed on a short-lived context. */
function probeSupport(): { extensions: { has(n: string): boolean; get(n: string): unknown } } {
  const has = new Set<string>();
  let astcProfiles: string[] = [];
  const c = document.createElement('canvas');
  const gl = (c.getContext('webgl2') ?? c.getContext('webgl')) as WebGLRenderingContext | null;
  if (gl) {
    for (const n of COMPRESSED) {
      const e = gl.getExtension(n) as { getSupportedProfiles?: () => string[] } | null;
      if (!e) continue;
      has.add(n);
      if (n === 'WEBGL_compressed_texture_astc') astcProfiles = e.getSupportedProfiles?.() ?? [];
    }
    (gl.getExtension('WEBGL_lose_context') as { loseContext(): void } | null)?.loseContext();
  }
  // BC1/BC3 only with their sRGB variants: three has no fallback for an sRGB colour map in a format without one
  if (!has.has('WEBGL_compressed_texture_s3tc_srgb')) has.delete('WEBGL_compressed_texture_s3tc');
  return {
    extensions: {
      has: (n) => has.has(n),
      get: (n) => (n === 'WEBGL_compressed_texture_astc' && has.has(n) ? { getSupportedProfiles: () => astcProfiles } : null),
    },
  };
}

/**
 * ETC1S transcode targets, best first. ETC1S is an ETC1 subset, so every 4 bpp ETC1-class target (BC1, ETC2 RGB,
 * ETC1) keeps its full quality; BC7 costs 8 bpp for the same pixels. three r170 ranks ETC1S by the UASTC list,
 * which puts BC7 first on every GPU with BPTC (all Windows iGPUs, Macs): fixed upstream in r181 (three.js PR
 * #31871, ranks by `priorityETC1S`). We go one step further than r181 and put BC1 ahead of BC7 too, since r181
 * still picks BC7 where no ETC exists (Windows). With alpha the same order gives BC3 / ETC2 RGBA (8 bpp, as BC7).
 */
const ETC1S_RANK = '({ dxtSupported: 1, etc2Supported: 2, etc1Supported: 3, bptcSupported: 4, pvrtcSupported: 5 })';

/**
 * Back-ports the ETC1S ordering into r170's transcoder worker. KTX2Loader builds the worker from
 * `KTX2Loader.BasisWorker.toString()`, so the ETC1S sort in that source is rewritten (works on the dev source
 * and the minified build: only the property names are matched). Logs and keeps r170's order if not found.
 */
function patchEtc1sOrder(): void {
  const L = KTX2Loader as unknown as { BasisWorker: { toString(): string }; __etc1s?: boolean };
  if (L.__etc1s) return;
  const src = L.BasisWorker.toString();
  const re = /(\.ETC1S\s*\)\s*\)\s*\.sort\(\s*\(\s*([\w$]+)\s*,\s*([\w$]+)\s*\)\s*=>\s*)\2\.priorityUASTC\s*-\s*\3\.priorityUASTC/;
  if (!re.test(src)) { console.warn('[assets] KTX2 ETC1S order: pattern not found, keeping three\'s order'); return; }
  const patched = src.replace(re, (_m, head: string, a: string, b: string) => `${head}(${ETC1S_RANK}[${a}.if] ?? 100) - (${ETC1S_RANK}[${b}.if] ?? 100)`);
  L.BasisWorker = { toString: () => patched };
  L.__etc1s = true;
}

let ktx2: KTX2Loader | null = null;
export function ktx2Loader(): KTX2Loader {
  if (!ktx2) {
    patchEtc1sOrder();
    ktx2 = new KTX2Loader().setTranscoderPath(assetUrl('textures/basis/'));
    ktx2.detectSupport(probeSupport() as never);
    // quality profile: drop the mips above the tier's texture cap before upload (look/textureCap.ts)
    installTextureCap(ktx2);
  }
  return ktx2;
}

let gltf: GLTFLoader | null = null;
export function gltfLoader(): GLTFLoader {
  if (!gltf) {
    const g = new GLTFLoader();
    g.setMeshoptDecoder(MeshoptDecoder);
    g.setKTX2Loader(ktx2Loader());
    // WebP / PNG / JPEG images (the Glacier set-piece colour maps under 2048²): capped to the tier like the KTX2 ones
    g.register((parser) => { capImageLoads(parser as unknown as { textureLoader?: CappableLoader }); return { name: 'seal-image-cap' }; });
    // every model load goes through the queue and the low-first rule (callers pass the full URL from assetUrl)
    const fetchLoad = g.loadAsync.bind(g);
    // a file the lobby prefetched (prefetchModel) is parsed from those bytes, never fetched a second time
    const raw = (url: string): Promise<GLTF> => {
      const pre = takePrefetched(url);
      if (!pre) return fetchLoad(url);
      return pre.then((buf) => g.parseAsync(buf, LoaderUtils.extractUrlBase(url)), () => fetchLoad(url));
    };
    g.loadAsync = (url: string) => {
      const name = modelOfUrl.get(url);
      if (!name) return queued(url, () => raw(url));
      // LOW: the low set (small images on the -lod1 / decimated geometry), never upgraded
      if (lowOnly()) return queued(name, () => raw(lowModels.includes(name) ? lowUrl(`models-low/${name}.glb`) : url));
      // a slow line: the first-pass copy (hero geometry, small images), the full images swapped in later
      if (progressive() && firstModels.includes(name)) {
        return queued(name, () => raw(lowUrl(`models-first/${name}.glb`))).then((res) => {
          scheduleUpgrade(name, () => raw(url).then((full) => swapSceneTextures(res.scene, full.scene)));
          return res;
        });
      }
      return queued(name, () => raw(url));
    };
    gltf = g;
  }
  return gltf;
}

// ------------------------------------------------------------------ prefetched bytes (GLBs, surface textures)

/** How long prefetched bytes wait for their load (the player may switch tracks): then they are dropped. */
const PREFETCH_KEEP_MS = 120_000;
const prefetched = new Map<string, Promise<ArrayBuffer>>();
/** URLs the loader has already asked for (a prefetch after that would only download them again). */
const loadStarted = new Set<string>();
/**
 * Download a file ahead of its load (models/manifest.ts `prefetchTrack`: the GLBs a track's components load
 * themselves and the surface textures). The GLB loader and the surface loader (look/surfaces/textures.ts)
 * take these very bytes when they ask for the same URL, so the file is downloaded once: the HTTP cache does
 * not merge a load that starts while the prefetch is still in flight (measured: the race started 6 s into
 * the lobby on 10 Mbit fetched 16 files twice, 1.8 MB). Idempotent per URL; a URL already loaded is skipped.
 */
export function prefetchAsset(url: string): void {
  if (prefetched.has(url) || loadStarted.has(url)) return;
  const p = fetch(url).then((r) => {
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    return r.arrayBuffer();
  });
  p.catch(() => {});
  prefetched.set(url, p);
  setTimeout(() => { if (prefetched.get(url) === p) prefetched.delete(url); }, PREFETCH_KEEP_MS);
}
/** The prefetched bytes of `url` (once), or null; either way the URL counts as loaded from now on. */
export function takePrefetched(url: string): Promise<ArrayBuffer> | null {
  loadStarted.add(url);
  const p = prefetched.get(url);
  if (p) prefetched.delete(url);
  return p ?? null;
}

// ------------------------------------------------------------------ the tier cap for plain images

type CappableLoader = {
  isImageBitmapLoader?: boolean;
  options?: ImageBitmapOptions;
  load: (url: string, onLoad: (b: ImageBitmap) => void, onProgress?: unknown, onError?: (e: unknown) => void) => unknown;
};

/** Width and height from the header of a WebP, PNG or JPEG (null if not found). */
export function imageSize(b: Uint8Array): [number, number] | null {
  const u16le = (i: number) => b[i]! | (b[i + 1]! << 8);
  const u24le = (i: number) => u16le(i) | (b[i + 2]! << 16);
  const u32be = (i: number) => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;
  const str = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  if (b.length >= 30 && str(0, 4) === 'RIFF' && str(8, 4) === 'WEBP') {
    const kind = str(12, 4);
    if (kind === 'VP8X') return [1 + u24le(24), 1 + u24le(27)];
    if (kind === 'VP8 ') return [u16le(26) & 0x3fff, u16le(28) & 0x3fff];
    if (kind === 'VP8L') { const v = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0; return [1 + (v & 0x3fff), 1 + ((v >>> 14) & 0x3fff)]; }
    return null;
  }
  if (b.length >= 24 && b[0] === 0x89 && str(1, 3) === 'PNG') return [u32be(16), u32be(20)];
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1]!;
      const len = (b[i + 2]! << 8) | b[i + 3]!;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [(b[i + 7]! << 8) | b[i + 8]!, (b[i + 5]! << 8) | b[i + 6]!];
      i += 2 + len;
    }
  }
  return null;
}

/**
 * On a capped tier (`textureCap` > 0), a GLB's plain images (WebP, PNG, JPEG) are decoded straight to the
 * capped size: createImageBitmap with resizeWidth / resizeHeight, off the main thread like three's own
 * ImageBitmapLoader, so a capped tier never holds or uploads the full-size RGBA. Same rule as the KTX2 cap
 * (look/textureCap.ts): 2048² and up keep `textureCapHero`, the rest `textureCap`. Uncapped tiers keep three's
 * loader as is. Browsers where three uses an <img> (no createImageBitmap) are left alone.
 */
function capImageLoads(parser: { textureLoader?: CappableLoader }): void {
  const l = parser.textureLoader;
  const p = PROFILES[useUi.getState().quality];
  if (!l?.isImageBitmapLoader || !p.textureCap) return;
  const orig = l.load.bind(l);
  l.load = (url, onLoad, onProgress, onError) => {
    (async () => {
      const blob = await (await fetch(url)).blob();
      const size = imageSize(new Uint8Array(await blob.slice(0, 65536).arrayBuffer()));
      const opts: ImageBitmapOptions = { ...(l.options ?? { premultiplyAlpha: 'none' }), colorSpaceConversion: 'none' };
      if (size) {
        const top = Math.max(size[0], size[1]);
        const cap = top >= 2048 ? p.textureCapHero || p.textureCap : p.textureCap;
        if (top > cap) {
          opts.resizeWidth = Math.max(1, Math.round((size[0] * cap) / top));
          opts.resizeHeight = Math.max(1, Math.round((size[1] * cap) / top));
          opts.resizeQuality = 'high';
        }
      }
      return createImageBitmap(blob, opts);
    })().then(onLoad, (e) => {
      // anything unexpected: three's own path
      console.warn('[assets] capped image load failed, loading it full size', e);
      orig(url, onLoad, onProgress, onError);
    });
    return undefined;
  };
}

// ------------------------------------------------------------------ LOW set and progressive loading

/** Full URL -> model name, filled by assetUrl (the loader sees only URLs). */
const modelOfUrl = new Map<string, string>();

function lowUrl(path: string): string {
  return `${import.meta.env.BASE_URL}${hashed[path] ?? path}`;
}
/**
 * A capped tier (LOW: `textureCap` > 0 in look/profile.ts): the low set only, never upgraded (and no CLOSE
 * tier: `closeModels`). Read from the profile table at load time, like look/textureCap.ts.
 */
export function lowOnly(): boolean {
  return PROFILES[useUi.getState().quality].textureCap > 0;
}
/**
 * Low first, then the full set in idle time: only on a slow line (any tier but LOW). Slow = Save-Data, an
 * effective type of 2g/3g, or a downlink estimate under SLOW_MBIT (navigator.connection, Chromium only;
 * without it the full set is fetched directly). `?progressive=1|0` forces it either way (tests).
 * Chromium's estimate on a 5 Mbit line wanders between ~4.5 and ~5.2 (measured with DevTools throttling),
 * so the cut is 6 to treat a 5 Mbit line as slow every time; a 10 Mbit line reads ~8.8–9.8.
 */
const SLOW_MBIT = 6;
export function progressive(): boolean {
  if (typeof location === 'undefined') return false;
  const q = new URLSearchParams(location.search).get('progressive');
  if (q === '1') return true;
  if (q === '0') return false;
  const c = (navigator as { connection?: { saveData?: boolean; effectiveType?: string; downlink?: number } }).connection;
  if (!c) return false;
  return !!c.saveData || /^(slow-2g|2g|3g)$/.test(c.effectiveType ?? '') || (typeof c.downlink === 'number' && c.downlink > 0 && c.downlink < SLOW_MBIT);
}
/** The file the loader fetches first for a model (for prefetching the same bytes). */
export function modelFetchUrl(name: string): string {
  if (lowOnly() && lowModels.includes(name)) return lowUrl(`models-low/${name}.glb`);
  if (!lowOnly() && progressive() && firstModels.includes(name)) return lowUrl(`models-first/${name}.glb`);
  return assetUrl(`models/${name}.glb`);
}

/** The surface texture to fetch first: the low copy where there is one (normals have none). */
export function surfaceFirstUrl(file: string): { url: string; low: boolean } {
  const name = file.replace(/\.ktx2$/, '');
  if ((lowOnly() || progressive()) && lowTextures.includes(name)) return { url: lowUrl(`textures-low/${file}`), low: true };
  return { url: assetUrl(`textures/${file}`), low: false };
}

// ---- the fetch queue (L3): a few GLBs at a time, best priority first

const MAX_LOADS = 4;
let inFlight = 0;
const waiting: { name: string; seq: number; run: () => void }[] = [];
let seqN = 0;
let priorityOf: (name: string) => number = () => 1;
/** Lower runs first (the manifest: lobby 0, the settled track 1, the other track 3). */
export function setLoadPriority(fn: (name: string) => number): void {
  priorityOf = fn;
}
function pump(): void {
  while (inFlight < MAX_LOADS && waiting.length) {
    let best = 0;
    for (let i = 1; i < waiting.length; i++) {
      const a = waiting[i]!, b = waiting[best]!;
      const pa = priorityOf(a.name), pb = priorityOf(b.name);
      if (pa < pb || (pa === pb && a.seq < b.seq)) best = i;
    }
    const job = waiting.splice(best, 1)[0]!;
    inFlight++;
    job.run();
  }
}
function queued<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    waiting.push({
      name, seq: seqN++, run: () => {
        fn().then(resolve, reject).finally(() => { inFlight--; pump(); kickUpgrades(); });
      },
    });
    pump();
  });
}
/** GLB loads queued or in flight (the upgrades wait for zero). */
export function loadsPending(): number {
  return inFlight + waiting.length;
}

// ---- upgrades (L2): full files after everything else, swapped in place one texture per frame

const upgrades: { name: string; run: () => Promise<unknown> }[] = [];
const upgraded = new Set<string>();
let upgrading = false;
export const upgradeStats = { queued: 0, done: 0, textures: 0 };
if (typeof window !== 'undefined') (window as unknown as { __sealUpgrades: unknown }).__sealUpgrades = upgradeStats;

/** Queue the full-set load for something first drawn from the low set (once per key). */
export function scheduleUpgrade(key: string, run: () => Promise<unknown>): void {
  if (upgraded.has(key)) return;
  upgraded.add(key);
  upgrades.push({ name: key, run });
  upgradeStats.queued++;
  kickUpgrades();
}
function upgradeAllowed(): boolean {
  const ui = useUi.getState();
  // never while a race is on screen (texture uploads cost frames), never on LOW, never with first-pass loads pending
  return !lowOnly() && ui.screen !== 'race' && loadsPending() === 0 && document.visibilityState === 'visible';
}
function kickUpgrades(): void {
  if (upgrading || !upgrades.length || typeof window === 'undefined') return;
  upgrading = true;
  const idle = (window as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => void }).requestIdleCallback ?? ((f: () => void) => setTimeout(f, 250));
  const step = () => {
    if (!upgrades.length || lowOnly()) { upgrading = false; return; }
    if (!upgradeAllowed()) { setTimeout(step, 1000); return; }
    const u = upgrades.shift()!;
    u.run().catch((e) => console.warn(`[assets] upgrade of ${u.name} failed (keeps the low set)`, e))
      .finally(() => { upgradeStats.done++; idle(step, { timeout: 3000 }); });
  };
  idle(step, { timeout: 3000 });
}
// a race ending (or the tab coming back) lets waiting upgrades continue
if (typeof window !== 'undefined') {
  useUi.subscribe((s, prev) => { if (s.screen !== prev.screen) kickUpgrades(); });
  document.addEventListener('visibilitychange', () => kickUpgrades());
}

const SLOTS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap'] as const;
/** Swap the full file's images into the low file's Texture objects, pairing meshes and slots in order. */
function swapSceneTextures(low: Object3D, full: Object3D): Promise<void> {
  const meshes = (o: Object3D) => { const out: Mesh[] = []; o.traverse((c) => { if ((c as Mesh).isMesh) out.push(c as Mesh); }); return out; };
  const a = meshes(low), b = meshes(full);
  const pairs: [Texture, Texture][] = [];
  const seen = new Set<Texture>();
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const ma = ([] as Material[]).concat(a[i]!.material), mb = ([] as Material[]).concat(b[i]!.material);
    for (let k = 0; k < Math.min(ma.length, mb.length); k++) {
      for (const slot of SLOTS) {
        const ta = (ma[k] as unknown as Record<string, Texture | null>)[slot], tb = (mb[k] as unknown as Record<string, Texture | null>)[slot];
        if (ta && tb && !seen.has(ta)) { seen.add(ta); pairs.push([ta, tb]); }
      }
    }
  }
  return swapTextures(pairs);
}
/**
 * Move each source texture's image into its target, one per frame. The target is disposed first: its GL
 * texture has immutable storage at the old size, and three keys GL textures by parameters, not size, so a
 * fresh one has to be made (the next draw makes it).
 */
export function swapTextures(pairs: [Texture, Texture][]): Promise<void> {
  return new Promise((done) => {
    let i = 0;
    const next = () => {
      if (i >= pairs.length) { done(); return; }
      const [dst, src] = pairs[i++]!;
      dst.dispose();
      const d = dst as unknown as Record<string, unknown>, sr = src as unknown as Record<string, unknown>;
      d.source = sr.source;
      d.mipmaps = sr.mipmaps;
      dst.format = src.format;
      dst.type = src.type;
      dst.needsUpdate = true;
      upgradeStats.textures++;
      requestAnimationFrame(next);
    };
    requestAnimationFrame(next);
  });
}

/** public/models/<name>.glb (a fresh parse each call, as before: callers may change what they get). */
export function loadGltf(name: string): Promise<GLTF> {
  return gltfLoader().loadAsync(assetUrl(`models/${name}.glb`));
}
