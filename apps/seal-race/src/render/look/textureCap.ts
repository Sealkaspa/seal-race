/**
 * Texture cap for the quality profile (`textureCap` / `textureCapHero`, look/profile.ts).
 *
 * Every KTX2 texture (GLB maps and the surface sets) arrives with its whole mip chain. On a capped tier
 * the mips above the cap are dropped before the first upload, so the GPU holds and uploads only the
 * capped chain (a 2048 map capped to 1024 keeps 1/4 of its texels). Textures built at 2048 or more are
 * the set pieces and heroes and keep `textureCapHero`; everything else keeps `textureCap`.
 *
 * Read at load time: a tier change affects textures loaded after it (asset-set class: lobby only).
 * Reads the store directly (not look/quality.ts) so the loaders do not import the quality layer.
 */
import type { CompressedTexture, Texture } from 'three';
import { useUi } from '../../store';
import { PROFILES } from './profile';

/** Counters for tests and the memory report. */
export const textureCapStats = { capped: 0, texelsBefore: 0, texelsAfter: 0 };

interface Mip { data: ArrayBufferView; width: number; height: number }

/** Drop the mips above the tier's cap (CompressedTexture / CompressedArrayTexture with a mip chain only). */
export function capTexture<T extends Texture>(tex: T): T {
  const p = PROFILES[useUi.getState().quality];
  if (!p.textureCap) return tex;
  const ct = tex as unknown as CompressedTexture & { mipmaps: Mip[]; isCompressedTexture?: boolean };
  const mips = ct.mipmaps;
  if (!ct.isCompressedTexture || !Array.isArray(mips) || mips.length < 2) return tex;
  const top = Math.max(mips[0]!.width, mips[0]!.height);
  const cap = top >= 2048 ? p.textureCapHero || p.textureCap : p.textureCap;
  let k = 0;
  while (k < mips.length - 1 && Math.max(mips[k]!.width, mips[k]!.height) > cap) k++;
  if (k === 0) return tex;
  let before = 0, after = 0;
  for (let i = 0; i < mips.length; i++) { const t = mips[i]!.width * mips[i]!.height; before += t; if (i >= k) after += t; }
  ct.mipmaps = mips.slice(k);
  const img = ct.image as { width: number; height: number };
  img.width = mips[k]!.width;
  img.height = mips[k]!.height;
  textureCapStats.capped++;
  textureCapStats.texelsBefore += before;
  textureCapStats.texelsAfter += after;
  return tex;
}

/** Hook a KTX2Loader so every texture it makes goes through capTexture. Idempotent. */
export function installTextureCap(loader: object): void {
  const l = loader as { _createTextureFrom?: (...a: unknown[]) => Texture; __capped?: boolean };
  if (l.__capped || typeof l._createTextureFrom !== 'function') return;
  const orig = l._createTextureFrom.bind(loader);
  l._createTextureFrom = (...a: unknown[]) => capTexture(orig(...a));
  l.__capped = true;
}
