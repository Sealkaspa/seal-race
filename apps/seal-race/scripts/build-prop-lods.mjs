#!/usr/bin/env node
/**
 * Far LODs for the prop models: public/models/<name>-lod1.glb from
 * public/models/<name>.glb (the files, copied unchanged).
 *
 * Steps per model: dequantise, weld, meshopt-simplify to the target triangle
 * count keeping the UVs, drop the texture images only (the game draws a LOD
 * with the full model's textured material through the kept UVs, so a far prop
 * keeps its look), quantise and
 * meshopt-compress again. The snowy rock has its own script (build-rock-lod.mjs).
 *
 * Usage, from the repository root:
 *
 *   node apps/seal-race/scripts/build-prop-lods.mjs [name ...]
 */
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dequantize, meshopt, prune, simplify, weld } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = resolve(HERE, '../public/models');
const TARGETS = {
  fish: 1500,
  'ice-block': 2500,
  snowball: 2000,
  'icicle-cluster': 1400,
  'ice-crystal-spikes': 1400,
  'start-pod': 2400,
  // the dive tube's frosted arch (7.9k hero, about 32 per tube): far arches (UnderwaterTube.tsx)
  'underwater-tube-arch': 1200,
};
/**
 * Models whose many UV seams block the regular simplifier (the arch stops at ~4.8k at any error bound):
 * meshopt's sloppy collapse, which keeps the vertex buffer (so the UVs), as build-edge-lod.mjs does for the rock.
 */
const SLOPPY = new Set(['underwater-tube-arch']);

await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
  'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder,
});
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(TARGETS);
for (const name of names) {
  const src = join(DIR, `${name}.glb`);
  if (!existsSync(src) || !TARGETS[name]) { console.log(`${name}: skipped`); continue; }
  const doc = await io.read(src);
  const root = doc.getRoot();
  await doc.transform(dequantize(), weld());
  let total = 0;
  for (const m of root.listMeshes()) for (const p of m.listPrimitives()) total += p.getIndices().getCount() / 3;
  if (SLOPPY.has(name)) {
    for (const m of root.listMeshes()) for (const p of m.listPrimitives()) {
      const idx = p.getIndices();
      const n = idx.getCount() / 3;
      const want = Math.max(12, Math.round((TARGETS[name] * n) / total));
      const out = MeshoptSimplifier.simplifySloppy(new Uint32Array(idx.getArray()), new Float32Array(p.getAttribute('POSITION').getArray()), 3, null, want * 3, 0.08);
      idx.setArray(out[0] ?? out);
    }
  } else {
    await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio: Math.min(1, TARGETS[name] / total), error: 0.02, lockBorder: false }));
  }
  for (const m of root.listMaterials()) m.setBaseColorTexture(null).setNormalTexture(null).setMetallicRoughnessTexture(null).setEmissiveTexture(null).setOcclusionTexture(null);
  for (const ext of root.listExtensionsUsed()) if (ext.extensionName === 'EXT_texture_webp') ext.dispose();
  // keepAttributes: the UVs must stay (the LOD is drawn with the full model's textured material)
  await doc.transform(prune({ keepAttributes: true }), meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
  const out = join(DIR, `${name}-lod1.glb`);
  await io.write(out, doc);
  let tris = 0;
  for (const m of root.listMeshes()) for (const p of m.listPrimitives()) tris += p.getIndices().getCount() / 3;
  console.log(`${name}-lod1.glb: ${tris} tris (from ${total}), ${(statSync(out).size / 1024).toFixed(0)} KB`);
}
