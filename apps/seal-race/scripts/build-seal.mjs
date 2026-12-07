#!/usr/bin/env node
/**
 * Seal model files, built from the two final seals (copies kept in
 * apps/seal-race/assets-src/, outside public/ so they never ship; the
 * originals on the Desktop are only read):
 *
 *   assets-src/seal-final-source.glb  = Seal_3D_FINAL.glb (standing, sitting upright)
 *   assets-src/seal-slide-source.glb  = Seal_Slide_3D_FINAL.glb (belly slide)
 *
 * Standing seal (pods, podium, victory, crowds; skinned):
 *   public/models/seal.glb             hero, HERO_TRIS, colour + roughness maps,
 *                                      8-bone skeleton (seal-skin.mjs)
 *   public/models/seal-lod1.glb        far, FAR_TRIS, same skeleton, no textures
 * Slide seal (every racer; no skeleton, motion in code):
 *   public/models/seal-slide.glb       hero, HERO_TRIS, colour + roughness maps,
 *                                      per-vertex flipper weight (_FLIP) and the
 *                                      flipper pivot in the node's extras
 *   public/models/seal-slide-lod1.glb  far, FAR_TRIS, no textures
 *
 * All in metres, nose toward +Z, origin on the ground under the body. Steps
 * per LOD: dequantise, bake the node transform + scale into the positions,
 * weld, meshopt-simplify, then the skin (standing) or the flipper weights
 * (slide), then meshopt-compress (quantised). Far LODs are drawn with the
 * hero's textured material (UVs kept).
 *
 * Usage, from the repository root:
 *
 *   node apps/seal-race/scripts/build-seal.mjs
 *
 *   node apps/seal-race/scripts/build-seal.mjs --close   (only the CLOSE tier:
 *     seal-close.glb 50k skinned and seal-slide-close.glb 30k, from the
 *     *-source-close.glb files that build-hq.mjs seal-stand-close / seal-slide-close write)
 *
 * Then run glb-ktx2.mjs on what was written, and rebuild the crowd copy:
 * node apps/seal-race/scripts/build-crowd-seal.mjs
 */
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dequantize, meshopt, prune, simplify, weld } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import { BONE_NAMES, BONE_PARENT, BONE_REST, SEAL_HEIGHT, SRC_HEIGHT, skinArrays } from './seal-skin.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(HERE, '../public/models');
const SRC_STAND = resolve(HERE, '../assets-src/seal-final-source.glb');
const SRC_SLIDE = resolve(HERE, '../assets-src/seal-slide-source.glb');
/** CLOSE tier sources (build-hq.mjs seal-stand-close / seal-slide-close: 50k / 30k tris, 2048 colour, 1024 normal). */
// (when the masters are not at hand, the 80k game sources serve: same detail budget, no normal map)
const SRC_STAND_CLOSE = existsSync(resolve(HERE, '../assets-src/seal-final-source-close.glb')) ? resolve(HERE, '../assets-src/seal-final-source-close.glb') : SRC_STAND;
const SRC_SLIDE_CLOSE = existsSync(resolve(HERE, '../assets-src/seal-slide-source-close.glb')) ? resolve(HERE, '../assets-src/seal-slide-source-close.glb') : SRC_SLIDE;
const CLOSE_STAND_TRIS = 50000;
const CLOSE_SLIDE_TRIS = 30000;
const HERO_TRIS = 16000;
const FAR_TRIS = 5000;
const S = SEAL_HEIGHT / SRC_HEIGHT;
/**
 * The slide seal's length nose to tail fan, metres. Its head then comes out
 * the same size as the standing seal's, so the swap at GO and at the finish
 * keeps the character's size.
 */
const SLIDE_LENGTH = 1.7;

/** Slide seal flippers (source units): out to the sides beyond the torso, in front of the middle. */
function slideFlip(x, y, z) {
  const sm = (a, b, t) => { const q = Math.min(1, Math.max(0, (t - a) / (b - a))); return q * q * (3 - 2 * q); };
  return Math.sign(x) * sm(0.27, 0.36, Math.abs(x)) * sm(-0.12, 0.0, z) * (1 - sm(0.36, 0.46, z)) * (1 - sm(0.34, 0.42, y));
}

async function io() {
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
  return new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
    'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder,
  });
}

async function buildLod(nio, tris, { src = SRC_STAND, scale = S, skin = true, flip = false, textures, out, name }) {
  const doc = await nio.read(src);
  const root = doc.getRoot();
  const meshNode = root.listNodes().find((n) => n.getMesh());
  if (!meshNode || meshNode.getMesh().listPrimitives().length !== 1) throw new Error('expected one mesh with one primitive');
  await doc.transform(dequantize());
  // bake the node transform and the scale to metres into the positions
  const m = meshNode.getWorldMatrix();
  const prim = meshNode.getMesh().listPrimitives()[0];
  const pa = prim.getAttribute('POSITION');
  const e = [0, 0, 0];
  for (let i = 0; i < pa.getCount(); i++) {
    pa.getElement(i, e);
    const [x, y, z] = e;
    pa.setElement(i, [
      (m[0] * x + m[4] * y + m[8] * z + m[12]) * scale,
      (m[1] * x + m[5] * y + m[9] * z + m[13]) * scale,
      (m[2] * x + m[6] * y + m[10] * z + m[14]) * scale,
    ]);
  }
  // normals: the node has a uniform scale only, so they stay as they are
  meshNode.setTranslation([0, 0, 0]).setRotation([0, 0, 0, 1]).setScale([1, 1, 1]).setName(name);
  await doc.transform(weld());
  const total = prim.getIndices().getCount() / 3;
  if (tris < total) await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio: tris / total, error: tris > 8000 ? 0.002 : 0.01, lockBorder: false }));

  const buf = root.listBuffers()[0];
  const p2 = prim.getAttribute('POSITION');
  const pos = new Float32Array(p2.getCount() * 3);
  for (let i = 0; i < p2.getCount(); i++) { p2.getElement(i, e); pos.set(e, i * 3); }
  if (flip) {
    // slide seal: per-vertex flipper weight (sign = side) for the paddle in the game's shader,
    // and the shoulder pivot (metres, +x side) in the node's extras
    const f = new Float32Array(p2.getCount());
    for (let i = 0; i < f.length; i++) f[i] = slideFlip(pos[i * 3] / scale, pos[i * 3 + 1] / scale, pos[i * 3 + 2] / scale);
    prim.setAttribute('_FLIP', doc.createAccessor().setType('SCALAR').setArray(f).setBuffer(buf));
    meshNode.setExtras({ flipPivot: [0.27 * scale, 0.24 * scale, 0.17 * scale] });
  }
  if (skin) await addSkin(doc, root, buf, prim, meshNode, pos);
  finish(doc, root, prim, textures);
  await doc.transform(prune({ keepLeaves: true, keepAttributes: true }), meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
  await nio.write(join(OUT_DIR, out), doc);
}

