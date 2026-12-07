#!/usr/bin/env node
/**
 * GPU-compressed textures inside the game's GLBs: every embedded image
 * (WebP, PNG or JPEG) becomes a KTX2 (KHR_texture_basisu), so it stays
 * compressed on the GPU (about 4-8x less memory than decoded RGBA, and no
 * big texImage2D upload on the main thread).
 *
 *   base colour, emissive         ETC1S, sRGB, size kept (seals: at most 1024²; small props: 512², see colorCap)
 *   metal/rough, occlusion        ETC1S, linear, at most 512²
 *   normal                        UASTC (RDO + Zstandard), linear, normal-map mode, at most 256²
 *
 * Why the caps: ETC1S size on the wire follows the texel count, not the
 * quality setting, so a 2048² colour map costs ~250-550 KB where its WebP was
 * ~100-200 KB. The data maps are soft (roughness, the baked normal maps are
 * nearly flat), UASTC costs ~8 bits per texel before Zstandard, and the five
 * seal files (seal, slide, three poses) would carry 2048² colour maps each.
 *
 * Runs in place over public/models/*.glb (or the names given) and is
 * idempotent: images that are already KTX2 are left alone. It is the last
 * step but one of the model pipeline (then scripts/build-low.mjs for the LOW / first-pass copy): run it after build-hq.mjs, build-fish.mjs,
 * build-seal.mjs or any other script that writes a GLB. The game loads the
 * files with GLTFLoader + KTX2Loader (src/render/assets.ts).
 *
 * Needs the Basis Universal CLI (`brew install basis_universal`, gives `basisu`).
 *
 * Usage, from the repository root:
 *
 *   node apps/seal-race/scripts/glb-ktx2.mjs [name ...]
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTTextureWebP, KHRTextureBasisu } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = resolve(HERE, '../public/models');
const require = createRequire(import.meta.url);
const sharp = require(resolve(HERE, '../../../node_modules/.pnpm/sharp@0.35.6_@types+node@22.20.5/node_modules/sharp'));

const ETC1S = ['-ktx2', '-etc1s', '-mipmap', '-comp_level', '2'];
const KIND = {
  color: [...ETC1S, '-q', '160', '-srgb'],
  data: [...ETC1S, '-q', '128', '-linear'],
  normal: ['-ktx2', '-uastc', '-uastc_level', '2', '-uastc_rdo_l', '2.0', '-mipmap', '-linear', '-normal_map'],
};
/** Largest edge per kind (null = keep). */
const MAX = { color: null, data: 512, normal: 256 };
/**
 * Colour cap per file name: the seal family at 1024 (drawn small except in the
 * lobby close-up); the small instanced props at 512 (checked side by side at
 * race-camera distance, no visible blur).
 */
const SMALL_PROPS = /^(fish|snowball|ice-block|snowy-rock|ice-crystal-spikes|icicle-cluster|snow-bank-curb|ice-chunk-[a-z]+|fence-post|pine-tree)\.glb$/;
/**
 * CLOSE tier (`*-close.glb`: lobby / podium seals and trophy, the player's own seal up close): colour kept at 2048, normal map at 1024. Loaded lazily, never by the race tier.
 */
const CLOSE = /-close\.glb$/;
const colorCap = (file) => (CLOSE.test(file) ? 2048 : SMALL_PROPS.test(file) ? 512 : /^seal(-|\.)/.test(file) ? 1024 : null);
/**
 * The set pieces for Glacier Run (and the carved tunnel entrance,
 * copied as delivered): their UV islands are small, so an ETC1S colour map shows blocky steps along the snow caps
 * where the WebP does not. Their colour map:
 *  - 2048² and up: UASTC (Zstandard, light RDO), checked side by side with the game's material (iceLook):
 *    no visible change. A 2048² WebP decodes to 21 MB of RGBA and costs a 45-60 ms upload on the main
 *    thread; the UASTC is 5.3 MB on the GPU (BC7 / ASTC), arrives with its mips and uploads in under 1 ms. It
 *    costs about 2 MB more to download per map, so it is kept to the 2048² maps;
 *  - smaller: a WebP (quality 90), decoded off the main thread and capped to the tier (src/render/assets.ts).
 * The data maps go to KTX2 like everywhere else. Rerunning leaves both alone.
 */
