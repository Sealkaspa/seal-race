/**
 * After a track switch, the other track's GPU resources are freed.
 *
 * Many of a track's materials, geometries and textures outlive its race scene on purpose (the model library,
 * look caches, shared materials): the next race on the same track finds them compiled and uploaded. After a
 * switch they only held programs, buffers and textures for a track nobody is racing. When a race scene unmounts,
 * what it drew is remembered under its track; once the lobby has prepared the other track, everything remembered
 * for another track that neither the prepared scene nor the lobby uses is disposed.
 *
 * dispose() frees only the GPU side: the objects stay valid and are compiled or uploaded again when that track is
 * raced again (in the lobby's race prep, as for a first visit). Render-target textures are never touched.
 */
import type { BufferGeometry, Material, Object3D, Texture } from 'three';

type Res = Material | BufferGeometry | Texture;

const held = new Map<string, Set<Res>>();

function collect(root: Object3D, out: Set<Res>, shared: (r: Res) => boolean = () => true): Set<Res> {
  const add = (r: Res) => { if (shared(r)) out.add(r); };
  const tex = (v: unknown) => {
    const t = v as (Texture & { isRenderTargetTexture?: boolean }) | null;
    if (t && t.isTexture && !t.isRenderTargetTexture) add(t);
  };
  root.traverse((o) => {
    const g = (o as Object3D & { geometry?: BufferGeometry }).geometry;
    if (g) add(g);
    const m = (o as Object3D & { material?: Material | Material[] }).material;
    const custom = [(o as Object3D & { customDepthMaterial?: Material }).customDepthMaterial, (o as Object3D & { customDistanceMaterial?: Material }).customDistanceMaterial];
    for (const mm of [...(Array.isArray(m) ? m : m ? [m] : []), ...custom]) {
      if (!mm) continue;
      add(mm);
      const rec = mm as unknown as Record<string, unknown> & { uniforms?: Record<string, { value: unknown } | undefined> };
      for (const v of Object.values(rec)) tex(v);
      if (rec.uniforms) for (const u of Object.values(rec.uniforms)) tex(u?.value);
    }
  });
  return out;
}

/**
 * A race scene of `track` is unmounting: remember the shared resources it drew (call before its objects are
 * detached). `shared` says which outlive the scene (made before it mounted): its own are freed with it
 * (sceneSweep.ts) and are not kept here.
 */
export function rememberTrack(track: string, scene: Object3D, shared: (r: Res) => boolean): void {
  held.set(track, collect(scene, held.get(track) ?? new Set<Res>(), shared));
}

/**
 * `track` has been prepared: free what was remembered for any other track and is not drawn by `keep` (the prepared
 * scene and the lobby's). Returns how many resources were freed.
 */
export function freeOtherTracks(track: string, keep: Object3D[]): number {
  let n = 0;
  const using = new Set<Res>();
  for (const k of keep) collect(k, using);
  for (const [t, set] of held) {
    if (t === track) continue;
    for (const r of set) if (!using.has(r)) { r.dispose(); n++; }
    held.delete(t);
  }
  return n;
}
