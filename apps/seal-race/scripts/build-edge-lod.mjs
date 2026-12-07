#!/usr/bin/env node
/**
 * Track-edge kit LODs: public/models/<name>-lod1.glb from the
 * ice-wall-segment, rock-cliff-segment and snow-bank-curb GLBs (copied
 * unchanged into public/models).
 *
 * Steps: dequantise, weld, meshopt-simplify to about the target triangle
 * count keeping the UVs and the open borders (the segments butt against each
 * other; the rock's UV seams block that simplifier, so it gets meshopt's sloppy
 * collapse), drop the textures (the game draws a LOD with its hero's material,
 * so the UV layout must match), quantise + meshopt-compress again.
 *
 * Usage, from the repository root:
 *
 *   node apps/seal-race/scripts/build-edge-lod.mjs
 */
import { statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dequantize, meshopt, prune, simplify, weld } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = resolve(HERE, '../public/models');
const TARGETS = { 'ice-wall-segment': 900, 'rock-cliff-segment': 1100, 'snow-bank-curb': 360 };

await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
  'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder,
});
for (const [name, tris] of Object.entries(TARGETS)) {
  const doc = await io.read(join(DIR, `${name}.glb`));
  const root = doc.getRoot();
  await doc.transform(dequantize(), weld());
  const prim = root.listMeshes()[0].listPrimitives()[0];
  const total = prim.getIndices().getCount() / 3;
  if (name === 'rock-cliff-segment') {
    // its many UV seams block the regular simplifier (it stops near 6.4k): sloppy collapse keeps the vertex buffer (UVs)
    const idx = prim.getIndices();
    const pos = prim.getAttribute('POSITION').getArray();
    const out = MeshoptSimplifier.simplifySloppy(new Uint32Array(idx.getArray()), new Float32Array(pos), 3, null, tris * 3, 0.08);
    idx.setArray(out[0] ?? out);
  } else {
    await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio: tris / total, error: 0.05, lockBorder: true }));
  }
  for (const m of root.listMaterials()) m.setBaseColorTexture(null).setNormalTexture(null).setMetallicRoughnessTexture(null);
  for (const ext of root.listExtensionsUsed()) if (ext.extensionName === 'EXT_texture_webp') ext.dispose();
  await doc.transform(prune(), meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
  const out = join(DIR, `${name}-lod1.glb`);
  await io.write(out, doc);
  const p = root.listMeshes()[0].listPrimitives()[0];
  console.log(`${name}-lod1.glb: ${p.getIndices().getCount() / 3} tris (from ${total}), ${(statSync(out).size / 1024).toFixed(0)} KB`);
}
