import type { BufferGeometry, Material } from 'three';

/**
 * One drawable piece of a prop: a geometry and the material it is drawn
 * with. Model space: +Y up, +Z forward (direction of travel), origin on the
 * ground, metres. Each part can be drawn as its own InstancedMesh.
 */
export interface PropPart {
  /** Optional role, e.g. 'glow', 'snow', 'logo', the seal's 'body' / 'flipper' / 'tail'. */
  name?: string;
  geometry: BufferGeometry;
  material: Material;
}

export type PropBuilder = () => PropPart[];
