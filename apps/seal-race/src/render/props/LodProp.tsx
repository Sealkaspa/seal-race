/**
 * A ModelLibrary model drawn with distance LOD (hero near, `<name>-lod1` far, nothing beyond `far`):
 * `<LodProp name matrices near far shadow? look? />`. `look` maps each hero material (e.g. iceLook)
 * and the LOD shares it. Used for the instanced rule props that are placed in their hundreds (the
 * fence posts) and for the Kaspa banners (with their own cloth material).
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { freezeStatic } from './freezeStatic';
import { Group } from 'three';
import type { BufferGeometry, Material, Matrix4 } from 'three';
import { getModel } from '../models/ModelLibrary';
import { LodInstances, lodParts } from './lodInstances';
import type { LodPart } from './lodInstances';

export interface LodPropProps {
  name: string;
  matrices: Matrix4[];
  near?: number;
  far?: number;
  shadow?: number;
  look?: (m: Material) => Material;
  /** Draw the model mirrored left-right (X), e.g. a sign pointing the other way (own geometry copies, winding fixed). */
  mirror?: boolean;
  /** Extra objects drawn with the same instances (e.g. a decal), built from the matrices. */
  extra?: (matrices: Matrix4[]) => Group | null;
}

/** A geometry mirrored in X with its triangles' winding reversed, so it stays front-facing and lit right. */
function mirrored(g: BufferGeometry): BufferGeometry {
  const m = g.clone();
  m.scale(-1, 1, 1);
  const idx = m.getIndex();
  if (idx) {
    const a = idx.array;
    for (let i = 0; i < a.length; i += 3) { const t = a[i + 1]!; a[i + 1] = a[i + 2]!; a[i + 2] = t; }
    idx.needsUpdate = true;
  }
  return m;
}

export function LodProp({ name, matrices, near = 40, far = 240, shadow = 25, look, mirror = false, extra }: LodPropProps) {
  const camera = useThree((s) => s.camera);
  const setup = useMemo(() => {
    const g = new Group();
    g.name = `lod-${name}`;
    const nearParts: LodPart[] = getModel(name).parts.map((p) => ({ geometry: mirror ? mirrored(p.geometry) : p.geometry, material: look ? look(p.material) : p.material }));
    let farParts = lodParts(nearParts, getModel(`${name}-lod1`));
    if (mirror && farParts !== nearParts) farParts = farParts.map((p) => ({ ...p, geometry: mirrored(p.geometry) }));
    const own = mirror ? [...nearParts, ...(farParts !== nearParts ? farParts : [])].map((p) => p.geometry) : [];
    const lod = new LodInstances(g, matrices, nearParts, farParts, { near, far, shadow });
    const x = extra ? extra(matrices) : null;
    if (x) g.add(x);
    // placed once, never moved: no per-frame matrix compose (props/freezeStatic.ts)
    freezeStatic(g);
    return { g, lod, own };
  }, [name, matrices, near, far, shadow, look, mirror, extra]);
  useEffect(() => () => { setup.lod.dispose(); for (const g of setup.own) g.dispose(); }, [setup]);
  const tick = useMemo(() => ({ n: 0 }), []);
  useFrame(() => { if (tick.n++ % 3 === 0) setup.lod.update(camera.position); });
  return <primitive object={setup.g} />;
}