const SET_PIECES_GLACIER = /^(glacier-ice-arch|ice-grandstand|glacier-crystal-[a-z]|glacier-orca|glacier-seal-statue|glacier-signpost|glacier-arrow-sign|glacier-fish-barrel|glacier-lighthouse|glacier-puffin|glacier-ice-waterfall|glacier-tunnel-entrance)\.glb$/;
/** Ice Canyon's set pieces: the same treatment (1024 px colour: WebP). */
const SET_PIECES_CANYON = /^(canyon-rope-bridge|canyon-shipwreck|canyon-crystal-arch|canyon-narwhal|canyon-ice-platform)\.glb$/;
const isSetPiece = (f) => SET_PIECES_GLACIER.test(f) || SET_PIECES_CANYON.test(f);
const SET_PIECE_UASTC_MIN = 2048;
const UASTC_COLOR = ['-ktx2', '-uastc', '-uastc_level', '2', '-uastc_rdo_l', '1.0', '-mipmap', '-srgb'];
const dataCap = (file, k) => ((CLOSE.test(file) || isSetPiece(file)) && k === 'normal' ? 1024 : MAX[k]);

await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
  'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder,
});

const names = process.argv.slice(2);
const files = names.length ? names.map((n) => `${n.replace(/\.glb$/, '')}.glb`) : readdirSync(DIR).filter((f) => f.endsWith('.glb')).sort();
const tmp = mkdtempSync(join(tmpdir(), 'glb-ktx2-'));
try {
  for (const f of files) {
    const path = join(DIR, f);
    const before = statSync(path).size;
    const doc = await io.read(path);
    const root = doc.getRoot();
    // which slots each texture feeds (a texture used as colour anywhere is encoded as colour)
    const kind = new Map();
    const mark = (tex, k) => { if (tex && (kind.get(tex) ?? 'data') !== 'color' && kind.get(tex) !== 'normal') kind.set(tex, k); };
    for (const m of root.listMaterials()) {
      mark(m.getNormalTexture(), 'normal');
      mark(m.getBaseColorTexture(), 'color');
      mark(m.getEmissiveTexture(), 'color');
      mark(m.getMetallicRoughnessTexture(), 'data');
      mark(m.getOcclusionTexture(), 'data');
    }
    let n = 0;
    let webp = false;
    for (const tex of root.listTextures()) {
      if (tex.getMimeType() === 'image/ktx2') continue;
      const k = kind.get(tex) ?? 'color';
      if (k === 'color' && isSetPiece(f)) {
        const meta = await sharp(Buffer.from(tex.getImage())).metadata();
        if (Math.max(meta.width, meta.height) >= SET_PIECE_UASTC_MIN) {
          const png = join(tmp, 'in.png');
          const out = join(tmp, 'out.ktx2');
          writeFileSync(png, await sharp(Buffer.from(tex.getImage())).png().toBuffer());
          execFileSync('basisu', [...UASTC_COLOR, png, '-output_file', out], { stdio: ['ignore', 'ignore', 'inherit'] });
          tex.setImage(new Uint8Array(readFileSync(out))).setMimeType('image/ktx2');
          if (tex.getURI()) tex.setURI(tex.getURI().replace(/\.\w+$/, '.ktx2'));
          n++;
          continue;
        }
        if (tex.getMimeType() !== 'image/webp') {
          const cap = colorCap(f);
          let img = sharp(Buffer.from(tex.getImage()));
          const meta = await img.metadata();
          if (cap && Math.max(meta.width, meta.height) > cap) img = img.resize(cap, cap, { fit: 'inside', kernel: 'lanczos3' });
          tex.setImage(new Uint8Array(await img.webp({ quality: 90 }).toBuffer())).setMimeType('image/webp');
          if (tex.getURI()) tex.setURI(tex.getURI().replace(/\.\w+$/, '.webp'));
          n++;
        }
        webp = true;
        continue;
      }
      const png = join(tmp, 'in.png');
      const out = join(tmp, 'out.ktx2');
      let img = sharp(Buffer.from(tex.getImage()));
      const meta = await img.metadata();
      const cap = k === 'color' ? colorCap(f) : dataCap(f, k);
      if (cap && Math.max(meta.width, meta.height) > cap) img = img.resize(cap, cap, { fit: 'inside', kernel: 'lanczos3' });
      writeFileSync(png, await img.png().toBuffer());
      execFileSync('basisu', [...KIND[k], png, '-output_file', out], { stdio: ['ignore', 'ignore', 'inherit'] });
      tex.setImage(new Uint8Array(readFileSync(out))).setMimeType('image/ktx2');
      if (tex.getURI()) tex.setURI(tex.getURI().replace(/\.\w+$/, '.ktx2'));
      n++;
    }
    if (!n) { console.log(`${f}: no images to convert`); continue; }
    doc.createExtension(KHRTextureBasisu).setRequired(true);
    if (webp) doc.createExtension(EXTTextureWebP);
    else for (const ext of root.listExtensionsUsed()) if (ext.extensionName === 'EXT_texture_webp') ext.dispose();
    await io.write(path, doc);
    console.log(`${f}: ${n} image(s) to KTX2, ${(before / 1024).toFixed(0)} -> ${(statSync(path).size / 1024).toFixed(0)} KB`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
