#!/usr/bin/env node
/**
 * The LOW asset set and the first-pass set: small
 * copies of every textured game model and surface texture (src/render/assets.ts).
 *
 *   public/models-first/<name>.glb   the first pass on a slow connection (any tier but
 *                                    LOW): same geometry, nodes, materials and texture
 *                                    slots as public/models/<name>.glb, so the full
 *                                    images can be swapped in later; only the images
 *                                    are smaller (below)
 *   public/models-low/<name>.glb     the LOW tier: the same small images on cheaper
 *                                    geometry: the model's own -lod1 mesh where one
 *                                    exists, a ~35 % decimated hero for the big pieces
 *                                    without one (DECIMATE), the hero otherwise. The
 *                                    racing seal keeps its hero (the player's own
 *                                    seal is always the hero). Images:
 *                                      colour   512² (1024² where the full map is 2048²+)
 *                                      metal/rough, occlusion, emissive  256²
 *                                      normal   64² (keeps the slot, so swapping in the
 *                                               full set later never changes a shader)
 *   public/textures-low/<set>-<map>.ktx2   surfaces: albedo 512², rough/emissive 256²;
 *                                    no normal maps (the surface shaders keep their
 *                                    flat 1×1 stand-in until the full map arrives)
 *
 * Models without images (the -lod1 files) and the CLOSE tier (*-close, never
 * loaded on LOW) get no copy: the loader uses the full file for them.
 *
 * The full files are the source (their KTX2 images are unpacked with basisu's
 * ETC1 path, which is lossless for ETC1S data), so run this after glb-ktx2.mjs
 * whenever a model or texture changes. Idempotent; overwrites the low copies.
 *
 * Usage, from the repository root:  node apps/seal-race/scripts/build-low.mjs [name ...]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRTextureBasisu } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import { dequantize, meshopt, prune, simplify, weld } from '@gltf-transform/functions';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUB = resolve(HERE, '../public');
const require = createRequire(import.meta.url);
const sharp = require(resolve(HERE, '../../../node_modules/.pnpm/sharp@0.35.6_@types+node@22.20.5/node_modules/sharp'));

const ETC1S = ['-ktx2', '-etc1s', '-mipmap', '-comp_level', '2', '-q', '128'];
const ENC = {
  color: [...ETC1S, '-srgb'],
  data: [...ETC1S, '-linear'],
  emis: [...ETC1S, '-srgb'],
  normal: ['-ktx2', '-uastc', '-uastc_level', '1', '-uastc_rdo_l', '2.0', '-mipmap', '-linear', '-normal_map'],
};
/** Big set pieces without a -lod1: LOW gets their hero decimated to this share of its triangles. */
const DECIMATE = new Map([['start-finish-arch', 0.35], ['tunnel-entrance-glacier', 0.35], ['tunnel-entrance-canyon', 0.35], ['igloo', 0.4], ['gold-trophy', 0.4], ['log', 0.4], ['pine-tree', 0.5]]);
/** The racing seal stays the hero on LOW (the player's own seal), and the Kaspa coin (2.4k tris, its K must read); the lobby seal and poses use their LODs. */
const KEEP_HERO = /^(seal-(slide|pose-throw-slide)|kaspa-coin)\.glb$/;
const capFor = (kind, top) => (kind === 'color' ? (top >= 2048 ? 1024 : 512) : kind === 'normal' ? 64 : 256);

await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
  'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder,
});
const tmp = mkdtempSync(join(tmpdir(), 'build-low-'));
let n = 0;

