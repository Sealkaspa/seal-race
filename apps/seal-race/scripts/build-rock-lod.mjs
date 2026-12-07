#!/usr/bin/env node
/**
 * Snowy rock LOD: public/models/snowy-rock-lod1.glb from public/models/snowy-rock.glb
 * (the Snowy_Rock_3D_FINAL, ~4k tris, copied unchanged).
 *
 * Steps: dequantise, weld, meshopt-simplify to about LOD1_TRIS triangles
 * keeping the UVs, drop the textures (the game draws the LOD with the hero's
 * material, so the UV layout must match), quantise + meshopt-compress again.
 *
 * Usage, from the repository root:
 *
 *   node apps/seal-race/scripts/build-rock-lod.mjs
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
const LOD1_TRIS = 1400;

await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
  'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder,
});
const doc = await io.read(join(DIR, 'snowy-rock.glb'));
const root = doc.getRoot();
await doc.transform(dequantize(), weld());
const prim = root.listMeshes()[0].listPrimitives()[0];
const total = prim.getIndices().getCount() / 3;
await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio: LOD1_TRIS / total, error: 0.02, lockBorder: false }));
for (const m of root.listMaterials()) m.setBaseColorTexture(null).setNormalTexture(null).setMetallicRoughnessTexture(null);
for (const ext of root.listExtensionsUsed()) if (ext.extensionName === 'EXT_texture_webp') ext.dispose();
await doc.transform(prune({ keepAttributes: true }), meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
const out = join(DIR, 'snowy-rock-lod1.glb');
await io.write(out, doc);
const p = root.listMeshes()[0].listPrimitives()[0];
console.log(`snowy-rock-lod1.glb: ${p.getIndices().getCount() / 3} tris, ${(statSync(out).size / 1024).toFixed(0)} KB`);
