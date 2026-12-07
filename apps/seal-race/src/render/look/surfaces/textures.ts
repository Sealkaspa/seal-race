/**
 * Surface texture sets (the 1024² seamless textures, built to KTX2 in
 * public/textures/).
 *
 * Every map is a shared sampler uniform. It starts as a 1×1 neutral texture
 * and is swapped for the KTX2 texture when it arrives, so materials compile
 * at once and never wait or recompile for a texture. Loading starts the first
 * time a surface material compiles, and only for the sets some material has
 * asked for (per track), so pages that never show a surface never download one.
 */
import { DataTexture, LinearMipmapLinearFilter, NoColorSpace, RGBAFormat, RepeatWrapping, SRGBColorSpace, UnsignedByteType } from 'three';
import type { IUniform, Texture, WebGLRenderer } from 'three';
import { assetUrl, ktx2Loader, lowOnly, scheduleUpgrade, surfaceFirstUrl, takePrefetched } from '../../assets';

export type SurfaceSet = 'snow' | 'river-ice' | 'canyon-ice' | 'rock-cliff';
export type SurfaceMap = 'albedo' | 'normal' | 'rough' | 'emissive';

function solid(r: number, g: number, b: number, a: number, srgb: boolean): DataTexture {
  const t = new DataTexture(new Uint8Array([r, g, b, a]), 1, 1, RGBAFormat, UnsignedByteType);
  t.wrapS = t.wrapT = RepeatWrapping;
  if (srgb) t.colorSpace = SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/** Neutral stand-ins: mid albedo, flat normal (X in rgb, Y in alpha, both 0.5), mid roughness, no glow. */
const NEUTRAL: Record<SurfaceMap, () => Texture> = {
  albedo: () => solid(225, 232, 242, 255, true),
  normal: () => solid(128, 128, 128, 128, false),
  rough: () => solid(150, 150, 150, 255, false),
  emissive: () => solid(0, 0, 0, 255, true),
};

const SETS: Record<SurfaceSet, SurfaceMap[]> = {
  snow: ['albedo', 'normal', 'rough'],
  'river-ice': ['albedo', 'normal', 'rough'],
  'canyon-ice': ['albedo', 'normal', 'rough', 'emissive'],
  'rock-cliff': ['albedo', 'normal', 'rough'],
};

const uniforms = new Map<string, IUniform<Texture>>();

/** The shared sampler uniform for one map of one set (neutral until loaded). Asking for a set queues its download. */
export function surfTex(set: SurfaceSet, map: SurfaceMap): IUniform<Texture> {
  const k = `${set}-${map}`;
  let u = uniforms.get(k);
  if (!u) {
    u = { value: NEUTRAL[map]() };
    uniforms.set(k, u);
  }
  want(set);
  return u;
}

let started = false;
let loaded = 0;
let failed = 0;
const listeners = new Set<() => void>();

/** Number of KTX2 maps loaded / failed so far (for the test page and debugging). */
export function surfaceTextureStatus(): { loaded: number; failed: number; total: number } {
  return { loaded, failed, total: Object.values(SETS).reduce((n, l) => n + l.length, 0) };
}

/** Called when any map arrives. */
export function onSurfaceTexture(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Sets some material has asked for. Only these are downloaded (the lobby needs
 * snow and rock, Ice Canyon adds canyon ice, Glacier Run adds river ice), once
 * the first surface material has compiled (that gives the anisotropy).
 */
const wanted = new Set<SurfaceSet>();
const fetched = new Set<SurfaceSet>();
let aniso = 0;

function want(set: SurfaceSet): void {
  wanted.add(set);
  if (started) loadSet(set);
}

function loadSet(set: SurfaceSet): void {
  if (fetched.has(set)) return;
  fetched.add(set);
  // low first (textures-low: albedo 512², rough/emissive 256², no normal: the flat stand-in stays), then on every
  // tier but LOW the full set in idle time (assets.ts upgrade queue); the uniforms just take the better texture
  let anyLow = false;
  for (const map of SETS[set]) {
    const first = surfaceFirstUrl(`${set}-${map}.ktx2`);
    if (!first.low && map === 'normal' && (lowOnly() || SETS[set].some((m) => m !== 'normal' && surfaceFirstUrl(`${set}-${m}.ktx2`).low))) { anyLow = true; continue; }
    anyLow ||= first.low;
    loadMap(set, map, first.url);
  }
  if (anyLow && !lowOnly()) {
    scheduleUpgrade(`surface:${set}`, () => Promise.all(SETS[set].map((map) => new Promise<void>((done) => loadMap(set, map, assetUrl(`textures/${set}-${map}.ktx2`), done)))));
  }
}

function loadMap(set: SurfaceSet, map: SurfaceMap, url: string, done?: () => void): void {
  const onLoad = (tex: Texture) => {
    tex.wrapS = tex.wrapT = RepeatWrapping;
    tex.minFilter = LinearMipmapLinearFilter;
    tex.anisotropy = map === 'rough' ? 2 : aniso;
    tex.colorSpace = map === 'albedo' || map === 'emissive' ? SRGBColorSpace : NoColorSpace;
    tex.needsUpdate = true;
    const u = surfTex(set, map);
    const old = u.value;
    u.value = tex;
    // the low copy or the 1×1 stand-in is no longer drawn
    if (old !== tex && !(old as { isDataTexture?: boolean }).isDataTexture) old.dispose();
    loaded++;
    for (const fn of listeners) fn();
    done?.();
  };
  const onError = (err: unknown) => {
    failed++;
    console.warn(`[surfaces] ${url} failed to load`, err);
    done?.();
  };
  // the lobby's prefetch (models/manifest.ts) may already hold the bytes: parse those, never fetch twice
  const pre = takePrefetched(url);
  if (pre) pre.then((buf) => ktx2Loader().parse(buf, onLoad, onError), () => ktx2Loader().load(url, onLoad, undefined, onError));
  else ktx2Loader().load(url, onLoad, undefined, onError);
}

/** Starts loading the wanted surface maps (safe to call often; later sets load when first asked for). */
export function ensureSurfaceTextures(renderer: WebGLRenderer): void {
  if (started) return;
  started = true;
  aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  for (const set of wanted) loadSet(set);
}
