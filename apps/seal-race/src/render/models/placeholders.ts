/**
 * Code-built models, one per model name. ModelLibrary uses these only when no
 * `public/models/<name>.glb` exists. Each returns parts in model space: +Y up,
 * +Z forward (direction of travel), origin on the ground, metres.
 *
 * The props and set pieces are built procedurally in src/render/props/ to
 * match the concept art; the seal here is the fallback stand-in
 * from sealModel.ts for when the seal GLB is missing.
 */
import { Color, MeshPhysicalMaterial } from 'three';
import { buildFlipper, buildSealBody, buildTail } from '../sealModel';
import { ARCH_HALF_SPAN, ARCH_LEG_H, ARCH_RISE, ARCH_THICK, ARCH_TOP_Y, PROP_BUILDERS } from '../props';
import type { PropPart } from '../props';

export { ARCH_HALF_SPAN, ARCH_LEG_H, ARCH_RISE, ARCH_THICK, ARCH_TOP_Y };

export type ModelPart = PropPart;

function seal(): ModelPart[] {
  const skin = new MeshPhysicalMaterial({
    vertexColors: true, roughness: 0.38, clearcoat: 0.9, clearcoatRoughness: 0.18, sheen: 0.3, sheenColor: new Color('#bff5ee'),
    // a little self-light: racers are mostly seen from behind, against the low sun
    emissive: new Color('#1d6f66'), emissiveIntensity: 0.35,
  });
  return [
    { name: 'body', geometry: buildSealBody(), material: skin },
    { name: 'flipper', geometry: buildFlipper(), material: skin },
    { name: 'tail', geometry: buildTail(), material: skin },
  ];
}

export const PLACEHOLDERS: Record<string, () => ModelPart[]> = {
  seal,
  ...PROP_BUILDERS,
};

export const MODEL_NAMES = Object.keys(PLACEHOLDERS);
