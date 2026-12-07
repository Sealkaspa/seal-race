/**
 * Frees, when a scene unmounts, the geometry and canvas textures it made.
 *
 * Many layers build their geometry in a `useMemo` and hand it to a mesh as a
 * prop or a `<primitive>`; React Three Fiber disposes neither, so every race
 * left ~40 uploaded geometries behind (three's `info.memory` only counts down
 * on dispose(); the GPU buffers waited for garbage collection). Rather than a
 * cleanup in every layer, this works like the lobby's off-screen copy
 * (RacePrep `copyOwned`): ids are a global counter, so whatever is in the
 * scene with an id at or above the mark taken when the scene mounted was made
 * by it. The set is collected in a layout-effect cleanup (before React Three
 * Fiber detaches the objects) and freed a moment later.
 *
 * dispose() only frees the GPU side: anything shared after all (a cached
 * geometry or texture made lazily during the race) is uploaded again on its
 * next draw. The model library's geometry is never touched.
 */
import { useLayoutEffect, useMemo } from 'react';
import { useThree } from '@react-three/fiber';
import { BufferGeometry, Material as BaseMaterial, Object3D, Texture } from 'three';
import type { InstancedMesh, Material } from 'three';
import { isLibraryGeometry } from './models/ModelLibrary';
import { rememberTrack } from './trackResources';

interface Mark { geo: number; tex: number; obj: number; mat: number }

/** Ids handed out from now on belong to objects made after this call. */
export function sweepMark(): Mark {
  return { geo: new BufferGeometry().id, tex: new Texture().id, obj: new Object3D().id, mat: new BaseMaterial().id };
}

/** Geometry and canvas / data textures in `root` made after `mark`; returns a function that frees them. */
export function collectOwned(root: Object3D, mark: Mark): () => void {
  const geos = new Set<BufferGeometry>();
  const texs = new Set<Texture>();
  // an instanced mesh's per-instance buffers (matrices, colours) are freed by its own dispose(), not its geometry's
  const inst = new Set<InstancedMesh>();
  root.traverse((o) => {
    if ((o as InstancedMesh).isInstancedMesh && o.id >= mark.obj) inst.add(o as InstancedMesh);
    const g = (o as Object3D & { geometry?: BufferGeometry }).geometry;
    if (g && g.id >= mark.geo && !isLibraryGeometry(g)) geos.add(g);
    const m = (o as Object3D & { material?: Material | Material[] }).material;
    if (!m) return;
    for (const mm of Array.isArray(m) ? m : [m]) {
      for (const v of Object.values(mm as unknown as Record<string, unknown>)) {
        const t = v as (Texture & { isCanvasTexture?: boolean; isDataTexture?: boolean }) | null;
        if (t && t.isTexture && t.id >= mark.tex && (t.isCanvasTexture || t.isDataTexture)) texs.add(t);
      }
    }
  });
  return () => {
    for (const g of geos) g.dispose();
    for (const t of texs) t.dispose();
    for (const m of inst) m.dispose();
  };
}

/**
 * Mount once in a scene's top component: frees what the scene made when it unmounts. With a `track` (the race),
 * the shared resources it drew are remembered for that track, to be freed after a switch (trackResources.ts).
 */
export function useSceneSweep(track?: string): void {
  const scene = useThree((s) => s.scene);
  const mark = useMemo(sweepMark, []);
  useLayoutEffect(() => () => {
    if (track) {
      rememberTrack(track, scene, (r) => {
        const x = r as { id: number; isMaterial?: boolean; isTexture?: boolean; isBufferGeometry?: boolean };
        return x.isMaterial ? x.id < mark.mat : x.isTexture ? x.id < mark.tex : x.id < mark.geo;
      });
    }
    const free = collectOwned(scene, mark);
    setTimeout(free, 0);
  }, [scene, mark, track]);
}