/** A KTX2 (or any image sharp reads) as a PNG buffer of its top level. */
function decode(bytes, mime) {
  if (mime !== 'image/ktx2') return Buffer.from(bytes);
  const dir = join(tmp, `u${n++}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 't.ktx2'), bytes);
  execFileSync('basisu', ['-unpack', '-no_ktx', '-etc1_only', 't.ktx2'], { cwd: dir, stdio: 'ignore' });
  const f = readdirSync(dir).find((x) => /_unpacked_rgba?_ETC1_RGB_level_0_/.test(x)) ?? readdirSync(dir).find((x) => /_unpacked_rgb_.*level_0_/.test(x));
  if (!f) throw new Error('basisu -unpack gave no level-0 PNG');
  return readFileSync(join(dir, f));
}

async function encode(png, kind, out) {
  const img = sharp(png);
  const meta = await img.metadata();
  const top = Math.max(meta.width, meta.height);
  const cap = capFor(kind, top);
  const src = join(tmp, `in${n++}.png`);
  writeFileSync(src, await (top > cap ? img.resize(cap, cap, { fit: 'inside', kernel: 'lanczos3' }) : img).png().toBuffer());
  execFileSync('basisu', [...ENC[kind], src, '-output_file', out], { stdio: ['ignore', 'ignore', 'inherit'] });
  return readFileSync(out);
}

const names = process.argv.slice(2).map((s) => s.replace(/\.glb$/, ''));
try {
  // ---- models
  const outM = join(PUB, 'models-low');
  const outFirst = join(PUB, 'models-first');
  mkdirSync(outM, { recursive: true });
  mkdirSync(outFirst, { recursive: true });
  const files = readdirSync(join(PUB, 'models')).filter((f) => f.endsWith('.glb') && !/-close\.glb$/.test(f))
    .filter((f) => !names.length || names.includes(f.slice(0, -4))).sort();
  let tin = 0, tout = 0, tfirst = 0;
  for (const f of files) {
    const doc = await io.read(join(PUB, 'models', f));
    const root = doc.getRoot();
    if (!root.listTextures().length) continue;
    const kind = new Map();
    const mark = (t, k) => { if (t && !['color', 'normal', 'emis'].includes(kind.get(t))) kind.set(t, k); };
    for (const m of root.listMaterials()) {
      mark(m.getNormalTexture(), 'normal');
      mark(m.getBaseColorTexture(), 'color');
      mark(m.getEmissiveTexture(), 'emis');
      mark(m.getMetallicRoughnessTexture(), 'data');
      mark(m.getOcclusionTexture(), 'data');
    }
    for (const t of root.listTextures()) {
      const k = kind.get(t) ?? 'color';
      const bytes = await encode(decode(t.getImage(), t.getMimeType()), k, join(tmp, `o${n++}.ktx2`));
      t.setImage(new Uint8Array(bytes)).setMimeType('image/ktx2');
    }
    doc.createExtension(KHRTextureBasisu).setRequired(true);
    for (const ext of root.listExtensionsUsed()) if (ext.extensionName === 'EXT_texture_webp') ext.dispose();
    // first pass: the hero with the small images
    const outF = join(outFirst, f);
    await io.write(outF, doc);
    // LOW: the same images on cheaper geometry
    const name = f.slice(0, -4);
    const lodPath = join(PUB, 'models', `${name}-lod1.glb`);
    let low = doc, how = 'hero';
    if (!KEEP_HERO.test(f) && existsSync(lodPath)) {
      // the LOD file (same node, mesh and material names, same UVs) gets the small images in the same slots
      low = await io.read(lodPath);
      const heroMats = root.listMaterials(), lodMats = low.getRoot().listMaterials();
      const made = new Map();
      const copyTex = (t) => {
        if (!t) return null;
        if (!made.has(t)) made.set(t, low.createTexture(t.getName()).setImage(t.getImage()).setMimeType(t.getMimeType()));
        return made.get(t);
      };
      heroMats.forEach((hm, i) => {
        const lm = lodMats[i];
        if (!lm) return;
        lm.setBaseColorTexture(copyTex(hm.getBaseColorTexture()));
        lm.setMetallicRoughnessTexture(copyTex(hm.getMetallicRoughnessTexture()));
        lm.setNormalTexture(copyTex(hm.getNormalTexture()));
        lm.setEmissiveTexture(copyTex(hm.getEmissiveTexture()));
        lm.setOcclusionTexture(copyTex(hm.getOcclusionTexture()));
      });
      low.createExtension(KHRTextureBasisu).setRequired(true);
      how = 'lod1';
    } else if (DECIMATE.has(name)) {
      low = await io.read(outF);
      await low.transform(dequantize(), weld());
      const tris = () => low.getRoot().listMeshes().reduce((a, m) => a + m.listPrimitives().reduce((b, p) => b + (p.getIndices()?.getCount() ?? 0) / 3, 0), 0);
      const before = tris();
      await low.transform(simplify({ simplifier: MeshoptSimplifier, ratio: DECIMATE.get(name), error: 0.01, lockBorder: false }));
      await low.transform(prune({ keepAttributes: true }), meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
      how = `decimated ${before} -> ${tris()} tris`;
    }
    const out = join(outM, f);
    await io.write(out, low);
    const a = statSync(join(PUB, 'models', f)).size, b = statSync(out).size, c = statSync(outF).size;
    tin += a; tout += b; tfirst += c;
    console.log(`${f}: full ${(a / 1024).toFixed(0)} KB, first ${(c / 1024).toFixed(0)} KB, low ${(b / 1024).toFixed(0)} KB (${how})`);
  }
  console.log(`models (textured files): full ${(tin / 1048576).toFixed(2)} MB, first ${(tfirst / 1048576).toFixed(2)} MB, low ${(tout / 1048576).toFixed(2)} MB`);

  // ---- surfaces (all of them unless names were given)
  if (!names.length) {
    const outT = join(PUB, 'textures-low');
    mkdirSync(outT, { recursive: true });
    for (const f of readdirSync(join(PUB, 'textures')).filter((x) => x.endsWith('.ktx2')).sort()) {
      const map = f.replace(/\.ktx2$/, '').split('-').pop();
      if (map === 'normal') continue;
      const k = map === 'albedo' ? 'color' : 'data';
      // emissive is a colour map: keep it sRGB
      const enc = map === 'emissive' ? 'color' : k;
      const png = decode(readFileSync(join(PUB, 'textures', f)), 'image/ktx2');
      const img = sharp(png);
      const cap = k === 'color' ? 512 : 256;
      const src = join(tmp, `s${n++}.png`);
      writeFileSync(src, await img.resize(cap, cap, { fit: 'inside', kernel: 'lanczos3' }).png().toBuffer());
      const out = join(outT, f);
      // the surface sets tile: keep their wrap-friendly mips (no -mip_clamp)
      execFileSync('basisu', [...ENC[enc], src, '-output_file', out], { stdio: ['ignore', 'ignore', 'inherit'] });
      console.log(`textures-low/${f}: ${(statSync(join(PUB, 'textures', f)).size / 1024).toFixed(0)} -> ${(statSync(out).size / 1024).toFixed(0)} KB`);
    }
  }
} finally {
  if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
}