/** The 8-bone skeleton and automatic weights (standing seal). */
async function addSkin(doc, root, buf, prim, meshNode, pos) {
  const { joints, weights } = skinArrays(pos, S);
  prim.setAttribute('JOINTS_0', doc.createAccessor().setType('VEC4').setArray(joints).setBuffer(buf));
  prim.setAttribute('WEIGHTS_0', doc.createAccessor().setType('VEC4').setArray(weights).setBuffer(buf));
  const nodes = {};
  const ibm = new Float32Array(BONE_NAMES.length * 16);
  BONE_NAMES.forEach((n, i) => {
    const at = BONE_REST[n];
    const par = BONE_PARENT[n];
    const pa2 = par ? BONE_REST[par] : [0, 0, 0];
    nodes[n] = doc.createNode(n).setTranslation([(at[0] - pa2[0]) * S, (at[1] - pa2[1]) * S, (at[2] - pa2[2]) * S]);
    if (par) nodes[par].addChild(nodes[n]);
    ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -at[0] * S, -at[1] * S, -at[2] * S, 1], i * 16);
  });
  const skin = doc.createSkin('seal-skeleton').setSkeleton(nodes.root)
    .setInverseBindMatrices(doc.createAccessor().setType('MAT4').setArray(ibm).setBuffer(buf));
  for (const n of BONE_NAMES) skin.addJoint(nodes[n]);
  meshNode.setSkin(skin);
  root.listScenes()[0].addChild(nodes.root);
}

function finish(doc, root, prim, textures) {
  const mat = prim.getMaterial();
  mat.setName('seal-skin');
  if (!textures) {
    mat.setBaseColorTexture(null).setNormalTexture(null).setMetallicRoughnessTexture(null);
    for (const ext of root.listExtensionsUsed()) if (ext.extensionName === 'EXT_texture_webp') ext.dispose();
  }
}

async function main() {
  const nio = await io();
  if (process.argv.includes('--close')) {
    // CLOSE tier only (lobby / podium standing seal, the player's own slide seal up close); leaves the game tier alone
    await buildLod(nio, CLOSE_STAND_TRIS, { src: SRC_STAND_CLOSE, textures: true, out: 'seal-close.glb', name: 'seal-close' });
    await buildLod(nio, CLOSE_SLIDE_TRIS, { src: SRC_SLIDE_CLOSE, scale: SLIDE_LENGTH / 1.426, skin: false, flip: true, textures: true, out: 'seal-slide-close.glb', name: 'seal-slide-close' });
    for (const f of ['seal-close.glb', 'seal-slide-close.glb']) {
      const d = await nio.read(join(OUT_DIR, f));
      const p = d.getRoot().listMeshes()[0].listPrimitives()[0];
      console.log(`${f}: ${p.getIndices().getCount() / 3} tris, ${p.getAttribute('POSITION').getCount()} verts, ${d.getRoot().listSkins()[0]?.listJoints().length ?? 0} joints, ${(statSync(join(OUT_DIR, f)).size / 1024).toFixed(0)} KB`);
    }
    return;
  }
  await buildLod(nio, HERO_TRIS, { textures: true, out: 'seal.glb', name: 'seal' });
  await buildLod(nio, FAR_TRIS, { textures: false, out: 'seal-lod1.glb', name: 'seal-far' });
  // the racing seal (Seal_Slide_3D_FINAL): no skeleton, motion in code
  const slide = { src: SRC_SLIDE, scale: SLIDE_LENGTH / 1.426, skin: false, flip: true };
  await buildLod(nio, HERO_TRIS, { ...slide, textures: true, out: 'seal-slide.glb', name: 'seal-slide' });
  await buildLod(nio, FAR_TRIS, { ...slide, textures: false, out: 'seal-slide-lod1.glb', name: 'seal-slide-far' });
  for (const f of ['seal.glb', 'seal-lod1.glb', 'seal-slide.glb', 'seal-slide-lod1.glb']) {
    const d = await nio.read(join(OUT_DIR, f));
    const p = d.getRoot().listMeshes()[0].listPrimitives()[0];
    console.log(`${f}: ${p.getIndices().getCount() / 3} tris, ${p.getAttribute('POSITION').getCount()} verts, ${d.getRoot().listSkins()[0]?.listJoints().length ?? 0} joints, ${(statSync(join(OUT_DIR, f)).size / 1024).toFixed(0)} KB`);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
