/// <reference types="vite/client" />
declare module 'virtual:model-manifest' {
  /** Names (without .glb) of the GLB files present in public/models/. */
  const names: string[];
  export default names;
  /** Names (without .glb) in public/models-low/ (the LOW / first-pass set, scripts/build-low.mjs). */
  export const lowModels: string[];
  /** Names (without .glb) in public/models-first/ (hero geometry, small images: the slow-line first pass). */
  export const firstModels: string[];
  /** Names (without .ktx2) in public/textures-low/. */
  export const lowTextures: string[];
}
declare module 'virtual:asset-urls' {
  /** Build only: public/ path -> content-hashed path under assets/ (empty in dev). */
  const urls: Record<string, string>;
  export default urls;
}
